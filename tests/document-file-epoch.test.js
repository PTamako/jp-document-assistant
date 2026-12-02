import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {createAccountEpoch} from '../web/src/account-epoch.js';

const vue=readFileSync(new URL('../web/src/App.vue',import.meta.url),'utf8');
function handler(start,end){
 const from=vue.indexOf(start),to=vue.indexOf(end,from);
 assert.ok(from>=0&&to>from,`${start} handler must exist`);
 return vue.slice(from,to);
}
const functions=[
 handler('function accountApi(snapshot){','function clearPrivateWorkspace(){'),
 handler('async function importDocument(){','async function saveManualSalary(){'),
 handler('async function appendFiles(event){','function openCompleteDeadline(){'),
 handler('async function showOriginal(a){','async function changeShare(){')
].join('\n');
const ref=value=>({value});
const makeFile=(name='old-private.jpg')=>new File(['private original'],name,{type:'image/jpeg'});
function deferred(){
 let resolve,reject;
 const promise=new Promise((res,rej)=>{resolve=res;reject=rej;});
 return {promise,resolve,reject};
}
function harness({compress,send,fetcher,load}={}){
 const accountEpoch=createAccountEpoch(),requests=[],compressed=[],opened=[],loaded=[];
 const problems=[],notices=[],created=[],revoked=[];
 const state={
  accountEpoch,FormData,Blob,File,AbortController,
  current:ref({id:'doc-old',version:3}),busy:ref(false),error:ref(''),sheet:ref('import'),
  aiProvider:ref('none'),geminiConsent:ref(false),inputMode:ref('file'),
  fileRetention:ref('original'),fileSource:ref('local_file'),fileDraft:ref(makeFile()),fileText:ref('private OCR text'),
  textDraft:{title:'private title',text:'private text',source_type:'text',retention:'summary'},
  activeTab:ref('docs'),pages:{docs:{loaded:true},mine:{loaded:true}},notice:ref(''),
  originalMime:ref(''),originalFileName:ref(''),originalBlob:ref(null),originalUrl:ref(''),
  accountController:new AbortController(),
  URL:{createObjectURL(blob){created.push(blob);return `blob:preview-${created.length}`},revokeObjectURL(url){revoked.push(url)}},
  compressImage(file){compressed.push(file);return compress?compress(file):Promise.resolve(file)},
  api(path,options){requests.push({path,options});return send?send(path,options):Promise.resolve({document_id:'doc-imported'})},
  fetch(path,options){requests.push({path,options});return fetcher?fetcher(path,options):Promise.resolve({ok:true,blob:async()=>new Blob(['old original'],{type:'image/jpeg'})})},
  loadTab(tab){loaded.push(tab);return load?load(tab):Promise.resolve()},
  closeSheet(){state.sheet.value='';state.fileDraft.value=null;state.fileText.value=''},
  problem(error){problems.push(String(error?.message||error))},
  flash(text){notices.push(text)},
  onOpen(id){opened.push(id);state.current.value={id}}
 };
 const context=vm.createContext(state);
 vm.runInContext('let detailOpenSerial=0,originalOpenSerial=0;\n'+functions+`
  async function openDoc(id){detailOpenSerial++;onOpen(id)}
  this.importFile=importDocument;this.appendFiles=appendFiles;this.showOriginal=showOriginal;
  this.changeDocument=id=>{detailOpenSerial++;current.value=id?{id}:null};
  this.clearOriginal=revokeOriginal;
 `,context);
 return {state,context,accountEpoch,requests,compressed,opened,loaded,problems,notices,created,revoked};
}
const input=files=>({target:{files,value:'chosen-files'}});

test('a delayed import compression cannot upload the old private file under the next account',async()=>{
 const gate=deferred(),h=harness({compress:()=>gate.promise}),old=h.state.fileDraft.value;
 const pending=h.context.importFile();
 h.accountEpoch.invalidate();
 const newFile=makeFile('next-account.jpg');
 h.state.fileDraft.value=newFile;h.state.busy.value=true;h.state.error.value='next account state';
 gate.resolve(old);
 await pending;
 assert.equal(h.requests.length,0);
 assert.equal(h.state.fileDraft.value,newFile);
 assert.equal(h.state.busy.value,true);
 assert.equal(h.state.error.value,'next account state');
 assert.deepEqual(h.opened,[]);assert.deepEqual(h.problems,[]);assert.deepEqual(h.notices,[]);
});

