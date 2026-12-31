// Text-only heuristics: no HTML parser, JavaScript interpreter, or network access.
export function extract(text) {
  const urls = [], addresses = [], chainIds = [];
  const limit = 1000;
  let truncated = false;
  const add = (list, item) => { if (list.length < limit) list.push(item); else truncated = true; };
  for (const m of text.matchAll(/\b(?:https?|wss?):\/\/[^\s<>"'\x60\\]+/gi)) {
    const value = m[0].replace(/[),.;\]}]+$/, '');
    try { const u = new URL(value); if (u.hostname && !u.username && !u.password && !/^[a-z]+:\/\/[^/?#]*@/i.test(value)) { u.search=''; u.hash=''; add(urls, {value:u.href, offset:m.index, scheme:u.protocol.slice(0,-1), kind:'candidate', query_redacted:true}); } } catch {}
  }
  for (const m of text.matchAll(/(?<![a-zA-Z0-9_])0x[0-9a-fA-F]{40}(?![a-zA-Z0-9_])/g))
    add(addresses, {value:m[0], offset:m.index, kind:'candidate', checksum:'unchecked'});
  for (const m of text.matchAll(/\bchainId\b["']?\s*[:=]\s*["']?(0x[0-9a-fA-F]+|[0-9]+)(?![a-zA-Z0-9_])/gi)) {
    if ((m[1].startsWith('0x') && m[1].length > 66) || (!m[1].startsWith('0x') && m[1].length > 78)) { truncated = true; continue; }
    try { const n=BigInt(m[1]); if (n >= (1n << 256n)) { truncated = true; continue; } add(chainIds, {value:m[1], decimal:n.toString(), offset:m.index, kind:'candidate'}); } catch {}
  }
  return {urls, addresses, chainIds, truncated};
}
