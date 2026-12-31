import https from 'node:https';
import { lookup as nativeLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { TextDecoder } from 'node:util';
import { ChainRpcError, ensure, fail } from './errors.mjs';
import { parseLosslessJson } from './lossless.mjs';

export const MAX_BYTES = 1024 * 1024;
export const TIMEOUT_MS = 15000;
const MAX_DNS_ADDRESSES = 64;

function ipv6Number(address) {
  const halves = address.toLowerCase().split('::');
  if (halves.length > 2 || address.includes('.') || address.includes('%')) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves[1] ? halves[1].split(':') : [];
  const words = halves.length === 2 ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right] : left;
  if (words.length !== 8 || words.some(word => !/^[a-f0-9]{1,4}$/.test(word))) return null;
  return words.reduce((result, word) => (result << 16n) | BigInt(parseInt(word, 16)), 0n);
}
function prefix(value, base, bits, width) { return value >> BigInt(width - bits) === base >> BigInt(width - bits); }
export function isPublicIp(address) {
  if (typeof address !== 'string' || address.includes('%')) return false;
  const family = isIP(address);
  if (family === 4) {
    const octets = address.split('.').map(Number);
    const n = octets.reduce((v, part) => v * 256 + part, 0);
    const ranges = [
      [0x00000000,8], [0x0a000000,8], [0x64400000,10], [0x7f000000,8],
      [0xa9fe0000,16], [0xac100000,12], [0xc0000000,24], [0xc0000200,24],
      [0xc0586300,24], [0xc0a80000,16], [0xc6120000,15], [0xc6336400,24],
      [0xcb007100,24], [0xc01fc400,24], [0xc034c100,24], [0xc0af3000,24],
      [0xe0000000,4], [0xf0000000,4],
    ];
    return !ranges.some(([base,bits]) => Math.floor(n / 2 ** (32-bits)) === Math.floor(base / 2 ** (32-bits)));
  }
  if (family !== 6) return false;
  const n = ipv6Number(address);
  if (n === null || !prefix(n, 0x20000000000000000000000000000000n, 3, 128)) return false;
  return ![
    [0x20010000000000000000000000000000n,23], // IETF special use incl. Teredo/ORCHID
    [0x20010db8000000000000000000000000n,32], // documentation
    [0x20020000000000000000000000000000n,16], // 6to4 (embedded IPv4)
    [0x3fff0000000000000000000000000000n,20], // documentation
    [0x2620004f800000000000000000000000n,48], // special-use AS112
  ].some(([base,bits]) => prefix(n, base, bits, 128));
}
function ipIdentity(address) {
  const family = isIP(address);
  if (family === 4) return address;
  if (family === 6) return ipv6Number(address)?.toString(16);
  return null;
}
export function parseEndpoint(value) {
  ensure(typeof value === 'string' && value.length <= 2048 && !/[\s\\]/.test(value), 'ENDPOINT_CONFIG');
  // Origin only: no credentials, provider API-key paths, query, or fragments.
  const authority = /^https:\/\/([a-z0-9.-]+)(?::([0-9]{1,5}))?\/?$/i.exec(value);
  ensure(authority && (!authority[2] || (Number(authority[2]) >= 1 && Number(authority[2]) <= 65535)), 'ENDPOINT_CONFIG');
  let url; try { url = new URL(value); } catch { fail('ENDPOINT_CONFIG'); }
  const host = url.hostname;
  ensure(url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash && url.pathname === '/', 'ENDPOINT_CONFIG');
  ensure(host.length <= 253 && !isIP(host) && !host.includes(':') && !host.startsWith('['), 'ENDPOINT_CONFIG');
  const labels = host.toLowerCase().split('.');
  ensure(labels.length >= 2 && labels.every(label => label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)), 'ENDPOINT_CONFIG');
  ensure(/^[a-z][a-z0-9-]*$/.test(labels.at(-1)), 'ENDPOINT_CONFIG');
  ensure(!['localhost','local','localdomain','internal','intranet','lan','home','corp','test','invalid','example','onion','arpa','alt'].includes(labels.at(-1)), 'ENDPOINT_CONFIG');
  return Object.freeze({ hostname: host.toLowerCase(), port: url.port ? Number(url.port) : 443 });
}
export function validateDnsRecords(records) {
  ensure(Array.isArray(records) && records.length > 0 && records.length <= MAX_DNS_ADDRESSES, 'DNS_REJECTED');
  for (const row of records) ensure(row && (row.family === 4 || row.family === 6) && isIP(row.address) === row.family && isPublicIp(row.address), 'DNS_REJECTED');
  return records.map(row => Object.freeze({ address: row.address, family: row.family }));
}
export function createPinnedLookup(hostname, records) {
  const pins = validateDnsRecords(records);
  return (host, options, callback) => {
    if (typeof options === 'function') { callback = options; options = {}; }
    const family = typeof options === 'number' ? options : options?.family ?? 0;
    if (host?.toLowerCase() !== hostname || ![0,4,6].includes(family)) return callback(new ChainRpcError('DNS_REJECTED'));
    const matches = pins.filter(pin => !family || pin.family === family);
    if (!matches.length) return callback(new ChainRpcError('DNS_REJECTED'));
    if (typeof options === 'object' && options?.all) callback(null, matches.map(pin => ({ ...pin })));
    else callback(null, matches[0].address, matches[0].family);
  };
}

