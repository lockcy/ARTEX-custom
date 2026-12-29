---
name: static-site-hunt
description: 静态站、CDN + 对象存储（OSS / S3）、WordPress 等官网站点专项。测这类站点时加载：正文有响应头改写与缓存投毒的安全测法、主题和构建目录的文件清单、逐域名判定规则。直接测首页会影响真实用户，必须先读。
---

# 静态站与 CDN 检测

静态站没有后端接口，但缓存、对象存储参数和误发布的文件仍可能出问题。**每个域名单独测**：同一家公司的两个桶，回源方式和参数策略可能不同，一个域名被拒绝不代表其他域名也被拒绝。

## 0. 硬约束

- 只测 task_scope 内资产，遵守任务的 UA、限速、禁测域名等操作约束。只用 GET / HEAD，不写入、不删除、不刷新缓存。
- **加随机查询参数不等于隔离**：很多 CDN 的缓存键不含查询串，带参数的请求会直接污染正常页面。
- 改写测试**禁止**用于 `/`、`index.html`、页面正在引用的 JS / CSS / 图片。
- 改写测试只用 `response-content-language`，值用 `x-sectest`。**禁止**改写 `content-type`、`content-disposition`、`cache-control`、`expires`、`content-encoding`：一旦进缓存会让用户打不开页面。

## 1. 响应头改写与缓存投毒

按顺序做，前一步不满足就停。

**第 1 步：缓存键是否包含查询串。** 对同一个对象发 `?zz=a1` 和 `?zz=b2`，再发不带参数的请求。只是无意义参数，没有副作用。
比较 `x-cache`、`age`、`x-oss-request-id` / `x-amz-request-id`：三次的源站请求 ID 相同且后面是 HIT，说明**查询串不在缓存键里**。没有这些头就写「无法判断」。

**第 2 步：选测试对象。** 选页面不引用的冷门静态对象，例如 `robots.txt` 或旧版本目录里的文件。从 `cache-control` / `x-swift-cachetime` 看缓存时间：
- 查询串不在缓存键里，且缓存时间超过 300 秒或未知 → 不做第 3 步，记 fact「待甲方配合验证」。
- 找不到冷门对象 → 同上。

**第 3 步：改写是否生效。** 请求 `对象?response-content-language=x-sectest`，只发 1 次：

| 结果 | 结论 |
| --- | --- |
| 响应出现 `content-language: x-sectest` | 匿名可改写响应头，继续第 4 步 |
| 400 `Can not override response header for an anonymous user` | 该域名拒绝改写；其他域名仍要单独测 |
| 200 但没有这个头，且 `x-cache` 是 HIT | 命中旧缓存，等过期后再发 1 次 |
| 200 但没有这个头，且已回源 | 未见改写 |

**第 4 步：是否进缓存。** 马上请求不带参数的同一对象：出现 `content-language: x-sectest`，投毒成立。等缓存时间过后再请求一次，确认已恢复，并写进证据。

上报：
- 第 4 步成立 → `report_finding`，通常 medium。影响写「攻击者可让正常用户收到被改写的响应头」，说明只在冷门对象上验证过，首页是否同样受影响按「同域名、同缓存配置推断」标注。
- 只有第 3 步成立 → low，写明未证明影响其他用户。
- 不同 CDN 节点结果可能不同，记下节点标识。

## 2. 误发布的开发文件

**先找目录**：从页面源码提取主题、插件和构建目录，如 `/wp-content/themes/<主题名>/`、`/static/`、`/assets/`。

**再取基线**：每个目录先请求一个随机文件名。单页应用经常对任何路径返回 200 和首页，**内容与基线相同就是不存在**。

在站点根目录和每个主题目录下请求：

```
composer.json  composer.lock  vendor/composer/installed.json
package.json  package-lock.json  pnpm-lock.yaml  yarn.lock
webpack.config.js  vite.config.js  gulpfile.js  tsconfig.json
README.md  GUIDE.md  CHANGELOG.md  CONTRIBUTING.md
.env.example  .git/HEAD
```

- 逐个请求并看**内容**：JSON 能解析、Markdown 是真实说明，才算命中。`.git`、`vendor` 返回 403 不代表同目录的其他文件也被拦。
- 返回 200 但长度为 0，通常是 PHP 被执行，不算泄露。
- 出现 429 或拦截页时降速后重试，不能写成「文件不存在」。
- 从命中的文件里继续找线索：内部包名、仓库地址、内网域名、目录结构、依赖版本。

上报：
- 能匿名下载依赖锁文件、构建配置或内部流程文档 → `report_finding`，默认 low；同一站点合并成一条，附文件清单。
- 含口令、密钥、令牌 → 单独一条，按实际权限定级，证据里打码。
- 通用的 WordPress 自带 `readme.html`、第三方库自带的 README → 只记 fact。
- 依赖版本匹配到 CVE 只能写成线索，没有实际触发不能报成漏洞。

## 3. 收尾

每个域名写一条 `record_fact`：缓存键、响应头改写、误发布文件三项各标明命中 / 未见 / 未测及原因。
