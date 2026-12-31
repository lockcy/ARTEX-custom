import { objectSchema as obj, stringSchema as str, arraySchema as arr, uintSchema as uint, jsonSchema as json, LIMITS } from './validation.mjs';
const enumeration = values => ({ type: 'string', enum: values });
const nullable = schema => ({ anyOf: [schema, { type: 'null' }] });
const map = (value, maxProperties = 128, names = str(128)) => ({ type: 'object', additionalProperties: value, maxProperties, propertyNames: names });
const prefix = str(40, { pattern: '^[a-z][a-z0-9]*$' });
const checksum = str(64, { pattern: '^[a-fA-F0-9]{64}$' });
export const addressSchema = str(90);
export const coinSchema = obj({ denom: str(256), amount: uint(128) }, ['denom', 'amount']);
export const heightSchema = obj({ revision_number: uint(), revision_height: uint() }, ['revision_number', 'revision_height']);
const moduleSchema = obj({ name: str(128), version: str(128) }, ['name']);
export const profileSchema = obj({
  chain_id: str(128),
  genesis: obj({ chain_id: str(128), genesis_time: str(128), initial_height: uint(), app_hash: str(256, { minLength: 0 }), app_state: map(json) }),
  application: obj({ name: str(128), version: str(128), cosmos_sdk_version: str(128), modules: arr(moduleSchema) }),
  versions: obj({ cosmos_sdk: str(128), wasmd: str(128), wasmvm: str(128), ibc_go: str(128), cometbft: str(128), evm: str(128) }),
  bech32_prefixes: obj({ account: prefix, validator: prefix, consensus: prefix, contract: prefix }),
  addresses: arr(obj({ role: enumeration(['account', 'validator', 'consensus', 'contract']), address: addressSchema }, ['role', 'address']), 64)
});
const position = obj({ block_height: uint(), tx_index: uint() });
export const contractSchema = obj({
  address: addressSchema, expected_prefix: prefix,
  code_info: obj({ code_id: uint(), creator: addressSchema, checksum, instantiate_permission: obj({ permission: enumeration(['Nobody', 'Everybody', 'AnyOfAddresses', 'Unspecified']), addresses: arr(addressSchema, 64) }, ['permission']) }, ['code_id']),
  contract_info: obj({ code_id: uint(), creator: addressSchema, admin: nullable(addressSchema), label: str(256, { minLength: 0 }), created: position, ibc_port_id: str(128) }, ['code_id']),
  history: arr(obj({ operation: enumeration(['init', 'migrate', 'genesis']), code_id: uint(), updated: position, msg: json }, ['operation', 'code_id']), 128),
  artifact_checksum: checksum,
  funds: arr(coinSchema, 128),
  denom_metadata: arr(obj({ base: str(256), display: str(256), exponent: uint() }, ['base', 'display', 'exponent']), 128)
}, ['address']);
export const wasmSchema = obj({ wasm_base64: str(Math.ceil(LIMITS.wasmBytes / 3) * 4), expected_checksum: checksum }, ['wasm_base64']);
export const sourceSchema = obj({ files: map(str(LIMITS.sourceBytes, { minLength: 0 }), LIMITS.files, str(240)) }, ['files']);
const contextSchema = obj({ chain_id: str(128), height: heightSchema, timestamp_ns: uint() });
export const ibcSchema = obj({
  protocol: enumeration(['classic', 'v2']),
  client: obj({ id: str(128), type: str(128), state: enumeration(['active', 'frozen', 'expired', 'unknown']), latest_height: heightSchema, trusting_period_ns: uint(), consensus_timestamp_ns: uint() }, ['id']),
  packet: obj({ sequence: uint(), source_port: str(128), source_channel: str(128), destination_port: str(128), destination_channel: str(128), source_client: str(128), destination_client: str(128), timeout_height: heightSchema, timeout_timestamp_ns: uint(), data_base64: str(87384, { minLength: 0 }) }),
  acknowledgement: obj({ data_base64: str(87384, { minLength: 0 }), result: enumeration(['success', 'error', 'unknown']) }, ['data_base64']),
  proof: obj({ proof_base64: str(87384), height: heightSchema, kind: enumeration(['membership', 'non_membership', 'unknown']) }, ['proof_base64']),
  trust_context: obj({ trusted_height: heightSchema, trusted_root_hex: checksum, counterparty_chain_id: str(128), context: str(1024) }),
  observation_context: contextSchema,
  timeout_observation: obj({ reached: { type: 'boolean' }, context: str(512) }, ['reached'])
}, ['protocol']);
export const accountSchema = obj({ address: addressSchema, account_number: uint(), sequence: uint(), balances: arr(coinSchema, 128), public_key_type: str(128) }, ['address']);
const snapshotSchema = obj({ profile: profileSchema, contract: contractSchema, accounts: arr(accountSchema, 128), context: contextSchema });
export const compareSchema = obj({ before: snapshotSchema, after: snapshotSchema }, ['before', 'after']);
export const tools = [
  { name: 'inspect_cosmos_profile', description: 'Classify explicit offline chain/genesis/application/module/version evidence into Cosmos SDK, CosmWasm, EVM and IBC capability candidates; missing evidence stays unknown. Decode supplied Bech32 checksums without assuming account byte length.', inputSchema: profileSchema },
  { name: 'inspect_cosmwasm_contract', description: 'Inspect supplied CosmWasm code_info, contract_info, history, checksums, admin and exact-denom funds. No chain lookup, execution, or admin identity verification.', inputSchema: contractSchema },
  { name: 'inspect_wasm_artifact', description: 'Parse a bounded caller-supplied base64 Wasm v1 envelope and finite type/import/function/table/memory/export sections without loading or executing it. Unsupported types remain unknown; code and proof of validity are not verified.', inputSchema: wasmSchema },
  { name: 'review_cosmos_source', description: 'Review a caller-supplied Go/Rust files map for heuristic signer, keeper, CosmWasm permission/entrypoint/reply candidates with line evidence. This is not compilation or vulnerability confirmation.', inputSchema: sourceSchema },
  { name: 'inspect_ibc_observation', description: 'Inspect explicit classic or v2 IBC client/packet/ack/timeout/height/trust context. Compare supplied height/time only; never verify proofs, light clients or ICS23.', inputSchema: ibcSchema },
  { name: 'compare_cosmos_observations', description: 'Compare two bounded explicit profile/contract/account snapshots with exact decimal strings and denom-specific balance deltas. Omitted data is unobserved, not zero or verified removal.', inputSchema: compareSchema }
];
