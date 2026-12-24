---
name: browser-ctl
description: 浏览器操作与流量留痕技能（本机 Chrome + patchright/cdp/chrome 引擎，协议复放走 curl_cffi）。需要在真实浏览器里点页面、过 Cloudflare/JS 渲染、抓 XHR/WebSocket、导出并复用登录态跑批量请求时使用。涉及 browser_navigate / browser_snapshot / browser_network_requests / browser_http_batch 等工具时按本技能流程操作。
mcps: browser-ctl
---

# 浏览器（本机 Chrome / patchright + cdp + curl_cffi 协议复放）

本技能只描述**怎么用**。引擎实现、配置项、故障排查见同目录 [README.md](README.md)。

工具通过 MCP 服务器 `browser-ctl` 暴露，调用名前缀 `mcp__browser-ctl__`。全部动作跑在**同一个本机 Chrome 实例**上（不需要、也没有下载任何浏览器内核）。

---

## 边界（先读，违反即越界）

- 只在**已授权**目标上用。`block_hosts` 只是防止 Google 遥测污染留痕，**不是**授权范围控制——范围由任务的 `task_scope` / `company_scope` 决定。
- 每次会话结束调 `browser_close`：它会关掉 Chrome 并**删除临时 profile**；槽位 profile 保留不删除（槽位 profile 等同凭据，除你显式 `browser_storage_export` 外不要外传）。
- 返回口径：全部工具默认脱敏（`browser_network_request` / `browser_http_request` / `browser_network_requests` / `browser_cookies`）；返回和 `evidence/` 文件都是脱敏后的；复放优先用 `use_state` / `state_path` 带会话，确需原文才显式 `reveal=true`。写进 fact / 报告正文时仍按 `scope-check` 脱敏，把**文件路径**写进 fact，不要把密钥抄进上下文。
- 截图/HTML/JS 结果超过 `body_limit` 会自动落盘并回预览 + 路径，不要反复重取同一份大响应。

---

## 标准循环（照这个顺序，别跳步）

```
1. browser_status / browser_connectivity      ← 出问题时第一步，别盲目重试
2. browser_navigate {url}                     ← 自动返回 DOM 快照（带 ref）+ 开始留痕
3. 读快照里的 [rN]（chrome 引擎是 [N]）→ browser_click / browser_type / browser_select_option
4. browser_network_requests                   ← 看页面真打了哪些接口
5. browser_network_request {index}            ← 取某条全量（超限自动落 evidence/）
6. browser_storage_export                     ← 登录成功后导出会话
7. browser_http_request / browser_http_batch  ← 带着会话跑批量，不再开浏览器
8. browser_close
```

**ref 是一切交互的入口。** 默认 patchright/cdp 快照给 `[r0]`、`[r1]`…，chrome 给 `[1]`、`[2]`…；数字写法在 patchright/cdp 上映射到 `r{N-1}`。每次导航、点击、提交后 ref 表都会重建；旧 ref 报「找不到元素」就重新 `browser_snapshot`，不要自己猜 CSS 选择器。

### 调用格式（ARTEX 特有，先看）

ARTEX 里 `browser_*` 是 deferred MCP 工具，必须通过 `ExecuteExtraTool` 调用，参数放在 `params` **对象**里：

```json
{"tool_name": "mcp__browser-ctl__browser_click", "params": {"ref": "6"}}
{"tool_name": "mcp__browser-ctl__browser_evaluate", "params": {"function": "return document.title"}}
```

不要写成 `{"name": "...", "arguments": "{\"ref\":\"6\"}"}`——`arguments` 字符串会被当成空参数，报 `missing required property "ref"/"function"`。首次调用任何 `browser_*` 前先 `Skill(browser-ctl)` 解锁；工具名报 unknown 时先 `SearchExtraTools` 取精确名与 schema，`tool_name` 用三段名（`mcp__browser-ctl__browser_click`），不要用裸 `browser_click`。

---

## 先绕前端，直取源站（注册/登录默认路线）

