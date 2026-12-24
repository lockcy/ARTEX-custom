# -*- coding: utf-8 -*-
"""零依赖 CDP 驱动 CLI：只用标准库接管真实 Chrome，过 Turnstile，不装扩展、不装 Playwright。

核心实现已抽到 `engines/cdp_client.py`（MCP 的 engine=cdp 复用同一套），这里只做命令行封装。

用法：
    python cmd/cdp_native.py --url https://target.example/sign-up
    python cmd/cdp_native.py --url ... --proxy http://127.0.0.1:7897 --profile D:\\chrome-cdp
    python cmd/cdp_native.py --url ... --site-key 0x4AAAAAAA...   # 页面没渲染 widget 时自己注入

输出一行 JSON：完整 token、token 长度、耗时、点击次数、是否拿到 token。
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile

APP_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, APP_DIR)

from engines import cdp_client as C  # noqa: E402


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", required=True)
    ap.add_argument("--site-key", default="")
    ap.add_argument("--proxy", default="")
    ap.add_argument("--chrome", default="")
    ap.add_argument("--profile", default="")
    ap.add_argument("--timeout", type=float, default=90)
    ap.add_argument("--headless", action="store_true")
    ap.add_argument("--keep-open", action="store_true")
    args = ap.parse_args()

    chrome = args.chrome.strip() or C.find_chrome()
    profile = args.profile.strip() or os.path.join(tempfile.gettempdir(), "artex-cdp-native")
    proc, port, path = C.launch_chrome(chrome, profile, proxy=args.proxy, headless=args.headless)
    ws = C.WS("127.0.0.1", port, path)
    cdp = C.CDP(ws)
    try:
        session = C.attach(cdp)
        C.navigate(cdp, session, args.url)
        result = C.pass_turnstile(cdp, session, site_key=args.site_key, timeout=args.timeout)
        title = cdp.eval("document.title", session) or ""
        out = {
            "ok": result["ok"],
            "token": result["token"],
            "token_len": len(result["token"]),
            "token_head": result["token"][:16],
            "clicks": result["clicks"],
            "elapsed_s": result["elapsed_s"],
            "title": title,
            "profile": profile,
            "port": port,
            "reason": result.get("reason", ""),
        }
        print(json.dumps(out, ensure_ascii=False))
        return 0 if result["ok"] else 1
    finally:
        ws.close()
        if not args.keep_open:
            try:
                proc.terminate()
            except Exception:  # noqa: BLE001
                pass


if __name__ == "__main__":
    raise SystemExit(main())
