import test from 'node:test';
import assert from 'node:assert/strict';
import {readJson} from '../worker/http.js';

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
