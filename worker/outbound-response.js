// Only for private, bounded JSON replies. A single timer owns fetch AND body
// consumption. Normal Fetch honors the signal; the race also bounds a binding
// or stream whose fetch/read/cancel promises do not cooperate with abort.
// Cancellation is best effort: a timeout is never proof that a remote write
// did not commit, and callers must retain their original idempotency identity.
export async function fetchBoundedJson(fetcher,request,{timeoutMs,maxBytes}){
  if(!Number.isSafeInteger(timeoutMs)||timeoutMs<=0||!Number.isSafeInteger(maxBytes)||maxBytes<0)
    throw new TypeError('Invalid outbound response limits');
  const controller=new AbortController();
  let response,reader,timer,stopped=false,complete=false,stage='fetch';
  const error=code=>Object.assign(new Error(code),{code,stage});
  // Waiting for cancel() would let a noncooperative source defeat the deadline
  // or overflow guard. Observe rejection without keeping the caller waiting.
  const cancel=body=>{try{Promise.resolve(body?.cancel()).catch(()=>{});}catch{}};
  const stop=reason=>{
    if(stopped)return;
    stopped=true;
    controller.abort(reason);
    cancel(reader||response?.body);
  };
  const deadline=new Promise((_,reject)=>{
    timer=setTimeout(()=>{
      const reason=error('OUTBOUND_DEADLINE');
      reject(reason);
      stop(reason);
    },timeoutMs);
  });
  const operation=(async()=>{
    response=await fetcher(new Request(request,{signal:controller.signal}));
    // The binding may resolve after the deadline. Dispose of that same reply;
    // do not read it, invoke another fetch, or let it reach a database write.
    if(stopped){cancel(response?.body);throw error('OUTBOUND_DEADLINE');}
    stage='body';
    const length=Number(response.headers.get('Content-Length')||0);
    if(length>maxBytes)throw error('OUTBOUND_BODY_TOO_LARGE');
    reader=response.body?.getReader();
    const decoder=new TextDecoder('utf-8',{fatal:true});
    let raw='',bytes=0;
    try{
      while(reader){
        const {done,value}=await reader.read();
        if(stopped)throw error('OUTBOUND_DEADLINE');
        if(done)break;
        bytes+=value.byteLength;
        if(bytes>maxBytes)throw error('OUTBOUND_BODY_TOO_LARGE');
        raw+=decoder.decode(value,{stream:true});
      }
      raw+=decoder.decode();
      let data=null;
      try{data=JSON.parse(raw);}catch{}
      complete=true;
      return {response,data};
    }catch(reason){
      // Retain the reader while stop() cancels it; releasing its lock first
      // would leave the underlying stream active on an overflow/read failure.
      stop(reason);
      throw reason;
    }finally{
      try{reader?.releaseLock();}catch{}
    }
  })();
  try{
    return await Promise.race([operation,deadline]);
  }catch(reason){
    // Never propagate a provider exception that could contain private text,
    // headers or URLs. The caller maps only this local phase/category.
    throw error(['OUTBOUND_DEADLINE','OUTBOUND_BODY_TOO_LARGE'].includes(reason?.code)
      ?reason.code:'OUTBOUND_RESPONSE_FAILED');
  }finally{
    clearTimeout(timer);
    if(!complete)stop(error('OUTBOUND_RESPONSE_FAILED'));
  }
}
