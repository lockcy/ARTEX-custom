#!/usr/bin/env bash
# ARTEX 浏览器 MCP 启动器（Linux，stdio）。对应 Windows 的 start-mcp.cmd。
# - stdout 只走 MCP 协议帧，日志写 stderr。
# - 没有 DISPLAY 且装了 Xvfb 时，起一个常驻虚拟屏（默认 :99，可用 ARTEX_XVFB_DISPLAY 改），
#   让有界面内核能起来（过 Cloudflare 更稳）。不用 xvfb-run：槽位守护进程会比本进程活得久，
#   xvfb-run 退出时会把虚拟屏一起关掉，下一次会话就连到一个已经不存在的显示上。
# - 没有 Xvfb 或设了 ARTEX_NO_XVFB=1 时，引擎自动退回 headless。
# - 解释器：ARTEX_PYTHON（含 venv），默认 python3。
set -euo pipefail
cd "$(dirname "$0")"

export PYTHONUTF8=1
export PYTHONIOENCODING=utf-8
PY="${ARTEX_PYTHON:-python3}"

if [ -z "${DISPLAY:-}" ] && [ -z "${WAYLAND_DISPLAY:-}" ] && [ "${ARTEX_NO_XVFB:-0}" != "1" ] \
   && command -v Xvfb >/dev/null 2>&1; then
  disp="${ARTEX_XVFB_DISPLAY:-:99}"
  num="${disp#:}"; num="${num%%.*}"
  if [ ! -S "/tmp/.X11-unix/X${num}" ]; then
    # setsid + nohup：虚拟屏与本进程脱钩，供之后的会话和槽位守护进程共用
    setsid nohup Xvfb "$disp" -screen 0 1920x1080x24 -nolisten tcp >/dev/null 2>&1 < /dev/null &
    for _ in $(seq 1 50); do
      [ -S "/tmp/.X11-unix/X${num}" ] && break
      sleep 0.1
    done
  fi
  if [ -S "/tmp/.X11-unix/X${num}" ]; then
    export DISPLAY="$disp"
  else
    echo "[start-mcp] Xvfb ${disp} 没起来，引擎将退回 headless" >&2
  fi
fi
exec "$PY" mcp_server.py "$@"
