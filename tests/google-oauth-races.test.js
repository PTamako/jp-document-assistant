import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {handleBrowserGoogle,oauthCallback} from '../worker/google-browser-oauth.js';
import {handleGoogleGmail} from '../worker/google-oauth.js';
import {completeHomeFlowSso,homeflowSsoProgress} from '../worker/homeflow-sso.js';

const origin='https://documents.example.test';
const user='a'.repeat(32),member='b'.repeat(32);
const secret='c'.repeat(64);
const email='oauth-test@example.invalid';
const scope=service=>'https://www.googleapis.com/auth/'+(service==='gmail'?'gmail.readonly':'drive.readonly');
const b64=bytes=>Buffer.from(bytes).toString('base64');
const pending=()=>{
 let resolve;
 const promise=new Promise(r=>{resolve=r;});
 return {promise,resolve};
};
function fixture(t){
 const sql=new DatabaseSync(':memory:');
 const migrations=new URL('../migrations/',import.meta.url);
 for(const name of readdirSync(migrations).filter(name=>name.endsWith('.sql')).sort())
   sql.exec(readFileSync(new URL(name,migrations),'utf8'));
 const time=new Date().toISOString();
 sql.prepare('INSERT INTO households(id,name,created_at,updated_at) VALUES(?,?,?,?)')
   .run('home','test household',time,time);
 for(const [id,role] of [[user,'owner'],[member,'member']])
   sql.prepare('INSERT INTO users(id,household_id,email_norm,display_name,role,created_at,updated_at) VALUES(?,?,?,?,?,?,?)')
     .run(id,'home',id+'@example.invalid','Test User',role,time,time);
 const DB={
   prepare(query){return {bind(...args){
     const runSync=()=>({meta:{changes:sql.prepare(query).run(...args).changes}});
     return {
       first:async()=>sql.prepare(query).get(...args)||null,
       all:async()=>({results:sql.prepare(query).all(...args)}),
       run:async()=>runSync(),runSync
     };
   }};},
   async batch(statements){
     sql.exec('BEGIN');
     try{const out=statements.map(s=>s.runSync());sql.exec('COMMIT');return out;}
     catch(error){sql.exec('ROLLBACK');throw error;}
   }
 };
 const env={DB,GOOGLE_OAUTH_CLIENT_ID:'test.apps.googleusercontent.com',
   GOOGLE_OAUTH_CLIENT_SECRET:'test-only-secret',GOOGLE_TOKEN_ENCRYPTION_KEY:secret};
 t.after(()=>sql.close());
 return {env,sql};
}
const jsonRequest=(path,body)=>new Request(origin+path,{method:'POST',
 headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify(body)});
async function browser(env,path,body,uid=user){
 const request=body===undefined?new Request(origin+path):jsonRequest(path,body);
 return handleBrowserGoogle(request,env,{user_id:uid},new URL(request.url));
}
async function start(env,service='gmail'){
 return (await browser(env,'/api/google/oauth/start',{service})).json();
}
function callback(env,flow){
 const url=new URL(origin+'/api/google/oauth/callback');
 url.searchParams.set('state',flow.flow);url.searchParams.set('code','valid-test-authorization-code');
 return oauthCallback(new Request(url),env,url);
}
function legacy(env,path,body={}){
 const request=jsonRequest(path,body);
 return handleGoogleGmail(request,env,{user_id:user},path,new URL(request.url));
}
function pauseToken(env,service='gmail'){
 const arrived=pending(),release=pending(),calls=[];
 env.GOOGLE_OAUTH_FETCH=async(url,options)=>{
   calls.push(url);
   if(url==='https://oauth2.googleapis.com/token'){
     arrived.resolve(new URLSearchParams(options.body));
     return release.promise;
   }
   if(url.endsWith('/profile'))return Response.json({emailAddress:email});
   if(url.includes('/drive/v3/about'))return Response.json({user:{emailAddress:email}});
   if(url==='https://oauth2.googleapis.com/revoke')return new Response('',{status:200});
   throw Error('Unexpected Google request: '+url);
 };
 return {arrived:arrived.promise,calls,
   succeed(){release.resolve(Response.json({access_token:'test-only-access',
     refresh_token:'test-only-refresh-token',scope:scope(service)}));},
   invalid(){release.resolve(Response.json({error:'invalid_grant'},{status:400}));}};
}
async function seedGrant(env,sql,service,refresh='seed-refresh',uid=user){
 const iv=crypto.getRandomValues(new Uint8Array(12));
 const key=await crypto.subtle.importKey('raw',Buffer.from(secret,'hex'),{name:'AES-GCM'},false,['encrypt']);
 const encrypted=await crypto.subtle.encrypt({name:'AES-GCM',iv,
   additionalData:new TextEncoder().encode('jpda-google-'+service+':'+uid)},key,
   new TextEncoder().encode(refresh));
 const time=new Date().toISOString();
 sql.prepare(`INSERT INTO google_oauth_grants
   (user_id,service,google_email,scope,refresh_cipher,refresh_iv,status,created_at,updated_at)
   VALUES(?,?,?,?,?,?,'connected',?,?) ON CONFLICT(user_id,service) DO UPDATE SET
   refresh_cipher=excluded.refresh_cipher,refresh_iv=excluded.refresh_iv,status='connected'`)
   .run(uid,service,email,scope(service),b64(encrypted),b64(iv),time,time);
 return sql.prepare('SELECT * FROM google_oauth_grants WHERE user_id=? AND service=?').get(uid,service);
}

