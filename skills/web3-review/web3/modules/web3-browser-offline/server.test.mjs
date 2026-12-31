import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { validate, argumentsFor, createWriter } from './server.mjs';
import { acquire, supervise } from './supervisor.mjs';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

test('input only accepts bounded html', () => {
  assert.equal(validate({html:'<b>x</b>'}),true);
  assert.equal(validate({html:'x',url:'https://example.org'}),false);
  assert.equal(validate({html:'😀'.repeat(50001)}),false);
  assert.equal(validate({html:1}),false);
});
test('fixed command enforces namespace and mounts without shell', () => {
  const args = argumentsFor('/trusted/root', '/trusted/node26');
  for (const flag of ['--unshare-net','--unshare-user','--unshare-pid','--die-with-parent','--clearenv','--tmpfs']) assert.ok(args.includes(flag));
  assert.equal(args[0],'-n');
  assert.ok(args.includes('--nproc=4096'));
  assert.match(args[1], /[\\/]trusted[\\/]root[\\/]\.web3-browser-offline\.lock$/);
  assert.equal(args[args.indexOf('--ro-bind')+1],'/usr');
  assert.ok(args.includes('/trusted/root'));
  assert.ok(!args.includes('--no-sandbox'));
  const binding=args.indexOf('/trusted/node26');assert.ok(binding>0);assert.equal(args[binding-1],'--ro-bind');assert.equal(args[binding+1],'/usr/bin/node');
  assert.throws(()=>argumentsFor('/trusted/root','relative-node'));
});
test('stdio protocol and invalid parameters', async () => {
  const p = spawn(process.execPath,['server.mjs'],{cwd:new URL('.',import.meta.url),stdio:['pipe','pipe','pipe']});
  let data=''; p.stdout.setEncoding('utf8'); p.stdout.on('data', c=>data+=c);
  p.stdin.end(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})+'\n'+JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'render_html',arguments:{html:'x',url:'x'}}})+'\n');
  await new Promise((resolve,reject)=>{p.on('error',reject);p.on('close',resolve)});
  const rows=data.trim().split('\n').map(JSON.parse);
  assert.equal(rows.length,2);
  assert.equal(rows[0].result.tools[0].name,'render_html');
  assert.equal(rows[1].error.code,-32602);
});
test('writer serializes output while the stream applies backpressure', async () => {
  const callbacks=[], chunks=[];
  const stream={destroyed:false, write(line,cb){ chunks.push(line); callbacks.push(cb); return false; }};
  const send=createWriter(stream,()=>{});
  const first=send({id:1}), second=send({id:2});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(chunks.length,1); callbacks.shift()(); await first;
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(chunks.length,2); callbacks.shift()(); await second;
  assert.deepEqual(chunks.map(JSON.parse),[{id:1},{id:2}]);
});
test('initialize negotiates known versions and advertises a supported fallback', async () => {
  const p=spawn(process.execPath,['server.mjs'],{cwd:new URL('.',import.meta.url),stdio:['pipe','pipe','pipe']});
  let data=''; p.stdout.setEncoding('utf8'); p.stdout.on('data',c=>data+=c);
  for (const [id,v] of [[1,'2024-11-05'],[2,'2025-03-26'],[3,'2025-06-18'],[4,'unknown']])
    p.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method:'initialize',params:{protocolVersion:v}})+'\n');
  p.stdin.end(); await new Promise((resolve,reject)=>{p.on('error',reject);p.on('close',resolve)});
  assert.deepEqual(data.trim().split('\n').map(x=>JSON.parse(x).result.protocolVersion),['2024-11-05','2025-03-26','2025-06-18','2025-06-18']);
});
