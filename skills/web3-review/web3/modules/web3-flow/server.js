'use strict';
const {convert, LIMITS} = require('./flow');
const VERSION = '2024-11-05', TOOL = 'build_web3_flow_graph', MAX_LINE = LIMITS.bytes, MAX_RESPONSE = 2 * LIMITS.bytes + 4096;
const inputSchema = {type:'object',required:['observations'],additionalProperties:false,properties:{observations:{type:'array',maxItems:1000,items:{type:'object',required:['id','kind'],additionalProperties:false,properties:{id:{type:'string'},kind:{enum:['page','api','wallet_transaction','chain','contract']},status:{enum:['observed','static','inferred','unknown']},evidenceRefs:{type:'array',items:{type:'string'}},source:{},data:{}}}},links:{type:'array',maxItems:2000,items:{type:'object',required:['id','type','source','target'],additionalProperties:false,properties:{id:{type:'string'},type:{type:'string'},source:{type:'string'},target:{type:'string'},status:{enum:['observed','static','inferred','unknown']},evidenceRefs:{type:'array',items:{type:'string'}},provenance:{},data:{}}}},evidence:{type:'array',maxItems:2000,items:{type:'object',required:['id','type'],additionalProperties:false,properties:{id:{type:'string'},type:{type:'string'},status:{enum:['observed','static','inferred','unknown']},source:{},data:{}}}}}};
const err=(id,code,message)=>({jsonrpc:'2.0',id,error:{code,message}});
function dispatch(req) {
 if (!req || typeof req !== 'object' || Array.isArray(req) || req.jsonrpc !== '2.0' || typeof req.method !== 'string' || ('id' in req && !(req.id === null || typeof req.id === 'string' || (typeof req.id === 'number' && Number.isFinite(req.id))))) return err(null,-32600,'Invalid Request');
 if (!Object.hasOwn(req,'id')) return null;
 const id=req.id, ok=result=>({jsonrpc:'2.0',id,result});
 if(req.method==='initialize') return req.params && req.params.protocolVersion===VERSION ? ok({protocolVersion:VERSION,capabilities:{tools:{}},serverInfo:{name:'web3-flow',version:'1.0.0'}}) : err(id,-32602,'Unsupported protocol version');
 if(req.method==='ping') return ok({});
 if(req.method==='tools/list') return ok({tools:[{name:TOOL,description:'Convert explicit offline observations and links into an evidence graph; no relationships are inferred.',inputSchema}]});
 if(req.method!=='tools/call') return err(id,-32601,'Method not found');
 if(!req.params || req.params.name!==TOOL) return err(id,-32602,'Unknown tool');
 try {return ok({content:[{type:'text',text:JSON.stringify(convert(req.params.arguments))}]});} catch (_) {return ok({isError:true,content:[{type:'text',text:'Invalid input or forbidden sensitive data'}]});}
}
function start() {
 let buffer=Buffer.alloc(0), discarding=false, blocked=false, ended=false;
 function send(value) { let s=JSON.stringify(value); if(Buffer.byteLength(s)>MAX_RESPONSE) s=JSON.stringify(err(null,-32603,'Response exceeds limit')); if(!process.stdout.write(s+'\n')) {blocked=true;process.stdin.pause();} }
 function consume() {
  while(!blocked) {
   const n=buffer.indexOf(10);
   if(discarding) {if(n<0){buffer=Buffer.alloc(0);break;} buffer=buffer.subarray(n+1);discarding=false;send(err(null,-32700,'Input line exceeds limit'));continue;}
   if(n<0){if(buffer.length>MAX_LINE){buffer=Buffer.alloc(0);discarding=true;}break;}
   const line=buffer.subarray(0,n);buffer=buffer.subarray(n+1);
   if(line.length>MAX_LINE){send(err(null,-32700,'Input line exceeds limit'));continue;}
   let req;try{req=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(line));}catch(_){send(err(null,-32700,'Parse error'));continue;}
   let res;try{res=dispatch(req);}catch(_){res=err(null,-32603,'Internal error');}if(res)send(res);
  }
  if(ended&&!blocked&&(discarding||buffer.length)){buffer=Buffer.alloc(0);discarding=false;send(err(null,-32700,'Incomplete input line'));}
 }
 process.stdin.on('data',chunk=>{buffer=Buffer.concat([buffer,chunk]);consume();});
 process.stdin.on('end',()=>{ended=true;consume();});
 process.stdout.on('drain',()=>{blocked=false;consume();if(!blocked&&!ended)process.stdin.resume();});
 process.stdin.on('error',()=>{process.exitCode=1;});process.stdout.on('error',()=>{process.exitCode=1;process.stdin.destroy();});
}
if(require.main===module)start();
module.exports={dispatch,start};
