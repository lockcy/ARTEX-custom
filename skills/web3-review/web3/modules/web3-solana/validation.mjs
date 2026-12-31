import { createHash } from 'node:crypto';

export const LIMITS = Object.freeze({
  inputBytes: 1048576, depth: 20, nodes: 40000, arrayItems: 4096,
  objectKeys: 512, stringBytes: 350000, accountDataBytes: 262144,
  instructionDataBytes: 1024, sourceFileBytes: 65536, sourceTotalBytes: 262144,
  sourceFiles: 32, sourceCandidates: 200, snapshotAccounts: 64,
});
const FORBIDDEN = new Set(['__proto__', 'prototype', 'constructor']);
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const DIGITS = new Map([...ALPHABET].map((c, i) => [c, BigInt(i)]));
export const U64_MAX = 18446744073709551615n;

export class InputError extends Error {
  constructor(message) { super(message); this.name = 'InputError'; this.code = 'INVALID_INPUT'; }
}
export function invalid(path, reason) { throw new InputError(path + ': ' + reason); }
export function sha256(bytes) { return createHash('sha256').update(bytes).digest('hex'); }
export function assertJson(value) {
  let bytes = 0, nodes = 0;
  const active = new WeakSet();
  function count(size) { bytes += size; if (bytes > LIMITS.inputBytes) invalid('$', 'input byte cap exceeded'); }
  function visit(v, depth) {
    if (++nodes > LIMITS.nodes || depth > LIMITS.depth) invalid('$', 'JSON complexity cap exceeded');
    if (v === null) { count(4); return; }
    if (typeof v === 'string') {
      if (Buffer.byteLength(v) > LIMITS.stringBytes) invalid('$', 'string byte cap exceeded');
      count(Buffer.byteLength(JSON.stringify(v))); return;
    }
    if (typeof v === 'boolean') { count(5); return; }
    if (typeof v === 'number') {
      if (!Number.isFinite(v) || (Number.isInteger(v) && !Number.isSafeInteger(v))) invalid('$', 'non-finite or imprecise JSON number');
      count(String(v).length); return;
    }
    if (typeof v !== 'object') invalid('$', 'only JSON values are accepted');
    if (active.has(v)) invalid('$', 'cyclic input');
    const proto = Object.getPrototypeOf(v);
    if (Array.isArray(v) ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) invalid('$', 'non-plain object prototype');
    active.add(v);
    const keys = Reflect.ownKeys(v);
    if (Array.isArray(v)) {
      if (v.length > LIMITS.arrayItems || keys.length !== v.length + 1) invalid('$', 'oversized, sparse or extended array');
      count(2 + v.length);
      for (let i = 0; i < v.length; i++) {
        const d = Object.getOwnPropertyDescriptor(v, String(i));
        if (!d || !Object.hasOwn(d, 'value') || !d.enumerable) invalid('$', 'array accessors or holes are not JSON');
        visit(d.value, depth + 1);
      }
    } else {
      if (keys.length > LIMITS.objectKeys) invalid('$', 'object key cap exceeded');
      count(2 + keys.length);
      for (const key of keys) {
        if (typeof key !== 'string' || FORBIDDEN.has(key)) invalid('$', 'forbidden object key');
        if (Buffer.byteLength(key) > 256) invalid('$', 'object key byte cap exceeded');
        const d = Object.getOwnPropertyDescriptor(v, key);
        if (!d || !Object.hasOwn(d, 'value') || !d.enumerable) invalid('$', 'accessors or hidden properties are not JSON');
        count(Buffer.byteLength(JSON.stringify(key)) + 1);
        visit(d.value, depth + 1);
      }
    }
    active.delete(v);
  }
  visit(value, 0);
}

