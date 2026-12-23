# -*- coding: utf-8 -*-
"""离线自检：不起 MCP，直接把整条链跑一遍（对应 grokRegister-cpa 的 cmd/ 位置）。

用法：
    python cmd/probe.py              # 默认屏外有界面 Chrome
    python cmd/probe.py --headless   # 强制无界面内核
    python cmd/probe.py --keep       # 跑完不关浏览器（方便肉眼看）

**全程不触外网**：交互用本地临时 HTML，抓包/协议请求用 Chrome 自身的
DevTools HTTP 端点（127.0.0.1:<debug_port>/json/version）。
退出码 0 = 全通过；非 0 = 首个失败步骤编号。
"""
from __future__ import annotations

import json
import os
import pathlib
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import browser_session as bs  # noqa: E402
import connectivity  # noqa: E402
from config import load_config  # noqa: E402
from engines import chrome as E  # noqa: E402
from engines import protocol as P  # noqa: E402

PAGE = """<!doctype html><meta charset="utf-8"><title>artex probe</title>
<h1 id="h">probe</h1><input id="u" placeholder="user"><input id="p" type="password">
<button id="b" onclick="document.getElementById('h').textContent='clicked'">go</button>
<select id="s"><option value="a">A</option><option value="b" selected>B</option></select>
<a id="l" href="?x=1" class="lnk">link</a>
<img src="__TARGET__" width="1" height="1" alt="">
<script>fetch('__TARGET__', {mode:'no-cors'}).catch(function(){});</script>
"""

STEPS = []
_TMP = tempfile.mkdtemp(prefix="artex_probe_")


def step(title):
    def deco(fn):
        STEPS.append((title, fn))
        return fn
    return deco


def devtools_base() -> str:
    port = bs.runtime_info().get("debug_port") or 0
    if not port:
        raise RuntimeError("拿不到 Chrome 调试端口")
    return f"http://127.0.0.1:{port}"


def local_page() -> str:
    """写一个本地 HTML，里面的 fetch 指向 Chrome 自己的 DevTools 端点（可被抓包看到）。"""
    path = os.path.join(_TMP, "probe.html")
    with open(path, "w", encoding="utf-8") as f:
        f.write(PAGE.replace("__TARGET__", devtools_base() + "/json/version"))
    return pathlib.Path(path).resolve().as_uri()  # Windows: file:///C:/...，Linux: file:///tmp/...


@step("启动本机 Chrome（DrissionPage 驱动已装内核，无需下载）")
def _start(_url):
    browser_obj, page_obj = bs.start_browser()
    assert browser_obj is not None, "browser 为空"
    info = bs.runtime_info()
    assert info["process_id"], "拿不到 chrome 进程 PID"


@step("导航 + DOM 快照（含 ref 表）")
def _nav(_url):
    out = E.navigate(local_page())
    assert out["title"] == "artex probe", f"标题不对: {out['title']!r}"
    assert out["refs"] >= 5, f"ref 太少: {out['refs']}"
    print(f"    refs={out['refs']} url={out['url'][:60]}")


@step("按 ref 输入与点击（ref 解析回元素）")
def _type(_url):
    snap = E.snapshot()["snapshot"]
    user_ref = btn_ref = None
    for line in snap.splitlines():
        head = line.split("]")[0].lstrip("- [")
        if '"user"' in line and user_ref is None:
            user_ref = head
        if line.strip().startswith("- [") and " go" in line and btn_ref is None:
            btn_ref = head
    assert user_ref and btn_ref, f"没抓到 ref（input={user_ref} button={btn_ref}）\n{snap}"
    E.fill(user_ref, "admin@artex.local")
    clicked = E.click(btn_ref)
    assert "clicked" in clicked.get("snapshot", ""), "点击后标题文案未变"


@step("JS 求值与结果序列化")
def _js(_url):
    got = E.evaluate("return [document.title, document.querySelectorAll('input').length];")
    assert "artex probe" in got["value"], got["value"]
    assert "2" in got["value"], got["value"]


@step("网络留痕（抓到页面发出的 fetch）")
def _capture(_url):
    rows = E.requests_list(keyword="/json/version")
    assert rows["count"] >= 1, f"没抓到留痕（总 {rows['captured_total']} 条）"
    detail = E.request_detail(int(rows["table"].splitlines()[2].split()[0]))
    assert detail["url"].endswith("/json/version"), detail["url"]


@step("截图落盘为 png（默认是 jpg，引擎已强制补 .png）")
def _shot(_url):
    out = E.screenshot(name="probe")
    assert out.get("exists") and out.get("bytes", 0) > 0, out


@step("storage_state 导出（给协议复商用）")
def _state(_url):
    out = E.storage_export(name="probe")
    assert os.path.isfile(out["path"]), out
    assert out["origin"] == "", f"file:// 无主机名，origin 应为空：{out['origin']!r}"


@step("协议引擎：curl_cffi 打 Chrome DevTools 端点 + 等价 curl")
def _proto(_url):
    got = P.http_request("GET", url=devtools_base() + "/json/version", use_state=False)
    assert got["status"] == 200, got
    assert "Chrome" in got["body"], got["body"][:120]
    assert got.get("curl"), "缺 curl 回显"
    print(f"    impersonate={got['impersonate']} http_version={got['http_version']} "
          f"len={got['body_len']}")


def main(argv):
    cfg = load_config()
    keep = "--keep" in argv
    for arg in argv:
        if arg == "--headless":
            cfg["headless"] = True
        elif arg == "--headed":
            cfg["headless"] = False
    bs.configure(cfg, log_callback=lambda m: print("   ", m))

    print("== 连通性 ==")
    print(connectivity.format_check_results(connectivity.run_connectivity_checks(cfg)))

    failed = []
    for index, (title, fn) in enumerate(STEPS, start=1):
        print(f"\n[{index}] {title}")
        try:
            fn(None)
            print("    ok")
        except Exception as exc:  # noqa: BLE001
            print(f"    FAIL {type(exc).__name__}: {exc}")
            failed.append((index, title, f"{type(exc).__name__}: {exc}"))
            break

    if not keep:
        try:
            E.close()
        except Exception:  # noqa: BLE001
            pass

    print("\n== 结果 ==")
    if failed:
        for index, title, err in failed:
            print(f"  [{index}] {title} -> {err}")
        print("  修法：见 README「常见问题」；或先跑 --headless 排除窗口因素")
        return failed[0][0]
    print("  全部通过（浏览器已关闭，临时 profile 已删）" if not keep
          else "  全部通过（--keep：浏览器仍在运行，用 browser_close 收尾）")
    return 0


@step("document-start 注入（等价旧 preload.js 的注入时机）")
def _initjs(_url):
    out = E.add_init_js("window.__ARTEX_INIT__ = 'ok';")
    assert out["injected"] and out["script_id"], out
    E.refresh(snapshot=False)
    got = E.evaluate("return window.__ARTEX_INIT__ || 'missing';")
    assert "ok" in got["value"], f"注入未在 document-start 生效：{got}"
    removed = E.add_init_js(remove=True)
    assert removed["removed"] >= 1, removed


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
