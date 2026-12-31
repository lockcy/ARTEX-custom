import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
const root = fileURLToPath(new URL('../', import.meta.url));
const files = [];
async function walk(dir) {
  let entries; try { entries = await readdir(path.join(root, dir), { withFileTypes: true }); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  for (const entry of entries) {
    if (['node_modules', '.artifacts', '.git', 'fixtures'].includes(entry.name)) continue;
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(rel);
    else if (/^[^.].*[.]test[.](?:js|mjs|cjs)$/.test(entry.name) || entry.name === 'test.js') files.push(rel);
  }
}
for (const dir of ['gateway/test', 'modules', 'test']) await walk(dir);
files.sort();
if (!files.length) throw new Error('No tests found; incomplete checkout.');
console.error('Running ' + files.length + ' test files using native Node. External-toolchain availability is not inferred from mock tests.');
const env = { ...process.env };
for (const key of ['NODE_OPTIONS','WEB3_ROOT','WEB3_BROWSER_ROOT','WEB3_RPC_URL','FOUNDRY_FORGE','FOUNDRY_SOLC','FOUNDRY_BWRAP','FOUNDRY_PRLIMIT','WEB3_OFFLINE_WORKER','ARTEX_MGMT_TOKEN','WEB3_SOLANA_RPC_URL','WEB3_TRON_RPC_URL','WEB3_COSMOS_RPC_URL','WEB3_COMET_RPC_URL','WEB3_REGISTRY_FILE']) delete env[key];
const child = spawn(process.execPath, ['--test', '--test-reporter=tap', '--test-concurrency=2', ...files], { cwd: root, env, stdio: 'inherit', shell: false });
child.once('error', () => { process.exitCode = 1; });
child.once('exit', (code, signal) => { process.exitCode = signal ? 1 : (code ?? 1); });
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => child.kill(signal));
