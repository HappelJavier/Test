require('dotenv').config();
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const cors = require("cors");
const { registerContentRoutes } = require('./content-store');
const { normalizeAnswer } = require('./answer-protocol');
const gameHistory = require('./game-history');
const { GAME_SCOPE, createSession, setQuestionTiming, answerTiming } = require('./game-runtime');
const { snapshot: auditSnapshot, recordSuspiciousAnswer } = require('./answer-audit');
const db = require('./db'); // Import the database module

const app = express();
app.use(cors());
app.use(express.json());

// --- User Session Management ---
const socketUserMap = new Map(); // Maps socket.id -> { dbUserId, isAnonymous, anonymousNumber }
const usedAnonymousNumbers = new Set();
let nextAnonymousNumber = 1;

// --- Twitch API Helpers ---

let twitchAppToken = {
    access_token: null,
    expires_at: null,
};

// Fetches and caches a Twitch App Access Token
async function getAppAccessToken() {
    const now = Date.now();
    if (twitchAppToken.access_token && twitchAppToken.expires_at > now) {
        return twitchAppToken.access_token;
    }

    const clientId = process.env.TWITCH_CLIENT_ID;
    const clientSecret = process.env.TWITCH_CLIENT_SECRET;

    if (!clientId || !clientSecret) {
        console.error("Twitch Client ID or Client Secret is not configured in environment variables.");
        return null;
    }

    try {
        const response = await fetch('https://id.twitch.tv/oauth2/token', {
            signal: AbortSignal.timeout(5000),
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: `client_id=${clientId}&client_secret=${clientSecret}&grant_type=client_credentials`,
        });

        if (!response.ok) {
            throw new Error(`Failed to get Twitch token: ${response.statusText}`);
        }

        const data = await response.json();
        const expiresInMs = (data.expires_in - 60) * 1000; // Subtract 60s for safety margin

        twitchAppToken = {
            access_token: data.access_token,
            expires_at: now + expiresInMs,
        };

        console.log("Successfully fetched new Twitch App Access Token.");
        return twitchAppToken.access_token;

    } catch (error) {
        console.error("Error fetching Twitch App Access Token:", error);
        return null;
    }
}

// Fetches a user's display name from their Twitch ID
async function getTwitchDisplayName(twitchUserId) {
    // Remove 'U' prefix if present
    let cleanedTwitchUserId = twitchUserId;
    if (typeof twitchUserId === 'string' && twitchUserId.startsWith('U')) {
        cleanedTwitchUserId = twitchUserId.substring(1);
        console.log(`getTwitchDisplayName: Removed 'U' prefix. Original: ${twitchUserId}, Cleaned: ${cleanedTwitchUserId}`);
    }

    const token = await getAppAccessToken();
    const clientId = process.env.TWITCH_CLIENT_ID;

    if (!token || !clientId) {
        console.error(`getTwitchDisplayName: Missing token or clientId. Token: ${token ? 'present' : 'missing'}, ClientID: ${clientId ? 'present' : 'missing'}`);
        return `User_${cleanedTwitchUserId}`; // Fallback with cleaned ID
    }

    try {
        console.log(`getTwitchDisplayName: Fetching display name for ${cleanedTwitchUserId} with Client-ID: ${clientId}, Token: ${token.substring(0, 10)}...`); // Log token partially
        const response = await fetch(`https://api.twitch.tv/helix/users?id=${cleanedTwitchUserId}`, {
            signal: AbortSignal.timeout(5000), // Use cleaned ID
            headers: {
                'Client-ID': clientId,
                'Authorization': `Bearer ${token}`,
            },
        });

        if (!response.ok) {
            const errorBody = await response.text(); // Read error response body
            console.error(`getTwitchDisplayName: Twitch API request failed for ${twitchUserId}. Status: ${response.status}, StatusText: ${response.statusText}, Body: ${errorBody}`);
            throw new Error(`Twitch API request failed: ${response.statusText}`);
        }

        const data = await response.json();
        if (data.data && data.data.length > 0) {
            console.log(`getTwitchDisplayName: Successfully fetched display name for ${twitchUserId}: ${data.data[0].display_name}`);
            return data.data[0].display_name;
        }
        console.warn(`getTwitchDisplayName: User ${twitchUserId} not found in Twitch API response.`);
        return `User_${twitchUserId}`; // Fallback if user not found

    } catch (error) {
        console.error(`getTwitchDisplayName: Error in catch block for ${twitchUserId}:`, error);
        return `User_${twitchUserId}`; // Fallback on error
    }
}

// --- In-Memory State for Live Game ---
// The actual questions and quizzes are now in the DB.
// This object only holds the state of a currently active quiz session.


// Activate a quiz, making it the currently active one.
let currentQuizSession = createSession();
let legacyFinalTimer = null;
let finalDeliveryGeneration = 0;
const ROUND_RESULTS_DISPLAY_MS = 9000; // Four seconds of votes and five of round standings.
let lastRoundRanking = [];
let lastFinishedRanking = { active: false, overall: [], round: [], quizName: null };