test('disconnect during browser code exchange cannot resurrect a Google grant',async t=>{
 const {env,sql}=fixture(t),flow=await start(env),network=pauseToken(env);
 const response=callback(env,flow);
 await network.arrived;
 const disconnected=await browser(env,'/api/google/oauth/disconnect',{service:'gmail'});
 assert.equal((await disconnected.json()).connected,false);
 network.succeed();
 const html=await (await response).text();
 assert.match(html,/Google 授权未完成/);
 assert.match(html,/取消或过期/);
 assert.equal(sql.prepare('SELECT COUNT(*) n FROM google_oauth_grants').get().n,0);
 assert.equal(sql.prepare('SELECT COUNT(*) n FROM google_oauth_pending').get().n,0);
 assert.doesNotMatch(html,/test-only-access|test-only-refresh|oauth-test/);
});

test('a superseded browser callback cannot overwrite the newer authorization flow',async t=>{
 const {env,sql}=fixture(t),oldFlow=await start(env),network=pauseToken(env);
 const response=callback(env,oldFlow);await network.arrived;
 const newer=await start(env);
 network.succeed();
 assert.match(await (await response).text(),/Google 授权未完成/);
 assert.equal(sql.prepare('SELECT COUNT(*) n FROM google_oauth_grants').get().n,0);
 assert.equal(sql.prepare('SELECT status FROM google_oauth_pending').get().status,'pending');
 env.GOOGLE_OAUTH_FETCH=async url=>url.endsWith('/token')
   ?Response.json({access_token:'new-access',refresh_token:'new-refresh-token',scope:scope('gmail')})
   :Response.json({emailAddress:email});
 assert.match(await (await callback(env,newer)).text(),/Google 授权成功/);
 assert.equal(sql.prepare('SELECT status FROM google_oauth_grants').get().status,'connected');
 assert.equal(sql.prepare('SELECT status FROM google_oauth_pending').get().status,'done');
});

test('Google callback cannot save credentials for a user disabled during exchange',async t=>{
 const {env,sql}=fixture(t),flow=await start(env),network=pauseToken(env);
 const response=callback(env,flow);await network.arrived;
 sql.prepare("UPDATE users SET status='disabled' WHERE id=?").run(user);
 network.succeed();
 assert.match(await (await response).text(),/Google 授权未完成/);
 assert.equal(sql.prepare('SELECT COUNT(*) n FROM google_oauth_grants').get().n,0);
});

test('disconnect cancels an in-flight legacy Gmail popup exchange too',async t=>{
 const {env,sql}=fixture(t),network=pauseToken(env);
 const connect=legacy(env,'/api/google/gmail/connect',{code:'valid-authorization-code'});
 const rejection=assert.rejects(connect,{code:'GOOGLE_AUTHORIZATION_CANCELLED',status:409});
 await network.arrived;
 const response=await legacy(env,'/api/google/gmail/disconnect');
 assert.equal((await response.json()).connected,false);
 network.succeed();await rejection;
 assert.equal(sql.prepare('SELECT COUNT(*) n FROM google_oauth_grants').get().n,0);
 assert.equal(sql.prepare('SELECT COUNT(*) n FROM google_oauth_pending').get().n,0);
});

test('legacy Gmail disconnect preserves Drive and clears pending Gmail authorization',async t=>{
 const {env,sql}=fixture(t);
 await seedGrant(env,sql,'gmail');await seedGrant(env,sql,'drive');await start(env);
 let networkCalls=0;
 env.GOOGLE_OAUTH_FETCH=async()=>{networkCalls++;throw Error('must not revoke another service');};
 const response=await legacy(env,'/api/google/gmail/disconnect');
 const body=await response.json();
 assert.equal(body.remote_revocation_skipped_to_protect_other_service,true);
 assert.equal(networkCalls,0);
 assert.deepEqual(sql.prepare('SELECT service FROM google_oauth_grants').all().map(x=>x.service),['drive']);
 assert.equal(sql.prepare('SELECT COUNT(*) n FROM google_oauth_pending').get().n,0);
});

