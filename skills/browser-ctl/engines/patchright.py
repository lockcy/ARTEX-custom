# -*- coding: utf-8 -*-
"""patchright 引擎：用 Patchright（打过补丁的 Playwright）驱动本机 Chrome。

为什么换掉手搓 CDP：
- Patchright 在协议层修掉了 `Runtime.enable` 序列化泄漏、`navigator.webdriver`、
  `UtilityScript` sourceURL 等自动化痕迹，这些是 Turnstile 判定机器的主要依据；
- 一个 pip 包（38.8MB，自带 node.exe），`channel="chrome"` 直接用系统 Chrome，
  不下载浏览器内核；
- `launch_persistent_context` 一个 profile 一个实例，天然支持多实例。

挑战处理复用 `challenge.py`：用一个 Tab 适配器把 `run_cdp` / `run_js` 接到
Patchright 的 CDP session 与 `page.evaluate` 上。
"""
from __future__ import annotations

import json
import os
import re
import tempfile
import threading
import time
from typing import Any, Dict, List, Optional

import challenge as ch
import platform_compat as pc
import live_view as lv
import net_capture as nc
import session_store as ss
from config import load_config, resolve_dir
from engines import capabilities
from engines.common import clip, evidence_name, find_matches, host_of, is_blocked, normalize_url, slug, write_json

NAME = "patchright"
CAPABILITIES = capabilities.BROWSER_ALL


def supports(cap: str) -> bool:
    return capabilities.supports(CAPABILITIES, cap)

_LOCK = threading.RLock()
_STATE: Dict[str, Any] = {
    "pw": None, "browser": None, "ctx": None, "profile": "", "pages": {}, "current": "",
    "cdp": {}, "launched_at": 0.0, "attached": False, "debug_addr": "",
}

#: 抓包缓存：按标签页分桶；桶内 id(request) → 行，order 保序，meta 存 response
_CAP: Dict[str, Any] = {"tabs": {}, "attached": False}
_DEFAULT_FILTERS = {"targets": "", "res_type": "", "method": ""}


def _bucket(tab_id: str = "") -> Dict[str, Any]:
    key = str(tab_id or _STATE.get("current") or "default")
    bucket = _CAP["tabs"].get(key)
    if bucket is None:
        bucket = {"rows": {}, "order": [], "meta": {}, "filters": dict(_DEFAULT_FILTERS)}
        _CAP["tabs"][key] = bucket
    return bucket


def _request_tab_id(request) -> str:
    try:
        return str(id(request.frame.page))
    except Exception:  # noqa: BLE001
        return str(_STATE.get("current") or "default")
_CONSOLE: Dict[str, List[Dict[str, Any]]] = {}
_CONSOLE_ATTACHED: set = set()
_FOCUS_APPLIED: set = set()
_LIVE = lv.LiveView()
_LIVE_SESSION = None


def _cfg() -> Dict[str, Any]:
    return load_config()


def _dirs() -> Dict[str, str]:
    cfg = _cfg()
    return {
        "evidence": resolve_dir(cfg, "evidence_dir", "evidence"),
        "screenshots": resolve_dir(cfg, "screenshot_dir", "screenshots"),
        "states": resolve_dir(cfg, "storage_state_dir", "storage_state"),
    }


def _profile() -> str:
    import engines

    override = engines.profile_override()
    if override:
        path = override
    else:
        cfg = _cfg()
        path = str(cfg.get("patchright_profile_dir") or cfg.get("profile_dir") or "").strip()
        if not path:
            path = os.path.join(tempfile.gettempdir(), "artex-patchright-profile")
    os.makedirs(path, exist_ok=True)
    return path


class Tab:
    """challenge.py 需要的 tab 接口：run_cdp / run_js / url / title / tab_id。"""

    def __init__(self, page):
        self.page = page
        self.tab_id = str(id(page))

    def _session(self):
        cached = _STATE["cdp"].get(self.tab_id)
        if cached is None:
            cached = self.page.context.new_cdp_session(self.page)
            _STATE["cdp"][self.tab_id] = cached
        return cached

    def run_cdp(self, method: str, **kwargs) -> Dict[str, Any]:
        return self._session().send(method, kwargs or {})

    def run_js(self, script: str, as_expr: bool = False) -> Any:
        expr = script if as_expr else f"() => {{ {script} }}"
        return self.page.evaluate(expr)

    @property
    def url(self) -> str:
        try:
            return self.page.url
        except Exception:  # noqa: BLE001
            return ""

    @property
    def title(self) -> str:
        try:
            return self.page.title()
        except Exception:  # noqa: BLE001
            return ""

    def refresh(self) -> None:
        pass


