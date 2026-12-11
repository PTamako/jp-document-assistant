import test from 'node:test';
import assert from 'node:assert/strict';
import {classifyText,parseJapaneseText} from '../worker/analysis.js';
import {validatedPayload} from '../worker/bridge.js';

const raw=[
 '2026年12月11日',
 '東京都⽔道局⽔道事業会計',
 'ご使⽤⽔量等のお知らせ',
 '使⽤⽉分 8年11⽉ ～ 8年12⽉分',
 '使⽤量 18㎥',
 '使⽤期間 10⽉10⽇ ～ 12⽉9⽇',
 '合計今回料金 4,241円',
 '口座割引予定額 110円',
 '口座振替予定日 12⽉24⽇',
 '口座振替予定額 4,131円'
].join('\n');

const value=(parsed,key)=>parsed.fields.find(x=>x.field_key===key)?.normalized_value;

test('Tokyo water bureau PDF radical glyphs classify as utility and extract scheduled debit separately',()=>{
 assert.equal(classifyText(raw),'utility');
 const parsed=parseJapaneseText(raw);
 assert.equal(parsed.category,'utility');
 assert.equal(value(parsed,'amount_jpy'),'4131');
 assert.equal(value(parsed,'bill_amount_jpy'),'4241');
 assert.equal(value(parsed,'account_discount_jpy'),'110');
 assert.equal(value(parsed,'usage_m3'),'18');
 assert.equal(value(parsed,'scheduled_debit_date'),'2026-12-24');
 assert.equal(value(parsed,'billing_month'),'2026-11');
 assert.equal(value(parsed,'billing_month_end'),'2026-12');
 assert.equal(value(parsed,'meter_period_start'),'2026-10-10');
 assert.equal(value(parsed,'meter_period_end'),'2026-12-09');
 assert.equal(value(parsed,'due_date'),undefined);
 assert.equal(parsed.fields.filter(x=>x.field_key==='amount_jpy').length,1);
 assert.ok(parsed.fields.every(x=>x.review_state==='unreviewed'));
 assert.match(parsed.summary_zh,/上下水道账单/);
 assert.match(parsed.explanation_zh,/4,241 日元/);
 assert.match(parsed.explanation_zh,/110 日元/);
 assert.match(parsed.explanation_zh,/4,131 日元/);
 assert.match(parsed.explanation_zh,/2026-11 ～ 2026-12/);
 assert.match(parsed.explanation_zh,/2026-10-10 ～ 2026-12-09/);
 assert.match(parsed.explanation_zh,/尚未证明已经扣款/);
});

test('water bill amount can be reviewed into a variable-bill draft without marking it paid',()=>{
 const parsed=parseJapaneseText(raw);
 const item={payload_json:JSON.stringify({kind:'expense',amount_jpy:Number(value(parsed,'amount_jpy')),merchant:'水道料金'})};
 const approved=new Map([['amount_jpy',value(parsed,'amount_jpy')],['meter_period_start',value(parsed,'meter_period_start')],['meter_period_end',value(parsed,'meter_period_end')]]);
 const planId='11111111-1111-4111-8111-111111111111';
 const payload=validatedPayload('kakebo',item,approved,{
  date:'2026-12-24',variable_bill_plan_id:planId,
  variable_bill_period:'2026-11',payment_confirmed:false
 });
 assert.equal(payload.operation,'variable_bill_draft');
 assert.equal(payload.amount,4131);
 assert.equal(payload.merchant,'水道料金');
 assert.equal(payload.billDate,null);
 assert.equal(payload.expenseDate,'2026-12-24');
 assert.equal(payload.serviceStart,'2026-10-10');
 assert.equal(payload.serviceEnd,'2026-12-09');
 assert.equal(payload.planId,planId);
});
