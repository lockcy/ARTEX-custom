import { extract } from './extract.js';
const tool={name:'extract_candidates',description:'Extract URL, EVM address and chain ID candidates from supplied text only; never fetch or execute content.',inputSchema:{type:'object',properties:{text:{type:'string',description:'Input text, at most 500000 characters'}},required:['text'],additionalProperties:false}};
const obj=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const send=x=>process.stdout.write(JSON.stringify(x)+'\n');
function handleLine(line){let m;try{if(Buffer.byteLength(line)>1048576)throw Error('too large');m=JSON.parse(line)}catch{send({jsonrpc:'2.0',id:null,error:{code:-32700,message:'Parse error'}});return}
if(!obj(m)||m.jsonrpc!=='2.0'||typeof m.method!=='string'){send({jsonrpc:'2.0',id:m?.id??null,error:{code:-32600,message:'Invalid request'}});return}if(!Object.hasOwn(m,'id'))return;
let result,error;if(m.method==='initialize')result={protocolVersion:'2024-11-05',capabilities:{tools:{listChanged:false}},serverInfo:{name:'web3-offline',version:'1.0.0'}};else if(m.method==='ping')result={};else if(m.method==='tools/list')result={tools:[tool]};else if(m.method==='tools/call'){const p=m.params;if(!obj(p)||p.name!==tool.name||!obj(p.arguments)||Object.keys(p.arguments).some(k=>k!=='text')||typeof p.arguments.text!=='string'||p.arguments.text.length>500000)error={code:-32602,message:'Expected bounded text input'};else result={content:[{type:'text',text:JSON.stringify(extract(p.arguments.text))}],isError:false}}else error={code:-32601,message:'Method not found'};send({jsonrpc:'2.0',id:m.id,...(error?{error}:{result})})}

// Bound the raw input before decoding or parsing, including unterminated lines.
const maxLineBytes = 1048576;
const lineBuffer = Buffer.allocUnsafe(maxLineBytes);
let lineLength = 0, discarding = false, afterCR = false;
function finishLine() {
  if (discarding) send({jsonrpc:'2.0',id:null,error:{code:-32700,message:'Parse error'}});
  else handleLine(lineBuffer.toString('utf8', 0, lineLength));
  lineLength = 0;
  discarding = false;
}
process.stdin.on('data', chunk => {
  let start = 0;
  if (afterCR && chunk.length) {
    if (chunk[0] === 10) start = 1;
    afterCR = false;
  }
  while (start < chunk.length) {
    let end = start;
    while (end < chunk.length && chunk[end] !== 10 && chunk[end] !== 13) end++;
    const length = end - start;
    if (!discarding) {
      if (lineLength + length > maxLineBytes) discarding = true;
      else { chunk.copy(lineBuffer, lineLength, start, end); lineLength += length; }
    }
    if (end === chunk.length) break;
    finishLine();
    if (chunk[end] === 13) {
      afterCR = true;
      if (end + 1 < chunk.length) {
        afterCR = false;
        if (chunk[end + 1] === 10) end++;
      }
    }
    start = end + 1;
  }
});
process.stdin.on('end', () => {
  if (discarding || lineLength) finishLine();
});
