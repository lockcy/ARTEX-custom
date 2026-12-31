# web3-medusa

A dependency-free Node.js stdio MCP server for single-file Solidity property fuzzing. Input is only {"source":"..."}; the Solidity file must define the contracts and zero-argument boolean properties prefixed property_. Assertion testing is also enabled. No imports outside the submitted file are provided.

Run: WEB3_ROOT=/absolute/trusted/path node server.js (Node 24.x / 26.x; Linux only for execution). MCP uses newline-delimited JSON-RPC. Discover the single solidity_property_test tool with tools/list. Do not expose this service to untrusted clients without independently reviewing and testing its isolation.

Expected trusted tree (installed beforehand; nothing is downloaded):

    WEB3_ROOT/toolchains/medusa-v1.5.1/medusa
    WEB3_ROOT/toolchains/foundry-v1.10.1/forge
    WEB3_ROOT/toolchains/solc-0.8.30/solc
    WEB3_ROOT/toolchains/slither-0.11.6/bin/python3

Install the complete Python venv including its libraries at the last path. Fixed wrapper scripts invoke its interpreter with -m crytic_compile or -m slither, bypassing absolute shebangs; they do not expose arbitrary command input. The shebang workaround assumes the venv Python is relocatable and its required shared libraries and standard library are available inside the sandbox. WEB3_ROOT must be an administrator-controlled, canonical path, free of secrets, and not writable by clients. Only the four selected toolchain directories and system /usr, /bin and libraries are mounted read-only; WEB3_ROOT itself is not mounted. The Linux host must provide /usr/bin/bwrap, /usr/bin/prlimit, /usr/bin/taskset, user namespaces, and the executables' dynamic libraries. Bubblewrap failure is a failed run, with no unsandboxed fallback.

The sandbox unshares network and other namespaces, places source, fixed configuration, wrappers, and writable workspace inside private /tmp tmpfs via inherited file descriptors, and gets a cleared environment. Only one run at a time is accepted per server process; run just one server instance per host to maintain that bound. CPU affinity limits it to one permitted CPU, worker and thread environment settings are one, CPU and wall deadlines are set at 6/7 seconds and about 8 seconds respectively, output is capped at 32 KiB and input at 64 KiB. The wall deadline starts at process spawn and does not include preflight. CPU time is per process, whereas affinity bounds aggregate parallelism of descendants; this is not a complete memory, disk, process-count or cgroup quota. Tmpfs space and inode consumption need host quotas; memory is limited per process. /tmp is a tmpfs and workspace output has a per-file size limit, not a total quota. Host administrators must separately control these resources and isolate other server instances. The kernel and trusted toolchain remain part of the security boundary.

The supplied configuration does not fix a seed. Medusa is configured for one worker, sequence length 20, timeout 6 seconds, and testLimit 100. **testLimit is a soft target and can be exceeded substantially; it is not a hard transaction or call limit.** A successful process exit does not prove a contract secure, nor prove that any meaningful property was exercised. Timeout, truncation and nonzero exits are reported as errors, and output is untrusted diagnostic text.

Tests: node --test server.test.js. The Windows test run covers protocol and validation only; a Linux integration run with the exact installed versions, real property failures, CPU/network isolation, termination, and output limits remains required before deployment. In particular this environment has not established compatibility of the generated Medusa configuration, CLI flags, Foundry settings, or venv layout with those exact versions. No remote access, container or VM is used by these tests.
