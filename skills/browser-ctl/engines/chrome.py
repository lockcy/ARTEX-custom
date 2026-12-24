# -*- coding: utf-8 -*-
"""chrome 引擎：DrissionPage 驱动本机 Chrome 的动作实现体。

所有方法返回**给 LLM 读的结构**（dict / 紧凑文本），体积受 config 的
snapshot_max_nodes / body_limit 约束，超限部分落盘 evidence/。
方法签名即 MCP 工具入参，mcp_server 只做映射，不重复实现。
"""
from __future__ import annotations

import os
import re
import time
from typing import Dict, List, Optional

import browser_session as bs
import challenge as ch
import net_capture as nc
import page_snapshot as ps
import session_store as ss
from config import load_config, resolve_dir
from engines import capabilities
from engines.common import clip, find_matches, is_blocked, normalize_url, write_json, evidence_name

NAME = "chrome"
CAPABILITIES = capabilities.CHROME


def supports(cap: str) -> bool:
    return capabilities.supports(CAPABILITIES, cap)


def _cfg() -> Dict:
    return bs.cfg() or load_config()


def _dirs() -> Dict[str, str]:
    cfg = _cfg()
    return {
        "evidence": resolve_dir(cfg, "evidence_dir", "evidence"),
        "screenshots": resolve_dir(cfg, "screenshot_dir", "screenshots"),
        "states": resolve_dir(cfg, "storage_state_dir", "storage_state"),
    }


def _activate_tab(tab) -> None:
    """让当前 tab 成为活动页：后台 tab 的 visibilityState 会影响 Turnstile/懒加载。"""
    try:
        browser_obj = bs.active_browser()
        if browser_obj is not None:
            browser_obj.activate_tab(tab.tab_id)
    except Exception:  # noqa: BLE001
        pass


def _tab(tab_id: Optional[str] = None):
    tab = bs.ensure_page(tab_id=tab_id)
    _apply_block_hosts(tab)
    _activate_tab(tab)
    return tab


def _apply_block_hosts(tab) -> None:
    hosts = _cfg().get("block_hosts") or []
    if not hosts:
        return
    try:
        tab.set.blocked_urls([f"*://{str(h).strip(' .*')}/*" for h in hosts if str(h).strip()])
    except Exception:  # noqa: BLE001
        pass


def _limit(key: str, fallback: int) -> int:
    try:
        return int(_cfg().get(key, fallback) or fallback)
    except (TypeError, ValueError):
        return fallback


def _settled_challenge(tab) -> Dict:
    """Clerk 的 captcha 容器在 doc_loaded 后还会晚几秒挂载，这里只对有相关脚本的页面等。"""
    seconds = _limit("challenge_settle_s", 8)
    return ch.settle(tab, timeout_s=seconds) if seconds > 0 else ch.detect(tab)


def status() -> Dict:
    info = bs.runtime_info()
    info["dirs"] = _dirs()
    info["captured"] = {t["tab_id"]: nc.count_for(t["tab_id"]) for t in bs.list_tabs()}
    return info


def _challenge_hint(state: Dict) -> str:
    kind = str(state.get("kind") or "none")
    if kind in ("slider_captcha", "interactive_captcha"):
        return ("滑块/点选验证码：先把窗口还原到桌面（browser_challenge 会自动做，必要时 browser_show），"
                "停止后台自动解，交给用户手动完成；完成后 browser_snapshot 继续。")
    if kind == "turnstile_widget":
        if state.get("cf_visible"):
            return ("Turnstile 可见：browser_turnstile click 只点一次可见 iframe；"
                    "5 分钟内提交，不要换代理/tab；仍无 token 再人工。")
        if state.get("cf_count"):
            return ("Turnstile iframe 已挂载，但处于隐藏态（1x1 / pointer-events:none / closed shadow DOM）："
                    "token 未生成时不要盲点；先 browser_turnstile wait 5–15s 或正常提交表单触发，"
                    "仍无 token 再 browser_show 转人工。")
        if state.get("needs_trigger"):
            return ("页面只有 #clerk-captcha 占位，Turnstile widget 尚未挂载："
                    "先完整填表并提交一次触发，再 browser_turnstile detect；不要空等。")
        return ("Turnstile：先 browser_turnstile wait 等 token；只有 cf_visible=true 时才 click 一次；"
                "5 分钟内提交，不要换代理/tab；仍无 token 再人工。")
    if kind == "cloudflare_interstitial":
        if state.get("cf_stuck"):
            if state.get("clicked"):
                return ("Turnstile 已点击但超时仍未通过（风险评分/自动化指纹）："
                        "不要再重复 click/refresh，browser_show 转人工或改用外部真实 Chrome attach。")
            return ("Turnstile 超时仍未通过：还没点过就先 browser_turnstile click 一次；"
                    "已点过仍失败不要再重复 click/refresh，browser_show 转人工或改用外部真实 Chrome attach。")
        if state.get("cf_visible"):
            return ("Cloudflare 整页挑战里有可见 Turnstile（interactive）：browser_turnstile click 点一次，"
                    "再 browser_turnstile wait 15–30s；不要连续 refresh。")
        return ("hard 整页 CF（无可见 Turnstile，靠 JS/指纹）：不要空等或反复 refresh；"
                "先从 browser_network_requests 找 API 源站直连（前端 CF 域不等于接口被拦），"
                "或 browser_show 后人工过一次。")
    return ("挑战页：先 browser_show 还原窗口（Turnstile 需要真实出帧与点击），"
            "人工过一次后 cf_clearance 会留在 profile 里，再重试导航")


