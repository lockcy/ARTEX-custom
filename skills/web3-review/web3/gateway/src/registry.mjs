import { open } from 'node:fs/promises';
import { GatewayError, MAX_FRAME_BYTES, parseFrame } from './transport.mjs';

export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const namePattern = /^[A-Za-z0-9_.:-]{1,128}$/;
const modulePattern = /^[A-Za-z0-9_-]{1,64}$/;
const invalid = () => new GatewayError('INVALID_REGISTRY', 'Registry configuration is invalid.');
const safeString = value => typeof value === 'string' && !value.includes('\0');

export async function loadRegistry(file) {
  if (!safeString(file) || !file) throw new GatewayError('REGISTRY_REQUIRED', 'WEB3_REGISTRY_FILE is required.');
  let handle;
  try {
    handle = await open(file, 'r');
    const bytes = Buffer.allocUnsafe(MAX_FRAME_BYTES + 1);
    let total = 0;
    while (total < bytes.length) {
      const { bytesRead } = await handle.read(bytes, total, bytes.length - total, null);
      if (!bytesRead) break;
      total += bytesRead;
    }
    if (total > MAX_FRAME_BYTES) throw invalid();
    return validateRegistry(parseFrame(bytes.subarray(0, total)));
  } catch (error) {
    if (error instanceof GatewayError && error.code === 'INVALID_REGISTRY') throw error;
    throw new GatewayError('INVALID_REGISTRY', 'Registry could not be loaded.');
  } finally { await handle?.close().catch(() => {}); }
}

export function validateRegistry(value) {
  if (!isObject(value) || !Array.isArray(value.modules) || value.modules.length > 128) throw invalid();
  const modules = new Map();
  const tools = new Map();
  for (const entry of value.modules) {
    if (!isObject(entry) || typeof entry.name !== 'string' || !modulePattern.test(entry.name) || modules.has(entry.name) ||
        !safeString(entry.command) || !entry.command || entry.command.length > 4096 ||
        !Array.isArray(entry.args) || entry.args.length > 256 ||
        entry.args.some(arg => !safeString(arg) || arg.length > 16384) ||
        !isObject(entry.env) || Object.keys(entry.env).length > 256 ||
        !Array.isArray(entry.tools) || entry.tools.length > 1024) throw invalid();
    const env = Object.create(null);
    const keys = new Set();
    for (const [key, item] of Object.entries(entry.env)) {
      const normalized = process.platform === 'win32' ? key.toUpperCase() : key;
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || keys.has(normalized) || !safeString(item) || item.length > 65536) throw invalid();
      keys.add(normalized);
      env[key] = item;
    }
    const module = { name: entry.name, command: entry.command, args: [...entry.args], env, tools: new Map() };
    const prefix = 'mcp__' + module.name + '__';
    for (const tool of entry.tools) {
      if (!isObject(tool) || typeof tool.name !== 'string' ||
          typeof tool.description !== 'string' || tool.description.length > 16384) throw invalid();
      const raw = tool.name.startsWith(prefix) ? tool.name.slice(prefix.length) : tool.name;
      if ((tool.name.startsWith('mcp__') && !tool.name.startsWith(prefix)) || !namePattern.test(raw)) throw invalid();
      const name = prefix + raw;
      if (tools.has(name) || module.tools.has(raw) || tools.size >= 4096) throw invalid();
      const normalized = Object.freeze({ name, raw, description: tool.description, module: module.name });
      module.tools.set(raw, normalized);
      tools.set(name, normalized);
    }
    modules.set(module.name, module);
  }
  return { modules, tools };
}

// An empty inherited allowlist: even PATH, NODE_OPTIONS, proxies, tokens and
// WEB3_REGISTRY_FILE are excluded. Only administrator registry env is passed.
export function childEnvironment(module) { return Object.assign(Object.create(null), module.env); }
