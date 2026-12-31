#!/usr/bin/env node
'use strict';
const { createHash } = require('node:crypto');
const { TextDecoder } = require('node:util');
const MAX_LINE = 1024 * 1024;
const MAX_ACCOUNTS = 64, MAX_SLOTS = 256, MAX_TOTAL_SLOTS = 2048, MAX_CODE = 24576, MAX_TOTAL_CODE = 131072;
const PROTOCOLS = ['2024-11-05', '2025-03-26', '2025-06-18'];
const schema = {
  type: 'object', additionalProperties: false, required: ['chainId', 'blockNumber', 'blockHash', 'source', 'accounts'],
  properties: {
    chainId: {type:'string', description:'Canonical nonnegative decimal uint256'},
    blockNumber: {type:'string', description:'Canonical nonnegative decimal uint256'},
    blockHash: {type:'string', description:'32-byte 0x hex block identifier'},
    source: {type:'object', additionalProperties:false, required:['summary'], properties:{summary:{type:'string', minLength:1, maxLength:512}}},
    accounts: {type:'array', minItems:1, maxItems:MAX_ACCOUNTS, items:{type:'object', additionalProperties:false, required:['address','code','balance','nonce','storage'], properties:{
      address:{type:'string'}, code:{type:'string'}, balance:{type:'string'}, nonce:{type:'string'},
      storage:{type:'array', maxItems:MAX_SLOTS, items:{type:'object',additionalProperties:false,required:['slot','value'],properties:{slot:{type:'string'},value:{type:'string'}}}}
    }}}
  }
};
function fail(path, why) { throw new Error(path + ': ' + why); }
function obj(v, keys, path) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) fail(path, 'expected object');
  const actual = Object.keys(v);
  for (const k of keys) if (!Object.hasOwn(v,k)) fail(path, 'missing ' + k);
  if (actual.some(k => !keys.includes(k))) fail(path, 'unknown field');
}
function decimal(v, path, max = (1n << 256n)-1n) {
  if (typeof v !== 'string' || v.length > 78 || !/^(0|[1-9][0-9]*)$(?![\s\S])/.test(v)) fail(path,'expected canonical decimal string');
  if (BigInt(v) > max) fail(path,'out of range');
  return v;
}
function hex(v, bytes, path) {
  if (typeof v !== 'string' || v.length !== 2 + bytes * 2 || !/^0x[0-9a-fA-F]*$(?![\s\S])/.test(v)) fail(path, 'expected ' + bytes + '-byte hex');
  return v.toLowerCase();
}
function makeFixture(input) {
  obj(input,['chainId','blockNumber','blockHash','source','accounts'],'input');
  const chainId = decimal(input.chainId,'chainId');
  const blockNumber = decimal(input.blockNumber,'blockNumber');
  const blockHash = hex(input.blockHash,32,'blockHash');
  obj(input.source,['summary'],'source');
  const summary = input.source.summary;
  if (typeof summary !== 'string' || summary.length < 1 || summary.length > 512 || !summary.trim() || /[\x00-\x1f\x7f]/.test(summary)) fail('source.summary','expected 1–512 printable characters');
  // Reject common credential-bearing forms, including percent-encoded URL delimiters.
  let inspected = summary;
  try { inspected = decodeURIComponent(summary); } catch { /* inspect the original text */ }
  if (/\bbearer\s+\S+/i.test(inspected) || /(?:[a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]+@/i.test(inspected) || /[?&;](?:access[_-]?token|refresh[_-]?token|id[_-]?token|token|api[_-]?key|apikey|secret|password|passwd|authorization|signature|sig|x-amz-signature|x-amz-credential)\s*=/i.test(inspected)) fail('source.summary','credential-like content is not allowed');
  if (!Array.isArray(input.accounts) || input.accounts.length < 1 || input.accounts.length > MAX_ACCOUNTS) fail('accounts','invalid count');
  let slots = 0, codeBytes = 0; const addresses = new Set();
  const accounts = input.accounts.map((a,i) => {
    const p = 'accounts['+i+']'; obj(a,['address','code','balance','nonce','storage'],p);
    const address = hex(a.address,20,p+'.address');
    if (addresses.has(address)) fail(p+'.address','duplicate address'); addresses.add(address);
    if (typeof a.code !== 'string' || a.code.length > 2+MAX_CODE*2 || !/^0x(?:[0-9a-fA-F]{2})*$(?![\s\S])/.test(a.code)) fail(p+'.code','expected even-length hex within size limit');
    codeBytes += (a.code.length-2)/2; if (codeBytes > MAX_TOTAL_CODE) fail('accounts','total code limit exceeded');
    const balance = decimal(a.balance,p+'.balance');
    const nonce = decimal(a.nonce,p+'.nonce',(1n<<64n)-1n);
    if (!Array.isArray(a.storage) || a.storage.length > MAX_SLOTS) fail(p+'.storage','invalid count');
    slots += a.storage.length; if (slots > MAX_TOTAL_SLOTS) fail('accounts','total storage limit exceeded');
    const seen = new Set();
    const storage = a.storage.map((s,j) => { const q=p+'.storage['+j+']'; obj(s,['slot','value'],q); const slot=hex(s.slot,32,q+'.slot'); const value=hex(s.value,32,q+'.value'); if(seen.has(slot)) fail(q+'.slot','duplicate slot'); seen.add(slot); return {slot,value}; });
    storage.sort((x,y)=>x.slot.localeCompare(y.slot));
    return {address,code:a.code.toLowerCase(),balance,nonce,storage};
  });
  accounts.sort((a,b)=>a.address.localeCompare(b.address));
  const payload = {chainId,blockNumber,blockHash,source:{summary},accounts};
  const digest = createHash('sha256').update(JSON.stringify(payload),'utf8').digest('hex');
  return {format:'web3-state-fixture/v1', trust:'caller-supplied-unverified', ...payload, canonicalPayloadSha256:digest};
}
const tool = {name:'create_state_fixture',description:'Organize explicit offline caller-supplied state into an unverified JSON fixture; no network access or execution.',inputSchema:schema};
function reply(id, result) { return {jsonrpc:'2.0',id,result}; }
function error(id,code,message) { return {jsonrpc:'2.0',id,error:{code,message}}; }
function handle(m) {
  if (!m || typeof m !== 'object' || Array.isArray(m) || m.jsonrpc !== '2.0' || typeof m.method !== 'string' || (Object.hasOwn(m,'id') && !(typeof m.id === 'string' || (typeof m.id === 'number' && Number.isSafeInteger(m.id)) || m.id === null))) return error(null,-32600,'Invalid Request');
  const hasId = Object.hasOwn(m,'id');
  if (!hasId) return null;
  if (m.method === 'initialize') {
    const requested=m.params && m.params.protocolVersion;
    return reply(m.id,{protocolVersion:PROTOCOLS.includes(requested)?requested:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'web3-state-fixture',version:'1.0.0'}});
  }
  if (m.method === 'ping') return reply(m.id,{});
  if (m.method === 'tools/list') return reply(m.id,{tools:[tool]});
  if (m.method === 'tools/call') {
    if (!m.params || m.params.name !== tool.name) return error(m.id,-32602,'Unknown tool');
    try { const fixture=makeFixture(m.params.arguments); return reply(m.id,{content:[{type:'text',text:JSON.stringify(fixture,null,2)}],structuredContent:fixture,isError:false}); }
    catch(e) { return reply(m.id,{content:[{type:'text',text:'Invalid fixture input: '+e.message}],isError:true}); }
  }
  return error(m.id,-32601,'Method not found');
}
async function serve(input, output) {
  const { once } = require('node:events');
  const buffer = Buffer.allocUnsafe(MAX_LINE);
  let size=0, dropping=false;
  async function emit(value) {
    if (value !== null && !output.write(JSON.stringify(value)+'\n')) await once(output, 'drain');
  }
  async function line() {
    let text;
    try { text=new TextDecoder('utf-8',{fatal:true}).decode(buffer.subarray(0,size)); }
    catch { await emit(error(null,-32700,'Invalid UTF-8')); return; }
    let m;
    try { m=JSON.parse(text); } catch { await emit(error(null,-32700,'Parse error')); return; }
    await emit(handle(m));
  }
  // The async iterator does not read another chunk while output is backpressured.
  for await (const chunk of input) {
    let start=0;
    while (start < chunk.length) {
      const end=chunk.indexOf(10,start);
      const stop=end===-1 ? chunk.length : end;
      const length=stop-start;
      if (!dropping) {
        if (size+length > MAX_LINE) { dropping=true; size=0; }
        else { chunk.copy(buffer,size,start,stop); size+=length; }
      }
      if (end!==-1) {
        if (dropping) await emit(error(null,-32600,'Request exceeds byte limit'));
        else await line();
        size=0; dropping=false; start=end+1;
      } else start=chunk.length;
    }
  }
  if (dropping) await emit(error(null,-32600,'Request exceeds byte limit'));
  else if (size) await emit(error(null,-32700,'Unterminated request'));
}
if (require.main === module) {
  serve(process.stdin,process.stdout).catch(() => { process.exitCode=1; });
}
module.exports={makeFixture,handle,serve,MAX_LINE};
