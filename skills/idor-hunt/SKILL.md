---
name: idor-hunt
description: 越权（IDOR / 水平与垂直越权）的枚举清单与验证流程：双账号协议、对象引用点定位关键词、读写替换矩阵、ID 编码与参数污染等绕过手段、GraphQL 全局 ID 与云对象 URL 特例，以及命中后的流量证据绑定。遇到任何带 id / uid / tenant 的接口先读本技能。
---

# 越权猎取（把该试的都试一遍）

越权的成功率几乎完全取决于**覆盖度**：能列的引用点越多、替换方式越全，命中率越高。凭「感觉像越权」只试两三个位置，是这类漏洞最常见的失败方式。

## 激活条件（黑盒信号 → 立即加载，不等阶段推进）

- 响应出现 `Access-Control-Allow-Origin: *` 且请求带凭据 → 立即按本技能做双账号越权对照。
- 数字 ID 出现在路径 / body / 引用点（`id`、`uid`、`order_no`、`file_id` 等）→ 立即跑引用点矩阵。
- 输出目录可直读（`/static/outputs/<id>` 一类）→ 立即验证跨账号直读。

## 0. 前置：双账号协议（没有就别开始）

越权的判据是「**换了身份还能拿到**」，所以必须有第二个身份：

- 至少两个同角色账号（A=攻击者、B=受害者），最好再加一个高权限账号（C）做垂直越权。
- 没有第二账号 → 用专门的测试邮箱走产品注册（A/B 用不同邮箱，【操作约束】禁止注册的除外），或用邀请/子账号功能建；仍然拿不到 → 记为 CHAIN-REQUIRED，不要用「同账号换 ID」冒充越权。
- 没有甲方开的测试号时可以自行注册（邮箱 OTP 即可），不要因此停住；只在范围内的站点注册；发现范围外的新 host 只写 fact，等用户确认授权，不自行登记或测试（见 `scope-check` 1.1）。
- 把两个身份的凭证分别存成 `browser_storage_export` 的会话或 Authorization 头，后续所有请求都用它们切换。
- 把账号槽位写成 `[槽位:identity]` 并带「可用于双账号对照」标记；注册路线探测结果单独落 fact；需要双账号对照的验证 intent 开工前先读已落地账号槽位。

## 1. 把「带对象引用」的请求全找出来

不要只看页面 URL，对象引用藏在四个地方：**path 尾段、query 参数、body 字段、header（tenant/org/x-user-id）**。

```
# 已抓流量里按关键词扫（每个关键词单独搜一轮，别合成一个正则）
traffic_search {host:"target.com", body_contains:"userId"}
traffic_search {host:"target.com", body_contains:"tenant"}
traffic_search {host:"target.com", url_contains:"/api/v1/users/"}
```

关键词矩阵（逐个扫，命中后 `traffic_get` 看完整请求）：

| 位置 | 关键词 |
| --- | --- |
| 路径 | `/users/`、`/orders/`、`/documents/`、`/files/`、`/accounts/`、`/invoices/`、`/messages/`、`/comments/`、`/projects/`、`/orgs/`、`/teams/` |
| 参数 | `id`、`uid`、`user_id`、`userId`、`account_id`、`org_id`、`tenant`、`company`、`owner`、`pid`、`ref`、`key`、`token`、`file_id`、`doc_id`、`order_no` |
| 头部 | `X-User-Id`、`X-Tenant`、`X-Org-Id`、`X-Account-Id`、`X-Company-Id` |
| 批量 | `ids[]`、`id[]`、`bulk`、`batch`、`export`、`download`、`search` |

前端 JS 里往往有隐藏字段与真实参数名：用 `browser_navigate` + `browser_network_requests` 抓 XHR，比猜参数名可靠。用 `browser-ctl` 的 `browser_network_requests` / `browser_http_batch` 先把接口面拉平。

## 2. 替换矩阵（每个引用点都要跑一遍）

| 维度 | 组合 |
| --- | --- |
| 身份 | A→A（基线）、A→B（水平）、A→C（垂直）、匿名→B（未授权） |
| 方法 | GET 读、PATCH/PUT 改、DELETE 删（**删除只在测试对象的自建数据上做**） |
| 位置 | path 尾段、query、body、header 各试一次（后端常常只校验其中一处） |

最小可行的跑法：对每个引用点，**先用 A 的身份请求 B 的对象**，看响应里有没有 B 的字段。没命中再换位置/换方法，不要一上来就上绕过技巧——先确认基础面。

## 3. 判据：什么算命中，什么算没命中

**命中**：响应里出现 **B 独有的数据**（B 的邮箱/手机号/地址/订单号/文档正文/余额），且这个字段在 A 自己的对象里不存在或值不同。证据按 `[C级]`（可复现请求/响应）或 `[W级]`（仅观测推断）标记，只有 W 级标「待复现」。

**没命中**（别记成漏洞）：

- 200 但 body 是通用错误结构（`{"code":403}`、`{"success":false}`）→ 未授权已生效
- 返回的是 A 自己的对象（后端把 id 参数忽略了，用会话取）→ 不是越权
- 返回 404/403，但换个方法就 200 → 继续测，这算半个信号
- 只泄露了「对象存在」这一位（200 vs 404 差异）→ 属于可枚举，降级为 low 或单独记 fact

