require('dotenv').config();
const assert=require('node:assert/strict');
const {Pool}=require('pg');
const store=require('../content-store');
const history=require('../game-history');
const reports=require('../admin-reports');
const {setQuestionTiming}=require('../game-runtime');
(async()=>{
 const pool=new Pool({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false},connectionTimeoutMillis:8000,query_timeout:10000});
 let connection;
 try{
  connection=await pool.connect(); await connection.query('BEGIN');
  let savepoint=0, stack=[];
  const adapter={async query(sql,params){
   if(sql==='BEGIN'){const name='verify_'+(++savepoint);stack.push(name);return connection.query('SAVEPOINT '+name);}
   if(sql==='COMMIT')return connection.query('RELEASE SAVEPOINT '+stack.pop());
   if(sql==='ROLLBACK')return connection.query('ROLLBACK TO SAVEPOINT '+stack.pop());
   return connection.query(sql,params);
  },release(){}};
  const db={query:adapter.query,getClient:async()=>adapter};
  const q=await store.saveQuestion(db,null,{text:'Synthetic immutable history verification',options:['A','B','C','D'],correctOption:0});
  const quiz=await store.saveQuiz(db,null,{name:'Synthetic rollback-only run',questions:[{question_id:q.id,time_limit:10}]});
  const session={...await history.activate(db,quiz.id,'global'),questionIndex:0,userScores:{}};
  const changed=await store.saveQuestion(db,q.id,{revision:q.revision,text:'Edited after activation',options:['A2','B2','C2','D2'],correctOption:3});
  assert.equal(changed.revision,2);
  const quizAfter=(await db.query('SELECT revision FROM quizzes WHERE id=$1',[quiz.id])).rows[0];
  assert.equal(quizAfter.revision,2);
  await assert.rejects(store.saveQuestion(db,q.id,{revision:1,text:'Stale edit',options:['A','B','C','D'],correctOption:1}),error=>error.status===409);
  const round=structuredClone(session.questions[0]); setQuestionTiming(round,Date.now()-6000);
  await history.startRound(db,session,round,{id:round.id,text:round.text,options:round.options,timeLimit:10});
  const answer={selectedOption:0,twitchUserId:'synthetic-history-user',optionOrder:[3,1,0,2],clientStartedAt:Date.now()-1500,clientSentAt:Date.now()};
  assert.equal(await history.saveAnswer(db,session,round,123,'Synthetic participant',answer,{remainingMs:8500,elapsedMs:1500},Date.now()),true);
  assert.equal(await history.saveAnswer(db,session,round,123,'Synthetic participant',answer,{remainingMs:8500,elapsedMs:1500},Date.now()),false);
  const captured=(await db.query('SELECT * FROM game_answers WHERE run_id=$1',[session.runId])).rows[0];
  assert.equal(captured.answer_text,'A'); assert.equal(captured.is_correct,true); assert.deepEqual(captured.option_order,[3,1,0,2]);
  await db.query('UPDATE questions SET archived_at=clock_timestamp() WHERE id=$1',[q.id]);
  await db.query('UPDATE quizzes SET archived_at=clock_timestamp() WHERE id=$1',[quiz.id]);
  session.userScores={123:{score:8500,displayName:'Synthetic participant',twitchUserId:'synthetic-history-user'}};
  await db.query('UPDATE game_rounds SET closed_at=clock_timestamp() WHERE id=$1',[round.roundId]);
  await history.event(db,session.runId,round.roundId,'round-end',{userScores:session.userScores});
  await history.finish(db,session,false,{finalScores:session.userScores});
  const run=(await db.query('SELECT * FROM game_runs WHERE id=$1',[session.runId])).rows[0];
  assert.equal(run.content[0].text,q.text);assert.equal(run.content[0].correct_option,0);assert.equal(run.status,'completed');
  const report=await reports.loadRun(db,session.runId);assert.equal(report.summary.overallOriginal[0].score,8500);
  const list=await reports.listRuns(db,{quizId:String(quiz.id),status:'completed',page:1,pageSize:10});assert.equal(list.total,1);assert.equal(list.items[0].participant_count,1);assert.equal(list.items[0].winner,'Synthetic participant');
  const annulled=await reports.adjustRound(db,session.runId,round.roundId,{action:'annul',reason:'Synthetic adjustment verification'});assert.equal(annulled.summary.overallAdjusted[0].score,0);assert.equal(annulled.summary.overallOriginal[0].score,8500);
  await assert.rejects(reports.adjustRound(db,session.runId,round.roundId,{action:'annul',reason:'Duplicate adjustment check'}),error=>error.status===409);
  const restored=await reports.adjustRound(db,session.runId,round.roundId,{action:'restore',reason:'Synthetic restoration verification'});assert.equal(restored.summary.overallAdjusted[0].score,8500);
  const profile=await reports.participant(db,'synthetic-history-user');assert.ok(profile.items.some(row=>row.id===session.runId&&row.ranking.score===8500));
  assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM question_versions WHERE question_id=$1',[q.id])).rows[0].count,2);
  for(const sql of ["UPDATE question_versions SET text='tampered' WHERE question_id="+q.id,"UPDATE game_runs SET quiz_name='tampered' WHERE id='"+session.runId+"'","UPDATE game_answers SET score=0 WHERE run_id='"+session.runId+"'"]){
   await connection.query('SAVEPOINT immutable_check');
   await assert.rejects(connection.query(sql),error=>error.code==='55000');
   await connection.query('ROLLBACK TO SAVEPOINT immutable_check');
  }
  console.log('Verified: versions, optimistic conflicts, frozen activation, duplicate protection, response text/order, archival, completion, filtered reports, round annulment/restoration, participant journeys and immutable records. All synthetic writes rolled back.');
 }finally{if(connection){await connection.query('ROLLBACK').catch(()=>{});connection.release();}await pool.end();}
})().catch(error=>{console.error('History verification failed:',error.code||error.name,error.code? '':error.message);process.exitCode=1;});
