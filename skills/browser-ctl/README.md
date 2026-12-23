# browser-ctl — ARTEX 浏览器技能（槽位守护进程 / patchright / CDP / curl_cffi）

| 能力 | 实现 |
| --- | --- |
| MCP | `python mcp_server.py`（stdio，自研，不依赖 Node） |
| 浏览器内核 | patchright 驱动**本机已装 Chrome**（`channel=chrome`，零下载）；零依赖兜底走自研 CDP |
| 多进程 | **槽位守护进程**：一槽位 = 一浏览器进程 = 一 profile = 一 IP，多个 `mcp_server` 经本地 HTTP 共用 |
| 配套 CLI | MCP 工具 + `cmd/probe.py` 自检 |
| 协议复放 | curl_cffi TLS 指纹降级 + storage_state 复用 |
| 留痕 | 引擎内建抓包（CDP / Playwright 事件），另可配 `proxy` 接捕获代理 |

命名：技能目录 `skills\browser-ctl`，MCP 服务器名 `browser-ctl`，工具调用前缀 `mcp__browser-ctl__`。**不依赖任何 Node 包。**

---

## 核心流程

```
config.example.json → config.json（.gitignore）
        ↓
mcp_server.py（stdio JSON-RPC）
        ├── slot_client.py       ← 槽位客户端：懒启动守护进程 + HTTP JSON-RPC + token 公告文件
        ├── slot_daemon.py       ← 槽位守护进程：一槽位一浏览器进程，空闲 TTL 回收
        ├── slot.py              ← 槽位键 (task, identity) / profile 目录 / 端口段 / 锁
        ├── engines/patchright.py← 默认引擎（Patchright = 打过补丁的 Playwright）
        ├── engines/cdp.py       ← 零依赖 CDP 引擎（标准库 WebSocket）
        ├── engines/chrome.py    ← DrissionPage 动作实现体
        ├── engines/protocol.py  ← curl_cffi 协议复放
        ├── engines/capabilities.py ← 能力声明（每个引擎支持哪些工具）
        ├── engines/proxy.py     ← 槽位代理（把引擎调用转发到槽位守护进程）
        ├── live_view.py         ← screencast → 本地 MJPEG HTTP
        ├── browser_session.py   ← Chrome 启停 / 线程本地 / 屏外守护 / 失败熔断
        ├── page_snapshot.py     ← DOM 快照 + ref 表
        ├── net_capture.py       ← 留痕缓存 + evidence 落盘
        ├── session_store.py     ← storage_state 导出/导入
        ├── protocol_http.py     ← 降级链与请求体
        └── connectivity.py      ← 启动前自检
```

## 功能

- 导航 / DOM 快照（带 ref）/ 点击 / 输入 / 下拉 / 按键 / 悬停 / 勾选 / 文件上传 / 元素拖拽 / 拖放文件
- JS 求值并序列化、`browser_html` / `browser_page_text` / `browser_find`
- **document-start 注入**（`browser_add_init_js`，即 CDP `Page.addScriptToEvaluateOnNewDocument`）：stub 登录 bootstrap、装 fetch/XHR hook、中和路由守卫
- 网络留痕：清单 + 单条全量（默认全部脱敏，需要原文显式 reveal=true），超限落 `evidence/`
- 多标签页、后退刷新、窗口尺寸、媒体仿真、console 回读、dialog 处理
- `storage_state` 导出/导入（cookies + localStorage + sessionStorage）
- 协议模式 HTTP：curl_cffi 指纹降级、复用会话、批量复放、回等价 curl 命令（Windows 为 curl.exe）
- `browser_status` / `browser_connectivity` 自诊断
- `browser_turnstile`：CDP 穿透 **closed shadow DOM** 找 Turnstile iframe，识别 1x1 / `pointer-events:none` 隐藏态，只在可见时点击；`click` 自动激活 tab + 还原窗口，`click_native` 走 Windows 原生鼠标点击（真实 `screenX/screenY`）；返回 `grade=soft/interactive/hard`；不做自动 solver
- `browser_live_view`：CDP screencast → `http://127.0.0.1:<port>/live.mjpg`，`<img>` 直接显示；配合 `browser_click_at` 发视口坐标，浏览器上始终只有一个 CDP 客户端
- `browser_slot`：列出 / 切换槽位，A/B 双账号对照用不同 identity