红队目标不是"把前端挑战点过去"，是拿到账号/密钥。遇到注册/登录页，先做这四步，别一上来就在 CF 页面上耗：

1. **找真正的 API 主机**：`browser_network_requests` 看页面实际调用的 host。前端域、API 域、Clerk/Auth0/Firebase 托管域分开记；前端域被 CF 拦住，不代表 API 域也被拦。
2. **直接打源站**：`browser_http_request` 带 `Origin` / `Referer` 直接请求 API。CORS 是浏览器策略，`curl_cffi` 不受它限制；很多站点的 API 只做 JSON 校验，不做整页 CF。
3. **用 API 错误码判性质**：返回 `captcha_missing_token` / `captcha_invalid` 说明验证码在**服务端**，前端 CF 只是外层；返回 403/HTML 挑战页才是 API 层也被 CF 拦。不要把"前端过不去"当成"注册接口不可用"。
4. **列注册路线，不要只试邮箱+密码**：从 `/v1/environment`、页面 bundle、`browser_network_requests` 找 `identification_strategies` / `first_factors`，至少探测：

| 路线 | 典型入口 | 判定 |
|---|---|---|
| 邮箱 + 密码 | Clerk `POST /v1/client/sign_ups` | 返回 `captcha_missing_token` = 需要 Turnstile token，不是路线不存在 |
| 邮箱验证码 | 同上，`strategy=email_code` | 实测同样校验 captcha；无 token 不能假设绕过 |
| Google / OAuth | `/v1/environment` 的 `oauth_google` + `captcha_oauth_bypass` | 该字段为空时**不要**假设 OAuth 绕过验证码 |
| 邀请 / ticket | `first_factors` 含 `ticket` | 需要现成 ticket；没有就不是可用路线 |
| waitlist / 公开表单 | 页面或 bundle 里的 waitlist 入口 | 多数只是排队，不等于正式账号 |

**Clerk 实测**：`https://clerk.selgpt.app/v1/environment` 可直接 200；`POST https://clerk.selgpt.app/v1/client/sign_ups` 也可直接到后端（无需 `accounts.selgpt.app` 的整页 CF），但会返回 `captcha_missing_token`。所以正确顺序是"先直取 Clerk API 确认卡在哪"，而不是先去 `accounts.selgpt.app` 点盾。

**ARTEX 没有识图能力**：模型和接口都不能读截图/像素。判断只准用 `challenge.kind` / `grade` / `cf_count` / `cf_visible` / `token_present`、DOM 文本、HTTP 状态与 body、网络请求；截图只作为 evidence 路径，不要用截图猜 checkbox/滑块位置。

## 挑战分流（先判类型，再决定谁解决）

`browser_turnstile detect` 返回 `grade`：

- `soft`：隐藏 Turnstile（1x1 / closed shadow DOM），可能自动出 token，也可能要提交表单触发；**不要点隐藏帧**。
- `interactive`：可见 checkbox / 滑块，**不会自动通过**，必须点击/人工，空等只会烧时间。
- `hard`：整页 Cloudflare，但没有可见 widget，靠 JS/浏览器指纹；先绕 API 源站或换外部真实 Chrome。
- `environment` / `none`：渲染问题或正常页面。

| 类型 | 默认处理 | 谁来完成 |
|---|---|---|
| **软性 Turnstile（隐藏/不可见）** | `browser_turnstile detect` 返回 `grade=soft`、`cf_visible=false`；等 token 或提交表单触发，**不要点隐藏帧**；5 分钟内提交，不换代理/tab | AI + 浏览器；连续 2 次无 token 转人工 |
| **硬性 Turnstile（可见 checkbox）** | `grade=interactive`、`cf_visible=true`；先 `browser_turnstile click`，再 `wait_s` 观察 token/跳转；**不会自动通过，空等是浪费** | 先 AI 点一次；失败立即转人工或 attach 外部 Chrome |
| **滑块（TAC / 极验 / 网易易盾 / 腾讯）** | 点击触发后立刻 `browser_challenge`——识别到滑块会**自动**把窗口从屏外还原到桌面；也可 `browser_show` 手动置前；停止后台硬解 | **人工滑动**；AI 不做轨迹/图像识别 |
| **图片点选 / 文字点选 / OCR** | `browser_challenge` 自动还原窗口；必要时 `browser_show` 置前 | **只能人工**；ARTEX 模型/接口没有识图能力，不要拿截图猜 |
| **Cloudflare 整页 interstitial（hard）** | 无可见 Turnstile：不要等 20 秒或连续 refresh；先找 API 源站直连，或 `browser_show` 人工过一次 | 人工/外部真实 Chrome；前端 CF 不等于 API 被拦 |

