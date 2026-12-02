import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {documentTaskSourceRoute} from '../worker/document-task-source.js';
import {documentStudySourceRoute} from '../worker/document-study-source.js';
const config=readFileSync(new URL('../wrangler.jsonc',import.meta.url),'utf8');
const flag=(key,value)=>new RegExp('"'+key+'"\\s*:\\s*"'+value+'"').test(config);
test('production keeps legacy personal approval execution closed without disabling financial approval or SSO',()=>{
  for(const key of ['DOCUMENT_STUDY_EXECUTION_ENABLED','DOCUMENT_TASK_EXECUTION_ENABLED']) assert.ok(flag(key,'false'),key);
  for(const key of ['DOCUMENT_EXECUTION_ENABLED','DOCUMENT_APPROVAL_SUBMISSION_ENABLED','HOMEFLOW_SSO_ENABLED']) assert.ok(flag(key,'true'),key);
});
test('retired task and study executors reject before any database access',async()=>{
  let calls=0;
  const env={APP_ENV:'production',DOCUMENT_TASK_EXECUTION_ENABLED:'false',DOCUMENT_STUDY_EXECUTION_ENABLED:'false',DB:{prepare(){calls++;throw Error('unexpected database access')}}};
  for(const [route,mode] of [[documentTaskSourceRoute,'prepare'],[documentStudySourceRoute,'execute']]){
    const response=await route(new Request('https://internal.invalid/api/internal/retired',{method:'POST',body:'{}'}),env,mode);
    assert.equal(response.status,503);
    assert.equal((await response.json()).applied,false);
  }
  assert.equal(calls,0);
});
