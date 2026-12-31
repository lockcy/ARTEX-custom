import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { configure } from '../lib/registry.mjs';
import { catalog } from '../lib/catalog.mjs';
const root = fileURLToPath(new URL('../', import.meta.url));
const dir = await mkdtemp(path.join(os.tmpdir(), 'artex-web3-smoke-'));
const configured = await configure({version:1}, path.join(dir, 'configured'));
const expected=catalog().modules.filter(m=>m.defaultEnabled);
assert.equal(configured.moduleCount,expected.length);
const registry = configured.registryFile;
const child = spawn(process.execPath, [path.join(root,'gateway/src/cli.mjs'),'--registry',registry], { env:{}, stdio:['pipe','pipe','pipe'], windowsHide:true, shell:false });
let buffer = ''; let id = 0; const pending = new Map();
const aborted = reason => { for (const p of pending.values()) { clearTimeout(p.timer); p.reject(new Error(reason)); } pending.clear(); };
child.stdout.setEncoding('utf8');
child.stdout.on('data', chunk => { buffer += chunk; let n; while ((n = buffer.indexOf('\n')) >= 0) { const line=buffer.slice(0,n); buffer=buffer.slice(n+1); let m; try {m=JSON.parse(line);} catch { aborted('Invalid gateway output'); continue; } const p=pending.get(m.id); if (p) {clearTimeout(p.timer);pending.delete(m.id);m.error?p.reject(new Error('MCP error')):p.resolve(m.result);} } });
child.stderr.resume();
child.once('error', () => aborted('Gateway could not start'));
child.once('exit', () => aborted('Gateway exited'));
function request(method, params) { const requestId=++id; return new Promise((resolve,reject)=> { const timer=setTimeout(()=>{pending.delete(requestId);reject(new Error('Bounded smoke timeout'));},15000);pending.set(requestId,{resolve,reject,timer});child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:requestId,method,params})+'\n'); }); }
try {
  const init=await request('initialize',{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'artex-web3-smoke',version:'0.2.0'}});
  assert.equal(init.protocolVersion,'2024-11-05');
  child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n');
  const top=await request('tools/list',{});assert.deepEqual(top.tools.map(t=>t.name),['catalog','describe','execute']);
  const catalog=await request('tools/call',{name:'catalog',arguments:{}});assert.notEqual(catalog.isError,true);
  const inventory=JSON.parse(catalog.content.find(b=>b.type==='text').text);assert.equal(inventory.modules.length,expected.length);
  for (const module of inventory.modules) {
    const described=await request('tools/call',{name:'describe',arguments:{module:module.name}});assert.notEqual(described.isError,true);
    const actual=JSON.parse(described.content.find(b=>b.type==='text').text);const contract=expected.find(x=>x.id===module.name);assert.ok(contract);assert.equal(actual.tools.length,contract.tools.length);assert.deepEqual(actual.tools.map(t=>t.raw_name).sort(),contract.tools.map(t=>t.raw).sort());assert.ok(actual.tools.every(t=>t.inputSchema.type==='object'));
  }
  const text=await readFile(path.join(root,'examples/offline-text.txt'),'utf8');
  const result=await request('tools/call',{name:'execute',arguments:{tool_name:'mcp__web3_offline__extract_candidates',arguments:{text}}});
  assert.notEqual(result.isError,true);assert.ok(result.content.some(b=>b.type==='text'&&b.text.includes('0x1111111111111111111111111111111111111111')));
  const checks=[
    ['mcp__web3_solana__inspect_solana_account',{pubkey:'11111111111111111111111111111111',owner:'11111111111111111111111111111111',executable:false,lamports:'18446744073709551615',base64data:'',context:{cluster:'synthetic',slot:'1',commitment:'finalized'}}],
    ['mcp__web3_tron__inspect_tron_address',{format:'hex21',value:'41'+'11'.repeat(20)}],
    ['mcp__web3_cosmos__inspect_wasm_artifact',{wasm_base64:'AGFzbQEAAAA='}],
    ['mcp__web3_node_review__inspect_node_configuration',{configuration:{family:'generic',endpoints:[]}}]
  ];
  for(const [tool_name,args]of checks){const checked=await request('tools/call',{name:'execute',arguments:{tool_name,arguments:args}});assert.notEqual(checked.isError,true,tool_name+': '+JSON.stringify(checked));}
  console.log('Offline MCP smoke passed: generated default registry -> initialize -> catalog -> all selected actual schemas -> extractor and four multi-chain/node supplied-input tools. No network or model call.');
} finally {
  child.stdin.end();
  if (child.exitCode === null && child.signalCode === null) await new Promise(resolve=>{const timer=setTimeout(()=>{child.kill();resolve();},3000);child.once('close',()=>{clearTimeout(timer);resolve();});});
  await rm(dir,{recursive:true,force:true});
}
