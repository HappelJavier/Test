const test=require('node:test');const assert=require('node:assert/strict');
const {rankRows,summarizeRun,csv}=require('../report-stats');const {historyFilter}=require('../admin-reports');
const fixture=()=>({rounds:[{id:'r1',position:0,question_text:'Q1',question_revision:1,options:['A','B','C','D'],closed_at:'2026-12-11T12:00:00Z'},{id:'r2',position:1,question_text:'Q2',question_revision:1,options:['A','B','C','D'],closed_at:'2026-12-11T12:01:00Z'}],answers:[{id:1,round_id:'r1',user_id:1,twitch_user_id:'a',display_name:'Ana',score:10,is_correct:true,elapsed_ms:1000,selected_option:0,answer_text:'A'},{id:2,round_id:'r1',user_id:2,twitch_user_id:'b',display_name:'Beto',score:5,is_correct:true,elapsed_ms:2000,selected_option:0,answer_text:'A'},{id:3,round_id:'r2',user_id:1,twitch_user_id:'a',display_name:'Ana',score:-5,is_correct:false,elapsed_ms:1000,selected_option:1,answer_text:'B'},{id:4,round_id:'r2',user_id:2,twitch_user_id:'b',display_name:'Beto',score:10,is_correct:true,elapsed_ms:1500,selected_option:0,answer_text:'A'}],events:[]});
test('ranking preserves zero and negative points, shares tie positions and computes leader gaps',()=>{
 const rows=rankRows([{userId:1,displayName:'A',score:0,points:99},{userId:2,displayName:'B',score:0},{userId:3,displayName:'C',score:-3}]);
 assert.deepEqual(rows.map(row=>row.score),[0,0,-3]);assert.deepEqual(rows.map(row=>row.rank),[1,1,3]);assert.equal(rows[2].gap,3);
});
test('round and cumulative rankings show progression while annulments leave originals untouched',()=>{
 const source=fixture(),serialized=JSON.stringify(source);let result=summarizeRun(source);
 assert.equal(result.overallAdjusted[0].displayName,'Beto');assert.equal(result.rounds[1].cumulative[0].positionDelta,1);assert.deepEqual(result.rounds[0].votes,[2,0,0,0]);assert.equal(result.rounds[0].knownUnanswered,null);
 source.events.push({id:10,kind:'round-annulled',round_id:'r2',payload:{reason:'Pregunta incorrecta'},event_at:'2026-12-11T12:02:00Z'});result=summarizeRun(source);
 assert.equal(result.overallOriginal[0].score,15);assert.equal(result.overallAdjusted[0].displayName,'Ana');assert.equal(result.overallAdjusted[0].score,10);assert.equal(source.answers[2].score,-5);
 source.events.push({id:11,kind:'round-restored',round_id:'r2',payload:{reason:'Se confirma válida'}});assert.equal(summarizeRun(source).overallAdjusted[0].score,15);
 const untouched=fixture();summarizeRun(untouched);assert.equal(JSON.stringify(untouched),serialized);
});
test('identity links combine the participant journey without inventing non-answers',()=>{
 const source=fixture();source.answers[2].user_id=3;source.answers[2].twitch_user_id='real-a';source.events=[{kind:'identity-merged',payload:{fromUserId:1,toUserId:3}},{kind:'question-presented',round_id:'r1',payload:{twitchUserId:'a'}},{kind:'question-presented',round_id:'r1',payload:{twitchUserId:'silent'}}];
 const result=summarizeRun(source);assert.equal(result.participantCount,2);assert.equal(result.participants.find(row=>row.userId==='3').journey.length,2);assert.equal(result.rounds[0].knownUnanswered,1);
});
test('date, version, status and paging filters are validated and parameterized',()=>{
 const result=historyFilter({from:'2026-12-01',to:'2026-12-11',quizId:'4',revision:'2',status:'completed',search:"x' OR TRUE --",page:'2',pageSize:'10'});
 assert.equal(result.page,2);assert.equal(result.pageSize,10);assert.ok(result.where.includes('Buenos_Aires'));assert.ok(!result.where.includes('OR TRUE'));assert.ok(result.values.includes("%x' OR TRUE --%"));
 for(const query of [{from:'2026-02-30'},{from:'2026-12-12',to:'2026-12-11'},{status:'deleted'},{page:'-1'},{pageSize:'1000'},{quizId:'1 OR 1=1'}])assert.throws(()=>historyFilter(query));
});
test('CSV retains zeros, escapes cells and prevents spreadsheet formula evaluation',()=>{
 const result=csv(['Nombre','Puntos'],[['=SUM(A1)',0],['a"b',-5]]);
 assert.equal(result.charCodeAt(0),65279);assert.ok(result.includes("'=SUM(A1)"));assert.ok(result.includes('"0"'));assert.ok(result.includes('a""b'));assert.ok(result.includes('"-5"'));
});

test('panel and backend ship the same ranking rules in their independent repositories',{skip:!require('node:fs').existsSync(require('node:path').resolve(__dirname,'../../../configWeb/src/report-stats.js'))},()=>{
 const fs=require('node:fs'),path=require('node:path');
 assert.equal(fs.readFileSync(path.resolve(__dirname,'../report-stats.js'),'utf8'),fs.readFileSync(path.resolve(__dirname,'../../../configWeb/src/report-stats.js'),'utf8'));
});

test('round snapshots avoid double-counting accepted answers after an identity merge',()=>{
 const data={rounds:[{id:'r',position:0,closed_at:'2026-12-11T12:00:00Z',options:['A','B','C','D']}],answers:[{user_id:1,round_id:'r',twitch_user_id:'anon',display_name:'Anon',selected_option:0,answer_text:'A',is_correct:true,score:10,elapsed_ms:1000},{user_id:2,round_id:'r',twitch_user_id:'real',display_name:'Real',selected_option:1,answer_text:'B',is_correct:false,score:-5,elapsed_ms:2000}],events:[{kind:'identity-merged',payload:{fromUserId:1,toUserId:2}},{kind:'round-end',round_id:'r',payload:{roundResults:[{userId:2,twitchUserId:'anon',points:10}],optionVoteCounts:{0:1,1:0,2:0,3:0}}}]};
 const result=summarizeRun(data);assert.equal(result.overallOriginal.length,1);assert.equal(result.overallOriginal[0].score,10);assert.equal(result.rounds[0].responseCount,1);assert.equal(result.rounds[0].rawResponseCount,2);assert.equal(data.answers.length,2);
});
