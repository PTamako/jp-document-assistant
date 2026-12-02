import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {analyzeDocumentAi} from '../worker/intelligence.js';
import {enqueueDocumentAi,processDocumentAiJob} from '../worker/ai-jobs.js';
import {ocrAttachment} from '../worker/ocr.js';
import {ocrSpaceAttachment} from '../worker/ocr-space.js';
import {handleDocumentTranslation} from '../worker/document-translation.js';

const id='d'.repeat(32),attachmentId='a'.repeat(32),objectId='o'.repeat(32);
const source='お支払いの期限を確認してください。',now='2026-12-02T00:00:00.000Z';
const image=new Uint8Array([255,216,255,224,1,2,3,4]);
const hash=createHash('sha256').update(image).digest('hex');
const principal={user_id:'owner',household_id:'household'};
function fixture(t){
  const sql=new DatabaseSync(':memory:');t.after(()=>sql.close());
  const migrations=new URL('../migrations/',import.meta.url);
  for(const name of readdirSync(migrations).filter(x=>x.endsWith('.sql')).sort())
    sql.exec(readFileSync(new URL(name,migrations),'utf8'));
  sql.prepare('INSERT INTO households(id,created_at,updated_at) VALUES(?,?,?)').run('household',now,now);
  sql.prepare('INSERT INTO users(id,household_id,email_norm,role,created_at,updated_at) VALUES(?,?,?,?,?,?)')
    .run('owner','household','owner@example.invalid','owner',now,now);
  sql.prepare('INSERT INTO documents(id,owner_id,household_id,ai_provider,ai_consent_at,extracted_text_ja,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)')
    .run(id,'owner','household','gemini',now,source,now,now);
  sql.prepare('INSERT INTO storage_objects(id,owner_id,bucket,object_key,sha256,bytes,mime,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(objectId,'owner','test','owner/private',hash,image.length,'image/jpeg','ready',now,now);
  sql.prepare('INSERT INTO attachments(id,document_id,object_id,sha256,created_at,updated_at) VALUES(?,?,?,?,?,?)')
    .run(attachmentId,id,objectId,hash,now,now);
  const f={sql};
  const db={prepare(query){return {bind(...args){return {
    first:async()=>sql.prepare(query).get(...args)||null,
    all:async()=>({results:sql.prepare(query).all(...args)}),
    run:async()=>{
      const result={meta:{changes:sql.prepare(query).run(...args).changes}};
      if(/UPDATE (?:gemini_api_daily|ai_analysis_daily|document_translation_daily_budget)/.test(query))f.afterQuota?.();
      return result;
    },sync:()=>({meta:{changes:sql.prepare(query).run(...args).changes}})
  };}};},async batch(statements){
    sql.exec('BEGIN IMMEDIATE');
    try{const result=statements.map(x=>x.sync());sql.exec('COMMIT');return result;}
    catch(error){sql.exec('ROLLBACK');throw error;}
  }};
  f.env={DB:db,GEMINI_API_KEY:'synthetic-test-key',ENABLE_DOCUMENT_AI:'true',
    ENABLE_EXPERIMENTAL_OCR:'true',OCR_SPACE_FREE_ONLY_CONFIRMED:'true',OCR_SPACE_API_KEY:'synthetic-ocr-key',
    DOCUMENTS:{async get(){f.onR2Read?.();return {arrayBuffer:async()=>image.slice().buffer};}}};
  f.doc=()=>sql.prepare('SELECT * FROM documents WHERE id=?').get(id);
  return f;
}
function request(options={}){return new Request('https://example.test',{method:'POST',body:JSON.stringify({
  confirm:true,attachment_id:attachmentId,confirm_ocr_space:true,confirm_private_upload:true,
  confirm_google_translation:true,...options
})});}

test('AI dispatch rechecks changed source, provider, consent and active owner after quota reservation',async t=>{
  let sent=0;const original=globalThis.fetch;
  globalThis.fetch=async()=>{sent++;throw Error('must not send private text');};
  t.after(()=>{globalThis.fetch=original;});
  const changes=[
    "UPDATE documents SET extracted_text_ja='別の原文'",
    "UPDATE documents SET ai_provider='none'",
    'UPDATE documents SET ai_consent_at=NULL',
    "UPDATE users SET status='disabled'"
  ];
  for(const change of changes){
    const f=fixture(t),doc=f.doc();f.afterQuota=()=>f.sql.exec(change);
    assert.equal((await analyzeDocumentAi(f.env,doc)).ai_status,'stale_document');
    assert.equal(f.sql.prepare('SELECT state FROM document_ai_analyses').get().state,'failed');
  }
  assert.equal(sent,0);
});

test('scheduled AI job belonging to a disabled owner fails before quota or provider access',async t=>{
  const f=fixture(t);await enqueueDocumentAi(f.env,f.doc());
  f.sql.exec("UPDATE users SET status='disabled'");
  assert.equal((await processDocumentAiJob(f.env,id)).ai_status,'stale_or_deleted');
  assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM gemini_api_daily').get().n,0);
});

test('Gemini redirects are refused and oversized provider JSON is cancelled without retry',async t=>{
  const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original;});
  const redirected=fixture(t);let sent=0;
  globalThis.fetch=async(url,options)=>{
    sent++;assert.equal(options.redirect,'manual');
    assert.equal(options.headers['x-goog-api-key'],'synthetic-test-key');
    return new Response(null,{status:307,headers:{Location:'https://untrusted.invalid'}});
  };
  assert.equal((await analyzeDocumentAi(redirected.env,redirected.doc())).ai_status,'gemini_request_failed');
  assert.equal(sent,1);
  const oversized=fixture(t);let cancelled=false;
  globalThis.fetch=async()=>new Response(new ReadableStream({
    pull(controller){controller.enqueue(new Uint8Array(65536));},cancel(){cancelled=true;}
  }));
  assert.equal((await analyzeDocumentAi(oversized.env,oversized.doc())).ai_status,'gemini_invalid_response');
  assert.equal(cancelled,true);
});

