'use strict';

// This module accepts JSON data only. It never reads files or accesses a network.
const LIMITS = Object.freeze({ bytes: 1024 * 1024, graphs: 20, nodes: 1000, edges: 2000, evidence: 2000, depth: 24, stringBytes: 16384 });
const STATUSES = new Set(['observed', 'static', 'inferred', 'unknown']);
class ValidationError extends Error { constructor(message) { super(message); this.name = 'ValidationError'; } }
function fail(message) { throw new ValidationError(message); }
function object(v, where) {
  if (v === null || typeof v !== 'object' || Array.isArray(v) || (Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null)) fail(where + ' must be an object');
}
function keys(v, allowed, where) {
  for (const k of Object.keys(v)) if (!allowed.includes(k)) fail(where + ' has unexpected field ' + k);
}
function text(v, where) {
  if (typeof v !== 'string' || !v.trim() || Buffer.byteLength(v, 'utf8') > LIMITS.stringBytes) fail(where + ' must be a nonempty bounded string');
}
function json(v, where, depth = 0, seen = new Set()) {
  if (depth > LIMITS.depth) fail(where + ' exceeds maximum depth');
  if (v === null || typeof v === 'boolean') return;
  if (typeof v === 'number') { if (!Number.isFinite(v)) fail(where + ' must contain finite numbers'); return; }
  if (typeof v === 'string') { if (Buffer.byteLength(v, 'utf8') > LIMITS.stringBytes) fail(where + ' contains an oversized string'); return; }
  if (typeof v !== 'object') fail(where + ' must contain JSON values only');
  if (seen.has(v)) fail(where + ' must not be cyclic');
  seen.add(v);
  if (Array.isArray(v)) { for (const x of v) json(x, where, depth + 1, seen); }
  else { object(v, where); for (const [k, x] of Object.entries(v)) { if (Buffer.byteLength(k, 'utf8') > LIMITS.stringBytes) fail(where + ' contains an oversized key'); json(x, where, depth + 1, seen); } }
  seen.delete(v);
}
function canonical(v) {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])]));
  return v;
}
function stable(v) { return JSON.stringify(canonical(v)); }
function size(v) { json(v, 'input'); if (Buffer.byteLength(JSON.stringify(v), 'utf8') > LIMITS.bytes) fail('input exceeds byte limit'); }
function array(v, name, max) { if (!Array.isArray(v) || v.length > max) fail(name + ' must be an array of at most ' + max); }
function record(v, group, i) {
  const at = group + '[' + i + ']'; object(v, at);
  const common = ['id', 'type', 'status', 'data'];
  keys(v, group === 'edges' ? [...common, 'source', 'target', 'evidenceRefs'] : group === 'nodes' ? [...common, 'evidenceRefs'] : common, at);
  text(v.id, at + '.id'); text(v.type, at + '.type');
  if (!STATUSES.has(v.status)) fail(at + '.status is invalid');
  if (group === 'edges') { text(v.source, at + '.source'); text(v.target, at + '.target'); }
  if (group !== 'evidence') {
    array(v.evidenceRefs, at + '.evidenceRefs', LIMITS.evidence);
    if (v.status !== 'unknown' && v.evidenceRefs.length === 0) fail(at + ' requires evidence references');
    const seen = new Set();
    for (const ref of v.evidenceRefs) { text(ref, at + '.evidenceRefs'); if (seen.has(ref)) fail(at + ' has duplicate evidence reference'); seen.add(ref); }
  }
}
function checkGraph(graph) {
  object(graph, 'graph'); keys(graph, ['nodes', 'edges', 'evidence'], 'graph');
  for (const group of ['nodes', 'edges', 'evidence']) {
    array(graph[group], group, LIMITS[group]);
    graph[group].forEach((v, i) => record(v, group, i));
  }
  const nodes = new Set(graph.nodes.map(x => x.id));
  const evidence = new Set(graph.evidence.map(x => x.id));
  for (const group of ['nodes', 'edges']) for (const item of graph[group]) {
    for (const ref of item.evidenceRefs) if (!evidence.has(ref)) fail(group + ' ' + item.id + ' references missing evidence ' + ref);
    if (group === 'edges' && (!nodes.has(item.source) || !nodes.has(item.target))) fail('edge ' + item.id + ' references missing node');
  }
}
function normalize(item, group) {
  const copy = canonical(item);
  if (group !== 'evidence') copy.evidenceRefs.sort();
  return copy;
}
function result(graphs) {
  const graph = {}; const conflicts = [];
  for (const group of ['nodes', 'edges', 'evidence']) {
    const byId = new Map();
    for (const source of graphs) for (const raw of source[group]) {
      const item = normalize(raw, group); const encoded = stable(item);
      if (!byId.has(item.id)) byId.set(item.id, new Map());
      byId.get(item.id).set(encoded, item);
    }
    graph[group] = [];
    for (const id of [...byId.keys()].sort()) {
      const variants = [...byId.get(id).entries()].sort((a,b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0).map(x => x[1]);
      graph[group].push(...variants);
      if (variants.length > 1) conflicts.push({ group, id, variants });
    }
  }
  const statuses = {};
  for (const status of ['observed', 'static', 'inferred', 'unknown']) {
    statuses[status] = Object.fromEntries(['nodes', 'edges', 'evidence'].map(group => [group, graph[group].filter(item => item.status === status).length]));
  }
  return canonical({ graph, conflicts, coverage: { statuses, completeness: 'unknown', note: 'Only supplied records are covered; absence and completeness are unknown.' } });
}
function validateGraph(graph) { size(graph); checkGraph(graph); return result([graph]); }
function mergeGraphs(graphs) {
  size(graphs); array(graphs, 'graphs', LIMITS.graphs); if (!graphs.length) fail('graphs must not be empty');
  for (const graph of graphs) checkGraph(graph);
  for (const group of ['nodes', 'edges', 'evidence']) if (graphs.reduce((n, graph) => n + graph[group].length, 0) > LIMITS[group]) fail('combined ' + group + ' exceeds limit');
  return result(graphs);
}
module.exports = { LIMITS, ValidationError, validateGraph, mergeGraphs };
