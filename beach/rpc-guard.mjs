// Counts attempted payloads, including rejected requests. No credentials in logs.
// Budget and retry state are per process; a durable cross-restart budget is still required.
export function createRpcGuard({limit=100_000_000, now=Date.now, overhead=1024, minDelay=60_000, maxDelay=3_600_000}={}) {
  let day=-1, used=0;
  const failures=new Map();
  function roll() {
    const d=Math.floor(now()/86_400_000);
    if(d!==day){day=d;used=0;}
  }
  return {
    reserve(name,bytes) {
      roll();
      if(!Number.isSafeInteger(bytes)||bytes<0)throw new Error("Invalid RPC payload size");
      const failure=failures.get(name);
      if(failure?.permanent)throw new Error("RPC disabled after permanent rejection: "+name);
      if(failure && now()<failure.until)throw new Error("RPC retry backoff: "+name);
      if(used+bytes+overhead>limit)throw new Error("RPC daily upload budget exhausted");
      used+=bytes+overhead;
    },
    success(name){failures.delete(name);},
    failure(name,status) {
      const previous=failures.get(name);
      const count=(previous?.count||0)+1;
      const permanent=Number.isInteger(status)&&status>=400&&status<500&&![408,425,429].includes(status);
      const delay=Math.min(maxDelay,minDelay*2**Math.min(count-1,16));
      failures.set(name,{count,permanent,until:now()+delay});
    },
    usage(){roll();return {day,used,limit};},
    retryState(name){return failures.get(name)||null;}
  };
}
