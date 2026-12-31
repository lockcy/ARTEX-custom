import {simulate} from './simulator.js';
import {serve} from './transport.js';
const VERSION='2025-03-26';
const schema={type:'object',additionalProperties:false,required:['assets','path'],properties:{assets:{type:'array',minItems:1,maxItems:32,items:{type:'object',additionalProperties:false,required:['symbol','collateral','debt','price','liquidationThreshold'],properties:{symbol:{type:'string'},collateral:{type:'string'},debt:{type:'string'},price:{type:'string'},liquidationThreshold:{type:'string'}}}},path:{type:'array',maxItems:128,items:{type:'object',additionalProperties:false,required:['label','prices'],properties:{label:{type:'string'},prices:{type:'object',additionalProperties:{type:'string'}}}}}}};
function handle(msg){
 let response; const send=x=>{response=x};
 if(!msg||typeof msg!=='object'||Array.isArray(msg)||msg.jsonrpc!=='2.0'||typeof msg.method!=='string'||(Object.hasOwn(msg,'id') && !(msg.id===null||typeof msg.id==='string'||(typeof msg.id==='number'&&Number.isInteger(msg.id))))) {send({jsonrpc:'2.0',id:null,error:{code:-32600,message:'Invalid Request'}});return response}
 const hasId=Object.hasOwn(msg,'id');if(!hasId)return;
 const reply=(result)=>send({jsonrpc:'2.0',id:msg.id,result});const error=(code,message)=>send({jsonrpc:'2.0',id:msg.id,error:{code,message}});
 switch(msg.method){
 case 'initialize': {const v=msg.params?.protocolVersion;reply({protocolVersion:['2025-03-26','2024-11-05'].includes(v)?v:VERSION,capabilities:{tools:{}},serverInfo:{name:'web3-risk',version:'1.0.0'}});break}
 case 'ping':reply({});break;
 case 'tools/list':reply({tools:[{name:'simulate',description:'Offline hypothetical lending economics; no market costs or on-chain verification; never executes transactions.',inputSchema:schema}]});break;
 case 'tools/call': if(msg.params?.name!=='simulate'){error(-32602,'Unknown tool');break} try{const result=simulate(msg.params.arguments);reply({content:[{type:'text',text:JSON.stringify(result)}],structuredContent:result})}catch(e){reply({isError:true,content:[{type:'text',text:e.message}]})}break;
 default:error(-32601,'Method not found');
 }
 return response;
}
serve(process.stdin,process.stdout,handle).catch(error=>{console.error('stdio transport failed:',error.message);process.exitCode=1});
