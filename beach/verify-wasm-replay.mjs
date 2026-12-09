// Test the exact browser WASM core against the native emulator, privately.
import assert from "node:assert/strict";
import { readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { openBeach, memoryFields, decode } from "./emulator.mjs";
import { hash } from "./replay-codec.mjs";
const [binary,romPath,symPath,jsPath,wasmPath,...records]=process.argv.slice(2);
if(!wasmPath)throw Error("Usage: verify-wasm-replay.mjs native rom sym binjgb.js binjgb.wasm [record.json ...]");
const tmp=await mkdtemp(join(tmpdir(),"beach-wasm-"));
const native=await openBeach(binary,romPath,symPath);
try {
  const rom=await readFile(romPath), sym=await readFile(symPath,"utf8");
  const symbols=new Map([...sym.matchAll(/^([\da-f]+):([\da-f]{4})\s+(\S+)/gim)].map(([,bank,addr,name])=>[name,parseInt(addr,16)]));
  const loader=join(tmp,"binjgb.cjs");
  await writeFile(loader,await readFile(jsPath));
  const factory=createRequire(import.meta.url)(loader);
  const m=await factory({wasmBinary:await readFile(wasmPath)});
  assert.equal(m._beach_state_size(),199592);
  assert.equal(m._beach_frame_ticks(),70224);
  const ptr=m._malloc(rom.length);
  m.HEAPU8.set(rom,ptr);
  const e=m._emulator_new_simple(ptr,rom.length,44100,4096);
  assert.ok(e);
  const joy=m._joypad_new();
  m._emulator_set_default_joypad_callback(e,joy);
  try {
    let target=0;
    function restore(state) {
      assert.equal(state.length,m._beach_state_size());
      const p=m._malloc(state.length);
      try{m.HEAPU8.set(state,p);assert.equal(m._beach_restore(e,p,state.length),1);}
      finally{m._free(p);}
      target=m._emulator_get_ticks_f64(e);
    }
    function step(action) {
      m._set_joyp_left(e,action===1);m._set_joyp_right(e,action===2);m._set_joyp_A(e,action===3);
      target+=m._beach_frame_ticks();
      for(let n=0;;n++){
        const event=m._emulator_run_until_f64(e,target);
        assert.ok(!(event&16)&&n<600,"WASM stalled");
        if(event&4)break;
      }
      const bytes=[];
      const read=a=>m._beach_read_u8(e,a);
      for(const [label,width] of Object.values(memoryFields)){
        if(label==="__lookahead__")continue;
        const a=symbols.get(label);assert.ok(Number.isInteger(a),label);
        for(let i=0;i<width;i++)bytes.push(read(a+i));
      }
      const scroll=read(symbols.get("hSCX")), heights=symbols.get("wSurfingMinigameWaveHeight");
      for(let i=0;i<12;i++){
        const world=scroll+72+i*8, idx=(((scroll&15)+72+i*8)>>3)-2;
        bytes.push(idx<0||idx>=20?255:read(0x9800+((read(heights+idx)>>3)&31)*32+((world>>3)&31)));
      }
      return decode(Buffer.from(bytes));
    }
    async function compare(state,actions,score) {
      await native.restore(state);restore(state);
      let last;
      for(let i=0;i<actions.length;i++){
        last=(await native.step(actions[i])).state;
        assert.deepEqual(step(actions[i]),last,"Native/WASM memory diverged at frame "+i);
      }
      if(score!==undefined){assert.equal(last.score,score);assert.ok([10,11].includes(last.routine));}
      console.log(JSON.stringify({result:"pass",frames:actions.length,score:last.score,expected:score??null}));
    }
    // Generate a real snapshot from the pinned custom ROM; no historical data
    // or ROM bytes are committed or uploaded to workflow artifacts.
    const action=i=>i%137<15?1:i%137<32?2:i%137===100?3:0;
    for(let i=0;i<900;i++)await native.step(action(i));
    await compare(await native.snapshot(),Array.from({length:900},(_,i)=>action(i+900)));
    for(const path of records){
      const record=JSON.parse(await readFile(path,"utf8")), r=record.replay;
      assert.equal(r.format,"binjgb-savestate-inputs-v1");
      assert.equal(r.romBuildId,native.buildId);
      assert.ok(Number.isSafeInteger(r.frames)&&r.frames>0&&r.frames<=10000);
      const state=inflateSync(Buffer.from(r.snapshot,"base64"),{maxOutputLength:1048576});
      const inputs=Buffer.from(r.actions,"base64");
      assert.equal(hash(state),r.snapshotSha256);assert.equal(hash(inputs),r.inputSha256);
      assert.equal(inputs.length,Math.ceil(r.frames/4));
      await compare(state,Array.from({length:r.frames},(_,i)=>(inputs[i>>2]>>((i&3)*2))&3),record.score);
    }
  }finally{m._joypad_delete(joy);m._emulator_delete(e);m._free(ptr);}
}finally{native.close();await rm(tmp,{recursive:true,force:true});}
