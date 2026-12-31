'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');

// Stub the core in the child process without creating or replacing graph.js.
const bootstrap = `const M=require('module');const orig=M._load;M._load=function(s,p,...rest){if(s==='./graph' && p.filename.endsWith('server.js'))return {validateGraph(g){if(g.bad) throw Error('private '+ 'x'.repeat(10000))},mergeGraphs(gs){return {received:gs}}};return orig.call(this,s,p,...rest)};require('./server').start()`;
function run(input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--max-old-space-size=128', '-e', bootstrap], { cwd: __dirname, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', c => { stdout += c; }); child.stderr.on('data', c => { stderr += c; });
    child.on('error', reject); child.on('close', code => { if (code !== 0) reject(new Error(stderr)); else resolve(stdout.trim().split('\n').filter(Boolean).map(JSON.parse)); });
    child.stdin.end(input);
  });
}
const req = (id, method, params) => JSON.stringify({ jsonrpc:'2.0', id, method, params }) + '\n';
test('initializes, lists one tool, calls it and ignores notifications', async () => {
  const input = req(1,'initialize',{protocolVersion:'2024-11-05'}) + JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n' + req(2,'tools/list',{}) + req(3,'tools/call',{name:'merge_evidence_graphs',arguments:{graphs:[{nodes:[],edges:[],evidence:[]}]}});
  const out = await run(input);
  assert.equal(out.length, 3); assert.equal(out[0].result.protocolVersion, '2024-11-05');
  assert.deepEqual(out[1].result.tools.map(t=>t.name), ['merge_evidence_graphs']);
  assert.deepEqual(JSON.parse(out[2].result.content[0].text), {received:[{nodes:[],edges:[],evidence:[]}]});
});
test('bounds tool input and hides core error details', async () => {
  const call = graphs => req(1,'tools/call',{name:'merge_evidence_graphs',arguments:{graphs}});
  const out = await run(call([{bad:true}]) + call(Array(33).fill({})) + call([{nodes:Array(10001).fill(0)}]));
  for (const r of out) { assert.equal(r.result.isError, true); assert.ok(r.result.content[0].text.length <= 512); assert.doesNotMatch(r.result.content[0].text,/private/); }
});
test('rejects malformed and oversized lines then continues', async () => {
  const out = await run('{bad}\n' + 'x'.repeat(1024*1024+1) + '\n' + req(7,'ping',{}));
  assert.equal(out[0].error.code, -32700); assert.equal(out[1].error.code, -32700); assert.deepEqual(out[2].result, {});
});
test('rejects unsupported methods and malformed requests', async () => {
  const out = await run(req(1,'initialize',{protocolVersion:'2025-01-01'}) + req(2,'other',{}) + '[]\n');
  assert.equal(out[0].error.code,-32602); assert.equal(out[1].error.code,-32601); assert.equal(out[2].error.code,-32600);
});
