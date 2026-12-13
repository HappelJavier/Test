let twitch = window.Twitch.ext;
// --- User Identification ---
// Guardar el opaque ID en localStorage para persistencia entre recargas
let opaqueId = localStorage.getItem('twitchOpaqueId') || `U_${Math.random().toString(36).substring(2, 9)}`;
localStorage.setItem('twitchOpaqueId', opaqueId);
let authData = { userId: opaqueId };
let currentQuestionId = null;
let startTime = 0;
let countdownInterval = null;
let quizEndTimeout = null; // To store the timeout for quiz-end screen reset

// --- DOM Elements ---
const waitingContainer = document.getElementById('waiting-container');
const triviaContainer = document.getElementById('trivia-container');
const questionText = document.getElementById('question-text');
const resultsContainer = document.getElementById('results-container');
const leaderboardList = document.getElementById('leaderboard');
const correctOptionsInfo = document.getElementById('correct-options-info');
const overallLeaderboard = document.getElementById('overall-leaderboard');
const resultsContent = document.getElementById('results-content');
const resultsTitle = document.getElementById('results-title');
// New elements for the redesigned trivia screen
const interactiveArea = document.getElementById('interactive-area');
const optionsGrid = document.getElementById('options-grid');
const timerText = document.getElementById('timer-text');


// --- Socket.io Connection ---
const socket = io("https://trivia-service-f0x2.onrender.com/");

//const socket = io("http://localhost:8080/");

socket.on("connect", () => {
    console.log("Connected to backend with ID:", socket.id);
});

// --- Twitch Extension Auth ---
window.Twitch.ext.onAuthorized((auth) => {
    console.log("AuthData received:", auth);
    if (auth != null) {
        authData = auth;
    }
    const viewerId = window.Twitch.ext.viewer.id;
    console.log("Viewer ID inicial:", viewerId);

    // Guardar siempre el opaqueId más reciente
    if (auth && auth.userId && auth.userId.startsWith('U_')) {
        opaqueId = auth.userId;
        localStorage.setItem('twitchOpaqueId', opaqueId);
    }

    // Si el ID no es numérico → mostrar botón
    if (!/^\d+$/.test(viewerId)) {
        const btn = document.getElementById("idShareButton");
        btn.classList.remove("hidden");
        btn.addEventListener("click", () => {
            console.log("Solicitando ID Sharing...");
            // Guardar el opaqueId actual antes de pedir permisos
            localStorage.setItem('lastOpaqueId', opaqueId);
            window.Twitch.ext.actions.requestIdShare();

            // Revisa más tarde si el viewer.id cambió
            setTimeout(() => {
                const updatedViewerId = window.Twitch.ext.viewer.id;
                console.log("Viewer ID luego de request:", updatedViewerId);

                if (/^\d+$/.test(updatedViewerId)) {
                    console.log("✅ Usuario compartió su ID real:", updatedViewerId);
                    btn.classList.add("hidden");
                    // El merge se hará tras el refresh
                    authData.userId = updatedViewerId;
                    localStorage.setItem('twitchOpaqueId', opaqueId);
                } else {
                    console.log("❌ Usuario no compartió su ID (sigue opaque).");
                }
            }, 3000);
        });
    } else {
        console.log("✅ Ya tenemos userId real:", viewerId);
        // Si hay un lastOpaqueId guardado, hacer merge automáticamente
        const lastOpaqueId = localStorage.getItem('lastOpaqueId');
        if (lastOpaqueId && lastOpaqueId !== viewerId) {
            socket.emit('merge-user', {
                opaqueId: lastOpaqueId,
                realUserId: viewerId
            });
            localStorage.removeItem('lastOpaqueId');
        } else if (opaqueId && opaqueId.startsWith('U_') && opaqueId !== viewerId) {
            socket.emit('merge-user', {
                opaqueId: opaqueId,
                realUserId: viewerId
            });
        }
        authData.userId = viewerId;
        localStorage.setItem('twitchOpaqueId', opaqueId);
    }
});


// --- UI Helper Functions ---
function showScreen(screen) {
    [waitingContainer, triviaContainer, resultsContainer].forEach(container => {
        container.classList.add('hidden');
    });
    if (screen) {
        screen.classList.remove('hidden');
    }
}

/**
 * Shuffles array in-place.
 * @param {Array} array items An array containing the items.
 */
