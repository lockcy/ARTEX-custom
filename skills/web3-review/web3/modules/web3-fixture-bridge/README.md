# web3-fixture-bridge

Node.js 24.x / 26.x、零依赖、离线 stdio MCP；启动：`node server.js`，测试：`node --test test.js`。逐行 UTF-8 JSON-RPC，stdout 仅协议，单行最大 1 MiB。支持协议 2024-11-05、2025-03-26、2025-06-18。`fixture_to_forge_test` 的 arguments 是完整的 `web3-state-fixture/v1` 产物（不是原始创建参数），包括 format、trust、chainId、blockNumber、blockHash、source、accounts、canonicalPayloadSha256；用 tools/list 发现 schema。返回 structuredContent 和 text 均是可直接作为已存在 `web3-foundry` 的 `forge_test` 参数的对象：仅含 sources、tests。

逐层拒绝缺项、额外项、非法 hex、重复账户或 slot、非规范排序和大小写、错误的十进制表示及整数范围。先按来源组件相同规则规范化，按固定字段顺序 JSON.stringify UTF-8 后 SHA-256 对比，不包括 format、trust 和摘要本身。摘要不是签名，攻击者可以重算；不证明数据真实性或完整性。输入上限为 1–64 个账户、每账户 256 slots、总计 2048 slots、单代码 24576 字节、代码总量 131072 字节。最终 Solidity 单文件超过 131072 UTF-8 字节直接拒绝；生成两个文件且总大小也受该上限约束，符合 Foundry 服务限制，但不能保证编译或执行成功。任何输入文本都不会作为 Solidity 代码拼接；仅受验证的十六进制字节和十进制数字进入固定模板。已提交的 EVM 字节码本身不受信任，生成测试只检查代码字节而不调用它。

**synthetic snapshot partial，不是真实 fork**：生成 setUp 通过 cheatcode 设置 chain ID 和区块高度，并注入 code、balance、nonce、明确列出的 storage；测试只读取并核对这些字段。blockHash 是输入标签，既未应用也未验证，保持 unknown；来源也未核实。未列出的账户、存储、其他区块环境、历史、状态根等均未知，不能推断为零或完整。测试 VM 的既有状态、预编译及特殊地址仍可能影响结果，目标等于测试合约地址或 cheatcode 地址时测试主动拒绝。某些 Foundry 版本或预存账户状态可能使 setNonce 等操作失败；结果需人工检查。服务不连接网络、不执行 forge 或生成的代码，不声明链真实性；交给 forge_test 运行属于用户的后续操作，须使用其要求的隔离环境。

生成文件通过大小检查不等于可被 Solidity 编译或测试：大规模数据可能遭遇编译器或 EVM 合约大小、gas 和运行限制。本目录测试验证输出内容、边界、篡改和真实 stdio 握手；不声称已执行 Foundry。
