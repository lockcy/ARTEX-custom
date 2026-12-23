# -*- coding: utf-8 -*-
"""cdp 引擎：零依赖（标准库）CDP 驱动真实 Chrome，不装扩展、不装 Playwright。

与另外两个浏览器引擎的分工：
- `patchright`：打过补丁的 Playwright，过盾最稳，需要 38MB 依赖；
- `chrome`：DrissionPage 自启（第三方依赖），空 profile；
- `cdp`（本文件）：标准库手写 WebSocket + CDP，自启真实 Chrome（专用 profile），
  只发 `Runtime.evaluate`、从不 `Runtime.enable`，避开 console 序列化泄漏。

挑战处理直接复用 `challenge.py`：它只依赖 `tab.run_cdp` / `tab.run_js`，
本文件用一个轻量 Tab 适配器把这两个方法接到 CDP 会话上。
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
from config import load_config, resolve_dir
from engines import capabilities
from engines import cdp_client as C
from engines.common import clip, evidence_name, find_matches, host_of, is_blocked, normalize_url, slug, write_json

NAME = "cdp"
CAPABILITIES = capabilities.CDP


def supports(cap: str) -> bool:
    return capabilities.supports(CAPABILITIES, cap)

_LOCK = threading.RLock()
_STATE: Dict[str, Any] = {
    "proc": None, "ws": None, "cdp": None, "port": 0, "profile": "",
    "sessions": {}, "urls": {}, "titles": {}, "launched_at": 0.0,
}

#: 抓包缓存：按标签页分桶；桶内 requestId → 行，order 保序，meta 存 session（取响应体要用）
_CAP: Dict[str, Any] = {"tabs": {}, "listener": None, "seq": 0}
_DEFAULT_FILTERS = {"targets": "", "res_type": "", "method": ""}
_LIVE = lv.LiveView()
_LIVE_LISTENER = None


def _bucket(tab_id: str = "") -> Dict[str, Any]:
    key = str(tab_id or _STATE.get("current") or "default")
    bucket = _CAP["tabs"].get(key)
    if bucket is None:
        bucket = {"rows": {}, "order": [], "meta": {}, "filters": dict(_DEFAULT_FILTERS)}
        _CAP["tabs"][key] = bucket
    return bucket


def _tab_of_session(session_id: str = "") -> str:
    if session_id:
        for target_id, session in (_STATE.get("sessions") or {}).items():
            if session == session_id:
                return str(target_id)
    return str(_STATE.get("current") or "default")


def _wanted(method: str, url: str, rtype: str, tab_id: str = "") -> bool:
    filters = _bucket(tab_id).get("filters") or {}
    if filters.get("method") and str(method).upper() != str(filters["method"]).upper():
        return False
    if filters.get("res_type") and str(rtype).lower() != str(filters["res_type"]).lower():
        return False
    if filters.get("targets") and str(filters["targets"]) not in str(url):
        return False
    return True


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
        path = str(cfg.get("cdp_profile_dir") or cfg.get("profile_dir") or "").strip()
        if not path:
            path = os.path.join(tempfile.gettempdir(), "artex-cdp-profile")
    os.makedirs(path, exist_ok=True)
    return path


class Tab:
    """把 challenge.py / 本引擎需要的 tab 接口接到一条 CDP 会话上。"""

    def __init__(self, target_id: str, session: str):
        self.target_id = target_id
        self.session = session
        self.tab_id = target_id

    # challenge.py 只用这两个
    def run_cdp(self, method: str, **kwargs) -> Dict[str, Any]:
        return _cdp().call(method, kwargs, session=self.session)

    def run_js(self, script: str, as_expr: bool = False) -> Any:
        expr = script if as_expr else f"(function(){{{script}}})()"
        return _cdp().eval(expr, self.session)

    @property
    def url(self) -> str:
        return _STATE["urls"].get(self.target_id, "")

    @property
    def title(self) -> str:
        return _STATE["titles"].get(self.target_id, "")

    def refresh(self) -> None:
        try:
            _STATE["urls"][self.target_id] = _cdp().eval("location.href", self.session) or self.url
            _STATE["titles"][self.target_id] = _cdp().eval("document.title", self.session) or self.title
        except Exception:  # noqa: BLE001
            pass


def _cdp() -> C.CDP:
    cdp = _STATE.get("cdp")
    if cdp is None:
        raise RuntimeError("cdp 引擎未启动：先调 browser_open_browser 或 browser_navigate")
    return cdp


def _ensure() -> C.CDP:
    with _LOCK:
        if _STATE.get("cdp") is not None and (
                _STATE.get("attached") or
                (_STATE.get("proc") and _STATE["proc"].poll() is None)):
            return _STATE["cdp"]
        cfg = _cfg()
        profile = _profile()
        connect_mode = str(cfg.get("connect_mode") or "launch").strip().lower()
        debug_addr = str(cfg.get("debug_addr") or "127.0.0.1:9222").strip()
        if connect_mode in ("attach", "auto"):
            try:
                host, port, path = C.debug_ws(debug_addr)
                ws = C.WS(host, port, path)
                cdp = C.CDP(ws)
                _CAP.update({"tabs": {}, "listener": None})
                _STATE.update({"proc": None, "ws": ws, "cdp": cdp, "port": port,
                               "profile": profile, "launched_at": time.time(),
                               "sessions": {}, "urls": {}, "titles": {},
                               "attached": True, "debug_addr": debug_addr})
                return cdp
            except Exception as exc:  # noqa: BLE001
                if connect_mode == "attach":
                    raise RuntimeError(
                        f"attach 失败：{debug_addr} 上没有可用的调试端口（{exc}）") from exc
        chrome = str(cfg.get("chrome_path") or "").strip() or C.find_chrome()
        proxy = str(cfg.get("cdp_proxy") or cfg.get("proxy") or "").strip()
        headless = pc.effective_headless(bool(cfg.get("cdp_headless", False)), log=pc.stderr_log)
        proc, port, path = C.launch_chrome(
            chrome, profile, proxy=proxy, headless=headless,
            ignore_certificate_errors=bool(cfg.get("ignore_certificate_errors", True)),
            keep_awake=bool(cfg.get("keep_awake", True)))
        ws = C.WS("127.0.0.1", port, path)
        cdp = C.CDP(ws)
        _CAP.update({"tabs": {}, "listener": None})
        _STATE.update({"proc": proc, "ws": ws, "cdp": cdp, "port": port,
                       "profile": profile, "launched_at": time.time(),
                       "sessions": {}, "urls": {}, "titles": {},
                       "attached": False, "debug_addr": ""})
        return cdp


def _targets() -> List[Dict[str, Any]]:
    try:
        infos = _cdp().call("Target.getTargets").get("targetInfos") or []
    except Exception:  # noqa: BLE001
        return []
    return [t for t in infos if t.get("type") == "page"]


def _attach(target_id: str, focus: bool = True) -> str:
    sessions = _STATE["sessions"]
    if target_id in sessions:
        return sessions[target_id]
    session = _cdp().call("Target.attachToTarget",
                          {"targetId": target_id, "flatten": True})["sessionId"]
    _cdp().call("Page.enable", session=session)
    hosts = [str(h).strip(" .*") for h in (_cfg().get("block_hosts") or []) if str(h).strip()]
    if hosts:
        try:
            _cdp().call("Network.setBlockedURLs",
                        {"urls": [f"*://{h}/*" for h in hosts]}, session=session)
        except Exception:  # noqa: BLE001
            pass
    # 新建的 target 默认在后台（visibility=hidden，rAF 被节流）：拉到前台并开焦点仿真。
    # 这是自己的专用 Chrome 窗口，不会打扰用户的日常浏览器。
    if focus and bool(_cfg().get("focus_emulation", True)):
        try:
            _cdp().call("Page.bringToFront", session=session)
            _cdp().call("Emulation.setFocusEmulationEnabled", {"enabled": True}, session=session)
            _cdp().call("Page.setWebLifecycleState", {"state": "active"}, session=session)
        except Exception:  # noqa: BLE001
            pass
    sessions[target_id] = session
    return session


def _tab(tab_id: str = "") -> Tab:
    _ensure()
    pages = _targets()
    if tab_id:
        for page in pages:
            if page.get("targetId") == tab_id:
                return Tab(tab_id, _attach(tab_id))
        raise ValueError(f"找不到标签页 {tab_id}")
    if not pages:
        for _ in range(20):  # 等 Chrome 把初始 tab 报上来，别急着新建
            time.sleep(0.15)
            pages = _targets()
            if pages:
                break
    if not pages:
        created = _cdp().call("Target.createTarget", {"url": "about:blank"})
        target_id = created["targetId"]
        _STATE["current"] = target_id
        return Tab(target_id, _attach(target_id))
    # 没有显式 tab_id 时沿用上一次操作的标签页：Target.getTargets 的顺序不保证稳定，
    # 直接取 pages[0] 会在多标签时把 click 打到 about:blank 上（ref 找不到）。
    current = _STATE.get("current")
    for page in pages:
        if page.get("targetId") == current:
            return Tab(current, _attach(current))
    page = pages[0]
    _STATE["current"] = page["targetId"]
    return Tab(page["targetId"], _attach(page["targetId"]))


def _snapshot_js(max_nodes: int, include_hidden: bool = False) -> str:
    return """
