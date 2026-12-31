# 离线借贷经济情景 MCP

Node.js 24.x / 26.x，零第三方依赖；不访问网络，不连接钱包或链，不执行交易。仅计算调用方假设，不含真实价格、滑点、利息、费用、清算奖励、市场深度、预言机延迟或链上规则验证，不能作为实际清算价格或投资建议。

在本目录运行 `node server.js`；测试运行 `node --test`。MCP 客户端命令为 `node`，参数为本目录 server.js 的绝对路径。stdio 每行一个 UTF-8 JSON-RPC 消息，stdout 仅输出协议响应；支持 initialize、ping、tools/list、tools/call 和通知，以及协议版本 2024-11-05 和 2025-03-26。

`simulate` 参数示例：

```json
{"assets":[{"symbol":"ETH","collateral":"2","debt":"0","price":"100","liquidationThreshold":"0.8"},{"symbol":"USD","collateral":"0","debt":"100","price":"1","liquidationThreshold":"0"}],"path":[{"label":"下跌","prices":{"ETH":"50","USD":"1"}}]}
```

抵押和债务为各自资产单位；所有价格为同一报价单位。liquidationThreshold 是 0 到 1 的比例，不是百分数。每个 path 步骤必须完整给出所有资产的绝对价格；步骤仅表示离散情景，持仓和债务保持不变，不模拟连续路径或清算后的状态。symbol 唯一，限 1–32 个 ASCII 字母、数字、点、下划线或连字符；标签长度 1–80。

抵押价值 = Σ抵押数量×价格；债务价值 = Σ债务数量×价格；调整后抵押价值 = Σ抵押数量×价格×清算阈值；净值 = 抵押价值−债务价值；健康率 = 调整后抵押价值÷债务价值。债务价值为零时健康率为 null 且 liquidatable 为 false；否则仅健康率严格小于 1 为 true，等于 1 不清算。判断基于精确值，不使用显示值。

liquidationThresholds 对每个资产求解基准情景下调整后抵押价值等于债务价值的价格，其他价格固定；同一资产可以同时为抵押与债务。liquidationSide 表示危险侧位于边界 below 或 above；none 表示其价格不影响边界。status 为 boundary、boundary_no_dangerous_nonnegative_side、no_nonnegative_boundary、no_boundary、all_prices_at_boundary；零价格等式但非负价格范围内没有低价危险侧时，返回 boundary_no_dangerous_nonnegative_side 和 price=0，其他非 boundary 状态 price 为 null。该方程可能在零债务时成立，此时仍按零债务规则判定，不代表真实清算。

数值输入必须是非负十进制定点字符串，整数和小数各最多 18 位；不接受负数、指数、前导零或 JSON 数字。计算使用精确有理数；最终输出固定 8 位小数，四舍五入且正负半数均远离零，零不带负号。边界显示值经过舍入，不能代替精确判断。

每个模拟结果都包含 modelAssumptions 文本，说明离线假设与不确定性。限制：1–32 个资产、0–128 个路径步骤，每条输入行最多 262144 字节及 1024 个非空输入分片（依赖底层流的分块方式）；超限行丢弃并返回错误，下一行仍可处理。输出发生背压时暂停处理输入，待 drain 后继续。未知字段、缺失字段、重复资产及不完整价格集均拒绝。
