import { once } from 'node:events';
import { compare } from './compare.js';
const MAX_LINE = 262144;
const version = '2025-06-18';
const schema = {type:'object',additionalProperties:false,required:['left','right'],properties:{left:{$ref:'#/$defs/observation'},right:{$ref:'#/$defs/observation'}},$defs:{observation:{type:'object',additionalProperties:false,properties:{chainId:{type:['string','null']},block:{$ref:'#/$defs/block'},code:{$ref:'#/$defs/code'},storage:{$ref:'#/$defs/storage'}}},block:{type:['object','null'],additionalProperties:false,properties:{number:{type:['string','null']},hash:{type:['string','null']}}},code:{type:['object','null'],additionalProperties:false,properties:{address:{type:['string','null']},blockHash:{type:['string','null']},value:{type:['string','null']}}},storage:{type:['object','null'],additionalProperties:false,properties:{address:{type:['string','null']},blockHash:{type:['string','null']},slot:{type:['string','null']},value:{type:['string','null']}}}}};
function dispatch(m) {
  const error=(code,message)=>({jsonrpc:'2.0',id: m && (typeof m.id === 'string' || typeof m.id === 'number' || m.id === null) ? m.id : null,error:{code,message}});
  if (!m || Array.isArray(m) || typeof m !== 'object' || m.jsonrpc !== '2.0' || typeof m.method !== 'string' || (Object.hasOwn(m,'id') && !(typeof m.id === 'string' || (typeof m.id === 'number' && Number.isSafeInteger(m.id)) || m.id === null))) return error(-32600,'Invalid Request');
  if (!Object.hasOwn(m,'id')) return null;
  let result;
  switch(m.method) {
    case 'initialize': result={protocolVersion:['2024-11-05','2025-03-26','2025-06-18'].includes(m.params?.protocolVersion) ? m.params.protocolVersion : version,capabilities:{tools:{}},serverInfo:{name:'web3-rpc-compare',version:'1.0.0'}}; break;
    case 'ping': result={}; break;
    case 'tools/list': result={tools:[{name:'compare_observations',description:'Offline comparison of two caller-supplied observations; no chain authenticity is established.',inputSchema:schema}]}; break;
    case 'tools/call':
      if (!m.params || m.params.name !== 'compare_observations') return error(-32602,'Invalid params');
      try { const value=compare(m.params.arguments); result={content:[{type:'text',text:JSON.stringify(value)}],structuredContent:value}; }
      catch { result={isError:true,content:[{type:'text',text:'Invalid observation input'}]}; }
      break;
    default: return error(-32601,'Method not found');
  }
  return {jsonrpc:'2.0',id:m.id,result};
}
async function send(msg) {
  if (msg && !process.stdout.write(JSON.stringify(msg)+'\n')) await once(process.stdout,'drain');
}
async function main() {
  let pending=Buffer.alloc(0);
  for await (const chunk of process.stdin) {
    let start=0;
    for (let i=0;i<chunk.length;i++) if (chunk[i]===10) {
      if (pending.length+i-start>MAX_LINE) throw Error('input limit');
      let line=Buffer.concat([pending,chunk.subarray(start,i)]); pending=Buffer.alloc(0); start=i+1;
      if (line.length && line[line.length-1]===13) line=line.subarray(0,-1);
      let msg; try { msg=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(line)); } catch { await send({jsonrpc:'2.0',id:null,error:{code:-32700,message:'Parse error'}}); continue; }
      await send(dispatch(msg));
    }
    if (pending.length+chunk.length-start>MAX_LINE) throw Error('input limit');
    pending=Buffer.concat([pending,chunk.subarray(start)]);
  }
  if (pending.length) throw Error('incomplete input');
}
process.stdout.on('error',()=>process.exit(1));
main().catch(()=>{process.exitCode=1;});
