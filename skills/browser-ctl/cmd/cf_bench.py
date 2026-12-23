# -*- coding: utf-8 -*-
"""Cloudflare 挑战实测：三类场景 × 两种点击方式，只跑挑战本身。

口径（重要）：
- **pass 只认结果**：Turnstile 场景 = `input[name=cf-turnstile-response]` 出现非空 token；
  整页挑战场景 = 页面不再出现挑战文案且拿到 `cf_clearance`。不是"页面有挑战"。
- **不提交表单、不创建账号**：本脚本只负责"看到盾 → 点盾 → 等放行"。
- **走引擎自己的挑战路径**：和 MCP 工具同一套代码（`engine.turnstile`），
  所以这里测出来的结论就是 agent 实际会拿到的结论。
- 官方测试 key（https://developers.cloudflare.com/turnstile/troubleshooting/testing/）：
  `1x00000000000000000000AA` 可见且永远通过、`1x00000000000000000000BB` 不可见且通过、
  `3x00000000000000000000FF` **强制交互**（必须点盾）。测试 key 在 127.0.0.1 上同样有效。

用法：

    # 三个 Turnstile 场景（本地页 + 官方测试 key），默认 CDP 点击
    python cmd/cf_bench.py --scenario interactive --attempts 3
    python cmd/cf_bench.py --scenario visible     --attempts 3
    python cmd/cf_bench.py --scenario invisible   --attempts 3

    # 整页挑战：给一个真的会出整页挑战的地址
    python cmd/cf_bench.py --scenario fullpage --url https://example.test/ --attempts 3

    # 换引擎 / 换点击方式（os = Windows 原生点击，点完还原光标与前台窗口）
    python cmd/cf_bench.py --scenario interactive --engine cdp --mode os

前置：本机已装 Chrome；`--engine patchright` 需要 `pip install patchright`。
"""
from __future__ import annotations

import argparse
import json
import pathlib
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Dict, List, Optional

APP_DIR = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(APP_DIR))

import engines  # noqa: E402

SITEKEYS = {
    "interactive": "3x00000000000000000000FF",
    "visible": "1x00000000000000000000AA",
    "invisible": "1x00000000000000000000BB",
}

BLOCKED_MARKERS = (
    "just a moment", "attention required", "checking your browser",
    "verify you are human", "正在进行安全验证", "正在验证", "人机验证",
)

PAGE = """<!doctype html>
<html lang="zh"><head><meta charset="utf-8">
<title>ARTEX Turnstile bench</title>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
<style>body{{font:14px/1.6 system-ui;margin:40px}} #echo{{color:#0a7}}</style>
</head><body>
<h1>ARTEX Turnstile bench</h1>
<p>sitekey <code>{sitekey}</code> · scenario <code>{scenario}</code></p>
<form id="bench-form">
  <div class="cf-turnstile" data-sitekey="{sitekey}" data-callback="artexToken"></div>
</form>
<p id="echo">token: (waiting)</p>
<script>
function artexToken(token) {{
  document.getElementById('echo').textContent = 'token: ' + token.slice(0, 24) + '…';
  window.__artexToken = token;
}}
</script>
</body></html>
"""


class _PageHandler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:  # noqa: N802
        scenario = self.path.strip("/").split("?")[0] or "interactive"
        sitekey = SITEKEYS.get(scenario)
        if sitekey is None:
            self.send_error(404)
            return
        body = PAGE.format(sitekey=sitekey, scenario=scenario).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args) -> None:  # 静音
        return