// Both seams are trusted code dependencies, never tool arguments. Tests inject
// DNS and ClientRequest doubles; production uses only Node's built-in HTTPS.
export function createHttpsTransport({ lookup = nativeLookup, request = https.request, timeoutMs = TIMEOUT_MS } = {}) {
  ensure(Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= TIMEOUT_MS);
  return async function transport(endpoint, plan, { signal } = {}) {
    if (signal?.aborted) fail('TIMEOUT');
    let req, response, timer, settled = false;
    const started = performance.now();
    const deadlineController = new AbortController();
    const combinedSignal = signal ? AbortSignal.any([signal, deadlineController.signal]) : deadlineController.signal;
    let stop;
    const deadline = new Promise((_, reject) => {
      stop = code => {
        if (settled) return;
        settled = true;
        const error = new ChainRpcError(code);
        reject(error); req?.destroy(); response?.destroy();
      };
      timer = setTimeout(() => deadlineController.abort(), timeoutMs);
    });
    const onAbort = () => stop('TIMEOUT');
    combinedSignal.addEventListener('abort', onAbort, { once: true });
    const work = (async () => {
      ensure(plan && ['GET','POST'].includes(plan.method) && typeof plan.path === 'string' && plan.path.startsWith('/') && !plan.path.startsWith('//') && !/[\r\n\\#]/.test(plan.path), 'INVALID_ARGUMENT');
      const payload = plan.body === undefined ? undefined : JSON.stringify(plan.body);
      ensure(payload === undefined || Buffer.byteLength(payload) <= 65536, 'INVALID_ARGUMENT');
      let rows;
      try { rows = await lookup(endpoint.hostname, { all: true, verbatim: true }); }
      catch { fail('DNS_REJECTED'); }
      if (settled) fail('TIMEOUT');
      const pins = validateDnsRecords(rows);
      const pinnedLookup = createPinnedLookup(endpoint.hostname, pins);
      const body = await new Promise((resolve, reject) => {
        const rejectSafe = code => reject(new ChainRpcError(code));
        const headers = { accept: 'application/json', 'accept-encoding': 'identity' };
        if (payload !== undefined) { headers['content-type'] = 'application/json'; headers['content-length'] = Buffer.byteLength(payload); }
        let verifiedPeer = false;
        try {
          req = request({
            protocol: 'https:', hostname: endpoint.hostname, port: endpoint.port,
            servername: endpoint.hostname, method: plan.method, path: plan.path,
            headers, agent: false, family: pins[0].family, lookup: pinnedLookup,
            rejectUnauthorized: true, minVersion: 'TLSv1.2', maxHeaderSize: 16384,
          }, res => {
            response = res;
            if (settled) { res.destroy(); return; }
            if (!verifiedPeer) { res.destroy(); rejectSafe('DNS_REJECTED'); return; }
            if (res.statusCode !== 200) { res.destroy(); rejectSafe('HTTP_STATUS'); return; }
            const type = res.headers['content-type'];
            if (typeof type !== 'string' || !/^application\/(?:json|[a-z0-9!#$&^_.+-]+\+json)(?:\s*;\s*charset=utf-8)?$/i.test(type)) { res.destroy(); rejectSafe('INVALID_RESPONSE'); return; }
            if (res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity') { res.destroy(); rejectSafe('INVALID_RESPONSE'); return; }
            const length = res.headers['content-length'];
            if (length !== undefined && (typeof length !== 'string' || !/^(?:0|[1-9][0-9]*)$/.test(length) || Number(length) > MAX_BYTES)) { res.destroy(); rejectSafe('RESPONSE_LIMIT'); return; }
            const chunks = []; let bytes = 0, fragments = 0;
            res.on('data', chunk => {
              if (settled) return;
              const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              bytes += part.length;
              if (bytes > MAX_BYTES || ++fragments > 16384) { rejectSafe('RESPONSE_LIMIT'); res.destroy(); return; }
              chunks.push(part);
            });
            res.once('error', () => rejectSafe('TRANSPORT'));
            res.once('aborted', () => rejectSafe('TRANSPORT'));
            res.once('end', () => {
              if (!res.complete || (length !== undefined && bytes !== Number(length))) return rejectSafe('INVALID_RESPONSE');
              resolve(Buffer.concat(chunks, bytes));
            });
            res.once('close', () => { if (!res.complete) rejectSafe('TRANSPORT'); });
          });
          req.once('socket', socket => {
            socket.once('secureConnect', () => {
              const address = socket.remoteAddress, family = isIP(address ?? '');
              verifiedPeer = socket.authorized === true && isPublicIp(address) && pins.some(pin => pin.family === family && ipIdentity(pin.address) === ipIdentity(address));
              if (!verifiedPeer) { req.destroy(); rejectSafe('DNS_REJECTED'); }
            });
          });
          req.once('error', () => rejectSafe('TRANSPORT'));
          req.end(payload);
        } catch { req?.destroy(); rejectSafe('TRANSPORT'); }
      });
      if (settled) fail('TIMEOUT');
      let text;
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(body); } catch { fail('INVALID_RESPONSE'); }
      const value = parseLosslessJson(text);
      if (settled || combinedSignal.aborted || performance.now() - started >= timeoutMs) fail('TIMEOUT');
      return value;
    })();
    try { return await Promise.race([work, deadline]); }
    catch (error) { throw error instanceof ChainRpcError ? error : new ChainRpcError('TRANSPORT'); }
    finally { settled = true; clearTimeout(timer); combinedSignal.removeEventListener('abort', onAbort); req?.destroy(); response?.destroy(); }
  };
}
