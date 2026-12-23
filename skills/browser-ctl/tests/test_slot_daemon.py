# -*- coding: utf-8 -*-
"""槽位守护进程：HTTP JSON RPC + token 鉴权 + 方法派发。用假引擎，不起浏览器。"""
import threading
import urllib.error
from http.server import ThreadingHTTPServer

import pytest

import slot
import slot_client
import slot_daemon


class FakeEngine:
    CAPABILITIES = frozenset({"network", "tabs"})

    def __init__(self):
        self.calls = []

    def status(self, probe=False):
        return {"engine": "fake", "connected": True, "probe": probe}

    def echo(self, value="", **kwargs):
        self.calls.append((value, kwargs))
        return {"value": value, **kwargs}

    def close(self):
        return {"closed": True}


@pytest.fixture()
def daemon(tmp_path, monkeypatch):
    monkeypatch.setattr(slot, "PROFILES_DIR", str(tmp_path))
    instance = slot_daemon.Daemon("42", "A", "cdp", idle_s=0, port=0)
    instance.engine = FakeEngine()
    instance.engine_name = "cdp"
    server = ThreadingHTTPServer(("127.0.0.1", 0), slot_daemon._make_handler(instance))
    instance._server = server
    instance.port = int(server.server_address[1])
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield instance
    finally:
        server.shutdown()
        server.server_close()


def _base(daemon):
    return f"http://127.0.0.1:{daemon.port}"


def test_ping_needs_no_token(daemon):
    payload = slot_client._request(f"{_base(daemon)}/v1/ping")
    assert payload["app"] == "artex-slot-daemon"
    assert payload["engine"] == "cdp"
    assert payload["task"] == "42" and payload["identity"] == "A"
    assert "network" in payload["capabilities"]


def test_call_requires_token(daemon):
    reply = slot_client._request(f"{_base(daemon)}/v1/call", token="wrong",
                                 payload={"method": "echo", "args": ["x"], "kwargs": {}})
    assert reply["ok"] is False and reply["error"] == "unauthorized"


def test_call_dispatches_args_and_kwargs(daemon):
    token = slot.read_token(daemon.directory)
    reply = slot_client._request(f"{_base(daemon)}/v1/call", token=token,
                                 payload={"method": "echo", "args": ["hi"],
                                          "kwargs": {"n": 2}})
    assert reply["ok"] is True
    assert reply["result"] == {"value": "hi", "n": 2}


def test_status_returns_engine_state(daemon):
    token = slot.read_token(daemon.directory)
    reply = slot_client._request(f"{_base(daemon)}/v1/status", token=token)
    status = reply["status"]
    assert status["engine"] == "cdp"
    assert status["engine_state"]["connected"] is True
    assert status["calls"] >= 0


def test_unknown_and_private_methods_are_rejected(daemon):
    token = slot.read_token(daemon.directory)
    for method in ("nope", "_shutdown"):
        reply = slot_client._request(f"{_base(daemon)}/v1/call", token=token,
                                     payload={"method": method, "args": [], "kwargs": {}})
        assert reply["ok"] is False and "没有方法" in reply["error"] or "非法" in reply["error"]


def test_real_engine_unknown_method_is_rejected(daemon):
    """引擎模块的 __getattr__ 兜底不能把不存在的方法伪装成可调用。"""
    import engines

    for name in ("cdp", "patchright"):
        daemon.engine = engines.get_engine(name)
        daemon.engine_name = name
        with pytest.raises(ValueError, match="没有方法"):
            daemon.dispatch("no_such_method", [], {})


def test_bad_body_is_rejected(daemon):
    token = slot.read_token(daemon.directory)
    reply = slot_client._request(f"{_base(daemon)}/v1/call", token=token,
                                 payload={"method": "echo", "args": "not-a-list"})
    assert reply["ok"] is False and "args" in reply["error"]


def test_dispatch_serialises_and_counts(daemon):
    daemon.dispatch("echo", ["a"], {})
    daemon.dispatch("echo", ["b"], {})
    assert daemon.calls == 2
    assert daemon.inflight == 0


def test_shutdown_survives_hanging_engine_close(daemon, monkeypatch):
    """引擎 close 卡住时不能把槽位锁死：超时后照样放锁、停服务。"""
    class HangingEngine(FakeEngine):
        def close(self):
            threading.Event().wait(30)
            return {"closed": True}

    import os
    import time

    daemon.engine = HangingEngine()
    daemon.close_timeout = 0.2
    slot.write_lock(daemon.directory, {"pid": os.getpid(), "port": daemon.port})
    started = time.time()
    daemon.shutdown("test")
    assert time.time() - started < 5
    assert not slot.lock_alive(daemon.directory)


