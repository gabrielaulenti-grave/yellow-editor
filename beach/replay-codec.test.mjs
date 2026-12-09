import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { encodeState, decodeState, hash } from "./replay-codec.mjs";
test("sparse round trip of trainer-sized state",()=>{
  const reference=randomBytes(199592), state=Buffer.from(reference);
  for(let i=0;i<407;i++) state[i*479]^=1+(i%255);
  const encoded=encodeState(state,reference);
  assert.ok(Buffer.from(encoded.data,"base64").length<=1628);
  assert.equal(encoded.snapshotSha256,hash(state));
  assert.deepEqual(decodeState(encoded,reference),state);
  assert.throws(()=>decodeState(encoded,randomBytes(reference.length)),/Reference hash/);
  assert.throws(()=>decodeState({...encoded,snapshotSha256:"bad"},reference),/hash mismatch/);
});
test("identical state has empty sparse patch",()=>{
  const reference=randomBytes(1000), encoded=encodeState(reference,reference);
  assert.equal(encoded.data,"");
  assert.deepEqual(decodeState(encoded,reference),reference);
});
test("dense state falls back to full encoding",()=>{
  const reference=randomBytes(10000), state=randomBytes(10000);
  const encoded=encodeState(state,reference);
  assert.equal(encoded.encoding,"full-deflate");
  assert.deepEqual(decodeState(encoded),state);
});
test("malformed sparse offsets and base64 are rejected",()=>{
  const reference=Buffer.alloc(32), state=Buffer.from(reference);state[1]=42;
  const encoded=encodeState(state,reference);
  assert.throws(()=>decodeState({...encoded,encoding:"sparse",data:Buffer.from([32,0,0,42]).toString("base64")},reference),/offset/);
  assert.throws(()=>decodeState({...encoded,data:"!"},reference),/base64/);
});
