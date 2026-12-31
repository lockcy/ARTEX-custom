#!/usr/bin/env node
import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { RELEASE, LIMITS, SOURCE_DIRECTORIES, SOURCE_ROOT_FILES, assertSafeDirectory, recheckDirectories, lstatIfPresent, readRegularFile, validatePortablePath, isExcludedSourcePath, comparePaths, checksumManifest, sha256, validateArchiveBuffer } from '../bin/unpack-addon.mjs';

const DEFAULT_ROOT = fileURLToPath(new URL('../', import.meta.url));
const BLOCK = 512;
function octal(header, offset, width, value) {
  const text = value.toString(8).padStart(width - 1, '0') + '\0';
  if (text.length !== width) throw new Error('Value cannot be represented by USTAR');
  header.write(text, offset, width, 'ascii');
}
function tarHeader(relative, type, size) {
  validatePortablePath(relative);
  const full = relative + (type === 'directory' ? '/' : '');
  let name = full;
  let prefix = '';
  if (Buffer.byteLength(full) > 100) {
    let split = full.lastIndexOf('/', full.length - 2);
    while (split >= 0) {
      const before = full.slice(0, split);
      const after = full.slice(split + 1);
      if (Buffer.byteLength(before) <= 155 && Buffer.byteLength(after) <= 100) { prefix = before; name = after; break; }
      split = full.lastIndexOf('/', split - 1);
    }
    if (!prefix) throw new Error('Path cannot be represented by USTAR: ' + relative);
  }
  const header = Buffer.alloc(BLOCK);
  header.write(name, 0, 100, 'utf8');
  octal(header, 100, 8, type === 'directory' ? 0o755 : 0o644);
  octal(header, 108, 8, 0); octal(header, 116, 8, 0);
  octal(header, 124, 12, size); octal(header, 136, 12, 0);
  header.fill(32, 148, 156);
  header.write(type === 'directory' ? '5' : '0', 156, 'ascii');
  header.write('ustar\0', 257, 'ascii'); header.write('00', 263, 'ascii');
  octal(header, 329, 8, 0); octal(header, 337, 8, 0);
  header.write(prefix, 345, 155, 'utf8');
  const sum = header.reduce((value, byte) => value + byte, 0);
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return header;
}
function rejectNativeBinary(data) {
  const signature = data.subarray(0, 4).toString('hex');
  if (data.subarray(0, 2).toString('ascii') === 'MZ' || ['7f454c46', 'cffaedfe', 'cefaedfe', 'feedfacf', 'feedface', 'cafebabe', 'bebafeca', '0061736d'].includes(signature)) throw new Error('Native executables and compiled payloads do not belong in a source-only release');
}
export async function collectSourceEntries(root) {
  const resolved = path.resolve(root);
  const rootObservations = await assertSafeDirectory(resolved);
  const entries = [];
  let payloadBytes = 0;
  const add = (entry) => {
    if (entries.length + 3 > LIMITS.entries) throw new Error('Source entry cap exceeded');
    entries.push(entry);
  };
  async function visit(relative, required = false) {
    if (isExcludedSourcePath(relative)) return;
    validatePortablePath(relative);
    await recheckDirectories(rootObservations);
    const target = path.join(resolved, ...relative.split('/'));
    const stat = await lstatIfPresent(target);
    if (!stat && !required) return;
    if (!stat) throw new Error('Required source file is missing: ' + relative);
    if (stat.isSymbolicLink()) throw new Error('Source symlinks and junctions are forbidden: ' + relative);
    if (stat.isDirectory()) {
      if (required) throw new Error('Required root metadata is not a regular file');
      const observations = await assertSafeDirectory(target);
      add({ path: relative, type: 'directory', data: Buffer.alloc(0) });
      const children = await fs.readdir(target);
      children.sort(comparePaths);
      for (const child of children) await visit(relative + '/' + child);
      await recheckDirectories(observations);
    } else if (stat.isFile()) {
      if (SOURCE_DIRECTORIES.includes(relative)) throw new Error('Source root must be a directory');
      const data = await readRegularFile(target, LIMITS.bytes - payloadBytes);
      rejectNativeBinary(data);
      payloadBytes += data.length;
      add({ path: relative, type: 'file', data });
    } else throw new Error('Only regular source files and directories are permitted');
  }
  for (const name of SOURCE_ROOT_FILES) await visit(name, true);
  for (const directory of SOURCE_DIRECTORIES) await visit(directory);
  entries.sort((a, b) => comparePaths(a.path, b.path));
  await recheckDirectories(rootObservations);
  return entries;
}
export async function buildSourceArchive(root = DEFAULT_ROOT) {
  const entries = await collectSourceEntries(root);
  const payload = [...entries, { path: RELEASE.manifest, type: 'file', data: checksumManifest(entries) }].sort((a, b) => comparePaths(a.path, b.path));
  const chunks = [tarHeader(RELEASE.root, 'directory', 0)];
  let total = BLOCK + 2 * BLOCK;
  for (const entry of payload) {
    const size = entry.type === 'directory' ? 0 : entry.data.length;
    total += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
    if (total > LIMITS.bytes) throw new Error('Tar size cap exceeded');
    chunks.push(tarHeader(RELEASE.root + '/' + entry.path, entry.type, size));
    if (size) chunks.push(entry.data, Buffer.alloc((BLOCK - size % BLOCK) % BLOCK));
  }
  chunks.push(Buffer.alloc(2 * BLOCK));
  const archive = gzipSync(Buffer.concat(chunks, total), { level: 9 });
  // Pin gzip OS to unknown: identical inputs do not disclose or depend on host OS.
  archive[9] = 255;
  validateArchiveBuffer(archive);
  return { archive, entries: entries.length + 2 };
}
export async function packageAddon({ out, root = DEFAULT_ROOT }) {
  if (typeof out !== 'string' || !path.isAbsolute(out) || out.includes('\0') || !out.endsWith('.tar.gz')) throw new Error('--out must be an absolute .tar.gz path');
  const destination = path.resolve(out);
  const parents = await assertSafeDirectory(path.dirname(destination));
  if (await lstatIfPresent(destination)) throw new Error('Archive output already exists; overwriting is forbidden');
  const { archive, entries } = await buildSourceArchive(root);
  await recheckDirectories(parents);
  let created;
  let handle;
  try {
    handle = await fs.open(destination, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o644);
    created = await handle.stat();
    await handle.writeFile(archive);
    await handle.chmod(0o644);
    await handle.close(); handle = null;
    await recheckDirectories(parents);
    const current = await fs.lstat(destination);
    if (current.isSymbolicLink() || !current.isFile() || current.dev !== created.dev || current.ino !== created.ino) throw new Error('Archive output changed during write');
  } catch (error) {
    if (handle) await handle.close();
    if (created) {
      await recheckDirectories(parents);
      const current = await lstatIfPresent(destination);
      if (current && !current.isSymbolicLink() && current.isFile() && current.dev === created.dev && current.ino === created.ino) await fs.unlink(destination);
    }
    throw error;
  }
  return { out: destination, name: RELEASE.name, version: RELEASE.version, format: 'ustar+gzip', sourceOnly: true, entries, bytes: archive.length, sha256: sha256(archive) };
}
function parseArguments(args) {
  if (args.length === 1 && args[0] === '--help') return null;
  if (args.length !== 2 || args[0] !== '--out' || !args[1] || args[1].startsWith('--')) throw new Error('Usage: node scripts/package-addon.mjs --out ABSOLUTE.tar.gz');
  return { out: args[1] };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseArguments(process.argv.slice(2));
    if (options) console.log(JSON.stringify(await packageAddon(options), null, 2));
    else console.log('Usage: node scripts/package-addon.mjs --out ABSOLUTE.tar.gz\nBuilds a deterministic source-only release without overwriting files or running hooks.');
  } catch (error) { console.error('package-addon: ' + error.message); process.exitCode = 1; }
}
