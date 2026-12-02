import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {setImmediate as immediate} from 'node:timers/promises';
import {enqueueDocumentAi,processDocumentAiJob,runDueDocumentAiJobs} from '../worker/ai-jobs.js';
import {startAiAttempt,finishAiAttempt,reportedAiUsage,cronDiagnosticSlot,pruneAiDiagnostics} from '../worker/ai-diagnostics.js';
import {runDocumentAiScheduled} from '../worker/ai-scheduled.js';

const source='お支払いの期限と内容をご確認ください。';
const secret='PRIVATE DOCUMENT CONTENT MUST NEVER APPEAR IN DIAGNOSTICS';
const validAnswer={response:JSON.stringify({summary_zh:'请核对通知内容',explanation_zh:'原文请收件人核对内容，日期和金额需人工确认。',
  important_points_zh:[],vocabulary:[],sentences:[],field_suggestions:[],finance_suggestions:[],homeflow_suggestions:[]}),
  usage:{prompt_tokens:123,completion_tokens:45}};
function fixture(t){
  const sql=new DatabaseSync(':memory:');t.after(()=>sql.close());
  const migrations=new URL('../migrations/',import.meta.url);
  for(const name of readdirSync(migrations).filter(x=>x.endsWith('.sql')).sort())
    sql.exec(readFileSync(new URL(name,migrations),'utf8'));
  const now=new Date().toISOString();
  sql.prepare('INSERT INTO households(id,created_at,updated_at) VALUES(?,?,?)').run('private-household',now,now);
  sql.prepare('INSERT INTO users(id,household_id,email_norm,role,created_at,updated_at) VALUES(?,?,?,?,?,?)')
    .run('private-owner','private-household','private@example.invalid','owner',now,now);
  sql.prepare(`INSERT INTO documents(id,owner_id,household_id,ai_provider,ai_consent_at,extracted_text_ja,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?)`).run('private-document','private-owner','private-household','cloudflare',now,source,now,now);
  const f={sql,calls:0,pending:[],writes:[]};
  const db={prepare(query){return {bind(...args){return {
    first:async()=>{
      f.onRead?.(query);const row=sql.prepare(query).get(...args)||null;
      await f.afterRead?.(query,row);return row;
    },
    all:async()=>({results:sql.prepare(query).all(...args)}),
    run:async()=>{
      const out=sql.prepare(query).run(...args);f.writes.push({query,changes:out.changes});
      await f.afterWrite?.(query);return {meta:{changes:out.changes}};
    }
  };}};}};
  f.env={DB:db,ENABLE_DOCUMENT_AI:'true',AI_ANALYSIS_DAILY_LIMIT:'5'};
  f.doc=()=>sql.prepare('SELECT * FROM documents WHERE id=?').get('private-document');
  f.ctx={waitUntil:promise=>f.pending.push(promise)};
  f.rows=()=>sql.prepare('SELECT * FROM ai_inference_attempts ORDER BY started_at,inference_id').all();
  return f;
}
async function until(check){
  const deadline=Date.now()+5000;
  while(!check()&&Date.now()<deadline)await immediate();
  assert.ok(check(),'async pipeline did not reach expected point');
}
async function timedOut(t){
  const f=fixture(t);let resolve;
  f.env.AI={run:()=>{f.calls++;return new Promise(done=>{resolve=done;});}};
  await enqueueDocumentAi(f.env,f.doc(),{requestOrigin:'import'});
  t.mock.timers.enable({apis:['setTimeout']});
  const running=processDocumentAiJob(f.env,'private-document',f.ctx);
  await until(()=>f.calls===1);
  t.mock.timers.tick(100000);
  assert.equal((await running).ai_status,'cloudflare_timeout');
  f.resolve=()=>resolve(validAnswer);
  return f;
}

test('a late Qwen success recovers the same timed-out attempt without another inference',async t=>{
  const f=await timedOut(t);
  assert.equal(f.rows()[0].status,'timeout_uncertain');
  f.resolve();await Promise.all(f.pending);
  assert.equal(f.calls,1);
  assert.equal(f.sql.prepare('SELECT state FROM document_ai_analyses').get().state,'success');
  assert.equal(f.sql.prepare('SELECT state FROM document_ai_jobs').get().state,'done');
  const row=f.rows()[0];
  assert.equal(row.status,'late_success');assert.equal(row.dispatched,1);
  assert.equal(row.input_tokens,123);assert.equal(row.output_tokens,45);
  assert.equal(row.request_origin,'import');assert.equal(row.retry_origin,'none');
  assert.equal(f.sql.prepare('SELECT calls FROM ai_analysis_daily').get().calls,1);
  assert.equal((await enqueueDocumentAi(f.env,f.doc(),{requestOrigin:'manual'})).ai_status,'cached');
  assert.equal(f.calls,1);
  assert.doesNotMatch(JSON.stringify(f.rows()),/private-document|private-owner|private@example|お支払い|source_sha|result_json/);
});