export function validateSchema(schema, value, path = '$') {
  if (schema.anyOf) {
    for (const branch of schema.anyOf) {
      try { validateSchema(branch, value, path); return; } catch (e) { if (!(e instanceof InputError)) throw e; }
    }
    invalid(path, 'does not match a supported shape');
  }
  if (Object.hasOwn(schema, 'const') && value !== schema.const) invalid(path, 'unexpected literal');
  if (schema.enum && !schema.enum.includes(value)) invalid(path, 'unsupported value');
  const types = schema.type === undefined ? [] : Array.isArray(schema.type) ? schema.type : [schema.type];
  const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  if (types.length && !types.includes(type) && !(type === 'number' && types.includes('integer') && Number.isSafeInteger(value))) invalid(path, 'unexpected value type');
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) invalid(path, 'string too short');
    if (schema.maxLength !== undefined && value.length > schema.maxLength) invalid(path, 'string too long');
    if (schema['x-maxUtf8Bytes'] !== undefined && Buffer.byteLength(value) > schema['x-maxUtf8Bytes']) invalid(path, 'string byte cap exceeded');
    if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) invalid(path, 'invalid string format');
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum || schema.maximum !== undefined && value > schema.maximum) invalid(path, 'number outside bounds');
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems || schema.maxItems !== undefined && value.length > schema.maxItems) invalid(path, 'array outside size bounds');
    if (schema.items) value.forEach((v, i) => validateSchema(schema.items, v, path + '[' + i + ']'));
  } else if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value);
    if (schema.minProperties !== undefined && keys.length < schema.minProperties || schema.maxProperties !== undefined && keys.length > schema.maxProperties) invalid(path, 'object outside size bounds');
    for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) invalid(path + '.' + key, 'required field missing');
    for (const key of keys) {
      if (schema.propertyNames) validateSchema(schema.propertyNames, key, path + '.<key>');
      if (Object.hasOwn(schema.properties ?? {}, key)) validateSchema(schema.properties[key], value[key], path + '.' + key);
      else if (schema.additionalProperties === false) invalid(path, 'unknown key ' + key.slice(0, 80));
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') validateSchema(schema.additionalProperties, value[key], path + '.' + key);
    }
  }
}
export function uint64(value, path) {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(value) || BigInt(value) > U64_MAX) invalid(path, 'expected canonical decimal u64 string');
  return value;
}
export function encodeBase58(bytes) {
  let n = 0n;
  for (const byte of bytes) n = n * 256n + BigInt(byte);
  let text = '';
  while (n > 0n) { text = ALPHABET[Number(n % 58n)] + text; n /= 58n; }
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  return '1'.repeat(zeros) + text;
}
export function decodeBase58(text, path, maxBytes = 32, exactBytes) {
  const maxChars = Math.ceil(maxBytes * 1.366) + 1;
  if (typeof text !== 'string' || text.length > maxChars || !/^[1-9A-HJ-NP-Za-km-z]*$/.test(text)) invalid(path, 'invalid bounded Base58');
  let n = 0n;
  for (const char of text) n = n * 58n + DIGITS.get(char);
  let hex = n.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  const tail = n === 0n ? Buffer.alloc(0) : Buffer.from(hex, 'hex');
  let zeros = 0;
  while (text[zeros] === '1') zeros++;
  const decoded = Buffer.concat([Buffer.alloc(zeros), tail]);
  if (decoded.length > maxBytes || exactBytes !== undefined && decoded.length !== exactBytes || encodeBase58(decoded) !== text) invalid(path, 'noncanonical Base58 or wrong decoded length');
  return decoded;
}
export function pubkey(text, path) { decodeBase58(text, path, 32, 32); return text; }
export function base64(text, path, maxBytes = LIMITS.accountDataBytes) {
  if (typeof text !== 'string' || text.length > 4 * Math.ceil(maxBytes / 3) || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text)) invalid(path, 'expected canonical padded Base64');
  const bytes = Buffer.from(text, 'base64');
  if (bytes.length > maxBytes || bytes.toString('base64') !== text) invalid(path, 'noncanonical Base64 or byte cap exceeded');
  return bytes;
}
export function context(input, path = '$.context') {
  if (input.slot !== undefined && input.slot !== null) uint64(input.slot, path + '.slot');
  return { slot: input.slot ?? null, commitment: input.commitment ?? null, cluster: input.cluster ?? null };
}
export function byteSummary(bytes) { return { byteLength: bytes.length, sha256: sha256(bytes), prefixHex: bytes.subarray(0, 16).toString('hex') }; }
export function envelope(kind, value) {
  return { schemaVersion: '0.2.0', kind, provenance: 'caller-supplied; offline; not independently authenticated', ...value };
}
export function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) { Object.values(value).forEach(deepFreeze); Object.freeze(value); }
  return value;
}