def _ensure():
    with _LOCK:
        ctx = _STATE.get("ctx")
        if ctx is not None:
            try:
                _ = ctx.pages
                return ctx
            except Exception:  # noqa: BLE001
                _STATE.update({"ctx": None, "pages": {}, "cdp": {},
                               "browser": None, "attached": False, "debug_addr": ""})
        from patchright.sync_api import sync_playwright

        cfg = _cfg()
        pw = _STATE.get("pw") or sync_playwright().start()
        _STATE["pw"] = pw
        profile = _profile()
        connect_mode = str(cfg.get("connect_mode") or "launch").strip().lower()
        debug_addr = str(cfg.get("debug_addr") or "127.0.0.1:9222").strip()
        if connect_mode in ("attach", "auto"):
            try:
                browser = pw.chromium.connect_over_cdp(f"http://{debug_addr}", timeout=2000)
                contexts = list(browser.contexts)
                ctx = contexts[0] if contexts else browser.new_context()
                _STATE.update({"pw": pw, "browser": browser, "ctx": ctx, "profile": debug_addr,
                               "pages": {}, "cdp": {}, "launched_at": time.time(),
                               "attached": True, "debug_addr": debug_addr})
                _install_block_hosts(ctx, cfg)
                _attach_capture(ctx)
                return ctx
            except Exception as exc:  # noqa: BLE001
                if connect_mode == "attach":
                    raise RuntimeError(
                        f"attach 失败：{debug_addr} 上没有可用的调试端口（{exc}）") from exc
        proxy = str(cfg.get("patchright_proxy") or cfg.get("proxy") or "").strip()
        headless = pc.effective_headless(bool(cfg.get("patchright_headless", False)), log=pc.stderr_log)
        channel = str(cfg.get("patchright_channel") or "chrome").strip() or "chrome"
        args = ["--disable-blink-features=AutomationControlled",
                "--no-first-run", "--no-default-browser-check",
                *pc.container_chrome_args()]
        if bool(cfg.get("keep_awake", True)):
            args += ["--disable-backgrounding-occluded-windows",
                     "--disable-renderer-backgrounding",
                     "--disable-background-timer-throttling"]
        kwargs: Dict[str, Any] = {
            "user_data_dir": profile,
            "channel": channel,
            "headless": headless,
            "no_viewport": True,
            "ignore_https_errors": bool(cfg.get("ignore_certificate_errors", True)),
            "args": args,
        }
        if proxy:
            kwargs["proxy"] = {"server": proxy}
        exe = pc.patchright_executable(channel, str(cfg.get("chrome_path") or ""))
        if exe:
            # Linux 没装 Google Chrome（如 arm64 / 只有 chromium 包）：改用系统 Chromium
            kwargs.pop("channel", None)
            kwargs["executable_path"] = exe
            pc.stderr_log(f"patchright：未找到 {pc.GOOGLE_CHROME_LINUX}，改用 {exe}")
        ctx = pw.chromium.launch_persistent_context(**kwargs)
        _STATE.update({"pw": pw, "browser": None, "ctx": ctx, "profile": profile,
                       "pages": {}, "cdp": {}, "launched_at": time.time(),
                       "attached": False, "debug_addr": ""})
        _install_block_hosts(ctx, cfg)
        _attach_capture(ctx)
        return ctx


def _install_block_hosts(ctx, cfg: Dict[str, Any]) -> None:
    hosts = [str(h).strip(" .*") for h in (cfg.get("block_hosts") or []) if str(h).strip()]
    if not hosts:
        return

    def _route(route) -> None:
        try:
            if is_blocked(route.request.url, hosts):
                route.abort()
            else:
                route.continue_()
        except Exception:  # noqa: BLE001
            pass

    try:
        ctx.route("**/*", _route)
    except Exception:  # noqa: BLE001
        pass


def _apply_focus(page) -> None:
    if not bool(_cfg().get("focus_emulation", True)):
        return
    page_id = str(id(page))
    if page_id in _FOCUS_APPLIED:
        return
    try:
        session = Tab(page)._session()
        session.send("Emulation.setFocusEmulationEnabled", {"enabled": True})
        session.send("Page.setWebLifecycleState", {"state": "active"})
        _FOCUS_APPLIED.add(page_id)
    except Exception:  # noqa: BLE001
        pass


def _page(tab_id: str = ""):
    ctx = _ensure()
    pages = list(ctx.pages)
    page = None
    if tab_id:
        page = next((p for p in pages if str(id(p)) == str(tab_id)), None)
        if page is None:
            raise ValueError(f"找不到标签页 {tab_id}")
    else:
        current = _STATE.get("current")
        page = next((p for p in pages if str(id(p)) == current), None)
        if page is None:
            page = pages[0] if pages else ctx.new_page()
        _STATE["current"] = str(id(page))
    _attach_console(page)
    _apply_focus(page)
    return page


def _attach_console(page) -> None:
    """每个页面只装一次 console/pageerror 监听（重复装会重复计数）。"""
    page_id = str(id(page))
    if page_id in _CONSOLE_ATTACHED:
        return
    try:
        page.on("console", lambda message: _on_console(page_id, message))
        page.on("pageerror", lambda error: _on_page_error(page_id, error))
    except Exception:  # noqa: BLE001
        return
    _CONSOLE_ATTACHED.add(page_id)


def _tab(tab_id: str = "") -> Tab:
    return Tab(_page(tab_id))


def _ref_selector(ref: str) -> str:
    raw = str(ref or "").strip()
    if not raw:
        raise ValueError("ref 不能为空")
    match = re.match(r"^r(\d+)$", raw, re.I)
    if match:
        return f'[data-artex-ref="r{match.group(1)}"]'
    match = re.match(r"^(?:e|ref)?\.?\[?(\d+)\]?$", raw, re.I)
    if match:
        return f'[data-artex-ref="r{max(0, int(match.group(1)) - 1)}"]'
    if raw.startswith("css:"):
        return raw[4:].strip()
    if raw.startswith("id:"):
        return "#" + raw[3:].strip()
    if raw.startswith("tag:"):
        return raw[4:].strip()
    if raw.startswith("xpath:"):
        return "xpath=" + raw[6:].strip()
    if raw.startswith("//") or raw.startswith("(//"):
        return "xpath=" + raw
    if raw.startswith("text:"):
        return "text=" + raw[5:].strip()
    if raw.startswith("contain_text:"):
        return "text=" + raw[13:].strip()
    return raw


def _snapshot_js(max_nodes: int, include_hidden: bool = False) -> str:
    return """
() => {
  const limit = %d;
  const includeHidden = %s;
  const sel = 'a,button,input,select,textarea,[role=button],[role=link],[onclick],[contenteditable=true]';
  const all = [...document.querySelectorAll(sel)];
  const vis = all.filter((n) => {
    if (includeHidden) return true;
    const r = n.getBoundingClientRect();
    const s = getComputedStyle(n);
    return r.width >= 2 && r.height >= 2 && s.visibility !== 'hidden' && s.display !== 'none';
  }).slice(0, limit);
  vis.forEach((n, i) => n.setAttribute('data-artex-ref', 'r' + i));
  const lines = vis.map((n, i) => {
    const tag = n.tagName.toLowerCase();
    const type = n.getAttribute('type') || '';
    const name = (n.innerText || n.value || n.getAttribute('aria-label') || n.getAttribute('placeholder') || '').trim().replace(/\\s+/g, ' ').slice(0, 60);
    return `[r${i}] <${tag}${type ? ' type=' + type : ''}> ${name}`;
  });
  return {refs: lines.join('\\n'), count: vis.length, url: location.href, title: document.title};
}
""" % (max(1, int(max_nodes)), "true" if include_hidden else "false")


