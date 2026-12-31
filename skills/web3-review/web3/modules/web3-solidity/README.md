# web3-solidity MCP server

Node.js 24.x / 26.x，MCP stdio / JSON-RPC 2.0，协议版本 2024-11-05；零 npm 依赖、运行过程不发起网络连接。只接受 analyze_solidity_source 的 source 字符串，最大 128 KiB。保守拒绝任何包含独立单词 import 的源码（包括注释和字符串）；拒绝路径及额外参数。

在 Linux 上设置绝对路径 WEB3_ROOT，并从该目录拥有以下预装工具后启动：

    WEB3_ROOT=/absolute/project/root node server.js

所需路径：toolchains/slither-0.11.6/bin/python、toolchains/solc-0.8.30/solc、/usr/bin/bwrap。工具链必须完整可执行并与宿主系统库兼容；此实现把整个 toolchains 只读映射到沙箱 /opt/toolchains；虚拟环境必须能够在该布局内运行，不能假定任意 venv 可搬迁。Python 可执行文件 realpath 需位于规范 toolchains 内，或落在 /usr/bin/python3 前缀的系统解释器。其他绝对路径依赖必须独立验证。配置根及工具链均应由可信管理员控制，运行用户不应能修改。请预先离线安装 Slither 及 solc；本项目不安装、下载或更新它们。

沙箱使用独立网络、用户、PID 等命名空间、只读系统和工具链、私有临时文件系统及空环境；源码通过 stdin 输入临时文件。runner 设置每进程地址空间 1 GiB、CPU 25 秒、进程数 32、文件 4 MiB 和文件描述符 64；外层 30 秒及 stdout/stderr 各 1 MiB。输出为 Slither JSON，必须 success=true，接受退出码 0 和 255（Slither 检测结果退出码）。同时只处理一个分析。异常只返回通用错误。临时文件位于 bwrap 私有 tmpfs，命名空间退出时移除。

运行测试：node --test server.test.js。测试注入 runner，离线验证协议与输入，未执行真实 Slither。

限制与风险：必须使用允许非特权 user namespace 的 Linux 和实际可用的 bwrap；Windows 原生无法运行真实沙箱。当前仅有 Windows 测试环境，因此未验证 Linux 上 bwrap 参数、工具链布局、Slither 返回码/JSON 或实际资源限制。RLIMIT_NPROC 按真实 UID 计数，可能与同 UID 进程共享，不是 cgroup 的可靠进程总数上限；RLIMIT_AS 是每进程限制，不是整个进程树的内存总量。tmpfs 容量未做独立总量配额，文件大小限制为每文件；若需应对敌意工具链或高强度多租户负载，应增加管理员配置的 cgroup v2 总内存/PID 限额、tmpfs 配额及 seccomp，并在目标环境验证。bwrap 不是内核漏洞的安全边界；工具链、宿主系统和 WEB3_ROOT 必须可信。服务的静态分析不保证发现所有漏洞。
