// Reuse the existing private HMAC Service Binding to 知学, which already owns
// the free Google Apps Script LanguageApp secrets. No Google credentials or
// private text are put into browser bundles, R2, third-party fallbacks, or logs.
import {hashString,hmacHex,isoNow,randomToken} from './security.js';
import {json,readJson,bad} from './http.js';
import {fetchBoundedJson} from './outbound-response.js';

export const MAX_TRANSLATION_CHARS=8000;
export const MAX_CHUNK_CHARS=1150;
export const MAX_TRANSLATION_CHUNKS=8;
export const MAX_GOOGLE_CALLS_PER_JST_DAY=80;
const ENDPOINT='https://internal.invalid/api/bridge/document-assistant/translate';
const provider='zhixue_gas';
const jstDay=(time=Date.now())=>new Date(time+9*60*60*1000).toISOString().slice(0,10);
export async function documentTranslationBudgetUsage(db,time=Date.now()){
 const day=jstDay(time);
 const record=await db.prepare('SELECT calls FROM document_translation_daily_budget WHERE japan_day=?').bind(day).first();
 // Counter is RESERVED translation chunks (not actual Google quota usage).
 // App-level cap stays independent of 知学's separate dictionary calls.
 const n=Number(record?.calls||0);
 const calls=Number.isFinite(n)?Math.max(0,Math.min(MAX_GOOGLE_CALLS_PER_JST_DAY,Math.trunc(n))):0;
 return {japan_day:day,calls,limit:MAX_GOOGLE_CALLS_PER_JST_DAY,
  remaining:MAX_GOOGLE_CALLS_PER_JST_DAY-calls,
  count_type:'reserved_chunks',scope:'document_assistant_only'};
}
const messageByRemoteError={
  bridge_disabled:'知学翻译联动未开启',
  bridge_not_configured:'知学翻译联动尚未配置',
  translator_not_configured:'知学尚未配置 Google Apps Script 翻译',
  translation_unavailable:'Google 免费翻译暂不可用，请稍后再试',
  expired_signature:'翻译联动请求已失效',
  invalid_signature:'翻译联动身份验证失败',
};
export function splitJapaneseDocument(text,max=MAX_CHUNK_CHARS){
 if(typeof text!=='string'||!text.trim()||text.length>MAX_TRANSLATION_CHARS)
  throw Object.assign(new Error('原文为空或超过 8000 字'),{code:'INVALID_TEXT',status:400});
 const chunks=[];
 let rest=text.replace(/\r\n?/g,'\n').trim();
 while(rest){
  if(rest.length<=max){chunks.push(rest);break;}
  // Preserve clause boundaries and paragraphs where possible without
  // truncating or silently dropping any characters.
  let cut=max;
  for(const mark of ['\n','。','！','？','；','、','，',' ','\t']){
   const i=rest.lastIndexOf(mark,max-1);
   if(i>=Math.floor(max*.92)){cut=i+1;break;}
  }
  chunks.push(rest.slice(0,cut));
  rest=rest.slice(cut);
 }
 if(chunks.length>MAX_TRANSLATION_CHUNKS)
  throw Object.assign(new Error('原文分段过多，请拆分文书后翻译'),{code:'TOO_MANY_CHUNKS',status:400});
 return chunks;
}
const status=(code,message,http)=>json({ok:false,code,message},http);
// A crashed or disconnected request must not automatically rerun paid/quota-limited
// translation. A *new explicit user click* may acquire a five-minute stale lease.
const TRANSLATION_LEASE_MS=5*60*1000;
async function finishTranslationJob(db,id,claimId,state,error=null){
 await db.prepare(`UPDATE document_translation_jobs
   SET state=?,last_error=?,updated_at=?
   WHERE document_id=? AND claim_id=? AND state='running'`)
  .bind(state,error,isoNow(),id,claimId).run();
}
async function cachedTranslation(db,doc){
 const text=String(doc.extracted_text_ja||'').trim();
 if(!text)return null;
 const sourceSha=await hashString(text);
 const row=await db.prepare(`SELECT source_sha,translation_zh FROM document_translations
   WHERE document_id=?`).bind(doc.id).first();
 if(row?.source_sha===sourceSha&&typeof row.translation_zh==='string'&&row.translation_zh.trim())
  return {translation:row.translation_zh,sourceSha};
 // Reuse only another explicitly shared, still-active document in this household.
 // Read through the donor's current visibility so revoking sharing revokes reuse.
 if(doc.visibility==='shared'&&doc.household_id){
  const donor=await db.prepare(`SELECT t.translation_zh FROM document_translations t
    JOIN documents d ON d.id=t.document_id
    WHERE d.household_id=? AND d.visibility='shared' AND d.lifecycle='active'
      AND d.id<>? AND t.source_sha=? AND t.provider=?
      AND TRIM(d.extracted_text_ja)=?
    ORDER BY t.updated_at DESC LIMIT 1`)
    .bind(doc.household_id,doc.id,sourceSha,provider,text).first();
  if(typeof donor?.translation_zh==='string'&&donor.translation_zh.trim())
   return {translation:donor.translation_zh,sourceSha};
 }
 return {translation:null,sourceSha};
}
async function fromZhixue(chunk,env){
 const service=env.ZHIXUE_BRIDGE_SERVICE,secret=env.ZHIXUE_BRIDGE_SECRET;
 if(typeof service?.fetch!=='function'||typeof secret!=='string'||secret.length<32)
  throw Object.assign(new Error('知学联动服务未配置'),{code:'NOT_CONFIGURED',status:503});
 const body={source:'jp-document-assistant',operation:'translate_chunk',
  source_language:'ja',target_language:'zh-CN',text:chunk,
  // Signed uniqueness distinguishes legitimate identical chunks dispatched in
  // the same millisecond. Existing receivers ignore this optional field; the
  // timestamp format and HMAC over the exact raw body remain unchanged.
  request_id:crypto.randomUUID()};
 const raw=JSON.stringify(body),stamp=String(Date.now());
 const signature=await hmacHex(secret,stamp+'\n'+raw);
 let response,data;
 try{
  ({response,data}=await fetchBoundedJson(service.fetch.bind(service),new Request(ENDPOINT,{method:'POST',headers:{
   'Content-Type':'application/json; charset=utf-8',
   'X-DA-Timestamp':stamp,'X-DA-Signature':signature,
  },body:raw,redirect:'manual'}),{timeoutMs:16000,maxBytes:64000}));
 }catch(error){
  const network=error?.stage==='fetch';
  throw Object.assign(new Error(network?'知学翻译连接失败':'Google 免费翻译暂不可用'),{
    code:network?'PROVIDER_NETWORK':'PROVIDER_UNAVAILABLE',status:503});
 }
 if(!response.ok||data?.ok!==true||typeof data.translation!=='string'||!data.translation.trim()){
  const remote=String(data?.error||'translation_unavailable');
  // Safety denials are not an invitation to re-sign or retry automatically.
  // Preserve their safe identity while never exposing arbitrary remote text.
  if(remote==='document_translation_replay')
   throw Object.assign(new Error('此翻译请求已发送，未重复调用；请核对结果后再主动重试'),{
    code:'DOCUMENT_TRANSLATION_REPLAY',status:409});
  if(remote==='document_translation_guard_unavailable')
   throw Object.assign(new Error('知学翻译安全校验暂不可用，未继续调用'),{
    code:'DOCUMENT_TRANSLATION_GUARD_UNAVAILABLE',status:503});
  const code=remote==='translator_not_configured'?'NOT_CONFIGURED':'PROVIDER_UNAVAILABLE';
  throw Object.assign(new Error(messageByRemoteError[remote]||'Google 免费翻译暂不可用'),{
   code,status:503});
 }
 return data.translation.trim();
}
export async function handleDocumentTranslation(request,env,doc){
 if(!doc||doc.lifecycle!=='active')bad('文书不存在或没有操作权限','NOT_FOUND',404);
 const cached=await cachedTranslation(env.DB,doc);
 if(request.method==='GET'){
  return json({ok:true,cached:!!cached?.translation,translation:cached?.translation||null,
   provider:cached?.translation?provider:null});
 }
 if(request.method!=='POST')return status('METHOD_NOT_ALLOWED','请求方法不支持',405);
 const body=await readJson(request,400);
 // Explicit per-document Google consent cannot be inherited from AI consent.
 if(body?.confirm_google_translation!==true)
  return status('CONSENT_REQUIRED','请确认发送本份日文原文至 Google 免费翻译',409);
 if(cached?.translation)return json({ok:true,cached:true,translation:cached.translation,provider});
 const source=String(doc.extracted_text_ja||'').trim();
 const chunks=splitJapaneseDocument(source);
 if(typeof env.ZHIXUE_BRIDGE_SERVICE?.fetch!=='function'||!env.ZHIXUE_BRIDGE_SECRET)
  return status('NOT_CONFIGURED','知学翻译联动尚未配置',503);
 // D1 atomic claim across all Workers/isolate instances and both family devices.
 // A second request cannot reserve quota or call Google while the first is active.
 const claimId=randomToken(16),startedAt=isoNow();
 const staleBefore=new Date(Date.now()-TRANSLATION_LEASE_MS).toISOString();
 const claim=await env.DB.prepare(`INSERT INTO document_translation_jobs
   (document_id,source_sha,claim_id,state,started_at,updated_at,last_error)
   SELECT id,?,?,'running',?,?,NULL FROM documents
   WHERE id=? AND lifecycle='active' AND extracted_text_ja=?
   ON CONFLICT(document_id) DO UPDATE SET
     source_sha=excluded.source_sha,claim_id=excluded.claim_id,state='running',
     started_at=excluded.started_at,updated_at=excluded.updated_at,last_error=NULL
   WHERE document_translation_jobs.state IN ('done','failed')
      OR (document_translation_jobs.state='running'
          AND document_translation_jobs.updated_at<?)`)
   .bind(cached.sourceSha,claimId,startedAt,startedAt,doc.id,doc.extracted_text_ja,staleBefore).run();
 if(claim.meta?.changes!==1)
  return status('TRANSLATION_IN_PROGRESS',
   '这份文书已有翻译任务处理中，请稍后再点以复用结果；没有重复调用 Google',409);
 const day=jstDay();
 await env.DB.prepare(`INSERT OR IGNORE INTO document_translation_daily_budget(japan_day,calls)
   VALUES(?,0)`).bind(day).run();
 const reserved=await env.DB.prepare(`UPDATE document_translation_daily_budget
   SET calls=calls+? WHERE japan_day=? AND calls+?<=?`)
   .bind(chunks.length,day,chunks.length,MAX_GOOGLE_CALLS_PER_JST_DAY).run();
 if(reserved.meta?.changes!==1){
  await finishTranslationJob(env.DB,doc.id,claimId,'failed','daily_budget_exhausted');
  return status('DAILY_BUDGET_EXHAUSTED','文书机翻今日免费调用预算已用完，明天再试',429);
 }
 // Run at most two Google Script calls simultaneously. Long documents never
 // download ONNX/WASM to the iPhone and the Worker never buffers model weights.
 const translated=new Array(chunks.length);
 try{
  for(let i=0;i<chunks.length;i+=2){
   const current=await env.DB.prepare(`SELECT d.id FROM documents d JOIN users u ON u.id=d.owner_id
     WHERE d.id=? AND d.owner_id=? AND d.lifecycle='active' AND u.status='active'
       AND d.extracted_text_ja=? AND EXISTS (SELECT 1 FROM document_translation_jobs j
         WHERE j.document_id=d.id AND j.claim_id=? AND j.state='running')`)
    .bind(doc.id,doc.owner_id,doc.extracted_text_ja,claimId).first();
   if(!current)throw Object.assign(new Error('文书或账号状态已变化，已停止后续翻译'),{code:'SOURCE_CHANGED',status:409});
   // Keep the durable lease until every request already dispatched in this
   // batch has completed or reached its bounded deadline. An early failure
   // must not let another device start a new job over an outstanding sibling.
   const segment=await Promise.allSettled(chunks.slice(i,i+2).map(c=>fromZhixue(c,env)));
   const failed=segment.find(result=>result.status==='rejected');
   if(failed)throw failed.reason;
   for(let j=0;j<segment.length;j++)translated[i+j]=segment[j].value;
  }
 }catch(e){
  // The explicit call has finished in an error; another explicit click may retry.
  // Never silently resubmit partial/uncertain Google calls.
  await finishTranslationJob(env.DB,doc.id,claimId,'failed',e?.code||'provider_unavailable');
  // Provider outages cannot commit partial translations to D1.
  // Never return raw provider exceptions, text, or secret-bearing URLs.
  return status(e?.code||'PROVIDER_UNAVAILABLE',
    ['NOT_CONFIGURED','PROVIDER_NETWORK','PROVIDER_UNAVAILABLE','SOURCE_CHANGED',
     'DOCUMENT_TRANSLATION_REPLAY','DOCUMENT_TRANSLATION_GUARD_UNAVAILABLE'].includes(e?.code)?
      e.message:'Google 免费翻译暂不可用',e?.status||503);
 }
 const result=translated.join('\n');
 // Do not resurrect deleted documents or commit stale text after manual edits.
 const saved=await env.DB.prepare(`INSERT INTO document_translations
   (document_id,source_sha,translation_zh,provider,created_at,updated_at)
   SELECT d.id,?,?,?, ?,? FROM documents d
   WHERE d.id=? AND d.lifecycle='active' AND d.extracted_text_ja=?
     AND EXISTS (SELECT 1 FROM document_translation_jobs j
       WHERE j.document_id=d.id AND j.claim_id=? AND j.state='running' AND j.source_sha=?)
   ON CONFLICT(document_id) DO UPDATE SET
   source_sha=excluded.source_sha,translation_zh=excluded.translation_zh,
   provider=excluded.provider,updated_at=excluded.updated_at`)
  .bind(cached.sourceSha,result,provider,isoNow(),isoNow(),
    doc.id,doc.extracted_text_ja,claimId,cached.sourceSha).run();
 if(saved.meta?.changes!==1){
  await finishTranslationJob(env.DB,doc.id,claimId,'failed','source_changed');
  return status('SOURCE_CHANGED','文书原文已更新，请重新点翻译',409);
 }
 await finishTranslationJob(env.DB,doc.id,claimId,'done');
 return json({ok:true,cached:false,translation:result,provider});
}