def _auto_pass(tab: Tab, state: Dict[str, Any]) -> Dict[str, Any]:
    budget = float(_cfg().get("challenge_auto_pass_s", 25) or 25)
    deadline = time.time() + budget
    clicked = False
    while time.time() < deadline:
        if not state.get("detected") or state.get("token_present"):
            break
        if state.get("grade") == "interactive" or state.get("cf_visible"):
            try:
                clicked = bool(ch.click_turnstile(tab).get("ok")) or clicked
            except Exception:  # noqa: BLE001
                pass
        time.sleep(1.2)
        try:
            state = ch.detect(tab)
        except Exception:  # noqa: BLE001
            break
    state = dict(state)
    state["auto_passed"] = (not state.get("detected")) or bool(state.get("token_present"))
    state["auto_clicked"] = clicked
    return state


# ---------------------------------------------------------------- 引擎接口

def status(probe: bool = False) -> Dict[str, Any]:
    cfg = _cfg()
    out: Dict[str, Any] = {
        "engine": "patchright",
        "connected": _STATE.get("ctx") is not None,
        "profile": _STATE.get("profile", ""),
        "profile_dir": _profile(),
        "channel": str(cfg.get("patchright_channel") or "chrome"),
        "headless": bool(cfg.get("patchright_headless", False)),
        "attached": bool(_STATE.get("attached")),
        "debug_addr": str(_STATE.get("debug_addr") or ""),
        "block_hosts": list(cfg.get("block_hosts") or []),
        "ignore_certificate_errors": bool(cfg.get("ignore_certificate_errors", True)),
        "focus_emulation": bool(cfg.get("focus_emulation", True)),
        "keep_awake": bool(cfg.get("keep_awake", True)),
        "tabs": [],
        "note": "Patchright：协议层补丁，不发 Runtime.enable 泄漏",
    }
    if _STATE.get("ctx") is not None:
        try:
            out["tabs"] = [{"id": str(id(p)), "url": p.url, "title": p.title()}
                           for p in _STATE["ctx"].pages]
        except Exception as exc:  # noqa: BLE001
            out["connected"] = False
            out["error"] = str(exc)[:200]
    return out


def open_browser(url: str = "", snapshot: bool = True) -> Dict[str, Any]:
    _ensure()
    page = _page()
    if url:
        return navigate(url=url, tab_id=str(id(page)), snapshot=snapshot)
    return {"ok": True, **status(), "tab_id": str(id(page))}


def close() -> Dict[str, Any]:
    global _LIVE_SESSION
    with _LOCK:
        try:
            _LIVE.stop()
        except Exception:  # noqa: BLE001
            pass
        _LIVE_SESSION = None
        _CAP.update({"tabs": {}, "attached": False})
        _CONSOLE.clear()
        _CONSOLE_ATTACHED.clear()
        _FOCUS_APPLIED.clear()
        ctx = _STATE.get("ctx")
        browser = _STATE.get("browser")
        attached = bool(_STATE.get("attached"))
        if attached:
            if browser is not None:
                try:
                    browser.close()
                except Exception:  # noqa: BLE001
                    pass
        elif ctx is not None:
            try:
                ctx.close()
            except Exception:  # noqa: BLE001
                pass
        pw = _STATE.get("pw")
        if pw is not None:
            try:
                pw.stop()
            except Exception:  # noqa: BLE001
                pass
        _STATE.update({"pw": None, "browser": None, "ctx": None, "pages": {}, "cdp": {},
                       "current": "", "attached": False, "debug_addr": ""})
    return {"ok": True, "closed": True}


def restart() -> Dict[str, Any]:
    close()
    return open_browser()


def navigate(url: str, tab_id: str = "", snapshot: bool = True, capture: bool = True,
             wait_idle: bool = True) -> Dict[str, Any]:
    page = _page(tab_id)
    _STATE["current"] = str(id(page))
    target = normalize_url(url)
    if is_blocked(target, _cfg().get("block_hosts")):
        raise RuntimeError(f"{target} 命中 block_hosts，已拒绝访问")
    page.goto(target, wait_until="domcontentloaded",
              timeout=float(_cfg().get("timeout_page_load", 30) or 30) * 1000)
    try:  # SPA 在 domcontentloaded 之后才挂组件，等一拍再快照，否则 refs=0
        page.wait_for_load_state("networkidle", timeout=8000)
    except Exception:  # noqa: BLE001
        pass
    page.wait_for_timeout(600)
    tab = Tab(page)
    state = ch.settle(tab, timeout_s=float(_cfg().get("challenge_settle_s", 8) or 8))
    if state.get("detected"):
        state = _auto_pass(tab, state)
    out: Dict[str, Any] = {"url": page.url, "title": page.title(), "tab_id": str(id(page)),
                           "challenge": state, "render": ch.render_health(tab)}
    if snapshot:
        out["snapshot"] = snapshot_text(tab_id=str(id(page)))
    return out


def refresh(tab_id: str = "", snapshot: bool = True) -> Dict[str, Any]:
    page = _page(tab_id)
    page.reload(wait_until="domcontentloaded")
    out = {"url": page.url, "title": page.title(), "tab_id": str(id(page))}
    if snapshot:
        out["snapshot"] = snapshot_text(tab_id=str(id(page)))
    return out


def back(tab_id: str = "") -> Dict[str, Any]:
    page = _page(tab_id)
    page.go_back(wait_until="domcontentloaded")
    return {"url": page.url, "title": page.title(), "tab_id": str(id(page))}


def snapshot_text(tab_id: str = "", max_nodes: int = 0, include_hidden: bool = False) -> Dict[str, Any]:
    page = _page(tab_id)
    limit = int(max_nodes) if max_nodes else int(_cfg().get("snapshot_max_nodes", 400) or 400)
    data = page.evaluate(_snapshot_js(limit, include_hidden=bool(include_hidden))) or {}
    return {"text": data.get("refs", ""), "count": data.get("count", 0),
            "url": data.get("url", page.url), "title": data.get("title", ""),
            "tab_id": str(id(page))}


