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
6. 新增 `start-mcp.sh` / `start-probe.sh`：没有显示环境且装了 `xvfb-run` 时自动套虚拟屏。
7. `cmd/probe.py` 的本地页 URL 改用 `Path.as_uri()`（Linux 上原写法会多一个斜杠）。
8. 文档（README / SKILL / references）补 Linux 安装与行为说明；新增 `tests/test_platform_compat.py`。

`pytest`：257 passed（macOS 上跑，Linux 分支用 monkeypatch 模拟）。

## 使用前提

- 这是一个 MCP 服务器（`mcp_server.py`），不是纯文档技能。放进 `skills/` 只会让技能说明可见；要真正可用，还要安装 `requirements.txt` 里的依赖、提供 Chrome，并在 ARTEX 里注册 `browser-ctl` MCP。
- Linux / Docker：需要装 Chrome 或 Chromium；要有界面模式再装 `xvfb`，要原生点击再装 `xdotool`。安装命令见 README「安装」。
- 还没有在真实 Linux 机器或 ARTEX 容器里跑过端到端自检（`start-probe.sh`）。
- 只用于已授权目标。
