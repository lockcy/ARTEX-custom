'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {PassThrough} = require('node:stream');
const {validate, createServer} = require('./server');
test('rejects paths, imports, wrong types and oversized data', () => {
  for (const args of [{source:'/etc/passwd'}, {source:'C:\\foo.sol'}, {source:'foo.sol'}, {source:'import "x.sol";'}, {source:3}, {source:'x', path:'x'}, {source:'x'.repeat(131073)}, {source:'a\0b'}]) assert.throws(() => validate(args));
  assert.equal(validate({source:'contract Test {}'}), 'contract Test {}');
});
test('MCP initializes, lists and calls the sole tool', async () => {
  const input = new PassThrough(), output = new PassThrough();
  const messages=[]; let buffer=''; output.on('data', b => { buffer+=b; let p; while ((p=buffer.indexOf('\n'))>=0) { messages.push(JSON.parse(buffer.slice(0,p))); buffer=buffer.slice(p+1); } });
  const server=createServer({input,output,config:{},runner:async source => ({success:true,results:{source}})});
  await server.handle({jsonrpc:'2.0',id:1,method:'tools/list'});
  await server.handle({jsonrpc:'2.0',id:2,method:'initialize',params:{protocolVersion:'2024-11-05'}});
  await server.handle({jsonrpc:'2.0',method:'notifications/initialized'});
  await server.handle({jsonrpc:'2.0',id:3,method:'tools/list'});
  await server.handle({jsonrpc:'2.0',id:4,method:'tools/call',params:{name:'analyze_solidity_source',arguments:{source:'contract A {}'}}});
  await server.handle({jsonrpc:'2.0',id:5,method:'tools/call',params:{name:'analyze_solidity_source',arguments:{source:'import "x";'}}});
  assert.equal(messages[0].error.code,-32002); assert.equal(messages[1].result.protocolVersion,'2024-11-05');
  assert.equal(messages[2].result.tools[0].name,'analyze_solidity_source');
  assert.equal(JSON.parse(messages[3].result.content[0].text).results.source,'contract A {}');
  assert.equal(messages[4].error.code,-32602); assert.equal(messages.length,5);
});
test('stdio line framing handles invalid JSON and tool errors', async () => {
  const input = new PassThrough(), output = new PassThrough(); let text=''; output.on('data', b => text+=b);
  createServer({input,output,config:{},runner:async () => { throw Error('secret'); }});
  input.write('bad\n'+JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2024-11-05'}})+'\n');
  input.write(JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'analyze_solidity_source',arguments:{source:'contract A {}'}}})+'\n');
  await new Promise(resolve=>setImmediate(resolve)); const messages=text.trim().split('\n').map(JSON.parse);
  assert.equal(messages[0].error.code,-32700); assert.equal(messages[2].result.isError,true); assert.ok(!text.includes('secret'));
});

test('stdout backpressure pauses input until drain', async () => {
  const {PassThrough, Writable}=require('node:stream');
  const input=new PassThrough(); let finish, writes=0; const received=[];
  const output=new Writable({highWaterMark:1, write(data, encoding, callback) { writes++; received.push(JSON.parse(data)); finish=callback; }});
  createServer({input, output, config:{}});
  input.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2024-11-05'}})+'\n'+JSON.stringify({jsonrpc:'2.0',id:2,method:'ping'})+'\n');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(input.isPaused(),true); assert.equal(writes,1);
  finish(); await new Promise(resolve=>setImmediate(resolve));
  assert.equal(writes,2); assert.equal(received[1].id,2); finish();
});

test('oversized input chunk closes the transport', async () => {
  const {PassThrough}=require('node:stream');
  const input=new PassThrough(), output=new PassThrough(); output.resume();
  createServer({input,output,config:{}});
  input.write(Buffer.alloc(4*1024*1024+1, 120));
  assert.equal(input.destroyed,true);
});
