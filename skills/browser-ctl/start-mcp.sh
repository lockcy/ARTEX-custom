#!/usr/bin/env bash
# ARTEX 浏览器 MCP 启动器（Linux，stdio）。对应 Windows 的 start-mcp.cmd。
# - stdout 只走 MCP 协议帧，日志写 stderr。
# - 没有 DISPLAY 且装了 xvfb-run 时，套一层虚拟屏，让有界面内核能起来（过 Cloudflare 更稳）；
#   没有 xvfb-run 时引擎会自动退回 headless。
# - 解释器：ARTEX_PYTHON（含 venv），默认 python3。
set -euo pipefail
cd "$(dirname "$0")"

export PYTHONUTF8=1
export PYTHONIOENCODING=utf-8
PY="${ARTEX_PYTHON:-python3}"

if [ -z "${DISPLAY:-}" ] && [ -z "${WAYLAND_DISPLAY:-}" ] && [ "${ARTEX_NO_XVFB:-0}" != "1" ] \
   && command -v xvfb-run >/dev/null 2>&1; then
  exec xvfb-run -a -s "-screen 0 1920x1080x24" "$PY" mcp_server.py "$@"
fi
exec "$PY" mcp_server.py "$@"
