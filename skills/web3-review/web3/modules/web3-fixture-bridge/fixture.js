#!/usr/bin/env node
'use strict';
const { createHash } = require('node:crypto');

const MAX_ACCOUNTS = 64, MAX_SLOTS = 256, MAX_TOTAL_SLOTS = 2048, MAX_CODE = 24576, MAX_TOTAL_CODE = 131072;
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
module.exports={makeFixture,schema};
