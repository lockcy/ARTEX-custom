# Contributing

This repository is a source extraction preview. Contributions should improve its reproducibility, portability and honest evidence boundaries without turning it into an uncontrolled host/dependency installer. Read [architecture](<docs/ARCHITECTURE.md>), [security](<docs/SECURITY.md>), [capabilities](<docs/CAPABILITIES.md>) and [provenance](<docs/PROVENANCE.md>) first.

## Development rules

- Use native Node.js 24 LTS+ and the supported releases documented by each module. Do not use local Docker, WSL or virtual machines. Do not start a replacement ARTEX server to test docs/configuration.
- Work within your agreed file scope. Read existing files before editing, coordinate shared changes and review the final diff. Do not replace unrelated role prompts, model/provider/default records, MCP bindings, PATH or service configuration.
- Keep runtime IDs, machine-specific paths, production registries, tokens, wallets, databases, conversations, tasks and captured user evidence out of the repository. Use relative links for shipped source/docs and clearly marked operator placeholders in examples.
- Do not bundle compilers, fuzzers, Python venvs, Playwright/Chromium, native host binaries or downloaded tool caches. Dependency installation/upgrades are explicit operator actions, not an implicit test prerequisite. External tools retain their own licenses.
- Preserve [AGPL v3 licensing](<LICENSE>), [NOTICE](<NOTICE>) and source attribution. Do not identify local source-release labels as official upstream tags or claim an upstream endorsement.

## Safe local checks

Run these from the repository root with the real native Node executable:

```sh
node scripts/check-repository.mjs
node scripts/test.mjs
node scripts/smoke-offline.mjs
```

The [static checker](<scripts/check-repository.mjs>) verifies repository shape, references and packaging rules. The [test entry](<scripts/test.mjs>) discovers the local mock/unit suites and clears related Web3/Foundry/RPC/ARTEX-token environment variables to avoid accidentally consuming an operator's existing configuration. The [offline MCP smoke](<scripts/smoke-offline.mjs>) exercises the default offline tool path using synthetic inputs. The root [package scripts](<package.json>) provide the same test entry through `npm test`; no npm runtime dependency installation is required for the included JavaScript components.

These are local source/mock/protocol checks, not real RPC, online-browser, Linux toolchain, ARTEX live-install or user-business tests. A loopback mock management API in installer tests is a test fixture, not authorization to contact a deployment. Do not point a test at a production URL or put live tokens in its environment. Investigate nonzero exits and retain the actual result/skip details.

[Gateway regressions](<gateway/test/gateway.test.mjs>) can also be run alone:

```sh
node --test gateway/test/gateway.test.mjs
```

Windows does not provide the same catchable POSIX SIGTERM simulation as Linux; the corresponding test has an explicit platform skip. State the skip rather than calling it a pass. EOF/process-tree checks have separate coverage. [Module tests and contracts](<docs/MODULES.md>) may use synthetic runners or platform denial checks; their success does not prove native sandbox effectiveness.

CI definitions target native Windows/Linux with Node 24; the presence of a workflow is not a completed hosted-CI run. Never replace actual test evidence with an expected badge, historical deployment count or another agent's unverified claim. Record the environment, command, exit result and any exclusions.

## Adding or changing a backend

1. Define the narrow input/output contract and an explicit threat/side-effect model. No arbitrary shell, caller-selected executable, ambient model credentials or automatic dependency download.
2. Preserve lazy startup: initializing the gateway and reading its catalog must start no backend. Model-facing tools remain exactly `catalog`, `describe`, `execute`. Registry-allowed names and actual discovery must both permit execution.
3. Add positive, negative, malformed-input and failure/timeout tests with local synthetic data. Show which meaningful property is exercised; no tests/property coverage must remain inconclusive.
4. Preserve bounded framing/output/backpressure and fail-closed cleanup. Do not silently extend deadlines, replay possible writes or degrade to unsandboxed execution.
5. Update the actual tool contract, catalog/default activation, schemas, dependency notes, module/capability matrix and both READMEs as needed. Keep the 20-module/64-tool count tied to the actual allowlist; do not count four RPC instances as four independent source implementations.
6. Report native/Linux/browser verification separately. Missing external tools or denied namespaces are gaps, not reasons to disable security or invoke virtualization.

An optional tool's real network/execution integration requires separate explicit authorization, scope, trusted external dependencies and target-host checks. No automatic promotion from mock success to a business audit is acceptable.

## Editing skills and documentation

The three shipped methods have YAML frontmatter `name`, `description`, `mcps: web3_lazy` and a portable text body. Do not copy runtime IDs, installation paths, model/provider choices or eager per-backend MCP bindings into them. Other hosts may ignore frontmatter; no cross-host native skill support is implied.

Maintain the following distinctions everywhere:

- Candidate/static/supplied/inferred/observed/unknown evidence and confirmed findings are not interchangeable. Graph tools do not prove truth or save an archive.
- A caller-supplied state fixture is a **partial synthetic snapshot**, not an authenticated historical fork.
- Economic arithmetic is not live prices, executable profit, complete liquidation or full MEV simulation.
- Gateway/skill restrictions are not hard policy over host Bash, files, other tools or network.
- Tool availability, mock tests, native runtime validation and authorized target analysis are separate coverage levels.

Keep Chinese and full English README instructions semantically aligned, especially Node version, default nine offline modules, actual CLI flags, plan-first management behavior and conservative uninstall. Verify relative file links against the completed checkout; do not use machine-absolute paths to make documentation links work. Reference exact [host/protocol baselines](<docs/PROVENANCE.md>) rather than an unspecified latest version.

## ARTEX installer changes

Use only the reviewed [management API contract](<docs/INSTALL-ARTEX.md>). Default plan may read; write actions need explicit matching confirmation and conflict checks. Keep tokens off argv and out of receipts/logs. Never write whole agent/model records as a convenience for a small binding change.

The reference API masks all MCP env values, including WEB3_REGISTRY_FILE. An existing `web3_lazy` is not provably equivalent and must not be silently reused/overwritten. Receipt/hash verification must gate removal; unverifiable gateway records and their bindings remain manual-review items. Do not relabel this conservative behavior as a complete automatic rollback.

## Submitting a change

Provide a focused diff, the actual local test results, affected interfaces, compatibility/security implications and remaining unknowns. Do not commit/push unrelated files or contact upstream/production as part of a local edit without explicit request. If a security issue requires sensitive details, follow [safe reporting guidance](<docs/SECURITY.md>) before publishing them.
