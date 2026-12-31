// Input-only helpers: no filesystem, networking, subprocesses, or runtime loading.
export const LIMITS = Object.freeze({ inputBytes: 1572864, nodes: 24000, depth: 24, stringBytes: 1400000, objectKeys: 512, arrayItems: 2048, wasmBytes: 393216, sourceBytes: 262144, files: 64 });
export class CosmosInputError extends Error {
  constructor(message, path = '$', code = 'invalid_input') { super(path + ': ' + message); this.name = 'CosmosInputError'; this.path = path; this.code = code.toUpperCase(); }
}
export function fail(message, path, code) { throw new CosmosInputError(message, path, code); }
// Snapshot descriptor values after checking them. Accessors, proxies with exotic
// prototypes, cycles, dangerous keys and non-JSON values are outside the interface.
export function boundedInput(input) {
  const active = new Set(); let nodes = 0, bytes = 0;
  function add(n, path) { bytes += n; if (bytes > LIMITS.inputBytes) fail('input byte budget exceeded', path, 'input_limit'); }
  function visit(value, path, depth) {
    if (++nodes > LIMITS.nodes || depth > LIMITS.depth) fail('input node/depth budget exceeded', path, 'input_limit');
    if (value === null || typeof value === 'boolean') { add(5, path); return value; }
    if (typeof value === 'string') { const n = Buffer.byteLength(value); if (n > LIMITS.stringBytes) fail('string budget exceeded', path, 'input_limit'); add(n + 2, path); return value; }
    if (typeof value === 'number') { if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) fail('finite safe JSON number required', path); add(24, path); return value; }
    if (typeof value !== 'object') fail('JSON values required', path);
    if (active.has(value)) fail('cycles forbidden', path);
    const array = Array.isArray(value), proto = Object.getPrototypeOf(value);
    if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) fail('plain JSON objects required', path);
    const keys = Reflect.ownKeys(value);
    if (keys.some(k => typeof k !== 'string')) fail('symbol keys forbidden', path);
    if (array && value.length > LIMITS.arrayItems) fail('array item budget exceeded', path, 'input_limit');
    if (!array && keys.length > LIMITS.objectKeys) fail('object key budget exceeded', path, 'input_limit');
    active.add(value); add(2, path);
    const out = array ? [] : Object.create(null);
    for (const key of keys) {
      if (array && key === 'length') continue;
      if (['__proto__', 'prototype', 'constructor'].includes(key)) fail('prototype-related key forbidden', path);
      if (array && !/^(0|[1-9][0-9]*)$/.test(key)) fail('array properties forbidden', path);
      const d = Object.getOwnPropertyDescriptor(value, key);
      if (!d || !Object.hasOwn(d, 'value') || !d.enumerable) fail('accessors/non-enumerable properties forbidden', path);
      if (Buffer.byteLength(key) > 256) fail('object key byte budget exceeded', path, 'input_limit');
      add(Buffer.byteLength(key) + 3, path);
      out[key] = visit(d.value, path + '.' + key, depth + 1);
    }
    if (array && (out.length !== value.length || keys.length !== value.length + 1)) fail('sparse arrays forbidden', path);
    active.delete(value); return out;
  }
  return visit(input, '$', 0);
}
export function objectSchema(properties, required = []) { return { type: 'object', additionalProperties: false, properties, ...(required.length ? { required } : {}) }; }
export const stringSchema = (maxLength = 256, extra = {}) => ({ type: 'string', minLength: 1, maxLength, ...extra });
export const arraySchema = (items, maxItems = 128) => ({ type: 'array', items, maxItems });
export const uintSchema = (bits = 64) => ({ type: 'string', pattern: '^(0|[1-9][0-9]*)$', maxLength: bits === 128 ? 39 : 20, 'x-uintBits': bits });
export const jsonSchema = { 'x-jsonData': true };
export function validate(value, schema, path = '$') {
  if (schema['x-jsonData']) { if (Buffer.byteLength(stable(value)) > 65536) fail('opaque data byte budget exceeded', path, 'input_limit'); return; }
  if (schema.anyOf) { for (const option of schema.anyOf) { try { validate(value, option, path); return; } catch (e) { if (!(e instanceof CosmosInputError)) throw e; } } fail('no allowed input form matched', path); }
  if (schema.enum && !schema.enum.includes(value)) fail('value outside allowed enumeration', path);
  if (schema.type === 'null') { if (value !== null) fail('null required', path); return; }
  if (schema.type === 'string') {
    if (typeof value !== 'string') fail('string required (integers use decimal strings)', path);
    if (value.length < (schema.minLength ?? 0) || value.length > (schema.maxLength ?? LIMITS.stringBytes)) fail('string length outside bounds', path);
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) fail('string format invalid', path);
    if (schema['x-uintBits'] && BigInt(value) > (1n << BigInt(schema['x-uintBits'])) - 1n) fail('unsigned integer out of range', path);
  } else if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('object required', path);
    for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) fail('required field missing', path + '.' + key);
    for (const key of Object.keys(value)) {
      const sub = schema.properties && Object.hasOwn(schema.properties, key) ? schema.properties[key] : typeof schema.additionalProperties === 'object' ? schema.additionalProperties : undefined;
      if (!sub) fail('unknown field', path + '.' + key);
      if (schema.propertyNames) validate(key, schema.propertyNames, path + ' key');
      validate(value[key], sub, path + '.' + key);
    }
    if (schema.maxProperties !== undefined && Object.keys(value).length > schema.maxProperties) fail('too many entries', path);
  } else if (schema.type === 'array') {
    if (!Array.isArray(value)) fail('array required', path);
    if (value.length > schema.maxItems || value.length < (schema.minItems ?? 0)) fail('array length outside bounds', path);
    for (let i = 0; i < value.length; i++) { if (!Object.hasOwn(value, i)) fail('sparse arrays forbidden', path); validate(value[i], schema.items, path + '[' + i + ']'); }
  } else if (schema.type === 'boolean' && typeof value !== 'boolean') fail('boolean required', path);
}
export function decodeBase64(value, path, maxBytes = LIMITS.wasmBytes, allowEmpty = false) {
  if (typeof value !== 'string' || (!allowEmpty && !value.length) || value.length % 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) fail('canonical padded base64 required', path);
  if (value.length > Math.ceil(maxBytes / 3) * 4) fail('decoded byte budget exceeded', path, 'input_limit');
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length > maxBytes) fail('decoded byte budget exceeded', path, 'input_limit');
  if (bytes.toString('base64') !== value) fail('non-canonical base64 padding bits', path);
  return bytes;
}
export const has = (o, key) => Object.hasOwn(o, key);
export const stable = value => value === null || typeof value !== 'object' ? JSON.stringify(value) : Array.isArray(value) ? '[' + value.map(stable).join(',') + ']' : '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + stable(value[k])).join(',') + '}';
