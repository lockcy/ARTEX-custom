import { inspectAccount } from './account.mjs';
import { context, envelope, invalid } from './validation.mjs';
function snapshot(input, path) {
  const observedContext = context(input.context, path + '.context'), seen = new Set();
  const accounts = new Map();
  for (const account of input.accounts) {
    if (seen.has(account.pubkey)) invalid(path + '.accounts', 'duplicate pubkey');
    seen.add(account.pubkey);
    const inspected = inspectAccount({ ...account, context: input.context });
    accounts.set(account.pubkey, { ...inspected.account, loader: inspected.loader });
  }
  return { context: observedContext, complete: input.complete ?? null, accounts };
}
export function compareObservations(input) {
  const before = snapshot(input.before, '$.before'), after = snapshot(input.after, '$.after');
  const contextDifferences = [];
  for (const field of ['slot', 'commitment', 'cluster']) if (before.context[field] !== after.context[field]) contextDifferences.push({ field, before: before.context[field], after: after.context[field] });
  const slotRelation = before.context.slot === null || after.context.slot === null ? 'unknown' : BigInt(after.context.slot) === BigInt(before.context.slot) ? 'same' : BigInt(after.context.slot) > BigInt(before.context.slot) ? 'increased' : 'decreased';
  const clusterRelation = before.context.cluster === null || after.context.cluster === null ? 'unknown' : before.context.cluster === after.context.cluster ? 'same-declared-label' : 'different-declared-labels';
  const changes = [];
  let unchanged = 0;
  const keys = [...new Set([...before.accounts.keys(), ...after.accounts.keys()])].sort();
  for (const pubkey of keys) {
    const left = before.accounts.get(pubkey), right = after.accounts.get(pubkey);
    if (!left || !right) { changes.push({ pubkey, status: left ? 'only-before' : 'only-after', observation: left ?? right }); continue; }
    const fields = [];
    for (const field of ['owner', 'executable', 'lamports']) if (left[field] !== right[field]) fields.push({ field, before: left[field], after: right[field] });
    if (left.data.sha256 !== right.data.sha256 || left.data.byteLength !== right.data.byteLength) fields.push({ field: 'data', before: left.data, after: right.data });
    if (fields.length === 0) { unchanged++; continue; }
    const loaderChange = JSON.stringify(left.loader) === JSON.stringify(right.loader) ? null : { before: left.loader, after: right.loader };
    changes.push({ pubkey, status: 'changed', fields, lamportsDelta: (BigInt(right.lamports) - BigInt(left.lamports)).toString(), loaderChange });
  }
  return envelope('solana-observation-comparison', {
    context: { before: before.context, after: after.context, differences: contextDifferences, slotRelation, clusterRelation },
    coverage: { beforeCount: before.accounts.size, afterCount: after.accounts.size, beforeCompleteClaim: before.complete, afterCompleteClaim: after.complete, unchangedCompared: unchanged },
    changes, assessment: 'supplied-observations-only',
    unknowns: ['Snapshot origin, chain identity, completeness and freshness are caller assertions.',
      'only-before/only-after record membership in the supplied sets; they do not establish account creation, closure or chain-wide absence.',
      'Slot order and commitment labels do not establish fork ancestry, finality, causality or safe comparability.',
      'Equal hashes/metadata cover the supplied bytes only; they do not establish equivalent runtime behavior.'],
  });
}
