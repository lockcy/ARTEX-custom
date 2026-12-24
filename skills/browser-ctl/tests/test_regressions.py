# -*- coding: utf-8 -*-
"""四条主项的回归护栏：ref/find/动作契约、抓包、storage_state。"""
from __future__ import annotations

import json
import os

import pytest

from engines import cdp, patchright as pr


class FakePage:
    def __init__(self, url="https://example.com/"):
        self.url = url
        self.context = None
        self.clicks = []
        self.selects = []
        self.waits = []
        self.front = 0
        self.evals = []
        self.gotos = []

    def title(self):
        return "Example"

    def goto(self, url, **kwargs):
        self.gotos.append(url)
        self.url = url

    def evaluate(self, expr, arg=None):
        self.evals.append((expr, arg))
        if "querySelectorAll" in expr:
            return {"refs": "[r0] <button> Go\n[r1] <a> Docs", "count": 2,
                    "url": self.url, "title": "Example"}
        if "Object.entries(localStorage)" in expr:
            return {"ls": [["token", "abc"], ["theme", "dark"]],
                    "ss": [["sid", "s1"]], "err": ""}
        if "navigator.userAgent" in expr:
            return "Mozilla/5.0 Chrome/158"
        return None

    def query_selector(self, selector):
        return object()

    def click(self, selector, **kwargs):
        self.clicks.append((selector, kwargs))

    def fill(self, selector, text):
        pass

    def input_value(self, selector):
        return ""

    def press(self, selector, key):
        pass

    def inner_text(self, selector):
        return ""

    def content(self):
        return ""

    def screenshot(self, **kwargs):
        if kwargs.get("path"):
            with open(kwargs["path"], "wb") as fh:
                fh.write(b"png")
        return b"png"

    def bring_to_front(self):
        self.front += 1

    def close(self):
        pass

    def wait_for_selector(self, selector, **kwargs):
        self.waits.append(("selector", selector, kwargs))

    def wait_for_load_state(self, state, **kwargs):
        self.waits.append(("load", state, kwargs))

    def wait_for_function(self, expr, arg=None, **kwargs):
        self.waits.append(("function", expr, arg, kwargs))

    def wait_for_timeout(self, ms):
        pass

    def select_option(self, selector, **kwargs):
        self.selects.append((selector, kwargs))
        return ["v1"]

    def set_input_files(self, selector, paths):
        self.clicks.append(("upload", selector, paths))

    def drag_and_drop(self, src, dst):
        self.clicks.append(("drag", src, dst))

    def set_checked(self, selector, on):
        pass

    def is_checked(self, selector):
        return True

    def hover(self, selector):
        pass

    def eval_on_selector(self, selector, expr):
        pass

    def once(self, event, handler):
        pass

    def on(self, event, handler):
        pass


class FakeContext:
    def __init__(self):
        self._pages = [FakePage()]
        self._pages[0].context = self

    @property
    def pages(self):
        return self._pages

    def new_page(self):
        page = FakePage("about:blank")
        page.context = self
        self._pages.append(page)
        return page

    def cookies(self):
        return [{"name": "sid", "value": "0123456789abcdef",
                 "domain": ".example.com", "path": "/"}]

    def add_cookies(self, rows):
        pass

    def new_cdp_session(self, page):
        return None


@pytest.fixture()
def patchright_fake(monkeypatch, tmp_path):
    ctx = FakeContext()
    pr._STATE.update({"ctx": ctx, "pw": None, "profile": str(tmp_path / "pr"),
                      "pages": {}, "cdp": {}, "current": ""})
    monkeypatch.setattr(pr, "_cfg", lambda: {
        "challenge_settle_s": 0, "timeout_page_load": 1, "snapshot_max_nodes": 50,
        "capture_body_limit": 1000, "challenge_auto_pass_s": 0})
    monkeypatch.setattr(pr, "_dirs", lambda: {
        "evidence": str(tmp_path), "screenshots": str(tmp_path), "states": str(tmp_path)})
    yield ctx
    pr._STATE.update({"ctx": None, "pw": None, "pages": {}, "cdp": {}, "current": ""})


