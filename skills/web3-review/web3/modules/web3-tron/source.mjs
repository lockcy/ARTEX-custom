import {createHash} from 'node:crypto';
import {InputError, LIMITS, int64} from './validation.mjs';
import {COMPILER, CONTRACTS, SOURCE_LIMIT} from './references.mjs';

export const sha256 = text => createHash('sha256').update(text).digest('hex');
// A linear lexical mask removes comments and quoted strings while preserving line offsets.
function codeOnly(source) {
  let state = 'code', result = '', quote = '';
  for (let i = 0; i < source.length; i++) {
    const c = source[i], next = source[i+1];
    if (state === 'line') { result += c === '\n' ? '\n' : ' '; if (c === '\n') state = 'code'; }
    else if (state === 'block') {
      if (c === '*' && next === '/') { result += '  '; i++; state = 'code'; }
      else result += c === '\n' ? '\n' : ' ';
    } else if (state === 'string') {
      if (c === '\\' && next !== undefined) { result += ' ' + (next === '\n' ? '\n' : ' '); i++; }
      else { result += c === '\n' ? '\n' : ' '; if (c === quote) state = 'code'; }
    } else if (c === '/' && next === '/') {result += '  '; i++; state = 'line';}
    else if (c === '/' && next === '*') {result += '  '; i++; state = 'block';}
    else if (c === '"' || c === "'") {result += ' '; state = 'string'; quote = c;}
    else result += c;
  }
  return {code:result,unterminated:state === 'block' || state === 'string'};
}
const rules = [
  {id:'origin_identity',pattern:/\btx\s*\.\s*origin\b/g,reason:'Review whether transaction-origin identity is used across a trust boundary; local access-control intent is unknown.'},
  {id:'delegate_execution',pattern:/\.\s*delegatecall\s*\(/g,reason:'Review delegate execution, storage authority and target selection under the selected TVM revision.'},
  {id:'external_call',pattern:/\.\s*call\s*(?:\{|\()/g,reason:'Review external-call result handling, state ordering and TVM call/resource semantics; this match proves no exploit.'},
  {id:'time_or_block_dependency',pattern:/\bblock\s*\.\s*(?:timestamp|number|blockhash|difficulty|coinbase|gaslimit|basefee|prevrandao)\b|\bblockhash\s*\(/g,reason:'Review block-field meaning and use under TVM; EVM environmental assumptions are unverified.'},
  {id:'evm_resource_assumption',pattern:/\btx\s*\.\s*gasprice\b|\bgasleft\s*\(/g,reason:'Review Energy and Bandwidth semantics; Ethereum gas accounting must not be substituted.'},
  {id:'create_or_destroy',pattern:/\b(?:selfdestruct|suicide|create2|create)\s*\(/g,reason:'Review address generation and creation/destruction semantics against TVM version and chain parameters.'},
  {id:'tron_resource_operation',pattern:/\b(?:freeze|unfreeze|freezebalancev2|unfreezebalancev2|withdrawexpireunfreeze|cancelallunfreezev2|delegateResource|unDelegateResource|vote|withdrawreward|rewardbalance)\s*\(/gi,reason:'TRON-specific resource or governance operation requires its own version and parameter checks.'},
  {id:'token_value_context',pattern:/\bmsg\s*\.\s*(?:tokenid|tokenvalue)\b|\.\s*(?:transferToken|tokenBalance)\s*\(/g,reason:'Review TRC10/token context and units separately from TRX and EVM token assumptions.'},
  {id:'assembly_semantics',pattern:/\bassembly\b/g,reason:'Inline assembly is not interpreted by this source heuristic; opcode semantics remain unknown.'}
];
export function reviewSource(args) {
  if (args.files === undefined && args.abi === undefined && args.raw_runtime_code === undefined) throw new InputError('Provide files, abi or raw_runtime_code');
  let sourceBytes = 0, omitted = 0;
  const candidates = [], files = [];
  for (const [name,source] of Object.entries(args.files ?? {}).sort(([a],[b]) => a.localeCompare(b))) {
    if (name.startsWith('/') || name.includes('//') || name.split('/').some(segment => segment === '..' || segment === '.' || segment === '')) throw new InputError('Source map names must be relative labels without traversal');
    sourceBytes += Buffer.byteLength(source);
    if (sourceBytes > LIMITS.sourceBytes) throw new InputError('Aggregate source byte limit exceeded');
    const supported = /\.sol$/i.test(name);
    files.push({name,bytes:Buffer.byteLength(source),sha256:sha256(source),coverage:supported ? 'heuristic_source_only' : 'unsupported_source_language'});
    if (!supported) continue;
    const masked = codeOnly(source);
    const offsets = [0];
    for (let i = 0; i < source.length; i++) if (source[i] === '\n') offsets.push(i+1);
    function lineAt(offset) {let low = 0, high = offsets.length; while (low+1 < high) {const middle = (low+high) >>> 1; if (offsets[middle] <= offset) low = middle; else high = middle;} return low+1;}
    const add = candidate => {if (candidates.length < LIMITS.candidates) candidates.push(candidate); else omitted++;};
    if (masked.unterminated) add({rule:'incomplete_lexical_input',file:name,line:lineAt(source.length),status:'unknown',reason:'Unterminated string or comment; parser/compilation validity is unknown.'});
    for (const rule of rules) {
      rule.pattern.lastIndex = 0;
      for (const match of masked.code.matchAll(rule.pattern)) add({rule:rule.id,file:name,line:lineAt(match.index),status:'heuristic_candidate',reason:rule.reason});
    }
  }
  for (const [key,value] of Object.entries(args.context?.chain_parameters ?? {})) if (typeof value === 'string') int64(value,'chain parameter');
  const abiTypes = new Map(), unsupportedABI = new Set();
  for (const entry of args.abi ?? []) {
    abiTypes.set(entry.type,(abiTypes.get(entry.type) ?? 0)+1);
    if (!['constructor','function','event','fallback','receive','error','Constructor','Function','Event','Fallback','Receive','Error'].includes(entry.type)) unsupportedABI.add(entry.type);
  }
  const runtime = args.raw_runtime_code;
  return {status:candidates.length ? 'heuristic_candidates' : files.some(file => file.coverage === 'heuristic_source_only') ? 'no_pattern_candidates' : 'unknown',files,candidates,coverage:{source_bytes:sourceBytes,candidate_limit:LIMITS.candidates,omitted_candidate_count:omitted,complete_pattern_delivery:omitted === 0,compilation_performed:false,source_to_runtime_match:'unknown',vm_execution_performed:false},abi:{provided:args.abi !== undefined,entry_count:args.abi?.length ?? null,entry_types:[...abiTypes].map(([type,count]) => ({type,count})),unsupported_entry_types:[...unsupportedABI],semantic_validation:'unknown; ABI metadata is inventoried, not treated as source, deployment or safety proof'},runtime_code:runtime === undefined ? {provided:false,status:'unknown'} : {provided:true,bytes:runtime.length/2,sha256:sha256(Buffer.from(runtime,'hex')),status:'unsupported_semantic_analysis',meaning:'Raw runtime bytes are hashed only; no EVM opcode detector, disassembler or TVM interpreter is applied.'},context:{node_version:args.context?.node_version ?? null,compiler_version:args.context?.compiler_version ?? null,chain_parameters_provided:args.context?.chain_parameters !== undefined,verified:false},unknowns:['Text patterns do not establish reachability, exploitability, access-control correctness or source validity.','TVM precompiles, CREATE rules, Energy, block fields and feature activation require version-specific evidence.','No EVM-wide vulnerability rules or compiler support are assumed; unsupported languages, ABI semantics and raw code remain unknown.','Imports and supplied sources are data only; nothing is loaded, compiled, evaluated or fetched.'],source_urls:[COMPILER,CONTRACTS],source_limit:SOURCE_LIMIT};
}