function questionForAdmin(question) {
    const { id, text, options, time_limit, roundId, correct_option, startsAt, endsAt, acceptUntil } = question;
    return { id, text, options, timeLimit: time_limit, roundId, correctOption: correct_option, startsAt, endsAt, acceptUntil };
}

function countOptionVotes(answers) {
    const counts = { 0: 0, 1: 0, 2: 0, 3: 0, '-1': 0 };
    for (const { selectedOption } of Object.values(answers)) {
        if (Object.hasOwn(counts, selectedOption)) counts[selectedOption]++;
    }
    return counts;
}

// --- API Endpoints ---

// Catalogue and history have separate modules; no public destructive database reset.
app.post('/api/db/init', (req,res) => res.status(410).json({error:'Database reset retired. Use additive migrations.'}));
registerContentRoutes(app, db);
gameHistory.registerHistoryRoutes(app, db);

// Get status of the current active quiz
app.get("/api/quiz/status", async (req, res) => {
    if (!currentQuizSession.quizId) {
        return res.status(200).json({ active: false, message: "No quiz currently active.", lastRanking: lastFinishedRanking });
    }

    try {
        const questionsInQuiz = (currentQuizSession.questions || []).map(q => ({ ...q, question_id: q.id }));

        let lastQuestionResults = [];
        let lastQuestion = null;

        // Determine the last completed question
        if (currentQuizSession.questionIndex > 0) {
            lastQuestion = questionsInQuiz[currentQuizSession.questionIndex - 1];
            if (lastQuestion) {
                const responsesQuery = `
                    SELECT u.twitch_user_id, r.score, r.response_time_ms, r.is_correct, r.selected_option
                    FROM responses r
                    JOIN users u ON r.user_id = u.id
                    WHERE r.quiz_instance_id = $1 AND r.question_id = $2
                    ORDER BY r.score DESC;
                `;
                const { rows: responses } = await db.query(responsesQuery, [currentQuizSession.quizInstanceId, lastQuestion.question_id]);
                lastQuestionResults = responses;
            }
        }

        res.status(200).json({
            active: true,
            quizName: currentQuizSession.quizName,
            connectedViewers: activeParticipantSocketIds.size,
            receivedAnswers: currentQuizSession.currentQuestion?.receivedAnswerCount || 0,
            nextQuestion: currentQuizSession.questions?.[currentQuizSession.questionIndex] || null,
            scope: GAME_SCOPE,
            serverNow: Date.now(),
            currentQuestion: currentQuizSession.currentQuestion ? questionForAdmin(currentQuizSession.currentQuestion) : null,
            currentVoteCounts: countOptionVotes(currentQuizSession.currentQuestion?.answers || {}),
            lastRound: currentQuizSession.lastRound ?? null,
            quizId: currentQuizSession.quizId,
            quizInstanceId: currentQuizSession.quizInstanceId,
            runId: currentQuizSession.runId,
            questionIndex: currentQuizSession.questionIndex,
            userScores: currentQuizSession.userScores, // Total scores for the quiz
            lastQuestion: lastQuestion ? { id: lastQuestion.question_id, text: lastQuestion.text, correct_option: lastQuestion.correct_option } : null,
            lastQuestionResults: lastQuestionResults, // Results for the last completed question
            totalQuestions: questionsInQuiz.length,
        });

    } catch (err) {
        console.error("Error fetching quiz status:", err);
        res.status(500).json({ error: "Failed to fetch quiz status." });
    }
});

app.get('/api/live/ranking', (req,res) => {
    if (!currentQuizSession.quizId) return res.json(lastFinishedRanking);
    const round = currentQuizSession.currentQuestion;
    res.json({ active:true, runId:currentQuizSession.runId, quizName:currentQuizSession.quizName,
        phase:round ? (Date.now()<round.startsAt?'Preparación':Date.now()<round.endsAt?'Respondiendo':'Recepción de respuestas') : 'Entre rondas',
        overall:Object.entries(currentQuizSession.userScores).map(([userId,row])=>({...row,userId})),
        round:round?calculateRoundResults(round.answers||{},round.correct_option,round.time_limit):lastRoundRanking });
});

// Activation freezes the catalogue in an independent historical run.
app.post('/api/quiz/activate', async (req,res) => {
    if (currentQuizSession.quizId || currentQuizSession.starting || currentQuizSession.finishing) return res.status(409).json({error:'Finalizá la partida actual antes de activar otra.'});
    currentQuizSession.starting = true;
    clearTimeout(legacyFinalTimer);
    finalDeliveryGeneration++;
    try {
        const frozen = await gameHistory.activate(db, req.body.quizId, GAME_SCOPE);
        currentQuizSession = { ...createSession(), ...frozen, totalQuestions: frozen.questions.length };
        lastRoundRanking = [];
        emitToGame('quiz-ready', { quizId: frozen.quizId, name: frozen.quizName, runId: frozen.runId });
        res.json({message:'Cuestionario activado.',runId:frozen.runId});
    } catch(error) {
        currentQuizSession.starting = false;
        res.status(error.status || 500).json({error:error.status ? error.message : 'No se pudo activar el cuestionario.'});
    }
});

