import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { acquire, supervise, createShutdownController } from './supervisor.mjs';
function child() { const c = new EventEmitter(); c.stdout = new PassThrough(); return c; }
test('timeout holds lease until close, even after reporting unconfirmed cleanup', async () => {
  const c=child(), release=acquire(); let kills=0;
  const p=supervise(c,release,{timeLimit:5,cleanupLimit:10,kill:()=>kills++});
  await assert.rejects(p,/cleanup not confirmed/);
  assert.equal(kills,1); assert.throws(()=>acquire(),/busy/);
  c.emit('close',null,'SIGKILL');
  const next=acquire(); next();
});
test('output limit waits for close before rejection and lease release', async () => {
  const c=child(), release=acquire(); let kills=0, settled=false;
  const p=supervise(c,release,{timeLimit:1000,cleanupLimit:1000,outputLimit:3,kill:()=>kills++});
  p.catch(()=>{settled=true});
  c.stdout.write('1234');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(kills,1); assert.equal(settled,false); assert.throws(()=>acquire(),/busy/);
  c.emit('close',null,'SIGKILL'); await assert.rejects(p,/output limit/);
  const next=acquire(); next();
});
test('normal close releases lease and returns output', async () => {
  const c=child(), release=acquire();
  const p=supervise(c,release,{kill:()=>{}}); c.stdout.write('ok'); c.emit('close',0,null);
  assert.equal((await p).stdout,'ok'); const next=acquire(); next();
});
test('shutdown kills once and remains pending after cleanup timeout until close', async () => {
  const c=child(), shutdown=createShutdownController(), release=acquire(); let kills=0, done=false;
  const request=supervise(c,release,{shutdown,kill:()=>kills++,cleanupLimit:5});
  const stopping=shutdown.shutdown().then(()=>{done=true});
  shutdown.shutdown();
  await assert.rejects(request,/cleanup not confirmed/);
  assert.equal(kills,1); assert.equal(done,false); assert.throws(()=>acquire(),/busy/);
  c.emit('close',null,'SIGKILL'); await stopping;
  assert.equal(done,true); const next=acquire(); next();
});
