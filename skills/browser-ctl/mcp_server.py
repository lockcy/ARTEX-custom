# -*- coding: utf-8 -*-
"""ARTEX 浏览器 MCP 服务器（stdio）。

主程序，对应 grokRegister-cpa 里 grok_register_ttk.py 的位置：
薄壳 start-mcp.cmd 用 `python.exe mcp_server.py` 拉起来，参数原样透传。

协议：MCP stdio = **换行分隔的 JSON-RPC 2.0**（不是 LSP 的 Content-Length 帧）。
ARTEX 侧已实测支持 2025-06-18 与 2024-11-05，工具名会被拼成 `mcp__browser-ctl__<name>`，
所以这里的工具名与既有 25 个调用名**保持一致**，agent 已学的调用名不失效。

纪律：stdout 只走协议帧，日志一律 stderr（否则 ARTEX 的 JSON 解码会炸）。
"""
from __future__ import annotations

import atexit
import datetime
import json
import os
import sys
from typing import Any, Dict, List, Optional, Tuple

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import browser_session as bs  # noqa: E402
import config as config_mod  # noqa: E402
import connectivity  # noqa: E402
import engines  # noqa: E402
import slot as slot_mod  # noqa: E402
from config import load_config  # noqa: E402
E = engines.get_engine("patchright")  # 运行时按 config.engine 切换（见 _set_engine）
from engines import capabilities as caps  # noqa: E402
from engines import protocol as P  # noqa: E402
from engines.common import write_json  # noqa: E402

SERVER_NAME = "browser-ctl"
SERVER_VERSION = "2.0.0"
PREFERRED_PROTOCOL = "2025-06-18"
SUPPORTED_PROTOCOLS = {"2025-06-18", "2024-11-05"}
BLOCKED_MARKERS = ("cf-chl", "just a moment", "enable javascript", "attention required",
                   "checking your browser", "verifyyourown", "captcha")


def _engine_status() -> Dict:
    """扩展引擎支持 probe（短探测，不拉浏览器）；chrome 引擎没有这个参数。"""
    try:
        return E.status(probe=True)
    except TypeError:
        return E.status()


_PROXIES: Dict[str, Any] = {}


def _engine_name_of(engine) -> str:
    name = getattr(engine, "engine_name", "")
    if isinstance(name, str) and name:
        return name
    return str(getattr(engine, "__name__", "unknown")).rsplit(".", 1)[-1]


def _engine_name() -> str:
    """当前生效的引擎名。

    注意：引擎模块有 `__getattr__` 兜底（未知方法返回错误函数），所以不能直接
    `getattr(E, "engine_name")` 判真假——模块上拿到的是那个兜底函数。
    """
    return _engine_name_of(E)


def _engine_for(name: str):
    """按名字取引擎：浏览器引擎走槽位代理（同槽位复用），协议引擎在进程内。"""
    key = engines.resolve(name)
    if key == "protocol":
        return engines.get_engine("protocol")
    if key == "hybrid":
        key = engines.hybrid_fallback(
            engines.resolve((bs.cfg() or load_config()).get("engine", "patchright")))
    if key not in _PROXIES:
        task, identity = CONFIG_STATE.get("slot") or ("", "")
        _PROXIES[key] = engines.proxy_for(key, bs.cfg() or load_config(), log=log,
                                          task=task, identity=identity)
    return _PROXIES[key]


def _set_engine(name: str) -> None:
    """按 config.engine 选后端：浏览器引擎跑在槽位守护进程里，协议引擎留在本进程。"""
    global E
    _PROXIES.clear()
    E = _engine_for(name)
    log(f"引擎={_engine_name()}（config.engine={name}，槽位={_slot_info().get('key', '-')}）")


CONFIG_STATE: Dict[str, Any] = {"explicit": "", "stamp": (), "loaded_at": "",
                                "engine": "patchright", "slot": ("", "")}


def _now() -> str:
    return datetime.datetime.now().astimezone().isoformat(timespec="seconds")


def _config_files() -> List[str]:
    """参与合并的配置文件（顺序即优先级：example → config.json → --config=）。"""
    return [path for path in (config_mod.EXAMPLE_FILE, config_mod.CONFIG_FILE,
                              CONFIG_STATE["explicit"]) if path]


def _config_stamp() -> Tuple[Tuple[str, float, int], ...]:
    stamp = []
    for path in _config_files():
        try:
            stat = os.stat(path)
            stamp.append((path, round(stat.st_mtime, 3), stat.st_size))
        except OSError:
            stamp.append((path, 0.0, 0))
    return tuple(stamp)


def _remember_config(cfg: Dict) -> None:
    CONFIG_STATE.update(stamp=_config_stamp(), loaded_at=_now(),
                        engine=cfg.get("engine", "patchright"))


def _refresh_engine() -> None:
    """长驻进程：config 文件改过就重读并切引擎，不必重启 artex。"""
    stamp = _config_stamp()
    if stamp == CONFIG_STATE["stamp"]:
        return
    try:
        cfg = load_config(CONFIG_STATE["explicit"] or None)
    except Exception as exc:  # noqa: BLE001
        log(f"配置重读失败，继续用当前引擎：{type(exc).__name__}: {exc}")
        return
    engine = cfg.get("engine") or "patchright"
    bs.configure(cfg, log_callback=log)
    _set_engine(engine)
    _remember_config(cfg)
    log(f"配置热加载：engine={engine}（{', '.join(_config_files())}）")


def log(message: str) -> None:
    sys.stderr.write(f"[artex-browser-mcp] {message}\n")
    sys.stderr.flush()


# ---------------------------------------------------------------- 参数取值

def _s(args: Dict, key: str, default: str = "") -> str:
    value = args.get(key, default)
    return default if value is None else str(value)


def _b(args: Dict, key: str, default: bool) -> bool:
    value = args.get(key, default)
    if isinstance(value, str):
        return value.strip().lower() in ("1", "true", "yes", "y", "on")
    return bool(value) if value is not None else default


def _i(args: Dict, key: str, default: int = 0) -> int:
    try:
        return int(args.get(key, default) or default)
    except (TypeError, ValueError):
        return default


def _f(args: Dict, key: str, default: float = 0.0) -> float:
    try:
        return float(args.get(key, default) or default)
    except (TypeError, ValueError):
        return default


def _l(args: Dict, key: str) -> List:
    value = args.get(key)
    if value is None or value == "":
        return []
    if isinstance(value, str):
        try:
            parsed = json.loads(value)
        except ValueError:
            return [part.strip() for part in value.split(",") if part.strip()]
        return parsed if isinstance(parsed, list) else [parsed]
    if isinstance(value, (list, tuple)):
        return list(value)
    return [value]


def _d(args: Dict, key: str) -> Dict:
    value = args.get(key)
    if not value:
        return {}
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except ValueError:
            pairs = {}
            for line in value.splitlines():
                if ":" in line:
                    k, _, v = line.partition(":")
                    pairs[k.strip()] = v.strip()
            value = pairs
    if isinstance(value, list):
        from engines.common import parse_kv_pairs

        return parse_kv_pairs(value)
    return dict(value) if isinstance(value, dict) else {}


# ---------------------------------------------------------------- 引擎派发

def _looks_blocked(status: int, body: str) -> bool:
    if status in (403, 429, 503) and status != 200:
        return True
    head = (body or "")[:4000].lower()
    return any(marker in head for marker in BLOCKED_MARKERS)