def test_two_slots_get_distinct_profiles_and_isolated_cookie_jars(tmp_path, monkeypatch):
    """A/B 两槽位各起守护进程：profile 目录不同，cookie jar 互不可见。"""
    import os

    import engines

    monkeypatch.setattr(slot, "PROFILES_DIR", str(tmp_path))
    monkeypatch.setattr(engines, "_PROFILE_OVERRIDE", "")
    jars = {}

    class ProfileEngine:
        CAPABILITIES = frozenset({"network"})

        def __init__(self, profile):
            self.profile = profile
            jars.setdefault(profile, {})

        def status(self, probe=False):
            return {"engine": "fake", "profile": self.profile}

        def close(self):
            return {"closed": True}

    monkeypatch.setattr(engines, "get_engine",
                        lambda name: ProfileEngine(engines.profile_override()))
    a = slot_daemon.Daemon("42", "A", "cdp", idle_s=0, port=0)
    b = slot_daemon.Daemon("42", "B", "cdp", idle_s=0, port=0)
    a.load_engine()
    b.load_engine()
    assert a.profile_dir != b.profile_dir
    assert a.profile_dir == os.path.join(str(tmp_path), "_shared", "A", "chrome-profile")
    assert b.profile_dir == os.path.join(str(tmp_path), "_shared", "B", "chrome-profile")
    assert a.engine.profile == a.profile_dir
    assert b.engine.profile == b.profile_dir
    jars[a.profile_dir]["sid"] = "A-secret"
    assert jars[b.profile_dir] == {}
    assert a.status()["profile_dir"] == a.profile_dir
    assert b.status()["profile_dir"] == b.profile_dir


def test_profile_reuse_is_identity_scoped_across_tasks(tmp_path, monkeypatch):
    """N10：同 identity 跨任务复用 profile；不同 identity 仍隔离；可显式退回任务隔离。"""
    import os

    monkeypatch.setattr(slot, "PROFILES_DIR", str(tmp_path))
    a1 = slot_daemon.Daemon("42", "A", "cdp", idle_s=0, port=0)
    a2 = slot_daemon.Daemon("43", "A", "cdp", idle_s=0, port=0)
    b = slot_daemon.Daemon("42", "B", "cdp", idle_s=0, port=0)
    scoped = slot_daemon.Daemon("42", "A", "cdp", idle_s=0, port=0, profile_reuse=False)
    assert a1.profile_dir == a2.profile_dir
    assert a1.profile_dir != b.profile_dir
    assert scoped.profile_dir == os.path.join(str(tmp_path), "42", "A", "chrome-profile")


def test_profile_health_check_marks_relogin_with_reason(tmp_path, monkeypatch):
    """N10：profile 已有数据但健康检查命中登录页 → 标记重新登录并回填原因。"""
    import pathlib

    monkeypatch.setattr(slot, "PROFILES_DIR", str(tmp_path))
    profile = slot.shared_profile_dir("A")
    (pathlib.Path(profile) / "Default").mkdir(parents=True, exist_ok=True)
    (pathlib.Path(profile) / "Default" / "Cookies").write_text("x", encoding="utf-8")
    daemon = slot_daemon.Daemon("42", "A", "cdp", idle_s=0, port=0,
                                health_url="https://target.example/me")

    class LoginEngine:
        CAPABILITIES = frozenset()

        def navigate(self, url, snapshot=True):
            return {"url": "https://target.example/login?next=/me",
                    "title": "Sign in", "challenge": {"detected": False}}

        def status(self, probe=False):
            return {}

        def close(self):
            return {}

    daemon.engine = LoginEngine()
    state = daemon._check_login_state()
    assert state["login_state"] == "relogin"
    assert state["relogin_reason"]
    status = daemon.status()
    assert status["login_state"] == "relogin"
    assert status["relogin_reason"] == state["relogin_reason"]
    assert status["profile"]["login_state"] == "relogin"


