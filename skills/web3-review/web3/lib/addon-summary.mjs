import path from 'node:path';
import {stat} from 'node:fs/promises';
import {readJson,object} from './validation.mjs';
import {DEFINITIONS} from './module-definitions.mjs';
import {GATEWAY_NAME,REPO_ROOT} from './registry.mjs';

export async function addonSummary({repoRoot=REPO_ROOT,addonManifestFile=path.join(repoRoot,'manifest.json'),statFn=stat,readJsonFn=readJson,nodeVersion=process.versions.node}={}) {
  const checks=[];
  const add=(check,ok,detail)=>checks.push({module:'addon',check,status:ok?'pass':'fail',detail});
  const within=relative=>typeof relative==='string'&&relative.length>0&&relative.length<=512&&!relative.includes('\\')&&!relative.includes('\0')&&!path.posix.isAbsolute(relative)&&relative.split('/').every(p=>p&&p!=='.'&&p!=='..')&&!/^[A-Za-z]:/.test(relative);
  let manifest,pkg;
  try{manifest=await readJsonFn(addonManifestFile);add('addon-manifest-json',object(manifest),'Bounded local addon manifest JSON was read.');}catch{add('addon-manifest-json',false,'Addon manifest is missing, unreadable or invalid JSON.');}
  try{pkg=await readJsonFn(path.join(repoRoot,'package.json'));add('package-manifest-json',object(pkg),'Bounded local package metadata JSON was read.');}catch{add('package-manifest-json',false,'Package metadata is missing, unreadable or invalid JSON.');}
  const major=Number(String(nodeVersion).split('.')[0]);
  add('current-node-version',[24,26].includes(major),'Only the running Node version was observed; configured Node binaries were not executed.');
  let entrypointCount=0,skillCount=0;
  if(object(manifest)&&object(pkg)) {
    add('addon-package-identity',manifest.name==='artex-web3'&&pkg.name===manifest.name&&typeof manifest.version==='string'&&/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(manifest.version)&&pkg.version===manifest.version,'Addon and package name/version must agree.');
    add('addon-schema',manifest.schemaVersion===1&&['external-mcp-capability-addon','external-mcp-capability-pack'].includes(manifest.kind),'Recognized addon schema and external capability kind.');
    add('host-integration',manifest.host?.name==='ARTEX'&&manifest.host?.integration==='management-api'&&manifest.host?.nativePluginLoaderRequired===false,'Management API integration is declared; no live host compatibility probe was performed.');
    add('native-runtime-contract',manifest.runtime?.nativeOptionalBackends==='linux'&&manifest.runtime?.virtualizationRequired===false,'Optional native backends require operator-provisioned Linux; no virtualization is requested.');
    add('gateway-resource-name',manifest.resources?.mcpName===GATEWAY_NAME,'Host MCP resource name agrees with generated configuration.');
    const requiredEntrypoints=manifest.kind==='external-mcp-capability-addon'?['configure','gateway','installer','unpack','package']:['configure','gateway','installer'];
    add('declared-entrypoints',object(manifest.entrypoints)&&requiredEntrypoints.every(key=>within(manifest.entrypoints[key])),'All required entrypoints must be contained relative file paths.');
    for(const key of requiredEntrypoints)if(within(manifest.entrypoints?.[key])){
      entrypointCount++;
      try{const st=await statFn(path.join(repoRoot,manifest.entrypoints[key]));add('packaged-entrypoint:'+key,st.isFile(),'Declared entrypoint was inspected as a local regular file.');}catch{add('packaged-entrypoint:'+key,false,'Declared entrypoint is missing or unreadable.');}
    }
    const skills=manifest.resources?.skills;
    const valid=Array.isArray(skills)&&skills.length<=128&&new Set(skills).size===skills.length&&skills.every(s=>typeof s==='string'&&/^[a-z0-9][a-z0-9-]{0,127}$/.test(s));
    add('declared-skills',valid,'Skill resource names must be unique contained directory names.');
    if(valid)for(const skill of skills){
      skillCount++;
      try{const st=await statFn(path.join(repoRoot,'skills',skill,'SKILL.md'));add('packaged-skill:'+skill,st.isFile(),'Declared skill entry was inspected as a local regular file.');}catch{add('packaged-skill:'+skill,false,'Declared skill entry is missing or unreadable.');}
    }
  }
  const compatibilityChecks=checks.filter(c=>!c.check.startsWith('packaged-'));
  const status=checks.some(c=>c.status==='fail')?'fail':'pass';
  return {checks,compatibility:{status:compatibilityChecks.some(c=>c.status==='fail')?'fail':'pass',name:manifest?.name==='artex-web3'?'artex-web3':null,version:typeof manifest?.version==='string'&&/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(manifest.version)?manifest.version:null,host:'ARTEX',integration:'management-api',runningNodeMajor:major,configuredNodeVersion:'unverified',liveHostVerification:'not-performed'},packaging:{status,entrypointCount,skillCount,logicalModuleCount:DEFINITIONS.length,source:'actual-local-files',signatureVerification:'not-performed'}};
}
