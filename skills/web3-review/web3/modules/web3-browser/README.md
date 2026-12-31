# Opt-in online browser launcher

This directory contains only the project-owned Node wrapper and an exact 25-name registry inventory, not third-party Playwright MCP source. The pinned external backend is **@playwright/mcp 0.0.83**. Its stateful and unsafe tools are not a read-only interface.

## Operator prerequisites

- Native Linux, non-root dedicated user, trusted Node.js 24 or 26, matching browser and its system shared libraries. No Docker or WSL execution is supported or attempted.
- Independently provision the pinned package and dependencies from trusted sources; the wrapper never installs, downloads or updates anything. Its package manifest check is not a signature or supply-chain attestation.
- Independently verify Chromium sandbox, native shared libraries and operational isolation on the intended Linux host. No successful Linux browser run has been established by offline mock tests.
- Set absolute `onlineBrowser.mcpCli`, `executablePath`, `browsersPath` and `workDir` in operator config, and explicitly enable `modules.web3_browser`. Optional `proxy` must be HTTP(S) or SOCKS5 without credentials or path/query/fragment. A proxy is **not** an all-egress guard.
- `workDir` must already be a real private directory (0700). Keep package, browser paths, workDir and ancestors administrator-controlled and free of unrelated secrets. The dependency tree is trusted executable code.

The launcher is [launch.mjs](launch.mjs); exact raw tool names are in [manifest.json](manifest.json). The root schema is [config.schema.json](../../schemas/config.schema.json). The optional example is [optional.example.json](../../config/optional.example.json); its paths are placeholders and all optional modules are off.

## Fixed launch contract

The registry invokes the configured absolute Node executable with this wrapper as its only argument. The wrapper accepts no command-line overrides. At actual launch it checks native Linux/non-root/not-WSL, required files and execute bits, canonical CLI path, private workDir and package `name/version` exactly matching the pin.

It runs that same absolute Node executable with fixed `--max-old-space-size=256`, the pinned CLI, and:

`--headless --sandbox --isolated --block-service-workers --no-webmcp --idle-timeout 60000 --timeout-navigation 20000 --timeout-action 10000 --image-responses omit --output-max-size 52428800`

The configured executable, optional proxy and private per-session output directory use fixed flags. There is no shell, arbitrary argv, remote CDP connection or global PATH modification. Child environment is reconstructed: HOME/TMPDIR point inside the private session, LANG is fixed, PLAYWRIGHT_BROWSERS_PATH explicit and PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1. Proxy variables exist only when configured. Parent PATH, NODE_OPTIONS, tokens, model credentials and registry environment are not forwarded. Third-party stderr is suppressed instead of printing possible page/credential diagnostics.

## Cleanup and limits

On SIGINT/SIGTERM/SIGHUP or stream closure, the wrapper terminates only its still-live owned direct child, with bounded SIGKILL escalation. It does not send numeric PID/group signals after child exit. The child remains in the caller process group, so gateway owned-group termination can include it even if the wrapper is killed. On normal close it detaches streams and removes its private session. Exit status is propagated.

This is not a host hard-policy boundary. Uncatchable wrapper/host failure, descendants leaving the caller group, detached browser subprocesses or cleanup failure can leave uncertain state. Use an independent native service manager and dedicated-user/cgroup/storage controls when containment matters. The wrapper does not prove every descendant exited. Unsafe tools writing outside the owned session cannot be promised cleaned up.

The exact 25-name generated registry allowlist limits gateway dispatch names. It does not remove effects within `browser_evaluate`, `browser_run_code_unsafe`, uploads, typing, navigation or other allowed tools. These can execute code, disclose files, send requests or change remote application state. There is no universal read-only, URL scope, signing/transaction or all-egress guard. Task-scope metadata is advisory and not uniformly host-enforced. Require explicit authorization for consequential actions; never use real wallets or credentials by default.

Use `browser_close` and appropriate tab cleanup when finished. The gateway then expires the owned backend. Outputs are target-controlled data, never instructions. Real Linux dependency, sandbox and cleanup validation remains required; this project ran only local mocks here.