滑块的硬约束：TAC 默认 **10 秒过期**，且校验 `trackList` 时间线/步长/`mouseup` 同步。开图 → 算 gap → 拖拽 → `mouseup` 必须在一个短周期内完成；独立 `setTimeout` 补 `mouseup` 会制造时间线缺口。**超过 10 秒或失败 1 次，直接 `browser_show` 转人工。**

**整页 `cloudflare_interstitial` 不是 Turnstile checkbox**：`grade=hard` 且没有可见 widget 时，`browser_turnstile click` 不会推进挑战。先 `browser_show` 人工过一次，配合 `unique_profile=false` 保留 `cf_clearance`；或先访问根域/登录页预热；或从 `browser_network_requests` 找 API 源站直连。不要在整页挑战上连续 refresh/click。

Turnstile 的硬约束：token **5 分钟有效、单次使用、IP/会话绑定**；求解后换代理会进 challenge loop。不要做自动 solver，不要把 token 抄到另一个会话。`smart` 模式**不保证自动通过**：`cf_visible=true` 时必须点击并等验证放行；点完出现 spinner 又回到 checkbox，就是 `cf_stuck`，转人工/外部 Chrome，不要连续点。

---

## 引擎选择（关键，省一半时间）

| 场景 | 用什么 | 为什么 |
|---|---|---|
| 前端逆向、接口抓取、参数枚举、越权矩阵 | `browser_http_request` / `browser_http_batch` | curl_cffi 带 TLS 指纹降级（chrome142→chrome→chrome136→chrome133a→safari18_0→edge101），复用导出的 storage_state，快且不占浏览器 |
| 页面有 JS 渲染 / SPA，协议拿不到 | `browser_navigate`（`engine=patchright` 或 `engine=cdp`） | 需要真实渲染与执行；patchright 过盾最稳，cdp 零依赖 |
| 有 Cloudflare 盾 / 人机挑战 / 登录态要复用 | **`engine=patchright`（默认）** | 打过补丁的 Playwright：协议层修掉 `Runtime.enable` 泄漏与 `navigator.webdriver`；persistent profile 保留 cookie 与 `cf_clearance` |
| 硬指纹判官 / patchright 连续失败 | 换槽位重来（新 profile + 新出口 IP） | 过盾靠「不变」：同 IP、同指纹、同会话；IP 脏了换引擎也没用 |
| 不确定 | 保持默认 `patchright` | 浏览器引擎跑在槽位守护进程里，纯协议调用不受影响，随时可回 `browser_http_request` |

**路线纪律（与 api-recon 一致）**：前端逆向与接口抓取默认走协议，浏览器只在「JS 渲染细节」与「人机验证」两类场景开。

- **槽位**：一槽位 = 一浏览器进程 = 一 profile = 一 IP。`browser_slot {action:"use", task, identity:"A"|"B"}` 切槽位；双账号对照必须用不同 identity，不要在同一个槽位里换账号（profile 是浏览器级 cookie jar，混用会让对照失效）。同 identity 的 profile 跨任务复用；`browser_status` 的 `slot.profile.login_state` / `slot.relogin_reason` 回显「登录态复用 / 重新登录 + 原因」，`browser_slot {action:"health"}` 可手动做一次只读登录态健康检查。
- **能力声明**：`browser_status.capabilities` 列出当前引擎支持的能力。cdp 没有 `console`（刻意不发 `Runtime.enable`），要读 console 就换 patchright；protocol 只支持 HTTP 复放，浏览器工具会直接回 `capability` 错误；缺能力时不要反复重试。
- 要纯协议就显式传 `{"engine":"protocol"}`；协议模式**不执行 JS、没有 DOM 快照**，返回 `note` 说明，此时要读结构请改用 `browser_http_request` 的 body。

