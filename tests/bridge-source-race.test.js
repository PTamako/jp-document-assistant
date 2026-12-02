import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import fs from 'node:fs';
import {commitCandidate} from '../worker/bridge.js';

const doc='a'.repeat(32),candidate='b'.repeat(32),user='c'.repeat(32);
const stamp='2026-11-20T00:00:00.000Z';
function fixture(personal,phase,change){
  const sql=new DatabaseSync(':memory:');
  const migrations=new URL('../migrations/',import.meta.url);
  for(const file of fs.readdirSync(migrations).filter(x=>x.endsWith('.sql')).sort())
    sql.exec(fs.readFileSync(new URL(file,migrations),'utf8'));
  sql.prepare('INSERT INTO households(id,created_at,updated_at) VALUES(?,?,?)')
    .run('family',stamp,stamp);
  sql.prepare('INSERT INTO users(id,household_id,email_norm,role,created_at,updated_at) VALUES(?,?,?,?,?,?)')
    .run(user,'family','source@example.test',personal?'member':'owner',stamp,stamp);
  sql.prepare('INSERT INTO documents(id,owner_id,household_id,created_at,updated_at) VALUES(?,?,?,?,?)')
    .run(doc,user,'family',stamp,stamp);
  const merchant=personal?'SBI証券 投信積立サービス':'テスト店';
  const payload=JSON.stringify({kind:personal?'transfer':'expense',amount_jpy:1000,merchant});
  sql.prepare('INSERT INTO action_candidates(id,document_id,candidate_kind,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)')
    .run(candidate,doc,'finance',payload,stamp,stamp);
  sql.prepare('INSERT INTO document_fields(id,document_id,field_key,normalized_value,review_state,updated_at) VALUES(?,?,?,?,?,?)')
    .run('amount',doc,'amount_jpy','1000','confirmed',stamp);
  let changed=false,calls=0;
  const db={prepare(statement){return {bind(...args){return {
    async first(){return sql.prepare(statement).get(...args)||null;},
    async all(){return {results:sql.prepare(statement).all(...args)};},
    async run(){
      const matches=phase==='insert'?statement.startsWith('INSERT OR IGNORE INTO integration_links'):
        statement.startsWith("UPDATE integration_links SET state='sending'");
      if(change&&!changed&&matches){changed=true;change(sql);}
      return {meta:{changes:sql.prepare(statement).run(...args).changes}};
    }
  }}}}};
  const principal={user_id:user,role:personal?'member':'owner',auth_source:'homeflow',
    homeflow_user_id:'member-homeflow',homeflow_household_id:'family'};
  const service={async fetch(){calls++;return Response.json(personal?{
    ok:true,applied:true,source_candidate_id:candidate,owner_user_id:principal.homeflow_user_id,
    household_id:'family',remote_id:'personal-sbi:'+candidate,state:'active'
  }:{ok:true,remote_id:'ledger-entry'});}};
  return {sql,principal,changed:()=>changed,calls:()=>calls,env:{DB:db,
    BRIDGE_USER_MAP:JSON.stringify({[user]:{kakebo:'ledger-owner'}}),
    HOMEFLOW_SSO_ENABLED:'true',DOCUMENT_FINANCE_TARGET_SECRET:'ab'.repeat(32),
    KAKEBO_BRIDGE_SECRET:'ab'.repeat(32),KAKEBO_BRIDGE_SERVICE:service,
    KAKEIBO_DOCUMENT_FINANCE_SERVICE:service}};
}
function request(){return new Request('https://app.example.test/api/candidates/'+candidate+'/commit',{
  method:'POST',headers:{'content-type':'application/json','Idempotency-Key':'one-stable-key'},
  body:JSON.stringify({confirm:'CONFIRM_ACCOUNTING',payment_confirmed:true,
    date:'2026-11-20',transfer_date:'2026-11-20',category:'日用品',payment_source:'現金',note:''})
});}
const changes={
  'reviewed source version':sql=>sql.prepare('UPDATE documents SET version=version+1 WHERE id=?').run(doc),
  'trashed source':sql=>sql.prepare("UPDATE documents SET lifecycle='trashed',trashed_at=? WHERE id=?").run(stamp,doc),
  'candidate payload':sql=>sql.prepare("UPDATE action_candidates SET payload_json=json_set(payload_json,'$.merchant','変更済み') WHERE id=?").run(candidate)
};
for(const personal of [false,true]){
  for(const phase of ['insert','claim']){
    for(const [label,change] of Object.entries(changes)){
      test((personal?'personal SBI':'owner finance')+' rechecks '+label+' at '+phase,async()=>{
        const f=fixture(personal,phase,change);
        try{
          const response=await commitCandidate(request(),f.env,f.principal,candidate);
          assert.equal(response.status,409);
          assert.equal((await response.json()).code,'SOURCE_CHANGED');
          assert.equal(f.changed(),true);
          assert.equal(f.calls(),0);
          assert.equal(f.sql.prepare('SELECT COALESCE(SUM(attempt_count),0) n FROM integration_links').get().n,0);
        }finally{f.sql.close();}
      });
    }
  }
  test((personal?'personal SBI':'owner finance')+' still sends once and reuses its durable receipt',async()=>{
    const f=fixture(personal);
    try{
      assert.equal((await commitCandidate(request(),f.env,f.principal,candidate)).status,200);
      const repeated=await commitCandidate(request(),f.env,f.principal,candidate);
      assert.equal((await repeated.json()).already_synced,true);
      assert.equal(f.calls(),1);
      assert.equal(f.sql.prepare('SELECT attempt_count FROM integration_links').get().attempt_count,1);
    }finally{f.sql.close();}
  });
}
