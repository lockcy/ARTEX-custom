import {accountIdentity} from './address.mjs';
import {int64, InputError} from './validation.mjs';
import {PROTOCOL, PERMISSIONS, SOURCE_LIMIT} from './references.mjs';

export function normalizePermissions(input) {
  if (input.owner.id !== 0 || (input.witness !== null && input.witness.id !== 1)) throw new InputError('Owner id must be 0 and witness id must be 1');
  const ids = new Set([0,1]);
  const normalized = [];
  for (const [role,permissions] of [['owner',[input.owner]],['witness',input.witness ? [input.witness] : []],['active',input.active]]) {
    for (const permission of permissions) {
      if (role === 'active') {
        if (permission.id < 2 || ids.has(permission.id)) throw new InputError('Active permission ids must be unique and at least 2');
        ids.add(permission.id);
        if (permission.operations === undefined) throw new InputError('Active permissions require an explicit 32-byte operations bitmap');
      }
      int64(permission.threshold,'threshold');
      const keys = permission.keys.map(key => {int64(key.weight,'weight'); return {address:accountIdentity(key.address),weight:key.weight};}).sort((a,b) => a.address.localeCompare(b.address));
      normalized.push({role,id:permission.id,threshold:permission.threshold,keys,...(permission.operations === undefined ? {} : {operations:permission.operations.toLowerCase()})});
    }
  }
  return normalized.sort((a,b) => a.id - b.id);
}

function operationTypes(bitmap) {
  const bytes = Buffer.from(bitmap,'hex'), result = [];
  for (let type = 0; type < 256; type++) if (bytes[Math.floor(type / 8)] & (1 << (type % 8))) result.push(type);
  return result;
}
export function reviewPermissions(args) {
  const normalized = normalizePermissions(args.permissions);
  const signerIDs = args.signers?.map(accountIdentity);
  const signers = signerIDs === undefined ? null : new Set(signerIDs);
  const duplicateSigners = signerIDs === undefined ? 0 : signerIDs.length - signers.size;
  const summaries = normalized.map(permission => {
    const unique = new Map();
    let duplicates = 0;
    for (const key of permission.keys) { if (unique.has(key.address)) duplicates++; else unique.set(key.address,BigInt(key.weight)); }
    let total = 0n, signed = 0n;
    for (const [address,weight] of unique) { total += weight; if (signers?.has(address)) signed += weight; }
    const arithmeticKnown = duplicates === 0;
    const operations = permission.operations ? operationTypes(permission.operations) : null;
    return {role:permission.role,id:permission.id,threshold:permission.threshold,key_count:permission.keys.length,unique_key_count:unique.size,duplicate_key_count:duplicates,total_unique_weight:arithmeticKnown ? total.toString() : null,threshold_reachable_candidate:arithmeticKnown ? total >= BigInt(permission.threshold) : 'unknown',declared_signer_weight:signers !== null && arithmeticKnown ? signed.toString() : null,threshold_met_by_declared_signers_candidate:signers !== null && arithmeticKnown ? signed >= BigInt(permission.threshold) : 'unknown',operation_type_ids:permission.role === 'active' ? operations : null,transaction_signing:permission.role === 'witness' ? 'not_applicable' : 'candidate_only'};
  });
  let selection = {status:'unknown',reason:'No permission_id supplied.'};
  if (args.permission_id !== undefined) {
    const index = normalized.findIndex(permission => permission.id === args.permission_id);
    if (index < 0) selection = {status:'unavailable',permission_id:args.permission_id,reason:'The supplied complete permission structure contains no such id.'};
    else {
      const permission = normalized[index], summary = summaries[index];
      const operation = permission.role === 'witness' ? false : permission.role === 'owner' ? true : args.contract_type === undefined ? 'unknown' : summary.operation_type_ids.includes(args.contract_type);
      const threshold = summary.threshold_met_by_declared_signers_candidate;
      const feasible = permission.role === 'witness' || operation === false || threshold === false ? false : operation === true && threshold === true ? true : 'unknown';
      selection = {status:'candidate',permission_id:permission.id,role:permission.role,contract_type:args.contract_type ?? null,operation_authorized_candidate:operation,threshold_met_candidate:threshold,feasible_candidate:feasible,reason:'Signer identities are caller declarations; signatures, transaction validity and target-chain activation are unverified.'};
    }
  }
  return {status:'candidate',permissions:summaries,duplicate_signer_count:duplicateSigners,selection,operation_mapping:{formula:'byteIndex = floor(contract_type / 8); bitIndex = contract_type % 8; mask = 1 << bitIndex',bit_order:'least significant bit first within each of 32 bytes',contract_type_names:'unknown; caller must verify numeric ContractType against the selected protocol revision',activation:'unknown'},update_semantics:'AccountPermissionUpdate replaces the complete owner, witness and active permission structure; omitted existing permissions can be removed. This tool only reviews supplied data.',unknowns:['Actual signature recovery and ownership are unverified.','Node-version acceptance, operation-type activation and on-chain permission state are unknown.','Witness permission is for block production and cannot sign normal transactions.'],source_urls:[PROTOCOL,PERMISSIONS],source_limit:SOURCE_LIMIT};
}
