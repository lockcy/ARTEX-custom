'use strict';
const test=require('node:test'), assert=require('node:assert/strict');
const {spawnSync}=require('node:child_process');
const {makeFixture,MAX_LINE}=require('./server');
const h=(n,c='0')=>'0x'+c.repeat(n*2);
function sample(){return {chainId:'1',blockNumber:'20',blockHash:h(32,'a'),source:{summary:'offline capture by caller'},accounts:[{address:h(20,'b'),code:'0x6000',balance:'0',nonce:'1',storage:[{slot:h(32),value:h(32,'f')}]}]};}
function run(lines){const r=spawnSync(process.execPath,['server.js'],{cwd:__dirname,input:lines,maxBuffer:5*1024*1024}); assert.equal(r.status,0,r.stderr.toString()); return r.stdout.toString().trim().split('\n').filter(Boolean).map(JSON.parse);}
test('preserves fields, normalizes and computes deterministic evidence digest',()=>{const a=sample(); const f=makeFixture(a); assert.equal(f.accounts[0].storage[0].value,h(32,'f')); assert.equal(f.source.summary,a.source.summary); assert.equal(f.trust,'caller-supplied-unverified'); assert.match(f.canonicalPayloadSha256,/^[a-f0-9]{64}$/); assert.deepEqual(makeFixture(a),f); a.accounts[0].balance='1'; assert.notEqual(makeFixture(a).canonicalPayloadSha256,f.canonicalPayloadSha256);});
test('requires explicit state and rejects malformed fields',()=>{for(const k of ['address','code','balance','nonce','storage']) {const a=sample(); delete a.accounts[0][k]; assert.throws(()=>makeFixture(a));} for(const k of ['chainId','blockNumber','blockHash','source','accounts']) {const a=sample(); delete a[k]; assert.throws(()=>makeFixture(a));} for(const [key,value] of [['code','0x1'],['balance','01'],['nonce','18446744073709551616'],['address','0x12'],['storage',null]]) {const a=sample();a.accounts[0][key]=value;assert.throws(()=>makeFixture(a));} const a=sample();a.extra=true;assert.throws(()=>makeFixture(a));});
test('rejects duplicates and resource excess',()=>{let a=sample();a.accounts.push({...a.accounts[0],address:a.accounts[0].address.toUpperCase().replace('0X','0x')});assert.throws(()=>makeFixture(a));a=sample();a.accounts[0].storage.push({...a.accounts[0].storage[0]});assert.throws(()=>makeFixture(a));a=sample();a.accounts[0].code='0x'+'aa'.repeat(24577);assert.throws(()=>makeFixture(a));a=sample();a.accounts[0].storage=Array.from({length:257},(_,i)=>({slot:'0x'+i.toString(16).padStart(64,'0'),value:h(32)}));assert.throws(()=>makeFixture(a));});
test('stdio handles lifecycle, discovery, tool calls, malformed input and notifications',()=>{const msgs=[{jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-06-18'}},{jsonrpc:'2.0',method:'notifications/initialized'},{jsonrpc:'2.0',id:2,method:'tools/list'},{jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'create_state_fixture',arguments:sample()}},{jsonrpc:'2.0',id:4,method:'tools/call',params:{name:'create_state_fixture',arguments:{}}}]; const out=run(msgs.map(JSON.stringify).join('\n')+'\n'+'{bad}\n');assert.equal(out.length,5);assert.equal(out[0].result.protocolVersion,'2025-06-18');assert.equal(out[1].result.tools[0].name,'create_state_fixture');assert.equal(out[2].result.structuredContent.accounts[0].balance,'0');assert.equal(out[3].result.isError,true);assert.equal(out[4].error.code,-32700);});
test('oversized line is discarded and subsequent requests work',()=>{const out=run('x'.repeat(MAX_LINE+1)+'\n'+JSON.stringify({jsonrpc:'2.0',id:1,method:'ping'})+'\n');assert.equal(out[0].error.code,-32600);assert.equal(out[1].id,1);});

test('rejects common credentials in source summary',()=>{for(const text of ['Bearer secret','https://user:pass@example.com/path','https://example.com/?api_key=secret','https://example.com/?access%5Ftoken=secret']) {const a=sample();a.source.summary=text;assert.throws(()=>makeFixture(a),/credential-like/);} const a=sample();a.source.summary='offline archive https://example.com/data?block=20';assert.equal(makeFixture(a).source.summary,a.source.summary);});
test('rejects all terminal line separators in numeric, fixed hex and code fields',()=>{
  const fields=[
    ['chainId',a=>a,'chainId'],['blockNumber',a=>a,'blockNumber'],
    ['balance',a=>a.accounts[0],'balance'],['nonce',a=>a.accounts[0],'nonce'],
    ['blockHash',a=>a,'blockHash'],['address',a=>a.accounts[0],'address'],
    ['slot',a=>a.accounts[0].storage[0],'slot'],['value',a=>a.accounts[0].storage[0],'value'],
    ['code',a=>a.accounts[0],'code']
  ];
  for(const separator of ['\n','\r','\u2028','\u2029']) for(const [name,select,key] of fields){
    const a=sample(), target=select(a); target[key]+=separator;
    assert.throws(()=>makeFixture(a),undefined,name+' appended '+JSON.stringify(separator));
    if(['blockHash','address','slot','value'].includes(name)){
      const b=sample(), fixed=select(b); fixed[key]=fixed[key].slice(0,-1)+separator;
      assert.throws(()=>makeFixture(b),undefined,name+' same length '+JSON.stringify(separator));
    }
  }
});
test('state fixture roundtrips directly through sibling bridge',()=>{
  const {build}=require('../web3-fixture-bridge/bridge');
  const input=sample(); input.blockHash=h(32,'A'); input.accounts[0].address=h(20,'B');
  input.accounts[0].code='0xABCD'; input.accounts[0].storage[0].value=h(32,'F');
  const fixture=makeFixture(input), result=build(JSON.parse(JSON.stringify(fixture)));
  assert.deepEqual(result,build(fixture));
  assert.equal(fixture.blockHash,h(32,'a')); assert.equal(fixture.accounts[0].code,'0xabcd');
  assert.match(result.tests[0].content,/vm\.chainId\(1\)/);
  assert.ok(result.tests[0].content.includes('hex"abcd"'));
  assert.ok(result.tests[0].content.includes('bytes32(hex"'+h(32,'f').slice(2)+'")'));
});
test('fragmented input remains bounded and processes following request',async()=>{const {serve}=require('./server'); const {Readable,Writable}=require('node:stream'); let output=''; async function* fragments(){for(let i=0;i<MAX_LINE+1;i++) yield Buffer.from('x'); yield Buffer.from('\n'+JSON.stringify({jsonrpc:'2.0',id:8,method:'ping'})+'\n');} const sink=new Writable({write(chunk,encoding,cb){output+=chunk;cb();}}); await serve(Readable.from(fragments()),sink);const responses=output.trim().split('\n').map(JSON.parse);assert.equal(responses[0].error.code,-32600);assert.equal(responses[1].id,8);});
test('backpressure stops processing within a chunk until drain',async()=>{const {serve}=require('./server'); const {Readable,Writable}=require('node:stream');let callbacks=[], responses=[];const sink=new Writable({highWaterMark:1,write(chunk,enc,cb){responses.push(JSON.parse(chunk.toString()));callbacks.push(cb);}});const input=Readable.from([Buffer.from([1,2,3].map(id=>JSON.stringify({jsonrpc:'2.0',id,method:'ping'})).join('\n')+'\n')]);const done=serve(input,sink);await new Promise(setImmediate);assert.equal(responses.length,1);callbacks.shift()();await new Promise(setImmediate);assert.equal(responses.length,2);callbacks.shift()();await new Promise(setImmediate);assert.equal(responses.length,3);callbacks.shift()();await done;assert.deepEqual(responses.map(x=>x.id),[1,2,3]);});
