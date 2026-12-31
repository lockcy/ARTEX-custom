# Cosmos offline adapter v0.2.0

This module uses native Node.js 24+ ESM and Node builtins only. Import `tools` and `execute` from [index.mjs](./index.mjs); importing it does not start stdio. [server.mjs](./server.mjs) calls the repository's shared `serve` runtime with `artex-cosmos`, version `0.2.0`.

`await execute(name, args, { signal }?)` returns plain bounded JSON. Invalid arguments throw `CosmosInputError` with uppercase `code` and a diagnostic `path`; the shared stdio runtime only exposes a safe code and generic message. There are no path-reading, network, model, Cargo, Go, shell, Docker or WSL operations in the adapter. Source map keys are virtual labels, never filenames to open.

| Tool | Explicit input | Supported result | Unknown / unsupported |
| --- | --- | --- | --- |
| inspect_cosmos_profile | chain_id; genesis with chain_id, initial_height, app_state map; application name/version/cosmos_sdk_version/modules; versions; bech32_prefixes; addresses | Independently classify SDK, CosmWasm, EVM and IBC indications with input paths; compare supplied chain IDs; decode addresses | Empty input leaves all capabilities unknown. Chain IDs, names and prefixes alone do not establish capabilities. Module/version declarations are not runtime proof; missing modules do not prove absence. |
| inspect_cosmwasm_contract | address; code_info; contract_info; history; artifact_checksum; funds; denom_metadata | Bech32 address checks; exact code ID/checksum comparisons; explicit set/null/missing admin; supplied migrations; exact denom base-unit balances | No chain/artifact retrieval. Admin does not establish migration eligibility. Migrate export, governance rules, complete ordered history and contract execution remain unknown. |
| inspect_wasm_artifact | wasm_base64; optional expected_checksum | SHA-256 of supplied bytes; finite real Wasm v1 envelope and interface parser described below | No loading, compilation, interpretation or execution. Module validity, CosmWasm ABI and runtime behavior always unknown. Unsupported grammar or parser budgets return unsupported with null interfaces. |
| review_cosmos_source | files map of virtual relative .go/.rs labels to source strings | SHA-256 per file; line/excerpt evidence for signer/validation, keeper, named Wasm entrypoint, permission and reply-mode candidates | Heuristic lexer/patterns only. No AST, type/import/macro resolution, dataflow or compilation. Presence or absence never confirms a vulnerability or authorization correctness. |
| inspect_ibc_observation | protocol classic or v2; client, packet, acknowledgement, proof, trust_context, observation_context, timeout_observation | Byte hashes, explicit state/height/ack declarations; exact height/nanosecond threshold arithmetic when supplied chain strings match | No proof, consensus, light-client or ICS23 verification. No trust anchor means missing/incomplete; a supplied anchor remains unauthenticated. Ack payload semantic result and protocol-valid timeout stay unknown. |
| compare_cosmos_observations | before/after with profile, contract, accounts, context | Deterministic JSON Pointer changes; account matching by normalized Bech32; exact per-denom signed balance deltas when present on both sides | Missing fields, accounts or denoms are unobserved, never implicit zero or confirmed deletion. Snapshot order/completeness, causal explanation and finality are unknown. |

The exact key whitelist and tool descriptions are exported from [schemas.mjs](./schemas.mjs). Unknown control keys are rejected at every typed object level. Only explicit opaque data slots (genesis app_state module payloads and history msg) allow application-defined JSON keys; these remain data and cannot trigger actions.

## Integer, address and funds handling

All u64/u128 fields require canonical unsigned decimal **strings**, reject leading zeros and values above their bit limit, and preserve every digit. Balance deltas use BigInt internally and return signed decimal strings. JSON numbers are not accepted for typed integer fields; unsafe integers are rejected even inside opaque data.

The strict BIP-173 Bech32 decoder checks printable HRP, length 8–90, mixed case, charset, checksum and canonical 5-to-8-bit padding. All uppercase is accepted and normalized. Bech32m is unsupported. The decoded byte length is reported, including non-20-byte payloads; checksum validity does not establish an account/contract identity or chain ownership. Explicit expected prefixes are checked without inferring a prefix from the chain name.

Funds are arrays of unique exact `{denom,amount}` pairs, with u128 amounts. Unlike denom strings are never summed or converted. An `ibc/<64 hex>` denomination is a hash-denom observation with unknown trace/original asset. Factory denom detection is a candidate based on its prefix. Native Coin balances do not represent CW20 balances. Display/exponent metadata is caller supplied and is never used to silently rescale funds.

## Finite Wasm grammar