function shuffle(array) {
    let currentIndex = array.length, randomIndex;

    // While there remain elements to shuffle.
    while (currentIndex != 0) {

        // Pick a remaining element.
        randomIndex = Math.floor(Math.random() * currentIndex);
        currentIndex--;

        // And swap it with the current element.
        [array[currentIndex], array[randomIndex]] = [
            array[randomIndex], array[currentIndex]];
    }

    return array;
}

// --- Game Logic ---

socket.on("quiz-ready", (data) => {
    // If there's a pending quiz-end timeout, clear it
    if (quizEndTimeout) {
        clearTimeout(quizEndTimeout);
        quizEndTimeout = null;
        console.log("Cleared quiz-end timeout due to new quiz-ready event.");
    }
    showScreen(waitingContainer);
    waitingContainer.innerHTML = `<h2>¡Prepárate!</h2><p>El quiz "${data.name}" va a comenzar...</p>`;
});

socket.on("start-question", (data) => {
    const { quizId, id, text, options, timeLimit } = data;
    currentQuestionId = id;

    showScreen(triviaContainer);
    questionText.textContent = text;
    interactiveArea.classList.add('hidden');

    if (countdownInterval) cancelAnimationFrame(countdownInterval);

    const timerFill = document.getElementById("timer-fill");
    const timerText = document.getElementById("timer-text");
    timerFill.setAttribute("d", "");
    timerText.textContent = "";

    setTimeout(() => {
        console.log(data)

        interactiveArea.classList.remove('hidden');

        // Create an array of objects with original index
        const optionsWithOriginalIndex = options.map((optionText, index) => ({
            text: optionText,
            originalIndex: index
        }));

        // Shuffle the array
        shuffle(optionsWithOriginalIndex);

        const optionButtons = optionsGrid.querySelectorAll('.option-btn');
        optionButtons.forEach((btn, idx) => {
            const shuffledOption = optionsWithOriginalIndex[idx];
            btn.textContent = shuffledOption.text;
            btn.dataset.optionIndex = shuffledOption.originalIndex;
            btn.disabled = false;
            btn.classList.remove('selected', 'correct', 'incorrect');
            if (idx === 1 || idx === 3) {
                btn.style.flexFlow = 'row-reverse';
            }
        });

        let start = performance.now();

        function polarToCartesian(cx, cy, r, angleDeg) {
            const angleRad = (angleDeg - 90) * Math.PI / 180.0;
            return {
                x: cx + r * Math.cos(angleRad),
                y: cy + r * Math.sin(angleRad)
            };
        }

        function describeArc(cx, cy, r, startAngle, endAngle) {
            // Limitar a < 360°
            if (endAngle - startAngle >= 360) endAngle = 359.999;

            const start = polarToCartesian(cx, cy, r, endAngle);
            const end = polarToCartesian(cx, cy, r, startAngle);
            const largeArcFlag = endAngle - startAngle <= 180 ? "0" : "1";
            return [
                `M ${cx} ${cy}`,
                `L ${start.x} ${start.y}`,
                `A ${r} ${r} 0 ${largeArcFlag} 0 ${end.x} ${end.y}`,
                "Z"
            ].join(" ");
        }

        function animate(now) {
            // Ensure this animation is for the currently active question
            if (data.id !== currentQuestionId) {
                console.log(`Skipping old question animation. Expected: ${currentQuestionId}, Received: ${data.id}`);
                cancelAnimationFrame(countdownInterval); // Stop the old animation loop
                return;
            }

            const elapsed = (now - start) / 1000;
            const timeLeft = Math.max(timeLimit - elapsed, 0);
            const progress = elapsed / timeLimit; // 0 → 1
            const angle = progress * 360;

            if (angle >= 360) {
                // Cuando llegue al final, mostrar círculo completo
                timerFill.setAttribute("d", describeArc(50, 50, 45, 0, 359.999));
            } else {
                timerFill.setAttribute("d", describeArc(50, 50, 45, 0, angle));
            }

            //timerText.textContent = Math.ceil(timeLeft);
            timerText.textContent = timeLeft.toFixed(3);


            if (timeLeft > 0) {
                countdownInterval = requestAnimationFrame(animate);
            } else {
                optionsGrid.querySelectorAll('.option-btn').forEach(btn => btn.disabled = true);
                // Automatically submit a "no answer" if time runs out and user hasn't answered
                if (!currentQuestionId) return; // No active question
                const hasAnswered = optionsGrid.querySelector('.option-btn.selected');
                if (!hasAnswered) {
                    console.log("Time ran out, submitting no answer.");
                    socket.emit("submit-answer", {
                        questionId: currentQuestionId,
                        selectedOption: -1, // -1 indicates no answer
                        responseTime: timeLimit, // Use full time limit as response time
                        twitchUserId: authData.userId
                    });
                }
            }
        }

        countdownInterval = requestAnimationFrame(animate);

    }, 2000);
});








