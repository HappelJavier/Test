const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const runtime = require('../game-runtime');
const clockFile = require('node:path').resolve(__dirname,'../../../frontend/game-clock.js');
const { createGameClock } = fs.existsSync(clockFile) ? require(clockFile) : {};

test('local timing preserves score despite network lag and validates duration and round', () => {
    const q = { time_limit: 10 };
    runtime.setQuestionTiming(q, 1000);
    const timing = received => runtime.answerTiming(q, received, 1500, q.roundId);
    assert.equal(q.startsAt, 3000);
    assert.deepEqual(timing(4500), { remainingMs: 8500, elapsedMs: 1500 });
    assert.deepEqual(timing(17000), timing(4500), 'late delivery must not subtract points');
    for (const elapsed of [-1, 10000, Infinity, NaN, '1500', null]) {
        assert.equal(runtime.answerTiming(q, 5000, elapsed, q.roundId), null);
    }
    assert.equal(runtime.answerTiming(q, 5000, 1500, 'previous-round'), null);
    assert.equal(timing(2999), null);
    assert.equal(timing(q.acceptUntil), null);
    q.closing = true;
    assert.equal(timing(5000), null);
});

test('clock corrects wall-clock skew with RTT and advances after suspended rendering', {skip: !createGameClock}, () => {
    let now = 100;
    const clock = createGameClock(() => now, () => -99999);
    clock.sample(10000, 100, 120);
    now = 120;
    assert.equal(clock.now(), 10010);
    now += 5000;
    assert.equal(clock.now(), 15010);
    clock.sample(999999, 120, 500);
    assert.equal(clock.now(), 15010, 'a slower sample must not replace the good estimate');
});

function harness(failCommit = false, timers = {}) {
    const events = [], queries = [];
    let connect;
    class IO {
        on(event, handler) { if (event === 'connection') connect = handler; }
        to(room) {
            return {
                emit: (event, payload) => events.push({ room, event, payload }),
                except: excludedRoom => ({ emit: (event, payload) => events.push({ room, excludedRoom, event, payload }) })
            };
        }
    }
    const client = { query: async (sql, params) => { queries.push({sql,params}); if (failCommit && sql === 'COMMIT') throw Error('DB unavailable'); return { rows: [] }; }, release() {} };
    const db = { query: async (sql, params) => {
        if (sql.startsWith('SELECT display_name')) return { rows: [{ display_name: 'Test' }] };
        return client.query(sql, params);
    }, getClient: async () => client };
    const routes = { get: {}, post: {} };
    const app = { use() {}, get(path,handler) { routes.get[path] = handler; }, post(path,handler) { routes.post[path] = handler; }, put() {}, delete() {} };
    const express = Object.assign(() => app, { json: () => () => {} });
    const context = vm.createContext({ require(id) {
        return ({ dotenv: { config() {} }, express, http: { createServer: () => ({ listen() {} }) },
            'socket.io': { Server: IO }, cors: () => () => {}, fs, './db': db, './game-runtime': runtime, './answer-audit': require('../answer-audit'), './content-store': require('../content-store'), './answer-protocol': require('../answer-protocol'), './game-history': require('../game-history') })[id];
    }, process: { env: {} }, console: { log() {}, error() {}, warn() {} }, module: { exports: {} },
        structuredClone, setTimeout: timers.setTimeout || setTimeout, clearTimeout: timers.clearTimeout || clearTimeout, Date });
    vm.runInContext(fs.readFileSync(require.resolve('../server'), 'utf8'), context);
    vm.runInContext(`currentQuizSession = { ...createSession(), quizId: 1, quizInstanceId: 7, questionIndex: 1, totalQuestions: 1,
        currentQuestion: { id: 3, correct_option: 0, time_limit: 10, answers: { 5: { selectedOption: 0, responseTime: 8000, elapsedMs: 2000, displayName: 'Test' } } } };`, context);
    return { context, events, queries, routes, connect: socket => connect(socket), run: code => vm.runInContext(code, context) };
}

