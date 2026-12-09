import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync, inflateSync } from "node:zlib";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { openBeach, memoryFields } from "./emulator.mjs";
import { loadTraining, saveTraining, train } from "./training.mjs";
import { migrateTraining, backfillMilestones, recoverCurrentSpecialists, MILESTONE_AWARDS } from "./learner.mjs";
import { generationSummary } from "./telemetry.mjs";
import { remoteConfigured, restoreRemote, saveRemote, listArchivedRuns, readArchivedVideo, saveArchivedRun, saveGeneration, listGenerations, readGeneration, list500Videos, read500Video, save500Video, listExtendedVideos, readExtendedVideo, saveExtendedVideo } from "./remote-checkpoint.mjs";
import { encodeWebm } from "./video.mjs";

const pathFromHere = (path) => fileURLToPath(new URL(path, import.meta.url));
const env = process.env;
if (!env.BEACH_ROM || !env.BEACH_SYMBOLS) throw new Error("Set BEACH_ROM and BEACH_SYMBOLS to the local files exported from the patched checkout.");

const [romPath, symbolsPath] = await Promise.all([realpath(env.BEACH_ROM), realpath(env.BEACH_SYMBOLS)]);
for (const dir of ["../public", "../dist"]) {
  const root = await realpath(pathFromHere(dir)).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return pathFromHere(dir);
  });
  for (const path of [romPath, symbolsPath]) {
    const subpath = relative(root, path);
    if (subpath !== ".." && !subpath.startsWith(`..${sep}`) && !isAbsolute(subpath)) {
      throw new Error("Keep the trainer ROM and symbol file outside the editor's public and build directories.");
    }
  }
}
const data = resolve(env.BEACH_DATA || pathFromHere("./.data"));
await mkdir(data, { recursive: true });
const checkpoint = resolve(data, "training.json");
const emulator = await openBeach(
  resolve(env.BEACH_EMULATOR || pathFromHere("./.build/beach-emulator")),
  romPath, symbolsPath,
);
// Expose only symbol addresses and the hash of the server's pinned ROM,
 // never cartridge bytes. The player's own ROM stays inside their browser.
const matchingSymbols=new Map([...((await readFile(symbolsPath,"utf8")).matchAll(/^([\da-f]+):([\da-f]{4})\s+(\S+)/gim))]
  .map(([,bank,address,name])=>[name,parseInt(address,16)]));
const playerSymbols=JSON.stringify({
  sha256:createHash("sha256").update(await readFile(romPath)).digest("hex"),
  symbols:Object.fromEntries([...new Set(Object.values(memoryFields).map(([name])=>name))]
    .filter(name=>matchingSymbols.has(name)).map(name=>[name,matchingSymbols.get(name)])),
});
const controller = new AbortController();
const clients = new Map();
const allowedOrigins = new Set((env.BEACH_VIEWER_ORIGINS || "").split(",").map(value => value.trim()).filter(Boolean));
const clipPath = name => resolve(data, `${name}.json`);
const clips = new Map();
const records = [];
const milestoneVideos = [];
const extendedRecords = [];
const archivedGenerations = [];
let currentTraining;
const assets = new Map(await Promise.all([
  ["/", "index.html", "text/html"], ["/style.css", "style.css", "text/css"], ["/viewer.js", "viewer.js", "text/javascript"],
  ["/downloads/pokeyellow-landing-telemetry-disassembly.zip", "pokeyellow-landing-telemetry-disassembly.zip", "application/zip"],
  ["/play", "play.html", "text/html"], ["/play/", "play.html", "text/html"],
  ["/play/style.css", "play.css", "text/css"],
  ["/play/app.mjs", "play-app.mjs", "text/javascript"],
  ["/play/play-stats.mjs", "play-stats.mjs", "text/javascript"],
  ["/play/binjgb.js", "binjgb.js", "text/javascript"],
  ["/play/binjgb.wasm", "binjgb.wasm", "application/wasm"],
  ["/play/LICENSE.binjgb", "LICENSE.binjgb", "text/plain"],
].map(async ([route, file, type]) => [route, { type, contents: await readFile(pathFromHere(`../public/beach/${file}`)) }])));
let errorMessage;
let lastFrame = 0;
let realtimeDeadline = 0;
let lastEvent;
let lastArchiveRefresh=0;
const REMOTE_SAVE_MS=900000;
const ARCHIVE_REFRESH_MS=1800000;
let streamedBytes=0, streamedEvents=0, lastStreamReport=Date.now();
let stopping = false;

