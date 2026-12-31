import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { discover, isPublicAddress, validateUrl, extractCandidates, MAX_BYTES } from './discovery.js';
const publicDns = async () => [{address:'8.8.8.8',family:4}];
function fakeRequest({status=200,headers={'content-type':'text/html'},chunks=[Buffer.from('<p>ok</p>')], inspect=()=>{}} = {}) {
  return (options, callback) => {
    inspect(options);
    const req = new EventEmitter();
    req.end = () => queueMicrotask(() => {
      const res = new EventEmitter(); res.statusCode=status; res.headers=headers; res.destroy=()=>{};
      callback(res);
      for (const chunk of chunks) res.emit('data',chunk);
      res.emit('end');
    });
    return req;
  };
}
test('blocks private, special, mapped and invalid addresses', () => {
  for (const ip of ['127.0.0.1','10.1.2.3','172.31.0.1','192.168.2.1','169.254.1.2','100.64.0.1','168.63.129.16','100.100.100.200','::1','::','fc00::1','fd12::1','fe80::1','::ffff:127.0.0.1','2001:db8::1','2002:0808:0808::1','bad']) assert.equal(isPublicAddress(ip),false,ip);
  for (const ip of ['8.8.8.8','1.1.1.1','2606:4700:4700::1111']) assert.equal(isPublicAddress(ip),true,ip);
});
test('validates URL and credentials including empty userinfo', () => {
  for (const u of ['http://example.com','https://user:pass@example.com','https://@example.com','https://example.com:444/','https://[::1]/']) {
    if (u.includes('[::1]')) continue;
    assert.throws(() => validateUrl(u),u);
  }
  assert.equal(validateUrl('https://example.com:443/a#b').href,'https://example.com/a');
});
test('rejects any unsafe or malformed DNS answer before request', async () => {
  for (const records of [[{address:'8.8.8.8',family:4},{address:'fd00::1',family:6}],[{address:'127.0.0.1',family:4}],[{address:'8.8.8.8',family:6}],[]]) {
    let called=false;
    await assert.rejects(discover('https://example.com/',{lookup:async()=>records,request:()=>{called=true;}}));
    assert.equal(called,false);
  }
  await assert.rejects(discover('https://[::1]/',{request:()=>{throw Error('unexpected');}}));
});
test('pins verified DNS result and uses only GET 443', async () => {
  let dnsCalls=0;
  const result=await discover('https://example.com/a',{lookup:async()=>{dnsCalls++; return [{address:'8.8.8.8',family:4}];},request:fakeRequest({inspect:o=>{
    assert.equal(o.method,'GET'); assert.equal(o.port,443); assert.equal(o.agent,false); assert.equal(o.servername,'example.com');
    o.lookup('example.com',{},(err,ip,family)=>{assert.equal(err,null); assert.equal(ip,'8.8.8.8'); assert.equal(family,4);});
  }})});
  assert.equal(dnsCalls,1); assert.equal(result.status,200);
});
test('rejects redirect and oversized response', async () => {
  await assert.rejects(discover('https://example.com',{lookup:publicDns,request:fakeRequest({status:302,headers:{location:'https://127.0.0.1/'}})}),/Redirects/);
  await assert.rejects(discover('https://example.com',{lookup:publicDns,request:fakeRequest({headers:{'content-type':'text/html','content-length':String(MAX_BYTES+1)}})}),/size/);
  await assert.rejects(discover('https://example.com',{lookup:publicDns,request:fakeRequest({chunks:[Buffer.alloc(MAX_BYTES),Buffer.alloc(1)]})}),/size/);
  await assert.rejects(discover('https://example.com',{lookup:publicDns,request:fakeRequest({headers:{'content-type':'text/html','content-encoding':'gzip'}})}),/Compressed/);
});
test('timeouts include DNS resolution', async () => {
  await assert.rejects(discover('https://example.com',{lookup:()=>new Promise(()=>{}),timeoutMs:20}),/timed out/);
});
test('extraction excludes scripts and never visits candidates', () => {
  const addr='0x'+'a'.repeat(40);
  const result=extractCandidates('<script>https://evil.test/</script><a href="https://example.org/">'+addr+'</a>','https://source.test/');
  assert.equal(result.length,2); assert.ok(result.every(x=>x.source==='https://source.test/'));
});
test('unclosed raw-text tags remain bounded and exclude contents', () => {
 const input='<script>'.repeat(100000) + 'https://example.com/';
 const start=Date.now(); const result=extractCandidates(input,'https://source.test/');
 assert.deepEqual(result,[]); assert.ok(Date.now()-start<1500);
});
test('stdio discards oversized line and processes following message', () => {
 const input='x'.repeat(20000)+'\n'+JSON.stringify({jsonrpc:'2.0',id:9,method:'ping'});
 const p=spawnSync(process.execPath,[fileURLToPath(new URL('./server.js',import.meta.url))],{input,encoding:'utf8'});
 const rows=p.stdout.trim().split('\n').map(JSON.parse); assert.equal(rows[0].error.code,-32700); assert.equal(rows[1].id,9);
});
test('stdio exposes one tool and rejects batch requests', () => {
  const input=[{jsonrpc:'2.0',id:1,method:'initialize',params:{}},{jsonrpc:'2.0',id:2,method:'tools/list'},[{jsonrpc:'2.0',id:3,method:'ping'}]].map(JSON.stringify).join('\n')+'\n';
  const p=spawnSync(process.execPath,[fileURLToPath(new URL('./server.js', import.meta.url))],{input,encoding:'utf8'}); assert.equal(p.status,0,p.stderr);
  const out=p.stdout.trim().split('\n').map(JSON.parse); assert.equal(out[0].result.serverInfo.name,'web3-discovery'); assert.equal(out[1].result.tools.length,1); assert.equal(out[2].error.code,-32600);
});

