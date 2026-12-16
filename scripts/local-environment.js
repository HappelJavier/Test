// A persistent local sandbox, using a separate schema in the configured PostgreSQL database.
const path=require('node:path');const fs=require('node:fs/promises');const nativeFs=require('node:fs');const {spawn}=require('node:child_process');
const backendRoot=path.resolve(__dirname,'..'),projectRoot=path.resolve(backendRoot,'../..'),panelRoot=path.join(projectRoot,'configWeb');
require('dotenv').config({path:path.join(backendRoot,'.env')});
const {Pool}=require('pg');const {scopedDatabase}=require('../local-test/database');const {playerDocument,hubDocument}=require('../local-test/players');
const schema='quizkyot_local_test',backendPort=18080,panelPort=18081;
const backendUrl=`http://127.0.0.1:${backendPort}`,panelUrl=`http://127.0.0.1:${panelPort}`,hubUrl=backendUrl+'/local-test';
const runtime=path.join(backendRoot,'local-test/runtime');
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function main(){
 if(!process.env.DATABASE_URL)throw Error('DATABASE_URL is not configured');
 await fs.mkdir(runtime,{recursive:true});
 // Refuse to create/seed anything if an existing environment already owns the ports.
 const net=require('node:net');for(const port of [backendPort,panelPort])await new Promise((resolve,reject)=>{const probe=net.createServer();probe.once('error',()=>reject(Error('Local port already in use: '+port)));probe.listen(port,'127.0.0.1',()=>probe.close(resolve));});
 const adminPool=new Pool({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false},connectionTimeoutMillis:8000,query_timeout:15000});
 try{await adminPool.query('CREATE SCHEMA IF NOT EXISTS "'+schema+'"');}finally{await adminPool.end();}
 const pool=new Pool({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false},connectionTimeoutMillis:8000,query_timeout:15000});
 const db=scopedDatabase(pool,schema);
 let server,child,stopping=false,quizId,ready=false;
 async function api(route,body){const response=await fetch(backendUrl+route,{method:body?'POST':'GET',headers:{'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(15000)});const data=await response.json();if(!response.ok)throw Error(data.error||'Local request failed');return data;}
 async function prepare(){const state=await api('/api/quiz/status');if(state.active)await api('/api/quiz/deactivate',{});await api('/api/quiz/activate',{quizId});}
 async function stop(){if(stopping)return;stopping=true;ready=false;try{if(server){try{const state=await api('/api/quiz/status');if(state.active)await api('/api/quiz/deactivate',{});}catch{console.error('A live test round could not be finalized; its recorded history is retained.');}}}finally{if(child)child.kill();if(server)server.close();await pool.end().catch(()=>{});await fs.writeFile(path.join(runtime,'state.json'),JSON.stringify({status:'stopped',schema,quizId,hubUrl,stoppedAt:new Date().toISOString()},null,2));process.exit(0);}}
 process.on('SIGINT',stop);process.on('SIGTERM',stop);
 try{
  const selectedSchema=(await db.query('SELECT current_schema() AS name')).rows[0].name;
  if(selectedSchema!==schema)throw Error('Unexpected search path; refusing to use an unscoped database');
  const connection=await db.getClient();
  try{await connection.query('BEGIN');await connection.query("SET LOCAL lock_timeout='5s'");
   for(const name of ['001_suspicious_answers.sql','002_history.sql']){
    let sql=await fs.readFile(path.join(backendRoot,'migrations',name),'utf8');
    // Trigger names are reused in public; checks must be scoped to the local schema's tables.
    sql=sql.replace("WHERE tgname=table_name||'_immutable'", "WHERE tgname=table_name||'_immutable' AND tgrelid=to_regclass(table_name)")
     .replace("WHERE tgname='game_runs_snapshot_guard'", "WHERE tgname='game_runs_snapshot_guard' AND tgrelid=to_regclass('game_runs')")
     .replace("WHERE tgname='game_rounds_snapshot_guard'", "WHERE tgname='game_rounds_snapshot_guard' AND tgrelid=to_regclass('game_rounds')");
    await connection.query(sql);
   }await connection.query('COMMIT');
  }catch(error){await connection.query('ROLLBACK');throw error;}finally{connection.release();}
  const store=require('../content-store');
  const marker='[PRUEBA LOCAL] Dos jugadores';
  const definitions=[
   {text:'¿Cuál es la capital de Japón?',options:['Tokio','Osaka','Kioto','Nara'],correctOption:0},
   {text:'¿Cuántos lados tiene un triángulo?',options:['Uno','Dos','Cuatro','Tres'],correctOption:3},
   {text:'¿Qué planeta es conocido como el planeta rojo?',options:['Venus','Marte','Júpiter','Saturno'],correctOption:1}
  ];
  const existing=(await db.query('SELECT id FROM quizzes WHERE name=$1 AND archived_at IS NULL ORDER BY id LIMIT 1',[marker])).rows[0];
  if(existing){
   quizId=existing.id;
   for(const question of await store.quizContent(db,quizId)){
    const original=definitions.find(({text})=>question.text==='Prueba local: '+text[0]+text[1].toLocaleLowerCase('es')+text.slice(2));
    if(original&&!question.archived_at){
     await store.saveQuestion(db,question.id,{revision:question.revision,text:original.text,options:question.options,correctOption:question.correct_option});
    }
   }
  }else{
   const questions=[];for(const definition of definitions){const question=await store.saveQuestion(db,null,definition);questions.push({question_id:question.id,time_limit:45});}
   quizId=(await store.saveQuiz(db,null,{name:marker,questions})).id;
  }
  for(const number of [1,2])await db.query('INSERT INTO users(twitch_user_id,display_name) VALUES($1,$2) ON CONFLICT(twitch_user_id) DO NOTHING',['U_local_test_player_'+number,'User '+number]);
  const dbFile=require.resolve('../db');require.cache[dbFile]={id:dbFile,filename:dbFile,loaded:true,exports:db};
  process.env.PORT=String(backendPort);process.env.HOST='127.0.0.1';
  process.env.QUIZ_CLOSE_ON_ALL_ANSWERS='1';
  const application=require('../server');server=application.server;
  server.on('error',error=>{console.error('Local backend error:',error.code);stop();});
  application.app.get('/local-test',(req,res)=>res.type('html').send(hubDocument(panelUrl,quizId,schema)));
  application.app.get('/local-test/player',(req,res)=>{
   const player=String(req.query.player||'');
   if(!['1','2'].includes(player))return res.status(400).send('Jugador inválido.');
   res.setHeader('Cache-Control','no-store');
   try{
    res.type('html').send(playerDocument({player,protocol:player==='1'?'legacy':'modern',view:req.query.view==='mobile'?'mobile':'desktop',embedded:req.query.embedded==='1',projectRoot}));
   }catch(error){console.error('Local player could not be rendered:',error.message);res.status(500).send('No se pudo cargar el jugador local.');}
  });
  application.app.get('/local-test/health',(req,res)=>res.json({ready,schema,quizId,backendUrl,panelUrl,hubUrl,pid:process.pid,panelPid:child?.pid||null}));
  const localOnly=(req,res,next)=>{if(req.headers.origin&&req.headers.origin!==backendUrl)return res.status(403).json({error:'Acción sólo disponible desde el entorno local.'});next();};
  application.app.post('/local-test/reset',localOnly,async(req,res)=>{try{await prepare();res.json({ready:true,quizId});}catch(error){res.status(409).json({error:error.message});}});
  application.app.post('/local-test/stop',localOnly,(req,res)=>{res.json({stopped:true});setTimeout(stop,100);});
  await new Promise(resolve=>{if(server.listening)resolve();else server.once('listening',resolve);});
  await prepare();
  const log=nativeFs.openSync(path.join(runtime,'panel.log'),'a');
  child=spawn(process.execPath,[path.join(panelRoot,'node_modules/vite/bin/vite.js'),'--host','127.0.0.1','--port',String(panelPort),'--strictPort'],{cwd:panelRoot,env:{...process.env,VITE_API_URL:backendUrl},windowsHide:true,stdio:['ignore',log,log]});
  child.on('error',error=>{console.error('Local panel could not start:',error.code);stop();});
  child.on('exit',()=>{if(!stopping){console.error('Local panel stopped.');stop();}});
  for(let attempt=0;attempt<80;attempt++){try{const response=await fetch(panelUrl,{signal:AbortSignal.timeout(1000)});if(response.ok){ready=true;break;}}catch{}await delay(250);}
  if(!ready)throw Error('The local panel did not become ready; inspect local-test/runtime/panel.log');
  await fs.writeFile(path.join(runtime,'state.json'),JSON.stringify({status:'running',schema,quizId,pid:process.pid,panelPid:child.pid,hubUrl,panelUrl,backendUrl,startedAt:new Date().toISOString()},null,2));
  console.log('Local environment ready:',hubUrl,'Schema:',schema,'Quiz:',quizId);
 }catch(error){console.error('Local environment startup failed:',error.code||error.message);await stop();}
}
if(require.main===module)main().catch(error=>{console.error('Local environment failed:',error.code||error.message);process.exitCode=1;});
module.exports={main};
