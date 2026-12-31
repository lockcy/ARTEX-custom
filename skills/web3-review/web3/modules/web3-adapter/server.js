import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { extract } from './extract.js';

const versions = new Set(['2025-03-26','2025-06-18','2025-11-25']);
const maxBody = 1024 * 1024;
const tool = {name:'extract_candidates', description:'Offline text-only extraction of URL, EVM address and chainId candidates. Never contacts URLs or executes input.', inputSchema:{type:'object',properties:{text:{type:'string',description:'Caller-provided HTML or JavaScript text, at most 500000 UTF-16 code units'}},required:['text'],additionalProperties:false}, annotations:{readOnlyHint:true,openWorldHint:false}};
const isObject = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const err = (id,code,message) => ({jsonrpc:'2.0',id,error:{code,message}});

export function createServer() {
  const sessions = new Map();
  const server = http.createServer(async (req,res) => {
    const end = (status, body, headers={}) => { res.writeHead(status, {'Cache-Control':'no-store', ...headers, ...(body === undefined ? {} : {'Content-Type':'application/json'})}); res.end(body === undefined ? undefined : JSON.stringify(body)); };
    const host = req.headers.host || '';
    if (!/^(?:127\.0\.0\.1|localhost)(?::[0-9]{1,5})?$/i.test(host) || req.headers.origin !== undefined) return end(403);
    if (req.url !== '/mcp') return end(404);
    if (req.method === 'DELETE') {
      const sid = req.headers['mcp-session-id'];
      if (!sid || !sessions.delete(sid)) return end(404);
      return end(204);
    }
    if (req.method === 'GET') return end(405,undefined,{'Allow':'POST, DELETE'});
    if (req.method !== 'POST') return end(405,undefined,{'Allow':'POST, DELETE'});
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return end(415);
    const accept = req.headers.accept || '';
    if (!accept.includes('application/json') || !accept.includes('text/event-stream')) return end(406);
    let size=0, chunks=[];
    for await (const chunk of req) { size+=chunk.length; if (size>maxBody) { req.resume(); return end(413); } chunks.push(chunk); }
    let msg; try { msg=JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return end(400,err(null,-32700,'Parse error')); }
    if (!isObject(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || ('id' in msg && !(typeof msg.id === 'string' || (typeof msg.id === 'number' && Number.isInteger(msg.id)) || msg.id === null))) return end(400,err(null,-32600,'Invalid Request'));
    const notification = !('id' in msg), id=msg.id;
    const reply = (result,headers={}) => notification ? end(202) : end(200,{jsonrpc:'2.0',id,result},headers);
    const fail = (code,message) => notification ? end(202) : end(200,err(id,code,message));
    if (msg.method === 'initialize') {
      if (notification || req.headers['mcp-session-id'] || !isObject(msg.params) || typeof msg.params.protocolVersion !== 'string' || !isObject(msg.params.capabilities) || !isObject(msg.params.clientInfo)) return fail(-32602,'Invalid initialize parameters');
      if (sessions.size >= 1024) return end(503);
      const version=versions.has(msg.params.protocolVersion) ? msg.params.protocolVersion : '2025-11-25';
      const sid=randomUUID(); sessions.set(sid,{version,initialized:false});
      return reply({protocolVersion:version,capabilities:{tools:{listChanged:false}},serverInfo:{name:'offline-web3-adapter',version:'1.0.0'}},{'Mcp-Session-Id':sid});
    }
    const sid=req.headers['mcp-session-id'], session=sessions.get(sid);
    if (!session) return end(404);
    const version=req.headers['mcp-protocol-version'];
    if (version !== undefined && version !== session.version) return end(400);
    if (msg.method === 'notifications/initialized') { if (!notification) return fail(-32600,'Expected notification'); session.initialized=true; return end(202); }
    if (!session.initialized) return fail(-32002,'Session not initialized');
    if (msg.method === 'ping') return reply({});
    if (msg.method === 'tools/list') return reply({tools:[tool]});
    if (msg.method === 'tools/call') {
      if (!isObject(msg.params) || msg.params.name !== tool.name || !isObject(msg.params.arguments) || Object.keys(msg.params.arguments).some(k=>k!=='text') || typeof msg.params.arguments.text !== 'string' || msg.params.arguments.text.length > 500000) return fail(-32602,'Expected extract_candidates with a text string of at most 500000 characters; network operations are unsupported');
      const result=extract(msg.params.arguments.text);
      return reply({content:[{type:'text',text:JSON.stringify(result)}],structuredContent:result,isError:false});
    }
    return fail(-32601,'Method not found');
  });
  return server;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const raw=process.env.PORT ?? '3000';
  if (!/^[0-9]+$/.test(raw) || Number(raw)>65535) throw new Error('PORT must be an integer from 0 to 65535');
  createServer().listen(Number(raw),'127.0.0.1',function(){ console.log('MCP listening on http://127.0.0.1:'+this.address().port+'/mcp'); });
}
