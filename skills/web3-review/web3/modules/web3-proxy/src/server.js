import { once } from 'node:events';
import { TextDecoder } from 'node:util';
import { inspect } from './decoder.js';
const schema = { type: 'object', additionalProperties: false, required: ['chainId','contractAddress','block','code','storage'], properties: {
  chainId: { type:'string', description:'Non-negative decimal or canonical 0x quantity' }, contractAddress: { type:'string', description:'20-byte 0x hex address' },
  block: { oneOf:[{type:'object',additionalProperties:false,required:['number'],properties:{number:{type:'string'}}},{type:'object',additionalProperties:false,required:['hash'],properties:{hash:{type:'string'}}}] },
  code: { type:'string', description:'0x-prefixed even-length code bytes' }, storage: { type:'object', additionalProperties:false, required:['implementation','admin','beacon'], properties: Object.fromEntries(['implementation','admin','beacon'].map(k=>[k,{type:['string','null'],description:'32-byte RPC storage value or null if unavailable'}])) }
} };
async function response(id, result, error) {
  if (!process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,...(error ? {error} : {result})})+'\n')) await once(process.stdout, 'drain');
}
function handle(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || (Object.hasOwn(msg,'id') && !(msg.id === null || typeof msg.id === 'string' || (typeof msg.id === 'number' && Number.isInteger(msg.id))))) return response(null, null, {code:-32600,message:'Invalid Request'});
  if (!Object.hasOwn(msg,'id')) return;
  if (msg.method === 'initialize') return response(msg.id, {protocolVersion: ['2024-11-05','2025-03-26','2025-06-18'].includes(msg.params?.protocolVersion) ? msg.params.protocolVersion : '2024-11-05',capabilities:{tools:{}},serverInfo:{name:'web3-proxy-offline',version:'1.0.0'}});
  if (msg.method === 'ping') return response(msg.id, {});
  if (msg.method === 'tools/list') return response(msg.id, {tools:[{name:'inspect_eip1967',description:'Offline decode of caller-supplied EIP-1967 storage values',inputSchema:schema}]});
  if (msg.method === 'tools/call') {
    if (msg.params?.name !== 'inspect_eip1967') return response(msg.id,null,{code:-32602,message:'Unknown tool'});
    try { const output=inspect(msg.params.arguments); return response(msg.id,{content:[{type:'text',text:JSON.stringify(output)}],structuredContent:output}); }
    catch (err) { return response(msg.id,{isError:true,content:[{type:'text',text:err.message}]}); }
  }
  response(msg.id,null,{code:-32601,message:'Method not found'});
}
const MAX_LINE = 1024 * 1024;
const utf8 = new TextDecoder('utf-8', {fatal:true});
async function main() {
  let parts = [], size = 0, discarding = false;
  async function finishLine() {
    if (discarding) { discarding = false; return; }
    const line = Buffer.concat(parts, size); parts = []; size = 0;
    let msg;
    try { msg = JSON.parse(utf8.decode(line)); }
    catch { await response(null,null,{code:-32700,message:'Parse error'}); return; }
    await handle(msg);
  }
  for await (const chunk of process.stdin) {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline;
      const segment = chunk.subarray(start, end);
      if (!discarding) {
        if (size + segment.length > MAX_LINE) {
          parts = []; size = 0; discarding = true;
          await response(null,null,{code:-32600,message:'Input line exceeds 1 MiB'});
        } else { parts.push(segment); size += segment.length; }
      }
      if (newline < 0) break;
      await finishLine();
      start = newline + 1;
    }
  }
  if (size > 0 || discarding) await finishLine();
}
main().catch(() => { process.exitCode = 1; });
