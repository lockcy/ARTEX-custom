import { spawn } from 'node:child_process';
import { win32 } from 'node:path';
import { GatewayError, JsonLineWriter, parseFrame, readFrames } from './transport.mjs';
import { childEnvironment, isObject } from './registry.mjs';

export const PROTOCOL_VERSION = '2024-11-05';
export const PRODUCTION_DEADLINES = Object.freeze({ discoveryMs: 12_000, callMs: 60_000, browserCallMs: 90_000 });
const CLOSED = () => new GatewayError('BACKEND_CLOSED', 'Backend is unavailable.');

// Use only the PID of a child we spawned. POSIX detached children lead a new
// process group; on Windows taskkill /T /F targets that owned process tree.
export async function terminateOwnedTree(child) {
  // Never signal a PID/group after observing its direct owner exit.
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    const root = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
    const taskkill = win32.join(root, 'System32', 'taskkill.exe');
    await new Promise(resolve => {
      let killer;
      let settled = false;
      const finish = () => { if (!settled) { settled = true; clearTimeout(timer); resolve(); } };
      const timer = setTimeout(() => { killer?.kill(); finish(); }, 2000);
      try {
        killer = spawn(taskkill, ['/PID', String(child.pid), '/T', '/F'], {
          stdio: 'ignore', shell: false, windowsHide: true, env: Object.create(null)
        });
        killer.once('error', finish);
        killer.once('exit', finish);
      } catch { finish(); }
    });
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch {}
    }
    return;
  }
  // Kill the owned group once while its leader is still observed alive.
  // No delayed signal is sent to an identifier that could have been reused.
  try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  if (child.exitCode === null && child.signalCode === null) {
    await new Promise(resolve => {
      const finish = () => { clearTimeout(timer); child.removeListener('exit', finish); resolve(); };
      const timer = setTimeout(finish, 1000);
      child.once('exit', finish);
    });
  }
}

