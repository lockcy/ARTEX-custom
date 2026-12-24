# 会话复用（storage_state）

思路直接来自 grokRegister-cpa：**浏览器只用来拿凭据，批量动作走协议**。
它那边的等价物是 `sso_to_auth_json.py`（把登录态转成 CPA 可吃的 auth 文件），
我们这边是 `session_store.py`（把浏览器会话转成 curl_cffi 可复用的 storage_state）。

## 导出

```json
{"name": "browser_storage_export", "arguments": {"name": "target"}}
```

写到 `storage_state/<时间戳>_<name 或引擎名>_<主机名>_<hash>.storage_state.json`（文件名以 `.storage_state.json` 结尾），内容：

```json
{
  "schema": "artex-browser-storage-state/1",
  "exported_at": "2026-11-30T15:12:04+0800",
  "url": "https://target.test/app",
  "origin": "target.test",
  "user_agent": "Mozilla/5.0 … Chrome/158.0.0.0 …",
  "cookies": [{"name":"session","value":"…","domain":".target.test","path":"/","httpOnly":true,"secure":true,"sameSite":"Lax"}],
  "localStorage": [["token","eyJ…"], ["theme","dark"]],
  "sessionStorage": [],
  "storage_error": ""
}
```

`localStorage` / `sessionStorage` 统一是 `[[key, value], …]` 数组；`storage_error` 非空说明该源读 storage 被拦（跨域 / SecurityError），不是没导出成功。

## 复用到协议引擎

```json
{"name": "browser_http_request", "arguments": {
  "method": "GET", "url": "https://target.test/api/admin/users"}}
```

`use_state` 默认 true → 自动按主机名挑**最近一次**导出灌进 cookie。要指定文件用 `state_path`。
返回值里的 `state_cookies` 告诉你灌了几条，`impersonate` 是最终生效的指纹（试过更高的会记在 `downgraded_from`）。

批量矩阵一次跑完：

```json
{"name": "browser_http_batch", "arguments": {"requests": [
  {"method":"GET","url":"https://target.test/api/admin/users"},
  {"method":"GET","url":"https://target.test/api/admin/users","headers":{"X-Role":"admin"}},
  {"method":"GET","url":"https://target.test/api/v1/users","state_path":""}
]}}
```

每条附等价 curl 命令（Linux `curl` / Windows `curl.exe`），可直接贴给 shell 复放。

## 灌回浏览器

```json
{"name": "browser_storage_apply", "arguments": {"name": "target"}}
```

顺序很关键：**先导航到导出时的 URL（同源才写得进 localStorage），再灌 cookies，再写 storage**。
返回：

```json
{"cookies": 4, "localStorage": 2, "sessionStorage": 0,
 "notes": ["sessionStorage 一条都没写进去（多半是跨域，先导航到该源）"],
 "source": "…\\target_20261130-151204.storage_state.json"}
```

看到 `notes` 里有「一条都没写进去」就是跨域，先 `browser_navigate` 到那个源再 apply。

## 命令行走同样的路

`browser_navigate` 在 `engine=protocol|hybrid` 时也会自动带 storage_state，
所以「浏览器登录一次 → 后面全部协议跑」不需要额外调用。

## 安全

- `storage_state/` 与 `evidence/` 都在 `.gitignore` 里，**等同凭据**，别提交、别同步出机器
- `browser_close` 只删 Chrome 临时 profile，**不会**删已导出的 storage_state —— 用完手工清或在脚本里删
- 回传给 LLM 的 cookie 值走 `browser_cookies` 时是缩略的；完整原值只在落盘文件里