test('disconnect does not revoke another local user connected to the same Google account',async t=>{
 const {env,sql}=fixture(t);
 await seedGrant(env,sql,'gmail');await seedGrant(env,sql,'gmail','member-refresh',member);
 let networkCalls=0;
 env.GOOGLE_OAUTH_FETCH=async()=>{networkCalls++;throw Error('must not revoke another user');};
 const response=await browser(env,'/api/google/oauth/disconnect',{service:'gmail'});
 assert.equal((await response.json()).remote_revocation_skipped_to_protect_other_service,true);
 assert.equal(networkCalls,0);
 assert.equal(sql.prepare('SELECT user_id FROM google_oauth_grants').get().user_id,member);
});

for(const mode of ['browser','legacy']){
 test(mode+' Google disconnect deletes local credentials even when the encryption key is missing',async t=>{
   const {env,sql}=fixture(t);
   await seedGrant(env,sql,'gmail');await start(env);
   delete env.GOOGLE_TOKEN_ENCRYPTION_KEY;
   env.GOOGLE_OAUTH_FETCH=async()=>{throw Error('undecryptable grant must not reach Google');};
   const response=mode==='browser'
     ?await browser(env,'/api/google/oauth/disconnect',{service:'gmail'})
     :await legacy(env,'/api/google/gmail/disconnect');
   assert.equal(response.status,200);
   assert.equal((await response.json()).connected,false);
   assert.equal(sql.prepare('SELECT COUNT(*) n FROM google_oauth_grants').get().n,0);
   assert.equal(sql.prepare('SELECT COUNT(*) n FROM google_oauth_pending').get().n,0);
 });
}

for(const service of ['gmail','drive']){
 test('late '+service+' refresh failure cannot invalidate reconnected credentials',async t=>{
   const {env,sql}=fixture(t);
   await seedGrant(env,sql,service,'old-refresh');
   const network=pauseToken(env,service);
   const request=service==='gmail'
     ?handleGoogleGmail(new Request(origin+'/api/google/gmail/messages'),env,{user_id:user},
       '/api/google/gmail/messages',new URL(origin+'/api/google/gmail/messages'))
     :browser(env,'/api/google/drive/files');
   const rejection=assert.rejects(request,{code:service==='gmail'?'GOOGLE_REAUTH_REQUIRED':'GOOGLE_INVALID_GRANT'});
   const tokenBody=await network.arrived;
   assert.equal(tokenBody.get('refresh_token'),'old-refresh');
   const replacement=await seedGrant(env,sql,service,'new-refresh');
   network.invalid();await rejection;
   const grant=sql.prepare('SELECT * FROM google_oauth_grants WHERE user_id=? AND service=?').get(user,service);
   assert.equal(grant.status,'connected');
   assert.equal(grant.refresh_cipher,replacement.refresh_cipher);
 });
 test(service+' invalid grant still marks the matching current credential for reauthorization',async t=>{
   const {env,sql}=fixture(t);await seedGrant(env,sql,service);
   const network=pauseToken(env,service);
   const request=service==='gmail'
     ?handleGoogleGmail(new Request(origin+'/api/google/gmail/messages'),env,{user_id:user},
       '/api/google/gmail/messages',new URL(origin+'/api/google/gmail/messages'))
     :browser(env,'/api/google/drive/files');
   const rejection=assert.rejects(request);
   await network.arrived;network.invalid();await rejection;
   assert.equal(sql.prepare('SELECT status FROM google_oauth_grants').get().status,'reauth_required');
 });
}

for(const [path,handler] of [['progress',homeflowSsoProgress],['complete',completeHomeFlowSso]]){
 test('public HomeFlow SSO '+path+' cancels oversized streams before reading all bytes',async()=>{
   let cancelled=false,pulls=0,dbReads=0;
   const env={HOMEFLOW_SSO_ENABLED:'true',HOMEFLOW_SSO_ENCRYPTION_KEY:secret,
     SESSION_HMAC_KEY:'s'.repeat(48),HOMEFLOW_OAUTH_ORIGIN:'https://homeflow.example.test',
     DA_PUBLIC_ORIGIN:origin,HOMEFLOW_BRIDGE_SERVICE:{fetch(){throw Error('unexpected HomeFlow call');}},
     DB:{prepare(){dbReads++;throw Error('oversized body must not query D1');}}};
   const body=new ReadableStream({pull(controller){pulls++;controller.enqueue(new Uint8Array(1024));},
     cancel(){cancelled=true;}});
   const url=origin+'/api/homeflow-sso/'+path;
   const response=await handler(new Request(url,{method:'POST',duplex:'half',body,
     headers:{Origin:origin,'Content-Type':'application/json'}}),env,new URL(url));
   assert.equal(response.status,403);assert.equal((await response.json()).code,'SSO_INVALID_PROOF');
   assert.equal(cancelled,true);assert.ok(pulls<=4);assert.equal(dbReads,0);
 });
}