socket.on("round-end", (data) => {
    const { roundResults, userScores, correctOption, optionVoteCounts } = data; // Get optionVoteCounts
    clearInterval(countdownInterval); // Assuming countdownInterval is for the question timer



    // Highlight correct option and prepare for animation
    const optionButtons = optionsGrid.querySelectorAll('.option-btn');
    optionButtons.forEach((btn, index) => {
        btn.disabled = true; // Disable all buttons
        btn.classList.remove('incorrect'); // Remove previous states
        if (parseInt(btn.dataset.optionIndex, 10) === correctOption) {
            btn.classList.add('correct'); // Highlight correct answer
        }
    });

    const correctOptionButton = optionsGrid.querySelector(`[data-option-index="${correctOption}"]`);
    if (correctOptionButton) {
        correctOptionsInfo.textContent = `La respuesta correcta era: "${correctOptionButton.textContent}"`;
    } else {
        correctOptionsInfo.textContent = `La respuesta correcta era: Opción ${correctOption + 1}`;
    }

    // --- Option Button Animations and Vote Counts ---
    const totalVotes = Object.values(optionVoteCounts).reduce((sum, count) => sum + count, 0);

    optionButtons.forEach((btn, index) => {
        const originalIndex = parseInt(btn.dataset.optionIndex, 10);
        const voteCount = optionVoteCounts[originalIndex] || 0;
        const percentage = totalVotes > 0 ? (voteCount / totalVotes) * 100 : 0;

        // Create vote count display
        const voteCountSpan = document.createElement('span');
        voteCountSpan.className = 'vote-count';
        voteCountSpan.textContent = `${voteCount} votos`;

        // Create vote count display
        const asnwerSpan = document.createElement('span');
        asnwerSpan.className = 'vote-count';
        asnwerSpan.textContent = `${btn.textContent}`;

        // Create progress bar
        const progressBarContainer = document.createElement('div');
        progressBarContainer.className = 'progress-bar-container';
        const progressBarFill = document.createElement('div');
        progressBarFill.className = 'progress-bar-fill';
        progressBarContainer.appendChild(progressBarFill);

        // For left-side options (index 0 and 2), set transform-origin to right and flip horizontally
        if (index === 0 || index === 2) {

            voteCountSpan.style.paddingRight = '50px';
            progressBarContainer.style.flexFlow = 'row-reverse';
            progressBarContainer.style.transformOrigin = 'right center';
        } else {
            voteCountSpan.style.paddingLeft = '50px';
        }

        // Append elements to button
        btn.innerHTML = ''; // Clear existing text
        btn.appendChild(asnwerSpan);
        btn.appendChild(voteCountSpan);

        btn.appendChild(progressBarContainer);

        // Animate progress bar
        setTimeout(() => {
            progressBarFill.style.width = `${percentage}%`;
        }, 100); // Small delay to ensure DOM is ready for animation

    });

    // Delay showing results container and animations
    setTimeout(() => {
        // Hide trivia container immediately
        triviaContainer.classList.add('hidden');
        showScreen(resultsContainer);
        resultsTitle.textContent = "Resultados";
        resultsContent.style.display = 'flex'; // Set to flex for two columns
        resultsContent.innerHTML = `
             <div class="column-overlay">
                 <h3>Resultados de la Ronda</h3>
                 <ul id="leaderboard"></ul>
             </div>
             <div class="column-overlay">
                 <h3>Puntuación General</h3>
                 <ul id="overall-leaderboard"></ul>
             </div>
         `;
        const newLeaderboardList = document.getElementById('leaderboard');
        const newOverallLeaderboard = document.getElementById('overall-leaderboard');

        // Populate Round Results
        if (roundResults && roundResults.length > 0) {
            const top5 = roundResults.slice(0, 5);
            const currentUserTwitchId = authData.userId;
            let userResultInRound = null;
            let userRankInRound = -1;

            roundResults.forEach((result, index) => {
                if (result.twitchUserId === currentUserTwitchId) {
                    userResultInRound = result;
                    userRankInRound = index + 1;
                }
            });

            let userInTop5 = false;
            top5.forEach((entry, index) => {
                const li = document.createElement('li');
                li.textContent = `#${index + 1} ${entry.displayName}: ${entry.points} pts`;
                if (entry.twitchUserId === currentUserTwitchId) {
                    li.classList.add('highlight');
                    userInTop5 = true;
                }
                newLeaderboardList.appendChild(li);
            });

            if (userResultInRound && !userInTop5) {
                if (top5.length === 5) {
                    const separator = document.createElement('li');
                    separator.textContent = '...';
                    separator.classList.add('separator');
                    newLeaderboardList.appendChild(separator);
                }
                const li = document.createElement('li');
                li.classList.add('highlight');
                li.textContent = `#${userRankInRound} ${userResultInRound.displayName}: ${userResultInRound.points} pts`;
                newLeaderboardList.appendChild(li);
            }
        } else {
            newLeaderboardList.innerHTML = '<li>Nadie respondió.</li>';
        }

        // Populate Overall Scores
        if (userScores) {
            const sortedOverall = Object.values(userScores).sort((a, b) => b.score - a.score);
            const top5Overall = sortedOverall.slice(0, 5);

            if (top5Overall.length > 0) {
                top5Overall.forEach((entry, index) => {
                    const li = document.createElement('li');
                    li.textContent = `#${index + 1} ${entry.displayName}: ${entry.score} pts`;
                    if (entry.twitchUserId === authData.userId) {
                        li.classList.add('highlight');
                    }
                    newOverallLeaderboard.appendChild(li);
                });
            } else {
                newOverallLeaderboard.innerHTML = '<li>No hay puntajes.</li>';
            }
        }


    }, 4000); // End of setTimeout for results display


});
socket.on("show-final-results", (data) => {
    const { finalScores } = data;
    showScreen(resultsContainer);

    resultsTitle.textContent = "Resultados Finales";
    resultsContent.innerHTML = ''; // Clear the two-column layout
    resultsContent.style.display = 'block'; // Set to block for single column centering
    correctOptionsInfo.innerHTML = '';

    const finalLeaderboard = document.createElement('ul');
    finalLeaderboard.className = 'leaderboard-panel single-column'; // Add new class for styling

    if (finalScores && Object.keys(finalScores).length > 0) {
        const sortedScores = Object.values(finalScores).sort((a, b) => b.score - a.score);

        sortedScores.forEach((entry, index) => {
            const li = document.createElement('li');
            li.textContent = `#${index + 1} ${entry.displayName}: ${entry.score} pts`;
            if (entry.twitchUserId === authData.userId) {
                li.classList.add('highlight');
            }
            finalLeaderboard.appendChild(li);
        });
    } else {
        finalLeaderboard.innerHTML = '<li>No hubo puntajes finales.</li>';
    }
    resultsContent.appendChild(finalLeaderboard);
});

