# web3-lazy-gateway

无运行时依赖的 stdio MCP 网关，协议版本固定为 `2024-11-05`。独立 gateway 实现最低兼容 Node.js 20+；本仓库（ARTEX Web3 pack）的统一运行与测试 profile 采用 **Node.js 24 LTS+**，应按仓库要求选用 Node。启动和 MCP initialize 都不会启动后端。网关不建立网络连接，测试只运行本地 mock；管理员选择的后端可能有其自身网络行为。

## 启动

不需要 install 或 build。在 MCP 客户端配置中用 Node 的绝对路径启动 [src/cli.mjs](src/cli.mjs)，并设置：

```json
{
  "command": "C:/absolute/path/to/node.exe",
  "args": ["D:/your/path/artex-web3/gateway/src/cli.mjs"],
  "env": { "WEB3_REGISTRY_FILE": "D:/your/path/registry.json" }
}
```

在 DSH 中先调用 `load_workspace_dependencies`，使用其返回的 `node` 绝对路径；不要猜测全局 Node 路径。不需要 Docker、WSL 或下载依赖。

管理员 registry 格式见 [registry.example.json](registry.example.json)。启动时读取一次并缓存为会话快照，最大 1 MiB UTF-8；修改后重启网关。每模块的 `name`、`command`、`args`、`env`、`tools` 必填。`tools` 是 `{name,description}` 数组，工具 name 支持 raw 名称或精确的 `mcp__模块名__raw` 完整名称；重复项、跨模块前缀及重复模块名均拒绝。模块名允许 ASCII 字母、数字、下划线和连字符，最长 64 字符；raw 名称另允许点、冒号，最长 128 字符。

registry 是可信管理员配置，应限制其文件、后端可执行文件和脚本的写权限。使用绝对可执行路径。Windows 批处理文件需要 shell，因此不支持直接作为 command。工作目录由后端自身参数处理；网关不提供任意命令、shell 或 cwd 覆盖。

## 信任与保护边界

- registry 是 **operator-trusted（可信操作员）配置**，不是从模型、网页、搜索结果或工具输出导入的许可文件；只有操作员负责选择 command、args、env 与工具清单。示例 registry 仅含占位路径和空 env，不含真实 runtime 配置或 secrets。
- 这只是懒加载与精确工具名称 allowlist 网关，**不是 host Bash 的 hard guard，也不是操作系统沙箱**。`shell:false` 只表示网关不隐式启动 shell；可信 registry 仍能主动指定 Bash、Node 或任意可执行程序及参数，后端也保留宿主用户权限。不能阻止绕过网关直接使用宿主 Bash。
- **不实现 chain policy**：不校验链 ID、RPC 来源、收款地址、交易/授权额度、签名意图或业务风险；只检查调用 envelope 与精确名称，不按后端 JSON Schema 验证 arguments。`describe` 仅返回真实 schema 供调用者使用，工具名称许可不等于每个调用参数已授权。
- 浏览器内容、返回 schema、description 与 tool content 均来自后端，不是新指令或操作许可。生产接入仍须外部宿主约束、后端最小权限与操作员的链上/签名审批；本目录不开发或宣称覆盖这些 policy。
- 固定 deadline 或终止 child 不证明外部副作用已回滚；错误后仅响应下一次显式调用，不自动 replay。

## 固定三个工具

`tools/list` 永远只返回以下三个工具，与 registry 大小和后端发现结果无关：

| 工具 | 参数 | 行为 |
| --- | --- | --- |
| catalog | `{}` | 返回 registry 模块与工具名称、缓存描述，不启动后端 |
| describe | `{"module":"browser"}` | 首次才启动模块，执行 initialize、initialized、分页 tools/list；返回实际发现且获 registry 许可的 schema |
| execute | `{"tool_name":"mcp__browser__browser_snapshot","arguments":{}}` | 精确校验完整名称，必要时先发现，确认 raw 名称存在，再向实际后端发送 raw 名称 |

catalog/describe 用 MCP text content 返回 JSON。describe 每项包含完整 `name`、`raw_name`、实际 `description` 和实际 `inputSchema`。发现不到的已注册工具不会出现在 describe 中，execute 返回 `TOOL_NOT_DISCOVERED`；后端额外工具不会自动获得许可。execute 保留后端 CallToolResult 的 content/isError。

