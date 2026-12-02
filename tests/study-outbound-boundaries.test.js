import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import fs from 'node:fs';
import {createHmac} from 'node:crypto';
import {commitCandidate} from '../worker/bridge.js';
import {handleDocumentTranslation} from '../worker/document-translation.js';

const secret='fixture-private-service-secret-at-least-32-characters';
const id='a'.repeat(32),candidate='b'.repeat(32),user='c'.repeat(32);
const stamp='2026-12-02T00:00:00.000Z';
const flush=()=>new Promise(resolve=>setImmediate(resolve));
function deferred(){let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};}
function fixture(kind,fetcher){
  const sql=new DatabaseSync(':memory:');
  const dir=new URL('../migrations/',import.meta.url);
  for(const file of fs.readdirSync(dir).filter(name=>name.endsWith('.sql')).sort())
    sql.exec(fs.readFileSync(new URL(file,dir),'utf8'));
  sql.prepare('INSERT INTO households(id,created_at,updated_at) VALUES(?,?,?)').run('family',stamp,stamp);
  sql.prepare('INSERT INTO users(id,household_id,email_norm,role,created_at,updated_at) VALUES(?,?,?,?,?,?)')
    .run(user,'family','fixture@example.test','member',stamp,stamp);
  sql.prepare('INSERT INTO documents(id,owner_id,household_id,extracted_text_ja,created_at,updated_at) VALUES(?,?,?,?,?,?)')
    .run(id,user,'family','猫は眠っています。',stamp,stamp);
  sql.prepare('INSERT INTO action_candidates(id,document_id,candidate_kind,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)')
    .run(candidate,id,'vocabulary',JSON.stringify({term:'猫',meaning_zh:'猫'}),stamp,stamp);
  const DB={prepare(statement){return {bind(...args){return {
    async first(){return sql.prepare(statement).get(...args)||null;},
    async all(){return {results:sql.prepare(statement).all(...args)};},
    async run(){return {meta:{changes:sql.prepare(statement).run(...args).changes}};}
  };}};}};
  const principal={user_id:user,role:'member',auth_source:'homeflow',homeflow_user_id:'hf-member',homeflow_household_id:'family'};
  const env={DB,ZHIXUE_BRIDGE_SECRET:secret,ZHIXUE_BRIDGE_SERVICE:{fetch:fetcher}};
  const body={confirm:'CONFIRM_STUDY',privacy_confirmed:true,reading:'ねこ',reading_confirmed:true};
  const send=(changes={})=>kind==='sync'
    ?commitCandidate(new Request('https://app.example.test/api/candidates/'+candidate+'/commit',{
      method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':'browser-attempt-123'},
      body:JSON.stringify({...body,...changes})}),env,principal,candidate)
    :handleDocumentTranslation(new Request('https://app.example.test/api/documents/'+id+'/translation',{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({confirm_google_translation:true})
    }),env,sql.prepare('SELECT * FROM documents WHERE id=?').get(id));
  return {sql,env,send,close:()=>sql.close()};
}
const valid=kind=>kind==='sync'?{ok:true,remote_id:'same-receipt'}:{ok:true,translation:'猫在睡觉。'};
function verifySignature(request,raw){
  assert.equal(request.redirect,'manual');
  assert.equal(new URL(request.url).origin,'https://internal.invalid');
  assert.equal(request.headers.get('X-DA-Signature'),createHmac('sha256',secret)
    .update(request.headers.get('X-DA-Timestamp')+'\n'+raw).digest('hex'));
}
function assertNoCompletion(f,kind){
  if(kind==='sync'){
    const row=f.sql.prepare('SELECT state,last_error_code,remote_id FROM integration_links').get();
    assert.equal(row.state,'failed');assert.equal(row.last_error_code,'BRIDGE_UNCONFIRMED');assert.equal(row.remote_id,null);
  }else{
    assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM document_translations').get().n,0);
    assert.equal(f.sql.prepare('SELECT state FROM document_translation_jobs').get().state,'failed');
    assert.equal(f.sql.prepare('SELECT calls FROM document_translation_daily_budget').get().calls,1);
  }
}