test('a late Qwen reply cannot overwrite an explicit newer manual request',async t=>{
  const f=await timedOut(t),old=f.rows()[0];
  assert.equal((await enqueueDocumentAi(f.env,f.doc(),{requestOrigin:'manual'})).ai_status,'queued');
  const newer=f.sql.prepare('SELECT * FROM document_ai_jobs').get();
  assert.notEqual(newer.diagnostic_request_id,old.request_id);
  assert.equal(newer.diagnostic_task_id,old.task_id);
  assert.equal(newer.diagnostic_retry_origin,'manual');
  f.resolve();await Promise.all(f.pending);
  assert.equal(f.calls,1);assert.equal(f.rows()[0].status,'superseded');
  const current=f.sql.prepare('SELECT * FROM document_ai_jobs').get();
  assert.equal(current.state,'queued');assert.equal(current.diagnostic_request_id,newer.diagnostic_request_id);
  assert.equal(f.sql.prepare('SELECT state FROM document_ai_analyses').get().state,'failed');
});

test('Qwen does not start a new provider call after the deadline expired during D1 work',async t=>{
  const f=fixture(t);let release,paused=false;
  f.env.AI={run:()=>{f.calls++;return validAnswer;}};
  await enqueueDocumentAi(f.env,f.doc(),{requestOrigin:'import'});
  f.afterWrite=query=>{
    if(query.includes('INSERT INTO ai_inference_attempts')){
      paused=true;return new Promise(resolve=>{release=resolve;});
    }
  };
  t.mock.timers.enable({apis:['setTimeout']});
  const running=processDocumentAiJob(f.env,'private-document',f.ctx);
  await until(()=>paused);t.mock.timers.tick(100000);
  assert.equal((await running).ai_status,'cloudflare_timeout');
  release();await Promise.all(f.pending);
  assert.equal(f.calls,0);assert.equal(f.rows()[0].status,'not_dispatched');
  assert.equal(f.rows()[0].dispatched,0);
});

test('success racing with timeout persistence remains authoritative without a second call',async t=>{
  const f=fixture(t);let resolve;
  f.env.AI={run:()=>{f.calls++;return new Promise(done=>{resolve=done;});}};
  await enqueueDocumentAi(f.env,f.doc(),{requestOrigin:'import'});
  f.afterWrite=query=>{
    if(query.includes("UPDATE document_ai_analyses SET state='failed',result_json=?")&&!query.includes('updated_at=?'))resolve(validAnswer);
  };
  t.mock.timers.enable({apis:['setTimeout']});
  const running=processDocumentAiJob(f.env,'private-document',f.ctx);
  await until(()=>f.calls===1);t.mock.timers.tick(100000);
  await running;await Promise.all(f.pending);
  assert.equal(f.calls,1);assert.equal(f.sql.prepare('SELECT state FROM document_ai_analyses').get().state,'success');
  assert.equal(f.sql.prepare('SELECT state FROM document_ai_jobs').get().state,'done');
});

test('success between the timeout cache read and failed-job write still recovers the original job',async t=>{
  const f=fixture(t);let resolve,barrierUsed=false;
  f.env.AI={run:()=>{f.calls++;return new Promise(done=>{resolve=done;});}};
  await enqueueDocumentAi(f.env,f.doc(),{requestOrigin:'import'});
  f.afterRead=async(query,row)=>{
    if(!barrierUsed&&query.startsWith('SELECT provider,source_sha,model_id,prompt_version,state,result_json')&&row?.state==='failed'){
      barrierUsed=true;
      // Preserve this failed cache snapshot while the provider finishes. Its
      // callback cannot update the still-running job, reproducing the exact gap.
      resolve(validAnswer);await Promise.all(f.pending);
      assert.equal(f.sql.prepare('SELECT state FROM document_ai_analyses').get().state,'success');
      assert.equal(f.sql.prepare('SELECT state FROM document_ai_jobs').get().state,'running');
    }
  };
  t.mock.timers.enable({apis:['setTimeout']});
  const running=processDocumentAiJob(f.env,'private-document',f.ctx);
  await until(()=>f.calls===1);t.mock.timers.tick(100000);
  await running;await Promise.all(f.pending);
  assert.equal(barrierUsed,true);assert.equal(f.calls,1);
  assert.equal(f.sql.prepare('SELECT state FROM document_ai_jobs').get().state,'done');
  assert.equal(f.rows()[0].status,'late_success');
});