def navigate(url: str, tab_id: str = "", snapshot: bool = True,
             capture: bool = True, wait_idle: bool = True) -> Dict:
    cfg = _cfg()
    target = normalize_url(url)
    if is_blocked(target, cfg.get("block_hosts")):
        raise RuntimeError(f"{target} 命中 block_hosts，已拒绝访问")

    tab = bs.ensure_page(tab_id=tab_id or None)
    _apply_block_hosts(tab)
    _activate_tab(tab)
    ps.forget(tab.tab_id)
    if capture:
        nc.ensure_listening(tab)

    started = time.monotonic()
    tab.get(target)
    if wait_idle:
        try:
            tab.wait.doc_loaded(timeout=_limit("timeout_page_load", 30))
        except Exception:  # noqa: BLE001
            pass

    out = {
        "engine": NAME,
        "url": tab.url,
        "title": tab.title,
        "tab_id": tab.tab_id,
        "elapsed_s": round(time.monotonic() - started, 2),
        "alert": bool(tab.states.has_alert),
    }
    if snapshot:
        snap = ps.take_snapshot(tab, max_nodes=_limit("snapshot_max_nodes", 400))
        out["snapshot"] = snap["text"]
        out["refs"] = snap["count"]
    if capture:
        nc.drain(tab, limit=_limit("capture_limit", 200))
        out["captured"] = nc.captured_count(tab)

    # 挑战与渲染健康：CF 拦截、Turnstile 挂件、屏外空白都在这一步给结论，
    # 避免上层把挑战页当正常页面抓接口，或者盲目重试。
    state = _settled_challenge(tab)
    if state.get("detected"):
        if (state.get("kind") in ("slider_captcha", "interactive_captcha", "hidden_blank")
                or cfg.get("auto_show_on_challenge", True)):
            out["window"] = bs.show_window()
        wait_s = int(cfg.get("challenge_wait_s", 20) or 0)
        # wait_clear 对可见 Turnstile 会立即返回 needs_click，不会空等 20 秒。
        clear = ch.wait_clear(tab, timeout_s=wait_s) if wait_s > 0 else state
        out["challenge"] = clear
        if clear.get("detected"):
            out["hint"] = _challenge_hint(clear)
        if clear.get("cleared") and snapshot:
            snap = ps.take_snapshot(tab, max_nodes=_limit("snapshot_max_nodes", 400))
            out["snapshot"] = snap["text"]
            out["refs"] = snap["count"]
    else:
        out["challenge"] = {"detected": False, "kind": "none"}
    out["render"] = ch.render_health(tab)
    return out


def challenge_state(wait_s: int = 0, show: bool = False, tab_id: str = "") -> Dict:
    """只看挑战与渲染状态；wait_s>0 时等它自行通过，show=true 先把窗口还原到桌面。

    滑块/点选一旦识别就强制还原窗口，不依赖调用方记得传 show：这类挑战必须在
    用户可见的窗口里完成，屏外后台硬解只会把时间烧光。
    """
    tab = _tab(tab_id or None)
    out: Dict = {"url": tab.url, "title": tab.title, "tab_id": tab.tab_id}
    state = _settled_challenge(tab)
    human_kind = state.get("kind") in ("slider_captcha", "interactive_captcha")
    if show or human_kind:
        out["window"] = bs.show_window()
    if state.get("detected") and int(wait_s or 0) > 0:
        state = ch.wait_clear(tab, timeout_s=int(wait_s))
    out["challenge"] = state
    out["render"] = ch.render_health(tab)
    if state.get("detected"):
        out["hint"] = _challenge_hint(state)
    return out


