// Local UI verification against the actual backend in a rollback-only database transaction.
require('dotenv').config();
const {Pool}=require('pg');
const store=require('../content-store');
const history=require('../game-history');
const {setQuestionTiming}=require('../game-runtime');
(async()=>{
 const pool=new Pool({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false},connectionTimeoutMillis:8000,query_timeout:10000});
 const client=await pool.connect(); await client.query('BEGIN');
 let serial=0, queue=Promise.resolve(), server;
 const db={query:(sql,params)=>client.query(sql,params),async getClient(){
  let release;const turn=new Promise(resolve=>release=resolve),previous=queue;queue=turn;await previous;
  const name='ui_'+(++serial);
  return {query(sql,params){if(sql==='BEGIN')return client.query('SAVEPOINT '+name);if(sql==='COMMIT')return client.query('RELEASE SAVEPOINT '+name);if(sql==='ROLLBACK')return client.query('ROLLBACK TO SAVEPOINT '+name);return client.query(sql,params);},release};
 }};
 let stopped=false;
 async function stop(){if(stopped)return;stopped=true;if(server)server.close();await client.query('ROLLBACK').catch(()=>{});client.release();await pool.end();console.log('UI verification transaction rolled back.');process.exit(0);}
 process.on('SIGINT',stop);process.on('SIGTERM',stop);
 try{
  const q=await store.saveQuestion(db,null,{text:'Historia: ¿cuál es la capital de Japón?',options:['Tokio','Osaka','Kioto','Nara'],correctOption:0});
  const second=await store.saveQuestion(db,null,{text:'¿Cuántas opciones tiene esta pregunta?',options:['Una','Dos','Tres','Cuatro'],correctOption:3});
  const quiz=await store.saveQuiz(db,null,{name:'Demostración histórica reversible',questions:[{question_id:q.id,time_limit:10},{question_id:second.id,time_limit:10}]});
  const session={...await history.activate(db,quiz.id,'global'),questionIndex:0,userScores:{123:{score:7000,displayName:'Ana de prueba',twitchUserId:'U_demo'},124:{score:0,displayName:'Beto de prueba',twitchUserId:'U_second'}}};
  const round=structuredClone(session.questions[0]);setQuestionTiming(round,Date.now()-9000);
  const payload={quizId:quiz.id,id:round.id,text:round.text,options:round.options,correctOption:0,timeLimit:10,startsAt:round.startsAt,endsAt:round.endsAt,acceptUntil:round.acceptUntil,roundId:round.roundId,preparationMs:2000};
  await history.startRound(db,session,round,payload);
  await history.event(db,session.runId,round.roundId,'question-presented',{twitchUserId:'U_silent',optionOrder:[0,1,2,3]});
  await history.saveAnswer(db,session,round,123,'Ana de prueba',{selectedOption:0,twitchUserId:'U_demo',optionOrder:[2,0,3,1]},{remainingMs:8500,elapsedMs:1500},Date.now());
  await history.saveAnswer(db,session,round,124,'Beto de prueba',{selectedOption:0,twitchUserId:'U_second',optionOrder:[3,0,1,2]},{remainingMs:8500,elapsedMs:1500},Date.now());
  await db.query('UPDATE game_rounds SET closed_at=clock_timestamp() WHERE id=$1',[round.roundId]);
  await history.event(db,session.runId,round.roundId,'round-end',{roundResults:[{userId:123,displayName:'Ana de prueba',points:8500},{userId:124,displayName:'Beto de prueba',points:8500}],userScores:{123:{score:8500,displayName:'Ana de prueba',twitchUserId:'U_demo'},124:{score:8500,displayName:'Beto de prueba',twitchUserId:'U_second'}},correctOption:0,optionVoteCounts:{0:2,1:0,2:0,3:0}});
  session.questionIndex=1;const round2=structuredClone(session.questions[1]);setQuestionTiming(round2,Date.now()-9000);
  await history.startRound(db,session,round2,{quizId:quiz.id,id:round2.id,text:round2.text,options:round2.options,correctOption:3,timeLimit:10,startsAt:round2.startsAt,endsAt:round2.endsAt,acceptUntil:round2.acceptUntil,roundId:round2.roundId,preparationMs:2000});
  await history.saveAnswer(db,session,round2,123,'Ana de prueba',{selectedOption:0,twitchUserId:'U_demo',optionOrder:[0,1,2,3]},{remainingMs:1500,elapsedMs:8500},Date.now());
  await history.saveAnswer(db,session,round2,124,'Beto de prueba',{selectedOption:2,twitchUserId:'U_second',optionOrder:[0,1,2,3]},{remainingMs:8500,elapsedMs:1500},Date.now());
  await db.query('UPDATE game_rounds SET closed_at=clock_timestamp() WHERE id=$1',[round2.roundId]);
  await history.event(db,session.runId,round2.roundId,'round-end',{roundResults:[{userId:123,displayName:'Ana de prueba',points:-1500},{userId:124,displayName:'Beto de prueba',points:-8500}],userScores:session.userScores,correctOption:3,optionVoteCounts:{0:1,1:0,2:1,3:0}});
  await history.finish(db,session,false,{finalScores:session.userScores,manualStop:false});
  await store.saveQuestion(db,q.id,{revision:q.revision,text:'Editada después de la partida: respuesta B',options:['Tokio','Osaka','Kioto','Nara'],correctOption:1});
  require.cache[require.resolve('../db')]={exports:db};process.env.PORT='18080';process.env.HOST='127.0.0.1';
  server=require('../server').server;console.log('Rollback-only UI backend ready on 127.0.0.1:18080.');
 }catch(error){console.error('UI verification failed:',error.code||error.name);await stop();}
})().catch(error=>{console.error(error.code||error.name);process.exitCode=1;});
