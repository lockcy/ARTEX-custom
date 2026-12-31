import {readFileSync} from 'node:fs';
import {pathToFileURL, fileURLToPath} from 'node:url';
import path from 'node:path';
import {DEFINITIONS, RPC_IDS, CHAIN_RPC, CHAIN_RPC_IDS, FOUNDRY_ENV_KEYS, ONLINE_ENV_KEYS} from './module-definitions.mjs';

export const SOURCE_ROOT=fileURLToPath(new URL('../',import.meta.url));
export const MANIFEST_PROVENANCE='Legacy schemas: recorded modules/tool-contracts.json tools/list declarations, never executed during generation. New schemas: harmless exported tools metadata only. Online browser schemas are not vendored or synthesized.';
const read=(root,file)=>JSON.parse(readFileSync(path.join(root,file),'utf8'));
const exactNames=(actual,expected)=>JSON.stringify([...actual].sort())===JSON.stringify([...expected].sort());

// No imports of legacy servers, catalog or registry. This generator never spawns a
// backend and never performs DNS, RPC, toolchain, browser or model operations.
export async function generateToolManifest({root=SOURCE_ROOT}={}) {
  const legacy=read(root,'modules/tool-contracts.json');
  const existing=read(root,'config/tool-manifest.json');
  const imports=new Map(),modules=[];
  for(const def of DEFINITIONS) {
    let tools;
    if(def.id==='web3_browser') {
      const old=existing.modules.find(m=>m.id===def.id);
      if(!old||!exactNames(old.tools.map(t=>t.raw),def.rawTools))throw Error('Recorded browser allowlist drift.');
      tools=old.tools.map(({raw,description,schemaSource})=>({raw,description,schemaSource}));
    } else {
      let descriptors;
      if(def.metadataEntry) {
        if(!imports.has(def.metadataEntry))imports.set(def.metadataEntry,(await import(pathToFileURL(path.join(root,def.metadataEntry)).href)).tools);
        const available=imports.get(def.metadataEntry);
        if(!Array.isArray(available)||new Set(available.map(t=>t.name)).size!==available.length)throw Error('Invalid exported tool metadata.');
        descriptors=def.entryArgs?available.filter(t=>def.rawTools.includes(t.name)):available;
      } else {
        const recorded=legacy.modules.find(m=>'modules/'+m.directory+'/'+m.entry===def.entry);
        if(!recorded)throw Error('Missing recorded legacy tool declaration.');
        descriptors=recorded.tools;
      }
      if(!Array.isArray(descriptors)||!exactNames(descriptors.map(t=>t.name),def.rawTools))throw Error('Tool name drift: '+def.id);
      tools=def.rawTools.map(raw=>{
        const t=descriptors.find(t=>t.name===raw);
        if(typeof t.description!=='string'||t.inputSchema?.type!=='object')throw Error('Invalid tool descriptor.');
        return {raw,description:t.description,inputSchema:t.inputSchema};
      });
    }
    modules.push({id:def.id,entry:def.entry,tools});
  }
  return {version:2,kind:'artex-web3-tool-manifest',provenance:MANIFEST_PROVENANCE,modules};
}

