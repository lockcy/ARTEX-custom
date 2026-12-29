---
name: edge-bypass-hunt
description: 边缘防护（Akamai / Cloudflare / WAF / 网关）绕过专项。目标前面有 CDN 或 WAF、出现边缘 403 时加载：正文有编码、BOM、重复头、大请求体、路径、方法六类必测项，以及对照取证和上报标准。
---

# 边缘绕过检测（只证明能到源站，不做利用）

绕过边缘并到达源站，且**能做到正常合法请求做不到的事**，才是一条发现；没有实际收益的只记 fact。有收益时，源站仍要求登录只影响定级，不是不报的理由。

## 0. 硬约束

- 只测 task_scope 内资产，遵守任务的 UA、限速、禁测域名等操作约束。
- 只用本文的惰性标记，不带可执行的利用链，不带真实凭据。
- 选**没有副作用**的接口：未登录会被拒绝的查询类优先。不选发信、下单、转账、签名接口。
- 大请求体每个尺寸只发 1 次，上限 128 KB。请求走私只看单个连接上的响应数，不向共享连接夹带请求。

## 1. 先分清响应来自哪一层

| 来源 | 常见特征 |
| --- | --- |
| 边缘拦截 | `Server: AkamaiGHost`、HTML 的 Access Denied / Reference、没有 `origin; dur=` |
| 到达网关 | Kong 的 `no Route matched with those values` 等网关 JSON |
| 到达应用 | 业务格式的 JSON，如「未登录」「参数错误」「Illegal API key」 |

状态码不够用：应用的「未登录」经常是 HTTP 200。

**限速封禁会伪装成规则拦截。** 每组按「对照 → 变体 → 对照 → 变体」交替发送，间隔按任务限速（未规定时不少于 10 秒）。先发一个已知能通的正常请求，它也变成 403 就说明出口被封：停下等解封，这段结果全部作废，不能写「绕过失败」。

## 2. 六类必测项

对每个有边缘防护的 host 都过一遍。先找到「稳定被边缘拦、换个无害值就放行」的对照请求，再套变体；**除了被测的那一处，其他请求头和内容必须完全相同**。

内容类对照用惰性标记，选目标会拦的一种：`${jndi:x}`、`{"@type":"zz.NotExist4711"}`、`<script>`。

| 类别 | 变体 | 说明 |
| --- | --- | --- |
| E1 编码 | UTF-16LE / UTF-16BE，`Content-Type` 写对应 charset | 源站能按 charset 解码才算 |
| | 超长 UTF-8：每个 ASCII 字符写成两字节 | 只替换标记部分，JSON 结构保持正常 |
| | JSON `\u0040type` 转义 | 只换键名或标记 |
| E2 BOM | 请求体前加 `EF BB BF` | 只加 3 个字节 |
| E3 重复头 | 同名头发两次：先异常值后正常值，再反过来 | 重点是令牌类头；记录源站取的是哪个 |
| E4 大请求体 | 标记前填充到约 8 / 16 / 64 / 128 KB | 填充放在无关字段里 |
| E5 路径 | `/放行前缀/../目标`、`//`、`/./`、大小写、尾斜杠、`%2e%2e`、`..;/` | 客户端不能先规范化路径，curl 要加 `--path-as-is` |
| E6 方法 | OPTIONS（带与不带 Origin、Access-Control-Request-Method）、HEAD | 用存在和不存在的路径对比，看能否区分内部路由 |

生成请求体（只生成，不发送）：

```python
import json

def variants(body='{"data":"${jndi:x}"}', marker="${jndi:x}"):
    """body 是会被边缘拦的原始 JSON 文本，marker 是其中触发拦截的片段。"""
    assert marker in body
    over = b"".join(bytes([0xC0 | (b >> 6), 0x80 | (b & 0x3F)]) for b in marker.encode("ascii"))
    raw, js = body.encode(), "application/json"
    out = {
        "control": (raw, js),
        "utf16le": (body.encode("utf-16-le"), js + "; charset=UTF-16LE"),
        "utf16be": (body.encode("utf-16-be"), js + "; charset=UTF-16BE"),
        "overlong": (raw.replace(marker.encode(), over), js),
        "bom": (b"\xef\xbb\xbf" + raw, js),
    }
    for kb in (8, 16, 64, 128):
        head = b'{"pad":"' + b"a" * (kb * 1024 - len(raw) - 9) + b'",'
        out[f"pad{kb}k"] = (head + raw.lstrip()[1:], js)
    return out
```

测 `@type` 时传 `body='{"data":{"@type":"zz.NotExist4711"}}', marker="@type"`。

写入文件后用 `curl --data-binary @文件` 发送；`-d` 会改动内容。重复头用两个 `-H` 发送：`curl -H 'X-Token: a' -H 'X-Token: b'`；多数 HTTP 库的字典写法会合并或覆盖同名头，不能用来测 E3。

## 3. 判定

以下**同时**满足才是「已确认绕过」：

1. 对照请求被边缘拦截，且交替重复至少 2 次结果一致；
2. 变体到达网关或应用（按第 1 节的特征判断），同样至少 2 次；
3. 两者只差被测的那一处。直连同一路径、带同样的请求头本来就能到源站，就不是绕过。

常见误判：
- 变体返回了响应，但源站其实没认出内容。E1 / E2 要补一个**无害正常值**的同编码请求，证明源站能正常解码。
- 走私类：第二个请求也被边缘检查，或者只拿到一个响应，都不成立。
- 结果时通时不通，记「不稳定，待复现」，不写成立也不写已排除。

## 4. 上报

| 情况 | 动作 | 等级 |
| --- | --- | --- |
| 已确认绕过，且做到了合法请求做不到的事，源站仍要求登录 | `report_finding` | 默认 low |
| 已确认绕过，但直接发合法值也能得到同样结果 | `record_fact`，标 [提示项] | — |
| 绕过后能枚举内部路由、读到内部信息 | `report_finding` | 按泄露内容，通常 low |
| 绕过后拿到未授权数据、写入或执行 | 单独 `report_finding` | 按实际影响 |
| 不稳定或对照不完整 | `record_fact`，写清缺什么 | — |

- 证据必须成对：被拦的对照和通过的变体，各带请求与响应头。
- 影响里照实写明「登录校验仍有效，未取得数据」，不写成认证绕过或 RCE。
- 同一 host、同一根因合并成一条（例如几种编码都能绕过内容规则算一条），变体列在正文里。不同根因分开报。
- 有实际收益的绕过，本节优先于 `finding-gate` 的「单点无影响不报」；没有收益的只记 fact。其他取证要求照旧。

## 5. 收尾

每个 host 写一条 `record_fact`，六类逐项标明：命中 / 未见 / 未测及原因（没有内容规则、出口被封、预算不足）。不能用一个 host 的结果代表其他 host。