def _navigate(args: Dict) -> Dict:
    cfg = bs.cfg() or load_config()
    requested = _s(args, "engine").strip().lower()
    engine = engines.resolve(requested or cfg.get("engine", "patchright"))
    url = _s(args, "url")

    if engine in ("protocol", "hybrid"):
        want_browser = requested in ("chrome", "cdp", "patchright", "browser")
        if not want_browser:
            try:
                got = P.http_request("GET", url=url, headers=_d(args, "headers") or None,
                                     state_path=_s(args, "state_path"),
                                     use_state=_b(args, "use_state", True),
                                     impersonate=_s(args, "impersonate"))
            except Exception as exc:  # noqa: BLE001
                if engine == "protocol":
                    raise
                got = {"status": 0, "body": str(exc), "engine": "protocol"}
            if got.get("status") and not _looks_blocked(got["status"], got.get("body", ""))                     and not want_browser:
                if _b(args, "snapshot", True):
                    got["note"] = ("协议模式：未执行 JS，故无 DOM 快照；要渲染请用 engine=patchright "
                                   "或 browser_open_browser")
                return got
            if engine == "protocol":
                got["note"] = "疑似 JS/盾拦截，但 engine=protocol 不会自动开浏览器；改 hybrid 或 patchright"
                return got
            fallback_name = engines.hybrid_fallback(
                engines.resolve(cfg.get("engine", "patchright")))
            got["fallback_reason"] = (f"协议模式被判为受控（status={got.get('status')}）"
                                      f"→ 切 {fallback_name} 内核")

    target_engine = _engine_for(engine)
    target_name = _engine_name_of(target_engine)
    out = target_engine.navigate(url=url, tab_id=_s(args, "tab_id"),
                                 snapshot=_b(args, "snapshot", True),
                                 capture=_b(args, "capture", True),
                                 wait_idle=_b(args, "wait_idle", True))
    if engine == "hybrid":
        out["engine"] = f"hybrid→{target_name}"
    if isinstance(out.get("challenge"), dict):
        _challenge_guard(out, out["challenge"], engine_name=target_name)
    return out


def _challenge_guard(out: Dict, state: Dict, engine_name: str = "") -> Dict:
    """挑战出现但引擎画像不够：明确标记「这条路大概率失败」，别让 agent 继续重试。"""
    grade = str((state or {}).get("grade") or "")
    if grade not in ("interactive", "hard"):
        return out
    engine_now = str(engine_name or _engine_name())
    if engine_now in ("cdp", "patchright"):
        # 两者都是真实 Chrome（专用 profile），能过软性挑战；画像厚度不同而已。
        return out
    out["engine_switch_required"] = True
    out["engine_now"] = engine_now
    out["hint"] = (f"当前引擎是 {engine_now}（自启空 profile，无历史/无 cookie），过这个挑战大概率失败。"
                   "把 config.json 的 engine 改成 patchright（或 cdp）后重试；"
                   "不许连续点击、不许刷新；纯协议能拿到数据就先走 browser_http_request。")
    return out


def _open_browser(args: Dict) -> Dict:
    return E.open_browser(_s(args, "url"), snapshot=_b(args, "snapshot", True))


def _challenge_tool(args: Dict) -> Dict:
    out = E.challenge_state(wait_s=_i(args, "wait_s"), show=_b(args, "show", False),
                            tab_id=_s(args, "tab_id"))
    return _challenge_guard(out, out.get("challenge") or {}, engine_name=_engine_name_of(E))


def _turnstile_tool(args: Dict) -> Dict:
    out = E.turnstile(action=_s(args, "action", "detect"), wait_s=_i(args, "wait_s"),
                      tab_id=_s(args, "tab_id"))
    return _challenge_guard(out, out.get("challenge") or {}, engine_name=_engine_name_of(E))


def _slot_info() -> Dict[str, Any]:
    """当前槽位：浏览器引擎在守护进程里，协议引擎没有槽位。"""
    client = getattr(E, "client", None)
    if client is None or not hasattr(client, "call"):
        return {"mode": "in-process", "engine": _engine_name()}
    profile_dir = getattr(client, "profile_dir", "")
    state = slot_mod.read_profile_state(profile_dir) if profile_dir else {}
    profile = {
        "dir": profile_dir,
        "reuse": bool(getattr(client, "profile_reuse", True)),
        "reused": slot_mod.profile_has_data(profile_dir) if profile_dir else False,
        "state": state,
        "login_state": state.get("login_state", ""),
        "relogin_reason": state.get("relogin_reason", ""),
        "health_url": state.get("health_url", ""),
        "checked_at": state.get("checked_at"),
    }
    return {"mode": "slot", "key": getattr(client, "key", ""),
            "dir": getattr(client, "directory", ""),
            "port": getattr(client, "port", 0),
            "engine": getattr(client, "engine", _engine_name()),
            "profile_dir": profile_dir,
            "profile_reuse": profile["reuse"],
            "profile_reused": profile["reused"],
            "profile_state": state,
            "login_state": profile["login_state"],
            "relogin_reason": profile["relogin_reason"],
            "profile": profile}


def _slot_tool(args: Dict) -> Dict:
    """槽位管理：一槽位 = 一浏览器进程 = 一 profile = 一 IP。"""
    action = _s(args, "action", "status").lower()
    if action == "list":
        return {"slots": slot_mod.list_slots(), "current": _slot_info(),
                "identities": list(slot_mod.IDENTITIES)}
    if action in ("use", "switch", "select"):
        task = _s(args, "task") or slot_mod.DEFAULT_TASK
        identity = _s(args, "identity") or slot_mod.DEFAULT_IDENTITY
        CONFIG_STATE["slot"] = (task, identity)
        _set_engine(CONFIG_STATE.get("engine") or "patchright")
        return {"ok": True, "slot": _slot_info(),
                "note": "已切槽位；同槽位内多个 mcp_server 共用同一浏览器，A/B 用不同 identity"}
    if action in ("status", "state"):
        return {"slot": _slot_info(), "status": _engine_status()}
    if action in ("health", "login_check"):
        client = getattr(E, "client", None)
        if client is None or not hasattr(client, "call"):
            return {"ok": False, "error": "当前不是槽位模式，无法做登录态健康检查"}
        url = _s(args, "url")
        state = client.call("check_login", kwargs={"url": url} if url else {})
        return {"ok": True, "profile": state, "slot": _slot_info()}
    raise ValueError("action 只能是 list / use / status / health")


def _status(_args: Dict) -> Dict:
    """引擎 + 槽位 + 能力声明：排查「文件写的 patchright，进程里却是 chrome」这类问题。"""
    state = _engine_status()
    name = _engine_name()
    return {
        "engine": CONFIG_STATE.get("engine", "patchright"),
        "engine_effective": name,
        "engine_state": state,
        "capabilities": sorted(engines.capabilities_of(name)),
        "slot": _slot_info(),
        "profile": _slot_info().get("profile", {}),
        "protocol": P.status(),
        "config_source": CONFIG_STATE.get("explicit") or config_mod.CONFIG_FILE,
        "config_files": _config_files(),
        "config_loaded_at": CONFIG_STATE.get("loaded_at"),
        "config_mtime": max((item[1] for item in _config_stamp()), default=0.0),
        "config_changed": _config_stamp() != CONFIG_STATE.get("stamp"),
        "config_keys": sorted((bs.cfg() or {}).keys()),
        "engines": engines.names(),
        "routing": {
            "protocol_first": True,
            "browser": name,
            "note": ("前端逆向 / 接口抓取优先 browser_http_request；浏览器只在 JS 渲染细节、"
                     "复杂交互与人机验证时开；出现挑战且 engine_switch_required=true 说明当前路线大概率失败"),
        },
    }


