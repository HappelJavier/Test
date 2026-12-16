const test=require('node:test');const assert=require('node:assert/strict');const path=require('node:path');const fs=require('node:fs');const vm=require('node:vm');
const {playerDocument,hubDocument}=require('../local-test/players');const projectRoot=path.resolve(__dirname,'../../..');
for(const protocol of ['legacy','modern'])for(const view of ['desktop','mobile']){
 test(`local ${protocol} ${view} uses an isolated player identity and only a local socket`,{skip:!fs.existsSync(path.join(projectRoot,'frontend/overlay.js'))&&!fs.existsSync(path.join(projectRoot,'configWeb/src/viewer-assets/overlay.js'))},()=>{
  const html=playerDocument({player:protocol==='legacy'?'1':'2',protocol,view,projectRoot});
  assert.ok(html.includes('io(window.location.origin)'));assert.ok(!html.includes('const socket = io("https://'));
  assert.ok(!html.includes('https://extension-files.twitch.tv'));assert.ok(!/@import/.test(html));assert.ok(html.includes('U_local_test_player_'));
  assert.ok(html.includes('testStorage.getItem'));assert.ok(!html.includes('localStorage.getItem'));assert.ok(html.includes('src="/socket.io/socket.io.js"'));
  for(const match of html.matchAll(/<script>([\s\S]*?)<\/script>/g))assert.doesNotThrow(()=>new vm.Script(match[1]));
 });
}
test('local hub embeds one administrator and two players, with explicit stop/reset controls',()=>{
 const html=hubDocument('http://127.0.0.1:18081',1,'quizkyot_local_test');assert.equal((html.match(/<iframe/g)||[]).length,3);assert.ok(html.includes('protocol=legacy'));assert.ok(html.includes('protocol=modern'));assert.ok(html.includes('Detener entorno local'));assert.ok(html.includes('Preparar otra partida'));
 assert.throws(()=>playerDocument({player:3,projectRoot}));
});

test('the two mobile views keep their respective answer protocol with controls outside the embedded game',()=>{
 const hub=hubDocument('http://127.0.0.1:18081',1,'quizkyot_local_test');
 for(const [player,protocol,payloadField] of [['1','legacy','responseTime: points'],['2','modern','elapsedMs,']]){
  assert.ok(hub.includes('Formato del jugador '+player));
  assert.ok(hub.includes('player='+player+'&amp;protocol='+protocol+'&amp;embedded=1'));
  const page=playerDocument({player,protocol,view:'mobile',embedded:true,projectRoot});
  assert.ok(page.includes(payloadField));
  assert.ok(!page.includes('id="local-player-connect"'));
 }
});

test('all sandbox queries select the schema within a transaction, including checked-out clients',async()=>{
 const {scopedDatabase}=require('../local-test/database');const calls=[];const pool={connect:async()=>({query:async(sql,params)=>{calls.push(sql);return {rows:[]};},release(){calls.push('release');}})};
 const db=scopedDatabase(pool,'quizkyot_local_test');await db.query('SELECT current_schema()');assert.deepEqual(calls,['BEGIN','SET LOCAL search_path TO "quizkyot_local_test"','SELECT current_schema()','COMMIT','release']);
 calls.length=0;const client=await db.getClient();await client.query('BEGIN');await client.query('SELECT 1');await client.query('COMMIT');client.release();assert.deepEqual(calls,['BEGIN','SET LOCAL search_path TO "quizkyot_local_test"','SELECT 1','COMMIT','release']);
 assert.throws(()=>scopedDatabase(pool,'public; DROP SCHEMA public'));
});