def turnstile(action: str = "detect", wait_s: int = 0, tab_id: str = "") -> Dict:
    """Turnstile 专用动作。

    detect：用 CDP 穿透 closed shadow DOM 找 iframe，返回 count/visible；
    click：CDP 点击可见 iframe；点击前自动激活 tab 并还原窗口；
    click_native：Windows 原生鼠标点击可见 iframe（真实 screenX/screenY）；
    wait：给 token 生成留时间，不自动 solver、不伪造 token。
    """
    tab = _tab(tab_id or None)
    action = str(action or "detect").strip().lower()
    out: Dict = {"action": action, "url": tab.url, "title": tab.title, "tab_id": tab.tab_id}
    if action in ("detect", "probe", "state"):
        state = _settled_challenge(tab)
        out["challenge"] = state
        out["grade"] = state.get("grade")
        out["cf"] = {"count": state.get("cf_count", 0),
                     "visible": state.get("cf_visible"),
                     "frames": state.get("cf_frames") or []}
        out["hint"] = _challenge_hint(state)
        out["render"] = ch.render_health(tab)
        return out
    if action in ("click", "tap", "click_native", "native"):
        state_before = _settled_challenge(tab)
        if state_before.get("cf_visible"):
            _activate_tab(tab)
            out["window"] = bs.show_window()
            time.sleep(0.2)
        if action in ("click_native", "native"):
            clicked = ch.native_click_turnstile(tab)
        else:
            clicked = ch.click_turnstile(tab)
        if wait_s > 0 and clicked.get("ok"):
            state = ch.wait_clear(tab, timeout_s=min(int(wait_s), 60), after_click=True)
            state["clicked"] = True
        else:
            state = ch.detect(tab)
        out["click"] = clicked
        out["challenge"] = state
        out["grade"] = state.get("grade")
        out["cf"] = {"count": state.get("cf_count", 0),
                     "visible": state.get("cf_visible"),
                     "frames": state.get("cf_frames") or []}
        out["hint"] = _challenge_hint(state)
        return out
    if action in ("wait", "solve"):
        timeout = int(wait_s or (_cfg().get("challenge_wait_s", 20) or 20))
        clear = ch.wait_clear(tab, timeout_s=timeout)
        out["challenge"] = clear
        if clear.get("detected"):
            out["hint"] = _challenge_hint(clear)
        return out
    raise ValueError("action 只能是 detect / click / click_native / wait")


def show_window(tab_id: str = "") -> Dict:
    """把浏览器窗口还原到桌面并置前（屏外/最小化窗口过不了交互式挑战）。"""
    tab = _tab(tab_id or None)
    out = bs.show_window()
    out["url"] = tab.url
    out["title"] = tab.title
    return out


def _resolve(tab, ref):
    if ref is None or str(ref).strip() == "":
        raise ValueError("必须给 ref（来自最近一次 snapshot）或选择器")
    locator = ps.locator_for(tab.tab_id, ref)
    ele = tab.ele(locator, timeout=_limit("timeout_base", 10))
    if not ele:
        hint = ps.describe(tab.tab_id, ref)
        raise RuntimeError(
            f"找不到元素 ref={ref}（定位符 {locator}）"
            + (f"；上次快照里它是 {hint.get('tag')}/{hint.get('name') or hint.get('text')}"
               if hint else "；请先 browser_snapshot 取新 ref（页面可能已跳转或重渲染）"))
    return ele


def snapshot(tab_id: str = "", max_nodes: int = 0, include_hidden: bool = False) -> Dict:
    tab = _tab(tab_id or None)
    snap = ps.take_snapshot(tab, max_nodes=int(max_nodes or _limit("snapshot_max_nodes", 400)),
                            include_hidden=bool(include_hidden))
    return {"url": tab.url, "title": tab.title, "tab_id": tab.tab_id,
            "refs": snap["count"], "snapshot": snap["text"],
            "dom_chars": len(tab.html or "")}


def click(ref: str, tab_id: str = "", by_js: bool = False, double: bool = False,
          button: str = "left", snapshot_after: bool = True) -> Dict:
    tab = _tab(tab_id or None)
    nc.ensure_listening(tab)
    ele = _resolve(tab, ref)
    before = tab.url
    if double:
        try:
            ele.click.multi(2)
        except Exception:  # noqa: BLE001
            ele.click(by_js=by_js)
            ele.click(by_js=by_js)
    elif button == "right":
        ele.click.right()
    elif button == "middle":
        ele.click.middle()
    else:
        ele.click(by_js=bool(by_js))
    try:
        tab.wait.doc_loaded(timeout=1.5)
    except Exception:  # noqa: BLE001
        pass
    out = {"clicked": str(ref), "url_before": before, "url_after": tab.url,
           "navigated": before != tab.url, "alert": bool(tab.states.has_alert)}
    if snapshot_after:
        snap = ps.take_snapshot(tab, max_nodes=_limit("snapshot_max_nodes", 400))
        out["snapshot"] = snap["text"]
    return out


KEY_ALIASES = {"ESC": "ESCAPE", "DEL": "DELETE", "PGUP": "PAGE_UP", "PGDN": "PAGE_DOWN",
               "RETURN": "ENTER", "SPACEBAR": "SPACE", "INS": "INSERT"}
_KEYS_CACHE: Dict = {}


def _keys():
    """Keys 在 4.1.x **不在顶层导出**（顶层只有 Chromium/ChromiumOptions/*Page），
    实际位置是 DrissionPage._functions.keys；两种位置各试一次并缓存。"""
    if "module" not in _KEYS_CACHE:
        try:
            from DrissionPage import Keys as module  # noqa: F401
        except ImportError:
            from DrissionPage._functions.keys import Keys as module
        _KEYS_CACHE["module"] = module
    return _KEYS_CACHE["module"]


def _key_token(name: str):
    keys = _keys()
    upper = str(name or "").strip().upper()
    if not upper:
        raise ValueError("key 不能为空")
    if len(upper) == 1:
        return upper
    for candidate in (upper, KEY_ALIASES.get(upper, "")):
        if candidate and hasattr(keys, candidate):
            return getattr(keys, candidate)
    known = [n for n in dir(keys) if n.isupper()][:16]
    raise ValueError(f"未知按键 {name!r}；可用常量如 {', '.join(known)}，或单个字符")


