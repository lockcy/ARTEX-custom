import { createHash } from 'node:crypto';
import { ensure } from './errors.mjs';
const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function record(value) {
  ensure(value !== null && typeof value === 'object' && !Array.isArray(value));
  const proto = Object.getPrototypeOf(value);
  ensure(proto === Object.prototype || proto === null);
  ensure(Object.getOwnPropertySymbols(value).length === 0);
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    ensure(!['__proto__','constructor','prototype'].includes(key) && Object.hasOwn(descriptor,'value') && descriptor.enumerable);
    ensure(descriptor.value !== undefined);
  }
  return value;
}
export function keys(value, allowed, required = []) {
  record(value);
  ensure(Object.keys(value).every(key => allowed.includes(key)) && required.every(key => Object.hasOwn(value,key)));
}
export function choice(value, allowed, fallback) {
  if (value === undefined && fallback !== undefined) return fallback;
  ensure(typeof value === 'string' && allowed.includes(value)); return value;
}
export function integer(value, min, max, fallback) {
  if (value === undefined && fallback !== undefined) return fallback;
  ensure(typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max); return value;
}
export function decimal(value, { min = 0n, max = 9223372036854775807n } = {}) {
  if (typeof value === 'number') { ensure(Number.isSafeInteger(value)); value = String(value); }
  ensure(typeof value === 'string' && /^(?:0|[1-9][0-9]{0,18})$/.test(value));
  ensure(BigInt(value) >= min && BigInt(value) <= max); return value;
}
export function base58(value, bytes) {
  ensure(typeof value === 'string' && value.length >= 1 && value.length <= Math.ceil(bytes * 1.4) + 2 && /^[1-9A-HJ-NP-Za-km-z]+$/.test(value));
  let n = 0n;
  for (const ch of value) n = n * 58n + BigInt(BASE58.indexOf(ch));
  const prefix = value.match(/^1*/)[0].length;
  const hex = n === 0n ? '' : n.toString(16).padStart(Math.ceil(n.toString(16).length / 2) * 2, '0');
  const decoded = Buffer.concat([Buffer.alloc(prefix), Buffer.from(hex,'hex')]);
  ensure(decoded.length === bytes); return decoded;
}
export function validatedList(value, min, max, validate) {
  ensure(Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype && Object.getOwnPropertySymbols(value).length === 0);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const length = descriptors.length?.value;
  ensure(Number.isInteger(length) && length >= min && length <= max && Object.keys(descriptors).length === length + 1);
  const result = [];
  for (let i = 0; i < length; i++) {
    const descriptor = descriptors[String(i)];
    ensure(descriptor && Object.hasOwn(descriptor,'value') && descriptor.enumerable);
    result.push(validate(descriptor.value));
  }
  return result;
}
export function solAddress(value) { base58(value,32); return value; }
export function solSignature(value) { base58(value,64); return value; }
export function tronAddress(value) {
  ensure(typeof value === 'string');
  if (/^41[a-fA-F0-9]{40}$/.test(value)) return value.toLowerCase();
  const decoded = base58(value,25);
  const sum = createHash('sha256').update(createHash('sha256').update(decoded.subarray(0,21)).digest()).digest().subarray(0,4);
  ensure(decoded[0] === 0x41 && decoded.subarray(21).equals(sum));
  return decoded.subarray(0,21).toString('hex');
}
export function hexHash(value) { ensure(typeof value === 'string' && /^[a-fA-F0-9]{64}$/.test(value)); return value.toLowerCase(); }
const BECH32 = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
export function cosmosAddress(value) {
  ensure(typeof value === 'string' && value.length >= 14 && value.length <= 128 && value === value.toLowerCase());
  const split = value.lastIndexOf('1'), hrp = value.slice(0,split), suffix = value.slice(split+1);
  ensure(/^[a-z][a-z0-9]{0,82}$/.test(hrp) && suffix.length >= 7 && [...suffix].every(ch => BECH32.includes(ch)));
  const words = [...suffix].map(ch => BECH32.indexOf(ch));
  const expanded = [...hrp].map(ch=>ch.charCodeAt(0)>>5).concat([0],[...hrp].map(ch=>ch.charCodeAt(0)&31),words);
  let chk = 1;
  for (const v of expanded) {
    const top = chk >>> 25; chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i=0;i<5;i++) if ((top >>> i) & 1) chk ^= [0x3b6a57b2,0x26508e6d,0x1ea119fa,0x3d4233dd,0x2a1462b3][i];
  }
  ensure((chk >>> 0) === 1);
  let bits = 0, acc = 0, bytes = 0;
  for (const word of words.slice(0,-6)) { acc = ((acc << 5) | word) & 0xffff; bits += 5; while (bits >= 8) { bits -= 8; bytes++; } }
  ensure(bits < 5 && ((acc << (8-bits)) & 255) === 0 && [20,32].includes(bytes)); return value;
}
export function pageKey(value) {
  ensure(typeof value === 'string' && value.length > 0 && value.length <= 344 && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value));
  const bytes = Buffer.from(value,'base64'); ensure(bytes.length <= 256 && bytes.toString('base64') === value); return value;
}
export function pagination(args) {
  const query = new URLSearchParams({ 'pagination.limit': String(integer(args.limit,1,50,20)), 'pagination.count_total': 'false' });
  if (args.page_key !== undefined) query.set('pagination.key',pageKey(args.page_key));
  return query.toString();
}
