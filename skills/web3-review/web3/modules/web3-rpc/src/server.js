import {tools,rpcParams,transport,parseEndpoint} from './rpc.js';
export function createHandler({endpoint,send=transport}) {
  parseEndpoint(endpoint);
  return async function handle(msg) {
    if (!msg || typeof msg!=='object' || Array.isArray(msg) || msg.jsonrpc!=='2.0' || typeof msg.method!=='string') return {jsonrpc:'2.0',id:null,error:{code:-32600,message:'Invalid Request'}};
    const hasId=Object.hasOwn(msg,'id');
    if (hasId && !(typeof msg.id==='string' && msg.id.length<=128 || typeof msg.id==='number' && Number.isSafeInteger(msg.id) || msg.id===null)) return {jsonrpc:'2.0',id:null,error:{code:-32600,message:'Invalid Request'}};
    if(!hasId) return null;
    const response=(result)=>({jsonrpc:'2.0',id:msg.id,result});
    const error=(code,message)=>({jsonrpc:'2.0',id:msg.id,error:{code,message}});
    if(msg.method==='initialize') return response({protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'web3-rpc',version:'0.1.0'}});
    if(msg.method==='ping') return response({});
    if(msg.method==='tools/list') return response({tools});
    if(msg.method!=='tools/call') return error(-32601,'Method not found');
    const p=msg.params;
    if(!p || typeof p!=='object' || Array.isArray(p) || Object.keys(p).some(k=>!['name','arguments'].includes(k)) || typeof p.name!=='string') return error(-32602,'Invalid params');
    let params;try {params=rpcParams(p.name,p.arguments ?? {});} catch {return error(-32602,'Invalid tool arguments');}
    try {const result=await send(endpoint,p.name,params);return response({content:[{type:'text',text:JSON.stringify(result)}]});} catch {return response({content:[{type:'text',text:'RPC request failed'}],isError:true});}
  };
}
