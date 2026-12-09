import test from "node:test";
import assert from "node:assert/strict";
import { createRpcGuard } from "./rpc-guard.mjs";
test("failed requests consume budget and back off",()=>{
  let t=0;const g=createRpcGuard({now:()=>t,limit:10000,overhead:0});
  g.reserve("archive",1000);g.failure("archive",503);
  assert.equal(g.usage().used,1000);
  assert.throws(()=>g.reserve("archive",1000),/backoff/);
  g.reserve("checkpoint",1000);g.success("checkpoint");
  t=60000;g.reserve("archive",1000);g.failure("archive",429);
  t=179999;assert.throws(()=>g.reserve("archive",1000),/backoff/);
  t=180000;g.reserve("archive",1000);g.success("archive");
  assert.equal(g.usage().used,4000);
});
test("400 opens a permanent circuit only for rejected operation",()=>{
  let t=0;const g=createRpcGuard({now:()=>t,overhead:0});
  g.reserve("archive",100);g.failure("archive",400);
  t=90_000_000;assert.throws(()=>g.reserve("archive",100),/permanent/);
  g.reserve("checkpoint",100);
});
test("budget rejects before sending, resets on UTC day boundary",()=>{
  let t=0;const g=createRpcGuard({now:()=>t,limit:100,overhead:10});
  g.reserve("archive",90);
  assert.throws(()=>g.reserve("checkpoint",1),/budget/);
  assert.equal(g.usage().used,100);
  t=86_400_000;g.reserve("checkpoint",10);
  assert.equal(g.usage().used,20);
});
