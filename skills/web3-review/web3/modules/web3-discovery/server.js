#!/usr/bin/env node
import { discover } from './discovery.js';
let busy = false;
const send = obj => process.stdout.write(JSON.stringify(obj) + '\n');
const error = (id, code, message) => send({jsonrpc:'2.0',id,error:{code,message}});
async function handleLine(line) {
  let msg;
  try { if (Buffer.byteLength(line) > 16384) throw new Error(); msg = JSON.parse(line); } catch { error(null,-32700,'Invalid JSON'); return; }
  if (!msg || Array.isArray(msg) || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') { error(msg?.id ?? null,-32600,'Invalid request'); return; }
  if (!Object.hasOwn(msg,'id')) return;
  const {id,method,params} = msg;
  if (method === 'initialize') { send({jsonrpc:'2.0',id,result:{protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'web3-discovery',version:'1.0.0'}}}); return; }
  if (method === 'ping') { send({jsonrpc:'2.0',id,result:{}}); return; }
  if (method === 'tools/list') { send({jsonrpc:'2.0',id,result:{tools:[{name:'discover',description:'Passively inspect one explicit public HTTPS HTML or JavaScript resource; candidates are not visited.',inputSchema:{type:'object',properties:{url:{type:'string'}},required:['url'],additionalProperties:false}}]}}); return; }
  if (method !== 'tools/call') { error(id,-32601,'Method not found'); return; }
  const args = params?.arguments;
  if (params?.name !== 'discover' || !args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length !== 1 || typeof args.url !== 'string') { error(id,-32602,'Expected exactly one URL'); return; }
  if (busy) { error(id,-32000,'A discovery request is already in progress'); return; }
  busy = true;
  try { const result = await discover(args.url); send({jsonrpc:'2.0',id,result:{content:[{type:'text',text:JSON.stringify(result)}]}}); }
  catch (e) { send({jsonrpc:'2.0',id,result:{isError:true,content:[{type:'text',text:e.message}]}}); }
  finally { busy = false; }
}

// Frame raw bytes before decoding so a missing newline cannot grow memory without bound.
const maxLineBytes = 16384;
const lineBuffer = Buffer.allocUnsafe(maxLineBytes);
let lineLength = 0, discarding = false, afterCR = false;
function finishLine() {
  if (discarding) error(null,-32700,'Invalid JSON');
  else handleLine(lineBuffer.toString('utf8', 0, lineLength));
  lineLength = 0;
  discarding = false;
}
process.stdin.on('data', chunk => {
  let start = 0;
  if (afterCR && chunk.length) {
    if (chunk[0] === 10) start = 1;
    afterCR = false;
  }
  while (start < chunk.length) {
    let end = start;
    while (end < chunk.length && chunk[end] !== 10 && chunk[end] !== 13) end++;
    const length = end - start;
    if (!discarding) {
      if (lineLength + length > maxLineBytes) discarding = true;
      else { chunk.copy(lineBuffer, lineLength, start, end); lineLength += length; }
    }
    if (end === chunk.length) break;
    finishLine();
    if (chunk[end] === 13) {
      afterCR = true;
      if (end + 1 < chunk.length) {
        afterCR = false;
        if (chunk[end + 1] === 10) end++;
      }
    }
    start = end + 1;
  }
});
process.stdin.on('end', () => {
  if (discarding || lineLength) finishLine();
});
