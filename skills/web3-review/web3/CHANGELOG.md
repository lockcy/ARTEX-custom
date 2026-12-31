# Changelog / 变更记录

## 0.2.0 — installable multi-chain capability addon

- Add bounded offline Solana, TRON, Cosmos/CosmWasm/IBC and supplied-node configuration modules: 18 new offline tools. Source/config reviews are explicit heuristics, not full program audits.
- Add four opt-in, chain-specific read RPC tools with strict operation maps, public HTTPS origin/DNS/peer checks, fixed budgets and lossless upstream numeric parsing. No signing, writing, broadcasts, simulation or subscriptions.
- Expand the generated inventory to 28 logical modules / 86 backend tools, with 13 offline defaults / 27 tools; retain three model-facing gateway tools.
- Add four method skills (seven total), preserving Worker/Pentest-only incremental bindings and host model inheritance.
- Use public gateway arguments `--registry ABS` with explicit empty environment for verifiable reuse, owned upgrades and owned uninstall. Preserve conflicts for legacy masked environments; do not silently migrate old installations.
- Add manifest-driven skill selection, source/registry/runtime fingerprints, explicit upgrade planning, drift/foreign-reference rejection and partial-state refusal.
- Add deterministic source-only tar.gz packaging and bounded exact-manifest unpacking, including offline examples. No lifecycle hooks, downloads, binary payloads or generated machine-specific configurations are included.
- Add shared bounded MCP backend runtime, complete-envelope output limits, cancellation and sanitized errors; keep production gateway deadlines unchanged.
- Update bilingual installation/security/capability documentation and the implemented/heuristic/unsupported ledger. Preserve v0.1 validation as historical evidence only.
- Current v0.2 validation uses native Windows, actual stdio and independent HTTP/DNS/HTTPS mocks. Real native Linux ARTEX installation is not yet verified in this session; see [validation](docs/VALIDATION.md).

## 0.1.0 — source extraction and external integration preview

- Package the existing lazy stdio MCP gateway and Web3 backends as a standalone source repository.
- Keep model selection, host orchestration and task evidence ownership in ARTEX; no host binary is bundled.
- Default local configuration to nine supplied-input/offline modules, with explicit opt-in for network, native analyzers and browsers.
- Add three method Skills, native dependency instructions, source provenance and references.
- Add local configuration/doctor commands and a management-API plan/confirm installation flow; masked MCP environment values impose conservative conflict/uninstall behavior.
- Preserve actual capability limits: partial synthetic fixtures are not historical forks; arithmetic scenarios are not market simulation; method instructions are not host-wide policy enforcement.
- No release registry publication, remote Git push, live management API installation or real-target audit is implied by this version.

本版是独立仓库整理与外部接入预览，不是上游官方插件发行，也不代表全部可选工具链均已在当前机器验收。验证记录见 [VALIDATION](docs/VALIDATION.md)。
