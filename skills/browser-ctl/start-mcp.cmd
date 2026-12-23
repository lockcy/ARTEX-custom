@echo off
setlocal
rem ARTEX 浏览器 MCP 启动器（stdio）。
rem 约定与 grokRegister-cpa 的 start-cli.cmd 一致：cd 到脚本目录 + 固定解释器 + 参数原样透传。
rem 默认使用 PATH 中的 python；如需指定解释器（含 venv）设置 ARTEX_PYTHON。
rem 注意：不设 chcp——stdout 必须只走 MCP 协议帧，编码由 PYTHONUTF8 保证。
cd /d "%~dp0"

set "PYTHONUTF8=1"
set "PYTHONIOENCODING=utf-8"
if not defined ARTEX_PYTHON set "ARTEX_PYTHON=python"
if not exist "%ARTEX_PYTHON%" set "ARTEX_PYTHON=python"

"%ARTEX_PYTHON%" mcp_server.py %*
exit /b %ERRORLEVEL%
