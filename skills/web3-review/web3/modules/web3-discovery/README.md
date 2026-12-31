# web3-discovery

Node.js 24.x / 26.x，零运行时依赖的 MCP stdio 服务。运行 `node server.js`（工作目录为本目录），或在 MCP 客户端配置命令 `node`、参数为本目录的 `server.js` 绝对路径。运行测试：`node --test`（或 `npm test`）。

唯一工具 `discover` 接受 `{"url":"https://example.com/"}`，按响应 MIME 类型静态扫描 HTML 或 JavaScript，返回来源、状态、MIME、类型、响应字节数以及 EVM 地址、chainId、绝对 HTTP(S) URL 和 HTML 相对 script src 候选。相对 script src 解析为绝对 URL；候选未经验证，可能包含误报，不会访问，也不会执行 JS。候选最多 200 条，`truncated` 表示候选数量、单条 URL 长度或 script 标签长度达到限制，可能省略内容。所有输出 URL 均移除查询和片段，拒绝用户信息；请求本身仍使用原查询。

仅允许一个 HTTPS GET、端口 443、禁止凭据、禁止重定向。每次请求重新解析并校验全部 DNS 结果，然后将连接绑定到一个已核验的公网 IP；保留原主机名进行 TLS 证书验证和 SNI，不使用代理或连接池。拒绝私网、环回、链路本地、映射地址和其他特殊用途范围。总超时 10 秒，响应体不超过 1 MiB，仅接受未压缩 text/html 和常见 JavaScript/ECMAScript MIME 类型。服务同时只允许一个发现请求，拒绝 JSON-RPC 批处理。

提取器是保守的文本扫描，不是完整 HTML 或 JavaScript 解析器；HTML 脚本正文、样式、注释和模板仍会被排除，动态内容、实体编码和非 UTF-8 页面可能无法提取。远端内容和提取结果均不可信；仅向可信 MCP 客户端开放本地 stdio。
