# 工具全表

全部通过 MCP 服务器 `browser-ctl` 暴露，实际调用名为 `mcp__browser-ctl__<工具名>`。
标 ★ 的是沿用既有调用名的工具（agent 历史提示词里的调用名不用改）。

**共 48 个工具。** 每个引擎在 `browser_status.capabilities` 里声明自己支持哪些能力；
缺能力时工具直接回 `capability` 错误（不会调一个注定空返回的函数）。

## 诊断与槽位

| 工具 | 关键参数 | 说明 |
| --- | --- | --- |
| `browser_status` | — | 引擎、槽位（task/identity/port/pid）、能力声明、配置新鲜度、抓包计数 |
| `browser_slot` | `action`* `task` `identity` `url` | 槽位管理：一槽位 = 一浏览器进程 = 一 profile = 一 IP。`list` 看已有槽位（含 `_shared` 跨任务 profile 与真实 `profile_dir`）；`use` 切到 `(task, identity)`（A/B 双账号对照用不同 identity，同槽位内多个 mcp_server 共用同一浏览器）；`status` 看当前槽位；`health` 做一次只读登录态健康检查并回显登录态复用 / 重新登录 + 原因（`url` 可临时指定检查地址，超时受 `slot_health_timeout_s` 约束） |
| `browser_connectivity` | — | 7 项启动前自检，逐条给可读结论 |
| `browser_open_browser` | `url` `snapshot` | 显式拉起 Chrome（默认惰性：首次导航才起） |
| `browser_restart` | — | 重启内核 |
| `browser_close` | — | 关浏览器并删临时 profile；槽位 profile 保留不删除，槽位守护进程保留，下次调用懒启动 |

## 导航与读取

| 工具 | 关键参数 | 说明 |
| --- | --- | --- |
| `browser_challenge` | `wait_s` `show` `tab_id` | 查 CF/人机挑战与渲染健康度；`wait_s>0` 等自行通过；滑块/点选自动还原窗口，`show=true` 强制先还原 |
| `browser_turnstile` | `action` `wait_s` `tab_id` | Turnstile 专用：`detect` 用 CDP 穿透 closed shadow DOM，返回 `grade=soft/interactive/hard`；`click` 自动激活 tab、还原窗口后只点可见帧（1x1/pointer-events:none 会拒绝）并等放行；`click_native` 用系统原生鼠标点击可见帧（真实 `screenX/screenY`；Windows user32 / Linux xdotool）；`wait` 对可见帧直接返回 `needs_click`；不做自动 solver |
| `browser_show` | `tab_id` | 把屏外/最小化窗口还原到桌面并置前，交互式挑战与扫码登录前用 |
| `browser_navigate` ★ | `url`* `snapshot` `capture` `wait_idle` `tab_id` `engine` `headers` `impersonate` `state_path` `use_state` | 返回 `url`/`title`/`tab_id`/`refs`/`snapshot`/`captured`；`engine` 可单次覆盖 `patchright/cdp/chrome/protocol/hybrid` |
| `browser_navigate_back` ★ | `tab_id` | 后退 + 新快照 |
| `browser_refresh` | `snapshot` `tab_id` | 刷新 |
| `browser_snapshot` ★ | `tab_id` `max_nodes` `include_hidden` | 重取 ref 表 |
| `browser_find` ★ | `text` / `regex` `flags` | 在快照文本里定位，返回 `matched`/`refs`/`matches`/`lines`/`total_refs`；`refs` 是可直接传给 `browser_click`/`browser_type` 的编号列表，`matches` 每项为 `{ref, line}` |
| `browser_html` | `selector` `as_text` | HTML / innerText，超 `body_limit` 落 evidence |
| `browser_page_text` | `tab_id` | 整页正文 |
| `browser_wait_for` ★ | `kind` `text`/`value` `time`/`timeout` | `load`/`url`/`title`/`ele`/`hidden`/`sleep` |

## 交互

| 工具 | 关键参数 | 说明 |
| --- | --- | --- |
| `browser_click` ★ | `ref`* `element_is_tricky`(JS 点击) `double_click` `button` `snapshot_after` | 返回 `navigated` 与 `alert` |
| `browser_click_at` | `x`* `y`* `button` `double_click` | 按视口坐标点击，配合 `browser_live_view` 的画面用：帧上的像素坐标就是这里的 x/y |
| `browser_type` ★ | `ref`* `text` `clear` `submit` `slowly` `snapshot_after` | `submit` 三级兜底，回 `submitted_via` |
| `browser_fill_form` ★ | `fields`* | `[{ref,value,submit}]` 批量填 |
| `browser_select_option` ★ | `ref`* `values`* `by` | `value`/`text`/`label`/`index`；失败会回可选值列表 |
| `browser_press_key` ★ | `key`* `ref` | 名称或单字符，`ESC`→`ESCAPE` 等别名自动补 |
| `browser_hover` ★ | `ref`* `snapshot_after` | 触发悬浮层 |
| `browser_check` | `ref`* `checked` | 勾/取消并**回读** `confirm` |
| `browser_file_upload` ★ | `paths`* `ref`* | 把本地文件设置到 ref 指向的 `input[type=file]` |
| `browser_drop` ★ | `target`* `paths` `text`/`data` | 向元素拖放本机文件或文本 |
| `browser_drag` ★ | `source` `target`* | 元素→元素拖拽 |
| `browser_take_screenshot` | `filename` `ref` `full_page` `base64` | 截图落盘（默认 .png），回路径与字节数 |
| `browser_evaluate` ★ | `function`* `args` `as_expr` | 序列化返回值，超限落 evidence |
| `browser_run_code_unsafe` ★ | `code`* | 同 evaluate，名字沿用旧工具 |
| `browser_handle_dialog` ★ | `action`* `prompt_text` `timeout` | accept/dismiss |
| `browser_resize` ★ | `width`* `height`* | 改窗口尺寸 |
| `browser_emulate_media` ★ | `media`* `features` `color_scheme` `reduced_motion` | `features` 吃 `{name,value}` 或 `"name:value"` 字符串 |
| `browser_tabs` ★ | `action`* `tab_id` `index` `url` `activate` | `list`/`new`/`select`/`close`；`new` 默认后台建页，`activate=true` 才切前台 |

