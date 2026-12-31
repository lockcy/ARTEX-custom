import { fail } from './validation.mjs';
const alphabet = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const generators = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
function polymod(values) {
  let check = 1;
  for (const value of values) { const top = check >>> 25; check = (((check & 0x1ffffff) << 5) ^ value) >>> 0; for (let i = 0; i < 5; i++) if ((top >>> i) & 1) check = (check ^ generators[i]) >>> 0; }
  return check;
}
// BIP-173 Bech32 (not Bech32m), strict checksum/case/5-to-8 padding.
// Byte length is observed, never assumed to be a 20-byte Cosmos account.
export function decodeBech32(address, path = '$.address', expectedPrefix) {
  if (typeof address !== 'string' || address.length < 8 || address.length > 90 || /[^!-~]/.test(address)) fail('Bech32 length/character range invalid', path, 'invalid_bech32');
  if (address !== address.toLowerCase() && address !== address.toUpperCase()) fail('mixed-case Bech32 forbidden', path, 'invalid_bech32');
  const lower = address.toLowerCase(), separator = lower.lastIndexOf('1');
  if (separator < 1 || separator + 7 > lower.length) fail('Bech32 separator invalid', path, 'invalid_bech32');
  const prefix = lower.slice(0, separator), words = [];
  for (const char of lower.slice(separator + 1)) { const value = alphabet.indexOf(char); if (value < 0) fail('Bech32 alphabet invalid', path, 'invalid_bech32'); words.push(value); }
  const expanded = [...prefix].map(c => c.charCodeAt(0) >>> 5).concat([0], [...prefix].map(c => c.charCodeAt(0) & 31));
  if (polymod([...expanded, ...words]) !== 1) fail('Bech32 checksum invalid or unsupported Bech32m', path, 'invalid_bech32');
  if (expectedPrefix !== undefined && prefix !== expectedPrefix.toLowerCase()) fail('Bech32 prefix does not match explicit expectation', path, 'invalid_bech32');
  const bytes = []; let acc = 0, bits = 0;
  for (const value of words.slice(0, -6)) { acc = ((acc << 5) | value) & 4095; bits += 5; if (bits >= 8) { bits -= 8; bytes.push((acc >>> bits) & 255); } }
  if (bits >= 5 || ((acc << (8 - bits)) & 255) !== 0) fail('non-canonical Bech32 padding', path, 'invalid_bech32');
  return { address: lower, prefix, encoding: 'bech32', byte_length: bytes.length, bytes_hex: Buffer.from(bytes).toString('hex'), authority: 'checksum_only', account_semantics: 'unknown' };
}
