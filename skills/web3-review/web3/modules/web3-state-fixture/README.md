# web3-state-fixture

零依赖、离线 Node.js stdio MCP 服务，将调用者显式提交的状态整理为 JSON 数据。不会联网、读取链、执行或生成可执行代码；区块标识、来源和状态均由调用者提供，未经链上验证。运行要求 Node.js 24.x 或 26.x。

运行：`node server.js`；测试：`node --test test.js`。stdio 每行一个 UTF-8 JSON-RPC 消息，stdout 仅输出协议消息。客户端可配置 command 为 Node 可执行文件，args 为本目录 server.js 的绝对路径。支持 initialize、notifications/initialized、ping、tools/list、tools/call；工具名为 `create_state_fixture`。

调用工具的 arguments 示例：

```json
{
  "chainId": "1",
  "blockNumber": "20",
  "blockHash": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "source": {"summary": "调用者提供的离线记录"},
  "accounts": [{
    "address": "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "code": "0x6000",
    "balance": "0",
    "nonce": "1",
    "storage": [{"slot":"0x0000000000000000000000000000000000000000000000000000000000000000","value":"0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"}]
  }]
}
```

所有字段必填，未知字段拒绝。空代码写 `0x`，空存储写 `[]`；这表示调用者明确提交为空，并不证明账户不存在或存储完整。chainId、blockNumber、balance 为无前导零十进制 uint256 字符串，nonce 为无前导零十进制 uint64 字符串。地址为 20 字节，blockHash、storage slot/value 均为 32 字节；code 是偶数长度字节十六进制。均使用小写前缀 `0x`；内容可大小写混合，输出转小写。重复地址或同账户重复 slot 拒绝。

每个请求最多 1 MiB，1–64 个账户，每账户最多 24,576 字节 code、256 个 slot，整个 fixture 最多 131,072 字节 code、2,048 个 slot；来源摘要为 1–512 个非空白字符，不含 ASCII 控制字符。超限请求会丢弃到换行后继续接收。无限生命周期的调用速率和输出消费由宿主负责。 输入采用固定大小分帧缓冲，stdout 背压时停止处理后续输入并等待 drain。

来源摘要拒绝常见 Bearer 凭据、URL 用户信息和常见 token/API key 查询参数；这种模式匹配不能检测所有秘密，调用者必须先自行移除所有凭据。

结果的 `structuredContent` 和文本内容都包含 fixture。账户按地址、storage 按 slot 排序；`canonicalPayloadSha256` 是对规范化后仅含 chainId、blockNumber、blockHash、source、accounts 的对象，以该字段顺序、无空格 JSON.stringify 和 UTF-8 编码计算的 SHA-256。摘要仅用于检测该规范化数据的变化，不证明来源、完整性或真实性。

将结果保存为 JSON 后，由用户自己的 Foundry 测试读取并解析：每个账户的 address/code 对应 `vm.etch(address, bytes)`，每个 storage 的 slot/value 对应 `vm.store(address, bytes32, bytes32)`；balance 和 nonce 是十进制字符串，需解析后分别用于 `vm.deal` 和 `vm.setNonce`。此服务仅返回数据，不自动应用状态。链和区块标识只是固定标签，不会自动设置 Foundry 的执行环境；未列出或未显式提交的账户及 slot 不能推断为零。
