import {assertJSON, validate, boundedResult, InputError} from './validation.mjs';
import * as schemas from './schemas.mjs';
import {inspectAddress} from './address.mjs';
import {reviewPermissions} from './permissions.mjs';
import {inspectTransaction} from './transaction.mjs';
import {reviewSource} from './source.mjs';
import {compareObservations} from './compare.mjs';

const definitions = [
  ['inspect_tron_address','Inspect an explicitly declared base58check, hex21 or contract20 address offline; verify SHA256 Base58Check without guessing a network.',schemas.address,inspectAddress],
  ['review_tron_permissions','Review explicitly supplied owner, active and witness permission structures, positive weights and operation bitmaps; feasibility is a candidate only. Never writes permissions.',schemas.permissionReview,reviewPermissions],
  ['inspect_tron_transaction','Inspect a bounded offline TRON JSON projection with optional receipt, reference block and solidified context; separate TAPOS, expiry, execution, Energy, Bandwidth and finality.',schemas.transactionReview,inspectTransaction],
  ['review_tvm_source','Review supplied source-map text for bounded heuristic candidates; inventory ABI and hash raw runtime code. Unsupported TVM semantics remain unknown; no compiler or EVM detector runs.',schemas.sourceReview,reviewSource],
  ['compare_tron_observations','Compare two supplied account, permission, chain-parameter and latest/solidified view observations offline; changes are observations and never proof of compromise.',schemas.comparison,compareObservations]
];
function freeze(value) {if (value && typeof value === 'object' && !Object.isFrozen(value)) {for (const child of Object.values(value)) freeze(child); Object.freeze(value);} return value;}
export const tools = freeze(definitions.map(([name,description,inputSchema]) => ({name,description,inputSchema,annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false}})));
const handlers = new Map(definitions.map(([name,,inputSchema,handler]) => [name,{inputSchema,handler}]));
export async function execute(name,args,options = {}) {
  if (options.signal?.aborted) throw new InputError('Cancelled','MODULE_CANCELLED');
  if (typeof name !== 'string' || !handlers.has(name)) throw new InputError('Unknown TRON tool','UNKNOWN_TOOL');
  assertJSON(args);
  const {inputSchema,handler} = handlers.get(name);
  validate(inputSchema,args);
  const result = handler(args);
  if (options.signal?.aborted) throw new InputError('Cancelled','MODULE_CANCELLED');
  return boundedResult({module:'artex-tron',version:'0.2.0',mode:'offline',scope:'caller_supplied_synthetic_or_sanitized_inputs',...result});
}
