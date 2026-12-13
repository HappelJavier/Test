// Audit evidence is observational. Client measurements and identity are not authenticated here.
const DEFAULT_THRESHOLD_MS = 2000;
function thresholdMs(value = process.env.SUSPICIOUS_DRIFT_MS) {
    const parsed = Number(value ?? DEFAULT_THRESHOLD_MS);
    return Number.isInteger(parsed) && parsed >= 0 && parsed <= 2147483647 ? parsed : DEFAULT_THRESHOLD_MS;
}
const finite = value => typeof value === 'number' && Number.isFinite(value);
const shortText = value => typeof value === 'string' ? value.slice(0, 256) : value == null ? null : ['number', 'boolean'].includes(typeof value) ? String(value) : `[${typeof value}]`;
function timestamp(value) {
    if (!finite(value) || Math.abs(value) > 8640000000000000) return null;
    return new Date(value);
}
function snapshot(session, data, socketId, receivedAt, threshold = thresholdMs()) {
    const round = session.currentQuestion;
    const clientElapsed = finite(data.elapsedMs) ? data.elapsedMs : null;
    const serverElapsed = round && finite(round.startsAt) ? receivedAt - round.startsAt : null;
    const drift = serverElapsed !== null && clientElapsed !== null ? serverElapsed - clientElapsed : null;
    const reasons = [];
    if (!round) reasons.push('no_active_round');
    else {
        if (data.roundId !== round.roundId) reasons.push('round_mismatch');
        if (data.questionId !== round.id) reasons.push('question_mismatch');
        if (round.closing) reasons.push('round_closing');
        if (receivedAt < round.startsAt || receivedAt >= round.acceptUntil) reasons.push('outside_submission_window');
        if (clientElapsed === null || clientElapsed < 0 || clientElapsed >= Number(round.time_limit) * 1000) reasons.push('invalid_elapsed');
    }
    if (!Number.isInteger(data.selectedOption) || data.selectedOption < 0 || data.selectedOption > 3) reasons.push('invalid_option');
    if (typeof data.twitchUserId !== 'string' || !data.twitchUserId) reasons.push('invalid_identity');
    if (drift !== null && Math.abs(drift) > threshold) reasons.push('clock_drift');
    return {
        scope: session.scope || 'global', quizId: session.quizId, quizInstanceId: session.quizInstanceId,
        roundId: round?.roundId || null, submittedRoundId: shortText(data.roundId),
        twitchUserId: shortText(data.twitchUserId), socketId: shortText(socketId),
        questionId: round?.id || null, submittedQuestionId: shortText(data.questionId),
        questionText: round?.text || null, questionOptions: round?.options || null,
        selectedOption: finite(data.selectedOption) ? data.selectedOption : shortText(data.selectedOption),
        answerText: Number.isInteger(data.selectedOption) ? round?.options?.[data.selectedOption] ?? null : null,
        clientElapsed, declaredElapsed: finite(data.elapsedMs) ? data.elapsedMs : shortText(data.elapsedMs),
        serverElapsed, drift, threshold, startedAt: timestamp(round?.startsAt), receivedAt: new Date(receivedAt),
        clientStartedAt: timestamp(data.clientStartedAt), clientSentAt: timestamp(data.clientSentAt), reasons
    };
}
async function recordSuspiciousAnswer(db, observation, { accepted = false, userId = null, displayName = null, reasons = [] } = {}) {
    const allReasons = [...new Set([...observation.reasons, ...reasons])];
    if (!allReasons.length) return;
    const o = observation;
    // Only bounded scalar input is recorded, never the entire socket payload or auth tokens.
    const values = [o.scope, o.quizId, o.quizInstanceId, o.roundId, o.submittedRoundId,
        userId, o.twitchUserId, displayName, o.socketId, o.questionId, o.submittedQuestionId,
        o.questionText, JSON.stringify(o.questionOptions), JSON.stringify(o.selectedOption), o.answerText,
        o.clientElapsed, JSON.stringify(o.declaredElapsed), o.serverElapsed, o.drift, o.threshold,
        o.startedAt, o.receivedAt, o.clientStartedAt, o.clientSentAt, allReasons, accepted];
    try {
        await db.query(`INSERT INTO suspicious_answers (
            scope, quiz_id, quiz_instance_id, round_id, submitted_round_id,
            user_id, twitch_user_id, display_name, socket_id, question_id, submitted_question_id,
            question_text, question_options, selected_option, answer_text,
            client_elapsed_ms, declared_elapsed, server_elapsed_ms, drift_ms, threshold_ms,
            question_started_at, received_at, client_started_at, client_sent_at, reasons, accepted
        ) VALUES (${values.map((_, index) => '$' + (index + 1)).join(', ')})`, values);
    } catch (error) {
        // An audit write failure must not reject a valid answer or produce an unhandled rejection.
        console.error('Suspicious-answer audit write failed:', error.code || error.name);
    }
}
module.exports = { thresholdMs, snapshot, recordSuspiciousAnswer };
