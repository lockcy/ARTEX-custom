import { runForge, stopRunner, LIMITS } from './runner.js';
import { pathToFileURL } from 'node:url';

const MAX_LINE = 2 * 1024 * 1024;
const schema = { type: 'object', additionalProperties: false, required: ['sources', 'tests'], properties: Object.fromEntries(['sources', 'tests'].map(k => [k, { type: 'array', minItems: 1, maxItems: LIMITS.files, items: { type: 'object', additionalProperties: false, required: ['name', 'content'], properties: { name: { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_-]{0,63}\\.sol$' }, content: { type: 'string' } } } }])) };
const descriptor = { name: 'forge_test', description: 'Run supplied Solidity files in an isolated offline Foundry sandbox.', inputSchema: schema };
let initialized = false;
let send;
function error(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }); }
async function handle(req) {
  if (!req || Array.isArray(req) || typeof req !== 'object' || req.jsonrpc !== '2.0' || typeof req.method !== 'string' || ('id' in req && !(req.id === null || typeof req.id === 'string' || (typeof req.id === 'number' && Number.isFinite(req.id))))) { error(null, -32600, 'Invalid Request'); return; }
  const hasId = Object.hasOwn(req, 'id');
  if (!hasId) return;
  try {
    let result;
    if (req.method === 'initialize') {
      if (req.params?.protocolVersion !== '2024-11-05') { error(req.id, -32602, 'Unsupported protocol version'); return; }
      initialized = true;
      result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'web3-foundry', version: '1.0.0' } };
    } else if (!initialized) { error(req.id, -32002, 'Server not initialized'); return; }
    else if (req.method === 'ping') result = {};
    else if (req.method === 'tools/list') result = { tools: [descriptor] };
    else if (req.method === 'tools/call') {
      if (req.params?.name !== 'forge_test') { error(req.id, -32602, 'Unknown tool'); return; }
      try { const value = await runForge(req.params.arguments); result = { content: [{ type: 'text', text: JSON.stringify(value) }], isError: value.exitCode !== 0 || value.timedOut || value.truncated }; }
      catch (e) { result = { content: [{ type: 'text', text: String(e.message) }], isError: true }; }
    } else { error(req.id, -32601, 'Method not found'); return; }
    send({ jsonrpc: '2.0', id: req.id, result });
  } catch { error(req.id, -32603, 'Internal error'); }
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
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const transport = createTransport(process.stdin, process.stdout, async req => { await handle(req); });
  send = transport.send;
  process.stdin.on('end', () => { stopRunner(); });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { stopRunner(); process.exit(0); });
}
export { createTransport };