DISPATCH = {
    "browser_status": _status,
    "browser_slot": _slot_tool,
    "browser_connectivity": lambda a: {"text": connectivity.format_check_results(
        connectivity.run_connectivity_checks(bs.cfg() or load_config()))},
    "browser_open_browser": _open_browser,
    "browser_navigate": _navigate,
    "browser_challenge": _challenge_tool,
    "browser_turnstile": _turnstile_tool,
    "browser_live_view": lambda a: E.live_view(action=_s(a, "action", "start"),
                                               quality=_i(a, "quality", 60),
                                               max_width=_i(a, "max_width", 1280),
                                               tab_id=_s(a, "tab_id")),
    "browser_click_at": lambda a: E.click_at(x=_f(a, "x"), y=_f(a, "y"),
                                             button=_s(a, "button", "left"),
                                             double=_b(a, "double_click", False),
                                             tab_id=_s(a, "tab_id")),
    "browser_show": lambda a: E.show_window(tab_id=_s(a, "tab_id")),
    "browser_snapshot": lambda a: E.snapshot(tab_id=_s(a, "tab_id"),
                                             max_nodes=_i(a, "max_nodes"),
                                             include_hidden=_b(a, "include_hidden", False)),
    "browser_click": lambda a: E.click(_s(a, "ref"), tab_id=_s(a, "tab_id"),
                                       by_js=_b(a, "element_is_tricky", False),
                                       double=_b(a, "double_click", False),
                                       button=_s(a, "button", "left"),
                                       snapshot_after=_b(a, "snapshot_after", True)),
    "browser_type": lambda a: E.fill(_s(a, "ref"), _s(a, "text"), tab_id=_s(a, "tab_id"),
                                     clear=_b(a, "clear", True), submit=_b(a, "submit", False),
                                     slowly=_b(a, "slowly", False),
                                     snapshot_after=_b(a, "snapshot_after", True)),
    "browser_fill_form": lambda a: {"filled": [
        E.fill(_s(item, "ref") or _s(item, "element"), _s(item, "value"),
               tab_id=_s(a, "tab_id"), submit=_b(item, "submit", False),
               snapshot_after=False)
        for item in _l(a, "fields") if isinstance(item, dict)]},
    "browser_select_option": lambda a: E.select_option(_s(a, "ref"), _l(a, "values"),
                                                       tab_id=_s(a, "tab_id"),
                                                       by=_s(a, "by", "value")),
    "browser_press_key": lambda a: E.press(_s(a, "key"), ref=_s(a, "ref"), tab_id=_s(a, "tab_id")),
    "browser_hover": lambda a: E.hover(_s(a, "ref"), tab_id=_s(a, "tab_id"),
                                       snapshot_after=_b(a, "snapshot_after", True)),
    "browser_check": lambda a: E.set_checked(_s(a, "ref"), on=_b(a, "checked", True),
                                             tab_id=_s(a, "tab_id")),
    "browser_file_upload": lambda a: E.upload(_l(a, "paths"), ref=_s(a, "ref"),
                                              tab_id=_s(a, "tab_id")),
    "browser_drop": lambda a: _drop(a),
    "browser_drag": lambda a: _drag(a),
    "browser_evaluate": lambda a: E.evaluate(_s(a, "function"), tab_id=_s(a, "tab_id"),
                                             args=_l(a, "args"), as_expr=_b(a, "as_expr", False)),
    "browser_run_code_unsafe": lambda a: E.evaluate(_s(a, "code"), tab_id=_s(a, "tab_id"),
                                                    args=_l(a, "args")),
    "browser_find": lambda a: E.find(text=_s(a, "text"), regex=_s(a, "regex"),
                                     tab_id=_s(a, "tab_id"), flags=_s(a, "flags", "i")),
    "browser_wait_for": lambda a: E.wait_for(_s(a, "time") and "sleep" or _s(a, "kind", "load"),
                                             value=_s(a, "text") or _s(a, "value"),
                                             timeout=_f(a, "time") or _f(a, "timeout") or 10,
                                             tab_id=_s(a, "tab_id")),
    "browser_take_screenshot": lambda a: E.screenshot(name=_s(a, "filename"), ref=_s(a, "ref"),
                                                      full_page=_b(a, "full_page", False),
                                                      as_base64=_b(a, "base64", False),
                                                      tab_id=_s(a, "tab_id")),
    "browser_tabs": lambda a: E.tabs(action=_s(a, "action", "list"), tab_id=_s(a, "tab_id"),
                                     url=_s(a, "url"),
                                     index=_i(a, "index", 0) if a.get("index") not in (None, "") else None,
                                     activate=_b(a, "activate", False)),
    "browser_navigate_back": lambda a: E.back(tab_id=_s(a, "tab_id")),
    "browser_refresh": lambda a: E.refresh(tab_id=_s(a, "tab_id"), snapshot=_b(a, "snapshot", True)),
    "browser_html": lambda a: E.html(tab_id=_s(a, "tab_id"), selector=_s(a, "selector"),
                                     as_text=_b(a, "as_text", False)),
    "browser_page_text": lambda a: E.page_text(tab_id=_s(a, "tab_id")),
    "browser_add_init_js": lambda a: E.add_init_js(script=_s(a, "script"), tab_id=_s(a, "tab_id"),
                                                   remove=_b(a, "remove", False)),
    "browser_set_headers": lambda a: E.set_headers(_d(a, "headers"), tab_id=_s(a, "tab_id")),
    "browser_cookies": lambda a: E.cookies(tab_id=_s(a, "tab_id"),
                                           reveal=_b(a, "reveal", False),
                                           action=_s(a, "action") or "list",
                                           items=_l(a, "cookies")),
    "browser_handle_dialog": lambda a: _dialog(a),
    "browser_resize": lambda a: _resize(a),
    "browser_emulate_media": lambda a: _emulate_media(a),
    "browser_console_messages": lambda a: _console(a),
    "browser_storage_export": lambda a: E.storage_export(name=_s(a, "name"), tab_id=_s(a, "tab_id")),
    "browser_storage_apply": lambda a: E.storage_apply(path=_s(a, "path"), name=_s(a, "name"),
                                                       tab_id=_s(a, "tab_id")),
    "browser_network_requests": lambda a: E.requests_list(limit=_i(a, "limit"),
                                                          host=_s(a, "host"),
                                                          keyword=_s(a, "filter") or _s(a, "keyword"),
                                                          status=_i(a, "status"),
                                                          types=_l(a, "types"),
                                                          static=_b(a, "static", False),
                                                          filename=_s(a, "filename"),
                                                          tab_id=_s(a, "tab_id"),
                                                          reveal=_b(a, "reveal", False)),
    "browser_network_request": lambda a: E.request_detail(_i(a, "index", 1),
                                                          filename=_s(a, "filename"),
                                                          tab_id=_s(a, "tab_id"),
                                                          reveal=_b(a, "reveal", False)),
    "browser_capture_start": lambda a: E.capture_start(targets=_s(a, "targets"),
                                                        res_type=_s(a, "resource_type"),
                                                        method=_s(a, "method"),
                                                        clear=_b(a, "clear", False),
                                                        tab_id=_s(a, "tab_id")),
    "browser_capture_clear": lambda a: E.capture_clear(tab_id=_s(a, "tab_id")),
    "browser_http_request": lambda a: P.http_request(
        method=_s(a, "method", "GET"), url=_s(a, "url"), headers=_d(a, "headers"),
        params=_d(a, "params"), data=a.get("data"), payload=a.get("json") or a.get("payload"),
        cookies=_d(a, "cookies"), state_path=_s(a, "state_path"),
        use_state=_b(a, "use_state", True), timeout=_f(a, "timeout"),
        impersonate=_s(a, "impersonate"), allow_redirects=_b(a, "follow_redirects", True),
        as_curl_only=_b(a, "as_curl_only", False), reveal=_b(a, "reveal", False)),
    "browser_http_batch": lambda a: P.batch(_l(a, "requests"),
                                            stop_on_error=_b(a, "stop_on_error", False),
                                            concurrency=_i(a, "concurrency", 0),
                                            body_limit=_i(a, "body_limit", 200)),
    "browser_close": lambda a: E.close(),
    "browser_restart": lambda a: E.restart(),
}


