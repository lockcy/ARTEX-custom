# ARTEX Web3

[English](<README.en.md>) · [实现状态](<docs/IMPLEMENTATION-STATUS.md>) · [能力与限制](<docs/CAPABILITIES.md>) · [ARTEX 安装](<docs/INSTALL-ARTEX.md>)

**v0.2.0：可安装的 ARTEX Web3 能力附属包（installable capability addon）。** 它提供按需 MCP gateway、后端实现、七项方法技能、配置/诊断 CLI 和计划优先的安装/升级/卸载流程。默认即可运行纯 Node 离线审查；RPC、原生分析器和浏览器需要操作员另行启用、准备依赖。它是独立附属包，不是 ARTEX 官方发行或完整链审计产品。

本轮增加的是 **Solana/TRON/Cosmos/node 的输入事实检查、有限结构解析、源码/配置启发式与比较**。研究规划“158”不等于已实现 158 项；[实现账本](<docs/IMPLEMENTATION-STATUS.md>)逐项列出 implemented / input fact / heuristic / unsupported 合同。没有新增深度程序审计、非 EVM 编译/执行/fuzz、历史重放、共识或 IBC 证明验证。

## 能力和数量

| 范围 | 当前固定目录 | 默认行为 |
| --- | --- | --- |
| 原有能力 | 保留 EVM 只读 RPC、受限 Solidity/Foundry/Medusa、discovery、evidence/flow、经济计算、synthetic fixtures、浏览器接口 | 原九个纯离线模块默认启用；原生/网络依赖仍可选 |
| 新增离线 | `web3_solana` 5 工具、`web3_tron` 5、`web3_cosmos` 6、`web3_node_review` 2 | 四个逻辑 ID 默认启用，输入由调用者提供 |
| 新增 RPC | `web3_solana_rpc`、`web3_tron_rpc`、`web3_cosmos_rpc`、`web3_comet_rpc` | 默认关闭；每实例一个 chain-specific 有限 operation 只读工具 |
| 完整后端目录 | **28 个逻辑实例 / 86 个工具** | 默认 **13 个离线实例 / 27 个工具** |
| 模型侧 gateway | `catalog` → `describe` → `execute` | 始终只有 **3 个入口 schema** |

86 是完整配置目录的允许数量，不是每台主机已安装/已运行的工具数。实际可调用集合由启用模块、依赖、registry allowlist 和实际 `tools/list` 共同决定。详细名称、schema 和限制见[能力矩阵](<docs/CAPABILITIES.md>)及[模块合同](<docs/MODULES.md>)。

七项方法包括原有 [URL workflow](<skills/web3-url-workflow/SKILL.md>)、[evidence review](<skills/web3-evidence-audit/SKILL.md>)、[economic review](<skills/web3-economic-review/SKILL.md>)，加 [Solana](<skills/solana-program-review/SKILL.md>)、[TRON](<skills/tron-contract-review/SKILL.md>)、[Cosmos](<skills/cosmos-chain-review/SKILL.md>)、[node/RPC](<skills/chain-node-rpc-review/SKILL.md>)。均为 advisory method，声明 `mcps: web3_lazy`，不是宿主 hard policy。

## 从源包到离线可运行配置

使用原生 **Node.js 24.x 或 26.x**，从仓库根运行。默认模块仅用 Node 内建模块，不需要 `npm install`、Python、Go、Java、链节点或浏览器。原有可选原生工具仍为 native Linux only；不启动 Docker、WSL、虚拟机或替代 ARTEX 服务。

已有 checkout 可直接配置。分发源包时使用[打包与解包说明](<docs/PACKAGING.md>)；以下路径均为操作员占位符，父目录须已存在，输出 leaf 须不存在。Windows 使用本机盘符绝对路径。

~~~sh
# 从源码创建 source-only release archive：
node scripts/package-addon.mjs --out /absolute/releases/artex-web3-0.2.0.tar.gz
# 使用随发行提供的解包器，核对已独立取得的真实 SHA-256：
node bin/unpack-addon.mjs --archive /absolute/releases/artex-web3-0.2.0.tar.gz --out /absolute/addons/artex-web3 --sha256 ACTUAL_ARCHIVE_SHA256
~~~

解包器先验证受限归档与文件摘要，再创建新目录；不执行安装钩子、不下载依赖、不联网。SHA-256 仅提供字节完整性，**不是签名、发布者身份或供应链认证**。不要把示例摘要占位符当真实值；完整步骤见[打包合同](<docs/PACKAGING.md>)。

