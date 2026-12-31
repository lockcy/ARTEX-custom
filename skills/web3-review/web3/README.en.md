# ARTEX Web3

[中文](<README.md>) · [Implementation status](<docs/IMPLEMENTATION-STATUS.md>) · [Capabilities](<docs/CAPABILITIES.md>) · [ARTEX installation](<docs/INSTALL-ARTEX.md>)

**v0.2.0: an installable ARTEX Web3 capability addon.** It supplies a lazy MCP gateway, backend implementations, seven method skills, configuration/doctor commands and a plan-first installation/upgrade/uninstall workflow. The default supplied-data review runs with native Node alone. RPC, native analyzers and browsers require separate operator enablement and dependencies. This is an independently packaged addon, not an official ARTEX release or a complete chain-auditing product.

This release adds **Solana/TRON/Cosmos/node input-fact checks, bounded structural parsing, source/configuration heuristics and comparisons**. The research plan called “158” is not 158 completed capabilities. The [implementation ledger](<docs/IMPLEMENTATION-STATUS.md>) separates implemented interfaces, input facts, heuristics and unsupported claims. The new modules do not provide deep program audits, non-EVM compilation/execution/fuzzing, historical replay, consensus or IBC proof verification.

## Capabilities and counts

| Scope | Fixed inventory | Default behavior |
| --- | --- | --- |
| Retained capabilities | EVM read-only RPC, restricted Solidity/Foundry/Medusa, discovery, evidence/flow, economic calculations, synthetic fixtures and browser interfaces | Original nine pure offline modules enabled; native/network dependencies remain optional |
| New offline review | `web3_solana` 5 tools, `web3_tron` 5, `web3_cosmos` 6, `web3_node_review` 2 | All four logical IDs enabled; caller-supplied data only |
| New RPC | `web3_solana_rpc`, `web3_tron_rpc`, `web3_cosmos_rpc`, `web3_comet_rpc` | Off by default; one chain-specific finite-operation read tool per instance |
| Complete backend catalog | **28 logical instances / 86 tools** | **13 offline instances / 27 tools** enabled by default |
| Model-facing gateway | `catalog` → `describe` → `execute` | Always **three entry schemas** |

86 is the complete catalog allowlist, not the number installed or executed on each host. Enabled modules, dependencies, registry permission and actual `tools/list` jointly determine availability. See [capabilities](<docs/CAPABILITIES.md>) and [module contracts](<docs/MODULES.md>) for names, schemas and limits.

The seven advisory methods are the original [URL workflow](<skills/web3-url-workflow/SKILL.md>), [evidence review](<skills/web3-evidence-audit/SKILL.md>) and [economic review](<skills/web3-economic-review/SKILL.md>), plus [Solana](<skills/solana-program-review/SKILL.md>), [TRON](<skills/tron-contract-review/SKILL.md>), [Cosmos](<skills/cosmos-chain-review/SKILL.md>) and [node/RPC](<skills/chain-node-rpc-review/SKILL.md>). All declare `mcps: web3_lazy`. They are methodology, not hard host policy.

## From source package to offline configuration

Use native **Node.js 24.x or 26.x** and run from the repository root. The default modules use Node built-ins: no `npm install`, Python, Go, Java, chain node or browser is needed. Retained optional native wrappers remain native Linux only. Do not start Docker, WSL, a VM or a replacement ARTEX service.

An existing checkout can be configured directly. For source distribution, follow [packaging and extraction](<docs/PACKAGING.md>). Paths below are operator placeholders: parents must exist and output leaves must not. On Windows use real drive-qualified absolute paths.

~~~sh
# Build a source-only release archive from a checkout:
node scripts/package-addon.mjs --out /absolute/releases/artex-web3-0.2.0.tar.gz
# Use the supplied extractor and an independently obtained actual SHA-256:
node bin/unpack-addon.mjs --archive /absolute/releases/artex-web3-0.2.0.tar.gz --out /absolute/addons/artex-web3 --sha256 ACTUAL_ARCHIVE_SHA256
~~~

The extractor validates the bounded archive and file hashes before creating the new directory. It runs no installation hooks, downloads or network calls. SHA-256 establishes byte integrity, **not signatures, publisher identity or supply-chain authentication**. Replace the hash placeholder with a real value; see the [packaging contract](<docs/PACKAGING.md>).

