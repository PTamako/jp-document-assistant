import test from 'node:test';
import assert from 'node:assert/strict';
import {documentExecutionRoute} from '../worker/document-execution.js';
import {documentTaskSourceRoute} from '../worker/document-task-source.js';
import {documentStudySourceRoute} from '../worker/document-study-source.js';
import {ledgerPickerOptions,homeflowMemberOptions} from '../worker/bridge.js';

const secret='ab'.repeat(32);
const noCall=()=>assert.fail('An invalid request must not access database or target services');
const env={APP_ENV:'production',DOCUMENT_EXECUTION_ENABLED:'true',
  DOCUMENT_TASK_EXECUTION_ENABLED:'true',DOCUMENT_STUDY_EXECUTION_ENABLED:'true',
  HOMEFLOW_DOCUMENT_EXECUTION_SECRET:secret,HOMEFLOW_STUDY_EXECUTION_SECRET:secret,
  DOCUMENT_APPROVAL_VERIFICATION_SECRET:secret,DOCUMENT_FINANCE_TARGET_SECRET:secret,
  DOCUMENT_STUDY_TARGET_SECRET:secret,STUDY_DOCUMENT_SOURCE_SECRET:secret,
  DOCUMENT_INTENT_ENCRYPTION_KEY:secret,DB:{prepare:noCall},
  HOMEFLOW_BRIDGE_SERVICE:{fetch:noCall},KAKEIBO_DOCUMENT_FINANCE_SERVICE:{fetch:noCall},
  STUDY_DOCUMENT_EXECUTION_SERVICE:{fetch:noCall}};

for(const [name,route,mode,limit] of [
  ['finance',documentExecutionRoute,'execute',6400],
  ['task',documentTaskSourceRoute,'prepare',8400],
  ['study',documentStudySourceRoute,'execute',10000]
]) {
  test(name+' execution rejects and cancels an oversized unsigned stream before any side effect',async()=>{
    let cancelled=false,reads=0;
    const body=new ReadableStream({
      pull(controller){reads++;controller.enqueue(new Uint8Array(limit+1));},
      cancel(){cancelled=true;}
    });
    const req=new Request('https://app.example.test/internal',{method:'POST',duplex:'half',
      headers:{'content-type':'application/json','x-approval-client':'homeflow',
        'x-approval-timestamp':String(Date.now()),'x-approval-signature':secret},body});
    const res=await route(req,env,mode);
    assert.equal(res.status,403);
    assert.equal((await res.json()).applied,false);
    assert.equal(cancelled,true);
    assert.ok(reads<=2,'No more than the bounded chunk and one prefetched chunk are read');
  });
}

test('ledger bridge disables redirects and rejects an oversized catalogue response',async()=>{
  let cancelled=false;
  const result=await ledgerPickerOptions({
    BRIDGE_USER_MAP:JSON.stringify({owner:{kakebo:'ledger-owner'}}),
    KAKEBO_BRIDGE_SECRET:secret,
    KAKEBO_BRIDGE_SERVICE:{async fetch(request){
      assert.equal(request.redirect,'manual');
      return new Response(new ReadableStream({
        pull(c){c.enqueue(new Uint8Array(130001));},
        cancel(){cancelled=true;}
      }),{headers:{'content-type':'application/json'}});
    }}
  },'owner','expense');
  assert.ok(result.error);
  assert.equal(result.data,undefined);
  assert.equal(cancelled,true);
});

test('HomeFlow member lookup refuses redirects without exposing target data',async()=>{
  const result=await homeflowMemberOptions({
    BRIDGE_USER_MAP:JSON.stringify({owner:{homeflow:'owner-account'}}),
    HOMEFLOW_BRIDGE_SECRET:secret,
    HOMEFLOW_BRIDGE_SERVICE:{async fetch(request){
      assert.equal(request.redirect,'manual');
      return new Response(null,{status:302,headers:{location:'https://other.example/private'}});
    }}
  },'owner','a'.repeat(32));
  assert.ok(result.error);
  assert.equal(result.members,undefined);
  assert.equal(JSON.stringify(result).includes('other.example'),false);
});
