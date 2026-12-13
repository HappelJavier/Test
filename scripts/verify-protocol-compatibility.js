// Run only with scripts/preview-panel.js: its database transaction is rolled back on shutdown.
const assert=require('node:assert/strict');const {createRequire}=require('node:module');
const {io}=createRequire(require('node:path').resolve(__dirname,'../../../configWeb/package.json'))('socket.io-client');
const base='http://127.0.0.1:18080';
async function api(path,body){const response=await fetch(base+path,{method:body?'POST':'GET',headers:{'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});const result=await response.json();if(!response.ok)throw Error(result.error);return result;}
(async()=>{
 const runs=await api('/api/history');assert.ok(runs.some(run=>run.quiz_name==='Demostración histórica reversible'),'Requires the rollback-only preview backend');
 const question=await api('/api/questions',{text:'Mixed protocol verification',options:['Correct','B','C','D'],correctOption:0});
 const quiz=await api('/api/quizzes',{name:'Mixed extension versions',questions:[{question_id:question.id,time_limit:5}]});
 const old=io(base,{reconnection:false}),modern=io(base,{reconnection:false});
 try{
  await Promise.all([old,modern].map(socket=>new Promise((resolve,reject)=>{if(socket.connected)return resolve();socket.once('connect',resolve);socket.once('connect_error',reject);})));
  const finals=[];const final=new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('Automatic final timeout')),30000);modern.once('show-final-results',data=>{clearTimeout(timer);resolve(data);});});
  old.on('show-final-results',()=>finals.push('old'));modern.on('show-final-results',()=>finals.push('modern'));
  old.once('start-question',round=>setTimeout(()=>old.emit('submit-answer',{questionId:round.id,selectedOption:0,responseTime:3800,twitchUserId:'U_compat_old'}),3200));
  modern.once('start-question',round=>setTimeout(()=>modern.emit('submit-answer',{questionId:round.id,roundId:round.roundId,selectedOption:0,elapsedMs:1200,twitchUserId:'U_compat_modern',optionOrder:[2,0,3,1],clientStartedAt:Date.now()-1200,clientSentAt:Date.now()}),3200));
  const active=await api('/api/quiz/activate',{quizId:quiz.id});await api('/api/quiz/next-question',{});await final;
  const detail=await api('/api/history/'+active.runId);assert.equal(detail.answers.length,2);
  const oldAnswer=detail.answers.find(answer=>answer.twitch_user_id==='U_compat_old');const newAnswer=detail.answers.find(answer=>answer.twitch_user_id==='U_compat_modern');
  assert.equal(oldAnswer.score,3800);assert.equal(oldAnswer.elapsed_ms,1200);assert.equal(oldAnswer.option_order,null);assert.equal(oldAnswer.client_started_at,null);
  assert.equal(newAnswer.score,3800);assert.deepEqual(newAnswer.option_order,[2,0,3,1]);assert.ok(newAnswer.client_started_at);
  const oldEvent=detail.events.find(event=>event.kind==='answer-received'&&event.payload.twitchUserId==='U_compat_old');const newEvent=detail.events.find(event=>event.kind==='answer-received'&&event.payload.twitchUserId==='U_compat_modern');
  assert.equal(oldEvent.payload.protocolMetadata.protocol,'legacy_remaining_ms');assert.deepEqual(oldEvent.payload.protocolMetadata.inferredFields,['elapsedMs','roundId']);
  assert.equal(newEvent.payload.protocolMetadata.protocol,'local_elapsed_ms');assert.deepEqual(newEvent.payload.protocolMetadata.inferredFields,[]);
  await new Promise(resolve=>setTimeout(resolve,4800));
  assert.equal(finals.filter(value=>value==='old').length,2);assert.equal(finals.filter(value=>value==='modern').length,1);
  console.log('Verified mixed clients: equal scores, legacy missing telemetry stays null, modern telemetry preserved, provenance recorded, legacy-only final-screen repair. Test writes remain inside the rollback-only transaction.');
 }finally{old.close();modern.close();}
})().catch(error=>{console.error('Compatibility verification failed:',error.message);process.exitCode=1;});