test('last round persists elapsed time, closes execution, emits final ranking and resets global state', async () => {
    const h = harness();
    await h.run('endRound()');
    assert.equal(h.run('currentQuizSession.quizId'), null);
    assert.equal(h.events.map(x => x.event).join(','), 'round-end,show-final-results');
    assert.ok(h.events.every(x => x.room === 'game:global'));
    assert.equal(h.events[1].payload.finalScores[5].score, 8000);
    assert.equal(h.queries.find(q => q.sql.includes('INSERT INTO responses')).params[5], 2000);
    assert.ok(h.queries.some(q => q.sql.includes('SET end_time')));
    await h.run('endRound()');
    assert.equal(h.events.length, 2, 'completion is idempotent');
});

test('an intermediate round stays active; an empty final round still completes', async () => {
    const h = harness();
    h.run('currentQuizSession.totalQuestions = 2');
    await h.run('endRound()');
    assert.equal(h.run('currentQuizSession.quizId'), 1);
    assert.equal(h.events.length, 1);
    h.run('currentQuizSession.questionIndex = 2; currentQuizSession.currentQuestion = { id: 4, correct_option: 0, time_limit: 10, answers: {} }');
    await h.run('endRound()');
    assert.equal(h.run('currentQuizSession.quizId'), null);
});

test('manual finish closes the active round and sends partial scores before the final ranking', async () => {
    const h = harness();
    h.run(`currentQuizSession.totalQuestions = 3; currentQuizSession.runId = 'manual-run';
        currentQuizSession.userScores = { 5: { score: 2500, displayName: 'Test' } };`);
    let status;
    const response = { status(code) { status = code; return this; }, json() {} };
    await h.routes.post['/api/quiz/deactivate']({}, response);
    assert.equal(status, 200);
    assert.equal(h.run('currentQuizSession.quizId'), null);
    assert.deepEqual(h.events.map(event => event.event), ['round-end', 'show-final-results']);
    assert.equal(h.events[0].payload.roundResults[0].points, 8000);
    assert.equal(h.events[1].payload.finalScores[5].score, 10500);
    assert.equal(h.events[1].payload.manualStop, true);
    assert.equal(h.events[1].excludedRoom, 'legacy:global');
    assert.equal(h.queries.find(query => query.sql.includes('UPDATE game_runs SET ended_at')).params[0], 'stopped');
    assert.ok(h.queries.some(query => query.sql.includes('INSERT INTO game_events') && query.params[2] === 'show-final-results'));
});

test('failed persistence does not publish results or mutate scores', async () => {
    const h = harness(true);
    await assert.rejects(h.run('endRound()'), /DB unavailable/);
    assert.equal(h.events.length, 0);
    assert.equal(h.run('Object.keys(currentQuizSession.userScores).length'), 0);
    assert.equal(h.run('currentQuizSession.quizId'), 1);
});

for (const view of ['overlay', 'mobile']) {
    test(`${view}: a new quiz cancels the previous final results while they are queued`, {skip: !fs.existsSync(require('node:path').resolve(__dirname, `../../../frontend/${view}.js`))}, () => {
        const handlers = {}, timers = new Map(), nodes = new Map();
        let id = 0;
        const element = () => ({ classList: { add() {}, remove() {}, contains() { return false; }, toggle() {} }, style: {}, dataset: {},
            querySelectorAll: () => [], querySelector: () => null, addEventListener() {},
            appendChild() {}, append() {}, replaceChildren() {}, setAttribute() {}, textContent: '', innerHTML: '' });
        const document = { body: element(), getElementById(key) { if (!nodes.has(key)) nodes.set(key, element()); return nodes.get(key); }, createElement: element };
        const socket = { on: (event, handler) => handlers[event] = handler, connected: false };
        const context = vm.createContext({ document, window: { Twitch: { ext: { onAuthorized() {} } }, scrollTo() {} },
            localStorage: { getItem: () => null, setItem() {} }, io: () => socket, console: { log() {} },
            createGameClock: () => ({ now: () => 1000, sync() {} }),
            setInterval() {}, clearInterval() {}, cancelAnimationFrame() {},
            setTimeout(fn) { timers.set(++id, fn); return id; }, clearTimeout(key) { timers.delete(key); } });
        vm.runInContext(fs.readFileSync(require.resolve(`../../../frontend/${view}.js`), 'utf8'), context);
        handlers['round-end']({ roundResults: [], userScores: {}, correctOption: 0, optionVoteCounts: {} });
        assert.equal(timers.size, 1);
        handlers['show-final-results']({ finalScores: {} });
        assert.equal(timers.size, 1);
        handlers['quiz-ready']({ name: 'Próximo quiz' });
        assert.equal(timers.size, 0);
        assert.notEqual(document.getElementById('results-content').style.display, 'block');
    });
}

