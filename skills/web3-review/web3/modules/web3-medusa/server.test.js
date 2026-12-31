'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {handle,validate,config,sandboxPlan,createServer}=require('./server');
const req=(id,method,params)=>({jsonrpc:'2.0',id,method,params});
test('strict content-only input and byte bounds',()=>{
 assert.equal(validate({source:'contract A {}'}),null);
 for(const v of [{source:'x',command:'id'},{source:''},{source:'x'.repeat(65537)},{source:'a\0b'},null,[]]) assert.ok(validate(v));
 assert.ok(validate({source:'中'.repeat(21846)}));
});
test('fixed budgets cannot be changed through tool arguments',async()=>{
 assert.equal(config.fuzzing.workers,1); assert.equal(config.fuzzing.callSequenceLength,20);
 const r=await handle(req(1,'tools/call',{name:'solidity_property_test',arguments:{source:'x',seed:9}}));
 assert.equal(r.result.isError,true);
});
test('MCP discovery, notifications and unknown methods',async()=>{
 assert.equal((await handle(req(1,'initialize',{}))).result.serverInfo.name,'web3-medusa');
 const list=await handle(req(2,'tools/list',{}));
 assert.equal(list.result.tools.length,1); assert.equal(list.result.tools[0].inputSchema.additionalProperties,false);
 assert.equal(await handle({jsonrpc:'2.0',method:'notifications/initialized'}),null);
 assert.equal((await handle(req(3,'nope'))).error.code,-32601);
});
test('sandbox mounts only selected toolchains and injects files via descriptors',()=>{
 const root='/trusted/web3-extension', source='contract Secret {}';
 const {args,files}=sandboxPlan(root,source,'2',['/usr']);
 const binds=[];for(let i=0;i<args.length;i++)if(args[i]==='--ro-bind')binds.push([args[i+1],args[i+2]]);
 assert.deepEqual(binds,[['/usr','/usr'],...['medusa-v1.5.1','foundry-v1.10.1','solc-0.8.30','slither-0.11.6'].map((n,i)=>[require('node:path').join(root,'toolchains',n),'/tools/'+['medusa','foundry','solc','slither'][i]])]);
 assert.ok(!args.includes('--bind'));assert.ok(!args.includes(root));assert.ok(!args.includes(source));
 assert.deepEqual(files.map(f=>f[0]),['/tmp/work/src/Input.sol','/tmp/work/medusa.json','/tmp/work/foundry.toml','/tmp/work/bin/crytic-compile','/tmp/work/bin/slither']);
 assert.equal(args.filter(a=>a==='--file').length,5);assert.equal(files[0][1],source);
 assert.match(files[3][1],/-m crytic_compile/);assert.match(files[4][1],/-m slither/);assert.equal(files[3][2],0o755);
});
test('non-Linux fails closed before running source',async()=>{
 if(process.platform==='linux') return;
 const r=await handle(req(4,'tools/call',{name:'solidity_property_test',arguments:{source:'contract A {}'}}));
 assert.equal(r.result.isError,true); assert.match(r.result.content[0].text,/Linux/);
});
test('stdio recovers after malformed and oversized lines',async()=>{
 const p=spawn(process.execPath,['server.js'],{cwd:__dirname}); let out='';p.stdout.setEncoding('utf8');p.stdout.on('data',s=>out+=s);
 p.stdin.end('{bad}\n'+ 'x'.repeat(100001)+'\n'+JSON.stringify(req(8,'ping',{}))+'\n');
 await new Promise((resolve,reject)=>{p.on('error',reject);p.on('close',resolve)});
 const rows=out.trim().split('\n').map(JSON.parse); assert.equal(rows.length,3); assert.equal(rows[0].error.code,-32700); assert.equal(rows[1].error.code,-32600); assert.equal(rows[2].id,8);
});

test('stdout backpressure pauses input until drain', async () => {
  const {PassThrough, Writable}=require('node:stream');
  const input=new PassThrough(); let finish, writes=0; const received=[];
  const output=new Writable({highWaterMark:1, write(data, encoding, callback) { writes++; received.push(JSON.parse(data)); finish=callback; }});
  createServer({input, output});
  input.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2024-11-05'}})+'\n'+JSON.stringify({jsonrpc:'2.0',id:2,method:'ping'})+'\n');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(input.isPaused(),true); assert.equal(writes,1);
  finish(); await new Promise(resolve=>setImmediate(resolve));
  assert.equal(writes,2); assert.equal(received[1].id,2); finish();
});

test('oversized input chunk closes the transport', async () => {
  const {PassThrough}=require('node:stream');
  const input=new PassThrough(), output=new PassThrough(); output.resume();
  createServer({input,output});
  input.write(Buffer.alloc(4*1024*1024+1, 120));
  assert.equal(input.destroyed,true);
});