// Manually trigger the next question in the active quiz
app.post("/api/quiz/next-question", async (req, res) => {
    if (currentQuizSession.currentQuestion || currentQuizSession.finishing || currentQuizSession.starting) {
        return res.status(409).json({ error: "A round is still active or closing." });
    }
    if (!currentQuizSession.quizId) {
        return res.status(400).json({ error: "No quiz is currently active." });
    }

    currentQuizSession.starting = true;
    try {
        const questionsInQuiz = currentQuizSession.questions;

        if (currentQuizSession.questionIndex >= questionsInQuiz.length) {
            await finishQuiz(false);

            return res.status(200).json({ message: "Quiz finished. Displaying final results." });
        }

        const nextQuestion = structuredClone(questionsInQuiz[currentQuizSession.questionIndex]);
        setQuestionTiming(nextQuestion);
        currentQuizSession.totalQuestions = questionsInQuiz.length;
        // Publish the in-memory question only after its historical snapshot is durable.
        nextQuestion.answers = {}; // Reset answers for the new round
        nextQuestion.receivedAnswerCount = 0; // Initialize received answer count

        // Prepare a clean version of the question for clients (without correct_option)
        const questionForClients = {
            quizId: currentQuizSession.quizId,
            id: nextQuestion.id,
            text: nextQuestion.text,
            options: nextQuestion.options,
            timeLimit: nextQuestion.time_limit,
            scope: GAME_SCOPE,
            serverNow: Date.now(),
            startsAt: nextQuestion.startsAt,
            endsAt: nextQuestion.endsAt,
            roundId: nextQuestion.roundId,
            preparationMs: 2000,
            acceptUntil: nextQuestion.acceptUntil
        };

        await gameHistory.startRound(db, currentQuizSession, nextQuestion, questionForClients);
        nextQuestion.expectedAnswerCount = activeParticipantSocketIds.size;
        if (process.env.QUIZ_CLOSE_ON_ALL_ANSWERS === '1' && nextQuestion.expectedAnswerCount > 0) {
            nextQuestion.awaitingParticipantSockets = new Set(activeParticipantSocketIds);
        }
        currentQuizSession.currentQuestion = nextQuestion;
        lastRoundRanking = [];
        emitToGame("start-question", questionForClients);

        // Send a special event to the control panel with the correct answer
        if (controlPanelSocketId) {
            const questionForControlPanel = {
                ...questionForClients,
                correctOption: nextQuestion.correct_option, // Add the correct option
            };
            io.to(controlPanelSocketId).emit("start-question-control-panel", questionForControlPanel);
        }

        console.log(`--- Question ${nextQuestion.id} started for Quiz ${currentQuizSession.quizId} ---`);
        console.log(`Expecting ${currentQuizSession.currentQuestion.expectedAnswerCount} answers.`);

        // Increment index for the next call
        currentQuizSession.questionIndex++;

        // Set a submission window timeout for the round to end unconditionally
        if (currentQuizSession.submissionWindowTimeout) clearTimeout(currentQuizSession.submissionWindowTimeout);
        const round = nextQuestion;
        currentQuizSession.submissionWindowTimeout = setTimeout(() => {
            if (currentQuizSession.currentQuestion === round) {
                endRound().catch(error => console.error('Round closure failed:', error));
            }
        }, Math.max(0, round.acceptUntil - Date.now()));

        res.status(200).json({ message: `Question ${nextQuestion.id} started.` });

    } catch (err) {
        console.error("Error starting next question:", err);
        res.status(500).json({ error: "Failed to start next question." });
    } finally {
        currentQuizSession.starting = false;
    }
});

function resetQuizSession() {
    if (currentQuizSession.submissionWindowTimeout) { // Clear the new timeout
        clearTimeout(currentQuizSession.submissionWindowTimeout);
    }
    currentQuizSession = createSession();
    console.log("Quiz session state has been reset.");
}

// Both automatic and manual completion persist the end before releasing the session.
async function finishQuiz(manualStop) {
    const session = currentQuizSession;
    if (!session.quizId || session.finishing) return;
    session.finishing = true;
    try {
        const payload = { finalScores: session.userScores, manualStop, scope: GAME_SCOPE, sessionEnded: true, runId: session.runId };
        await gameHistory.finish(db, session, manualStop, payload);
        lastFinishedRanking = {active:false,runId:session.runId,quizName:session.quizName,phase:manualStop?'Detenida':'Finalizada',overall:Object.entries(session.userScores).map(([userId,row])=>({...row,userId})),round:lastRoundRanking,lastRound:session.lastRound??null};
        resetQuizSession();
        const legacyDelay = Math.max(0, (session.roundResultsUntil ?? 0) - Date.now());
        if (!legacyDelay) {
            emitToGame('show-final-results', payload);
            return;
        }
        // Current viewers queue the final ranking. Legacy needs the server to wait.
        io.to(GAME_ROOM).except(LEGACY_ROOM).emit('show-final-results', payload);
        const generation = ++finalDeliveryGeneration;
        clearTimeout(legacyFinalTimer);
        legacyFinalTimer = setTimeout(() => {
            if (generation === finalDeliveryGeneration && !currentQuizSession.quizId && !currentQuizSession.starting) {
                io.to(LEGACY_ROOM).emit('show-final-results', payload);
            }
        }, legacyDelay);
        legacyFinalTimer.unref?.();
    } catch (error) {
        session.finishing = false;
        throw error;
    }
}

