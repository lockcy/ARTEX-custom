# Native toolchains / 原生工具链准备

本目录只存放说明和[版本需求清单](<versions.json>)，**不捆绑第三方二进制、Python 环境、浏览器或 node_modules**。启动/配置/doctor 不会自动下载、安装或探测执行这些依赖；只有显式启用的模块收到工具调用后才会启动其预装依赖。本页命令是供管理员在独立的、原生 Linux 主机上审核后手动采用的示例；本次文档核验没有运行任何安装或二进制下载。官方公开文档核验日期为 **2026-12-11（Asia/Taipei）**，成功/失败与证据限制见[引用表](<../docs/REFERENCES.md>)。

不使用 Docker、WSL、虚拟机或容器替代原生 Linux。缺少 Linux namespaces、bubblewrap 或浏览器 sandbox 时应保持模块禁用，不得改为宿主直接执行或添加 --no-sandbox。

## 1. Exact layout / 精确目录布局

这里的 WEB3_ROOT 是配置字段 toolchainRoot 传给子进程的环境变量，不是本仓库路径的别名。它须是由管理员控制的规范绝对路径；不能以请求者可写目录、任意 symlink 或用户项目代替。

	tree (示例 WEB3_ROOT=/opt/artex-web3-runtime)
	WEB3_ROOT/
	  toolchains/
	    slither-0.11.6/
	      bin/python
	      bin/python3
	      lib/...                 # 完整 venv、site-packages 及必要依赖
	      pyvenv.cfg
	    solc-0.8.30/
	      solc                    # 原生 Linux solc，不是 solcjs
	    medusa-v1.5.1/
	      medusa
	    foundry-v1.10.1/
	      forge
	  medusa.lock                 # Medusa 的共享 flock 路径

不能只复制 venv 的解释器或 Slither 启动脚本。Slither 与 crytic-compile 的 Python 包、标准库、动态库和其他所需运行文件必须在允许的只读挂载中完整可用。工具链及其父目录不可被源码/HTML 提交者修改；不要把敏感文件放入这些树。

- 单文件 Slither 使用 bin/python，见[实现](<../modules/web3-solidity/server.js>)及[固定 runner](<../modules/web3-solidity/runner.py>)。
- 项目 Slither 使用 bin/python，见[实现](<../modules/web3-project-solidity/runner.mjs>)。
- Medusa 使用 bin/python3 调用 crytic_compile 与 slither，且依赖以上四个工具链目录，见[实现](<../modules/web3-medusa/server.js>)。
- 独立 Foundry 只需要 forge、solc 及隔离工具，路径可通过配置 override，见[实现](<../modules/web3-foundry/runner.js>)。

目录名是代码期望的路径，不是对版本、SHA-256 或来源的自动证明。[版本清单](<versions.json>)是说明性元数据，不是安装器或运行时的完整性验证器。

## 2. System packages / 管理员手动安装的系统前提

Debian/Ubuntu 系发行版可审阅系统软件源后采用以下示例。其他发行版请使用其官方包管理器；这些包名和当前软件源版本不能替代具体主机的兼容性验证。

~~~sh
# 示例而非自动执行步骤；先审阅 apt 源和拟安装的包。
sudo apt-get update
sudo apt-get install --no-install-recommends bubblewrap util-linux python3 python3-venv ca-certificates
~~~

- 固定系统路径为 /usr/bin/bwrap；项目 Slither、Foundry 和浏览器还使用 /usr/bin/prlimit；Medusa 另外使用 /usr/bin/taskset 与 /usr/bin/flock；离线浏览器使用 /usr/bin/flock 与 /usr/bin/node。
- /usr、/bin、/lib、/lib64 中的系统库是只读挂载。必须保护这些目录，并满足各原生可执行文件的动态链接依赖。
- 运行服务应使用专用非特权 UID；内核须允许所需 user/network/PID namespaces。离线浏览器还需要 Chromium 的嵌套 sandbox 真正工作。
- Node 的支持范围以[依赖说明](<../docs/DEPENDENCIES.md>)和根包的 engines 为准。不要把发行版 apt 中的旧 Node 当作满足要求。
- rlimit、flock 和单进程 lease 不构成跨进程树的总资源配额；生产主机需要独立审阅 cgroup v2、服务级并发、内存和存储限制。

## 3. Slither 0.11.6 in a venv / 不安装进系统 pip