test('socket records large drift without score penalty and audits the second window as duplicate', async () => {
    const h = harness();
    const handlers = {};
    h.connect({ id: 'socket-test', join() {}, on(event, handler) { handlers[event] = handler; } });
    h.run(`socketUserMap.set('socket-test', { dbUserId: 6, isAnonymous: true });
        Object.assign(currentQuizSession.currentQuestion, { roundId: '7e0780ca-0c29-4424-b835-1bbe2a37ded0',
            startsAt: Date.now() - 8000, acceptUntil: Date.now() + 10000, answers: {}, receivedAnswerCount: 0 });`);
    const input = { questionId: 3, selectedOption: 0, twitchUserId: 'U_test', elapsedMs: 1000, roundId: '7e0780ca-0c29-4424-b835-1bbe2a37ded0' };
    await handlers['submit-answer'](input);
    assert.equal(h.run('currentQuizSession.currentQuestion.answers[6].responseTime'), 9000);
    await handlers['submit-answer'](input);
    assert.equal(h.run('currentQuizSession.currentQuestion.receivedAnswerCount'), 1);
    const audits = h.queries.filter(q => q.sql.includes('INSERT INTO suspicious_answers'));
    assert.equal(audits.length, 2);
    assert.equal(audits[0].params[25], true);
    assert.ok(audits[0].params[24].includes('clock_drift'));
    assert.equal(audits[1].params[25], false);
    assert.ok(audits[1].params[24].includes('duplicate_answer'));
});

test('round closure waits for already received answers while their identity and DB work completes',async()=>{
 const h=harness();
 h.run('currentQuizSession.currentQuestion.answers={}; currentQuizSession.currentQuestion.pendingAnswers=new Set([new Promise(resolve=>{ pendingRelease=resolve; })])');
 const closing=h.run('endRound()');assert.equal(h.events.length,0);
 h.run("currentQuizSession.currentQuestion.answers[5]={selectedOption:0,responseTime:8500,elapsedMs:1500,displayName:'Delayed processing'}; pendingRelease()");
 await closing;assert.equal(h.events[1].payload.finalScores[5].score,8500);
});

test('local round closes as soon as each original player has an accepted answer', async () => {
    const scheduled = new Set();
    const h = harness(false, {
        setTimeout(callback) { scheduled.add(callback); return callback; },
        clearTimeout(callback) { scheduled.delete(callback); }
    });
    h.context.process.env.QUIZ_CLOSE_ON_ALL_ANSWERS = '1';
    const connect = (id, dbUserId) => {
        const handlers = {};
        h.connect({ id, join() {}, on(event, handler) { handlers[event] = handler; } });
        h.run(`socketUserMap.set('${id}', { dbUserId: ${dbUserId}, isAnonymous: true });`);
        return handlers['submit-answer'];
    };
    const legacy = connect('legacy-player', 6);
    const modern = connect('modern-player', 7);
    h.run(`currentQuizSession.currentQuestion = null; currentQuizSession.questionIndex = 0;
        currentQuizSession.questions = [{ id: 3, text: 'Pregunta', options: ['A','B','C','D'], correct_option: 0, time_limit: 10 }, {}];`);
    let status;
    const response = { status(code) { status = code; return this; }, json() {} };
    await h.routes.post['/api/quiz/next-question']({}, response);
    assert.equal(status, 200);
    h.run('currentQuizSession.currentQuestion.startsAt = Date.now() - 2500');
    const roundId = h.run('currentQuizSession.currentQuestion.roundId');
    const late = connect('late-player', 8);
    await legacy({ questionId: 3, selectedOption: 0, responseTime: 8500, twitchUserId: 'U_legacy' });
    await late({ questionId: 3, selectedOption: 0, elapsedMs: 1500, twitchUserId: 'U_late', roundId });
    assert.ok(h.run('currentQuizSession.currentQuestion'), 'a late socket cannot replace an expected player');
    assert.equal(scheduled.size, 1);
    await modern({ questionId: 3, selectedOption: 0, elapsedMs: 1750, twitchUserId: 'U_modern', roundId });
    assert.equal(h.run('currentQuizSession.currentQuestion'), null);
    assert.equal(scheduled.size, 0);
    assert.equal(h.events.filter(event => event.event === 'round-end').length, 1);
    assert.equal(h.run('currentQuizSession.userScores[7].score'), 8250);
});


