#!/usr/bin/env bash
# 离线自检（Linux）：Chrome 启停 / 快照 ref / 交互 / 留痕 / 截图 / storage_state / 协议引擎。
# 用法：./start-probe.sh            默认有界面（无 DISPLAY 时自动套 xvfb-run）
#       ./start-probe.sh --headless 强制无界面
#       ./start-probe.sh --keep     跑完不关浏览器
set -uo pipefail
cd "$(dirname "$0")"

export PYTHONUTF8=1
export PYTHONIOENCODING=utf-8
PY="${ARTEX_PYTHON:-python3}"

if [ -z "${DISPLAY:-}" ] && [ -z "${WAYLAND_DISPLAY:-}" ] && command -v xvfb-run >/dev/null 2>&1; then
  xvfb-run -a -s "-screen 0 1920x1080x24" "$PY" cmd/probe.py "$@"
else
  "$PY" cmd/probe.py "$@"
fi
code=$?
echo
echo "退出码 ${code}（0=全通过，非 0=失败步骤编号）"
exit "$code"