在最终 ARTEX 执行宿主的源码根目录运行：

~~~sh
node bin/artex-web3.mjs catalog
node bin/artex-web3.mjs configure --config config/offline.example.json --out /absolute/private/web3-config
node bin/artex-web3.mjs doctor --registry /absolute/private/web3-config/registry.json --addon-manifest manifest.json
~~~

[最小配置](<config/offline.example.json>)启用默认离线集合；[可选配置](<config/optional.example.json>)展示显式选择。配置 version 1 向后兼容，version 2 可用；新链 endpoint 使用 `chainRpc.<moduleId>.endpoint`，原 EVM 使用 `rpc.<moduleId>.endpoint`。启用模块和提供 endpoint 是独立操作，不会默认连接公共链。

`configure` 在新私有输出目录生成 `registry.json`、`gateway-config.json` 和 artifacts。这个**配置 bundle 包含 host MCP config 和 registry**；源包携带生成器，配置必须在最终宿主生成。它不自动安装 Node/Python/Go/Java、analyzer、browser 或 ARTEX binary。现有目录即使为空也拒绝，`--force` 不受支持。`doctor` 只做 stat/read 兼容与打包元数据检查，**不 spawn、不联网、不验证真实后端版本/隔离/链数据**。

生成的 gateway 形状如下，真实值以该宿主输出为准：

~~~json
{
  "command": "<absolute-node-executable>",
  "args": ["--max-old-space-size=256", "<absolute-addon>/gateway/src/cli.mjs", "--registry", "<absolute-private-output>/registry.json"],
  "env": {}
}
~~~

只注册一个 `web3_lazy`。registry 是可信管理员的可执行配置；不要让目标网页、上传代码或模型改写 executable/env。只读 RPC endpoint 保留在私有 registry 中；新链 endpoint 为公共 HTTPS root-only，无 auth/query/fragment，可显式端口。不要把密钥放在 URL、命令行、文档或版本控制中。

## ARTEX 计划安装与验证

**先把源码放在 ARTEX 实际启动 stdio child 的主机，再在同一宿主 configure → doctor → install plan → reviewed apply/readback verify。** Node、源码、registry 的绝对路径必须对 ARTEX 进程有相同含义和访问权。远程 HTTPS 管理 API 不上传文件；本包不自动 scp、push、部署到任意远端或 apply live 配置。移动源码/配置后应重新生成并核对路径。

[安装器](<integrations/artex/install.mjs>)的精确流程、receipt 和失败处理见[ARTEX 安装说明](<docs/INSTALL-ARTEX.md>)。下例使用保留域名占位符，不是要访问的真实服务：

~~~sh
node integrations/artex/install.mjs plan --api https://artex.example.invalid --state /absolute/private/state.json --registry /absolute/private/web3-config/registry.json --node /absolute/node --plan /absolute/private/install-plan.json
# 人工审阅实际 plan 后，用其中真实 fingerprint 替换占位符：
node integrations/artex/install.mjs apply --api https://artex.example.invalid --state /absolute/private/state.json --registry /absolute/private/web3-config/registry.json --node /absolute/node --plan /absolute/private/install-plan.json --confirm ACTUAL_REVIEWED_PLAN_FINGERPRINT
~~~

- 默认 profile 为 `all`，向 **Worker/Pentest** 增量绑定七项技能和 `web3_lazy`。可选 `--profile solana-program-review,chain-node-rpc-review` 选择 manifest 内技能名子集。Auto/Main/Planner/Reporter/独立入口不加 Web3 绑定；保留现有 tools、角色 prompt 和 **host model inheritance**，不覆盖 provider/model/default/PATH。
- token 只从 `ARTEX_MGMT_TOKEN` 或 `--token-stdin` 读取，不支持明文 token 参数。默认仅回环可用 HTTP，远程 HTTP 须显式 `--allow-insecure-http`；不绕过 TLS。
- 新 gateway 用公开 `--registry` args 和显式 `env: {}`，严格匹配可验证复用，**复用不领取所有权**。旧 env-based 配置被 API 掩码后仍不可核验，保留 conflict/manual migration，不 silent overwrite。
- `upgrade` / `uninstall` 不带 `--confirm` 仅生成相应计划；带真实匹配指纹才执行。upgrade 仅处理完整 receipt 中且当前状态精确匹配的 **owned** 资源，拒绝 drift/partial；reused/foreign/model 不覆盖。uninstall 仅删除可核验 owned 新增项，foreign bindings 可能要求保留 resource；不承诺万能自动回滚。
- apply 执行后会进行 API readback 验证；这不代表实际模型任务、native analyzer、RPC 或用户业务审计已运行。本 release 的实际验证层次以[验证记录](<docs/VALIDATION.md>)为准。

