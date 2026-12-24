# -*- coding: utf-8 -*-
"""challenge.py 的挑战分类单测。"""
import challenge
from challenge import classify, click_turnstile, cdp_turnstile


def _state(**overrides):
    base = {
        "title": "",
        "text": "",
        "text_len": 100,
        "hits": [],
        "visibility": "visible",
        "token": "",
    }
    base.update(overrides)
    return base


def test_slider_captcha_is_classified_for_human_handoff():
    result = classify(_state(hits=["#captcha-web-sdk-slider-move-btn"]))
    assert result["kind"] == "slider_captcha"
    assert result["detected"] is True
    assert result["token_present"] is False


def test_interactive_captcha_is_not_mistaken_for_a_normal_page():
    result = classify(_state(hits=["#captcha-overlay"]))
    assert result["kind"] == "interactive_captcha"
    assert result["detected"] is True


def test_turnstile_token_marks_the_widget_as_complete():
    result = classify(_state(hits=["div.cf-turnstile"], token="token-value"))
    assert result["kind"] == "turnstile_widget"
    assert result["token_present"] is True


def test_hidden_blank_requires_window_restore():
    result = classify(_state(hits=[], text_len=0, visibility="hidden"))
    assert result["kind"] == "hidden_blank"
    assert result["detected"] is True


def test_wait_clear_hands_slider_to_human(monkeypatch):
    monkeypatch.setattr(challenge, "detect", lambda tab: {
        "detected": True, "kind": "slider_captcha", "token_present": False,
    })
    result = challenge.wait_clear(None, timeout_s=5)
    assert result["cleared"] is False
    assert result["needs_human"] is True
    assert result["kind"] == "slider_captcha"


def test_wait_clear_accepts_turnstile_token(monkeypatch):
    monkeypatch.setattr(challenge, "detect", lambda tab: {
        "detected": True, "kind": "turnstile_widget", "token_present": True,
    })
    result = challenge.wait_clear(None, timeout_s=5)
    assert result["cleared"] is True
    assert result["kind"] == "turnstile_widget"


class _FakeTurnstileTab:
    def __init__(self, box, style):
        self.box = box
        self.style = style
        self.calls = []

    def run_cdp(self, method, **kwargs):
        self.calls.append((method, kwargs))
        if method == "Target.getTargets":
            return {"targetInfos": [{
                "type": "iframe",
                "url": "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/turnstile/v0/...",
                "targetId": "frame-1",
            }]}
        if method == "DOM.getDocument":
            return {"root": {
                "nodeName": "IFRAME",
                "backendNodeId": 7,
                "frameId": "frame-1",
                "attributes": [
                    "src", "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/turnstile/v0/...",
                    "style", self.style,
                    "title", "Widget containing a Cloudflare security challenge",
                ],
            }}
        if method == "DOM.getBoxModel":
            return {"model": {"content": self.box}}
        return {}

    def run_js(self, script, *args, **kwargs):
        if "screenX" in script:
            return {"sx": 100, "sy": 200, "ow": 1000, "oh": 800,
                    "iw": 1000, "ih": 700, "dpr": 1}
        return [0, 0]


def test_cdp_turnstile_sees_closed_shadow_frame_and_hidden_widget():
    tab = _FakeTurnstileTab([0, 0, 1, 0, 1, 1, 0, 1],
                            "width:1px;height:1px;opacity:0.01;pointer-events:none")
    result = cdp_turnstile(tab)
    assert result["count"] == 1
    assert result["frames"][0]["backend_node_id"] == 7
    assert result["frames"][0]["visible"] is False
    assert result["visible"] is False
    clicked = click_turnstile(tab)
    assert clicked["ok"] is False
    assert clicked["clicked"] is False


def test_cdp_turnstile_clicks_only_visible_frame():
    tab = _FakeTurnstileTab([10, 20, 110, 20, 110, 70, 10, 70], "width:100px;height:50px")
    result = cdp_turnstile(tab)
    assert result["visible"] is True
    assert result["frames"][0]["box"] == {"x": 10.0, "y": 20.0, "w": 100.0, "h": 50.0}
    clicked = click_turnstile(tab)
    assert clicked["ok"] is True
    assert clicked["clicked"] is True
    events = [call for call in tab.calls if call[0] == "Input.dispatchMouseEvent"]
    assert [call[1]["type"] for call in events] == ["mouseMoved", "mousePressed", "mouseReleased"]
    assert events[1][1]["buttons"] == 1
    assert events[2][1]["buttons"] == 0
    assert any(call[0] == "DOM.focus" for call in tab.calls)


def test_cdp_turnstile_rejects_compact_hidden_styles():
    for style in ("pointer-events:none", "opacity:0", "visibility:hidden", "display:none"):
        tab = _FakeTurnstileTab([10, 20, 110, 20, 110, 70, 10, 70], style)
        result = cdp_turnstile(tab)
        assert result["frames"][0]["visible"] is False, style


