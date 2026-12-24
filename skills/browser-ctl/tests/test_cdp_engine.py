# -*- coding: utf-8 -*-
"""cdp 引擎自检：用假 CDP 会话验证参数映射，不启动真 Chrome。"""
from __future__ import annotations

import json

import pytest

from engines import cdp


class FakeProc:
    def poll(self):
        return None

    def terminate(self):
        pass


class FakeCDP:
    def __init__(self):
        self.calls = []
        self.events = []
        self.url = "https://example.com/"

    def call(self, method, params=None, session=None, timeout=30.0):
        self.calls.append((method, params or {}, session))
        if method == "Target.getTargets":
            return {"targetInfos": [{"type": "page", "targetId": "t1",
                                     "url": self.url, "title": "Example"}]}
        if method == "Target.attachToTarget":
            return {"sessionId": "s1"}
        if method == "Target.createTarget":
            return {"targetId": "t2"}
        if method == "Network.getCookies":
            return {"cookies": [{"name": "sid", "value": "0123456789abcdef0123456789",
                                 "domain": ".example.com", "path": "/"}]}
        if method == "Network.setCookie":
            return {"success": params.get("name") != "broken"}
        if method == "Page.captureScreenshot":
            return {"data": "aGVsbG8="}
        return {}

    def eval(self, expression, session, timeout=20.0):
        if "readyState" in expression:
            return "complete"
        if "document.title" in expression:
            return "Example"
        if "location.href" in expression:
            return self.url
        if "visibilityState" in expression or "cf_frames" in expression:
            return {"title": "Example", "text": "hello world", "hits": [],
                    "visibility": "visible", "text_len": 11, "cf_frames": [],
                    "token": "", "href": self.url, "viewport": [900, 700],
                    "focused": True, "ready": "complete"}
        if "data-artex-ref" in expression and "getBoundingClientRect" in expression:
            return {"x": 10, "y": 20, "w": 30, "h": 10}
        if "data-artex-ref" in expression and "el.value" in expression:
            return 5
        if "querySelectorAll" in expression:
            return {"refs": "[r0] <button> Go", "count": 1, "text": "hello",
                    "url": self.url, "title": "Example"}
        return None


@pytest.fixture()
def fake(monkeypatch):
    cdp._STATE.update({"cdp": FakeCDP(), "proc": FakeProc(), "port": 9333,
                       "profile": "C:/tmp/cdp", "sessions": {}, "urls": {}, "titles": {}})
    monkeypatch.setattr(cdp, "_cfg", lambda: {"challenge_settle_s": 0, "timeout_page_load": 1,
                                              "snapshot_max_nodes": 50, "capture_body_limit": 1000})
    yield cdp._STATE["cdp"]
    cdp._STATE.update({"cdp": None, "proc": None, "sessions": {}})


def test_status_reports_tabs(fake):
    out = cdp.status()
    assert out["engine"] == "cdp" and out["connected"] is True
    assert out["tabs"][0]["id"] == "t1"


def test_navigate_uses_page_navigate_and_settles(fake):
    out = cdp.navigate("https://example.com/", snapshot=False)
    methods = [c[0] for c in fake.calls]
    assert "Page.navigate" in methods
    assert out["url"] == "https://example.com/"
    assert out["challenge"]["grade"] == "none"


def test_navigate_capture_enables_network_before_navigation(fake):
    cdp.navigate("https://example.com/", snapshot=False, capture=True)
    methods = [c[0] for c in fake.calls]
    assert "Network.enable" in methods
    assert methods.index("Network.enable") < methods.index("Page.navigate")


def test_navigate_blocks_block_hosts(fake, monkeypatch):
    monkeypatch.setattr(cdp, "_cfg", lambda: {"block_hosts": ["blocked.test"],
                                              "challenge_settle_s": 0,
                                              "timeout_page_load": 1})
    with pytest.raises(RuntimeError, match="block_hosts"):
        cdp.navigate("https://blocked.test/", snapshot=False)