[专用入口 preset](<presets/web3-master.json>)和[提示词](<prompts/web3-master.md>)仍是人工参考，默认安装器不创建 `web3_master`。任务派发、面板模型与附件传播属于宿主能力；[宿主补丁说明](<docs/HOST-PATCHES.md>)不自动部署任何补丁。

## 按需调用与结果边界

1. `catalog {}` 只读缓存目录，不启动后端。
2. `describe {"module":"web3_solana"}` 才启动选定 backend，返回真实 schema 与允许工具交集；初始化/发现共用 12 秒。
3. `execute` 使用 describe 返回的**完整工具名**和实际 schema。普通调用 60 秒，名称含 browser 的模块 90 秒。

超时、退出或协议错误关闭当前 child；**不自动重放**。中断不证明无副作用。新 RPC 每调用只发一个受限请求、不重试或跟随重定向；操作集合和分页上限见[模块合同](<docs/MODULES.md>)。浏览器若使用，完成后关闭不用的任务 tab/context。

供给的地址/IDL/source/permission/Wasm/IBC/node 数据都是输入事实；源码和配置输出是候选启发式。比较一致不等于来源独立或链状态真实。没有新增签名、写入、广播、任意 RPC、模拟、订阅或扫描。保留 EVM synthetic fixture → Foundry 路径是**部分合成状态**，不是认证 historical fork；经济工具是显式参数算术，不是完整 MEV/流动性模型；graph/flow 不自动持久化证据。

## 本地验证与文档

~~~sh
node scripts/check-repository.mjs
node scripts/test.mjs
node scripts/smoke-offline.mjs
~~~

[静态检查](<scripts/check-repository.mjs>)、[测试入口](<scripts/test.mjs>)和[离线 MCP 演练](<scripts/smoke-offline.mjs>)检查结构、mock/协议与合成输入调用。它们不等于真实 ARTEX 部署、目标扫描、live RPC、模型自主审计或 native Linux/Chromium 验证；历史数量不作为本轮结果。查看[实际验证记录](<docs/VALIDATION.md>)。

| 文档 | 内容 |
| --- | --- |
| [实现状态](<docs/IMPLEMENTATION-STATUS.md>) / [能力](<docs/CAPABILITIES.md>) | 已实现、启发式和未支持合同及计数 |
| [架构](<docs/ARCHITECTURE.md>) / [模块](<docs/MODULES.md>) | 职责、工具输入、解析与执行边界 |
| [打包](<docs/PACKAGING.md>) / [安装](<docs/INSTALL-ARTEX.md>) | source archive、同宿主配置、plan/apply/upgrade/uninstall |
| [兼容性](<docs/HOST-COMPATIBILITY.md>) / [依赖](<docs/DEPENDENCIES.md>) | Node 24/26、可选原生 Linux 前提 |
| [安全](<docs/SECURITY.md>) / [宿主补丁](<docs/HOST-PATCHES.md>) | 管理员配置、凭据、隔离与宿主职责 |
| [来源](<docs/PROVENANCE.md>) / [引用核验](<docs/REFERENCES.md>) | 固定上游参考、来源标签与引用限度 |
| [贡献](<CONTRIBUTING.md>) | 离线开发与验证要求 |

采用 [GNU AGPL v3](<LICENSE>)，保留 [NOTICE](<NOTICE>)。宿主参考为 [ARTEX `6479ed70f339057118e32b93df238850eed658b7`](https://github.com/BaaRai/ARTEX/tree/6479ed70f339057118e32b93df238850eed658b7) 和 [Norma `v0.4.13`](https://github.com/BaaRai/Norma/tree/v0.4.13)，gateway 使用 [MCP `2024-11-05`](https://modelcontextprotocol.io/specification/2024-11-05)。本包不暗示上游背书，也不捆绑宿主、第三方编译器、Python 环境、Go/Java 节点或浏览器二进制；第三方许可和供应链验证由各自依赖合同约束。
