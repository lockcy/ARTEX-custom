# -*- coding: utf-8 -*-
"""快照渲染与 ref 解析单测（用伪造 payload，不起浏览器）。"""
import page_snapshot as ps


def _fake_payload():
    return {
        "title": "登录", "url": "https://a.test/login", "ready": "complete",
        "scroll": [0, 1200], "counts": {"a": 3, "form": 1, "input": 2},
        "metas": {"csrf-token": "abc123"},
        "nodes": [
            {"ref": 1, "role": "heading", "tag": "h1", "name": "", "text": "Sign in",
             "pick": "body > h1", "vis": True},
            {"ref": 2, "role": "textbox", "tag": "input", "type": "text",
             "name": "email", "text": "", "pick": "#email", "vis": True},
            {"ref": 3, "role": "textbox/password", "tag": "input", "type": "password",
             "name": "password", "text": "", "pick": "#pwd", "vis": True},
            {"ref": 4, "role": "link", "tag": "a", "name": " forgot ", "text": "",
             "href": "/forgot", "pick": "body > a:nth-of-type(1)", "vis": True},
            {"ref": 5, "role": "button", "tag": "button", "name": "", "text": "Submit",
             "disabled": True, "pick": "button", "vis": False},
        ],
    }


def test_script_substitutes_limits():
    script = ps._script(123, True)
    assert "__MAX__" not in script and "__HIDDEN__" not in script
    assert "123" in script and "true" in script
    assert "if (!true) continue;" in ps._script(50, True)
    assert "if (!false) continue;" in ps._script(50, False)

def test_render_is_readable_and_carries_refs():
    text = ps.render(_fake_payload())
    assert "[1]" in text and "[4]" in text
    assert "Sign in" in text
    assert "type=password" in text
    assert "-> /forgot" in text
    assert "(disabled)" in text and "(不可见)" in text
    assert "csrf-token=abc123" in text
    assert "scroll 0/1200" in text


def test_render_empty_nodes_gives_hint():
    text = ps.render({"title": "x", "url": "u", "counts": {}, "scroll": [0, 0], "nodes": []})
    assert "browser_evaluate" in text


def test_register_and_resolve_locator(tmp_path):
    class FakeTab:
        tab_id = "T1"
        url = "https://a.test/login"
        title = "登录"

        def run_js(self, script, *args, **kwargs):
            return _fake_payload()

    tab = FakeTab()
    out = ps.take_snapshot(tab, max_nodes=100)
    assert out["count"] == 5
    assert ps.locator_for("T1", "2") == "css:#email"
    assert ps.locator_for("T1", 4).startswith("css:body > a")
    # 未登记的 ref 退化成选择器透传
    assert ps.locator_for("T1", "//html") == "xpath://html"
    assert ps.describe("T1", "99") is None
    ps.forget("T1")
    assert ps.refs("T1") == {}


def test_take_snapshot_rejects_non_dict():
    class BadTab:
        tab_id = "T2"
        url = "x"
        title = "x"

        def run_js(self, script, *args, **kwargs):
            return None

    import pytest

    with pytest.raises(RuntimeError):
        ps.take_snapshot(BadTab())