def _drop(args: Dict) -> Dict:
    """向目标元素拖放文件/文本（对应旧 browser_drop 语义）。"""
    target = _s(args, "target") or _s(args, "element") or _s(args, "ref")
    if not target:
        raise ValueError("target 不能为空（元素→元素拖拽请用 browser_drag）")
    raw = _s(args, "data")
    text = _s(args, "text") or raw
    if raw and "/" in raw.split("=", 1)[0] and "=" in raw:
        text = raw.split("=", 1)[1]          # 兼容 "text/plain=hello"
    return E.drop_on(target, paths=_l(args, "paths"), text=text, tab_id=_s(args, "tab_id"))


def _drag(args: Dict) -> Dict:
    """元素→元素拖拽。"""
    source = _s(args, "source") or _s(args, "ref")
    target = _s(args, "target") or _s(args, "element")
    if not source or not target:
        raise ValueError("source 与 target 都要给（拖文件/文本用 browser_drop）")
    return E.drag(source, target, tab_id=_s(args, "tab_id"))


def _dialog(args: Dict) -> Dict:
    return E.dialog(action=_s(args, "action", "accept"),
                    prompt_text=_s(args, "prompt_text"),
                    timeout=_f(args, "timeout") or 5,
                    tab_id=_s(args, "tab_id"))


def _resize(args: Dict) -> Dict:
    return E.resize(width=_i(args, "width", 1280), height=_i(args, "height", 900),
                    tab_id=_s(args, "tab_id"))


def _emulate_media(args: Dict) -> Dict:
    raw = _l(args, "features")
    features = [item for item in raw if isinstance(item, dict)] if isinstance(raw, list) else []
    return E.emulate_media(media=_s(args, "media", "no-preference"), features=features,
                           color_scheme=_s(args, "colorScheme"),
                           reduced_motion=_s(args, "reducedMotion"),
                           tab_id=_s(args, "tab_id"))


def _console(args: Dict) -> Dict:
    return E.console_messages(level=_s(args, "level"), limit=_i(args, "limit", 50) or 50,
                              all=_b(args, "all", False), clear=_b(args, "clear", False),
                              filename=_s(args, "filename"), tab_id=_s(args, "tab_id"))


# ---------------------------------------------------------------- 工具清单

def _schema(properties: Dict, required: List[str]) -> Dict:
    return {"type": "object", "properties": properties, "required": required,
            "additionalProperties": False}


def _p(kind: str, desc: str, **extra) -> Dict:
    out = {"type": kind, "description": desc}
    out.update(extra)
    return out