def start_local_site() -> tuple[ThreadingHTTPServer, str]:
    server = ThreadingHTTPServer(("127.0.0.1", 0), _PageHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, f"http://127.0.0.1:{server.server_address[1]}"


def _blocked(page: Dict[str, Any]) -> bool:
    text = str(page.get("text") or "").lower()
    title = str(page.get("title") or "").lower()
    return any(marker in text or marker in title for marker in BLOCKED_MARKERS)


def _token_of(state: Dict[str, Any]) -> str:
    challenge = state.get("challenge") or {}
    return str(challenge.get("token") or state.get("token") or "")


def _wait_token(engine, timeout_s: float, tab_id: str = "") -> Dict[str, Any]:
    deadline = time.monotonic() + max(0.0, timeout_s)
    last: Dict[str, Any] = {}
    while True:
        last = engine.turnstile(action="detect", wait_s=0, tab_id=tab_id) or {}
        if _token_of(last):
            return last
        if time.monotonic() >= deadline:
            return last
        time.sleep(0.7)


def run_turnstile(engine, url: str, mode: str, timeout_s: float, settle_s: float,
                  tab_id: str = "") -> Dict[str, Any]:
    started = time.monotonic()
    nav = engine.navigate(url=url, tab_id=tab_id, snapshot=False)
    tab = str(nav.get("tab_id") or tab_id or "")
    state = _wait_token(engine, settle_s, tab)
    row: Dict[str, Any] = {
        "scenario": "turnstile", "url": url, "mode": mode, "tab": tab,
        "title": nav.get("title"),
        "cf_frames": len(((state.get("challenge") or {}).get("cf_frames") or [])),
        "cf_visible": bool((state.get("challenge") or {}).get("cf_visible")),
        "token_before": len(_token_of(state)),
        "clicked": False, "click_reason": None,
    }
    if not _token_of(state):
        action = "click_native" if mode == "os" else "click"
        clicked = engine.turnstile(action=action, wait_s=int(timeout_s), tab_id=tab) or {}
        row["clicked"] = bool((clicked.get("click") or {}).get("ok"))
        row["click_reason"] = (clicked.get("click") or {}).get("reason")
        state = clicked or state
    token = _token_of(state)
    if not token:
        state = _wait_token(engine, timeout_s, tab)
        token = _token_of(state)
    row.update({
        "token_len": len(token),
        "token_head": token[:24],
        "blocked": _blocked(state),
        "elapsed_s": round(time.monotonic() - started, 2),
        "pass": bool(token),
    })
    return row


def run_fullpage(engine, url: str, mode: str, timeout_s: float, settle_s: float,
                 tab_id: str = "") -> Dict[str, Any]:
    started = time.monotonic()
    nav = engine.navigate(url=url, tab_id=tab_id, snapshot=False)
    tab = str(nav.get("tab_id") or tab_id or "")
    page = engine.page_text(tab_id=tab) or {}
    row: Dict[str, Any] = {
        "scenario": "fullpage", "url": url, "mode": mode, "tab": tab,
        "blocked_at_start": _blocked(page), "title_at_start": page.get("title"),
        "clicked": False,
    }
    clicked = False
    deadline = time.monotonic() + max(1.0, timeout_s)
    while time.monotonic() < deadline:
        page = engine.page_text(tab_id=tab) or {}
        if not _blocked(page):
            break
        state = engine.turnstile(action="detect", tab_id=tab) or {}
        challenge = state.get("challenge") or {}
        if challenge.get("cf_visible") and not clicked:
            action = "click_native" if mode == "os" else "click"
            result = engine.turnstile(action=action, wait_s=0, tab_id=tab) or {}
            row["clicked"] = bool((result.get("click") or {}).get("ok"))
            row["click_reason"] = (result.get("click") or {}).get("reason")
            clicked = True
        time.sleep(1.0)
    page = engine.page_text(tab_id=tab) or {}
    try:
        names = [cookie.get("name") for cookie in
                 (engine.cookies(tab_id=tab, reveal=True) or {}).get("cookies") or []]
    except Exception:  # noqa: BLE001
        names = []
    row.update({
        "title": page.get("title"),
        "blocked_at_end": _blocked(page),
        "cf_clearance": "cf_clearance" in names,
        "cookies": names[:12],
        "elapsed_s": round(time.monotonic() - started, 2),
        "pass": (not _blocked(page)) and ("cf_clearance" in names),
    })
    return row


def main(argv: Optional[List[str]] = None) -> int:
    ap = argparse.ArgumentParser(description="ARTEX Cloudflare 挑战实测（走引擎自己的挑战路径）")
    ap.add_argument("--scenario", default="interactive",
                    choices=["interactive", "visible", "invisible", "fullpage"])
    ap.add_argument("--engine", default="patchright",
                    choices=["patchright", "cdp", "chrome"])
    ap.add_argument("--mode", default="cdp", choices=["cdp", "os"])
    ap.add_argument("--url", default="")
    ap.add_argument("--attempts", type=int, default=3)
    ap.add_argument("--timeout", type=float, default=25.0)
    ap.add_argument("--settle", type=float, default=8.0)
    ap.add_argument("--interval", type=float, default=2.0)
    ap.add_argument("--tab", default="")
    args = ap.parse_args(argv)

    engine = engines.get_engine(args.engine)
    site: Optional[ThreadingHTTPServer] = None
    rows: List[Dict[str, Any]] = []
    try:
        if args.scenario in SITEKEYS:
            site, base = start_local_site()
            url = f"{base}/{args.scenario}"
        else:
            url = args.url
            if not url:
                print(json.dumps({"error": "fullpage 场景需要 --url"}, ensure_ascii=False))
                return 2
        for index in range(1, max(1, args.attempts) + 1):
            try:
                if args.scenario in SITEKEYS:
                    row = run_turnstile(engine, url, args.mode, args.timeout, args.settle, args.tab)
                else:
                    row = run_fullpage(engine, url, args.mode, args.timeout, args.settle, args.tab)
            except Exception as exc:  # noqa: BLE001
                row = {"scenario": args.scenario, "url": url, "mode": args.mode,
                       "error": f"{type(exc).__name__}: {exc}"}
            row["attempt"] = index
            rows.append(row)
            print(json.dumps(row, ensure_ascii=False), flush=True)
            if index < args.attempts:
                time.sleep(args.interval)
        passed = sum(1 for row in rows if row.get("pass"))
        clicked = sum(1 for row in rows if row.get("clicked"))
        summary = {
            "scenario": args.scenario, "engine": args.engine, "mode": args.mode,
            "url": url, "attempts": len(rows), "pass": passed, "clicked": clicked,
            "pass_rate": round(passed / len(rows), 3) if rows else 0.0,
            "avg_elapsed_s": round(sum(float(row.get("elapsed_s") or 0) for row in rows)
                                   / len(rows), 2) if rows else 0.0,
        }
        print(json.dumps(summary, ensure_ascii=False), flush=True)
        return 0 if passed == len(rows) else 1
    finally:
        if site is not None:
            site.shutdown()
        try:
            engine.close()
        except Exception:  # noqa: BLE001
            pass


if __name__ == "__main__":
    raise SystemExit(main())
