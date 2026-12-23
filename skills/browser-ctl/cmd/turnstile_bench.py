# -*- coding: utf-8 -*-
"""Turnstile 通过率实测：只做挑战检测与 token 判定，不提交表单、不创建账号。

用法：
    python cmd/turnstile_bench.py --url https://demo.turnstile.workers.dev/ --attempts 3
    python cmd/turnstile_bench.py --url https://accounts.example.test/sign-up --attempts 3 --mode native --persistent
    python cmd/turnstile_bench.py --url ... --mode cdp --reuse

口径：
- pass = 页面出现 cf-turnstile-response 非空 token（不是“页面有挑战”）。
- 不调用表单 submit；needs_trigger 只记录，不替你提交。
- --persistent 复用稳定 profile（cookie / cf_clearance 保留）；默认每次新 profile。
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import browser_session as bs  # noqa: E402
import challenge as ch  # noqa: E402
from config import load_config  # noqa: E402
from engines import chrome as E  # noqa: E402

TOKEN_JS = ("return (document.querySelector('input[name=\"cf-turnstile-response\"], "
            "textarea[name=\"cf-turnstile-response\"]') || {}).value || '';")


def _focus(tab) -> None:
    try:
        browser_obj = bs.active_browser()
        if browser_obj is not None:
            browser_obj.activate_tab(tab.tab_id)
    except Exception:  # noqa: BLE001
        pass
    try:
        bs.show_window()
    except Exception:  # noqa: BLE001
        pass


def _token(tab) -> str:
    try:
        return str(tab.run_js(TOKEN_JS) or "")
    except Exception:  # noqa: BLE001
        return ""


def _click_and_wait(tab, mode: str, timeout: int):
    _focus(tab)
    time.sleep(0.25)
    clicked = (ch.native_click_turnstile(tab) if mode == "native"
               else ch.click_turnstile(tab))
    waited = None
    if clicked.get("clicked"):
        waited = ch.wait_clear(tab, timeout_s=timeout, after_click=True)
    return clicked, waited


def one_attempt(url: str, mode: str, timeout: int) -> dict:
    started = time.monotonic()
    nav = E.navigate(url, snapshot=False, capture=False, wait_idle=True)
    tab = E._tab()
    before = ch.detect(tab)
    clicked = None
    waited = None
    phase = "initial"

    if before.get("cf_visible"):
        clicked, waited = _click_and_wait(tab, mode, timeout)
    else:
        waited = ch.wait_clear(tab, timeout_s=timeout)
        mid = ch.detect(tab)
        if mid.get("cf_visible") and not mid.get("token_present"):
            phase = "after_challenge"
            clicked, waited = _click_and_wait(tab, mode, timeout)

    token = _token(tab)
    after = ch.detect(tab)
    try:
        page_text = str(E.page_text().get("text") or "")
    except Exception:  # noqa: BLE001
        page_text = ""
    blocked_markers = (
        "正在进行安全验证", "正在验证", "just a moment", "checking your browser",
        "verify you are human", "attention required",
    )
    page_ready = bool(page_text.strip()) and not any(
        marker in page_text.lower() for marker in blocked_markers)
    return {
        "url": nav.get("url") or url,
        "mode": mode,
        "phase": phase,
        "kind": before.get("kind"),
        "grade": before.get("grade"),
        "cf_count": before.get("cf_count"),
        "cf_visible": before.get("cf_visible"),
        "needs_trigger": before.get("needs_trigger"),
        "click_ok": bool(clicked and clicked.get("clicked")),
        "click_reason": (clicked or {}).get("reason"),
        "cleared": bool((waited or {}).get("cleared")),
        "token_present": bool(token) or bool((waited or {}).get("token_present")),
        "token_len": len(token),
        "after_kind": after.get("kind"),
        "after_grade": after.get("grade"),
        "after_cf_count": after.get("cf_count"),
        "after_cf_visible": after.get("cf_visible"),
        "page_ready": page_ready,
        "page_text_head": page_text[:180].replace("\n", " | "),
        "elapsed_s": round(time.monotonic() - started, 2),
    }


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Turnstile token 通过率实测（不提交表单）")
    ap.add_argument("--url", required=True)
    ap.add_argument("--attempts", type=int, default=3)
    ap.add_argument("--mode", choices=("cdp", "native"), default="cdp")
    ap.add_argument("--timeout", type=int, default=20)
    ap.add_argument("--persistent", action="store_true",
                    help="复用稳定 profile；默认每次新临时 profile")
    ap.add_argument("--reuse", action="store_true",
                    help="同一浏览器内连续跑（默认每轮关闭再启动）")
    args = ap.parse_args(argv)

    cfg = load_config()
    cfg.update({
        "connect_mode": "launch",
        "headless": False,
        "offscreen": True,
        "auto_show_on_challenge": False,
        "challenge_wait_s": 0,
        "challenge_settle_s": 8,
        "unique_profile": not args.persistent,
    })
    bs.configure(cfg, log_callback=lambda m: print("[log]", m, file=sys.stderr, flush=True))

    rows = []
    try:
        for index in range(1, max(1, args.attempts) + 1):
            try:
                row = one_attempt(args.url, args.mode, max(1, args.timeout))
            except Exception as exc:  # noqa: BLE001
                row = {"url": args.url, "mode": args.mode,
                       "error": f"{type(exc).__name__}: {exc}"}
            row["attempt"] = index
            rows.append(row)
            print(json.dumps(row, ensure_ascii=False), flush=True)
            if not args.reuse and index < args.attempts:
                try:
                    E.close()
                except Exception as exc:  # noqa: BLE001
                    print("[log] close failed:", exc, file=sys.stderr, flush=True)
    finally:
        try:
            E.close()
        except Exception:  # noqa: BLE001
            pass

    passed = sum(1 for row in rows if row.get("token_present"))
    ready = sum(1 for row in rows if row.get("page_ready"))
    total = len(rows)
    print(json.dumps({
        "url": args.url,
        "mode": args.mode,
        "persistent": args.persistent,
        "attempts": total,
        "token_passed": passed,
        "token_pass_rate": round(passed / total, 3) if total else 0,
        "page_ready": ready,
        "page_ready_rate": round(ready / total, 3) if total else 0,
    }, ensure_ascii=False), flush=True)
    return 0 if passed == total else 1


if __name__ == "__main__":
    raise SystemExit(main())
