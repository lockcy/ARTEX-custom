import { spawn } from 'node:child_process';
import { access, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { acquire, supervise } from './supervisor.mjs';

async function executable(file) { const info = await stat(file); if (!info.isFile()) throw Error('missing executable'); await access(file, 1); }
export async function runAnalysis({files, main}) {
  const release = acquire();
  let handedOff = false;
  try {
  if (process.platform !== 'linux') throw Error('Linux and bubblewrap are required');
  const root = process.env.WEB3_ROOT;
  if (!root || !path.isAbsolute(root)) throw Error('WEB3_ROOT must be an absolute trusted directory');
  const canonicalRoot = await realpath(root);
  if (canonicalRoot !== root || root === '/') throw Error('WEB3_ROOT must be canonical');
  const slitherDir = path.join(root,'toolchains/slither-0.11.6');
  const solcDir = path.join(root,'toolchains/solc-0.8.30');
  const python = path.join(slitherDir,'bin/python'), solc = path.join(solcDir,'solc');
  for (const dir of [slitherDir,solcDir]) if ((await realpath(dir)) !== dir) throw Error('toolchain directory must be canonical');
  for (const f of ['/usr/bin/bwrap','/usr/bin/prlimit',python,solc]) await executable(f);
  const parents = new Set();
  for (const dest of [slitherDir, solcDir]) { let p=path.dirname(dest); while (p !== '/') { parents.add(p); p=path.dirname(p); } }
  const args = ['--die-with-parent','--new-session','--unshare-all','--clearenv','--setenv','PATH','/usr/bin:/bin','--setenv','HOME','/tmp','--setenv','TMPDIR','/tmp','--setenv','PYTHONDONTWRITEBYTECODE','1','--setenv','RAYON_NUM_THREADS','2', '--proc','/proc','--dev','/dev','--tmpfs','/tmp','--tmpfs','/work'];
  for (const d of ['/usr','/bin','/lib','/lib64']) { try { await stat(d); args.push('--ro-bind',d,d); } catch {} }
  for (const d of [...parents].sort((a,b)=>a.length-b.length)) {
    if (!['/usr','/bin','/lib','/lib64'].some(x=>d===x || d.startsWith(x+'/'))) args.push('--dir',d);
  }
  args.push('--ro-bind',slitherDir,slitherDir,'--ro-bind',solcDir,solcDir);
  const dirs = new Set();
  for (const name of Object.keys(files)) { let d=path.posix.dirname(name); while(d!=='.') { dirs.add('/work/'+d); d=path.posix.dirname(d); } }
  for (const d of [...dirs].sort((a,b)=>a.length-b.length)) args.push('--dir',d);
  const entries=Object.entries(files);
  entries.forEach(([name], i)=>args.push('--file',String(i+3),'/work/'+name));
  args.push('--chdir','/work','--','/usr/bin/prlimit','--cpu=15','--as=2147483648','--fsize=16777216','--nofile=128','--nproc=2048','--',python,'-I','-m','slither',main,'--solc',solc,'--solc-args','--base-path /work --allow-paths /work','--json','-');
  const child=spawn('/usr/bin/bwrap',args,{stdio:['ignore','pipe','pipe',...entries.map(()=> 'pipe')],env:{},detached:true});
  const result=supervise(child,entries,release,{kill:()=>{ if (child.pid) { try { process.kill(-child.pid,'SIGKILL'); } catch {} } }});
  handedOff=true;
  return await result;
  } finally { if (!handedOff) release(); }
}
