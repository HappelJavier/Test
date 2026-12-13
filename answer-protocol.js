// Compatibility at the boundary: old clients send remaining milliseconds; new ones send elapsedMs.
// Never replace an explicitly supplied modern value, even if it is malformed.
const owns = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
function normalizeAnswer(input, round) {
    const raw = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    const data = { ...raw };
    const modern = owns(raw, 'elapsedMs');
    const protocol = modern ? 'local_elapsed_ms' : 'legacy_remaining_ms';
    const missingCore = ['questionId', 'selectedOption', 'twitchUserId'].some(key => !owns(raw, key));
    const missingTiming = !modern && !owns(raw, 'responseTime');
    // Old viewers submit -1 on expiry; this is absence of an answer, not an anomaly.
    const noAnswer = raw.selectedOption === -1 || (!modern && raw.responseTime === 0);
    const ignored = missingCore || missingTiming || noAnswer || (!round && !owns(raw, 'roundId'));
    const inferredFields = [];
    if (!modern && round && typeof raw.responseTime === 'number' && Number.isFinite(raw.responseTime)) {
        data.elapsedMs = Number(round.time_limit) * 1000 - raw.responseTime;
        inferredFields.push('elapsedMs');
    }
    if (!owns(raw, 'roundId') && round) {
        data.roundId = round.roundId;
        inferredFields.push('roundId');
    }
    const metadata = {
        protocol, inferredFields,
        missingOptionalFields: ['optionOrder', 'clientStartedAt', 'clientSentAt'].filter(key => !owns(raw, key)),
        ...(protocol === 'legacy_remaining_ms' && Number.isFinite(raw.responseTime) ? { reportedRemainingMs: raw.responseTime } : {})
    };
    return { data, protocol, ignored, metadata };
}
module.exports = { normalizeAnswer };
