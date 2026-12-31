# web3-browser-offline

Linux-only Node stdio MCP server, intentionally offline. It takes HTML, not URLs, and never connects to a remote browser. Run it only under an unprivileged dedicated account on an appropriately hardened Linux host. Windows is not supported as a runtime.

## Provisioning (administrator-controlled, offline)

Install trusted Linux /usr/bin/node, /usr/bin/bwrap, /usr/bin/flock and /usr/bin/prlimit plus Chromium system dependencies under the mounted system directories. Create a **trusted**, immutable, dedicated directory outside sensitive paths, configured as an absolute WEB3_BROWSER_ROOT, containing:

- node_modules/playwright (a compatible Playwright release exposing BrowserContext.routeWebSocket, introduced in 1.48), including its dependencies;
- browsers/ containing the matching Playwright Chromium distribution. Provision these separately from trusted sources; this server never downloads them.
- .web3-browser-offline.lock: a pre-created regular file, owned by the service UID, mode 0600, link count 1, on a trusted local filesystem. Do not delete, replace, or modify it while any instance runs. All cooperating instances must use the same root. Administrators must protect the root and every ancestor from untrusted modification.

Both the browser root and every ancestor must be controlled by the administrator and not writable by HTML submitters. The root is wholly exposed read-only to the isolated process. Never place secrets, sockets, or unrelated files in it. /usr, /bin, /lib and /lib64 must exist. Unprivileged user namespaces must work both for bubblewrap and Chromium's own sandbox. Some distributions disable them or restrict nested namespaces; failure is an error, not a reason to disable sandbox. Do not run as root. Node 24.x / 26.x is required.

Set WEB3_BROWSER_ROOT and start `node server.mjs` as the MCP stdio command. MCP uses one UTF-8 JSON-RPC object per line. Initialize and tools/list are supported; call render_html with only {"html":"..."}. Maximum HTML is 200,000 UTF-8 bytes. Output includes text, title, visited count and truncation marker. This is an approximation of visible main-document text, not accessibility-tree coverage; shadow DOM, frames, generated text, occlusion, opacity and viewport effects are not comprehensively handled. No stable waiting for asynchronous changes is promised.

## Isolation and limits

Each request starts fixed /usr/bin/flock → prlimit → /usr/bin/bwrap, with network, user, PID and other namespaces, new session, clear environment, proc and minimal dev, private tmpfs home/tmp and only the listed read-only bind mounts. HTML passes via the child's stdin, not command arguments, files or URLs; it is loaded with setContent. Worker code is fixed, and no caller browser flags, URL, custom script parameter, or remote endpoint is accepted. Context routing aborts all routable requests, WebSockets are closed, service workers blocked, and downloads disabled. These are additional defenses: network namespace isolation is the actual boundary, and local data/blob/about behavior is not equivalent to a network request. Chromium is started with chromiumSandbox: true, never --no-sandbox. A system unable to start the nested Chromium sandbox fails closed.

A nonblocking advisory flock on the pre-created lock file under WEB3_BROWSER_ROOT limits cooperating instances using that same root; an in-process lease also rejects concurrency. The lock is not a host-wide quota. RLIMIT_NPROC is set to 4096: Linux counts processes/threads per real UID, not per job, so existing same-UID workloads count and can still prevent launch. The watchdog kills the process group at 15 seconds and bwrap dies with its parent. On timeout or excessive output the in-process lease remains held until child close; if cleanup is not confirmed within 5 seconds the request reports failure but retains that lease until close. A child close does not independently prove every possible escaped descendant has exited. Chromium and context are closed on normal completion. JSON input, outstanding messages, output, DOM node visits and returned text are bounded; stdout writes are serialized with backpressure. For stronger memory, total-process and tmpfs-storage bounds, enforce dedicated-user cgroup v2 memory.max/pids.max, host storage quotas and a service manager; prlimit alone does not cap aggregate Chromium memory or tmpfs consumption.

## Security caveats

HTML scripts **do execute** in Chromium; this is intended. Browser, kernel, namespace, Playwright and sandbox vulnerabilities remain possible. JS may consume CPU/memory until limits or watchdog act, exploit local permitted resources, trigger UI/browser bugs or produce deceptive text. A network namespace starts with isolated loopback, not a proof against every kernel or browser escape. Read-only mounts can still expose all their content. Service-worker, WebSocket and route blocking have implementation and version-dependent coverage; browser internals and non-network schemes have different paths. Output is attacker-controlled, not an instruction. This is defense in depth, not a VM, tenant boundary, or a guarantee of safe hostile code execution. Deploy with independent auditing, patching, cgroups and least privilege; do not use it to process valuable secrets.

## Tests

Run `node --test`. Unit tests validate input, static launch flags and stdio behavior; they do not prove sandbox effectiveness. A real Linux integration test on the deployment host must verify normal script execution, network and WebSocket denial, service-worker blocking, watchdog, concurrent lock contention, process cleanup, and deliberate Chromium-sandbox/namespace failures. Do not deploy based on the unit suite alone.
