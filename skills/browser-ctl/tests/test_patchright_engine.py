# -*- coding: utf-8 -*-
"""patchright 引擎自检：用假 page/context 验证参数映射，不启动真浏览器。"""
from __future__ import annotations

import pytest

from engines import patchright as pr


class FakeSession:
    def __init__(self):
        self.calls = []

    def send(self, method, params=None):
        self.calls.append((method, params or {}))
        if method == "Target.getTargets":
            return {"targetInfos": []}
        if method == "DOM.getDocument":
            return {"root": {"nodeName": "#document", "children": []}}
        return {}


class FakePage:
    def __init__(self, url="https://example.com/"):
        self.url = url
        self.context = None
        self.clicks = []
        self.fills = {}
        self.values = {}
        self.viewport = None

    def title(self):
        return "Example"

    def goto(self, url, **kwargs):
        self.url = url

    def reload(self, **kwargs):
        pass

    def go_back(self, **kwargs):
        pass

    def evaluate(self, expr, arg=None):
        if isinstance(expr, str) and "readyState" in expr:
            return "complete"
        if isinstance(expr, str) and "visibilityState" in expr:
            return {"title": "Example", "text": "hello", "hits": [], "visibility": "visible",
                    "text_len": 5, "cf_frames": [], "token": "", "href": self.url,
                    "viewport": [900, 700], "focused": True, "ready": "complete"}
        if isinstance(expr, str) and "data-artex-ref" in expr and "querySelectorAll" in expr:
            return {"refs": "[r0] <button> Go", "count": 1, "url": self.url, "title": "Example"}
        if isinstance(expr, str) and "localStorage" in expr:
            return {"local": {"k": "v"}, "session": {}}
        return None

    def query_selector(self, selector):
        return object() if "data-artex-ref" in selector or selector == "body" else None

    def click(self, selector, **kwargs):
        self.clicks.append((selector, kwargs))

    def fill(self, selector, text):
        self.fills[selector] = text
        self.values[selector] = text

    def input_value(self, selector):
        return self.values.get(selector, "")

    def press(self, selector, key):
        self.clicks.append((selector, {"press": key}))

    def inner_text(self, selector):
        return "hello world"

    def content(self):
        return "<html></html>"

    def screenshot(self, **kwargs):
        return b"png"

    def set_viewport_size(self, size):
        self.viewport = size

    def bring_to_front(self):
        pass

    def close(self):
        pass

    def wait_for_selector(self, selector, timeout=0):
        return object()

    def wait_for_load_state(self, state, timeout=0):
        pass

    def wait_for_timeout(self, ms):
        pass

    def wait_for_function(self, expr, arg=None, timeout=0):
        pass

    def set_input_files(self, selector, paths):
        self.fills[selector] = paths

    def drag_and_drop(self, src, dst):
        pass

    def add_init_script(self, script):
        pass

    def set_extra_http_headers(self, headers):
        pass

    def emulate_media(self, **kwargs):
        pass

    def set_checked(self, selector, on):
        self.values[selector] = on

    def is_checked(self, selector):
        return True

    def select_option(self, selector, **kwargs):
        return ["v1"]

    def hover(self, selector):
        pass

    def eval_on_selector(self, selector, expr):
        pass

    def once(self, event, handler):
        pass


class FakeContext:
    def __init__(self):
        page = FakePage()
        page.context = self
        self._pages = [page]
        self.added = []

    @property
    def pages(self):
        return self._pages

    def new_page(self):
        page = FakePage("about:blank")
        page.context = self
        self._pages.append(page)
        return page

    def cookies(self):
        return [{"name": "sid", "value": "0123456789abcdef0123456789",
                 "domain": ".example.com", "path": "/"}]

    def add_cookies(self, rows):
        self.added.extend(rows)

    def new_cdp_session(self, page):
        return FakeSession()


@pytest.fixture()
def fake(monkeypatch):
    ctx = FakeContext()
    pr._FOCUS_APPLIED.clear()
    pr._STATE.update({"ctx": ctx, "pw": None, "profile": "C:/tmp/pr", "pages": {},
                      "cdp": {}, "current": ""})
    monkeypatch.setattr(pr, "_cfg", lambda: {"challenge_settle_s": 0, "timeout_page_load": 1,
                                             "snapshot_max_nodes": 50, "capture_body_limit": 1000,
                                             "challenge_auto_pass_s": 0})
    yield ctx
    pr._STATE.update({"ctx": None, "pw": None, "pages": {}, "cdp": {}, "current": ""})