test('closing the import or replacing its file while compression waits cancels the upload',async()=>{
 for(const action of ['close','replace']){
  const gate=deferred(),h=harness({compress:()=>gate.promise}),old=h.state.fileDraft.value;
  const pending=h.context.importFile();
  if(action==='close')h.state.sheet.value='';
  else h.state.fileDraft.value=makeFile('replacement.jpg');
  gate.resolve(old);await pending;
  assert.equal(h.requests.length,0,action);
  assert.deepEqual(h.notices,[]);assert.deepEqual(h.problems,[]);
 }
});

test('an import uses the file, OCR text and AI choice captured when the user submitted it',async()=>{
 const gate=deferred(),h=harness({compress:()=>gate.promise}),old=h.state.fileDraft.value;
 const pending=h.context.importFile();
 h.state.aiProvider.value='gemini';h.state.geminiConsent.value=true;
 h.state.fileText.value='unrelated later text';h.state.fileSource.value='gmail';
 h.state.fileRetention.value='summary';
 gate.resolve(old);await pending;
 assert.equal(h.requests.length,1);
 assert.equal(h.requests[0].path,'/api/documents/import/file');
 const form=h.requests[0].options.body;
 assert.equal(form.get('file').name,old.name);
 assert.equal(form.get('extracted_text'),'private OCR text');
 assert.equal(form.get('source_type'),'local_file');
 assert.equal(form.get('retention'),'original');
 assert.equal(form.get('ai_provider'),'none');
 assert.equal(form.get('gemini_consent'),'false');
 assert.deepEqual(h.opened,['doc-imported']);
 assert.equal(h.state.busy.value,false);
});

test('an import response from the previous account cannot close or populate the new account UI',async()=>{
 const gate=deferred(),h=harness({send:()=>gate.promise});
 h.state.inputMode.value='text';
 const pending=h.context.importFile();
 assert.equal(h.requests.length,1);
 h.accountEpoch.invalidate();h.state.sheet.value='import';h.state.busy.value=true;
 h.state.textDraft.text='new account draft';
 gate.resolve({document_id:'old-account-document'});await pending;
 assert.equal(h.state.sheet.value,'import');
 assert.equal(h.state.textDraft.text,'new account draft');
 assert.equal(h.state.busy.value,true);
 assert.deepEqual(h.opened,[]);assert.deepEqual(h.loaded,[]);assert.deepEqual(h.notices,[]);assert.deepEqual(h.problems,[]);
});

test('a successful import cannot reopen its document after the user opens another detail during list refresh',async()=>{
 const gate=deferred(),entered=deferred(),h=harness({load:()=>{entered.resolve();return gate.promise}});
 h.state.inputMode.value='text';
 const pending=h.context.importFile();
 await entered.promise;
 h.context.changeDocument('newer-selection');
 gate.resolve();await pending;
 assert.deepEqual(h.opened,[]);
 assert.equal(h.state.current.value.id,'newer-selection');
});

test('a delayed attachment compression cannot attach an old file to a newly selected document',async()=>{
 const gate=deferred(),h=harness({compress:()=>gate.promise}),file=makeFile();
 const pending=h.context.appendFiles(input([file]));
 h.context.changeDocument('doc-new');
 gate.resolve(file);await pending;
 assert.equal(h.requests.length,0);assert.deepEqual(h.opened,[]);assert.deepEqual(h.problems,[]);
});

test('a delayed attachment compression cannot upload after an account switch',async()=>{
 const gate=deferred(),h=harness({compress:()=>gate.promise}),file=makeFile();
 const pending=h.context.appendFiles(input([file]));
 h.accountEpoch.invalidate();h.context.changeDocument('next-account-doc');h.state.busy.value=true;
 gate.resolve(file);await pending;
 assert.equal(h.requests.length,0);
 assert.equal(h.state.busy.value,true);
 assert.deepEqual(h.opened,[]);assert.deepEqual(h.problems,[]);
});

