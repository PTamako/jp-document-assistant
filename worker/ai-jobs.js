import {hashString,isoNow,randomToken} from './security.js';
import {analyzeDocumentAi,getDocumentAiCache} from './intelligence.js';
import {newAiJobTrace,traceForAiJob,markAiAttemptUnconfirmed} from './ai-diagnostics.js';

const MAX_AUTO_ATTEMPTS=2; // initial call + one transient 5xx/network retry
const STALE_RUNNING_MS=3*60*1000;
const WORKERS_AI_TIMEOUT_MS=100000; // Cron has time for longer model calls; never leave an infinite running job.
const RETRY_BASE_MS=15*60*1000; // Wait about 15 minutes before one Google 5xx retry.
const active=new Set();
const get=(db,sql,...args)=>db.prepare(sql).bind(...args).first();
const run=(db,sql,...args)=>db.prepare(sql).bind(...args).run();
const validProvider=p=>p==='gemini'||p==='cloudflare';
// Never automatically spend another scarce free request on an ambiguous
// network/timeout failure. A user may retry explicitly after checking status.
const retryable=new Set(['gemini_service_overloaded','gemini_service_unavailable','gemini_retry_cooldown']);
const finalStates=new Set(['success','cached']);
// Cloudflare inference is launched by Cron (not the 30-second HTTP waitUntil).
// Bound the UI-visible wait and do not silently issue a second paid/free-tier inference.
async function boundedAnalysis(env,doc,provider,diagnostics,ctx,onLateResult){
  if(provider!=='cloudflare')return analyzeDocumentAi(env,doc,{diagnostics});
  let timer,expired=false;
  const completion=analyzeDocumentAi(env,doc,{diagnostics}).then(async result=>{
    if(expired&&finalStates.has(result.ai_status))await onLateResult?.();
    return result;
  });
  // Keep the SAME inference alive where the scheduled invocation's remaining
  // lifetime permits it. This is best effort, never another model invocation.
  if(ctx?.waitUntil)ctx.waitUntil(completion.catch(()=>{}));
  try{
    return await Promise.race([
      completion,
      new Promise(resolve=>{timer=setTimeout(()=>{
        expired=true;
        if(diagnostics)diagnostics.timed_out=true;
        if(diagnostics?.record)diagnostics.record.timed_out=true;
        resolve({ai_status:'cloudflare_timeout'});
      },WORKERS_AI_TIMEOUT_MS);})
    ]);
  }finally{if(timer!==undefined)clearTimeout(timer);}
}

export async function enqueueDocumentAi(env,doc,{requestOrigin='unknown'}={}){
  const provider=doc.ai_provider||'none';
  if(!validProvider(provider))return {ai_status:'rules_only'};
  if(!doc.extracted_text_ja)return {ai_status:'awaiting_text'};
  if(provider==='gemini'&&!doc.ai_consent_at)return {ai_status:'privacy_blocked'};
  if(doc.extracted_text_ja.length>9000)return {ai_status:'too_long'};
  const cached=await getDocumentAiCache(env.DB,doc);
  if(cached?.status==='success')return {ai_status:'cached'};
  const now=isoNow(),hash=await hashString(doc.extracted_text_ja);
  const old=await get(env.DB,'SELECT * FROM document_ai_jobs WHERE document_id=?',doc.id);
  const trace=newAiJobTrace(old,provider,hash,requestOrigin);
  if(!old){
    const inserted=await run(env.DB,`INSERT OR IGNORE INTO document_ai_jobs
       (document_id,provider,source_sha,state,attempts,next_attempt_at,updated_at,
        diagnostic_task_id,diagnostic_request_id,diagnostic_request_origin,diagnostic_retry_origin)
       VALUES(?,?,?,'queued',0,?,?,?,?,?,?)`,doc.id,provider,hash,now,now,
       trace.task_id,trace.request_id,trace.request_origin,trace.retry_origin);
    if(inserted.meta?.changes===1)return {ai_status:'queued'};
  }
  const changed=await run(env.DB,`UPDATE document_ai_jobs SET provider=?,source_sha=?,state='queued',attempts=0,
      next_attempt_at=?,started_at=NULL,updated_at=?,last_error=NULL,
      diagnostic_task_id=?,diagnostic_request_id=?,diagnostic_request_origin=?,diagnostic_retry_origin=?
      WHERE document_id=? AND (
         provider<>? OR source_sha<>? OR state IN ('done','failed')
      )`,provider,hash,now,now,trace.task_id,trace.request_id,trace.request_origin,trace.retry_origin,doc.id,provider,hash);
  return {ai_status:changed.meta?.changes===1?'queued':'in_progress'};
}