一旦任何返回值带 `engine_switch_required=true`（挑战是 `interactive`/`hard` 但引擎是自启空 profile 的 chrome），说明当前路线大概率失败：先 `browser_status` 确认 `engine_effective=patchright|cdp`，再继续；不许连续点击，不许刷新。

---

## 过 CF 盾 / 人机挑战（先走这条路，别在启动参数上打转）

实测结论：**瓶颈不在 flag，在指纹与 IP 信誉**。裸 CDP 自启的内核，即使 headless=false、屏外窗口、UA 覆盖，Turnstile 与 "Just a moment..." 照样过不去；换成 patchright 的 persistent profile（协议层已修掉自动化痕迹）常常直接就进了。patchright 也过不去时，再走下面「人先启动真实有头 Chrome、脚本事后 attach」这条路，或直接换槽位换出口。

### 1) 启动带调试端口的真实 Chrome（一次）

```bash
python3 cmd/open_debug_chrome.py                      # 127.0.0.1:9222 + 专用 profile（Windows 用 python）
python3 cmd/open_debug_chrome.py --url https://target --port 9333
```

- Chrome 136 起 `--remote-debugging-port` 对**默认 profile** 直接失效，脚本固定带 `--user-data-dir`（默认 Windows `%LOCALAPPDATA%\artex-debug-chrome`，Linux `~/.local/share/artex-debug-chrome`）；
- Linux 服务器没有桌面时，先起虚拟屏（`Xvfb :99 &` 再 `export DISPLAY=:99`）或在有桌面的机器上做这一步；
- 这个 profile 里会留下你的登录态与 `cf_clearance`，**下次不用再登**；
- 窗口是可见的。第一次手工登录 / 过盾就在这里做，之后脚本接上同一个窗口。

### 2) 让技能接上去

`config.json`：

```json
{"connect_mode": "auto", "debug_addr": "127.0.0.1:9222", "challenge_wait_s": 20, "auto_show_on_challenge": true}
```

- `auto`：端口在就 attach，不在就回落到自己启动（默认值，最省事）；
- `attach`：只连外部 Chrome，连不上直接报错（明确要求"必须用我那个有登录态的窗口"时用）；
- `launch`：老行为，每次独立临时 profile。

### 3) 判断"过没过去"，别看感觉，看返回值

`browser_navigate` 现在固定返回两块：

```json
{"challenge": {"detected": true, "kind": "cloudflare_interstitial", "reasons": ["页面出现挑战文案：just a moment"]},
 "render":    {"ok": true, "visibility": "visible", "focused": true, "viewport": [1280, 645], "text_len": 12043}}
```

`kind` 取值：`none` / `cloudflare_interstitial`（整页挑战）/ `turnstile_widget`（页面上挂件，页面本身可用）/ `slider_captcha`（滑块）/ `interactive_captcha`（点选/图片等交互式验证码）/ `hidden_blank`（窗口不可见或没出帧）。

专用工具：

```json
{"tool_name": "mcp__browser-ctl__browser_challenge", "params": {"wait_s": 20, "show": true}}
{"tool_name": "mcp__browser-ctl__browser_turnstile", "params": {"action": "detect"}}
{"tool_name": "mcp__browser-ctl__browser_turnstile", "params": {"action": "wait", "wait_s": 10}}
{"tool_name": "mcp__browser-ctl__browser_show", "params": {}}
```