for(const kind of ['sync','translation']){
  test(kind+' total deadline returns even when service fetch ignores AbortSignal',async t=>{
    t.mock.timers.enable({apis:['setTimeout']});
    const entered=deferred(),reply=deferred();let outgoing,settled=false,calls=0;
    const f=fixture(kind,async request=>{calls++;outgoing=request;verifySignature(request,await request.text());entered.resolve();return reply.promise;});
    const result=f.send().then(value=>{settled=true;return value;});
    try{
      await entered.promise;
      t.mock.timers.tick(16000);await flush();
      assert.equal(settled,true,'request must settle at the total deadline without provider cooperation');
      assert.equal(outgoing.signal.aborted,true);
      const response=await result;
      assert.equal(response.status,503);
      assert.equal((await response.json()).code,kind==='sync'?'BRIDGE_UNCONFIRMED':'PROVIDER_NETWORK');
      assert.equal(calls,1,'a deadline never silently resubmits the request');
      assertNoCompletion(f,kind);
    }finally{reply.reject(new Error('fixture cleanup'));await result;f.close();}
  });

  test(kind+' one deadline spans headers and stalled body, then cancels the stream',async t=>{
    t.mock.timers.enable({apis:['setTimeout']});
    const entered=deferred(),reply=deferred();let cancelled=0,settled=false,controller;
    const stream=new ReadableStream({start(c){controller=c;c.enqueue(new TextEncoder().encode(JSON.stringify(valid(kind))));},cancel(){cancelled++;}});
    const f=fixture(kind,async()=>{entered.resolve();return reply.promise;});
    const result=f.send().then(value=>{settled=true;return value;});
    try{
      await entered.promise;t.mock.timers.tick(15999);
      reply.resolve(new Response(stream));await flush();
      assert.equal(settled,false,'headers or a JSON prefix are not a complete response');
      t.mock.timers.tick(1);await flush();
      assert.equal(settled,true,'body does not receive a fresh timeout after headers');
      assert.equal((await result).status,503);assert.equal(cancelled,1);
      assertNoCompletion(f,kind);
    }finally{try{controller.close();}catch{}await result;f.close();}
  });

  test(kind+' actual UTF-8 byte limit rejects a forged Content-Length without awaiting cancel',async()=>{
    const limit=kind==='sync'?16000:64000,release=deferred(),entered=deferred();let cancelled=0,settled=false;
    const oversized=new TextEncoder().encode(JSON.stringify({...valid(kind),padding:'猫'.repeat(Math.ceil(limit/3))}));
    assert.ok(oversized.byteLength>limit);
    const stream=new ReadableStream({start(c){c.enqueue(oversized);},cancel(){cancelled++;return release.promise;}});
    const f=fixture(kind,async()=>{entered.resolve();return new Response(stream,{headers:{'Content-Length':'1'}});});
    const result=f.send().then(value=>{settled=true;return value;});
    try{
      await entered.promise;await flush();
      assert.equal(settled,true,'overflow must return without waiting for an uncooperative cancel promise');
      assert.equal((await result).status,503);assert.equal(cancelled,1);
      assertNoCompletion(f,kind);
    }finally{release.resolve();await result;f.close();}
  });

  test(kind+' rejects an oversized declared response before reading and cancels it',async()=>{
    const limit=kind==='sync'?16000:64000;let cancelled=0;
    const stream=new ReadableStream({cancel(){cancelled++;}});
    const f=fixture(kind,async()=>new Response(stream,{headers:{'Content-Length':String(limit+1)}}));
    try{
      assert.equal((await f.send()).status,503);
      assert.equal(cancelled,1,'an early header rejection still disposes of the response body');
      assertNoCompletion(f,kind);
    }finally{await stream.cancel().catch(()=>{});f.close();}
  });

  test(kind+' accepts exact-limit UTF-8 JSON split across chunks and keeps the signature contract',async()=>{
    const limit=kind==='sync'?16000:64000;
    const text=JSON.stringify({...valid(kind),padding:'日本語😀'});
    const head=new TextEncoder().encode(text),all=new Uint8Array(limit).fill(32);all.set(head);
    let offset=0,calls=0;
    const f=fixture(kind,async request=>{
      calls++;const raw=await request.text();verifySignature(request,raw);
      const data=JSON.parse(raw);
      if(kind==='sync')assert.equal(request.headers.get('Idempotency-Key'),data.idempotency_key);
      else{
        assert.deepEqual(Object.keys(data).sort(),['operation','request_id','source','source_language','target_language','text']);
        assert.match(data.request_id,/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      }
      return new Response(new ReadableStream({pull(c){
        if(offset===all.length){c.close();return;}
        const end=Math.min(all.length,offset+7);c.enqueue(all.slice(offset,end));offset=end;
      }}));
    });
    try{assert.equal((await f.send()).status,200);assert.equal(calls,1);}finally{f.close();}
  });

  test(kind+' rejects malformed split UTF-8 instead of persisting replacement characters',async()=>{
    const field=kind==='sync'?'remote_id':'translation';
    const chunks=[new TextEncoder().encode('{"ok":true,"'+field+'":"'),
      new Uint8Array([0xe6]),new Uint8Array([0x28]),new TextEncoder().encode('"}')];
    let offset=0;
    const f=fixture(kind,async()=>new Response(new ReadableStream({pull(c){
      if(offset===chunks.length)c.close();else c.enqueue(chunks[offset++]);
    }})));
    try{
      const response=await f.send();assert.equal(response.status,503);
      assert.equal((await response.json()).code,kind==='sync'?'BRIDGE_UNCONFIRMED':'PROVIDER_UNAVAILABLE');
      assertNoCompletion(f,kind);
    }finally{f.close();}
  });
}

test('unknown sync completion retries the identical key and fingerprint, never accepting a late older response',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const entered=deferred(),late=deferred(),writes=new Map(),outgoing=[];let lateCancelled=0,settled=false;
  const f=fixture('sync',async request=>{
    const raw=await request.text();verifySignature(request,raw);outgoing.push(raw);
    const data=JSON.parse(raw);if(!writes.has(data.idempotency_key))writes.set(data.idempotency_key,'same-receipt');
    if(outgoing.length===1){entered.resolve();return late.promise;}
    return Response.json({ok:true,remote_id:writes.get(data.idempotency_key),reused:true});
  });
  const first=f.send().then(value=>{settled=true;return value;});
  try{
    await entered.promise;t.mock.timers.tick(16000);await flush();
    assert.equal(settled,true);assert.equal((await first).status,503);
    const saved=f.sql.prepare('SELECT idempotency_key,request_fingerprint FROM integration_links').get();
    const changed=await f.send({redacted_term:'犬',reading:'いぬ'});
    assert.equal(changed.status,409);assert.equal((await changed.json()).code,'RETRY_PAYLOAD_CHANGED');
    assert.equal(outgoing.length,1);
    const retry=await f.send();assert.equal(retry.status,200);assert.equal((await retry.json()).remote_id,'same-receipt');
    assert.equal(outgoing.length,2);assert.equal(outgoing[0],outgoing[1]);assert.equal(writes.size,1);
    assert.deepEqual(f.sql.prepare('SELECT idempotency_key,request_fingerprint FROM integration_links').get(),saved);
    late.resolve(new Response(new ReadableStream({
      start(c){c.enqueue(new TextEncoder().encode(JSON.stringify({ok:true,remote_id:'late-wrong-receipt'})));},
      cancel(){lateCancelled++;return new Promise(()=>{});}
    })));
    await flush();assert.equal(lateCancelled,1);
    assert.deepEqual({...f.sql.prepare('SELECT state,remote_id,attempt_count FROM integration_links').get()},
      {state:'synced',remote_id:'same-receipt',attempt_count:2});
  }finally{late.reject(new Error('fixture cleanup'));await first;f.close();}
});

