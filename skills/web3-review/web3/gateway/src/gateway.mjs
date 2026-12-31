import { Backend, PRODUCTION_DEADLINES, PROTOCOL_VERSION } from './backend.mjs';
import { isObject } from './registry.mjs';
import { GatewayError, JsonLineWriter, parseFrame, readFrames, safeError } from './transport.mjs';

export const FIXED_TOOLS = Object.freeze([
  { name: 'catalog', description: 'List administrator-approved backend tool names and descriptions without starting any backend.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'describe', description: 'Lazily start one approved module and return its actual, approved tool schemas.',
    inputSchema: { type: 'object', properties: { module: { type: 'string' } }, required: ['module'], additionalProperties: false } },
  { name: 'execute', description: 'Execute an administrator-approved mcp__module__raw tool after matching it to backend discovery.',
    inputSchema: { type: 'object', properties: { tool_name: { type: 'string' }, arguments: { type: 'object' } },
      required: ['tool_name', 'arguments'], additionalProperties: false } }
]);
const badArgs = () => new GatewayError('INVALID_ARGUMENTS', 'Invalid tool arguments.');
function exactKeys(value, names) {
  return isObject(value) && Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
}

export class LazyGateway {
  // Deadlines are a code-only constructor seam for unit tests. The executable
  // always passes PRODUCTION_DEADLINES; no env, argv or MCP override exists.
  constructor(registry, deadlines = PRODUCTION_DEADLINES) {
    this.registry = registry;
    this.deadlines = deadlines;
    this.backends = new Map();
    this.owned = new Set();
    this.closed = false;
  }
  catalog() {
    return { modules: [...this.registry.modules.values()].map(module => ({
      name: module.name,
      tools: [...module.tools.values()].map(tool => ({ name: tool.name, description: tool.description }))
    })) };
  }
  async discover(name) {
    if (this.closed) throw new GatewayError('SESSION_CLOSED', 'Gateway session is closed.');
    const module = this.registry.modules.get(name);
    if (!module) throw new GatewayError('MODULE_NOT_ALLOWED', 'Module is not approved.');
    let record = this.backends.get(name);
    if (record?.backend.closed) {
      await record.backend.close();
      this.owned.delete(record.backend);
      if (this.backends.get(name) === record) this.backends.delete(name);
      record = undefined;
    }
    if (!record) {
      const backend = new Backend(module, this.deadlines);
      this.owned.add(backend);
      record = { backend, discovery: undefined };
      this.backends.set(name, record);
      record.discovery = backend.discover().catch(async error => {
        await backend.close();
        if (this.backends.get(name) === record) this.backends.delete(name);
        this.owned.delete(backend);
        throw safeError(error);
      });
    }
    return { backend: record.backend, tools: await record.discovery };
  }
  async describe(name) {
    const { tools } = await this.discover(name);
    const module = this.registry.modules.get(name);
    return { module: name, tools: [...module.tools.values()].flatMap(approved => {
      const actual = tools.get(approved.raw);
      return actual ? [{ name: approved.name, raw_name: approved.raw,
        description: typeof actual.description === 'string' ? actual.description : approved.description,
        inputSchema: actual.inputSchema }] : [];
    }) };
  }
  async execute(name, args) {
    const approved = this.registry.tools.get(name);
    if (!approved) throw new GatewayError('TOOL_NOT_ALLOWED', 'Tool is not approved.');
    const { backend, tools } = await this.discover(approved.module);
    if (!tools.has(approved.raw)) throw new GatewayError('TOOL_NOT_DISCOVERED', 'Approved tool was not discovered in its backend.');
    const result = await backend.call(approved.raw, args);
    if (!isObject(result) || !Array.isArray(result.content) ||
        (result.isError !== undefined && typeof result.isError !== 'boolean')) {
      const error = new GatewayError('BACKEND_PROTOCOL_ERROR', 'Backend returned an invalid tool result.');
      backend.fail(error);
      await backend.close();
      throw error;
    }
    return result;
  }
  async invoke(name, args) {
    if (name === 'catalog') {
      if (!exactKeys(args, [])) throw badArgs();
      return this.catalog();
    }
    if (name === 'describe') {
      if (!exactKeys(args, ['module']) || typeof args.module !== 'string') throw badArgs();
      return this.describe(args.module);
    }
    if (name === 'execute') {
      if (!exactKeys(args, ['tool_name', 'arguments']) || typeof args.tool_name !== 'string' || !isObject(args.arguments)) throw badArgs();
      return this.execute(args.tool_name, args.arguments);
    }
    throw new GatewayError('UNKNOWN_TOOL', 'Unknown gateway tool.');
  }
  close() {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.closePromise = Promise.all([...this.owned].map(backend => backend.close())).then(() => {
      this.backends.clear(); this.owned.clear();
    });
    return this.closePromise;
  }
}

