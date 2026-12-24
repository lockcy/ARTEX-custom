@echo off
chcp 65001 >nul 2>&1
setlocal
rem 离线自检：跑通 Chrome 启停 / 快照 ref / 交互 / 留痕 / 截图 / storage_state / 协议引擎。
rem 用法：start-probe.cmd            默认屏外有界面
rem       start-probe.cmd --headless 强制无界面
rem       start-probe.cmd --keep     跑完不关浏览器
cd /d "%~dp0"

set "PYTHONUTF8=1"
set "PYTHONIOENCODING=utf-8"
if not defined ARTEX_PYTHON set "ARTEX_PYTHON=python"
if not exist "%ARTEX_PYTHON%" set "ARTEX_PYTHON=python"

"%ARTEX_PYTHON%" cmd\probe.py %*
echo.
echo 退出码 %ERRORLEVEL%（0=全通过，非 0=失败步骤编号）
pause