def fill(ref: str, value: str = "", tab_id: str = "", clear: bool = True,
         submit: bool = False, by_js: bool = False, slowly: bool = False,
         snapshot_after: bool = True) -> Dict:
    tab = _tab(tab_id or None)
    nc.ensure_listening(tab)
    ele = _resolve(tab, ref)
    text = "" if value is None else str(value)
    if slowly:
        if clear:
            ele.clear()
        for ch in text:
            ele.input(ch, clear=False)
    else:
        ele.input(text, clear=bool(clear), by_js=bool(by_js))
    submitted = "input-newline"
    if submit:
        try:
            ele.input("\n", clear=False)
        except Exception:  # noqa: BLE001
            try:
                tab.actions.type(_keys().ENTER)
                submitted = "actions-type-enter"
            except Exception:  # noqa: BLE001
                tab.run_js("var f=arguments[0]; if(f && f.form) f.form.submit();", ele)
                submitted = "form-submit"
    out = {"filled": str(ref), "length": len(text), "url": tab.url}
    if submit:
        out["submitted_via"] = submitted
    if snapshot_after:
        snap = ps.take_snapshot(tab, max_nodes=_limit("snapshot_max_nodes", 400))
        out["snapshot"] = snap["text"]
    return out


def press(key: str, ref: str = "", tab_id: str = "") -> Dict:
    tab = _tab(tab_id or None)
    token = _key_token(key)
    if ref:
        _resolve(tab, ref).focus()
    tab.actions.type(token)
    return {"pressed": str(key).strip().upper(), "url": tab.url, "title": tab.title}


def select_option(ref: str, values: List[str], tab_id: str = "", by: str = "value") -> Dict:
    tab = _tab(tab_id or None)
    ele = _resolve(tab, ref)
    picked = []
    for value in values or []:
        try:
            if by == "text":
                ele.select.by_text(str(value))
            elif by == "index":
                ele.select.by_index(int(value))
            else:
                ele.select.by_value(str(value))
            picked.append(str(value))
        except Exception as exc:  # noqa: BLE001
            return {"ref": str(ref), "picked": picked, "error": f"{value} 选择失败: {exc}",
                    "options": _option_texts(ele)}
    return {"ref": str(ref), "picked": picked, "options": _option_texts(ele)}


def _option_texts(ele) -> List[str]:
    try:
        return [str(o.text).strip()[:40] for o in (ele.select.options or [])][:20]
    except Exception:  # noqa: BLE001
        return []


def set_checked(ref: str, on: bool = True, tab_id: str = "", by_js: bool = False) -> Dict:
    tab = _tab(tab_id or None)
    ele = _resolve(tab, ref)
    ele.check(uncheck=not on, by_js=bool(by_js))
    return {"ref": str(ref), "checked": bool(on), "confirm": bool(ele.states.is_checked)}


def hover(ref: str, tab_id: str = "", snapshot_after: bool = True) -> Dict:
    tab = _tab(tab_id or None)
    ele = _resolve(tab, ref)
    ele.hover()
    out = {"hovered": str(ref), "url": tab.url}
    if snapshot_after:
        snap = ps.take_snapshot(tab, max_nodes=_limit("snapshot_max_nodes", 400))
        out["snapshot"] = snap["text"]
    return out


def upload(paths: List[str], ref: str = "", tab_id: str = "") -> Dict:
    """DrissionPage 方式：先声明待上传文件，再点触发上传的元素。"""
    tab = _tab(tab_id or None)
    clean = [p for p in paths or [] if p and os.path.exists(p)]
    missing = [p for p in paths or [] if p and not os.path.exists(p)]
    if not clean:
        raise ValueError(f"没有可上传的文件（不存在：{missing}）")
    tab.set.upload_files(clean)
    if ref:
        _resolve(tab, ref).click()
    try:
        tab.wait.upload_paths_inputted(timeout=10)
    except Exception:  # noqa: BLE001
        pass
    return {"uploaded": clean, "missing": missing,
            "pending": list(getattr(tab, "upload_list", []) or [])}


def evaluate(script: str, tab_id: str = "", args: Optional[List] = None,
             as_expr: bool = False) -> Dict:
    tab = _tab(tab_id or None)
    text = str(script or "").strip()
    if not text:
        raise ValueError("script 不能为空")
    limit = _limit("body_limit", 20000)
    first_exc: Optional[BaseException] = None
    try:
        value = tab.run_js(text, *(args or []), as_expr=bool(as_expr))
    except Exception as exc:  # noqa: BLE001
        first_exc = exc
        try:
            value = tab.run_async_js(text, *(args or []))
        except Exception as exc2:  # noqa: BLE001
            raise RuntimeError(
                f"JS 执行失败（同步）：{exc!r}；异步回退也失败：{exc2!r}；"
                f"脚本前 80 字：{text[:80]!r}") from exc2
        if value is None:
            state = ch.detect(tab)
            ctx = f"；当前页面疑似挑战：{state.get('kind')}" if state.get("detected") else ""
            raise RuntimeError(
                f"JS 执行失败（同步异常 {first_exc!r}，异步回退返回 None）{ctx}；"
                f"脚本前 80 字：{text[:80]!r}") from first_exc
    preview, truncated = clip(value, limit)
    out = {"type": type(value).__name__, "value": preview, "truncated": truncated}
    if truncated:
        out["evidence_file"] = write_json(_dirs()["evidence"],
                                          evidence_name("js", tab.url),
                                          {"url": tab.url, "script": text, "value": value})
    return out