def test_profile_health_check_reuses_valid_login(tmp_path, monkeypatch):
    """N10：健康检查通过 → 回显登录态复用，无重新登录原因。"""
    import pathlib

    monkeypatch.setattr(slot, "PROFILES_DIR", str(tmp_path))
    profile = slot.shared_profile_dir("A")
    (pathlib.Path(profile) / "Default").mkdir(parents=True, exist_ok=True)
    (pathlib.Path(profile) / "Default" / "Cookies").write_text("x", encoding="utf-8")
    daemon = slot_daemon.Daemon("42", "A", "cdp", idle_s=0, port=0,
                                health_url="https://target.example/me")

    class OkEngine:
        CAPABILITIES = frozenset()

        def navigate(self, url, snapshot=True):
            return {"url": "https://target.example/me", "title": "Me",
                    "challenge": {"detected": False}}

        def status(self, probe=False):
            return {}

        def close(self):
            return {}

    daemon.engine = OkEngine()
    state = daemon._check_login_state()
    assert state["login_state"] == "reused"
    assert state["relogin_reason"] == ""
    assert daemon.status()["profile_reused"] is True


def test_profile_health_check_matches_auth_path_exactly(tmp_path, monkeypatch):
    """`/author/...` 不能被 `/auth` 子串误判成登录页；`/auth` 本身要命中。"""
    import pathlib

    monkeypatch.setattr(slot, "PROFILES_DIR", str(tmp_path))
    profile = slot.shared_profile_dir("A")
    (pathlib.Path(profile) / "Default").mkdir(parents=True, exist_ok=True)
    (pathlib.Path(profile) / "Default" / "Cookies").write_text("x", encoding="utf-8")
    daemon = slot_daemon.Daemon("42", "A", "cdp", idle_s=0, port=0,
                                health_url="https://target.example/me")

    class UrlEngine:
        CAPABILITIES = frozenset()

        def __init__(self, url):
            self.url = url

        def navigate(self, url, snapshot=True):
            return {"url": self.url, "title": "Page", "challenge": {"detected": False}}

        def status(self, probe=False):
            return {}

        def close(self):
            return {}

    daemon.engine = UrlEngine("https://target.example/author/me")
    assert daemon._check_login_state()["login_state"] == "reused"
    daemon.engine = UrlEngine("https://target.example/auth")
    assert daemon._check_login_state()["login_state"] == "relogin"
    daemon.engine = UrlEngine("https://login.target.example/me")
    assert daemon._check_login_state()["login_state"] == "relogin"


def test_engine_profile_override_applies_to_all_browser_engines(tmp_path, monkeypatch):
    import browser_session as bs
    import engines
    from engines import cdp, patchright

    monkeypatch.setattr(engines, "_PROFILE_OVERRIDE", "")
    target = str(tmp_path / "42" / "A" / "chrome-profile")
    engines.set_profile_override(target)
    assert patchright._profile() == target
    assert cdp._profile() == target
    assert bs._profile_dir(True) == target
    assert bs._profile_dir(False) == target


def test_daemon_sanitises_slot_names(tmp_path, monkeypatch):
    monkeypatch.setattr(slot, "PROFILES_DIR", str(tmp_path))
    daemon = slot_daemon.Daemon("../../x", "A/B", "cdp", idle_s=0, port=0)
    assert "/" not in daemon.task and ".." not in daemon.task
    assert "/" not in daemon.identity
    assert daemon.profile_dir.startswith(str(tmp_path))


def test_engine_calls_run_on_one_dedicated_thread(tmp_path, monkeypatch):
    """Playwright sync API 绑定线程：dispatch 与 status 必须落在同一个工作线程。"""
    monkeypatch.setattr(slot, "PROFILES_DIR", str(tmp_path))
    daemon = slot_daemon.Daemon("42", "A", "cdp", idle_s=0, port=0)
    seen = []

    class ThreadEngine:
        CAPABILITIES = frozenset()

        def echo(self):
            seen.append(threading.get_ident())
            return {"ok": True}

        def status(self, probe=False):
            seen.append(threading.get_ident())
            return {}

    daemon.engine = ThreadEngine()
    caller = threading.get_ident()
    daemon.dispatch("echo", [], {})
    daemon.dispatch("echo", [], {})
    daemon.status()
    assert len(seen) == 3
    assert all(ident != caller for ident in seen)
    assert len(set(seen)) == 1


def test_daemon_port_defaults_to_slot_hash_and_zero_is_ephemeral(tmp_path, monkeypatch):
    monkeypatch.setattr(slot, "PROFILES_DIR", str(tmp_path))
    assert slot_daemon.Daemon("42", "A", "cdp", idle_s=0).port == slot.port_for("42", "A")
    assert slot_daemon.Daemon("42", "A", "cdp", idle_s=0, port=0).port == 0