const validId = id => typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
const textResult = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });

export class StdioServer {
  constructor(gateway, input, output) {
    this.gateway = gateway;
    this.input = input;
    this.writer = new JsonLineWriter(output);
    this.abort = new AbortController();
    this.initialized = false;
    this.ready = false;
    this.eof = false;
    // Once Node emits end, cancel even while backend initialize/call is pending.
    // Unconsumed paused input can delay end, so backlogged EOF is not immediate.
    this.onEnd = () => { this.eof = true; void this.close(); };
    input.once('end', this.onEnd);
    this.onOutputError = () => { void this.close(); };
    output.on('error', this.onOutputError);
  }
  async dispatch(message) {
    if (!isObject(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string' ||
        (Object.hasOwn(message, 'id') && !validId(message.id)) ||
        (message.params !== undefined && !isObject(message.params))) {
      return rpcError(null, -32600, 'Invalid JSON-RPC request.');
    }
    const hasId = Object.hasOwn(message, 'id');
    const { id, method } = message;
    const params = message.params ?? {};
    if (!hasId) {
      if (method === 'notifications/initialized' && this.initialized) this.ready = true;
      return undefined;
    }
    if (method === 'initialize') {
      if (this.initialized || typeof params.protocolVersion !== 'string' || !isObject(params.clientInfo) || !isObject(params.capabilities)) {
        return rpcError(id, -32602, 'Invalid initialize request.');
      }
      this.initialized = true;
      return { jsonrpc: '2.0', id, result: { protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'web3-lazy-gateway', version: '1.0.0' } } };
    }
    if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (!this.ready) return rpcError(id, -32000, 'Initialize the session first.');
    if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: FIXED_TOOLS } };
    if (method !== 'tools/call') return rpcError(id, -32601, 'Method not found.');
    if (typeof params.name !== 'string' || (params.arguments !== undefined && !isObject(params.arguments))) {
      return rpcError(id, -32602, 'Invalid tools/call parameters.');
    }
    try {
      const result = await this.gateway.invoke(params.name, params.arguments ?? {});
      return { jsonrpc: '2.0', id, result: params.name === 'execute' ? result : textResult(result) };
    } catch (error) {
      const safe = safeError(error);
      return { jsonrpc: '2.0', id, result: { isError: true,
        content: [{ type: 'text', text: JSON.stringify({ code: safe.code, message: safe.message }) }] } };
    }
  }
  async run() {
    try {
      for await (const frame of readFrames(this.input, this.abort.signal)) {
        if (this.abort.signal.aborted) break;
        let message;
        try { message = parseFrame(frame); }
        catch {
          await this.writer.send(rpcError(null, -32700, 'Parse error.'));
          continue;
        }
        const response = await this.dispatch(message);
        if (response && !this.abort.signal.aborted) {
          try { await this.writer.send(response); }
          catch (error) {
            if (error instanceof GatewayError && error.code === 'FRAME_TOO_LARGE') {
              await this.writer.send(rpcError(response.id, -32603, 'Response exceeds frame limit.'));
            } else throw error;
          }
        }
      }
    } finally { await this.close(); }
  }
  close() {
    if (this.closePromise) return this.closePromise;
    this.abort.abort();
    this.writer.close();
    this.input.pause();
    this.closePromise = this.gateway.close();
    return this.closePromise;
  }
}