def snapshot(tab_id: str = "", max_nodes: int = 0, include_hidden: bool = False) -> Dict[str, Any]:
    return snapshot_text(tab_id=tab_id, max_nodes=max_nodes, include_hidden=include_hidden)


def page_text(tab_id: str = "") -> Dict[str, Any]:
    page = _page(tab_id)
    text = page.inner_text("body") if page.query_selector("body") else ""
    limit = int(_cfg().get("capture_body_limit", 1000000) or 1000000)
    body, truncated = clip(text, limit)
    return {"url": page.url, "title": page.title(), "chars": len(text), "text": body,
            "truncated": truncated}


def html(tab_id: str = "", selector: str = "", as_text: bool = False) -> Dict[str, Any]:
    page = _page(tab_id)
    value = page.inner_html(selector) if selector else page.content()
    limit = int(_cfg().get("capture_body_limit", 1000000) or 1000000)
    body, truncated = clip(value, limit)
    return {"url": page.url, "chars": len(value), "html": body, "truncated": truncated}


def evaluate(function: str = "", tab_id: str = "", args: Optional[List[Any]] = None,
             as_expr: bool = False) -> Dict[str, Any]:
    page = _page(tab_id)
    body = function or ""
    if args:
        body = f"() => {{ const args = {json.dumps(args, ensure_ascii=False)}; return (function(){{{body}}})(); }}"
    elif not as_expr:
        body = f"() => {{ {body} }}"
    return {"url": page.url, "result": page.evaluate(body)}


def click(ref: str, tab_id: str = "", by_js: bool = False, double: bool = False,
          button: str = "left", snapshot_after: bool = True) -> Dict[str, Any]:
    page = _page(tab_id)
    selector = _ref_selector(ref)
    if not page.query_selector(selector):
        raise ValueError(f"找不到 ref={ref}（先 browser_snapshot 取 ref）")
    if by_js:
        page.eval_on_selector(selector, "el => el.click()")
    else:
        page.click(selector, button=button, click_count=2 if double else 1, timeout=15000)
    time.sleep(0.3)
    out = {"clicked": ref, "url": page.url, "title": page.title(), "tab_id": str(id(page))}
    if snapshot_after:
        out["snapshot"] = snapshot_text(tab_id=str(id(page)))
    return out


def click_at(x: float, y: float, button: str = "left", double: bool = False,
             tab_id: str = "") -> Dict[str, Any]:
    page = _page(tab_id)
    page.mouse.click(float(x), float(y), button=button, click_count=2 if double else 1)
    time.sleep(0.3)
    return {"clicked_at": [x, y], "url": page.url, "title": page.title(), "tab_id": str(id(page))}


def fill(ref: str, text: str = "", tab_id: str = "", clear: bool = True, submit: bool = False,
         slowly: bool = False, snapshot_after: bool = True) -> Dict[str, Any]:
    page = _page(tab_id)
    selector = _ref_selector(ref)
    if not page.query_selector(selector):
        raise ValueError(f"找不到 ref={ref}（先 browser_snapshot 取 ref）")
    if slowly:
        page.click(selector)
        page.fill(selector, "")
        page.type(selector, str(text), delay=30)
    else:
        page.fill(selector, str(text))
    if submit:
        page.press(selector, "Enter")
    value = page.input_value(selector) if page.query_selector(selector) else ""
    out = {"filled": ref, "value_len": len(value), "verified": value == str(text),
           "url": page.url, "tab_id": str(id(page))}
    if snapshot_after:
        out["snapshot"] = snapshot_text(tab_id=str(id(page)))
    return out


def press(key: str, ref: str = "", tab_id: str = "") -> Dict[str, Any]:
    page = _page(tab_id)
    if ref:
        page.press(_ref_selector(ref), key)
    else:
        page.keyboard.press(key)
    return {"pressed": key, "url": page.url, "tab_id": str(id(page))}


def hover(ref: str, tab_id: str = "", snapshot_after: bool = True) -> Dict[str, Any]:
    page = _page(tab_id)
    page.hover(_ref_selector(ref))
    out = {"hovered": ref, "url": page.url, "tab_id": str(id(page))}
    if snapshot_after:
        out["snapshot"] = snapshot_text(tab_id=str(id(page)))
    return out


def select_option(ref: str, values: Optional[List[Any]] = None, tab_id: str = "",
                  by: str = "value") -> Dict[str, Any]:
    page = _page(tab_id)
    selector = _ref_selector(ref)
    by = str(by or "value").lower()
    if by in ("text", "label"):
        chosen = page.select_option(selector, label=values)
    elif by == "index":
        chosen = page.select_option(selector, index=[int(v) for v in (values or [])])
    else:
        chosen = page.select_option(selector, value=values)
    return {"ref": ref, "selected": chosen, "url": page.url, "tab_id": str(id(page))}


def set_checked(ref: str, on: bool = True, tab_id: str = "") -> Dict[str, Any]:
    page = _page(tab_id)
    selector = _ref_selector(ref)
    page.set_checked(selector, bool(on))
    return {"ref": ref, "checked": page.is_checked(selector), "url": page.url,
            "tab_id": str(id(page))}


def find(text: str = "", regex: str = "", tab_id: str = "", flags: str = "i") -> Dict[str, Any]:
    snap = snapshot_text(tab_id=tab_id)
    out = find_matches(str(snap.get("text") or ""), text=text, regex=regex, flags=flags)
    out["total_refs"] = snap.get("count", 0)
    return out


