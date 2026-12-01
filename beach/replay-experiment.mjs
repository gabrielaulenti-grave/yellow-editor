// Deterministic replay feasibility experiment. Never publishes or archives a ROM.
// Both emulators start from the same pinned power-on state, not a RAM snapshot.
// This proves boot-to-frame input replay, not mid-course savestate restoration.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { openBeach } from "./emulator.mjs";

const [binary,rom,sym]=process.argv.slice(2);
if(!binary||!rom||!sym) throw Error("Usage: node replay-experiment.mjs <emulator> <rom> <sym>");
const a=await openBeach(binary,rom,sym);
const b=await openBeach(binary,rom,sym);
try {
 assert.equal(a.buildId,b.buildId);
 const inputs=[];
 const checkpoints=[];
 // A fixed, nontrivial command sequence exercises the complete input pipe.
 for(let i=0;i<1800;i++) {
   const action=i%137<15?1:i%137<32?2:i%137===100?3:0;
   inputs.push(action);
   const frame=await a.step(action,i%180===0);
   if(i%180===0) checkpoints.push({
     frame:i, state:frame.state,
     pixels:createHash("sha256").update(frame.pixels).digest("hex"),
   });
 }
 let n=0;
 for(let i=0;i<inputs.length;i++) {
   const frame=await b.step(inputs[i],i%180===0);
   if(i%180!==0) continue;
   const expected=checkpoints[n++];
   assert.deepEqual(frame.state,expected.state,`Replay diverged at frame ${i}`);
   assert.equal(createHash("sha256").update(frame.pixels).digest("hex"),expected.pixels,
     `Replay pixels diverged at frame ${i}`);
 }
 console.log(JSON.stringify({result:"pass",romBuildId:a.buildId,frames:inputs.length,
   checkpoints:checkpoints.length,packedInputsBytes:Math.ceil(inputs.length/4),
   limitation:"power-on replay only; no mid-course emulator state capture"}));
} finally {a.close();b.close();}
