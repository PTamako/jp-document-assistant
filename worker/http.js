export function json(data, status=200, extra={}) {
  return new Response(JSON.stringify(data), { status, headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff',...extra} });
}
export const failure = (code,message,status=400) => json({ok:false,code,message},status);
// Count the bytes actually received; Content-Length is only an early rejection.
// Shared by JSON, signed text and multipart routes so omitted/forged headers
// cannot force the Worker to buffer an unbounded request before validation.
async function readBody(request,max,onChunk) {
  if(!Number.isSafeInteger(max)||max<0)throw new TypeError('Invalid request body limit');
  const length=Number(request.headers.get('Content-Length')||0);
  if(length>max) throw Object.assign(new Error('请求体过大'),{status:413,code:'BODY_TOO_LARGE'});
  const reader=request.body?.getReader();
  let bytes=0;
  if(reader){
    try{
      while(true){
        const {done,value}=await reader.read();
        if(done)break;
        bytes+=value.byteLength;
        if(bytes>max){
          try{await reader.cancel();}catch{}
          throw Object.assign(new Error('请求体过大'),{status:413,code:'BODY_TOO_LARGE'});
        }
        onChunk(value);
      }
    }finally{reader.releaseLock();}
  }
}
export async function readText(request,max=130000) {
  const decoder=new TextDecoder();
  let raw='';
  await readBody(request,max,chunk=>{raw+=decoder.decode(chunk,{stream:true});});
  return raw+decoder.decode();
}
export async function readJson(request,max=130000) {
  const raw=await readText(request,max);
  try{return JSON.parse(raw);}catch{throw Object.assign(new Error('JSON 格式不正确'),{status:400,code:'INVALID_JSON'});}
}
export async function readFormData(request,max=8*1024*1024+10000) {
  const type=request.headers.get('Content-Type')||'';
  if(!/^multipart\/form-data\s*;/i.test(type))bad('表单格式不正确','INVALID_FORM_DATA',400);
  const chunks=[];
  await readBody(request,max,chunk=>chunks.push(chunk));
  // Parsing is bounded by the entire multipart body, including duplicate files,
  // unused fields and MIME headers, not merely the first selected file's size.
  try{return await new Response(new Blob(chunks),{headers:{'Content-Type':type}}).formData();}
  catch{bad('表单格式不正确','INVALID_FORM_DATA',400);}
}
export function validString(v,max=200){return typeof v==='string' && v.trim().length>0 && v.length<=max;}
export function bad(message,code='INVALID_INPUT',status=400){throw Object.assign(new Error(message),{code,status});}
