import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const root=new URL('../',import.meta.url);
const read=p=>readFileSync(new URL(p,root),'utf8');
const wrangler=JSON.parse(read('wrangler.jsonc').replace(/^\s*\/\/.*$/gm,''));
const ci=read('.github/workflows/ci.yml');
const worker=read('worker/index.js');
const security=read('worker/security.js');

test('approved production Wrangler only targets dedicated D1/R2 and excludes previews and unapproved resources; allows one AI recovery Cron',()=>{
 assert.equal(wrangler.name,'jp-document-assistant');
 assert.equal(wrangler.main,'worker/index.js');
 assert.equal(wrangler.assets?.directory,'./dist');
 assert.equal(wrangler.assets?.binding,'ASSETS');
 assert.deepEqual(wrangler.assets?.run_worker_first,['/api/*','/assets/worker-entry-*.js']);
 assert.equal(wrangler.version_metadata?.binding,'CF_VERSION_METADATA');
 // Serving index.html and hashed JS asset-first saves Worker invocations.
 const headers=read('web/public/_headers');
 assert.match(headers,/Content-Security-Policy: default-src 'self'/);
 assert.match(headers,/X-Frame-Options: DENY/);
 assert.match(headers,/Referrer-Policy: strict-origin-when-cross-origin/);
 assert.match(headers,/Cache-Control: public, max-age=31536000, immutable/);
 assert.doesNotMatch(worker,/serveGeminiUiCompatibility/);
 assert.match(worker,/worker_version:env.CF_VERSION_METADATA\?\.id\|\|null/);
 assert.equal(wrangler.d1_databases?.length,1);
 assert.equal(wrangler.d1_databases[0].binding,'DB');
 assert.equal(wrangler.d1_databases[0].database_name,'jp-document-assistant');
 assert.equal(wrangler.d1_databases[0].database_id,'22a671c0-3f6c-4707-adf1-b24ac95330c6');
 assert.equal(wrangler.r2_buckets?.length,1);
 assert.equal(wrangler.r2_buckets[0].binding,'DOCUMENTS');
 assert.equal(wrangler.r2_buckets[0].bucket_name,'jp-document-assistant-private');
 assert.deepEqual(wrangler.services,[
  {binding:'KAKEBO_BRIDGE_SERVICE',service:'kakeibo-homeflow-bridge'},
  {binding:'HOMEFLOW_BRIDGE_SERVICE',service:'homeflow'},
  {binding:'ZHIXUE_BRIDGE_SERVICE',service:'it-study-platform'},
  {binding:'STUDY_DOCUMENT_EXECUTION_SERVICE',service:'it-study-platform'},
  {binding:'KAKEIBO_DOCUMENT_FINANCE_SERVICE',service:'kakeibo-homeflow-bridge'},
  {binding:'KAKEIBO_DOCUMENT_ACCOUNT_SERVICE',service:'kakeibo-homeflow-bridge'}
 ]);
 assert.doesNotMatch(JSON.stringify(wrangler),/JPDA_BRIDGE_ALLOWED_USER|JPDA_BRIDGE_STUDY_ACTOR_ID|BRIDGE_USER_MAP/);
 assert.equal(wrangler.vars?.R2_BUCKET_NAME,'jp-document-assistant-private');
 assert.equal(wrangler.ai?.binding,'AI');
 assert.equal(wrangler.vars?.ENABLE_EXPERIMENTAL_OCR,'true');
 assert.equal(wrangler.vars?.ENABLE_DOCUMENT_AI,'true');
 assert.equal(wrangler.vars?.AI_ANALYSIS_DAILY_LIMIT,'5');
 assert.equal(wrangler.vars?.OCR_CALLS_PER_USER_DAY,'5');
 assert.equal(wrangler.vars?.OCR_APP_UTC_DAILY_LIMIT,'5');
 assert.equal(wrangler.vars?.OCR_SPACE_APP_UTC_DAILY_LIMIT,'20');
 assert.equal(wrangler.vars?.DOCUMENT_TASK_EXECUTION_ENABLED,'false'); // Retired personal approval; signed direct sync remains available.
 assert.equal(wrangler.vars?.DOCUMENT_ACCOUNT_VERIFY_ENABLED,'true');
 assert.equal(wrangler.vars?.DOCUMENT_STUDY_EXECUTION_ENABLED,'false'); // Retired personal approval; signed direct sync remains available.
 assert.equal(wrangler.workers_dev,true); // Approved ONLY for the one live Worker. No preview.
 assert.equal(wrangler.preview_urls,false);
 assert.equal(wrangler.observability?.enabled,true);
 assert.equal(wrangler.observability?.head_sampling_rate,0.01);
 // Calendar subscription URLs contain bearer tokens. Never persist URL-bearing
 // invocation logs; only bounded sanitized server-error events are recorded.
 assert.equal(wrangler.observability?.logs?.invocation_logs,false);
 assert.match(worker,/event:'jpda_server_error'/);
 assert.doesNotMatch(worker,/console\.(?:error|log)\([^)]*(?:request\.url|document\.text|extracted_text_ja)/);
 assert.deepEqual(wrangler.triggers,{crons:['*/5 * * * *']});
 for(const unwanted of ['kv_namespaces','queues','durable_objects','dispatch_namespaces','unsafe','containers','workflows','routes','route'])
   assert.equal(wrangler[unwanted],undefined,'unexpected billable/preview/routing setting '+unwanted);
});

