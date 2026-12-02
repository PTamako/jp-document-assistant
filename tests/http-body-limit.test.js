import test from 'node:test';
import assert from 'node:assert/strict';
import {readJson,readText,readFormData} from '../worker/http.js';

test('JSON body limit counts UTF-8 bytes',async()=>{
  const body=JSON.stringify({text:'日本語'});
  await assert.rejects(readJson(new Request('https://example.test',{method:'POST',body}),body.length),{status:413,code:'BODY_TOO_LARGE'});
  assert.deepEqual(await readJson(new Request('https://example.test',{method:'POST',body}),new TextEncoder().encode(body).length),{text:'日本語'});
});
test('oversized streaming body is cancelled without content-length',async()=>{
  let cancelled=false;
  const body=new ReadableStream({pull(c){c.enqueue(new Uint8Array(16));},cancel(){cancelled=true;}});
  await assert.rejects(readJson(new Request('https://example.test',{method:'POST',body,duplex:'half'}),8),{status:413,code:'BODY_TOO_LARGE'});
  assert.equal(cancelled,true);
});
test('malformed JSON still returns 400',async()=>{
  await assert.rejects(readJson(new Request('https://example.test',{method:'POST',body:'{'})),{status:400,code:'INVALID_JSON'});
});

test('UTF-8 characters split between chunks retain the original signed text',async()=>{
  const text='{"text":"日本語😀"}',bytes=new TextEncoder().encode(text);
  let offset=0;
  const body=new ReadableStream({pull(controller){
    if(offset===bytes.length)return controller.close();
    controller.enqueue(bytes.slice(offset,++offset));
  }});
  const request=new Request('https://example.test',{method:'POST',body,duplex:'half'});
  assert.equal(await readText(request,bytes.length),text);
});

test('multipart limit counts unused fields and cancels even with a forged length',async()=>{
  let cancelled=false;
  const body=new ReadableStream({pull(controller){controller.enqueue(new Uint8Array(128));},cancel(){cancelled=true;}});
  const request=new Request('https://example.test',{method:'POST',body,duplex:'half',headers:{
    'Content-Type':'multipart/form-data; boundary=example','Content-Length':'1'
  }});
  await assert.rejects(readFormData(request,64),{status:413,code:'BODY_TOO_LARGE'});
  assert.equal(cancelled,true);
  assert.equal(body.locked,false);
});

test('bounded multipart preserves file bytes and Japanese metadata at its exact limit',async()=>{
  const form=new FormData();
  form.append('title','日本語の通知');
  form.append('file',new Blob([new Uint8Array([0,128,255,1])],{type:'application/pdf'}),'test.pdf');
  const serialized=new Request('https://example.test',{method:'POST',body:form});
  const bytes=await serialized.arrayBuffer();
  const request=()=>new Request('https://example.test',{method:'POST',body:bytes,headers:{'Content-Type':serialized.headers.get('Content-Type')}});
  const result=await readFormData(request(),bytes.byteLength);
  assert.equal(result.get('title'),'日本語の通知');
  assert.deepEqual(new Uint8Array(await result.get('file').arrayBuffer()),new Uint8Array([0,128,255,1]));
  await assert.rejects(readFormData(request(),bytes.byteLength-1),{status:413,code:'BODY_TOO_LARGE'});
});

test('malformed bounded multipart reports a client error',async()=>{
  await assert.rejects(readFormData(new Request('https://example.test',{
    method:'POST',body:'not a multipart body',headers:{'Content-Type':'multipart/form-data; boundary=x'}
  })),{status:400,code:'INVALID_FORM_DATA'});
});
