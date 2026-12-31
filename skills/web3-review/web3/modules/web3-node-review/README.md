# Supplied node configuration review

Two offline tools inspect structured operator-supplied exposure/limit metadata and compare two records. They never fetch configuration, resolve DNS, connect RPC/P2P, invoke a scanner, test a signer, fuzz a VM or validate consensus. All findings are configuration candidates, not confirmed vulnerabilities. Credentials/raw production config must not be supplied.

`inspect_node_configuration` accepts `{configuration:{family,endpoints,...}}`. Each endpoint declares transport, bind, port and optional exposure, authentication, TLS, namespaces, methods, CORS and limits. Missing fields remain unknown. Public unauthenticated read-only endpoints and wildcard CORS are not automatically vulnerabilities.

`compare_node_observations` accepts `before` and `after` records; comparison requires matching declared family, networkId and genesisHash. It reports changed field names and input digests without authenticating sources. Input endpoint order is preserved.

Host-wide authorization, active RPC/P2P testing, consensus/mempool/state fuzzing and persistent monitoring remain outside this module. Run through the fixed lazy gateway; it has no filesystem or network side effects.
