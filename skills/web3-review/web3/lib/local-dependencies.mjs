import path from 'node:path';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {open,constants} from 'node:fs/promises';

async function sourceText(file){
  let handle;
  try{
    handle=await open(file,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
    const st=await handle.stat(),limit=1024*1024;
    if(!st.isFile()||st.size>limit)throw Error('SOURCE_LIMIT');
    const bytes=Buffer.alloc(limit+1);let count=0;
    while(count<bytes.length){const read=await handle.read(bytes,count,bytes.length-count,null);if(!read.bytesRead)break;count+=read.bytesRead;}
    if(count>limit)throw Error('SOURCE_LIMIT');
    return new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,count));
  }finally{await handle?.close();}
}
// Literal local import/require declarations are inspected as bytes, never loaded.
// Computed imports, native library loading and conditional runtime resolution
// remain outside this bounded packaging check.
export async function inspectLocalDependencies(entry,{repoRoot,inspect,readTextFn=sourceText}={}){
  const root=path.resolve(repoRoot),queue=[entry],seen=new Set();let complete=true;
  while(queue.length){
    if(seen.size>=128){complete=false;break;}
    const file=path.resolve(queue.shift());if(seen.has(file))continue;seen.add(file);
    const rel=path.relative(root,file);
    if(rel.startsWith('..'+path.sep)||path.isAbsolute(rel)){complete=false;continue;}
    let text;try{text=await readTextFn(file);}catch{complete=false;continue;}
    const patterns=[/\b(?:import|export)\s+(?:[^'";]*?\s+from\s*)?['"](\.[^'"\r\n]*)['"]/g,/\b(?:require|import)\s*\(\s*['"](\.[^'"\r\n]*)['"]\s*\)/g];
    for(const regex of patterns)for(const match of text.matchAll(regex)){
      let target=path.resolve(path.dirname(file),match[1]);
      // require.resolve observes Node's local filename resolution without loading
      // the target (including legacy extensionless .js declarations).
      if(match[0].startsWith('require'))try{target=createRequire(pathToFileURL(file)).resolve(match[1]);}catch{}
      const relative=path.relative(root,target);
      if(relative.startsWith('..'+path.sep)||path.isAbsolute(relative)){complete=false;continue;}
      const ok=await inspect('module-dependency:'+relative.split(path.sep).join('/'),target);
      if(!ok){complete=false;continue;}
      if(/\.(?:[cm]?js)$/.test(target)&&!seen.has(target))queue.push(target);
    }
  }
  return {complete,inspectedSources:seen.size};
}
