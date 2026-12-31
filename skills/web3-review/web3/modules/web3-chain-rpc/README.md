# Fixed read-only chain RPC adapters

This module provides four optional logical MCP instances. Each instance imports
only native Node.js modules and exposes one tool through the shared stdio runtime.
Importing the tool metadata does not resolve DNS, open sockets, start a server or
read an endpoint. No endpoint is configured by default. An operator must enable
the corresponding logical instance and supply its environment variable.

| Instance argument | Tool | Operator environment variable |
| --- | --- | --- |
| `--chain=solana` | `solana_rpc_read` | `WEB3_SOLANA_RPC_URL` |
| `--chain=tron` | `tron_rpc_read` | `WEB3_TRON_RPC_URL` |
| `--chain=cosmos` | `cosmos_rpc_read` | `WEB3_COSMOS_RPC_URL` |
| `--chain=comet` | `comet_rpc_read` | `WEB3_COMET_RPC_URL` |

Run the server with Node.js 24+ and exactly one instance argument, for example
`node modules/web3-chain-rpc/server.mjs --chain=solana`. The server uses
`serve({ name, version, tools, execute })` from the repository stdio runtime.
The metadata module exports `tools[]`, `async execute(name, args, {signal})`,
and a trusted-code executor/transport factory for offline tests. Dependency
injection is never available through tool arguments.

## Operation allowlists

Arguments use an `operation` enum with operation-specific fields. Unknown fields,
methods, paths, URLs, headers, and unsupported operations are rejected before any
network dependency is invoked. Each call performs one request, without automatic
pagination, retries or JSON-RPC batching.

| Chain | Operations and supported fields |
| --- | --- |
| Solana | `get_balance(address, commitment?)`, `get_account_info(address, commitment?)`, `get_multiple_accounts(addresses, commitment?)`, `get_token_account_balance(address, commitment?)`, `get_signatures_for_address(address, limit?, before?, until?, commitment?)`, `get_signature_statuses(signatures)`, `get_slot(commitment?)`, `get_block_height(commitment?)`, `get_latest_blockhash(commitment?)`, `get_transaction(signature, commitment?)` |
| TRON | `get_account(address, view?)`, `get_contract(address, view?)`, `get_transaction_info(txid, view?)`, `get_latest_blocks(count?, view?)` |
| Cosmos REST | `node_info`, `block(height?)`, `balances(address, limit?, page_key?)`, `account(address)`, `contract_info(address)`, `code_info(code_id)` |
| CometBFT | `status`, `block(height?)`, `commit(height?)`, `validators(height?, page?, per_page?)`, `abci_info` |

Solana commitments are `confirmed` or `finalized` (default). Public keys must
decode from Base58 to exactly 32 bytes; signatures to 64 bytes. Account reads
request a zero-length data slice. Status reads disable historical transaction
search. Transaction reads return bounded metadata, fees and balance changes;
they omit messages, instructions, transaction input and logs.

TRON `view` is explicitly `wallet` or `walletsolidity` (default). Both are
POST APIs restricted to `getaccount`, `getcontract`,
`gettransactioninfobyid` and `getblockbylatestnum` under that fixed prefix.
Addresses accept 21-byte hexadecimal with the `41` network prefix or valid
Base58Check with the same prefix. Transaction IDs must be exactly 32-byte hex.
Provider/node versions may not expose every walletsolidity read route; an HTTP
or JSON error is returned without fallback to a different view. Contract reads
return metadata without ABI or bytecode. Transaction receipts omit contract
results, logs and payloads. Latest blocks return headers and transaction counts.

Cosmos REST routes are fixed to `/cosmos/base/tendermint/v1beta1/node_info`,
`/cosmos/base/tendermint/v1beta1/blocks/{height|latest}`,
`/cosmos/bank/v1beta1/balances/{address}`,
`/cosmos/auth/v1beta1/accounts/{address}`,
`/cosmwasm/wasm/v1/contract/{address}`, and
`/cosmwasm/wasm/v1/code/{code_id}`. Only lowercase Bech32 with a valid checksum
and a decoded address length of 20 or 32 bytes is supported. Other Cosmos address
formats and lengths are explicitly unsupported. All dynamic segments are both
validated and encoded. Heights/code IDs accept decimal strings or safe integer
inputs, from 1 through signed 64-bit maximum. Bank pagination forwards only a
bounded canonical Base64 key; count_total is always false. Account response
support is limited to BaseAccount and common nested base_account layouts.
CosmWasm returns contract/code metadata and omits Wasm bytes. Smart queries,
raw state, arbitrary ABCI queries and application-defined query schemas are not
supported in this release.

