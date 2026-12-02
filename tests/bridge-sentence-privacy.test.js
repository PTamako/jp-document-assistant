import test from 'node:test';
import assert from 'node:assert/strict';
import {validatedPayload} from '../worker/bridge.js';

const item={candidate_kind:'sentence',payload_json:JSON.stringify({
  translation_zh:'请在窗口确认。'
})};
const payload=text=>validatedPayload('zhixue',item,new Map(),{
  privacy_confirmed:true,redacted_sentence:text
});

test('sentence sync rejects identifiers and contact details despite privacy confirmation',()=>{
  for(const text of ['受付番号は123456です。','受付番号は１２３４５６です。',
    '受付番号は12３４56です。','メールはme@example.testです。','〒123-4567です。']) {
    assert.throws(()=>payload(text),{code:'PII_WARNING',status:409},text);
  }
});

test('sentence sync rejects real line breaks before leaving the document app',()=>{
  for(const separator of ['\n','\r','\r\n']) {
    assert.throws(()=>payload('住所はこちらです。'+separator+'次の行です。'),
      {code:'PII_WARNING',status:409});
  }
});

test('sentence sync accepts a redacted Japanese sentence with an ordinary year',()=>{
  assert.deepEqual(payload('2026年の手続きを窓口で確認してください。'),{
    operation:'sentence',language:'ja',
    sentence:'2026年の手続きを窓口で確認してください。',
    meaning_zh:'请在窗口确认。',privacy_confirmed:true,skip_existing:true
  });
});
