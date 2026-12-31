import {accountIdentity} from './address.mjs';
import {normalizePermissions} from './permissions.mjs';
import {int64, LIMITS} from './validation.mjs';
import {sha256} from './source.mjs';
import {PROTOCOL, PERMISSIONS, SOURCE_LIMIT} from './references.mjs';

const canonical = value => value === null || typeof value !== 'object' ? JSON.stringify(value) : Array.isArray(value) ? '[' + value.map(canonical).join(',') + ']' : '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
function normalize(input) {
  const result = {view:{...input.view}};
  if (result.view.block_number !== undefined) int64(result.view.block_number,'block_number');
  if (result.view.block_id !== undefined) result.view.block_id = result.view.block_id.toLowerCase();
  if (input.account !== undefined) {
    result.account = {address:accountIdentity(input.account.address)};
    if (input.account.balance !== undefined) {int64(input.account.balance,'balance'); result.account.balance = input.account.balance;}
    if (input.account.permissions !== undefined) result.account.permissions = normalizePermissions(input.account.permissions);
  }
  if (input.parameters !== undefined) {
    result.parameters = {...input.parameters};
    for (const value of Object.values(input.parameters)) if (typeof value === 'string') int64(value,'parameter');
  }
  return result;
}
function cell(value, present) {
  if (!present) return {present:false,meaning:'Not supplied; no deletion or absence conclusion.'};
  if (value === null || typeof value !== 'object') return {present:true,value};
  return {present:true,type:Array.isArray(value) ? 'array' : 'object',count:Array.isArray(value) ? value.length : Object.keys(value).length,sha256:sha256(canonical(value))};
}
const pointer = key => key.replace(/~/g,'~0').replace(/\//g,'~1');
export function compareObservations(args) {
  const before = normalize(args.before), after = normalize(args.after), changes = [];
  let omitted = 0;
  function emit(path,a,b,pa,pb) {
    if (changes.length >= LIMITS.changes) {omitted++; return;}
    changes.push({path,kind:pa && pb ? 'observed_value_difference' : 'observed_presence_difference',before:cell(a,pa),after:cell(b,pb)});
  }
  function diff(a,b,path,pa = true,pb = true) {
    if (!pa || !pb) {emit(path,a,b,pa,pb); return;}
    if (canonical(a) === canonical(b)) return;
    if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
      for (const key of [...new Set([...Object.keys(a),...Object.keys(b)])].sort()) diff(a[key],b[key],path + '/' + pointer(key),Object.hasOwn(a,key),Object.hasOwn(b,key));
    } else emit(path,a,b,true,true);
  }
  diff(before.view,after.view,'/view');
  const sameAccount = before.account && after.account ? before.account.address === after.account.address : 'unknown';
  if (sameAccount === true) diff(before.account,after.account,'/account');
  if (before.parameters && after.parameters) diff(before.parameters,after.parameters,'/parameters');
  const sourceViewComparable = before.view.kind !== 'unknown' && before.view.kind === after.view.kind;
  return {status:'observation_difference',before_sha256:sha256(canonical(before)),after_sha256:sha256(canonical(after)),changes,coverage:{change_limit:LIMITS.changes,omitted_change_count:omitted,complete_change_delivery:omitted === 0,account_comparison:sameAccount === true ? 'compared' : sameAccount === false ? 'different_account_skipped' : 'unknown_missing_account',parameter_comparison:before.parameters && after.parameters ? 'compared' : 'unknown_missing_snapshot'},view_context:{before:before.view,after:after.view,same_view_kind:sourceViewComparable,causal_state_transition:'unknown',reason:sourceViewComparable ? 'Matching declared view kind does not establish common chain, ancestry or observation ordering.' : 'Latest, solidified and unknown views are not interchangeable state-transition evidence.'},unknowns:['Only the two supplied snapshots are compared; no watcher, subscription or network query is started.','Missing keys express input coverage and do not prove on-chain removal.','Differences do not establish compromise, invalid permissions, a vulnerability or canonical finality.','Permission keys and roles are normalized; cross-account changes are not presented as transitions.'],source_urls:[PROTOCOL,PERMISSIONS],source_limit:SOURCE_LIMIT};
}
