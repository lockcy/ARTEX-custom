import { readFrames, parseFrame, JsonLineWriter, MAX_FRAME_BYTES, GatewayError } from '../gateway/src/transport.mjs';
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const idOK = v => typeof v === 'string' || (Number.isSafeInteger(v));
const error = (id,code,message) => ({jsonrpc:'2.0',id,error:{code,message}});
function boundedJSON(value, depth=0, count={n:0}) {
  if (++count.n > 50000 || depth > 28) throw new Error('INPUT_LIMIT');
  if (value===null || typeof value==='boolean') return;
  if (typeof value==='string') {if (Buffer.byteLength(value)>524288) throw new Error('INPUT_LIMIT');return;}
  if (typeof value==='number') {if(!Number.isFinite(value)||(Number.isInteger(value)&&!Number.isSafeInteger(value)))throw new Error('UNSAFE_INTEGER');return;}
  if (Array.isArray(value)) {for(const x of value)boundedJSON(x,depth+1,count);return;}
  if (!object(value)) throw new Error('INVALID_INPUT');
  for(const [k,v] of Object.entries(value)) {if(['__proto__','prototype','constructor'].includes(k))throw new Error('INVALID_INPUT');boundedJSON(v,depth+1,count);}
}
export class ModuleServer {
  constructor({name,version='0.2.0',tools,execute},input=process.stdin,output=process.stdout) {
    if(typeof name!=='string'||!Array.isArray(tools)||!tools.length||typeof execute!=='function')throw new Error('Invalid fixed backend definition');
    if(new Set(tools.map(t=>t.name)).size!==tools.length)throw new Error('Duplicate fixed tool');
    this.name=name;this.version=version;this.tools=tools;this.execute=execute;this.input=input;this.writer=new JsonLineWriter(output);this.abort=new AbortController();this.initialized=false;this.ready=false;
    this.onEnd=()=>this.close();input.once('end',this.onEnd);
  }
  async dispatch(m) {
    if(!object(m)||m.jsonrpc!=='2.0'||typeof m.method!=='string'||(Object.hasOwn(m,'id')&&!idOK(m.id))||(m.params!==undefined&&!object(m.params)))return error(null,-32600,'Invalid request.');
    if(!Object.hasOwn(m,'id')) {if(m.method==='notifications/initialized'&&this.initialized)this.ready=true;return;}
    const p=m.params??{};
    if(m.method==='initialize') {
      if(this.initialized||typeof p.protocolVersion!=='string'||!object(p.capabilities)||!object(p.clientInfo))return error(m.id,-32602,'Invalid initialize.');
      this.initialized=true;return {jsonrpc:'2.0',id:m.id,result:{protocolVersion:'2024-11-05',capabilities:{tools:{listChanged:false}},serverInfo:{name:this.name,version:this.version}}};
    }
    if(m.method==='ping')return {jsonrpc:'2.0',id:m.id,result:{}};
    if(!this.ready)return error(m.id,-32000,'Initialize the session first.');
    if(m.method==='tools/list')return {jsonrpc:'2.0',id:m.id,result:{tools:this.tools}};
    if(m.method!=='tools/call')return error(m.id,-32601,'Method not found.');
    if(Object.keys(p).some(k=>!['name','arguments'].includes(k))||typeof p.name!=='string'||!this.tools.some(t=>t.name===p.name)||!object(p.arguments??{}))return error(m.id,-32602,'Invalid tool call.');
    try {
      boundedJSON(p.arguments??{});
      const signal=AbortSignal.any([this.abort.signal,AbortSignal.timeout(20000)]);
      if(signal.aborted)throw new Error('CANCELLED');
      let listener;
      const cancelled=new Promise((_,reject)=>{listener=()=>{const e=new Error('Cancelled.');e.code='MODULE_CANCELLED';reject(e);};signal.addEventListener('abort',listener,{once:true});if(signal.aborted)listener();});
      let value;
      try { value=await Promise.race([Promise.resolve().then(()=>this.execute(p.name,p.arguments??{},{signal})),cancelled]); }
      finally { signal.removeEventListener('abort',listener); }
      boundedJSON(value);
      const text=JSON.stringify(value);
      if(Buffer.byteLength(text)>850000)throw new Error('OUTPUT_LIMIT');
      const response={jsonrpc:'2.0',id:m.id,result:{content:[{type:'text',text}],isError:false}};
      if(Buffer.byteLength(JSON.stringify(response))>MAX_FRAME_BYTES){const e=new Error('Output envelope limit.');e.code='OUTPUT_LIMIT';throw e;}
      return response;
    } catch(e) {
      const code=typeof e?.code==='string'&&/^[A-Z_0-9]{1,48}$/.test(e.code)?e.code:'MODULE_REQUEST_REJECTED';
      return {jsonrpc:'2.0',id:m.id,result:{isError:true,content:[{type:'text',text:JSON.stringify({code,message:'The bounded module request failed or was rejected. No input, endpoint or internal error details were logged.'})}]}};
    }
  }
  async run() {
    try {for await(const frame of readFrames(this.input,this.abort.signal)) {
      let m;try{m=parseFrame(frame);}catch{await this.writer.send(error(null,-32700,'Parse error.'));continue;}
      const response=await this.dispatch(m);
      if(response&&!this.abort.signal.aborted){
        try{await this.writer.send(response);}
        catch(e){if(e instanceof GatewayError&&e.code==='FRAME_TOO_LARGE')await this.writer.send(error(response.id,-32603,'Response exceeds frame limit.'));else throw e;}
      }
    }} finally {this.close();}
  }
  close() {if(this.abort.signal.aborted)return;this.abort.abort();this.input.removeListener('end',this.onEnd);this.input.destroy();this.writer.close();}
}
export async function serve(definition) {
  const server=new ModuleServer(definition);
  const stop=()=>server.close();
  process.once('SIGTERM',stop);process.once('SIGINT',stop);
  try {await server.run();} catch {process.stderr.write('artex-web3-module: PROTOCOL_OR_IO_ERROR\n');process.exitCode=1;}
  finally {server.close();process.removeListener('SIGTERM',stop);process.removeListener('SIGINT',stop);}
}
