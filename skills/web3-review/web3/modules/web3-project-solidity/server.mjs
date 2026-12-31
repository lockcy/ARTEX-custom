import { validate, LIMITS } from './validation.mjs';
import { runAnalysis } from './runner.mjs';
import { analysisSucceeded } from './result.mjs';

const tool = {name:'analyze_solidity', description:'Analyze a supplied Solidity source mapping with a fixed Slither toolchain.', inputSchema:{type:'object',additionalProperties:false,required:['files','main'],properties:{main:{type:'string'},files:{type:'object',additionalProperties:{type:'string'}}}}};
let initialized=false;
function respond(id, value, error=false) { return new Promise((resolve,reject)=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,...(error?{error:value}:{result:value})})+'\n', error=>error ? reject(error) : resolve())); }
function fault(id,code,message) { return respond(id,{code,message},true); }
async function handle(req) {
  if (!req || typeof req !== 'object' || Array.isArray(req) || req.jsonrpc !== '2.0' || typeof req.method !== 'string' || (req.id !== undefined && req.id !== null && typeof req.id !== 'string' && !(typeof req.id === 'number' && Number.isFinite(req.id)))) { return fault(null,-32600,'Invalid Request'); }
  const hasId=Object.hasOwn(req,'id');
  if (!hasId) return;
  if (req.method === 'initialize') {
    if (req.params?.protocolVersion !== '2024-11-05') { return fault(req.id,-32602,'Unsupported protocol version'); }
    initialized=true; return respond(req.id,{protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'web3-project-solidity',version:'1.0.0'}});
  }
  if (!initialized) { return fault(req.id,-32002,'Server not initialized'); }
  if (req.method === 'ping') { return respond(req.id,{}); }
  if (req.method === 'tools/list') { return respond(req.id,{tools:[tool]}); }
  if (req.method !== 'tools/call') { return fault(req.id,-32601,'Method not found'); }
  if (req.params?.name !== tool.name) { return fault(req.id,-32602,'Unknown tool'); }
  let input;
  try { input=validate(req.params.arguments); } catch(e) { return respond(req.id,{isError:true,content:[{type:'text',text:'Invalid input: '+e.message}]}); }
  try { const result=await runAnalysis(input); return await respond(req.id,{isError:!analysisSucceeded(result),content:[{type:'text',text:JSON.stringify(result)}]}); }
  catch(e) { return respond(req.id,{isError:true,content:[{type:'text',text:'Analysis failed: '+e.message}]}); }
}
async function serve() {
  let parts=[], size=0, dropping=false;
  for await (const chunk of process.stdin) {
    let offset=0;
    while (offset<chunk.length) {
      const nl=chunk.indexOf(10,offset), end=nl<0?chunk.length:nl;
      if (!dropping) {
        size += end-offset;
        if (size > LIMITS.lineBytes) { parts=[]; dropping=true; }
        else if (end>offset) parts.push(chunk.subarray(offset,end));
      }
      if (nl<0) break;
      if (dropping) await fault(null,-32700,'Message too large');
      else {
        let req;
        try { req=JSON.parse(Buffer.concat(parts,size).toString('utf8')); }
        catch { await fault(null,-32700,'Parse error'); }
        if (req !== undefined) await handle(req);
      }
      parts=[]; size=0; dropping=false; offset=nl+1;
    }
  }
}
serve().catch(()=>{ process.exitCode=1; process.stdin.destroy(); });