共 **48 个工具**：25 个沿用既有调用名（`browser_navigate` / `browser_click` / `browser_drag` …），23 个新增。全表与能力矩阵见 [references/tools.md](references/tools.md)。

## 环境要求

- Linux 或 Windows + 本机 Chrome / Chromium（Windows 也可用 Edge）；**不需要** Node / npx / npm
- Python 3.10+（Linux 用 `python3`，Windows 用 `python` 或 `py -3`）
- 依赖见 `requirements.txt`：`DrissionPage==4.1.1.4`、`curl_cffi==0.17.0`、`psutil>=5.9.0`、`patchright==1.64.4`
- patchright 用 `channel=chrome` 复用系统 Chrome，**不下载内核**；首次运行若报找不到浏览器，跑一次 `python -m patchright install chrome` 或把 `chrome_path` 指到本机 Chrome

## 安装

Linux（Debian/Ubuntu，含 Docker 容器）：

```bash
# Chrome（或 apt-get install -y chromium）+ 虚拟屏 + 原生点击（后两项可选）
apt-get install -y wget gnupg xvfb xdotool fonts-noto-cjk
wget -qO- https://dl.google.com/linux/linux_signing_key.pub | gpg --dearmor -o /usr/share/keyrings/google-chrome.gpg
echo "deb [arch=amd64 signed-by=/usr/share/keyrings/google-chrome.gpg] http://dl.google.com/linux/chrome/deb/ stable main" \
  > /etc/apt/sources.list.d/google-chrome.list
apt-get update && apt-get install -y google-chrome-stable

python3 -m pip install -r requirements.txt
cp config.example.json config.json
python3 -m pytest tests -q
./start-probe.sh
```

Windows：

```powershell
python -m pip install -r requirements.txt
Copy-Item config.example.json config.json
python -m pytest tests -q
python cmd\probe.py
```

### Linux 说明

- **patchright 引擎**：`patchright_channel=chrome` 只认 `/opt/google/chrome/chrome`；没装 Google Chrome（如 arm64 只有 chromium 包）时自动改用系统 Chromium。
- **找 Chrome**：`config.chrome_path` → 环境变量 `CHROME_PATH` → `/usr/bin/google-chrome(-stable)`、`/opt/google/chrome/chrome`、`/usr/bin/chromium(-browser)`、`/snap/bin/chromium` → `PATH` 里的同名命令。
- **容器参数**：Linux 上自动加 `--disable-dev-shm-usage`；以 root 运行（Docker 常见）时自动加 `--no-sandbox`，也可设 `ARTEX_CHROME_NO_SANDBOX=1` 强制。
- **没有显示器**：有界面内核（过 Cloudflare 更稳）需要 X 显示。`start-mcp.sh` 在没有 `DISPLAY` 且装了 `Xvfb` 时起一个常驻虚拟屏（默认 `:99`，`ARTEX_XVFB_DISPLAY` 可改，`ARTEX_NO_XVFB=1` 可禁用），供之后的会话和槽位守护进程共用；`start-probe.sh` 用 `xvfb-run`（自检跑完即退）。没有 Xvfb、或 `DISPLAY` 指向的 X 服务器已经退出时，三个引擎都会自动退回 headless，并在 stderr 说明原因。
- **UA**：`user_agent` 留空时按平台自动选（Linux 用 `X11; Linux x86_64`），避免 UA 和 `navigator.platform` 对不上。
- **原生点击**（`browser_turnstile click_native`）：Linux 走 `xdotool`，需要 X 显示（Xvfb 也可）；headless 下不可用，用 CDP 点击。
- **屏外窗口**：Windows 用 user32 把窗口挪到屏外；Linux 没有这一步，有界面模式建议跑在 Xvfb 虚拟屏里。
- **等价命令**：`curl` 字段在 Linux 上输出 `curl`，Windows 上输出 `curl.exe`。

