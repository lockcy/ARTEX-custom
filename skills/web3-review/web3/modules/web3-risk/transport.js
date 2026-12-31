import {once} from 'node:events';

// Process at most one line and one output at a time. Awaiting drain stops reading.
export async function serve(input, output, handle, {maxBytes=262144,maxFragments=1024}={}) {
 let parts=[], bytes=0, fragments=0, dropping=false;
 const reset=()=>{parts=[];bytes=0;fragments=0;dropping=false};
 async function deliver(result){if(result!==undefined&&!output.write(JSON.stringify(result)+'\n')) await once(output,'drain')}
 for await (const chunk of input) {
  const data=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);
  let start=0;
  for(let i=0;i<=data.length;i++) {
   if(i<data.length && data[i]!==10)continue;
   const part=data.subarray(start,i);
   if(part.length&&!dropping){
    bytes+=part.length; fragments++;
    if(bytes>maxBytes||fragments>maxFragments){parts=[];dropping=true}
    else parts.push(part);
   }
   if(i<data.length){
    if(dropping) await deliver({jsonrpc:'2.0',id:null,error:{code:-32600,message:'Request exceeds byte or fragment limit'}});
    else if(bytes){let msg;try{msg=JSON.parse(Buffer.concat(parts,bytes).toString('utf8'))}catch{await deliver({jsonrpc:'2.0',id:null,error:{code:-32700,message:'Parse error'}});reset();start=i+1;continue} await deliver(handle(msg))}
    reset();
   }
   start=i+1;
  }
 }
}
