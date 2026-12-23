# -*- coding: utf-8 -*-
"""引擎注册表：一个 config 键选后端。

浏览器引擎（chrome / cdp / patchright）跑在槽位守护进程里，由 `proxy_for` 包成
`SlotProxy`；协议引擎（protocol）不开浏览器，留在 mcp_server 进程内直接跑。
新增引擎只要：写一个模块 + 声明 `CAPABILITIES` + 在 `ENGINES` 注册一行。
"""
from __future__ import annotations

from typing import Any, Dict, FrozenSet, List

from . import capabilities, cdp, chrome, patchright, protocol

ENGINES: Dict[str, Any] = {
    "chrome": chrome,
    "protocol": protocol,
    "cdp": cdp,
    "patchright": patchright,
}

#: 跑在槽位守护进程里的引擎（一槽位一浏览器进程）
BROWSER_ENGINES = ("chrome", "cdp", "patchright")

ALIAS = {
    "browser": "chrome",
    "drission": "chrome",
    "http": "protocol",
    "curl": "protocol",
    "requests": "protocol",
    "native": "cdp",
    "zero": "cdp",
    "pr": "patchright",
    "stealth": "patchright",
    "real": "patchright",
}

#: 槽位守护进程注入的 profile 目录（进程级；mcp_server 进程不设置）
_PROFILE_OVERRIDE = ""


def set_profile_override(path: str) -> None:
    global _PROFILE_OVERRIDE
    _PROFILE_OVERRIDE = str(path or "")


def profile_override() -> str:
    return _PROFILE_OVERRIDE


def resolve(name: str) -> str:
    key = str(name or "patchright").strip().lower()
    key = ALIAS.get(key, key)
    if key == "hybrid":
        return "hybrid"
    return key if key in ENGINES else "patchright"


def hybrid_fallback(key: str) -> str:
    """hybrid 的浏览器回退目标：protocol 不能当浏览器引擎，回退 chrome。"""
    if key == "hybrid":
        return "patchright"
    if key == "protocol":
        return "chrome"
    return key


def get_engine(name: str):
    key = resolve(name)
    if key == "hybrid":
        from config import load_config

        key = hybrid_fallback(resolve(load_config().get("engine", "patchright")))
    return ENGINES[key]


def names() -> List[str]:
    return sorted(ENGINES)


def capabilities_of(name: str) -> FrozenSet[str]:
    return frozenset(getattr(get_engine(name), "CAPABILITIES", frozenset()))


def supports(name: str, cap: str) -> bool:
    return capabilities.supports(capabilities_of(name), cap)


def proxy_for(name: str, cfg: Dict[str, Any] | None = None, log=None,
              task: str = "", identity: str = ""):
    """浏览器引擎 → 槽位代理；协议引擎 → 模块本身。"""
    from .proxy import SlotProxy

    key = resolve(name)
    if key == "protocol":
        return ENGINES["protocol"]
    if key == "hybrid":
        key = hybrid_fallback(resolve((cfg or {}).get("engine", "patchright")))
    import slot_client

    client = slot_client.client_for(key, cfg or {}, log=log, task=task, identity=identity)
    return SlotProxy(key, client, log=log)
