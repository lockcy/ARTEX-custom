#!/usr/bin/env node
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {spawn} from 'node:child_process';
import {mkdir,mkdtemp,chmod,lstat,stat,realpath,readFile,rm} from 'node:fs/promises';
import {readJson,ConfigError,fail} from '../../lib/validation.mjs';
import {validateOnlineBrowser} from '../../lib/config.mjs';
export const PIN=Object.freeze({name:'@playwright/mcp',version:'0.0.83'});
export const FIXED_FLAGS=Object.freeze(['--headless','--sandbox','--isolated','--block-service-workers','--no-webmcp','--idle-timeout','60000','--timeout-navigation','20000','--timeout-action','10000','--image-responses','omit','--output-max-size','52428800']);
export function browserConfigFromEnv(env){
  return validateOnlineBrowser({mcpCli:env.WEB3_BROWSER_MCP_CLI,executablePath:env.WEB3_BROWSER_EXECUTABLE_PATH,browsersPath:env.WEB3_BROWSER_BROWSERS_PATH,workDir:env.WEB3_BROWSER_WORK_DIR,...(env.WEB3_BROWSER_PROXY?{proxy:env.WEB3_BROWSER_PROXY}:{})});
}
export function launchPlan(config,sessionDir,node=process.execPath){
  const home=path.join(sessionDir,'home'),tmp=path.join(sessionDir,'tmp'),output=path.join(sessionDir,'artifacts');
  const env={HOME:home,TMPDIR:tmp,LANG:'C.UTF-8',PLAYWRIGHT_BROWSERS_PATH:config.browsersPath,PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD:'1'};
  if(config.proxy)Object.assign(env,{HTTP_PROXY:config.proxy,HTTPS_PROXY:config.proxy,http_proxy:config.proxy,https_proxy:config.proxy,NO_PROXY:'localhost,127.0.0.1,::1'});
  return {command:node,args:['--max-old-space-size=256',config.mcpCli,...FIXED_FLAGS,'--executable-path',config.executablePath,...(config.proxy?['--proxy-server',config.proxy]:[]),'--output-dir',output],options:{cwd:sessionDir,env,shell:false,detached:false,stdio:['pipe','pipe','ignore'],windowsHide:true},directories:[home,tmp,output]};
}
async function filePath(file,executable=false){const st=await stat(file);if(!st.isFile()||(executable&&(st.mode&0o111)===0))fail('BROWSER_DEPENDENCY','Required browser dependency is missing or not executable.');}
export async function preflight(config,{platform=process.platform,uid=process.getuid?.(),releaseReader=()=>readFile('/proc/sys/kernel/osrelease','utf8')}={}){
  if(platform!=='linux')fail('LINUX_REQUIRED','Online browser runtime requires native Linux; no Docker or WSL fallback is supported.');
  if(uid===0)fail('UNPRIVILEGED_REQUIRED','Run the sandboxed browser under a dedicated non-root user.');
  let release;try{release=await releaseReader();}catch{fail('LINUX_REQUIRED','Cannot establish native Linux kernel prerequisite.');}
  if(/microsoft|wsl/i.test(release))fail('LINUX_REQUIRED','WSL is not a supported browser runtime.');
  await filePath(config.mcpCli);await filePath(config.executablePath,true);
  if(await realpath(config.mcpCli)!==path.resolve(config.mcpCli))fail('BROWSER_DEPENDENCY','The configured pinned CLI path must be canonical.');
  const pinned=await readJson(path.join(path.dirname(config.mcpCli),'package.json'),65536);
  if(pinned.name!==PIN.name||pinned.version!==PIN.version)fail('BROWSER_PIN','Expected exactly @playwright/mcp 0.0.83.');
  const work=await lstat(config.workDir),browsers=await stat(config.browsersPath);
  if(!work.isDirectory()||work.isSymbolicLink()||(work.mode&0o777)!==0o700||!browsers.isDirectory())fail('BROWSER_DEPENDENCY','Browser workDir must be an existing private real directory and browsersPath must exist.');
  // Presence is not proof of working Chromium sandbox/shared libraries. An
  // operator must validate these prerequisites on this native Linux host.
}
// Keep the child in the caller-owned process group so gateway group termination
// can reach it even if this wrapper is killed. Only a live owned direct child is
// signalled here; escaped descendants require an independent service manager.
export async function launchOnline(config,{spawnFn=spawn,input=process.stdin,output=process.stdout,host=process,signalChild=(child,signal)=>child.kill(signal),skipPreflight=false}={}){
  if(!skipPreflight)await preflight(config);
  const session=await mkdtemp(path.join(config.workDir,'session-'));await chmod(session,0o700);
  const plan=launchPlan(config,session);for(const dir of plan.directories){await mkdir(dir,{mode:0o700});await chmod(dir,0o700);}
  let child;try{child=spawnFn(plan.command,plan.args,plan.options);}catch{await rm(session,{recursive:true,force:true});fail('BROWSER_LAUNCH','Pinned browser backend could not start.');}
  return new Promise(resolve=>{
    let closed=false,exited=false,spawnError=false,stopSignal=null,killTimer=null;
    const kill=signal=>{if(!closed&&!exited&&child.pid&&child.exitCode==null&&child.signalCode==null)try{signalChild(child,signal);}catch{}};
    child.once('exit',()=>{exited=true;if(killTimer)clearTimeout(killTimer);});
    const stop=signal=>{if(closed)return;stopSignal=signal??'SIGTERM';kill('SIGTERM');if(!killTimer){killTimer=setTimeout(()=>kill('SIGKILL'),3000);killTimer.unref?.();}};
    const sigint=()=>stop('SIGINT'),sigterm=()=>stop('SIGTERM'),sighup=()=>stop('SIGHUP'),exit=()=>kill('SIGKILL');
    host.on('SIGINT',sigint);host.on('SIGTERM',sigterm);host.on('SIGHUP',sighup);host.on('exit',exit);
    const inputEnd=()=>{child.stdin?.end();stop('SIGTERM');},outputError=()=>stop('SIGTERM');
    input.on('end',inputEnd);input.on('error',outputError);output.on('error',outputError);output.on('close',outputError);
    child.stdin?.on('error',()=>{});child.stdout?.on('error',outputError);
    input.pipe(child.stdin);child.stdout.pipe(output,{end:false});
    child.on('error',()=>{spawnError=true;stop('SIGTERM');});
    child.on('close',async(code,signal)=>{
      closed=true;if(killTimer)clearTimeout(killTimer);
      input.unpipe(child.stdin);child.stdout?.unpipe(output);
      input.removeListener('end',inputEnd);input.removeListener('error',outputError);output.removeListener('error',outputError);output.removeListener('close',outputError);
      host.removeListener('SIGINT',sigint);host.removeListener('SIGTERM',sigterm);host.removeListener('SIGHUP',sighup);host.removeListener('exit',exit);
      // Do not retain page content, uploaded files, profiles or browser artifacts.
      let cleanup=true;try{await rm(session,{recursive:true,force:true});}catch{cleanup=false;}
      resolve({code:spawnError||!cleanup?1:Number.isInteger(code)?code:stopSignal==='SIGINT'?130:143,signal:signal??stopSignal,cleanup});
    });
  });
}
export async function main(argv=process.argv.slice(2)){
  try{if(argv.length)fail('BROWSER_ARGS','The wrapper accepts no command-line overrides.');const result=await launchOnline(browserConfigFromEnv(process.env));return result.code;}
  catch(error){process.stderr.write(JSON.stringify({ok:false,error:{code:error instanceof ConfigError?error.code:'BROWSER_LAUNCH',message:error instanceof ConfigError?error.message:'Browser launch failed; dependency paths and environment values were not printed.'}})+'\n');return 1;}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)process.exitCode=await main();