def wait_for(kind: str = "load", value: str = "", timeout: float = 10, tab_id: str = "") -> Dict[str, Any]:
    page = _page(tab_id)
    kind = str(kind or "load").lower()
    to = float(timeout) * 1000
    try:
        if kind == "sleep":
            time.sleep(float(timeout))
            return {"ok": True, "slept": timeout}
        if kind in ("selector", "ele", "element", "appear"):
            page.wait_for_selector(value, state="visible", timeout=to)
        elif kind in ("hidden", "disappear"):
            page.wait_for_selector(value, state="hidden", timeout=to)
        elif kind == "text":
            page.wait_for_function(
                "t => document.body && document.body.innerText.includes(t)",
                arg=value, timeout=to)
        elif kind == "url":
            page.wait_for_function("v => location.href.includes(v)", arg=value, timeout=to)
        elif kind == "title":
            page.wait_for_function("v => document.title.includes(v)", arg=value, timeout=to)
        else:
            page.wait_for_load_state("load", timeout=to)
        return {"ok": True, "kind": kind, "value": value}
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "kind": kind, "value": value, "error": str(exc)[:160]}


def tabs(action: str = "list", tab_id: str = "", url: str = "", index: Optional[int] = None,
         activate: bool = False) -> Dict[str, Any]:
    ctx = _ensure()
    act = str(action or "list").lower()
    if act == "list":
        pages = list(ctx.pages)
        return {"count": len(pages),
                "tabs": [{"id": str(id(p)), "url": p.url, "title": p.title()} for p in pages]}
    if act == "new":
        previous = str(_STATE.get("current") or "")
        page = ctx.new_page()
        if url:
            page.goto(url, wait_until="domcontentloaded")
        if activate:
            page.bring_to_front()
            _STATE["current"] = str(id(page))
        elif previous:
            prev_page = next((p for p in ctx.pages if str(id(p)) == previous), None)
            if prev_page is not None:
                prev_page.bring_to_front()
            _STATE["current"] = previous
        else:
            _STATE["current"] = str(id(page))
        return {"created": str(id(page)), "url": page.url, "activated": bool(activate)}
    pages = list(ctx.pages)
    target = None
    if tab_id:
        target = next((p for p in pages if str(id(p)) == str(tab_id)), None)
    elif index is not None and 0 <= int(index) < len(pages):
        target = pages[int(index)]
    if target is None:
        raise ValueError("close/switch 需要 tab_id 或 index")
    if act == "close":
        target.close()
        return {"closed": str(id(target))}
    target.bring_to_front()
    _STATE["current"] = str(id(target))
    return {"activated": str(id(target))}


def cookies(tab_id: str = "", reveal: bool = False, action: str = "list",
            items: Optional[List[Dict]] = None) -> Dict[str, Any]:
    ctx = _ensure()
    if str(action or "list").lower() in ("set", "import", "apply"):
        clean = []
        for item in items or []:
            if not isinstance(item, dict) or not item.get("name"):
                continue
            row = {k: item[k] for k in ("name", "value", "domain", "path", "secure",
                                        "httpOnly", "sameSite", "expires") if item.get(k) is not None}
            if "expires" not in row and item.get("expirationDate") is not None:
                row["expires"] = float(item["expirationDate"])
            same = str(row.get("sameSite") or "").lower()
            if same in ("no_restriction", "none"):
                row["sameSite"] = "None"
            elif same in ("lax", "strict"):
                row["sameSite"] = same.capitalize()
            clean.append(row)
        ctx.add_cookies(clean)
        return {"set": len(clean), "failed": [], "url": _page(tab_id).url}
    rows = ctx.cookies()
    if not reveal:
        rows = [{k: (v[:8] + "…" + v[-6:] if k == "value" and isinstance(v, str) and len(v) > 24 else v)
                 for k, v in row.items()} for row in rows]
    return {"url": _page(tab_id).url, "count": len(rows), "cookies": rows[:80]}


def screenshot(name: str = "", ref: str = "", full_page: bool = False, as_base64: bool = False,
               tab_id: str = "") -> Dict[str, Any]:
    page = _page(tab_id)
    target = None
    if ref:
        selector = _ref_selector(ref)
        if not page.query_selector(selector):
            raise ValueError(f"找不到 ref={ref}（先 browser_snapshot 取 ref）")
        target = page.locator(selector).first if hasattr(page, "locator") else None
    if as_base64:
        import base64
        data = target.screenshot() if target is not None else page.screenshot(full_page=full_page)
        return {"base64": base64.b64encode(data).decode(), "bytes": len(data)}
    path = os.path.join(_dirs()["screenshots"],
                        evidence_name(name or "patchright", page.url, ".png"))
    os.makedirs(os.path.dirname(path), exist_ok=True)
    if target is not None:
        target.screenshot(path=path)
    else:
        page.screenshot(path=path, full_page=full_page)
    return {"path": path, "bytes": os.path.getsize(path), "url": page.url}


def challenge_state(wait_s: int = 0, show: bool = False, tab_id: str = "") -> Dict[str, Any]:
    tab = _tab(tab_id)
    out: Dict[str, Any] = {"url": tab.url, "title": tab.title, "tab_id": tab.tab_id}
    state = ch.settle(tab, timeout_s=float(_cfg().get("challenge_settle_s", 8) or 8))
    out["challenge"] = state
    out["render"] = ch.render_health(tab)
    if wait_s > 0 and state.get("detected"):
        out["challenge"] = ch.wait_clear(tab, timeout_s=int(wait_s))
    return out


