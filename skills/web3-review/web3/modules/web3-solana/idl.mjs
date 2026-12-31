import { discriminatorSchema } from './schemas.mjs';
import { envelope, invalid, pubkey, sha256, validateSchema } from './validation.mjs';
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
function object(value, path, allowed, required = []) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(path, 'expected object');
  for (const key of Object.keys(value)) if (!allowed.includes(key)) invalid(path, 'unknown key ' + key.slice(0, 80));
  for (const key of required) if (!Object.hasOwn(value, key)) invalid(path, 'required field ' + key + ' missing');
}
function name(value, path) { if (typeof value !== 'string' || !NAME.test(value)) invalid(path, 'invalid bounded identifier'); return value; }
function list(value, path, maximum = 128) { if (!Array.isArray(value) || value.length > maximum) invalid(path, 'expected bounded array'); return value; }
function bool(value, path) { if (typeof value !== 'boolean') invalid(path, 'expected boolean'); }
function docs(value, path) { if (value !== undefined) list(value, path, 64).forEach(v => { if (typeof v !== 'string' || v.length > 4096) invalid(path, 'invalid docs string'); }); }
function duplicateNames(items, path) {
  const seen = new Set();
  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) invalid(path, 'expected named declaration object');
    name(item.name, path + '.name'); if (seen.has(item.name)) invalid(path, 'duplicate name ' + item.name); seen.add(item.name);
  }
}
function defaultDiscriminator(namespace, label) { return [...Buffer.from(sha256(namespace + ':' + label).slice(0, 16), 'hex')]; }
function snake(text) { return text.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase(); }
function discriminator(item, namespace, path) {
  const candidates = [...new Set([item.name, ...(namespace === 'global' ? [snake(item.name)] : [])])]
    .map(label => ({ preimage: namespace + ':' + label, bytes: defaultDiscriminator(namespace, label) }));
  if (item.discriminator === undefined || item.discriminator === null) return { status: item.discriminator === null ? 'null-unknown' : 'missing-unknown', declared: null,
    conventionalCandidates: candidates, note: 'Hash candidates are not a verified discriminator; IDL generations and custom discriminators differ.' };
  validateSchema(discriminatorSchema, item.discriminator, path + '.discriminator');
  const declared = [...item.discriminator];
  return { status: declared.length === 0 ? 'explicit-empty' : 'explicit', declared,
    matchesConventionalCandidate: candidates.some(c => c.bytes.length === declared.length && c.bytes.every((b, i) => b === declared[i])),
    note: 'Explicit bytes are preserved; a custom length or default mismatch is not a security finding.' };
}
function typeCandidate(type, path, unknowns) {
  if (typeof type !== 'string' && (!type || typeof type !== 'object' || Array.isArray(type))) invalid(path, 'invalid IDL type declaration shape');
  if (typeof type === 'string') {
    name(type, path);
    if (!['bool', 'u8', 'i8', 'u16', 'i16', 'u32', 'i32', 'u64', 'i64', 'u128', 'i128', 'u256', 'i256', 'f32', 'f64', 'bytes', 'string', 'pubkey', 'publicKey'].includes(type)) unknowns.add('Some named types require unresolved definitions.');
    return;
  }
  object(type, path, ['kind', 'fields', 'variants', 'alias', 'defined', 'option', 'coption', 'vec', 'array', 'tuple', 'generic']);
  if (Object.keys(type).length === 0) { unknowns.add('An empty type object has no resolved layout.'); return; }
  if (Object.hasOwn(type, 'kind')) {
    if (typeof type.kind !== 'string') invalid(path + '.kind', 'expected type kind string');
    if (!['struct', 'enum', 'alias', 'type'].includes(type.kind)) unknowns.add('An unrecognized type kind is retained without a decoded layout.');
    if (type.fields !== undefined) typeFields(type.fields, path + '.fields', unknowns);
    if (type.variants !== undefined) {
      list(type.variants, path + '.variants');
      duplicateNames(type.variants, path + '.variants');
      type.variants.forEach((variant, i) => {
        object(variant, path + '.variants[' + i + ']', ['name', 'fields'], ['name']);
        if (variant.fields !== undefined) typeFields(variant.fields, path + '.variants[' + i + '].fields', unknowns);
      });
    }
    if (type.alias !== undefined) typeCandidate(type.alias, path + '.alias', unknowns);
    for (const key of Object.keys(type)) if (!['kind', 'fields', 'variants', 'alias'].includes(key)) invalid(path, 'type definition and type reference fields cannot be mixed');
    return;
  }
  if (Object.keys(type).length !== 1) invalid(path, 'type reference requires one constructor');
  for (const key of ['option', 'coption', 'vec']) if (type[key] !== undefined) { typeCandidate(type[key], path + '.' + key, unknowns); return; }
  if (type.defined !== undefined) {
    if (typeof type.defined === 'string') name(type.defined, path + '.defined');
    else {
      object(type.defined, path + '.defined', ['name', 'generics'], ['name']); name(type.defined.name, path + '.defined.name');
      if (type.defined.generics !== undefined) list(type.defined.generics, path + '.defined.generics', 32).forEach(generic => {
        object(generic, path + '.defined.generics', ['kind', 'type', 'value'], ['kind']);
        if (generic.kind === 'type') { if (!Object.hasOwn(generic, 'type')) invalid(path, 'generic type missing'); typeCandidate(generic.type, path, unknowns); }
        else if (generic.kind === 'const') { if (typeof generic.value !== 'string') invalid(path, 'generic constant must be text'); }
        else unknowns.add('An unrecognized generic kind is not resolved.');
      });
    }
    return;
  }
  if (type.array !== undefined) {
    list(type.array, path + '.array', 2);
    if (type.array.length !== 2) invalid(path + '.array', 'array declaration requires type and length');
    typeCandidate(type.array[0], path + '.array[0]', unknowns);
    const length = type.array[1];
    if (!Number.isSafeInteger(length) || length < 0) {
      object(length, path + '.array[1]', ['generic'], ['generic']); name(length.generic, path + '.array[1].generic');
      unknowns.add('Generic array lengths are not resolved.');
    }
    return;
  }
  if (type.tuple !== undefined) { list(type.tuple, path + '.tuple', 64).forEach((item, i) => typeCandidate(item, path + '.tuple[' + i + ']', unknowns)); return; }
  if (type.generic !== undefined) { name(type.generic, path + '.generic'); unknowns.add('Generic type references are not resolved.'); return; }
  invalid(path, 'unsupported type reference shape');
}
function typeFields(values, path, unknowns) {
  list(values, path);
  if (values.length && values.every(v => v && typeof v === 'object' && !Array.isArray(v) && Object.hasOwn(v, 'name'))) fields(values, path, unknowns);
  else values.forEach((value, i) => typeCandidate(value, path + '[' + i + ']', unknowns));
}
function fields(values, path, unknowns) {
  list(values, path);
  values.forEach((field, i) => {
    object(field, path + '[' + i + ']', ['name', 'type', 'docs'], ['name', 'type']);
    name(field.name, path); docs(field.docs, path); typeCandidate(field.type, path + '.type', unknowns);
  });
  duplicateNames(values, path);
}
function instructionAccounts(values, path, unknowns, depth = 0) {
  if (depth > 8) invalid(path, 'nested account depth exceeded');
  list(values, path);
  duplicateNames(values, path);
  return values.map((account, index) => {
    const p = path + '[' + index + ']';
    object(account, p, ['name', 'docs', 'accounts', 'isMut', 'isSigner', 'writable', 'signer', 'optional', 'isOptional', 'pda', 'relations', 'address'], ['name']);
    docs(account.docs, p);
    if (account.accounts !== undefined) {
      if (Object.keys(account).some(k => !['name', 'docs', 'accounts'].includes(k))) invalid(p, 'composite account cannot also declare leaf fields');
      return { name: account.name, accounts: instructionAccounts(account.accounts, p + '.accounts', unknowns, depth + 1) };
    }
    for (const key of ['isMut', 'isSigner', 'writable', 'signer', 'optional', 'isOptional']) if (account[key] !== undefined) bool(account[key], p + '.' + key);
    for (const [oldKey, newKey] of [['isMut', 'writable'], ['isSigner', 'signer'], ['isOptional', 'optional']]) {
      if (account[oldKey] !== undefined && account[newKey] !== undefined && account[oldKey] !== account[newKey]) invalid(p, 'conflicting legacy/current account flags');
    }
    if (account.address !== undefined) pubkey(account.address, p + '.address');
    if (account.relations !== undefined) list(account.relations, p + '.relations', 64).forEach(v => name(v, p + '.relations'));
    let pda = null;
    if (account.pda !== undefined) {
      object(account.pda, p + '.pda', ['seeds', 'program', 'programId'], ['seeds']);
      list(account.pda.seeds, p + '.pda.seeds', 16).forEach((seed, i) => {
        object(seed, p + '.pda.seeds[' + i + ']', ['kind', 'value', 'path', 'account', 'type'], ['kind']);
        if (!['const', 'arg', 'account'].includes(seed.kind)) unknowns.add('Unrecognized PDA seed kind is not resolved.');
      });
      pda = { status: 'declared-unverified', seedCount: account.pda.seeds.length, derivationPerformed: false };
      unknowns.add('PDA seed declarations are not derived or checked for curve membership.');
    }
    const writable = account.writable ?? account.isMut ?? null, signer = account.signer ?? account.isSigner ?? null;
    if (writable === null || signer === null) unknowns.add('Some instruction account privilege flags are missing.');
    return { name: account.name, writable, signer, optional: account.optional ?? account.isOptional ?? false, address: account.address ?? null, pda };
  });
}
export function inspectIdl(input) {
  const idl = input.idl;
  const unknowns = new Set(['IDL declarations do not authenticate deployed code, security, account ownership or effective runtime privileges.',
    'Type/Borsh layouts, argument encoding and cross-references are not fully validated.']);
  const warnings = [];
  const instructions = idl.instructions.map((item, i) => {
    const path = '$.idl.instructions[' + i + ']';
    object(item, path, ['name', 'docs', 'discriminator', 'accounts', 'args', 'returns'], ['name', 'accounts', 'args']);
    name(item.name, path + '.name'); docs(item.docs, path); fields(item.args, path + '.args', unknowns);
    if (item.returns !== undefined && item.returns !== null) typeCandidate(item.returns, path + '.returns', unknowns);
    return { name: item.name, discriminator: discriminator(item, 'global', path), accounts: instructionAccounts(item.accounts, path + '.accounts', unknowns),
      arguments: item.args.map(arg => ({ name: arg.name, type: arg.type })), returnsDeclared: Object.hasOwn(item, 'returns') };
  });
  duplicateNames(idl.instructions, '$.idl.instructions');
  const accounts = (idl.accounts ?? []).map((item, i) => {
    const path = '$.idl.accounts[' + i + ']';
    object(item, path, ['name', 'docs', 'discriminator', 'type'], ['name']);
    name(item.name, path + '.name'); docs(item.docs, path);
    if (item.type !== undefined) typeCandidate(item.type, path + '.type', unknowns);
    return { name: item.name, discriminator: discriminator(item, 'account', path), typeDeclarationPresent: item.type !== undefined };
  });
  duplicateNames(idl.accounts ?? [], '$.idl.accounts');
  for (const [section, allowed, required] of [
    ['types', ['name', 'docs', 'type', 'serialization', 'repr', 'generics'], ['name', 'type']],
    ['events', ['name', 'docs', 'fields', 'discriminator'], ['name']],
    ['errors', ['code', 'name', 'msg'], ['code', 'name']],
    ['constants', ['name', 'type', 'value'], ['name', 'type', 'value']],
  ]) {
    const entries = idl[section] ?? [];
    duplicateNames(entries, '$.idl.' + section);
    entries.forEach((item, i) => {
      const path = '$.idl.' + section + '[' + i + ']';
      object(item, path, allowed, required); docs(item.docs, path);
      if (item.type !== undefined) typeCandidate(item.type, path + '.type', unknowns);
      if (item.discriminator !== undefined) validateSchema(discriminatorSchema, item.discriminator, path + '.discriminator');
      if (section === 'errors' && (!Number.isSafeInteger(item.code) || item.code < 0 || item.code > 4294967295)) invalid(path + '.code', 'expected u32 error code');
      if (section === 'constants' && typeof item.value !== 'string') invalid(path + '.value', 'expected constant text');
    });
  }
  const addresses = [idl.address, idl.metadata?.address].filter(v => v !== undefined);
  addresses.forEach(v => pubkey(v, '$.idl.address'));
  if (new Set(addresses).size > 1) warnings.push('Top-level and metadata program addresses differ in the supplied IDL.');
  for (const section of [instructions, accounts]) {
    const seen = new Map();
    for (const item of section) {
      const bytes = item.discriminator.declared;
      if (bytes === null || bytes.length === 0) continue;
      const hex = Buffer.from(bytes).toString('hex');
      if (seen.has(hex)) warnings.push('Explicit discriminator collision within one declaration namespace: ' + seen.get(hex) + ' / ' + item.name);
      seen.set(hex, item.name);
    }
  }
  if ([...instructions, ...accounts].some(v => v.discriminator.declared === null)) unknowns.add('One or more discriminators are missing or null; defaults are candidates only.');
  return envelope('anchor-idl-declaration-review', {
    formatCandidate: idl.metadata?.spec !== undefined || idl.address !== undefined ? 'current-anchor-style' : 'legacy-or-unspecified-anchor-style',
    name: idl.metadata?.name ?? idl.name ?? null, version: idl.metadata?.version ?? idl.version ?? null,
    spec: idl.metadata?.spec ?? null, address: idl.address ?? idl.metadata?.address ?? null,
    counts: { instructions: instructions.length, accounts: accounts.length, types: idl.types?.length ?? 0, events: idl.events?.length ?? 0, errors: idl.errors?.length ?? 0, constants: idl.constants?.length ?? 0 },
    instructions, accounts, warnings, unknowns: [...unknowns], assessment: 'schema-and-declaration-candidates-only',
  });
}
