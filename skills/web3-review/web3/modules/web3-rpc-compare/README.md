# web3-rpc-compare

零依赖 Node.js 24.x / 26.xstdio MCP 服务，离线比较调用者已观察到的 EVM JSON-RPC 数据。不访问网络、不采集数据、不验证 RPC 签名、默克尔证明或共识；**一致不代表链、节点或数据真实可信**。将每份 RPC 结果及其查询上下文整理成以下结构，不直接接受完整 JSON-RPC 响应包。程序不会核实调用者提供的上下文是否真实匹配响应。

启动：

```sh
node server.js
# 测试
node --test
```

在支持 stdio MCP 的客户端中，将 command 设为 Node 可执行文件，args 设为本目录的 server.js 绝对路径。每行一个 UTF-8 JSON-RPC 消息；stdout 仅协议消息，不输出日志，stderr 也不记录输入。支持 initialize、ping、tools/list、tools/call 和通知。仅支持 MCP 版本 2024-11-05、2025-03-26、2025-06-18；其他版本协商返回 2025-06-18。工具名 `compare_observations`，参数示意：

```json
{"left":{"chainId":"0x1","block":{"number":"0x10","hash":"0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},"code":{"address":"0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","blockHash":"0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","value":"0x6000"},"storage":{"address":"0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","blockHash":"0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","slot":"0x0000000000000000000000000000000000000000000000000000000000000000","value":"0x0000000000000000000000000000000000000000000000000000000000000000"}},"right":{}}
```

所有字段可省略或为 null（表示未知），但 left/right 必须为对象。严格拒绝未列字段和格式无效值：数量为规范 JSON-RPC quantity（`0x0` 或无前导零十六进制，至多 256 位）；哈希、槽和存储值必须 32 字节；地址必须 20 字节；代码为偶数位字节串，可为 `0x`，至多 65536 字节。前缀须为小写 `0x`，十六进制数字大小写等价。代码与存储的 blockHash 和 address 是查询上下文，不从其他字段推断；storage.slot 是调用者补齐的 32 字节槽上下文。

结果含 `fields` 与汇总 `status`，取值 `consistent`、`conflict`、`unknown`。chainId 两侧都存在才比较；块高需要链 ID 一致；块哈希还需要块高一致。代码/存储值只有两侧链 ID、地址、blockHash（存储还包括 slot）均已知且相同时才比较，其他情形为 unknown；上下文不符不表示数据值冲突。任一字段 conflict 则汇总 conflict；否则任何 unknown 则汇总 unknown；全部一致才为 consistent。字段缺失不视为空数据或零。

输入单行最大 262144 字节，超限或 EOF 前未结束的行将退出且不回显内容。顺序处理并在 stdout 背压时等待 drain，不建立无限请求队列。JSON 解析错误回复固定消息，参数错误仅返回固定错误；不会回显观测数据。一个调用的输出只有小型状态集合。客户端应自行避免向进程发送机密或无限数据，并正确消费 stdout。此实现不建立额外的操作系统沙箱，离线性来自代码无网络操作而非系统级网络隔离。