def test_ensure_attaches_external_chrome(tmp_path, monkeypatch):
    monkeypatch.setattr(cdp, "_cfg", lambda: {"connect_mode": "attach",
                                              "debug_addr": "127.0.0.1:9222"})
    monkeypatch.setattr(cdp, "_profile", lambda: str(tmp_path))
    monkeypatch.setattr(cdp.C, "debug_ws",
                        lambda addr: ("127.0.0.1", 9222, "/devtools/browser/x"))

    class FakeWS:
        def close(self):
            pass

    class FakeCDP:
        def close(self):
            pass

    monkeypatch.setattr(cdp.C, "WS", lambda *a, **k: FakeWS())
    monkeypatch.setattr(cdp.C, "CDP", lambda ws: FakeCDP())
    cdp._STATE.update({"cdp": None, "proc": None, "attached": False})
    try:
        out = cdp._ensure()
        assert out is cdp._STATE["cdp"]
        assert cdp._STATE["attached"] is True and cdp._STATE["proc"] is None
    finally:
        cdp._STATE.update({"cdp": None, "proc": None, "attached": False})


def test_ensure_attach_failure_is_readable(tmp_path, monkeypatch):
    monkeypatch.setattr(cdp, "_cfg", lambda: {"connect_mode": "attach",
                                              "debug_addr": "127.0.0.1:9222"})
    monkeypatch.setattr(cdp, "_profile", lambda: str(tmp_path))
    monkeypatch.setattr(cdp.C, "debug_ws",
                        lambda addr: (_ for _ in ()).throw(OSError("connection refused")))
    with pytest.raises(RuntimeError, match="attach 失败"):
        cdp._ensure()


def test_attach_applies_block_hosts_and_focus_config(fake, monkeypatch):
    monkeypatch.setattr(cdp, "_cfg", lambda: {"block_hosts": ["blocked.test"],
                                              "focus_emulation": False})
    cdp._attach("t1")
    methods = [c[0] for c in fake.calls]
    assert "Network.setBlockedURLs" in methods
    assert "Emulation.setFocusEmulationEnabled" not in methods


def test_click_dispatches_real_mouse_events(fake):
    out = cdp.click("r0", snapshot_after=False)
    methods = [c[0] for c in fake.calls]
    assert methods.count("Input.dispatchMouseEvent") >= 3
    assert out["clicked"] == "r0"


def test_fill_inserts_text_and_reads_back(fake):
    out = cdp.fill("r0", "hello", snapshot_after=False)
    methods = [c[0] for c in fake.calls]
    assert "Input.insertText" in methods
    assert out["value_len"] == 5 and out["verified"] is True


def test_cookies_set_maps_extension_jar(fake):
    out = cdp.cookies(action="set", items=[
        {"name": "cf_clearance", "value": "abc", "domain": ".example.com", "path": "/",
         "secure": True, "httpOnly": True, "sameSite": "no_restriction",
         "expirationDate": 1893456000.5},
        {"name": "broken", "value": "x", "domain": ".example.com", "path": "/"},
        {"value": "no-name"},
    ])
    assert out["set"] == 1
    assert [row["name"] for row in out["failed"]] == ["broken", ""]
    params = [c[1] for c in fake.calls if c[0] == "Network.setCookie"][0]
    assert params["expires"] == 1893456000.5 and params["sameSite"] == "None"


def test_cookies_list_redacts_unless_reveal(fake):
    hidden = cdp.cookies()["cookies"][0]["value"]
    shown = cdp.cookies(reveal=True)["cookies"][0]["value"]
    assert hidden != shown and "…" in hidden
    assert shown == "0123456789abcdef0123456789"


def test_tabs_new_and_list(fake):
    assert cdp.tabs("list")["count"] == 1
    out = cdp.tabs("new", url="https://example.com/x")
    assert out["created"] and out["activated"] is False


def test_console_stays_unsupported_by_design():
    """cdp 刻意不发 Runtime.enable：console 明确不支持，而不是空返回。"""
    out = cdp.console_messages()
    assert out["capability"] == "console" and out["supported"] is False
    assert "patchright" in out["hint"]


def test_unknown_method_returns_error_not_attributeerror():
    out = cdp.__getattr__("no_such_method")()
    assert "error" in out and "no_such_method" in out["error"]


def test_capabilities_declare_no_console():
    from engines import capabilities

    assert capabilities.CONSOLE not in cdp.CAPABILITIES
    assert capabilities.NETWORK in cdp.CAPABILITIES
    assert capabilities.LIVE_VIEW in cdp.CAPABILITIES
    assert cdp.supports("network") and not cdp.supports("console")