socket.on("quiz-end", (data) => {
    // This is now only called when the streamer manually stops the quiz.
    // Clear any existing timeout to prevent multiple timeouts
    if (quizEndTimeout) clearTimeout(quizEndTimeout);

    quizEndTimeout = setTimeout(() => {
        showScreen();
        //waitingContainer.innerHTML = `<h2>TriviaQuest</h2><p>Esperando que el streamer inicie una trivia...</p>`;
        //waitingContainer.innerHTML = `<div></div>`;
        quizEndTimeout = null; // Clear the reference after execution
    }, 8000); // Show final results for 8 seconds before resetting
});


// --- User Interaction ---
optionsGrid.addEventListener('click', (event) => {
    if (event.target.classList.contains('option-btn')) {
        const selectedButton = event.target;
        const allButtons = optionsGrid.querySelectorAll('.option-btn');

        if (selectedButton.disabled) return; // Already answered or time is up

        // Stop the timer animation
        if (countdownInterval) cancelAnimationFrame(countdownInterval);

        // Calculate points based on remaining time
        const remainingTime = parseFloat(timerText.textContent); // Get the current displayed time
        const points = Math.max(0, Math.floor(remainingTime * 1000)); // Convert to integer milliseconds for points

        const selectedOption = parseInt(selectedButton.dataset.optionIndex, 10);

        allButtons.forEach(btn => btn.disabled = true);
        selectedButton.classList.add('selected');

        socket.emit("submit-answer", {
            questionId: currentQuestionId,
            selectedOption,
            responseTime: points, // Send points as responseTime
            twitchUserId: authData.userId
        });
    }
});

// Initialize with the waiting screen
//showScreen(waitingContainer);