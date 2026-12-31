import { createHash } from 'node:crypto';
import net from 'node:net';
const fail=()=>{const e=new Error('Invalid supplied configuration.');e.code='INVALID_NODE_OBSERVATION';throw e;};
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&[Object.prototype,null].includes(Object.getPrototypeOf(v));
const exact=(v,allowed)=>{if(!object(v)||Object.keys(v).some(k=>!allowed.includes(k)))fail();};
const text=(v,n=160)=>{if(typeof v!=='string'||!v||v.length>n||/[\x00-\x1f]/.test(v))fail();return v;};
const int=v=>{if(!Number.isSafeInteger(v)||v<0||v>2147483647)fail();return v;};
const arr=(v,n)=>{if(!Array.isArray(v)||v.length>n)fail();return v;};
const families=['ethereum','solana','tron','cosmos','cometbft','bitcoin','generic'];
function endpoint(raw) {
  exact(raw,['transport','bind','port','exposure','namespaces','methods','authentication','tls','cors','limits']);
  if(!['http','https','ws','wss','grpc','p2p','ipc'].includes(raw.transport))fail();
  const out={transport:raw.transport,bind:text(raw.bind),port:int(raw.port)};
  if(out.port>65535)fail();
  out.exposure=raw.exposure??'unknown';if(!['loopback','private','public','unknown'].includes(out.exposure))fail();
  for(const k of ['namespaces','methods'])out[k]=arr(raw[k]??[],100).map(x=>text(x,80));
  out.authentication=raw.authentication??'unknown';if(!['none','token','mtls','local','unknown'].includes(out.authentication))fail();
  out.tls=raw.tls??'unknown';if(![true,false,'unknown'].includes(out.tls))fail();
  out.cors=arr(raw.cors??[],20).map(x=>text(x,200));
  out.limits={};exact(raw.limits??{},['requestsPerSecond','batchItems','subscriptions','requestBytes','timeoutMs']);
  for(const [k,v]of Object.entries(raw.limits??{}))out.limits[k]=int(v);
  return out;
}
function validate(raw) {
  exact(raw,['family','nodeVersion','networkId','genesisHash','endpoints','retention','source']);
  if(!families.includes(raw.family))fail();
  const out={family:raw.family,nodeVersion:raw.nodeVersion===undefined?'unknown':text(raw.nodeVersion),networkId:raw.networkId===undefined?'unknown':text(raw.networkId),genesisHash:raw.genesisHash===undefined?'unknown':text(raw.genesisHash),endpoints:arr(raw.endpoints,32).map(endpoint)};
  exact(raw.retention??{},['state','history','proofs']);out.retention={};
  for(const[k,v]of Object.entries(raw.retention??{})){if(!['available','pruned','unknown'].includes(v))fail();out.retention[k]=v;}
  if(raw.source!==undefined)out.source=text(raw.source,300);
  return out;
}
const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
export function inspectNodeConfiguration(args) {
  exact(args,['configuration']);const config=validate(args.configuration);const findings=[];const unknown=[];
  const add=(id,index,reason)=>findings.push({id,endpointIndex:index,status:'configuration-candidate',reason,notConfirmedVulnerability:true});
  config.endpoints.forEach((e,i)=>{
    const control=[...e.namespaces,...e.methods].some(x=>/^(?:(?:admin|debug|personal|engine|priv_validator|signer|walletpassphrase|wallet_unlock)(?:$|[._/])|(?:eth_)?send(?:Raw)?Transaction$|broadcast(?:$|[._/])|broadcast_tx(?:$|[._/]))/i.test(x));
    if(e.exposure==='unknown')unknown.push({endpointIndex:i,field:'exposure'});
    if(e.authentication==='unknown')unknown.push({endpointIndex:i,field:'authentication'});
    if(control&&e.exposure==='public')add('PUBLIC_CONTROL_SURFACE',i,'Caller declares a public control/debug/signing surface; verify intended exposure and authorization in an approved configuration review.');
    if(control&&e.authentication==='none')add('CONTROL_AUTH_NONE',i,'Caller declares a control surface without authentication; effective network access and host policy are not measured.');
    if(e.exposure==='public'&&['token','mtls'].includes(e.authentication)&&e.tls===false)add('AUTH_WITHOUT_TLS',i,'Caller declares remote authentication on a non-TLS transport; deployment and termination topology require verification.');
    if(e.cors.includes('*'))add('CORS_WILDCARD_REVIEW',i,'Wildcard CORS is not an authorization control and is not, by itself, a vulnerability.');
    if(['http','https','ws','wss','grpc'].includes(e.transport)&&e.exposure==='public'&&['requestsPerSecond','requestBytes','timeoutMs'].some(k=>!Object.hasOwn(e.limits,k)))add('LIMITS_UNSPECIFIED',i,'One or more resource limits were not supplied. Missing input is not proof that the running node lacks limits.');
    if(e.bind==='0.0.0.0'||e.bind==='::')add('ALL_INTERFACES_REVIEW',i,'Wildcard bind requires operator review; firewall, proxy and actual exposure have not been observed.');
    if(net.isIP(e.bind)===0&&!/^[a-zA-Z0-9._/-]{1,160}$/.test(e.bind))fail();
  });
  return {schema:'artex-node-configuration-review/v1',mode:'supplied-configuration-only',configurationDigest:digest(config),identity:{family:config.family,nodeVersion:config.nodeVersion,networkId:config.networkId,genesisHash:config.genesisHash},endpointCount:config.endpoints.length,findings,unknown,limitations:['No endpoint discovery, DNS resolution, authentication test, RPC probe, P2P connection or load test was performed.','Public unauthenticated read-only RPC, wildcard CORS and missing input are not automatically vulnerabilities.','No consensus validation, VM fuzzing, binary analysis, sandbox verification or host-wide policy enforcement is implemented by this module.','Credentials, production keys and raw node configuration files must not be supplied.']};
}
export function compareNodeObservations(args) {
  exact(args,['before','after']);const a=validate(args.before),b=validate(args.after);
  const comparable=a.family===b.family&&a.networkId!=='unknown'&&a.networkId===b.networkId&&a.genesisHash!=='unknown'&&a.genesisHash===b.genesisHash;
  const fields=['nodeVersion','networkId','genesisHash','endpoints','retention'];
  return {schema:'artex-node-observation-comparison/v1',mode:'supplied-observations-only',comparable,reason:comparable?'Declared identity matches; the source and actual node state are not independently authenticated.':'Chain identity is missing or differs; changes must not be interpreted as one node or chain upgrade.',beforeDigest:digest(a),afterDigest:digest(b),changedFields:fields.filter(k=>JSON.stringify(a[k])!==JSON.stringify(b[k])),limitations:['Input order of endpoints is preserved; an order difference is not necessarily an effective configuration change.','No timestamp, finality, independent provenance or historical completeness is established.']};
}
const configSchema={type:'object',properties:{family:{enum:families},nodeVersion:{type:'string'},networkId:{type:'string'},genesisHash:{type:'string'},endpoints:{type:'array',maxItems:32,items:{type:'object'}},retention:{type:'object'},source:{type:'string'}},required:['family','endpoints'],additionalProperties:false};
export const tools=[{name:'inspect_node_configuration',description:'Review explicitly supplied structured node exposure/limit metadata offline; candidates only, no probing.',inputSchema:{type:'object',properties:{configuration:configSchema},required:['configuration'],additionalProperties:false}},{name:'compare_node_observations',description:'Compare two supplied node metadata records with declared chain identity; no network.',inputSchema:{type:'object',properties:{before:configSchema,after:configSchema},required:['before','after'],additionalProperties:false}}];
export async function execute(name,args){if(name===tools[0].name)return inspectNodeConfiguration(args);if(name===tools[1].name)return compareNodeObservations(args);fail();}
