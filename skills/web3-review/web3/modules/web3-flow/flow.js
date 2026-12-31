'use strict';

// Pure conversion of caller-provided JSON. No IO or inferred associations.
const LIMITS = Object.freeze({bytes: 1048576, observations: 1000, links: 2000, evidence: 2000, depth: 24, values: 50000, stringBytes: 16384, members: 10000});
const statuses = new Set(['observed', 'static', 'inferred', 'unknown']);
const kinds = new Set(['page', 'api', 'wallet_transaction', 'chain', 'contract']);
const forbidden = /^(?:cookie|cookies|setcookie|authorization|proxyauthorization|privatekey|secret|clientsecret|password|passwd|apikey|accesstoken|refreshtoken|sessiontoken|mnemonic|seedphrase|credential|credentials)$/i;
function fail() { throw new Error('Invalid input or forbidden sensitive data'); }
function obj(v) { if (!v || typeof v !== 'object' || Array.isArray(v) || (Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null)) fail(); }
function fields(v, allowed) { obj(v); for (const k of Object.keys(v)) if (!allowed.includes(k)) fail(); }
function text(v) { if (typeof v !== 'string' || !v.trim() || Buffer.byteLength(v) > LIMITS.stringBytes) fail(); return v; }
function status(v) { if (v === undefined) return 'unknown'; if (!statuses.has(v)) fail(); return v; }
function inspect(root) {
  let count = 0; const stack = [[root, 0]]; const visited = new Set();
  while (stack.length) {
    const [v, d] = stack.pop(); if (++count > LIMITS.values || d > LIMITS.depth) fail();
    if (typeof v === 'string') {
      if (Buffer.byteLength(v) > LIMITS.stringBytes || /\bBearer\s+\S+/i.test(v) || /[a-z][a-z0-9+.-]*:\/\/[^\s/?#]*@/i.test(v) || /[?&](?:access[_-]?token|api[_-]?key|authorization|password|secret)=/i.test(v)) fail();
    } else if (typeof v === 'number') { if (!Number.isFinite(v)) fail(); }
    else if (v === null || typeof v === 'boolean') {}
    else if (typeof v === 'object') {
      if (visited.has(v)) fail(); visited.add(v);
      if (!Array.isArray(v)) obj(v);
      const entries = Object.entries(v); if (entries.length > LIMITS.members) fail();
      for (const [k,x] of entries) { if (Buffer.byteLength(k) > LIMITS.stringBytes || forbidden.test(k.replace(/[^a-z0-9]/gi, ''))) fail(); stack.push([x,d+1]); }
    } else fail();
  }
  if (Buffer.byteLength(JSON.stringify(root)) > LIMITS.bytes) fail();
}
function arr(v, max) { if (!Array.isArray(v) || v.length > max) fail(); return v; }
function refs(v) { const a = v === undefined ? [] : arr(v, LIMITS.evidence); const seen = new Set(); for (const x of a) { text(x); if (seen.has(x)) fail(); seen.add(x); } return [...a].sort(); }
function sorted(v) { if (Array.isArray(v)) return v.map(sorted); if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map(k => [k,sorted(v[k])])); return v; }
function data(item) { const d = {}; if (item.source !== undefined) d.source = item.source; if (item.data !== undefined) d.observation = item.data; return d; }
function convert(input) {
  inspect(input); fields(input, ['observations','links','evidence']);
  const observations = arr(input.observations, LIMITS.observations);
  const links = arr(input.links === undefined ? [] : input.links, LIMITS.links);
  const evidence = arr(input.evidence === undefined ? [] : input.evidence, LIMITS.evidence);
  const ids = {nodes:new Set(),edges:new Set(),evidence:new Set()};
  function unique(group,id) { text(id); if (ids[group].has(id)) fail(); ids[group].add(id); }
  const out = {nodes:[],edges:[],evidence:[]};
  for (const item of evidence) { fields(item,['id','type','status','source','data']); unique('evidence',item.id); text(item.type); out.evidence.push({id:item.id,type:item.type,status:status(item.status),data:data(item)}); }
  for (const item of observations) { fields(item,['id','kind','status','evidenceRefs','source','data']); unique('nodes',item.id); if (!kinds.has(item.kind)) fail(); const s=status(item.status), r=refs(item.evidenceRefs); if(s !== 'unknown' && !r.length) fail(); out.nodes.push({id:item.id,type:item.kind,status:s,evidenceRefs:r,data:data(item)}); }
  for (const item of links) { fields(item,['id','type','source','target','status','evidenceRefs','provenance','data']); unique('edges',item.id); text(item.type); text(item.source); text(item.target); const s=status(item.status), r=refs(item.evidenceRefs); if(s !== 'unknown' && !r.length) fail(); out.edges.push({id:item.id,type:item.type,source:item.source,target:item.target,status:s,evidenceRefs:r,data:data({source:item.provenance,data:item.data})}); }
  for (const n of [...out.nodes,...out.edges]) { for (const ref of n.evidenceRefs) if (!ids.evidence.has(ref)) fail(); }
  for (const e of out.edges) if (!ids.nodes.has(e.source) || !ids.nodes.has(e.target)) fail();
  for (const list of Object.values(out)) list.sort((a,b)=>a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const result = sorted(out); if (Buffer.byteLength(JSON.stringify(result)) > LIMITS.bytes) fail(); return result;
}
module.exports = { convert, LIMITS };