def test_patchright_ref_find_select_wait_tabs_screenshot_snapshot(patchright_fake):
    page = patchright_fake.pages[0]
    pr.click("1", snapshot_after=False)
    pr.click("css:#submit", snapshot_after=False)
    assert page.clicks[0][0] == '[data-artex-ref="r0"]'
    assert page.clicks[1][0] == "#submit"

    found = pr.find(text="Go")
    assert found["matched"] == 1 and found["refs"] == ["r0"]
    assert found["matches"][0]["ref"] == "r0" and "[r0]" in found["matches"][0]["line"]
    assert found["total_refs"] == 2

    pr.select_option("r0", ["Go"], by="text")
    assert page.selects[-1][1].get("label") == ["Go"]
    assert "value" not in page.selects[-1][1]

    out = pr.wait_for("url", "example", timeout=0.2)
    assert out["ok"] is True
    assert any(item[0] == "function" and "location.href" in item[1] for item in page.waits)

    pr.tabs("new", url="https://example.com/x", activate=True)
    assert patchright_fake.pages[-1].front == 1

    shot = pr.screenshot(name="probe")
    assert shot["path"].endswith(".png")

    pr.snapshot(include_hidden=True)
    assert any("includeHidden = true" in expr for expr, _ in patchright_fake.pages[-1].evals)


def test_patchright_storage_export_apply_name_and_pre_navigation(patchright_fake, tmp_path, monkeypatch):
    page = patchright_fake.pages[0]
    page.url = "https://target.test/app"
    out = pr.storage_export(name="target")
    assert out["path"].endswith(".storage_state.json")
    state = json.loads(open(out["path"], encoding="utf-8").read())
    assert state["localStorage"] == [["token", "abc"], ["theme", "dark"]]
    assert state["sessionStorage"] == [["sid", "s1"]]
    assert state["origin"] == "target.test" and state["exported_at"]
    assert state["storage_error"] == ""

    states = tmp_path / "states"
    states.mkdir()
    target_path = states / "20260101-000000_target_target.test_aaaaaaaaaaaaaaaa.storage_state.json"
    zzz_path = states / "20260102-000000_zzz_target.test_bbbbbbbbbbbbbbbb.storage_state.json"
    target_path.write_text(json.dumps({
        "url": "https://target.test/app", "cookies": [],
        "localStorage": [["k", "v"]], "sessionStorage": []}), encoding="utf-8")
    zzz_path.write_text(json.dumps({
        "url": "https://zzz.test/", "cookies": [],
        "localStorage": [], "sessionStorage": []}), encoding="utf-8")
    monkeypatch.setattr(pr, "_dirs", lambda: {
        "evidence": str(tmp_path), "screenshots": str(tmp_path), "states": str(states)})
    page.url = "about:blank"
    applied = pr.storage_apply(name="target")
    assert applied["source"] == str(target_path)
    assert page.gotos == ["https://target.test/app"]
    assert applied["localStorage"] == 1


class FakeCDP:
    def __init__(self):
        self.calls = []
        self.evals = []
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
            return {"cookies": [{"name": "sid", "value": "0123456789abcdef",
                                 "domain": ".example.com", "path": "/"}]}
        if method == "Page.captureScreenshot":
            return {"data": "aGVsbG8="}
        return {}

    def eval(self, expression, session, timeout=20.0):
        self.evals.append(expression)
        if "querySelectorAll" in expression:
            return {"refs": "[r0] <button> Go\n[r1] <a> Docs", "count": 2,
                    "text": "hello", "url": self.url, "title": "Example"}
        if "readyState" in expression:
            return "complete"
        if "document.title" in expression:
            return "Example"
        if "location.href" in expression:
            return self.url
        if "getBoundingClientRect" in expression:
            return {"x": 10, "y": 20, "w": 30, "h": 10}
        if "Object.entries(localStorage)" in expression:
            return {"ls": [["token", "abc"], ["theme", "dark"]],
                    "ss": [["sid", "s1"]], "err": ""}
        if "navigator.userAgent" in expression:
            return "Mozilla/5.0 Chrome/158"
        if "el.options" in expression:
            return {"ok": True, "selected": ["v1"]}
        return None


