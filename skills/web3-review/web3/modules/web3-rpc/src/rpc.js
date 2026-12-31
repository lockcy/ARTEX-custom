import dns from 'node:dns/promises';
import https from 'node:https';
import net from 'node:net';
export const LIMIT = 1024 * 1024;
const fail = () => { throw new Error('RPC request failed'); };
export function publicIPv4(ip) {
  if (net.isIP(ip) !== 4) return false;
  const [a,b,c] = ip.split('.').map(Number);
  return !(ip==='168.63.129.16' || ip==='100.100.100.200' || a===0 || a===10 || a===127 || a>=224 || (a===100 && b>=64 && b<=127) || (a===169&&b===254) || (a===172&&b>=16&&b<=31) || (a===192&&(b===168 || b===0 || (b===88&&c===99))) || (a===198&&(b===18 || b===19 || (b===51&&c===100))) || (a===203&&b===0&&c===113));
}
// Admit only IPv6 global unicast, excluding special-purpose allocations within it.
// Parsing uses net.isIP first, so zone IDs, malformed forms and embedded IPv4
// cannot be interpreted differently by the validator and the socket layer.
export function publicIPv6(ip) {
  if (typeof ip !== 'string' || net.isIP(ip) !== 6 || ip.includes('.') || ip.includes('%')) return false;
  const parts = ip.toLowerCase().split('::');
  const left = parts[0] ? parts[0].split(':') : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
  const words = parts.length === 2 ? [...left, ...Array(8-left.length-right.length).fill('0'), ...right] : left;
  if (words.length !== 8) return false;
  const n = words.reduce((v,w) => (v << 16n) | BigInt('0x'+w), 0n);
  const inPrefix = (base,bits) => (n >> BigInt(128-bits)) === (base >> BigInt(128-bits));
  return inPrefix(0x20000000000000000000000000000000n,3)
    && !inPrefix(0x20010000000000000000000000000000n,23) // IETF protocol assignments, including Teredo and ORCHID
    && !inPrefix(0x20010db8000000000000000000000000n,32) // documentation
    && !inPrefix(0x20020000000000000000000000000000n,16) // 6to4
    && !inPrefix(0x3ffe0000000000000000000000000000n,16) // former 6bone
    && !inPrefix(0x3fff0000000000000000000000000000n,20); // documentation
}
export function parseEndpoint(raw) {
  if (typeof raw !== 'string' || raw.length > 4096 || /[\r\n\0]/.test(raw)) fail();
  let u; try { u = new URL(raw); } catch { fail(); }
  if (u.protocol !== 'https:' || u.port || u.username || u.password || u.hash || !u.hostname || net.isIP(u.hostname.replace(/^\[|\]$/g,''))) fail();
  if (!u.hostname.includes('.') || u.hostname.endsWith('.local') || u.hostname.endsWith('.localhost')) fail();
  return u;
}
const addr = /^0x[0-9a-fA-F]{40}$/;
const hash = /^0x[0-9a-fA-F]{64}$/;
const block = /^(?:latest|earliest|pending|safe|finalized|0x(?:0|[1-9a-fA-F][0-9a-fA-F]*))$/;
const schemas = {
  eth_chainId: {description:'Get the chain ID', properties:{}, required:[]},
  eth_getCode: {description:'Get account bytecode', properties:{address:{type:'string'},block:{type:'string'}}, required:['address']},
  eth_getBalance: {description:'Get account balance', properties:{address:{type:'string'},block:{type:'string'}}, required:['address']},
  eth_getTransactionReceipt: {description:'Get a transaction receipt', properties:{hash:{type:'string'}}, required:['hash']},
  eth_getStorageAt: {description:'Get a 32-byte storage slot', properties:{address:{type:'string'},position:{type:'string'},block:{type:'string'}}, required:['address','position']},
  eth_getBlockByNumber: {description:'Get a block with transaction hashes only', properties:{block:{type:'string'}}, required:['block']}
};
export const tools = Object.entries(schemas).map(([name,s])=>({name,description:s.description,inputSchema:{type:'object',properties:s.properties,required:s.required,additionalProperties:false}}));
export function rpcParams(name,args) {
  if (!Object.hasOwn(schemas,name) || !args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid tool arguments');
  const s=schemas[name];
  if (Object.keys(args).some(k=>!Object.hasOwn(s.properties,k)) || s.required.some(k=>!Object.hasOwn(args,k))) throw new Error('Invalid tool arguments');
  if (name==='eth_chainId') return [];
  if (name==='eth_getTransactionReceipt') { if(typeof args.hash!=='string'||!hash.test(args.hash)) throw new Error('Invalid tool arguments'); return [args.hash]; }
  if (args.block!==undefined && (typeof args.block!=='string' || args.block.length>66 || !block.test(args.block))) throw new Error('Invalid tool arguments');
  if (name==='eth_getBlockByNumber') { if (typeof args.block!=='string') throw new Error('Invalid tool arguments'); return [args.block,false]; }
  if(typeof args.address!=='string'||!addr.test(args.address)) throw new Error('Invalid tool arguments');
  if(name==='eth_getStorageAt') { if(typeof args.position!=='string' || args.position.length>66 || !/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/.test(args.position)) throw new Error('Invalid tool arguments'); return [args.address,args.position,args.block ?? 'latest']; }
  return [args.address,args.block ?? 'latest'];
}
export async function resolvePublic(host, lookup=dns.lookup) {
  const records=await lookup(host,{all:true,verbatim:true});
  if (!Array.isArray(records) || !records.length || records.some(r=>!r || (r.family===4 ? !publicIPv4(r.address) : r.family===6 ? !publicIPv6(r.address) : true))) fail();
  return records[0].address;
}
export async function transport(endpoint, method, params, options={}) {
  const u=parseEndpoint(endpoint), timeout=options.timeout ?? 10000;
  const deadline=Date.now()+timeout;
  let timer;
  try {
    const ip=await Promise.race([resolvePublic(u.hostname, options.lookup),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('timeout')),timeout);})]);
    clearTimeout(timer);
    const family=net.isIP(ip);
    const payload=JSON.stringify({jsonrpc:'2.0',id:1,method,params});
    const body=await new Promise((resolve,reject)=>{
      let done=false, req;
      const finish=(err,value)=>{if(done)return;done=true;clearTimeout(timer);if(err){req?.destroy();reject(err);}else resolve(value);};
      timer=setTimeout(()=>finish(new Error('timeout')),Math.max(1,deadline-Date.now()));
      req=(options.request ?? https.request)(u,{method:'POST',agent:false,family,servername:u.hostname,lookup:(_host,_opts,cb)=>cb(null,ip,family),headers:{'content-type':'application/json','content-length':Buffer.byteLength(payload),'accept-encoding':'identity'}},res=>{
        if(res.statusCode!==200 || (res.headers['content-encoding'] && res.headers['content-encoding']!=='identity')) {res.destroy();return finish(new Error('response'));}
        let size=0;const chunks=[];
        res.on('data',chunk=>{size+=chunk.length;if(size>LIMIT){res.destroy();finish(new Error('size'));}else chunks.push(chunk);});
        res.on('aborted',()=>finish(new Error('aborted')));res.on('error',e=>finish(e));res.on('end',()=>finish(null,Buffer.concat(chunks).toString('utf8')));
      });
      req.on('error',e=>finish(e));req.end(payload);
    });
    let data; try {data=JSON.parse(body);} catch {fail();}
    if (!data || Array.isArray(data) || data.jsonrpc!=='2.0' || data.id!==1 || !Object.hasOwn(data,'result') || Object.hasOwn(data,'error')) fail();
    const serialized=JSON.stringify(data.result);
    if (serialized===undefined) fail();
    const secrets=[u.href,...u.pathname.split('/').filter(x=>x.length>=4),...Array.from(u.searchParams.values()).filter(x=>x.length>=4)];
    if (secrets.some(s=>serialized.includes(s) || serialized.includes(encodeURIComponent(s)))) fail();
    if ((method==='eth_chainId'||method==='eth_getBalance') && (typeof data.result!=='string'|| !/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/.test(data.result))) fail();
    if (method==='eth_getCode' && (typeof data.result!=='string'||!/^0x(?:[0-9a-fA-F]{2})*$/.test(data.result))) fail();
    if (method==='eth_getTransactionReceipt' && data.result!==null && (typeof data.result!=='object'||Array.isArray(data.result))) fail();
    if (method==='eth_getStorageAt' && (typeof data.result!=='string' || !hash.test(data.result))) fail();
    if (method==='eth_getBlockByNumber' && data.result!==null) {
      const b=data.result;
      if (typeof b!=='object' || Array.isArray(b) || !(b.number===null || typeof b.number==='string' && b.number.length<=66 && /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/.test(b.number)) || !(b.hash===null || typeof b.hash==='string' && hash.test(b.hash)) || !Array.isArray(b.transactions) || !b.transactions.every(t=>typeof t==='string' && hash.test(t))) fail();
    }
    return data.result;
  } catch { fail(); } finally {clearTimeout(timer);}
}
