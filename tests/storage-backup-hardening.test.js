import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {attachPage,ensureStoredOriginal} from '../worker/upload.js';
import {restoreUpload,backupOriginal} from '../worker/restore.js';
import {attachmentDelete} from '../worker/lifecycle.js';
import {exportBackup,previewImport,confirmImport} from '../worker/backup.js';
import {createZip,readZip,MAX_ZIP_ARCHIVE_BYTES} from '../web/src/zip.js';
import {decryptZip,encryptZip,exportBatch} from '../web/src/backup-client.js';

const owner={user_id:'owner',household_id:'household'};
const docId='d'.repeat(32),now='2026-12-02T00:00:00.000Z';
const image=new Uint8Array([255,216,255,224,12,34,56,78]);
const hash=createHash('sha256').update(image).digest('hex');

function fixture(t){
  const sql=new DatabaseSync(':memory:');t.after(()=>sql.close());
  const migrations=new URL('../migrations/',import.meta.url);
  for(const path of readdirSync(migrations).filter(p=>p.endsWith('.sql')).sort())
    sql.exec(readFileSync(new URL(path,migrations),'utf8'));
  sql.prepare('INSERT INTO households(id,name,created_at,updated_at) VALUES(?,?,?,?)').run('household','Test',now,now);
  for(const id of ['owner','member'])
    sql.prepare('INSERT INTO users(id,household_id,email_norm,role,created_at,updated_at) VALUES(?,?,?,?,?,?)')
      .run(id,'household',`${id}@example.invalid`,id,now,now);
  sql.prepare('INSERT INTO documents(id,owner_id,household_id,title,created_at,updated_at) VALUES(?,?,?,?,?,?)')
    .run(docId,owner.user_id,owner.household_id,'Test',now,now);
  const db={
    prepare(statement){return {bind(...params){return {
      first:async()=>sql.prepare(statement).get(...params)||null,
      all:async()=>({results:sql.prepare(statement).all(...params)}),
      run:async()=>({meta:{changes:sql.prepare(statement).run(...params).changes}}),
      sync:()=>({meta:{changes:sql.prepare(statement).run(...params).changes}})
    };}};},
    async batch(statements){
      db.beforeBatch?.();db.beforeBatch=null;
      sql.exec('BEGIN IMMEDIATE');
      try{const result=statements.map(s=>s.sync());sql.exec('COMMIT');return result;}
      catch(error){sql.exec('ROLLBACK');throw error;}
    }
  };
  const blobs=new Map();let puts=0,heads=0,deletes=0;
  const env={DB:db,R2_BUCKET_NAME:'test',DOCUMENTS:{
    async put(key,data){puts++;blobs.set(key,new Uint8Array(data));},
    async head(key){heads++;return blobs.has(key)?{size:blobs.get(key).length}:null;},
    async get(key){return blobs.has(key)?{body:new Blob([blobs.get(key)]).stream()}:null;},
    async delete(key){deletes++;blobs.delete(key);}
  }};
  return {sql,db,env,blobs,calls:()=>({puts,heads,deletes})};
}
function originalRequest(){
  const body=new FormData();body.append('file',new File([image],'test.jpg',{type:'image/jpeg'}));
  body.append('sha256',hash);body.append('retention','original');
  return new Request('https://example.test',{method:'POST',body});
}
function addAttachment(sql,id){
  sql.prepare('INSERT INTO attachments(id,document_id,created_at,updated_at) VALUES(?,?,?,?)')
    .run(id,docId,now,now);
}

test('attachment and restore multipart limits stop unknown-length excess before R2 writes',async t=>{
  for(const handler of [attachPage,restoreUpload]){
    const f=fixture(t);let cancelled=false;
    const body=new ReadableStream({
      pull(controller){controller.enqueue(new Uint8Array(64*1024));},
      cancel(){cancelled=true;}
    });
    const request=new Request('https://example.test',{method:'POST',body,duplex:'half',
      headers:{'Content-Type':'multipart/form-data; boundary=test','Content-Length':'1'}});
    await assert.rejects(()=>handler(request,f.env,owner,docId),{status:413,code:'BODY_TOO_LARGE'});
    assert.equal(cancelled,true);
    assert.deepEqual(f.calls(),{puts:0,heads:0,deletes:0});
    assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM storage_objects').get().n,0);
  }
});

