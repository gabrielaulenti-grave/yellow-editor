// Offline verification of one archived generation run. Requires the privately
// compiled matching ROM, symbols, and native emulator. Never exposes ROM bytes.
import { readFile } from "node:fs/promises";
import { inflateSync } from "node:zlib";
import { createHash } from "node:crypto";
import { openBeach } from "./emulator.mjs";

const [binary,rom,sym,recordFile]=process.argv.slice(2);
if(!binary||!rom||!sym||!recordFile)
  throw Error("Usage: node verify-record-replay.mjs <emulator> <rom> <sym> <record.json>");
const record=JSON.parse(await readFile(recordFile,"utf8"));
const replay=record.replay;
if(replay?.format!=="binjgb-savestate-inputs-v1"||replay.verified===true)
  throw Error("Expected an unverified binjgb record replay.");
if(!Number.isSafeInteger(replay.frames)||replay.frames<1||replay.frames>10000)
  throw Error("Invalid frame count.");
const state=inflateSync(Buffer.from(replay.snapshot,"base64"),{maxOutputLength:1048576});
const inputs=Buffer.from(replay.actions,"base64");
if(inputs.length!==Math.ceil(replay.frames/4)) throw Error("Incorrect input count.");
const sha=bytes=>createHash("sha256").update(bytes).digest("hex");
if(sha(state)!==replay.snapshotSha256||sha(inputs)!==replay.inputSha256)
  throw Error("Archive integrity mismatch.");
const emulator=await openBeach(binary,rom,sym);
try {
 if(emulator.buildId!==replay.romBuildId) throw Error("ROM/build fingerprint mismatch.");
 await emulator.restore(state);
 let result;
 for(let i=0;i<replay.frames;i++)
   result=await emulator.step((inputs[i>>2]>>((i&3)*2))&3);
 if(!result||result.state.score!==record.score||
    !(result.state.routine===10||result.state.routine===11))
   throw Error(`Replay diverged: score=${result?.state.score}, routine=${result?.state.routine}, expected=${record.score}`);
 console.log(JSON.stringify({result:"pass",score:record.score,frames:replay.frames,romBuildId:emulator.buildId}));
} finally {emulator.close(); }
