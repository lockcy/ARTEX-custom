import { createHash } from 'node:crypto';
import { CosmosInputError, fail, decodeBase64, LIMITS } from './validation.mjs';
const sectionNames = ['custom', 'type', 'import', 'function', 'table', 'memory', 'global', 'export', 'start', 'element', 'code', 'data', 'data_count'];
const typeNames = new Map([[0x7f, 'i32'], [0x7e, 'i64'], [0x7d, 'f32'], [0x7c, 'f64']]);
class Unsupported extends Error { constructor(reason) { super(reason); this.reason = reason; } }
class Reader {
  constructor(bytes, start = 0, end = bytes.length) { this.bytes = bytes; this.pos = start; this.end = end; }
  byte() { if (this.pos >= this.end) fail('truncated Wasm field', '$.wasm_base64', 'invalid_wasm'); return this.bytes[this.pos++]; }
  u32() {
    let value = 0, scale = 1;
    for (let i = 0; i < 5; i++) { const byte = this.byte(); if (i === 4 && (byte & 0xf0)) fail('u32 LEB128 overflow', '$.wasm_base64', 'invalid_wasm'); value += (byte & 0x7f) * scale; if (!(byte & 0x80)) return value; scale *= 128; }
    fail('u32 LEB128 too long', '$.wasm_base64', 'invalid_wasm');
  }
  count(max = 1024) { const n = this.u32(); if (n > max) throw new Unsupported('parser_vector_budget'); return n; }
  name() {
    const length = this.u32(); if (length > this.end - this.pos) fail('truncated Wasm name', '$.wasm_base64', 'invalid_wasm');
    if (length > 512) throw new Unsupported('parser_name_budget');
    let name; try { name = new TextDecoder('utf-8', { fatal: true }).decode(this.bytes.subarray(this.pos, this.pos + length)); } catch { fail('invalid UTF-8 Wasm name', '$.wasm_base64', 'invalid_wasm'); }
    this.pos += length; return name;
  }
  done() { if (this.pos !== this.end) fail('trailing bytes in parsed Wasm section', '$.wasm_base64', 'invalid_wasm'); }
}
function valueType(r) { const byte = r.byte(); const name = typeNames.get(byte); if (!name) throw new Unsupported('unsupported_value_type_0x' + byte.toString(16)); return name; }
function limits(r, memory = false) {
  const flags = r.u32(); if (flags !== 0 && flags !== 1) throw new Unsupported('unsupported_limits_flags');
  const min = r.u32(), max = flags === 1 ? r.u32() : null;
  if ((max !== null && max < min) || (memory && (min > 65536 || (max !== null && max > 65536)))) fail('invalid Wasm limits', '$.wasm_base64', 'invalid_wasm');
  return { min: String(min), max: max === null ? null : String(max) };
}
function tableType(r) { if (r.byte() !== 0x70) throw new Unsupported('unsupported_table_reference_type'); return { element_type: 'funcref', limits: limits(r) }; }
function globalType(r) { const value_type = valueType(r), mutable = r.byte(); if (mutable > 1) fail('invalid global mutability', '$.wasm_base64', 'invalid_wasm'); return { value_type, mutable: mutable === 1 }; }
function parseInterfaces(bytes, directory) {
  const types = [], imports = [], functions = [], tables = [], memories = [], exports = [], skipped = [];
  const imported = { function: 0, table: 0, memory: 0, global: 0 }; let codeCount = null, start = null, totalEntries = 0;
  for (const section of directory) {
    const r = new Reader(bytes, section.payload_offset, section.payload_offset + section.size), id = section.id;
    if (![1, 2, 3, 4, 5, 7, 8, 10].includes(id)) { if (id !== 0) skipped.push(section.name); continue; }
    if (id === 8) { start = r.u32(); r.done(); continue; }
    const count = r.count(); totalEntries += count; if (totalEntries > 2048) throw new Unsupported('parser_total_entry_budget');
    for (let i = 0; i < count; i++) {
      if (id === 1) {
        if (r.byte() !== 0x60) throw new Unsupported('unsupported_type_form');
        const params = [], results = [];
        for (let n = r.count(64); n > 0; n--) params.push(valueType(r));
        for (let n = r.count(16); n > 0; n--) results.push(valueType(r));
        types.push({ params, results });
      } else if (id === 2) {
        const module = r.name(), name = r.name(), kindByte = r.byte();
        const kind = ['function', 'table', 'memory', 'global'][kindByte]; if (!kind) throw new Unsupported('unsupported_import_kind');
        const item = { module, name, kind, index: String(imported[kind]++) };
        if (kind === 'function') item.type_index = String(r.u32());
        else if (kind === 'table') item.table = tableType(r);
        else if (kind === 'memory') item.memory = limits(r, true);
        else item.global = globalType(r);
        imports.push(item);
      } else if (id === 3) functions.push(r.u32());
      else if (id === 4) tables.push(tableType(r));
      else if (id === 5) memories.push(limits(r, true));
      else if (id === 7) {
        const name = r.name(), kindByte = r.byte(), kind = ['function', 'table', 'memory', 'global'][kindByte]; if (!kind) throw new Unsupported('unsupported_export_kind');
        exports.push({ name, kind, index: String(r.u32()) });
      } else if (id === 10) {
        const length = r.u32(); if (length > r.end - r.pos) fail('truncated Wasm code body', '$.wasm_base64', 'invalid_wasm'); r.pos += length;
      }
    }
    if (id === 10) codeCount = count;
    r.done();
  }
  const functionImports = imports.filter(x => x.kind === 'function');
  for (const index of [...functionImports.map(x => Number(x.type_index)), ...functions]) if (index >= types.length) fail('function type index out of range', '$.wasm_base64', 'invalid_wasm');
  if ((codeCount ?? 0) !== functions.length) fail('function/code section count mismatch', '$.wasm_base64', 'invalid_wasm');
  const names = new Set();
  for (const item of exports) {
    if (names.has(item.name)) fail('duplicate Wasm export name', '$.wasm_base64', 'invalid_wasm'); names.add(item.name);
    const count = item.kind === 'function' ? imported.function + functions.length : item.kind === 'table' ? imported.table + tables.length : item.kind === 'memory' ? imported.memory + memories.length : null;
    if (count !== null && Number(item.index) >= count) fail('export index out of range', '$.wasm_base64', 'invalid_wasm');
    if (item.kind === 'function') {
      const index = Number(item.index), typeIndex = index < functionImports.length ? Number(functionImports[index].type_index) : functions[index - functionImports.length];
      item.signature = types[typeIndex];
    }
    item.index_validation = count === null ? 'unknown_global_section_not_parsed' : 'within_declared_bounds';
  }
  if (start !== null) {
    if (start >= imported.function + functions.length) fail('start function index out of range', '$.wasm_base64', 'invalid_wasm');
    const typeIndex = start < functionImports.length ? Number(functionImports[start].type_index) : functions[start - functionImports.length], type = types[typeIndex];
    if (type.params.length || type.results.length) fail('start function must have empty signature', '$.wasm_base64', 'invalid_wasm');
  }
  return { types, imports, exports, function_type_indices: functions.map(String), tables, memories, code_body_count: codeCount === null ? null : String(codeCount), start_function_index: start === null ? null : String(start), sections_not_semantically_parsed: skipped };
}
export function inspectWasm(input) {
  const bytes = decodeBase64(input.wasm_base64, '$.wasm_base64', LIMITS.wasmBytes);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (bytes.length < 8 || !bytes.subarray(0, 4).equals(Buffer.from([0, 97, 115, 109]))) fail('Wasm header missing or truncated', '$.wasm_base64', 'invalid_wasm');
  const version = bytes.readUInt32LE(4);
  const base = { scope: 'supplied_bytes_only', byte_length: bytes.length, sha256, checksum_match: input.expected_checksum === undefined ? 'unknown' : sha256 === input.expected_checksum.toLowerCase(), header: { magic: '0061736d', version }, execution: 'not_performed', module_validity: 'unknown' };
  if (version !== 1) return { ...base, status: 'unsupported', interface_coverage: 'unknown', unknowns: ['unsupported_wasm_version'], sections: [], imports: null, exports: null };
  const r = new Reader(bytes, 8), sections = [], seen = new Set(); let previousRank = 0;
  const ranks = new Map([[1, 1], [2, 2], [3, 3], [4, 4], [5, 5], [6, 6], [7, 7], [8, 8], [9, 9], [12, 10], [10, 11], [11, 12]]);
  let unsupported = null;
  try {
    while (r.pos < r.end) {
      if (sections.length >= 128) throw new Unsupported('parser_section_budget');
      const offset = r.pos, id = r.byte(), size = r.u32(), payload_offset = r.pos;
      if (size > r.end - r.pos) fail('Wasm section extends beyond input', '$.wasm_base64', 'invalid_wasm');
      if (id !== 0) {
        const rank = ranks.get(id);
        if (rank === undefined) unsupported = 'unsupported_section_id';
        else { if (seen.has(id) || rank < previousRank) fail('duplicate or out-of-order Wasm section', '$.wasm_base64', 'invalid_wasm'); seen.add(id); previousRank = rank; }
      }
      const section = { id, name: sectionNames[id] ?? 'unsupported', offset, payload_offset, size };
      if (id === 0) section.custom_name = new Reader(bytes, r.pos, r.pos + size).name();
      sections.push(section); r.pos += size;
    }
    if (unsupported) throw new Unsupported(unsupported);
    const parsed = parseInterfaces(bytes, sections);
    const entrypoints = parsed.exports.filter(x => x.kind === 'function' && ['instantiate', 'execute', 'query', 'migrate', 'reply', 'sudo', 'ibc_channel_open', 'ibc_packet_receive', 'ibc_packet_ack'].includes(x.name)).map(x => x.name);
    return { ...base, status: 'parsed', interface_coverage: 'finite_sections_parsed', sections, ...parsed, cosmwasm_entrypoint_candidates: entrypoints, unknowns: ['function_bodies_not_decoded_or_validated', 'global_element_data_and_constant_expressions_not_validated', 'runtime_behavior_unknown', 'cosmwasm_abi_and_chain_compatibility_unknown'] };
  } catch (error) {
    if (error instanceof CosmosInputError) throw error;
    if (!(error instanceof Unsupported)) throw error;
    return { ...base, status: 'unsupported', interface_coverage: 'unknown', section_directory_coverage: r.pos === r.end ? 'complete_envelope_only' : 'partial', sections, imports: null, exports: null, unknowns: [error.reason, 'interface_not_reported_from_partial_parser', 'module_semantics_unknown'] };
  }
}
