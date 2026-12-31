# artex-tron 0.2.0

Node 24 native ESM, Node built-ins only. This addon implements bounded, deterministic offline inspection of caller-supplied synthetic or sanitized data. Results are implementation candidates or observations, never vulnerability confirmation, signature authority, a node acceptance decision, or proof of consensus.

`tools.mjs` exports frozen `tools[]` definitions and `async execute(name, args, {signal} = {})`, with no server startup, filesystem reads, networking, model calls, compiler, VM, shell execution or dependency installation. Only `server.mjs` starts stdio through the shared runtime:

```js
import {serve} from '../../runtime/stdio.mjs';
import {tools, execute} from './tools.mjs';
await serve({name:'artex-tron',version:'0.2.0',tools,execute});
```

Import `tools.mjs` for catalog integration. `execute` returns plain JSON containing `module`, `version`, `mode`, `scope`, result data and explicit unknowns. Validation failures throw an error with code `INVALID_ARGUMENTS`; unknown tool, cancelled call and oversized output use `UNKNOWN_TOOL`, `MODULE_CANCELLED` and `OUTPUT_LIMIT`. The shared runtime returns a generic message and the uppercase code. Direct-call validation errors contain schema field names, so callers should expose the error code instead of displaying internals.

## Tools and input contract

All object shapes reject unknown keys at every modeled level. The exported schemas in `tools.mjs` are authoritative. Chain parameters and source file labels are explicitly bounded maps, not arbitrary extra properties. Numeric protocol values are canonical nonnegative decimal strings within signed int64 (`0` through `9223372036854775807`); threshold and weight must be positive. Permission ids and numeric operation type ids use safe JSON integers.

| Tool | Core input | Result and boundary |
| --- | --- | --- |
| `inspect_tron_address` | `{format,value}`, format exactly `base58check`, `hex21`, or `contract20` | Base58Check verifies the first four bytes of double SHA256 of a 21-byte payload, including `41`. `hex21` requires 21 bytes and `41`; both can return equivalent explicit representations. `contract20` accepts exactly 20 bytes and stays separate without inventing an account prefix. Optional lowercase `0x` is accepted for hex input. Bad checksum/length/prefix gives `valid:false`. Network is always unknown. |
| `review_tron_permissions` | `{permissions:{owner,active,witness},signers?,permission_id?,contract_type?}` | Owner id 0, witness id 1 or explicit `null`, active ids unique and at least 2. Each permission has `id`, positive string `threshold`, `keys:[{address:{format,value},weight}]`, and optional `operations`; active operations are required, exactly 32 bytes hex. Keys/signers use `hex21` or `base58check`. Uses unique declared identities and summed weights, not signature count. Duplicate keys make threshold arithmetic unknown; duplicate signers are never counted twice. |
| `inspect_tron_transaction` | `{raw_json,receipt?,block?,reference_block?,solid?,observed_at_ms?}` | Accepts a strict projection of JSON protocol fields, not an unrestricted node response. Separates supplied execution reports, block inclusion, expiry, TAPOS field comparisons, Energy, Bandwidth, fees and candidate solid-height coverage. No signing, transaction building, broadcast, execution or node request. |
| `review_tvm_source` | `{files?,abi?,raw_runtime_code?,context?}` with at least one of the first three | `files` is a map of relative labels to text, with no file access. `.sol` receives text heuristics with line numbers after comments/strings are masked. Other languages remain unsupported. ABI arrays are inventoried; runtime hex is hashed only. No compiler, import resolution, EVM opcode scanner, TVM VM or source/runtime equivalence claim. |
| `compare_tron_observations` | `{before,after}` | Each input requires `view:{kind,block_number?,block_id?}` with `kind` one of `latest`, `solidified`, `unknown`; optional `account:{address,balance?,permissions?}` and `parameters` map. Compares normalized permissions, balances, parameters and view metadata. Different accounts are skipped; missing snapshots remain unknown. No monitoring process or subscription. |

Permission `operations` follows the documented positional encoding: `byteIndex=floor(contract_type/8)`, `bitIndex=contract_type%8`, mask `1<<bitIndex`, least significant bit first within each byte. Numeric `contract_type` is explicit, 0–255. This module deliberately does not provide a current ContractType name table or infer activation from a set bit. Type identity, node revision, available operations and feature activation must be checked against the selected protocol revision. The complete mapping was not independently checked against a pinned protocol artifact in this implementation session. Selection feasibility is only a candidate based on declared signer addresses; actual signatures and target-chain acceptance remain unknown. Witness permission cannot sign normal transactions. AccountPermissionUpdate replaces the complete owner/witness/active structure: omitting an existing permission can remove it. The addon never emits or submits an update transaction.

Transaction JSON uses protocol spelling `raw_data`, `Permission_id`, `ref_block_bytes`, `ref_block_hash`, `expiration`, `timestamp`, `fee_limit`, `contract[].parameter.value`; the value projection includes `owner_address`, `to_address`, `contract_address`, `amount`, `call_value`, `call_token_value`, `token_id`, `asset_name`, `data`. The outer JSON allows `txID`, `visible`, `raw_data_hex` and `ret[].contractRet/fee`. Unsupported contract shapes and signature payloads are rejected instead of silently accepted. TransactionInfo-style `receipt` accepts `id`, `fee`, `blockNumber`, `blockTimeStamp`, `result`, `resMessage`, bounded `contractResult` and nested `receipt` resource fields (`result`, `energy_usage`, `energy_fee`, `origin_energy_usage`, `energy_usage_total`, `net_usage`, `net_fee`, `energy_penalty_total`). Missing protobuf fields are not replaced with implicit defaults.

