import { createHash } from 'node:crypto';

export const SLOTS = Object.freeze({
  implementation: '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc',
  admin: '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103',
  beacon: '0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50',
});

function hex(value, label, bytes) {
  if (typeof value === 'string' && value.length > (bytes === undefined ? 2 + 128 * 1024 * 2 : 2 + bytes * 2)) throw new Error(label + ' exceeds byte limit');
  if (typeof value !== 'string' || !/^0x(?:[0-9a-fA-F]{2})*$/.test(value)) throw new Error(label + ' must be 0x-prefixed, even-length hex bytes');
  if (bytes !== undefined && value.length !== 2 + bytes * 2) throw new Error(label + ' must be exactly ' + bytes + ' bytes');
  return value.toLowerCase();
}
function quantity(value, label) {
  if (typeof value !== 'string' || value.length > (value.startsWith('0x') ? 66 : 78) || !/^(?:0|[1-9][0-9]*|0x(?:0|[1-9a-fA-F][0-9a-fA-F]*))$/.test(value)) throw new Error(label + ' must be a bounded non-negative decimal or canonical hex quantity string');
  const n = BigInt(value);
  if (n > (1n << 256n) - 1n) throw new Error(label + ' exceeds uint256');
  return n.toString();
}
function decodeSlot(value, name) {
  if (value === null) return { slot: SLOTS[name], raw: null, status: 'unknown', address: null, reason: 'not supplied' };
  const raw = hex(value, name, 32);
  if (raw.slice(2, 26) !== '0'.repeat(24)) return { slot: SLOTS[name], raw, status: 'unknown', address: null, reason: 'high 12 bytes are nonzero' };
  const address = '0x' + raw.slice(-40);
  if (address === '0x' + '0'.repeat(40)) return { slot: SLOTS[name], raw, status: 'empty', address: null };
  return { slot: SLOTS[name], raw, status: 'candidate', address };
}
export function inspect(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('arguments must be an object');
  const allowed = ['chainId','contractAddress','block','code','storage'];
  if (Object.keys(input).some(k => !allowed.includes(k))) throw new Error('unknown argument');
  const chainId = quantity(input.chainId, 'chainId');
  const contractAddress = hex(input.contractAddress, 'contractAddress', 20);
  const block = input.block;
  if (!block || typeof block !== 'object' || Array.isArray(block) || Object.keys(block).length !== 1) throw new Error('block must have exactly one of number or hash');
  let normalizedBlock;
  if (Object.hasOwn(block, 'number')) normalizedBlock = { number: quantity(block.number, 'block.number') };
  else if (Object.hasOwn(block, 'hash')) normalizedBlock = { hash: hex(block.hash, 'block.hash', 32) };
  else throw new Error('block must have exactly one of number or hash');
  const code = hex(input.code, 'code');
  const storage = input.storage;
  if (!storage || typeof storage !== 'object' || Array.isArray(storage) || Object.keys(storage).length !== 3 || !Object.keys(SLOTS).every(k => Object.hasOwn(storage, k))) throw new Error('storage must contain exactly implementation, admin, and beacon');
  const decoded = Object.fromEntries(Object.keys(SLOTS).map(k => [k, decodeSlot(storage[k], k)]));
  return {
    evidence: { source: 'caller supplied; unverified', chainId, contractAddress, block: normalizedBlock, code: { byteLength: (code.length - 2) / 2, sha256: '0x' + createHash('sha256').update(Buffer.from(code.slice(2), 'hex')).digest('hex') }, storage: decoded },
    limitations: ['All inputs are caller supplied and unverified; no network requests are made.', 'Slot addresses are candidates only and do not establish proxy behavior, deployed code, or verified implementation.', 'Beacon storage is decoded only; beacon implementation is not queried.', 'Block identity and consistency of the supplied values cannot be verified offline.', 'No risk assessment is made.'],
  };
}
