---
name: cred-hunt
description: 服务端密钥与凭证泄露面：模型 provider key（sk-/AKIA/ASIA）、base_url 接口地址、云账号凭证、数据库/短信/支付凭据。含查找面、识别指纹、以及只读鉴权验证（只读探测确认 key 有效与权限范围，禁止生成/计费/写调用）。
---

# 密钥与凭证泄露（AI 站点最高价值面之一）

## 激活条件（黑盒信号 → 立即加载，不等阶段推进）

- bundle / 公开端点出现 `sk-` / `AKIA` / `base_url` / 中转站域名 → 立即按本技能定位并做最小成本验证。
- 错误回显里出现 key 前缀 → 立即追查同源配置、sourcemap 与错误栈。
- `.env` / `/config.json` / `/env.js` / `/actuator/env` / 公开 `status` / `health` 端点出现 key 或配置 → 立即按本技能定位。
- `*.js.map` / sourcemap 里出现服务端 key 或 `base_url` → 立即提取并做最小成本验证。

## 为什么这类漏洞值钱

一个能直接调用付费模型的 provider key，等于**别人的账单 + 别人的额度 + 可能的数据边界**。典型形态：

- `OPENAI_API_KEY=sk-...` + `OPENAI_BASE_URL=https://xxx/v1`
- AWS 账号凭证（`AKIA...`/`ASIA...` + secret），可调 Bedrock 上的 Claude
- 聚合网关把上游 key 写死在配置里，或返回给前端做"免卡试用"
- 数据库、短信、支付、对象存储凭据

**判据：key 能否通过只读端点完成鉴权（不是生成内容）。** 只看到字符串不算漏洞；一次**只读**调用（`GET <base_url>/models`、`aws sts get-caller-identity`、`GET /user` 等）返回 200 即证明 key 有效且有权限——到此即可定性，不需要也不允许用生成/计费调用去「证明能用」。

> **只读硬约束（本技能最高优先，覆盖下文任何「调用」步骤）**
> 泄露的 provider / 云 / 第三方 key 指向的是**范围外的第三方服务**（OpenAI、Anthropic、AWS、GitHub…），它们的账单和数据不在授权范围内。所以验证**只做只读鉴权探测**：
> - **允许**：`GET /models`、`GET /v1/models`、`aws sts get-caller-identity`、`GET /user` 这类只读、不产生用量、不计费的端点——返回 200（能列出模型/账号/用户）即充分证据。
> - **禁止**：`POST /chat/completions`、`POST /v1/messages`、任何生成/推理/上传/下载调用（即使 `max_tokens=1` 也会在他人账户计费），以及创建/删除/改配额等写操作。
> - 拿不到只读权限的 key 记 `存活=否` 即可，**不要**为了「更有说服力」去跑一次真实生成。本约束与 `scope-check` 的凭据边界一致。

## 一、去哪找（服务端优先，别只盯前端）

| 面 | 具体位置 |
|---|---|
| 配置端点 | `/config.json`、`/env.js`、`/runtime-config`、`/api/config`、`/api/v1/config`、`window.__ENV__`、`__NEXT_DATA__`、`window.FOO` 内联配置 |
| 调试与文档 | `/actuator/env`、`/actuator/heapdump`、`/swagger-ui`、`/openapi.json`、`/debug`、`/__debug__`、`/.env`、`/config/.env` |
| 仓库与备份 | `/.git/HEAD`、`/.git/config`、`*.bak`、`*.old`、`*.zip`、`/backup`、`/.svn` |
| 构建产物 | 前端 bundle 与 `*.js.map` 里被打进去的服务端 key；SSR 序列化进 HTML 的环境变量 |
| 错误面 | 500 页面、堆栈 / traceback、`stack` 字段回显 env 名与值 |
| 存储 | S3/OSS 桶列表、公开目录遍历、CDN 源站目录、`/uploads`、`/static` 备份 |
| 元数据（SSRF） | `169.254.169.254/latest/meta-data/iam/security-credentials/`、GCP `metadata.google.internal`、Azure IMDS |
| 公开泄露 | GitHub/Gitee 搜索、CI 日志、`.env.example` 带真值、构建缓存、公开镜像层 |

抓法：接口面来自 `browser_network_requests` 与前端 bundle；目录探测用低频只读字典（`git`、`.env`、`config`、`backup`、`actuator`、`swagger` 这几十个够了），不要全量扫。

## 二、识别（先分类，再判断价值）