const localPath={type:'string',minLength:1,maxLength:4096,format:'absolute-local-path'};
const endpointSchema=(chain=false)=>({type:'object',additionalProperties:false,required:['endpoint'],properties:{endpoint:{type:'string',minLength:1,maxLength:chain?2048:4096,format:chain?'public-https-chain-rpc-endpoint':'public-https-rpc-endpoint',description:chain?'Operator-selected public DNS HTTPS origin, root path only, no userinfo/query/fragment. Explicit valid port allowed. No DNS or requests during configuration.':'Public DNS HTTPS endpoint, no literal IP, credentials, fragment or nonstandard port. No DNS or requests during configuration.'}}});
const enabled=id=>({properties:{modules:{properties:{[id]:{const:true}},required:[id]}},required:['modules']});
const requiresPath=(id,key)=>({if:enabled(id),then:{required:[key]}});
const requiresEndpoint=(id,group)=>({if:enabled(id),then:{required:[group],properties:{[group]:{required:[id]}}}});
export function generateConfigSchema() {
  return {$schema:'https://json-schema.org/draft/2020-12/schema',$id:'urn:artex-web3:config:v2',title:'ARTEX Web3 strict operator configuration',description:'Generated from fixed module definitions; runtime validation remains authoritative. Version 1 is backwards compatible; version 2 is optional.',type:'object',additionalProperties:false,required:['version'],properties:{
    version:{enum:[1,2]},nodeAbsolute:{...localPath,description:'Absolute Node executable named node or node.exe; omitted uses process.execPath.'},
    modules:{type:'object',additionalProperties:false,properties:Object.fromEntries(DEFINITIONS.map(m=>[m.id,{type:'boolean',default:m.defaultEnabled}]))},
    toolchainRoot:localPath,web3BrowserRoot:localPath,
    rpc:{type:'object',additionalProperties:false,properties:Object.fromEntries(RPC_IDS.map(id=>[id,endpointSchema()]))},
    chainRpc:{type:'object',additionalProperties:false,properties:Object.fromEntries(CHAIN_RPC_IDS.map(id=>[id,endpointSchema(true)]))},
    env:{type:'object',additionalProperties:false,properties:Object.fromEntries(FOUNDRY_ENV_KEYS.map(key=>[key,localPath]))},
    onlineBrowser:{type:'object',additionalProperties:false,required:['mcpCli','executablePath','browsersPath','workDir'],properties:{mcpCli:localPath,executablePath:localPath,browsersPath:localPath,workDir:localPath,proxy:{type:'string',maxLength:4096,format:'credential-free-browser-proxy'}}}
  },allOf:[...RPC_IDS.map(id=>requiresEndpoint(id,'rpc')),...CHAIN_RPC_IDS.map(id=>requiresEndpoint(id,'chainRpc')),...['web3_solidity','web3_project_solidity','web3_medusa'].map(id=>requiresPath(id,'toolchainRoot')),requiresPath('web3_browser_offline','web3BrowserRoot'),requiresPath('web3_browser','onlineBrowser'),{if:enabled('web3_foundry'),then:{anyOf:[{required:['toolchainRoot']},{required:['env'],properties:{env:{required:['FOUNDRY_FORGE','FOUNDRY_SOLC']}}}]}}]};
}
export function generateRegistrySchema() {
  const envKeys=['WEB3_RPC_URL','WEB3_ROOT','WEB3_BROWSER_ROOT',...FOUNDRY_ENV_KEYS,...ONLINE_ENV_KEYS,...Object.values(CHAIN_RPC).map(c=>c.envKey)];
  return {$schema:'https://json-schema.org/draft/2020-12/schema',$id:'urn:artex-web3:registry:v1',title:'Generated ARTEX Web3 registry',description:'Generated shape; runtime validates the fixed per-module executable, arguments, environment and tool contract.',type:'object',additionalProperties:false,required:['version','kind','metadata','modules'],properties:{version:{const:1},kind:{const:'artex-web3-registry'},metadata:{type:'object',additionalProperties:false,required:['artifactsDir','advisoryScope'],properties:{artifactsDir:localPath,advisoryScope:{type:'string'}}},modules:{type:'array',maxItems:DEFINITIONS.length,items:{type:'object',additionalProperties:false,required:['name','command','args','env','tools','metadata'],properties:{name:{enum:DEFINITIONS.map(m=>m.id)},command:localPath,args:{type:'array',minItems:1,maxItems:Math.max(...DEFINITIONS.map(m=>1+(m.entryArgs?.length??0))),prefixItems:[localPath],items:{type:'string',maxLength:4096}},env:{type:'object',propertyNames:{enum:envKeys},additionalProperties:{type:'string',minLength:1,maxLength:4096}},tools:{type:'array',items:{type:'object',additionalProperties:false,required:['name','description'],properties:{name:{type:'string',minLength:1,maxLength:128},description:{type:'string',minLength:1,maxLength:16384}}}},metadata:{type:'object',additionalProperties:false,required:['entry','effect','platform','dependencies','implementedLimits','advisoryScope'],properties:{entry:{type:'string'},effect:{type:'string'},platform:{enum:['node','linux']},dependencies:{type:'array',items:{type:'string'}},implementedLimits:{type:'array',items:{type:'string'}},advisoryScope:{type:'string'}}}}}}}};
}