export async function getDocumentAiJob(db,id,doc=null){
  const job=await get(db,'SELECT state,attempts,next_attempt_at,last_error,provider,source_sha FROM document_ai_jobs WHERE document_id=?',id);
  if(!job)return null;
  // A previous provider/source must never masquerade as the currently selected AI job.
  if(doc&&(job.provider!==(doc.ai_provider||'none')||!doc.extracted_text_ja||
      job.source_sha!==await hashString(doc.extracted_text_ja)))return null;
  return {state:job.state,attempts:job.attempts,next_attempt_at:job.next_attempt_at,last_error:job.last_error};
}

async function finish(db,id,job,state,error=null,at=isoNow()){
  await run(db,`UPDATE document_ai_jobs SET state=?,next_attempt_at=?,last_error=?,updated_at=?
    WHERE document_id=? AND attempts=? AND source_sha=? AND provider=? AND started_at=?
      AND state='running'`,
    state,at,error,isoNow(),id,job.attempts,job.source_sha,job.provider,job.started_at);
}

export async function processDocumentAiJob(env,id,ctx){
  if(active.has(id))return {ai_status:'in_progress'};
  active.add(id);
  try{
    const now=isoNow();
    const claim=await run(env.DB,`UPDATE document_ai_jobs SET state='running',attempts=attempts+1,
       diagnostic_retry_origin=CASE WHEN state='retry_wait' THEN 'automatic' ELSE diagnostic_retry_origin END,
       diagnostic_task_id=COALESCE(diagnostic_task_id,?),diagnostic_request_id=COALESCE(diagnostic_request_id,?),
       started_at=?,updated_at=? WHERE document_id=? AND state IN ('queued','retry_wait')
       AND next_attempt_at<=?`,randomToken(16),randomToken(16),now,now,id,now);
    if(claim.meta?.changes!==1)return {ai_status:'in_progress'};
    const job=await get(env.DB,'SELECT * FROM document_ai_jobs WHERE document_id=?',id);
    if(!job||job.state!=='running'||job.started_at!==now)return {ai_status:'in_progress'};
    const doc=await get(env.DB,`SELECT d.id,d.category,d.household_id,d.visibility,d.ai_provider,d.ai_consent_at,d.extracted_text_ja,d.version
       FROM documents d JOIN users u ON u.id=d.owner_id
       WHERE d.id=? AND d.lifecycle='active' AND u.status='active'`,id);
    if(!doc||doc.ai_provider!==job.provider||!doc.extracted_text_ja||
       await hashString(doc.extracted_text_ja)!==job.source_sha){
      await finish(env.DB,id,job,'failed','stale_or_deleted');
      return {ai_status:'stale_or_deleted'};
    }
    const diagnostics=traceForAiJob(job);
    const recoverLate=()=>run(env.DB,`UPDATE document_ai_jobs SET state='done',last_error=NULL,updated_at=?
      WHERE document_id=? AND provider=? AND source_sha=? AND attempts=? AND started_at=?
        AND diagnostic_request_id=? AND state='failed' AND last_error='cloudflare_timeout'
        AND EXISTS (SELECT 1 FROM document_ai_analyses a WHERE a.document_id=?
          AND a.provider=? AND a.source_sha=? AND a.state='success')
        AND EXISTS (SELECT 1 FROM documents d JOIN users u ON u.id=d.owner_id
          WHERE d.id=? AND d.lifecycle='active' AND u.status='active' AND d.ai_provider=?
            AND d.extracted_text_ja=? AND d.version=?)`,
      isoNow(),id,job.provider,job.source_sha,job.attempts,job.started_at,job.diagnostic_request_id,
      id,job.provider,job.source_sha,id,job.provider,doc.extracted_text_ja,doc.version);
    let result;
    try{result=await boundedAnalysis(env,doc,job.provider,diagnostics,ctx,recoverLate);}
    catch{result={ai_status:'provider_failed'};}
    // An old result may have arrived after source edit or provider switch.
    let status=result.ai_status;
    if(status==='cloudflare_timeout'){
      // Release the UI wait, not an instruction to dispatch again. A late valid
      // completion may only recover the unchanged original request and attempt.
      // Preserve the original analysis claim timestamp. A late success can only
      // recover THIS request/attempt and must still pass the source/owner fence.
      await run(env.DB,`UPDATE document_ai_analyses SET state='failed',result_json=?
        WHERE document_id=? AND source_sha=? AND provider=? AND state='pending'
        AND EXISTS (SELECT 1 FROM document_ai_jobs j WHERE j.document_id=? AND j.provider=? AND j.source_sha=?
          AND j.state='running' AND j.attempts=? AND j.started_at=? AND j.diagnostic_request_id=?)`,
        JSON.stringify({failure_code:status}),id,job.source_sha,job.provider,
        id,job.provider,job.source_sha,job.attempts,job.started_at,job.diagnostic_request_id);
      await markAiAttemptUnconfirmed(env.DB,diagnostics.record);
      // The provider may finish while the timeout state is being persisted.
      // Prefer its already-saved success without making another provider call.
      const saved=await getDocumentAiCache(env.DB,doc);
      if(saved?.status==='success'){status='cached';result={ai_status:'cached'};}
    }
    if(finalStates.has(status)){
      await finish(env.DB,id,job,'done');
    }else if(retryable.has(status)&&job.attempts<MAX_AUTO_ATTEMPTS){
      const jitter=Math.floor(Math.random()*15000);
      const delay=status==='gemini_retry_cooldown'
        ?Math.max(RETRY_BASE_MS,(result.retry_after_seconds||60)*1000):RETRY_BASE_MS;
      await finish(env.DB,id,job,'retry_wait',status,
        new Date(Date.now()+delay+jitter).toISOString());
    }else{
      await finish(env.DB,id,job,'failed',status);
      if(status==='cloudflare_timeout'){
        // A reply can land after the first cache read but before finish(failed).
        // The late callback then sees running and cannot recover yet. Check once
        // after finish: either this path recovers, or a later callback sees failed.
        const completed=await getDocumentAiCache(env.DB,doc);
        if(completed?.status==='success'){
          const recovered=await recoverLate();
          if(recovered.meta?.changes===1)result={ai_status:'cached'};
        }
      }
    }
    return result;
  }finally{active.delete(id);}
}