for(const [label,change] of [
  ['changed source version even when text is restored',"UPDATE documents SET version=version+1"],
  ['changed source text',"UPDATE documents SET extracted_text_ja='別の原文',version=version+1"],
  ['disabled owner',"UPDATE users SET status='disabled'"],
  ['deleted document',"DELETE FROM documents"]
])test(`late Qwen success is fenced after ${label}`,async t=>{
  const f=await timedOut(t);f.sql.exec(change);f.resolve();await Promise.all(f.pending);
  assert.equal(f.calls,1);assert.equal(f.rows()[0].status,'superseded');
  assert.notEqual(f.sql.prepare('SELECT state FROM document_ai_analyses').get()?.state,'success');
});

test('diagnostic writes do not reopen the source authorization race before dispatch',async t=>{
  const f=fixture(t);f.env.AI={run:()=>{f.calls++;return validAnswer;}};
  await enqueueDocumentAi(f.env,f.doc(),{requestOrigin:'manual'});
  f.afterWrite=query=>{if(query.includes('INSERT INTO ai_inference_attempts'))f.sql.exec("UPDATE documents SET ai_provider='none',version=version+1");};
  assert.equal((await processDocumentAiJob(f.env,'private-document',f.ctx)).ai_status,'stale_document');
  assert.equal(f.calls,0);assert.equal(f.rows()[0].status,'not_dispatched');
  assert.equal(f.rows()[0].dispatched,0);
});

test('Qwen failures never auto-retry and a later explicit request is labelled manual',async t=>{
  const f=fixture(t);f.env.AI={run:()=>{f.calls++;throw Error('503 '+secret);}};
  await enqueueDocumentAi(f.env,f.doc(),{requestOrigin:'import'});
  assert.equal((await processDocumentAiJob(f.env,'private-document',f.ctx)).ai_status,'cloudflare_service_unavailable');
  await runDueDocumentAiJobs(f.env,f.ctx);await runDueDocumentAiJobs(f.env,f.ctx);
  assert.equal(f.calls,1);
  const first=f.rows()[0];
  assert.equal(first.status,'failed');assert.equal(first.failure_code,'cloudflare_service_unavailable');
  f.sql.prepare('UPDATE document_ai_analyses SET updated_at=?').run(new Date(Date.now()-3601000).toISOString());
  await enqueueDocumentAi(f.env,f.doc(),{requestOrigin:'manual'});
  await processDocumentAiJob(f.env,'private-document',f.ctx);
  assert.equal(f.calls,2);
  const manual=f.rows().find(row=>row.retry_origin==='manual');
  assert.ok(manual);assert.equal(manual.request_origin,'manual');assert.equal(manual.attempt,1);
  assert.equal(manual.task_id,first.task_id);assert.notEqual(manual.request_id,first.request_id);
  assert.doesNotMatch(JSON.stringify(f.rows()),/PRIVATE DOCUMENT/);
});

test('the existing single Gemini retry is labelled automatic and keeps its request correlation',async t=>{
  const f=fixture(t);f.env.GEMINI_API_KEY='synthetic';
  f.sql.exec("UPDATE documents SET ai_provider='gemini'");
  const previous=globalThis.fetch;t.after(()=>{globalThis.fetch=previous;});
  globalThis.fetch=async()=>{f.calls++;return new Response('{}',{status:503});};
  await enqueueDocumentAi(f.env,f.doc(),{requestOrigin:'import'});
  await processDocumentAiJob(f.env,'private-document',f.ctx);
  const first=f.rows()[0];
  assert.equal(f.sql.prepare('SELECT state FROM document_ai_jobs').get().state,'retry_wait');
  f.sql.prepare('UPDATE document_ai_analyses SET updated_at=?').run(new Date(Date.now()-61000).toISOString());
  f.sql.prepare('UPDATE document_ai_jobs SET next_attempt_at=?').run(new Date(Date.now()-1).toISOString());
  await runDueDocumentAiJobs(f.env,f.ctx);await runDueDocumentAiJobs(f.env,f.ctx);
  assert.equal(f.calls,2);
  const automatic=f.rows().find(row=>row.retry_origin==='automatic');
  assert.ok(automatic);assert.equal(automatic.attempt,2);assert.equal(automatic.request_id,first.request_id);
  assert.equal(f.sql.prepare('SELECT state FROM document_ai_jobs').get().state,'failed');
});