def test_port_in_use_probe_survives_full_backlog():
    """connect 探测会被占满的 backlog 干扰；独占 bind 探测必须仍能识别占用。"""
    import os
    import socket

    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    listener.bind(("127.0.0.1", 0))
    listener.listen(1)
    port = int(listener.getsockname()[1])
    filler = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    filler.settimeout(1.0)
    try:
        filler.connect(("127.0.0.1", port))
        assert slot_daemon._port_in_use(port) is True
    finally:
        filler.close()
        listener.close()
    fresh = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    fresh.bind(("127.0.0.1", 0))
    free_port = int(fresh.getsockname()[1])
    fresh.close()
    assert slot_daemon._port_in_use(free_port) is False
    assert slot_daemon._SlotHTTPServer.allow_reuse_address is (os.name != "nt")


def test_daemon_load_engine_configures_browser_session(tmp_path, monkeypatch):
    import browser_session as bs
    import config as config_mod
    import engines

    monkeypatch.setattr(slot, "PROFILES_DIR", str(tmp_path))
    monkeypatch.setattr(engines, "_PROFILE_OVERRIDE", "")
    monkeypatch.setattr(bs, "_cfg", {})
    monkeypatch.setattr(config_mod, "load_config",
                        lambda *a, **k: {"engine": "chrome", "proxy": "http://127.0.0.1:7897",
                                         "unique_profile": True})

    class FakeChrome:
        CAPABILITIES = frozenset({"browser"})

    monkeypatch.setattr(engines, "get_engine", lambda name: FakeChrome())
    daemon = slot_daemon.Daemon("42", "A", "chrome", idle_s=0, port=0)
    daemon.load_engine()
    assert bs.cfg()["proxy"] == "http://127.0.0.1:7897"
    assert bs.cfg()["engine"] == "chrome"
    assert daemon.engine_name == "chrome"


def test_slot_profile_is_never_deleted(tmp_path, monkeypatch):
    import browser_session as bs
    import engines

    monkeypatch.setattr(engines, "_PROFILE_OVERRIDE", "")
    engines.set_profile_override(str(tmp_path / "shared-profile"))
    bs.configure({"unique_profile": True})
    calls = []

    class FakeBrowser:
        def quit(self, del_data=True):
            calls.append(del_data)

    bs.set_browser_session(FakeBrowser(), None)
    try:
        bs.stop_browser()
    finally:
        bs.set_browser_session(None, None)
        engines.set_profile_override("")
        bs.configure({})
    assert calls == [False]


def test_dispatch_check_login_routes_to_daemon(daemon):
    token = slot.read_token(daemon.directory)
    reply = slot_client._request(f"{_base(daemon)}/v1/call", token=token,
                                 payload={"method": "check_login", "args": [], "kwargs": {}})
    assert reply["ok"] is True
    assert reply["result"]["login_state"] in ("new", "reused", "relogin")


def test_health_check_timeout_marks_relogin(tmp_path, monkeypatch):
    import pathlib
    import time

    monkeypatch.setattr(slot, "PROFILES_DIR", str(tmp_path))
    profile = slot.shared_profile_dir("A")
    (pathlib.Path(profile) / "Default").mkdir(parents=True, exist_ok=True)
    (pathlib.Path(profile) / "Default" / "Cookies").write_text("x", encoding="utf-8")
    daemon = slot_daemon.Daemon("42", "A", "cdp", idle_s=0, port=0,
                                health_url="https://target.example/me",
                                health_timeout_s=0.1)

    class SlowEngine:
        CAPABILITIES = frozenset()

        def navigate(self, url, snapshot=True):
            time.sleep(0.5)
            return {"url": url, "title": "Me", "challenge": {"detected": False}}

        def status(self, probe=False):
            return {}

        def close(self):
            return {}

    daemon.engine = SlowEngine()
    started = time.time()
    state = daemon._check_login_state()
    assert time.time() - started < 0.4
    assert state["login_state"] == "relogin"
    assert "超时" in state["relogin_reason"]


def test_status_tolerates_engine_without_probe(tmp_path, monkeypatch):
    """chrome 引擎的 status() 不接 probe 参数，槽位状态不能因此报错。"""
    monkeypatch.setattr(slot, "PROFILES_DIR", str(tmp_path))
    daemon = slot_daemon.Daemon("42", "A", "chrome", idle_s=0, port=0)

    class NoProbeEngine:
        CAPABILITIES = frozenset()

        def status(self):
            return {"engine": "chrome", "connected": True}

    daemon.engine = NoProbeEngine()
    assert daemon.status()["engine_state"]["engine"] == "chrome"
