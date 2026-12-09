// Assemble a bounded transaction without mutating the caller's training state.
// A generation and its successor checkpoint must commit together: otherwise an
// ephemeral Render restart can train the same generation twice.
import { inflateSync, deflateSync } from "node:zlib";
import { encodeState, decodeState, hash } from "./replay-codec.mjs";
const stripRun = run => { const {replay,...telemetry}=run; return telemetry; };
export function stripReplayFields(value) {
  if(Array.isArray(value)) return value.map(stripReplayFields);
  if(value && typeof value==="object") return Object.fromEntries(Object.entries(value).filter(([key])=>key!=="replay").map(([key,v])=>[key,stripReplayFields(v)]));
  return value;
}
function validateEvidence(record, reference) {
  const r=record.replay;
  if(!Number.isSafeInteger(record.run)||record.run<1||!Number.isSafeInteger(record.generation)||record.generation<1||!Number.isInteger(record.score)||record.score<0||record.score>9999||r?.format!=="binjgb-savestate-inputs-v1"||typeof r.romBuildId!=="string"||!Number.isSafeInteger(r.frames)||r.frames<1||r.frames>10000)throw Error("Invalid replay record");
  const state=inflateSync(Buffer.from(r.snapshot,"base64"),{maxOutputLength:1048576});
  const actions=Buffer.from(r.actions,"base64");
  if(hash(state)!==r.snapshotSha256||hash(actions)!==r.inputSha256||actions.length!==Math.ceil(r.frames/4))throw Error("Replay integrity mismatch");
  if(reference.buildId!==r.romBuildId)throw Error("Reference build mismatch");
  const {snapshot,compressedSnapshotBytes,...rest}=r;
  return {run:record.run,generation:record.generation,score:record.score,replay:{...rest,format:"binjgb-savestate-inputs-v2",state:encodeState(state,reference.bytes)}};
}
export function loadReference(record) {
  const r=record?.replay;
  if(r?.format!=="binjgb-savestate-inputs-v1")throw Error("Missing full reference");
  const bytes=inflateSync(Buffer.from(r.snapshot,"base64"),{maxOutputLength:1048576});
  if(hash(bytes)!==r.snapshotSha256)throw Error("Reference integrity mismatch");
  return {bytes,buildId:r.romBuildId,hash:r.snapshotSha256};
}
export function expandEvidence(record,reference) {
  if(!record)return null;
  const r=record.replay;
  if(r?.format==="binjgb-savestate-inputs-v1")return record;
  if(r?.format!=="binjgb-savestate-inputs-v2"||r.romBuildId!==reference.buildId)throw Error("Incompatible replay evidence");
  const raw=decodeState(r.state,reference.bytes);
  const inputs=Buffer.from(r.actions,"base64");
  if(hash(raw)!==r.snapshotSha256||hash(inputs)!==r.inputSha256||inputs.length!==Math.ceil(r.frames/4))throw Error("Invalid replay evidence");
  const snapshot=deflateSync(raw);
  const {state,...rest}=r;
  return {...record,replay:{...rest,format:"binjgb-savestate-inputs-v1",snapshot:snapshot.toString("base64"),compressedSnapshotBytes:snapshot.length}};
}
// existingRuns is the authoritative list of already-durable evidence IDs.
export function prepareCommit(training, reference, existingRuns=new Set()) {
  const evidence=new Map();
  const collect=(r,g)=>{if(r?.replay&&!existingRuns.has(r.run))evidence.set(r.run,validateEvidence({...r,generation:g},reference));};
  const generations=(training.pendingGenerations||[]).map(e=>{
    if(!Number.isSafeInteger(e.generation)||e.generation>=training.generation||e.generation<1||!Array.isArray(e.runs)||e.runs.length<1||e.runs.length>48||e.summary?.generation!==e.generation||e.summary?.runs!==e.runs.length)throw Error("Invalid generation archive");
    for(const r of e.runs)collect(r,e.generation);
    const runs=e.runs.map(stripRun);
    // Conservative headroom for Postgres jsonb text formatting.
    if(Buffer.byteLength(JSON.stringify(runs))>80000)throw Error("Generation telemetry exceeds safe limit");
    return {...e,runs};
  });
  for(const r of training.generationRuns||[])collect(r,training.generation);
  if(training.bestReplay?.replay)collect(training.bestReplay,training.bestReplay.generation);
  for(const r of training.pendingReplays||[])collect(r,r.generation);
  const {bestReplay,pendingReplays,pendingGenerations,...rest}=training;
  const checkpoint={...stripReplayFields(rest),pendingGenerations:[]};
  if(bestReplay)checkpoint.bestReplay=stripRun(bestReplay);
  if(Buffer.byteLength(JSON.stringify(checkpoint))>512000)throw Error("Checkpoint exceeds safe limit");
  const payload={...checkpoint,__beachCommit:{version:2,generations,evidence:[...evidence.values()]}};
  if(Buffer.byteLength(JSON.stringify(payload))>4000000)throw Error("Transaction exceeds safe limit");
  return {payload,evidenceRuns:[...evidence.keys()],generationCount:generations.length};
}