test('full attachment collection rejects new upload before allocating an R2 object',async t=>{
  const f=fixture(t);
  for(let i=0;i<30;i++)addAttachment(f.sql,`existing-${i}`);
  await assert.rejects(()=>attachPage(originalRequest(),f.env,owner,docId),{status:413,code:'ATTACHMENT_LIMIT'});
  assert.deepEqual(f.calls(),{puts:0,heads:0,deletes:0});
  assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM storage_objects').get().n,0);
});

test('restore commits one verified original and repeated restore returns the same attachment',async t=>{
  const f=fixture(t);
  const restored=await restoreUpload(originalRequest(),f.env,owner,docId);
  assert.equal(restored.status,201);const result=await restored.json();
  const repeated=await (await restoreUpload(originalRequest(),f.env,owner,docId)).json();
  assert.equal(repeated.already_restored,true);
  assert.equal(repeated.attachment_id,result.attachment_id);
  assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM attachments').get().n,1);
  assert.equal(f.sql.prepare('SELECT version FROM documents WHERE id=?').get(docId).version,2);
  assert.equal(f.calls().puts,1);
});

test('R2 repair cannot resurrect an unindexed key deleted while the repair PUT was in flight',async t=>{
  for(const handler of [attachPage,restoreUpload]){
    const f=fixture(t);
    const first=await (await handler(originalRequest(),f.env,owner,docId)).json();
    const object=f.sql.prepare('SELECT * FROM storage_objects').get();f.blobs.delete(object.object_key);
    const put=f.env.DOCUMENTS.put;
    f.env.DOCUMENTS.put=async(key,bytes)=>{
      f.sql.prepare('DELETE FROM attachments WHERE id=?').run(first.attachment_id);
      f.sql.prepare('DELETE FROM storage_objects WHERE id=?').run(object.id);
      await put(key,bytes);
    };
    await assert.rejects(()=>handler(originalRequest(),f.env,owner,docId),{status:409,code:'ORIGINAL_NOT_READY'});
    assert.equal(f.blobs.has(object.object_key),false);
    assert.equal(f.calls().deletes,1);
  }
});

test('repair revalidates document visibility after R2 head without deleting valid stored bytes',async t=>{
  const f=fixture(t);
  await restoreUpload(originalRequest(),f.env,owner,docId);
  const head=f.env.DOCUMENTS.head;
  f.env.DOCUMENTS.head=async key=>{
    f.sql.prepare("UPDATE documents SET lifecycle='trashed',trashed_at=? WHERE id=?").run(now,docId);
    return head(key);
  };
  await assert.rejects(()=>restoreUpload(originalRequest(),f.env,owner,docId),{status:409,code:'ORIGINAL_RELINK_REQUIRED'});
  assert.equal(f.calls().puts,1);assert.equal(f.calls().deletes,0);assert.equal(f.blobs.size,1);
});

test('repair preserves exact shared owner object if a different live attachment still references it',async t=>{
  const f=fixture(t),first=await (await restoreUpload(originalRequest(),f.env,owner,docId)).json();
  const object=f.sql.prepare('SELECT * FROM storage_objects').get(),otherDoc='e'.repeat(32);
  f.sql.prepare('INSERT INTO documents(id,owner_id,household_id,created_at,updated_at) VALUES(?,?,?,?,?)')
    .run(otherDoc,owner.user_id,owner.household_id,now,now);
  f.sql.prepare('INSERT INTO attachments(id,document_id,object_id,sha256,created_at,updated_at) VALUES(?,?,?,?,?,?)')
    .run('other-link',otherDoc,object.id,hash,now,now);
  f.blobs.delete(object.object_key);const put=f.env.DOCUMENTS.put;
  f.env.DOCUMENTS.put=async(key,bytes)=>{
    f.sql.prepare('DELETE FROM attachments WHERE id=?').run(first.attachment_id);
    await put(key,bytes);
  };
  await assert.rejects(()=>restoreUpload(originalRequest(),f.env,owner,docId),{status:409,code:'ORIGINAL_RELINK_REQUIRED'});
  assert.deepEqual(f.blobs.get(object.object_key),image);
  assert.equal(f.calls().deletes,0);
  assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM attachments WHERE object_id=?').get(object.id).n,1);
});

