const own = (o, k) => Object.hasOwn(o, k);
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
function shape(x, allowed) {
  if (!object(x) || Object.keys(x).some(k => !allowed.includes(k))) throw Error('invalid input');
}
function hex(x, kind) {
  if (typeof x !== 'string' || x.length > 131074) throw Error('invalid input');
  const patterns = { quantity: /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)(?![\s\S])/, hash: /^0x[0-9a-fA-F]{64}(?![\s\S])/, address: /^0x[0-9a-fA-F]{40}(?![\s\S])/, data: /^0x(?:[0-9a-fA-F]{2})*(?![\s\S])/ };
  if (!patterns[kind].test(x) || (kind === 'quantity' && x.length > 66)) throw Error('invalid input');
  return x.toLowerCase();
}
function normalize(x) {
  shape(x, ['chainId', 'block', 'code', 'storage']);
  const result = {};
  if (own(x, 'chainId') && x.chainId !== null) result.chainId = hex(x.chainId, 'quantity');
  for (const [name, spec] of Object.entries({block: {number:'quantity',hash:'hash'}, code:{address:'address',blockHash:'hash',value:'data'}, storage:{address:'address',blockHash:'hash',slot:'hash',value:'hash'}})) {
    if (!own(x,name) || x[name] === null) continue;
    shape(x[name], Object.keys(spec));
    result[name] = {};
    for (const [key, type] of Object.entries(spec)) if (own(x[name], key) && x[name][key] !== null) result[name][key] = hex(x[name][key], type);
  }
  return result;
}
const status = (a,b) => a === undefined || b === undefined ? 'unknown' : a === b ? 'consistent' : 'conflict';
export function compare(input) {
  shape(input, ['left','right']);
  if (!own(input,'left') || !own(input,'right')) throw Error('invalid input');
  const a=normalize(input.left), b=normalize(input.right);
  const chainId=status(a.chainId,b.chainId);
  // Height/hash observations can only be compared under the same observed chain ID.
  const number=chainId === 'consistent' ? status(a.block?.number,b.block?.number) : 'unknown';
  // A hash difference is meaningful only at the same observed height.
  const hash=number === 'consistent' ? status(a.block?.hash,b.block?.hash) : 'unknown';
  function state(name, keys) {
    const l=a[name], r=b[name];
    if (chainId !== 'consistent' || !l || !r || keys.some(k => status(l[k],r[k]) !== 'consistent')) return 'unknown';
    return status(l.value,r.value);
  }
  const fields={chainId, blockNumber:number, blockHash:hash, code:state('code',['address','blockHash']), storage:state('storage',['address','blockHash','slot'])};
  const values=Object.values(fields);
  return {status:values.includes('conflict')?'conflict':values.includes('unknown')?'unknown':'consistent',fields};
}
