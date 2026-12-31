import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

export const entries = Object.freeze([
  ['web3-adapter', 'stdio.js'], ['web3-solidity', 'server.js'],
  ['web3-discovery', 'server.js'], ['web3-economics', 'server.js'],
  ['web3-foundry', 'server.js'], ['web3-evidence', 'server.js'],
  ['web3-medusa', 'server.js'], ['web3-rpc', 'src/index.js'],
  ['web3-proxy', 'src/server.js'], ['web3-risk', 'server.js'],
  ['web3-flow', 'server.js'], ['web3-project-solidity', 'server.mjs'],
  ['web3-state-fixture', 'server.js'], ['web3-fixture-bridge', 'server.js'],
  ['web3-rpc-compare', 'server.js'], ['web3-browser-offline', 'server.mjs']
]);

// Metadata only: never sends tools/call, never loads native toolchains or a browser.
// Solidity's normal entry requires Linux preflight, so its exported stdio server
// is instantiated with inert config solely to read the same descriptor object.
export function inspectContracts() {
  const messages = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'module-contract-reader', version: '1' }
    } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' }
  ].map(JSON.stringify).join('\n') + '\n';
  return entries.map(([directory, entry]) => {
    const cwd = fileURLToPath(new URL('./' + directory + '/', import.meta.url));
    const env = {};
    for (const name of ['SystemRoot', 'WINDIR']) if (process.env[name]) env[name] = process.env[name];
    if (directory === 'web3-rpc') env.WEB3_RPC_URL = 'https://rpc.example.invalid/';
    const args = directory === 'web3-solidity'
      ? ['-e', 'require(process.argv[1]).createServer({config:{}})', path.join(cwd, entry)]
      : [entry];
    const result = spawnSync(process.execPath, args, {
      cwd, env, input: messages, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024,
      timeout: 10000, windowsHide: true
    });
    if (result.error || result.status !== 0 || result.stderr) throw Error(directory + ': metadata read failed');
    const rows = result.stdout.trim().split('\n').filter(Boolean).map(JSON.parse);
    const tools = rows.find(row => row.id === 2)?.result?.tools;
    if (!Array.isArray(tools) || !tools.length) throw Error(directory + ': missing tool descriptors');
    return { directory, entry, descriptorSource: 'actual stdio tools/list; no tools/call', tools };
  });
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  console.log(JSON.stringify({ schema: 'artex-web3-module-contracts/v1', modules: inspectContracts() }, null, 2));
}
