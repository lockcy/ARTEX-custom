import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

// Keep package cwd separate: retained tests also exercise real stdio subprocesses.
export const moduleDirectories = Object.freeze([
  'web3-adapter', 'web3-solidity', 'web3-discovery', 'web3-economics',
  'web3-foundry', 'web3-evidence', 'web3-medusa', 'web3-rpc',
  'web3-proxy', 'web3-risk', 'web3-flow', 'web3-project-solidity',
  'web3-state-fixture', 'web3-fixture-bridge', 'web3-rpc-compare', 'web3-browser-offline'
]);

export function runTests() {
  if (![24, 26].includes(Number(process.versions.node.split('.')[0]))) {
    throw new Error('Use Node.js 24.x or 26.x for repository tests');
  }
  const env = { ...process.env };
  // Tests do not opt in to installed native analyzers or an operator RPC endpoint.
  for (const key of ['WEB3_ROOT', 'WEB3_BROWSER_ROOT', 'WEB3_RPC_URL',
    'FOUNDRY_FORGE', 'FOUNDRY_SOLC', 'FOUNDRY_BWRAP', 'FOUNDRY_PRLIMIT',
    'WEB3_OFFLINE_WORKER', 'NODE_OPTIONS']) delete env[key];
  let failed = 0;
  for (const directory of moduleDirectories) {
    console.log('\n=== ' + directory + ' ===');
    const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap'], {
      cwd: fileURLToPath(new URL('./' + directory + '/', import.meta.url)),
      env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 90000,
      windowsHide: true
    });
    process.stdout.write(result.stdout || '');
    process.stderr.write(result.stderr || '');
    if (result.error || result.status !== 0) {
      failed++;
      console.error(directory + ': tests failed or incomplete', result.error?.message || result.status);
    }
  }
  console.log('\nModule packages: ' + moduleDirectories.length + '; failed packages: ' + failed);
  return failed;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = runTests() === 0 ? 0 : 1;
}
