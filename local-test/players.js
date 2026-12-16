const fs=require('node:fs');const path=require('node:path');
const inline=source=>'<script>'+source.replace(/<\/script/gi,'<\/script')+'</script>';
function playerDocument({player,protocol='modern',view='desktop',embedded=false,projectRoot}){
 if(!['1','2'].includes(String(player)))throw Error('Unknown test player');
 const legacy=protocol==='legacy',mobile=view==='mobile',name=mobile?'mobile':'overlay';
 const sourceRoot=legacy?path.join(__dirname,'legacy'):fs.existsSync(path.join(projectRoot,'frontend',name+'.js'))?path.join(projectRoot,'frontend'):path.join(projectRoot,'configWeb/src/viewer-assets');
 const html=fs.readFileSync(path.join(sourceRoot,name+'.html'),'utf8');
 const css=fs.readFileSync(path.join(sourceRoot,mobile?'style-mobile.css':'style.css'),'utf8').replace(/@import\s+url\([^)]*\)\s*;/g,'');
 let script=fs.readFileSync(path.join(sourceRoot,name+'.js'),'utf8');
 const remote=/io\(["']https:\/\/trivia-service-f0x2\.onrender\.com\/?["']\)/;
 if(!remote.test(script))throw Error('Player source has an unexpected backend URL; refusing to use a remote server');
 script=script.replace(remote,'io(window.location.origin)').replaceAll('localStorage','testStorage');
 const bootstrap=`
  const localPlayerId='U_local_test_player_${player}';
  const testStorage={getItem:key=>sessionStorage.getItem(localPlayerId+':'+key),setItem:(key,value)=>sessionStorage.setItem(localPlayerId+':'+key,value),removeItem:key=>sessionStorage.removeItem(localPlayerId+':'+key)};
  testStorage.setItem('twitchOpaqueId',localPlayerId);
  window.Twitch={ext:{viewer:{id:localPlayerId},onAuthorized(){},actions:{requestIdShare(){}}}};
 `;
 const connectionControls=embedded?`
  function connectionState(){parent.postMessage({type:'quizkyot-local-connection',connected:socket.connected},location.origin);}
  window.addEventListener('message',event=>{
   if(event.origin!==location.origin||event.source!==parent)return;
   if(event.data?.type==='quizkyot-local-toggle')socket.connected?socket.disconnect():socket.connect();
   if(event.data?.type==='quizkyot-local-status')connectionState();
  });
 `:`
  const localState=document.getElementById('local-player-state');
  const localButton=document.getElementById('local-player-connect');
  function connectionState(){localState.textContent=socket.connected?'Conectado · User ${player}':'Desconectado';localState.className=socket.connected?'connected':'disconnected';localButton.textContent=socket.connected?'Desconectar':'Conectar';}
  localButton.addEventListener('click',()=>socket.connected?socket.disconnect():socket.connect());
 `;
 const controls=`
  ${connectionControls}
  socket.on('connect',connectionState);socket.on('disconnect',connectionState);connectionState();
  showScreen(waitingContainer);
  waitingContainer.innerHTML='<h2>Jugador ${player}</h2><p>Esperando que el administrador lance una pregunta.</p>';
 `;
 const bar=embedded?'':`<div class="local-player-bar"><span><strong>Jugador ${player}</strong> · ${legacy?'Extensión anterior':'Extensión actual'}${mobile?' · Móvil':''}</span><span id="local-player-state">Conectando…</span><button id="local-player-connect" type="button">Conectar</button></div>`;
 const standaloneLayout=embedded?'':`body{height:100vh;display:flex;flex-direction:column}.local-player-game{position:relative;flex:1;min-height:0;overflow:${mobile?'auto':'hidden'}}`;
 const previewCanvas=mobile&&!legacy?'':'body{background:#111827}';
 const style=`.container-button-share,.container-button-share-mobile{display:none!important}.local-player-bar{flex:none;display:flex;gap:10px;flex-wrap:wrap;align-items:center;justify-content:space-between;padding:12px;background:#172238;color:#e6efff;font:12px system-ui}.local-player-bar button{border:1px solid #607491;border-radius:5px;padding:5px 9px;background:#263b5c;color:white;cursor:pointer}.connected{color:#86efac}.disconnected{color:#fda4af}${previewCanvas}${standaloneLayout}${mobile?'html,body{overflow-y:auto}':''}`;
 const clockPath=path.join(projectRoot,'frontend/game-clock.js');
 const clock=legacy?'':fs.readFileSync(fs.existsSync(clockPath)?clockPath:path.join(projectRoot,'configWeb/src/viewer-assets/game-clock.js'),'utf8');
 const viewport=html.includes('name="viewport"')?'':'<meta name="viewport" content="width=device-width, initial-scale=1">';
 return html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,'').replace(/<link\b[^>]*rel="stylesheet"[^>]*>/gi,'')
  .replace('<title>TriviaQuest Overlay</title>',`<title>QuizKyot · Jugador ${player} local</title>`)
  .replace('</head>',`${viewport}<style>${css}\n${style}</style></head>`)
  .replace('<body>',embedded?'<body>':'<body>'+bar+'<div class="local-player-game">')
  .replace('</body>',(embedded?'':'</div>')+inline(bootstrap)+'<script src="/socket.io/socket.io.js"></script>'+inline(clock)+inline(script)+inline(controls)+'</body>');
}
function hubDocument(panelUrl,quizId,schema){
 const players=[{id:1,protocol:'legacy',label:'Extensión anterior'},{id:2,protocol:'modern',label:'Extensión actual'}];
 const playerCards=players.map(({id,protocol,label})=>`<article class="player-card" data-player="${id}">
 <div class="player-toolbar"><span><strong>Jugador ${id}</strong> · ${label}</span>
 <select aria-label="Formato del jugador ${id}"><option value="desktop">Escritorio</option><option value="mobile">Móvil</option></select>
 <span class="player-connection" role="status">Conectando…</span><button type="button" class="player-toggle" disabled>Conectar</button></div>
 <div class="player-stage"><iframe title="Jugador ${id} local" src="/local-test/player?player=${id}&amp;protocol=${protocol}&amp;embedded=1"></iframe></div></article>`).join('');
 return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>QuizKyot · Prueba local</title><style>
* { box-sizing:border-box }
body { margin:0; background:#0b1220; color:#ecf2ff; font-family:system-ui }
header { padding:14px 20px; background:#172238; border-bottom:1px solid #334763 }
h1 { font-size:20px; margin:0 0 8px }
p { font-size:13px; color:#b9c9df; margin:8px 0 }
.links, .player-toolbar { display:flex; gap:8px; flex-wrap:wrap; align-items:center }
a, button { color:#e6efff; background:#263e64; border:1px solid #4a6590; border-radius:6px; padding:7px 11px; text-decoration:none; cursor:pointer; font-size:12px }
button:disabled { cursor:default; opacity:.6 }
.danger { background:#643042 }
main { display:grid; grid-template-columns:minmax(0,1.4fr) minmax(0,1fr); gap:12px; padding:12px; height:calc(100dvh - 156px); min-height:700px }
main:has(.player-card[data-view="mobile"]) { min-height:1000px }
.admin-card, .player-card { display:flex; flex-direction:column; min-width:0; min-height:0; background:#111c30; border:1px solid #334763; border-radius:10px; overflow:hidden }
.caption, .player-toolbar { flex:none; padding:8px 12px; font-size:12px; color:#b9d3fa }
.player-toolbar { background:#172238 }
.player-toolbar select { background:#172238; color:white; border:1px solid #607491; border-radius:4px; padding:4px }
.player-connection { margin-inline-start:auto; color:#fda4af }
.player-connection[data-connected="true"], #feedback { color:#86efac }
.player-toggle { padding:4px 8px }
.players { display:grid; grid-template-rows:repeat(2,minmax(0,1fr)); gap:12px; min-width:0; min-height:0 }
.player-stage { display:flex; justify-content:center; flex:1; min-height:0; background:#0b1220 }
iframe { display:block; border:0; width:100%; min-height:0; background:#111827 }
.admin-card iframe { flex:1 }
.player-card[data-view="mobile"] .player-stage { padding:10px }
.player-card[data-view="mobile"] iframe { width:min(100%,360px); border:1px solid #334763; border-radius:10px }
@media (min-width:1700px) {
  main:has(.player-card[data-view="mobile"] + .player-card[data-view="mobile"]) { min-height:700px }
  .players:has(.player-card[data-view="mobile"] + .player-card[data-view="mobile"]) {
    grid-template-columns:repeat(2,minmax(0,1fr)); grid-template-rows:minmax(0,1fr);
  }
}
@media (max-width:1000px) {
  main { display:block; height:auto }
  .admin-card { height:850px; margin-bottom:12px }
  .players { grid-template-rows:none; grid-auto-rows:minmax(440px,auto) }
  .player-card[data-view="mobile"] { min-height:480px }
}
</style></head><body>
<header><h1>QuizKyot · Administrador y dos jugadores</h1>
<p>Entorno local · Misma base, esquema aislado <b>${schema}</b> · Quiz de prueba #${quizId}. No modifica lo desplegado.</p>
<div class="links"><a href="${panelUrl}" target="_blank" rel="noreferrer">Admin en otra pestaña</a>
<a id="open-player-1" href="/local-test/player?player=1&amp;protocol=legacy" target="_blank">Jugador 1</a>
<a id="open-player-2" href="/local-test/player?player=2&amp;protocol=modern" target="_blank">Jugador 2</a>
<button id="reset">Preparar otra partida</button><button id="stop" class="danger">Detener entorno local</button>
<span id="feedback" role="status">Lanzá la primera pregunta desde el administrador.</span></div></header>
<main><section class="admin-card"><div class="caption">Administrador · controla el quiz, ve resultados e historial</div><iframe title="Administrador local" src="${panelUrl}"></iframe></section>
<section class="players" aria-label="Jugadores">${playerCards}</section></main>
<script>
const feedback=document.getElementById('feedback');
for(const card of document.querySelectorAll('.player-card')){
 const frame=card.querySelector('iframe');
 const format=card.querySelector('select');
 const connection=card.querySelector('.player-connection');
 const toggle=card.querySelector('.player-toggle');
 const player=card.dataset.player;
 const openLink=document.getElementById('open-player-'+player);
 const baseUrl=new URL(openLink.href);
 frame.addEventListener('load',()=>frame.contentWindow.postMessage({type:'quizkyot-local-status'},location.origin));
 toggle.addEventListener('click',()=>frame.contentWindow.postMessage({type:'quizkyot-local-toggle'},location.origin));
 window.addEventListener('message',event=>{
  if(event.origin!==location.origin||event.source!==frame.contentWindow||event.data?.type!=='quizkyot-local-connection')return;
  const connected=event.data.connected===true;
  connection.dataset.connected=String(connected);
  connection.textContent=connected?'Conectado · User '+player:'Desconectado';
  toggle.textContent=connected?'Desconectar':'Conectar';
  toggle.setAttribute('aria-label',toggle.textContent+' jugador '+player);
  toggle.disabled=false;
 });
 format.addEventListener('change',()=>{
  card.dataset.view=format.value;
  toggle.disabled=true;
  connection.dataset.connected='false';
  connection.textContent='Conectando…';
  const url=new URL(baseUrl);
  url.searchParams.set('view',format.value);
  openLink.href=url.href;
  url.searchParams.set('embedded','1');
  frame.src=url.href;
  feedback.textContent='Vista cambiada. Si la ronda ya comenzó, esperá a la siguiente pregunta.';
 });
}
async function action(kind){
 const button=document.getElementById(kind);
 button.disabled=true;
 try{
  const response=await fetch('/local-test/'+kind,{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
  const data=await response.json();
  if(!response.ok)throw Error(data.error);
  feedback.textContent=kind==='stop'?'Entorno detenido. Podés cerrar esta pestaña.':'Partida preparada. Lanzá la primera pregunta desde el administrador.';
 }catch(error){feedback.textContent=error.message;}finally{button.disabled=false;}
}
document.getElementById('reset').onclick=()=>action('reset');
document.getElementById('stop').onclick=()=>action('stop');
</script></body></html>`;}
module.exports={playerDocument,hubDocument};