## 4. 绕过矩阵（基础面没打穿时按这个顺序）

1. **ID 编码**：base64（`/api/document/MjQ2` → `MjQ3`）、hex、hash 前缀部分替换、UUID 版本位差异、雪花 ID 的时间戳段递增。
2. **参数污染**：`?id=A_ID&id=B_ID`（前后端取值优先级不同）、`?user_id[]=A&user_id[]=B`、JSON 重复键 `{"user_id":"A","user_id":"B"}`。
3. **方法/类型切换**：`GET` 换 `POST`/`PUT`/`PATCH`；`Content-Type: application/json` 换 `application/x-www-form-urlencoded` 或 `text/xml`（不同解析器走不同鉴权分支）。
4. **版本回退**：`/v3/users/123` 403 → `/v1/users/123`、`/v2/`、`/internal/`、`/legacy/` 逐个试，旧版本常常没接鉴权中间件。
5. **路径变体**：尾加 `/`、`.json`、`.xml`、`%2e%2e%2f`、大小写（`/Admin/`）、重复斜杠（`//api//users//`）。鉴权通常按前缀匹配，路由按规范化后匹配。
6. **批量接口**：单条被拦、批量放行很常见——`{"ids":[A,B]}` 一次带两个；导出/报表接口尤其容易漏鉴权。
7. **GraphQL**：先读 `__schema`，再试 `node(id:"<global-id>")`；全局 ID 通常是 `base64("User:123")`，解出来后替换再编码即可。
8. **云对象 URL**：S3/OSS/COS 直链的 key 若可预测（`tenantA/2024/xx.pdf`），换 tenant 前缀直接取；顺带看 bucket 是否可列。
9. **旁路泄漏**：导出文件、邮件通知、站内信、日志页、`/actuator`、OTel/metrics 端点里常带别人的对象。

## 5. 写操作类越权的额外一步

改别人的数据比读更严重，但**必须证明改动真的落库**：

```
1. A 用自己的身份 PATCH 自己的对象 → 记下正常响应
2. A 用自己的身份 PATCH B 的对象（最小字段，如 nickname=mark_<随机>）
3. 用 B 的身份 GET 同一对象 → 看到 mark_<随机> → 成立
4. 看不到 → 服务端校验住了，或改动被丢弃 → 记为 not vulnerable
```

删类操作只在**自己创建的测试对象**上做，不要删别人的真实数据。

## 6. 证据绑定（ARTEX 特化）

越权证据必须成对，否则复核者无法判断差异来源：

```
1. traffic_search {host, body_contains:"<B 的邮箱或对象号>"} → traffic_get 核实
2. report_finding {
     vulnclass:"IDOR",
     severity:"high",
     summary:"A 账号可读取 B 租户订单详情（含收件人手机号）",
     evidence:"GET /api/v1/orders/1002 携带 A 的 token → 200，body 含 tenant=other-co 与 recipient_phone",
     traffic_refs:[
       {traffic_id:"<A 读自己订单的请求>", role:"baseline", note:"同接口同 token 的正常响应，用于对比"},
       {traffic_id:"<A 读 B 订单的请求>",     role:"proof",    note:"响应体第 3 行是 B 的收件人手机号"}
     ]
   }
3. 已报过但漏绑 → bind_finding_traffic {finding_id, traffic_refs}
```

没有捕获流量时，用 `curl -i` 的完整请求/响应作 evidence，并写清两个身份分别对应哪一次请求。

## 7. 覆盖清单（跑完再下结论）

```
[ ] 已定位所有带 id/tenant/owner 的路径、参数、body 字段、header
[ ] 每个引用点都试过 A→B（水平）
[ ] 关键接口试过 A→C（垂直）与匿名访问
[ ] 读改删三类方法至少各覆盖一次（删仅限自建对象）
[ ] 编码类 ID 试过解码/重编码
[ ] 参数污染（query/JSON）各试过一组
[ ] 版本回退与路径变体各试过一次
[ ] 批量接口、导出接口单独测过
[ ] GraphQL/云对象 URL（若存在）覆盖
[ ] 导出/通知/日志类旁路看过
[ ] 命中项已按第 6 节绑定证据；未命中项已汇总成一条 fact
```

## 8. 常见误判

- **只换 ID 不换身份**：同账号换 ID 返回自己的数据，不是越权。
- **拿 200 当命中**：必须看到别人的字段。
- **忽略租户头**：只改 body 里的 id，不改 `X-Tenant`，后端按租户隔离时永远打不穿。
- **删测越界**：对真实用户对象做 DELETE，属于破坏性操作（见 `scope-check`）。
- **一次不成就放弃**：没跑完第 4 节的绕过矩阵，不算测过这个点。

## 与 finding-gate 的关系

本技能负责**把候选打出来**，`finding-gate` 负责**判断能不能报**。命中后按 `finding-gate` 的四问过一遍再登记；单点无影响但能当链条一环（如越权读到自己人的 token → 横向），走 `chain-synth` 建缺口意图。
