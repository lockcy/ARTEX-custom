# Web3 evidence graph MCP server

A local stdio MCP server for protocol version **2024-11-05**. It exposes only `merge_evidence_graphs`, which takes an explicit `graphs` array of user-supplied graphs. It neither retrieves evidence nor verifies its truth. The server makes no network requests and persists no data. The separate CommonJS core `graph.js` supplies `validateGraph(graph)` and `mergeGraphs(graphs)`.

Requires Node.js 24.x or 26.x. Start with `npm start` (or `node --max-old-space-size=128 server.js`). Send UTF-8 JSON-RPC messages as one JSON object per newline; stdout contains only protocol messages. Initialize with protocolVersion `2024-11-05`, then call `tools/list` or `tools/call`. Example arguments:

```json
{"graphs":[{"nodes":[],"edges":[],"evidence":[]}]}
```

The graph core defines the complete graph schema. The wrapper accepts 1–20 graphs, at most 1 MiB per input line, at most 10,000 entries per array or object, 100,000 values and 64 levels of nesting per call. The serialized merged graph is limited to 1 MiB; the JSON-RPC response is limited to 2 MiB. The launch command caps the V8 old generation at 128 MiB, not total process memory. Errors returned by the tool contain a generic message of at most 512 characters. Oversized lines are discarded up to the next newline. All limits are fixed, with no runtime configuration.

Run `npm test` for stdio protocol tests. These use an in-memory core stub inside a child process and never replace `graph.js`.