`block` and `reference_block` accept `number`, `timestamp`, `block_id`. TAPOS compares the supplied reference height low 16 bits and block id bytes 8–15; this does not establish canonicality or a node acceptance window. If `txID` and `raw_data_hex` are both given, SHA256 binds those supplied bytes; JSON-to-protobuf equivalence remains unknown. `solid:{number,view,same_chain?,block_id?}` gives candidate height coverage only when the declared view is solidified, same-chain is explicitly true, transaction/receipt identity matches and no supplied block contradiction exists. Height coverage does not verify ancestry or consensus. A reported execution failure remains failure even within a supplied solid height. Current observation time is explicit; the tool does not read the wall clock. `fee_limit` is not treated as a universal total-fee guarantee.

Source patterns cover transaction-origin identity, delegate/external calls, block/time inputs, gas-to-resource assumptions, create/destroy operations, TRON resource operations, token value context and inline assembly. Every match is heuristic, with no parser, call graph, reachability or exploitability proof. A clean pattern result does not establish contract safety. TVM precompiles, CREATE/address rules, environmental fields, Energy and chain-parameter-gated features need separate revision-specific evidence. ABI-only, runtime-only, unsupported languages and unimplemented semantics return unknown/unsupported. `context` accepts `node_version`, `compiler_version`, and `chain_parameters`; these are caller declarations, not verification.

Observation permission order and key order are normalized before comparison. Composite permission changes are bounded digest summaries rather than raw key dumps. Missing map entries describe input coverage, not proven chain deletion. Latest and solidified view differences do not prove a causal state transition or compromise.

## Bounds and data handling

- Input JSON: 524,288 serialized UTF-8 bytes, at most 12,000 visited values, depth 16, 256 entries per object/array, and 262,144 UTF-8 bytes per string. A conservative preflight may reject inputs before the serialized byte ceiling. Arrays must be dense; plain and null-prototype objects are accepted. Prototype-related keys (`__proto__`, `constructor`, `prototype`), accessors, hidden properties, symbols, non-JSON values, cyclic structures, unsafe numbers and unknown schema keys are rejected.
- Output JSON: 65,536 UTF-8 bytes. Oversized results fail with `OUTPUT_LIMIT`; no unmarked truncation. Source candidates cap at 96 with an explicit omitted count; comparison changes cap at 128 with an explicit omitted count.
- Permissions: 8 active entries, 32 keys per permission, 32 declared signers. These are local analysis limits, not claims about target-chain limits.
- Source: 32 files, 196,608 aggregate UTF-8 bytes; 128 ABI entries, 32 parameters per list and tuple components through three nested levels; 65,536 runtime bytes. Unsupported deeper ABI shapes are rejected. File labels are at most 160 ASCII characters and cannot be absolute or contain traversal segments. No input label is ever opened.
- Transaction: 16 contracts/results, 32,768 call-data bytes, 1,024 transaction memo bytes; 64-byte maximum address text, 32-byte identifiers and fixed TAPOS byte lengths.
- Comparison: 64 explicitly named chain parameters per input, as int64 decimal strings, booleans or null. All changes retain unknown coverage/causality semantics.

Use public, synthetic or sanitized snapshots only. The scope field records the accepted input contract; it does not certify that the caller actually sanitized their data. No secrets are read or requested by this addon. Test fixtures are synthetic payloads and block contexts. A syntactically valid address or transaction does not prove a live target exists.

## Source basis and limitations

The local multi-chain research summary dated 2026-12-11 was read as research material only; it was not treated as a live account, deployment, network or verified chain snapshot. The summary identified these official source locations:

- [TRON protocol messages and ContractType](https://github.com/tronprotocol/protocol/blob/master/core/Tron.proto)
- [Account representation](https://github.com/tronprotocol/documentation-en/blob/master/docs/mechanism-algorithm/account.md)
- [Permissions, thresholds, operations and replacement semantics](https://github.com/tronprotocol/documentation-en/blob/master/docs/mechanism-algorithm/multi-signatures.md)
- [Resource model](https://github.com/tronprotocol/documentation-en/blob/master/docs/mechanism-algorithm/resource.md)
- [TVM and contract documentation](https://github.com/tronprotocol/documentation-en/blob/master/docs/contracts/contract.md)
- [TRON Solidity compiler repository](https://github.com/tronprotocol/solidity)

These URLs identify mutable branches/repositories, not pinned commits. They were not fetched in this offline implementation session. Outputs include explicit source URLs and a source limitation, not unresolved workspace-only research identifiers. No statement here establishes current deployment behavior, chain parameters, signature validity, TVM/EVM equivalence or a confirmed vulnerability.

## Verification

From the repository root with Node 24:

```sh
node --test test/tron/*.test.mjs
```

The suite uses Node built-ins and synthetic inputs only: known double-SHA256 vector and 40 deterministic address round trips, invalid checksum/length/prefix, positive and insufficient signer weight, duplicate keys/signers, bitmap byte boundaries, witness selection, int64 limits, TAPOS mismatches, expired observations, failed/conflicting execution, missing context, latest/solidified separation, source comment/string masking, unsupported inputs, strict nested-key/prototype/getter/cycle limits, output bounds, cancellation and shared-runtime stdio dispatch.
