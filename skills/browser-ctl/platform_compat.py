# -*- coding: utf-8 -*-
"""平台适配：Windows / Linux / macOS 的差异集中在这里。

- 找 Chrome：Windows 常见安装路径 + Linux 包管理器路径 + `PATH` 里的可执行名。
- Linux 容器参数：`--disable-dev-shm-usage`；root 运行时加 `--no-sandbox`。
- 无显示环境（Linux 没有 DISPLAY/WAYLAND_DISPLAY）：有界面内核起不来，自动退回 headless，
  或者用 `start-mcp.sh` 起一个常驻 Xvfb 虚拟屏。
- 后台拉起子进程、原生鼠标点击、等价 curl 命令名。
"""
from __future__ import annotations

import os
import shutil
import subprocess
import sys
import time
from typing import Any, Dict, List

IS_WINDOWS = os.name == "nt"
IS_MAC = sys.platform == "darwin"
IS_LINUX = sys.platform.startswith("linux")

_WINDOWS_CHROME = [
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    os.path.join(os.environ.get("LOCALAPPDATA", ""), "Google", "Chrome", "Application", "chrome.exe"),
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
]
_LINUX_CHROME = [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/opt/google/chrome/chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium",
    "/usr/bin/microsoft-edge",
]
_MAC_CHROME = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
]
_CHROME_NAMES = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser",
                 "chrome", "microsoft-edge"]

LINUX_USER_AGENT = ("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
                    "(KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36")
WINDOWS_USER_AGENT = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                      "(KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36")
MAC_USER_AGENT = ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
                  "(KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36")


def chrome_candidates() -> List[str]:
    """按当前平台排好序的候选路径（本平台在前，其它平台兜底）。"""
    if IS_WINDOWS:
        ordered = _WINDOWS_CHROME + _LINUX_CHROME + _MAC_CHROME
    elif IS_MAC:
        ordered = _MAC_CHROME + _LINUX_CHROME
    else:
        ordered = _LINUX_CHROME + _MAC_CHROME
    for name in _CHROME_NAMES:
        found = shutil.which(name)
        if found:
            ordered.append(found)
    seen, out = set(), []
    for path in ordered:
        if path and path not in seen:
            seen.add(path)
            out.append(path)
    return out


def find_chrome(explicit: str = "") -> str:
    """explicit > 环境变量 CHROME_PATH > 平台候选；都找不到返回空串。"""
    for path in (explicit, os.environ.get("CHROME_PATH", "")):
        path = str(path or "").strip()
        if path and os.path.isfile(path):
            return path
    for path in chrome_candidates():
        if os.path.isfile(path):
            return path
    return ""


def default_user_agent() -> str:
    """UA 要和真实平台一致，否则 navigator.platform 与 UA 对不上会被指纹识别。"""
    if IS_WINDOWS:
        return WINDOWS_USER_AGENT
    if IS_MAC:
        return MAC_USER_AGENT
    return LINUX_USER_AGENT


def _is_root() -> bool:
    geteuid = getattr(os, "geteuid", None)
    return bool(geteuid and geteuid() == 0)


def container_chrome_args() -> List[str]:
    """Linux（尤其 Docker）上 Chrome 能起来所需的参数；Windows/macOS 返回空列表。

    - /dev/shm 在容器里常只有 64MB，不加 --disable-dev-shm-usage 会随机崩标签页。
    - root 运行时 Chrome 拒绝启用沙箱；也可用 ARTEX_CHROME_NO_SANDBOX=1 强制。
    """
    if not IS_LINUX:
        return []
    args = ["--disable-dev-shm-usage"]
    if _is_root() or os.environ.get("ARTEX_CHROME_NO_SANDBOX", "").strip() in ("1", "true", "yes"):
        args.append("--no-sandbox")
    return args


def _x_display_alive(display: str) -> bool:
    """本地 X 显示（:N / unix:N）要有 /tmp/.X11-unix/XN 套接字；远程显示（host:N）不检查。"""
    display = str(display or "").strip()
    if not display:
        return False
    host, _, rest = display.rpartition(":")
    if host not in ("", "unix"):
        return True
    number = rest.split(".", 1)[0]
    if not number.isdigit():
        return True
    return os.path.exists(f"/tmp/.X11-unix/X{number}")


