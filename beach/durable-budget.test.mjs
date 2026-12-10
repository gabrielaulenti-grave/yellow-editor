import test from "node:test";
import assert from "node:assert/strict";
import { createDurableBudget } from "./durable-budget.mjs";

function ledger(now,limit=80_000_000){
  const days=new Map();let calls=0;
  return {days,get calls(){return calls},async lease(bytes){
    calls++;const day=new Date(now()).toISOString().slice(0,10);
    const used=days.get(day)||0, granted=Math.min(bytes,limit-used);
    days.set(day,used+granted);return {day,bytes:granted};
  }};
}
test("leases survive ephemeral process restarts and simultaneous instances",async()=>{
  const now=()=>0,l=ledger(now,100),opts={lease:l.lease.bind(l),now,chunk:40,overhead:1};
  const a=createDurableBudget(opts),b=createDurableBudget(opts);
  await Promise.all([a.reserve(30),b.reserve(30)]);
  assert.equal(l.days.get("1970-01-01"),80);
  const restarted=createDurableBudget(opts);
  await restarted.reserve(18);
  await assert.rejects(restarted.reserve(1),/exhausted/);
  const calls=l.calls;
  await assert.rejects(restarted.reserve(1),/exhausted/);
  assert.equal(l.calls,calls);
  assert.equal(l.days.get("1970-01-01"),100);
});
test("concurrent requests cannot spend the same grant",async()=>{
  const now=()=>0,l=ledger(now,100);
  const b=createDurableBudget({lease:l.lease.bind(l),now,chunk:100,overhead:1});
  const result=await Promise.allSettled(Array.from({length:12},()=>b.reserve(10)));
  assert.equal(result.filter(r=>r.status==="fulfilled").length,9);
  assert.equal(l.days.get("1970-01-01"),100);
});
test("lost lease response burns allocation and never sends unreserved payload",async()=>{
  const now=()=>0,l=ledger(now,100);let lost=true;
  const b=createDurableBudget({now,chunk:60,overhead:1,lease:async n=>{const r=await l.lease(n);if(lost){lost=false;throw Error("lost response")}return r}});
  await assert.rejects(b.reserve(40),/lost response/);
  assert.equal(l.days.get("1970-01-01"),60);
  await assert.rejects(b.reserve(40),/exhausted/);
  assert.equal(l.days.get("1970-01-01"),100);
});
test("midnight discards unused reservations and resets quota",async()=>{
  let time=0;const now=()=>time,l=ledger(now,100),b=createDurableBudget({lease:l.lease.bind(l),now,chunk:100,overhead:1});
  await b.reserve(1);time+=86_400_000;await b.reserve(1);
  assert.equal(l.days.size,2);
  assert.equal(l.days.get("1970-01-02"),100);
});
test("31 days of checkpoint, archive, failed and video requests stay below quota despite restarts",async()=>{
  let time=0;const now=()=>time,l=ledger(now);
  for(let day=0;day<31;day++){
    time=day*86_400_000;
    for(let restart=0;restart<4;restart++){
      const b=createDurableBudget({lease:l.lease.bind(l),now});
      for(let i=0;i<50;i++){
        // Some attempted uploads fail after reservation: no refund.
        await b.reserve(i%10===0?2_000_000:180_000).catch(e=>assert.match(e.message,/exhausted/));
      }
    }
    assert.ok(l.days.get(new Date(time).toISOString().slice(0,10))<=80_000_000);
  }
  assert.ok([...l.days.values()].reduce((a,b)=>a+b,0)<=2_480_000_000);
});
