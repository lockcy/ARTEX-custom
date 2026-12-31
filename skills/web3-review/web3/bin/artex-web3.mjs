#!/usr/bin/env node
import {pathToFileURL} from 'node:url';
import {catalog} from '../lib/catalog.mjs';
import {loadConfig} from '../lib/config.mjs';
import {configure} from '../lib/registry.mjs';
import {doctor} from '../lib/doctor.mjs';
import {ConfigError,fail} from '../lib/validation.mjs';
export async function main(argv=process.argv.slice(2),io={stdout:process.stdout,stderr:process.stderr}){
  try{
    const [command,...tokens]=argv;
    if(command==='--help'||command==='help'||!command){io.stdout.write('Usage: node bin/artex-web3.mjs catalog | configure --config FILE --out DIR | doctor --registry FILE [--addon-manifest FILE] [--executor-gid GID]\n');return 0;}
    const accepted=command==='configure'?['--config','--out','--force']:command==='doctor'?['--registry','--addon-manifest','--executor-gid']:command==='catalog'?[]:null;
    if(!accepted)fail('USAGE','Unknown command.');
    const args={};
    for(let i=0;i<tokens.length;i++){const key=tokens[i];if(!accepted.includes(key)||Object.hasOwn(args,key))fail('USAGE','Unknown or duplicate option.');if(key==='--force'){args[key]=true;continue;}if(!tokens[i+1]||tokens[i+1].startsWith('--'))fail('USAGE','Option requires a value.');args[key]=tokens[++i];}
    let result;
    if(command==='catalog')result=catalog();
    else if(command==='configure'){
      if(args['--force'])fail('FORCE_UNSUPPORTED','--force is intentionally unsupported; no files were changed.');
      if(!args['--config']||!args['--out'])fail('USAGE','configure requires --config FILE --out DIR.');
      result=await configure(await loadConfig(args['--config']),args['--out']);
    }else{
      if(!args['--registry'])fail('USAGE','doctor requires --registry FILE.');
            if(args['--executor-gid']&&!/^[1-9][0-9]{0,8}$/.test(args['--executor-gid']))fail('USAGE','executor-gid must be a positive integer.');
      result=await doctor(args['--registry'],{...(args['--addon-manifest']?{addonManifestFile:args['--addon-manifest']}:{}),...(args['--executor-gid']?{sharedExecutorGid:Number(args['--executor-gid'])}:{})});
    }
    io.stdout.write(JSON.stringify(result,null,2)+'\n');return result.ok===false?1:0;
  }catch(error){const safe=error instanceof ConfigError?{code:error.code,message:error.message}:{code:'INTERNAL_ERROR',message:'Operation failed; no environment values were printed.'};io.stderr.write(JSON.stringify({ok:false,error:safe})+'\n');return 1;}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)process.exitCode=await main();
