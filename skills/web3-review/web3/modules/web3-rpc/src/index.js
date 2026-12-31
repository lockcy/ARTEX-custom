import {createHandler} from './server.js';
const MAX_LINE=65536;
let handle;try {handle=createHandler({endpoint:process.env.WEB3_RPC_URL});} catch {process.stderr.write('Invalid WEB3_RPC_URL configuration\n');process.exit(1);}
let buffer=Buffer.alloc(0),discard=false,queue=Promise.resolve();
function emit(x){if(x)process.stdout.write(JSON.stringify(x)+'\n');}
process.stdin.on('data',chunk=>{
  for (let start=0;start<chunk.length;) {
    const nl=chunk.indexOf(10,start),end=nl<0?chunk.length:nl;
    if(!discard){if(buffer.length+end-start>MAX_LINE){discard=true;buffer=Buffer.alloc(0);}else buffer=Buffer.concat([buffer,chunk.subarray(start,end)]);}
    if(nl<0)break;
    if(discard){queue=queue.then(()=>emit({jsonrpc:'2.0',id:null,error:{code:-32600,message:'Request too large'}}));discard=false;}
    else {const line=buffer.toString('utf8');queue=queue.then(async()=>{let msg;try{msg=JSON.parse(line);}catch{return emit({jsonrpc:'2.0',id:null,error:{code:-32700,message:'Parse error'}});}emit(await handle(msg));}).catch(()=>emit({jsonrpc:'2.0',id:null,error:{code:-32603,message:'Internal error'}}));buffer=Buffer.alloc(0);}
    start=nl+1;
  }
});