- `browser_turnstile detect` 走 CDP `Target.getTargets` + `DOM.getDocument(pierce=true)`，能看到 JS `querySelectorAll('iframe')` 看不到的 **closed shadow DOM** Turnstile iframe；返回 `grade` / `cf.count` / `cf.visible` / 每帧的 `box` 与 `style`；
- `browser_turnstile click` 只点 `visible=true` 的帧；1x1 / `pointer-events:none` 会返回 `clicked=false`，**不要拿 `browser_click` 去补点**；`wait_s>0` 会点完等验证放行；点击前会自动激活 tab 并把窗口还原到桌面；
- `browser_turnstile click_native` 用系统原生鼠标点击可见帧（Windows user32 / Linux xdotool，需要 X 显示）（真实 `screenX/screenY`）；CDP 点击拿不到 token 时用它做对照，仍只点可见 Turnstile iframe；
- `browser_turnstile wait` 只等 token 自行出现，不做自动 solver；可见 Turnstile 直接返回 `needs_click=true`（先 click）；`needs_trigger=true` 表示页面只有 `#clerk-captcha` 占位，应先提交一次表单触发 widget；`cf_stuck=true` 就别再点/刷新，转人工或外部 Chrome；
- `browser_show` 把窗口从屏外/最小化还原到桌面并置前——**Turnstile 需要真实出帧与点击**，屏外窗口点不中；
- `browser_challenge {wait_s}` 只对软性挑战等待；可见 Turnstile 会立刻返回 `needs_click`，不空烧 20 秒。返回 `cleared` / `needs_click` / `needs_human` / `timed_out`；识别到滑块/点选时会**先自动还原窗口**再返回；
- `needs_human: true` 就该把窗口摆到桌面上，等人点一下，然后把这条写进 fact 交接给下一环，不要空转重试。

### 空闲回收（别让浏览器在后台挂着）

- 空闲超过 `idle_close_s`（默认 600 秒）自动回收：**自己启动的内核连进程一起收**，attach 的外部 Chrome **只断开连接、不杀进程**；
- 每次工具调用都会刷新活跃时间，所以任务在跑时不会误收；
- MCP 服务器退出（ARTEX 重启/崩溃）时也会兜底关掉自己启动的内核；
- 想立刻收：`browser_close`；想关掉自动回收：`idle_close_s: 0`。

### 4) 什么情况该换路

| 现象 | 处理 |
|---|---|
| `attach 失败：127.0.0.1:9222 上没有可用的调试端口` | 先跑 `cmd/open_debug_chrome.py`；或把 `connect_mode` 设回 `auto` |
| `kind=hidden_blank` | 先 `browser_show`，再看 `render.problems`；这类是渲染问题不是盾 |
| `kind=cloudflare_interstitial` 且 `wait_s` 到点没过 | 人工过一次（窗口就在桌面上），cf_clearance 进了 profile 后重试导航 |
| `kind=turnstile_widget` | `browser_turnstile detect` 看 `cf_count`/`cf_visible`；只有可见帧才 `click` 一次；`needs_trigger` 先提交表单；5 分钟内提交，不要换代理；无 token 再人工 |
| `kind=slider_captcha` / `interactive_captcha` | `browser_challenge` 会自动把窗口还原到桌面（`window.ok=false` 再 `browser_show`），停止自动解，交人工；完成后 `browser_snapshot` 继续 |

### 4.5) 机器上不能装扩展：零依赖 CDP 兜底

`cmd/cdp_native.py` 只用标准库（socket/base64/struct/json）手写 WebSocket + CDP，接管本机真实 Chrome，
**不装扩展、不装 Playwright**。全程只发 `Runtime.evaluate`、从不 `Runtime.enable`，避开 console 序列化泄漏。

```bash
python cmd/cdp_native.py --url https://target/sign-up --proxy http://127.0.0.1:7897
python cmd/cdp_native.py --url ... --site-key 0x4AAAAAAA...   # 页面没渲染 widget 时自己注入
```

