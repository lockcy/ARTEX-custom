# -*- coding: utf-8 -*-
"""会话状态导入导出（storage_state）：cookies + localStorage + sessionStorage。

对应 grokRegister-cpa 的 sso_to_auth_json.py 定位——一个可独立运行的导出器：
浏览器里登录一次 → 导出 json → protocol 引擎（curl_cffi）带着同一套凭据跑批量请求，
不必每轮都开浏览器。文件即凭据，全部落 .gitignore 的 storage_state/。
"""
from __future__ import annotations

import os
import time
from typing import Dict, List, Optional

from engines.common import host_of, slug, write_json

_COOKIE_KEYS = ("name", "value", "domain", "path", "secure", "httpOnly", "sameSite", "expires")


def _cookie_dicts(tab) -> List[dict]:
    raw = tab.cookies() or []
    out: List[dict] = []
    for item in raw:
        try:
            cookie = {k: item[k] for k in _COOKIE_KEYS if k in item and item[k] is not None}
        except (TypeError, KeyError):
            continue
        if cookie.get("name"):
            out.append(cookie)
    return out


def _storages(tab) -> Dict[str, List[list]]:
    """同源 localStorage/sessionStorage；跨域报错时给空表而不是崩。"""
    js = ("try { return {ls: Object.entries(localStorage), ss: Object.entries(sessionStorage)}; } "
          "catch (e) { return {ls: [], ss: [], err: String(e).slice(0,120)}; }")
    try:
        data = tab.run_js(js) or {}
    except Exception as exc:  # noqa: BLE001
        data = {"ls": [], "ss": [], "err": str(exc)[:120]}
    return {"localStorage": data.get("ls") or [],
            "sessionStorage": data.get("ss") or [],
            "error": data.get("err", "")}


def export_state(tab, url: Optional[str] = None) -> Dict:
    page_url = url or tab.url or ""
    storages = _storages(tab)
    return {
        "schema": "artex-browser-storage-state/1",
        "exported_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "url": page_url,
        "origin": host_of(page_url),
        "user_agent": _safe_attr(tab, "user_agent"),
        "cookies": _cookie_dicts(tab),
        "localStorage": storages["localStorage"],
        "sessionStorage": storages["sessionStorage"],
        "storage_error": storages["error"],
    }


def _safe_attr(obj, name: str) -> str:
    try:
        return str(getattr(obj, name) or "")
    except Exception:  # noqa: BLE001
        return ""


def save_state(tab, dirpath: str, name: str = "") -> Dict:
    """导出并写盘，返回 {path, state}。"""
    state = export_state(tab)
    stem = slug(name or state["origin"] or "session", 60)
    filename = f"{stem}_{time.strftime('%Y%m%d-%H%M%S')}.storage_state.json"
    path = write_json(dirpath, filename, state)
    return {"path": path, "state": state}


def apply_state(tab, state: Dict, navigate_first: bool = True) -> Dict:
    """把导出的状态灌回一个干净标签页。

    顺序很重要：先 navigate 到同源（localStorage 只在同源可写），再灌 storage。
    """
    cookies = state.get("cookies") or []
    applied = {"cookies": 0, "localStorage": 0, "sessionStorage": 0, "notes": []}

    if navigate_first and state.get("url"):
        try:
            tab.get(state["url"])
        except Exception as exc:  # noqa: BLE001
            applied["notes"].append(f"预导航失败（仍尝试灌 cookie）: {exc}")

    if cookies:
        try:
            tab.set.cookies(cookies)
            applied["cookies"] = len(cookies)
        except Exception as exc:  # noqa: BLE001
            applied["notes"].append(f"cookies 注入失败: {exc}")

    for key, js_store in (("localStorage", "localStorage"), ("sessionStorage", "sessionStorage")):
        pairs = state.get(key) or []
        ok = 0
        for pair in pairs:
            if not isinstance(pair, (list, tuple)) or len(pair) != 2:
                continue
            try:
                tab.run_js(f"return {js_store}.setItem(arguments[0], arguments[1]);",
                           str(pair[0]), str(pair[1]))
                ok += 1
            except Exception:  # noqa: BLE001
                continue
        applied[key] = ok
        if pairs and ok == 0:
            applied["notes"].append(f"{key} 一条都没写进去（多半是跨域，先导航到该源）")
    return applied


def load_state(path: str) -> Dict:
    import json

    with open(path, "r", encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, dict):
        raise ValueError("storage_state 文件顶层必须是对象")
    return data


def latest_state(dirpath: str, host: str = "") -> str:
    """按主机名找最近一次导出，找不到返回空串。"""
    if not os.path.isdir(dirpath):
        return ""
    needle = slug(host, 60).lower() if host else ""
    cands = [os.path.join(dirpath, n) for n in sorted(os.listdir(dirpath), reverse=True)
             if n.endswith(".storage_state.json")]
    for path in cands:
        if not needle or needle in os.path.basename(path).lower():
            return path
    return ""


def to_curl_cookies(state: Dict) -> Dict[str, str]:
    """转成 curl_cffi 可直接用的 name→value（同名保留域名更长的那条）。"""
    out: Dict[str, str] = {}
    for cookie in state.get("cookies") or []:
        name = str(cookie.get("name") or "")
        if name:
            out[name] = str(cookie.get("value") or "")
    for pair in state.get("localStorage") or []:
        if isinstance(pair, (list, tuple)) and len(pair) == 2:
            out.setdefault("ls:" + str(pair[0]), str(pair[1]))
    return out