TOOLS: List[Dict] = [
    {"name": "browser_status", "description": "看引擎/槽位/能力声明/配置新鲜度，出问题时先调它。capabilities 列出当前引擎支持的能力，slot 报当前槽位（一槽位=一浏览器进程=一 profile=一 IP）。",
     "inputSchema": _schema({}, [])},
    {"name": "browser_slot", "description": "槽位管理：一槽位 = 一浏览器进程 = 一 profile = 一 IP。list 看已有槽位（含 _shared 跨任务 profile 与真实 profile_dir）；use 切到 (task, identity)（A/B 双账号对照用不同 identity，同槽位内多个 mcp_server 共用同一浏览器）；status 看当前槽位与守护进程状态；health 做一次只读登录态健康检查并回显登录态复用 / 重新登录 + 原因。",
     "inputSchema": _schema({"action": _p("string", "list/use/status/health",
                                          enum=["list", "use", "status", "health"], default="status"),
                             "task": _p("string", "任务 id（use 时用，默认 default）"),
                             "identity": _p("string", "身份槽位 A/B/anon（use 时用，默认 anon）"),
                             "url": _p("string", "health 时可选：只读登录态健康检查 URL（留空用 slot_health_url）")}, [])},
    {"name": "browser_connectivity", "description": "启动前自检（Chrome 路径/依赖/端口/代理/目录可写）。",
     "inputSchema": _schema({}, [])},
    {"name": "browser_challenge", "description": "查当前页是否被 CF/人机挑战拦住，返回 grade=soft/interactive/hard；wait_s>0 只等软性挑战，可见 Turnstile 立即回 needs_click；滑块/点选会自动把窗口还原到桌面，show=true 对其它类型也先还原。",
     "inputSchema": _schema({"wait_s": _p("integer", "最多等多少秒让挑战自行通过", default=0),
                             "show": _p("boolean", "强制先还原窗口到桌面（滑块/点选已自动还原）", default=False),
                             "tab_id": _p("string", "指定标签页")}, [])},
    {"name": "browser_turnstile", "description": "Turnstile 专用：detect 用 CDP 穿透 closed shadow DOM 找 iframe（JS querySelector 看不到），返回 grade=soft/interactive/hard；click 自动激活 tab、还原窗口后点可见帧；click_native 用 Windows 原生鼠标点击可见帧（真实 screenX/screenY）；wait 对可见帧直接回 needs_click。不自动 solver。",
     "inputSchema": _schema({"action": _p("string", "detect/click/click_native/wait",
                                          enum=["detect", "click", "click_native", "wait"],
                                          default="detect"),
                             "wait_s": _p("integer", "click 后等几秒 / wait 的超时秒数", default=0),
                             "tab_id": _p("string", "指定标签页")}, [])},
    {"name": "browser_live_view", "description": "实时看画面：start 返回 http://127.0.0.1:<port>/live.mjpg（可直接塞进 <img src>），/frame.jpg 取单帧，/state 看帧数。帧走 CDP screencast + 本地 HTTP，控制面走 MCP 工具，浏览器上始终只有一个 CDP 客户端。patchright / cdp 可用。",
     "inputSchema": _schema({"action": _p("string", "start/stop/status",
                                          enum=["start", "stop", "status"], default="start"),
                             "quality": _p("integer", "JPEG 质量 1-100", default=60),
                             "max_width": _p("integer", "最大宽度（像素）", default=1280),
                             "tab_id": _p("string", "指定标签页")}, [])},
    {"name": "browser_click_at", "description": "按视口坐标点击，配合 browser_live_view 的画面用：帧上的像素坐标就是这里的 x/y。控制台点画面 → 发坐标 → 真实鼠标点击，全程不建第二个 CDP 会话。",
     "inputSchema": _schema({"x": _p("number", "视口 x"),
                             "y": _p("number", "视口 y"),
                             "button": _p("string", "left/right/middle", default="left"),
                             "double_click": _p("boolean", "双击", default=False),
                             "tab_id": _p("string", "指定标签页")}, ["x", "y"])},
    {"name": "browser_show", "description": "把浏览器窗口从屏外/最小化还原到桌面并置前：交互式挑战、扫码登录、人工过盾前先调它。",
     "inputSchema": _schema({"tab_id": _p("string", "指定标签页")}, [])},
    {"name": "browser_open_browser", "description": "显式起一个 Chrome 实例（本机已装内核，无需下载）。可选直接导航。",
     "inputSchema": _schema({"url": _p("string", "启动后立即打开的 URL"),
                             "snapshot": _p("boolean", "导航后是否回快照", default=True)}, [])},
    {"name": "browser_navigate", "description": "导航到 URL，返回标题 + DOM 快照（带 ref，后续动作按 ref 点）。",
     "inputSchema": _schema({"url": _p("string", "目标 URL（可省协议，自动补 https://）"),
                             "snapshot": _p("boolean", "是否返回 DOM 快照", default=True),
                             "capture": _p("boolean", "是否同时开网络留痕", default=True),
                             "wait_idle": _p("boolean", "是否等文档加载完成", default=True),
                             "tab_id": _p("string", "在指定标签页里导航"),
                             "engine": _p("string", "单次覆盖：patchright（默认，过盾最稳）/ cdp（零依赖）/ chrome（DrissionPage）/ protocol（纯 HTTP）/ hybrid（先协议后浏览器）", enum=["patchright", "cdp", "chrome", "protocol", "hybrid"]),
                             "headers": _p("object", "协议模式的请求头"),
                             "impersonate": _p("string", "协议模式 TLS 指纹"),
                             "state_path": _p("string", "协议模式复用哪个 storage_state"),
                             "use_state": _p("boolean", "自动挑该主机最近的 storage_state", default=True)},
                            ["url"])},
    {"name": "browser_snapshot", "description": "重取 DOM 快照与 ref 表（页面变了、ref 失效时用）。",
     "inputSchema": _schema({"tab_id": _p("string", "标签页 id"),
                             "max_nodes": _p("integer", "节点上限，默认取 config"),
                             "include_hidden": _p("boolean", "是否包含隐藏元素", default=False)}, [])},
    {"name": "browser_click", "description": "点击 ref。遮挡/难定位时加 element_is_tricky=true 走 JS 点击。",
     "inputSchema": _schema({"ref": _p("string", "快照里的 ref（r0/r1…），也兼容数字序号与 CSS 选择器"),
                             "element_is_tricky": _p("boolean", "用 JS 点击（绕过遮挡）", default=False),
                             "double_click": _p("boolean", "双击", default=False),
                             "button": _p("string", "left/right/middle", enum=["left", "right", "middle"]),
                             "snapshot_after": _p("boolean", "点完是否回快照", default=True),
                             "tab_id": _p("string", "标签页 id")}, ["ref"])},
    {"name": "browser_type", "description": "向 ref 输入文本；submit=true 输入后回车。",
     "inputSchema": _schema({"ref": _p("string", "元素 ref"),
                             "text": _p("string", "要输入的文本"),
                             "clear": _p("boolean", "先清空原值", default=True),
                             "submit": _p("boolean", "输入后回车提交", default=False),
                             "slowly": _p("boolean", "逐字输入（有些前端才触发校验）", default=False),
                             "snapshot_after": _p("boolean", "输入后回快照", default=True),
                             "tab_id": _p("string", "标签页 id")}, ["ref"])},
    {"name": "browser_fill_form", "description": "一次填多个字段。",
     "inputSchema": _schema({"fields": {"type": "array", "description": "[{ref,value,submit}]",
                                        "items": {"type": "object",
                                                  "properties": {"ref": {"type": "string"},
                                                                 "value": {"type": "string"},
                                                                 "submit": {"type": "boolean"}},
                                                  "required": ["ref"]}},
                             "tab_id": _p("string", "标签页 id")}, ["fields"])},
    {"name": "browser_select_option", "description": "下拉选择，values 可多个（多选框）。",
     "inputSchema": _schema({"ref": _p("string", "select 的 ref"),
                             "values": {"type": "array", "items": {"type": "string"},
                                        "description": "值/文本/序号列表"},
                             "by": _p("string", "按 value/text/label/index 匹配",
                                      enum=["value", "text", "label", "index"]),
                             "tab_id": _p("string", "标签页 id")}, ["ref", "values"])},
    {"name": "browser_press_key", "description": "发一个按键（ENTER/TAB/ESC/…或单字符）。",
     "inputSchema": _schema({"key": _p("string", "按键名"),
                             "ref": _p("string", "先聚焦该元素再发键"),
                             "tab_id": _p("string", "标签页 id")}, ["key"])},
    {"name": "browser_hover", "description": "悬停触发下拉/悬浮层。",
     "inputSchema": _schema({"ref": _p("string", "元素 ref"),
                             "snapshot_after": _p("boolean", "悬停后回快照", default=True),
                             "tab_id": _p("string", "标签页 id")}, ["ref"])},
    {"name": "browser_check", "description": "勾选/取消勾选框并回读确认状态。",
     "inputSchema": _schema({"ref": _p("string", "checkbox/radio 的 ref"),
                             "checked": _p("boolean", "true 勾，false 取消", default=True),
                             "tab_id": _p("string", "标签页 id")}, ["ref"])},
    {"name": "browser_file_upload", "description": "上传本地文件到 ref 指向的 input[type=file]。",
     "inputSchema": _schema({"paths": {"type": "array", "items": {"type": "string"},
                                       "description": "本机文件绝对路径"},
                             "ref": _p("string", "文件输入框的 ref（必填）"),
                             "tab_id": _p("string", "标签页 id")}, ["paths", "ref"])},
    {"name": "browser_drop", "description": "向目标元素拖放本机文件（paths）或文本（text/data）。元素→元素拖拽请用 browser_drag。",
     "inputSchema": _schema({"target": _p("string", "接收拖放的元素（ref 或选择器）"),
                             "ref": _p("string", "同 target，兼容旧参数名"),
                             "paths": {"type": "array", "items": {"type": "string"},
                                       "description": "本机文件绝对路径"},
                             "text": _p("string", "拖入的文本"),
                             "data": _p("string", "文本，或 text/plain=… 这种 MIME 写法"),
                             "tab_id": _p("string", "标签页 id")}, ["target"])},
    {"name": "browser_drag", "description": "元素→元素拖拽（排序、拖拽上传区、富文本重排）。",
     "inputSchema": _schema({"source": _p("string", "被拖元素"),
                             "ref": _p("string", "同 source，兼容旧参数名"),
                             "target": _p("string", "落点元素"),
                             "tab_id": _p("string", "标签页 id")}, ["target"])},
    {"name": "browser_evaluate", "description": "跑 JS 并回序列化结果（超限落 evidence/）。只做只读探测（读 DOM/变量/接口返回）；不要用它代替点击/输入——点按钮用 browser_click、填表用 browser_type，尤其不要用 JS 点 Turnstile（没有真实输入事件，必被判机器）。",
     "inputSchema": _schema({"function": _p("string", "JS 体，需 return"),
                             "args": {"type": "array", "description": "传给 JS 的参数", "items": {}},
                             "as_expr": _p("boolean", "按表达式执行", default=False),
                             "tab_id": _p("string", "标签页 id")}, ["function"])},
    {"name": "browser_run_code_unsafe", "description": "执行任意 JS 片段（等价 evaluate，工具名沿用历史命名）。",
     "inputSchema": _schema({"code": _p("string", "JS 代码"), "tab_id": _p("string", "标签页 id")}, ["code"])},
    {"name": "browser_find", "description": "在当前快照文本里按文本/正则过滤，返回 matched/refs/matches/lines/total_refs；refs 可直接传给 browser_click/browser_type。",
     "inputSchema": _schema({"text": _p("string", "子串"), "regex": _p("string", "正则"),
                             "flags": _p("string", "正则 flag，如 i"),
                             "tab_id": _p("string", "标签页 id")}, [])},
    {"name": "browser_wait_for", "description": "等待：load/url/title/ele/hidden/sleep。",
     "inputSchema": _schema({"kind": _p("string", "等待类型",
                                        enum=["load", "url", "title", "ele", "hidden", "sleep"],
                                        default="load"),
                             "text": _p("string", "匹配的文本/URL/标题/ref"),
                             "value": _p("string", "同 text"),
                             "time": _p("number", "sleep 秒数或超时"), "timeout": _p("number", "超时秒"),
                             "tab_id": _p("string", "标签页 id")}, [])},
    {"name": "browser_take_screenshot", "description": "截图落盘（默认 .png），返回文件路径与字节数。",
     "inputSchema": _schema({"filename": _p("string", "文件名（不带扩展名会补 .png）"),
                             "ref": _p("string", "只截某个元素"),
                             "full_page": _p("boolean", "整页", default=False),
                             "base64": _p("boolean", "返回 base64 而非文件", default=False),
                             "tab_id": _p("string", "标签页 id")}, [])},
    {"name": "browser_tabs", "description": "标签页管理：list/new/select/close。new 默认后台建页，不抢用户前台；要前台就 activate=true。",
     "inputSchema": _schema({"action": _p("string", "list/new/select/close",
                                          enum=["list", "new", "select", "close"]),
                             "tab_id": _p("string", "目标标签页"),
                             "activate": _p("boolean", "new 时是否切到前台（默认 false，保持用户当前标签页）",
                                            default=False),
                             "index": _p("integer", "兼容旧参数：序号"),
                             "url": _p("string", "new 时打开的地址")}, ["action"])},
    {"name": "browser_navigate_back", "description": "后退并回快照。",
     "inputSchema": _schema({"tab_id": _p("string", "标签页 id")}, [])},
    {"name": "browser_refresh", "description": "刷新当前页。",
     "inputSchema": _schema({"snapshot": _p("boolean", "是否回快照", default=True),
                             "tab_id": _p("string", "标签页 id")}, [])},
    {"name": "browser_html", "description": "取 HTML 或纯文本（超 body_limit 落 evidence/）。",
     "inputSchema": _schema({"selector": _p("string", "只取某元素"),
                             "as_text": _p("boolean", "取 innerText 而非 HTML", default=False),
                             "tab_id": _p("string", "标签页 id")}, [])},
    {"name": "browser_page_text", "description": "整页 innerText（读内容比快照省事）。",
     "inputSchema": _schema({"tab_id": _p("string", "标签页 id")}, [])},
    {"name": "browser_add_init_js", "description": "document-start 注入 JS（页面任何脚本之前跑）：stub 登录/权限 bootstrap、装 fetch/XHR hook、观察 SPA 路由。remove=true 撤销。",
     "inputSchema": _schema({"script": _p("string", "要注入的 JS"),
                             "remove": _p("boolean", "撤掉本标签页已注入的脚本", default=False),
                             "tab_id": _p("string", "标签页 id")}, [])},
    {"name": "browser_set_headers", "description": "给后续请求附加自定义头（测 WAF/越权常用）。",
     "inputSchema": _schema({"headers": _p("object", "键值对"), "tab_id": _p("string", "标签页 id")},
                            ["headers"])},
    {"name": "browser_cookies", "description": "读/写 cookie。action=list（默认）列出当前 cookie，默认脱敏（只留前后 4 字符），reveal=true 给原文；action=set 把 cookie jar 灌进当前实例（各引擎按自己的 cookie API），用于把真实 Chrome 的登录态移植到多实例。",
     "inputSchema": _schema({"tab_id": _p("string", "标签页 id"),
                             "reveal": _p("boolean", "给未脱敏原文（默认 false）", default=False),
                             "action": _p("string", "list/set", enum=["list", "set"], default="list"),
                             "cookies": {"type": "array", "items": {"type": "object"},
                                         "description": "action=set 时的 cookie 数组（name/value/domain/path/secure/httpOnly/sameSite/expirationDate）"}}, [])},
    {"name": "browser_handle_dialog", "description": "处理 alert/confirm/prompt。",
     "inputSchema": _schema({"action": _p("string", "accept/dismiss", enum=["accept", "dismiss"]),
                             "prompt_text": _p("string", "prompt 要填的内容"),
                             "timeout": _p("number", "等待秒"),
                             "tab_id": _p("string", "标签页 id")}, ["action"])},
    {"name": "browser_resize", "description": "改窗口尺寸（触发响应式断点/懒加载）。",
     "inputSchema": _schema({"width": _p("integer", "宽"), "height": _p("integer", "高"),
                             "tab_id": _p("string", "标签页 id")}, ["width", "height"])},
    {"name": "browser_emulate_media", "description": "CSS 媒体/特性仿真（prefers-color-scheme 等）。",
     "inputSchema": _schema({"media": _p("string", "screen/print/no-preference"),
                             "features": {"type": "array", "items": {"type": "string"},
                                          "description": "如 prefers-reduced-motion"},
                             "colorScheme": _p("string", "兼容旧参数名"),
                             "reducedMotion": _p("string", "兼容旧参数名"),
                             "tab_id": _p("string", "标签页 id")}, ["media"])},
    {"name": "browser_console_messages", "description": "回读 console（找前端报错/泄露的调试信息）。patchright / chrome 支持；cdp 刻意不发 Runtime.enable，不支持（能力声明里没有 console）。",
     "inputSchema": _schema({"level": _p("string", "按级别过滤 error/warning/log"),
                             "all": _p("boolean", "返回全部", default=False),
                             "clear": _p("boolean", "取完清空", default=False),
                             "filename": _p("string", "另存文件名"),
                             "tab_id": _p("string", "标签页 id")}, [])},
    {"name": "browser_storage_export", "description": "导出 cookies+localStorage 成 storage_state（给协议复商用）。",
     "inputSchema": _schema({"name": _p("string", "文件名主干，默认用主机名"),
                             "tab_id": _p("string", "标签页 id")}, [])},
    {"name": "browser_storage_apply", "description": "把 storage_state 灌回浏览器（复用登录态）。",
     "inputSchema": _schema({"path": _p("string", "storage_state 文件路径"),
                             "name": _p("string", "按 name（文件名主干）或主机名找最近导出"),
                             "tab_id": _p("string", "标签页 id")}, [])},
    {"name": "browser_network_requests", "description": "本标签页的请求清单（可按主机/关键字/状态/类型过滤）。清单只回序号/状态/方法/类型/URL，不回头与体（省 token），默认脱敏（reveal=true 才给原文头）；要原文用 browser_network_request index=N。",
     "inputSchema": _schema({"limit": _p("integer", "条数上限"),
                             "host": _p("string", "主机名过滤"),
                             "filter": _p("string", "URL/POST 关键字"),
                             "keyword": _p("string", "同 filter"),
                             "status": _p("integer", "状态码"),
                             "static": _p("boolean", "是否含静态资源", default=False),
                             "types": {"type": "array", "items": {"type": "string"},
                                       "description": "xhr/fetch/document/..."},
                             "filename": _p("string", "另存文件名"),
                             "tab_id": _p("string", "标签页 id"),
                             "reveal": _p("boolean", "给未脱敏的请求/响应头（默认 false）",
                                          default=False)}, [])},
    {"name": "browser_network_request", "description": "取单条请求全量详情（含头与体，超限落盘并回 evidence 路径）。默认脱敏（返回与 evidence 文件都脱敏）；复放优先用 use_state/state_path 带会话，确需原文时显式 reveal=true。",
     "inputSchema": _schema({"index": _p("integer", "清单里的序号"),
                             "filename": _p("string", "另存文件名"),
                             "tab_id": _p("string", "标签页 id"),
                             "reveal": _p("boolean", "给未脱敏的头（默认 false）",
                                          default=False)}, ["index"])},
    {"name": "browser_capture_start", "description": "重设抓包目标（关键字/正则/资源类型/方法）。",
     "inputSchema": _schema({"targets": _p("string", "URL 匹配串"),
                             "resource_type": _p("string", "xhr/document/script..."),
                             "method": _p("string", "限定方法"),
                             "clear": _p("boolean", "顺带清空历史", default=False),
                             "tab_id": _p("string", "标签页 id")}, [])},
    {"name": "browser_capture_clear", "description": "清空当前标签页的留痕缓存。",
     "inputSchema": _schema({"tab_id": _p("string", "标签页 id")}, [])},
    {"name": "browser_http_request", "description": "协议模式 HTTP：复用浏览器会话、TLS 指纹降级，附等价 curl.exe。默认脱敏（返回与 evidence 文件都脱敏）；复放优先用 use_state/state_path 带会话，确需原文时显式 reveal=true。",
     "inputSchema": _schema({"method": _p("string", "GET/POST/…", default="GET"),
                             "url": _p("string", "目标 URL"),
                             "headers": _p("object", "请求头"),
                             "params": _p("object", "query 参数"),
                             "data": _p("string", "原始 body"),
                             "json": _p("object", "JSON body"),
                             "cookies": _p("object", "手工 cookie 键值"),
                             "state_path": _p("string", "指定 storage_state 文件"),
                             "use_state": _p("boolean", "自动挑该主机最近导出", default=True),
                             "impersonate": _p("string", "TLS 指纹：" + " / ".join(P.IMPERSONATE_CHAIN) + "（缺省按降级链逐级尝试）"),
                             "timeout": _p("number", "超时秒"),
                             "follow_redirects": _p("boolean", "跟随跳转", default=True),
                             "as_curl_only": _p("boolean", "只生成 curl 不发请求", default=False),
                             "reveal": _p("boolean", "给未脱敏的请求/响应头与 cookie（默认 false）",
                                          default=False)},
                            ["url"])},
    {"name": "browser_http_batch", "description": "批量复放请求（越权矩阵/参数枚举一次跑完）。每条 spec 接受 browser_http_request 的参数名（含 json / follow_redirects）；并发不设上限：默认按请求条数开满，显式 concurrency 给多少就多少；stop_on_error 时退回串行。",
     "inputSchema": _schema({"requests": {"type": "array", "description": "browser_http_request 的参数对象数组",
                                          "items": {"type": "object"}},
                             "concurrency": _p("integer", "并发路数；0/缺省=按请求条数开满", default=0),
                             "body_limit": _p("integer", "每行返回 body 前缀字节，默认 200", default=200),
                             "stop_on_error": _p("boolean", "出错即停（会强制串行）", default=False)}, ["requests"])},
    {"name": "browser_close", "description": "关浏览器；临时 profile 删除，槽位 profile 保留（槽位守护进程保留，下次调用懒启动）。",
     "inputSchema": _schema({}, [])},
    {"name": "browser_restart", "description": "重启浏览器内核（卡住/换指纹时用）。",
     "inputSchema": _schema({}, [])},
]