test('CI cannot deploy, read production secrets, run remote database migration or create preview resources',()=>{
 assert.match(ci,/permissions:\s*\n\s+contents: read/);
 assert.doesNotMatch(ci,/^\s*(?:-\s*)?(?:uses:|run:).*wrangler\s+(?:deploy|publish|d1\s+migrations\s+apply)/mi);
 assert.doesNotMatch(ci,/CLOUDFLARE_API_TOKEN|CF_API_TOKEN|WRANGLER_SEND_METRICS|--remote|workflow_dispatch|preview_urls:\s*true/);
 assert.match(ci,/npm test/);
 assert.match(ci,/npm run build/);
});

test('private auth/API responses have strict session cookies, CSRF, no-store, and no external R2 URL',()=>{
 assert.match(security,/__Host-da_session/);
 assert.match(security,/Secure; HttpOnly; SameSite=Strict/);
 assert.match(worker,/if\(!\['GET','HEAD'\]\.includes\(method\)\)requireMutation\(request,p\)/);
 assert.match(worker,/function requireSession\(/);
 assert.match(worker,/function visibleDocument\(/);
 assert.match(read('worker/http.js'),/Cache-Control':'no-store'/);
 assert.doesNotMatch(worker,/\\.list\(/);
 assert.doesNotMatch(worker,/env\.DOCUMENTS\.createSignedUrl/);
 assert.doesNotMatch(worker,/serveLocalTranslationModel|\/api\/local-translation\/models/);
});

test('Cloudflare PBKDF2 is within supported 100k iteration bound and frontend guides initialization',()=>{
 const security=read('worker/security.js');
 assert.match(security,/const ITERATIONS = 100000;/);
 assert.doesNotMatch(security,/const ITERATIONS = 150000;/);
 const ui=read('web/src/App.vue');
 assert.match(ui,/refreshInitStatus/);
 assert.match(ui,/\/api\/auth\/status/);
 assert.match(ui,/if\(!initialized\.value\)authMode\.value='bootstrap'/);
 const backend=read('worker/index.js');
 assert.match(backend,/path==='\/api\/auth\/status'/);
});

test('CI uses committed npm lockfile and avoids duplicate main pushes',()=>{
 const lock=JSON.parse(read('package-lock.json'));
 assert.equal(lock.name,'jp-document-assistant');
 assert.equal(lock.lockfileVersion,3);
 assert.ok(lock.packages['']);
 assert.match(ci,/npm ci --no-audit --no-fund/);
 assert.doesNotMatch(ci,/^  push:/m);
 assert.doesNotMatch(ci,/JPDA_LOCK_CHUNK|JDA_AUTH_DIAG/);
});

test('historical financial sync requires a visible reconciliation checkbox before enabling submit',()=>{
 const ui=read('web/src/App.vue');
 assert.match(ui,/ledgerAttempted\.value&&!ledgerMappingChangeConfirmed\.value/);
 assert.match(ui,/已尝试同步，同意核对旧记录并防止重复记账/);
 assert.match(ui,/confirm_mapping_change:ledgerAttempted.value&&ledgerMappingChangeConfirmed.value/);
 assert.match(ui,/current\?\.category==='card_spend'\?'交易日期'/);
});

test('store-based prefill and transaction clock are surfaced in the document UI',()=>{
 const app=read('web/src/App.vue');
 assert.match(app,/candidateDraft\.category=candidatePersonalTransfer\.value/);
 assert.match(app,/ledgerOptions\.value\.suggested\?\.category/);
 assert.match(app,/candidateDraft\.payment_source=ledgerOptions\.value\.suggested\?\.payment_source/);
 assert.match(app,/\['card_spend','shopping'\]\.includes\(current\.category\)/);
});

test('recycle empty-all has a second confirmation, bounded server batches and no active-document deletion',()=>{
 const ui=read('web/src/App.vue'),server=read('worker/index.js');
 assert.match(ui,/<template v-else-if="sheet==='emptyRecycleConfirm'">/);
 assert.match(ui,/确认全部清空/);
 assert.match(ui,/recycleEmptyProgress/);
 assert.match(ui,/await send\('\/api\/recycle\/empty'/);
 assert.match(server,/if\(data\.confirm!=='DELETE_FOREVER'\)/);
 assert.match(server,/d\.lifecycle='active'/);
 assert.match(server,/processed_documents,processed_attachments,failed,remaining,has_more:remaining>0/);
});

test('Today becomes Pending without changing which documents qualify for its list',()=>{
 const app=read('web/src/App.vue'),server=read('worker/index.js');
 assert.match(app,/\{id:'today',name:'待办'\}/);
 assert.match(app,/>待办概览<\/p>/);
 assert.match(server,/if\(method==='GET'&&path==='\/api\/today'\)/);
 assert.match(server,/d\.lifecycle='active' AND d\.archived_at IS NULL/);
 assert.match(server,/AND \(d\.analysis_status='needs_review' OR EXISTS\(SELECT 1 FROM document_fields f WHERE f\.document_id=d\.id AND f\.field_key='due_date'\)\)/);
});
test('HomeFlow private/family task switch is always available and sharing private sources requires consent',()=>{
 const app=read('web/src/App.vue'),bridge=read('worker/bridge.js');
 assert.match(app,/taskVisibility:\{title:'同步到 HomeFlow',items:\[\{value:'private',label:'私人任务'\},\{value:'household',label:'家庭共享任务'\}\]\}/);
 assert.doesNotMatch(app,/if\(field==='taskVisibility'&&current\.value\?\.visibility!=='shared'\)/);
 assert.match(app,/current\?\.visibility==='private'&&candidateDraft\.visibility==='household'/);
 assert.match(app,/v-model="candidateDraft\.task_share_confirmed"/);
 assert.match(app,/!candidateDraft\.task_share_confirmed/);
 assert.match(bridge,/body\.visibility==='household'&&body\.task_share_confirmed!==true/);
 assert.match(bridge,/TASK_SHARE_CONFIRM_REQUIRED/);
 assert.match(bridge,/visibility:body\.visibility/);
});


test('production identity and approval safeguards stay enabled and legacy UI is hidden',()=>{
 const ui=read('web/src/App.vue');
 const sso=read('worker/homeflow-sso.js');
 const task=read('worker/document-task-source.js');
 const study=read('worker/document-study-source.js');
 assert.match(worker,/HOMEFLOW_LOGIN_REQUIRED/);
 assert.match(worker,/auth_source==='legacy'/);
 assert.match(ui,/v-if="!homeflowSsoAvailable \|\| initialized===false" class="auth-panel"/);
 assert.match(task,/DOCUMENT_TASK_EXECUTION_ENABLED==='true'/);
 assert.match(study,/STUDY_DOCUMENT_EXECUTION_SERVICE\?\.fetch/);
 assert.match(sso,/verifyHomeFlowSession/);
 assert.match(worker,/runDocumentAiScheduled\(controller,env,ctx\)/);
 assert.match(read('worker/ai-scheduled.js'),/DELETE FROM homeflow_oauth_pending/);
});
