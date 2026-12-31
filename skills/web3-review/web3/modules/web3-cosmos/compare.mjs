import { fail, has, stable } from './validation.mjs';
import { decodeBech32 } from './bech32.mjs';
import { inspectProfile, inspectContract, inspectCoins } from './inspectors.mjs';
function accountMap(accounts, path) {
  const result = new Map();
  for (const [i, account] of accounts.entries()) {
    const address = decodeBech32(account.address, path + '[' + i + '].address').address;
    if (result.has(address)) fail('duplicate account address', path);
    if (account.balances) inspectCoins(account.balances, path + '[' + i + '].balances');
    result.set(address, { ...account, address });
  }
  return result;
}
const escapePointer = value => value.replace(/~/g, '~0').replace(/\//g, '~1');
export function compareObservations(input) {
  const { before, after } = input, changes = [], maxChanges = 512; let omitted = 0;
  for (const [side, snapshot] of Object.entries(input)) {
    if (snapshot.profile) inspectProfile(snapshot.profile);
    if (snapshot.contract) inspectContract(snapshot.contract);
    if (snapshot.accounts) accountMap(snapshot.accounts, '$.' + side + '.accounts');
  }
  function emit(path, oldValue, newValue, oldPresent, newPresent, extra = {}) {
    if (changes.length >= maxChanges) { omitted++; return; }
    changes.push({ path, status: oldPresent && newPresent ? 'changed_supplied_value' : oldPresent ? 'not_observed_after' : 'newly_observed_after', before: oldPresent ? oldValue : null, after: newPresent ? newValue : null, before_present: oldPresent, after_present: newPresent, ...extra });
  }
  function walk(a, b, path, ap = true, bp = true) {
    if (!ap || !bp) { emit(path, a, b, ap, bp); return; }
    if (stable(a) === stable(b)) return;
    if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
      for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) walk(a[key], b[key], path + '/' + escapePointer(key), has(a, key), has(b, key));
    } else emit(path, a, b, true, true);
  }
  for (const key of ['profile', 'contract', 'context']) if (has(before, key) || has(after, key)) walk(before[key], after[key], '/' + key, has(before, key), has(after, key));
  const accountSections = has(before, 'accounts') || has(after, 'accounts');
  if (has(before, 'accounts') !== has(after, 'accounts') && !(before.accounts?.length || after.accounts?.length)) emit('/accounts', before.accounts, after.accounts, has(before, 'accounts'), has(after, 'accounts'));
  const oldAccounts = accountMap(before.accounts ?? [], '$.before.accounts'), newAccounts = accountMap(after.accounts ?? [], '$.after.accounts');
  if (accountSections) for (const address of [...new Set([...oldAccounts.keys(), ...newAccounts.keys()])].sort()) {
    const a = oldAccounts.get(address), b = newAccounts.get(address), path = '/accounts/' + escapePointer(address);
    if (!a || !b) { emit(path, a, b, Boolean(a), Boolean(b)); continue; }
    for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(k => k !== 'balances').sort()) walk(a[key], b[key], path + '/' + key, has(a, key), has(b, key));
    if (!has(a, 'balances') || !has(b, 'balances')) { if (has(a, 'balances') || has(b, 'balances')) emit(path + '/balances', a.balances, b.balances, has(a, 'balances'), has(b, 'balances')); continue; }
    const am = new Map(a.balances.map(c => [c.denom, c.amount])), bm = new Map(b.balances.map(c => [c.denom, c.amount]));
    for (const denom of [...new Set([...am.keys(), ...bm.keys()])].sort()) {
      const ap = am.has(denom), bp = bm.has(denom); if (ap && bp && am.get(denom) === bm.get(denom)) continue;
      emit(path + '/balances/' + escapePointer(denom), am.get(denom), bm.get(denom), ap, bp, { denom, delta_base_units: ap && bp ? (BigInt(bm.get(denom)) - BigInt(am.get(denom))).toString() : null });
    }
  }
  const beforeChain = before.context?.chain_id ?? before.profile?.chain_id ?? before.profile?.genesis?.chain_id, afterChain = after.context?.chain_id ?? after.profile?.chain_id ?? after.profile?.genesis?.chain_id;
  const chainMatch = beforeChain && afterChain ? beforeChain === afterChain ? 'matches_supplied_chain_ids' : 'different_supplied_chain_ids' : 'unknown';
  return { input_scope: 'two_caller_supplied_snapshots_only', status: changes.length ? 'differences_observed' : 'no_difference_in_supplied_fields', chain_context_comparison: chainMatch, changes, coverage: { change_limit: maxChanges, omitted_changes: omitted, complete: omitted === 0 }, unknowns: ['snapshot_completeness_and_chronological_order_unknown', 'missing_fields_and_denoms_are_unobserved_never_zero_or_confirmed_deletion', 'account_balances_are_exact_denom_base_units_no_cross_asset_conversion', 'no_causality_finality_proof_or_runtime_verification', ...(chainMatch !== 'matches_supplied_chain_ids' ? ['cross_snapshot_asset_and_chain_identity_not_established'] : [])] };
}