# ---------------------------------------------------------------- 能力闸门

#: 工具 → 需要的能力；缺能力时直接给可读错误，不去调一个注定空返回的函数
TOOL_CAPABILITY: Dict[str, str] = {
    "browser_open_browser": caps.BROWSER,
    "browser_snapshot": caps.BROWSER,
    "browser_click": caps.BROWSER,
    "browser_type": caps.BROWSER,
    "browser_fill_form": caps.BROWSER,
    "browser_select_option": caps.BROWSER,
    "browser_press_key": caps.BROWSER,
    "browser_hover": caps.BROWSER,
    "browser_check": caps.BROWSER,
    "browser_find": caps.BROWSER,
    "browser_wait_for": caps.BROWSER,
    "browser_navigate_back": caps.BROWSER,
    "browser_refresh": caps.BROWSER,
    "browser_html": caps.BROWSER,
    "browser_page_text": caps.BROWSER,
    "browser_click_at": caps.BROWSER,
    "browser_show": caps.BROWSER,
    "browser_close": caps.BROWSER,
    "browser_restart": caps.BROWSER,
    "browser_network_requests": caps.NETWORK,
    "browser_network_request": caps.NETWORK,
    "browser_capture_start": caps.NETWORK,
    "browser_capture_clear": caps.NETWORK,
    "browser_console_messages": caps.CONSOLE,
    "browser_live_view": caps.LIVE_VIEW,
    "browser_file_upload": caps.UPLOAD,
    "browser_drag": caps.DRAG,
    "browser_drop": caps.DROP,
    "browser_handle_dialog": caps.DIALOG,
    "browser_resize": caps.RESIZE,
    "browser_emulate_media": caps.EMULATE_MEDIA,
    "browser_storage_export": caps.STORAGE,
    "browser_storage_apply": caps.STORAGE,
    "browser_cookies": caps.COOKIES,
    "browser_take_screenshot": caps.SCREENSHOT,
    "browser_tabs": caps.TABS,
    "browser_challenge": caps.CHALLENGE,
    "browser_turnstile": caps.TURNSTILE,
    "browser_evaluate": caps.EVALUATE,
    "browser_run_code_unsafe": caps.EVALUATE,
    "browser_set_headers": caps.HEADERS,
    "browser_add_init_js": caps.INIT_JS,
    "browser_http_request": caps.HTTP,
    "browser_http_batch": caps.HTTP,
}


