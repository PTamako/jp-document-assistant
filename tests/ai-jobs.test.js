import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import fs from 'node:fs';
import {enqueueDocumentAi,getDocumentAiJob,processDocumentAiJob,runDueDocumentAiJobs} from '../worker/ai-jobs.js';

function setup(){
 const sql=new DatabaseSync(':memory:');
 sql.exec("PRAGMA foreign_keys=ON; CREATE TABLE users(id TEXT PRIMARY KEY,status TEXT); INSERT INTO users VALUES('owner','active'); CREATE TABLE documents(id TEXT PRIMARY KEY,owner_id TEXT DEFAULT 'owner', lifecycle TEXT DEFAULT 'active', category TEXT, household_id TEXT, visibility TEXT DEFAULT 'private', ai_provider TEXT, ai_consent_at TEXT, extracted_text_ja TEXT, version INTEGER NOT NULL DEFAULT 1);");
 sql.exec(fs.readFileSync(new URL('../migrations/0012_document_ai_analysis.sql',import.meta.url),'utf8'));
 sql.exec(fs.readFileSync(new URL('../migrations/0018_document_ai_jobs.sql',import.meta.url),'utf8'));
 sql.exec(fs.readFileSync(new URL('../migrations/0029_ai_diagnostics.sql',import.meta.url),'utf8'));
 const db={prepare(query){return {bind(...args){const s=sql.prepare(query);
 return {first:async()=>s.get(...args)||null,run:async()=>({meta:{changes:s.run(...args).changes}}),all:async()=>({results:s.all(...args)})};}}}};
 sql.prepare("INSERT INTO documents(id,lifecycle,category,ai_provider,ai_consent_at,extracted_text_ja) VALUES('doc1','active','utility','gemini','2026-11-13T00:00:00Z','原文与队列不一致')").run();
 return {sql,env:{DB:db}};
}
const doc=(text='これは請求書です。',provider='gemini')=>({
 id:'doc1',extracted_text_ja:text,ai_provider:provider,ai_consent_at:'2026-11-13T00:00:00Z',category:'utility'
});
test('enqueue is nonblocking and deduplicates repeat taps',async()=>{
 const {env,sql}=setup();
 assert.equal((await enqueueDocumentAi(env,doc())).ai_status,'queued');
 assert.equal((await enqueueDocumentAi(env,doc())).ai_status,'in_progress');
 const job=await getDocumentAiJob(env.DB,'doc1');
 assert.equal(job.state,'queued');
 assert.equal(job.attempts,0);
 assert.equal(sql.prepare("SELECT COUNT(*) c FROM document_ai_jobs").get().c,1);
 sql.close();
});
test('detail status ignores jobs from a different AI provider or edited source',async()=>{
 const {env,sql}=setup();
 await enqueueDocumentAi(env,doc('これは請求書です。','gemini'));
 const matching=await getDocumentAiJob(env.DB,'doc1',doc('これは請求書です。','gemini'));
 assert.equal(matching?.state,'queued');
 assert.equal(await getDocumentAiJob(env.DB,'doc1',doc('これは請求書です。','cloudflare')),null);
 assert.equal(await getDocumentAiJob(env.DB,'doc1',doc('本文が更新されました。','gemini')),null);
 sql.close();
});
test('edited source replaces stale queued work without losing document',async()=>{
 const {env,sql}=setup();
 await enqueueDocumentAi(env,doc());
 assert.equal((await enqueueDocumentAi(env,doc('これは別の通知です。'))).ai_status,'queued');
 assert.equal((await getDocumentAiJob(env.DB,'doc1')).state,'queued');
 const state=await processDocumentAiJob(env,'doc1');
 assert.equal(state.ai_status,'stale_or_deleted');
 assert.equal((await getDocumentAiJob(env.DB,'doc1')).state,'failed');
 assert.equal(sql.prepare("SELECT COUNT(*) c FROM documents").get().c,1);
 sql.close();
});

test('Cron fail-closes an uncertain stale running request without a second model call',async()=>{
 const {sql,env}=setup();
 const past=new Date(Date.now()-10*60*1000).toISOString();
 sql.prepare(`INSERT INTO document_ai_jobs
  (document_id,provider,source_sha,state,attempts,next_attempt_at,started_at,updated_at)
  VALUES('doc1','gemini',?,'running',1,?,?,?)`).run('a'.repeat(64),past,past,past);
 const n=await runDueDocumentAiJobs(env);
 assert.equal(n,0,'Cron never invokes a second provider call');
 const job=sql.prepare("SELECT state,attempts,last_error FROM document_ai_jobs WHERE document_id='doc1'").get();
 assert.equal(job.state,'failed');
 assert.equal(job.attempts,1);
 assert.equal(job.last_error,'processing_timeout_unconfirmed');
 sql.close();
});
test('Cron reconciles a persisted successful AI response instead of retrying',async()=>{
 const {sql,env}=setup();
 const past=new Date(Date.now()-10*60*1000).toISOString();
 const hash='b'.repeat(64);
 sql.prepare(`INSERT INTO document_ai_jobs
  (document_id,provider,source_sha,state,attempts,next_attempt_at,started_at,updated_at)
  VALUES('doc1','gemini',?,'running',1,?,?,?)`).run(hash,past,past,past);
 sql.prepare(`INSERT INTO document_ai_analyses
  (document_id,provider,source_sha,model_id,prompt_version,state,updated_at)
  VALUES('doc1','gemini',?,'m','v','success',?)`).run(hash,past);
 assert.equal(await runDueDocumentAiJobs(env),0);
 const job=sql.prepare("SELECT state,attempts,last_error FROM document_ai_jobs WHERE document_id='doc1'").get();
 assert.equal(job.state,'done');
 assert.equal(job.attempts,1);
 assert.equal(job.last_error,null);
 sql.close();
});
