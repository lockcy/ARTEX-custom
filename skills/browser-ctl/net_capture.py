# -*- coding: utf-8 -*-
"""网络留痕：一条请求 → 一行固定结构的记录，三个引擎共用同一套字段。

为什么把「行结构」抽出来：`browser_network_requests` 的返回字段是 agent 学过的契约，
换引擎不能让字段变。chrome（DrissionPage listen）、patchright（Playwright 事件）、
cdp（Network 域）都走 `make_row` / `filter_rows` / `detail_row`，字段级等价由测试保证。

DrissionPage 的 listen 只在 wait() 时给包、没有历史查询接口，所以这里维护每标签页的
缓存队列（超过上限或响应体过大就落盘 evidence/，返回值只给预览 + 文件路径）。
"""
from __future__ import annotations

import threading
import time
from typing import Any, Dict, List, Optional

from engines.common import evidence_name, host_of, redact, write_json

_LOCK = threading.Lock()
_CACHE: Dict[str, List[dict]] = {}
_STARTED: Dict[str, tuple] = {}
DEFAULT_BODY_LIMIT = 1_000_000

#: 清单里不回给 LLM 的重字段（detail 才给）
HEAVY_KEYS = ("req_headers", "resp_headers", "body_preview", "post_preview",
              "body_full", "post_full", "_req_headers_raw", "_resp_headers_raw")


def _body_limit() -> int:
    try:
        from browser_session import cfg

        return int((cfg() or {}).get("capture_body_limit", DEFAULT_BODY_LIMIT) or DEFAULT_BODY_LIMIT)
    except (TypeError, ValueError):
        return DEFAULT_BODY_LIMIT


def cache_limit() -> int:
    """每标签页留痕缓存上限（默认 capture_limit=200），防止长会话内存膨胀。"""
    try:
        from browser_session import cfg

        return max(1, int((cfg() or {}).get("capture_limit", 200) or 200))
    except (TypeError, ValueError):
        return 200


def redact_headers(raw: Optional[Dict[str, Any]], reveal: bool = False) -> Dict[str, str]:
    out: Dict[str, str] = {}
    for key, value in dict(raw or {}).items():
        out[str(key)] = str(value) if reveal else redact(str(key), value)
    return out


def render_table(rows: List[dict]) -> str:
    """三个引擎共用的清单文本：序号 / 状态 / 方法 / 类型 / URL。"""
    lines = [f"# 留痕 {len(rows)} 条（详情用 browser_network_request index=N）",
             "序号  状态  方法   类型        URL"]
    for row in rows:
        lines.append(f"{int(row.get('n') or 0):>3}  {row.get('status') or '---'}  "
                     f"{str(row.get('method') or ''):<6} "
                     f"{str(row.get('type') or '')[:10]:<10} {str(row.get('url') or '')[:110]}")
    return "\n".join(lines)


def make_row(n: int, method: str, url: str, rtype: str = "", status: int = 0,
             failed: bool = False, fail_info: str = "",
             req_headers: Optional[Dict[str, Any]] = None,
             post: str = "", resp_headers: Optional[Dict[str, Any]] = None,
             body: str = "", ts: str = "", reveal: bool = False,
             body_limit: int = 0) -> dict:
    """三个引擎共用的行结构；`reveal=False` 时敏感头脱敏。"""
    limit = int(body_limit or _body_limit())
    post = "" if post is None else str(post)
    body = "" if body is None else str(body)
    post_full = post[:limit]
    body_full = body[:limit]

    return {
        "n": int(n),
        "ts": ts or time.strftime("%H:%M:%S"),
        "method": str(method or ""),
        "url": str(url or ""),
        "host": host_of(url or ""),
        "type": str(rtype or ""),
        "status": int(status or 0),
        "failed": bool(failed),
        "fail_info": str(fail_info or "")[:160],
        "req_headers": redact_headers(req_headers, reveal),
        "_req_headers_raw": {str(k): str(v) for k, v in dict(req_headers or {}).items()},
        "post_len": len(post),
        "post_preview": post[:400],
        "post_full": post_full,
        "post_truncated": len(post) > len(post_full),
        "resp_headers": redact_headers(resp_headers, reveal),
        "_resp_headers_raw": {str(k): str(v) for k, v in dict(resp_headers or {}).items()},
        "body_len": len(body),
        "body_preview": body[:400],
        "body_full": body_full,
        "body_truncated": len(body) > len(body_full),
    }