def find(text: str = "", regex: str = "", tab_id: str = "", flags: str = "i") -> Dict:
    """在最新快照文本里按文本/正则过滤。"""
    tab = _tab(tab_id or None)
    snap = ps.take_snapshot(tab, max_nodes=_limit("snapshot_max_nodes", 400))
    out = find_matches(snap["text"], text=text, regex=regex, flags=flags)
    out["total_refs"] = snap["count"]
    return out


def wait_for(kind: str, value: str = "", timeout: float = 10, tab_id: str = "") -> Dict:
    tab = _tab(tab_id or None)
    kind = str(kind or "load").lower()
    try:
        to = float(timeout)
    except (TypeError, ValueError):
        to = 10.0
    if kind in ("load", "doc", "loaded"):
        tab.wait.doc_loaded(timeout=to)
    elif kind in ("url",):
        tab.wait.url_change(value, timeout=to)
    elif kind in ("title",):
        tab.wait.title_change(value, timeout=to)
    elif kind in ("ele", "element", "appear"):
        tab.wait.ele_displayed(ps.locator_for(tab.tab_id, value), timeout=to)
    elif kind in ("hidden", "disappear"):
        tab.wait.ele_hidden(ps.locator_for(tab.tab_id, value), timeout=to)
    elif kind in ("alert",):
        tab.wait.alert_closed(timeout=to)
    elif kind in ("downloads",):
        tab.wait.downloads_done(timeout=to)
    elif kind in ("sleep", "time"):
        time.sleep(min(to, 60))
    else:
        raise ValueError(f"未知 kind={kind}（load/url/title/ele/hidden/alert/downloads/sleep）")
    return {"waited": kind, "value": value, "url": tab.url, "title": tab.title}


def screenshot(name: str = "", ref: str = "", full_page: bool = False,
               as_base64: bool = False, tab_id: str = "") -> Dict:
    """注意：DrissionPage 的 name 不带扩展名时默认存 .jpg，这里强制补 .png。"""
    tab = _tab(tab_id or None)
    stem = os.path.splitext(str(name or ""))[0] or time.strftime("shot_%Y%m%d-%H%M%S")
    filename = stem + ".png"
    if ref:
        ele = _resolve(tab, ref)
        path = ele.get_screenshot(path=_dirs()["screenshots"], name=filename,
                                 as_base64=bool(as_base64) or None)
    else:
        path = tab.get_screenshot(path=_dirs()["screenshots"], name=filename,
                                  full_page=bool(full_page),
                                  as_base64=bool(as_base64) or None)
    out = {"screenshot": path}
    if not as_base64 and isinstance(path, str):
        out["exists"] = os.path.isfile(path)
        out["bytes"] = os.path.getsize(path) if out["exists"] else 0
    return out


def tabs(action: str = "list", tab_id: str = "", url: str = "",
         index: Optional[int] = None, activate: bool = False) -> Dict:
    browser_obj = bs.active_browser()
    if browser_obj is None:
        return {"action": action, "tabs": [], "note": "浏览器未启动"}
    act = str(action or "list").lower()
    if act == "list":
        return {"action": "list", "tabs": bs.list_tabs(), "count": len(browser_obj.tab_ids)}
    if act == "new":
        max_tabs = _limit("max_tabs", 10)
        if len(browser_obj.tab_ids) >= max_tabs:
            raise RuntimeError(f"已达 max_tabs={max_tabs}，先关掉不用的标签")
        previous = browser_obj.latest_tab.tab_id if browser_obj.tab_ids else ""
        tab = browser_obj.new_tab(url if url else None)
        if not activate and previous:
            # 默认后台建页：不抢用户/agent 当前正在看的标签
            try:
                browser_obj.activate_tab(previous)
            except Exception:  # noqa: BLE001
                pass
        return {"action": "new", "tab_id": tab.tab_id, "url": tab.url,
                "activated": bool(activate), "tabs": bs.list_tabs()}
    ids = list(browser_obj.tab_ids)
    if act in ("select", "activate"):
        target = tab_id
        if not target and index is not None:
            if index < 0 or index >= len(ids):
                raise RuntimeError(f"index={index} 越界（当前 {len(ids)} 个标签）")
            target = ids[index]
        tab = browser_obj.get_tab(target) if target else browser_obj.latest_tab
        browser_obj.activate_tab(tab.tab_id)
        return {"action": "select", "tab_id": tab.tab_id, "url": tab.url, "title": tab.title}
    if act == "close":
        target = tab_id
        if not target and index is not None:
            if index < 0 or index >= len(ids):
                raise RuntimeError(f"index={index} 越界（当前 {len(ids)} 个标签）")
            target = ids[index]
        target = target or browser_obj.latest_tab.tab_id
        try:
            browser_obj.get_tab(target).close()
        except Exception as exc:  # noqa: BLE001
            raise RuntimeError(f"关闭标签失败: {exc}") from exc
        ps.forget(target)
        return {"action": "close", "closed": target, "tabs": bs.list_tabs()}
    raise ValueError("action 取 list/new/select/close")


