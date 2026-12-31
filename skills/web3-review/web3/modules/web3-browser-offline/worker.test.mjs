import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { MAX_RESPONSE } from './server.mjs';
const { extractText } = createRequire(import.meta.url)('./worker.cjs');
function extract(values, title = '') {
  const parentElement = { tagName:'DIV', getClientRects:()=>[1] };
  let index=0;
  globalThis.document = { body:{}, title, createTreeWalker:()=>({ nextNode:()=> index < values.length ? {parentElement,nodeValue:values[index++]} : null }) };
  globalThis.NodeFilter = { SHOW_TEXT:4 };
  globalThis.getComputedStyle = ()=>({display:'block',visibility:'visible'});
  try { return extractText(); } finally { delete globalThis.document; delete globalThis.NodeFilter; delete globalThis.getComputedStyle; }
}
test('single oversized text node is marked truncated, exact boundary is not', () => {
  const long=extract(['x'.repeat(16001)]);
  assert.equal(long.text.length,16000); assert.equal(long.truncated,true);
  assert.equal(extract(['x'.repeat(16000)]).truncated,false);
});
test('maximum escaped worker output fits byte limit', () => {
  const result=extract(['\u0001'.repeat(16000)],'\u0001'.repeat(512));
  const encoded=Buffer.from(JSON.stringify(result));
  assert.ok(encoded.length > 50000); assert.ok(encoded.length <= MAX_RESPONSE);
  assert.equal(JSON.parse(encoded).text.length,16000);
});