(() => {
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
  const body = (document.body && document.body.innerText || '').replace(/\\n{3,}/g, '\\n\\n').slice(0, 4000);
  return {refs: lines.join('\\n'), count: vis.length, text: body, url: location.href, title: document.title};
})()
""" % (max(1, int(max_nodes)), "true" if include_hidden else "false")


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
        return raw[6:].strip()
    if raw.startswith("//") or raw.startswith("(//"):
        return raw
    if raw.startswith("text:"):
        return raw[5:].strip()
    if raw.startswith("contain_text:"):
        return raw[13:].strip()
    return raw


def _ref_js(ref: str) -> str:
    raw = str(ref or "").strip()
    if not raw:
        raise ValueError("ref 不能为空")
    if raw.startswith("xpath:"):
        xp = raw[6:].strip()
        return ("document.evaluate(%s, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue"
                % json.dumps(xp))
    if raw.startswith("//") or raw.startswith("(//"):
        return ("document.evaluate(%s, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue"
                % json.dumps(raw))
    if raw.startswith("text:") or raw.startswith("contain_text:"):
        needle = raw.split(":", 1)[1].strip()
        return ("(() => { const want = %s; const nodes = [...document.querySelectorAll('*')]; "
                "return nodes.find((n) => (n.innerText || n.textContent || '').trim().includes(want)) || null; })()"
                % json.dumps(needle))
    return "document.querySelector(%s)" % json.dumps(_ref_selector(raw))


def _rect_js(ref: str) -> str:
    return """
