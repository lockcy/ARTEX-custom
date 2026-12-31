import { ensure } from './errors.mjs';

// Parse numeric lexemes before any Number conversion. Non-integer notation and
// unsafe integers remain their exact decimal text, including exponent spelling.
export function parseLosslessJson(text, { maxDepth = 64, maxNodes = 100000 } = {}) {
  ensure(typeof text === 'string', 'INVALID_RESPONSE');
  let at = 0, nodes = 0;
  const invalid = () => ensure(false, 'INVALID_RESPONSE');
  const space = () => { while (at < text.length && /[ \t\r\n]/.test(text[at])) at++; };
  function string() {
    const start = at++;
    let escaped = false;
    while (at < text.length) {
      const ch = text[at++];
      if (!escaped && ch === '"') {
        // JSON.parse sees ONLY an already-delimited string token, never a number.
        try { return JSON.parse(text.slice(start, at)); } catch { return invalid(); }
      }
      if (!escaped && ch.charCodeAt(0) < 32) invalid();
      if (!escaped && ch === '\\') escaped = true;
      else escaped = false;
    }
    return invalid();
  }
  const number = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
  function value(depth) {
    ensure(depth <= maxDepth && ++nodes <= maxNodes, 'RESPONSE_LIMIT');
    space();
    const ch = text[at];
    if (ch === '"') return string();
    if (ch === '{') {
      at++; space();
      const result = {}, keys = new Set();
      if (text[at] === '}') { at++; return result; }
      for (;;) {
        if (text[at] !== '"') invalid();
        const key = string();
        if (keys.has(key) || ['__proto__','prototype','constructor'].includes(key)) invalid();
        keys.add(key); space();
        if (text[at++] !== ':') invalid();
        const item = value(depth + 1);
        Object.defineProperty(result, key, { value: item, enumerable: true, writable: true, configurable: true });
        space();
        if (text[at] === '}') { at++; return result; }
        if (text[at++] !== ',') invalid();
        space();
      }
    }
    if (ch === '[') {
      at++; space(); const result = [];
      if (text[at] === ']') { at++; return result; }
      for (;;) {
        result.push(value(depth + 1)); space();
        if (text[at] === ']') { at++; return result; }
        if (text[at++] !== ',') invalid();
      }
    }
    for (const [token, item] of [['true', true], ['false', false], ['null', null]]) {
      if (text.startsWith(token, at)) { at += token.length; return item; }
    }
    number.lastIndex = at;
    const matched = number.exec(text);
    if (!matched) return invalid();
    const token = matched[0]; at = number.lastIndex;
    if (/[.eE]/.test(token) || token === '-0') return token;
    // Short-circuit huge integers rather than allocating an unbounded BigInt.
    if (token.replace('-', '').length > 16) return token;
    const numeric = Number(token);
    return Number.isSafeInteger(numeric) ? numeric : token;
  }
  const result = value(0); space();
  if (at !== text.length) invalid();
  return result;
}
