---
name: hidden-surface
description: 前端隐藏但后端裸露的接口猎取：从 JS bundle / sourcemap / 路由表里还原未暴露端点，再用「前端可见性 × 后端鉴权」四象限矩阵逐条验证，直到拿到只有管理员能看到的数据。适用于有明显前台/后台分层、或 JS 里出现 role 字段与 /admin 前缀的目标。
---

# 隐藏面猎取（前端藏起来 ≠ 后端拦住了）

「管理接口在前端菜单里看不到」是**产品设计**，不是安全控制。真实系统里最常见的高危来源就是：前端按角色隐藏了入口，后端却忘了加鉴权。这类点单看只是「疑似」，一旦串上身份线索就是 critical。

## 激活条件（黑盒信号 → 立即加载，不等阶段推进）

- 看到 `/graphql` 或 introspection 可用 → 立即按本技能枚举 GraphQL 操作与字段。
- 看到 `*.js.map` / `sourceMappingURL` → 立即提取 source map 还原路由与字段。
- 看到 `/swagger` / `/openapi.json` / `/v3/api-docs` → 立即拉取 API 描述并枚举端点。
- `robots.txt` 与 `sitemap.xml` 出现差集 / `.git` / `.env` 路径可访问 → 立即做隐藏面四象限验证。
- bundle 路由表与 sitemap 出现差集 / 公开 bundle 出现未上线路由（`/admin`、`/internal`、调试开关）→ 立即做四象限验证。

## 三段判据

- **触发条件（怎么打才会出现）**：目标有 SPA/管理台、JS bundle 里出现过权限相关字段（`role`、`isAdmin`、`permissions`）、或存在 `/admin`、`/internal` 前缀的字符串。
- **验证强度（打到什么程度算过）**：用**普通用户或匿名**身份请求该端点，拿到的是**管理侧数据**（用户列表、工单、配置、审计日志），而不是 403/404 或前端 fallback 的 HTML。
- **武器化（怎么复现）**：一条可重放的请求 + 响应里能指认的管理数据字段 + 影响描述（能读到什么、能改什么）；证据按 `[C级]`（可复现请求/响应）或 `[W级]`（仅观测推断）标记，只有 W 级标「待复现」。

## 1. 把端点面拉出来（先不测，只收集）

仓库内发现类信号统一由本技能承接：GraphQL / source map / Swagger / robots 差集 / `.git` / `.env` 先按本技能收集端点，再按四象限验证；`api-recon` 是 ARTEX 自带 API 枚举技能，可并行加载。

按可靠度排序：

1. **已抓流量**：`traffic_search {host, url_contains:"/api/"}`，看正常用户实际打了哪些接口。
2. **JS bundle**：`browser_navigate` 打开站点 → `browser_network_requests` 列出 `.js` → 取回正文 → 提取字符串里的 `/api/...`、`/admin/...`、`graphql` 操作名。
3. **sourcemap**：试 `app.js.map`、`main.js.map`；有 map 就等于拿到源码级的路由表与字段名。
4. **开放式 API 描述**：`/swagger.json`、`/openapi.json`、`/v2/api-docs`、`/actuator/mappings`、`/__graphql`（introspection）。
5. **静态清单**：`robots.txt`、`sitemap.xml`、注释里的待办（`// TODO: admin`）。

`browser-ctl` 的 `browser_network_requests` / `browser_http_batch` 负责把接口面拉平；本技能只关心**产出端点集合后怎么验**。

## 2. 前端可见性 × 后端鉴权：四象限

对每个端点回答两个问题：**前端有没有暴露入口**、**后端有没有拦住**。

| | 后端拦住 | 后端放行 |
| --- | --- | --- |
| **前端可见** | 正常 | 有入口但无角色限制 → 垂直越权（见 `idor-hunt`） |
| **前端隐藏** | 正常（产品分层） | **本技能的目标：裸奔的管理面** |

