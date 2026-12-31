import { createHash } from 'node:crypto';
import { fail, LIMITS } from './validation.mjs';
// Bounded lexer, not a Go/Rust parser, macro expander or type resolver.
function codeOnly(text) {
  const out = text.split(''); let i = 0;
  const blank = (a, b) => { for (let k = a; k < b; k++) if (out[k] !== '\n' && out[k] !== '\r') out[k] = ' '; };
  while (i < text.length) {
    const start = i;
    if (text.startsWith('//', i)) { i = text.indexOf('\n', i + 2); if (i < 0) i = text.length; blank(start, i); }
    else if (text.startsWith('/*', i)) { i += 2; let depth = 1; while (i < text.length && depth) { if (text.startsWith('/*', i)) { depth++; i += 2; } else if (text.startsWith('*/', i)) { depth--; i += 2; } else i++; } blank(start, i); }
    else if (text[i] === '"') {
      const quote = text[i++]; while (i < text.length) { if (text[i] === '\\') i += 2; else if (text[i++] === quote) break; } blank(start, Math.min(i, text.length));
    } else if (text.charCodeAt(i) === 96) { i++; while (i < text.length && text.charCodeAt(i) !== 96) i++; if (i < text.length) i++; blank(start, i); }
    else {
      const raw = /^(?:br|r)(#{0,16})"/.exec(text.slice(i, i + 20));
      if (raw && (i === 0 || !/[A-Za-z0-9_]/.test(text[i - 1]))) { const endMark = '"' + raw[1], end = text.indexOf(endMark, i + raw[0].length); i = end < 0 ? text.length : end + endMark.length; blank(start, i); }
      else i++;
    }
  }
  return out.join('');
}
export function reviewSource(input) {
  const entries = Object.entries(input.files).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0), files = [], candidates = []; let totalBytes = 0, omitted = 0, emittedFunctions = 0, omittedFunctions = 0;
  const maxCandidates = 256;
  for (const [name, text] of entries) {
    if (name.includes('\\') || name.startsWith('/') || name.includes(':') || name.split('/').some(s => !s || s === '.' || s === '..') || !/\.(go|rs)$/.test(name)) fail('virtual relative .go/.rs labels required; never host paths', '$.files');
    const bytes = Buffer.byteLength(text); totalBytes += bytes;
    if (bytes > 65536 || totalBytes > LIMITS.sourceBytes) fail('source byte budget exceeded (64 KiB/file, 256 KiB total)', '$.files', 'input_limit');
    const language = name.endsWith('.go') ? 'go' : 'rust', raw = text.split(/\r?\n/), code = codeOnly(text).split(/\r?\n/), functions = [];
    for (const [lineIndex, line] of code.entries()) {
      const match = language === 'go' ? /\bfunc\s+(?:\([^)]*\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(line) : /\b(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*[(<]/.exec(line);
      if (match) functions.push({ name: match[1], line: lineIndex + 1 });
    }
    function add(kind, lineIndex, detail, fn = null) {
      if (candidates.length >= maxCandidates) { omitted++; return; }
      candidates.push({ kind, status: 'heuristic_candidate', file: name, line: lineIndex + 1, function: fn, detail, excerpt: raw[lineIndex].slice(0, 240) });
    }
    let functionCursor = -1;
    for (const [i, line] of code.entries()) {
      while (functionCursor + 1 < functions.length && functions[functionCursor + 1].line <= i + 1) functionCursor++;
      const fn = functions[functionCursor]?.name ?? null;
      if (language === 'go' && /\b(GetSigners|GetSigner|Signer|ValidateBasic)\s*\(/.test(line)) add('msg_signer_or_validation', i, 'Signer/validation API name observed; signer binding, auth and coverage are unknown.', fn);
      if (language === 'go' && /\b(?:[A-Za-z_][A-Za-z0-9_]*Keeper|Keeper|keeper)\b|\bk\.(?:Set|Delete|Remove|SendCoins|MintCoins|BurnCoins)[A-Za-z0-9_]*\s*\(/.test(line)) add('keeper_access', i, 'Keeper-shaped reference or state call observed; runtime permissions and state effects are unknown.', fn);
      if (language === 'rust' && /\b(info\.sender|ensure_eq|ensure|assert_owner|assert_admin|Unauthorized|NotAdmin|NotOwner)\b/.test(line)) add('wasm_permission_check_pattern', i, 'Permission-shaped API/token observed; branch coverage and authorization correctness are unknown.', fn);
      if (language === 'rust' && /\b(reply_on_success|reply_on_error|reply_always|ReplyOn::(?:Always|Error|Success|Never))\b/.test(line)) add('wasm_reply_mode', i, 'Reply/submessage mode token observed; handling, rollback and reentrancy behavior are unknown.', fn);
    }
    if (language === 'rust') for (let i = 0; i < functions.length; i++) {
      const fn = functions[i]; if (!['instantiate', 'execute', 'query', 'migrate', 'reply', 'sudo', 'ibc_packet_receive', 'ibc_packet_ack'].includes(fn.name)) continue;
      const end = functions[i + 1]?.line - 1 || code.length, body = code.slice(fn.line - 1, end).join('\n');
      const permissionSignal = /\b(info\.sender|ensure_eq|ensure|assert_owner|assert_admin|Unauthorized|NotAdmin|NotOwner)\b/.test(body);
      add('wasm_entrypoint_name', fn.line - 1, 'Named entrypoint candidate; export macro/ABI/runtime reachability unknown. Permission-shaped token in this function span: ' + (permissionSignal ? 'observed' : 'not observed; absence is not a confirmed missing check') + '.', fn.name);
    }
    const retainedFunctions = functions.slice(0, Math.min(128, Math.max(0, 1024 - emittedFunctions)));
    emittedFunctions += retainedFunctions.length; omittedFunctions += functions.length - retainedFunctions.length;
    files.push({ file: name, language, byte_length: bytes, sha256: createHash('sha256').update(text).digest('hex'), function_declaration_candidates: retainedFunctions, omitted_function_candidates: functions.length - retainedFunctions.length });
  }
  return { input_scope: 'caller_supplied_files_map_only', status: 'heuristic', files, candidates, coverage: { candidate_limit: maxCandidates, omitted_candidates: omitted, complete: omitted === 0 && omittedFunctions === 0, omitted_function_candidates: omittedFunctions, source_bytes: totalBytes }, compilation: 'not_performed', unknowns: ['no_ast_type_macro_import_or_dataflow_resolution', 'comment_string_lexer_is_heuristic_including_Rust_character_and_lifetime_syntax', 'function_spans_end_at_next_named_declaration_and_may_include_trailing_items', 'candidate_presence_and_absence_do_not_confirm_a_vulnerability', 'external_dependencies_and_generated_code_unobserved'] };
}
