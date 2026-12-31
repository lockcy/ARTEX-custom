import path from 'node:path';
import net from 'node:net';
import {open, constants} from 'node:fs/promises';
export class ConfigError extends Error {
  constructor(code, message) { super(message); this.name='ConfigError'; this.code=code; }
}
export function fail(code='INVALID_CONFIG', message='Configuration is invalid.') { throw new ConfigError(code,message); }
export const object = value => value!==null && typeof value==='object' && !Array.isArray(value) && [Object.prototype,null].includes(Object.getPrototypeOf(value));
export function keys(value, allowed, label) {
  if(!object(value))fail('INVALID_CONFIG',label+' must be an object.');
  if(Object.keys(value).some(k=>!allowed.includes(k)))fail('INVALID_CONFIG',label+' contains an unknown field.');
}
export function string(value) { return typeof value==='string' && value.length>0 && value.length<=4096 && !/[\x00-\x1f\x7f]/.test(value); }
export function absolute(value,label='Path',platform=process.platform) {
  const full = platform==='win32' ? typeof value==='string' && /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/.test(value) : typeof value==='string' && path.posix.isAbsolute(value);
  if(!string(value)||!full)fail('INVALID_CONFIG',label+' must be an absolute, control-free local path.');
  return value;
}
export function nodeAbsolute(value, platform=process.platform) {
  absolute(value,'nodeAbsolute',platform);
  const base=(platform==='win32'?path.win32:path.posix).basename(value);
  if(!/^node(?:\.exe)?$/i.test(base))fail('INVALID_CONFIG','nodeAbsolute must name a Node executable, not an arbitrary command.');
  return value;
}
export function endpoint(value) {
  if(!string(value))fail('INVALID_CONFIG','RPC endpoint must be explicit public HTTPS.');
  let url; try{url=new URL(value);}catch{fail('INVALID_CONFIG','RPC endpoint must be explicit public HTTPS.');}
  const host=url.hostname.toLowerCase().replace(/\.$/,'');
  if(url.protocol!=='https:'||url.port||url.username||url.password||url.hash||net.isIP(host.replace(/^\[|\]$/g,''))||!host.includes('.')||/(?:^|\.)(?:localhost|local|internal|lan|home)$/.test(host))fail('INVALID_CONFIG','RPC endpoint must be explicit public HTTPS with a public DNS hostname and no credentials, fragment or nonstandard port.');
  return value;
}
export function chainEndpoint(value) {
  const invalid=()=>fail('INVALID_CONFIG','Chain RPC endpoint must be explicit public HTTPS with a public DNS hostname, root path, and no credentials, query or fragment.');
  if(!string(value)||value.length>2048||/\s/.test(value))invalid();
  const authority=/^https:\/\/([a-z0-9.-]+)(?::([0-9]{1,5}))?\/?$/i.exec(value);
  if(!authority||(authority[2]&&(Number(authority[2])<1||Number(authority[2])>65535)))invalid();
  let url;try{url=new URL(value);}catch{invalid();}
  const host=url.hostname.toLowerCase();
  if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash||url.pathname!=='/'||net.isIP(host.replace(/^\[|\]$/g,''))||host.length>253||!host.includes('.')||!host.split('.').every(label=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))||/(?:^|\.)(?:localhost|local|localdomain|internal|intranet|lan|home|corp|test|invalid|example|onion|arpa|alt)$/.test(host)||!/^[a-z][a-z0-9-]*$/.test(host.split('.').at(-1))||url.port==='0')invalid();
  return value;
}
export function proxyUrl(value) {
  if(!string(value))fail('INVALID_CONFIG','onlineBrowser.proxy is invalid.');
  let url;try{url=new URL(value);}catch{fail('INVALID_CONFIG','onlineBrowser.proxy is invalid.');}
  if(!['http:','https:','socks5:'].includes(url.protocol)||!url.hostname||url.username||url.password||url.hash||url.search||(url.pathname&&url.pathname!=='/'))fail('INVALID_CONFIG','onlineBrowser.proxy requires HTTP(S) or SOCKS5 without credentials or path.');
  return value;
}
export async function readJson(file,maxBytes=1024*1024) {
  let handle;
  try {
    handle=await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW??0));
    const st=await handle.stat();
    if(!st.isFile()||st.size>maxBytes)fail('INVALID_JSON','Input must be a bounded regular JSON file.');
    const bytes=Buffer.alloc(maxBytes+1); let size=0;
    while(size<bytes.length){const r=await handle.read(bytes,size,bytes.length-size,null);if(!r.bytesRead)break;size+=r.bytesRead;}
    if(size>maxBytes)fail('INVALID_JSON','Input JSON exceeds the size limit.');
    return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,size)));
  } catch(error) {
    if(error instanceof ConfigError)throw error;
    fail('INVALID_JSON','Could not read a valid bounded UTF-8 JSON file.');
  } finally {await handle?.close().catch(()=>{});}
}
