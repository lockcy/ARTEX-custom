# web3-foundry MCP

Node.js 24.x / 26.x stdio MCP 服务，协议版本为 2024-11-05。唯一工具 `forge_test` 只接受用户提供的 Solidity 源码和测试源码；服务端构造项目并固定运行 `forge test --offline --use /tools/solc`。无包依赖。

## 部署前提

必须使用 Linux 和支持非特权用户命名空间的内核、bubblewrap（兼容 Ubuntu 的 0.6.1）及 util-linux 的 prlimit；在可信任的管理员控制下预先放置 Foundry v1.10.1 `forge` 和 solc 0.8.30 可执行文件，支持动态链接。**运营者须独立验证二进制版本、来源、完整性及不可由服务用户或请求者修改**；本服务不下载或认证二进制。bubblewrap、prlimit 和挂载的系统目录及库也必须由管理员预先安装和保护。动态链接依赖必须位于挂载的系统目录内。服务进程应以专用非特权用户运行，避免同 UID 上其他不可信进程干扰其子进程。运行前应在目标 Linux 主机实际验证 user namespace、bubblewrap、二进制及动态库与系统策略的兼容性。

设置管理员控制的绝对路径环境变量 `FOUNDRY_FORGE`、`FOUNDRY_SOLC`；可选 `FOUNDRY_BWRAP` 和 `FOUNDRY_PRLIMIT`，默认分别为 `/usr/bin/bwrap` 和 `/usr/bin/prlimit`。客户端不能修改这些值或执行参数。启动：

```sh
FOUNDRY_FORGE=/trusted/forge FOUNDRY_SOLC=/trusted/solc node server.js
```

通过标准输入输出逐行传递 UTF-8 JSON-RPC 消息；stdout 仅用于协议。典型工具参数：

```json
{"sources":[{"name":"Counter.sol","content":"pragma solidity 0.8.30; contract Counter { function value() external pure returns(uint) { return 1; } }"}],"tests":[{"name":"CounterTest.sol","content":"pragma solidity 0.8.30; import '../src/Counter.sol'; contract CounterTest { function testValue() public { require(new Counter().value() == 1); } }"}]}
```

测试代码可引用同次提交的 `../src/Counter.sol`；不提供 forge-std、其他依赖、用户配置、remappings、远程导入或任意命令选项。文件名只允许以 ASCII 字母开头、后接至多 63 个字母数字、下划线或连字符，再接 `.sol`。服务端将其放到固定的 `src/` 或 `test/` 内；每类至少 1 个，总数最多 32 个，单文件最多 128 KiB UTF-8，总计最多 512 KiB。拒绝 NUL 和重复路径。每条 JSON 消息最多 2 MiB。结果是工具文本中包含 `exitCode`、`signal`、`timedOut`、`truncated` 和合并的 `output` JSON；非零退出、超时或截断标为工具错误。

## 隔离与限制

每次运行由 bubblewrap 创建新的 user、mount、PID、network 等命名空间（`--unshare-all`），清空环境并禁用 capabilities；使用 `/tmp` tmpfs、自建 `/dev` 和工作目录，只读挂载系统 `/usr`、`/bin`、`/lib`、`/lib64` 以及管理员指定的两个可信二进制。输入通过文件描述符写入隔离环境中创建的临时文件，不写入宿主临时文件。Forge 的 FFI 禁用，offline 和指定 solc 双重固定，服务没有任意命令接口。缺失工具、目录、动态库、命名空间不可用或隔离启动失败时不会降级为宿主执行。系统目录在沙箱内可读，故不得在其中存放对请求者保密的信息。

prlimit 设置每进程 CPU 20/21 秒、虚拟地址空间 2 GiB、文件大小 16 MiB、文件描述符 128、按共享用户计数的进程数 4096、core 0；另外设置 30 秒墙钟超时及 stdout/stderr 合计 128 KiB 输出上限，超限即终止进程组。进程退出、服务收到 SIGINT/SIGTERM 或 stdin 关闭时尝试清理子进程；bubblewrap 的 PID 命名空间和 `--die-with-parent` 是第二道清理手段。一个服务进程同时只允许一个运行，请求繁忙立即报错。

`/tmp` 的 tmpfs **没有设置总大小限制**，本服务也**没有配置 cgroup**。这些 rlimit **不是整个进程树的总预算**：RLIMIT_AS/CPU 是逐进程，RLIMIT_NPROC 按真实 UID 统计且对特权用户可能无效；多个服务进程也不共享并发限制。没有 cgroup 总内存、CPU 和 PID 配额时，恶意或异常任务仍可能造成资源压力；在生产中应使用由管理员设置的 cgroup v2 总预算与服务级并发/连接限制。Linux 命名空间及内核并非完全安全边界；对于高度对抗场景还应有独立主机等额外隔离。服务器本身不提供认证或访问控制，不应直接暴露给不可信网络。

## 测试

```sh
node --test
```

单元测试检查输入路径、限额、命令组装和 stdio 握手；其通过不代表实际 Linux 隔离已验证。应在目标 Linux 上配合可信二进制及动态库另行运行真实 MCP 调用，确认成功测试、故意失败测试和网络/文件访问隔离、超时与清理。当前开发环境为 Windows，未运行该 Linux 集成测试，也没有使用 Docker 或 WSL。