app.post('/api/quiz/deactivate', async (req, res) => {
    if (currentQuizSession.currentQuestion?.closing || currentQuizSession.finishing || currentQuizSession.starting) {
        return res.status(409).json({ error: 'Round closure in progress. Retry shortly.' });
    }
    try {
        if (currentQuizSession.currentQuestion) await endRound(true);
        else if (currentQuizSession.quizId) await finishQuiz(true);
        else resetQuizSession();
        res.status(200).json({ message: 'Quiz deactivated successfully.' });
    } catch (error) {
        console.error('Error deactivating quiz:', error);
        res.status(500).json({ error: 'Failed to deactivate quiz.' });
    }
});

const calculateRoundResults = (answers, correctOption, timeLimit) => {
    const roundResults = [];

    for (const userId in answers) {
        const answer = answers[userId];
        const isCorrect = correctOption === answer.selectedOption;

        let points = 0;

        if (answer.selectedOption === -1) { // No answer submitted
            points = 0;
        } else if (isCorrect) {
            // responseTime is now the points (remaining time in ms)
            points = answer.responseTime;
        } else {
            // Incorrect answer, points are negative
            points = -answer.responseTime;
        }

        roundResults.push({
            userId: userId, // Keep internal ID for processing
            twitchUserId: answer.twitchUserId,
            displayName: answer.displayName,
            points: Math.floor(points),
            correct: isCorrect ? 1 : 0, incorrect: isCorrect ? 0 : 1, elapsedMs: answer.elapsedMs
        });
    }

    return roundResults.sort((a, b) => b.points - a.points);
};

const endRound = async (manualStop = false) => {
    if (!currentQuizSession.quizId || !currentQuizSession.currentQuestion || currentQuizSession.currentQuestion.closing) return;
    currentQuizSession.currentQuestion.closing = true;
    await Promise.all([...(currentQuizSession.currentQuestion.pendingAnswers || [])]);

    console.log(`--- Round Ended for Question ${currentQuizSession.currentQuestion.id} ---`);

    const nextScores = structuredClone(currentQuizSession.userScores);
    const answers = currentQuizSession.currentQuestion.answers || {};
    const finalRoundResults = calculateRoundResults(
        answers,
        currentQuizSession.currentQuestion.correct_option,
        currentQuizSession.currentQuestion.time_limit // Pass time_limit
    );

    const optionVoteCounts = countOptionVotes(answers);

    // Use a transaction to ensure all or nothing
    let client;
    try {
        client = await db.getClient();
        await client.query('BEGIN');

        for (const result of finalRoundResults) {
            const answer = answers[result.userId];
            if (!answer) continue;

            // Update total score in memory
            if (!nextScores[result.userId]) {
                nextScores[result.userId] = {
                    score: 0,
                    twitchUserId: result.twitchUserId,
                    displayName: result.displayName
                };
            }
            const total = nextScores[result.userId];
            total.userId = result.userId;
            total.score += result.points;
            total.correct = (total.correct || 0) + (answer.selectedOption === currentQuizSession.currentQuestion.correct_option ? 1 : 0);
            total.incorrect = (total.incorrect || 0) + (answer.selectedOption === currentQuizSession.currentQuestion.correct_option ? 0 : 1);
            total.roundsAnswered = (total.roundsAnswered || 0) + 1;
            total.elapsedTotalMs = (total.elapsedTotalMs || 0) + answer.elapsedMs;
            total.bestRound = total.bestRound == null ? result.points : Math.max(total.bestRound, result.points);

            // Save response to DB
            const responseQuery = `
                INSERT INTO responses(quiz_instance_id, quiz_id, question_id, user_id, selected_option, response_time_ms, score, is_correct)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8);
            `;
            await client.query(responseQuery, [
                currentQuizSession.quizInstanceId,
                currentQuizSession.quizId,
                currentQuizSession.currentQuestion.id,
                result.userId,
                answer.selectedOption,
                answer.elapsedMs,
                result.points,
                result.points > 0
            ]);
        }

        if (currentQuizSession.runId) {
            await client.query('UPDATE game_rounds SET closed_at=clock_timestamp() WHERE id=$1', [currentQuizSession.currentQuestion.roundId]);
            await gameHistory.event(client,currentQuizSession.runId,currentQuizSession.currentQuestion.roundId,'round-end',{
                roundResults:finalRoundResults,userScores:nextScores,correctOption:currentQuizSession.currentQuestion.correct_option,optionVoteCounts
            });
        }
        await client.query('COMMIT');
        currentQuizSession.userScores = nextScores;

    } catch (e) {
        if (client) await client.query('ROLLBACK');
        currentQuizSession.currentQuestion.closing = false;
        throw e;
    } finally {
        if (client) client.release();
    }

    lastRoundRanking = finalRoundResults;
    currentQuizSession.roundResultsUntil = Date.now() + ROUND_RESULTS_DISPLAY_MS;
    const roundResultsPayload = {
        roundResults: finalRoundResults,
        userScores: currentQuizSession.userScores,
        correctOption: currentQuizSession.currentQuestion.correct_option,
        optionVoteCounts
    };
    currentQuizSession.lastRound = { question: questionForAdmin(currentQuizSession.currentQuestion), ...roundResultsPayload };
    emitToGame('round-end', roundResultsPayload);

    currentQuizSession.currentQuestion = null;
    if (currentQuizSession.submissionWindowTimeout) clearTimeout(currentQuizSession.submissionWindowTimeout);
    currentQuizSession.submissionWindowTimeout = null; // Clear the timeout reference
    if (manualStop || currentQuizSession.questionIndex >= currentQuizSession.totalQuestions) await finishQuiz(manualStop);
};

