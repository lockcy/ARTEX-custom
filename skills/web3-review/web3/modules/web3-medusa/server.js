#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = process.env.WEB3_ROOT;
const MAX_SOURCE = 65536, MAX_LINE = 100000, MAX_OUTPUT = 32768, DEADLINE = 8000;
const TOOL = 'solidity_property_test';
const schema = { type:'object', properties:{source:{type:'string',description:'Complete single-file Solidity source, including property_ functions.'}}, required:['source'], additionalProperties:false };
const config = {fuzzing:{workers:1,workerResetLimit:50,timeout:6,testLimit:100,callSequenceLength:20,targetContracts:[],testing:{stopOnFailedTest:true,stopOnFailedContractMatching:true,assertionTesting:{enabled:true},propertyTesting:{enabled:true,testPrefixes:['property_']}}},compilation:{platform:'crytic-compile',platformConfig:{target:'.',cryticArgs:[]}}};
function result(id, value) { return {jsonrpc:'2.0',id,result:value}; }
function err(id,code,message) { return {jsonrpc:'2.0',id,error:{code,message}}; }
function text(message, isError=false) { return {content:[{type:'text',text:message}],...(isError?{isError:true}:{})}; }
function validate(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length !== 1 || typeof args.source !== 'string') return 'Only the source string is accepted.';
  if (!args.source.trim() || Buffer.byteLength(args.source)>MAX_SOURCE || args.source.includes('\0')) return 'Source must be nonempty, NUL-free and at most 65536 UTF-8 bytes.';
  return null;
}
function toolDirs(root) {
  return ['medusa-v1.5.1','foundry-v1.10.1','solc-0.8.30','slither-0.11.6'].map(name=>path.join(root,'toolchains',name));
}
function preflight() {
  if (process.platform !== 'linux') throw Error('Linux with bubblewrap is required; execution is disabled on this platform.');
  if (!ROOT || !path.isAbsolute(ROOT) || fs.realpathSync(ROOT)!==path.resolve(ROOT)) throw Error('WEB3_ROOT must be an absolute canonical trusted directory.');
  const dirs=toolDirs(ROOT);
  for (const dir of dirs) if(fs.realpathSync(dir)!==dir) throw Error('Tool directories must be canonical and not symlinks.');
  for (const p of ['/usr/bin/bwrap','/usr/bin/prlimit','/usr/bin/taskset','/usr/bin/flock',path.join(dirs[0],'medusa'),path.join(dirs[1],'forge'),path.join(dirs[2],'solc'),path.join(dirs[3],'bin/python3')]) fs.accessSync(p,fs.constants.X_OK);
}
function sandboxPlan(root,source,cpu,systemDirs=['/usr','/bin','/lib','/lib64']) {
  const dirs=toolDirs(root);
  const files=[
    ['/tmp/work/src/Input.sol',source,0o600],
    ['/tmp/work/medusa.json',JSON.stringify(config),0o600],
    ['/tmp/work/foundry.toml','[profile.default]\nsrc = "src"\nout = "out"\nsolc = "/tools/solc/solc"\noffline = true\nthreads = 1\n',0o600],
    ['/tmp/work/bin/crytic-compile','#!/bin/sh\nexec /tools/slither/bin/python3 -m crytic_compile "$@"\n',0o755],
    ['/tmp/work/bin/slither','#!/bin/sh\nexec /tools/slither/bin/python3 -m slither "$@"\n',0o755]
  ];
  const args=['--die-with-parent','--new-session','--unshare-all','--cap-drop','ALL','--clearenv','--proc','/proc','--dev','/dev','--tmpfs','/tmp','--dir','/tools','--dir','/tmp/work','--dir','/tmp/work/src','--dir','/tmp/work/bin'];
  for (const p of systemDirs) args.push('--ro-bind',p,p);
  for (const [i,name] of ['medusa','foundry','solc','slither'].entries()) args.push('--ro-bind',dirs[i],'/tools/'+name);
  for (const [i,[target,,mode]] of files.entries()) args.push('--perms',mode.toString(8),'--file',String(i+3),target);
  args.push('--chdir','/tmp/work','--setenv','PATH','/tmp/work/bin:/tools/foundry:/tools/solc:/usr/bin:/bin',
    '--setenv','HOME','/tmp/work','--setenv','TMPDIR','/tmp','--setenv','GOMAXPROCS','1','--setenv','RAYON_NUM_THREADS','1',
    '--setenv','OMP_NUM_THREADS','1','--setenv','OPENBLAS_NUM_THREADS','1','--setenv','TOKIO_WORKER_THREADS','1',
    '--','/usr/bin/taskset','--cpu-list',cpu,'/usr/bin/prlimit','--cpu=6:7','--as=2147483648','--fsize=8388608','--nofile=128','--core=0','--',
    '/tools/medusa/medusa','fuzz','--config','/tmp/work/medusa.json','--no-color');
  return {args,files};
}
function run(source) {
  preflight();
  const allowed = fs.readFileSync('/proc/self/status','utf8').match(/^Cpus_allowed_list:\s*(\d+)/m);
  if (!allowed) throw Error('Cannot determine permitted CPU affinity.');
  const {args,files}=sandboxPlan(ROOT,source,allowed[1],['/usr','/bin','/lib','/lib64'].filter(p=>fs.existsSync(p)));
  return new Promise(resolve=>{
    let output=Buffer.alloc(0), overflow=false, timedOut=false, spawnError;
    const child=spawn('/usr/bin/flock',['-n',path.join(ROOT,'medusa.lock'),'/usr/bin/bwrap',...args],{stdio:['ignore','pipe','pipe',...files.map(()=>'pipe')],detached:true,env:{}});
    const kill=()=>{if(child.pid)try { process.kill(-child.pid,'SIGKILL'); } catch {}};
    const timer=setTimeout(()=>{timedOut=true;kill();},DEADLINE); timer.unref();
    const collect=b=>{const remaining=MAX_OUTPUT-output.length;if(b.length>remaining){overflow=true;kill();}if(remaining>0)output=Buffer.concat([output,b.subarray(0,remaining)]);};
    child.stdout.on('data',collect); child.stderr.on('data',collect);
    child.on('error',e=>{spawnError=e;});
    for(const [i,[,contents]] of files.entries()) {const stream=child.stdio[i+3];stream.on('error',()=>{});stream.end(contents);}
    child.on('close',(code,signal)=>{clearTimeout(timer);if(spawnError){resolve(text('Failed to launch isolation: '+spawnError.message,true));return;}const diagnostics=output.toString('utf8');const incomplete=/Encountered an error in the main fuzzing loop|Failed to run slither|Failed to compile target/i.test(diagnostics);resolve(text(JSON.stringify({status:timedOut?'timeout':overflow?'output_limit':incomplete?'inconclusive':code===0?'completed':'failed',exitCode:code,signal,output:diagnostics,notice:'Medusa testLimit is a soft target, not a hard call limit; exit status and reported pass do not prove properties were exercised.'}),timedOut||overflow||incomplete||code!==0));});
  });
}
let busy=false;
async function handle(msg) {
  const id=msg && msg.id;
  if(!msg || msg.jsonrpc!=='2.0' || typeof msg.method!=='string') return err(id??null,-32600,'Invalid Request');
  if(id===undefined) return null;
  if(msg.method==='initialize') return result(id,{protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'web3-medusa',version:'1.0.0'}});
  if(msg.method==='ping') return result(id,{});
  if(msg.method==='tools/list') return result(id,{tools:[{name:TOOL,description:'Offline, time-limited single-file Solidity property fuzzing. testLimit is not a hard call limit.',inputSchema:schema}]});
  if(msg.method==='tools/call') {
    if(msg.params?.name!==TOOL) return err(id,-32602,'Unknown tool');
    const problem=validate(msg.params.arguments); if(problem)return result(id,text(problem,true));
    if(busy)return result(id,text('A run is already active.',true));
    busy=true; try {return result(id,await run(msg.params.arguments.source));} catch(e){return result(id,text('Execution unavailable: '+e.message,true));} finally{busy=false;}
  }
  return err(id,-32601,'Method not found');
}
function createTransport(input, output, dispatch) {
  const MAX_CHUNK = 4 * 1024 * 1024;
  let chunk = null, offset = 0, parts = [], bytes = 0, dropping = false;
  let blocked = false, running = false, closed = false;
  const close = () => { closed = true; chunk = null; parts = []; bytes = 0; input.pause(); input.destroy(); };
  const send = message => {
    if (closed || blocked || output.destroyed || output.writableEnded) return;
    const line = JSON.stringify(message) + '\n';
    if (Buffer.byteLength(line) > 4 * 1024 * 1024) { close(); return; }
    try { if (!output.write(line)) { blocked = true; input.pause(); } }
    catch { close(); }
  };
  output.on('error', close);
  output.on('close', close);
  output.on('drain', () => { if (!closed) { blocked = false; void pump(); } });
  async function pump() {
    if (running || closed) return;
    running = true;
    try {
      while (chunk && !blocked && !closed) {
        const newline = chunk.indexOf(10, offset);
        const end = newline < 0 ? chunk.length : newline;
        const part = chunk.subarray(offset, end);
        if (!dropping) {
          bytes += part.length;
          if (bytes > MAX_LINE) { parts = []; bytes = 0; dropping = true; }
          else if (part.length) {
            if (parts.length >= 4096) { close(); break; }
            parts.push(Buffer.from(part));
          }
        }
        offset = newline < 0 ? chunk.length : newline + 1;
        if (newline >= 0) {
          if (dropping) send({jsonrpc:'2.0', id:null, error:{code:-32600, message:'Message too large'}});
          else {
            const line = Buffer.concat(parts, bytes);
            try { await dispatch(JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(line)), send); }
            catch { send({jsonrpc:'2.0', id:null, error:{code:-32700, message:'Parse error'}}); }
          }
          parts = []; bytes = 0; dropping = false;
        }
        if (chunk && offset >= chunk.length) { chunk = null; offset = 0; }
      }
    } finally {
      running = false;
      if (!closed && !blocked) { if (chunk) void pump(); else input.resume(); }
    }
  }
  input.on('data', data => {
    input.pause();
    if (closed) return;
    const next = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (chunk || next.length > MAX_CHUNK) { close(); return; }
    chunk = next; offset = 0; void pump();
  });
  return {send, close};
}
function createServer({input=process.stdin, output=process.stdout, handler=handle}={}) {
  return createTransport(input, output, async (message, send) => {
    try { const response = await handler(message); if (response) send(response); }
    catch { send(err(null,-32603,'Internal error')); }
  });
}
if(require.main===module) createServer();
module.exports={handle,validate,config,preflight,sandboxPlan,createServer};
