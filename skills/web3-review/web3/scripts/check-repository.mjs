import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
const root = fileURLToPath(new URL('../', import.meta.url));
const files = [];
async function walk(rel = '') {
  for (const item of await readdir(path.join(root, rel), { withFileTypes: true })) {
    if (['.git', '.artifacts', '.runtime', '.state', 'node_modules'].includes(item.name)) continue;
    const name = path.join(rel, item.name);
    if (item.isSymbolicLink()) throw new Error('Repository must not rely on symlinks: ' + name);
    if (item.isDirectory()) await walk(name); else if (item.isFile()) files.push(name);
  }
}
await walk();
const errors = [];
for (const required of ['README.md','README.en.md','LICENSE','NOTICE','package.json','docs/INSTALL-ARTEX.md','docs/DEPENDENCIES.md','docs/CAPABILITIES.md','docs/SECURITY.md','docs/PROVENANCE.md','provenance/source-manifest.json','bin/artex-web3.mjs','integrations/artex/install.mjs']) {
  try { if (!(await stat(path.join(root, required))).isFile()) errors.push('Missing required file: '+required); }
  catch { errors.push('Missing required file: '+required); }
}
for (const file of files) {
  const body = await readFile(path.join(root, file), 'utf8');
  if (file.endsWith('.json')) { try { JSON.parse(body); } catch { errors.push('Invalid JSON: '+file); } }
  if (['.js','.mjs','.cjs'].includes(path.extname(file))) {
    const result = spawnSync(process.execPath, ['--check', path.join(root,file)], { encoding:'utf8', timeout:10000, windowsHide:true });
    if (result.status !== 0) errors.push('Syntax check failed: '+file+' '+String(result.stderr||result.error||'').slice(0,300));
  }
  if (file.endsWith('.md')) {
    for (const match of body.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) {
      let target = match[1].trim().replace(/^<|>$/g,'').split(/\s+["']/)[0].split('#')[0];
      if (!target || /^(?:https?:|mailto:)/i.test(target)) continue;
      if (/^(?:[A-Za-z]:|file:|\/)/.test(target)) { errors.push('Non-portable documentation link in '+file+': '+target); continue; }
      try { target=decodeURIComponent(target); await stat(path.resolve(root,path.dirname(file),target)); }
      catch { errors.push('Broken documentation link in '+file+': '+target); }
    }
  }
  if (path.basename(file) === 'check-repository.mjs') continue;
  // Deployment-specific endpoints/paths are forbidden, unlike clearly synthetic fixtures.
  if (/192[.]168[.](?:196|1)[.](?:204|57)|D:[\\/]dev[\\/]sandbox|\/home\/carzygod/.test(body)) errors.push('Deployment-specific value in '+file);
  if (/-----BEGIN (?:OPENSSH |RSA |EC |DSA )?PRIVATE KEY-----/.test(body)) errors.push('Private key material in '+file);
  if (/oc_sk_[A-Za-z0-9_-]{20,}/.test(body)) errors.push('Possible credential in '+file);
}
if (errors.length) { console.error(errors.join('\n')); process.exitCode=1; }
else console.log('Repository checks passed: '+files.length+' files; JSON, JS syntax, local Markdown links and deployment-secret patterns checked. This is not a security certification.');