[官方 0.11.6 README](<https://raw.githubusercontent.com/crytic/slither/0.11.6/README.md>)写明 Python 3.10+、Slither 与 solc/编译框架的关系。这里采用专用 venv，不使用 sudo pip、系统 pip、未固定版本的 uvx 或安装脚本管道。

~~~sh
# 在已批准的最终 canonical WEB3_ROOT 直接建立环境，勿事后移动 venv。
# 例：管理员已授予 provisioning 用户对该专用目录的受控写权限。
export WEB3_ROOT=/opt/artex-web3-runtime
python3 -m venv "$WEB3_ROOT/toolchains/slither-0.11.6"
"$WEB3_ROOT/toolchains/slither-0.11.6/bin/python" -m pip install 'slither-analyzer==0.11.6'
~~~

此 pip 示例**会联网并安装包**，仅在管理员明确选择安装时手动运行；不是仓库的启动前置动作。只固定顶层包不代表传递依赖已可复现。生产环境应审查依赖解析结果并保存 lock/requirements 与包摘要；若采用预先审核的 wheelhouse，可使用以下形式，不要编造摘要：

~~~sh
"$WEB3_ROOT/toolchains/slither-0.11.6/bin/python" -m pip install --no-index --find-links /trusted/wheelhouse --require-hashes -r /trusted/slither-requirements.txt
~~~

后者要求管理员先准备完整、真实、带哈希的 requirements 和 wheelhouse；仓库不提供它们。确认包含兼容的 crytic-compile。完成审阅后才对服务账户移除工具链写权限；不要递归去除共享锁所需的单独文件权限。

### venv paths across bubblewrap / 不要把原路径 bind 当作搬迁错误

这三个运行器的布局**不同**，应分别验证：

| 运行器 | 宿主到 sandbox 的实际布局 | 部署含义 |
|---|---|---|
| 项目 Slither | 把 slither-0.11.6 与 solc-0.8.30 只读绑定到各自的**原始绝对路径**，按需建立父目录 | 在最终 WEB3_ROOT 建立的 venv 不因进入 bwrap 而被重定位；使用同一个 bin/python -I -m slither。不要误报成 /tools 下搬迁失效。 |
| 单文件 Slither | 整个 toolchains 被绑定到 /opt/toolchains，并以 /opt/toolchains/slither-0.11.6/bin/python 启动 | 与原路径不同；不能保证任意已有 venv、绝对 shebang 或外部依赖都可搬迁。 |
| Medusa | 四个选定目录映射为 /tools/medusa、/tools/foundry、/tools/solc、/tools/slither | 固定 wrappers 用 /tools/slither/bin/python3 -m crytic_compile / -m slither 避免入口脚本 shebang，但不证明所有 Python 运行库都可搬迁。 |

项目模式以 python -I 启动；PYTHONPATH、当前目录或激活脚本不是替代完整 venv 的办法。若 Python 使用系统 /usr 下标准库或共享库，它们必须出现在已有只读系统挂载内；指向未挂载的自定义 home、外部前缀或可写依赖会失败。不要用随意 symlink 绕过 canonical-path 检查。对于单文件和 Medusa 映射布局，管理员必须实际验证选定 venv 的可用性；若不兼容，保持相应模块禁用，另行评审修复，不要关闭隔离。

## 4. solc / Medusa / Foundry: user-selected official assets

不得使用盲目的 curl | bash、自动更新到 latest、镜像来源不明的二进制或伪造的 SHA-256。先在[官方引用表](<../docs/REFERENCES.md>)核对固定版本与平台，再由管理员手动下载官方 release 资产到**隔离的 staging 目录**，在验证完成前不执行、不安装。

1. 选择目标 Linux 架构和 ABI（例如 amd64 或 arm64）；核对该版本是否实际提供官方资产，不猜资产名。
2. 获取同一 release 的官方 checksum、签名或 attestation（如果该 release 提供）；记录 URL、版本、平台、资产名与取得日期。
3. 计算本地摘要，与官方提供的值逐项比较；若发布者提供签名/attestation，还要按其官方流程验证发布者身份与工作流。只有自己计算的 SHA-256 不能认证来源。
4. 失败、缺少官方验证材料或身份不明确时，停止部署或按明确的人工供应链评审流程处理；不能把缺失数据写成“verified”。
5. 检查归档成员没有绝对路径、..、不受控 symlink；在 staging 解包，经审批后仅把所需文件放到精确路径。最后才允许手动执行可信已验证文件的 --version，并通过该模块真实 Linux MCP 调用验证。

### solc 0.8.30

[官方 0.8.30 安装文档](<https://docs.soliditylang.org/en/v0.8.30/installing-solidity.html#static-binaries>)说明平台目录下的 list.json 及 sha256/keccak256；平台构建列表可从[官方 Linux AMD64 索引](<https://binaries.soliditylang.org/linux-amd64/list.json>)或其[官方源码镜像](<https://github.com/ethereum/solc-bin/blob/gh-pages/linux-amd64/list.json>)人工取得。精确选择 version 0.8.30 对应的完整构建名、路径与摘要。这里未下载该索引或二进制，也不硬编码未验证摘要。原生 solc 不是 npm solc 所提供的 solcjs；二者 CLI 不兼容，不能直接替换本运行器的 solc。

### Medusa v1.5.1

从[官方固定 release](<https://github.com/crytic/medusa/releases/tag/v1.5.1>)选择实际存在的目标平台资产，按照该 release 提供的校验材料验证后放到 medusa-v1.5.1/medusa。参见[版本化安装说明入口](<https://raw.githubusercontent.com/crytic/medusa/v1.5.1/README.md>)；其上游“latest”示例不改变本仓库固定的 v1.5.1。这里没有取得或验证某个 Medusa 资产 checksum，不声明此版本必有签名/attestation。Medusa 实际调用还需要 Foundry、solc、Slither/crytic-compile，不是只放一个 medusa 文件即可。

### Foundry v1.10.1

从[官方固定 release](<https://github.com/foundry-rs/foundry/releases/tag/v1.10.1>)选择原生 Linux 资产。管理员可按[官方验证说明](<https://www.getfoundry.sh/introduction/verifying-releases>)对已经手动下载的归档验证构建证明，例如：

~~~sh
# ARCHIVE 须是管理员已经选定、下载并核对为 v1.10.1 的官方资产。
# gh 须由管理员通过可信系统包准备；此命令查询公开验证材料，不是本仓库执行动作。
gh attestation verify "$ARCHIVE" --repo foundry-rs/foundry --signer-workflow foundry-rs/foundry/.github/workflows/release.yml
~~~

目标 release 没有可用 attestation 或命令失败时应停止，不跳过验证继续。官方文档提醒 foundryup 某些版本只是比较 attestation 中的摘要，缺失 attestation 时可能跳过，也与验证签名不同；本仓库不运行 foundryup。只需要 forge，不要求打包 cast/anvil/chisel，也没有签名、广播或在线 fork 接口。

## 5. Browser dependencies are separate / 浏览器依赖独立配置

WEB3_BROWSER_ROOT **不是** WEB3_ROOT/toolchains；使用独立可信目录，详见[浏览器依赖与安装边界](<../docs/DEPENDENCIES.md#browser-dependencies>)。需要：

~~~text
WEB3_BROWSER_ROOT/
  node_modules/playwright/        # 含完整依赖，API 至少支持 routeWebSocket
  browsers/                      # 与所选 Playwright 精确匹配的 Chromium
  .web3-browser-offline.lock      # 常规文件，服务 UID 所有，0600，nlink=1
~~~

离线渲染器不是在线 Playwright MCP。在线模块另需精确 @playwright/mcp@0.0.83 的可信依赖树和 explicit onlineBrowser 配置。不要把 MCP 版本号 0.0.83 当作 Playwright 库版本号，或将 onlineBrowser.browsersPath 当作离线 web3BrowserRoot。

## 6. Before enabling / 启用前的人工验收

- [配置示例](<../config/offline.example.json>)默认只开纯 Node 离线模块；只对已经准备的可选依赖设置 modules 中的 true。精确字段见[依赖说明](<../docs/DEPENDENCIES.md#configuration>)。
- doctor 是只读文件/配置检查，不证明命名空间可用、实际版本、签名有效、动态库齐全、工具兼容或恶意输入安全。
- 在原生 Linux 上逐个验证正常、故意失败、网络拒绝、未映射路径拒绝、资源上限、并发锁、超时和子进程清理。项目相对 import、Medusa property_ 与真实失败属性、Chromium sandbox 故意失效均应独立验收。
- 本页没有运行原生 Linux 集成测试；Node 单元测试通过不等于上述验收通过。保留缺失依赖/不兼容状态，不自动改走宿主执行。

**English summary:** Native tools are optional, operator-provisioned and never vendored or automatically downloaded. Preserve the exact versioned tree, use a Python 3.10+ venv with slither-analyzer==0.11.6, verify official assets before executing them, and validate each sandbox layout on native Linux. Project Slither preserves the original venv path; the legacy single-file and Medusa runners remap it and do not promise arbitrary venv relocatability. Browser dependencies use their own trusted root and lock.