export class Backend {
  constructor(module, deadlines = PRODUCTION_DEADLINES) {
    this.module = module;
    this.deadlines = deadlines;
    this.pending = new Map();
    this.nextId = 0;
    this.abort = new AbortController();
    this.closed = false;
    this.closePromise = undefined;
    try {
      this.child = spawn(module.command, module.args, {
        stdio: ['pipe', 'pipe', 'ignore'], shell: false,
        detached: process.platform !== 'win32', windowsHide: true,
        env: childEnvironment(module)
      });
    } catch { throw new GatewayError('BACKEND_START_FAILED', 'Backend could not be started.'); }
    this.writer = new JsonLineWriter(this.child.stdin);
    this.child.once('error', () => this.fail(new GatewayError('BACKEND_START_FAILED', 'Backend could not be started.')));
    this.child.once('exit', () => this.fail(CLOSED()));
    this.pump = this.read().catch(() => this.fail(new GatewayError('BACKEND_PROTOCOL_ERROR', 'Backend protocol failed.')));
  }
  async read() {
    try {
      for await (const frame of readFrames(this.child.stdout, this.abort.signal)) {
        const message = parseFrame(frame);
        if (!isObject(message) || message.jsonrpc !== '2.0') throw new GatewayError('BACKEND_PROTOCOL_ERROR', 'Backend returned an invalid response.');
        if (typeof message.method === 'string') {
          // Ping needs no client capability; all other client requests remain unsupported.
          if (Object.hasOwn(message, 'id')) {
            const response = message.method === 'ping' ? { result: {} } :
              { error: { code: -32601, message: 'Client method is not supported.' } };
            await this.writer.send({ jsonrpc: '2.0', id: message.id, ...response });
          }
          continue;
        }
        const pending = this.pending.get(message.id);
        if (!pending) continue;
        if (!Object.hasOwn(message, 'result') && !Object.hasOwn(message, 'error')) {
          throw new GatewayError('BACKEND_PROTOCOL_ERROR', 'Backend returned an invalid response.');
        }
        this.pending.delete(message.id);
        clearTimeout(pending.timer);
        if (Object.hasOwn(message, 'error')) pending.reject(new GatewayError('BACKEND_RPC_ERROR', 'Backend rejected the request.'));
        else pending.resolve(message.result);
      }
    } catch (error) {
      // Settle pending requests with the protocol failure before final EOF cleanup.
      this.fail(error instanceof GatewayError && error.code === 'BACKEND_PROTOCOL_ERROR' ? error :
        new GatewayError('BACKEND_PROTOCOL_ERROR', 'Backend protocol failed.'));
    } finally {
      if (!this.closed) this.fail(CLOSED());
    }
  }
  request(method, params, timeoutMs) {
    if (this.closed) return Promise.reject(CLOSED());
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const failure = new GatewayError('BACKEND_TIMEOUT', 'Backend request deadline exceeded.');
        this.fail(failure);
      }, Math.max(1, timeoutMs));
      this.pending.set(id, { resolve, reject, timer });
      this.writer.send({ jsonrpc: '2.0', id, method, params }).catch(() => this.fail(CLOSED()));
    });
  }
  fail(error) {
    if (this.closed) return;
    this.closed = true;
    this.abort.abort();
    this.writer.close();
    for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(error); }
    this.pending.clear();
    void this.close();
  }
  async discover() {
    const deadline = Date.now() + this.deadlines.discoveryMs;
    const remaining = () => {
      if (this.closed) throw CLOSED();
      const ms = deadline - Date.now();
      if (ms <= 0) {
        const error = new GatewayError('BACKEND_TIMEOUT', 'Backend discovery deadline exceeded.');
        this.fail(error);
        throw error;
      }
      return ms;
    };
    const init = await this.request('initialize', {
      protocolVersion: PROTOCOL_VERSION, capabilities: {},
      clientInfo: { name: 'web3-lazy-gateway', version: '1.0.0' }
    }, remaining());
    if (!isObject(init) || init.protocolVersion !== PROTOCOL_VERSION || !isObject(init.capabilities) ||
        !isObject(init.capabilities.tools)) {
      throw new GatewayError('BACKEND_PROTOCOL_ERROR', 'Backend does not support the required tools protocol.');
    }
    // Notification and every paginated tools/list share the same 12s budget.
    const notification = this.writer.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    let timer;
    try {
      await Promise.race([notification, new Promise((_, reject) => {
        timer = setTimeout(() => {
          const error = new GatewayError('BACKEND_TIMEOUT', 'Backend discovery deadline exceeded.');
          this.fail(error); reject(error);
        }, remaining());
      })]);
    } finally { clearTimeout(timer); }
    const discovered = new Map();
    const cursors = new Set();
    let cursor;
    for (let page = 0; page < 64; page++) {
      const response = await this.request('tools/list', cursor === undefined ? {} : { cursor }, remaining());
      if (!isObject(response) || !Array.isArray(response.tools)) throw new GatewayError('BACKEND_PROTOCOL_ERROR', 'Backend returned invalid tool metadata.');
      for (const tool of response.tools) {
        if (!isObject(tool) || typeof tool.name !== 'string' || tool.name.length > 128 ||
            !isObject(tool.inputSchema) || discovered.has(tool.name) || discovered.size >= 4096) {
          throw new GatewayError('BACKEND_PROTOCOL_ERROR', 'Backend returned invalid tool metadata.');
        }
        discovered.set(tool.name, tool);
      }
      if (response.nextCursor === undefined) return discovered;
      if (typeof response.nextCursor !== 'string' || !response.nextCursor || response.nextCursor.length > 4096 || cursors.has(response.nextCursor)) break;
      cursors.add(response.nextCursor);
      cursor = response.nextCursor;
    }
    throw new GatewayError('BACKEND_PROTOCOL_ERROR', 'Backend tool discovery exceeded its bounds.');
  }
  call(raw, args) {
    const timeout = /browser/i.test(this.module.name) ? this.deadlines.browserCallMs : this.deadlines.callMs;
    return this.request('tools/call', { name: raw, arguments: args }, timeout);
  }
  close() {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.abort.abort();
    this.writer.close();
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(CLOSED()); }
    this.pending.clear();
    // Keep the owner alive until its tree has been terminated; ending its
    // stdin first could let it orphan grandchildren before Windows /T runs.
    this.closePromise = (async () => {
      await terminateOwnedTree(this.child);
      this.child.stdin.destroy();
      this.child.stdout.destroy();
    })();
    return this.closePromise;
  }
}
