import { byteSummary, base64, context, decodeBase58, envelope, invalid, pubkey, uint64, LIMITS } from './validation.mjs';
const has = (object, key) => object !== null && object !== undefined && Object.hasOwn(object, key);
export function inspectTransaction(input) {
  const tx = input.transaction, message = tx.message, meta = tx.meta;
  const warnings = [], unknowns = new Set(['Transaction signatures, block inclusion and caller metadata are not authenticated.',
    'Instruction semantics, effective CPI privileges and program execution are not evaluated.']);
  const observedContext = context(input.context);
  const keyObjects = message.accountKeys.length > 0 && typeof message.accountKeys[0] === 'object';
  if (message.accountKeys.some(key => (typeof key === 'object') !== keyObjects)) invalid('$.transaction.message.accountKeys', 'mixed raw/parsed account key modes');
  const declaredKeys = message.accountKeys.map((key, index) => {
    const address = typeof key === 'string' ? key : key.pubkey;
    pubkey(address, '$.transaction.message.accountKeys[' + index + ']');
    return { index, pubkey: address, source: typeof key === 'string' ? 'transaction' : key.source ?? 'unspecified',
      signer: typeof key === 'string' ? null : key.signer, writable: typeof key === 'string' ? null : key.writable };
  });
  const lookups = message.addressTableLookups;
  let expectedWritable = 0, expectedReadonly = 0;
  for (const [index, lookup] of (lookups ?? []).entries()) {
    pubkey(lookup.accountKey, '$.transaction.message.addressTableLookups[' + index + '].accountKey');
    expectedWritable += lookup.writableIndexes.length; expectedReadonly += lookup.readonlyIndexes.length;
  }
  if (expectedWritable + expectedReadonly > 256) invalid('$.transaction.message.addressTableLookups', 'too many lookup indexes');
  const loaded = meta?.loadedAddresses;
  if (loaded) {
    [...loaded.writable, ...loaded.readonly].forEach((key, i) => pubkey(key, '$.transaction.meta.loadedAddresses[' + i + ']'));
    if (lookups && (loaded.writable.length !== expectedWritable || loaded.readonly.length !== expectedReadonly)) invalid('$.transaction.meta.loadedAddresses', 'loaded address counts differ from lookup index counts');
  }
  if (tx.version === 'legacy' && ((lookups?.length ?? 0) > 0 || (loaded?.writable.length ?? 0) + (loaded?.readonly.length ?? 0) > 0 || declaredKeys.some(k => k.source === 'lookupTable'))) invalid('$.transaction', 'legacy transaction cannot declare loaded lookup accounts');
  const keys = [...declaredKeys];
  let keyCoverage;
  if (keyObjects) {
    keyCoverage = 'caller-parsed-key-list';
    if (loaded) {
      const parsedLoaded = keys.filter(k => k.source === 'lookupTable').map(k => k.pubkey);
      const metaLoaded = [...loaded.writable, ...loaded.readonly];
      if (parsedLoaded.length && JSON.stringify(parsedLoaded) !== JSON.stringify(metaLoaded)) invalid('$.transaction', 'parsed lookup accounts differ from loadedAddresses');
      if (!parsedLoaded.length && metaLoaded.length) unknowns.add('Parsed key list has no lookupTable source markers; loaded addresses are not appended because parsed RPC keys may already include them.');
    }
  } else if (tx.version === 0) {
    if (loaded) {
      for (const address of loaded.writable) keys.push({ index: keys.length, pubkey: address, source: 'lookupTable', signer: false, writable: true });
      for (const address of loaded.readonly) keys.push({ index: keys.length, pubkey: address, source: 'lookupTable', signer: false, writable: false });
      keyCoverage = 'static-plus-supplied-loaded-addresses';
    } else if (Array.isArray(lookups) && lookups.length === 0) keyCoverage = 'static-no-lookups-declared';
    else {
      keyCoverage = 'loaded-addresses-missing-or-null';
      unknowns.add('v0 loaded addresses are missing or null; indexes beyond static keys remain unresolved.');
    }
  } else keyCoverage = 'legacy-static-keys';
  if (keys.length > 256) invalid('$.transaction.message.accountKeys', 'resolved account key count exceeds 256');
  if (new Set(keys.map(k => k.pubkey)).size !== keys.length) warnings.push('Supplied account key list contains duplicate addresses; entries are preserved by index.');
  const header = message.header;
  if (header) {
    const staticLength = keyObjects ? keys.filter(k => k.source !== 'lookupTable').length : declaredKeys.length;
    if (header.numRequiredSignatures > staticLength || header.numReadonlySignedAccounts > header.numRequiredSignatures || header.numReadonlyUnsignedAccounts > staticLength - header.numRequiredSignatures) invalid('$.transaction.message.header', 'inconsistent static account signature/writable counts');
    if (!keyObjects) for (const key of declaredKeys) {
      key.signer = key.index < header.numRequiredSignatures;
      key.writable = key.signer ? key.index < header.numRequiredSignatures - header.numReadonlySignedAccounts : key.index < staticLength - header.numReadonlyUnsignedAccounts;
    }
  } else if (!keyObjects) unknowns.add('Message header is missing; static signer and writable flags are unknown.');
  if (message.recentBlockhash !== undefined) pubkey(message.recentBlockhash, '$.transaction.message.recentBlockhash');
  if (tx.signatures) {
    tx.signatures.forEach((signature, i) => decodeBase58(signature, '$.transaction.signatures[' + i + ']', 64, 64));
    if (header && tx.signatures.length !== header.numRequiredSignatures) invalid('$.transaction.signatures', 'signature count differs from header');
  } else unknowns.add('Signatures are not supplied.');
  const unresolvedIndexes = new Set();
  const completeRawKeys = keyCoverage !== 'loaded-addresses-missing-or-null' && !keyObjects;
  function at(index, path) {
    if (keys[index]) return { index, pubkey: keys[index].pubkey };
    if (completeRawKeys) invalid(path, 'account index exceeds complete declared key list');
    unresolvedIndexes.add(index); return { index, pubkey: null };
  }
  let instructionCount = 0;
  function instruction(item, path) {
    if (++instructionCount > 1024) invalid('$.transaction', 'total instruction cap exceeded');
    const stackHeight = item.stackHeight ?? null;
    if (has(item, 'programIdIndex')) {
      const program = at(item.programIdIndex, path + '.programIdIndex');
      const accounts = item.accounts.map((index, i) => at(index, path + '.accounts[' + i + ']'));
      const data = decodeBase58(item.data, path + '.data', LIMITS.instructionDataBytes);
      return { representation: 'compiled', program, accounts, data: byteSummary(data), stackHeight };
    }
    pubkey(item.programId, path + '.programId');
    if (has(item, 'parsed')) return { representation: 'caller-parsed', program: { pubkey: item.programId },
      programLabel: item.program ?? null, parsed: item.parsed, stackHeight, parsedDataAuthenticated: false };
    item.accounts.forEach((key, i) => pubkey(key, path + '.accounts[' + i + ']'));
    return { representation: 'partially-decoded', program: { pubkey: item.programId }, accounts: item.accounts.map(key => ({ pubkey: key })),
      data: byteSummary(decodeBase58(item.data, path + '.data', LIMITS.instructionDataBytes)), stackHeight };
  }
  const instructions = message.instructions.map((item, i) => instruction(item, '$.transaction.message.instructions[' + i + ']'));
  let innerStatus = 'missing', innerInstructions = [];
  if (has(meta, 'innerInstructions')) {
    if (meta.innerInstructions === null) innerStatus = 'null';
    else {
      innerStatus = meta.innerInstructions.length === 0 ? 'supplied-empty' : 'supplied';
      const seen = new Set();
      innerInstructions = meta.innerInstructions.map((group, i) => {
        if (group.index >= instructions.length || seen.has(group.index)) invalid('$.transaction.meta.innerInstructions[' + i + '].index', 'duplicate or nonexistent outer instruction index');
        seen.add(group.index);
        return { index: group.index, instructions: group.instructions.map((item, j) => instruction(item, '$.transaction.meta.innerInstructions[' + i + '].instructions[' + j + ']')) };
      });
    }
  }
  if (innerStatus === 'missing' || innerStatus === 'null') unknowns.add('CPI recording is ' + innerStatus + '; absence of CPI cannot be established.');
  else unknowns.add('Supplied inner instructions are a caller recording; capture completeness and nested invocation structure are unknown.');
  if (unresolvedIndexes.size) unknowns.add('Some compiled instruction indexes cannot be resolved from supplied account keys.');
  for (const key of ['fee', 'computeUnitsConsumed', 'costUnits']) if (has(meta, key)) uint64(meta[key], '$.transaction.meta.' + key);
  for (const key of ['preBalances', 'postBalances']) if (has(meta, key)) {
    meta[key].forEach((value, i) => uint64(value, '$.transaction.meta.' + key + '[' + i + ']'));
    if (keyCoverage !== 'loaded-addresses-missing-or-null' && meta[key].length !== keys.length) invalid('$.transaction.meta.' + key, 'balance count differs from supplied account key count');
  }
  let balances = null;
  if (has(meta, 'preBalances') && has(meta, 'postBalances')) {
    if (meta.preBalances.length !== meta.postBalances.length) invalid('$.transaction.meta', 'pre/post balance lengths differ');
    balances = meta.preBalances.map((before, i) => ({ index: i, pubkey: keys[i]?.pubkey ?? null, before, after: meta.postBalances[i], deltaLamports: (BigInt(meta.postBalances[i]) - BigInt(before)).toString() }));
  } else unknowns.add('Both pre/post lamport arrays are required for balance deltas.');
  let returnData = null;
  if (meta?.returnData) {
    pubkey(meta.returnData.programId, '$.transaction.meta.returnData.programId');
    if (meta.returnData.data[1] !== 'base64') invalid('$.transaction.meta.returnData.data', 'only explicit base64 return data is supported');
    returnData = { programId: meta.returnData.programId, data: byteSummary(base64(meta.returnData.data[0], '$.transaction.meta.returnData.data[0]', 3072)) };
  }
  const metaStatus = !has(tx, 'meta') ? 'missing' : meta === null ? 'null' : 'supplied';
  return envelope('solana-transaction-observation', {
    context: observedContext, version: tx.version, accountKeyMode: keyObjects ? 'parsed-expanded' : 'raw-static', keyCoverage,
    accountKeys: keys, unresolvedIndexes: [...unresolvedIndexes].sort((a, b) => a - b), signaturesSupplied: tx.signatures?.length ?? null,
    addressTableLookupsStatus: !has(message, 'addressTableLookups') ? 'missing' : lookups === null ? 'null' : 'supplied',
    loadedAddressesStatus: !has(meta, 'loadedAddresses') ? 'missing' : loaded === null ? 'null' : 'supplied',
    instructions, innerInstructionsStatus: innerStatus, innerInstructions, metaStatus,
    outcome: !has(meta, 'err') ? { status: 'unknown' } : meta.err === null ? { status: 'caller-reports-success' } : { status: 'caller-reports-error', error: meta.err },
    feeLamports: meta?.fee ?? null, computeUnitsConsumed: meta?.computeUnitsConsumed ?? null, balances, returnData,
    logMessagesStatus: !has(meta, 'logMessages') ? 'missing' : meta.logMessages === null ? 'null' : 'supplied',
    warnings, unknowns: [...unknowns],
  });
}
