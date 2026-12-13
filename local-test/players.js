const fs=require('node:fs');const path=require('node:path');
const inline=source=>'<script>'+source.replace(/<\/script/gi,'<\/script')+'</script>';
function playerDocument({player,protocol='modern',view='desktop',projectRoot}){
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
 const controls=`
  const localState=document.getElementById('local-player-state');
  const localButton=document.getElementById('local-player-connect');
  function connectionState(){localState.textContent=socket.connected?'Conectado · User ${player}':'Desconectado';localState.className=socket.connected?'connected':'disconnected';localButton.textContent=socket.connected?'Desconectar':'Conectar';}
  socket.on('connect',connectionState);socket.on('disconnect',connectionState);connectionState();
  localButton.addEventListener('click',()=>socket.connected?socket.disconnect():socket.connect());
  showScreen(waitingContainer);
  waitingContainer.innerHTML='<h2>Jugador ${player}</h2><p>Esperando que el administrador lance una pregunta.</p>';
 `;
 const bar=`<div class="local-player-bar"><span><strong>Jugador ${player}</strong> · ${legacy?'Extensión anterior':'Extensión actual'}${mobile?' · Móvil':''}</span><span id="local-player-state">Conectando…</span><button id="local-player-connect" type="button">Conectar</button></div>`;
 const style=`.container-button-share{display:none!important}.local-player-bar{position:absolute;top:0;left:0;right:0;z-index:100;display:flex;gap:10px;flex-wrap:wrap;align-items:center;justify-content:space-between;padding:12px;background:#172238;color:#e6efff;font:12px system-ui}.local-player-bar button{border:1px solid #607491;border-radius:5px;padding:5px 9px;background:#263b5c;color:white;cursor:pointer}.connected{color:#86efac}.disconnected{color:#fda4af}body{background:#111827}`;
 const clockPath=path.join(projectRoot,'frontend/game-clock.js');
 const clock=legacy?'':fs.readFileSync(fs.existsSync(clockPath)?clockPath:path.join(projectRoot,'configWeb/src/viewer-assets/game-clock.js'),'utf8');
 return html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,'').replace(/<link\b[^>]*rel="stylesheet"[^>]*>/gi,'')
  .replace('<title>TriviaQuest Overlay</title>',`<title>QuizKyot · Jugador ${player} local</title>`)
  .replace('</head>',`<style>${css}\n${style}</style></head>`).replace('<body>','<body>'+bar)
  .replace('</body>',inline(bootstrap)+'<script src="/socket.io/socket.io.js"></script>'+inline(clock)+inline(script)+inline(controls)+'</body>');
}
function hubDocument(panelUrl,quizId,schema){return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>QuizKyot · Prueba local</title><style>
*{box-sizing:border-box}body{margin:0;background:#0b1220;color:#ecf2ff;font-family:system-ui}header{padding:14px 20px;background:#172238;border-bottom:1px solid #334763}h1{font-size:20px;margin:0 0 8px}p{font-size:13px;color:#b9c9df;margin:8px 0}.links{display:flex;gap:10px;flex-wrap:wrap;align-items:center}a,button{color:#e6efff;background:#263e64;border:1px solid #4a6590;border-radius:6px;padding:7px 11px;text-decoration:none;cursor:pointer;font-size:12px}.danger{background:#643042}main{display:grid;grid-template-columns:minmax(600px,1.4fr) minmax(360px,1fr);gap:12px;padding:12px;height:calc(100vh - 156px);min-height:700px}.admin-card,.player-card{background:#111c30;border:1px solid #334763;border-radius:10px;overflow:hidden;display:flex;flex-direction:column}.caption{padding:8px 12px;font-size:12px;color:#b9d3fa}.players{display:grid;grid-template-rows:1fr 1fr;gap:12px;min-height:0}iframe{border:0;width:100%;flex:1;min-height:0;background:#111827}.admin-card iframe{min-height:600px}#feedback{color:#86efac}select{background:#172238;color:white;border:1px solid #4a6590;border-radius:4px;padding:4px}@media(max-width:1000px){main{display:block;height:auto}.admin-card{height:850px;margin-bottom:12px}.players{grid-template-columns:1fr;grid-template-rows:400px 400px}.player-card{min-height:400px}}
</style></head><body><header><h1>QuizKyot · Administrador y dos jugadores</h1><p>Entorno local · Misma base, esquema aislado <b>${schema}</b> · Quiz de prueba #${quizId}. No modifica lo desplegado.</p><div class="links"><a href="${panelUrl}" target="_blank" rel="noreferrer">Admin en otra pestaña</a><a href="/local-test/player?player=1&protocol=legacy" target="_blank">Jugador 1</a><a href="/local-test/player?player=2&protocol=modern" target="_blank">Jugador 2</a><button id="reset">Preparar otra partida</button><button id="stop" class="danger">Detener entorno local</button><span id="feedback" role="status">Lanzá la primera pregunta desde el administrador.</span></div></header><main><section class="admin-card"><div class="caption">Administrador · controla el quiz, ve resultados e historial</div><iframe title="Administrador local" src="${panelUrl}"></iframe></section><section class="players"><article class="player-card"><div class="caption">Jugador 1 · protocolo anterior (responseTime)</div><iframe title="Jugador 1 local" src="/local-test/player?player=1&protocol=legacy"></iframe></article><article class="player-card"><div class="caption">Jugador 2 · protocolo actual (telemetría completa) · <select id="view" aria-label="Formato del jugador 2"><option value="desktop">Escritorio</option><option value="mobile">Móvil</option></select></div><iframe id="player-two" title="Jugador 2 local" src="/local-test/player?player=2&protocol=modern"></iframe></article></section></main><script>
const status=document.getElementById('feedback');
document.getElementById('view').onchange=event=>{document.getElementById('player-two').src='/local-test/player?player=2&protocol=modern&view='+event.target.value;status.textContent='Vista cambiada. Si la ronda ya comenzó, esperá a la siguiente pregunta.';};
async function action(kind){const button=document.getElementById(kind);button.disabled=true;try{const response=await fetch('/local-test/'+kind,{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});const data=await response.json();if(!response.ok)throw Error(data.error);status.textContent=kind==='stop'?'Entorno detenido. Podés cerrar esta pestaña.':'Partida preparada. Lanzá la primera pregunta desde el administrador.';}catch(error){status.textContent=error.message;}finally{button.disabled=false;}}
document.getElementById('reset').onclick=()=>action('reset');document.getElementById('stop').onclick=()=>action('stop');
</script></body></html>`;}
module.exports={playerDocument,hubDocument};
