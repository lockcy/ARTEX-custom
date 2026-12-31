import { calculate } from './calculate.js';
const decimal = {type:'string', pattern:'^-?(0|[1-9][0-9]{0,11})(\\.[0-9]{1,8})?$', description:'Decimal string; at most 12 integer and 8 fractional digits.'};
const multiplier = {type:'string', pattern:'^(0|[1-9][0-9]{0,3})(\\.[0-9]{1,8})?$', description:'Multiplier from 0 to 10 inclusive.'};
const categories = ['gas','trading','protocol','bridge','other'];
const schema = {type:'object', additionalProperties:false, required:['start_asset_value','end_asset_value','external_fees','fees_excluded_from_asset_values','end_value_multipliers','fee_multipliers'], properties:{start_asset_value:decimal,end_asset_value:decimal,external_fees:{type:'object',additionalProperties:false,required:categories,properties:Object.fromEntries(categories.map(k => [k,{...decimal,description:'Non-negative external fee, not included in either asset value.'}]))},fees_excluded_from_asset_values:{type:'boolean',const:true,description:'Must affirm all external fees are excluded from both valuations.'},end_value_multipliers:{type:'array',minItems:1,maxItems:10,items:multiplier},fee_multipliers:{type:'array',minItems:1,maxItems:10,items:multiplier}}};
const tool = {name:'calculate_scenario',description:'Calculate user-supplied scenario net result and a bounded multiplier stress matrix; no market data or investment advice.',inputSchema:schema};
function send(value) { process.stdout.write(JSON.stringify(value) + '\n'); }
function reply(id, result) { send({jsonrpc:'2.0',id,result}); }
function error(id, code, message) { send({jsonrpc:'2.0',id,error:{code,message}}); }
function handle(line) {
  let msg; try { msg = JSON.parse(line); } catch { error(null,-32700,'Parse error'); return; }
  if (!msg || Array.isArray(msg) || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || (Object.hasOwn(msg,'id') && !(typeof msg.id === 'string' || (typeof msg.id === 'number' && Number.isSafeInteger(msg.id)) || msg.id === null))) { error(null,-32600,'Invalid Request'); return; }
  if (!Object.hasOwn(msg,'id')) return;
  const id = msg.id;
  if (msg.method === 'initialize') { if (msg.params?.protocolVersion !== '2024-11-05') { error(id,-32602,'Unsupported protocol version'); return; } reply(id,{protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'web3-economics',version:'1.0.0'}}); }
  else if (msg.method === 'ping') reply(id,{});
  else if (msg.method === 'tools/list') reply(id,{tools:[tool]});
  else if (msg.method === 'tools/call') {
    if (msg.params?.name !== tool.name) { error(id,-32602,'Unknown tool'); return; }
    try { const result = calculate(msg.params.arguments); reply(id,{content:[{type:'text',text:JSON.stringify(result)}]}); }
    catch (e) { reply(id,{content:[{type:'text',text:String(e.message)}],isError:true}); }
  } else error(id,-32601,'Method not found');
}
const MAX_LINE = 65536; let chunks = []; let size = 0; let discarding = false;
process.stdin.on('data', chunk => {
  for (let pos = 0; pos < chunk.length;) {
    const end = chunk.indexOf(10,pos); const stop = end < 0 ? chunk.length : end;
    if (!discarding) { size += stop-pos; if (size > MAX_LINE) { chunks = []; discarding = true; } else chunks.push(chunk.subarray(pos,stop)); }
    if (end < 0) break;
    if (discarding) error(null,-32600,'Request exceeds 65536 bytes');
    else { const line = Buffer.concat(chunks).toString('utf8').replace(/\r$/, ''); if (line.length) handle(line); }
    chunks = []; size = 0; discarding = false; pos = end+1;
  }
});
process.stdin.on('end', () => { if (discarding) error(null,-32600,'Request exceeds 65536 bytes'); else if (size) handle(Buffer.concat(chunks).toString('utf8')); });
