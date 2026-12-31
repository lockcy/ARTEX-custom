# ARTEX Solana offline add-on (0.2.0)

Node >=24 ESM, zero third-party dependencies. The five tools consume caller-supplied JSON/text only. They never read a supplied path, fetch RPC/HTTP, scan chains, load a model, invoke a shell/compiler, execute program/source bytes, or use Docker/WSL.

The package is installed as part of the ARTEX multi-chain add-on. Its entry imports the shared repository runtime, so copying this directory alone does not create a standalone MCP installation.

## Integration contract

- Metadata and direct API: [tools.mjs](tools.mjs), named exports `tools` and `async execute(name, args)`. Importing this file has no stdio, filesystem, network or subprocess side effect. `tools` is a frozen array of `{name, description, inputSchema}`; schemas are the catalog source of truth.
- MCP entry: [server.mjs](server.mjs), calls `serve({name:'artex-solana', version:'0.2.0', tools, execute})` from the shared runtime.
- Direct calls resolve to plain bounded JSON or reject with a stable error code. The shared runtime wraps results in MCP text content and returns redacted errors. No caller data or internal paths are printed by this module.
- Every result has `schemaVersion:'0.2.0'`, a `kind` and caller-supplied/offline provenance. Declarations, heuristics and unknowns do not constitute a safety verdict.

| Raw tool | Required input | Result / supported scope |
| --- | --- | --- |
| `inspect_solana_account` | `{pubkey,owner,executable,lamports,base64data,context}` | Canonical 32-byte Base58 keys; exact u64 lamports and decimal SOL; byte length/SHA-256/prefix; pinned loader v3 state metadata. |
| `inspect_anchor_idl` | `{idl}` | Legacy/current-style IDL candidate; name/version/spec/address; account and instruction declarations; legacy/current flags, explicit discriminators/collisions and unresolved default candidates. |
| `inspect_solana_transaction` | `{context,transaction}` | Explicit legacy/v0 normalized message; index resolution; supplied loaded addresses, signer/writable header flags, inner instruction evidence status, exact lamport deltas and metadata outcome claims. |
| `review_solana_source` | `{files:{"src/lib.rs":"supplied text"}}` | Hashes and lines for relative file labels; lexical public-function, Anchor attribute/account/constraint/PDA/CPI spelling candidates. Ordinary/raw strings and comments are masked. No missing-check or vulnerability verdict. |
| `compare_solana_observations` | `{before:{context,accounts,complete?},after:{context,accounts,complete?}}` | Changes in owner/executable/lamports/data, signed exact deltas, membership-only differences, slot/commitment/cluster differences and explicit comparison unknowns. |

## Common inputs and limits

`context` is an explicit object, with optional `slot` (decimal u64 string or null), `commitment` (processed/confirmed/finalized/null), and `cluster` (bounded caller label or null). Missing/null context values remain unknown. Cluster labels are not contacted or independently authenticated.

Monetary values, slots and transaction u64 counters must be canonical decimal strings in `0..18446744073709551615`; no signs, whitespace, exponents or leading zeros. Public keys must decode from canonical Base58 to exactly 32 bytes. This validates encoding only: no curve membership, off-curve identity, private-key control or complete PDA derivation is claimed.

Base64 uses the standard alphabet and canonical RFC 4648 padding, including canonical unused pad bits; empty data is valid. Arbitrary paths, URL endpoints and unknown control keys are rejected. Plain JSON objects (including null prototypes) are accepted; prototype pollution keys, accessors, hidden properties, class instances, cycles, sparse/extended arrays, BigInt values, undefined, non-finite numbers and unsafe integer JSON numbers are rejected before tool processing. BigInt is used internally for exact arithmetic and never returned as a JSON value.

| Bound | Limit |
| --- | --- |
| JSON input | 1 MiB serialized byte estimate; depth 20; 40,000 nodes |
| Object / array | 512 keys per object; key <=256 UTF-8 bytes; array <=4,096 items |
| General string | <=350,000 UTF-8 bytes; individual schema limits also apply |
| Account data | <=262,144 decoded bytes; summarized rather than returned in full |
| IDL | <=128 entries per major section; <=128 accounts/args per declared instruction; nested account groups <=8 levels and shared JSON depth cap |
| Discriminator | explicit byte array of length 0..32; each integer 0..255; missing/null is unknown |
| Transaction | <=256 combined resolved keys; <=256 outer instructions; <=1,024 total outer/inner instructions; instruction data <=1,024 decoded bytes |
| Source map | <=32 files; <=65,536 UTF-8 bytes/file; <=262,144 total bytes; <=200 retained candidates with omitted count |
| Snapshot | <=64 distinct accounts each; overall input cap still applies |
| Output | <=786,432 serialized UTF-8 bytes; larger outputs reject with `RESULT_LIMIT` |

## Loader v3 layout