export async function runDueDocumentAiJobs(env,ctx){
  const now=isoNow(),stale=new Date(Date.now()-STALE_RUNNING_MS).toISOString();
  // Most runs are idle: check indexed due/stale work before issuing any UPDATE.
  // Normal imports start processing immediately via ctx.waitUntil in index.js.
  const pending=await get(env.DB,`SELECT document_id FROM document_ai_jobs
    WHERE (state IN ('queued','retry_wait') AND next_attempt_at<=?)
       OR (state='running' AND updated_at<?)
    LIMIT 1`,now,stale);
  if(!pending)return 0;
  // A stale running request could already have reached the provider.
  // Never auto-resend an ambiguous Gemini/Workers AI request: fail closed.
  // Reconcile a persisted matching success without making another AI call.
  const completed=`EXISTS (
    SELECT 1 FROM document_ai_analyses a
    WHERE a.document_id=document_ai_jobs.document_id
      AND a.provider=document_ai_jobs.provider
      AND a.source_sha=document_ai_jobs.source_sha AND a.state='success')`;
  await run(env.DB,`UPDATE document_ai_jobs SET
    state=CASE WHEN ${completed} THEN 'done' ELSE 'failed' END,
    last_error=CASE WHEN ${completed} THEN NULL ELSE 'processing_timeout_unconfirmed' END,
    updated_at=? WHERE state='running' AND updated_at<?`,now,stale);
  const rows=(await env.DB.prepare(`SELECT document_id FROM document_ai_jobs
     WHERE state IN ('queued','retry_wait') AND next_attempt_at<=?
     ORDER BY next_attempt_at LIMIT 2`).bind(now).all()).results||[];
  for(const row of rows)await processDocumentAiJob(env,row.document_id,ctx);
  return rows.length;
}
