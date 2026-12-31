#!/usr/bin/env node
// Source-only release format. No dependency installation or lifecycle execution.
import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { inflateRawSync, crc32 } from 'node:zlib';

export const RELEASE = Object.freeze({ name: 'artex-web3', version: '0.2.0', root: 'artex-web3-0.2.0', manifest: 'package-checksums.json' });
export const LIMITS = Object.freeze({ bytes: 100_000_000, entries: 10_000 });
export const SOURCE_DIRECTORIES = Object.freeze(['bin', 'lib', 'runtime', 'gateway', 'modules', 'skills', 'integrations', 'config', 'schemas', 'scripts', 'test', 'docs', 'toolchains', 'presets', 'prompts', 'provenance', 'examples']);
export const SOURCE_ROOT_FILES = Object.freeze(['package.json', 'LICENSE', 'NOTICE', 'README.md', 'README.en.md', 'manifest.json', 'CHANGELOG.md', 'CONTRIBUTING.md', '.gitignore']);
const EXCLUDED_DIRECTORIES = new Set(['.git', '.github', '.artifacts', '.runtime', '.state', 'node_modules', 'dist', 'build', 'target', 'coverage', '__pycache__', '.cache', 'log', 'logs', 'tmp', 'temp']);
const EMPTY_HASH = createHash('sha256').update('').digest('hex');
const decoder = new TextDecoder('utf-8', { fatal: true });
const BLOCK = 512;