From the source root on the final ARTEX execution host:

~~~sh
node bin/artex-web3.mjs catalog
node bin/artex-web3.mjs configure --config config/offline.example.json --out /absolute/private/web3-config
node bin/artex-web3.mjs doctor --registry /absolute/private/web3-config/registry.json --addon-manifest manifest.json
~~~

The [minimal config](<config/offline.example.json>) enables the default offline set. The [optional example](<config/optional.example.json>) shows explicit selections. Version 1 remains backward-compatible and version 2 is accepted. New chain endpoints use `chainRpc.<moduleId>.endpoint`; retained EVM endpoints use `rpc.<moduleId>.endpoint`. Selecting modules and supplying endpoints are explicit operations; no public chain is contacted by default.

`configure` creates `registry.json`, `gateway-config.json` and artifacts in a new private output directory. This **configuration bundle contains host MCP config and registry**; the source archive carries their generators, and configuration must be generated on the final host. It does not automatically install Node/Python/Go/Java, analyzers, browsers or an ARTEX binary. Even an existing empty output directory is refused; `--force` is unsupported. `doctor` performs stat/read compatibility and packaging-metadata checks: **no spawn, network or verification of actual backend versions, sandboxing or chain data**.

Generated gateway shape, with actual paths supplied by that host:

~~~json
{
  "command": "<absolute-node-executable>",
  "args": ["--max-old-space-size=256", "<absolute-addon>/gateway/src/cli.mjs", "--registry", "<absolute-private-output>/registry.json"],
  "env": {}
}
~~~

Register one `web3_lazy` server. The registry is trusted executable administrator configuration; target pages, uploaded code and model arguments must not rewrite commands/env. RPC endpoints stay in the private registry. New chain endpoints are public root-only HTTPS with no auth/query/fragment; explicit ports are supported. Keep keys out of URLs, arguments, documentation and version control.

## ARTEX plan, apply and verification

**Place source on the host where ARTEX starts stdio children, then run configure → doctor → install plan → reviewed apply/readback verification on that host.** Node/source/registry absolute paths must have the same meaning and be accessible to ARTEX. A remote HTTPS management API does not upload files. This addon does not automatically scp, push, deploy to arbitrary remote hosts or apply live configuration. Regenerate and check configuration after moving source or paths.

The [installer](<integrations/artex/install.mjs>) contract, receipts and failure handling are in the [ARTEX installation guide](<docs/INSTALL-ARTEX.md>). These commands use a reserved example domain, not a real service:

~~~sh
node integrations/artex/install.mjs plan --api https://artex.example.invalid --state /absolute/private/state.json --registry /absolute/private/web3-config/registry.json --node /absolute/node --plan /absolute/private/install-plan.json
# Review the real plan, then replace the placeholder with its actual fingerprint:
node integrations/artex/install.mjs apply --api https://artex.example.invalid --state /absolute/private/state.json --registry /absolute/private/web3-config/registry.json --node /absolute/node --plan /absolute/private/install-plan.json --confirm ACTUAL_REVIEWED_PLAN_FINGERPRINT
~~~

- Default `--profile all` incrementally binds seven skills and `web3_lazy` to **Worker/Pentest**. A subset can use `--profile solana-program-review,chain-node-rpc-review` with manifest skill names. Auto/Main/Planner/Reporter/a separate entry gain no Web3 binding. Existing tools, role prompts and **host model inheritance** are preserved; providers/models/defaults/PATH are not overwritten.
- Tokens come only from `ARTEX_MGMT_TOKEN` or `--token-stdin`, never a plaintext token argument. HTTP is allowed by default only for loopback; remote HTTP requires `--allow-insecure-http`. TLS verification remains enabled.
- New gateway records use public `--registry` args and explicit `env: {}`. Strict equality permits verifiable reuse; **reuse does not claim ownership**. Legacy env-based records remain conflicts/manual migration when API masking prevents verification. They are not silently overwritten.
- `upgrade` and `uninstall` without `--confirm` only produce their operation plans; actual matching fingerprints are required for mutation. Upgrade requires a complete receipt and exact current **owned** state, rejects drift/partial state, and does not overwrite reused/foreign resources or models. Uninstall deletes verified owned additions only; foreign bindings can require retaining a resource. Universal automatic rollback is not promised.
- Apply performs API readback verification. It does not run a model task, native analyzer, RPC query or business audit. Consult the [validation record](<docs/VALIDATION.md>) for the actual verification levels completed for this release.