def turnstile(action: str = "detect", wait_s: int = 0, tab_id: str = "") -> Dict[str, Any]:
    tab = _tab(tab_id)
    act = str(action or "detect").lower()
    out: Dict[str, Any] = {"action": act, "url": tab.url, "title": tab.title, "tab_id": tab.tab_id}
    if act in ("detect", "probe", "state"):
        state = ch.settle(tab, timeout_s=float(_cfg().get("challenge_settle_s", 8) or 8))
        out.update({"challenge": state, "grade": state.get("grade"),
                    "cf": {"count": state.get("cf_count", 0), "visible": state.get("cf_visible"),
                           "frames": state.get("cf_frames") or []},
                    "render": ch.render_health(tab)})
        return out
    if act in ("click", "tap", "click_native", "native"):
        state = ch.settle(tab, timeout_s=float(_cfg().get("challenge_settle_s", 8) or 8))
        if state.get("needs_trigger"):
            time.sleep(4)
            state = ch.settle(tab, timeout_s=float(_cfg().get("challenge_settle_s", 8) or 8))
        clicked: Dict[str, Any] = {}
        for _ in range(4):
            clicked = (ch.native_click_turnstile(tab) if act in ("click_native", "native")
                       else ch.click_turnstile(tab))
            if clicked.get("ok"):
                break
            time.sleep(2.5)
        if wait_s > 0:
            state = ch.wait_clear(tab, timeout_s=min(int(wait_s), 60),
                                  after_click=bool(clicked.get("ok")))
            state["clicked"] = bool(clicked.get("ok"))
        else:
            state = ch.detect(tab)
        out.update({"click": clicked, "challenge": state, "grade": state.get("grade")})
        return out
    if act in ("wait", "solve"):
        timeout = int(wait_s or (_cfg().get("challenge_wait_s", 20) or 20))
        out["challenge"] = ch.wait_clear(tab, timeout_s=timeout)
        return out
    raise ValueError("action 只能是 detect / click / click_native / wait")


def show_window(tab_id: str = "") -> Dict[str, Any]:
    page = _page(tab_id)
    page.bring_to_front()
    return {"ok": True, "tab_id": str(id(page))}


def resize(width: int, height: int, tab_id: str = "") -> Dict[str, Any]:
    page = _page(tab_id)
    page.set_viewport_size({"width": int(width), "height": int(height)})
    return {"width": width, "height": height, "tab_id": str(id(page))}


def emulate_media(media: str = "screen", features: Optional[List[str]] = None,
                  color_scheme: str = "", reduced_motion: str = "", tab_id: str = "",
                  colorScheme: str = "", reducedMotion: str = "") -> Dict[str, Any]:
    page = _page(tab_id)
    color_scheme = color_scheme or colorScheme
    reduced_motion = reduced_motion or reducedMotion
    page.emulate_media(media=media, color_scheme=color_scheme or None,
                       reduced_motion=reduced_motion or None)
    return {"media": media, "color_scheme": color_scheme,
            "reduced_motion": reduced_motion, "tab_id": str(id(page))}


def add_init_js(script: str = "", tab_id: str = "", remove: bool = False) -> Dict[str, Any]:
    if not str(script or "").strip() and not remove:
        raise ValueError("script 不能为空（remove=true 时除外）")
    page = _page(tab_id)
    page.add_init_script(script)
    return {"added": True, "tab_id": str(id(page))}


def set_headers(headers: Dict[str, str], tab_id: str = "") -> Dict[str, Any]:
    page = _page(tab_id)
    clean = {str(k): str(v) for k, v in (headers or {}).items()}
    page.set_extra_http_headers(clean)
    return {"set": sorted(clean), "url": page.url}


def storage_export(name: str = "", tab_id: str = "") -> Dict[str, Any]:
    page = _page(tab_id)
    data = page.evaluate("""() => {
      const out = {ls: [], ss: [], err: ""};
      try { out.ls = Object.entries(localStorage); } catch (e) { out.err = String(e).slice(0, 120); }
      try { out.ss = Object.entries(sessionStorage); } catch (e) { out.err = out.err || String(e).slice(0, 120); }
      return out;
    }""") or {}
    raw_cookies = _ensure().cookies()
    cookie_keys = ("name", "value", "domain", "path", "secure", "httpOnly", "sameSite", "expires")
    cookies_out = [{k: item[k] for k in cookie_keys if k in item and item[k] is not None}
                   for item in raw_cookies if isinstance(item, dict) and item.get("name")]
    try:
        user_agent = str(page.evaluate("() => navigator.userAgent") or "")
    except Exception:  # noqa: BLE001
        user_agent = ""
    state = {"schema": "artex-browser-storage-state/1",
             "exported_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
             "url": page.url, "origin": host_of(page.url), "user_agent": user_agent,
             "cookies": cookies_out,
             "localStorage": data.get("ls") or [], "sessionStorage": data.get("ss") or [],
             "storage_error": str(data.get("err") or "")}
    path = os.path.join(_dirs()["states"],
                        evidence_name(name or "patchright", page.url, ".storage_state.json"))
    os.makedirs(os.path.dirname(path), exist_ok=True)
    write_json(os.path.dirname(path), os.path.basename(path), state)
    return {"path": path, "cookies": len(state["cookies"]),
            "localStorage": len(state["localStorage"]),
            "sessionStorage": len(state["sessionStorage"]), "origin": page.url}


def _pick_state(states_dir: str, name: str = "") -> str:
    if not os.path.isdir(states_dir):
        return ""
    cands = sorted((os.path.join(states_dir, f) for f in os.listdir(states_dir)
                    if f.endswith(".storage_state.json")), reverse=True)
    if not name:
        return cands[0] if cands else ""
    needle = slug(name, 60).lower()
    for path in cands:
        stem = os.path.basename(path)[:-len(".storage_state.json")]
        parts = stem.split("_")
        if parts and re.match(r"^\d{8}-\d{6}$", parts[0]):
            labels = parts[1:3]
        else:
            labels = parts[:1]
        if any(slug(label, 60).lower() == needle for label in labels):
            return path
    return ""


def storage_apply(path: str = "", name: str = "", tab_id: str = "") -> Dict[str, Any]:
    page = _page(tab_id)
    target = path or _pick_state(_dirs()["states"], name)
    if not target or not os.path.isfile(target):
        raise RuntimeError(f"找不到 storage_state 文件：{target or '(按 name 未匹配到)'}")
    state = json.loads(open(target, encoding="utf-8").read())
    notes: List[str] = []
    if state.get("url") and page.url != state["url"]:
        try:
            page.goto(state["url"], wait_until="domcontentloaded")
        except Exception as exc:  # noqa: BLE001
            notes.append(f"预导航失败（仍尝试灌 cookie）: {exc}")
    applied = cookies(tab_id=str(id(page)), action="set", items=state.get("cookies") or [])
    counts = {"localStorage": 0, "sessionStorage": 0}
    for key, store in (("localStorage", "localStorage"), ("sessionStorage", "sessionStorage")):
        pairs = state.get(key) or []
        if isinstance(pairs, dict):
            pairs = [[k, v] for k, v in pairs.items()]
        ok = 0
        for pair in pairs:
            if not isinstance(pair, (list, tuple)) or len(pair) != 2:
                continue
            try:
                page.evaluate("([k, v]) => window[%s].setItem(k, v)" % json.dumps(store),
                              [str(pair[0]), str(pair[1])])
                ok += 1
            except Exception:  # noqa: BLE001
                continue
        counts[key] = ok
        if pairs and ok == 0:
            notes.append(f"{key} 一条都没写进去（多半是跨域，先导航到该源）")
    return {"cookies": applied.get("set", 0), "localStorage": counts["localStorage"],
            "sessionStorage": counts["sessionStorage"], "notes": notes,
            "source": target, "url": page.url}