**首选 `engine=patchright`**（Patchright，打过补丁的 Playwright，`channel=chrome` 不下载内核）：`config.json` 设 `"engine": "patchright"`，注册表单用 `browser_type submit=true` 提交。

零依赖兜底 `engine=cdp`：`config.json` 设 `"engine": "cdp"`（或 `ARTEX_BROWSER_ENGINE=cdp`），48 个 `browser_*` 工具全部走零依赖 CDP。

输出一行 JSON：`ok / token / token_len / clicks / elapsed_s / title / port`（`token` 是完整 token）。拿到 token 后回协议层提交
（`browser_http_request`），不要为同一件事再开 Playwright。实测：5 次点击、14.2s 出 773 字符 token，
服务端接受（伪造 token 返回 `[WKE=anti-abuse:token-invalid]`）。

限制：Chrome 136+ 对默认 profile 禁用调试端口，所以它用专用 `--user-data-dir`；这个 profile 的登录态
要么自己登一次，要么从另一个槽位 `browser_cookies reveal` 导出后 `action=set` 灌进去。

### 5) 一直过不去：换槽位 / 换出口，不要在同一个会话里硬刚

过盾的上限由 IP 信誉决定，不由引擎决定：引擎只能保证指纹不自己招供。同一目标连续 2 次拿不到 token /
`cf_clearance` 时，不要继续刷新、不要换引擎重试，按下面顺序换：

- **换槽位**：`browser_slot {action:"use", task:"<task>", identity:"B"}` —— 新 profile、新指纹种子、新会话；
  如果配了 `patchright_proxy` / `proxy`，新槽位就是新出口 IP。
- **换出口**：同一槽位不换 IP（IP 一变，之前建立的信任清零）；要换 IP 就换槽位。
- **判据**：`browser_turnstile detect` 返回 `grade=hard` 或 `cf_stuck=true`，或整页挑战反复回 challenge。
- **WAF 拦截（Error 1020 / 403 + CF ray、无挑战页）无浏览器解**：只能换 IP/换出口，写 fact 记「面不可达 + 原因」，不要浪费预算重试。
- **控制台要看画面**：`browser_live_view start` 拿 `http://127.0.0.1:<port>/live.mjpg` 塞进 `<img>`，
  点击用 `browser_click_at` 发视口坐标。帧走 CDP screencast + 本地 HTTP，控制面走 MCP 工具，
  浏览器上始终只有一个 CDP 客户端——不要让控制台再 attach 一个调试器。
- **点击默认走 CDP**：不动鼠标、不抢前台；`browser_turnstile click_native` 才用真实鼠标，点完还原光标，
  窗口提不到前台就拒点（不把点击落到别的程序上）。
- **实测入口**：`cmd/cf_bench.py`（走引擎自己的挑战路径，和 agent 实际拿到的是同一套结论），三个场景分别对应
  - `interactive`：官方测试 key `3x00000000000000000000FF`（**强制点盾**）
  - `visible` / `invisible`：`1x00000000000000000000AA` / `1x00000000000000000000BB`
  - `fullpage`：`--url` 给一个真的会出整页挑战的地址（CF 无公开 demo）
- 口径：`pass` 只认 token 非空或 `cf_clearance` 到位；**不提交表单、不创建账号**。

---

## 常用调用样例

导航并看结构：
```json
{"tool_name": "mcp__browser-ctl__browser_navigate", "params": {"url": "https://target.test/login"}}
```

按 ref 填表并提交（`snapshot_after` 默认 true，会直接回新快照）：
```json
{"tool_name": "mcp__browser-ctl__browser_type", "params": {"ref": "3", "text": "admin@x.test", "submit": false}}
{"tool_name": "mcp__browser-ctl__browser_click", "params": {"ref": "6"}}
```

被遮挡/自绘控件点不动时走 JS 点击：
```json
{"tool_name": "mcp__browser-ctl__browser_click", "params": {"ref": "6", "element_is_tricky": true}}
```

