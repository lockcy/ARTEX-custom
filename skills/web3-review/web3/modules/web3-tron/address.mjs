import {createHash} from 'node:crypto';
import {InputError} from './validation.mjs';
import {ACCOUNTS, SOURCE_LIMIT} from './references.mjs';

const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const sha256 = bytes => createHash('sha256').update(bytes).digest();
const checksum = bytes => sha256(sha256(bytes)).subarray(0,4);
function encode(bytes) {
  let n = BigInt('0x' + bytes.toString('hex')), result = '';
  while (n > 0n) { result = alphabet[Number(n % 58n)] + result; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; result = '1' + result; }
  return result;
}
function decode(text) {
  if (!/^[1-9A-HJ-NP-Za-km-z]{1,40}$/.test(text)) return null;
  let n = 0n;
  for (const char of text) n = n * 58n + BigInt(alphabet.indexOf(char));
  const hex = n === 0n ? '' : n.toString(16).padStart(Math.ceil(n.toString(16).length / 2) * 2, '0');
  const zeros = text.length - text.replace(/^1+/, '').length;
  return Buffer.concat([Buffer.alloc(zeros),Buffer.from(hex,'hex')]);
}
export function inspectAddress({format,value}) {
  const common = {format,source_urls:[ACCOUNTS],source_limit:SOURCE_LIMIT,network:'unknown',network_reason:'Address syntax and the 0x41 payload prefix do not identify an actual network or chain.'};
  const failure = (code, check = 'unknown') => ({...common,valid:false,error:code,checksum:check});
  let payload;
  if (format === 'contract20') {
    if (!/^(?:0x)?[0-9a-fA-F]{40}$/.test(value)) return failure('INVALID_CONTRACT20_LENGTH_OR_HEX','not_applicable');
    return {...common,valid:true,checksum:'not_applicable',contract20:'0x' + value.replace(/^0x/,'').toLowerCase(),conversion:'No 0x41 prefix or account/network identity was inferred from this 20-byte contract-language representation.'};
  }
  if (format === 'hex21') {
    if (!/^(?:0x)?[0-9a-fA-F]{42}$/.test(value)) return failure('INVALID_HEX21_LENGTH_OR_HEX','not_applicable');
    payload = Buffer.from(value.replace(/^0x/,''),'hex');
    if (payload[0] !== 0x41) return failure('EXPECTED_41_PREFIX','not_applicable');
  } else {
    const decoded = decode(value);
    if (!decoded) return failure('INVALID_BASE58_ALPHABET_OR_LENGTH');
    if (decoded.length !== 25) return failure('EXPECTED_25_DECODED_BYTES');
    payload = decoded.subarray(0,21);
    if (!checksum(payload).equals(decoded.subarray(21))) return failure('CHECKSUM_MISMATCH','invalid');
    if (payload[0] !== 0x41) return failure('EXPECTED_41_PREFIX','valid');
    if (encode(decoded) !== value) return failure('NON_CANONICAL_BASE58','valid');
  }
  return {...common,valid:true,checksum:format === 'base58check' ? 'valid' : 'not_applicable',checksum_algorithm:'first 4 bytes of SHA256(SHA256(21-byte payload))',hex21:payload.toString('hex'),base58check:encode(Buffer.concat([payload,checksum(payload)])),contract20:'0x' + payload.subarray(1).toString('hex'),conversion:'The contract20 field omits the explicit 0x41 representation prefix; API acceptance must be checked separately.'};
}
export function accountIdentity(address) {
  const result = inspectAddress(address);
  if (!result.valid || !result.hex21) throw new InputError('Expected a valid explicitly formatted 0x41 account address');
  return result.hex21;
}