def back(tab_id: str = "") -> Dict:
    tab = _tab(tab_id or None)
    tab.back()
    snap = ps.take_snapshot(tab, max_nodes=_limit("snapshot_max_nodes", 400))
    return {"url": tab.url, "title": tab.title, "snapshot": snap["text"]}


def refresh(tab_id: str = "", snapshot: bool = True) -> Dict:
    tab = _tab(tab_id or None)
    tab.refresh()
    out = {"url": tab.url, "title": tab.title}
    if snapshot:
        snap = ps.take_snapshot(tab, max_nodes=_limit("snapshot_max_nodes", 400))
        out["snapshot"] = snap["text"]
    return out


def html(tab_id: str = "", selector: str = "", as_text: bool = False) -> Dict:
    tab = _tab(tab_id or None)
    limit = _limit("body_limit", 20000)
    if selector:
        ele = _resolve(tab, selector)
        body = ele.inner_html if not as_text else (ele.text or "")
    elif as_text:
        body = tab.run_js("return document.body.innerText;") or ""
    else:
        body = tab.html or ""
    preview, truncated = clip(body, limit)
    out = {"url": tab.url, "chars": len(body), "content": preview, "truncated": truncated}
    if truncated:
        out["evidence_file"] = write_json(_dirs()["evidence"], evidence_name("html", tab.url),
                                          {"url": tab.url, "html": body})
    return out


def set_headers(headers: Dict, tab_id: str = "") -> Dict:
    tab = _tab(tab_id or None)
    clean = {str(k): str(v) for k, v in (headers or {}).items()}
    tab.set.headers(clean)
    return {"set": sorted(clean), "url": tab.url}


_COOKIE_SET_KEYS = ("name", "value", "domain", "path", "url", "secure", "httpOnly", "sameSite")
_SAMESITE = {"no_restriction": "None", "none": "None", "lax": "Lax", "strict": "Strict"}


def _cookie_params(item: Dict) -> Dict:
    """把扩展 chrome.cookies 的字段名翻成 CDP Network.setCookie 的入参。"""
    params = {k: item[k] for k in _COOKIE_SET_KEYS if item.get(k) is not None}
    expires = item.get("expires", item.get("expirationDate"))
    if expires is not None:
        try:
            params["expires"] = float(expires)
        except (TypeError, ValueError):
            pass
    same = str(item.get("sameSite") or "").strip().lower()
    if same in _SAMESITE:
        params["sameSite"] = _SAMESITE[same]
    elif "sameSite" in params:
        params.pop("sameSite")
    return params


def _cookies_set(tab, items: List[Dict]) -> Dict:
    """把外部 cookie jar 灌进当前实例：多实例共用一份登录态，不碰 Chrome 的 ABE 密文。"""
    done, failed = 0, []
    for item in items or []:
        if not isinstance(item, dict) or not item.get("name"):
            failed.append({"name": str((item or {}).get("name") or ""), "error": "缺少 name"})
            continue
        params = _cookie_params(item)
        try:
            result = tab.run_cdp("Network.setCookie", **params) or {}
        except Exception as exc:  # noqa: BLE001
            failed.append({"name": params.get("name", ""), "error": str(exc)[:120]})
            continue
        if result.get("success") is False:
            failed.append({"name": params.get("name", ""), "error": "success=false"})
        else:
            done += 1
    return {"set": done, "failed": failed[:10], "url": getattr(tab, "url", "")}


def cookies(tab_id: str = "", reveal: bool = False, action: str = "list",
            items: Optional[List[Dict]] = None) -> Dict:
    tab = _tab(tab_id or None)
    if str(action or "list").strip().lower() in ("set", "import", "apply"):
        return _cookies_set(tab, items or [])
    rows = ss.export_state(tab)["cookies"]
    if not reveal:
        for item in rows:
            if len(str(item.get("value", ""))) > 24:
                item["value"] = str(item["value"])[:8] + "…" + str(item["value"])[-6:] + "（已缩略）"
    return {"count": len(rows), "cookies": rows[:80]}


def storage_export(name: str = "", tab_id: str = "") -> Dict:
    tab = _tab(tab_id or None)
    saved = ss.save_state(tab, _dirs()["states"], name=name)
    state = saved["state"]
    return {"path": saved["path"], "cookies": len(state["cookies"]),
            "localStorage": len(state["localStorage"]),
            "origin": state["origin"], "storage_error": state["storage_error"]}