test('repair rejects mismatched owner or hash before touching the private object',async t=>{
  const f=fixture(t);await restoreUpload(originalRequest(),f.env,owner,docId);
  const object=f.sql.prepare('SELECT * FROM storage_objects').get(),before=f.calls();
  await assert.rejects(()=>ensureStoredOriginal(f.env,{user_id:'member'},object,image),{status:409,code:'ORIGINAL_NOT_READY'});
  await assert.rejects(()=>ensureStoredOriginal(f.env,owner,{...object,sha256:'0'.repeat(64)},image),{status:409,code:'ORIGINAL_NOT_READY'});
  assert.deepEqual(f.calls(),before);
});

test('restore cannot attach an original to a document trashed while R2 upload was in flight',async t=>{
  const f=fixture(t);
  f.db.beforeBatch=()=>f.sql.prepare("UPDATE documents SET lifecycle='trashed',trashed_at=?,version=version+1 WHERE id=?").run(now,docId);
  await assert.rejects(()=>restoreUpload(originalRequest(),f.env,owner,docId),{status:409,code:'RESTORE_CONFLICT'});
  assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM attachments').get().n,0);
  assert.equal(f.sql.prepare('SELECT lifecycle FROM documents WHERE id=?').get(docId).lifecycle,'trashed');
});

test('atomic restore capacity guard prevents a thirty-first attachment under concurrent upload',async t=>{
  const f=fixture(t);
  for(let i=0;i<29;i++)addAttachment(f.sql,`existing-${i}`);
  f.db.beforeBatch=()=>addAttachment(f.sql,'last-slot');
  await assert.rejects(()=>restoreUpload(originalRequest(),f.env,owner,docId),{status:409,code:'RESTORE_CONFLICT'});
  assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM attachments').get().n,30);
});

test('backup keeps trashed documents private and excludes them consistently from exports',async t=>{
  const f=fixture(t),restored=await (await restoreUpload(originalRequest(),f.env,owner,docId)).json();
  const response=await backupOriginal(f.env,owner,docId,restored.attachment_id);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()),image);
  assert.equal(response.headers.get('Cache-Control'),'private, no-store');
  await assert.rejects(()=>backupOriginal(f.env,{user_id:'member'},docId,restored.attachment_id),{status:404,code:'NOT_FOUND'});
  f.sql.prepare("UPDATE documents SET lifecycle='trashed',trashed_at=? WHERE id=?").run(now,docId);
  await assert.rejects(()=>backupOriginal(f.env,owner,docId,restored.attachment_id),{status:404,code:'NOT_FOUND'});
  const exported=await (await exportBackup(f.env,owner,new URL('https://example.test/api/backups/export?scope=all'))).json();
  assert.deepEqual(exported.documents,[]);
  assert.ok(exported.warnings.some(message=>message.includes('回收站文书需先恢复')));
  f.sql.prepare("UPDATE documents SET lifecycle='deletion_pending' WHERE id=?").run(docId);
  await assert.rejects(()=>backupOriginal(f.env,owner,docId,restored.attachment_id),{status:404,code:'NOT_FOUND'});
});

test('five long Japanese documents restore within the byte limit and preserve classification',async t=>{
  const f=fixture(t);
  const data={schema_version:'1.0',source_app:'jp-document-assistant',confirm:'RESTORE_METADATA',
    documents:Array.from({length:5},(_,i)=>({document:{title:`日本語 ${i}`,category:'other',subtype:'notice',
      extracted_text_ja:'日'.repeat(99999)+i,
      content_sha256:createHash('sha256').update(String(i)).digest('hex')},fields:[],candidates:[]}))};
  const request=()=>new Request('https://example.test',{method:'POST',body:JSON.stringify(data)});
  assert.ok(new TextEncoder().encode(JSON.stringify(data)).byteLength>900000);
  assert.equal((await previewImport(request(),f.env,owner)).status,200);
  const result=await (await confirmImport(request(),f.env,owner)).json();
  assert.equal(result.restored.length,5);assert.equal(result.remote_syncs_sent,0);
  for(const id of result.restored){
    const doc=f.sql.prepare('SELECT * FROM documents WHERE id=?').get(id);
    assert.equal(doc.subtype,'notice');assert.equal(doc.visibility,'private');
    assert.equal(doc.extracted_text_ja.length,100000);
  }
});