test('unavailable diagnostic storage cannot invoke the provider twice or break successful analysis',async t=>{
  const f=fixture(t);f.sql.exec('DROP TABLE ai_inference_attempts');
  const oldWarn=console.warn,logs=[];console.warn=value=>logs.push(value);t.after(()=>{console.warn=oldWarn;});
  f.env.AI={run:()=>{f.calls++;return validAnswer;}};
  await enqueueDocumentAi(f.env,f.doc(),{requestOrigin:'manual'});
  assert.equal((await processDocumentAiJob(f.env,'private-document',f.ctx)).ai_status,'success');
  await Promise.all(f.pending);
  assert.equal(f.calls,1);assert.ok(logs.every(value=>value==='{"event":"ai_diagnostics_unavailable"}'));
});

test('missing tokens remain null, zero tokens stay zero and untrusted metadata is discarded',async t=>{
  const f=fixture(t);
  assert.deepEqual(reportedAiUsage({},'cloudflare'),{input_tokens:null,output_tokens:null});
  assert.deepEqual(reportedAiUsage({usage:{prompt_tokens:0,completion_tokens:0}},'cloudflare'),{input_tokens:0,output_tokens:0});
  const item=await startAiAttempt(f.env.DB,{task_id:secret,request_id:secret,request_origin:secret,retry_origin:secret},'cloudflare','@cf/qwen/qwen3.8-27b');
  await finishAiAttempt(f.env.DB,item,{status:'failed',failure_code:secret});
  const row=f.rows()[0];assert.equal(row.input_tokens,null);assert.equal(row.failure_code,'provider_failed');
  assert.equal(row.request_origin,'unknown');assert.equal(row.retry_origin,'unknown');
  assert.doesNotMatch(JSON.stringify(row),/PRIVATE DOCUMENT/);
});

test('Cron masks use scheduled time and idle runs add two metadata writes without inference',async t=>{
  const f=fixture(t),scheduled=Date.parse('2026-11-28T09:20:00Z');
  assert.deepEqual(cronDiagnosticSlot(scheduled,scheduled+8000),{
    day:'2026-11-28',slot:112,delay_ms:8000,started_ms:scheduled+8000
  });
  assert.equal(await runDocumentAiScheduled({scheduledTime:scheduled},f.env,f.ctx),0);
  assert.equal(await runDocumentAiScheduled({scheduledTime:scheduled},f.env,f.ctx),0);
  const row=f.sql.prepare('SELECT * FROM ai_cron_daily').get();
  assert.equal(row.started_slots[112],'1');assert.equal(row.completed_slots[112],'1');
  assert.equal(row.started_slots.replaceAll('0','').length,1);
  assert.equal(row.start_count,2);assert.equal(row.finish_count,2);assert.equal(row.processed_jobs,0);
  assert.equal(f.writes.filter(x=>/INSERT INTO ai_cron_daily|UPDATE ai_cron_daily/.test(x.query)).length,4);
  assert.equal(f.calls,0);assert.equal(f.rows().length,0);
});

test('caught Cron work failure is recorded without persisting its private error',async t=>{
  const f=fixture(t);f.onRead=query=>{if(query.includes('FROM document_ai_jobs'))throw Error(secret);};
  await assert.rejects(runDocumentAiScheduled({scheduledTime:Date.now()},f.env,f.ctx));
  const row=f.sql.prepare('SELECT * FROM ai_cron_daily').get();
  assert.equal(row.failure_count,1);assert.equal(row.failed_slots.replaceAll('0','').length,1);
  assert.doesNotMatch(JSON.stringify(row),/PRIVATE DOCUMENT/);
});

test('30-day retention deletes only diagnostic records and keeps live documents',async t=>{
  const f=fixture(t),now=Date.now();
  const item=await startAiAttempt(f.env.DB,null,'cloudflare','@cf/qwen/qwen3.8-27b');
  f.sql.prepare('UPDATE ai_inference_attempts SET started_at=?').run(new Date(now-31*86400000).toISOString());
  await pruneAiDiagnostics(f.env.DB,now);
  assert.equal(f.rows().length,0);assert.ok(f.doc());
  assert.ok(item);assert.equal(f.calls,0);
});