export function sha256(bytes) { return createHash('sha256').update(bytes).digest('hex'); }
export function comparePaths(a, b) { return Buffer.compare(Buffer.from(a), Buffer.from(b)); }
export function isExcludedSourcePath(relative) {
  return relative.split('/').some((part) => {
    const name = part.toLowerCase();
    return EXCLUDED_DIRECTORIES.has(name) || name === '.env' || name.startsWith('.env.') || name.endsWith('.local.json') ||
      /[.](?:log(?:[.]|$)|tmp$|bak$|py[co]$|tar(?:[.]|$)|tgz$|gz$|zip$|7z$|bz2$|xz$|zst$|exe$|dll$|so(?:[.]|$)|dylib$|node$|wasm$|class$|jar$|o$|obj$|a$|lib$)/.test(name) || name === '.ds_store' || name === 'thumbs.db';
  });
}
export function isAllowedSourcePath(relative) {
  if (isExcludedSourcePath(relative)) return false;
  const [first, ...rest] = relative.split('/');
  return SOURCE_DIRECTORIES.includes(first) || (rest.length === 0 && SOURCE_ROOT_FILES.includes(first));
}
export function validatePortablePath(relative) {
  if (typeof relative !== 'string' || !relative || /[^\x20-\x7e]/.test(relative) || relative.includes('\\') || relative.includes('\0') || relative !== relative.normalize('NFC') || path.posix.isAbsolute(relative) || path.win32.isAbsolute(relative)) throw new Error('Unsafe archive path');
  for (const part of relative.split('/')) {
    if (!part || part === '.' || part === '..' || /[<>:"|?*\u0000-\u001f\u007f]/.test(part) || /[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$|clock\$)(?:[.]|$)/i.test(part)) throw new Error('Unsafe or nonportable archive path');
    // Windows component length; USTAR imposes its own stricter byte limits.
    if (part.length > 255) throw new Error('Archive path component too long');
  }
  return relative;
}
function collisionKey(relative) { return relative.normalize('NFC').toUpperCase().toLowerCase(); }
function sameIdentity(a, b) { return a.dev === b.dev && a.ino === b.ino; }
export async function lstatIfPresent(target) {
  try { return await fs.lstat(target); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
export async function assertSafeDirectory(directory) {
  const resolved = path.resolve(directory);
  const root = path.parse(resolved).root;
  const parts = resolved.slice(root.length).split(path.sep).filter(Boolean);
  const observations = [];
  let current = root;
  for (const part of [null, ...parts]) {
    if (part !== null) current = path.join(current, part);
    const stat = await fs.lstat(current);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Parent directory must exist and contain no symlinks or junctions');
    observations.push({ path: current, stat });
  }
  return observations;
}
export async function recheckDirectories(observations) {
  for (const previous of observations) {
    const stat = await fs.lstat(previous.path);
    if (stat.isSymbolicLink() || !stat.isDirectory() || !sameIdentity(stat, previous.stat)) throw new Error('Directory changed during operation');
  }
}
export async function readRegularFile(target, maximum = LIMITS.bytes) {
  if (!Number.isSafeInteger(maximum) || maximum < 0 || maximum > LIMITS.bytes) throw new Error('Invalid file size budget');
  const parents = await assertSafeDirectory(path.dirname(path.resolve(target)));
  const before = await fs.lstat(target);
  if (before.isSymbolicLink() || !before.isFile()) throw new Error('Input must be a regular file, never a symlink');
  if (before.size > maximum) throw new Error('File exceeds size cap');
  const handle = await fs.open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || !sameIdentity(before, opened) || opened.size !== before.size) throw new Error('Input changed while opening');
    const buffer = Buffer.alloc(opened.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    const after = await handle.stat();
    if (length !== opened.size || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs) throw new Error('Input changed while reading');
    const current = await fs.lstat(target);
    if (current.isSymbolicLink() || !sameIdentity(current, opened)) throw new Error('Input changed while reading');
    await recheckDirectories(parents);
    return buffer.subarray(0, length);
  } finally { await handle.close(); }
}
export function checksumManifest(entries) {
  return Buffer.from(JSON.stringify({
    schemaVersion: 1, name: RELEASE.name, version: RELEASE.version, format: 'ustar+gzip',
    entries: entries.map((entry) => ({ path: entry.path, type: entry.type, size: entry.type === 'directory' ? 0 : entry.data.length, sha256: entry.type === 'directory' ? EMPTY_HASH : sha256(entry.data) })).sort((a, b) => comparePaths(a.path, b.path)),
  }, null, 2) + '\n');
}
function textField(header, start, length) {
  const bytes = header.subarray(start, start + length);
  const nul = bytes.indexOf(0);
  if (nul >= 0 && bytes.subarray(nul).some((value) => value !== 0)) throw new Error('Nonzero bytes after tar text terminator');
  try { return decoder.decode(nul < 0 ? bytes : bytes.subarray(0, nul)); } catch { throw new Error('Invalid UTF-8 tar path'); }
}
function octalField(header, start, length) {
  const bytes = header.subarray(start, start + length);
  if (bytes.some((value) => value > 127)) throw new Error('Binary tar numbers are not supported');
  const text = bytes.toString('ascii');
  if (!/^[0-7]+(?:\0[\0 ]*| *)$/.test(text)) throw new Error('Invalid tar octal field');
  const value = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid tar numeric range');
  return value;
}
function verifyReleaseMetadata(entries) {
  for (const name of SOURCE_ROOT_FILES) if (!entries.some((entry) => entry.path === name && entry.type === 'file')) throw new Error('Required release file is missing: ' + name);
  for (const name of ['package.json', 'manifest.json']) {
    const file = entries.find((entry) => entry.path === name);
    let value;
    try { value = JSON.parse(decoder.decode(file.data)); } catch { throw new Error('Invalid release metadata: ' + name); }
    if (value?.name !== RELEASE.name || value?.version !== RELEASE.version) throw new Error('Release name/version must be artex-web3 0.2.0');
    if (name === 'package.json' && value.private !== true) throw new Error('Source-only package must remain private');
  }
}
export function validateTarArchive(tar) {
  if (!Buffer.isBuffer(tar) || tar.length > LIMITS.bytes || tar.length < 3 * BLOCK || tar.length % BLOCK) throw new Error('Tar size cap or block alignment failed');
  const entries = [];
  const seen = new Set();
  const folded = new Set();
  const directories = new Set();
  let offset = 0;
  let count = 0;
  let manifest;
  let terminated = false;
  while (offset < tar.length) {
    const header = tar.subarray(offset, offset + BLOCK);
    if (header.every((value) => value === 0)) {
      if (offset + 2 * BLOCK !== tar.length || tar.subarray(offset).some((value) => value !== 0)) throw new Error('Tar must end with exactly two empty blocks');
      terminated = true;
      break;
    }
    if (++count > LIMITS.entries) throw new Error('Tar entry cap exceeded');
    const storedChecksum = octalField(header, 148, 8);
    let sum = 0;
    for (let index = 0; index < BLOCK; index++) sum += index >= 148 && index < 156 ? 32 : header[index];
    if (sum !== storedChecksum) throw new Error('Invalid USTAR header checksum');
    if (!header.subarray(257, 263).equals(Buffer.from('ustar\0')) || header.toString('ascii', 263, 265) !== '00') throw new Error('Only USTAR archives are supported');
    const type = header.toString('ascii', 156, 157);
    if (type !== '0' && type !== '5') throw new Error('Only regular files and directories are permitted; links and extensions are forbidden');
    if (header.subarray(157, 257).some((value) => value !== 0) || header.subarray(265, 329).some((value) => value !== 0) || header.subarray(500).some((value) => value !== 0)) throw new Error('Tar links, owner names and extension fields must be empty');
    if (octalField(header, 108, 8) !== 0 || octalField(header, 116, 8) !== 0 || octalField(header, 136, 12) !== 0 || octalField(header, 329, 8) !== 0 || octalField(header, 337, 8) !== 0) throw new Error('Tar owner, timestamp and device fields must be zero');
    const mode = octalField(header, 100, 8);
    if (mode !== (type === '5' ? 0o755 : 0o644)) throw new Error('Tar permissions must be directories 755 / files 644');
    const size = octalField(header, 124, 12);
    if (size > LIMITS.bytes || (type === '5' && size !== 0)) throw new Error('Tar entry size cap or directory size failed');
    const name = textField(header, 0, 100);
    const prefix = textField(header, 345, 155);
    let full = prefix ? prefix + '/' + name : name;
    if (type === '5') {
      if (!full.endsWith('/')) throw new Error('Tar directory must end in slash');
      full = full.slice(0, -1);
    }
    validatePortablePath(full);
    if (seen.has(full)) throw new Error('Duplicate tar entry');
    if (folded.has(collisionKey(full))) throw new Error('Windows case collision in tar');
    seen.add(full); folded.add(collisionKey(full));
    const payloadOffset = offset + BLOCK;
    const next = payloadOffset + Math.ceil(size / BLOCK) * BLOCK;
    if (next > tar.length - 2 * BLOCK) throw new Error('Truncated tar entry or size cap failed');
    if (tar.subarray(payloadOffset + size, next).some((value) => value !== 0)) throw new Error('Nonzero tar file padding');
    if (count === 1) {
      if (full !== RELEASE.root || type !== '5') throw new Error('Archive must begin with release root directory');
      directories.add(full);
    } else {
      if (!full.startsWith(RELEASE.root + '/')) throw new Error('Archive entry outside release root');
      if (!directories.has(full.slice(0, full.lastIndexOf('/')))) throw new Error('Archive parent directory is missing or not a directory');
      const relative = full.slice(RELEASE.root.length + 1);
      const entry = { path: relative, type: type === '5' ? 'directory' : 'file', data: tar.subarray(payloadOffset, payloadOffset + size) };
      if (relative === RELEASE.manifest) {
        if (type !== '0') throw new Error('Package checksum manifest must be a regular file');
        manifest = entry.data;
      } else {
        if (!isAllowedSourcePath(relative)) throw new Error('Archive contains a path outside the source allowlist');
        if (SOURCE_ROOT_FILES.includes(relative) && type !== '0') throw new Error('Root metadata must be regular files');
        if (SOURCE_DIRECTORIES.includes(relative) && type !== '5') throw new Error('Source root must be a directory');
        entries.push(entry);
      }
      if (type === '5') directories.add(full);
    }
    offset = next;
  }
  if (!terminated) throw new Error('Tar end marker is missing');
  if (!manifest || !manifest.equals(checksumManifest(entries))) throw new Error('Package checksum manifest must match the exact path/type/size/SHA-256 set');
  verifyReleaseMetadata(entries);
  return { entries, manifest };
}
function expectedDigest(value) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^[0-9a-fA-F]{64}$/.test(value)) throw new Error('--sha256 requires exactly 64 hexadecimal characters');
  return value.toLowerCase();
}
export function validateArchiveBuffer(archive, options = {}) {
  const expected = expectedDigest(options.sha256);
  if (!Buffer.isBuffer(archive) || archive.length > LIMITS.bytes) throw new Error('Compressed archive size cap exceeded');
  const digest = sha256(archive);
  if (expected && digest !== expected) throw new Error('External archive SHA-256 mismatch');
  // This release profile has exactly one deterministic gzip member, with no optional fields.
  if (archive.length < 18 || !archive.subarray(0, 10).equals(Buffer.from([31, 139, 8, 0, 0, 0, 0, 0, 2, 255]))) throw new Error('Expected the canonical single-member gzip header');
  let inflated;
  try { inflated = inflateRawSync(archive.subarray(10), { maxOutputLength: LIMITS.bytes, info: true }); } catch (error) { throw new Error('Invalid gzip or decompressed size cap exceeded', { cause: error }); }
  const tar = inflated.buffer;
  const end = 10 + inflated.engine.bytesWritten;
  if (end + 8 !== archive.length) throw new Error('Multiple gzip members or trailing garbage are forbidden');
  if (archive.readUInt32LE(end) !== crc32(tar) || archive.readUInt32LE(end + 4) !== tar.length) throw new Error('Invalid gzip CRC or size trailer');
  return { ...validateTarArchive(tar), sha256: digest };
}
async function cleanupCreated(created) {
  const failures = [];
  for (const entry of [...created].reverse()) {
    try {
      await assertSafeDirectory(path.dirname(entry.path));
      const stat = await lstatIfPresent(entry.path);
      if (!stat) continue;
      if (stat.isSymbolicLink() || !sameIdentity(stat, entry.stat) || stat.isDirectory() !== entry.directory) throw new Error('Created path was replaced');
      if (entry.directory) await fs.rmdir(entry.path); else await fs.unlink(entry.path);
    } catch { failures.push(entry.path); }
  }
  return failures;
}
export async function unpackAddon({ archive, out, sha256: expected }) {
  expectedDigest(expected);
  if (typeof archive !== 'string' || !archive || archive.includes('\0') || typeof out !== 'string' || !out || out.includes('\0')) throw new Error('Archive and output paths are required');
  const destination = path.resolve(out);
  const parent = path.dirname(destination);
  if (destination === parent) throw new Error('Output must be a new leaf directory');
  const parentObservations = await assertSafeDirectory(parent);
  if (await lstatIfPresent(destination)) throw new Error('Output leaf already exists; overwriting is forbidden');
  // Read, bound, hash and validate the complete archive before creating any output.
  const validated = validateArchiveBuffer(await readRegularFile(path.resolve(archive)), { sha256: expected });
  await recheckDirectories(parentObservations);
  const created = [];
  const directories = [...parentObservations];
  const recordDirectory = async (target) => {
    await recheckDirectories(directories);
    await fs.mkdir(target, { mode: 0o755 });
    const stat = await fs.lstat(target);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Created directory was replaced');
    created.push({ path: target, stat, directory: true });
    directories.push({ path: target, stat });
    await fs.chmod(target, 0o755);
  };
  try {
    await recordDirectory(destination);
    const payload = [...validated.entries, { path: RELEASE.manifest, type: 'file', data: validated.manifest }].sort((a, b) => comparePaths(a.path, b.path));
    for (const entry of payload) {
      const target = path.join(destination, ...entry.path.split('/'));
      if (entry.type === 'directory') { await recordDirectory(target); continue; }
      await recheckDirectories(directories);
      const handle = await fs.open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o644);
      try {
        const stat = await handle.stat();
        created.push({ path: target, stat, directory: false });
        await handle.writeFile(entry.data);
        await handle.chmod(0o644);
      } finally { await handle.close(); }
    }
    await recheckDirectories(directories);
  } catch (error) {
    // Never recursively remove a path that another process could have replaced.
    const failures = await cleanupCreated(created);
    if (failures.length) throw new Error('Unpack failed; cleanup retained changed or nonempty paths for manual review', { cause: error });
    throw error;
  }
  return { out: destination, name: RELEASE.name, version: RELEASE.version, entries: validated.entries.length + 2, sha256: validated.sha256, externalSha256Verified: expected !== undefined };
}
function parseArguments(args) {
  if (args.length === 1 && args[0] === '--help') return null;
  const options = {};
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    const key = { '--archive': 'archive', '--out': 'out', '--sha256': 'sha256' }[flag];
    if (!key || Object.hasOwn(options, key) || !args[index + 1] || args[index + 1].startsWith('--')) throw new Error('Usage: node bin/unpack-addon.mjs --archive FILE --out NEWDIR [--sha256 HEX]');
    options[key] = args[index + 1];
  }
  if (!options.archive || !options.out) throw new Error('--archive and --out are required');
  return options;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseArguments(process.argv.slice(2));
    if (options) console.log(JSON.stringify(await unpackAddon(options), null, 2));
    else console.log('Usage: node bin/unpack-addon.mjs --archive FILE --out NEWDIR [--sha256 HEX]\nValidates the complete source archive before creating NEWDIR. SHA-256 is integrity, not authentication.');
  } catch (error) { console.error('unpack-addon: ' + error.message); process.exitCode = 1; }
}