def has_display() -> bool:
    """Windows/macOS 视为有桌面；Linux 看 WAYLAND_DISPLAY，或 DISPLAY 指向的 X 服务器还活着。

    DISPLAY 还在但 Xvfb 已退出（例如槽位守护进程活得比 xvfb-run 久）时视为没有显示，
    让引擎退回 headless，而不是去连一个已经不存在的 X 服务器然后崩掉。
    """
    if not IS_LINUX:
        return True
    if os.environ.get("WAYLAND_DISPLAY"):
        return True
    return _x_display_alive(os.environ.get("DISPLAY", ""))


def effective_headless(requested: bool, log=None) -> bool:
    """要有界面但没有显示环境时退回 headless，并说明原因（否则 Chrome 直接起不来）。"""
    if requested or has_display():
        return bool(requested)
    if log:
        log("没有可用的显示（DISPLAY/WAYLAND_DISPLAY 未设置，或 X 服务器已退出）：有界面模式起不来，退回 headless。"
            "要有界面（过 Cloudflare 更稳）请用 start-mcp.sh（自动起常驻 Xvfb）或自行设置 DISPLAY。")
    return True


def detached_popen_kwargs() -> Dict[str, Any]:
    """后台拉起、与父进程脱钩的 Popen 参数。

    creationflags 只在 Windows 上合法；POSIX 上传非 0 的 creationflags 会直接 ValueError。
    """
    if IS_WINDOWS:
        return {"creationflags": (getattr(subprocess, "DETACHED_PROCESS", 0x00000008)
                                  | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200))}
    return {"start_new_session": True}


def curl_command() -> str:
    """等价命令里的 curl 名：Windows PowerShell 里 curl 是别名，要写 curl.exe。"""
    return "curl.exe" if IS_WINDOWS else "curl"


def native_click(x: float, y: float) -> Dict[str, Any]:
    """系统级鼠标点击（真实屏幕坐标）：Windows 走 user32，Linux 走 xdotool（需要 X 显示）。"""
    if IS_WINDOWS:
        try:
            import ctypes

            user32 = ctypes.windll.user32
            user32.SetCursorPos(int(round(x)), int(round(y)))
            time.sleep(0.03)
            user32.mouse_event(0x0002, 0, 0, 0, 0)  # LEFTDOWN
            time.sleep(0.05)
            user32.mouse_event(0x0004, 0, 0, 0, 0)  # LEFTUP
        except Exception as exc:  # noqa: BLE001
            return {"ok": False, "reason": f"原生点击失败：{type(exc).__name__}: {exc}"}
        return {"ok": True, "x": round(float(x), 1), "y": round(float(y), 1), "via": "user32"}
    if IS_LINUX:
        if not os.environ.get("DISPLAY"):
            return {"ok": False, "reason": "原生点击需要 X 显示（DISPLAY），headless 下用 CDP 点击"}
        tool = shutil.which("xdotool")
        if not tool:
            return {"ok": False, "reason": "原生点击需要 xdotool（apt-get install xdotool）"}
        try:
            subprocess.run([tool, "mousemove", str(int(round(x))), str(int(round(y))),
                            "sleep", "0.05", "click", "1"],
                           check=True, timeout=5, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        except Exception as exc:  # noqa: BLE001
            return {"ok": False, "reason": f"原生点击失败：{type(exc).__name__}: {exc}"}
        return {"ok": True, "x": round(float(x), 1), "y": round(float(y), 1), "via": "xdotool"}
    return {"ok": False, "reason": "native_click 只支持 Windows 和 Linux(X11)"}


def stderr_log(message: str) -> None:
    """写 stderr：MCP stdio 模式下 stdout 只能走协议帧。"""
    try:
        sys.stderr.write(f"[browser-ctl] {message}\n")
        sys.stderr.flush()
    except Exception:  # noqa: BLE001
        pass


GOOGLE_CHROME_LINUX = "/opt/google/chrome/chrome"


def patchright_executable(channel: str, explicit: str = "") -> str:
    """patchright 的 channel=chrome 只认 Google Chrome 的固定安装位置。

    Linux 上常见的是 Debian/Ubuntu 的 chromium（arm64 也没有 Google Chrome 包），
    这时返回系统 Chromium 路径，让引擎改用 executable_path 启动；其它情况返回空串（沿用 channel）。
    """
    if not IS_LINUX or str(channel or "").strip().lower() != "chrome":
        return ""
    if os.path.isfile(GOOGLE_CHROME_LINUX):
        return ""
    return find_chrome(explicit)
