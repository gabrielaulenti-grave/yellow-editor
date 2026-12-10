// Read-only historical replay gate. Use the existing server-side scoped RPC
// token; never put evidence, ROM files or credentials into CI artifacts.
import { mkdtemp,writeFile,rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
const expected=new Map([[101137,6566],[101156,6609],[101158,6889],[101205,6971],[101208,7045],[101337,7522]]);
const build="41766f3cce7f2b50d4b78b8f8004c31fc576bf6ad5a4a15ac8b1a7ff314e6251";
const [binary,rom,sym,js,wasm]=process.argv.slice(2);
if(!wasm)throw Error("Supply the native executable, ROM, symbols, JS and WASM paths.");
const base=process.env.BEACH_SUPABASE_URL,key=process.env.BEACH_SUPABASE_PUBLISHABLE_KEY,token=process.env.BEACH_CHECKPOINT_TOKEN;
if(!base||!key||!token)throw Error("Server-only Supabase credentials required for the read-only verification gate.");
const url=new URL("/rest/v1/rpc/beach_load",base);
if(url.protocol!=="https:"||url.username||url.password)throw Error("Invalid verification endpoint");
const response=await fetch(url,{method:"POST",redirect:"error",headers:{apikey:key,"Content-Type":"application/json",Accept:"application/json"},body:JSON.stringify({p_token:token}),signal:AbortSignal.timeout(30000)});
if(!response.ok)throw Error("Read-only evidence fetch failed: HTTP "+response.status);
let received=0,parts=[];
for await(const part of response.body){received+=part.length;if(received>8_000_000)throw Error("Historical checkpoint exceeds verification download bound");parts.push(Buffer.from(part));}
const training=JSON.parse(Buffer.concat(parts).toString("utf8")).training;
const records=new Map();
for(const g of training?.pendingGenerations||[]){
  for(const r of g.runs||[]){
    if(expected.has(r.run)&&r.replay){
      assert.equal(r.score,expected.get(r.run));
      assert.equal(r.replay.romBuildId,build);
      records.set(r.run,{...r,generation:g.generation});
    }
  }
}
if(records.size!==expected.size)throw Error("Original checkpoint does not contain all six recovered records; use the separately preserved private evidence export.");
const dir=await mkdtemp(join(tmpdir(),"beach-historical-"));
try{
  for(const [run,score] of expected){
    const file=join(dir,run+".json");
    await writeFile(file,JSON.stringify(records.get(run)),{mode:0o600});
    // Fresh emulator pair per run, so rewind/joypad history cannot leak across records.
    const result=spawnSync(process.execPath,["beach/verify-wasm-replay.mjs",binary,rom,sym,js,wasm,file],{encoding:"utf8",timeout:120000,maxBuffer:1_000_000});
    if(result.status!==0||result.error)throw Error("Historical emulator verification failed for run "+run+" (score "+score+")");
    const reports=result.stdout.split("\n").filter(s=>s.startsWith("{")).map(s=>JSON.parse(s));
    assert.ok(reports.some(r=>r.result==="pass"&&r.expected===score&&r.score===score&&r.frames===records.get(run).replay.frames),"Missing exact historical score verification");
    console.log(JSON.stringify({run,score,frames:records.get(run).replay.frames,verified:true}));
  }
  console.log("All six historical recordings reproduced in native and WASM emulators.");
}finally{await rm(dir,{recursive:true,force:true});}