Input is canonical padded base64, at most **393,216 decoded bytes (384 KiB)**. The parser checks the 8-byte magic/version header; u32 LEB128 width/overflow; bounded section lengths, standard section order and uniqueness; and fatal UTF-8 names. It reads numeric function types `i32/i64/f32/f64`, function imports/type indices, funcref table declarations, memory32 min/max, imported numeric globals, function/table/memory/global export declarations, and start function declaration/signature. It checks parsed function/type/export indices where declarations are covered, duplicate export names, function/code counts, and code-body size framing.

Code body instructions, locals, global initializers, element/data segments, constant expressions and data-count semantics are **not decoded or validated**. Global export index validity is marked unknown because the global section is unparsed. Custom section names are read; their payloads are opaque. Interface names such as execute/migrate are only CosmWasm entrypoint candidates, not verified ABI support. A deliberately malformed instruction body can therefore be framed as `status: parsed` while `module_validity: unknown` remains explicit.

Unsupported versions, section IDs, type forms/value types (SIMD/reference/GC), memory64/shared memory flags and proposal-specific constructs produce `status: unsupported`, `interface_coverage: unknown`, `imports: null`, `exports: null`, plus digest/header and observed section directory coverage. Parser limits are 128 sections, 1,024 entries per section, 2,048 total parsed entries, 512 name bytes, 64 parameters and 16 results per function type. Budget stops never report a partial interface as complete. Malformed fields in the supported grammar throw `INVALID_WASM`; unsupported branches are not fully validated.

## IBC interpretation

Classic packets use source/destination port/channel, sequence, timeout_height and timeout_timestamp_ns. v2 packets use source/destination client, sequence and timeout_timestamp_ns; classic routing/height keys are rejected in v2 and client routing keys are rejected in classic. v2 payload arrays and application-defined payload schemas are not parsed. Partial packet observations are accepted and listed as missing fields.

Both timestamps and trusting periods are explicit nanosecond strings. Classic height comparisons use the ordered revision_number/revision_height pair. Height zero disables that height timeout; timestamp zero disables that timestamp timeout in this observation representation. Comparisons require observation_context.chain_id to equal trust_context.counterparty_chain_id. This is a comparison of supplied strings, not authenticated chain binding. Missing operands give unknown. Trusting-period expiration is arithmetic on caller-provided time values only. Proof and ack bytes are hashed, never interpreted as a valid proof or confirmed application success.

## Bounds

The independent direct-call validator limits depth to 24, traversal nodes to 24,000, each object to 512 own keys, each key to 256 bytes, arrays to 2,048 items, and total estimated input bytes to 1.5 MiB. It rejects prototype-related keys, accessors, symbols, cycles, holes, custom object prototypes and non-JSON values. Typed object arrays/maps usually have smaller schema limits. Each opaque data value is limited to 64 KiB serialized bytes. The shared transport applies its own potentially tighter frame/string limits before executing the adapter.

Source is limited to 64 files, 64 KiB per file and 256 KiB total. Candidate output caps at 256 findings and 1,024 function declarations (128 per file), with explicit omitted counts. Snapshot comparison caps at 512 changes with omitted counts. IBC packet/ack/proof byte fields cap at 64 KiB decoded each. Serialized tool results cap at 750,000 bytes; large unsupported input/output requests are rejected instead of silently truncated. No output can establish completeness beyond its explicit supplied-data and parser coverage.

## Examples and tests

```js
import { execute } from './index.mjs';

const profile = await execute('inspect_cosmos_profile', {
  chain_id: 'local-1',
  genesis: { chain_id: 'local-1', initial_height: '1', app_state: { bank: {}, wasm: {} } },
  versions: { cosmos_sdk: '0.50.10', wasmd: '0.53.0' },
  bech32_prefixes: { account: 'cosmos', contract: 'wasm' }
});
// SDK/Wasm indicated; EVM/IBC unknown, no network or files read.

const artifact = await execute('inspect_wasm_artifact', {
  wasm_base64: 'AGFzbQEAAAA='
});
// Empty v1 header: finite interface parsed, module validity unknown.

const ibc = await execute('inspect_ibc_observation', {
  protocol: 'v2',
  packet: { sequence: '9007199254740993', source_client: 'a', destination_client: 'b', timeout_timestamp_ns: '0' }
});
// No trust anchor supplied; no proof verification claimed.
```

From the repository root:

```text
node --test test/cosmos/*.test.mjs
node modules/web3-cosmos/server.mjs
```

The tests cover positive and negative schema/parser cases, generated Bech32 byte lengths and checksum mutations, exact integer extrema, unlike denoms, null/unknown admin, unsupported Wasm grammars and budgets, missing IBC trust anchors, comment/string filtering, bounded output, snapshot omissions, and a real stdio initialization/list/call with safe error handling. The test fixture Wasm encoder only builds byte arrays; no Wasm engine is loaded.