function viewerHeaders(req) {
  const origin = req.headers.origin;
  const ownHosts = [req.headers.host, env.BEACH_PUBLIC_HOST].filter(Boolean);
  if (origin && !allowedOrigins.has(origin) && !ownHosts.some(host => origin === `https://${host}` || origin === `http://${host}`)) return null;
  return { Vary: "Origin", ...(origin && { "Access-Control-Allow-Origin": origin }) };
}


let replayBusy=false;
const localReplayPage = "<!doctype html><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Local champion replay</title><style>body{background:#161a22;color:#eee;font:16px system-ui;max-width:650px;margin:24px auto;padding:12px}canvas{width:100%;max-width:480px;image-rendering:pixelated}button,select,input{margin:6px}input[type=range]{width:90%}</style><a href=\"/\" style=\"color:#9cf\">Live trainer</a><h1>Local champion replay</h1><p>ROM stays on this device. Select matching ROM once to remember it in this browser.</p><input id=\"rom\" type=\"file\" accept=\".gb,.gbc\"><button id=\"forget\">Forget ROM</button><p id=\"status\">Loading local storage…</p><button id=\"load\">Load latest champion</button><button id=\"export\">Export evidence</button><br><canvas id=\"screen\" width=\"160\" height=\"144\"></canvas><p id=\"info\"></p><button id=\"play\">Play / pause</button><button id=\"restart\">Restart</button><button id=\"back\">Previous frame</button><button id=\"step\">Next frame</button><select id=\"speed\"><option>.25</option><option>.5</option><option selected>1</option><option>2</option><option>4</option></select><input id=\"seek\" type=\"range\" min=\"1\" max=\"1\" value=\"1\"><script src=\"/play/binjgb.js\"></script><script>\nconst $=id=>document.getElementById(id);let rom,record,raw,inputs,m,e,ptr,j,frame=0,target=0,timer=null,meta;\nconst status=t=>$('status').textContent=t;\nconst hash=async b=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',b)),x=>x.toString(16).padStart(2,'0')).join('');\nconst bytes=s=>Uint8Array.from(atob(s),c=>c.charCodeAt(0));\nconst db=new Promise((ok,no)=>{const r=indexedDB.open('beach-replay-rom',1);r.onupgradeneeded=()=>r.result.createObjectStore('files');r.onsuccess=()=>ok(r.result);r.onerror=()=>no(r.error)});\nasync function storage(method,value){const d=await db;return new Promise((ok,no)=>{const t=d.transaction('files',method==='get'?'readonly':'readwrite');const s=t.objectStore('files');const r=method==='put'?s.put(value,'rom'):s[method]('rom');t.oncomplete=()=>ok(r.result);t.onerror=()=>no(t.error);t.onabort=()=>no(t.error)})}\nfunction stop(){clearInterval(timer);timer=null}\nfunction destroy(){stop();if(e){m._joypad_delete(j);m._emulator_delete(e);m._free(ptr);e=0}}\nasync function init(){meta=await fetch('/play/symbols.json').then(r=>r.json());try{rom=await storage('get')}catch{}if(rom&&await hash(rom)!==meta.sha256)rom=null;status(rom?'Matching ROM remembered. Load champion.':'Select matching ROM.')}\n$('rom').onchange=async()=>{try{const f=$('rom').files[0];if(!f||f.size>8388608)throw Error('Invalid ROM size');const b=new Uint8Array(await f.arrayBuffer());if(await hash(b)!==meta.sha256)throw Error('ROM fingerprint mismatch');destroy();rom=b;try{await storage('put',b);status('Matching ROM saved locally.')}catch{status('ROM loaded for this session; storage unavailable.')}}catch(e){status(e.message)}};\n$('forget').onclick=async()=>{destroy();rom=null;try{await storage('delete');status('Local ROM removed.')}catch(e){status('Could not remove stored ROM: '+e.message)}};\nfunction reset(){destroy();ptr=m._malloc(rom.length);m.HEAPU8.set(rom,ptr);e=m._emulator_new_simple(ptr,rom.length,44100,4096);if(!e)throw Error('Emulator initialization failed');j=m._joypad_new();m._emulator_set_default_joypad_callback(e,j);const p=m._malloc(raw.length);try{m.HEAPU8.set(raw,p);if(!m._beach_restore(e,p,raw.length))throw Error('Native/WASM state incompatible')}finally{m._free(p)}target=m._emulator_get_ticks_f64(e);frame=0}\nfunction read(name){return m._beach_read_u8(e,meta.symbols[name])}\nfunction bcd(name){const a=meta.symbols[name],l=m._beach_read_u8(e,a),h=m._beach_read_u8(e,a+1);return (h>>4)*1000+(h&15)*100+(l>>4)*10+(l&15)}\nfunction advance(){if(frame>=record.replay.frames)return;const a=(inputs[frame>>2]>>((frame&3)*2))&3;m._set_joyp_left(e,a===1);m._set_joyp_right(e,a===2);m._set_joyp_A(e,a===3);target+=70224;for(let n=0;;n++){const event=m._emulator_run_until_f64(e,target);if(event&16||n>600)throw Error('Emulator stalled');if(event&4)break}frame++}\nfunction draw(){const p=m._get_frame_buffer_ptr(e);$('screen').getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(m.HEAPU8.slice(p,p+92160)),160,144),0,0);$('seek').value=frame;const k=frame-1,a=(inputs[k>>2]>>((k&3)*2))&3;$('info').textContent='Frame '+frame+'/'+record.replay.frames+' | '+['Release','Left','Right','A'][a]+' | HP '+bcd('wSurfingMinigamePikachuHP')+' | Radness '+bcd('wSurfingMinigameRadnessScore')+' | Score '+bcd('wSurfingMinigameTotalScore');if(frame===record.replay.frames){stop();const score=bcd('wSurfingMinigameTotalScore'),routine=read('wSurfingMinigameRoutineNumber');status(score===record.score&&[10,11].includes(routine)?'Browser final score verified: '+score:'Replay diverged: '+score+' expected '+record.score)}}\nfunction seek(n){if(!e)return;stop();try{if(n<frame)reset();while(frame<n)advance();draw()}catch(e){status(e.message)}}\n$('load').onclick=async()=>{stop();$('load').disabled=true;try{if(!rom)throw Error('Select matching ROM first');const r=await fetch('/api/replay/evidence');if(!r.ok)throw Error(await r.text());record=await r.json();const v=record.replay;if(record.romSha256!==await hash(rom)||v.format!=='binjgb-savestate-inputs-v1'||!Number.isInteger(v.frames)||v.frames<1||v.frames>10000)throw Error('Incompatible recording');inputs=bytes(v.actions);raw=new Uint8Array(await new Response(new Blob([bytes(v.snapshot)]).stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer());if(inputs.length!==Math.ceil(v.frames/4)||await hash(inputs)!==v.inputSha256||await hash(raw)!==v.snapshotSha256)throw Error('Evidence hash mismatch');m??=await Binjgb({locateFile:f=>'/play/'+f});if(raw.length!==m._beach_state_size())throw Error('Native/WASM state layout differs');reset();$('seek').max=v.frames;status('Evidence integrity verified; play to verify final score '+record.score);advance();draw()}catch(e){status(e.message)}finally{$('load').disabled=false}};\n$('play').onclick=()=>{if(timer){stop();return}if(!e)return;timer=setInterval(()=>{try{advance();draw()}catch(e){stop();status(e.message)}},1000/59.7275/Number($('speed').value))};$('restart').onclick=()=>seek(1);$('back').onclick=()=>seek(Math.max(1,frame-1));$('step').onclick=()=>e&&seek(Math.min(record.replay.frames,frame+1));$('seek').onchange=()=>seek(Number($('seek').value));$('speed').onchange=()=>{if(timer){stop();$('play').click()}};$('export').onclick=()=>{if(!record)return;const u=URL.createObjectURL(new Blob([JSON.stringify(record)],{type:'application/json'}));const a=document.createElement('a');a.href=u;a.download='champion-'+record.score+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(u),1000)};init().catch(e=>status(e.message));\n</script>";
const replayPage = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Champion replay</title><style>body{background:#161a22;color:#eee;font:16px system-ui;max-width:650px;margin:24px auto;padding:12px}canvas{width:100%;max-width:480px;image-rendering:pixelated}button,select,input{margin:8px}input{width:90%}</style><a href="/" style="color:#9cf">Live trainer</a><h1>Champion replay</h1><p id="status">Load latest recorded champion</p><button id="load">Load champion</button><br><canvas id="screen" width="160" height="144"></canvas><br><button id="play">Play / pause</button><button id="restart">Restart</button><button id="step">Step</button><select id="speed"><option>.25</option><option>.5</option><option selected>1</option><option>2</option><option>4</option></select><input id="seek" type="range" min="0" max="0" value="0"><script>
const el=id=>document.getElementById(id);let frames=[],i=0,timer=null,epoch=0;
function stop(){clearInterval(timer);timer=null}
async function draw(){const n=++epoch;const f=frames[i];if(!f)return;el('seek').value=i;const bytes=Uint8Array.from(atob(f),c=>c.charCodeAt(0));const raw=await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer();if(n===epoch)el('screen').getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(raw),160,144),0,0)}
el('load').onclick=async()=>{stop();el('load').disabled=true;el('status').textContent='Reconstructing and verifying champion…';try{const r=await fetch('/api/replay/latest');if(!r.ok)throw Error(await r.text());const d=await r.json();frames=d.frames;i=0;el('seek').max=frames.length-1;el('status').textContent='Verified score: '+d.score+' | Generation '+d.generation+' | '+d.frameCount+' emulator frames';await draw()}catch(e){el('status').textContent=e.message}finally{el('load').disabled=false}};
el('play').onclick=()=>{if(timer){stop();return}if(!frames.length)return;timer=setInterval(()=>{if(i>=frames.length-1){stop();return}i++;draw()},1000/59.7275*5/Number(el('speed').value))};el('restart').onclick=()=>{stop();i=0;draw()};el('step').onclick=()=>{stop();i=Math.min(i+1,frames.length-1);draw()};el('seek').oninput=()=>{stop();i=Number(el('seek').value);draw()};el('speed').onchange=()=>{if(timer){stop();el('play').click()}};
</script>`;
async function latestReplay(){
  if(currentTraining?.bestReplay?.replay?.romBuildId===emulator.buildId)return currentTraining.bestReplay;
  const candidates=(currentTraining?.generationRuns||[]).filter(r=>r.replay).map(r=>({...r,generation:currentTraining.generation}));
  for(const row of [...archivedGenerations].sort((a,b)=>b.generation-a.generation).slice(0,12)){
    const snapshot=await readGeneration(row.generation);
    for(const r of snapshot?.runs||[])if(r.replay)candidates.push({...r,generation:row.generation});
    if(candidates.length && candidates.some(r=>r.score===currentTraining?.highScore))break;
  }
  return candidates.sort((a,b)=>b.score-a.score)[0];
}
async function reconstructReplay(record){
  const r=record.replay;
  if(r.format!=="binjgb-savestate-inputs-v1"||r.romBuildId!==emulator.buildId||!Number.isSafeInteger(r.frames)||r.frames<1||r.frames>10000)throw Error("Incompatible replay");
  const state=inflateSync(Buffer.from(r.snapshot,"base64"),{maxOutputLength:1048576});
  const inputs=Buffer.from(r.actions,"base64");
  const sha=b=>createHash("sha256").update(b).digest("hex");
  if(inputs.length!==Math.ceil(r.frames/4)||sha(state)!==r.snapshotSha256||sha(inputs)!==r.inputSha256)throw Error("Replay integrity mismatch");
  const player=await openBeach(resolve(env.BEACH_EMULATOR||pathFromHere("./.build/beach-emulator")),romPath,symbolsPath);
  try{
    await player.restore(state);const frames=[];let result;
    for(let i=0;i<r.frames;i++){
      const capture=i%5===0||i===r.frames-1;
      result=await player.step((inputs[i>>2]>>((i&3)*2))&3,capture);
      if(capture)frames.push(encode(result.pixels));
    }
    if(result.state.score!==record.score||![10,11].includes(result.state.routine))throw Error("Replay diverged");
    return {score:record.score,generation:record.generation,frameCount:r.frames,frames};
  }finally{player.close()}
}

const server = createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url, "http://beach.local");
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (req.method !== "GET") {
    res.writeHead(405, { Allow: "GET" }).end();
    return;
  }
  if(url.pathname==="/replay/local")return res.writeHead(200,{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store"}).end(localReplayPage);
  if(url.pathname==="/api/replay/evidence"){
    void (async()=>{try{const record=await latestReplay();if(!record)return res.writeHead(404).end("No replay recorded yet; waiting for the next completed course");if(record.replay.romBuildId!==emulator.buildId)return res.writeHead(409).end("Champion uses a different ROM build");res.writeHead(200,{"Content-Type":"application/json","Cache-Control":"no-store"}).end(JSON.stringify({...record,romSha256:JSON.parse(playerSymbols).sha256,emulatorVersion:"8abd0d38d5bf109d7c280b27d815a8b53168adde"}));}catch(error){console.error(error.message);res.writeHead(503).end("Evidence unavailable")}})();return;
  }
  if(url.pathname==="/replay")return res.writeHead(200,{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store"}).end(replayPage);
  if(url.pathname==="/api/replay/latest")return res.writeHead(410,{"Content-Type":"text/plain"}).end("Use the local replay player at /replay/local.");
  if(url.pathname==="/api/replay/latest-disabled"){
    if(replayBusy)return res.writeHead(429).end("Replay already being reconstructed");
    replayBusy=true;
    void (async()=>{try{
      const record=await latestReplay();
      if(!record)return res.writeHead(404).end("No replay recorded yet; waiting for the next completed course");
      const replay=await reconstructReplay(record);
      res.writeHead(200,{"Content-Type":"application/json","Cache-Control":"no-store"}).end(JSON.stringify(replay));
    }catch(error){console.error("Replay failed:",error.message);res.writeHead(503).end("Replay verification failed");}finally{replayBusy=false}})();
    return;
  }
  if (url.pathname === "/api/live") {
    const headers = viewerHeaders(req);
    if (!headers) {
      res.writeHead(403).end();
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
      ...headers,
    });
    res.flushHeaders();
    const client = { normal: url.searchParams.get("pace") === "normal" };
    clients.set(res, client);
    res.on("close", () => clients.delete(res));
    if (errorMessage) res.write(`event: failure\ndata: ${JSON.stringify(errorMessage)}\n\n`);
    else if (lastEvent) res.write(lastEvent);
    return;
  }
  if (url.pathname === "/api/clips/first" || url.pathname === "/api/clips/best") {
    const headers = viewerHeaders(req);
    if (!headers) return res.writeHead(403).end();
    const clip = clips.get(url.pathname.slice("/api/clips/".length));
    if (!clip) return res.writeHead(404, headers).end();
    res.writeHead(200, { ...headers, "Content-Type": "application/json", "Cache-Control": "no-store" }).end(clip.contents);
    return;
  }
  if (url.pathname === "/api/generation/current") {
    const headers = viewerHeaders(req);
    if (!headers) return res.writeHead(403).end();
    if (!currentTraining) return res.writeHead(503).end();
    const runs = currentTraining.generationRuns || [];
    return res.writeHead(200, { ...headers, "Content-Type": "application/json", "Cache-Control": "no-store" })
      .end(JSON.stringify({ summary: generationSummary(currentTraining.generation, runs), runs }));
  }
  if (url.pathname === "/api/generations") {
    const headers = viewerHeaders(req);
    if (!headers) return res.writeHead(403).end();
    return res.writeHead(200, { ...headers, "Content-Type": "application/json", "Cache-Control": "no-store" })
      .end(JSON.stringify(archivedGenerations));
  }
  const generationMatch = url.pathname.match(new RegExp("^/api/generations/([1-9][0-9]{0,8})$"));
  if (generationMatch) {
    const headers = viewerHeaders(req);
    if (!headers) return res.writeHead(403).end();
    const generation = Number(generationMatch[1]);
    if (!archivedGenerations.some(row => row.generation === generation)) return res.writeHead(404, headers).end();
    void readGeneration(generation).then(snapshot => {
      if (!snapshot) return res.writeHead(404, headers).end();
      res.writeHead(200, { ...headers, "Content-Type": "application/json", "Cache-Control": "no-store" })
        .end(JSON.stringify(snapshot));
    }).catch(error => {
      console.error("Archived generation read failed:", error.message);
      if (!res.headersSent) res.writeHead(503).end();
    });
    return;
  }
  if (url.pathname === "/api/milestones") {
    const headers = viewerHeaders(req);
    if (!headers) return res.writeHead(403).end();
    res.writeHead(200, {...headers, "Content-Type":"application/json", "Cache-Control":"no-store"})
      .end(JSON.stringify(milestoneVideos));
    return;
  }
  const milestoneMatch = url.pathname.match(/^\/api\/milestones\/([1-9][0-9]{0,14})$/);
  if (milestoneMatch) {
    const headers = viewerHeaders(req);
    if (!headers) return res.writeHead(403).end();
    const id = milestoneMatch[1];
    if (!milestoneVideos.some(entry => String(entry.id) === id))
      return res.writeHead(404,headers).end();
    void read500Video(id).then(video => {
      if (!video) return res.writeHead(404,headers).end();
      res.writeHead(200, {
        ...headers, "Content-Type":"video/webm", "Cache-Control":"no-store",
        "Content-Length":video.length,"X-Content-Type-Options":"nosniff",
        "Content-Disposition":`inline; filename="pikachus-beach-500-trick-${id}.webm"`,
      }).end(video);
    }).catch(error => {
      console.error("Milestone recording read failed:",error.message);
      if (!res.headersSent) res.writeHead(503).end();
    });
    return;
  }
  if (url.pathname === "/api/extended-records") {
    const headers=viewerHeaders(req);
    if(!headers) return res.writeHead(403).end();
    return res.writeHead(200,{...headers,"Content-Type":"application/json","Cache-Control":"no-store"})
      .end(JSON.stringify(extendedRecords));
  }
  const extendedMatch=url.pathname.match(new RegExp("^/api/extended-records/([1-9][0-9]{0,14})$"));
  if(extendedMatch) {
    const headers=viewerHeaders(req);
    if(!headers) return res.writeHead(403).end();
    const id=extendedMatch[1];
    if(!extendedRecords.some(item=>String(item.id)===id))
      return res.writeHead(404,headers).end();
    void readExtendedVideo(id).then(video=>{
      if(!video) return res.writeHead(404,headers).end();
      res.writeHead(200,{...headers,"Content-Type":"video/webm",
        "Cache-Control":"no-store","Content-Length":video.length,
        "X-Content-Type-Options":"nosniff",
        "Content-Disposition":`inline; filename="beach-super-maxout-${id}.webm"`,
      }).end(video);
    }).catch(error=>{
      console.error("Extended video read failed:",error.message);
      if(!res.headersSent) res.writeHead(503).end();
    });
    return;
  }
  if (url.pathname === "/api/records") {
    const headers = viewerHeaders(req);
    if (!headers) return res.writeHead(403).end();
    res.writeHead(200, { ...headers, "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(records));
    return;
  }
  const videoMatch = /^\/api\/records\/([1-9][0-9]{0,14})$/.exec(url.pathname);
  if (videoMatch) {
    const headers = viewerHeaders(req);
    if (!headers) return res.writeHead(403).end();
    const id = videoMatch[1];
    if (!records.some(record => String(record.id) === id)) return res.writeHead(404, headers).end();
    void readArchivedVideo(id).then(video => {
      if (!video) return res.writeHead(404, headers).end();
      res.writeHead(200, {
        ...headers, "Content-Type": "video/webm", "Cache-Control": "no-store",
        "Content-Length": video.length, "X-Content-Type-Options": "nosniff",
        "Content-Disposition": `inline; filename="pikachus-beach-record-${id}.webm"`,
      }).end(video);
    }).catch(error => {
      console.error("Video archive read failed:", error.message);
      if (!res.headersSent) res.writeHead(503).end();
    });
    return;
  }
  if (url.pathname === "/play/symbols.json") {
    return res.writeHead(200, {
      "Content-Type":"application/json; charset=utf-8",
      "Cache-Control":"no-store","X-Content-Type-Options":"nosniff",
    }).end(playerSymbols);
  }
  if (url.pathname === "/api/health") {
    res.writeHead(errorMessage ? 503 : 200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ ok: !errorMessage }));
    return;
  }
  const asset = assets.get(url.pathname === "/index.html" ? "/" : url.pathname);
  if (asset) {
    const isZip=url.pathname.endsWith("/pokeyellow-landing-telemetry-disassembly.zip");
    res.writeHead(200, {
      "Content-Type": isZip || asset.type==="application/wasm" ? asset.type : `${asset.type}; charset=utf-8`,
      "Content-Length": asset.contents.length,
      "X-Content-Type-Options": "nosniff",
      ...(url.pathname.startsWith("/play") ? {"Referrer-Policy":"no-referrer","Cache-Control":"no-store"} : {}),
      ...(isZip ? { "Content-Disposition": 'attachment; filename="pokeyellow-landing-telemetry-disassembly.zip"' } : {}),
    });
    res.end(asset.contents);
    return;
  }
  res.writeHead(404).end();
});

function broadcast(event) {
  for (const res of clients.keys()) {
    if (res.writableLength < 65536) {
      res.write(event);
      streamedBytes+=Buffer.byteLength(event);
      streamedEvents++;
    }
  }
  if(Date.now()-lastStreamReport>=3600000) {
    console.log("Live SSE hourly estimated bytes:",streamedBytes,"events:",streamedEvents);
    streamedBytes=0;streamedEvents=0;lastStreamReport=Date.now();
  }
}

function stop() {
  if (stopping) return;
  stopping = true;
  controller.abort();
  for (const res of clients.keys()) res.end();
  server.close();
}

const encode = pixels => deflateSync(pixels, { level: 1 }).toString("base64");

function publicClip({ finished, score, progress, wipeouts, frames }) {
  return JSON.stringify({ finished, score, progress, wipeouts, frames: frames.map(({ frame, action }) => ({ frame, action })) });
}

async function saveClips(round, frames, fullFrames, meta) {
  const names = [];
  if (!clips.has("first")) names.push("first");
  if (round.finished && (!clips.has("best") || round.score > clips.get("best").score)) names.push("best");
  if (!names.length && !fullFrames) return;
  const clip = {
    ...round,
    frames: frames.map(({ pixels, action }) => ({ frame: encode(pixels), action })),
  };
  for (const name of names) {
    const path = clipPath(name);
    await writeFile(`${path}.tmp`, JSON.stringify({ ...clip, romId: emulator.id }), { mode: 0o600 });
    await rename(`${path}.tmp`, path);
    clips.set(name, { score: clip.score, contents: publicClip(clip) });
  }
  if (fullFrames?.length && remoteConfigured()) {
    let fullVideo = null;
    let fullVideoError = null;
    if (meta.isRecord || meta.isExtendedRecord || meta.isMaxout ||
        (meta.specialCount && !meta.fullCaptureTruncated)) {
      try {
        fullVideo = await encodeWebm(fullFrames);
      } catch (error) {
        fullVideoError = error;
      }
    }
    if (meta.isRecord && fullVideo) {
      try {
        const inserted = await saveArchivedRun(emulator.id, round.score, meta.generation, meta.total, fullVideo);
        if (inserted) {
          records.splice(0, records.length, ...await listArchivedRuns());
          console.log(`Archived record run: ${round.score} points, ${fullVideo.length} bytes`);
        }
      } catch (error) {
        console.error("High-score video archival failed:",error.message);
      }
    } else if (meta.isRecord && fullVideoError) {
      console.error("High-score video encoding failed:",fullVideoError.message);
    }
    if (meta.isExtendedRecord || meta.isMaxout) {
      const firstMaxout=meta.isMaxout && !extendedRecords.some(item=>item.firstMaxout);
      try {
        let video=meta.fullCaptureTruncated ? null : fullVideo;
        // Preserve a short visual witness rather than discard a genuine
        // first max-out when the run is longer than the capture/file limit.
        if(!video && frames.length)
          video=await encodeWebm(frames.map(frame=>deflateSync(frame.pixels,{level:1})));
        if(!video) throw new Error("No encodable extended-record frames");
        const inserted=await saveExtendedVideo(emulator.id,round,
          {...meta,firstMaxout},video);
        if(inserted) {
          extendedRecords.splice(0,extendedRecords.length,...await listExtendedVideos());
          console.log(`Archived extended record ${round.extendedScore} (game ${round.score}) run ${meta.total}, first maxout=${firstMaxout}`);
        }
      } catch(error) {
        console.error("Extended-score archival failed:",error.message);
      }
    }
    if (meta.specialCount > 0) {
      // A special video is stored regardless of whether the course finished
      // or achieved a record. The archive never evicts these rare events.
      let evidence = meta.fullCaptureTruncated ? null : fullVideo;
      let fullRun = !!evidence;
      if (!evidence && meta.specialFrames?.length) {
        evidence = await encodeWebm(meta.specialFrames);
        fullRun = false;
      }
      if (!evidence) throw new Error("Unable to encode verified +500 evidence");
      const inserted = await save500Video(emulator.id, round, meta, evidence, fullRun);
      if (inserted) {
        milestoneVideos.splice(0, milestoneVideos.length, ...await list500Videos());
        console.log(`Preserved ${meta.specialCount} verified +500 trick(s) from run ${meta.total}; ${fullRun ? "full run" : "maneuver clip"} ${evidence.length} bytes`);
      }
    }
  }
}

try {
  // A configured remote store is authoritative after a restart. Never silently
  // start at generation 1 if remote restoration fails: that can erase progress.
  const training = migrateTraining(remoteConfigured()
    ? (await restoreRemote(emulator.id)) ?? await loadTraining(checkpoint, emulator.id)
    : await loadTraining(checkpoint, emulator.id));
  currentTraining = training;
  let lastRemoteSave = 0;
  if (remoteConfigured()) {
    records.splice(0, records.length, ...await listArchivedRuns());
    extendedRecords.splice(0,extendedRecords.length,...await listExtendedVideos());
    archivedGenerations.splice(0, archivedGenerations.length, ...await listGenerations());
    // Earlier +350 discoveries exist in per-generation telemetry, but no
    // weights were saved. Recover their genuine first-run provenance without
    // claiming to reproduce those historic candidate policies.
    const earliest = new Map();
    for (const row of [...archivedGenerations].reverse()) {
      for (const award of MILESTONE_AWARDS) {
        if ((row.tricks?.[String(award)] || 0) > 0 && !earliest.has(award))
          earliest.set(award,row.generation);
      }
    }
    const discovered = [];
    for (const generation of new Set(earliest.values())) {
      const snapshot=await readGeneration(generation);
      if (snapshot && Array.isArray(snapshot.runs))
        discovered.push({generation,runs:snapshot.runs});
    }
    discovered.push({generation:training.generation,runs:training.generationRuns || []});
    backfillMilestones(training,discovered);
    recoverCurrentSpecialists(training);
    milestoneVideos.splice(0, milestoneVideos.length, ...await list500Videos());
    if (records.length) training.highScore = Math.max(training.highScore || 0, records[0].score);
  }
  console.log(`Checkpoint store: ${remoteConfigured() ? "remote + local" : "local only (ephemeral)"}`);
  for (const name of ["first", "best"]) {
    try {
      const clip = JSON.parse(await readFile(clipPath(name), "utf8"));
      if (clip.romId === emulator.id) clips.set(name, { score: clip.score, contents: publicClip(clip) });
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  server.listen(Number(env.PORT || 8787), env.HOST || "127.0.0.1", () => {
    const { address, port } = server.address();
    console.log(`Pikachu’s Beach trainer listening on ${address}:${port}`);
  });
  server.on("error", (error) => {
    console.error(error);
    stop();
    process.exitCode = 1;
  });
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  await train(emulator, training, {
    signal: controller.signal,
    checkpoint: async (value, context = {}) => {
      await saveTraining(checkpoint, emulator.id, value);
      if (!remoteConfigured()) return;
      const mustArchive = value.pendingGenerations?.length > 0;
      const due = lastRemoteSave === 0 || Date.now() - lastRemoteSave >= REMOTE_SAVE_MS;
      if (!mustArchive && !context.milestone && !due) return;
      // Freeze training at a safe boundary during a persistence outage.
      // No additional rounds or growing queue while the current commit is unacknowledged.
      let delay = 60_000;
      while(!controller.signal.aborted) {
        try {
          const committed = await saveRemote(emulator.id,value);
          lastRemoteSave = Date.now();
          await saveTraining(checkpoint,emulator.id,value);
          if(committed?.generationCount)console.log("Archived generations:",committed.generationCount);
          break;
        } catch(error) {
          console.error("Persistence paused:",error.message);
          if(/HTTP 4(?!08|25|29)\\d\\d|permanent rejection|safe limit|Invalid generation|integrity mismatch|Reference build mismatch/.test(error.message)) {
            // Validation errors require operator attention; never resend them.
            while(!controller.signal.aborted)await new Promise(resolve=>setTimeout(resolve,30000));
            return;
          }
          const until=Date.now()+delay;
          while(!controller.signal.aborted&&Date.now()<until)
            await new Promise(resolve=>setTimeout(resolve,Math.min(1000,until-Date.now())));
          delay=Math.min(3600000,delay*2);
        }
      }
      if(controller.signal.aborted)return;
      if(mustArchive && Date.now()-lastArchiveRefresh>=ARCHIVE_REFRESH_MS) {
        try {
          archivedGenerations.splice(0,archivedGenerations.length,...await listGenerations());
          lastArchiveRefresh=Date.now();
        } catch(error) {console.error("Archive index refresh failed:",error.message);}
      }
    },
    saveClip: saveClips,
    wantsFrame: () => clients.size > 0 && performance.now() - lastFrame >= 1000 / 10,
    publish(pixels, state) {
      lastFrame = performance.now();
      const frame = encode(pixels);
      lastEvent = `data: ${JSON.stringify({ ...state, frame, records, extendedRecords, milestoneVideos, clips: [...clips.keys()] })}\n\n`;
      broadcast(lastEvent);
    },
    pace() {
      if (![...clients.values()].some(client => client.normal)) {
        realtimeDeadline = 0;
        return;
      }
      const now = performance.now();
      realtimeDeadline = Math.max(now - 33, realtimeDeadline) + 1000 * 70224 / 4194304;
      const wait = realtimeDeadline - now;
      if (wait > 1) return delay(wait);
    },
  });
} catch (error) {
  console.error(error);
  errorMessage = "The trainer stopped. Check the server logs and restart the service.";
  broadcast(`event: failure\ndata: ${JSON.stringify(errorMessage)}\n\n`);
  process.exitCode = 1;
  stop();
} finally {
  emulator.close();
}
