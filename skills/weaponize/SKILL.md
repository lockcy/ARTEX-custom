---
name: weaponize
description: 把「已验证可利用」变成「可复用武器化证明」：产出单文件重放脚本、基线与证明对照、影响量化、前置条件与修复建议五件套，让任何人 3 分钟内能复现。用于 finding 已经确认、准备写报告或交付之前。
---

# 武器化收尾（TTP：从「能打」到「可复现」）

TTW 里最容易被忽略的一段是 **验证到形成可复用证明**。很多任务在这里掉链子：漏洞是真的，但证明只存在于当前会话的上下文里——换个人、换个时间就复现不了。这一段做不好，前面的发现等于白做。

## 三段判据

- **触发条件**：`finding-gate` 已经判 PASS，但 evidence 只有零散命令或截图。
- **验证强度**：一个**没参与过本次测试的人**能只靠你留下的材料复现，不需要问你任何问题。
- **产物**：五件套齐全（见第 2 节），且脚本能一条命令跑出 PASS/FAIL；至少一条 C 级证据（可复现命令 / 请求 / 响应 / 截图），W 级（仅观测推断）单独成节标「待复现」。

## 1. 先明确「证明什么」

用一句话固定下来，后面所有材料都服务于它：

```
在 <环境/角色 A> 下，对 <端点> 发 <请求形态>，可以得到 <只有 B 才能看到的数据/能力>，
对照 <A 对自己的同类请求> 差异是 <具体字段>。
```

写不出这句，说明验证阶段还欠火候，回 `proof-first` 继续。

## 2. 武器化五件套

### ① 重放脚本（必须单文件、非交互）

- 单文件 bash（优先，用 `curl` 发请求）或单文件 Python（需要签名/加密时）。
- 顶部集中参数从环境变量读：`BASE`、`TOKEN_A`、`TOKEN_B`、`VICTIM_ID`、`MARKER`（不硬编码）。
- 输出必须是二元的：`[PASS]` / `[FAIL]`，并打印判定用的那一行响应。
- 全程 ≤ 3 分钟，不依赖浏览器手工点击、不依赖 Burp。
- 会改数据的脚本必须带 `--dry-run`，默认只读。

```bash
#!/usr/bin/env bash
# usage: BASE='...' TOKEN_A='...' VICTIM_ID='...' ./poc.sh
set -euo pipefail
resp=$(curl -sS -H "Authorization: Bearer $TOKEN_A" "$BASE/api/v1/orders/$VICTIM_ID")
printf '%s\n' "${resp:0:400}"
if printf '%s' "$resp" | grep -q '"tenant":"victim-co"'; then
  echo '[PASS] 读取到他人租户订单'
else
  echo '[FAIL] 未命中'; exit 1
fi
```

### ② 基线与证明对照

| 项 | 请求 | 响应关键字段 |
| --- | --- | --- |
| baseline | A 读**自己的**对象 | `tenant: "attacker-co"` |
| proof | A 读**B 的**对象 | `tenant: "victim-co"` + 收件人手机号 |

两者都要有 `traffic_id`（`role=baseline` / `role=proof`）。只有 proof 没有 baseline，复核者无法排除「A 本来就有权限」。

### ③ 影响量化

- 规模：一次能读/改多少条（单条、可枚举、可批量导出）。
- 敏感度：拿到的是哪一列数据（手机号、身份证、余额、内部配置）。
- 权限：等价于哪个角色（普通用户拿到管理员读写）。
- 前置：需要账号吗？需要受害者交互吗？需要内网位置吗？

量化到「**可被业务方直接理解的后果**」，不要写「可能导致数据泄露」。

### ④ 前置条件与复现环境

```
账号：A=普通用户（注册即可）、B=受害者（任意既有用户）
网络：可直连目标 443，无内网要求
依赖：curl、有效 token（环境变量传入，不硬编码）
时间：约 30 秒
```

### ⑤ 修复建议（落到代码层）

写「哪一层缺什么校验」，不写「请加强鉴权」：

```
在 /api/v1/orders/{id} 的 handler 里，除认证外增加对象级授权：
校验 order.tenant_id == session.tenant_id，否则返回 404（不要 403，避免暴露对象存在性）。
批量接口 /orders/bulk 需对每个 id 做同样校验。
```

## 3. 落库（ARTEX 特化）

```
1. traffic_search → traffic_get 核实 → 拿到 baseline / proof 两个 traffic_id
2. 已有 finding：bind_finding_traffic {finding_id, traffic_refs:[baseline, proof]}
   或 report_finding 时直接带 traffic_refs
3. evidence 字段按「脚本 + 对照 + 判定行」三段写，不要贴整段日志
4. 报告更新：update_finding_report {finding_id: <探索节点 id>, evidence_version: <get_finding_traffic 返回的 version>}
```

> 两个 ID 别混：绑流量用 `report_finding` 返回的 `finding_id`；更新报告用第一行的 `finding_node_id`。

**报告排序与去重（N8）**：每条 finding 附 evidence 路径与最小复现步骤；同根因去重；按 TTW-C 排序；C/W 分层清晰，W 级单独成节标「待复现」。

## 4. 交付物长什么样（攻击路径 + 复现 + 影响 + 修复）

```
标题：普通用户可通过订单接口读取他租户订单（含手机号）
路径：登录 A → GET /api/v1/orders/{B 的订单号} → 200 返回 victim-co 数据
      （订单号来自同接口的分页枚举，速率未限制）
复现：./poc.sh（30 秒，输出 [PASS]）
影响：越权读取任意租户订单详情，含收件人姓名与手机号；可批量枚举
修复：对象级授权 + 批量接口逐条校验 + 枚举速率限制
证据：traffic #10231（baseline / A 读自己）、#10232（proof / A 读 B）
```

## 5. 反模式

- 只给截图，没有可执行脚本
- 脚本里硬编码 token / 依赖某个浏览器 profile
- 只有 proof，没有 baseline
- 影响写成「可能存在数据泄露风险」
- 修复建议写成「建议加强权限校验」
- 复现步骤依赖「按我上次说的那样点几下」

## 6. 出口检查

```
[ ] 一句话证明写清楚了，且脚本判定行与它对应
[ ] 脚本单文件、参数化、非交互、3 分钟内跑完
[ ] baseline 与 proof 都已绑定 traffic_id
[ ] 至少一条 C 级证据；W 级单独成节标「待复现」
[ ] 同根因已去重、按 TTW-C 排序、evidence 路径与最小复现步骤齐全
[ ] 影响量化到业务语言（谁、多少、多敏感）
[ ] 前置条件写全（账号/网络/依赖/耗时）
[ ] 修复建议落到具体 handler 与校验逻辑
```
