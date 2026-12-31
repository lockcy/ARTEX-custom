# 离线 EIP-1967 MCP 工具

Node.js 24.x / 26.x，无依赖。只处理调用者提供的数据，不联网、不执行命令或自动查询。运行 `npm start`；测试运行 `npm test`。MCP 使用 stdio 的逐行 JSON-RPC 消息，stdout 仅输出协议消息。

工具名为 `inspect_eip1967`，接受：

```json
{
  "chainId": "1",
  "contractAddress": "0x1111111111111111111111111111111111111111",
  "block": { "number": "123456" },
  "code": "0x6000",
  "storage": {
    "implementation": "0x0000000000000000000000002222222222222222222222222222222222222222",
    "admin": "0x0000000000000000000000000000000000000000000000000000000000000000",
    "beacon": null
  }
}
```

`block` 必须恰有 `number` 或 `hash`：number 与 chainId 为非负十进制字符串或规范 0x 数量，hash 为 32 字节十六进制字符串。不接受 latest 等动态标签。地址严格为 20 字节，槽值严格为 32 字节，code 是偶数位十六进制字节（允许空 code `0x`）。全部字节要求 0x 前缀。三个 storage 字段必须存在；不可用时明确传 null。数值使用字符串避免 JSON 数字精度损失；十进制最多 78 位，十六进制最多 64 位，且不得超过 uint256。code 最多 128 KiB。每条输入行（不含换行符）最多 1 MiB，超限返回错误并丢弃该行余下字节后继续处理。服务等待 stdout 背压解除后继续读取。

响应的 evidence 包含输入的链、地址、区块、code 字节数及 SHA-256 摘要，以及每个槽位常量、原始值、状态及解码地址。槽位零值对应 `empty` 和 null 地址；输入 null 或高 12 字节非零为 `unknown` 和 null 地址；其余仅取最后 20 字节，标记 `candidate`。SHA-256 是本工具的证据摘要，不是 Ethereum 的 Keccak code hash。输出地址为小写，不提供校验和。

槽位常量：

- implementation: `0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc`
- admin: `0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103`
- beacon: `0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50`

所有证据均由调用者提供，工具无法验证真实性、是否来自同一区块或链、合约是否为代理、候选地址是否存在代码或确为实现。Beacon 只解码槽位，不查询其 implementation。输出不推断风险。
