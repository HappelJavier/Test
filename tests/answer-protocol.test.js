const test=require('node:test');const assert=require('node:assert/strict');
const {normalizeAnswer}=require('../answer-protocol');const {answerTiming}=require('../game-runtime');
const round={roundId:'current-round',time_limit:10,startsAt:1000,acceptUntil:21000};
const old={questionId:3,selectedOption:1,responseTime:7500,twitchUserId:'U_old'};
test('legacy remaining milliseconds map to local elapsed time without inventing telemetry',()=>{
 const result=normalizeAnswer(old,round);assert.equal(result.ignored,false);assert.equal(result.data.elapsedMs,2500);assert.equal(result.data.roundId,round.roundId);
 assert.equal(result.data.optionOrder,undefined);assert.equal(result.data.clientSentAt,undefined);
 assert.deepEqual(result.metadata.inferredFields,['elapsedMs','roundId']);assert.equal(old.elapsedMs,undefined);
 assert.deepEqual(answerTiming(round,5000,result.data.elapsedMs,result.data.roundId),{remainingMs:7500,elapsedMs:2500});
});
test('complete modern packets keep local measurements and all additional telemetry',()=>{
 const input={...old,elapsedMs:1234,roundId:'current-round',optionOrder:[3,2,1,0],clientStartedAt:500,clientSentAt:1734};
 const result=normalizeAnswer(input,round);assert.equal(result.data.elapsedMs,1234);assert.equal(result.protocol,'local_elapsed_ms');assert.deepEqual(result.metadata.inferredFields,[]);assert.deepEqual(result.data.optionOrder,input.optionOrder);
});
test('explicit invalid modern data cannot fall back to old remaining time or another round',()=>{
 for(const elapsed of [null,NaN,Infinity,-1,10001]){const result=normalizeAnswer({...old,elapsedMs:elapsed,roundId:'current-round'},round);assert.equal(answerTiming(round,5000,result.data.elapsedMs,result.data.roundId),null);}
 const result=normalizeAnswer({...old,elapsedMs:1000,roundId:'old-round'},round);assert.equal(result.data.roundId,'old-round');assert.equal(answerTiming(round,5000,result.data.elapsedMs,result.data.roundId),null);
});
test('missing core timing and old expiry notifications are silently ignored',()=>{
 for(const input of [null,{},[],{...old,responseTime:0},{...old,selectedOption:-1},{questionId:3,selectedOption:1,twitchUserId:'U_old'}]) assert.equal(normalizeAnswer(input,round).ignored,true);
 assert.equal(normalizeAnswer(old,null).ignored,true);
});
test('a missing round identifier is inferred, but impossible reported durations still fail validation',()=>{
 const partial=normalizeAnswer({...old,elapsedMs:1000},round);assert.equal(partial.data.roundId,round.roundId);assert.equal(partial.data.elapsedMs,1000);
 for(const remaining of [-1,10001,'7500']){const result=normalizeAnswer({...old,responseTime:remaining},round);assert.equal(answerTiming(round,5000,result.data.elapsedMs,result.data.roundId),null);}
});