The [dedicated-entry preset](<presets/web3-master.json>) and [prompt](<prompts/web3-master.md>) remain manual references; the default installer does not create `web3_master`. Task dispatch, panel model propagation and attachment handoff belong to the host. [Host patch notes](<docs/HOST-PATCHES.md>) do not automatically deploy patches.

## Lazy use and output authority

1. `catalog {}` reads cached metadata and starts no backend.
2. `describe {"module":"web3_solana"}` starts the selected backend and returns actual schemas intersected with allowed names. Startup/discovery share 12 seconds.
3. `execute` uses the **complete returned tool name** and actual schema. Calls have 60 seconds, or 90 for browser-named modules.

Timeout, exit or protocol error closes the child; **calls are not automatically replayed**. Interruption does not prove there were no effects. New RPC calls make one bounded request with no retries/redirects; operation/page bounds are in [module contracts](<docs/MODULES.md>). Close unused task tabs/contexts after browser use.

Supplied address/IDL/source/permission/Wasm/IBC/node records remain input facts; source/configuration matches remain heuristic candidates. Agreement is not independence or chain authenticity. No new signing, writes, broadcasting, arbitrary RPC, simulation, subscription or scanning path is added. Retained synthetic fixture → Foundry work uses **partial synthetic state**, not an authenticated historical fork. Economic tools use explicit-parameter arithmetic, not a complete MEV/liquidity model. Graph/flow tools do not persist an evidence archive.

## Local checks and documentation

~~~sh
node scripts/check-repository.mjs
node scripts/test.mjs
node scripts/smoke-offline.mjs
~~~

The [static checker](<scripts/check-repository.mjs>), [test runner](<scripts/test.mjs>) and [offline MCP smoke](<scripts/smoke-offline.mjs>) cover structure, mocks/protocol and synthetic supplied inputs. They do not establish a real ARTEX deployment, target scan, live RPC, autonomous model audit or native Linux/Chromium validation. Historical counts are not this release's results; consult [actual validation evidence](<docs/VALIDATION.md>).

| Document | Purpose |
| --- | --- |
| [Implementation status](<docs/IMPLEMENTATION-STATUS.md>) / [Capabilities](<docs/CAPABILITIES.md>) | Implemented, heuristic and unsupported review contract; counts |
| [Architecture](<docs/ARCHITECTURE.md>) / [Modules](<docs/MODULES.md>) | Ownership, tool input, parsing and execution boundaries |
| [Packaging](<docs/PACKAGING.md>) / [Installation](<docs/INSTALL-ARTEX.md>) | Source archive, same-host configuration, plan/apply/upgrade/uninstall |
| [Compatibility](<docs/HOST-COMPATIBILITY.md>) / [Dependencies](<docs/DEPENDENCIES.md>) | Node 24/26 and optional native Linux prerequisites |
| [Security](<docs/SECURITY.md>) / [Host patches](<docs/HOST-PATCHES.md>) | Administrator config, credentials, isolation and host responsibilities |
| [Provenance](<docs/PROVENANCE.md>) / [Reference checks](<docs/REFERENCES.md>) | Fixed upstream references, source labels and evidence limits |
| [Contributing](<CONTRIBUTING.md>) | Offline development and validation requirements |

Licensed under [GNU AGPL v3](<LICENSE>); retain [NOTICE](<NOTICE>). Host references are [ARTEX `6479ed70f339057118e32b93df238850eed658b7`](https://github.com/BaaRai/ARTEX/tree/6479ed70f339057118e32b93df238850eed658b7) and [Norma `v0.4.13`](https://github.com/BaaRai/Norma/tree/v0.4.13); the gateway uses [MCP `2024-11-05`](https://modelcontextprotocol.io/specification/2024-11-05). No upstream endorsement is implied. Host/compiler/Python-environment/Go/Java-node/browser binaries are not bundled; third-party licensing and supply-chain verification remain separate dependency obligations.