Implementation-time reference was checked against the official Solana [v1.18.26 upgradeable loader source](https://github.com/solana-labs/solana/blob/v1.18.26/sdk/program/src/bpf_loader_upgradeable.rs). The module itself performs no fetch.

For owner `BPFLoaderUpgradeab1e11111111111111111111111`, read the fixed bincode u32 LE enum discriminator: Uninitialized=0, Buffer=1, Program=2, ProgramData=3. Buffer uses a one-byte Option tag at offset 4 and payload offset 37; Program is exactly 36 bytes with its 32-byte ProgramData pointer at offset 4; ProgramData uses a u64 LE slot at offset 4, Option tag at offset 12, and payload offset 45. Option tag 0 returns authority null even if fixed allocation padding contains old bytes. Tag 1 returns the next 32 bytes as the authority address. Truncated allocation, invalid Option and invalid Program size are explicitly reported as invalid layout; an unrecognized enum state remains unknown.

These bytes do not verify the Program-to-ProgramData relationship, authority control, network origin or effective deployed status. Loader v4 is explicitly unknown. Legacy loader payloads, token account layouts and SBF/ELF code are not decoded. No arbitrary account or ELF execution occurs.

## Anchor IDL boundary

The accepted root keys are address/name/version/metadata/docs/instructions/accounts/types/events/errors/constants; `instructions` is required. Instruction entries require name/accounts/args; account declarations require name. Both legacy `isMut/isSigner/isOptional` and current `writable/signer/optional` spellings are supported; conflicting spellings reject. Type constructors are checked for supported shapes, while definitions, generic values, Borsh layouts and reference resolution remain partial/unknown. Opaque bounded JSON leaves in seed values, representation/generic metadata and dependencies are inventoried without executing or interpreting expressions; they are not input control options.

Explicit discriminator bytes are preserved, including custom length and an empty array. A conventional eight-byte SHA-256 candidate from `global:name` or `account:name` is only a candidate when bytes are absent/null. Snake-case spelling is also a candidate for instruction names. Custom discriminator length or a default-hash mismatch does not establish an error or vulnerability. Address contradictions and explicit discriminator collisions are observations within the supplied IDL. IDL metadata does not authenticate deployed code or security.

## Transaction normalization

This is a bounded normalized JSON contract, **not an arbitrary getTransaction response parser**. Do not pass an RPC response envelope, binary transaction, SDK class or every possible future RPC field directly. Explicitly project supported fields, preserve missing/null values, and obtain lossless u64 strings before any JavaScript JSON-number precision loss. Converting an already-rounded number to a string cannot restore the original value.

Example input:

```json
{
  "context": {"slot":"42","commitment":"confirmed","cluster":"caller-label"},
  "transaction": {
    "version":"legacy",
    "message": {
      "accountKeys":["11111111111111111111111111111111"],
      "header":{"numRequiredSignatures":0,"numReadonlySignedAccounts":0,"numReadonlyUnsignedAccounts":1},
      "instructions":[{"programIdIndex":0,"accounts":[],"data":""}]
    },
    "meta":{"err":null,"fee":"0","innerInstructions":null}
  }
}
```

- `version` is `"legacy"` or `0`. Required `message.accountKeys` is either all Base58 strings (raw static keys) or all `{pubkey,signer,writable,source?}` objects (caller-parsed expanded keys). Source is transaction or lookupTable. Mixed forms reject.
- Optional `header` contains all three signature/readonly counts. A raw v0 message appends supplied `meta.loadedAddresses.writable` then `readonly`; parsed keys are never appended a second time. Header flags describe the supplied message, not effective runtime CPI privileges.
- Optional `addressTableLookups` is an array/null; entries contain accountKey/writableIndexes/readonlyIndexes. Loaded-address counts must match supplied lookup indexes. Missing/null v0 loaded addresses preserve unresolved compiled indexes unless an explicitly empty lookup list establishes the supplied static-key list.
- An instruction is compiled `{programIdIndex,accounts:[indexes],data:Base58}`, caller-parsed `{programId,program?,parsed:boundedJSON}`, or partially decoded `{programId,accounts:[pubkeys],data:Base58}`; `stackHeight` may be absent/null/integer 1..64.
- Optional signatures are canonical 64-byte Base58 values; signature verification is not performed. Optional recentBlockhash is a canonical 32-byte Base58 value.
- `meta` may be absent/null/object. Supported keys: err, fee, computeUnitsConsumed, costUnits, loadedAddresses, innerInstructions, preBalances, postBalances, logMessages, returnData, preTokenBalances, postTokenBalances, rewards and status. Amount/counter fields use u64 strings; pre/post balances align by supplied key index. Return data requires `[canonicalBase64,"base64"]`. Parsed instruction info, errors, token/reward arrays and status are opaque bounded caller JSON, not authenticated semantics.
- Inner instructions are groups `{index,instructions}` referencing existing outer instructions. Missing, null, supplied-empty and supplied are distinct. None proves capture completeness, absence of CPI or the complete nested invocation tree.

## Snapshot and source interpretation

Snapshot account records use the same pubkey/owner/executable/lamports/base64data fields, with one context per snapshot. Duplicate pubkeys reject. The optional complete flag is a caller claim. only-before/only-after mean membership differences in the supplied lists; they do not prove creation, closure or absence elsewhere. Slot ordering and commitment labels do not prove ancestry, finality or causal changes. Equal supplied hashes do not prove runtime equivalence.

Source labels are relative ASCII labels with .rs/.toml/.json suffixes, no drive, absolute prefix, colon, URL, backslash, traversal, empty path segment or NUL. Labels are never opened. Only .rs text receives lexical candidates; other allowed text receives hashes and line counts. Rust parsing, macros, cfg/features, imported modules, dependency resolution, compilation, signer/ownership enforcement and deployed correspondence remain unsupported. A spelling match is not a confirmed entry point, vulnerability or complete review.

## Verification

From the repository root:

```sh
node --test test/solana/*.test.mjs
```

Tests use only native Node test/assert/crypto/stream plus the shared local runtime. They include known and generated Base58 roundtrips, strict invalid Base64/pad bits, u64/BigInt rejection, loader Option/layout boundaries, custom/missing/null IDL discriminators, v0 loaded/parsed keys, null/missing CPI, source masking/byte caps and exact comparison properties. Shared runtime tests list and call all five tools in memory and check redacted failures. They do not execute supplied target code, connect to a chain or invoke virtualized environments.
