# 来源与本仓库改动

- 上游：https://github.com/j5tv9nfzhn-hue/artex-armament ，目录 `skills/recon/browser-ctl/`，提交 `cda0a29`（2026-12-22）。
- 许可：MIT，原版权声明见同目录 `LICENSE`。

## 本仓库相对上游的改动（安全加固）

1. **凭据默认脱敏**：`browser_network_request` / `browser_http_request` 的 `reveal` 默认值由 `true` 改为 `false`（工具 schema、分发、三个浏览器引擎和 `net_capture` 一致）。需要原文时显式传 `reveal=true`；复放优先用 `use_state` / `state_path` 带会话。
2. **固定依赖版本**：`patchright>=1.49.0` 改为 `patchright==1.64.4`。
3. **实时画面加 token**：`browser_live_view` 的 `/live.mjpg`、`/frame.jpg`、`/state` 需要带启动时返回的随机 `token`，否则 403。
4. 删除 `tests/test_installer.py`（测的是上游的 `scripts/artex_arm.py` 安装器，本仓库没有）；新增 `test_http_requires_token`。

## Linux 适配

5. 新增 `platform_compat.py`，平台差异集中在这里：
   - 找 Chrome：Linux 包路径（google-chrome / chromium / snap）+ `PATH` 查找，Windows / macOS 路径保留；
   - Linux 自动加 `--disable-dev-shm-usage`，root 运行时加 `--no-sandbox`（`ARTEX_CHROME_NO_SANDBOX=1` 可强制）；三个引擎和 `open_debug_chrome.py` 都用；
   - 没有 `DISPLAY` / `WAYLAND_DISPLAY` 时，patchright / cdp / chrome 三个引擎自动退回 headless 并在 stderr 说明；
   - 后台拉起子进程：POSIX 用 `start_new_session`（上游 `open_debug_chrome.py` 在 Linux 上传 `creationflags` 会直接 `ValueError`）；
   - 原生点击：Linux 走 `xdotool`（需要 X 显示）；
   - 等价命令：Linux 输出 `curl`，Windows 输出 `curl.exe`；
   - UA：`user_agent` 默认留空，按平台自动选，避免 UA 与 `navigator.platform` 不一致。
6. 新增 `start-mcp.sh` / `start-probe.sh`：没有显示环境时，`start-mcp.sh` 起常驻 Xvfb（槽位守护进程比 MCP 进程活得久，不能用 `xvfb-run`），`start-probe.sh` 用 `xvfb-run`。
   `DISPLAY` 指向的 X 服务器已退出时也按无显示处理，退回 headless。
   patchright 的 `channel=chrome` 在 Linux 上找不到 Google Chrome 时，改用系统 Chromium（`executable_path`）。
7. `cmd/probe.py` 的本地页 URL 改用 `Path.as_uri()`（Linux 上原写法会多一个斜杠）。
8. 文档（README / SKILL / references）补 Linux 安装与行为说明；新增 `tests/test_platform_compat.py`。

9. 修复上游 bug：`browser_find` 提不出 chrome 引擎快照行（`- [1] ...`）里的 ref。

`pytest`：261 passed（macOS 与 Linux 容器各跑一遍）。

## Linux 端到端验证（2026-12-23）

环境：Debian trixie 容器（arm64，colima），Chromium 156，Python 3.11，以 root 运行，`--shm-size=512m`。

| 项目 | 结果 |
|---|---|
| `cmd/probe.py --headless`（chrome 引擎，9 步） | 全部通过 |
| `./start-probe.sh`（Xvfb 有界面） | 全部通过 |
| MCP stdio 冒烟（cdp / patchright 引擎）：初始化、48 个工具、导航、输入点击、抓包与默认脱敏、`browser_http_request`、截图、实时画面 token、关闭 | 全部通过 |
| MCP stdio 冒烟（chrome 引擎） | 除 `live_view` 外全部通过（该引擎按设计不支持 live_view） |
| 同一容器连续两次会话（复用槽位守护进程） | 通过 |
| Xvfb 被杀后继续用旧守护进程 / 完全没有 Xvfb | 通过（自动退回 headless） |

未覆盖：x86_64 + Google Chrome、非 root 用户运行（Chrome 沙箱）、真实外网站点与 Cloudflare 挑战、在 ARTEX 容器里注册为 MCP 后由 agent 调用。

## 使用前提

- 这是一个 MCP 服务器（`mcp_server.py`），不是纯文档技能。
- Docker 沙箱模式：沙箱镜像已内置本目录和依赖，ARTEX 启动时自动注册 `browser-ctl` MCP。产物目录由 `ARTEX_BROWSER_STATE_DIR` 指定，profile 目录由 `ARTEX_BROWSER_PROFILES_DIR` 指定。改了本目录的代码要重新构建沙箱镜像。
- 本地模式：要自己安装 `requirements.txt` 里的依赖、提供 Chrome，并把 MCP 参数改成本机脚本路径。
- 其他 Linux 环境：需要装 Chrome 或 Chromium；要有界面模式再装 `xvfb`，要原生点击再装 `xdotool`。安装命令见 README「安装」。
- 只用于已授权目标。