def filter_rows(items: List[dict], limit: int = 200, host: str = "", keyword: str = "",
                status: Optional[int] = None, types: Optional[List[str]] = None,
                static: bool = False) -> List[dict]:
    """清单过滤：不带重字段，省 token。"""
    out = []
    for row in items:
        if host and host.lower() not in str(row.get("host", "")).lower():
            continue
        if keyword and keyword.lower() not in str(row.get("url", "")).lower() \
                and keyword.lower() not in str(row.get("post_preview", "")).lower():
            continue
        if status is not None and int(row.get("status") or 0) != int(status):
            continue
        if types:
            if str(row.get("type", "")).lower() not in [str(t).lower() for t in types]:
                continue
        elif not static and str(row.get("type", "")).lower() in ("image", "stylesheet", "font",
                                                                 "media", "script"):
            continue
        out.append({k: v for k, v in row.items() if k not in HEAVY_KEYS})
    return out[-int(limit or 200):]


def detail_row(items: List[dict], index: int, body_limit: int = 20000,
               evidence_dir: str = "", save_full: bool = True,
               reveal: bool = False) -> dict:
    """单条详情：默认脱敏，reveal=True 才给原文；超限落盘并回路径。"""
    try:
        pos = int(index) - 1
    except (TypeError, ValueError) as exc:
        raise ValueError(f"index 需为序号，收到 {index!r}") from exc
    if pos < 0 or pos >= len(items):
        raise IndexError(f"没有第 {index} 条留痕（当前 {len(items)} 条，先 browser_navigate 触发请求）")
    row = dict(items[pos])
    raw_req = row.pop("_req_headers_raw", None)
    raw_resp = row.pop("_resp_headers_raw", None)
    body_full = row.pop("body_full", "")
    post_full = row.pop("post_full", "")
    if body_full:
        row["body_preview"] = body_full if body_limit <= 0 else body_full[:body_limit]
    if post_full:
        row["post_preview"] = post_full if body_limit <= 0 else post_full[:body_limit]
    if reveal:
        if raw_req is not None and (raw_req or not row.get("req_headers")):
            row["req_headers"] = raw_req
        if raw_resp is not None and (raw_resp or not row.get("resp_headers")):
            row["resp_headers"] = raw_resp
    else:
        req_src = raw_req if raw_req is not None else (row.get("req_headers") or {})
        resp_src = raw_resp if raw_resp is not None else (row.get("resp_headers") or {})
        row["req_headers"] = {k: redact(k, v) for k, v in req_src.items()}
        row["resp_headers"] = {k: redact(k, v) for k, v in resp_src.items()}
    path = ""
    if save_full and evidence_dir and (row.get("body_len", 0) > body_limit
                                       or row.get("post_len", 0) > body_limit):
        payload = dict(row)
        payload["body"] = body_full
        payload["post"] = post_full
        path = write_json(evidence_dir, evidence_name("net", row.get("url", "")), payload)
        row["evidence_file"] = path
    return row


# ---------------------------------------------------------------- DrissionPage

def ensure_listening(tab, targets: str = "", res_type: Optional[str] = None,
                     method: Optional[str] = None) -> bool:
    """开抓；同参数重复调用直接复用（避免 restart 丢历史）。"""
    key = str(tab.tab_id)
    wanted = (str(targets or ""), str(res_type or ""), str(method or ""))
    with _LOCK:
        if _STARTED.get(key) == wanted:
            return False
    tab.listen.start(targets=targets or None, res_type=res_type, method=method)
    with _LOCK:
        _STARTED[key] = wanted
        _CACHE.setdefault(key, [])
    return True


