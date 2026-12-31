import path from 'node:path';
import {DEFINITIONS, RPC_IDS, CHAIN_RPC_IDS, FOUNDRY_ENV_KEYS} from './module-definitions.mjs';
import {absolute, endpoint, chainEndpoint, fail, keys, nodeAbsolute, proxyUrl, readJson} from './validation.mjs';
export const MODULE_IDS=Object.freeze(DEFINITIONS.map(m=>m.id));
export function validateOnlineBrowser(value,platform=process.platform) {
  keys(value,['mcpCli','executablePath','browsersPath','proxy','workDir'],'onlineBrowser');
  const result={};
  for(const key of ['mcpCli','executablePath','browsersPath','workDir'])result[key]=absolute(value[key],'onlineBrowser.'+key,platform);
  if(!result.mcpCli.endsWith(platform==='win32'?'cli.js':'/cli.js'))fail('INVALID_CONFIG','onlineBrowser.mcpCli must point to the pinned package cli.js.');
  if(Object.hasOwn(value,'proxy'))result.proxy=proxyUrl(value.proxy);
  return result;
}
export function validateConfig(value,{platform=process.platform,execPath=process.execPath}={}) {
  keys(value,['version','nodeAbsolute','modules','toolchainRoot','web3BrowserRoot','rpc','chainRpc','env','onlineBrowser'],'config');
  if(![1,2].includes(value.version))fail('INVALID_CONFIG','config.version must be 1 or 2.');
  const result={version:value.version,nodeAbsolute:nodeAbsolute(value.nodeAbsolute??execPath,platform),modules:Object.fromEntries(DEFINITIONS.map(m=>[m.id,m.defaultEnabled])),rpc:{},chainRpc:{},env:{}};
  if(Object.hasOwn(value,'modules')) {
    keys(value.modules,MODULE_IDS,'modules');
    for(const [id,enabled] of Object.entries(value.modules)){if(typeof enabled!=='boolean')fail('INVALID_CONFIG','Each modules value must be boolean.');result.modules[id]=enabled;}
  }
  for(const key of ['toolchainRoot','web3BrowserRoot'])if(Object.hasOwn(value,key))result[key]=absolute(value[key],key,platform);
  if(Object.hasOwn(value,'env')){keys(value.env,FOUNDRY_ENV_KEYS,'env');for(const [key,v] of Object.entries(value.env))result.env[key]=absolute(v,'env.'+key,platform);}
  if(Object.hasOwn(value,'rpc')) {
    keys(value.rpc,RPC_IDS,'rpc');
    for(const [id,config] of Object.entries(value.rpc)){keys(config,['endpoint'],'rpc module');result.rpc[id]={endpoint:endpoint(config.endpoint)};}
  }
  if(Object.hasOwn(value,'chainRpc')) {
    keys(value.chainRpc,CHAIN_RPC_IDS,'chainRpc');
    for(const [id,config] of Object.entries(value.chainRpc)){keys(config,['endpoint'],'chainRpc module');result.chainRpc[id]={endpoint:chainEndpoint(config.endpoint)};}
  }
  for(const id of CHAIN_RPC_IDS)if(result.modules[id]&&!result.chainRpc[id])fail('INVALID_CONFIG','Enabled chain RPC module requires its own explicit chainRpc endpoint.');
  if(Object.hasOwn(value,'onlineBrowser'))result.onlineBrowser=validateOnlineBrowser(value.onlineBrowser,platform);
  for(const id of RPC_IDS)if(result.modules[id]&&!result.rpc[id])fail('INVALID_CONFIG','Enabled RPC module requires its own explicit rpc endpoint.');
  for(const id of ['web3_solidity','web3_project_solidity','web3_medusa'])if(result.modules[id]&&!result.toolchainRoot)fail('INVALID_CONFIG','Enabled native analyzer requires toolchainRoot.');
  if(result.modules.web3_foundry&&!result.toolchainRoot&&(!result.env.FOUNDRY_FORGE||!result.env.FOUNDRY_SOLC))fail('INVALID_CONFIG','Enabled Foundry requires toolchainRoot or both known binary overrides.');
  if(result.modules.web3_browser_offline&&!result.web3BrowserRoot)fail('INVALID_CONFIG','Enabled offline browser requires web3BrowserRoot.');
  if(result.modules.web3_browser&&!result.onlineBrowser)fail('INVALID_CONFIG','Enabled online browser requires explicit onlineBrowser configuration.');
  return result;
}
export async function loadConfig(file,options){return validateConfig(await readJson(file),options);}
export function foundryEnvironment(config) {
  const defaults={FOUNDRY_BWRAP:'/usr/bin/bwrap',FOUNDRY_PRLIMIT:'/usr/bin/prlimit'};
  if(config.toolchainRoot){defaults.FOUNDRY_FORGE=path.join(config.toolchainRoot,'toolchains','foundry-v1.10.1','forge');defaults.FOUNDRY_SOLC=path.join(config.toolchainRoot,'toolchains','solc-0.8.30','solc');}
  return {...defaults,...config.env};
}