def _limit(key: str, fallback: int) -> int:
    try:
        return int(_cfg().get(key, fallback) or fallback)
    except (TypeError, ValueError):
        return fallback


def _attach_capture(ctx) -> None:
    """装一次事件监听：Playwright 的 request/response 属性不触发同步往返，回调里安全。"""
    if _CAP.get("attached"):
        return
    try:
        ctx.on("request", _on_request)
        ctx.on("response", _on_response)
        ctx.on("requestfailed", _on_request_failed)
    except Exception:  # noqa: BLE001
        return
    _CAP["attached"] = True


def _wanted(method: str, url: str, rtype: str, tab_id: str = "") -> bool:
    filters = _bucket(tab_id).get("filters") or {}
    if filters.get("method") and str(method).upper() != str(filters["method"]).upper():
        return False
    if filters.get("res_type") and str(rtype).lower() != str(filters["res_type"]).lower():
        return False
    if filters.get("targets") and str(filters["targets"]) not in str(url):
        return False
    return True


def _trim_bucket(bucket: Dict[str, Any]) -> None:
    cap = _limit("capture_limit", 200)
    while len(bucket["order"]) > cap:
        old = bucket["order"].pop(0)
        bucket["rows"].pop(old, None)
        bucket["meta"].pop(old, None)
    for index, key in enumerate(bucket["order"], 1):
        row = bucket["rows"].get(key)
        if row is not None:
            row["n"] = index


def _on_request(request) -> None:
    try:
        key = id(request)
        tab_id = _request_tab_id(request)
        bucket = _bucket(tab_id)
        if key in bucket["rows"]:
            return
        rtype = str(getattr(request, "resource_type", "") or "")
        method = str(getattr(request, "method", "") or "")
        url = str(getattr(request, "url", "") or "")
        if not _wanted(method, url, rtype, tab_id):
            return
        row = nc.make_row(len(bucket["order"]) + 1, method, url, rtype, 0, False, "",
                          dict(getattr(request, "headers", {}) or {}),
                          str(getattr(request, "post_data", "") or ""), {}, "")
        bucket["rows"][key] = row
        bucket["order"].append(key)
        bucket["meta"][key] = {"request": request, "response": None}
        _trim_bucket(bucket)
    except Exception:  # noqa: BLE001
        return


def _on_response(response) -> None:
    try:
        request = getattr(response, "request", None)
        key = id(request) if request is not None else 0
        bucket = _bucket(_request_tab_id(request) if request is not None else "")
        row = bucket["rows"].get(key)
        if row is None:
            return
        raw_headers = {str(k): str(v) for k, v in dict(getattr(response, "headers", {}) or {}).items()}
        row["status"] = int(getattr(response, "status", 0) or 0)
        row["resp_headers"] = nc.redact_headers(raw_headers)
        row["_resp_headers_raw"] = raw_headers
        bucket["meta"].setdefault(key, {})["response"] = response
    except Exception:  # noqa: BLE001
        return


def _on_request_failed(request) -> None:
    try:
        key = id(request)
        bucket = _bucket(_request_tab_id(request))
        row = bucket["rows"].get(key)
        if row is None:
            return
        row["failed"] = True
        failure = getattr(request, "failure", "") or ""
        row["fail_info"] = str(failure)[:160]
    except Exception:  # noqa: BLE001
        return


def _on_console(page_id: str, message) -> None:
    try:
        rows = _CONSOLE.setdefault(str(page_id), [])
        rows.append({"level": str(getattr(message, "type", "") or ""),
                     "text": str(getattr(message, "text", "") or "")[:2000],
                     "url": str(getattr(getattr(message, "location", None), "url", "") or "")})
        if len(rows) > 500:
            del rows[:100]
    except Exception:  # noqa: BLE001
        return


def _on_page_error(page_id: str, error) -> None:
    try:
        rows = _CONSOLE.setdefault(str(page_id), [])
        rows.append({"level": "error", "text": str(error)[:2000], "url": ""})
    except Exception:  # noqa: BLE001
        return


def requests_list(limit: int = 0, host: str = "", keyword: str = "", status: int = 0,
                  types: Optional[List[str]] = None, static: bool = False, filename: str = "",
                  tab_id: str = "", reveal: bool = False) -> Dict[str, Any]:
    _ensure()
    bucket = _bucket(tab_id)
    items = [dict(bucket["rows"][key]) for key in bucket["order"] if key in bucket["rows"]]
    rows = nc.filter_rows(items, limit=int(limit or _limit("capture_limit", 200)),
                          host=host, keyword=keyword, status=status or None,
                          types=types, static=static)
    out = {"count": len(rows), "table": nc.render_table(rows), "captured_total": len(items)}
    if filename:
        out["evidence_file"] = write_json(_dirs()["evidence"], filename, out)
    return out