// --- WebSocket (Socket.io) Setup ---
const server = http.createServer(app);
const io = new Server(server, {
    cors: {
        origin: "*",
        methods: ["GET", "POST"]
    }
});

let controlPanelSocketId = null; // To store the socket ID of the control panel
// Single scope today. Future channel isolation must also partition session state and DB ownership.
const GAME_ROOM = `game:${GAME_SCOPE}`;
const LEGACY_ROOM = `legacy:${GAME_SCOPE}`;
const emitToGame = (event, payload) => io.to(GAME_ROOM).emit(event, payload);
const activeParticipantSocketIds = new Set(); // To store socket IDs of active players

async function initializeAnonymousUserTracking() {
    console.log("Initializing anonymous user tracking...");
    try {
        const { rows } = await db.query("SELECT display_name FROM users WHERE twitch_user_id LIKE 'U%' AND display_name LIKE 'User %'");
        for (const row of rows) {
            const match = row.display_name.match(/^User (\d+)$/);
            if (match && match[1]) {
                const num = parseInt(match[1], 10);
                usedAnonymousNumbers.add(num);
            }
        }
        while (usedAnonymousNumbers.has(nextAnonymousNumber)) {
            nextAnonymousNumber++;
        }
        console.log("Anonymous user tracking initialized. Used numbers:", Array.from(usedAnonymousNumbers));
        console.log("Next available anonymous number:", nextAnonymousNumber);
    } catch (error) {
        console.error("Error initializing anonymous user tracking:", error);
    }
}

async function findNextAvailableAnonymousNumber() {
    while (usedAnonymousNumbers.has(nextAnonymousNumber)) {
        nextAnonymousNumber++;
    }
    return nextAnonymousNumber;
}

async function createAnonymousUser(twitchUserId) {
    // Verificar si ya existe
    const existing = await db.query('SELECT id, display_name FROM users WHERE twitch_user_id = $1', [twitchUserId]);
    if (existing.rows.length > 0) {
        // Ya existe, devolver el usuario existente
        return {
            dbUserId: existing.rows[0].id,
            displayName: existing.rows[0].display_name,
            anonymousNumber: parseInt(existing.rows[0].display_name.replace('User ', ''), 10) || null,
        };
    }

    const anonymousNumber = await findNextAvailableAnonymousNumber();
    const displayName = `User ${anonymousNumber}`;

    const { rows } = await db.query(
        'INSERT INTO users(twitch_user_id, display_name) VALUES($1, $2) RETURNING id, display_name',
        [twitchUserId, displayName]
    );
    const newUser = rows[0];

    usedAnonymousNumbers.add(anonymousNumber);
    console.log(`Created anonymous user: ${displayName} (Twitch ID: ${twitchUserId})`);

    return {
        dbUserId: newUser.id,
        displayName: newUser.display_name,
        anonymousNumber: anonymousNumber,
    };
}

async function mergeUsers(anonymousDbUserId, authenticatedDbUserId) {
    console.log(`Merging user ID ${anonymousDbUserId} into ${authenticatedDbUserId}`);
    const client = await db.getClient();
    try {
        await client.query('BEGIN');
        await client.query('UPDATE responses SET user_id = $1 WHERE user_id = $2', [authenticatedDbUserId, anonymousDbUserId]);
        await client.query('DELETE FROM users WHERE id = $1', [anonymousDbUserId]);
        await gameHistory.event(client,currentQuizSession.runId,null,'identity-merged',{fromUserId:anonymousDbUserId,toUserId:authenticatedDbUserId});
        await client.query('COMMIT');
        console.log(`Successfully merged user data in DB.`);
    } catch (e) {
        await client.query('ROLLBACK');
        console.error(`Error merging users in DB:`, e);
    } finally {
        client.release();
    }
}

