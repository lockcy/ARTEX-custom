import path from 'node:path';

export const LIMITS = Object.freeze({ files: 32, fileBytes: 128 * 1024, totalBytes: 512 * 1024, lineBytes: 1024 * 1024 });
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
export function validPath(p) {
  return typeof p === 'string' && p.length <= 240 && /^[A-Za-z0-9_@+.-]+(?:\/[A-Za-z0-9_@+.-]+)*\.sol$/.test(p)
    && p.split('/').every(s => s !== '.' && s !== '..' && !s.startsWith('-'));
}

// Lex strings and comments so that import text inside either is never interpreted as code.
// Escaped import literals are deliberately unsupported, avoiding alternate path spellings.
function tokens(source) {
  const out = [];
  for (let i = 0; i < source.length;) {
    const c = source[i], n = source[i + 1];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '/' && n === '/') { i += 2; while (i < source.length && source[i] !== '\n' && source[i] !== '\r') i++; continue; }
    if (c === '/' && n === '*') { const end = source.indexOf('*/', i + 2); if (end < 0) throw Error('unterminated comment'); i = end + 2; continue; }
    if (c === '"' || c === "'") {
      const q = c; let value = '', escaped = false; i++;
      while (i < source.length && source[i] !== q) {
        if (source[i] === '\n' || source[i] === '\r') throw Error('unterminated string');
        if (source[i] === '\\') { escaped = true; if (++i >= source.length) throw Error('unterminated string'); value += '\\' + source[i++]; }
        else value += source[i++];
      }
      if (i >= source.length) throw Error('unterminated string');
      i++; out.push({ type:'string', value, escaped }); continue;
    }
    if (/[A-Za-z_$]/.test(c)) { let j = i + 1; while (j < source.length && /[A-Za-z0-9_$]/.test(source[j])) j++; out.push({type:'id', value:source.slice(i,j)}); i=j; continue; }
    out.push({type:'punct',value:c}); i++;
  }
  return out;
}
function checkImports(name, source, files) {
  const t = tokens(source);
  for (let i = 0; i < t.length; i++) {
    if (t[i].type !== 'id' || t[i].value !== 'import') continue;
    let j = i + 1;
    while (j < t.length && t[j].value !== ';') j++;
    if (j === t.length) throw Error('unterminated import');
    const part = t.slice(i + 1, j), strings = part.filter(x => x.type === 'string');
    if (strings.length !== 1 || strings[0].escaped) throw Error('unsupported import');
    const raw = strings[0].value;
    // Only explicitly relative imports, no parent traversal, no alternate separators.
    if (!raw.startsWith('./') || !validPath(raw.slice(2))) throw Error('invalid import path');
    const target = path.posix.join(path.posix.dirname(name), raw.slice(2));
    if (!own(files, target)) throw Error('import target not supplied: ' + target);
    i = j;
  }
}
export function validate(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).sort().join(',') !== 'files,main') throw Error('expected only files and main');
  const {files,main} = input;
  if (!files || typeof files !== 'object' || Array.isArray(files)) throw Error('files must be an object');
  const entries = Object.entries(files);
  if (!entries.length || entries.length > LIMITS.files) throw Error('invalid file count');
  let total = 0;
  for (const [name, source] of entries) {
    if (!validPath(name) || typeof source !== 'string' || source.includes('\0')) throw Error('invalid source mapping');
    const size = Buffer.byteLength(source); total += size;
    if (size > LIMITS.fileBytes || total > LIMITS.totalBytes) throw Error('source size limit exceeded');
  }
  for (const [name] of entries) {
    let parent = path.posix.dirname(name);
    while (parent !== '.') {
      if (own(files, parent)) throw Error('file and directory path conflict');
      parent = path.posix.dirname(parent);
    }
  }
  if (!validPath(main) || !own(files,main)) throw Error('main must name a supplied source');
  for (const [name,source] of entries) checkImports(name,source,files);
  return {files,main};
}
