# -*- coding: utf-8 -*-
"""实时画面：帧入库 + ack 不阻塞回调线程（上一版死锁的回归护栏）。"""
import base64
import threading
import time

import live_view


def _frame(payload: bytes = b"jpeg") -> str:
    return base64.b64encode(payload).decode()


def test_on_frame_stores_and_ignores_other_tabs():
    view = live_view.LiveView()
    view.tab_id = "t1"
    view.on_frame("t2", _frame(b"nope"))
    assert view.frames == 0
    view.on_frame("t1", _frame(b"one"))
    assert view.frames == 1 and view.frame == b"one"


def test_ack_never_blocks_the_caller():
    """ack 慢也不能卡住回调线程：帧回调只入队，ack 由独立线程发。"""
    view = live_view.LiveView()
    acked = []
    gate = threading.Event()

    def slow_ack(session_id):
        acked.append(session_id)
        gate.wait(2.0)

    view.start("t1", lambda: None, lambda: None, slow_ack, port=0)
    try:
        started = time.monotonic()
        for index in range(5):
            view.on_frame("t1", _frame(b"x"), index)
        elapsed = time.monotonic() - started
        assert elapsed < 0.5, f"回调被 ack 阻塞了 {elapsed:.2f}s"
        deadline = time.time() + 2.0
        while time.time() < deadline and len(acked) < 5:
            time.sleep(0.05)
        assert acked, "ack 线程没跑起来"
    finally:
        gate.set()
        view.stop()


def test_start_reports_stream_urls_and_status():
    view = live_view.LiveView()
    out = view.start("t1", lambda: None, lambda: None, lambda sid: None, port=0)
    try:
        assert out["stream"].startswith("http://127.0.0.1:")
        assert out["stream"].split("?", 1)[0].endswith("/live.mjpg")
        assert out["frame"].split("?", 1)[0].endswith("/frame.jpg")
        assert out["stream"].endswith("?token=" + view.token)
        status = view.status()
        assert status["running"] is True and status["tab_id"] == "t1"
    finally:
        view.stop()
    assert view.status()["running"] is False


def test_http_requires_token():
    """实时画面要求随机 token：无 token / 错 token 403，带对 token 200。"""
    import urllib.error
    import urllib.request

    view = live_view.LiveView()
    out = view.start("t1", lambda: None, lambda: None, lambda sid: None, port=0)
    try:
        state_url = out["state"]
        assert "?token=" in state_url
        bare = state_url.split("?", 1)[0]
        for url in (bare, bare + "?token=wrong"):
            try:
                urllib.request.urlopen(url, timeout=2)
                raise AssertionError("未带正确 token 却放行了：" + url)
            except urllib.error.HTTPError as exc:
                assert exc.code == 403
        with urllib.request.urlopen(state_url, timeout=2) as resp:
            assert resp.status == 200
    finally:
        view.stop()


def test_stop_calls_screencast_stop_once():
    view = live_view.LiveView()
    calls = []
    view.start("t1", lambda: None, lambda: calls.append("stop"), lambda sid: None, port=0)
    view.stop()
    view.stop()
    assert calls == ["stop"]


def test_ack_queue_overflow_does_not_raise():
    """ack 队列满时丢帧而不是抛异常（渲染线程不能被拖住）。"""
    view = live_view.LiveView()
    view.start("t1", lambda: None, lambda: None, lambda sid: time.sleep(0.05), port=0)
    try:
        for index in range(200):
            view.on_frame("t1", _frame(b"x"), index)
        assert view.frames == 200
    finally:
        view.stop()