async function mergeInMemoryData(anonymousDbUserId, authenticatedDbUserId) {
    console.log(`Merging in-memory data for user ID ${anonymousDbUserId} into ${authenticatedDbUserId}`);
    // Obtener el displayName actualizado del usuario autenticado
    let newDisplayName = null;
    try {
        const res = await db.query('SELECT display_name FROM users WHERE id = $1', [authenticatedDbUserId]);
        if (res.rows.length > 0) newDisplayName = res.rows[0].display_name;
    } catch (e) {
        console.error('Error fetching displayName for merge:', e);
    }

    if (currentQuizSession.userScores[anonymousDbUserId]) {
        const anonymousUserData = currentQuizSession.userScores[anonymousDbUserId];
        const existing = currentQuizSession.userScores[authenticatedDbUserId];
        if (!existing) {
            currentQuizSession.userScores[authenticatedDbUserId] = {...anonymousUserData,userId:String(authenticatedDbUserId),displayName:newDisplayName || anonymousUserData.displayName};
        } else {
            for (const field of ['score','correct','incorrect','roundsAnswered','elapsedTotalMs']) existing[field]=(existing[field]||0)+(anonymousUserData[field]||0);
            if (anonymousUserData.bestRound != null) existing.bestRound=existing.bestRound==null?anonymousUserData.bestRound:Math.max(existing.bestRound,anonymousUserData.bestRound);
        }
        // Actualizar el displayName si ya existía
        if (newDisplayName) {
            currentQuizSession.userScores[authenticatedDbUserId].displayName = newDisplayName;
        }
        delete currentQuizSession.userScores[anonymousDbUserId];
    }

    if (currentQuizSession.currentQuestion && currentQuizSession.currentQuestion.answers[anonymousDbUserId]) {
        const answerData = currentQuizSession.currentQuestion.answers[anonymousDbUserId];
        currentQuizSession.currentQuestion.answers[authenticatedDbUserId] = {
            ...answerData,
            displayName: newDisplayName || answerData.displayName
        };
        delete currentQuizSession.currentQuestion.answers[anonymousDbUserId];
    }
}

const findOrCreateUser = async (twitchUserId, displayName) => {
    // This function now primarily deals with authenticated users.
    let userResult = await db.query('SELECT id FROM users WHERE twitch_user_id = $1', [twitchUserId]);

    if (userResult.rows.length > 0) {
        const user = userResult.rows[0];
        await db.query('UPDATE users SET display_name = $1 WHERE id = $2', [displayName, user.id]);
        return user;
    } else {
        const newUserResult = await db.query(
            'INSERT INTO users(twitch_user_id, display_name) VALUES($1, $2) RETURNING id',
            [twitchUserId, displayName]
        );
        return newUserResult.rows[0];
    }
};