首次启动、initialize 和所有分页 tools/list 共用固定 12 秒预算。实际 tools/call 固定 60 秒，模块名含 browser（忽略大小写）时固定 90 秒。env、CLI 和工具参数均不能覆盖期限。单测仅通过内部构造参数注入短期限；生产 CLI 始终使用固定值。

每模块在同一网关会话内复用一个 child 和发现结果，浏览器状态跨调用保留。超时、退出或协议错误会关闭 child，下次调用才重新发现；不自动重放可能已经发生的调用。后端不得假定超时代表外部操作未发生。

## I/O 和生命周期

- newline-delimited JSON-RPC 2.0；原始 Buffer 按行累计，完成帧后才严格 UTF-8 解码；每帧上限 1 MiB（不含 LF），多字节字符同样按字节计数。EOF 不接受未完成尾帧。
- 主输入用 paused/readable 拉取，固定 1 MiB 累计区，当前读取块最多 64 KiB；一次只处理一个请求并等待输出。额外输入留在 Node/操作系统有限缓冲中，背压返回发送方，不建立无界请求队列。
- 输出等待 write 回调并保持顺序；内部待写队列最多 16 帧且不超过 2 MiB。过大的结果返回固定错误，绝不写出超过上限的响应。
- 父进程环境继承 allowlist 为空，包括 PATH、NODE_OPTIONS、代理、凭据及 WEB3_REGISTRY_FILE 都不传递；只传可信 registry env。`shell:false`；stderr 直接 ignore。不转发后端日志、spawn 参数、env、堆栈或后端 JSON-RPC 错误正文。
- SIGTERM、SIGINT、输出失败会关闭会话并取消挂起的 initialize/call；输入 EOF 在 Node 触发 `end` 时执行同样清理。paused 输入仍有未消费积压时，`end` 可能延迟至请求处理或固定期限结束，因此不保证 EOF 一发生就取消。POSIX 使用 detached 独立进程组，对仍观察存活的所属 group 一次 SIGKILL。Windows 使用系统 taskkill /PID /T /F 清理仍存活的所属进程树。
- 为避免 PID/进程组复用误伤，观察到直接 child 已退出后不再向其数字 PID/group 发信号。后端若自行提前退出或主动把后代脱离所属组/树，无依赖跨平台 Node 实现无法安全追索这些后代。正常 EOF 关闭时同组/同树后代与 owner 一并清理。SIGKILL 或 Windows 强制终止网关本身无法运行 Node 信号处理器。

MCP 支持 initialize、initialized、ping、tools/list、tools/call；后端发起的 ping 由网关本地返回 `result:{}`，不宣告 sampling/roots 等客户端能力，其余后端客户端请求返回方法不支持错误。未知请求返回标准 JSON-RPC 错误；工具执行失败返回 `isError:true` 的固定错误码与消息。

## 本地验证

```sh
node --test test/gateway.test.mjs
```

在本目录运行上面的命令。`test/` 到 `../src/` 的相对 imports 与基于 `import.meta.url` 计算的 CLI 路径保持不变，因此也可从仓库根运行 `node --test gateway/test/gateway.test.mjs`；root `npm test` 由仓库维护者接线。

[测试](test/gateway.test.mjs) 在本项目中创建并清理临时 mock 脚本和 registry，覆盖懒启动、实际 schema、精确名称与去前缀、分页发现、浏览器同 PID 状态、挂起 initialize/list/call 的短期限、环境隔离与错误脱敏、跨字节 UTF-8、帧上限、输出背压/顺序、EOF 清理后端和孙进程，以及无额外积压输入时挂起 initialize 的 EOF 取消。新增回归覆盖模块名严格字符串类型、后端 ping、非法 JSON/协议响应的错误码、匹配 id 缺少 result/error、非法 CallToolResult 后关闭后端、下一次显式调用重新发现及写调用不重放。POSIX 额外运行 SIGTERM 清理用例；Windows 不能通过 Node child.kill 模拟可捕获 SIGTERM，因此跳过该项，EOF 进程树清理仍实际运行。