test('OCR providers stop before external dispatch when R2 read races with trash or owner disable',async t=>{
  for(const handler of [ocrAttachment,ocrSpaceAttachment]){
    for(const change of ["UPDATE documents SET lifecycle='trashed',trashed_at='2026-12-02T00:00:00Z'",
      "UPDATE attachments SET state='trashed',trashed_at='2026-12-02T00:00:00Z'",
      "UPDATE users SET status='disabled'"]){
      const f=fixture(t);let sent=0;
      f.onR2Read=()=>f.sql.exec(change);
      f.env.AI={async run(){sent++;throw Error('must not call model');}};
      f.env.OCR_SPACE_FETCH=async()=>{sent++;throw Error('must not call OCR.space');};
      const result=await handler(request(),f.env,principal,id);
      assert.equal(result.status,409);assert.equal((await result.json()).code,'SOURCE_CHANGED');
      assert.equal(sent,0);
      if(handler===ocrAttachment){
        const usage=f.sql.prepare('SELECT ai_calls,ai_reserved FROM usage_daily').get();
        assert.equal(usage.ai_calls,0);assert.equal(usage.ai_reserved,0);
      }else assert.equal(f.sql.prepare('SELECT calls FROM ocr_space_utc_daily').get().calls,0);
    }
  }
});

test('OCR.space redirect keeps the uncertain attempt charged and never follows another host',async t=>{
  const f=fixture(t);let sent=0;
  f.env.OCR_SPACE_FETCH=async(url,options)=>{
    sent++;assert.equal(options.redirect,'manual');
    return new Response(null,{status:302,headers:{Location:'https://untrusted.invalid'}});
  };
  assert.equal((await ocrSpaceAttachment(request(),f.env,principal,id)).status,503);
  assert.equal(sent,1);
  assert.equal(f.sql.prepare('SELECT calls FROM ocr_space_utc_daily').get().calls,1);
  assert.equal((await ocrSpaceAttachment(request(),f.env,principal,id)).status,429);
  assert.equal(sent,1);
});

test('translation stops unsent chunks when the saved source changes between batches',async t=>{
  const f=fixture(t);f.sql.prepare('UPDATE documents SET extracted_text_ja=? WHERE id=?').run('日'.repeat(4000),id);
  const doc=f.doc();let sent=0;
  f.env.ZHIXUE_BRIDGE_SECRET='synthetic-bridge-secret-at-least-thirty-two-characters';
  f.env.ZHIXUE_BRIDGE_SERVICE={async fetch(req){
    assert.equal(req.redirect,'manual');sent++;
    if(sent===1)f.sql.prepare('UPDATE documents SET extracted_text_ja=? WHERE id=?').run('変更後の原文',id);
    return Response.json({ok:true,translation:'合成翻译结果'});
  }};
  const result=await handleDocumentTranslation(request(),f.env,doc);
  assert.equal(result.status,409);assert.equal((await result.json()).code,'SOURCE_CHANGED');
  assert.equal(sent,2,'only already-dispatched two chunks may finish');
  assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM document_translations').get().n,0);
});

test('translation checks owner status again before the first external chunk',async t=>{
  const f=fixture(t),doc=f.doc();let sent=0;
  f.env.ZHIXUE_BRIDGE_SECRET='synthetic-bridge-secret-at-least-thirty-two-characters';
  f.env.ZHIXUE_BRIDGE_SERVICE={async fetch(){sent++;throw Error('must not send');}};
  f.afterQuota=()=>f.sql.exec("UPDATE users SET status='disabled'");
  const result=await handleDocumentTranslation(request(),f.env,doc);
  assert.equal(result.status,409);assert.equal((await result.json()).code,'SOURCE_CHANGED');
  assert.equal(sent,0);
});