`cmd/probe.py`（Linux 用 `./start-probe.sh`，Windows 双击 `start-probe.cmd`）跑 9 步端到端自检：起 Chrome → 导航 → ref 交互 → JS → 留痕 → 截图 → storage_state → 协议请求 → document-start 注入。**全程不触外网**（用本地临时页 + Chrome 自身的 DevTools 端点）。全通过再接进 ARTEX。

Turnstile 通过率实测（只检测 token/页面就绪，**不提交表单、不创建账号**）：

```powershell
python cmd\turnstile_bench.py --url https://demo.turnstile.workers.dev/ --attempts 3 --mode cdp
python cmd\turnstile_bench.py --url https://accounts.example.test/sign-up --attempts 3 --mode native --persistent
```

`--mode cdp` 用 CDP 点击，`--mode native` 用系统原生鼠标点击（Windows user32 / Linux xdotool）；`--persistent` 复用稳定 profile，默认每轮新临时 profile。整页 `cloudflare_interstitial` 不会被当成可点击 widget，`page_ready` 单独记录。

### 槽位：一槽位 = 一浏览器进程 = 一 profile = 一 IP

多进程共用浏览器：浏览器归**槽位守护进程**所有：

```powershell
# 槽位键 = (task, identity)；profile 默认落 profiles/_shared/<identity>/chrome-profile/（同 identity 跨任务复用）
# slot_profile_reuse=false 时退回 profiles/<task>/<identity>/chrome-profile/
# 留空时读 ARTEX_TASK_ID / ARTEX_SLOT_IDENTITY，再退回 default / anon
{"tool_name": "mcp__browser-ctl__browser_slot", "params": {"action": "list"}}
{"tool_name": "mcp__browser-ctl__browser_slot", "params": {"action": "use", "task": "signup", "identity": "A"}}
{"tool_name": "mcp__browser-ctl__browser_slot", "params": {"action": "use", "task": "signup", "identity": "B"}}
```

- **懒启动**：第一次真正需要浏览器时才拉起守护进程，`slot_start_s`（默认 25s）内没起来就报错，不拖死工具调用；
- **共用**：同槽位的多个 `mcp_server` 走本地 HTTP JSON-RPC（端口段 `47830 + 200`），token 写在公告文件里，非本用户读不到；
- **锁**：同一 `(task, identity)` 只允许一个守护进程，第二个进程发现锁被占就转成客户端连上去；
- **空闲 TTL**：`slot_idle_s`（默认 900s）无调用自动回收，profile 留在磁盘上，下次同槽位接着用；
- **A/B 对照**：双账号必须用不同 identity。profile 是浏览器级 cookie jar，同槽位换账号会让对照失效；
- **跨任务复用（N10）**：同 identity 的 profile 跨任务复用；`slot_health_url` 非空时守护进程启动做一次只读登录态健康检查，失效才标记重新登录并回填原因；`browser_slot {action:"health"}` 可手动复查，超时受 `slot_health_timeout_s` 约束；`browser_status` 的 `slot.profile.login_state` / `slot.relogin_reason` 回显「登录态复用 / 重新登录 + 原因」；
- **出口**：`patchright_proxy` / `cdp_proxy` 可按槽位覆盖 `proxy`；要换 IP 就换槽位，不要在会话中途换出口。

`browser_close` 只关浏览器、不杀守护进程（下次调用懒启动），**槽位 profile 保留不删除**；`browser_slot {action:"list"}` 会列出任务槽位与 `_shared` 跨任务 profile，并回真实 `profile_dir`；`browser_status` 报 `slot.mode`（浏览器引擎为 `slot`，协议引擎为 `in-process`）、`slot.port` 与 `slot.profile`（登录态复用 / 重新登录 + 原因）。

