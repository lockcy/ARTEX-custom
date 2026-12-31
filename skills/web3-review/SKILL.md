---
name: web3-review
description: Web3 / 智能合约 / 链上证据的离线分析技能。拿到合约地址、合约源码或字节码、交易/区块浏览器链接、链上资金流或代理可升级性等 web3 相关目标，需要做合约审计、识别风险模式、梳理资金流向、比对 RPC 结果、或从文本中抽取链上指标（地址/交易哈希/链 ID）时加载。全部为离线分析，不向任何链或 RPC 发请求。涉及 mcp__web3_lazy__catalog / describe / execute 时按本技能流程操作。
mcps: web3_lazy
---

# Web3 / 合约离线审计

工具由 MCP 服务器 `web3_lazy` 提供（一个离线 lazy gateway，加载本技能后可用）。它只暴露 **3 个元工具**，背后托管 13 个离线模块、共 27 个具体工具，**按需惰性加载**：

- `mcp__web3_lazy__catalog` —— 列出全部模块及其工具（先调它看有什么）
- `mcp__web3_lazy__describe` —— 查某个模块的工具详情与入参 schema
- `mcp__web3_lazy__execute` —— 真正执行某个具体工具

调用统一走 `ExecuteExtraTool`：

```
# 1) 看目录
ExecuteExtraTool({"tool_name":"mcp__web3_lazy__catalog","params":{}})

# 2) 查某模块（如离线指标抽取模块 web3_offline）的工具
ExecuteExtraTool({"tool_name":"mcp__web3_lazy__describe","params":{"module":"web3_offline"}})

# 3) 执行具体工具：execute 的入参里再套一层真实工具名 + 其参数
ExecuteExtraTool({"tool_name":"mcp__web3_lazy__execute","params":{
  "tool_name":"mcp__web3_offline__extract_candidates",
  "arguments":{"text":"合约 0x1111... 参见 https://etherscan.io/address/0x0"}
}})
```

## 模块速览（离线，全部不联网）

| 模块 id | 用途 |
|---|---|
| `web3_offline` | 从任意文本抽取链上指标（地址 / 交易哈希 / 链 ID / URL），带校验标注 |
| `web3_economics` | 代币经济 / 分配 / 税费等经济模型分析 |
| `web3_evidence` | 链上证据整理与留痕 |
| `web3_proxy` | 代理 / 可升级性（proxy / upgradeable）模式识别 |
| `web3_risk` | 风险模式识别（常见合约反模式） |
| `web3_flow` | 资金流 / 调用流梳理 |
| `web3_state_fixture` / `web3_fixture_bridge` | 状态夹具构造与桥接 |
| `web3_rpc_compare` | 比对多份 RPC / 快照结果的差异（输入为已取得的数据，不发请求） |
| `web3_solana` / `web3_tron` / `web3_cosmos` | 对应链的离线分析辅助 |
| `web3_node_review` | 合约 / 节点代码的离线评审辅助 |

具体工具名与入参以 `catalog` / `describe` 的实时输出为准（上表仅帮你定位用哪个模块）。

## 边界（先读，违反即越界）

- **纯离线**。本网关的 13 个模块默认全部离线，不向任何区块链、RPC、区块浏览器或外部服务发请求。需要链上数据时，由你把已取得的数据作为入参传进来（如 `web3_rpc_compare`），工具本身不代你取数。
- **只分析授权范围内的目标**。合约地址、源码、链接等均须在本次任务授权范围内；不要据工具输出去主动访问外部地址或触发链上交易。
- **不做任何写操作 / 交易**。本技能只读分析,绝不构造、签名或发送任何链上交易。
- 工具输出是分析材料,不是结论;定级与影响判断仍以可复现的证据为准,写进 findings。
