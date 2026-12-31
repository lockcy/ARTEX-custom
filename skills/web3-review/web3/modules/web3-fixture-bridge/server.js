'use strict';
const {build}=require('./bridge');
const {schema:payload}=require('./fixture');
const {TextDecoder}=require('node:util');
const MAX_LINE=1024*1024;
const schema={...payload,required:['format','trust',...payload.required,'canonicalPayloadSha256'],properties:{format:{const:'web3-state-fixture/v1'},trust:{const:'caller-supplied-unverified'},...payload.properties,canonicalPayloadSha256:{type:'string',pattern:'^[0-9a-f]{64}$'}}};
const tool={name:'fixture_to_forge_test',description:'Generate synthetic partial snapshot test material without network or execution; no claim of chain authenticity or fork.',inputSchema:schema};
let initialized=false;
function error(id,code,message){return {jsonrpc:'2.0',id,error:{code,message}}}
function handle(m){
 if(!m||typeof m!=='object'||Array.isArray(m)||m.jsonrpc!=='2.0'||typeof m.method!=='string'||(Object.hasOwn(m,'id')&&!(m.id===null||typeof m.id==='string'||Number.isSafeInteger(m.id)))) return error(null,-32600,'Invalid Request');
 if(!Object.hasOwn(m,'id')) return null;
 const reply=result=>({jsonrpc:'2.0',id:m.id,result});
 if(m.method==='initialize'){const requested=m.params?.protocolVersion;const protocolVersion=['2024-11-05','2025-03-26','2025-06-18'].includes(requested)?requested:'2025-06-18';initialized=true;return reply({protocolVersion,capabilities:{tools:{}},serverInfo:{name:'web3-fixture-bridge',version:'1.0.0'}})}
 if(!initialized)return error(m.id,-32002,'Server not initialized');
 if(m.method==='ping')return reply({});
 if(m.method==='tools/list')return reply({tools:[tool]});
 if(m.method==='tools/call'){if(m.params?.name!==tool.name)return error(m.id,-32602,'Unknown tool');try{const result=build(m.params.arguments);return reply({content:[{type:'text',text:JSON.stringify(result)}],structuredContent:result,isError:false})}catch(e){return reply({content:[{type:'text',text:'Invalid fixture: '+e.message}],isError:true})}}
 return error(m.id,-32601,'Method not found');
}
async function serve(input, output) {
  const { once } = require('node:events');
  const buffer = Buffer.allocUnsafe(MAX_LINE);
  let size=0, dropping=false;
  async function emit(value) {
    if (value !== null && !output.write(JSON.stringify(value)+'\n')) await once(output, 'drain');
  }
  async function line() {
    let text;
    try { text=new TextDecoder('utf-8',{fatal:true}).decode(buffer.subarray(0,size)); }
    catch { await emit(error(null,-32700,'Invalid UTF-8')); return; }
    let m;
    try { m=JSON.parse(text); } catch { await emit(error(null,-32700,'Parse error')); return; }
    await emit(handle(m));
  }
  // The async iterator does not read another chunk while output is backpressured.
  for await (const chunk of input) {
    let start=0;
    while (start < chunk.length) {
      const end=chunk.indexOf(10,start);
      const stop=end===-1 ? chunk.length : end;
      const length=stop-start;
      if (!dropping) {
        if (size+length > MAX_LINE) { dropping=true; size=0; }
        else { chunk.copy(buffer,size,start,stop); size+=length; }
      }
      if (end!==-1) {
        if (dropping) await emit(error(null,-32600,'Request exceeds byte limit'));
        else await line();
        size=0; dropping=false; start=end+1;
      } else start=chunk.length;
    }
  }
  if (dropping) await emit(error(null,-32600,'Request exceeds byte limit'));
  else if (size) await emit(error(null,-32700,'Unterminated request'));
}
if(require.main===module)serve(process.stdin,process.stdout).catch(()=>{process.exitCode=1});
module.exports={handle,serve};
