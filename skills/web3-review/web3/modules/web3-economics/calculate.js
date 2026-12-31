const SCALE = 100000000n;
const CATEGORIES = ['gas', 'trading', 'protocol', 'bridge', 'other'];
const DECIMAL = /^-?(?:0|[1-9][0-9]{0,11})(?:\.[0-9]{1,8})?$/;
const RATIO = /^(?:0|[1-9][0-9]{0,3})(?:\.[0-9]{1,8})?$/;
function object(value, keys, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(label + ' must be an object');
  for (const key of Object.keys(value)) if (!keys.includes(key)) throw new Error('unknown field: ' + label + '.' + key);
  for (const key of keys) if (!Object.hasOwn(value, key)) throw new Error('missing field: ' + label + '.' + key);
}
function parse(value, label, ratio = false) {
  if (typeof value !== 'string' || !(ratio ? RATIO : DECIMAL).test(value)) throw new Error(label + ' must be a bounded decimal string with at most 8 fractional digits');
  const negative = value.startsWith('-');
  const [integer, fraction = ''] = (negative ? value.slice(1) : value).split('.');
  const n = BigInt(integer) * SCALE + BigInt(fraction.padEnd(8, '0'));
  return negative ? -n : n;
}
function format(n) {
  const sign = n < 0n ? '-' : ''; n = n < 0n ? -n : n;
  return sign + (n / SCALE) + '.' + (n % SCALE).toString().padStart(8, '0');
}
function multiply(a, b) {
  const p = a * b; const negative = p < 0n; const absolute = negative ? -p : p;
  const rounded = (absolute + SCALE / 2n) / SCALE;
  return negative ? -rounded : rounded;
}
export function calculate(args) {
  object(args, ['start_asset_value','end_asset_value','external_fees','fees_excluded_from_asset_values','end_value_multipliers','fee_multipliers'], 'arguments');
  if (args.fees_excluded_from_asset_values !== true) throw new Error('fees_excluded_from_asset_values must be true; fees must not already be deducted from either valuation');
  const start = parse(args.start_asset_value, 'start_asset_value');
  const end = parse(args.end_asset_value, 'end_asset_value');
  object(args.external_fees, CATEGORIES, 'external_fees');
  const fees = {}; let total = 0n;
  for (const key of CATEGORIES) { const amount = parse(args.external_fees[key], 'external_fees.' + key); if (amount < 0n) throw new Error('fees must be non-negative'); fees[key] = format(amount); total += amount; }
  function ratios(values, label) {
    if (!Array.isArray(values) || values.length < 1 || values.length > 10) throw new Error(label + ' must contain 1 to 10 multipliers');
    return values.map((v, i) => { const n = parse(v, label + '[' + i + ']', true); if (n > 10n * SCALE) throw new Error(label + ' multipliers must be between 0 and 10'); return n; });
  }
  const ends = ratios(args.end_value_multipliers, 'end_value_multipliers');
  const rates = ratios(args.fee_multipliers, 'fee_multipliers');
  return {
    formula: 'net = end_asset_value - start_asset_value - sum(external_fees)',
    assumptions: ['All amounts share one user-selected unit.', 'External fees are outside both asset valuations and are deducted exactly once.', 'No external cash flows are modeled.', 'Multipliers scale the end value and total external fees independently.', 'Products are rounded to 8 decimal places, half away from zero.'],
    start_asset_value: format(start), end_asset_value: format(end), external_fees: fees,
    total_external_fees: format(total), net_result: format(end - start - total),
    matrix: ends.map(e => ({end_value_multiplier: format(e), cells: rates.map(f => { const stressedEnd = multiply(end, e); const stressedFees = multiply(total, f); return {fee_multiplier: format(f), end_asset_value: format(stressedEnd), total_external_fees: format(stressedFees), net_result: format(stressedEnd - start - stressedFees)}; })}))
  };
}
