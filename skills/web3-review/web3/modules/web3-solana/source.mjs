import { envelope, invalid, LIMITS, pubkey, sha256 } from './validation.mjs';

// A lexical mask, not a Rust parser. Preserve newlines/offsets while excluding
// comments and ordinary/raw string contents from symbol pattern matching.
function maskText(text) {
  const out = text.split('');
  const blank = (start, end) => { for (let j = start; j < end; j++) if (out[j] !== '\n' && out[j] !== '\r') out[j] = ' '; };
  let i = 0;
  while (i < text.length) {
    if (text.startsWith('//', i)) { const end = text.indexOf('\n', i); const stop = end < 0 ? text.length : end; blank(i, stop); i = stop; }
    else if (text.startsWith('/*', i)) {
      const start = i; let depth = 1; i += 2;
      while (i < text.length && depth) { if (text.startsWith('/*', i)) { depth++; i += 2; } else if (text.startsWith('*/', i)) { depth--; i += 2; } else i++; }
      blank(start, i);
    } else {
      const raw = /^(?:br|r)(#{0,16})"/.exec(text.slice(i, i + 20));
      if (raw && (i === 0 || !/[A-Za-z0-9_]/.test(text[i - 1]))) {
        const start = i, endToken = '"' + raw[1], end = text.indexOf(endToken, i + raw[0].length);
        i = end < 0 ? text.length : end + endToken.length; blank(start, i);
      } else if (text[i] === '"') {
        const start = i++;
        while (i < text.length) { if (text[i] === '\\') i += 2; else if (text[i++] === '"') break; }
        blank(start, Math.min(i, text.length));
      } else i++;
    }
  }
  return out.join('');
}
function label(value) {
  if (value.length > 200 || value.includes('\\') || value.includes(':') || value.startsWith('/') || value.includes('\0') || !/^[A-Za-z0-9_./-]+$/.test(value) || value.split('/').some(part => !part || part === '.' || part === '..') || !/\.(rs|toml|json)$/.test(value)) invalid('$.files', 'invalid relative source label');
}
export function reviewSource(input) {
  let total = 0, omitted = 0;
  const files = [], candidates = [];
  function add(file, text, index, kind, detail) {
    if (candidates.length >= LIMITS.sourceCandidates) { omitted++; return; }
    const prefix = text.slice(0, index), line = prefix.split('\n').length;
    candidates.push({ file, line, kind, detail, authority: 'text-heuristic-candidate' });
  }
  for (const file of Object.keys(input.files).sort()) {
    label(file);
    const text = input.files[file], bytes = Buffer.byteLength(text);
    total += bytes;
    if (bytes > LIMITS.sourceFileBytes || total > LIMITS.sourceTotalBytes) invalid('$.files', 'source byte cap exceeded');
    files.push({ label: file, byteLength: bytes, sha256: sha256(text), lineCount: text.length === 0 ? 0 : text.split('\n').length });
    if (!file.endsWith('.rs')) continue;
    const masked = maskText(text);
    for (const match of masked.matchAll(/#\s*\[\s*program\s*\]/g)) add(file, text, match.index, 'anchor-program-attribute', 'Anchor program attribute spelling.');
    for (const match of masked.matchAll(/\bpub\s+(?:(?:async|unsafe)\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)/g)) add(file, text, match.index, 'public-function', match[1]);
    for (const match of masked.matchAll(/\b(Signer|UncheckedAccount|AccountInfo|AccountLoader|InterfaceAccount|Interface|Program|Account)\s*</g)) add(file, text, match.index, 'account-wrapper-spelling', match[1]);
    for (const match of masked.matchAll(/\b(invoke_signed|invoke)\s*\(|\bCpiContext\s*::\s*(new_with_signer|new)\s*\(/g)) add(file, text, match.index, 'cpi-api-spelling', match[1] ?? 'CpiContext::' + match[2]);
    for (const match of masked.matchAll(/\b(seeds|bump|has_one|owner|address|constraint|init|init_if_needed|close|realloc|zero)\s*(?:=|,|\))/g)) add(file, text, match.index, 'constraint-or-identifier-spelling', match[1]);
    for (const match of masked.matchAll(/\bdeclare_id\s*!\s*\(/g)) {
      const literal = /^declare_id\s*!\s*\(\s*"([^"\r\n]{0,80})"/.exec(text.slice(match.index, match.index + 140));
      if (!literal) { add(file, text, match.index, 'program-id-declaration', 'Literal not resolved by text heuristic.'); continue; }
      let valid = true; try { pubkey(literal[1], '$.source.declare_id'); } catch { valid = false; }
      add(file, text, match.index, 'program-id-declaration', valid ? 'Canonical 32-byte Base58 literal: ' + literal[1] : 'Literal is not canonical 32-byte Base58.');
    }
  }
  return envelope('solana-source-text-review', {
    files, totalBytes: total, candidates, coverage: { candidatesRetained: candidates.length, candidatesOmitted: omitted, truncated: omitted > 0 },
    assessment: 'heuristic-candidates-only',
    unknowns: ['No file label is opened as a filesystem path; only supplied text is inspected.',
      'This lexical heuristic does not parse or compile Rust, expand macros, resolve modules or dependencies, or evaluate cfg/feature flags.',
      'Public functions and constraint/account/CPI spellings do not establish reachable entry points, privilege checks or vulnerabilities.',
      'PDA derivation, curve membership, signer authority, deployed correspondence and account ownership checks remain unverified.',
      'Absence of a spelling is not proof that a check, CPI, entry point or vulnerability is absent.'],
  });
}
