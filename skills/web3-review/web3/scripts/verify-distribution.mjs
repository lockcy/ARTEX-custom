import { spawn } from 'node:child_process';
import { mkdtemp, lstat, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
const root=fileURLToPath(new URL('../',import.meta.url));
if(process.argv.length!==2)throw new Error('This offline distribution check accepts no arguments.');
const temp=await mkdtemp(path.join(os.tmpdir(),'artex-web3-distribution-'));
const identity=await lstat(temp);const actual=await realpath(temp);
const env={...process.env};
for(const key of ['NODE_OPTIONS','ARTEX_MGMT_TOKEN','WEB3_REGISTRY_FILE','WEB3_ROOT','WEB3_BROWSER_ROOT','WEB3_RPC_URL','WEB3_SOLANA_RPC_URL','WEB3_TRON_RPC_URL','WEB3_COSMOS_RPC_URL','WEB3_COMET_RPC_URL','FOUNDRY_FORGE','FOUNDRY_SOLC','FOUNDRY_BWRAP','FOUNDRY_PRLIMIT'])delete env[key];
async function run(cwd,args){
  const child=spawn(process.execPath,args,{cwd,env,stdio:'inherit',shell:false,windowsHide:true});
  const stop=()=>child.kill();process.once('SIGINT',stop);process.once('SIGTERM',stop);
  try{await new Promise((resolve,reject)=>{const timer=setTimeout(()=>{child.kill();reject(new Error('Bounded distribution verification timed out.'));},90000);child.once('error',error=>{clearTimeout(timer);reject(error);});child.once('exit',(code,signal)=>{clearTimeout(timer);code===0&&!signal?resolve():reject(new Error('Distribution verification failed.'));});});}
  finally{process.removeListener('SIGINT',stop);process.removeListener('SIGTERM',stop);}
}
try{
  const archive=path.join(temp,'artex-web3-0.2.0.tar.gz');const addon=path.join(temp,'addon');const config=path.join(temp,'configuration');
  await run(root,['scripts/package-addon.mjs','--out',archive]);
  await run(root,['bin/unpack-addon.mjs','--archive',archive,'--out',addon]);
  await run(addon,['scripts/check-repository.mjs']);
  await run(addon,['bin/artex-web3.mjs','configure','--config','config/offline.example.json','--out',config]);
  await run(addon,['bin/artex-web3.mjs','doctor','--registry',path.join(config,'registry.json')]);
  await run(addon,['scripts/smoke-offline.mjs']);
  console.log('Distribution verification passed: source archive, bounded unpack, static checks, configuration, local doctor and actual offline MCP calls. No ARTEX management mutation or network/model call.');
}finally{
  const current=await lstat(temp);
  if(current.isSymbolicLink()||!current.isDirectory()||current.dev!==identity.dev||current.ino!==identity.ino||await realpath(temp)!==actual)throw new Error('Temporary verification root changed; manual cleanup required.');
  await rm(temp,{recursive:true,force:false});
}
