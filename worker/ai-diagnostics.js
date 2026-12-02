// Small, content-free D1 records keep diagnostics usable with 1% log sampling.
// Never pass documents, users, source hashes, URLs or provider error messages.
import {randomToken} from './security.js';

export const AI_DIAGNOSTIC_RETENTION_DAYS=30;
const DAY_MS=86400000;
const emptySlots='0'.repeat(288);
const token=x=>typeof x==='string'&&/^[a-f0-9]{32}$/.test(x)?x:null;
const number=x=>Number.isSafeInteger(x)&&x>=0?x:null;
const origins=new Set(['import','manual','unknown']);
const retries=new Set(['none','manual','automatic','unknown']);
const models=new Set(['@cf/qwen/qwen3.8-27b','gemini-3.5-flash-lite']);
const failures=new Set([
  'cloudflare_timeout','cloudflare_rate_limited','cloudflare_model_unavailable',
  'cloudflare_invalid_request','cloudflare_service_unavailable','cloudflare_invalid_json',
  'cloudflare_output_truncated','cloudflare_output_blocked','cloudflare_empty_response',
  'gemini_timeout','gemini_network_error','gemini_quota_or_rate_limited',
  'gemini_access_denied','gemini_model_unavailable','gemini_precondition_failed',
  'gemini_thinking_invalid','gemini_response_format_invalid','gemini_input_limit',
  'gemini_invalid_request','gemini_service_overloaded','gemini_service_unavailable',
  'gemini_request_failed','gemini_content_blocked','gemini_output_truncated',
  'gemini_empty_response','gemini_invalid_response','gemini_invalid_json',
  'stale_document','claim_replaced','provider_failed'
]);
const safeFailure=value=>failures.has(value)?value:'provider_failed';
const run=(db,sql,...args)=>db.prepare(sql).bind(...args).run();
const warn=()=>console.warn(JSON.stringify({event:'ai_diagnostics_unavailable'}));

export function newAiJobTrace(old,provider,sourceHash,requestOrigin='unknown'){
  const same=old?.provider===provider&&old?.source_sha===sourceHash;
  return {
    task_id:same&&token(old.diagnostic_task_id)||randomToken(16),
    request_id:randomToken(16),
    request_origin:origins.has(requestOrigin)?requestOrigin:'unknown',
    retry_origin:same&&old?.state==='failed'&&requestOrigin==='manual'?'manual':'none'
  };
}
export function traceForAiJob(job){
  return {
    task_id:token(job?.diagnostic_task_id)||randomToken(16),
    request_id:token(job?.diagnostic_request_id)||randomToken(16),
    request_origin:origins.has(job?.diagnostic_request_origin)?job.diagnostic_request_origin:'unknown',
    retry_origin:retries.has(job?.diagnostic_retry_origin)?job.diagnostic_retry_origin:'unknown',
    attempt:Number.isSafeInteger(job?.attempts)&&job.attempts>0?job.attempts:1,
    job_started_at:job?.started_at||null
  };
}

