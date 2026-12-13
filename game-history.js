const { randomUUID } = require('node:crypto');
const { transaction, quizContent, fail } = require('./content-store');
async function event(client, runId, roundId, kind, payload, at = Date.now()) {
    if (!runId) return;
    await client.query('INSERT INTO game_events(run_id,round_id,kind,event_at,payload) VALUES($1,$2,$3,$4,$5)', [runId,roundId,kind,new Date(at),JSON.stringify(payload)]);
}
async function activate(db, quizId, scope) {
    return transaction(db, async client => {
        const quiz=(await client.query('SELECT * FROM quizzes WHERE id=$1 AND archived_at IS NULL FOR UPDATE',[quizId])).rows[0];
        if(!quiz)throw fail(404,'Cuestionario no encontrado.');
        const content=await quizContent(client,quizId);
        if(!content.length)throw fail(400,'El cuestionario no tiene preguntas.');
        const instance=(await client.query('INSERT INTO quiz_instances(quiz_id) VALUES($1) RETURNING id',[quizId])).rows[0];
        await client.query('UPDATE quizzes SET last_activated_at=clock_timestamp() WHERE id=$1',[quizId]);
        const runId=randomUUID();
        await client.query('INSERT INTO game_runs(id,quiz_instance_id,quiz_id,quiz_revision,quiz_name,scope,content) VALUES($1,$2,$3,$4,$5,$6,$7)',[runId,instance.id,quiz.id,quiz.revision,quiz.name,scope,JSON.stringify(content)]);
        await event(client,runId,null,'quiz-ready',{quizId:quiz.id,name:quiz.name,runId});
        return {quizId:quiz.id,quizInstanceId:instance.id,runId,quizName:quiz.name,questions:content};
    });
}
async function startRound(db, session, round, payload) {
    if(!session.runId)return;
    return transaction(db,async client=>{
        await client.query(`INSERT INTO game_rounds(id,run_id,position,question_id,question_revision,question_text,options,correct_option,time_limit,starts_at,ends_at,accept_until)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,[round.roundId,session.runId,session.questionIndex,round.id,round.revision,round.text,JSON.stringify(round.options),round.correct_option,round.time_limit,new Date(round.startsAt),new Date(round.endsAt),new Date(round.acceptUntil)]);
        await event(client,session.runId,round.roundId,'start-question',{...payload,correctOption:round.correct_option});
    }, false);
}
function optionOrder(value) {
    return Array.isArray(value) && value.length===4 && new Set(value).size===4 && value.every(v=>Number.isInteger(v)&&v>=0&&v<=3) ? value : null;
}
const clientDate=value=>typeof value==='number'&&Number.isFinite(value)&&Math.abs(value)<8640000000000000?new Date(value):null;
async function saveAnswer(db,session,round,userId,displayName,data,timing,receivedAt,protocolMetadata = null) {
    if(!session.runId)return true;
    return transaction(db,async client=>{
        const correct=data.selectedOption===round.correct_option;
        const score=correct?timing.remainingMs:-timing.remainingMs;
        const serverElapsed=receivedAt-round.startsAt;
        const order=optionOrder(data.optionOrder);
        const result=await client.query(`INSERT INTO game_answers(run_id,round_id,user_id,twitch_user_id,display_name,selected_option,answer_text,option_order,elapsed_ms,server_elapsed_ms,drift_ms,received_at,client_started_at,client_sent_at,score,is_correct)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) ON CONFLICT(round_id,user_id) DO NOTHING RETURNING id`,
            [session.runId,round.roundId,userId,data.twitchUserId,displayName,data.selectedOption,round.options[data.selectedOption],JSON.stringify(order),timing.elapsedMs,serverElapsed,serverElapsed-timing.elapsedMs,new Date(receivedAt),clientDate(data.clientStartedAt),clientDate(data.clientSentAt),score,correct]);
        if(!result.rowCount)return false;
        await event(client,session.runId,round.roundId,'answer-received',{userId,twitchUserId:data.twitchUserId,displayName,selectedOption:data.selectedOption,elapsedMs:timing.elapsedMs,score,optionOrder:order,protocolMetadata},receivedAt);
        return true;
    }, false);
}
async function finish(db,session,manualStop,payload) {
    return transaction(db,async client=>{
        if(session.quizInstanceId)await client.query('UPDATE quiz_instances SET end_time=clock_timestamp() WHERE id=$1',[session.quizInstanceId]);
        if(session.runId){
            await client.query('UPDATE game_runs SET ended_at=clock_timestamp(),status=$1,final_scores=$2 WHERE id=$3',[manualStop?'stopped':'completed',JSON.stringify(session.userScores),session.runId]);
            await event(client,session.runId,null,manualStop?'quiz-end':'show-final-results',payload);
        }
    }, false);
}
function registerHistoryRoutes(app,db){ require('./admin-reports').registerAdminRoutes(app,db); }

module.exports={event,activate,startRound,saveAnswer,finish,optionOrder,registerHistoryRoutes};
