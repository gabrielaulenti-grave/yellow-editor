// Durable upstream quota: lease small byte allowances from a database ledger.
export function createDurableBudget({lease,now=Date.now,chunk=1_000_000,overhead=1024}={}){
  if(typeof lease!=="function")throw Error("Missing budget allocator");
  const utcDay=()=>new Date(now()).toISOString().slice(0,10);
  let day,available=0,denied=false,tail=Promise.resolve();
  function reset(){const current=utcDay();if(current!==day){day=current;available=0;denied=false;}}
  async function take(bytes){
    if(!Number.isSafeInteger(bytes)||bytes<0||bytes>6_000_000)throw Error("Invalid RPC budget request");
    reset();
    const cost=bytes+overhead;
    if(denied)throw Error("Durable daily upload budget exhausted");
    if(available<cost){
      const requested=Math.max(chunk,cost+overhead);
      // Do not carry forward unused credit across a midnight boundary.
      const started=day;
      const grant=await lease(requested);
      reset();
      if(started!==day||grant?.day!==day)throw Error("Budget day changed; retry");
      if(!Number.isSafeInteger(grant.bytes)||grant.bytes<0||grant.bytes>requested)throw Error("Invalid durable budget grant");
      if(grant.bytes===0){denied=true;throw Error("Durable daily upload budget exhausted");}
      // Charge control traffic as well. A lost response burns its reservation.
      available+=Math.max(0,grant.bytes-overhead);
      if(available<cost){denied=true;throw Error("Durable daily upload budget exhausted");}
    }
    available-=cost;
  }
  return {reserve(bytes){
    const result=tail.then(()=>take(bytes));
    tail=result.catch(()=>{});
    return result;
  },usage(){reset();return {day,available,denied};}};
}