(() => {
  const el = %s;
  if (!el) return null;
  el.scrollIntoView({block: 'center', inline: 'center'});
  const r = el.getBoundingClientRect();
  return {x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height};
})()
""" % _ref_js(ref)


def _mouse(tab: Tab, x: float, y: float, button: str = "left", double: bool = False) -> None:
    tab.run_cdp("Input.dispatchMouseEvent", type="mouseMoved", x=x, y=y, button="none")
    time.sleep(0.03)
    tab.run_cdp("Input.dispatchMouseEvent", type="mousePressed", x=x, y=y,
                button=button, buttons=1, clickCount=1)
    time.sleep(0.05)
    tab.run_cdp("Input.dispatchMouseEvent", type="mouseReleased", x=x, y=y,
                button=button, buttons=0, clickCount=1)
    if double:
        time.sleep(0.05)
        tab.run_cdp("Input.dispatchMouseEvent", type="mousePressed", x=x, y=y,
                    button=button, buttons=1, clickCount=2)
        tab.run_cdp("Input.dispatchMouseEvent", type="mouseReleased", x=x, y=y,
                    button=button, buttons=0, clickCount=2)


# ---------------------------------------------------------------- 引擎接口

def status(probe: bool = False) -> Dict[str, Any]:
    cfg = _cfg()
    out: Dict[str, Any] = {
        "engine": "cdp",
        "connected": _STATE.get("cdp") is not None,
        "port": _STATE.get("port", 0),
        "profile": _STATE.get("profile", ""),
        "profile_dir": _profile(),
        "headless": bool(cfg.get("cdp_headless", False)),
        "chrome": str(cfg.get("chrome_path") or ""),
        "attached": bool(_STATE.get("attached")),
        "debug_addr": str(_STATE.get("debug_addr") or ""),
        "block_hosts": list(cfg.get("block_hosts") or []),
        "ignore_certificate_errors": bool(cfg.get("ignore_certificate_errors", True)),
        "focus_emulation": bool(cfg.get("focus_emulation", True)),
        "keep_awake": bool(cfg.get("keep_awake", True)),
        "tabs": [],
        "note": "零依赖 CDP：只发 Runtime.evaluate，不发 Runtime.enable",
    }
    if _STATE.get("cdp") is not None:
        try:
            out["tabs"] = [{"id": t.get("targetId"), "url": t.get("url"), "title": t.get("title")}
                           for t in _targets()]
            out["connected"] = True
        except Exception as exc:  # noqa: BLE001
            out["connected"] = False
            out["error"] = str(exc)[:200]
    return out


def open_browser(url: str = "", snapshot: bool = True) -> Dict[str, Any]:
    _ensure()
    tab = _tab()
    if url:
        return navigate(url=url, tab_id=tab.tab_id, snapshot=snapshot)
    return {"ok": True, **status(), "tab_id": tab.tab_id}


def close() -> Dict[str, Any]:
    global _LIVE_LISTENER
    with _LOCK:
        try:
            _LIVE.stop()
        except Exception:  # noqa: BLE001
            pass
        _LIVE_LISTENER = None
        _CAP.update({"tabs": {}, "listener": None})
        proc = _STATE.get("proc")
        cdp = _STATE.get("cdp")
        if cdp is not None:
            try:
                cdp.close()
            except Exception:  # noqa: BLE001
                pass
        ws = _STATE.get("ws")
        if ws is not None:
            try:
                ws.close()
            except Exception:  # noqa: BLE001
                pass
        if proc is not None and proc.poll() is None:
            try:
                proc.terminate()
            except Exception:  # noqa: BLE001
                pass
        _STATE.update({"proc": None, "ws": None, "cdp": None, "port": 0,
                       "sessions": {}, "urls": {}, "titles": {},
                       "attached": False, "debug_addr": ""})
    return {"ok": True, "closed": True}


def restart() -> Dict[str, Any]:
    close()
    return open_browser()


def _auto_pass(tab: Tab, state: Dict[str, Any]) -> Dict[str, Any]:
    """导航后自动处理挑战：可见就点，soft 就等 token，最多 challenge_auto_pass_s 秒。"""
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


def navigate(url: str, tab_id: str = "", snapshot: bool = True, capture: bool = True,
             wait_idle: bool = True) -> Dict[str, Any]:
    tab = _tab(tab_id)
    _STATE["current"] = tab.target_id
    target = normalize_url(url)
    if is_blocked(target, _cfg().get("block_hosts")):
        raise RuntimeError(f"{target} 命中 block_hosts，已拒绝访问")
    if capture:
        _ensure_capture()
        tab.run_cdp("Network.enable")
    tab.run_cdp("Page.navigate", url=target)
    deadline = time.time() + float(_cfg().get("timeout_page_load", 30) or 30)
    while time.time() < deadline:
        time.sleep(0.3)
        try:
            if tab.run_js("document.readyState", as_expr=True) == "complete":
                break
        except Exception:  # noqa: BLE001
            pass
    tab.refresh()
    state = ch.settle(tab, timeout_s=float(_cfg().get("challenge_settle_s", 8) or 8))
    if state.get("detected"):
        state = _auto_pass(tab, state)   # 导航即自动过挑战，不用 agent 再手动 click
    out: Dict[str, Any] = {"url": tab.url, "title": tab.title, "tab_id": tab.tab_id,
                           "challenge": state, "render": ch.render_health(tab)}
    if snapshot:
        out["snapshot"] = snapshot_text(tab_id=tab.tab_id)
    return out


def refresh(tab_id: str = "", snapshot: bool = True) -> Dict[str, Any]:
    tab = _tab(tab_id)
    tab.run_cdp("Page.reload", ignoreCache=False)
    time.sleep(0.5)
    tab.refresh()
    out = {"url": tab.url, "title": tab.title, "tab_id": tab.tab_id}
    if snapshot:
        out["snapshot"] = snapshot_text(tab_id=tab.tab_id)
    return out


def back(tab_id: str = "") -> Dict[str, Any]:
    tab = _tab(tab_id)
    tab.run_js("history.back()", as_expr=True)
    time.sleep(0.6)
    tab.refresh()
    return {"url": tab.url, "title": tab.title, "tab_id": tab.tab_id}


def snapshot_text(tab_id: str = "", max_nodes: int = 0, include_hidden: bool = False) -> Dict[str, Any]:
    tab = _tab(tab_id)
    limit = int(max_nodes) if max_nodes else int(_cfg().get("snapshot_max_nodes", 400) or 400)
    data = tab.run_js(_snapshot_js(limit, include_hidden=bool(include_hidden)), as_expr=True) or {}
    return {"text": data.get("refs", ""), "count": data.get("count", 0),
            "url": data.get("url", tab.url), "title": data.get("title", tab.title),
            "tab_id": tab.tab_id}


def snapshot(tab_id: str = "", max_nodes: int = 0, include_hidden: bool = False) -> Dict[str, Any]:
    return snapshot_text(tab_id=tab_id, max_nodes=max_nodes, include_hidden=include_hidden)


def page_text(tab_id: str = "") -> Dict[str, Any]:
    tab = _tab(tab_id)
    text = tab.run_js("document.body ? document.body.innerText : ''", as_expr=True) or ""
    if not isinstance(text, str):
        text = json.dumps(text, ensure_ascii=False, default=str)
    limit = int(_cfg().get("capture_body_limit", 1000000) or 1000000)
    body, truncated = clip(text, limit)
    return {"url": tab.url, "title": tab.title, "chars": len(text), "text": body,
            "truncated": truncated}


def html(tab_id: str = "", selector: str = "", as_text: bool = False) -> Dict[str, Any]:
    tab = _tab(tab_id)
    expr = (f"(document.querySelector({json.dumps(selector)}) || {{}}).outerHTML || ''"
            if selector else "document.documentElement.outerHTML")
    value = tab.run_js(expr, as_expr=True) or ""
    if not isinstance(value, str):
        value = json.dumps(value, ensure_ascii=False, default=str)
    limit = int(_cfg().get("capture_body_limit", 1000000) or 1000000)
    body, truncated = clip(value, limit)
    return {"url": tab.url, "chars": len(value), "html": body, "truncated": truncated}


def evaluate(function: str = "", tab_id: str = "", args: Optional[List[Any]] = None,
             as_expr: bool = False) -> Dict[str, Any]:
    tab = _tab(tab_id)
    body = function or ""
    if args:
        body = f"(() => {{ const args = {json.dumps(args, ensure_ascii=False)}; return (function(){{{body}}})(); }})()"
    elif not as_expr:
        body = f"(function(){{{body}}})()"
    value = tab.run_js(body, as_expr=True)
    return {"url": tab.url, "result": value}


def click(ref: str, tab_id: str = "", by_js: bool = False, double: bool = False,
          button: str = "left", snapshot_after: bool = True) -> Dict[str, Any]:
    tab = _tab(tab_id)
    rect = tab.run_js(_rect_js(ref), as_expr=True)
    if not rect:
        raise ValueError(f"找不到 ref={ref}（先 browser_snapshot 取 ref）")
    if by_js:
        tab.run_js(f"(() => {{ const el = {_ref_js(ref)}; if (el) el.click(); }})()", as_expr=True)
    else:
        _mouse(tab, float(rect["x"]), float(rect["y"]), button=button, double=double)
    time.sleep(0.3)
    tab.refresh()
    out = {"clicked": ref, "url": tab.url, "title": tab.title, "tab_id": tab.tab_id}
    if snapshot_after:
        out["snapshot"] = snapshot_text(tab_id=tab.tab_id)
    return out


def click_at(x: float, y: float, button: str = "left", double: bool = False,
             tab_id: str = "") -> Dict[str, Any]:
    tab = _tab(tab_id)
    _mouse(tab, float(x), float(y), button=button, double=double)
    time.sleep(0.3)
    tab.refresh()
    return {"clicked_at": [x, y], "url": tab.url, "title": tab.title, "tab_id": tab.tab_id}


def fill(ref: str, text: str = "", tab_id: str = "", clear: bool = True, submit: bool = False,
         slowly: bool = False, snapshot_after: bool = True) -> Dict[str, Any]:
    tab = _tab(tab_id)
    rect = tab.run_js(_rect_js(ref), as_expr=True)
    if not rect:
        raise ValueError(f"找不到 ref={ref}（先 browser_snapshot 取 ref）")
    _mouse(tab, float(rect["x"]), float(rect["y"]))
    if clear:
        tab.run_js(f"""(() => {{
          const el = {_ref_js(ref)};
          if (el) {{ el.focus(); el.select && el.select(); el.value = ''; }}
        }})()""", as_expr=True)
    if slowly:
        for char in str(text):
            tab.run_cdp("Input.insertText", text=char)
            time.sleep(0.02)
    else:
        tab.run_cdp("Input.insertText", text=str(text))
    if submit:
        tab.run_cdp("Input.dispatchKeyEvent", type="rawKeyDown", key="Enter", code="Enter",
                    windowsVirtualKeyCode=13, nativeVirtualKeyCode=13)
        tab.run_cdp("Input.dispatchKeyEvent", type="keyUp", key="Enter", code="Enter",
                    windowsVirtualKeyCode=13, nativeVirtualKeyCode=13)
    time.sleep(0.2)
    value_len = tab.run_js(
        f"""(() => {{ const el = {_ref_js(ref)}; return el ? String(el.value || '').length : -1; }})()""",
        as_expr=True)
    out = {"filled": ref, "value_len": value_len, "verified": value_len == len(str(text)),
           "url": tab.url, "tab_id": tab.tab_id}
    if snapshot_after:
        out["snapshot"] = snapshot_text(tab_id=tab.tab_id)
    return out


def press(key: str, ref: str = "", tab_id: str = "") -> Dict[str, Any]:
    tab = _tab(tab_id)
    if ref:
        rect = tab.run_js(_rect_js(ref), as_expr=True)
        if rect:
            _mouse(tab, float(rect["x"]), float(rect["y"]))
    tab.run_cdp("Input.dispatchKeyEvent", type="rawKeyDown", key=key)
    tab.run_cdp("Input.dispatchKeyEvent", type="keyUp", key=key)
    return {"pressed": key, "url": tab.url, "tab_id": tab.tab_id}


def hover(ref: str, tab_id: str = "", snapshot_after: bool = True) -> Dict[str, Any]:
    tab = _tab(tab_id)
    rect = tab.run_js(_rect_js(ref), as_expr=True)
    if not rect:
        raise ValueError(f"找不到 ref={ref}")
    tab.run_cdp("Input.dispatchMouseEvent", type="mouseMoved",
                x=float(rect["x"]), y=float(rect["y"]), button="none")
    out = {"hovered": ref, "url": tab.url, "tab_id": tab.tab_id}
    if snapshot_after:
        out["snapshot"] = snapshot_text(tab_id=tab.tab_id)
    return out


def select_option(ref: str, values: Optional[List[Any]] = None, tab_id: str = "",
                  by: str = "value") -> Dict[str, Any]:
    tab = _tab(tab_id)
    wanted = [str(v) for v in (values or [])]
    by = str(by or "value").lower()
    key = "label" if by in ("label", "text") else ("index" if by == "index" else "value")
    expr = f"""(() => {{
      const el = {_ref_js(ref)};
      if (!el) return {{ok: false, reason: 'no element'}};
      const key = {json.dumps(key)};
      const want = {json.dumps(wanted)};
      const opts = [...el.options];
      const hit = opts.filter((o, i) => key === 'index' ? want.includes(String(i)) : want.includes(String(o[key])));
      hit.forEach(o => {{ o.selected = true; }});
      el.dispatchEvent(new Event('input', {{bubbles: true}}));
      el.dispatchEvent(new Event('change', {{bubbles: true}}));
      return {{ok: hit.length > 0, selected: hit.map(o => o.value)}};
    }})()"""
    result = tab.run_js(expr, as_expr=True) or {}
    return {"ref": ref, **result, "url": tab.url, "tab_id": tab.tab_id}


def set_checked(ref: str, on: bool = True, tab_id: str = "") -> Dict[str, Any]:
    tab = _tab(tab_id)
    expr = f"""(() => {{
      const el = {_ref_js(ref)};
      if (!el) return {{ok: false, reason: 'no element'}};
      if (!!el.checked !== {str(bool(on)).lower()}) el.click();
      return {{ok: true, checked: !!el.checked}};
    }})()"""
    result = tab.run_js(expr, as_expr=True) or {}
    return {"ref": ref, **result, "url": tab.url, "tab_id": tab.tab_id}


def find(text: str = "", regex: str = "", tab_id: str = "", flags: str = "i") -> Dict[str, Any]:
    snap = snapshot_text(tab_id=tab_id)
    out = find_matches(str(snap.get("text") or ""), text=text, regex=regex, flags=flags)
    out["total_refs"] = snap.get("count", 0)
    return out


def wait_for(kind: str = "load", value: str = "", timeout: float = 10, tab_id: str = "") -> Dict[str, Any]:
    tab = _tab(tab_id)
    kind = str(kind or "load").lower()
    deadline = time.time() + max(0.1, float(timeout))
    while time.time() < deadline:
        try:
            if kind == "sleep":
                time.sleep(min(0.5, float(timeout)))
                return {"ok": True, "slept": timeout}
            if kind in ("selector", "ele", "element", "appear"):
                if tab.run_js(f"!!document.querySelector({json.dumps(value)})", as_expr=True):
                    return {"ok": True, "matched": value}
            elif kind in ("hidden", "disappear"):
                visible = tab.run_js(
                    f"(() => {{ const el = document.querySelector({json.dumps(value)}); "
                    "if (!el) return false; const r = el.getBoundingClientRect(); "
                    "const s = getComputedStyle(el); return r.width >= 2 && r.height >= 2 && "
                    "s.visibility !== 'hidden' && s.display !== 'none'; })()", as_expr=True)
                if not visible:
                    return {"ok": True, "matched": value}
            elif kind == "text":
                body = tab.run_js("document.body ? document.body.innerText : ''", as_expr=True) or ""
                if value and value in body:
                    return {"ok": True, "matched": value}
            elif kind == "url":
                href = tab.run_js("location.href", as_expr=True) or ""
                if value and value in str(href):
                    return {"ok": True, "matched": value}
            elif kind == "title":
                title = tab.run_js("document.title", as_expr=True) or ""
                if value and value in str(title):
                    return {"ok": True, "matched": value}
            else:
                if tab.run_js("document.readyState", as_expr=True) == "complete":
                    return {"ok": True, "ready": "complete"}
        except Exception:  # noqa: BLE001
            pass
        time.sleep(0.3)
    return {"ok": False, "timeout": timeout, "kind": kind, "value": value}


def tabs(action: str = "list", tab_id: str = "", url: str = "", index: Optional[int] = None,
         activate: bool = False) -> Dict[str, Any]:
    _ensure()
    act = str(action or "list").lower()
    if act == "list":
        pages = _targets()
        return {"count": len(pages),
                "tabs": [{"id": p.get("targetId"), "url": p.get("url"), "title": p.get("title")}
                         for p in pages]}
    if act == "new":
        previous = str(_STATE.get("current") or "")
        created = _cdp().call("Target.createTarget", {"url": url or "about:blank",
                                                      "background": not activate})
        target_id = created["targetId"]
        session = _attach(target_id, focus=bool(activate))
        if activate:
            _cdp().call("Page.bringToFront", session=session)
            _STATE["current"] = target_id
        elif previous:
            _STATE["current"] = previous
        else:
            _STATE["current"] = target_id
        return {"created": target_id, "url": url, "activated": bool(activate)}
    if act in ("close", "switch", "activate"):
        pages = _targets()
        target = tab_id
        if not target and index is not None and 0 <= int(index) < len(pages):
            target = pages[int(index)].get("targetId")
        if not target:
            raise ValueError("close/switch 需要 tab_id 或 index")
        if act == "close":
            _cdp().call("Target.closeTarget", {"targetId": target})
            _STATE["sessions"].pop(target, None)
            return {"closed": target}
        session = _attach(target)
        _cdp().call("Page.bringToFront", session=session)
        _STATE["current"] = target
        return {"activated": target}
    raise ValueError("action 只能是 list / new / close / switch / activate")


def cookies(tab_id: str = "", reveal: bool = False, action: str = "list",
            items: Optional[List[Dict]] = None) -> Dict[str, Any]:
    tab = _tab(tab_id)
    if str(action or "list").lower() in ("set", "import", "apply"):
        done, failed = 0, []
        for item in items or []:
            if not isinstance(item, dict) or not item.get("name"):
                failed.append({"name": "", "error": "缺少 name"})
                continue
            params = {k: item[k] for k in ("name", "value", "domain", "path", "url",
                                           "secure", "httpOnly") if item.get(k) is not None}
            expires = item.get("expires", item.get("expirationDate"))
            if expires is not None:
                try:
                    params["expires"] = float(expires)
                except (TypeError, ValueError):
                    pass
            same = str(item.get("sameSite") or "").lower()
            if same in ("no_restriction", "none"):
                params["sameSite"] = "None"
            elif same in ("lax", "strict"):
                params["sameSite"] = same.capitalize()
            try:
                result = tab.run_cdp("Network.setCookie", **params) or {}
                if result.get("success") is False:
                    failed.append({"name": params.get("name", ""), "error": "success=false"})
                else:
                    done += 1
            except Exception as exc:  # noqa: BLE001
                failed.append({"name": params.get("name", ""), "error": str(exc)[:120]})
        return {"set": done, "failed": failed[:10], "url": tab.url}
    rows = (tab.run_cdp("Network.getCookies", urls=[tab.url]) or {}).get("cookies") or []
    if not reveal:
        rows = [{k: (v[:8] + "…" + v[-6:] if k == "value" and isinstance(v, str) and len(v) > 24 else v)
                 for k, v in row.items()} for row in rows]
    return {"url": tab.url, "count": len(rows), "cookies": rows[:80]}


def screenshot(name: str = "", ref: str = "", full_page: bool = False, as_base64: bool = False,
               tab_id: str = "") -> Dict[str, Any]:
    tab = _tab(tab_id)
    params: Dict[str, Any] = {"format": "png"}
    if ref:
        rect = tab.run_js(_rect_js(ref), as_expr=True)
        if not rect:
            raise ValueError(f"找不到 ref={ref}（先 browser_snapshot 取 ref）")
        params["clip"] = {"x": max(0.0, float(rect.get("x", 0)) - float(rect.get("w", 0)) / 2),
                          "y": max(0.0, float(rect.get("y", 0)) - float(rect.get("h", 0)) / 2),
                          "width": max(1.0, float(rect.get("w", 1))),
                          "height": max(1.0, float(rect.get("h", 1))), "scale": 1}
    elif full_page:
        metrics = tab.run_cdp("Page.getLayoutMetrics") or {}
        size = metrics.get("cssContentSize") or metrics.get("contentSize") or {}
        if size:
            params["clip"] = {"x": 0, "y": 0, "width": size.get("width", 800),
                              "height": size.get("height", 600), "scale": 1}
    data = (tab.run_cdp("Page.captureScreenshot", **params) or {}).get("data") or ""
    if as_base64:
        return {"base64": data, "bytes": len(data) * 3 // 4}
    raw = __import__("base64").b64decode(data) if data else b""
    path = os.path.join(_dirs()["screenshots"], evidence_name(name or "cdp", tab.url, ".png"))
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as fh:
        fh.write(raw)
    return {"path": path, "bytes": len(raw), "url": tab.url}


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
            # Clerk 占位：表单刚提交，widget 还在挂载，等一拍再判。
            time.sleep(4)
            state = ch.settle(tab, timeout_s=float(_cfg().get("challenge_settle_s", 8) or 8))
        clicked: Dict[str, Any] = {}
        for attempt in range(4):
            # widget 从 soft 变 interactive 有延迟（实测 8–12s）：等它可见再点，别让 agent 自己重试。
            clicked = (ch.native_click_turnstile(tab) if act in ("click_native", "native")
                       else ch.click_turnstile(tab))
            if clicked.get("ok"):
                break
            time.sleep(2.5)
        if not clicked.get("ok"):
            # 不可见模式（invisible）没有可点的帧：显式 execute 一次，再交给 wait。
            try:
                tab.run_js("try { window.turnstile && turnstile.execute && turnstile.execute(); } catch (e) {}",
                           as_expr=True)
            except Exception:  # noqa: BLE001
                pass
        if wait_s > 0:
            # 不可见 widget（invisible/non-interactive）没有可点的帧，但会自己出 token：
            # 点不到也要等，别直接返回 soft。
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
    tab = _tab(tab_id)
    tab.run_cdp("Page.bringToFront")
    return {"ok": True, "tab_id": tab.tab_id}


def resize(width: int, height: int, tab_id: str = "") -> Dict[str, Any]:
    tab = _tab(tab_id)
    tab.run_cdp("Emulation.setDeviceMetricsOverride",
                width=int(width), height=int(height), deviceScaleFactor=1, mobile=False)
    return {"width": width, "height": height, "tab_id": tab.tab_id}


def emulate_media(media: str = "screen", features: Optional[List[str]] = None,
                  color_scheme: str = "", reduced_motion: str = "", tab_id: str = "",
                  colorScheme: str = "", reducedMotion: str = "") -> Dict[str, Any]:
    tab = _tab(tab_id)
    color_scheme = color_scheme or colorScheme
    reduced_motion = reduced_motion or reducedMotion
    items = []
    for feature in features or []:
        if isinstance(feature, dict):
            items.append({str(k): str(v) for k, v in feature.items()})
        elif ":" in str(feature):
            name, value = str(feature).split(":", 1)
            items.append({"name": name.strip(), "value": value.strip()})
    if color_scheme:
        items.append({"name": "prefers-color-scheme", "value": color_scheme})
    if reduced_motion:
        items.append({"name": "prefers-reduced-motion", "value": reduced_motion})
    tab.run_cdp("Emulation.setEmulatedMedia", media=media, features=items)
    return {"media": media, "features": items, "tab_id": tab.tab_id}


def add_init_js(script: str = "", tab_id: str = "", remove: bool = False) -> Dict[str, Any]:
    if not str(script or "").strip() and not remove:
        raise ValueError("script 不能为空（remove=true 时除外）")
    tab = _tab(tab_id)
    if remove:
        return {"removed": True, "note": "cdp 引擎不跟踪 scriptId，重开标签页即失效"}
    result = tab.run_cdp("Page.addScriptToEvaluateOnNewDocument", source=script or "")
    return {"script_id": result.get("identifier", ""), "tab_id": tab.tab_id}


def set_headers(headers: Dict[str, str], tab_id: str = "") -> Dict[str, Any]:
    tab = _tab(tab_id)
    clean = {str(k): str(v) for k, v in (headers or {}).items()}
    tab.run_cdp("Network.setExtraHTTPHeaders", headers=clean)
    return {"set": sorted(clean), "url": tab.url}


def storage_export(name: str = "", tab_id: str = "") -> Dict[str, Any]:
    tab = _tab(tab_id)
    data = tab.run_js("""(() => {
      const out = {ls: [], ss: [], err: ""};
      try { out.ls = Object.entries(localStorage); } catch (e) { out.err = String(e).slice(0, 120); }
      try { out.ss = Object.entries(sessionStorage); } catch (e) { out.err = out.err || String(e).slice(0, 120); }
      return out;
    })()""", as_expr=True) or {}
    cookies_rows = (tab.run_cdp("Network.getCookies", urls=[tab.url]) or {}).get("cookies") or []
    cookie_keys = ("name", "value", "domain", "path", "secure", "httpOnly", "sameSite", "expires")
    cookies_out = [{k: item[k] for k in cookie_keys if k in item and item[k] is not None}
                   for item in cookies_rows if isinstance(item, dict) and item.get("name")]
    try:
        user_agent = str(tab.run_js("navigator.userAgent", as_expr=True) or "")
    except Exception:  # noqa: BLE001
        user_agent = ""
    state = {"schema": "artex-browser-storage-state/1",
             "exported_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
             "url": tab.url, "origin": host_of(tab.url), "user_agent": user_agent,
             "cookies": cookies_out,
             "localStorage": data.get("ls") or [], "sessionStorage": data.get("ss") or [],
             "storage_error": str(data.get("err") or "")}
    path = os.path.join(_dirs()["states"],
                        evidence_name(name or "cdp", tab.url, ".storage_state.json"))
    os.makedirs(os.path.dirname(path), exist_ok=True)
    write_json(os.path.dirname(path), os.path.basename(path), state)
    return {"path": path, "cookies": len(state["cookies"]),
            "localStorage": len(state["localStorage"]),
            "sessionStorage": len(state["sessionStorage"]), "origin": tab.url}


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
    tab = _tab(tab_id)
    target = path or _pick_state(_dirs()["states"], name)
    if not target or not os.path.isfile(target):
        raise RuntimeError(f"找不到 storage_state 文件：{target or '(按 name 未匹配到)'}")
    state = json.loads(open(target, encoding="utf-8").read())
    notes: List[str] = []
    if state.get("url") and tab.url != state["url"]:
        try:
            tab.run_cdp("Page.navigate", url=state["url"])
            deadline = time.time() + float(_cfg().get("timeout_page_load", 30) or 30)
            while time.time() < deadline:
                time.sleep(0.2)
                if tab.run_js("document.readyState", as_expr=True) == "complete":
                    break
            tab.refresh()
        except Exception as exc:  # noqa: BLE001
            notes.append(f"预导航失败（仍尝试灌 cookie）: {exc}")
    applied = cookies(tab_id=tab.tab_id, action="set", items=state.get("cookies") or [])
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
                tab.run_js("(() => { window[%s].setItem(%s, %s); })()"
                           % (json.dumps(store), json.dumps(str(pair[0])),
                              json.dumps(str(pair[1]))), as_expr=True)
                ok += 1
            except Exception:  # noqa: BLE001
                continue
        counts[key] = ok
        if pairs and ok == 0:
            notes.append(f"{key} 一条都没写进去（多半是跨域，先导航到该源）")
    return {"cookies": applied.get("set", 0), "localStorage": counts["localStorage"],
            "sessionStorage": counts["sessionStorage"], "notes": notes,
            "source": target, "url": tab.url}


def requests_list(limit: int = 0, host: str = "", keyword: str = "", status: int = 0,
                  types: Optional[List[str]] = None, static: bool = False, filename: str = "",
                  tab_id: str = "", reveal: bool = False) -> Dict[str, Any]:
    _ensure_capture()
    bucket = _bucket(tab_id)
    items = [dict(bucket["rows"][rid]) for rid in bucket["order"] if rid in bucket["rows"]]
    rows = nc.filter_rows(items, limit=int(limit or _limit("capture_limit", 200)),
                          host=host, keyword=keyword, status=status or None,
                          types=types, static=static)
    out = {"count": len(rows), "table": nc.render_table(rows),
           "captured_total": len(items)}
    if filename:
        out["evidence_file"] = write_json(_dirs()["evidence"], filename, out)
    return out


def request_detail(index: int = 1, filename: str = "", tab_id: str = "", reveal: bool = False) -> Dict[str, Any]:
    _ensure_capture()
    bucket = _bucket(tab_id)
    items = [dict(bucket["rows"][rid]) for rid in bucket["order"] if rid in bucket["rows"]]
    try:
        pos = int(index) - 1
    except (TypeError, ValueError) as exc:
        raise ValueError(f"index 需为序号，收到 {index!r}") from exc
    if pos < 0 or pos >= len(items):
        raise IndexError(f"没有第 {index} 条留痕（当前 {len(items)} 条，先 browser_navigate 触发请求）")
    rid = bucket["order"][pos]
    meta = bucket["meta"].get(rid) or {}
    body = _fetch_body(rid, meta.get("session"))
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
    tab = _tab(tab_id)
    cleared = capture_clear(tab_id=tab.tab_id)["cleared"] if clear else 0
    _ensure_capture()
    tab.run_cdp("Network.enable")
    _bucket(tab.tab_id)["filters"] = {"targets": str(targets or ""), "res_type": str(res_type or ""),
                                      "method": str(method or "")}
    return {"listening": True, "cleared": cleared, "targets": targets,
            "resource_type": res_type, "method": method, "tab_id": tab.tab_id}


def capture_clear(tab_id: str = "") -> Dict[str, Any]:
    bucket = _bucket(tab_id)
    removed = len(bucket["order"])
    bucket["rows"] = {}
    bucket["order"] = []
    bucket["meta"] = {}
    return {"cleared": removed}


def _limit(key: str, fallback: int) -> int:
    try:
        return int(_cfg().get(key, fallback) or fallback)
    except (TypeError, ValueError):
        return fallback


def _ensure_capture() -> None:
    """开事件模式 + 装一次 Network 监听（重复调用无副作用）。"""
    cdp = _cdp()
    if hasattr(cdp, "start_events"):
        cdp.start_events()
    if _CAP["listener"] is None and hasattr(cdp, "add_listener"):
        _CAP["listener"] = _on_network_event
        cdp.add_listener(_CAP["listener"])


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


def _on_network_event(data: Dict[str, Any]) -> None:
    """读线程回调：只整理数据，不发 CDP 命令（发命令会等自己）。"""
    method = str(data.get("method") or "")
    params = data.get("params") or {}
    rid = params.get("requestId")
    if not rid:
        return
    tab_id = _tab_of_session(str(data.get("sessionId") or ""))
    bucket = _bucket(tab_id)
    if method == "Network.requestWillBeSent":
        request = params.get("request") or {}
        existing = bucket["rows"].get(rid)
        if existing is not None:
            # 重定向：同一个 requestId 再发一次，更新目标地址即可
            existing["url"] = str(request.get("url") or existing.get("url") or "")
            existing["host"] = nc.host_of(existing["url"])
            redirect = params.get("redirectResponse") or {}
            if redirect:
                existing["status"] = int(redirect.get("status") or 0)
                raw_redirect = redirect.get("headers") or {}
                existing["resp_headers"] = nc.redact_headers(raw_redirect)
                existing["_resp_headers_raw"] = dict(raw_redirect)
            return
        if not _wanted(str(request.get("method") or ""), str(request.get("url") or ""),
                       str(params.get("type") or ""), tab_id):
            return
        row = nc.make_row(len(bucket["order"]) + 1, str(request.get("method") or ""),
                          str(request.get("url") or ""), str(params.get("type") or ""),
                          0, False, "", request.get("headers") or {},
                          str(request.get("postData") or ""), {}, "")
        bucket["rows"][rid] = row
        bucket["order"].append(rid)
        bucket["meta"][rid] = {"session": data.get("sessionId"), "tab": tab_id}
        _trim_bucket(bucket)
        return
    row = bucket["rows"].get(rid)
    if row is None:
        return
    if method == "Network.responseReceived":
        response = params.get("response") or {}
        raw_headers = response.get("headers") or {}
        row["status"] = int(response.get("status") or 0)
        row["resp_headers"] = nc.redact_headers(raw_headers)
        row["_resp_headers_raw"] = dict(raw_headers)
        if params.get("type"):
            row["type"] = str(params.get("type"))
    elif method == "Network.loadingFailed":
        row["failed"] = True
        row["fail_info"] = str(params.get("errorText") or "")[:160]


def _fetch_body(request_id: str, session: Optional[str]) -> str:
    """取响应体：只在工具线程里调（读线程里调会死锁）。"""
    try:
        result = _cdp().call("Network.getResponseBody", {"requestId": request_id},
                             session=session, timeout=10)
    except Exception:  # noqa: BLE001
        return ""
    body = result.get("body") or ""
    if result.get("base64Encoded"):
        try:
            import base64

            body = base64.b64decode(body).decode("utf-8", "replace")
        except Exception:  # noqa: BLE001
            return ""
    return str(body)


def console_messages(level: str = "", limit: int = 50, all: bool = False, clear: bool = False,
                     filename: str = "", tab_id: str = "") -> Dict[str, Any]:
    return {"error": "cdp 引擎不读 console（需要 Runtime.enable，会留下可探测痕迹）",
            "capability": "console", "supported": False,
            "hint": "用 engine=patchright，或 browser_evaluate 读 window 上的错误收集器"}


def dialog(action: str = "accept", prompt_text: str = "", timeout: float = 0, tab_id: str = "") -> Dict[str, Any]:
    tab = _tab(tab_id)
    tab.run_cdp("Page.handleJavaScriptDialog", accept=(action != "dismiss"),
                promptText=prompt_text or "")
    return {"handled": action, "tab_id": tab.tab_id}


def live_view(action: str = "start", quality: int = 60, max_width: int = 1280,
              tab_id: str = "") -> Dict[str, Any]:
    global _LIVE_LISTENER
    act = str(action or "start").lower()
    if act in ("start", "on"):
        tab = _tab(tab_id)
        cdp = _cdp()
        cdp.start_events()
        if _LIVE_LISTENER is None:
            _LIVE_LISTENER = _on_screencast
            cdp.add_listener(_LIVE_LISTENER)
        session = tab.session

        def start() -> None:
            tab.run_cdp("Page.startScreencast", format="jpeg", quality=int(quality),
                        maxWidth=int(max_width), maxHeight=int(max_width * 9 // 16),
                        everyNthFrame=1)

        def stop() -> None:
            tab.run_cdp("Page.stopScreencast")

        def ack(session_id: Any) -> None:
            tab.run_cdp("Page.screencastFrameAck", sessionId=session_id)

        return {"live": _LIVE.start(tab.tab_id, start, stop, ack, quality=quality,
                                    max_width=max_width,
                                    port=int(_cfg().get("live_view_port", 0) or 0),
                                    url=tab.url)}
    if act in ("stop", "off"):
        if _LIVE_LISTENER is not None and _STATE.get("cdp") is not None:
            try:
                _STATE["cdp"].remove_listener(_LIVE_LISTENER)
            except Exception:  # noqa: BLE001
                pass
            _LIVE_LISTENER = None
        return {"live": _LIVE.stop()}
    if act in ("status", "state"):
        return {"live": _LIVE.status()}
    raise ValueError("action 只能是 start / stop / status")


def _on_screencast(data: Dict[str, Any]) -> None:
    if str(data.get("method") or "") != "Page.screencastFrame":
        return
    params = data.get("params") or {}
    _LIVE.on_frame(_LIVE.tab_id, params.get("data"), params.get("sessionId"))


def upload(paths: Optional[List[str]] = None, ref: str = "", tab_id: str = "") -> Dict[str, Any]:
    tab = _tab(tab_id)
    if not paths:
        raise ValueError("paths 不能为空")
    selector = _ref_selector(ref)
    if str(ref or "").strip().startswith(("xpath:", "//", "(//", "text:", "contain_text:")):
        tab.run_js("(() => { const el = %s; if (el) el.setAttribute('data-artex-upload', '1'); })()"
                   % _ref_js(ref), as_expr=True)
        selector = '[data-artex-upload="1"]'
    document = tab.run_cdp("DOM.getDocument", depth=1)
    root = (document.get("root") or {}).get("nodeId")
    node = tab.run_cdp("DOM.querySelector", nodeId=root, selector=selector) if ref else {}
    node_id = node.get("nodeId")
    if not node_id:
        raise ValueError(f"找不到 ref={ref}（先 browser_snapshot 取 ref）")
    tab.run_cdp("DOM.setFileInputFiles", files=[str(p) for p in paths], nodeId=node_id)
    return {"uploaded": list(paths), "ref": ref, "tab_id": tab.tab_id}


def drag(ref: str = "", to_ref: str = "", tab_id: str = "") -> Dict[str, Any]:
    tab = _tab(tab_id)
    script = """(() => {
      const src = %s;
      const dst = %s;
      if (!src || !dst) return {ok: false, reason: 'missing element'};
      const dt = new DataTransfer();
      const fire = (el, type) => el.dispatchEvent(new DragEvent(type, {bubbles: true, cancelable: true, dataTransfer: dt}));
      fire(src, 'dragstart'); fire(dst, 'dragenter'); fire(dst, 'dragover'); fire(dst, 'drop'); fire(src, 'dragend');
      return {ok: true};
    })()""" % (_ref_js(ref), _ref_js(to_ref))
    result = tab.run_js(script, as_expr=True) or {}
    return {"dragged": ref, "to": to_ref, **result, "tab_id": tab.tab_id}


def drop_on(ref: str = "", paths: Optional[List[str]] = None, text: str = "",
            tab_id: str = "") -> Dict[str, Any]:
    tab = _tab(tab_id)
    if paths:
        return upload(paths=paths, ref=ref, tab_id=tab.tab_id)
    script = """(() => {
      const el = %s;
      if (!el) return {ok: false, reason: 'missing element'};
      const dt = new DataTransfer();
      dt.setData('text/plain', %s);
      const fire = (type) => el.dispatchEvent(new DragEvent(type, {bubbles: true, cancelable: true, dataTransfer: dt}));
      fire('dragenter'); fire('dragover'); fire('drop');
      return {ok: true};
    })()""" % (_ref_js(ref), json.dumps(str(text or "")))
    result = tab.run_js(script, as_expr=True) or {}
    return {"dropped": ref, "text_len": len(str(text or "")), **result, "tab_id": tab.tab_id}


def update(**kwargs: Any) -> Dict[str, Any]:
    return {"ok": True, "engine": "cdp", "note": "cdp 引擎无持久状态需要更新"}


def get(*args: Any, **kwargs: Any) -> Dict[str, Any]:
    return status()


def __getattr__(name: str):
    """未实现的方法给明确错误，而不是 AttributeError 把 MCP 调用打崩。"""
    def _missing(*args: Any, **kwargs: Any) -> Dict[str, Any]:
        return {"error": f"cdp 引擎不支持 {name}", "capability": name,
                "hint": "用 engine=patchright 或 engine=chrome"}
    return _missing