test('multi-file attachment processing stops when detail changes during the first upload',async()=>{
 const gate=deferred(),entered=deferred(),h=harness({send:()=>{entered.resolve();return gate.promise}});
 const files=[makeFile('page-1.jpg'),makeFile('page-2.jpg')];
 const pending=h.context.appendFiles(input(files));
 await entered.promise;
 assert.equal(h.requests[0].path,'/api/documents/doc-old/attachments');
 h.context.changeDocument('doc-new');gate.resolve({});await pending;
 assert.equal(h.requests.length,1);
 assert.deepEqual(h.compressed,[files[0]]);
 assert.deepEqual(h.opened,[]);assert.deepEqual(h.notices,[]);
});

test('ordinary attachment uploads all selected pages to their captured document and refresh once',async()=>{
 const h=harness(),event=input([makeFile('page-1.jpg'),makeFile('page-2.jpg')]);
 await h.context.appendFiles(event);
 assert.deepEqual(h.requests.map(r=>r.path),['/api/documents/doc-old/attachments','/api/documents/doc-old/attachments']);
 assert.deepEqual(h.requests.map(r=>r.options.body.get('file').name),['page-1.jpg','page-2.jpg']);
 assert.deepEqual(h.opened,['doc-old']);assert.equal(h.notices.length,1);
 assert.equal(event.target.value,'');assert.equal(h.state.busy.value,false);assert.deepEqual(h.problems,[]);
});

test('an original response cannot open after a different document becomes current',async()=>{
 const gate=deferred(),h=harness({fetcher:()=>gate.promise});
 h.state.sheet.value='';
 const pending=h.context.showOriginal({id:'attachment-old',mime:'image/jpeg',file_label:'old.jpg'});
 h.context.changeDocument('doc-new');
 let blobsRead=0;
 gate.resolve({ok:true,blob:async()=>{blobsRead++;return new Blob(['old'])}});
 await pending;
 assert.equal(blobsRead,0);assert.deepEqual(h.created,[]);
 assert.equal(h.state.originalBlob.value,null);assert.equal(h.state.sheet.value,'');
});

test('an original blob completing after a detail change cannot create a private preview URL',async()=>{
 const gate=deferred(),entered=deferred(),h=harness({fetcher:async()=>({ok:true,blob:()=>{entered.resolve();return gate.promise}})});
 h.state.sheet.value='';
 const pending=h.context.showOriginal({id:'attachment-old',mime:'image/jpeg',file_label:'old.jpg'});
 await entered.promise;h.context.changeDocument('doc-new');
 gate.resolve(new Blob(['old original'],{type:'image/jpeg'}));await pending;
 assert.deepEqual(h.created,[]);assert.equal(h.state.originalUrl.value,'');assert.equal(h.state.sheet.value,'');
});

test('an original read rejected after logout does not display its private failure in the next account',async()=>{
 const gate=deferred(),h=harness({fetcher:()=>gate.promise});
 const pending=h.context.showOriginal({id:'attachment-old',mime:'image/jpeg'});
 h.accountEpoch.invalidate();h.state.sheet.value='import';h.state.busy.value=true;
 gate.reject(Error('old private document detail'));await pending;
 assert.deepEqual(h.problems,[]);assert.deepEqual(h.created,[]);
 assert.equal(h.state.sheet.value,'import');assert.equal(h.state.busy.value,true);
});

test('opening and closing the current original retains only its active object URL',async()=>{
 const h=harness();
 await h.context.showOriginal({id:'attachment-old',mime:'image/jpeg',file_label:'old.jpg'});
 assert.equal(h.state.sheet.value,'original');assert.equal(h.state.originalUrl.value,'blob:preview-1');
 assert.equal(h.state.originalFileName.value,'old.jpg');assert.equal(h.state.originalMime.value,'image/jpeg');
 assert.equal(h.created.length,1);
 h.context.clearOriginal();
 assert.deepEqual(h.revoked,['blob:preview-1']);
 assert.equal(h.state.originalUrl.value,'');assert.equal(h.state.originalBlob.value,null);
});
