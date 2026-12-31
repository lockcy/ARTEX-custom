'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { validateGraph, mergeGraphs, ValidationError, LIMITS } = require('./graph');
const graph = () => ({ nodes: [{ id:'n', type:'asset', status:'observed', evidenceRefs:['e'] }], edges: [{ id:'r', source:'n', target:'n', type:'self', status:'static', evidenceRefs:['e'] }], evidence: [{ id:'e', type:'record', status:'observed' }] });
test('validates graph and exposes unknown coverage', () => { const r = validateGraph(graph()); assert.equal(r.coverage.completeness, 'unknown'); assert.equal(r.coverage.statuses.static.edges, 1); });
test('rejects missing references and unsupported claims', () => {
  const missingEvidence = graph(); missingEvidence.nodes[0].evidenceRefs = ['absent']; assert.throws(() => validateGraph(missingEvidence), ValidationError);
  const missingNode = graph(); missingNode.edges[0].target = 'absent'; assert.throws(() => validateGraph(missingNode), ValidationError);
  const unsupported = graph(); unsupported.nodes[0].evidenceRefs = []; assert.throws(() => validateGraph(unsupported), ValidationError);
  const unknown = graph(); unknown.nodes[0].status = 'unknown'; unknown.nodes[0].evidenceRefs = []; assert.doesNotThrow(() => validateGraph(unknown));
  const invalid = graph(); invalid.nodes[0].status = 'confirmed'; assert.throws(() => validateGraph(invalid), ValidationError);
});
test('each graph must resolve its own references', () => { const a = graph(); a.evidence = []; assert.throws(() => mergeGraphs([a, graph()]), ValidationError); });
test('preserves conflicting records without inferring relationships', () => { const a = graph(); const b = graph(); b.nodes[0].type = 'other'; b.edges = []; const r = mergeGraphs([a,b]); assert.equal(r.graph.nodes.length, 2); assert.equal(r.conflicts.length, 1); assert.equal(r.graph.edges.length, 1); });
test('result is stable across source, field and reference order', () => { const a = graph(), b = graph(); b.nodes[0].data = { z: 1, a: 2 }; assert.equal(JSON.stringify(mergeGraphs([a,b])), JSON.stringify(mergeGraphs([b,a]))); });
test('rejects oversize input, excessive counts, unsafe values and cycles', () => { const g = graph(); g.nodes[0].data = 'x'.repeat(LIMITS.stringBytes + 1); assert.throws(() => validateGraph(g), ValidationError); assert.throws(() => mergeGraphs(Array(LIMITS.graphs + 1).fill(graph())), ValidationError); const x = graph(); x.nodes[0].data = x; assert.throws(() => validateGraph(x), ValidationError); const y = graph(); y.nodes[0].data = NaN; assert.throws(() => validateGraph(y), ValidationError); });
