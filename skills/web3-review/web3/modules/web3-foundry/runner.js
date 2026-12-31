import { spawn } from 'node:child_process';

export const LIMITS = Object.freeze({ files: 32, fileBytes: 131072, totalBytes: 524288, outputBytes: 131072, timeoutMs: 30000 });
const namePattern = /^[A-Za-z][A-Za-z0-9_-]{0,63}\.sol$(?![\s\S])/;
const encoder = new TextEncoder();

export function validateInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => !['sources', 'tests'].includes(k))) throw new Error('expected sources and tests only');
  const files = [];
  for (const [field, dir] of [['sources', 'src'], ['tests', 'test']]) {
    const entries = input[field];
    if (!Array.isArray(entries) || entries.length === 0 || entries.length > LIMITS.files || files.length + entries.length > LIMITS.files) throw new Error(field + ' must be a non-empty array');
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) || Object.keys(entry).sort().join(',') !== 'content,name' || typeof entry.name !== 'string' || !namePattern.test(entry.name) || typeof entry.content !== 'string') throw new Error('invalid file entry');
      const bytes = encoder.encode(entry.content);
      if (bytes.length > LIMITS.fileBytes || entry.content.includes('\u0000')) throw new Error('invalid file content');
      if (files.some(f => f.path === dir + '/' + entry.name)) throw new Error('duplicate file name');
      files.push({ path: dir + '/' + entry.name, bytes });
    }
  }
  if (files.length > LIMITS.files || files.reduce((sum, f) => sum + f.bytes.length, 0) > LIMITS.totalBytes) throw new Error('input limit exceeded');
  return files;
}

const config = Buffer.from("[profile.default]\nsrc = \"src\"\ntest = \"test\"\nout = \"out\"\ncache_path = \"cache\"\nlibs = []\nauto_detect_solc = false\nffi = false\noffline = true\n");
export function sandboxArgs(files, forge, solc) {
  const args = ['--unshare-all', '--die-with-parent', '--new-session', '--cap-drop', 'ALL', '--clearenv', '--tmpfs', '/tmp', '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin', '--ro-bind', '/lib', '/lib', '--ro-bind', '/lib64', '/lib64', '--dir', '/tools', '--dir', '/tmp/work', '--dir', '/tmp/work/src', '--dir', '/tmp/work/test', '--dev', '/dev', '--ro-bind', forge, '/tools/forge', '--ro-bind', solc, '/tools/solc', '--setenv', 'HOME', '/tmp/work', '--setenv', 'PATH', '/tools', '--setenv', 'FOUNDRY_DISABLE_NIGHTLY_WARNING', '1', '--setenv', 'RAYON_NUM_THREADS', '1', '--setenv', 'TOKIO_WORKER_THREADS', '1', '--chdir', '/tmp/work'];
  for (let i = 0; i < files.length; i++) args.push('--file', String(i + 3), '/tmp/work/' + files[i].path);
  args.push('--file', String(files.length + 3), '/tmp/work/foundry.toml', '--', '/tools/forge', 'test', '--threads', '1', '--offline', '--use', '/tools/solc');
  return args;
}

let busy = false;
let current = null;
export function stopRunner() { if (current) { try { process.kill(-current.pid, 'SIGKILL'); } catch {} } }
export async function runForge(input, options = {}) {
  const files = validateInput(input);
  if (busy) throw new Error('runner busy');
  if (process.platform !== 'linux' && !options.testPlatform) throw new Error('Linux is required');
  const { forge = process.env.FOUNDRY_FORGE, solc = process.env.FOUNDRY_SOLC, bwrap = process.env.FOUNDRY_BWRAP || '/usr/bin/bwrap', prlimit = process.env.FOUNDRY_PRLIMIT || '/usr/bin/prlimit' } = options;
  for (const p of [forge, solc, bwrap, prlimit]) if (typeof p !== 'string' || !p.startsWith('/') || p.includes('\u0000')) throw new Error('administrator must configure absolute executable paths');
  busy = true;
  try {
    return await new Promise((resolve, reject) => {
      let child;
      try {
        child = spawn(prlimit, ['--cpu=20:21', '--as=2147483648:2147483648', '--fsize=16777216:16777216', '--nofile=128:128', '--nproc=4096:4096', '--core=0:0', '--', bwrap, ...sandboxArgs(files, forge, solc)], { detached: true, stdio: ['ignore', 'pipe', 'pipe', ...files.map(() => 'pipe'), 'pipe'], env: {}, windowsHide: true });
      } catch (err) { reject(err); return; }
      current = child;
      let output = Buffer.alloc(0), truncated = false, timedOut = false, spawnError;
      function kill() { if (child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} } }
      const timer = setTimeout(() => { timedOut = true; kill(); }, LIMITS.timeoutMs);
      const consume = chunk => { const remaining = LIMITS.outputBytes - output.length; if (chunk.length > remaining) { truncated = true; kill(); } if (remaining > 0) output = Buffer.concat([output, chunk.subarray(0, remaining)]); };
      child.stdout.on('data', consume); child.stderr.on('data', consume);
      child.on('error', err => { spawnError = err; });
      for (const [i, file] of [...files, { bytes: config }].entries()) { const stream = child.stdio[i + 3]; stream.on('error', () => {}); stream.end(file.bytes); }
      child.on('close', (code, signal) => { clearTimeout(timer); current = null; if (spawnError) { reject(new Error('sandbox could not start')); return; } resolve({ exitCode: code, signal, timedOut, truncated, output: output.toString('utf8') }); });
    });
  } finally { busy = false; }
}
