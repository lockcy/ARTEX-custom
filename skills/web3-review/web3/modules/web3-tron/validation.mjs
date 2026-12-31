export const LIMITS = Object.freeze({inputBytes:524288, outputBytes:65536, nodes:12000, depth:16, entries:256, stringBytes:262144, sourceBytes:196608, candidates:96, changes:128});

export class InputError extends Error {
  constructor(message, code = 'INVALID_ARGUMENTS') { super(message); this.name = 'InputError'; this.code = code; }
}
const forbidden = new Set(['__proto__', 'prototype', 'constructor']);
export function assertJSON(value) {
  let nodes = 0, bytes = 0;
  const ancestors = new Set();
  function visit(item, depth) {
    if (++nodes > LIMITS.nodes || depth > LIMITS.depth) throw new InputError('JSON structural limit exceeded');
    if (item === null || typeof item === 'boolean') { bytes += 5; return; }
    if (typeof item === 'string') {
      const size = Buffer.byteLength(item);
      if (size > LIMITS.stringBytes) throw new InputError('JSON string limit exceeded');
      bytes += size + 2;
    } else if (typeof item === 'number') {
      if (!Number.isSafeInteger(item)) throw new InputError('JSON numbers must be safe integers; use decimal strings for protocol integers');
      bytes += 24;
    } else if (typeof item === 'object') {
      if (ancestors.has(item)) throw new InputError('Cyclic JSON is not accepted');
      const array = Array.isArray(item), proto = Object.getPrototypeOf(item);
      if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) throw new InputError('Only plain JSON objects and arrays are accepted');
      const keys = Reflect.ownKeys(item);
      if (keys.some(key => typeof key !== 'string')) throw new InputError('Symbol keys are not accepted');
      if (array) {
        if (item.length > LIMITS.entries || keys.length !== item.length + 1) throw new InputError('Arrays must be dense, bounded, and have no extra properties');
      } else if (keys.length > LIMITS.entries) throw new InputError('JSON object entry limit exceeded');
      ancestors.add(item);
      bytes += 2;
      for (const key of keys) {
        if (array && key === 'length') continue;
        if (forbidden.has(key)) throw new InputError('Prototype-related keys are not accepted');
        const descriptor = Object.getOwnPropertyDescriptor(item, key);
        if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) throw new InputError('JSON accessors and hidden properties are not accepted');
        if (array && (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= item.length)) throw new InputError('Invalid JSON array property');
        bytes += Buffer.byteLength(key) + 4;
        visit(descriptor.value, depth + 1);
        if (bytes > LIMITS.inputBytes) throw new InputError('JSON input byte limit exceeded');
      }
      ancestors.delete(item);
    } else throw new InputError('Only JSON values are accepted');
    if (bytes > LIMITS.inputBytes) throw new InputError('JSON input byte limit exceeded');
  }
  visit(value, 0);
  if (Buffer.byteLength(JSON.stringify(value)) > LIMITS.inputBytes) throw new InputError('JSON input byte limit exceeded');
}

export function validate(schema, value, path = '$') {
  if (schema.anyOf) {
    if (!schema.anyOf.some(option => { try { validate(option, value, path); return true; } catch { return false; } })) throw new InputError(path + ' does not match an accepted shape');
  }
  if (Object.hasOwn(schema, 'const') && value !== schema.const) throw new InputError(path + ' has an unsupported value');
  if (schema.enum && !schema.enum.includes(value)) throw new InputError(path + ' has an unsupported value');
  if (!schema.type) return;
  const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value === 'number' && Number.isSafeInteger(value) ? 'integer' : typeof value;
  if (schema.type !== type) throw new InputError(path + ' must be ' + schema.type);
  if (type === 'object') {
    const keys = Object.keys(value);
    if (keys.length < (schema.minProperties ?? 0) || keys.length > (schema.maxProperties ?? LIMITS.entries)) throw new InputError(path + ' has an invalid property count');
    for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) throw new InputError(path + ' is missing ' + key);
    for (const key of keys) {
      if (schema.propertyNames) validate(schema.propertyNames, key, path + ' property name');
      const child = Object.hasOwn(schema.properties ?? {}, key) ? schema.properties[key] : schema.additionalProperties;
      if (child === false || child === undefined) throw new InputError(path + ' contains an unknown key');
      if (child !== true) validate(child, value[key], path + '/' + key);
    }
  } else if (type === 'array') {
    if (value.length < (schema.minItems ?? 0) || value.length > (schema.maxItems ?? LIMITS.entries)) throw new InputError(path + ' has an invalid item count');
    for (let i = 0; i < value.length; i++) validate(schema.items, value[i], path + '/' + i);
  } else if (type === 'string') {
    if (value.length < (schema.minLength ?? 0) || value.length > (schema.maxLength ?? LIMITS.stringBytes) || (schema.pattern && !new RegExp(schema.pattern).test(value))) throw new InputError(path + ' has an invalid string format or length');
  } else if (type === 'integer' && (value < (schema.minimum ?? Number.MIN_SAFE_INTEGER) || value > (schema.maximum ?? Number.MAX_SAFE_INTEGER))) throw new InputError(path + ' has an invalid integer range');
}

export function boundedResult(value) {
  if (Buffer.byteLength(JSON.stringify(value)) > LIMITS.outputBytes) throw new InputError('Result exceeds the output limit; narrow the supplied inputs', 'OUTPUT_LIMIT');
  return value;
}
export const object = (properties, required = Object.keys(properties)) => ({type:'object', properties, required, additionalProperties:false});
export const string = (maxLength = 256, minLength = 0) => ({type:'string', minLength, maxLength});
export const integer = (minimum = 0, maximum = 2147483647) => ({type:'integer', minimum, maximum});
export const array = (items, maxItems = 64, minItems = 0) => ({type:'array', items, minItems, maxItems});
export const decimal = Object.freeze({type:'string', minLength:1, maxLength:19, pattern:'^(0|[1-9][0-9]*)$'});
export const positiveDecimal = Object.freeze({...decimal, pattern:'^[1-9][0-9]*$'});
export const hex = (bytes, allowEmpty = false) => ({type:'string', minLength:allowEmpty ? 0 : 2, maxLength:bytes * 2, pattern:allowEmpty ? '^(?:[0-9a-fA-F]{2})*$' : '^(?:[0-9a-fA-F]{2})+$'});
export const exactHex = bytes => ({type:'string', minLength:bytes * 2, maxLength:bytes * 2, pattern:'^[0-9a-fA-F]+$'});
export const nullable = schema => ({anyOf:[{type:'null'}, schema]});
export function int64(value, path) {
  if (BigInt(value) > 9223372036854775807n) throw new InputError(path + ' exceeds signed int64');
  return BigInt(value);
}
