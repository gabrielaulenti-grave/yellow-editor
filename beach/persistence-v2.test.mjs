import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { deflateSync } from "node:zlib";
import { hash } from "./replay-codec.mjs";
import { prepareCommit, loadReference, expandEvidence } from "./persistence-v2.mjs";
function fixture(){
  const raw=randomBytes(199592), actions=Buffer.from([0x24,0x12]);
  const snapshot=deflateSync(raw);
  const replay={format:"binjgb-savestate-inputs-v1",romBuildId:"test-build",frames:8,snapshot:snapshot.toString("base64"),snapshotSha256:hash(raw),actions:actions.toString("base64"),inputSha256:hash(actions),verified:false};
  const ref={run:1,generation:1,score:100,replay};
  const changed=Buffer.from(raw);changed[19]^=1;changed[187000]^=42;
  const evidence={run:49,generation:2,score:200,replay:{...replay,snapshot:deflateSync(changed).toString("base64"),snapshotSha256:hash(changed)}};
  const runs=[{run:1,score:100,replay},...Array.from({length:47},(_,i)=>({run:i+2,score:80}))];
  const training={total:49,generation:2,champion:[1],candidates:[],generationRuns:[{...evidence}],pendingGenerations:[{generation:1,runs,summary:{generation:1,runs:48}}],bestReplay:evidence,pendingReplays:[evidence]};
  return {ref,evidence,training,changed};
}
test("recovered generations reconcile without reuploading full replay",()=>{
  const {ref,training,evidence,changed}=fixture(),reference=loadReference(ref);
  const result=prepareCommit(training,reference,new Set([1]));
  assert.deepEqual(result.evidenceRuns,[49]);
  assert.equal(result.generationCount,1);
  const p=result.payload;
  assert.equal(p.__beachCommit.generations[0].runs.length,48);
  assert.equal(p.__beachCommit.generations[0].runs[0].replay,undefined);
  assert.equal(p.bestReplay.replay,undefined);
  assert.equal(p.generationRuns[0].replay,undefined);
  assert.deepEqual(p.pendingGenerations,[]);
  assert.equal(p.__beachCommit.evidence.length,1);
  assert.equal(expandEvidence(p.__beachCommit.evidence[0],reference).replay.snapshotSha256,hash(changed));
  assert.equal(expandEvidence(p.__beachCommit.evidence[0],reference).replay.inputSha256,evidence.replay.inputSha256);
  assert.ok(Buffer.byteLength(JSON.stringify(p))<20000);
  assert.equal(training.pendingGenerations.length,1);
  assert.ok(training.bestReplay.replay);
});
test("repeated unacknowledged commit is identical; acknowledged evidence not resent",()=>{
  const {ref,training}=fixture(), reference=loadReference(ref);
  const a=prepareCommit(training,reference,new Set([1]));
  const b=prepareCommit(training,reference,new Set([1]));
  assert.deepEqual(a,b);
  const c=prepareCommit(training,reference,new Set([1,49]));
  assert.deepEqual(c.evidenceRuns,[]);
});
test("invalid archive and corrupted recording fail before transmission",()=>{
  const {ref,training}=fixture(),reference=loadReference(ref);
  training.pendingGenerations[0].summary.runs=47;
  assert.throws(()=>prepareCommit(training,reference),/Invalid generation/);
  training.pendingGenerations[0].summary.runs=48;
  training.bestReplay.replay.snapshotSha256="0".repeat(64);
  assert.throws(()=>prepareCommit(training,reference,new Set([1])),/integrity mismatch/);
});
test("oversized telemetry fails locally",()=>{
  const {ref,training}=fixture();
  training.pendingGenerations[0].runs[1].notes="x".repeat(81000);
  assert.throws(()=>prepareCommit(training,loadReference(ref),new Set([1])),/safe limit/);
});
