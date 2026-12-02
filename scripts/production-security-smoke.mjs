// Production read-only checks. A manual smoke without a supplied version is observational only.
import { pathToFileURL } from 'node:url';
export function isVersionId(value) {
  return typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
}
export function matchesHealthVersion(data, expectedVersion) {
  return data?.ok === true && data?.service === 'document-assistant' &&
    data?.ai_ocr === 'experimental' && isVersionId(data?.worker_version) &&
    (!expectedVersion || data.worker_version === expectedVersion);
}
export async function runProductionSmoke(expectedVersion = '', fetcher = globalThis.fetch) {
  if (expectedVersion && !isVersionId(expectedVersion)) throw Error('Invalid expected Worker version');
const tests=[
  {name:'jpda-health',url:'https://jp-document-assistant.yupan6706.workers.dev/api/health',status:200,check:d=>matchesHealthVersion(d,expectedVersion)},
  {name:'jpda-first-account',url:'https://jp-document-assistant.yupan6706.workers.dev/api/auth/status',status:200,check:d=>d?.ok===true&&d?.initialized===true},
  {name:'homeflow-sso-enabled',url:'https://jp-document-assistant.yupan6706.workers.dev/api/homeflow-sso/status',status:200,check:d=>d?.enabled===true},
  {name:'legacy-login-disabled',url:'https://jp-document-assistant.yupan6706.workers.dev/api/auth/login',method:'POST',body:JSON.stringify({email:'audit-no-user@example.invalid',password:'audit-only-no-credential'}),status:409,check:d=>d?.code==='HOMEFLOW_LOGIN_REQUIRED'},
  {name:'jpda-private-api',url:'https://jp-document-assistant.yupan6706.workers.dev/api/me',status:401},
  // Intentionally malformed JSON: must reach the auth Worker, fail before any DB write,
  // and return INVALID_JSON/400 rather than Static Assets HTTP 405.
  {name:'jpda-login-post-routing',url:'https://jp-document-assistant.yupan6706.workers.dev/api/auth/login',method:'POST',body:'{invalid-json',status:400,check:d=>d?.code==='INVALID_JSON'},
  {name:'homeflow-no-unauthorized-write',url:'https://homeflow.yupan6706.workers.dev/api/bridge/document-assistant',method:'POST',status:401},
  {name:'kakebo-no-unauthorized-write',url:'https://kakeibo-f17.pages.dev/api/bridge/document-assistant',method:'POST',status:401},
  {name:'zhixue-no-unauthorized-write',url:'https://it-study-platform.yupan6706.workers.dev/api/bridge/document-assistant',method:'POST',status:401}
];
let errors=0;
for(const t of tests){
  let passed=false,actual='unreachable';
  for(let i=0;i<3;i++){
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),18000);
    try{
      const response=await fetcher(t.url,{method:t.method||'GET',body:t.body,signal:controller.signal,headers:{'Cache-Control':'no-store',...(t.body?{'Origin':new URL(t.url).origin,'Content-Type':'application/json'}:{})},redirect:'manual'});
      actual=response.status;
      const data=t.check?await response.json().catch(()=>null):null;
      if(t.name==='jpda-health'&&data?.worker_version)
        console.log('Observed production Worker version: '+data.worker_version);
      passed=response.status===t.status&&(!t.check||t.check(data));
      if(passed)break;
    }catch(e){actual=e.name||'fetch_error'}
    finally{clearTimeout(timer)}
    await new Promise(resolve=>setTimeout(resolve,2000));
  }
  console.log(t.name+': '+(passed?'PASS':'FAIL')+' (HTTP '+actual+', expected '+t.status+')');
  if(!passed)errors++;
}

const base='https://jp-document-assistant.yupan6706.workers.dev';
const get=async(path)=>{
  const response=await fetcher(base+path,{headers:{'Cache-Control':'no-store'}});
  if(response.status!==200)throw new Error(path+' expected HTTP 200, got '+response.status);
  return response;
};
const manifest=await (await get('/manifest.webmanifest')).json();
const expected=[
  ['/icons/app-icon-192.png',192,'any'],
  ['/icons/app-icon-512.png',512,'any'],
  ['/icons/app-icon-maskable-512.png',512,'maskable']
];
if(manifest?.display!=='standalone'||!Array.isArray(manifest.icons)||manifest.icons.length!==3)
  throw new Error('Production PWA manifest structure is invalid');
for(const [src,size,purpose] of expected){
  const actual=manifest.icons.find(x=>x.src===src);
  if(!actual||actual.sizes!==size+'x'+size||actual.purpose!==purpose||actual.type!=='image/png')
    throw new Error('PWA manifest icon mismatch: '+src);
}
const pngFiles=[...expected.map(x=>[x[0],x[1]]),
  ['/icons/apple-touch-icon-180.png',180],['/icons/favicon-32.png',32]];
for(const [src,size] of pngFiles){
  const response=await get(src);
  const data=new Uint8Array(await response.arrayBuffer());
  if(data.length<100||Array.from(data.slice(0,8)).join(',')!=='137,80,78,71,13,10,26,10')
    throw new Error('Invalid PNG signature or body: '+src);
  const view=new DataView(data.buffer,data.byteOffset,data.byteLength);
  if(view.getUint32(16)!==size||view.getUint32(20)!==size)
    throw new Error('Incorrect PNG dimensions: '+src);
  console.log('PWA icon live: '+src+' ('+size+'x'+size+') PASS');
}
const iconSvg=await (await get('/icons/app-icon.svg')).text();
if(!iconSvg.includes('<svg'))throw new Error('SVG source missing');
const indexResponse=await get('/');
const indexHtml=await indexResponse.text();
if(!indexHtml.includes('rel="apple-touch-icon"')||!indexHtml.includes('/icons/favicon-32.png'))
  throw new Error('iPhone home-screen metadata missing');
if(!indexResponse.headers.get('content-security-policy')?.includes("default-src 'self'")||
   indexResponse.headers.get('x-frame-options')!=='DENY')
  throw new Error('Native Static Assets must retain security headers');
const entry=/src="\/(assets\/index-[^"]+\.js)"/.exec(indexHtml)?.[1];
if(!entry)throw new Error('Production main Vite JS is missing');
const jsResponse=await get('/'+entry);
const jsText=await jsResponse.text();
if(!jsText.includes('Gemini 3.5 Flash-Lite')||jsText.includes('Gemini 3.6 Flash'))
  throw new Error('Production PWA loaded stale Gemini model JS');
if(!jsResponse.headers.get('cache-control')?.includes('immutable'))
  throw new Error('Built hashed JS must use immutable asset cache headers');
console.log('Native PWA assets, CSP and current Gemini bundle: PASS');

const finalHealth = await get('/api/health');
if (!matchesHealthVersion(await finalHealth.json(), expectedVersion)) throw Error('Production version changed during smoke');
if(errors)throw new Error(errors+' live security checks failed. No actual writes were attempted.');
console.log('All production security checks passed; no auth material provided.');

}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runProductionSmoke(process.argv[2] || '');
}