CometBFT uses a fixed JSON-RPC method allowlist and decimal-string heights.
Commits return header and commit metadata without signature arrays. Validator
pages omit public keys; node status omits listening/RPC addresses. Generic
`abci_query` is not exposed because no application-specific path/data allowlist
has been defined. No debug, admin, key, signing, broadcast, simulate, execution,
transaction search, full-state traversal or arbitrary contract-call operations
are available.

## Network and resource boundary

Endpoints are operator-supplied HTTPS origins with public DNS hostnames, optional
valid TCP ports, and an optional trailing slash. Literal IPs, userinfo, query,
fragment, non-root paths, whitespace, backslashes, special-use hostname suffixes,
and API-key configuration are rejected. This release does not support API-key
headers or provider credential paths. Request headers are fixed by the module.
Redirects are rejected; no Location is followed.

All DNS answers must be valid public IPs with matching address families. Private,
loopback, link-local, unspecified, documentation, multicast, reserved, mapped
IPv6 and special transition ranges are rejected conservatively. The complete DNS
answer set is checked before HTTPS. A per-request lookup closure pins validated
addresses and honors requested family/all modes without another DNS lookup. A
fresh TLS connection verifies the public connected IP belongs to that pinned set.
TLS hostname/certificate verification remains enabled and TLS 1.2 is the minimum.
There is no proxy fallback or TLS bypass. DNS policy cannot establish provider
trust, chain identity or truth of the data returned by a public host.

- 15 seconds overall, including DNS, HTTPS response and parsing; runtime abort
  signals cancel socket work and prevent a late DNS answer from starting HTTPS.
  Native DNS work itself may finish after cancellation; its result is discarded.
- HTTP status must be 200, content type JSON, encoding identity and UTF-8 valid.
  Response cap is 1 MiB, maximum 16,384 data fragments and 16 KiB HTTP headers.
  Declared lengths are checked and incomplete responses rejected.
- Request JSON is capped at 64 KiB. No caller-selected timeout or size override.
  The trusted test factory may lower timeouts to exercise failure paths.
- At most 4 concurrent outbound calls per executor/server process.
- Solana arrays: 1–20 unique accounts/signatures; signature pages: 1–50 (default 20).
- TRON latest block count: 1–20 (default 1).
- Cosmos balance page limit: 1–50 (default 20); page key: at most 256 decoded bytes.
- Comet validator per_page: 1–50 (default 20); page: 1–100 (default 1).
- JSON parser: depth 64 and 100,000 nodes. Returned projection: depth 24,
  40,000 nodes, and 700,000 serialized UTF-8 bytes, below the stdio output limit.

Numeric JSON lexemes are scanned before numeric conversion. Unsafe integers are
returned as exact decimal strings. Decimal/exponent notation and negative zero
remain their original strings as well, so parsing cannot silently round balances
or heights. Only safe integer tokens become JavaScript numbers. Duplicate and
prototype-related object keys are rejected. Response envelopes and projected
structures are validated, without relaying raw response bodies or error details.
Errors use fixed uppercase codes and fixed messages; endpoint, query, secrets,
request payloads, upstream messages and stacks are not logged or echoed. Selected
public metadata such as denomination, moniker and application version remains
untrusted provider text and must never be interpreted as instructions.

These are opt-in, bounded read-RPC adapters. They do not discover nodes, scan
ports, monitor nodes, audit consensus/security, verify provider claims, attest
chain identity or establish finality independently. Responses are not local
execution evidence and are not proof that an endpoint is safe or trustworthy.

## Offline validation

Run `node --test test/chain-rpc/*.test.mjs` from the repository root. All network
coverage injects pure mock DNS and HTTPS implementations. Tests never resolve a
real hostname or call a live RPC. Coverage includes strict method maps, address
and integer validation, path injection, bounded lists/pages, family-aware DNS
pinning, connected IP checks, HTTP/error redaction, response/resource caps,
abort/overall timeout, harmless metadata import and exact unsafe-number parsing.
