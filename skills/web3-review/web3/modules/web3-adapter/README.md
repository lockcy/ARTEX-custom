# Offline Web3 MCP adapter

零第三方依赖，Node.js 24.x / 26.x。仓库的 npm start 运行 stdio.js（逐行 JSON-RPC，协议 2024-11-05），供 offline 注册实例使用。可显式运行 node server.js 启动保留的 HTTP 实现，默认监听 http://127.0.0.1:3000/mcp；HTTP 可设置 PORT（0 表示随机端口）。运行 npm test 执行本地测试。启动是显式操作；测试仅使用临时回环监听并关闭。

Streamable HTTP：POST JSON-RPC，Accept 同时包含 application/json 和 text/event-stream；initialize 返回 Mcp-Session-Id，之后携带该头与协商的 MCP-Protocol-Version，发送 notifications/initialized，然后调用 tools/list 或 tools/call。DELETE 终止会话；GET 返回 405，不提供服务端事件流。版本支持 2025-03-26、2025-06-18、2025-11-25，未知版本协商最新版本。

工具 extract_candidates 只接收 { "text": "..." }，不接受扫描目标、文件或 URL 参数，不发出网络请求、不执行输入。结果列出 URL、EVM 地址、chainId 的候选、UTF-16 偏移及候选属性；保留重复出现的位置，不验证地址校验和、链是否存在或 URL 是否可达。正则启发式不是 HTML/JS 解析器，可能有误报、漏报，不处理转义、动态拼接和相对 URL。URL 仅识别 HTTP(S)/WS(S)。每类最多 1000 条，超出时 truncated 为 true；输入至多 500000 UTF-16 单元，HTTP 请求体至多 1 MiB。

服务仅绑定 IPv4 回环，拒绝任何带 Origin 的请求和非回环 Host，故浏览器跨源客户端不可直接使用；无用户身份认证，本机其他进程可访问。会话存于内存，进程退出即丢失，上限 1024，客户端应 DELETE 释放。无 SSE 重连/恢复、事件推送或批量请求支持，适合本地只读调用，不宣称完整实现 MCP 的所有可选功能。