def test_click_point_includes_real_screen_coordinates():
    tab = _FakeTurnstileTab([10, 20, 110, 20, 110, 70, 10, 70], "width:100px;height:50px")
    frame = cdp_turnstile(tab)["frames"][0]
    point = challenge._turnstile_click_point(tab, frame)
    assert point["x"] == 30.0 and point["y"] == 45.0
    assert point["screen_x"] == 130.0
    assert point["screen_y"] == 345.0


def test_native_click_turnstile_uses_screen_point(monkeypatch):
    tab = _FakeTurnstileTab([10, 20, 110, 20, 110, 70, 10, 70], "width:100px;height:50px")
    seen = {}

    def fake_native(x, y):
        seen["x"], seen["y"] = x, y
        return {"ok": True, "x": x, "y": y}

    monkeypatch.setattr(challenge, "native_click", fake_native)
    out = challenge.native_click_turnstile(tab)
    assert out["ok"] is True and out["clicked"] is True
    assert seen == {"x": 130.0, "y": 345.0}
    assert out["point"]["screen_x"] == 130.0


def test_closed_shadow_frame_is_turnstile_even_when_js_hits_are_empty():
    result = classify(_state(cf_frames=[{"src": "https://challenges.cloudflare.com/..."}],
                             cf_count=1, cf_visible=False))
    assert result["kind"] == "turnstile_widget"
    assert result["cf_count"] == 1
    assert result["cf_visible"] is False
    assert result["needs_trigger"] is False


def test_clerk_captcha_placeholder_needs_form_trigger():
    result = classify(_state(hits=["#clerk-captcha"]))
    assert result["kind"] == "turnstile_widget"
    assert result["needs_trigger"] is True


def test_wait_clear_does_not_idle_on_clerk_placeholder(monkeypatch):
    monkeypatch.setattr(challenge, "detect", lambda tab: {
        "detected": True, "kind": "turnstile_widget", "token_present": False,
        "cf_count": 0, "needs_trigger": True,
    })
    result = challenge.wait_clear(None, timeout_s=5)
    assert result["cleared"] is False
    assert result["needs_trigger"] is True
    assert result["waited_s"] < 1


def test_wait_clear_flags_stuck_visible_turnstile_as_human(monkeypatch):
    monkeypatch.setattr(challenge, "detect", lambda tab: {
        "detected": True, "kind": "cloudflare_interstitial", "token_present": False,
        "cf_count": 1, "cf_visible": True,
    })
    result = challenge.wait_clear(None, timeout_s=0)
    assert result["cleared"] is False
    assert result["timed_out"] is True
    assert result["needs_human"] is True
    assert result["cf_stuck"] is True


def test_visible_turnstile_is_interactive_and_requires_click():
    result = classify(_state(cf_frames=[{"src": "https://challenges.cloudflare.com/..."}],
                             cf_count=1, cf_visible=True))
    assert result["grade"] == "interactive"
    assert result["requires_click"] is True


def test_hidden_turnstile_is_soft_and_auto_passable():
    result = classify(_state(cf_frames=[{"src": "https://challenges.cloudflare.com/..."}],
                             cf_count=1, cf_visible=False))
    assert result["grade"] == "soft"
    assert result["requires_click"] is False
    assert result["auto_passable"] is True


def test_cloudflare_interstitial_without_visible_widget_is_hard():
    result = classify(_state(title="Just a moment...", text="checking your browser"))
    assert result["kind"] == "cloudflare_interstitial"
    assert result["grade"] == "hard"
    assert result["requires_click"] is False


def test_wait_clear_returns_needs_click_for_visible_turnstile(monkeypatch):
    monkeypatch.setattr(challenge, "detect", lambda tab: {
        "detected": True, "kind": "cloudflare_interstitial", "token_present": False,
        "cf_count": 1, "cf_visible": True, "requires_click": True,
    })
    result = challenge.wait_clear(None, timeout_s=20)
    assert result["cleared"] is False
    assert result["needs_click"] is True
    assert result["waited_s"] < 1


def test_settle_waits_for_async_auth_widget(monkeypatch):
    calls = {"n": 0}

    def fake_detect(tab):
        calls["n"] += 1
        if calls["n"] < 3:
            return {"detected": False, "kind": "none", "href": "https://target.test/register"}
        return {"detected": True, "kind": "turnstile_widget", "grade": "soft"}

    monkeypatch.setattr(challenge, "detect", fake_detect)
    result = challenge.settle(None, timeout_s=2, poll_s=0.05)
    assert result["detected"] is True
    assert result["kind"] == "turnstile_widget"
    assert calls["n"] == 3