for(const [remote,http,code] of [
  ['document_translation_replay',409,'DOCUMENT_TRANSLATION_REPLAY'],
  ['document_translation_guard_unavailable',503,'DOCUMENT_TRANSLATION_GUARD_UNAVAILABLE']
]){
  test('translation preserves '+remote+' without fallback or automatic retry',async()=>{
    let calls=0;
    const f=fixture('translation',async()=>{
      calls++;return Response.json({ok:false,error:remote,message:'private provider diagnostic must not escape'},{status:http});
    });
    try{
      const response=await f.send(),data=await response.json();
      assert.equal(response.status,http);assert.equal(data.code,code);assert.equal(calls,1);
      assert.equal(JSON.stringify(data).includes('private provider diagnostic'),false);
      assertNoCompletion(f,'translation');
      assert.equal(f.sql.prepare('SELECT last_error FROM document_translation_jobs').get().last_error,code);
    }finally{f.close();}
  });
}

for(const kind of ['sync','translation']){
  test(kind+' rejects redirect and malformed replies without following URLs or leaking response text',async()=>{
    let calls=0;
    const f=fixture(kind,async request=>{
      calls++;assert.equal(request.redirect,'manual');
      return new Response(calls===1?'private not-JSON diagnostic':JSON.stringify(valid(kind)),{
        status:calls===1?503:302,headers:{Location:'https://untrusted.example/private'}});
    });
    try{
      for(let attempt=1;attempt<=2;attempt++){
        const response=await f.send(),data=await response.json();
        assert.equal(response.status,503);assert.equal(calls,attempt);
        assert.equal(JSON.stringify(data).includes('private'),false);
      }
    }finally{f.close();}
  });
}