判定动作（每个端点跑一遍，记录状态码 + 响应体特征）：

```
匿名      → GET  /api/admin/users
普通用户  → GET  /api/admin/users     （带 A 账号 token）
普通用户  → POST /api/admin/users     （若 GET 被拦，换方法再试）
管理员    → GET  /api/admin/users     （对照组：确认这个端点本身是好的）
```

**必须带管理员对照组**：如果管理员也 404，说明端点是错的（拼错、版本不对），不是「裸奔」。

## 3. 常见漏法（按命中率排序）

- **只有前端做了角色判断**：菜单按 `role==='admin'` 隐藏，接口只校验「已登录」。
- **方法差异**：`GET` 有鉴权中间件，`POST/PUT/DELETE` 走另一条路由没挂。
- **路径变体**：`/api/admin/` 被拦，`/api//admin/`、`/api/admin/.`、`/api/Admin/`、`/api/v1/admin/` 放行（中间件按前缀匹配，路由按规范化匹配）。
- **旧版本**：`/v3/admin` 拦了，`/v1/admin` 没拦。
- **批量/导出**：`/api/admin/export`、`/api/users/bulk` 往往只校验登录。
- **GraphQL**：`query { users { ... } }` 不做字段级鉴权，前端只是不渲染。
- **前端字段信任**：JS 里有 `role`、`permissions`、`tenantId`，且请求体里也带 → 改字段直接提权（**这是深度链的关键一环**）。

## 4. 前端字段 → 提权的验证路径

JS 里出现内部角色字段时，按这个顺序验证：

```
1. 找到写入该字段的接口（注册、资料更新、邀请成员）
2. 用普通用户请求，加入 "role":"admin" / "roles":["admin"] / "isAdmin":true
3. 重新拉取自己的资料 → 字段是否被服务端接受并持久化
4. 用新身份访问第 2 节里被拦的端点 → 是否放行
```

只接受不生效（刷新即回滚）→ 不算提权；接受了但权限没变 → 属于「字段可篡改」，降级记录。

## 5. 与链的衔接（深度来源）

这条技能产出的通常是**链的中段**，单独价值有限：

```
订单/文件越权（idor-hunt）→ 枚举出他人 user_id
        ↓
JS 里拿到 /api/admin/* 与 role 字段（本技能）
        ↓
校验缺失的管理端点（本技能）
        ↓
篡改 role 拿到管理员能力（本技能）
        ↓
影响升级为 critical（weaponize 出证明包）
```

命中后按 `chain-synth` 的槽位规则记账：**端点槽位**（可访问的管理接口）、**身份槽位**（可篡改的角色字段）、**数据槽位**（读到的管理数据）。

## 6. 误判

- **404 ≠ 不存在**：方法不对、版本不对、需要特定头（`X-Requested-With`、`Accept: application/json`）都会 404。
- **SPA fallback 200**：任何路径都返回 index.html 的站点，200 不代表端点存在——看 `Content-Type` 和 body 是不是 HTML。
- **403 是鉴权在工作**：别把 403 记成漏洞；要试的是绕过（见 `auth-bypass`），不是把它当结论。
- **429/503**：限流生效，先退避，不要连打。

## 7. 出口检查

```
[ ] 端点集合来自至少两个来源（流量 + JS/sourcemap）
[ ] 每个候选端点都有「管理员对照组」结果
[ ] 四象限里每一格都有实际请求支撑，不是推测
[ ] 命中项拿到了管理侧数据（不是「可能有」）
[ ] 前端字段提权验证过持久化与权限变化
[ ] 证据按 baseline/proof 成对绑定，端点与身份都写清楚
[ ] 落 fact 带 [面:<url>|score=<n>]（认证暴露面 / 数据敏感度 / 可利用性 / 观测成本，0–10）
[ ] 证据已标 [C级] / [W级]；只有 W 级标「待复现」
```