export async function startAiAttempt(db,trace,provider,model){
  if(!db?.prepare||!['cloudflare','gemini'].includes(provider)||!models.has(model))return null;
  const now=new Date(),id=randomToken(16);
  const item={
    inference_id:id,task_id:token(trace?.task_id)||randomToken(16),
    request_id:token(trace?.request_id)||randomToken(16),provider,model_id:model,
    request_origin:origins.has(trace?.request_origin)?trace.request_origin:'unknown',
    retry_origin:retries.has(trace?.retry_origin)?trace.retry_origin:'unknown',
    attempt:Number.isSafeInteger(trace?.attempt)&&trace.attempt>0?trace.attempt:1,
    started_ms:now.getTime(),dispatched:false,usage:null
  };
  try{
    // Indexed expiration also runs at each real attempt, so stopping Cron cannot
    // leave old diagnostic rows retained forever. No business data is touched.
    await run(db,'DELETE FROM ai_inference_attempts WHERE started_at<?',
      new Date(now.getTime()-AI_DIAGNOSTIC_RETENTION_DAYS*DAY_MS).toISOString());
    await run(db,`INSERT INTO ai_inference_attempts
      (inference_id,task_id,request_id,provider,model_id,request_origin,retry_origin,attempt,started_at,status)
      VALUES(?,?,?,?,?,?,?,?,?,'started')`,id,item.task_id,item.request_id,provider,model,
      item.request_origin,item.retry_origin,item.attempt,now.toISOString());
    return item;
  }catch{warn();return null;}
}
export function reportedAiUsage(response,provider){
  // Missing token fields remain NULL; they are not fabricated zeros.
  const usage=provider==='cloudflare'?response?.usage:response?.usageMetadata;
  return {input_tokens:number(provider==='cloudflare'?usage?.prompt_tokens:usage?.promptTokenCount),
    output_tokens:number(provider==='cloudflare'?usage?.completion_tokens:usage?.candidatesTokenCount)};
}
export async function finishAiAttempt(db,item,{status='failed',failure_code=null}={}){
  if(!item)return;
  const allowed=new Set(['success','failed','superseded','not_dispatched']);
  const state=status==='success'&&item.timed_out?'late_success':allowed.has(status)?status:'failed';
  const now=Date.now(),started=item.dispatched_ms??item.started_ms;
  const finished=item.provider_finished_ms??now;
  try{
    await run(db,`UPDATE ai_inference_attempts SET status=?,dispatched=?,finished_at=?,duration_ms=?,
      input_tokens=?,output_tokens=?,failure_code=? WHERE inference_id=? AND status IN ('started','timeout_uncertain')`,
      state,item.dispatched?1:0,new Date(now).toISOString(),Math.max(0,finished-started),
      number(item.usage?.input_tokens),number(item.usage?.output_tokens),
      failure_code?safeFailure(failure_code):null,item.inference_id);
  }catch{warn();}
}
export async function markAiAttemptUnconfirmed(db,item){
  if(!item)return;
  item.timed_out=true;
  try{
    await run(db,`UPDATE ai_inference_attempts SET status='timeout_uncertain',dispatched=?,failure_code='cloudflare_timeout'
      WHERE inference_id=? AND status='started'`,item.dispatched?1:0,item.inference_id);
  }catch{warn();}
}

export function cronDiagnosticSlot(scheduledTime,now=Date.now()){
  // Use scheduledTime, not wall-clock arrival, to tolerate the observed 8s offset.
  const stamp=Number.isFinite(scheduledTime)?scheduledTime:now;
  const date=new Date(stamp);
  if(!Number.isFinite(date.getTime()))return null;
  return {day:date.toISOString().slice(0,10),slot:Math.floor((date.getUTCHours()*60+date.getUTCMinutes())/5),
    delay_ms:Math.max(0,Math.floor(now-stamp)),started_ms:now};
}
export async function startCronDiagnostic(db,scheduledTime){
  const info=cronDiagnosticSlot(scheduledTime);
  if(!info||!db?.prepare)return null;
  const mark=emptySlots.slice(0,info.slot)+'1'+emptySlots.slice(info.slot+1);
  try{
    await run(db,`INSERT INTO ai_cron_daily
      (day_utc,started_slots,completed_slots,failed_slots,start_count,max_delay_ms,last_started_at)
      VALUES(?,?,?,?,1,?,?) ON CONFLICT(day_utc) DO UPDATE SET
      started_slots=substr(started_slots,1,?)||'1'||substr(started_slots,?+2),
      start_count=start_count+1,max_delay_ms=MAX(max_delay_ms,excluded.max_delay_ms),
      last_started_at=excluded.last_started_at`,info.day,mark,emptySlots,emptySlots,
      info.delay_ms,new Date(info.started_ms).toISOString(),info.slot,info.slot);
    return info;
  }catch{warn();return null;}
}
export async function finishCronDiagnostic(db,info,{failed=false,processed=0}={}){
  if(!info)return;
  try{
    await run(db,`UPDATE ai_cron_daily SET
      completed_slots=substr(completed_slots,1,?)||'1'||substr(completed_slots,?+2),
      failed_slots=CASE WHEN ?=1 THEN substr(failed_slots,1,?)||'1'||substr(failed_slots,?+2) ELSE failed_slots END,
      finish_count=finish_count+1,failure_count=failure_count+?,processed_jobs=processed_jobs+?,
      total_duration_ms=total_duration_ms+?,last_finished_at=? WHERE day_utc=?`,
      info.slot,info.slot,failed?1:0,info.slot,info.slot,failed?1:0,
      number(processed)??0,Math.max(0,Date.now()-info.started_ms),new Date().toISOString(),info.day);
  }catch{warn();}
}
export async function pruneAiDiagnostics(db,now=Date.now()){
  try{
    await run(db,'DELETE FROM ai_inference_attempts WHERE started_at<?',
      new Date(now-AI_DIAGNOSTIC_RETENTION_DAYS*DAY_MS).toISOString());
    await run(db,'DELETE FROM ai_cron_daily WHERE day_utc<?',
      new Date(now-(AI_DIAGNOSTIC_RETENTION_DAYS-1)*DAY_MS).toISOString().slice(0,10));
  }catch{warn();}
}
