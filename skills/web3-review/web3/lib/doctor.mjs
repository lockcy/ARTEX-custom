import path from 'node:path';
import {stat,lstat} from 'node:fs/promises';
import {validateGeneratedRegistry,REPO_ROOT} from './registry.mjs';
import {DEFINITIONS,CHAIN_RPC} from './module-definitions.mjs';
import {addonSummary} from './addon-summary.mjs';
import {inspectLocalDependencies} from './local-dependencies.mjs';
import {readJson} from './validation.mjs';
const nativeIds=['web3_solidity','web3_project_solidity','web3_medusa','web3_foundry'];
export async function doctor(registryFile,{platform=process.platform,statFn=stat,lstatFn=lstat,repoRoot=REPO_ROOT,addonManifestFile=path.join(repoRoot,'manifest.json'),sharedExecutorGid,...options}={}){
  const registry=validateGeneratedRegistry(await readJson(registryFile),{platform,repoRoot,...options});
  const checks=[];
  const add=(module,check,status,detail)=>checks.push({module,check,status,detail});
  async function inspect(module,label,file,kind='file',executable=false,mode){
    try{const st=await statFn(file);let ok=kind==='dir'?st.isDirectory():st.isFile();
      if(executable&&platform!=='win32'&&(st.mode&0o111)===0)ok=false;
      if(mode!==undefined&&platform!=='win32'&&(st.mode&0o777)!==mode)ok=false;
      add(module,label,ok?'pass':'fail',ok?'Required file type and permission bits observed.':'Required file type or permission bits missing.');
      return ok;
    }catch{add(module,label,'fail','Required path is missing or not stat-readable.');return false;}
  }
  if(sharedExecutorGid!==undefined&&(!Number.isSafeInteger(sharedExecutorGid)||sharedExecutorGid<=0))throw new Error('Invalid executor group');
  let sharedRegistry=false;
  if(platform!=='win32'&&sharedExecutorGid!==undefined){
    try{const file=await lstatFn(registryFile);sharedRegistry=file.isFile()&&!file.isSymbolicLink()&&file.uid===0&&file.gid===sharedExecutorGid&&(file.mode&0o777)===0o640;
      for(let parent=path.dirname(path.resolve(registryFile));sharedRegistry;parent=path.dirname(parent)){const st=await lstatFn(parent);if(!st.isDirectory()||st.isSymbolicLink()||st.uid!==0||(st.mode&0o022)!==0)sharedRegistry=false;if(parent===path.dirname(parent))break;}
    }catch{sharedRegistry=false;}
  }
  if(sharedRegistry)add('registry','private-registry','pass','Explicit root-owned 0640 registry and root-owned non-group-writable ancestors observed for the configured read-only executor group; no secret isolation is inferred.');
  else await inspect('registry','private-registry',registryFile,'file',false,0o600);
  await inspect('registry','artifacts-directory',registry.metadata.artifactsDir,'dir',false,0o700);
  for(const entry of registry.modules){
    const id=entry.name,e=entry.env,definition=DEFINITIONS.find(d=>d.id===id);
    await inspect(id,'module-package-manifest',path.join(repoRoot,'modules',entry.metadata.entry.split('/')[1],'package.json'));
    if(definition.metadataEntry){await inspect(id,'harmless-metadata-entry',path.join(repoRoot,definition.metadataEntry));await inspect(id,'stdio-runtime',path.join(repoRoot,'runtime/stdio.mjs'));}
    const companions={web3_solidity:['runner.py'],web3_project_solidity:['validation.mjs','runner.mjs','result.mjs','supervisor.mjs'],web3_foundry:['runner.js'],web3_browser_offline:['supervisor.mjs','worker.cjs']};
    for(const relative of companions[id]??[])await inspect(id,'module-dependency:'+relative,path.join(path.dirname(entry.args[0]),relative));
    await inspect(id,'node-executable',entry.command,'file',true);
    await inspect(id,'backend-entry',entry.args[0]);
    const localDependencies=await inspectLocalDependencies(entry.args[0],{repoRoot,inspect:(label,file)=>inspect(id,label,file)});
    add(id,'literal-module-dependencies',localDependencies.complete?'pass':'fail','Bounded literal local imports were read and stat-checked without loading or executing them; dynamic imports and native runtime resolution remain unverified.');
    await inspect(id,'artifact-directory',path.join(registry.metadata.artifactsDir,id),'dir',false,0o700);
    if(entry.metadata.platform==='linux')add(id,'native-linux-platform',platform==='linux'?'pass':'fail',platform==='linux'?'Platform reports Linux; native kernel/dependency validation remains manual.':'Runtime is Linux-only. No Docker/WSL fallback is attempted.');
    if(nativeIds.includes(id)){
      if(id==='web3_foundry'){for(const key of ['FOUNDRY_FORGE','FOUNDRY_SOLC','FOUNDRY_BWRAP','FOUNDRY_PRLIMIT'])await inspect(id,key,e[key],'file',true);}
      else{
        const root=e.WEB3_ROOT;
        await inspect(id,'toolchain-root',root,'dir');
        const tools=id==='web3_medusa'?['medusa-v1.5.1/medusa','foundry-v1.10.1/forge','solc-0.8.30/solc','slither-0.11.6/bin/python3']:['slither-0.11.6/bin/python','solc-0.8.30/solc'];
        for(const relative of tools)await inspect(id,'toolchain:'+relative,path.join(root,'toolchains',relative),'file',true);
        for(const file of (id==='web3_medusa'?['bwrap','prlimit','taskset','flock']:id==='web3_project_solidity'?['bwrap','prlimit']:['bwrap']))await inspect(id,'system:'+file,'/usr/bin/'+file,'file',true);
      }
      add(id,'sandbox-runtime','manual','Stat does not verify namespace support, library/shebang compatibility, sandbox effectiveness, tool versions or code execution.');
    }
    if(id==='web3_browser_offline'){
      for(const file of ['node','bwrap','prlimit','flock'])await inspect(id,'system:'+file,'/usr/bin/'+file,'file',true);
      const root=e.WEB3_BROWSER_ROOT;
      await inspect(id,'browser-root',root,'dir');await inspect(id,'playwright-package',path.join(root,'node_modules/playwright/package.json'));
      await inspect(id,'browser-distributions',path.join(root,'browsers'),'dir');
      await inspect(id,'shared-lock',path.join(root,'.web3-browser-offline.lock'),'file',false,0o600);
      add(id,'browser-runtime','manual','Nested sandbox, matching browser/shared libraries, root ownership, lock link-count and true offline behavior require native Linux validation.');
    }
    if(id==='web3_browser'){
      await inspect(id,'pinned-mcp-cli',e.WEB3_BROWSER_MCP_CLI);
      await inspect(id,'pinned-mcp-package-manifest',path.join(path.dirname(e.WEB3_BROWSER_MCP_CLI),'package.json'));
      await inspect(id,'browser-executable',e.WEB3_BROWSER_EXECUTABLE_PATH,'file',true);
      await inspect(id,'browser-distributions',e.WEB3_BROWSER_BROWSERS_PATH,'dir');await inspect(id,'browser-work-directory',e.WEB3_BROWSER_WORK_DIR,'dir',false,0o700);
      add(id,'browser-runtime','manual','Stat never reads third-party package contents or launches Node/browser. Wrapper verifies the exact package pin at actual launch. Operator must validate native Linux libraries and Chromium sandbox.');
      add(id,'browser-effects','manual','Stateful/unsafe online tools are enabled; no universal read-only, authorization-scope or all-egress guard is claimed.');
    }
    if(e.WEB3_RPC_URL||Object.hasOwn(CHAIN_RPC,id))add(id,'rpc-endpoint','manual','Explicit HTTPS configuration syntax validated. DNS/public address, TLS, chain identity and network reachability are not checked.');
  }
  const addon=await addonSummary({repoRoot,addonManifestFile,statFn});checks.push(...addon.checks);
  const failures=checks.filter(c=>c.status==='fail').length;
  return {ok:failures===0,kind:'artex-web3-doctor',mode:'stat-only',moduleCount:registry.modules.length,failures,networkRequests:0,spawnedProcesses:0,compatibility:addon.compatibility,packaging:addon.packaging,checks,notice:'Local metadata, literal dependencies, presence and mode bits only; no backend was started, no env value or endpoint printed, no runtime security verification. POSIX mode bits are not Windows ACL proof.'};
}
