# -*- coding: utf-8 -*-
"""能力声明：引擎声明、工具映射、闸门一致性。"""
import pytest

import engines
import mcp_server as m
from engines import capabilities


def test_every_engine_declares_capabilities():
    for name in engines.names():
        engine = engines.get_engine(name)
        declared = getattr(engine, "CAPABILITIES", None)
        assert isinstance(declared, frozenset) and declared, name
        assert callable(getattr(engine, "supports", None)), name


def test_capability_matrix_matches_design():
    assert engines.capabilities_of("chrome") == capabilities.CHROME
    assert engines.capabilities_of("patchright") == capabilities.BROWSER_ALL
    assert engines.capabilities_of("cdp") == capabilities.CDP
    assert engines.capabilities_of("protocol") == capabilities.PROTOCOL
    # chrome 没有 live_view（实现直接抛 RuntimeError，声明不能放行）
    assert capabilities.LIVE_VIEW not in engines.capabilities_of("chrome")
    # cdp 刻意不发 Runtime.enable
    assert capabilities.CONSOLE not in engines.capabilities_of("cdp")
    assert capabilities.NETWORK in engines.capabilities_of("cdp")
    assert capabilities.LIVE_VIEW in engines.capabilities_of("cdp")


def test_supports_helper():
    assert engines.supports("patchright", "console") is True
    assert engines.supports("cdp", "console") is False
    assert engines.supports("protocol", "http") is True
    assert engines.supports("protocol", "network") is False


def test_hybrid_resolves_to_a_browser_engine():
    """hybrid 不是注册表里的引擎，但取引擎时不能 KeyError。"""
    engine = engines.get_engine("hybrid")
    assert engine is not None
    assert getattr(engine, "NAME", "") in engines.BROWSER_ENGINES


def test_tool_capability_map_covers_dispatch():
    for tool, cap in m.TOOL_CAPABILITY.items():
        assert tool in m.DISPATCH, f"{tool} 不在 DISPATCH 里"
        assert cap in capabilities.DESCRIPTIONS, f"{cap} 没有说明"


def test_every_declared_capability_has_a_supporter():
    for cap in capabilities.DESCRIPTIONS:
        assert any(engines.supports(name, cap) for name in engines.names()), cap


def test_extension_is_gone():
    assert "extension" not in engines.names()
    # 旧配置里写 extension 时回落到默认引擎，而不是 KeyError
    assert engines.resolve("extension") == "patchright"
    assert "extension" not in {tool["name"] for tool in m.TOOLS}
    for tool in m.TOOLS:
        enum = (tool.get("inputSchema", {}).get("properties", {})
                .get("engine", {}).get("enum") or [])
        assert "extension" not in enum, tool["name"]


def test_capability_gate_error_sets_is_error(monkeypatch):
    monkeypatch.setattr(m, "E", m.engines.get_engine("cdp"))
    out = m.call_tool("browser_console_messages", {})
    assert out["isError"] is True
    assert out["structuredContent"]["capability"] == "console"


def test_capability_gate_blocks_live_view_on_chrome(monkeypatch):
    monkeypatch.setattr(m, "E", m.engines.get_engine("chrome"))
    out = m.call_tool("browser_live_view", {})
    assert out["isError"] is True
    assert out["structuredContent"]["capability"] == "live_view"
    assert "patchright" in out["structuredContent"]["supported_by"]


def test_chrome_status_capabilities_exclude_live_view(monkeypatch):
    monkeypatch.setattr(m, "E", m.engines.get_engine("chrome"))
    data = m.call_tool("browser_status", {})["structuredContent"]
    assert "live_view" not in data["capabilities"]
    assert "network" in data["capabilities"]


def test_capability_gate_allows_http_on_browser_engines(monkeypatch):
    """HTTP 协议复放由进程内 protocol 模块提供，不依赖当前浏览器引擎。"""
    monkeypatch.setattr(m, "E", m.engines.get_engine("patchright"))
    assert m._capability_error("browser_http_request") is None
    assert m._capability_error("browser_http_batch") is None


def test_hybrid_fallback_uses_chrome_when_config_engine_is_protocol(monkeypatch):
    import config as config_mod

    monkeypatch.setattr(config_mod, "load_config", lambda *a, **k: {"engine": "protocol"})
    assert engines.get_engine("hybrid").NAME == "chrome"
    proxy = engines.proxy_for("hybrid", {"engine": "protocol"})
    assert proxy.engine_name == "chrome"
