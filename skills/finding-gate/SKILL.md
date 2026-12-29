---
name: finding-gate
description: 报漏洞前的强制裁决闸门。用四问把「技术上可能」筛成「现在可复现」，给出 PASS / CHAIN-REQUIRED / DOWNGRADE / KILL 四选一结论；PASS 必须挂上 traffic_id 或可复现的命令输出。调用 report_finding / bind_finding_traffic 之前先读本技能。
---

# 发现闸门（报之前先过四问）

绝大多数误报不是「看错了」，而是**没问完就下结论**。本技能把「这个点能不能报」变成一道可复算的闸门：四问答完，只有四种出口。

## 什么时候用

- 准备调用 `report_finding` 之前（强制）
- 已经拿到一个可疑响应，但不确定是不是漏洞
- 复核别人（或自己上一轮）登记的 finding
- 想把一个「单点没用但像链条一环」的观察落地

## 四问：按顺序问，任何一问答案是「不能」就停

### Q1 现在能打出来吗

用一句话写清三段：**我是谁 → 发什么请求 → 拿到什么不该拿的东西**。

- 必须能写出**可复制的完整请求**：方法、URL、必要的头或参数、body。
- 写不出请求，只写得出「可能存在越权」→ **KILL**（转成 fact，见后文）。
- 只有当你亲自发出去、并读到响应里的具体数据（别人的姓名、别的租户 ID、管理员接口的返回体、被写入后重新读到的值），才算「打出来」。
- 拿到 200、302、500 都**不是**证据，**响应内容**才是。

### Q2 在范围内吗

- 目标资产必须在 `task_scope` / `company_scope` 内，用 `list_assets` / `list_untested_assets` / `graph_overview` 核对，不靠记忆。
- 第三方 SaaS、CDN、公共云控制台、厂商托管服务默认**不在范围**——即使它们在响应里出现。
- 范围外命中 → **KILL**，并在 fact 里记一句「X 在范围外但存在 Y，需要甲方授权后再测」，供后续立项。

### Q3 影响成立吗

把影响写成业务后果，不是技术名词：

| 不成立的说法 | 成立的说法 |
| --- | --- |
| 存在 IDOR | 用 A 账号的 token 读到 B 租户的 3 条订单，含收件地址与手机号 |
| 有 SSRF | 通过 url 参数读取到 169.254.169.254 的实例角色凭据（附返回体片段） |
| 发现 XSS | 在受害者会话中执行 `document.domain` 并读出其 csrf-token |
| 信息泄露 | 未授权访问 `/api/v1/users/export` 拿到 1 万条含手机号的记录 |

- 影响只在「攻击者控制自己账号」范围内成立 → 降级为 low 或 **DOWNGRADE**。
- 影响依赖受害者做非预期操作（点链接、装客户端）→ 必须在 evidence 里写清前置条件，不能省略。

### Q4 能证明吗

二选一，**必须有一个**：

1. `traffic_id`：捕获代理里真实存在的一次请求/响应，且响应体里就能看到结论；或
2. 可复现的命令输出（`curl -i`、脚本 stdout），至少包含一条**能区分成功与失败**的字段。

两条都没有 → 不许 `report_finding`。**「我发过」不等于「它成功了」。**

**证据分级（N2）**：C 级 = 可复现命令 / 请求 / 响应 / 截图；W 级 = 仅观测推断。PASS 至少一条 C 级证据；只有 W 级 → 标「待复现」，不报已证实 finding。

## 四选一裁决

| 裁决 | 判据 | 动作 |
| --- | --- | --- |
| **PASS** | 四问全「能」，且 Q4 至少一条 C 级证据 | `report_finding`（带 `traffic_refs` 或命令证据）→ 可选 `prove_goal` |
| **CHAIN-REQUIRED** | 单点没有安全影响（已证实部分本身有影响的走 PASS，写明缺哪一环），但能作为链条一环（信息泄露→凭据→横向、上传→解析→RCE、SSRF→元数据→凭据） | 用 `add_intent` 建「补链」意图（summary 写清缺哪一环），`parent_ids` 指向前一环；不报 finding，先 `record_fact` 留证据 |
| **DOWNGRADE** | 影响真实但低于初判（自账号、只读非敏感字段；需受害者交互的从 high 降为 medium，不直接降到 low） | 降 severity 后 PASS，或在 evidence 里写明限制条件 |
| **KILL** | 打不出来 / 范围外 / 影响不成立 / 无法证明 | `record_fact` 记否定结论（含试过什么、为什么不行），写 `[假设:<内容>]`（依据 / 最便宜验证方法 / 若成立影响）并回填 `→已证实` / `→已排除`，然后**换测试面**，不要在同一路径反复重试 |

