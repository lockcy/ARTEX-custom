import dns from 'node:dns/promises';
import https from 'node:https';
import net from 'node:net';

export const MAX_BYTES = 1024 * 1024;
export const TIMEOUT_MS = 10000;

function ipv4Public(ip) {
  const a = ip.split('.').map(Number);
  if (a.length !== 4 || a.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [x,y,z] = a;
  return !(ip === '168.63.129.16' || ip === '100.100.100.200' || x === 0 || x === 10 || x === 127 || x >= 224 ||
    (x === 100 && y >= 64 && y <= 127) || (x === 169 && y === 254) ||
    (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) ||
    (x === 192 && y === 0 && (z === 0 || z === 2)) ||
    (x === 192 && y === 88 && z === 99) || (x === 198 && (y === 18 || y === 19 || (y === 51 && z === 100))) ||
    (x === 203 && y === 0 && z === 113));
}

function ipv6Words(ip) {
  if (ip.includes('%') || net.isIP(ip) !== 6) return null;
  let text = ip.toLowerCase();
  if (text.includes('.')) {
    const cut = text.lastIndexOf(':');
    const b = text.slice(cut + 1).split('.').map(Number);
    text = text.slice(0, cut + 1) + ((b[0] << 8) | b[1]).toString(16) + ':' + ((b[2] << 8) | b[3]).toString(16);
  }
  const parts = text.split('::');
  if (parts.length > 2) return null;
  const left = parts[0] ? parts[0].split(':') : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
  const zeros = 8 - left.length - right.length;
  if ((parts.length === 1 && zeros !== 0) || (parts.length === 2 && zeros < 1)) return null;
  return [...left, ...Array(zeros).fill('0'), ...right].map(n => parseInt(n, 16));
}

export function isPublicAddress(ip) {
  const family = net.isIP(ip);
  if (family === 4) return ipv4Public(ip);
  if (family !== 6) return false;
  const w = ipv6Words(ip);
  // Permit only global unicast; exclude documentation, protocol-assignment and transition ranges.
  return !!w && (w[0] & 0xe000) === 0x2000 &&
    !(w[0] === 0x2001 && (w[1] < 0x200 || w[1] === 0x0db8)) &&
    w[0] !== 0x2002 && !(w[0] === 0x3fff && (w[1] & 0xf000) === 0);
}

export function validateUrl(input) {
  if (typeof input !== 'string' || input.length > 8192 || !/^https:\/\//i.test(input)) throw new Error('A single explicit HTTPS URL is required');
  let url; try { url = new URL(input); } catch { throw new Error('Invalid URL'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port && url.port !== '443' || !url.hostname) throw new Error('URL must use HTTPS port 443 without credentials');
  // Reject even empty userinfo, which URL normalizes away.
  if (input.slice(input.indexOf('//') + 2).split(/[/?#]/, 1)[0].includes('@')) throw new Error('Credentials are forbidden');
  url.hash = '';
  return url;
}

export async function resolveTarget(url, lookup = dns.lookup) {
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const literalFamily = net.isIP(hostname);
  const records = literalFamily ? [{address: hostname, family: literalFamily}] : await lookup(hostname, {all:true, verbatim:true});
  if (!Array.isArray(records) || !records.length || records.some(r => !r || !isPublicAddress(r.address) || net.isIP(r.address) !== r.family)) throw new Error('DNS returned an invalid or non-public address');
  return records[0];
}

const MAX_CANDIDATES = 200;
const MAX_VALUE = 2048;

// Query strings and fragments may contain API keys, even when their names look harmless.
function safeUrl(value, base) {
  try {
    const u = base ? new URL(value, base) : new URL(value);
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) return null;
    // URL normalizes empty userinfo away.
    if (/^https?:\/\/[^/?#]*@/i.test(value)) return null;
    u.search = ''; u.hash = '';
    return u.href.length <= MAX_VALUE ? u.href : null;
  } catch { return null; }
}

function scanText(text, add, omit) {
  for (const m of text.matchAll(/\b0x[a-fA-F0-9]{40}\b/g)) add('evm_address', m[0]);
  for (const m of text.matchAll(/\bhttps?:\/\/[^\s"'<>\x60]+/gi)) {
    // Reject overlong strings before URL parsing; never emit query values.
    if (m[0].length > MAX_VALUE) { omit(); continue; }
    const value = safeUrl(m[0].replace(/[),.;]+$/, ''));
    if (value) add('url', value);
  }
  for (const m of text.matchAll(/\bchainId\b["']?\s{0,32}[:=]\s{0,32}["']?(0x[0-9a-fA-F]{1,16}|[0-9]{1,20})(?![0-9a-zA-Z])/gi)) add('chain_id', m[1]);
}

function extraction(source) {
  const found = [], seen = new Set(); let truncated = false;
  const add = (type, value) => {
    const key = type + ':' + value;
    if (seen.has(key)) return;
    if (found.length >= MAX_CANDIDATES) { truncated = true; return; }
    seen.add(key); found.push({type, value, source});
  };
  return {found, add, omit:() => { truncated = true; }, get truncated() { return truncated; }};
}

export function extractCandidates(html, source) {
  return extractHtml(html, safeUrl(source) ?? '[redacted]').candidates;
}

function extractHtml(html, source) {
  // Never interpret HTML as executable markup. Avoid extracting from scripts, styles or comments.
  // Single forward scan; an unclosed comment or raw-text element discards the remainder.
  const lower = html.toLowerCase(); let pos = 0; const pieces = []; const out = extraction(source);
  while (pos < html.length) {
    const at = lower.indexOf('<', pos);
    if (at < 0) { pieces.push(html.slice(pos)); break; }
    pieces.push(html.slice(pos, at));
    if (lower.startsWith('<!--', at)) { const end = lower.indexOf('-->', at + 4); if (end < 0) break; pos = end + 3; continue; }
    const tag = /^(script|style|noscript|template)(?=[\s/>])/.exec(lower.slice(at + 1, at + 12));
    if (!tag) { pieces.push('<'); pos = at + 1; continue; }
    const openEnd = lower.indexOf('>', at + 1 + tag[1].length); if (openEnd < 0) break;
    if (tag[1] === 'script' && openEnd - at > 8192) out.omit();
    if (tag[1] === 'script' && openEnd - at <= 8192) {
      const attrs = html.slice(at + 7, openEnd);
      const src = /(?:^|\s)src\s*=\s*(?:"([^"\s]*)"|'([^'\s]*)'|([^\s"'=<>\x60]+))/i.exec(attrs);
      const raw = src && (src[1] ?? src[2] ?? src[3]);
      if (raw && raw.length > MAX_VALUE) out.omit();
      if (raw && raw.length <= MAX_VALUE && !/^(?:[a-z][a-z0-9+.-]*:|\/\/|\\)/i.test(raw)) {
        const value = safeUrl(raw, source); if (value) out.add('script_src', value);
      }
    }
    const close = lower.indexOf('</' + tag[1], openEnd + 1); if (close < 0) break;
    const closeEnd = lower.indexOf('>', close + 2 + tag[1].length); if (closeEnd < 0) break;
    pos = closeEnd + 1; pieces.push(' ');
  }
  scanText(pieces.join(''), out.add, out.omit);
  return {candidates:out.found, truncated:out.truncated};
}

export async function discover(input, options = {}) {
  const url = validateUrl(input);
  const timeout = options.timeoutMs ?? TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const target = await Promise.race([
      resolveTarget(url, options.lookup),
      new Promise((_, reject) => controller.signal.addEventListener('abort', () => reject(new Error('Request timed out')), {once:true}))
    ]);
    if (controller.signal.aborted) throw new Error('Request timed out');
    const result = await new Promise((resolve, reject) => {
      const hostname = url.hostname.replace(/^\[|\]$/g, '');
      const request = (options.request ?? https.request)({
        protocol:'https:', hostname, port:443, path:url.pathname + url.search, method:'GET', agent:false,
        servername: net.isIP(hostname) ? undefined : hostname,
        lookup: (_host, _opts, cb) => cb(null, target.address, target.family),
        headers: {'accept':'text/html, application/javascript, text/javascript','accept-encoding':'identity','user-agent':'web3-discovery/1.0'},
        signal:controller.signal
      }, response => {
        const status = response.statusCode ?? 0;
        if (status >= 300 && status < 400) { response.destroy(); reject(new Error('Redirects are forbidden')); return; }
        if (status < 200 || status >= 300) { response.destroy(); reject(new Error('HTTP status ' + status)); return; }
        const contentType = String(response.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
        const kind = contentType === 'text/html' ? 'html' :
          ['text/javascript','application/javascript','application/x-javascript','text/ecmascript','application/ecmascript'].includes(contentType) ? 'javascript' : null;
        if (!kind) { response.destroy(); reject(new Error('Unsupported response MIME type')); return; }
        if (response.headers['content-encoding'] && response.headers['content-encoding'].toLowerCase() !== 'identity') { response.destroy(); reject(new Error('Compressed responses are unsupported')); return; }
        const length = response.headers['content-length'];
        if (length && (!/^\d+$/.test(length) || Number(length) > MAX_BYTES)) { response.destroy(); reject(new Error('Response exceeds size limit')); return; }
        let size = 0; const chunks = [];
        response.on('data', chunk => { size += chunk.length; if (size > MAX_BYTES) { response.destroy(); reject(new Error('Response exceeds size limit')); } else chunks.push(chunk); });
        response.on('end', () => resolve({status, contentType, kind, bytes:size, text:Buffer.concat(chunks).toString('utf8')}));
        response.on('error', () => reject(new Error('HTTPS response failed')));
        response.on('aborted', () => reject(new Error('Response aborted')));
      });
      request.on('error', e => reject(new Error(controller.signal.aborted ? 'Request timed out' : 'HTTPS request failed')));
      request.end();
    });
    const source = safeUrl(url.href) ?? '[redacted]';
    let extracted;
    if (result.kind === 'html') extracted = extractHtml(result.text, source);
    else { const out = extraction(source); scanText(result.text, out.add, out.omit); extracted = {candidates:out.found, truncated:out.truncated}; }
    return {source, status:result.status, response:{status:result.status, contentType:result.contentType, kind:result.kind, bytes:result.bytes}, candidates:extracted.candidates, truncated:extracted.truncated};
  } finally { clearTimeout(timer); }
}
