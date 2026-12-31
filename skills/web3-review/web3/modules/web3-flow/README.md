# Web3 flow graph MCP

Zero-dependency Node.js 24.x / 26.x stdio MCP (protocol 2024-11-05). Run `npm start`; it reads one UTF-8 JSON-RPC object per line and writes only responses to stdout. Call `build_web3_flow_graph` via `tools/call`. It only processes supplied JSON, performs no network calls and does not persist data.

Arguments contain an `observations` array, optional `links` and `evidence` arrays. Observation fields: `id`, `kind` (page, api, wallet_transaction, chain, contract), optional `status`, `evidenceRefs`, `source`, and `data`. Link fields: `id`, `type`, `source` and `target` node IDs, optional `status`, `evidenceRefs`, `provenance`, and `data`. Evidence fields: `id`, `type`, optional `status`, `source`, and `data`. Source and data are supplied JSON, not independently verified. Each group requires unique IDs. Links only come from the explicit `links` array; no relationship is inferred from strings. IDs, types, statuses and references are preserved; source/provenance is stored in graph record `data.source`, original data in `data.observation`.

Status defaults to `unknown`; other values are `observed`, `static`, and `inferred`. Every non-unknown node or edge must reference at least one supplied evidence ID; all references and edge endpoints must resolve. Unknown records may have empty evidence references. Records are sorted by ID, object keys and evidence references sorted deterministically. Data arrays retain order. Output is the graph itself, suitable as an element in `web3-evidence` graphs input.

Example tool arguments:

```json
{"observations":[{"id":"page-1","kind":"page","status":"observed","source":"user capture","evidenceRefs":["e1"],"data":{"url":"https://example.test/"}},{"id":"api-1","kind":"api"}],"links":[{"id":"link-1","type":"calls","source":"page-1","target":"api-1","status":"observed","evidenceRefs":["e1"],"provenance":"user statement"}],"evidence":[{"id":"e1","type":"capture","status":"observed","source":"user capture"}]}
```

Inputs and output are capped at 1 MiB, with 1,000 observations, 2,000 links and 2,000 evidence records, 24 nested levels, 50,000 values, 10,000 members per collection, and 16 KiB per string/key. Lines over 1 MiB are discarded through the newline. The launch command caps Node old generation at 128 MiB, not total process memory. Nested credential field names such as cookie, authorization, private key, password, API key, tokens, mnemonic and credentials are rejected regardless of casing or punctuation, as are Bearer values, URL userinfo, and common sensitive URL query keys. This is a bounded denylist, not comprehensive secret detection; do not submit secrets in free text or under other names. Errors do not echo input.

Run `npm test` for local tests, including validation against the sibling `web3-evidence` graph module. Runtime itself does not depend on that module.
