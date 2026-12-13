const {transaction,fail}=require('./content-store');
const {summarizeRun}=require('./report-stats');
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
async function loadRun(db,id){
 if(!UUID.test(id))throw fail(400,'Identificador de partida inválido.');
 const run=(await db.query('SELECT * FROM game_runs WHERE id=$1',[id])).rows[0];if(!run)throw fail(404,'Partida no encontrada.');
 const [rounds,answers,events]=await Promise.all([db.query('SELECT * FROM game_rounds WHERE run_id=$1 ORDER BY position',[id]),db.query('SELECT * FROM game_answers WHERE run_id=$1 ORDER BY received_at,id',[id]),db.query('SELECT * FROM game_events WHERE run_id=$1 ORDER BY id',[id])]);
 const detail={...run,rounds:rounds.rows,answers:answers.rows,events:events.rows};return {...detail,summary:summarizeRun(detail)};
}
function historyFilter(query={}){
 const values=[],clauses=[];const add=(sql,value)=>{values.push(value);clauses.push(sql.replace('?', '$'+values.length));};
 for(const field of ['from','to'])if(query[field]){if(!/^\d{4}-\d{2}-\d{2}$/.test(query[field])||!Number.isFinite(Date.parse(query[field]))||new Date(query[field]).toISOString().slice(0,10)!==query[field])throw fail(400,'Fecha inválida.');add(field==='from'?"started_at >= (?::date::timestamp AT TIME ZONE 'America/Argentina/Buenos_Aires')":"started_at < ((?::date+1)::timestamp AT TIME ZONE 'America/Argentina/Buenos_Aires')",query[field]);}
 if(query.from&&query.to&&query.from>query.to)throw fail(400,'El inicio debe ser anterior al fin.');
 for(const [field,column] of [['quizId','quiz_id'],['revision','quiz_revision']])if(query[field]){if(!/^\d+$/.test(String(query[field]))||Number(query[field])<1||Number(query[field])>2147483647)throw fail(400,'Filtro numérico inválido.');add(column+' = ?',Number(query[field]));}
 if(query.status){if(!['running','completed','stopped'].includes(query.status))throw fail(400,'Estado inválido.');add('status = ?',query.status);}
 if(query.search)add('quiz_name ILIKE ?', '%'+String(query.search).slice(0,255)+'%');
 const page=Number(query.page||1),pageSize=Number(query.pageSize||20);
 if(!Number.isInteger(page)||page<1||page>1000000||!Number.isInteger(pageSize)||pageSize<1||pageSize>100)throw fail(400,'Paginación inválida.');
 return {where:clauses.length?'WHERE '+clauses.join(' AND '):'',values,page,pageSize};
}
async function listRuns(db,query){
 const f=historyFilter(query), values=[...f.values,f.pageSize,(f.page-1)*f.pageSize];
 const [list,total,facets]=await Promise.all([
  db.query(`SELECT id,quiz_instance_id,quiz_id,quiz_revision,quiz_name,scope,started_at,ended_at,status,history_quality FROM game_runs ${f.where} ORDER BY started_at DESC,id DESC LIMIT $${f.values.length+1} OFFSET $${f.values.length+2}`,values),
  db.query(`SELECT COUNT(*)::int AS count FROM game_runs ${f.where}`,f.values),
  db.query('SELECT DISTINCT ON (quiz_id) quiz_id,quiz_name FROM game_runs ORDER BY quiz_id,started_at DESC')]);
 const ids=list.rows.map(row=>row.id);let rounds=[],answers=[],events=[];
 if(ids.length){const data=await Promise.all([db.query('SELECT * FROM game_rounds WHERE run_id=ANY($1::uuid[])',[ids]),db.query('SELECT * FROM game_answers WHERE run_id=ANY($1::uuid[]) ORDER BY received_at,id',[ids]),db.query('SELECT * FROM game_events WHERE run_id=ANY($1::uuid[]) ORDER BY id',[ids])]);[rounds,answers,events]=data.map(result=>result.rows);}
 return {items:list.rows.map(run=>{const summary=summarizeRun({...run,rounds:rounds.filter(row=>row.run_id===run.id),answers:answers.filter(row=>row.run_id===run.id),events:events.filter(row=>row.run_id===run.id)});return {...run,participant_count:summary.participantCount,round_count:summary.completedRounds,winner:summary.winner,annulled_count:summary.rounds.filter(round=>round.annulled).length};}),total:total.rows[0].count,page:f.page,pageSize:f.pageSize,quizzes:facets.rows};
}
async function adjustRound(db,runId,roundId,body={}){
 if(!UUID.test(runId)||!UUID.test(roundId))throw fail(400,'Identificador inválido.');
 const reason=typeof body.reason==='string'?body.reason.trim():'';if(reason.length<5||reason.length>1000)throw fail(400,'Ingresá un motivo de 5 a 1000 caracteres.');
 const action=body.action||'annul';if(!['annul','restore'].includes(action))throw fail(400,'Acción inválida.');
 await transaction(db,async client=>{
  const run=(await client.query('SELECT * FROM game_runs WHERE id=$1 FOR UPDATE',[runId])).rows[0];if(!run)throw fail(404,'Partida no encontrada.');
  if(run.status==='running')throw fail(409,'Finalizá la partida antes de ajustar sus resultados.');
  const round=(await client.query('SELECT * FROM game_rounds WHERE id=$1 AND run_id=$2',[roundId,runId])).rows[0];if(!round)throw fail(404,'Ronda no encontrada.');
  const last=(await client.query("SELECT kind FROM game_events WHERE run_id=$1 AND round_id=$2 AND kind IN ('round-annulled','round-restored') ORDER BY id DESC LIMIT 1",[runId,roundId])).rows[0];
  const annulled=last?.kind==='round-annulled';if((action==='annul')===annulled)throw fail(409,annulled?'La ronda ya está anulada.':'La ronda no está anulada.');
  await client.query('INSERT INTO game_events(run_id,round_id,kind,event_at,payload) VALUES($1,$2,$3,clock_timestamp(),$4)',[runId,roundId,action==='annul'?'round-annulled':'round-restored',JSON.stringify({reason,action})]);
 },false);
 return loadRun(db,runId);
}
async function participant(db,identity,query={}){
 if(!identity||identity.length>256)throw fail(400,'Participante inválido.');
 const page=Number(query.page||1);if(!Number.isInteger(page)||page<1)throw fail(400,'Página inválida.');
 const [seeds,links]=await Promise.all([db.query('SELECT DISTINCT user_id FROM game_answers WHERE twitch_user_id=$1',[identity]),db.query("SELECT payload FROM game_events WHERE kind='identity-merged' ORDER BY id")]);
 const map=new Map(links.rows.map(row=>[String(row.payload.fromUserId),String(row.payload.toUserId)]));
 const canonical=id=>{let value=String(id);const seen=new Set();while(map.has(value)&&!seen.has(value)){seen.add(value);value=map.get(value);}return value;};
 const roots=new Set(seeds.rows.map(row=>canonical(row.user_id))),ids=new Set(seeds.rows.map(row=>Number(row.user_id)));
 for(const id of map.keys())if(roots.has(canonical(id)))ids.add(Number(id));for(const id of roots)ids.add(Number(id));
 const match='FROM game_runs r WHERE EXISTS(SELECT 1 FROM game_answers a WHERE a.run_id=r.id AND (a.twitch_user_id=$1 OR a.user_id=ANY($2::int[])))';
 const [runs,total]=await Promise.all([db.query('SELECT r.* '+match+' ORDER BY r.started_at DESC,r.id DESC LIMIT 20 OFFSET $3',[identity,[...ids],(page-1)*20]),db.query('SELECT COUNT(*)::int AS count '+match,[identity,[...ids]])]);
 const result=[],runIds=runs.rows.map(row=>row.id);
 let batchRounds=[],batchAnswers=[],batchEvents=[];
 if(runIds.length){const batch=await Promise.all([db.query('SELECT * FROM game_rounds WHERE run_id=ANY($1::uuid[])',[runIds]),db.query('SELECT * FROM game_answers WHERE run_id=ANY($1::uuid[]) ORDER BY received_at,id',[runIds]),db.query('SELECT * FROM game_events WHERE run_id=ANY($1::uuid[]) ORDER BY id',[runIds])]);[batchRounds,batchAnswers,batchEvents]=batch.map(value=>value.rows);}
 for(const run of runs.rows){const summary=summarizeRun({...run,rounds:batchRounds.filter(row=>row.run_id===run.id),answers:batchAnswers.filter(row=>row.run_id===run.id),events:batchEvents.filter(row=>row.run_id===run.id)});const person=summary.participants.find(person=>person.twitchIds.includes(identity)||roots.has(canonical(person.userId)));if(!person)continue;result.push({id:run.id,quiz_name:run.quiz_name,quiz_revision:run.quiz_revision,started_at:run.started_at,status:run.status,participant:person,ranking:summary.overallAdjusted.find(row=>row.userId===person.userId),original:summary.overallOriginal.find(row=>row.userId===person.userId)});}

 return {identity,items:result,total:total.rows[0].count,page,pageSize:20};
}
function registerAdminRoutes(app,db){
 const route=handler=>async(req,res)=>{try{await handler(req,res);}catch(error){console.error('Admin report failed:',error.code||error.status||error.name);res.status(error.status||500).json({error:error.status?error.message:'No se pudo completar el informe.'});}};
 app.get('/api/history',route(async(req,res)=>{if(req.query?.paged==='1')return res.json(await listRuns(db,req.query));res.json((await db.query('SELECT id,quiz_id,quiz_name,quiz_revision,started_at,ended_at,status,history_quality FROM game_runs ORDER BY started_at DESC,id DESC LIMIT 100')).rows);}));
 app.get('/api/history/:id',route(async(req,res)=>res.json(await loadRun(db,req.params.id))));
 app.post('/api/history/:id/rounds/:roundId/adjust',route(async(req,res)=>res.json(await adjustRound(db,req.params.id,req.params.roundId,req.body))));
 app.get('/api/participants/:identity',route(async(req,res)=>res.json(await participant(db,req.params.identity,req.query))));
 app.get('/api/audit',route(async(req,res)=>{
  const page=Number(req.query.page||1);if(!Number.isInteger(page)||page<1)throw fail(400,'Página inválida.');
  const values=[],filters=[];if(req.query.user){values.push('%'+String(req.query.user).slice(0,256)+'%');filters.push(`(twitch_user_id ILIKE $${values.length} OR display_name ILIKE $${values.length})`);}
  if(req.query.reason){values.push(String(req.query.reason).slice(0,100));filters.push(`$${values.length}=ANY(reasons)`);}
  const where=filters.length?'WHERE '+filters.join(' AND '):'';
  const [rows,total]=await Promise.all([db.query(`SELECT * FROM suspicious_answers ${where} ORDER BY received_at DESC,id DESC LIMIT 25 OFFSET $${values.length+1}`,[...values,(page-1)*25]),db.query(`SELECT COUNT(*)::int AS count FROM suspicious_answers ${where}`,values)]);
  res.json({items:rows.rows,total:total.rows[0].count,page,pageSize:25});
 }));
}
module.exports={loadRun,historyFilter,listRuns,adjustRound,participant,registerAdminRoutes};
