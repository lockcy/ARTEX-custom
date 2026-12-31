import { createHash } from 'node:crypto';
import { decodeBech32 } from './bech32.mjs';
import { fail, has, decodeBase64, LIMITS, stable } from './validation.mjs';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const scope = { input_scope: 'caller_supplied_data_only', chain_state_verified: false };
const evidence = (path, value, reason) => ({ path, value, reason });
export function inspectProfile(input) {
  const capabilities = Object.fromEntries(['cosmos_sdk', 'cosmwasm', 'evm', 'ibc'].map(k => [k, { status: 'unknown', evidence: [] }]));
  const mark = (kind, path, value, reason) => { capabilities[kind].status = 'indicated'; capabilities[kind].evidence.push(evidence(path, value, reason)); };
  const modules = [], versions = input.versions ?? {};
  for (const [i, item] of (input.application?.modules ?? []).entries()) modules.push({ name: item.name, version: item.version ?? null, path: '$.application.modules[' + i + ']' });
  for (const name of Object.keys(input.genesis?.app_state ?? {})) modules.push({ name, version: null, path: '$.genesis.app_state.' + name });
  for (const module of modules) {
    const name = module.name.toLowerCase();
    if (/^(auth|authz|bank|staking|slashing|distribution|gov|mint|feegrant|group|upgrade|params|crisis|consensus|genutil|vesting)$/.test(name) || /^(cosmos-sdk|github[.]com\/cosmos\/cosmos-sdk)(\/|$)/.test(name)) mark('cosmos_sdk', module.path, module.name, 'recognized_sdk_module_name');
    if (/^(wasm|cosmwasm|wasmd)$/.test(name) || /^github[.]com\/cosmwasm\/wasmd(\/|$)/.test(name)) mark('cosmwasm', module.path, module.name, 'recognized_wasm_module_name');
    if (/^(evm|feemarket|ethermint|evmos)$/.test(name) || /^github[.]com\/(evmos\/(ethermint|evmos)|cosmos\/evm)(\/|$)/.test(name)) mark('evm', module.path, module.name, 'recognized_evm_module_name');
    if (/^(ibc|ibcfee|transfer|interchainaccounts|ica|ibc[-_]v2)$/.test(name) || /^github[.]com\/cosmos\/ibc-go(\/|$)/.test(name)) mark('ibc', module.path, module.name, 'recognized_ibc_module_name');
  }
  for (const [key, kind] of Object.entries({ cosmos_sdk: 'cosmos_sdk', wasmd: 'cosmwasm', wasmvm: 'cosmwasm', ibc_go: 'ibc', evm: 'evm' })) if (has(versions, key)) mark(kind, '$.versions.' + key, versions[key], 'explicit_version_declaration');
  if (input.application?.cosmos_sdk_version) mark('cosmos_sdk', '$.application.cosmos_sdk_version', input.application.cosmos_sdk_version, 'explicit_sdk_version_declaration');
  const addresses = (input.addresses ?? []).map((item, i) => ({ role: item.role, ...decodeBech32(item.address, '$.addresses[' + i + '].address', input.bech32_prefixes?.[item.role]) }));
  const chainIds = [];
  if (input.chain_id) chainIds.push({ path: '$.chain_id', value: input.chain_id });
  if (input.genesis?.chain_id) chainIds.push({ path: '$.genesis.chain_id', value: input.genesis.chain_id });
  return { ...scope, capabilities, chain_ids: chainIds, chain_id_consistency: chainIds.length < 2 ? 'unknown' : chainIds[0].value === chainIds[1].value ? 'matches_supplied_fields' : 'mismatch', application: input.application ?? null, versions, modules, bech32_prefixes: input.bech32_prefixes ?? null, addresses, unknowns: ['module_inventory_may_be_partial', 'module_names_and_versions_are_declarations_not_runtime_verification', 'no_missing_capability_is_assumed_absent', 'rpc_consensus_and_chain_compatibility_not_verified'] };
}
export function inspectCoins(coins, path = '$.funds') {
  const seen = new Set();
  return coins.map((coin, i) => {
    if (/\s|[\u0000-\u001f\u007f]/.test(coin.denom)) fail('denom must not contain whitespace/control characters', path + '[' + i + '].denom');
    if (seen.has(coin.denom)) fail('duplicate denom makes supplied balances ambiguous', path + '[' + i + '].denom'); seen.add(coin.denom);
    const kind = /^ibc\/[A-Fa-f0-9]{64}$/.test(coin.denom) ? 'ibc_hash_denom' : coin.denom.startsWith('factory/') ? 'token_factory_denom_candidate' : 'native_denom_string';
    return { ...coin, kind, unit: 'base_units_as_supplied', asset_identity: 'chain_scoped_unknown', ...(kind === 'ibc_hash_denom' ? { original_denom_and_trace: 'unknown' } : {}) };
  });
}
export function inspectContract(input) {
  const address = decodeBech32(input.address, '$.address', input.expected_prefix), addresses = [];
  for (const name of ['code_info', 'contract_info']) if (input[name]?.creator) addresses.push({ role: name + '.creator', ...decodeBech32(input[name].creator, '$.' + name + '.creator') });
  const info = input.contract_info, code = input.code_info, admin = info && has(info, 'admin') ? info.admin === null ? { status: 'unset_in_supplied_snapshot', address: null } : { status: 'set_in_supplied_snapshot', address: decodeBech32(info.admin, '$.contract_info.admin') } : { status: 'unknown', address: null };
  const permission = code?.instantiate_permission;
  if (permission) {
    const values = permission.addresses ?? [], seen = new Set();
    for (const [i, value] of values.entries()) { const decoded = decodeBech32(value, '$.code_info.instantiate_permission.addresses[' + i + ']'); if (seen.has(decoded.address)) fail('duplicate instantiate permission address', '$.code_info.instantiate_permission.addresses'); seen.add(decoded.address); }
    if (permission.permission !== 'AnyOfAddresses' && values.length) fail('addresses require AnyOfAddresses permission', '$.code_info.instantiate_permission');
    if (permission.permission === 'AnyOfAddresses' && !values.length) fail('AnyOfAddresses requires a non-empty explicit address list', '$.code_info.instantiate_permission');
  }
  const history = (input.history ?? []).map((entry, index) => ({ ...entry, input_index: index, ...(has(entry, 'msg') ? { msg_sha256: digest(stable(entry.msg)) } : {}) }));
  const migrations = history.filter(x => x.operation === 'migrate').map(x => ({ input_index: x.input_index, code_id: x.code_id, position: x.updated ?? null }));
  const codeIds = code && info ? code.code_id === info.code_id ? 'matches' : 'mismatch' : 'unknown';
  const checksumMatch = code?.checksum && input.artifact_checksum ? code.checksum.toLowerCase() === input.artifact_checksum.toLowerCase() : 'unknown';
  const funds = has(input, 'funds') ? inspectCoins(input.funds) : null;
  const denomMetadata = input.denom_metadata ?? [], seenBases = new Set();
  for (const item of denomMetadata) { if (seenBases.has(item.base)) fail('duplicate base denom metadata', '$.denom_metadata'); seenBases.add(item.base); }
  return { ...scope, address, related_addresses: addresses, code_info: code ?? null, contract_info: info ?? null, code_id_consistency: codeIds, checksum_match: checksumMatch, checksum_scope: 'comparison_of_supplied_hex_only_no_artifact_loaded', admin, migration: { supplied_migration_records: migrations, wasm_migrate_export: 'unknown', authority_and_governance_rules: 'unknown', can_migrate: 'unknown' }, history: has(input, 'history') ? history : null, funds, denom_metadata: denomMetadata, funds_policy: 'exact_denom_strings_never_sum_or_convert_unlike_denoms; native_Coin_is_not_a_CW20_balance', unknowns: ['history_may_be_partial_or_out_of_order', 'contract_execution_and_storage_not_observed', 'admin_identity_and_chain_migration_rules_not_verified', 'denom_display_metadata_is_caller_declared'] };
}
function compareHeight(a, b) { const ar = BigInt(a.revision_number), br = BigInt(b.revision_number); if (ar !== br) return ar < br ? -1 : 1; const ah = BigInt(a.revision_height), bh = BigInt(b.revision_height); return ah === bh ? 0 : ah < bh ? -1 : 1; }
function binarySummary(value, path) { const bytes = decodeBase64(value, path, 65536, true); return { byte_length: bytes.length, sha256: digest(bytes) }; }
export function inspectIbc(input) {
  const packet = input.packet, client = input.client, context = input.observation_context, trust = input.trust_context, unknowns = ['proof_not_verified', 'ics23_not_implemented', 'light_client_consensus_and_relayers_not_verified'];
  if (packet) {
    const classic = ['source_port', 'source_channel', 'destination_port', 'destination_channel', 'timeout_height'], v2 = ['source_client', 'destination_client'];
    for (const name of input.protocol === 'classic' ? v2 : classic) if (has(packet, name)) fail('field belongs to the other IBC protocol representation', '$.packet.' + name);
  }
  const packetData = packet?.data_base64 !== undefined ? binarySummary(packet.data_base64, '$.packet.data_base64') : null;
  const ack = input.acknowledgement ? { ...binarySummary(input.acknowledgement.data_base64, '$.acknowledgement.data_base64'), declared_result: input.acknowledgement.result ?? 'unknown', semantic_result: 'unknown_payload_not_decoded' } : null;
  const proof = input.proof ? { ...binarySummary(input.proof.proof_base64, '$.proof.proof_base64'), height: input.proof.height ?? null, declared_kind: input.proof.kind ?? 'unknown', verification: 'not_performed' } : null;
  const completeAnchor = Boolean(trust?.trusted_height && trust.trusted_root_hex && trust.counterparty_chain_id);
  if (!completeAnchor) unknowns.push('missing_or_incomplete_trust_anchor');
  else unknowns.push('supplied_trust_anchor_not_authenticated');
  let chainBinding = 'unknown';
  if (trust?.counterparty_chain_id && context?.chain_id) { chainBinding = trust.counterparty_chain_id === context.chain_id ? 'matches_supplied_strings' : 'mismatch'; if (chainBinding === 'mismatch') unknowns.push('context_chain_does_not_match_counterparty'); }
  const arithmeticAllowed = chainBinding === 'matches_supplied_strings';
  const heightThreshold = packet?.timeout_height, timestampThreshold = packet?.timeout_timestamp_ns;
  let byHeight = { status: input.protocol === 'v2' ? 'not_applicable_v2' : 'unknown', reached: null }, byTimestamp = { status: 'unknown', reached: null };
  if (input.protocol === 'classic' && heightThreshold) {
    if (heightThreshold.revision_height === '0') byHeight = { status: 'disabled_by_zero_height', reached: false };
    else if (context?.height && arithmeticAllowed) byHeight = { status: 'compared_supplied_height', reached: compareHeight(context.height, heightThreshold) >= 0 };
  }
  if (timestampThreshold !== undefined) {
    if (timestampThreshold === '0') byTimestamp = { status: 'disabled_by_zero_timestamp', reached: false };
    else if (context?.timestamp_ns && arithmeticAllowed) byTimestamp = { status: 'compared_supplied_nanoseconds', reached: BigInt(context.timestamp_ns) >= BigInt(timestampThreshold) };
  }
  if (!arithmeticAllowed) unknowns.push('timeout_context_chain_binding_missing_or_mismatched');
  const operands = input.protocol === 'v2' ? [byTimestamp] : [byHeight, byTimestamp];
  const reached = operands.some(x => x.reached === true) ? true : operands.every(x => x.reached === false) ? false : null;
  let trustingPeriod = { status: 'unknown', elapsed_ns: null, expired: null };
  if (client?.trusting_period_ns !== undefined && client.consensus_timestamp_ns !== undefined && context?.timestamp_ns !== undefined && arithmeticAllowed) {
    const delta = BigInt(context.timestamp_ns) - BigInt(client.consensus_timestamp_ns);
    trustingPeriod = delta < 0n ? { status: 'observation_before_consensus_time', elapsed_ns: null, expired: null } : { status: 'arithmetic_only_on_supplied_nanoseconds', elapsed_ns: delta.toString(), expired: delta >= BigInt(client.trusting_period_ns) };
  }
  const missing = packet ? (input.protocol === 'classic' ? ['sequence', 'source_port', 'source_channel', 'destination_port', 'destination_channel'] : ['sequence', 'source_client', 'destination_client', 'timeout_timestamp_ns']).filter(k => !has(packet, k)) : ['packet'];
  if (missing.length) unknowns.push('partial_packet_observation');
  return { ...scope, protocol: input.protocol, client: client ?? null, packet: packet ? { ...Object.fromEntries(Object.entries(packet).filter(([key]) => key !== 'data_base64')), data: packetData } : null, packet_missing_fields: missing, acknowledgement: ack, proof, trust_anchor: { status: completeAnchor ? 'supplied_unverified' : 'missing_or_incomplete', context: trust ?? null }, context_chain_binding: chainBinding, observation_context: context ?? null, timeout: { by_height: byHeight, by_timestamp: byTimestamp, threshold_reached_in_supplied_context: reached, declared_observation: input.timeout_observation ?? null, protocol_valid_timeout: 'unknown_no_proof_or_consensus_verification' }, client_trusting_period: trustingPeriod, unknowns };
}
