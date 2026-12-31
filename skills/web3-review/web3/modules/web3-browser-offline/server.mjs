import { spawn } from 'node:child_process';
import { readFileSync, realpathSync, statSync, lstatSync } from 'node:fs';
import { acquire, supervise, createShutdownController } from './supervisor.mjs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// JSON escapes consume at most 6 bytes per UTF-16 code unit.
export const MAX_RESPONSE = 100000; // 6 * (16000 text + 512 title) + metadata
const MAX_LINE = 300000, MAX_HTML = 200000;
const worker = readFileSync(fileURLToPath(new URL('./worker.cjs', import.meta.url)), 'utf8');
let buffered = Buffer.alloc(0), queued = 0;
let stopping = false;
const shutdown = createShutdownController();
function stop(code = 0) {
  if (!stopping) { stopping = true; process.exitCode = code; process.stdin.destroy(); }
  return shutdown.shutdown();
}
export function createWriter(stream, onError) {
  let output = Promise.resolve();
  return message => {
    const line = JSON.stringify(message) + '\n';
    output = output.then(() => new Promise((resolve, reject) => {
      if (stream.destroyed) return reject(new Error('closed'));
      stream.write(line, e => e ? reject(e) : resolve());
    }));
    output.catch(onError);
    return output;
  };
}
const send = createWriter(process.stdout, () => { stop(1); });
function reply(id, result) { return send({jsonrpc:'2.0', id, result}); }
function error(id, code, message) { return send({jsonrpc:'2.0', id: id ?? null, error:{code,message}}); }
export function validate(args) {
  return !!args && typeof args === 'object' && !Array.isArray(args) && Object.keys(args).length === 1 && typeof args.html === 'string' && Buffer.byteLength(args.html) <= MAX_HTML;
}
function rootPath() {
  const root = process.env.WEB3_BROWSER_ROOT;
  if (!root || !path.isAbsolute(root)) throw new Error('WEB3_BROWSER_ROOT must be absolute');
  const resolved = realpathSync(root);
  if (!statSync(resolved).isDirectory() || resolved === '/' || ['/usr','/bin','/lib','/lib64','/tmp','/home','/proc','/dev'].some(p => resolved === p || p.startsWith(resolved + '/'))) throw new Error('invalid root');
  const lock = lstatSync(path.join(resolved, '.web3-browser-offline.lock'));
  if (!lock.isFile() || lock.uid !== process.getuid() || (lock.mode & 0o077) !== 0 || lock.nlink !== 1) throw new Error('invalid lock file');
  return resolved;
}
export function argumentsFor(root, nodeExecutable = realpathSync(process.execPath)) {
  if (typeof nodeExecutable !== 'string' || !path.isAbsolute(nodeExecutable) || nodeExecutable.includes('\0')) throw new Error('trusted absolute Node executable required');
  const args = ['-n', path.join(root, '.web3-browser-offline.lock'), '/usr/bin/prlimit', '--cpu=12', '--fsize=10485760', '--nofile=256', '--nproc=4096', '--', '/usr/bin/bwrap', '--unshare-all', '--unshare-user', '--unshare-pid', '--unshare-net', '--new-session', '--die-with-parent', '--clearenv'];
  for (const dir of ['/usr','/bin','/lib','/lib64']) args.push('--ro-bind', dir, dir);
  args.push('--ro-bind', nodeExecutable, '/usr/bin/node');
  args.push('--ro-bind', root, '/opt/playwright', '--proc','/proc', '--dev','/dev', '--tmpfs','/tmp', '--tmpfs','/home', '--chdir','/tmp', '--setenv','HOME','/tmp', '--setenv','TMPDIR','/tmp', '--setenv','PLAYWRIGHT_BROWSERS_PATH','/opt/playwright/browsers', '--setenv','WEB3_OFFLINE_WORKER','1', '--', '/usr/bin/node','-e',worker);
  return args;
}
async function execute(html, release) {
  let child;
  try {
    if (process.platform !== 'linux') throw new Error('Linux required');
    const root = rootPath();
    child = spawn('/usr/bin/flock', argumentsFor(root), { stdio:['pipe','pipe','ignore'], detached:true, env:{PATH:'/usr/bin:/bin'} });
  } catch (err) { release(); throw err; }
  function kill() { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }
  process.once('exit', kill);
  child.once('close', () => process.removeListener('exit', kill));
  const result = supervise(child, release, {outputLimit:MAX_RESPONSE, kill, shutdown});
  child.stdin.on('error', () => {});
  child.stdin.end(html, 'utf8');
  const {code,stdout} = await result;
  if (code !== 0) throw new Error('isolation or browser failed');
  return JSON.parse(stdout);
}
async function handle(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return error(msg?.id, -32600, 'Invalid request');
  if (!Object.hasOwn(msg,'id')) return;
  if (msg.id !== null && typeof msg.id !== 'string' && !(typeof msg.id === 'number' && Number.isFinite(msg.id))) return error(null,-32600,'Invalid id');
  if (msg.method === 'initialize') return reply(msg.id,{protocolVersion: ['2024-11-05','2025-03-26','2025-06-18'].includes(msg.params?.protocolVersion) ? msg.params.protocolVersion : '2025-06-18', capabilities:{tools:{}}, serverInfo:{name:'web3-browser-offline',version:'1.0.0'}});
  if (msg.method === 'ping') return reply(msg.id,{});
  if (msg.method === 'tools/list') return reply(msg.id,{tools:[{name:'render_html',description:'Render untrusted HTML offline and return bounded visible text.',inputSchema:{type:'object',properties:{html:{type:'string',description:'HTML, maximum 200000 UTF-8 bytes'}},required:['html'],additionalProperties:false}}]});
  if (msg.method !== 'tools/call') return error(msg.id,-32601,'Method not found');
  if (msg.params?.name !== 'render_html' || !validate(msg.params.arguments)) return error(msg.id,-32602,'Invalid arguments');
  let release;
  try { release = acquire(); }
  catch { return reply(msg.id,{isError:true,content:[{type:'text',text:'Browser busy'}]}); }
  try { const result = await execute(msg.params.arguments.html, release); return await reply(msg.id,{content:[{type:'text',text:JSON.stringify(result)}]}); }
  catch { return await reply(msg.id,{isError:true,content:[{type:'text',text:'Browser unavailable, busy, or timed out'}]}); }
}
function start() {
  process.stdout.on('error', () => { stop(1); });
  process.stdin.on('end', () => { stop(); });
  process.stdin.on('close', () => { stop(); });
  process.stdin.on('error', () => { stop(1); });
  process.once('SIGTERM', () => { stop(143); });
  process.once('SIGINT', () => { stop(130); });
  process.stdin.on('data', chunk => {
    if (stopping) return;
    buffered = Buffer.concat([buffered,chunk]);
    for (;;) {
      const i = buffered.indexOf(10);
      if (i < 0) { if (buffered.length > MAX_LINE) { stop(1); } break; }
      if (i > MAX_LINE || ++queued > 16) { stop(1); break; }
      const line = buffered.subarray(0,i); buffered = buffered.subarray(i+1);
      let msg; try { msg=JSON.parse(line.toString('utf8')); } catch { error(null,-32700,'Parse error').catch(()=>{}).finally(()=>queued--); continue; }
      Promise.resolve(handle(msg)).catch(()=>{}).finally(()=>queued--);
    }
  });
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) start();