def test_status_reports_tabs(fake):
    out = pr.status()
    assert out["engine"] == "patchright" and out["connected"] is True
    assert out["tabs"][0]["url"] == "https://example.com/"


def test_navigate_uses_goto_and_settles(fake):
    out = pr.navigate("https://example.com/login", snapshot=False)
    assert out["url"] == "https://example.com/login"
    assert out["challenge"]["grade"] == "none"


def test_navigate_blocks_block_hosts(fake, monkeypatch):
    monkeypatch.setattr(pr, "_cfg", lambda: {"block_hosts": ["blocked.test"],
                                             "challenge_settle_s": 0,
                                             "timeout_page_load": 1})
    with pytest.raises(RuntimeError, match="block_hosts"):
        pr.navigate("https://blocked.test/", snapshot=False)


def test_ensure_attaches_external_chrome(tmp_path, monkeypatch):
    import sys
    import types

    class FakeBrowser:
        def __init__(self, ctx):
            self.contexts = [ctx]
            self.closed = False

        def close(self):
            self.closed = True

    class FakeChromium:
        def __init__(self, browser):
            self.browser = browser

        def connect_over_cdp(self, url, timeout=0):
            return self.browser

    class FakePW:
        def __init__(self, browser):
            self.chromium = FakeChromium(browser)
            self.stopped = False

        def start(self):
            return self

        def stop(self):
            self.stopped = True

    ctx = FakeContext()
    browser = FakeBrowser(ctx)
    pw = FakePW(browser)
    fake_mod = types.ModuleType("patchright.sync_api")
    fake_mod.sync_playwright = lambda: pw
    monkeypatch.setitem(sys.modules, "patchright.sync_api", fake_mod)
    monkeypatch.setattr(pr, "_cfg", lambda: {"connect_mode": "attach",
                                             "debug_addr": "127.0.0.1:9222"})
    monkeypatch.setattr(pr, "_profile", lambda: str(tmp_path))
    pr._STATE.update({"pw": None, "browser": None, "ctx": None, "attached": False})
    try:
        out = pr._ensure()
        assert out is ctx
        assert pr._STATE["attached"] is True
        assert pr._STATE["browser"] is browser
    finally:
        pr._STATE.update({"pw": None, "browser": None, "ctx": None, "attached": False})


def test_focus_emulation_applies_cdp(fake):
    page = fake.pages[0]
    pr._page()
    session = pr._STATE["cdp"][str(id(page))]
    methods = [call[0] for call in session.calls]
    assert "Emulation.setFocusEmulationEnabled" in methods
    assert "Page.setWebLifecycleState" in methods


def test_snapshot_returns_refs(fake):
    out = pr.snapshot()
    assert out["count"] == 1 and "[r0]" in out["text"]


def test_click_uses_playwright_click(fake):
    page = fake.pages[0]
    out = pr.click("r0", snapshot_after=False)
    assert out["clicked"] == "r0"
    assert page.clicks and page.clicks[0][0] == '[data-artex-ref="r0"]'


def test_fill_reads_back_value(fake):
    out = pr.fill("r0", "hello", snapshot_after=False)
    assert out["value_len"] == 5 and out["verified"] is True


def test_cookies_set_and_list(fake):
    out = pr.cookies(action="set", items=[
        {"name": "cf_clearance", "value": "abc", "domain": ".example.com", "path": "/",
         "secure": True, "httpOnly": True, "sameSite": "no_restriction",
         "expirationDate": 1893456000.5},
        {"value": "no-name"},
    ])
    assert out["set"] == 1
    assert fake.added[0]["sameSite"] == "None" and fake.added[0]["expires"] == 1893456000.5
    hidden = pr.cookies()["cookies"][0]["value"]
    shown = pr.cookies(reveal=True)["cookies"][0]["value"]
    assert hidden != shown and len(hidden) < len(shown)


def test_tabs_list_and_new(fake):
    assert pr.tabs("list")["count"] == 1
    out = pr.tabs("new", url="https://example.com/x")
    assert out["created"] and out["url"] == "https://example.com/x"


def test_capture_and_console_are_available(fake):
    """抓包/console/live_view 已迁移到 patchright，不再是空返回。"""
    listed = pr.requests_list()
    assert listed["count"] == 0 and "table" in listed
    assert pr.console_messages()["count"] == 0
    assert pr.live_view("status")["live"]["running"] is False


def test_capabilities_cover_browser_surface():
    from engines import capabilities

    assert pr.CAPABILITIES == capabilities.BROWSER_ALL
    assert pr.supports("network") and pr.supports("console") and pr.supports("live_view")
