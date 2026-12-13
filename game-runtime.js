const { randomUUID } = require('node:crypto');
// A single global scope for testing. Never trust a client-provided channel as authorization.
const GAME_SCOPE = 'global';
const PREPARATION_MS = 2000;
function createSession() {
    return { scope: GAME_SCOPE, quizId: null, quizInstanceId: null, questionIndex: 0,
        userScores: {}, currentQuestion: null, submissionWindowTimeout: null, finishing: false };
}
function setQuestionTiming(question, now = Date.now()) {
    const duration = Number(question.time_limit) * 1000;
    if (!Number.isFinite(duration) || duration <= 0) throw new Error('Invalid question duration');
    const configuredGrace = Number(process.env.ANSWER_GRACE_MS ?? 10000);
    const grace = Number.isFinite(configuredGrace) && configuredGrace >= 0 ? configuredGrace : 10000;
    question.roundId = randomUUID();
    question.startsAt = now + PREPARATION_MS;
    question.endsAt = question.startsAt + duration;
    question.acceptUntil = question.endsAt + grace;
}
// Client elapsed time preserves the full answering window despite delivery latency.
// Bounds and a round identifier limit abuse, but cannot authenticate a browser's clock.
function answerTiming(question, receivedAt, elapsedMs, roundId) {
    if (!question || question.closing || roundId !== question.roundId ||
        receivedAt < question.startsAt || receivedAt >= question.acceptUntil) return null;
    const duration = Number(question.time_limit) * 1000;
    if (typeof elapsedMs !== 'number' || !Number.isFinite(elapsedMs) || elapsedMs < 0 || elapsedMs >= duration) return null;
    return { remainingMs: Math.floor(duration - elapsedMs), elapsedMs: Math.floor(elapsedMs) };
}

module.exports = { GAME_SCOPE, createSession, setQuestionTiming, answerTiming };
