'use strict';

// MCP 2024-11-05 uses one JSON-RPC message per UTF-8 line on stdio.
const { validateGraph, mergeGraphs } = require('./graph');
const MAX_LINE = 1024 * 1024;
const MAX_OUTPUT = 2 * 1024 * 1024;
const MAX_GRAPHS = 20;
const MAX_ARRAY = 10000;
const MAX_VALUES = 100000;
const MAX_DEPTH = 64;
const MAX_ERROR = 512;
const VERSION = '2024-11-05';
const TOOL = 'merge_evidence_graphs';
const schema = {
  type: 'object',
  properties: { graphs: { type: 'array', minItems: 1, maxItems: MAX_GRAPHS, items: { type: 'object', required:['nodes','edges','evidence'], properties:{nodes:{type:'array',items:{type:'object'}},edges:{type:'array',items:{type:'object'}},evidence:{type:'array',items:{type:'object'}}}, additionalProperties:false }, description: 'Explicit graphs of nodes, edges and evidence. Non-unknown nodes and edges require evidenceRefs; edges require source and target node IDs. Each record requires id, type, status (observed, static, inferred, unknown). No independent verification.' } },
  required: ['graphs'], additionalProperties: false
};
function rpcError(id, code, message) { return { jsonrpc: '2.0', id, error: { code, message } }; }
function toolError(message) { return { content: [{ type: 'text', text: String(message).slice(0, MAX_ERROR) }], isError: true }; }
function checkBounds(root) {
  const todo = [[root, 0]];
  let count = 0;
  while (todo.length) {
    const [value, depth] = todo.pop();
    if (++count > MAX_VALUES || depth > MAX_DEPTH) throw new Error('Input structure exceeds limits');
    if (value && typeof value === 'object') {
      if (Array.isArray(value) && value.length > MAX_ARRAY) throw new Error('Array exceeds limit');
      const values = Object.values(value);
      if (values.length > MAX_ARRAY) throw new Error('Object exceeds limit');
      for (const child of values) todo.push([child, depth + 1]);
    }
  }
}
function dispatch(req) {
  if (!req || typeof req !== 'object' || Array.isArray(req) || req.jsonrpc !== '2.0' || typeof req.method !== 'string' || ('id' in req && !(req.id === null || typeof req.id === 'string' || (typeof req.id === 'number' && Number.isFinite(req.id))))) return rpcError(null, -32600, 'Invalid Request');
  const hasId = Object.prototype.hasOwnProperty.call(req, 'id');
  if (!hasId) return null;
  const id = req.id;
  const ok = result => ({ jsonrpc: '2.0', id, result });
  if (req.method === 'initialize') {
    if (!req.params || req.params.protocolVersion !== VERSION) return rpcError(id, -32602, 'Unsupported protocol version');
    return ok({ protocolVersion: VERSION, capabilities: { tools: {} }, serverInfo: { name: 'web3-evidence', version: '1.0.0' } });
  }
  if (req.method === 'ping') return ok({});
  if (req.method === 'tools/list') return ok({ tools: [{ name: TOOL, description: 'Merge explicitly supplied evidence graphs without external data.', inputSchema: schema }] });
  if (req.method !== 'tools/call') return rpcError(id, -32601, 'Method not found');
  if (!req.params || req.params.name !== TOOL) return rpcError(id, -32602, 'Unknown tool');
  const args = req.params.arguments;
  try {
    if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length !== 1 || !Array.isArray(args.graphs) || args.graphs.length < 1 || args.graphs.length > MAX_GRAPHS) throw new Error('graphs must be an array containing 1 to 20 graphs');
    checkBounds(args);
    for (const graph of args.graphs) {
      if (!graph || typeof graph !== 'object' || Array.isArray(graph)) throw new Error('Each graph must be an object');
      const validation = validateGraph(graph);
      if (validation === false || (validation && validation.valid === false)) throw new Error('Graph validation failed');
    }
    const merged = mergeGraphs(args.graphs);
    const text = JSON.stringify(merged);
    if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_OUTPUT / 2) throw new Error('Merged output exceeds limit');
    return ok({ content: [{ type: 'text', text }] });
  } catch (_) { return ok(toolError('Invalid graph or merge failed')); }
}
function start() {
  let buffer = Buffer.alloc(0);
  let discarding = false;
  let blocked = false;
  function send(message) {
    let output;
    try { output = JSON.stringify(message); } catch (_) { output = JSON.stringify(rpcError(null, -32603, 'Internal error')); }
    if (Buffer.byteLength(output, 'utf8') > MAX_OUTPUT) output = JSON.stringify(rpcError(message && message.id || null, -32603, 'Response exceeds limit'));
    if (!process.stdout.write(output + '\n')) { blocked = true; process.stdin.pause(); }
  }
  function consume() {
    while (!blocked) {
      const newline = buffer.indexOf(10);
      if (discarding) {
        if (newline < 0) { buffer = Buffer.alloc(0); return; }
        buffer = buffer.subarray(newline + 1); discarding = false;
        send(rpcError(null, -32700, 'Input line exceeds limit'));
      } else if (newline < 0) {
        if (buffer.length > MAX_LINE) { buffer = Buffer.alloc(0); discarding = true; }
        return;
      } else {
        const line = buffer.subarray(0, newline); buffer = buffer.subarray(newline + 1);
        if (line.length > MAX_LINE) { send(rpcError(null, -32700, 'Input line exceeds limit')); continue; }
        let req;
        try { req = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line)); }
        catch (_) { send(rpcError(null, -32700, 'Parse error')); continue; }
        let response;
        try { response = dispatch(req); } catch (_) { response = rpcError(null, -32603, 'Internal error'); }
        if (response) send(response);
      }
    }
  }
  process.stdin.on('data', chunk => { buffer = Buffer.concat([buffer, chunk]); consume(); });
  process.stdout.on('drain', () => { blocked = false; consume(); if (!blocked) process.stdin.resume(); });
  process.stdin.on('end', () => { if (discarding || buffer.length) send(rpcError(null, -32700, 'Incomplete input line')); });
  process.stdin.on('error', () => { process.exitCode = 1; });
  process.stdout.on('error', () => { process.exitCode = 1; process.stdin.destroy(); });
}
if (require.main === module) start();
module.exports = { dispatch, checkBounds, start };