def storage_apply(path: str = "", name: str = "", tab_id: str = "") -> Dict:
    states = _dirs()["states"]
    target = path or ss.latest_state(states, name)
    if not target or not os.path.isfile(target):
        raise RuntimeError(f"找不到 storage_state 文件：{target or '(按 name 未匹配到)'}")
    tab = _tab(tab_id or None)
    applied = ss.apply_state(tab, ss.load_state(target))
    applied["source"] = target
    return applied


def requests_list(limit: int = 0, host: str = "", keyword: str = "", status: int = 0,
                  types: Optional[List[str]] = None, static: bool = False,
                  filename: str = "", tab_id: str = "", reveal: bool = False) -> Dict:
    tab = _tab(tab_id or None)
    nc.ensure_listening(tab)
    rows = nc.rows(tab, limit=int(limit or _limit("capture_limit", 200)), host=host,
                   keyword=keyword, status=status or None,
                   types=None if static else (types or _cfg().get("capture_types")),
                   static=static)
    out = {"count": len(rows), "table": nc.render_table(rows),
           "captured_total": nc.captured_count(tab)}
    if filename:
        out["evidence_file"] = write_json(_dirs()["evidence"], filename, out)
    return out


def request_detail(index: int, filename: str = "", tab_id: str = "",
                   reveal: bool = False) -> Dict:
    tab = _tab(tab_id or None)
    out = nc.detail(tab, int(index), body_limit=_limit("body_limit", 20000),
                    evidence_dir=_dirs()["evidence"], reveal=reveal)
    if filename:
        out["evidence_file"] = write_json(_dirs()["evidence"], filename, out)
    return out


def capture_start(targets: str = "", res_type: str = "", method: str = "",
                  clear: bool = False, tab_id: str = "") -> Dict:
    tab = _tab(tab_id or None)
    cleared = nc.clear(tab) if clear else 0
    fresh = nc.ensure_listening(tab, targets=targets, res_type=res_type or None,
                                method=method or None)
    return {"listening": True, "restarted": fresh, "cleared": cleared,
            "targets": targets, "tab_id": tab.tab_id}


def capture_clear(tab_id: str = "") -> Dict:
    tab = _tab(tab_id or None)
    return {"cleared": nc.clear(tab)}


def close() -> Dict:
    """收尾：关浏览器；临时 profile 删除，持久/槽位 profile 保留。"""
    info = bs.runtime_info()
    bs.stop_browser()
    return {"stopped": True, "was": info}


def restart() -> Dict:
    bs.restart_browser()
    return bs.runtime_info()


def page_text(tab_id: str = "") -> Dict:
    tab = _tab(tab_id or None)
    body = tab.run_js("return document.body.innerText;") or ""
    preview, truncated = clip(body, _limit("body_limit", 20000))
    return {"url": tab.url, "chars": len(body), "text": preview, "truncated": truncated}


_INIT_JS: Dict[str, List[str]] = {}


def add_init_js(script: str = "", tab_id: str = "", remove: bool = False) -> Dict:
    """document-start 注入：在页面任何脚本之前跑，等价旧 preload.js 的注入时机。

    用于 stub 登录/权限 bootstrap、装 fetch/XHR hook、观察 SPA 路由。
    Chrome 侧按标签页记 script_id，remove=true 可撤。
    """
    tab = _tab(tab_id or None)
    key = str(tab.tab_id)
    if remove:
        ids = _INIT_JS.pop(key, [])
        done = 0
        for sid in ids:
            try:
                tab.remove_init_js(sid)
                done += 1
            except Exception:  # noqa: BLE001
                continue
        return {"removed": done, "tab_id": key}

    text = str(script or "").strip()
    if not text:
        raise ValueError("script 不能为空（或传 remove=true 撤销）")
    try:
        sid = tab.add_init_js(text)
    except Exception as exc:  # noqa: BLE001
        raise RuntimeError(f"注入失败: {type(exc).__name__}: {exc}") from exc
    _INIT_JS.setdefault(key, []).append(str(sid))
    return {"injected": True, "script_id": str(sid), "tab_id": key,
            "chars": len(text),
            "note": "对**后续每次导航**生效；当前页要生效请 browser_refresh"}


def drag(source: str, target: str, tab_id: str = "") -> Dict:
    """元素 → 元素拖拽（等价旧 browser_drag）。"""
    tab = _tab(tab_id or None)
    src = _resolve(tab, source)
    dst = _resolve(tab, target)
    how = "ele.drag_to"
    err = ""
    try:
        src.drag_to(dst)
    except Exception as exc:  # noqa: BLE001
        # 退化成真实鼠标轨迹：按住 → 移动 → 释放
        how = "actions hold/move/release"
        err = f"{type(exc).__name__}: {exc}"
        actions = tab.actions
        actions.hold(src)
        actions.move_to(dst, duration=0.5)
        actions.release(dst)
    out = {"dragged": f"{source} -> {target}", "via": how, "url": tab.url, "title": tab.title}
    if err:
        out["note"] = f"drag_to 失败，已退化鼠标轨迹：{err}"
    return out


