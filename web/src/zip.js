// Small, dependency-free, store-only ZIP. Strictly bounded batches prevent large iPhone RAM usage.
// It does not encrypt backups. Sensitive backups must be saved to a secure user-chosen location.
const enc = new TextEncoder(), dec = new TextDecoder();
export const MAX_ZIP_CONTENT_BYTES=32*1024*1024,MAX_ZIP_FILES=60;
export const MAX_ZIP_ARCHIVE_BYTES=MAX_ZIP_CONTENT_BYTES+40000;
const MAX_TOTAL=MAX_ZIP_CONTENT_BYTES,MAX_FILES=MAX_ZIP_FILES;
const table=Array.from({length:256},(_,i)=>{let c=i;for(let j=0;j<8;j++)c=(c&1)?(0xedb88320^(c>>>1)):(c>>>1);return c>>>0;});
function crc32(data){let c=0xffffffff;for(const byte of data)c=table[(c^byte)&255]^(c>>>8);return (c^0xffffffff)>>>0;}
function put16(v,o,x){v.setUint16(o,x,true);}
function put32(v,o,x){v.setUint32(o,x>>>0,true);}
function bytesOf(input){return input instanceof Uint8Array?input:enc.encode(String(input));}
export function createZip(files){
  if(!Array.isArray(files)||files.length<1||files.length>MAX_FILES)throw Error('ZIP 文件数量超出限制');
  let offset=0,total=0;const chunks=[],central=[],names=new Set();
  for(const file of files){
    const name=String(file.name||'');
    if(!/^[a-zA-Z0-9._/-]{1,180}$/.test(name)||name.includes('..')||name.startsWith('/')||names.has(name))throw Error('ZIP 文件名不安全或重复');
    names.add(name);
    const data=bytesOf(file.bytes),label=enc.encode(name);
    total+=data.length;
    if(total>MAX_TOTAL)throw Error('ZIP 备份包超过 32 MB，请分批');
    const crc=crc32(data);
    const header=new Uint8Array(30+label.length),h=new DataView(header.buffer);
    put32(h,0,0x04034b50);put16(h,4,20);put16(h,6,0);put16(h,8,0);put16(h,10,0);put16(h,12,0);
    put32(h,14,crc);put32(h,18,data.length);put32(h,22,data.length);put16(h,26,label.length);put16(h,28,0);
    header.set(label,30);
    const cent=new Uint8Array(46+label.length),c=new DataView(cent.buffer);
    put32(c,0,0x02014b50);put16(c,4,20);put16(c,6,20);put16(c,8,0);put16(c,10,0);put16(c,12,0);put16(c,14,0);
    put32(c,16,crc);put32(c,20,data.length);put32(c,24,data.length);put16(c,28,label.length);
    put16(c,30,0);put16(c,32,0);put16(c,34,0);put16(c,36,0);put32(c,38,0);put32(c,42,offset);cent.set(label,46);
    chunks.push(header,data);central.push(cent);offset+=header.length+data.length;
  }
  const directorySize=central.reduce((n,x)=>n+x.length,0);
  const end=new Uint8Array(22),e=new DataView(end.buffer);
  put32(e,0,0x06054b50);put16(e,4,0);put16(e,6,0);put16(e,8,files.length);put16(e,10,files.length);
  put32(e,12,directorySize);put32(e,16,offset);put16(e,20,0);
  return new Blob([...chunks,...central,end],{type:'application/zip'});
}
export async function readZip(file){
  if(file.size>MAX_ZIP_ARCHIVE_BYTES)throw Error('备份 ZIP 超过 32 MB');
  const b=new Uint8Array(await file.arrayBuffer()),v=new DataView(b.buffer,b.byteOffset,b.byteLength),map=new Map();
  if(b.length>MAX_ZIP_ARCHIVE_BYTES)throw Error('备份 ZIP 超过 32 MB');
  const local=new Map();let at=0,total=0;
  while(at+4<=b.length&&v.getUint32(at,true)===0x04034b50){
    if(map.size>=MAX_FILES||at+30>b.length)throw Error('ZIP 文件数量过多或已损坏');
    const flags=v.getUint16(at+6,true),method=v.getUint16(at+8,true),size=v.getUint32(at+18,true),compSize=v.getUint32(at+22,true),nameLen=v.getUint16(at+26,true),extraLen=v.getUint16(at+28,true);
    total+=size;
    if(flags!==0||method!==0||size!==compSize||total>MAX_TOTAL)throw Error('只支持应用导出的未压缩、32 MB 以内备份');
    const base=at+30,offset=base+nameLen+extraLen,end=offset+size;
    if(end>b.length||offset>MAX_ZIP_ARCHIVE_BYTES)throw Error('ZIP 内容不完整');
    const name=dec.decode(b.slice(base,base+nameLen));
    if(!/^[a-zA-Z0-9._/-]{1,180}$/.test(name)||name.includes('..')||name.startsWith('/')||map.has(name))throw Error('ZIP 路径无效或重复');
    // Keep one bounded archive buffer instead of copying every original again.
    const data=b.subarray(offset,end);
    if(crc32(data)!==v.getUint32(at+14,true))throw Error('ZIP 校验失败');
    local.set(name,{offset:at,size,crc:v.getUint32(at+14,true)});
    map.set(name,data);at=end;
  }
  // Verify the complete central directory and EOCD before trusting the manifest.
  // A truncated archive containing intact local records is still an incomplete backup.
  const directoryStart=at,seen=new Set();
  while(at+4<=b.length&&v.getUint32(at,true)===0x02014b50){
    if(at+46>b.length||seen.size>=MAX_FILES)throw Error('ZIP 目录损坏');
    const nameLen=v.getUint16(at+28,true),extraLen=v.getUint16(at+30,true),commentLen=v.getUint16(at+32,true);
    const end=at+46+nameLen+extraLen+commentLen;
    if(end>b.length)throw Error('ZIP 目录不完整');
    const name=dec.decode(b.subarray(at+46,at+46+nameLen)),record=local.get(name);
    if(!record||seen.has(name)||v.getUint16(at+8,true)!==0||v.getUint16(at+10,true)!==0||
      v.getUint16(at+34,true)!==0||v.getUint32(at+16,true)!==record.crc||
      v.getUint32(at+20,true)!==record.size||v.getUint32(at+24,true)!==record.size||
      v.getUint32(at+42,true)!==record.offset)throw Error('ZIP 目录与内容不一致');
    seen.add(name);at=end;
  }
  if(at+22!==b.length||v.getUint32(at,true)!==0x06054b50||
    v.getUint16(at+4,true)!==0||v.getUint16(at+6,true)!==0||
    v.getUint16(at+8,true)!==map.size||v.getUint16(at+10,true)!==map.size||
    seen.size!==map.size||v.getUint32(at+12,true)!==at-directoryStart||
    v.getUint32(at+16,true)!==directoryStart||v.getUint16(at+20,true)!==0)
    throw Error('ZIP 备份不完整或目录损坏');
  if(!map.has('manifest.json'))throw Error('找不到 manifest.json');
  return map;
}
export async function verifySha256(bytes,hash){
  const digest=await crypto.subtle.digest('SHA-256',bytes);
  const got=Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
  if(got!==hash)throw Error('附件 SHA-256 校验失败');
  return true;
}