test('javascript MIME is scanned offline, queries redacted and only one request made', async () => {
  let requests = 0;
  const body = 'const chainId = 0x89; const rpc="https://api.example/rpc?secret=abc#frag"; const wallet="0x' + 'a'.repeat(40) + '";';
  const result = await discover('https://example.com/app.js?token=source-secret', {lookup:publicDns, request:fakeRequest({headers:{'content-type':'application/javascript; charset=utf-8'},chunks:[Buffer.from(body)],inspect:o=>{requests++; assert.equal(o.path,'/app.js?token=source-secret');}})});
  assert.equal(requests,1); assert.equal(result.response.kind,'javascript'); assert.equal(result.response.bytes,Buffer.byteLength(body));
  assert.deepEqual(result.candidates.map(c=>c.type).sort(),['chain_id','evm_address','url']);
  assert.equal(result.source,'https://example.com/app.js');
  assert.ok(!JSON.stringify(result).includes('secret')); assert.equal(result.truncated,false);
});
test('HTML keeps raw text excluded and reports relative scripts without querying them', async () => {
  const body = '<script src="../app.js?token=hidden">chainId: 99 https://hidden.example/</script><p>chainId: 1</p>';
  const result=await discover('https://example.com/sub/index.html?secret=hidden',{lookup:publicDns,request:fakeRequest({chunks:[Buffer.from(body)]})});
  assert.deepEqual(result.candidates.map(c=>[c.type,c.value]),[['script_src','https://example.com/app.js'],['chain_id','1']]);
  assert.ok(!JSON.stringify(result).includes('hidden'));
});
test('unsupported MIME, redirect, and unsafe DNS reject JavaScript resources', async () => {
  await assert.rejects(discover('https://example.com/a.js',{lookup:publicDns,request:fakeRequest({headers:{'content-type':'application/json'}})}),/MIME/);
  await assert.rejects(discover('https://example.com/a.js',{lookup:publicDns,request:fakeRequest({status:301})}),/Redirects/);
  let called=false; await assert.rejects(discover('https://example.com/a.js',{lookup:async()=>[{address:'127.0.0.1',family:4}],request:()=>{called=true;}})); assert.equal(called,false);
});
test('candidate overflow is reported and source credentials are not exposed', async () => {
  const body=Array.from({length:201},(_,i)=> 'https://host.example/'+i+'?apikey=secret').join(' ');
  const result=await discover('https://example.com/a?key=secret',{lookup:publicDns,request:fakeRequest({headers:{'content-type':'text/javascript'},chunks:[Buffer.from(body)]})});
  assert.equal(result.candidates.length,200); assert.equal(result.truncated,true); assert.ok(!JSON.stringify(result).includes('secret'));
});