def drop_on(target: str, paths=None, text: str = "", tab_id: str = "") -> Dict:
    """向元素拖入文件/文本（DrissionPage actions.drag_in，走 CDP 原生 drop）。"""
    tab = _tab(tab_id or None)
    dst = _resolve(tab, target)
    given = [str(p) for p in (paths or []) if str(p or "").strip()]
    files = [p for p in given if os.path.exists(p)]
    missing = [p for p in given if not os.path.exists(p)]
    body = str(text or "")
    if not files and not body:
        raise ValueError("paths 与 text 至少给一个（paths 必须是本机已存在的绝对路径）")
    try:
        tab.actions.drag_in(dst, files=files or None, text=body or None)
    except Exception as exc:  # noqa: BLE001
        raise RuntimeError(f"拖放失败: {type(exc).__name__}: {exc}") from exc
    return {"dropped_on": str(target), "files": files, "missing": missing,
            "text_len": len(body), "url": tab.url}

def open_browser(url: str = "", snapshot: bool = True) -> Dict:
    """拉起独立 Chrome（惰性；已有实例则复用）。"""
    if bs.active_browser() is None:
        bs.start_browser()
    info = bs.runtime_info()
    try:
        import connectivity

        info["checks"] = connectivity.format_check_results(
            connectivity.run_connectivity_checks(bs.cfg() or load_config()))
    except Exception:  # noqa: BLE001
        pass
    if url:
        info["navigate"] = navigate(url, snapshot=snapshot)
    return info


def dialog(action: str = "accept", prompt_text: str = "", timeout: float = 5,
           tab_id: str = "") -> Dict:
    tab = _tab(tab_id or None)
    accept = str(action or "accept").lower() != "dismiss"
    tab.handle_alert(accept=accept, send=prompt_text or None, timeout=float(timeout) or 5)
    return {"dialog": "accepted" if accept else "dismissed",
            "has_alert": bool(tab.states.has_alert)}


def resize(width: int = 1280, height: int = 900, tab_id: str = "") -> Dict:
    tab = _tab(tab_id or None)
    tab.set.window.size(int(width), int(height))
    return {"resized": [int(width), int(height)], "url": tab.url}


def emulate_media(media: str = "no-preference", features=None, color_scheme: str = "",
                  reduced_motion: str = "", tab_id: str = "") -> Dict:
    tab = _tab(tab_id or None)
    items = []
    for item in features or []:
        if isinstance(item, dict):
            items.append({str(k): str(v) for k, v in item.items()})
    for name, value in (("prefers-color-scheme", color_scheme),
                        ("prefers-reduced-motion", reduced_motion)):
        if value:
            items.append({"name": name, "value": value})
    try:
        if items:
            tab.run_cdp("Emulation.setEmulatedMedia", media=media, features=items)
        else:
            tab.run_cdp("Emulation.setEmulatedMedia", media=media)
    except Exception as exc:  # noqa: BLE001
        raise RuntimeError(f"媒体仿真不可用（CDP 未接受）: {exc}") from exc
    return {"media": media, "features": items}


def console_messages(level: str = "", limit: int = 50, all: bool = False,
                     clear: bool = False, filename: str = "", tab_id: str = "") -> Dict:
    tab = _tab(tab_id or None)
    try:
        messages = list(tab.console.messages or [])
    except Exception as exc:  # noqa: BLE001
        raise RuntimeError(f"读取 console 失败（先 browser_console_messages 之前需已 start）: {exc}") from exc
    rows = []
    for item in messages:
        if not isinstance(item, dict):
            rows.append({"text": str(item)[:200]})
            continue
        if level and not all and str(item.get("level", "")).lower() != level.lower():
            continue
        rows.append({k: str(v)[:200] for k, v in item.items() if k in ("level", "text", "url")})
    if clear:
        tab.console.clear()
    out = {"count": len(rows), "messages": rows if all else rows[-max(1, int(limit)):]}
    if filename:
        out["evidence_file"] = write_json(_dirs()["evidence"], filename, out)
    return out


def click_at(x: float, y: float, button: str = "left", double: bool = False,
             tab_id: str = "") -> Dict:
    """按视口坐标点击（DrissionPage 走 CDP 派发，不动系统光标）。"""
    tab = _tab(tab_id or None)
    point = {"x": float(x), "y": float(y)}
    for kind, extra in (("mouseMoved", {"buttons": 0}),
                        ("mousePressed", {"button": button, "buttons": 1,
                                          "clickCount": 2 if double else 1}),
                        ("mouseReleased", {"button": button, "buttons": 0,
                                           "clickCount": 2 if double else 1})):
        tab.run_cdp("Input.dispatchMouseEvent", type=kind, x=point["x"], y=point["y"], **extra)
    return {"clicked_at": point, "url": tab.url}


def live_view(action: str = "start", quality: int = 60, max_width: int = 1280,
              tab_id: str = "") -> Dict:
    raise RuntimeError("实时画面需要 engine=patchright 或 engine=cdp（CDP screencast 推帧）；"
                       "chrome 模式请用 browser_take_screenshot 轮询")