io.on("connection", (socket) => {
    socket.join(GAME_ROOM);
    socket.join(LEGACY_ROOM); // Old viewers have no capability handshake.
    socket.on("clock-sync", (reply) => { socket.leave?.(LEGACY_ROOM); if (typeof reply === "function") reply(Date.now()); });
    console.log(`\nA client connected: ${socket.id}`);

    // Add to active participants if not control panel
    if (socket.id !== controlPanelSocketId) { // Initial check, will be updated by register-control-panel
        activeParticipantSocketIds.add(socket.id);
        console.log(`Participant connected: ${socket.id}. Total participants: ${activeParticipantSocketIds.size}`);
    }

    socket.on('register-control-panel', () => {
        // Remove from active participants if it was initially added as one
        if (activeParticipantSocketIds.has(socket.id)) {
            activeParticipantSocketIds.delete(socket.id);
            console.log(`Control Panel ${socket.id} removed from participants. Total participants: ${activeParticipantSocketIds.size}`);
        }
        controlPanelSocketId = socket.id;
        console.log(`Control Panel registered with ID: ${controlPanelSocketId}`);
    });


    // --- Merge user event: opaqueId -> realUserId ---
    socket.on('merge-user', async ({ opaqueId, realUserId }) => {
        try {
            if (!opaqueId || !realUserId) return;
            // Buscar o crear usuario anónimo
            let anonUserRes = await db.query('SELECT id FROM users WHERE twitch_user_id = $1', [opaqueId]);
            if (anonUserRes.rows.length === 0) {
                const anon = await createAnonymousUser(opaqueId);
                anonUserRes = { rows: [{ id: anon.dbUserId }] };
            }
            // Buscar o crear usuario autenticado
            let realUserRes = await db.query('SELECT id FROM users WHERE twitch_user_id = $1', [realUserId]);
            if (realUserRes.rows.length === 0) {
                const displayName = await getTwitchDisplayName(realUserId);
                const newUser = await db.query(
                    'INSERT INTO users(twitch_user_id, display_name) VALUES($1, $2) RETURNING id',
                    [realUserId, displayName]
                );
                realUserRes = { rows: [{ id: newUser.rows[0].id }] };
            }
            const anonDbUserId = anonUserRes.rows[0].id;
            const realDbUserId = realUserRes.rows[0].id;
            if (anonDbUserId === realDbUserId) {
                console.log('merge-user: Los IDs ya son iguales, nada que fusionar.');
                return;
            }
            await mergeUsers(anonDbUserId, realDbUserId);
            mergeInMemoryData(anonDbUserId, realDbUserId);
            console.log(`merge-user: Datos fusionados de ${opaqueId} -> ${realUserId}`);
        } catch (err) {
            console.error('merge-user: Error al fusionar usuarios:', err);
        }
    });

    socket.on('question-presented', async (data = {}) => {
        const round=currentQuizSession.currentQuestion;
        const order=gameHistory.optionOrder(data.optionOrder);
        if (!round || round.closing || data.roundId!==round.roundId || !order || typeof data.twitchUserId!=='string') return;
        try {
            await gameHistory.event(db,currentQuizSession.runId,round.roundId,'question-presented',{
                twitchUserId:data.twitchUserId.slice(0,256),optionOrder:order,
                clientStartedAt:typeof data.clientStartedAt==='number'?data.clientStartedAt:null
            });
        } catch(error) { console.error('Presentation history failed:',error.code||error.name); }
    });

    socket.on('submit-answer', async (data) => {
        const roundAtReceipt = currentQuizSession.currentQuestion;
        const adapted = normalizeAnswer(data, roundAtReceipt);
        if (adapted.ignored) return; // Missing legacy telemetry is not a suspicious-answer failure.
        data = adapted.data;
        if (adapted.protocol === 'legacy_remaining_ms') socket.join(LEGACY_ROOM);
        else socket.leave?.(LEGACY_ROOM);
        const receivedAt = Date.now(); // Capture before any identity lookup or database I/O.
        const observation = auditSnapshot(currentQuizSession, data, socket.id, receivedAt);
        if (adapted.metadata.inferredFields.includes('roundId')) observation.submittedRoundId = null;
        if (adapted.metadata.inferredFields.includes('elapsedMs')) observation.declaredElapsed = {
            source: 'responseTime', remainingMs: adapted.metadata.reportedRemainingMs, inferredElapsedMs: data.elapsedMs
        };
        const knownUser = socketUserMap.get(socket.id);
        const audit = options => recordSuspiciousAnswer(db, observation, { userId: knownUser?.dbUserId ?? null, ...options });
        let releasePending;
        let completedRound;
        try {
            const { questionId, selectedOption, twitchUserId, elapsedMs, roundId } = data;
            const round = currentQuizSession.currentQuestion;
            const timing = answerTiming(round, receivedAt, elapsedMs, roundId);
            if (!timing || !Number.isInteger(selectedOption) || selectedOption < 0 || selectedOption > 3 || typeof twitchUserId !== 'string' || !twitchUserId) {
                void audit();
                return;
            }
            const responseTime = timing.remainingMs; // Validated local duration: network transit does not subtract points.

            // --- Validations ---
            if (responseTime === 0 || selectedOption === -1) {
                return;
            }
            if (!currentQuizSession.quizId || !currentQuizSession.currentQuestion || currentQuizSession.currentQuestion.id !== questionId) {
                void audit();
                return; // Answer is not for the current question, or no quiz/question active, ignore.
            }

            let resolvePending;
            const pending = new Promise(resolve => { resolvePending = resolve; });
            (round.pendingAnswers ||= new Set()).add(pending);
            releasePending = () => { round.pendingAnswers.delete(pending); resolvePending(); };

            // --- User Identification and Merging Logic ---
            const isAnonymous = typeof twitchUserId === 'string' && twitchUserId.startsWith('U');
            const socketId = socket.id;
            let session = socketUserMap.get(socketId);
            let dbUserId;
            let finalDisplayName;

            // Fetch real display name if not anonymous
            const realDisplayName = isAnonymous ? null : await getTwitchDisplayName(twitchUserId);

            if (session) { // User has an existing session on this socket
                dbUserId = session.dbUserId;
                finalDisplayName = (await db.query('SELECT display_name FROM users WHERE id = $1', [dbUserId])).rows[0].display_name;

                // --- MERGE SCENARIO ---
                // Check if a previously anonymous user has now authenticated
                if (session.isAnonymous && !isAnonymous) {
                    console.log(`User with socket ${socketId} has authenticated. Merging...`);
                    const authUser = await findOrCreateUser(twitchUserId, realDisplayName);

                    // Perform the merge if the DB IDs are different
                    if (session.dbUserId !== authUser.id) {
                        await mergeUsers(session.dbUserId, authUser.id);
                        mergeInMemoryData(session.dbUserId, authUser.id);
                    }

                    // Release the anonymous number
                    usedAnonymousNumbers.delete(session.anonymousNumber);
                    nextAnonymousNumber = Math.min(nextAnonymousNumber, session.anonymousNumber);

                    // Update the session to reflect authenticated state
                    session.isAnonymous = false;
                    session.dbUserId = authUser.id;
                    session.anonymousNumber = null;
                    socketUserMap.set(socketId, session);

                    dbUserId = authUser.id;
                    finalDisplayName = realDisplayName;
                    console.log(`Merge complete for ${realDisplayName}.`);
                }
            } else { // First answer from this user on this socket
                if (isAnonymous) {
                    const { dbUserId: anonDbUserId, displayName: anonDisplayName, anonymousNumber } = await createAnonymousUser(twitchUserId);
                    dbUserId = anonDbUserId;
                    finalDisplayName = anonDisplayName;
                    socketUserMap.set(socketId, { dbUserId, isAnonymous: true, anonymousNumber });
                } else {
                    const authUser = await findOrCreateUser(twitchUserId, realDisplayName);
                    dbUserId = authUser.id;
                    finalDisplayName = realDisplayName;
                    socketUserMap.set(socketId, { dbUserId, isAnonymous: false, anonymousNumber: null });
                }
            }

            // Identity lookup is asynchronous: the round may have closed while it ran.
            if (currentQuizSession.currentQuestion !== round) {
                void audit({ userId: dbUserId, displayName: finalDisplayName, reasons: ['round_closed_during_identity_lookup'] });
                return;
            }

            // Check if user has already answered this question
            if (currentQuizSession.currentQuestion.answers[dbUserId]) {
                void audit({ userId: dbUserId, displayName: finalDisplayName, reasons: ['duplicate_answer'] });
                return; // User already answered, ignore.
            }

            const stored = await gameHistory.saveAnswer(db,currentQuizSession,round,dbUserId,finalDisplayName,data,timing,receivedAt,adapted.metadata);
            if (!stored) {
                void audit({ userId:dbUserId, displayName:finalDisplayName, reasons:['duplicate_answer'] });
                return;
            }
            // Store answer in memory for quick processing
            currentQuizSession.currentQuestion.answers[dbUserId] = {
                selectedOption,
                elapsedMs: timing.elapsedMs,
                responseTime,
                twitchUserId, // Keep original twitchUserId for this answer
                displayName: finalDisplayName
            };
            currentQuizSession.currentQuestion.receivedAnswerCount++;
            void audit({ accepted: true, userId: dbUserId, displayName: finalDisplayName });

            // --- Real-time update for control panel ---
            if (currentQuizSession.currentQuestion) {
                const liveResults = calculateRoundResults(
                    currentQuizSession.currentQuestion.answers,
                    currentQuizSession.currentQuestion.correct_option
                );

                const voteCounts = countOptionVotes(currentQuizSession.currentQuestion.answers);

                if (controlPanelSocketId) {
                    io.to(controlPanelSocketId).emit("live-round-update", {
                        roundResults: liveResults,
                        voteCounts: voteCounts
                    });
                } else {
                    console.warn("Control Panel not registered. Cannot send live-round-update.");
                }
            }

            console.log(`Answer received from ${finalDisplayName} (Twitch: ${twitchUserId}). Answers received: ${currentQuizSession.currentQuestion.receivedAnswerCount}/${currentQuizSession.currentQuestion.expectedAnswerCount}`);

            if (round.awaitingParticipantSockets?.delete(socket.id) && round.awaitingParticipantSockets.size === 0) {
                completedRound = round;
            }
        } catch (error) {
            void audit({ reasons: ['answer_processing_error'] });
            console.error('Answer processing failed:', error.code || error.name);
        } finally {
            releasePending?.();
            if (completedRound && currentQuizSession.currentQuestion === completedRound) {
                await endRound().catch(error => console.error('Early round closure failed:', error));
            }
        }
    });

    socket.on("disconnect", () => {
        console.log(`Client disconnected: ${socket.id}`);

        // --- User Session Cleanup ---
        const session = socketUserMap.get(socket.id);
        if (session && session.isAnonymous) {
            usedAnonymousNumbers.delete(session.anonymousNumber);
            nextAnonymousNumber = Math.min(nextAnonymousNumber, session.anonymousNumber);
            console.log(`Released anonymous number ${session.anonymousNumber}. Next available: ${nextAnonymousNumber}`);
        }
        socketUserMap.delete(socket.id);
        // --- End User Session Cleanup ---

        if (socket.id === controlPanelSocketId) {
            controlPanelSocketId = null;
            console.log("Control Panel disconnected. controlPanelSocketId cleared.");
        } else {
            activeParticipantSocketIds.delete(socket.id);
            console.log(`Participant disconnected: ${socket.id}. Total participants: ${activeParticipantSocketIds.size}`);
        }
    });

});





// --- Server Initialization ---
const PORT = process.env.PORT || 8080;
server.listen(PORT, process.env.HOST || '0.0.0.0', () => {
    console.log(`✅ Backend running on port ${PORT}`);
    initializeAnonymousUserTracking();
});

module.exports = { app, server };
