import {createHash} from 'node:crypto';
import {int64} from './validation.mjs';
import {PROTOCOL, RESOURCES, CONTRACTS, SOURCE_LIMIT} from './references.mjs';

const integerFields = new Set(['expiration','timestamp','fee_limit','fee','amount','call_value','call_token_value','token_id','blockNumber','blockTimeStamp','energy_usage','energy_fee','origin_energy_usage','energy_usage_total','net_usage','net_fee','energy_penalty_total','number','observed_at_ms']);
function checkIntegers(value) {
  if (Array.isArray(value)) { for (const item of value) checkIntegers(item); }
  else if (value && typeof value === 'object') for (const [key,item] of Object.entries(value)) { if (integerFields.has(key)) int64(item,key); else checkIntegers(item); }
}
function blockConsistency(block) {
  if (!block?.number || !block?.block_id) return 'unknown';
  return BigInt('0x' + block.block_id.slice(0,16)) === BigInt(block.number) ? 'matches_supplied_number' : 'mismatch';
}
function classifyResult(value) {
  if (value === 'SUCCESS' || value === 'SUCESS' || value === 0) return 'reported_success';
  if (value === 'FAILED' || value === 1) return 'reported_failure';
  const failures = new Set(['REVERT','OUT_OF_ENERGY','OUT_OF_TIME','BAD_JUMP_DESTINATION','OUT_OF_MEMORY','PRECOMPILED_CONTRACT','STACK_TOO_SMALL','STACK_TOO_LARGE','ILLEGAL_OPERATION','JVM_STACK_OVER_FLOW','TRANSFER_FAILED','INVALID_CODE']);
  return failures.has(value) ? 'reported_failure' : 'unknown';
}
function statusOf(claims) {
  const known = new Set(claims.map(claim => claim.status).filter(status => status !== 'unknown'));
  return known.size > 1 ? 'conflicting' : known.size === 1 ? [...known][0] : 'unknown';
}
export function inspectTransaction(args) {
  checkIntegers(args);
  const raw = args.raw_json, data = raw.raw_data, info = args.receipt;
  const binding = raw.txID && info?.id ? raw.txID.toLowerCase() === info.id.toLowerCase() ? 'matches_supplied_txid' : 'mismatch' : 'unknown';
  let txidCheck = 'unknown';
  if (raw.txID && raw.raw_data_hex) txidCheck = createHash('sha256').update(Buffer.from(raw.raw_data_hex,'hex')).digest('hex') === raw.txID.toLowerCase() ? 'matches_supplied_raw_data_hex' : 'mismatch';
  const expiration = data.expiration === undefined ? null : BigInt(data.expiration);
  const time = args.observed_at_ms === undefined ? null : BigInt(args.observed_at_ms);
  const blockTime = args.block?.timestamp === undefined ? info?.blockTimeStamp : args.block.timestamp;
  const expiry = {expiration_ms:data.expiration ?? null,transaction_timestamp_ms:data.timestamp ?? null,observed_at_ms:args.observed_at_ms ?? null,expired_at_observation:expiration !== null && time !== null ? time >= expiration : 'unknown',timestamp_before_expiration:expiration !== null && data.timestamp !== undefined ? BigInt(data.timestamp) < expiration : 'unknown',included_before_expiration_candidate:expiration !== null && blockTime !== undefined ? BigInt(blockTime) < expiration : 'unknown',maximum_lifetime_and_node_acceptance:'unknown'};
  let refBytes = 'unknown', refHash = 'unknown';
  if (args.reference_block?.number !== undefined && data.ref_block_bytes !== undefined) refBytes = (BigInt(args.reference_block.number) & 65535n).toString(16).padStart(4,'0') === data.ref_block_bytes.toLowerCase() ? 'matches_supplied_reference' : 'mismatch';
  if (args.reference_block?.block_id !== undefined && data.ref_block_hash !== undefined) refHash = args.reference_block.block_id.slice(16,32).toLowerCase() === data.ref_block_hash.toLowerCase() ? 'matches_supplied_reference' : 'mismatch';
  const refConsistency = blockConsistency(args.reference_block);
  const tapos = {ref_block_bytes:data.ref_block_bytes ?? null,ref_block_hash:data.ref_block_hash ?? null,reference_number:args.reference_block?.number ?? null,low_16_bits:refBytes,block_id_bytes_8_to_15:refHash,reference_block_consistency:refConsistency,reference_match_candidate:refBytes === 'mismatch' || refHash === 'mismatch' || refConsistency === 'mismatch' ? false : refBytes !== 'unknown' && refHash !== 'unknown' && refConsistency !== 'unknown' ? true : 'unknown',node_window_and_reference_canonicality:'unknown'};
  const claims = [];
  if (info?.result !== undefined) claims.push({source:'receipt.result',value:info.result,status:classifyResult(info.result)});
  if (info?.receipt?.result !== undefined) claims.push({source:'receipt.receipt.result',value:info.receipt.result,status:classifyResult(info.receipt.result)});
  for (let i = 0; i < (raw.ret?.length ?? 0); i++) if (raw.ret[i].contractRet !== undefined) claims.push({source:'raw_json.ret/' + i + '/contractRet',value:raw.ret[i].contractRet,status:classifyResult(raw.ret[i].contractRet)});
  const blockNumber = info?.blockNumber ?? args.block?.number;
  const numbersAgree = info?.blockNumber !== undefined && args.block?.number !== undefined ? info.blockNumber === args.block.number : 'unknown';
  const blockCheck = blockConsistency(args.block), solidCheck = blockConsistency(args.solid);
  let covered = 'unknown';
  if (blockNumber !== undefined && args.solid?.view === 'solidified' && args.solid.same_chain === true && binding === 'matches_supplied_txid' && txidCheck !== 'mismatch' && numbersAgree !== false && blockCheck !== 'mismatch' && solidCheck !== 'mismatch') {
    covered = BigInt(blockNumber) <= BigInt(args.solid.number);
    if (blockNumber === args.solid.number && args.block?.block_id && args.solid.block_id && args.block.block_id.toLowerCase() !== args.solid.block_id.toLowerCase()) covered = 'unknown';
  }
  const resource = info?.receipt ?? {};
  const amounts = [];
  for (let i = 0; i < (data.contract?.length ?? 0); i++) {
    const contract = data.contract[i], value = contract.parameter.value;
    for (const field of ['amount','call_value','call_token_value']) if (value[field] !== undefined) amounts.push({contract_index:i,declared_type:contract.type,field,value:value[field],unit:field === 'call_value' || (field === 'amount' && contract.type === 'TransferContract') ? 'sun' : 'unknown_asset_base_units'});
  }
  const energy = {}, bandwidth = {};
  for (const field of ['energy_usage','origin_energy_usage','energy_usage_total','energy_penalty_total']) if (resource[field] !== undefined) energy[field] = resource[field];
  for (const field of ['net_usage']) if (resource[field] !== undefined) bandwidth[field] = resource[field];
  return {status:'observation',txid:raw.txID ?? null,txid_hash_check:txidCheck,raw_json_to_protobuf_equivalence:'unknown',receipt_binding:binding,tapos,expiry,execution:{status:binding === 'mismatch' || txidCheck === 'mismatch' ? 'unknown' : statusOf(claims),claims,meaning:'These are supplied execution-result fields, not broadcast acceptance or independent execution proof.'},inclusion:{block_number:blockNumber ?? null,receipt_block_context_agrees:numbersAgree,block_id_consistency:blockCheck},finality:{solid_view:args.solid?.view ?? 'unknown',solid_number:args.solid?.number ?? null,solid_block_id_consistency:solidCheck,within_supplied_solid_height_candidate:covered,consensus_verified:false,reason:'Height coverage relies on caller-supplied same-chain solidified context and matching receipt identity; ancestry and consensus are unverified.'},resources:{energy:{unit:'Energy',observed:energy},bandwidth:{unit:'Bandwidth points',observed:bandwidth},energy_fee_sun:resource.energy_fee ?? null,bandwidth_fee_sun:resource.net_fee ?? null,total_receipt_fee_sun:info?.fee ?? null,fee_limit_sun:data.fee_limit ?? null,pricing:'unknown; fee_limit is not a universal cap for every bandwidth, permission or special transaction fee'},amounts,contracts:(data.contract ?? []).map((contract,index) => ({index,declared_type:contract.type,permission_id:contract.Permission_id ?? null,permission_id_default_not_inferred:contract.Permission_id === undefined})),unknowns:['No signature verification, transaction construction, VM execution or broadcasting occurs.','TAPOS acceptance window, chain parameters, prices and block ancestry are unknown.','Missing receipt fields are unknown; protobuf defaults are not silently inserted.'],source_urls:[PROTOCOL,RESOURCES,CONTRACTS],source_limit:SOURCE_LIMIT};
}
