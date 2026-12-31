# Solidity MCP（stdio，2024-11-05）

无 npm 依赖。此服务仅提供 `analyze_solidity`，接收显式源文件映射和主文件，调用固定的 Slither/solc。不会下载工具链或第三方依赖。Node 24.x 或 26.x；运行分析仅支持 Linux。

## 安装前提与启动

管理员需事先以可信方式准备以下文件和完整运行时依赖；目录及其内容必须由管理员控制，不能被调用者写入。不要把用户输入放在 WEB3_ROOT 中。

- `$WEB3_ROOT/toolchains/slither-0.11.6/bin/python`（及其所需完整 Python 环境）
- `$WEB3_ROOT/toolchains/solc-0.8.30/solc`
- `/usr/bin/bwrap` 和 `/usr/bin/prlimit`，Linux 内核允许 bwrap 的用户和网络命名空间。

WEB3_ROOT 必须是无符号链接的规范绝对路径；工具链的完整版本与内容由管理员保证，程序不下载、不验证签名，也不根据目录名验证版本。Slither 的 Python 虚拟环境必须在上述路径和只读系统运行库中可正常工作。通过虚拟环境的 python -I -m slither 启动，避免脚本 shebang 对路径的限制。隔离目录必须包含工具的全部依赖。启动：

```sh
WEB3_ROOT=/opt/web3 node server.mjs
```

stdin/stdout 采用 MCP 的一行一个 JSON-RPC 对象格式，标准输出仅用于协议；服务逐条串行处理消息，等待输出写入完成后继续读取；超过上限的行被丢弃并返回错误。先发送协议版本 `2024-11-05` 的 initialize，再发送 notifications/initialized 和 tools/list 或 tools/call。示例工具调用：

```json
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"analyze_solidity","arguments":{"main":"src/Main.sol","files":{"src/Main.sol":"pragma solidity ^0.8.0; import './Lib.sol'; contract Main is Lib {}","src/Lib.sol":"pragma solidity ^0.8.0; contract Lib {}"}}}}
```

结果的 text 字段是包含 `exitCode`、`signal`、`stdout`、`stderr` 的 JSON 字符串；stdout 是 Slither JSON。仅当进程未收到信号、退出码为 0 或 255，且 Slither JSON 的 success 为 true 时判定成功；其余情况视为工具错误。不可用的沙箱、超时、输出过量和非法输入都返回工具错误，不会退回宿主机直接执行。

## 输入约束

只接受 `files` 和 `main`。最多 32 个文件，每个至多 128 KiB，总共至多 512 KiB；协议消息最多 1 MiB。文件名必须是 POSIX 相对路径，分段仅由 ASCII 字母、数字、下划线、点、加号、@、连字符组成，不能为 . 或 ..，不能以 - 开头，且以 .sol 结尾。主文件必须存在于映射；文件路径不能同时作为另一文件的目录前缀。每个 import 的路径必须是 `./` 起始，不含上溯段、绝对路径、反斜杠或转义，解析到导入文件所在目录下的显式映射项。支持 Solidity 的常见导入形式；无分号、复杂字面量或其他不支持的形式会被拒绝。所有文件都经过扫描，注释及普通字符串中的 import 不视为指令。实际语法由 solc 验证。无 remapping、包下载或主机项目自动发现。

## 隔离与限制

源代码只通过文件描述符传给 bwrap 的 `--file`，落在沙箱 `/work` tmpfs；不写宿主机临时文件或命令行参数。`/tmp` 也是独立 tmpfs。通过 `--unshare-all` 禁用外部网络，固定以绝对路径执行命令，无 shell。仅挂载所选工具链与宿主机系统运行库（/usr、/bin、/lib、/lib64，只读），不挂载宿主工作目录或用户主目录。solc 固定 base-path 与 allow-paths 为 /work，且 import 在服务端限制为已提供文件。系统运行库及工具链在沙箱内可读，所以它们必须不含需对分析进程保密的信息；该隔离依赖 Linux 内核、bubblewrap 和可信工具链，不是对恶意管理员或内核的安全保证。

单次分析限制 CPU 15 秒、墙钟 30 秒、地址空间 2 GiB、文件大小 16 MiB、进程数 2048、文件描述符 128，stdout 和 stderr 合计 1 MiB。超过墙钟或输出限制时终止进程组并等待子进程关闭；5 秒内未确认关闭时返回清理未确认错误，并拒绝后续分析直到收到关闭事件；进程数限制按实际 UID 统计并包含该 UID 的其他进程和线程，不是独立的沙箱配额；同时设置 RAYON_NUM_THREADS=2。资源限制并非 cgroup 级进程或总内存配额，生产部署应另行设置宿主级配额。

## 测试与当前验证范围

```sh
node --test
```

测试覆盖路径、导入、大小上限和 stdio 协议，非 Linux 平台验证拒绝执行。当前开发环境为 Windows，未执行真实 Linux bwrap/Slither 集成；部署前须在目标 Linux 机器验证环境、相对导入、未映射及绝对路径拒绝、网络隔离、超时和输出限制。测试不证明内核沙箱安全。