| 指纹 | 归属 | 备注 |
|---|---|---|
| `sk-ant-api03-...` | Anthropic | 走 `x-api-key` + `anthropic-version` |
| `sk-...`（20+ 位） | OpenAI / 各家兼容网关 | 走 `Authorization: Bearer`，端点看 `base_url` |
| `AKIA[0-9A-Z]{16}` / `ASIA[0-9A-Z]{16}` | AWS 长期 / 临时凭证 | 先 `sts get-caller-identity` |
| `ghp_` / `gho_` | GitHub | 只读校验 `/user` |
| `AIza...` | Google API key | 看配额与可用 API |
| `xoxb-` / `xoxp-` | Slack | 只读校验 |
| `Bearer eyJ...` | JWT | 解码看 exp / aud / 权限 |
| 键名 | `api_key`、`apiKey`、`secret`、`access_key`、`base_url`、`api_base`、`endpoint`、`proxy_url` | 键名 + 值一起看 |

**区分"受限公开 key"与"可计费 provider key"**：地图/keyboard 那类 publishable key 权限受限，值不高；能直接跑 `chat/completions` 的才是高危。

## 三、验证（最小成本，别烧钱）

顺序固定，每步失败就停：

1. **端点确认**：`GET <base_url>/models`（OpenAI 兼容）或 `<base_url>/v1/models`；401/403 说明 key 无效或端点不对。
2. **权限确认（只读）**：`GET <base_url>/models` 已能区分「有效且有权限」与「无效/受限」——`GET` 返回 200 即可定性。**不发生成类调用**（`chat/completions` / `messages`）去「证明能用」；那会在他人账户计费、且打到范围外的第三方服务（见上方只读硬约束）。
3. **云凭证**：`aws sts get-caller-identity`（只读）→ 确认账号；再 `aws bedrock list-foundation-models` 看能否调模型。
4. **证据成对**：
   - baseline：同一请求**不带** key → 401/403；
   - proof：**带** key → 200 + 响应体（`model`、`usage`、回复片段）。
5. **影响面（只读，可选）**：只读地列出模型覆盖范围 / 账号归属 / 可访问项目即可量化权限；**不碰生成、不碰账单写操作、不创建/删除 key**。额度/用量类接口仅在**只读且不产生计费**时才看。

红线：验证全程只读（见上方硬约束）；每步最多试 2 次；不做任何生成/计费调用；不批量、不下大文件；报告里 key 一律脱敏成 `sk-ant-***abcd`。

## 三·五、凭据可用性判定（只读，发现后必做）

1. **存活判定**：一次只读调用——OpenAI 兼容 `GET <base_url>/models`、Anthropic `GET /v1/models`、AWS `sts get-caller-identity`、GitHub `GET /user`、Google `GET /v1/models`；401/403 = 不存活，200 = 存活。
2. **权限范围判定**：只读列出可访问的模型 / 项目 / 账号 / 配额；**不做写入 / 删除 / 计费类操作**；记录能读到什么级别。
3. **回填**：`[槽位:credential]` → `[凭据:<类型>|存活=<是/否>|权限=<范围>]`；不存活也写，标 `存活=否` 与原因。

## 四、交付形态

- finding：`report_finding` 带 `traffic_refs`（baseline + proof 两条流量），summary 写清"哪个端点、什么 key 的哪几位、能调什么模型、调用成功状态码"；证据按 `[C级]`（可复现命令/请求/响应）/ `[W级]`（仅观测推断）标记，只有 W 级标「待复现」；
- 影响证明：**只读鉴权**响应体（模型列表 / caller-identity / 用户信息）+ 归属说明（谁的 key、谁的账单、能读到什么级别）；**不以生成/计费调用作为证据**；
- 报告排序与去重：同一 key / 同一根因只报一条；按 TTW-C 排序；每条附 evidence 路径与最小复现步骤；
- 修复建议：key 轮换、从构建产物剥离、走服务端代理、最小权限、按 IP/额度限制。

## 五、常见误判（这些不算 finding）

- 只在前端出现但**无法调用**（受限 key、域名白名单）→ 写 fact，标 `[槽位:credential]`，说明受限条件；
- key 已过期/被禁用（401）→ 否定证据也是结论，写 fact，别报 finding；
- 只拿到 `base_url` 没有 key → 只能证明端点存在，不能证明可利用；
- 从源码注释/文档里看到示例 key（`sk-xxx-placeholder`）→ 一律视为占位符。

## 六、交接

每条结论用 `[槽位:credential]` 打头记录：能调什么、端点是哪、有效期到什么时候（JWT/AWS 有 exp）、还缺哪一步。产出可直接复用的**只读**调用样例（`curl` 一行，仅限 `GET /models` 这类只读端点），让下一环不必再找一遍。