test('old remaining-time answers score normally without missing-field audit failures', async () => {
 const h=harness(), handlers={};
 h.connect({id:'old-window',join(){},on(event,handler){handlers[event]=handler;}});
 h.run(`socketUserMap.set('old-window',{dbUserId:6,isAnonymous:true});
  Object.assign(currentQuizSession.currentQuestion,{roundId:'legacy-round',startsAt:Date.now()-1600,acceptUntil:Date.now()+15000,answers:{},receivedAnswerCount:0});`);
 await handlers['submit-answer']({questionId:3,selectedOption:0,responseTime:8500,twitchUserId:'U_old'});
 assert.equal(h.run('currentQuizSession.currentQuestion.answers[6].responseTime'),8500);
 assert.equal(h.run('currentQuizSession.currentQuestion.answers[6].elapsedMs'),1500);
 assert.equal(h.queries.filter(q=>q.sql.includes('INSERT INTO suspicious_answers')).length,0);
 await handlers['submit-answer']({questionId:3,selectedOption:-1,responseTime:10,twitchUserId:'U_old'});
 await handlers['submit-answer']({questionId:3,selectedOption:1,twitchUserId:'U_old'});
 assert.equal(h.queries.filter(q=>q.sql.includes('INSERT INTO suspicious_answers')).length,0);
 assert.equal(h.run('currentQuizSession.currentQuestion.receivedAnswerCount'),1);
});

test('legacy duplicates stay blocked and a real drift still produces only a drift observation',async()=>{
 const h=harness(),handlers={};
 h.connect({id:'old-lag',join(){},on(event,handler){handlers[event]=handler;}});
 h.run(`socketUserMap.set('old-lag',{dbUserId:6,isAnonymous:true}); Object.assign(currentQuizSession.currentQuestion,{roundId:'legacy-round',startsAt:Date.now()-8000,acceptUntil:Date.now()+15000,answers:{},receivedAnswerCount:0});`);
 const payload={questionId:3,selectedOption:0,responseTime:9000,twitchUserId:'U_old'};
 await handlers['submit-answer'](payload);await handlers['submit-answer'](payload);
 const audits=h.queries.filter(q=>q.sql.includes('INSERT INTO suspicious_answers'));
 assert.equal(audits.length,2);assert.deepEqual(audits[0].params[24],['clock_drift']);
 assert.ok(audits[1].params[24].includes('duplicate_answer'));
 assert.equal(h.run('currentQuizSession.currentQuestion.receivedAnswerCount'),1);
});

test('legacy final ranking waits for the round breakdown and cannot overwrite a new game',async()=>{
 const scheduled=[];
 const h=harness(false,{setTimeout(callback,delay){const timer={callback,delay,unref(){}};scheduled.push(timer);return timer;},clearTimeout(){}});
 await h.run('endRound()');
 assert.ok(scheduled[0].delay > 8500 && scheduled[0].delay <= 9000);
 assert.equal(h.events[1].excludedRoom,'legacy:global');
 scheduled[0].callback();
 assert.equal(h.events[2].room,'legacy:global');assert.equal(h.events[2].event,'show-final-results');
 h.run('currentQuizSession.quizId=99');scheduled[0].callback();
 assert.equal(h.events.length,3);
});

test('status retains the last final ranking for a panel refresh after completion',async()=>{
 const h=harness();await h.run('endRound()');let status;
 const response={status(){return this;},json(value){status=value;}};
 await h.routes.get['/api/quiz/status']({},response);
 assert.equal(status.active,false);assert.equal(status.lastRanking.overall[0].score,8000);assert.equal(status.lastRanking.phase,'Finalizada');
});