def _capability_error(name: str) -> Optional[Dict[str, Any]]:
    cap = TOOL_CAPABILITY.get(name)
    if not cap:
        return None
    engine_name = _engine_name()
    # HTTP 协议复放由进程内的 protocol 模块提供，不依赖当前浏览器引擎
    if cap == caps.HTTP or engines.supports(engine_name, cap):
        return None
    return {"error": f"{engine_name} 引擎不支持 {cap}（能力声明）",
            "capability": cap, "engine": engine_name,
            "supported_by": [n for n in engines.names() if engines.supports(n, cap)],
            "hint": caps.describe(cap)}


# ---------------------------------------------------------------- 渲染与调用

def _render(name: str, result: Any) -> str:
    if isinstance(result, str):
        return result
    if isinstance(result, dict):
        parts = []
        for key in ("note", "fallback_reason", "error", "snapshot", "table", "text",
                    "content", "page_text", "curl"):
            value = result.get(key)
            if isinstance(value, str) and value:
                parts.append(value)
        rest = {k: v for k, v in result.items()
                if k not in ("snapshot", "table", "text", "content", "curl", "note",
                             "fallback_reason", "error")}
        if rest:
            parts.append(json.dumps(rest, ensure_ascii=False, indent=1, default=str))
        return "\n\n".join(parts) if parts else json.dumps(result, ensure_ascii=False, default=str)
    return json.dumps(result, ensure_ascii=False, indent=1, default=str)