## 证据绑定：先搜、再读、最后绑

```
1. traffic_search {host:"target.com", body_contains:"<能定位这次请求的片段>"}
   → 只拿到 id/method/url/status，不含正文
2. traffic_get {id}          # 逐条核实请求头、参数、响应体
   → 超大响应会标 @blob sha256:…，用 traffic_blob {hash, offset} 分段读
3. report_finding {…, traffic_refs:[{traffic_id, role:"proof", note:"响应体第 3 行是别人的邮箱"}]}
   → 已经报过但漏绑 → bind_finding_traffic {finding_id, traffic_refs}
```

绑定时 `role` 的语义要写对：`baseline` 是正常请求（对照组）、`proof` 是拿到不该拿的数据、`verification` 是修复验证、`supporting` 是旁证。**只给 proof、不给 baseline，复核者无法判断差异从哪来。**

> ID 别串：`report_finding` 返回的 `finding_id` 是**独立漏洞记录 ID**（绑流量、读证据用它）；第一行的 `finding_node_id` 才是**探索节点 ID**（`update_finding_report` 时用）。两个 ID 混用的报错是这类任务最常见的自伤。

## 高频误报清单（先自查）

- **200 就当成功**：很多拒绝也是 200 + `{"code":403}`；看 body 里的业务字段。
- **回显即执行**：反射型 XSS 要证明**在浏览器里执行**（`browser_navigate` + DOM 快照或 `browser_evaluate` 取 marker），不是源码里出现字符串。
- **越权没换身份**：IDOR 必须**换账号**再请求一次，同账号换 ID 不算。
- **SSRF 无回调**：盲 SSRF 要么有 DNS/HTTP 出网证据，要么读到内网响应体；都没有就是「疑似」。
- **只影响自己**：参数篡改后后端不落库（刷新即回滚）→ 不构成影响。
- **CORS 未带凭据**：`Access-Control-Allow-Origin: *` 且 `Allow-Credentials: false` 通常不成立。
- **一次性异常**：只出现过一次的超时/500，先复现两次再谈。

## 与 record_fact 的分工

`record_fact` 是**结论账本**，不是垃圾桶也不是洪水：

- 不可利用但真实的观察（端口关闭、参数不可注入、未发现登录入口、范围外的资产）→ **一条 fact 汇总**，`summary` 写结论，`detail` 写多个具体观察。
- 一次意图通常只写**一条** fact，别把状态码、指纹、标题拆成三条——图谱会被撑爆。
- `evidence` 只放**一行**最能证明结论的东西（命令 + 关键输出），不要把整段响应粘进去。

## 报告排序与去重（N8）

`report_finding` 前先做三件事：按 TTW-C 排序（先报能最快证明控制权的）、按「同根因」去重（同一根因只报一条，合并影响面）、每条附 evidence 路径与最小复现步骤；W 级单独成节标「待复现」。报告无重复条目、每条 finding 有 evidence 路径、C/W 分层清晰。

## 出口检查表

```
[ ] 四问都答完，没有跳步
[ ] 有一段可复制的请求（或明确的复现命令）
[ ] 结论能从响应体的某个字段/某行数据直接看出来
[ ] traffic_id 已用 traffic_get 核实过，不是只看了索引
[ ] 至少一条 C 级证据；W 级已单独标「待复现」
[ ] 同根因已去重、按 TTW-C 排序、evidence 路径与最小复现步骤齐全
[ ] severity 与实际影响匹配（不是「感觉挺严重」）
[ ] 不成立的部分已经写成 fact，且没有污染 finding
```
