import { base64, byteSummary, context, encodeBase58, envelope, pubkey, uint64 } from './validation.mjs';
export const LOADER_V3 = 'BPFLoaderUpgradeab1e11111111111111111111111';
export const LOADER_V4 = 'LoaderV411111111111111111111111111111111111';
export const LOADER_SOURCE = 'https://github.com/solana-labs/solana/blob/v1.18.26/sdk/program/src/bpf_loader_upgradeable.rs';

function loaderV3(bytes) {
  const base = { format: 'solana-upgradeable-loader-v3-bincode', layoutSource: LOADER_SOURCE };
  const invalid = reason => ({ ...base, status: 'invalid-layout', reason });
  if (bytes.length < 4) return invalid('Missing little-endian u32 state discriminator.');
  const tag = bytes.readUInt32LE(0);
  if (tag === 0) return { ...base, status: 'decoded', state: 'Uninitialized', metadataBytes: 4, remainingBytes: bytes.length - 4 };
  if (tag === 2) {
    if (bytes.length !== 36) return invalid('Program state requires exactly 36 bytes.');
    return { ...base, status: 'decoded', state: 'Program', metadataBytes: 36, programDataAddress: encodeBase58(bytes.subarray(4, 36)),
      programDataLinkVerified: false };
  }
  if (tag !== 1 && tag !== 3) return { ...base, status: 'unknown', stateDiscriminator: tag, reason: 'State discriminator not supported by the pinned layout.' };
  const offset = tag === 1 ? 4 : 12;
  const metadataBytes = tag === 1 ? 37 : 45;
  if (bytes.length < metadataBytes) return invalid('Truncated fixed metadata allocation.');
  const option = bytes[offset];
  if (option !== 0 && option !== 1) return invalid('Authority Option tag must be 0 or 1.');
  return { ...base, status: 'decoded', state: tag === 1 ? 'Buffer' : 'ProgramData', metadataBytes,
    ...(tag === 3 ? { lastModifiedSlot: bytes.readBigUInt64LE(4).toString() } : {}),
    authority: { status: option === 1 ? 'present-in-supplied-bytes' : 'none-in-supplied-bytes',
      address: option === 1 ? encodeBase58(bytes.subarray(offset + 1, offset + 33)) : null },
    payload: byteSummary(bytes.subarray(metadataBytes)) };
}
export function inspectAccount(input) {
  pubkey(input.pubkey, '$.pubkey'); pubkey(input.owner, '$.owner'); uint64(input.lamports, '$.lamports');
  const bytes = base64(input.base64data, '$.base64data');
  const observedContext = context(input.context);
  const unknowns = ['Account existence, freshness and network origin are not authenticated.',
    'Curve membership, private-key control and PDA derivation are not evaluated.',
    'Account data is not decoded as an arbitrary program schema; no program bytes are executed.'];
  const warnings = [];
  let loader = { status: 'not-decoded', reason: 'Owner is outside supported loader v3 layout.' };
  if (input.owner === LOADER_V3) {
    loader = loaderV3(bytes);
    unknowns.push('Program/ProgramData association, authority control and runtime deployment status are not verified.');
    if (loader.state === 'Program' && !input.executable) warnings.push('Program state bytes and caller executable=false differ from a usual deployed Program account.');
    if (['Buffer', 'ProgramData'].includes(loader.state) && input.executable) warnings.push('Metadata state bytes and caller executable=true differ from usual loader metadata accounts.');
  } else if (input.owner === LOADER_V4) {
    loader = { status: 'unknown', format: 'loader-v4', reason: 'Loader v4 layout is intentionally unsupported; no offsets are inferred.' };
  }
  if (observedContext.slot === null) unknowns.push('Observation slot is missing or null.');
  if (observedContext.commitment === null) unknowns.push('Observation commitment is missing or null.');
  return envelope('solana-account-observation', {
    account: { pubkey: input.pubkey, owner: input.owner, executable: input.executable, lamports: input.lamports,
      solDecimal: (BigInt(input.lamports) / 1000000000n).toString() + '.' + (BigInt(input.lamports) % 1000000000n).toString().padStart(9, '0'), data: byteSummary(bytes) },
    context: observedContext, loader, warnings, unknowns,
  });
}