def _packet_to_row(pk, index: int) -> dict:
    req = getattr(pk, "request", None)
    res = getattr(pk, "response", None)
    try:
        req_headers = dict(req.headers or {})
    except Exception:  # noqa: BLE001
        req_headers = {}
    try:
        res_headers = dict(res.headers or {})
    except Exception:  # noqa: BLE001
        res_headers = {}
    try:
        post = req.postData
        post = "" if post is None else str(post)
    except Exception:  # noqa: BLE001
        post = ""
    try:
        body = res.body
        body = "" if body is None else str(body)
    except Exception:  # noqa: BLE001
        body = ""
    try:
        status = int(res.status) if res is not None and res.status is not None else 0
    except (TypeError, ValueError, AttributeError):
        status = 0
    return make_row(index, str(getattr(pk, "method", "") or ""),
                    str(getattr(pk, "url", "") or ""),
                    str(getattr(pk, "resourceType", "") or ""), status,
                    bool(getattr(pk, "is_failed", False)),
                    str(getattr(pk, "fail_info", "") or ""),
                    req_headers, post, res_headers, body)


def drain(tab, limit: int = 200) -> int:
    """把当前已到达的包抽干进缓存，返回新增条数。"""
    key = str(tab.tab_id)
    new_rows: List[dict] = []
    while len(new_rows) < max(1, limit):
        try:
            pk = tab.listen.wait(count=1, timeout=0.05, raise_err=False)
        except Exception:  # noqa: BLE001
            break
        # DrissionPage 4.1.x：wait() 超时返回 False（不是 None），非包对象一律终止抽干
        if pk is None or pk is False or not hasattr(pk, "request"):
            break
        with _LOCK:
            index = len(_CACHE.get(key, [])) + len(new_rows) + 1
        new_rows.append(_packet_to_row(pk, index))
    if new_rows:
        with _LOCK:
            items = _CACHE.setdefault(key, [])
            items.extend(new_rows)
            cap = cache_limit()
            if len(items) > cap:
                del items[:len(items) - cap]
            for index, row in enumerate(items, 1):
                row["n"] = index
    return len(new_rows)


def rows(tab, limit: int = 200, host: str = "", keyword: str = "",
         status: Optional[int] = None, types: Optional[List[str]] = None,
         static: bool = False) -> List[dict]:
    drain(tab)
    key = str(tab.tab_id)
    with _LOCK:
        items = list(_CACHE.get(key, []))
    return filter_rows(items, limit=limit, host=host, keyword=keyword,
                       status=status, types=types, static=static)


def detail(tab, index: int, body_limit: int = 20000,
           evidence_dir: str = "", save_full: bool = True,
           reveal: bool = False) -> dict:
    """取单条请求全量详情（默认脱敏）；响应体超限时落盘。"""
    drain(tab)
    key = str(tab.tab_id)
    with _LOCK:
        items = list(_CACHE.get(key, []))
    return detail_row(items, index, body_limit=body_limit, evidence_dir=evidence_dir,
                      save_full=save_full, reveal=reveal)


def clear(tab) -> int:
    key = str(tab.tab_id)
    with _LOCK:
        removed = len(_CACHE.get(key, []))
        _CACHE[key] = []
    try:
        tab.listen.clear()
    except Exception:  # noqa: BLE001
        pass
    return removed


def stop(tab) -> None:
    key = str(tab.tab_id)
    try:
        tab.listen.stop()
    except Exception:  # noqa: BLE001
        pass
    with _LOCK:
        _STARTED.pop(key, None)


def captured_count(tab) -> int:
    with _LOCK:
        return len(_CACHE.get(str(tab.tab_id), []))


def count_for(tab_id) -> int:
    with _LOCK:
        return len(_CACHE.get(str(tab_id), []))