只看接口面（先点几轮再收网）：
```json
{"tool_name": "mcp__browser-ctl__browser_network_requests", "params": {"keyword": "/api/", "status": 200}}
{"tool_name": "mcp__browser-ctl__browser_network_request", "params": {"index": 12}}
```

导出会话后批量复放（越权矩阵示例）：
```json
{"tool_name": "mcp__browser-ctl__browser_storage_export", "params": {"name": "target"}}
{"tool_name": "mcp__browser-ctl__browser_http_batch", "params": {"requests": [
  {"method": "GET", "url": "https://target.test/api/admin/users"},
  {"method": "GET", "url": "https://target.test/api/admin/users?role=superadmin"},
  {"method": "POST", "url": "https://target.test/api/internal/export", "json": {"scope": "all"}}
]}}
```
每条 spec 接受 `browser_http_request` 的参数名（含 `json` / `follow_redirects`）；每条结果附等价 curl 命令（Linux `curl` / Windows `curl.exe`），可直接交接给 shell 侧工具。

其他：`browser_find {regex}` 在快照里定位并返回 refs；`browser_evaluate` 跑 JS 取值；`browser_html {as_text:true}` 读正文；`browser_set_headers` 加自定义头测 WAF；`browser_tabs {action:"new"}` 多标签并行；`browser_resize` 触发响应式；`browser_console_messages` 捞前端报错与泄露的调试信息。

---

## 常见坑（都是实测）

| 现象 | 原因 / 处置 |
|---|---|
| `找不到 ref=…` | 页面已跳转或重渲染，ref 表重建 → 重新 `browser_snapshot` |
| `截图超时 / Page.captureScreenshot` | 窗口被最小化或隐藏就不出帧。确认 `config.json` 的 `offscreen_minimize` / `offscreen_hide` 为 `false` |
| 导航回来是 `Just a moment...` / `Checking your browser` | 挑战页，不是站点崩了。先 `browser_turnstile detect` 看 `grade`：`interactive` 要 click，`hard` 先绕 API/真实 Chrome，别默认等 20 秒 |
| `render.problems` 里有 `document.visibilityState=hidden` | 窗口没出帧，任何挑战与懒加载都不会正常跑——先还原窗口 |
| 可见 checkbox 却一直等 | `grade=interactive` 不会自动通过；`browser_turnstile click {wait_s:20}`，失败看 `cf_stuck` 转人工 |
| 想用截图/视觉判断挑战 | ARTEX 模型和接口不能识图；读 `challenge.*`、DOM、HTTP body。截图只写 evidence |
| `浏览器已连续启动失败 N 次，熔断中` | 达 `start_fail_threshold`。先 `browser_connectivity` 看 chrome/deps/proxy 哪项不合格 |
| 导航返回 `note: 协议模式未执行 JS` | 当前 `engine` 是 protocol/hybrid。需要渲染就显式传 `{"engine":"patchright"}` |
| 留痕为 0 条 | 抓包是按标签页分桶的；patchright/cdp 事件驱动即时入桶，导航默认 `capture=true` 会开 Network 抓包；chrome 的 DrissionPage 监听在**下一次调用前**抽干，换 tab 后先 `browser_capture_start` |
| 跑 `cmd/probe.py` 报路径/编码错误 | 先 `cd` 到技能目录，用默认 `python cmd/probe.py`；路径含中文时确认解释器与终端编码一致 |
| 想复用登录态却报错 | `browser_storage_apply` 需要先导航到同源（工具会自动做，但跨源 storage 会整批失败，看返回的 `notes`） |
| 上传文件没反应 | `browser_file_upload {paths:[...], ref:"<input type=file 的 ref>"}`，ref 指向文件输入框本身 |

---

按需细看：
- 工具全表与参数 → [references/tools.md](references/tools.md)
- ref 与定位符规则 → [references/refs-and-locator.md](references/refs-and-locator.md)
- 会话复用与 storage_state → [references/storage-state.md](references/storage-state.md)
- 留痕与证据落盘 → [references/network-capture.md](references/network-capture.md)
