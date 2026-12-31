import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { validateInput, sandboxArgs, LIMITS, runForge } from './runner.js';

const good = () => ({ sources: [{ name: 'A.sol', content: 'contract A {}' }], tests: [{ name: 'A-test.sol', content: 'contract T {}' }] });
test('only predefined flat paths and bounded contents are accepted', () => {
  assert.deepEqual(validateInput(good()).map(x => x.path), ['src/A.sol', 'test/A-test.sol']);
  for (const name of ['../A.sol', '/A.sol', 'A/../B.sol', 'A\\B.sol', 'A.sol\n', 'AAsol', '.sol']) { const x = good(); x.sources[0].name = name; assert.throws(() => validateInput(x), name); }
  for (const mutate of [x => x.sources.push(x.sources[0]), x => x.command = 'sh', x => x.sources[0].content = 'a'.repeat(LIMITS.fileBytes + 1), x => x.sources[0].content = '\0', x => x.sources = []]) { const x = good(); mutate(x); assert.throws(() => validateInput(x)); }
});
test('sandbox construction retains fixed offline command and isolation', () => {
  const args = sandboxArgs(validateInput(good()), '/trusted/forge', '/trusted/solc');
  for (const v of ['--unshare-all', '--clearenv', '--die-with-parent', '--tmpfs', '--cap-drop']) assert.ok(args.includes(v));
  assert.deepEqual(args.slice(-8), ['--', '/tools/forge', 'test', '--threads', '1', '--offline', '--use', '/tools/solc']);
  assert.equal(args[args.indexOf('RAYON_NUM_THREADS')+1],'1');
  assert.equal(args[args.indexOf('TOKIO_WORKER_THREADS')+1],'1');
  assert.equal(args.includes('--size'), false);
  assert.deepEqual(args.slice(args.indexOf('--tmpfs'), args.indexOf('--tmpfs') + 2), ['--tmpfs', '/tmp']);
  const mounts = [];
  for (let i = 0; i < args.length; i++) if (args[i] === '--ro-bind') mounts.push(args.slice(i + 1, i + 3));
  assert.deepEqual(mounts, [['/usr', '/usr'], ['/bin', '/bin'], ['/lib', '/lib'], ['/lib64', '/lib64'], ['/trusted/forge', '/tools/forge'], ['/trusted/solc', '/tools/solc']]);
  assert.deepEqual(args.filter((_, i) => args[i - 2] === '--file'), ['/tmp/work/src/A.sol', '/tmp/work/test/A-test.sol', '/tmp/work/foundry.toml']);
});
test('unsupported platforms fail closed', { skip: process.platform === 'linux' }, async () => { await assert.rejects(runForge(good()), /Linux/); });
test('MCP stdio handshake, tools and error behavior', async () => {
  const child = spawn(process.execPath, ['server.js'], { cwd: new URL('.', import.meta.url), stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = []; let rest = '';
  child.stdout.setEncoding('utf8'); child.stdout.on('data', data => { rest += data; let i; while ((i = rest.indexOf('\n')) >= 0) { lines.push(JSON.parse(rest.slice(0, i))); rest = rest.slice(i + 1); } });
  const requests = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'forge_test', arguments: { ...good(), cmd: 'whoami' } } },
    { jsonrpc: '2.0', id: 4, method: 'unknown' },
  ];
  child.stdin.end(requests.map(x => JSON.stringify(x)).join('\n') + '\n');
  const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
  assert.equal(code, 0); assert.equal(lines.length, 4);
  assert.equal(lines.find(x => x.id === 1).result.protocolVersion, '2024-11-05');
  assert.equal(lines.find(x => x.id === 2).result.tools[0].name, 'forge_test');
  assert.equal(lines.find(x => x.id === 3).result.isError, true);
  assert.equal(lines.find(x => x.id === 4).error.code, -32601);
});
test('transport pauses on backpressure and resumes after drain', async () => {
  const {PassThrough, Writable} = await import('node:stream');
  const {createTransport} = await import('./server.js');
  const input = new PassThrough(); let finish, writes = 0; const seen = [];
  const output = new Writable({highWaterMark:1, write(data, encoding, callback) { writes++; seen.push(JSON.parse(data)); finish = callback; }});
  createTransport(input, output, async (message, send) => send(message));
  input.write('{"id":1}\n{"id":2}\n');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(input.isPaused(), true); assert.equal(writes, 1);
  finish(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(writes, 2); assert.equal(seen[1].id, 2); finish();
});

test('transport closes on oversized input chunks', async () => {
  const {PassThrough} = await import('node:stream');
  const {createTransport} = await import('./server.js');
  const input = new PassThrough(), output = new PassThrough(); output.resume();
  createTransport(input, output, async () => {});
  input.write(Buffer.alloc(4 * 1024 * 1024 + 1));
  assert.equal(input.destroyed, true);
});
