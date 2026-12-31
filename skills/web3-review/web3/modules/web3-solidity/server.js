'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {spawn} = require('node:child_process');
const MAX_SOURCE = 128 * 1024, MAX_LINE = 256 * 1024, MAX_OUTPUT = 1024 * 1024;
const VERSION = '2024-11-05';
function validate(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length !== 1 || typeof args.source !== 'string') throw Error('Provide only a source string');
  const s = args.source;
  if (!s.trim() || Buffer.byteLength(s, 'utf8') > MAX_SOURCE || s.includes(String.fromCharCode(0))) throw Error('Invalid or oversized source');
  if (/^(?:[a-zA-Z]:[\\/]|[./\\]|[^\s{};]+\.sol$)/.test(s.trim())) throw Error('Paths are not accepted');
  // Over-reject import in comments and strings to fail closed.
  if (/\bimport\b/.test(s)) throw Error('Imports are not allowed');
  return s;
}
function configuration() {
  if (process.platform !== 'linux') throw Error('Linux with bubblewrap is required');
  const root = process.env.WEB3_ROOT;
  if (!root || !path.isAbsolute(root)) throw Error('WEB3_ROOT must be an absolute path');
  const real = fs.realpathSync(root), tc = path.join(real, 'toolchains');
  for (const f of ['slither-0.11.6/bin/python', 'solc-0.8.30/solc']) {
    const p = fs.realpathSync(path.join(tc, f));
    if (!p.startsWith(fs.realpathSync(tc) + path.sep) && !(f === 'slither-0.11.6/bin/python' && p.startsWith('/usr/bin/python3'))) throw Error('Toolchain escapes trusted locations');
    fs.accessSync(p, fs.constants.X_OK);
  }
  fs.accessSync('/usr/bin/bwrap', fs.constants.X_OK);
  return {root:real, tc:fs.realpathSync(tc)};
}
function analyze(source, config) {
  return new Promise((resolve, reject) => {
    const a = ['--die-with-parent','--new-session','--unshare-all','--clearenv'];
    for (const p of ['/usr','/bin','/lib','/lib64']) if (fs.existsSync(p)) a.push('--ro-bind',p,p);
    a.push('--ro-bind',config.tc,'/opt/toolchains','--ro-bind',path.join(__dirname,'runner.py'),'/runner.py','--proc','/proc','--dev','/dev','--perms','1777','--tmpfs','/tmp','--setenv','HOME','/tmp','--setenv','PATH','/opt/toolchains/solc-0.8.30:/usr/bin:/bin','--chdir','/tmp','--', '/opt/toolchains/slither-0.11.6/bin/python','-I','/runner.py');
    const child = spawn('/usr/bin/bwrap',a,{env:{},stdio:['pipe','pipe','pipe']});
    let out = [], size = 0, errSize = 0, problem;
    const abort = msg => { if (!problem) problem=msg; child.kill('SIGKILL'); };
    const timer = setTimeout(() => abort('Analysis timed out'), 30000);
    child.stdout.on('data', b => { size += b.length; if (size > MAX_OUTPUT) abort('Analysis output exceeded limit'); else out.push(b); });
    child.stderr.on('data', b => { errSize += b.length; if (errSize > MAX_OUTPUT) abort('Analysis diagnostics exceeded limit'); });
    child.on('error', () => { problem = 'Failed to launch sandbox'; });
    child.on('close', code => {
      clearTimeout(timer);
      if (problem) return reject(Error(problem));
      let result; try { result=JSON.parse(Buffer.concat(out).toString('utf8')); } catch { return reject(Error('Analyzer returned invalid JSON')); }
      if (![0,255].includes(code) || !result || result.success !== true) return reject(Error('Analyzer failed'));
      resolve(result);
    });
    child.stdin.on('error', () => {}); child.stdin.end(source, 'utf8');
  });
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
          if (dropping) send({jsonrpc:'2.0', id:null, error:{code:-32700, message:'Message too large'}});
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
function createServer({config, runner = analyze, input = process.stdin, output = process.stdout}) {
  let initialized = false, busy = false;
  const transport = createTransport(input, output, async m => { await handle(m); });
  const send = transport.send;
  function error(id, code, message) { send({jsonrpc:'2.0',id, error:{code,message}}); }
  async function handle(m) {
    if (!m || typeof m !== 'object' || Array.isArray(m) || m.jsonrpc !== '2.0' || typeof m.method !== 'string' || ('id' in m && !(typeof m.id === 'string' || (typeof m.id === 'number' && Number.isFinite(m.id)) || m.id === null))) return error(null,-32600,'Invalid Request');
    const hasId = Object.hasOwn(m,'id');
    if (!hasId) return;
    if (m.method === 'initialize') {
      if (initialized) return error(m.id,-32600,'Already initialized');
      if (!m.params || m.params.protocolVersion !== VERSION) return error(m.id,-32602,'Unsupported protocol version');
      initialized=true; return send({jsonrpc:'2.0',id:m.id,result:{protocolVersion:VERSION,capabilities:{tools:{}},serverInfo:{name:'web3-solidity',version:'1.0.0'}}});
    }
    if (!initialized) return error(m.id,-32002,'Server not initialized');
    if (m.method === 'ping') return send({jsonrpc:'2.0',id:m.id,result:{}});
    if (m.method === 'tools/list') return send({jsonrpc:'2.0',id:m.id,result:{tools:[{name:'analyze_solidity_source',description:'Analyze one Solidity source file offline',inputSchema:{type:'object',properties:{source:{type:'string',description:'Solidity source code'}},required:['source'],additionalProperties:false}}]}});
    if (m.method !== 'tools/call') return error(m.id,-32601,'Method not found');
    if (!m.params || m.params.name !== 'analyze_solidity_source') return error(m.id,-32602,'Unknown tool');
    let source; try { source=validate(m.params.arguments); } catch(e) { return error(m.id,-32602,e.message); }
    if (busy) return error(m.id,-32000,'Analyzer busy');
    busy=true;
    try { const result=await runner(source,config); send({jsonrpc:'2.0',id:m.id,result:{content:[{type:'text',text:JSON.stringify(result)}]}}); }
    catch { send({jsonrpc:'2.0',id:m.id,result:{isError:true,content:[{type:'text',text:'Analysis failed or exceeded a resource limit'}]}}); }
    finally { busy=false; }
  }
  return {handle};
}
if (require.main === module) { try { createServer({config:configuration()}); } catch(e) { process.stderr.write('Startup failed: '+e.message+'\n'); process.exitCode=1; } }
module.exports={validate,configuration,analyze,createServer};