def request_detail(index: int = 1, filename: str = "", tab_id: str = "", reveal: bool = False) -> Dict[str, Any]:
    _ensure()
    bucket = _bucket(tab_id)
    items = [dict(bucket["rows"][key]) for key in bucket["order"] if key in bucket["rows"]]
    try:
        pos = int(index) - 1
    except (TypeError, ValueError) as exc:
        raise ValueError(f"index 需为序号，收到 {index!r}") from exc
    if pos < 0 or pos >= len(items):
        raise IndexError(f"没有第 {index} 条留痕（当前 {len(items)} 条，先 browser_navigate 触发请求）")
    key = bucket["order"][pos]
    response = (bucket["meta"].get(key) or {}).get("response")
    body = ""
    if response is not None:
        try:
            raw = response.body()
            body = raw.decode("utf-8", "replace") if isinstance(raw, (bytes, bytearray)) else str(raw)
        except Exception:  # noqa: BLE001
            body = ""
    row = dict(items[pos])
    row["body_full"] = body
    row["body_len"] = len(body)
    out = nc.detail_row([row], 1, body_limit=_limit("body_limit", 20000),
                        evidence_dir=_dirs()["evidence"], reveal=reveal)
    if filename:
        out["evidence_file"] = write_json(_dirs()["evidence"], filename, out)
    return out


def capture_start(targets: str = "", res_type: str = "", method: str = "",
                  clear: bool = False, tab_id: str = "") -> Dict[str, Any]:
    _ensure()
    cleared = capture_clear(tab_id=tab_id)["cleared"] if clear else 0
    _bucket(tab_id)["filters"] = {"targets": str(targets or ""), "res_type": str(res_type or ""),
                                  "method": str(method or "")}
    return {"listening": True, "cleared": cleared, "targets": targets,
            "resource_type": res_type, "method": method, "tab_id": tab_id}


def capture_clear(tab_id: str = "") -> Dict[str, Any]:
    bucket = _bucket(tab_id)
    removed = len(bucket["order"])
    bucket["rows"] = {}
    bucket["order"] = []
    bucket["meta"] = {}
    return {"cleared": removed}


def console_messages(level: str = "", limit: int = 50, all: bool = False, clear: bool = False,
                     filename: str = "", tab_id: str = "") -> Dict[str, Any]:
    page = _page(tab_id)
    page_id = str(id(page))
    rows = list(_CONSOLE.get(page_id, []))
    if level and not all:
        rows = [row for row in rows if str(row.get("level", "")).lower() == level.lower()]
    if clear:
        _CONSOLE[page_id] = []
    out = {"count": len(rows), "messages": rows[-max(1, int(limit or 50)):],
           "url": page.url, "tab_id": page_id}
    if filename:
        out["evidence_file"] = write_json(_dirs()["evidence"], filename, out)
    return out


def dialog(action: str = "accept", prompt_text: str = "", timeout: float = 0, tab_id: str = "") -> Dict[str, Any]:
    page = _page(tab_id)
    page.once("dialog", lambda d: d.accept(prompt_text) if action != "dismiss" else d.dismiss())
    return {"armed": action, "tab_id": str(id(page))}


def live_view(action: str = "start", quality: int = 60, max_width: int = 1280,
              tab_id: str = "") -> Dict[str, Any]:
    global _LIVE_SESSION
    act = str(action or "start").lower()
    if act in ("start", "on"):
        page = _page(tab_id)
        tab = Tab(page)
        session = tab._session()
        _LIVE_SESSION = session
        try:
            session.on("Page.screencastFrame", _on_screencast)
        except Exception:  # noqa: BLE001
            pass

        def start() -> None:
            session.send("Page.startScreencast", {"format": "jpeg", "quality": int(quality),
                                                  "maxWidth": int(max_width),
                                                  "maxHeight": int(max_width * 9 // 16),
                                                  "everyNthFrame": 1})

        def stop() -> None:
            session.send("Page.stopScreencast", {})

        def ack(session_id: Any) -> None:
            session.send("Page.screencastFrameAck", {"sessionId": session_id})

        return {"live": _LIVE.start(tab.tab_id, start, stop, ack, quality=quality,
                                    max_width=max_width,
                                    port=int(_cfg().get("live_view_port", 0) or 0),
                                    url=page.url)}
    if act in ("stop", "off"):
        return {"live": _LIVE.stop()}
    if act in ("status", "state"):
        return {"live": _LIVE.status()}
    raise ValueError("action 只能是 start / stop / status")


def _on_screencast(event: Dict[str, Any]) -> None:
    params = event or {}
    _LIVE.on_frame(_LIVE.tab_id, params.get("data"), params.get("sessionId"))


def upload(paths: Optional[List[str]] = None, ref: str = "", tab_id: str = "") -> Dict[str, Any]:
    page = _page(tab_id)
    page.set_input_files(_ref_selector(ref), paths or [])
    return {"uploaded": paths, "tab_id": str(id(page))}


def drag(ref: str = "", to_ref: str = "", tab_id: str = "") -> Dict[str, Any]:
    page = _page(tab_id)
    page.drag_and_drop(_ref_selector(ref), _ref_selector(to_ref))
    return {"dragged": ref, "to": to_ref, "tab_id": str(id(page))}


def drop_on(ref: str = "", paths: Optional[List[str]] = None, text: str = "",
            tab_id: str = "") -> Dict[str, Any]:
    if paths:
        return upload(paths=paths, ref=ref, tab_id=tab_id)
    page = _page(tab_id)
    page.evaluate(
        """([selector, payload]) => {
          const el = document.querySelector(selector);
          if (!el) return {ok: false, reason: 'missing element'};
          const dt = new DataTransfer();
          dt.setData('text/plain', payload);
          ['dragenter', 'dragover', 'drop'].forEach((type) =>
            el.dispatchEvent(new DragEvent(type, {bubbles: true, cancelable: true, dataTransfer: dt})));
          return {ok: true};
        }""",
        [_ref_selector(ref), str(text or "")])
    return {"dropped": ref, "text_len": len(str(text or "")), "tab_id": str(id(page))}


def update(**kwargs: Any) -> Dict[str, Any]:
    return {"ok": True, "engine": "patchright"}


def get(*args: Any, **kwargs: Any) -> Dict[str, Any]:
    return status()


def __getattr__(name: str):
    def _missing(*args: Any, **kwargs: Any) -> Dict[str, Any]:
        return {"error": f"patchright 引擎不支持 {name}", "capability": name,
                "hint": "用 engine=chrome 或 engine=cdp"}
    return _missing
