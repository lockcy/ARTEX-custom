# ref 与定位符

## ref 从哪来

每次 `browser_navigate` / `browser_snapshot` / 带 `snapshot_after` 的动作都会重建 ref 表。
默认引擎 `patchright` 与零依赖 `cdp` 的快照格式：

```
[r0] <a> Sign in
[r1] <input type=email> email
[r2] <input type=password> password
[r3] <button> Sign in
[r4] <a> Forgot password
```

`[rN]` 就是 ref。后续动作直接用它：

```json
{"name": "browser_type", "arguments": {"ref": "r1", "text": "admin@x.test"}}
{"name": "browser_click", "arguments": {"ref": "r3"}}
```

`chrome`（DrissionPage）引擎的快照是 `[1] role "…"` 这种 1 起序号格式；为了兼容旧提示词，
`patchright` / `cdp` 也接受数字写法并映射到 `r{N-1}`：

| 写法 | patchright / cdp | chrome |
| --- | --- | --- |
| `r0` | `[data-artex-ref="r0"]` | 按选择器解析 |
| `1` / `e1` / `ref.1` / `[1]` | `[data-artex-ref="r0"]` | `@ref=1` |
| `css:#submit` | `#submit` | `css:#submit` |
| `id:submit` | `#submit` | `id:submit` |
| `tag:input` | `input` | `tag:input` |
| `xpath://button` / `//button` | XPath 求值 | `xpath:…` |
| `text:Sign in` / `contain_text:Sign` | 文本匹配 | `text:…` |
| 裸 `#id` / `.cls` / `[name=q]` | CSS | CSS |

选择器命中多个时默认取**第一个**；要第 n 个用 `css:…:nth-of-type(n)` 或先 `browser_find` 缩小范围。

## 快照里每行有什么

默认引擎（patchright / cdp）每行是 `[rN] <tag[ type=…]> 名称`：

| 位置 | 内容 | 用途 |
| --- | --- | --- |
| `[rN]` | ref | 唯一入参 |
| `<tag>` | 标签名 | 判断能做什么动作 |
| `type=…` | input 类型 | 区分 password/hidden/file |
| 名称 | `innerText` / `value` / `aria-label` / `placeholder` 前 60 字 | 找字段与按钮 |

`chrome` 引擎的行更详细（role、可访问名、`href`、`form:…`、`#id`、`(disabled)` 等），
但 ref 契约相同：**动作只认快照里给出的 ref**。

密码框的 value **不回显**；隐藏元素默认不进快照（`include_hidden: true` 才收）。

## ref 会失效

以下情况 ref 表被重建，旧 ref 全部作废：

- 任何导航（含 `browser_navigate_back`、点了跳走的链接）
- SPA 重渲染、DOM 被替换
- 换标签页（ref 表按 `tab_id` 分桶）

报 `找不到 ref=…（先 browser_snapshot 取 ref）` 时正确做法是重新 `browser_snapshot`，**不要**反复试同一个 ref。

## 定位失败排查顺序

1. `browser_snapshot {include_hidden: true}` —— 元素可能本身是隐藏的
2. `browser_find {text: "…"}` / `{regex: "…"}` —— 返回 `matched` / `refs` / `matches` / `lines` / `total_refs`；`refs` 是可直接传给 `browser_click` / `browser_type` 的编号列表（例如 `["r0","r3"]`），`matches` 每项是 `{ref, line}`，`lines` 保留原始快照行
3. `browser_evaluate` 直接查 DOM：
   ```json
   {"name":"browser_evaluate","arguments":{"function":"return [...document.querySelectorAll('button')].map(b=>[b.id,b.className,b.innerText.trim().slice(0,30),!!b.disabled]);"}}
   ```
4. 元素在 iframe / shadow DOM 里 —— 用 `browser_evaluate` 走 JS 或换 `chrome` 引擎的 frame 语义
5. 被遮挡点不动 —— `browser_click {"ref":"r0","element_is_tricky":true}` 走 JS 点击
6. 只截某个元素 —— `browser_take_screenshot {"ref":"r0"}`；上传文件 —— `browser_file_upload {"paths":[…],"ref":"r0"}`（ref 指向 `input[type=file]`）
