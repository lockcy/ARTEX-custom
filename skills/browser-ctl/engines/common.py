# -*- coding: utf-8 -*-
"""引擎共用工具（对应 grokRegister-cpa 的 email_providers/common.py 位置）。"""
from __future__ import annotations

import hashlib
import json
import os
import re
import time
import uuid
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urlsplit, urlunsplit

SENSITIVE_HEADERS = {
    "authorization", "proxy-authorization", "cookie", "set-cookie",
    "x-api-key", "api-key", "apikey", "x-auth-token", "token",
    "openai-key", "anthropic-key", "x-goog-api-key",
}

REF_RE = re.compile(r"^(?:e|ref)?\.?\[?(\d+)\]?$", re.IGNORECASE)


ALLOWED_SCHEMES = ("http", "https", "file", "about", "data", "ws", "wss")


def normalize_url(url: str, allow_file: bool = True) -> str:
    """校验并补齐 URL；非法输入抛 ValueError（工具层统一转成 MCP error）。

    - 裸主机名补 https://；尖括号包裹（copy-as-curl 常带）先剥掉；
    - 协议按 `^[a-z][a-z0-9+.-]*:` 判定，所以 about:blank / data: 不会被误加前缀，
      而 javascript: 这类落到白名单外被拒。
    """
    raw = str(url or "").strip().strip("<>").strip()
    if not raw:
        raise ValueError("url 不能为空")
    matched = re.match(r"^([a-zA-Z][a-zA-Z0-9+.\-]*):", raw)
    scheme = matched.group(1).lower() if matched else "https"
    if not matched:
        raw = "https://" + raw
    if scheme not in ALLOWED_SCHEMES:
        raise ValueError(f"不支持的协议: {scheme}")
    if scheme == "file" and not allow_file:
        raise ValueError("配置已禁止 file: URL")
    parts = urlsplit(raw)
    if scheme in ("http", "https", "ws", "wss") and not parts.netloc:
        raise ValueError("URL 缺少主机名")
    return urlunsplit((parts.scheme or scheme, parts.netloc,
                       parts.path or ("/" if parts.netloc else ""),
                       parts.query, parts.fragment))


def host_of(url: str) -> str:
    try:
        return (urlsplit(str(url or "")).hostname or "").lower()
    except ValueError:
        return ""


def is_blocked(url: str, block_hosts: Optional[List[str]]) -> bool:
    host = host_of(url)
    if not host:
        return False
    for pattern in block_hosts or []:
        needle = str(pattern).strip().lower().lstrip(".")
        if needle and (host == needle or host.endswith("." + needle)):
            return True
    return False


def redact(name: str, value: Any) -> str:
    """敏感头只留前后各 4 字符，避免把凭据整段送进 LLM 上下文与库留痕。"""
    text = "" if value is None else str(value)
    if str(name).strip().lower() not in SENSITIVE_HEADERS:
        return text
    if len(text) <= 12:
        return "***"
    return f"{text[:4]}…{text[-4:]}（已脱敏，原文见留痕文件）"


def clip(text: Any, limit: int) -> Tuple[str, bool]:
    body = text if isinstance(text, str) else json.dumps(text, ensure_ascii=False, default=str)
    if limit <= 0 or len(body) <= limit:
        return body, False
    return body[:limit] + f"\n…[截断，共 {len(body)} 字符]", True


def sha16(payload: Any) -> str:
    if isinstance(payload, (dict, list)):
        payload = json.dumps(payload, ensure_ascii=False, sort_keys=True, default=str)
    return hashlib.sha256(str(payload).encode("utf-8", "ignore")).hexdigest()[:16]


def slug(text: str, maxlen: int = 48) -> str:
    cleaned = re.sub(r"[^0-9A-Za-z._-]+", "_", str(text or "")).strip("_")
    return (cleaned[:maxlen] or "x").rstrip("._-") or "x"


def evidence_name(prefix: str, url: str = "", suffix: str = ".json") -> str:
    host = host_of(url) or "local"
    stamp = time.strftime("%Y%m%d-%H%M%S")
    digest = sha16(f"{prefix}|{url or ''}")
    unique = uuid.uuid4().hex[:8]
    return f"{stamp}_{slug(prefix)}_{host}_{digest}_{unique}{suffix}"


def write_json(dirpath: str, filename: str, payload: Any) -> str:
    os.makedirs(dirpath, exist_ok=True)
    path = os.path.join(dirpath, filename)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=1, default=str)
    return path


def coerce_locator(ref: Any) -> str:
    """把 agent 给的 ref/选择器归一成 DrissionPage locator 字符串。

    支持：纯序号 ref（"3" / "e3" / "ref.3"）、css:、xpath:、id:、tag:、text:、
    以及裸 #id / .class（按 css 处理）。
    """
    raw = str(ref or "").strip()
    if not raw:
        raise ValueError("ref 不能为空")
    if REF_RE.match(raw):
        return f"@ref={REF_RE.match(raw).group(1)}"
    for prefix in ("css:", "xpath:", "id:", "tag:", "text:", "contain_text:", "loc:"):
        if raw.startswith(prefix):
            return raw
    if raw.startswith("//") or raw.startswith("(//"):
        return "xpath:" + raw
    if re.match(r"^[#.\[]", raw):
        return "css:" + raw
    return raw


def find_matches(snapshot_text: str, text: str = "", regex: str = "",
                 flags: str = "i") -> Dict[str, Any]:
    """在快照行里按文本/正则过滤，并把每行开头的 ref 单独提出来。"""
    lines = str(snapshot_text or "").splitlines()
    hits: List[str] = []
    if regex:
        pattern = re.compile(regex, re.I if "i" in str(flags).lower() else 0)
        hits = [line for line in lines if pattern.search(line)]
    elif text:
        needle = str(text).lower()
        hits = [line for line in lines if needle in line.lower()]
    else:
        raise ValueError("text 与 regex 至少给一个")
    refs: List[str] = []
    matches: List[Dict[str, str]] = []
    for line in hits[:60]:
        # patchright/cdp 快照行以 "[e1]" 开头；chrome(DrissionPage) 引擎以 "- [1]" 开头
        matched = re.match(r"^\s*(?:-\s*)?\[([^\]]+)\]", line)
        ref = matched.group(1) if matched else ""
        refs.append(ref)
        matches.append({"ref": ref, "line": line})
    return {"matched": len(hits), "refs": refs, "matches": matches, "lines": hits[:60]}


def parse_kv_pairs(items: Any, keys: Tuple[str, str] = ("name", "value")) -> Dict[str, str]:
    """把 LLM 传来的 [{"name":..,"value":..}] 或 {"k":"v"} 统一成 dict。"""
    out: Dict[str, str] = {}
    if isinstance(items, dict):
        for k, v in items.items():
            out[str(k)] = "" if v is None else str(v)
        return out
    if isinstance(items, list):
        for item in items:
            if isinstance(item, dict):
                name = item.get(keys[0]) or item.get("key") or item.get("selector")
                if name is None:
                    continue
                out[str(name)] = "" if item.get(keys[1]) is None else str(item.get(keys[1]))
    return out
