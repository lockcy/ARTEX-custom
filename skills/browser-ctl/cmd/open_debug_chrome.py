# -*- coding: utf-8 -*-
"""启动一个**真实有头 Chrome** 并开放调试端口，供 browser-ctl 以 connect_mode=attach 接管。

为什么绕这一步：
- Chrome 136 起，`--remote-debugging-port` 对**默认 profile** 直接失效，必须配 `--user-data-dir`；
- Cloudflare 的拦截面与"浏览器是谁启动的"强相关：外部启动 + 事后 CDP 接管，比自动化工具
  自己拉起的内核更容易过（Turnstile 需要一个真实、有历史、可交互的窗口）；
- 登录态、cf_clearance、扩展都留在这个专用 profile 里，重启不丢。

用法：
    python cmd/open_debug_chrome.py                     # 默认 127.0.0.1:9222 + 专用 profile
    python cmd/open_debug_chrome.py --url https://target.example
    python cmd/open_debug_chrome.py --port 9333 --profile D:\\chrome-artex
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
import urllib.request
from typing import Optional

APP_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, APP_DIR)

from config import load_config  # noqa: E402

DEFAULT_PROFILE = os.path.join(os.environ.get("LOCALAPPDATA") or os.path.expanduser("~"),
                               "artex-debug-chrome")


def find_chrome(explicit: str = "") -> str:
    candidates = [
        explicit,
        str(load_config().get("chrome_path") or ""),
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
        os.path.join(os.environ.get("LOCALAPPDATA") or "", "Google", "Chrome", "Application", "chrome.exe"),
    ]
    for path in candidates:
        if path and os.path.isfile(path):
            return path
    raise SystemExit("找不到 chrome.exe；用 --chrome 指定路径，或在 config.json 里填 chrome_path")


def probe(addr: str, timeout: float = 1.5) -> Optional[dict]:
    try:
        with urllib.request.urlopen(f"http://{addr}/json/version", timeout=timeout) as resp:  # noqa: S310
            return json.loads(resp.read().decode("utf-8", "replace") or "{}")
    except Exception:  # noqa: BLE001
        return None


def wait_ready(addr: str, seconds: float = 20.0) -> Optional[dict]:
    deadline = time.time() + seconds
    while time.time() < deadline:
        info = probe(addr)
        if info:
            return info
        time.sleep(0.5)
    return None


def main() -> int:
    ap = argparse.ArgumentParser(description="启动带调试端口的真实有头 Chrome")
    ap.add_argument("--port", type=int, default=9222)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--profile", default="", help="专用 user-data-dir（Chrome 136+ 必须非默认）")
    ap.add_argument("--chrome", default="", help="chrome.exe 路径")
    ap.add_argument("--url", default="", help="启动后打开的页面")
    ap.add_argument("--proxy", default="", help="代理，如 http://127.0.0.1:7897")
    ap.add_argument("--force", action="store_true", help="端口已被占用时仍然再起一个实例")
    args = ap.parse_args()

    addr = f"{args.host}:{args.port}"
    info = probe(addr)
    if info and not args.force:
        print(json.dumps({"status": "already_running", "addr": addr,
                          "browser": info.get("Browser", ""), "ws": info.get("webSocketDebuggerUrl", "")},
                         ensure_ascii=False, indent=2))
        return 0

    chrome = find_chrome(args.chrome)
    profile = os.path.abspath(args.profile or os.environ.get("ARTEX_CHROME_PROFILE") or DEFAULT_PROFILE)
    os.makedirs(profile, exist_ok=True)

    cmd = [
        chrome,
        f"--remote-debugging-port={args.port}",
        f"--remote-debugging-address={args.host}",
        f"--user-data-dir={profile}",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-blink-features=AutomationControlled",
        "--restore-last-session=false",
    ]
    if args.proxy:
        cmd.append(f"--proxy-server={args.proxy}")
    cmd.append(args.url or "about:blank")

    creation = 0x00000008 | 0x00000200  # DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
    subprocess.Popen(cmd, close_fds=True, creationflags=creation)

    info = wait_ready(addr)
    if not info:
        print(json.dumps({"status": "failed", "addr": addr, "profile": profile,
                          "hint": "端口没起来：确认没有另一个 Chrome 正用同一 profile，或换 --port"},
                         ensure_ascii=False, indent=2))
        return 1

    print(json.dumps({"status": "started", "addr": addr, "profile": profile,
                      "browser": info.get("Browser", ""),
                      "attach_hint": "在 config.json 里设 connect_mode=attach、debug_addr=" + addr},
                     ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
