import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const vue=readFileSync(new URL('../web/src/OriginalPreview.vue',import.meta.url),'utf8');
const from=vue.indexOf('function releasePage(){'),to=vue.indexOf('async function initializePdf(){',from);
assert.ok(from>=0&&to>from,'the actual PDF page renderer must exist');
const functions=vue.slice(from,to);
const ref=value=>({value});
function harness(width,height,{viewport}={}){
 const allocations=[],renders=[],created=[],revoked=[];
 let cleanups=0;
 const state={
  closed:false,renderSerial:0,Blob,
  pageUrl:ref(''),pageNumber:ref(1),loading:ref(false),previewError:ref(''),
  URL:{createObjectURL(blob){created.push(blob);return 'blob:page'},revokeObjectURL(url){revoked.push(url)}},
  document:{createElement(name){
   assert.equal(name,'canvas');
   const canvas={width:0,height:0,getContext:()=>({fillStyle:'',fillRect(){}}),toBlob:callback=>callback(new Blob(['rendered']))};
   allocations.push(canvas);return canvas;
  }},
  pdfDocument:{numPages:1,async getPage(){
   return {
    getViewport({scale}){return viewport?viewport(scale):{width:width*scale,height:height*scale}},
    render({viewport}){const canvas=allocations.at(-1);renders.push({width:canvas.width,height:canvas.height,viewport});return {promise:Promise.resolve()}},
    cleanup(){cleanups++}
   };
  }}
 };
 const context=vm.createContext(state);
 vm.runInContext(functions+'\nthis.renderPage=renderPage;',context);
 return {state,renderPage:context.renderPage,allocations,renders,created,revoked,get cleanups(){return cleanups}};
}

for(const [name,width,height] of [
 ['ordinary A4 page',595,842],
 ['huge square page',100000,100000],
 ['extremely tall narrow page',0.000001,100000000],
 ['extremely wide short page',100000000,0.000001]
]){
 test(`${name} never allocates more than 3 million canvas pixels`,async()=>{
  const h=harness(width,height);
  await h.renderPage(1);
  assert.equal(h.renders.length,1);
  const rendered=h.renders[0];
  assert.ok(rendered.width>=1&&rendered.width<=1800);
  assert.ok(rendered.height>=1&&rendered.height<=4096);
  assert.ok(rendered.width*rendered.height<=3000000);
  assert.equal(h.state.previewError.value,'');
  assert.equal(h.state.loading.value,false);assert.equal(h.state.pageUrl.value,'blob:page');
  assert.equal(h.allocations[0].width,0);assert.equal(h.allocations[0].height,0);
  assert.equal(h.cleanups,1);
 });
}

for(const [name,width,height] of [
 ['infinite width',Infinity,842],['NaN height',595,NaN],['zero width',0,842],['negative height',595,-842],
 ['unrepresentable scaled size',Number.MAX_VALUE,Number.MAX_VALUE]
]){
 test(`invalid PDF dimensions (${name}) fail before allocating a canvas`,async()=>{
  const h=harness(width,height);
  await h.renderPage(1);
  assert.equal(h.allocations.length,0);assert.equal(h.renders.length,0);assert.equal(h.created.length,0);
  assert.match(h.state.previewError.value,/PDF 页面尺寸/);
  assert.equal(h.state.loading.value,false);assert.equal(h.cleanups,1);
 });
}

test('a PDF renderer that returns an unexpectedly oversized scaled viewport fails before allocation',async()=>{
 const h=harness(595,842,{viewport:scale=>scale===1?{width:595,height:842}:{width:1e8,height:1e8}});
 await h.renderPage(1);
 assert.equal(h.allocations.length,0);assert.equal(h.renders.length,0);
 assert.match(h.state.previewError.value,/超出预览范围/);
 assert.equal(h.state.loading.value,false);assert.equal(h.cleanups,1);
});