class FakeProc:
    def poll(self):
        return None


@pytest.fixture()
def cdp_fake(monkeypatch, tmp_path):
    fake = FakeCDP()
    cdp._STATE.update({"cdp": fake, "proc": FakeProc(), "port": 9333,
                       "profile": str(tmp_path / "cdp"), "sessions": {},
                       "urls": {}, "titles": {}, "current": ""})
    monkeypatch.setattr(cdp, "_cfg", lambda: {
        "challenge_settle_s": 0, "timeout_page_load": 1, "snapshot_max_nodes": 50,
        "capture_body_limit": 1000})
    monkeypatch.setattr(cdp, "_dirs", lambda: {
        "evidence": str(tmp_path), "screenshots": str(tmp_path), "states": str(tmp_path)})
    yield fake
    cdp._STATE.update({"cdp": None, "proc": None, "sessions": {}})


def test_cdp_ref_find_select_wait_tabs_screenshot_snapshot(cdp_fake):
    cdp.click("1", snapshot_after=False)
    assert any('data-artex-ref=\\"r0\\"' in expr for expr in cdp_fake.evals)

    found = cdp.find(text="Go")
    assert found["matched"] == 1 and found["refs"] == ["r0"]
    assert found["matches"][0]["ref"] == "r0" and found["total_refs"] == 2

    cdp.select_option("r0", ["Go"], by="text")
    assert any('const key = "label"' in expr for expr in cdp_fake.evals)

    out = cdp.wait_for("url", "example", timeout=0.2)
    assert out["ok"] is True

    cdp.tabs("new", url="https://example.com/x", activate=True)
    create = [params for method, params, _ in cdp_fake.calls if method == "Target.createTarget"]
    assert create and create[-1]["background"] is False
    assert any(method == "Page.bringToFront" for method, _, _ in cdp_fake.calls)

    shot = cdp.screenshot(name="probe")
    assert shot["path"].endswith(".png")

    cdp.snapshot(include_hidden=True)
    assert any("includeHidden = true" in expr for expr in cdp_fake.evals)


def test_cdp_storage_export_apply_name_and_pre_navigation(cdp_fake, tmp_path, monkeypatch):
    cdp_fake.url = "https://target.test/app"
    cdp._STATE["urls"]["t1"] = "https://target.test/app"
    cdp._STATE["titles"]["t1"] = "Example"
    out = cdp.storage_export(name="target")
    assert out["path"].endswith(".storage_state.json")
    state = json.loads(open(out["path"], encoding="utf-8").read())
    assert state["localStorage"] == [["token", "abc"], ["theme", "dark"]]
    assert state["sessionStorage"] == [["sid", "s1"]]
    assert state["origin"] == "target.test" and state["exported_at"]
    assert state["storage_error"] == ""

    states = tmp_path / "states"
    states.mkdir()
    target_path = states / "20260101-000000_target_target.test_aaaaaaaaaaaaaaaa.storage_state.json"
    zzz_path = states / "20260102-000000_zzz_target.test_bbbbbbbbbbbbbbbb.storage_state.json"
    target_path.write_text(json.dumps({
        "url": "https://target.test/app", "cookies": [],
        "localStorage": [["k", "v"]], "sessionStorage": []}), encoding="utf-8")
    zzz_path.write_text(json.dumps({
        "url": "https://zzz.test/", "cookies": [],
        "localStorage": [], "sessionStorage": []}), encoding="utf-8")
    monkeypatch.setattr(cdp, "_dirs", lambda: {
        "evidence": str(tmp_path), "screenshots": str(tmp_path), "states": str(states)})
    cdp_fake.url = "about:blank"
    cdp._STATE["urls"]["t1"] = "about:blank"
    applied = cdp.storage_apply(name="target")
    assert applied["source"] == str(target_path)
    navigates = [params for method, params, _ in cdp_fake.calls if method == "Page.navigate"]
    assert navigates and navigates[-1]["url"] == "https://target.test/app"
    assert applied["localStorage"] == 1