test('identical translation chunks in the same millisecond have distinct signed request IDs; only an exact envelope replays',async t=>{
  const now=Date.now();t.mock.method(Date,'now',()=>now);
  const envelopes=new Set(),requests=[],chunks=[];
  const receiver=async request=>{
    const raw=await request.text();verifySignature(request,raw);
    const body=JSON.parse(raw),signature=request.headers.get('X-DA-Signature');
    const stamp=request.headers.get('X-DA-Timestamp');
    const envelope=stamp+'\n'+signature;
    if(envelopes.has(envelope))return Response.json({ok:false,error:'document_translation_replay'},{status:409});
    envelopes.add(envelope);chunks.push({body,raw,stamp});
    return Response.json({ok:true,translation:'相同的译文'});
  };
  const f=fixture('translation',async request=>{requests.push(request.clone());return receiver(request);});
  f.sql.prepare('UPDATE documents SET extracted_text_ja=? WHERE id=?').run('あ'.repeat(2300),id);
  try{
    const response=await f.send();assert.equal(response.status,200);
    assert.equal(chunks.length,2);assert.equal(chunks[0].body.text,chunks[1].body.text);
    assert.equal(chunks[0].stamp,String(now));assert.equal(chunks[1].stamp,String(now));
    assert.notEqual(chunks[0].body.request_id,chunks[1].body.request_id);
    assert.equal(f.sql.prepare('SELECT calls FROM document_translation_daily_budget').get().calls,2);
    assert.equal((await receiver(requests[0])).status,409);
    assert.equal(envelopes.size,2,'same signed request is not a new provider call');
  }finally{f.close();}
});

test('failed translation chunk retains the document lease until its already-dispatched sibling settles',async()=>{
  const entered=deferred(),sibling=deferred();let calls=0,settled=false;
  const f=fixture('translation',async()=>{
    calls++;
    if(calls===1)return Response.json({ok:false,error:'translation_unavailable'},{status:503});
    if(calls===2){entered.resolve();return sibling.promise;}
    return Response.json(valid('translation'));
  });
  f.sql.prepare('UPDATE documents SET extracted_text_ja=? WHERE id=?').run('あ'.repeat(2300),id);
  const first=f.send().then(response=>{settled=true;return response;});
  try{
    await entered.promise;await flush();
    assert.equal(settled,false,'one failure cannot release the lease while its dispatched sibling is unconfirmed');
    assert.equal(f.sql.prepare('SELECT state FROM document_translation_jobs').get().state,'running');
    const overlap=await f.send();assert.equal(overlap.status,409);
    assert.equal((await overlap.json()).code,'TRANSLATION_IN_PROGRESS');
    assert.equal(calls,2);assert.equal(f.sql.prepare('SELECT calls FROM document_translation_daily_budget').get().calls,2);
    sibling.resolve(Response.json(valid('translation')));
    assert.equal((await first).status,503);
    assert.equal(f.sql.prepare('SELECT state FROM document_translation_jobs').get().state,'failed');
    assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM document_translations').get().n,0);
    assert.equal((await f.send()).status,200,'a later explicit click can acquire the released lease');
    assert.equal(calls,4);
  }finally{sibling.resolve(Response.json(valid('translation')));await first;f.close();}
});