### 引擎与能力声明

`config.json` 的 `engine` 决定浏览器后端，默认 `patchright`：

| 引擎 | 说明 |
| --- | --- |
| `patchright` | **默认**。Patchright 是打过补丁的 Playwright：修掉 `Runtime.enable` 泄漏、`navigator.webdriver`、CDP 指纹；`channel=chrome` 复用系统 Chrome。抓包走 Playwright 事件，console / live_view / 拖放全支持 |
| `cdp` | 零依赖兜底（标准库手写 WebSocket + CDP），只发 `Runtime.evaluate`，**从不** `Runtime.enable`。刻意不支持 console |
| `chrome` | DrissionPage 驱动本机 Chrome，attach 外部调试端口时最省事 |
| `protocol` | curl_cffi 纯 HTTP，不执行 JS、没有 DOM 快照 |
| `hybrid` | 先协议，被判受控再切浏览器 |

每个引擎在 `browser_status.capabilities` 里声明能力（`network` / `console` / `live_view` / `upload` / `dialog` / `storage` / `challenge` / `http` …）。缺能力时工具直接回 `capability` 错误，不会调一个注定空返回的函数。矩阵见 [references/tools.md](references/tools.md#能力矩阵)。

### 过盾：先换槽位，再谈引擎

自启 Chrome 拿到的是干净 profile，盾要现场点；过盾的上限由 **IP 信誉**决定，不由引擎决定——引擎只能保证指纹不自己招供。

```powershell
# 三类挑战实测（本地页 + 官方测试 key，不提交表单）
python cmd\cf_bench.py --scenario interactive --attempts 3
python cmd\cf_bench.py --scenario visible     --attempts 3
python cmd\cf_bench.py --scenario invisible   --attempts 3
# 整页挑战：给一个真的会出整页挑战的地址
python cmd\cf_bench.py --scenario fullpage --url https://<cf-protected-site>/ --attempts 3
# CDP 点击过不去时再补真实鼠标（点完还原光标；窗口不在前台会拒点）
python cmd\cf_bench.py --scenario interactive --mode os
```

`cf_bench.py` 走引擎自己的 `turnstile` 路径，和 agent 实际拿到的是同一套结论。同一目标连续 2 次拿不到 token / `cf_clearance` 时，**换槽位**（新 profile + 新出口 IP），不要在同一个会话里刷新或换引擎重试。

挑战流程**不新建、不切换标签页**：只操作当前活动页，后台 tab 上 CDP 点击同样有效（实测 `visibility=hidden` 也能出 token），所以不会打断控制台正在看的画面。

控制台要看画面但不想破坏过盾：用 `browser_live_view`（screencast → `http://127.0.0.1:<port>/live.mjpg`，`<img>` 直接显示），点击用 `browser_click_at` 发视口坐标。观察面走 HTTP 帧、控制面走 MCP 工具，攻击 tab 上始终只有一个调试器。

> 本技能不依赖浏览器扩展；`extensions` 配置项只用于加载你自己的 Chrome 扩展（与过盾无关）。

## 配置

优先级：`DEFAULTS` < `config.example.json` < `config.json` < 环境变量。`_` 开头的键是注释。

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `engine` | `patchright` | `patchright` / `cdp` / `chrome` / `protocol` / `hybrid` |
| `slot_task` | 空 | 槽位任务名；空则读 `ARTEX_TASK_ID`，再退回 `default` |
| `slot_identity` | 空 | 槽位身份（`A` / `B` / `anon`）；空则读 `ARTEX_SLOT_IDENTITY`，再退回 `anon` |
| `slot_idle_s` | `900` | 槽位空闲多少秒后回收浏览器（守护进程退出，profile 保留） |
| `slot_start_s` | `25` | 等守护进程起来的上限秒数 |
| `slot_call_timeout_s` | `180` | 单次槽位 RPC 超时 |
| `slot_profile_reuse` | `true` | 同 identity 的 profile 跨任务复用（`profiles/_shared/<identity>/chrome-profile/`）；`false` 退回按任务隔离 |
| `slot_health_url` | 空 | 非空时守护进程启动做一次只读登录态健康检查；失效才标记重新登录并回填原因 |
| `slot_health_timeout_s` | `10` | 登录态健康检查超时秒数；超时标记 `relogin` 并回填原因 |
| `connect_mode` | `auto` | 所有浏览器引擎通用：`auto` = 调试端口在就 attach 外部有头 Chrome，否则自己启动；`attach` = 只连外部；`launch` = 自己启动。attach 时用外部 Chrome 的 profile，不碰槽位 profile |
| `debug_addr` | `127.0.0.1:9222` | attach 目标；由 `cmd/open_debug_chrome.py` 起的有头 Chrome 提供 |
| `patchright_profile_dir` | 空 | 留空落 `%TEMP%\artex-patchright-profile`；槽位模式下由守护进程覆盖为 `profiles/_shared/<identity>/chrome-profile/`（或 `slot_profile_reuse=false` 时的 `profiles/<task>/<identity>/chrome-profile/`） |
| `patchright_proxy` | 空 | 按槽位覆盖 `proxy` |
| `patchright_channel` | `chrome` | 复用系统 Chrome，不下载内核 |
| `patchright_headless` | `false` | 真 headless 指纹易被识别，过盾场景别开 |
| `cdp_profile_dir` | 空 | cdp 引擎的 profile 目录 |
| `cdp_headless` | `false` | cdp 引擎是否 headless |
| `focus_emulation` | `true` | 后台标签页也按「可见且聚焦」跑（patchright/cdp 走 `Emulation.setFocusEmulationEnabled` + `Page.setWebLifecycleState`；chrome 走 `activate_tab`），不激活标签 |
| `keep_awake` | `true` | 反节流启动参数（`--disable-backgrounding-occluded-windows` / `--disable-renderer-backgrounding` / `--disable-background-timer-throttling`）保持后台页 rAF；不再单独开 screencast，避免与 `live_view` 抢帧 |
| `live_view_port` | `0` | 0 = 每次挑空闲端口；`browser_live_view` 返回实际地址 |
| `live_view_quality` | `60` | MJPEG 帧质量 |
| `element_wait_s` | `8` | `browser_type` / `browser_click` 等元素出现的秒数 |
| `challenge_settle_s` | `8` | 文档加载后最多再等几秒让 Clerk/Turnstile 异步挂载；认证页或已引用相关脚本时生效 |
| `challenge_wait_s` | `20` | 命中软性挑战时最多等多少秒自行通过；可见 Turnstile 立即返回 `needs_click` |
| `auto_show_on_challenge` | `true` | 命中挑战先把窗口还原到桌面（Turnstile 要真实出帧与点击） |
| `idle_close_s` | `600` | 浏览器空闲多少秒后自动回收；`0` = 关闭。自己启动的连进程一起收，attach 的只断开 |
| `chrome_path` | 空 | 留空自动找本机 Chrome/Edge |
| `local_port` | `0` | 0 = 每次挑空闲调试端口 |
| `unique_profile` | `true` | `true` 每次起独立临时 profile；`false` 复用 `profile_dir`（为空则用 `%TEMP%\artex-browser-chrome\persistent`），保留 cookie / `cf_clearance` / 登录态 |
| `headless` | `false` | true 走 `--headless=new` |
| `offscreen` | `true` | 有界面时把窗口挪到屏外 + 压底 + 降 IDLE 优先级 |
| `offscreen_minimize` / `offscreen_hide` | `false` | **别乱开**：最小化或隐藏会让 Chrome 停止出帧，截图直接超时 |
| `user_agent` | Chrome/158 UA | 无界面内核默认 UA 带 `HeadlessChrome`，必须覆写 |
| `proxy` | 空 | `http://127.0.0.1:7897` 之类；接 ARTEX 捕获代理就填它的地址 |
| `block_hosts` | Google 遥测 5 项 | 所有引擎生效（chrome/patchright/cdp 拦截子资源，protocol 拒绝请求）；挡更新/遥测，避免污染留痕 |
| `snapshot_max_nodes` | `400` | 单次快照节点上限 |
| `body_limit` | `20000` | 回传给 LLM 的字符上限，超出落 `evidence/` |
| `capture_limit` | `200` | 每标签页留痕缓存上限（超出丢最旧并重排序号） |
| `capture_body_limit` | `1000000` | 单条留痕缓存完整 body/post 的字符上限，超出只留预览 |
| `capture_types` | `document,xhr,fetch,websocket` | 清单过滤器；**必须含 document**，空数组=不过滤 |
| `max_tabs` | `10` | 超过拒绝开新标签 |
| `start_fail_threshold` | `3` | 连续启动失败 N 次熔断 |

环境变量覆盖：`ARTEX_BROWSER_CONFIG` / `ARTEX_BROWSER_ENGINE` / `ARTEX_BROWSER_PROXY` / `ARTEX_BROWSER_PORT` / `ARTEX_BROWSER_CHROME_PATH` / `ARTEX_BROWSER_LOG_LEVEL` / `ARTEX_TASK_ID` / `ARTEX_SLOT_IDENTITY`。

## 运行

接进 ARTEX（在 `mcp_servers` 中新增/更新一行）：

| 字段 | 值 |
| --- | --- |
| `name` | `browser-ctl` |
| `transport` | `stdio` |
| `command` | `python3`（Windows：`python` 或 `py`）；Linux 也可直接用 `start-mcp.sh` |
| `args` | `["<ARTEX_ROOT>/skills/browser-ctl/mcp_server.py"]` |
| `enabled` | `true` |

手动跑：Linux `./start-mcp.sh`，Windows `start-mcp.cmd`（都可加 `--headless` / `--headed` / `--config=path` / `--proxy <url>`）。

### 先源站、后前端（注册/登录优先）

前端 CF 不是注册接口本身。先用 `browser_network_requests` 找页面真正调用的 API host，再用 `browser_http_request` 带上 `Origin` / `Referer` 直接打：CORS 只约束浏览器，`curl_cffi` 不受影响。API 返回 `captcha_missing_token` 说明验证码在服务端，前端盾只是外层；返回 HTML 挑战页才是 API 也被拦。注册路线至少探测邮箱+密码、邮箱验证码、OAuth、ticket/邀请、waitlist，不要只试一种。

Clerk 实例实测：`clerk.selgpt.app/v1/environment` 与 `POST /v1/client/sign_ups` 可直接到后端，绕过 `accounts.selgpt.app` 的整页 CF；但无 token 时返回 `captcha_missing_token`，所以不要把"直取 API"误当成"验证码不存在"。

**ARTEX 模型/接口不能识图**：判断挑战只用 `challenge.grade` / `cf_visible` / `token_present`、DOM 文本、HTTP 状态与 body；截图只作 evidence，不拿截图猜 checkbox 或滑块。

### 过 CF 盾：先起真实有头 Chrome，再 attach

```powershell
python cmd/open_debug_chrome.py                 # 127.0.0.1:9222 + 专用 profile（Chrome 136+ 必须带 --user-data-dir）
python cmd/open_debug_chrome.py --url https://target --port 9333 --proxy http://127.0.0.1:7897
```

在人手过一遍登录 / 盾之后，`connect_mode=auto` 会自动接上同一个窗口，登录态与 `cf_clearance` 都留在那个 profile 里。**整页 `cloudflare_interstitial`（`grade=hard`、无可见 widget）不是 Turnstile checkbox**：`browser_turnstile click` 不会推进挑战；应 `browser_show` 后人工过一次，配合 `unique_profile=false` 保留 `cf_clearance`，或先访问根域/登录页预热，或直取 API 源站。

导航返回里的 `challenge` / `render` 两块就是是否通过的判据；专用工具是 `browser_challenge`（wait/show）、`browser_turnstile`（detect/click/click_native/wait）与 `browser_show`。Clerk 的 `#clerk-captcha` 占位、closed shadow DOM 里的 1x1 Turnstile 都会被标成 `turnstile_widget` / `needs_trigger`，不再误判成“没有挑战”。`grade=interactive` 时必须 click，不会自动通过；`grade=hard` 先绕 API 或换槽位。

attach 模式下 `browser_close` / 进程退出**不会**关掉外部 Chrome（进程不归本技能管）。

## 输出文件

| 目录 | 内容 |
| --- | --- |
| `evidence/` | 超限时落盘的完整响应体 / HTML / JS 结果 / 未脱敏请求头（**等同凭据**） |
| `screenshots/` | 截图（引擎强制补 `.png`；DrissionPage 默认是 `.jpg`） |
| `storage_state/` | 导出的会话（cookies + storage，**等同凭据**） |
| `profiles/_shared/<identity>/chrome-profile/` | 跨任务复用的槽位 profile（cookie / `cf_clearance` / 登录态），**等同凭据**；`slot_profile_reuse=false` 时落 `profiles/<task>/<identity>/chrome-profile/` |
| 临时 `%TEMP%\artex-browser-chrome\*` | 非槽位模式的 Chrome profile，`browser_close` 或进程退出时删除 |

以上目录都在 `.gitignore` 里。

## 稳定性

- 启动重试 4 次、退避递增，连续失败达 `start_fail_threshold` 熔断，避免 agent 反复重试堆满 chrome 进程
- 槽位守护进程持锁，第二个进程转客户端；空闲 `slot_idle_s` 自动回收，不留孤儿浏览器
- 关引擎最多等 `close_timeout`（20s）：Playwright 驱动卡住也照样放锁退出，槽位不会被锁死
- 后台守护线程持续把浏览器进程降 IDLE 优先级、窗口压屏外
- `--disable-backgrounding-occluded-windows` 等三个反节流 flag：屏外窗口继续出帧，截图不卡
- 协议引擎按 `chrome142 → chrome → chrome136 → chrome133a → safari18_0 → edge101` 逐级降级（curl_cffi 0.17.0 逐个实测可用），结果里回 `downgraded_from`
- 大响应只回预览 + 文件路径，防上下文爆掉；留痕按标签页分桶，切页不串
- 退出时 `atexit` 关浏览器并删临时 profile（槽位 profile 保留，共享槽位不关，留给下一个进程）

## 常见问题

**报 `浏览器启动失败`**
先 `python cmd\probe.py`。多数是 Chrome 路径不对（改 `chrome_path`）或 `proxy` 指向了一个没在监听的端口（`connectivity` 会直接说"不可达"）。

**报 `槽位启动超时`**
守护进程没在 `slot_start_s` 内起来。看 `profiles/<task>/<identity>/` 下有没有残留锁文件（profile 在 `profiles/_shared/<identity>/`）；`browser_slot {action:"list"}` 确认端口是否被别的进程占着。端口哈希碰撞时守护进程会自动改用临时端口，客户端从本槽位 lock 文件发现真实端口。patchright 首次运行可能要先 `python -m patchright install chrome`。

**截图超时 `Page.captureScreenshot`**
窗口被最小化或隐藏就不出帧。确认 `offscreen_minimize` / `offscreen_hide` 是 `false`（默认即是）。

**`找不到 ref=…`**
每次导航/点击后 ref 表重建，旧 ref 失效。重新 `browser_snapshot` 再操作；默认 patchright/cdp 快照给 `[r0]`/`[r1]`…，也兼容数字序号（映射到 `r{N-1}`）与 `css:` / `xpath:` / `id:` / `tag:` / `text:` 前缀。

**留痕是空的**
两因：一是 `capture_types` 漏了 `document`（默认已含）；二是抓包按标签页生效且要等下一次调用「抽干」。换标签后先 `browser_capture_start`。

**`browser_console_messages` 报 `capability`**
当前引擎是 `cdp`，它刻意不发 `Runtime.enable`（那是 CF 判定自动化的主要依据）。要读 console 就换 `patchright`。

**协议模式没有快照**
`engine=protocol/hybrid` 时不执行 JS，返回值里会写 `note`。需要渲染传 `{"engine":"patchright"}`。

**curl_cffi 报 `Impersonating chrome-131 is not supported`**
指纹名不带连字符版本号。0.17.0 实测可用：`chrome142 / chrome / chrome136 / chrome133a / chrome124 / safari18_0 / safari17_0 / safari15_5 / edge101 / tor145`；`chrome-131`、`firefox_133` 这类写法不存在。降级链写死在 `protocol_http.IMPERSONATE_CHAIN`。

**想复用登录态但 storage 没写进去**
localStorage 只在同源可写。`browser_storage_apply` 会先导航到导出时的 URL 再灌，跨源场景看返回的 `notes`。

## 目录结构

```text
skills/recon/browser-ctl/
├── mcp_server.py          # 主程序：stdio JSON-RPC MCP，48 个工具
├── slot.py                # 槽位键 / profile 目录 / 端口段 / 锁
├── slot_daemon.py         # 槽位守护进程：一槽位一浏览器进程，空闲 TTL 回收
├── slot_client.py         # 槽位客户端：懒启动 + HTTP JSON-RPC + token 公告文件
├── live_view.py           # screencast → 本地 MJPEG HTTP（/live.mjpg / /frame.jpg / /state）
├── browser_session.py     # Chrome 启停 / 线程本地 / 屏外守护 / 失败熔断
├── page_snapshot.py       # DOM 快照 + ref 表
├── net_capture.py         # 留痕缓存 + evidence 落盘（共用行结构）
├── session_store.py       # storage_state 导出/导入
├── protocol_http.py       # curl_cffi 客户端 + TLS 指纹降级
├── connectivity.py        # 启动前自检 (name, ok, detail)
├── config.py              # DEFAULTS + config.json + 环境变量
├── engines/
│   ├── __init__.py        # 引擎注册表 + BROWSER_ENGINES / capabilities_of / supports
│   ├── capabilities.py    # 能力声明（BROWSER_ALL / CDP / PROTOCOL）
│   ├── common.py          # 共用工具：URL 校验 / 脱敏 / 截断 / 定位符归一
│   ├── patchright.py      # 默认引擎（Playwright 事件抓包 + console + live_view）
│   ├── cdp.py             # 零依赖 CDP 引擎（Network 抓包 + live_view）
│   ├── cdp_client.py      # 标准库 WebSocket + CDP（同步调用 + 读线程事件）
│   ├── chrome.py          # chrome 引擎实现体（DrissionPage）
│   ├── protocol.py        # protocol 引擎实现体
│   └── proxy.py           # 槽位代理（把引擎调用转发到槽位守护进程）
├── cmd/probe.py           # 9 步端到端自检（离线）
├── cmd/turnstile_bench.py # Turnstile token/页面就绪通过率实测（不提交表单）
├── cmd/cf_bench.py        # 三类挑战实测：interactive / visible / invisible / fullpage
├── cmd/cdp_native.py      # 零依赖 CDP 单文件兜底（不装 Playwright）
├── cmd/open_debug_chrome.py # 起带调试端口的真实有头 Chrome
├── references/            # tools / refs-and-locator / storage-state / network-capture
├── tests/                 # 261 个纯逻辑单测，不触浏览器不触网、不拉起守护进程
├── config.example.json
├── requirements.txt
├── conftest.py
├── platform_compat.py     # 平台差异：找 Chrome、容器参数、无显示退回 headless、原生点击
├── start-mcp.cmd / start-mcp.sh
├── start-probe.cmd / start-probe.sh
└── SKILL.md
```