test('malformed backup rows fail before any metadata is written',async t=>{
  const f=fixture(t),base={document:{title:'Valid',category:'other'},fields:[],candidates:[]};
  const cases=[{...base,fields:[null]}, {...base,candidates:[null]},
    {...base,document:{...base.document,summary_zh:{unexpected:'object'}}},
    {...base,document:{...base.document,content_sha256:'not-a-digest'}}];
  for(const invalid of cases){
    const data={schema_version:'1.0',source_app:'jp-document-assistant',confirm:'RESTORE_METADATA',documents:[base,invalid]};
    await assert.rejects(()=>confirmImport(new Request('https://example.test',{method:'POST',body:JSON.stringify(data)}),f.env,owner),
      {status:400,code:'INVALID_INPUT'});
    assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM documents').get().n,1);
  }
});

test('repeated permanent attachment deletion is idempotent and does not repeat R2 deletion',async t=>{
  const f=fixture(t),restored=await (await restoreUpload(originalRequest(),f.env,owner,docId)).json();
  f.sql.prepare("UPDATE attachments SET state='trashed',trashed_at=? WHERE id=?").run(now,restored.attachment_id);
  assert.equal((await attachmentDelete(f.env,owner,docId,restored.attachment_id)).status,200);
  const repeated=await (await attachmentDelete(f.env,owner,docId,restored.attachment_id)).json();
  assert.equal(repeated.already_deleted,true);assert.equal(f.calls().deletes,1);
  await assert.rejects(()=>attachmentDelete(f.env,{user_id:'member'},docId,restored.attachment_id),{status:404,code:'NOT_FOUND'});
});

test('ZIP rejects missing directory and contradictory directory records',async()=>{
  const valid=createZip([{name:'manifest.json',bytes:'{}'},{name:'originals/one.jpg',bytes:image}]);
  const bytes=new Uint8Array(await valid.arrayBuffer());
  const view=new DataView(bytes.buffer),directory=view.getUint32(bytes.length-6,true);
  await assert.rejects(()=>readZip(new Blob([bytes.subarray(0,directory)])),/不完整|损坏/);
  await assert.rejects(()=>readZip(new Blob([bytes.subarray(0,bytes.length-1)])),/不完整|损坏/);
  const changed=bytes.slice();new DataView(changed.buffer).setUint32(directory+42,99,true);
  await assert.rejects(()=>readZip(new Blob([changed])),/不一致/);
  const flags=bytes.slice();new DataView(flags.buffer).setUint16(6,1,true);
  await assert.rejects(()=>readZip(new Blob([flags])),/只支持/);
  assert.throws(()=>createZip([{name:'manifest.json',bytes:'{}'},{name:'manifest.json',bytes:'{}'}]),/重复/);
});

test('oversized encrypted backups are rejected before reading or decrypting',async()=>{
  let read=false;
  const input={size:MAX_ZIP_ARCHIVE_BYTES+49,arrayBuffer(){read=true;throw Error('must not read');}};
  await assert.rejects(()=>decryptZip(input,'long-backup-passphrase'),/超过/);
  await assert.rejects(()=>encryptZip(input,'long-backup-passphrase'),/超过/);
  assert.equal(read,false);
});

function exportManifest(attachments){return {schema_version:'1.0',source_app:'jp-document-assistant',
  documents:[{document:{id:docId},fields:[],candidates:[],attachments}],next_offset:null};}
function attachment(i,bytes){return {id:`a${i}`,mime:'image/jpeg',bytes,object_sha256:hash,
  download_path:`/api/backups/original/${docId}/a${i}`};}
test('export rejects aggregate size and file count before downloading any original',async t=>{
  let fetches=0;const old=globalThis.fetch;
  globalThis.fetch=async()=>{fetches++;throw Error('must not download');};t.after(()=>{globalThis.fetch=old;});
  await assert.rejects(()=>exportBatch(async()=>exportManifest(Array.from({length:5},(_,i)=>attachment(i,8*1024*1024))),
    {includes_originals:true}),/超过 32 MB/);
  await assert.rejects(()=>exportBatch(async()=>exportManifest(Array.from({length:60},(_,i)=>attachment(i,8))),
    {includes_originals:true}),/数量过多/);
  assert.equal(fetches,0);
});

test('export cancels oversized original response even without truthful size metadata',async t=>{
  let cancelled=false;const old=globalThis.fetch;
  globalThis.fetch=async()=>new Response(new ReadableStream({
    pull(controller){controller.enqueue(new Uint8Array(64*1024));},cancel(){cancelled=true;}
  }));t.after(()=>{globalThis.fetch=old;});
  await assert.rejects(()=>exportBatch(async()=>exportManifest([attachment(1,8)]),{includes_originals:true}),/大小限制/);
  assert.equal(cancelled,true);
});