def call_tool(name: str, args: Dict) -> Dict:
    fn = DISPATCH.get(name)
    if fn is None:
        raise RuntimeError(f"未知工具 {name}")
    bs.touch()  # 空闲回收以“最后一次工具调用”为准
    blocked = _capability_error(name)
    result = blocked if blocked is not None else fn(args or {})
    return {
        "content": [{"type": "text", "text": _render(name, result)}],
        "structuredContent": result if isinstance(result, (dict, list)) else {"value": result},
        "isError": blocked is not None,
    }


# ---------------------------------------------------------------- JSON-RPC

def _reply(rid, result=None, error=None) -> Optional[dict]:
    if rid is None:
        return None
    if error is not None:
        return {"jsonrpc": "2.0", "id": rid, "error": error}
    return {"jsonrpc": "2.0", "id": rid, "result": result}


def handle(request: dict) -> Optional[dict]:
    if isinstance(request, list):
        replies = []
        for item in request:
            if isinstance(item, dict):
                reply = handle(item)
            else:
                reply = {"jsonrpc": "2.0", "id": None,
                         "error": {"code": -32600, "message": "invalid request"}}
            if reply is not None:
                replies.append(reply)
        return replies or None
    if not isinstance(request, dict):
        return {"jsonrpc": "2.0", "id": None,
                "error": {"code": -32600, "message": "invalid request"}}
    method = str(request.get("method") or "")
    rid = request.get("id")
    params = request.get("params") or {}

    if method == "initialize":
        info = params.get("clientInfo") or {}
        wanted = str(params.get("protocolVersion") or PREFERRED_PROTOCOL)
        version = wanted if wanted in SUPPORTED_PROTOCOLS else PREFERRED_PROTOCOL
        log(f"initialize from {info.get('name', '?')} {info.get('version', '')} → {version}")
        return _reply(rid, {"protocolVersion": version,
                            "capabilities": {"tools": {"listChanged": False}},
                            "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION},
                            "instructions": ("浏览器能力走本机 Chrome（patchright/cdp/chrome），协议能力走 curl_cffi；"
                                             "先 browser_snapshot 拿 ref，再按 ref 操作；"
                                             "大响应会落 evidence/，返回值只给预览。")})

    if method in ("notifications/initialized", "initialized", "notifications/cancelled"):
        return None

    if method == "ping":
        return _reply(rid, {})

    if method == "tools/list":
        return _reply(rid, {"tools": TOOLS})

    if method == "tools/call":
        name = str(params.get("name") or "")
        args = params.get("arguments") or {}
        if not isinstance(args, dict):
            args = {}
        try:
            return _reply(rid, call_tool(name, args))
        except Exception as exc:  # noqa: BLE001
            log(f"tools/call {name} 失败: {type(exc).__name__}: {exc}")
            return _reply(rid, {"content": [{"type": "text",
                                             "text": f"{type(exc).__name__}: {exc}"}],
                                "isError": True})

    if method.startswith("resources/") or method.startswith("prompts/"):
        return _reply(rid, {"resources": [], "prompts": []} if method.endswith("/list") else {})

    if rid is not None:
        return {"jsonrpc": "2.0", "id": rid,
                "error": {"code": -32601, "message": f"method not found: {method}"}}
    return None


def _shutdown() -> None:
    # 槽位浏览器是共享的：mcp_server 退出不关它（守护进程按空闲 TTL 回收），
    # 只收进程内引擎（protocol 没有浏览器，close 是空操作）。
    client = getattr(E, "client", None)
    if client is None or not hasattr(client, "call"):
        try:
            E.close()
        except Exception:  # noqa: BLE001
            pass
    try:
        bs.stop_browser()
    except Exception:  # noqa: BLE001
        pass


def main(argv: Optional[List[str]] = None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)

    # stdio 协议对编码敏感：Windows 上 Python 默认按 GBK(cp936) 写 stdout，
    # 中文描述/结果会被写坏，ARTEX 侧 JSON 解码直接失败。这里强制 UTF-8。
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, ValueError, OSError):
            pass
    cfg = load_config()
    for arg in argv:
        if arg.startswith("--config="):
            CONFIG_STATE["explicit"] = arg.split("=", 1)[1]
            cfg = load_config(CONFIG_STATE["explicit"])
        elif arg == "--headless":
            cfg["headless"] = True
        elif arg == "--headed":
            cfg["headless"] = False
        elif arg == "--proxy":
            idx = argv.index("--proxy")
            if idx + 1 < len(argv):
                cfg["proxy"] = argv[idx + 1]
            else:
                log("--proxy 缺少参数，忽略")
    bs.configure(cfg, log_callback=log)
    _set_engine(cfg.get("engine", "patchright"))
    _remember_config(cfg)
    atexit.register(_shutdown)

    log(f"引擎={cfg.get('engine')} headless={cfg.get('headless')} "
        f"proxy={cfg.get('proxy') or '直连'}（浏览器惰性启动，第一次导航时才拉起）")

    stdin = sys.stdin
    stdout = sys.stdout
    for line in stdin:
        line = line.strip()
        if not line:
            continue
        _refresh_engine()
        try:
            request = json.loads(line)
        except ValueError:
            stdout.write(json.dumps({"jsonrpc": "2.0", "id": None,
                                     "error": {"code": -32700, "message": "parse error"}}) + "\n")
            stdout.flush()
            continue
        try:
            response = handle(request)
        except Exception as exc:  # noqa: BLE001
            log(f"处理异常: {type(exc).__name__}: {exc}")
            rid = request.get("id") if isinstance(request, dict) else None
            response = {"jsonrpc": "2.0", "id": rid,
                        "error": {"code": -32603, "message": f"{type(exc).__name__}: {exc}"}}
        if response is not None and response != []:
            stdout.write(json.dumps(response, ensure_ascii=False, default=str) + "\n")
            stdout.flush()
    log("stdin 结束，退出前清理浏览器")
    _shutdown()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