## 实时画面

| 工具 | 关键参数 | 说明 |
| --- | --- | --- |
| `browser_live_view` | `action` `quality` `max_width` `tab_id` | `start` 返回 `http://127.0.0.1:<port>/live.mjpg?token=<随机>`（可直接塞进 `<img src>`），`/frame.jpg` 取单帧，`/state` 看帧数；三个地址都要带返回的 token，否则 403。帧走 CDP screencast + 本地 HTTP，控制面走 MCP 工具，浏览器上始终只有一个 CDP 客户端。patchright / cdp 可用 |

## 留痕与会话

| 工具 | 关键参数 | 说明 |
| --- | --- | --- |
| `browser_network_requests` ★ | `limit` `host` `filter`/`keyword` `status` `static` `types` `filename` | 紧凑清单（序号/状态/方法/类型/URL，不含头与体，省 token）；要原文用 `browser_network_request index=N` |
| `browser_network_request` ★ | `index`* `filename` `reveal` | 单条全量：请求头/POST/响应头/体；**默认脱敏**，`reveal=true` 才给原文；超限落 evidence 并回路径 |
| `browser_capture_start` | `targets` `resource_type` `method` `clear` | 重设抓包条件 |
| `browser_capture_clear` | — | 清当前标签页缓存 |
| `browser_console_messages` ★ | `level` `limit` `all` `clear` `filename` | 前端报错、泄露的调试信息。patchright / chrome 支持；cdp 刻意不发 `Runtime.enable`，不支持 |
| `browser_cookies` | `reveal` `action` `cookies` | 读/写 cookie：默认脱敏列表，`reveal=true` 给原文；`action=set` 把 jar 灌进当前实例，用于多实例移植登录态 |
| `browser_set_headers` | `headers`* | 附加自定义头（WAF/越权测试） |
| `browser_add_init_js` | `script` / `remove` | **document-start 注入**：stub bootstrap、装 fetch/XHR hook、中和路由守卫 |
| `browser_storage_export` | `name` | 导出 cookies+local/sessionStorage 到 `*.storage_state.json`，回文件路径 |
| `browser_storage_apply` | `path` / `name` | 按路径或 name 选文件，先导航同源再灌 cookies/storage |

## 协议引擎

| 工具 | 关键参数 | 说明 |
| --- | --- | --- |
| `browser_http_request` | `url`* `method` `headers` `params` `data` `json` `cookies` `state_path` `use_state` `impersonate` `timeout` `follow_redirects` `as_curl_only` `reveal` | curl_cffi，指纹自动降级；回 `status`/`headers`/`body`/`redirects`/`curl`。**默认脱敏**（带敏感头时落 evidence，同样脱敏），`reveal=true` 才给原文 |
| `browser_http_batch` | `requests`* `concurrency` `body_limit` `stop_on_error` | 批量复放：每条 spec 接受 `browser_http_request` 的参数名（含 `json` / `follow_redirects`）；并发不设上限（缺省=按请求条数开满，显式给多少就多少，每路复用连接），实测 16 条从 8.6s 降到 1.1s；`stop_on_error` 时退回串行 |

`*` = 必填。所有布尔参数都能吃 `"true"/"1"/"yes"/"on"`；数组能吃 JSON 字符串或逗号分隔；对象能吃 JSON 字符串、`"K: V"` 多行、或 `[{name,value}]`。

## 能力矩阵

| 能力 | patchright | cdp | chrome | protocol |
| --- | :-: | :-: | :-: | :-: |
| browser（DOM/页面操作） | ✓ | ✓ | ✓ | |
| network（抓包） | ✓ | ✓ | ✓ | |
| console | ✓ | ✗（刻意不发 Runtime.enable） | ✓ | |
| live_view | ✓ | ✓ | ✗（用截图轮询） | |
| upload / drag / drop | ✓ | ✓ | ✓ | |
| dialog / resize / emulate_media | ✓ | ✓ | ✓ | |
| storage / cookies / screenshot / tabs | ✓ | ✓ | ✓ | |
| challenge / turnstile | ✓ | ✓ | ✓ | |
| evaluate / headers / init_js | ✓ | ✓ | ✓ | |
| http（协议复放） | | | | ✓ |

> `browser_http_request` / `browser_http_batch` 由进程内的 `protocol` 模块提供，不依赖当前浏览器引擎；能力闸门对任意浏览器引擎都放行（`http` 能力只用于说明 protocol 引擎本身）。protocol 引擎只支持 HTTP 复放，其他浏览器工具会回 `capability` 错误。
