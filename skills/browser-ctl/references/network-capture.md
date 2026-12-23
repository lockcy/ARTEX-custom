# 留痕与证据落盘

## 抓包是怎么跑起来的

三个浏览器引擎都按**标签页分桶**维护缓存：

```
patchright：context 的 request / response / requestfailed 事件 → 按 request.frame.page 分桶
cdp：       Network.requestWillBeSent / responseReceived / loadingFailed → 按 sessionId 反查标签页分桶
chrome：    DrissionPage tab.listen，在工具调用时 drain() 抽干 → 按 tab_id 分桶
                                                     ↓
                                   bucket[tab_id] = {rows, order, meta, filters}
                                                     ↓
                    browser_network_requests（清单） / browser_network_request（全量）
```

含义：

- 留痕**按标签页**分桶，换 tab 不会串，也不会自动带过来
- patchright / cdp 是事件驱动，请求到达即入桶；chrome 的 DrissionPage `tab.listen` 只在 `wait()` 时吐包、没有历史查询接口，所以只有在下一次工具调用「抽干」时才把包收进缓存，刚点完立刻查清单可能少最后几条
- 抓包条件由 `config.capture_types` 过滤，默认含 `document/xhr/fetch/websocket`（**必须留 document**，否则刚导航完查清单是空的）；想收 script/image 或改 URL 目标用 `browser_capture_start`

## 清单

```json
{"name": "browser_network_requests", "arguments": {"keyword": "/api/", "status": 200}}
```

返回紧凑表格（**故意不含请求头与响应体**，省 token）：

```
# 留痕 6 条（详情用 browser_network_request index=N）
序号  状态  方法   类型        URL
  1  200  GET    Document   file:///C:/…/probe.html
  2  200  GET    Fetch      http://127.0.0.1:61379/json/version
```

过滤参数：`host` / `keyword`（或 `filter`）/ `status` / `types` / `limit`。

## 单条全量

```json
{"name": "browser_network_request", "arguments": {"index": 2}}
```

给 `method` `url` `status` `type` `req_headers` `resp_headers` `post_preview` `post_len` `body_preview` `body_len` `failed` `fail_info`。默认脱敏；显式 `reveal=true` 才给原文头。

脱敏规则（`engines/common.SENSITIVE_HEADERS`）：`Authorization` / `Cookie` / `Set-Cookie` / `Proxy-Authorization` / `X-API-Key` / `api-key` / `token` / `X-Auth-Token` / OpenAI·Anthropic·Google key 等，只留前后 4 字符 + `（已脱敏，原文见留痕文件）`。

## 超限落盘

`body_len` 或 `post_len` 超过 `body_limit`（默认 20000）时，**整条 row**（含未脱敏原值）写进 `evidence/`，返回值给预览 + 路径：

```
"evidence_file": "…\\evidence\\20261130-151044_http_target_a1b2c3.json"
```

正确姿势：把**文件路径**记进 fact / finding 的 evidence，不要把整段响应抄进上下文，更不要抄密钥。

同样落盘的还有：`browser_html`、`browser_page_text`、`browser_evaluate`（JS 返回体过大时）。

## 主动控制

| 想做的事 | 调用 |
| --- | --- |
| 只盯某个接口域 | `browser_capture_start {"targets": "api.target.test"}` |
| 只看 POST | `browser_capture_start {"method": "POST"}` |
| 补收静态资源 | `browser_capture_start {"resource_type": "script"}` |
| 换阶段前清场 | `browser_capture_clear` |
| 看当前攒了多少 | `browser_status` 的 `captured` |

## 与 ARTEX 自身留痕体系的关系

ARTEX 的 `intercept_pending` / `traffic_evidence_snapshots` 走的是它内置 MITM 捕获代理，**与本技能独立**。要把浏览器流量也灌进那条链，就把代理地址写进本技能的 `config.json`：

```json
{"proxy": "http://127.0.0.1:7897"}
```

配置项 `proxy` 同时作用于浏览器引擎与协议引擎，浏览器流量与协议流量共用同一出口。
