const test = require('node:test');
const assert = require('node:assert/strict');
const { snapshot, thresholdMs, recordSuspiciousAnswer } = require('../answer-audit');
const round = { id: 4, text: 'Question?', options: ['A', 'B', 'C', 'D'], roundId: '7e0780ca-0c29-4424-b835-1bbe2a37ded0', startsAt: 10000, acceptUntil: 30000, time_limit: 10 };
const session = { scope: 'global', quizId: 1, quizInstanceId: 2, currentQuestion: round };
const answer = { questionId: 4, roundId: round.roundId, twitchUserId: 'U_test', selectedOption: 1, elapsedMs: 2000, clientStartedAt: 9000, clientSentAt: 11000 };

test('ordinary lag stays unflagged, excessive positive and negative drift are recorded', () => {
    assert.deepEqual(snapshot(session, answer, 's', 13000, 5000).reasons, []);
    const late = snapshot(session, answer, 's', 19000, 5000);
    assert.equal(late.serverElapsed, 9000);
    assert.equal(late.drift, 7000);
    assert.deepEqual(late.reasons, ['clock_drift']);
    assert.equal(late.answerText, 'B');
    assert.equal(late.receivedAt.getTime(), 19000);
    assert.equal(late.clientSentAt.getTime(), 11000);
    assert.ok(snapshot(session, { ...answer, elapsedMs: 9000 }, 's', 11000, 5000).reasons.includes('clock_drift'));
});

test('invalid duration, wrong round, option and out-of-window attempts carry explicit reasons', () => {
    const o = snapshot(session, { ...answer, elapsedMs: NaN, selectedOption: 8, roundId: 'old' }, 's', 30000);
    for (const reason of ['invalid_elapsed', 'invalid_option', 'round_mismatch', 'outside_submission_window']) assert.ok(o.reasons.includes(reason));
    assert.equal(o.clientElapsed, null);
    assert.equal(o.drift, null);
    assert.equal(snapshot({ scope: 'global' }, answer, 's', 12000).reasons[0], 'no_active_round');
});

test('untrusted input is bounded and malformed timestamp fields are ignored', () => {
    const o = snapshot(session, { ...answer, twitchUserId: 'a'.repeat(500), elapsedMs: { toString: 'invalid' }, clientSentAt: Infinity }, 's', 15000);
    assert.equal(o.twitchUserId.length, 256);
    assert.equal(o.declaredElapsed, '[object]');
    assert.equal(o.clientSentAt, null);
    assert.equal(thresholdMs('-1'), 2000);
    assert.equal(thresholdMs('3000'), 3000);
});

test('accepted suspicious answers persist snapshots with parameterized SQL; clean answers do not write', async () => {
    const queries = [];
    const db = { query: async (sql, params) => queries.push({ sql, params }) };
    await recordSuspiciousAnswer(db, snapshot(session, answer, 's', 13000));
    assert.equal(queries.length, 0);
    await recordSuspiciousAnswer(db, snapshot(session, answer, 's', 19000), { accepted: true, userId: 9, displayName: "O'Reilly" });
    assert.equal(queries.length, 1);
    assert.equal(queries[0].params.length, 26);
    assert.ok(!queries[0].sql.includes("O'Reilly"));
    assert.equal(queries[0].params[18], 7000);
    assert.equal(queries[0].params[25], true);
    await recordSuspiciousAnswer(db, snapshot(session, answer, 's', 13000), { reasons: ['duplicate_answer'], userId: 9 });
    assert.deepEqual(queries[1].params[24], ['duplicate_answer']);
    assert.equal(queries[1].params[25], false);
});

test('audit database failure is contained and leaves the observation unchanged', async t => {
    const errorLog = t.mock.method(console, 'error', () => {});
    const o = snapshot(session, answer, 's', 19000);
    const db = { query: async () => { throw Object.assign(new Error(), { code: '42P01' }); } };
    await assert.doesNotReject(recordSuspiciousAnswer(db, o, { accepted: true }));
    assert.equal(o.drift, 7000);
    assert.equal(errorLog.mock.calls.length, 1);
});

test('lag observation threshold is strictly more than two seconds', () => {
    assert.equal(thresholdMs(), 2000);
    assert.ok(!snapshot(session, answer, 's', 14000, 2000).reasons.includes('clock_drift'));
    assert.ok(snapshot(session, answer, 's', 14001, 2000).reasons.includes('clock_drift'));
});
