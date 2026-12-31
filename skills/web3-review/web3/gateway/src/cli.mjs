#!/usr/bin/env node
import { LazyGateway, StdioServer } from './gateway.mjs';
import { loadRegistry } from './registry.mjs';
import { safeError } from './transport.mjs';
import { registryPath } from './options.mjs';

let server;
let stopping;
let exitCode = 0;
async function stop(code) {
  exitCode = Math.max(exitCode, code);
  if (!stopping) stopping = server?.close() ?? Promise.resolve();
  await stopping;
  process.exit(exitCode);
}
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => { void stop(0); });
try {
  const registry = await loadRegistry(registryPath(process.argv.slice(2)));
  server = new StdioServer(new LazyGateway(registry), process.stdin, process.stdout);
  await server.run();
  await stop(0);
} catch (error) {
  // Never echo registry values, spawn args, backend messages, env or stacks.
  const safe = safeError(error);
  process.stderr.write('web3-lazy-gateway: ' + safe.code + '\n');
  await stop(1);
}
