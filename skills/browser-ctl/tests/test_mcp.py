# -*- coding: utf-8 -*-
"""MCP 协议层单测：握手、工具清单一致性、参数容错、错误不外溢。"""
import pytest

import mcp_server as m


# ------------------------------------------------------------------ 握手

def test_initialize_prefers_client_version():
    reply = m.handle({"jsonrpc": "2.0", "id": 1, "method": "initialize",
                      "params": {"protocolVersion": "2024-11-05",
                                 "clientInfo": {"name": "artex", "version": "x"},
                                 "capabilities": {}}})
    assert reply["result"]["protocolVersion"] == "2024-11-05"
    assert reply["result"]["serverInfo"]["name"] == "browser-ctl"
    assert "tools" in reply["result"]["capabilities"]


def test_initialize_falls_back_for_unknown_version():
    reply = m.handle({"jsonrpc": "2.0", "id": 2, "method": "initialize",
                      "params": {"protocolVersion": "1999-01-01"}})
    assert reply["result"]["protocolVersion"] == m.PREFERRED_PROTOCOL


def test_initialized_notification_has_no_reply():
    assert m.handle({"jsonrpc": "2.0", "method": "notifications/initialized"}) is None


def test_ping_and_unknown_method():
    assert m.handle({"jsonrpc": "2.0", "id": 3, "method": "ping"})["result"] == {}
    err = m.handle({"jsonrpc": "2.0", "id": 4, "method": "completion/complete"})
    assert err["error"]["code"] == -32601
    assert m.handle({"jsonrpc": "2.0", "method": "some/notification"}) is None


def test_resources_and_prompts_do_not_break_clients():
    """ARTEX 可能探一下 resources/prompts；返回空集合而不是让连接挂掉。"""
    for method in ("resources/list", "prompts/list"):
        reply = m.handle({"jsonrpc": "2.0", "id": 30, "method": method})
        assert "error" not in reply, method


# ------------------------------------------------------------------ 工具清单

def test_tool_names_are_unique_and_prefixed():
    names = [t["name"] for t in m.TOOLS]
    assert len(names) == len(set(names)), "工具有重名"
    assert all(n.startswith("browser_") for n in names)


def test_tools_and_dispatch_stay_in_sync():
    listed = {t["name"] for t in m.TOOLS}
    handled = set(m.DISPATCH)
    assert listed == handled, f"清单缺 {handled - listed} / 派发缺 {listed - handled}"


def test_every_tool_has_a_valid_schema():
    for tool in m.TOOLS:
        assert tool.get("description"), tool["name"]
        schema = tool["inputSchema"]
        assert schema["type"] == "object"
        assert isinstance(schema["properties"], dict)
        assert set(schema["required"]) <= set(schema["properties"]), tool["name"]
        for prop in schema["properties"].values():
            assert "description" in prop, f"{tool['name']} 有参数缺描述（LLM 靠这个填参）"


def test_legacy_tool_names_are_preserved():
    """上一代浏览器 MCP 的 25 个工具名要全部保留，否则 agent 已学的调用名与库内缓存全失效。"""
    listed = {t["name"] for t in m.TOOLS}
    legacy = {"browser_click", "browser_close", "browser_console_messages", "browser_drag",
              "browser_drop", "browser_emulate_media", "browser_evaluate", "browser_file_upload",
              "browser_fill_form", "browser_find", "browser_handle_dialog", "browser_hover",
              "browser_navigate", "browser_navigate_back", "browser_network_request",
              "browser_network_requests", "browser_press_key", "browser_resize",
              "browser_run_code_unsafe", "browser_select_option", "browser_snapshot",
              "browser_tabs", "browser_take_screenshot", "browser_type", "browser_wait_for"}
    assert len(legacy) == 25
    missing = sorted(legacy - listed)
    assert not missing, f"旧工具名缺失：{missing}"


def test_turnstile_supports_native_click_action():
    by_name = {t["name"]: t for t in m.TOOLS}
    action = by_name["browser_turnstile"]["inputSchema"]["properties"]["action"]
    assert "click_native" in action["enum"]


def test_drag_and_drop_are_separate_tools():
    by_name = {t["name"]: t for t in m.TOOLS}
    assert "source" in by_name["browser_drag"]["inputSchema"]["properties"]
    assert "paths" in by_name["browser_drop"]["inputSchema"]["properties"]
    assert "data" in by_name["browser_drop"]["inputSchema"]["properties"]
    # 语义分流：缺 target 的 drop、缺 source 的 drag 都应报错，而不是乱猜
    for name, args in (("browser_drop", {"paths": ["/tmp/x"]}),
                       ("browser_drag", {"target": "css:#a"})):
        reply = m.handle({"jsonrpc": "2.0", "id": 20, "method": "tools/call",
                          "params": {"name": name, "arguments": args}})
        assert reply["result"]["isError"] is True, name
        assert "browser_d" in reply["result"]["content"][0]["text"]


def test_init_js_tool_requires_script_unless_removing():
    reply = m.handle({"jsonrpc": "2.0", "id": 21, "method": "tools/call",
                      "params": {"name": "browser_add_init_js", "arguments": {}}})
    assert reply["result"]["isError"] is True
    assert "script" in reply["result"]["content"][0]["text"]


def test_tools_list_response_shape():
    reply = m.handle({"jsonrpc": "2.0", "id": 5, "method": "tools/list"})
    assert reply["result"]["tools"] == m.TOOLS


# ------------------------------------------------------------------ 参数容错

@pytest.mark.parametrize("raw,expect", [("true", True), ("1", True), ("off", False),
                                        ("", False), (None, False), (1, True)])
def test_bool_is_tolerant(raw, expect):
    assert m._b({"x": raw}, "x", False) is expect


def test_list_accepts_json_comma_and_bare():
    assert m._l({"a": '["x","y"]'}, "a") == ["x", "y"]
    assert m._l({"a": "x, y"}, "a") == ["x", "y"]
    assert m._l({"a": ["z"]}, "a") == ["z"]
    assert m._l({"a": "single"}, "a") == ["single"]
    assert m._l({}, "a") == []


def test_dict_accepts_json_lines_and_pairs():
    assert m._d({"h": {"A": "1"}}, "h") == {"A": "1"}
    assert m._d({"h": '{"A": "1"}'}, "h") == {"A": "1"}
    assert m._d({"h": "A: 1\nB: 2"}, "h") == {"A": "1", "B": "2"}
    assert m._d({"h": [{"name": "A", "value": "1"}]}, "h") == {"A": "1"}
    assert m._d({}, "h") == {}


def test_int_and_float_fall_back_on_junk():
    assert m._i({"x": "12"}, "x", 1) == 12
    assert m._i({"x": "abc"}, "x", 7) == 7
    assert m._f({"x": "1.5"}, "x", 2.0) == 1.5
    assert m._f({}, "x", 3.0) == 3.0


# ------------------------------------------------------------------ 调用行为

def test_js_block_markers_detected():
    assert m._looks_blocked(403, "<html>ok</html>")
    assert m._looks_blocked(200, "<title>Just a moment...</title>")
    assert m._looks_blocked(200, '<div id="cf-chl-widget">')
    assert not m._looks_blocked(200, "<h1>正常页面</h1>")
    assert not m._looks_blocked(404, "no such api")


def test_tools_call_status_does_not_need_browser():
    reply = m.handle({"jsonrpc": "2.0", "id": 6, "method": "tools/call",
                      "params": {"name": "browser_status", "arguments": {}}})
    assert reply["result"]["isError"] is False
    assert "engine" in reply["result"]["content"][0]["text"]


def test_tools_call_error_is_returned_not_raised(monkeypatch):
    class Boom:
        def navigate(self, **kwargs):
            raise ValueError("url 不能为空")

    monkeypatch.setattr(m, "E", Boom())
    monkeypatch.setattr(m, "_engine_for", lambda name: Boom())
    monkeypatch.setattr(m, "_refresh_engine", lambda: None)
    reply = m.handle({"jsonrpc": "2.0", "id": 7, "method": "tools/call",
                      "params": {"name": "browser_navigate", "arguments": {"url": ""}}})
    assert reply["result"]["isError"] is True
    assert "url 不能为空" in reply["result"]["content"][0]["text"]


def test_unknown_tool_is_error_result():
    reply = m.handle({"jsonrpc": "2.0", "id": 8, "method": "tools/call",
                      "params": {"name": "browser_teleport", "arguments": {}}})
    assert reply["result"]["isError"] is True
    assert "未知工具" in reply["result"]["content"][0]["text"]


def test_tools_call_tolerates_non_dict_arguments():
    reply = m.handle({"jsonrpc": "2.0", "id": 9, "method": "tools/call",
                      "params": {"name": "browser_status", "arguments": []}})
    assert reply["result"]["isError"] is False


def test_call_tool_wraps_result_as_content():
    out = m.call_tool("browser_status", {})
    assert out["isError"] is False
    assert out["content"][0]["type"] == "text"
    assert isinstance(out["structuredContent"], dict)


def test_curl_helper_redacts_credentials():
    from protocol_http import as_curl

    text = as_curl("POST", "https://a.test/api", {"Authorization": "Bearer topsecretvalue1",
                                                  "X-Test": "1"}, {"q": "1"})
    assert "topsecretvalue1" not in text
    assert "-X POST" in text and "a.test/api" in text


def test_reveal_defaults_are_consistent_across_description_schema_and_dispatch(monkeypatch):
    by_name = {t["name"]: t for t in m.TOOLS}
    nr = by_name["browser_network_request"]["inputSchema"]["properties"]["reveal"]
    assert nr["default"] is False and "默认 false" in nr["description"]
    assert "默认脱敏" in by_name["browser_network_request"]["description"]
    nrs = by_name["browser_network_requests"]["inputSchema"]["properties"]["reveal"]
    assert nrs["default"] is False and "默认 false" in nrs["description"]
    hr = by_name["browser_http_request"]["inputSchema"]["properties"]["reveal"]
    assert hr["default"] is False and "默认 false" in hr["description"]
    assert "默认脱敏" in by_name["browser_http_request"]["description"]
    imp = by_name["browser_http_request"]["inputSchema"]["properties"]["impersonate"]["description"]
    for name in m.P.IMPERSONATE_CHAIN:
        assert name in imp

    captured = {}

    class FakeEngine:
        engine_name = "patchright"

        def request_detail(self, index, filename="", tab_id="", reveal=False):
            captured["network_request"] = reveal
            return {"ok": True}

        def requests_list(self, **kwargs):
            captured["network_requests"] = kwargs.get("reveal")
            return {"count": 0}

    monkeypatch.setattr(m, "E", FakeEngine())
    m.call_tool("browser_network_request", {"index": 1})
    m.call_tool("browser_network_requests", {})
    assert captured["network_request"] is False
    assert captured["network_requests"] is False

    def fake_http_request(**kwargs):
        captured["http_request"] = kwargs.get("reveal")
        return {"status": 200}

    monkeypatch.setattr(m.P, "http_request", fake_http_request)
    out = m.call_tool("browser_http_request", {"url": "https://a.test/"})
    assert out["isError"] is False
    assert captured["http_request"] is False


def test_as_curl_keeps_large_body_untruncated():
    from protocol_http import as_curl

    body = "x" * 5000
    cmd = as_curl("POST", "https://a.test/api", None, body)
    assert body in cmd


def test_protocol_http_request_writes_large_body_file(tmp_path, monkeypatch):
    import os

    from engines import protocol as P

    monkeypatch.setattr(P, "_evidence_dir", lambda: str(tmp_path))
    out = P.http_request("POST", url="https://a.test/api", data="y" * 5000, as_curl_only=True)
    assert out["body_file"] and os.path.isfile(out["body_file"])
    assert "--data-binary '@" in out["curl"]
    assert "y" * 5000 not in out["curl"]


def test_batch_requests_and_invalid_members():
    batch = m.handle([
        {"jsonrpc": "2.0", "id": 1, "method": "ping"},
        {"jsonrpc": "2.0", "method": "notifications/initialized"},
        42,
    ])
    assert isinstance(batch, list)
    assert batch[0] == {"jsonrpc": "2.0", "id": 1, "result": {}}
    assert batch[1]["error"]["code"] == -32600
    assert m.handle([]) is None


def test_navigate_honors_single_call_engine_override(monkeypatch):
    """单次 engine=protocol 不能被 config 的 chrome 覆盖。"""
    calls = []

    class FakeProtocol:
        @staticmethod
        def http_request(*args, **kwargs):
            calls.append(kwargs)
            return {"status": 200, "body": "ok", "engine": "protocol"}

    monkeypatch.setattr(m.bs, "cfg", lambda: {"engine": "chrome"})
    monkeypatch.setattr(m, "P", FakeProtocol)
    out = m._navigate({"url": "https://a.test", "engine": "protocol", "snapshot": False})
    assert out["status"] == 200
    assert len(calls) == 1
    assert calls[0]["url"] == "https://a.test"


def test_navigate_schema_accepts_patchright_and_cdp():
    """引擎枚举与注册表一致：patchright 默认、cdp 零依赖、extension 已下线。"""
    tools = {tool["name"]: tool for tool in m.TOOLS}
    enum = tools["browser_navigate"]["inputSchema"]["properties"]["engine"]["enum"]
    assert set(enum) == {"patchright", "cdp", "chrome", "protocol", "hybrid"}
    assert "extension" not in enum


def test_status_reports_config_freshness():
    data = m.call_tool("browser_status", {})["structuredContent"]
    assert data["engine_effective"] in m.engines.names()
    for key in ("config_source", "config_files", "config_loaded_at", "config_mtime",
                "config_changed", "engines", "capabilities", "slot"):
        assert key in data, key


def test_config_change_hot_swaps_engine(tmp_path, monkeypatch):
    """RC-2 回归：长驻进程里改了 config.engine 必须立刻生效，不用重启 artex。"""
    cfg = tmp_path / "config.json"
    cfg.write_text('{"engine": "cdp"}', encoding="utf-8")
    monkeypatch.setattr(m, "_config_files", lambda: [str(cfg)])
    monkeypatch.setattr(m, "load_config", lambda path=None: {"engine": "cdp"})
    monkeypatch.setattr(m.bs, "configure", lambda cfg=None, log_callback=None: cfg or {})
    monkeypatch.setitem(m.CONFIG_STATE, "stamp", ())
    m._refresh_engine()
    try:
        assert m.CONFIG_STATE["engine"] == "cdp"
        assert m._engine_name() == "cdp"
    finally:
        m._set_engine("patchright")
    assert m._engine_name() == "patchright"


def test_challenge_guard_flags_empty_profile_engine(monkeypatch):
    """自启空 profile 的 chrome 过盾大概率失败；patchright / cdp 不拦。"""
    monkeypatch.setattr(m, "E", m.engines.get_engine("chrome"))
    out = m._challenge_guard({"grade": "hard"}, {"grade": "hard"})
    assert out["engine_switch_required"] is True
    assert out["engine_now"] == "chrome"

    monkeypatch.setattr(m, "E", m.engines.get_engine("patchright"))
    assert "engine_switch_required" not in m._challenge_guard(
        {"grade": "interactive"}, {"grade": "interactive"})
    monkeypatch.setattr(m, "E", m.engines.get_engine("cdp"))
    assert "engine_switch_required" not in m._challenge_guard(
        {"grade": "hard"}, {"grade": "hard"})
    assert "engine_switch_required" not in m._challenge_guard({"grade": "none"}, {"grade": "none"})


def test_status_reports_slot_and_capabilities(monkeypatch):
    monkeypatch.setattr(m, "E", m.engines.get_engine("cdp"))
    data = m.call_tool("browser_status", {})["structuredContent"]
    assert data["routing"]["protocol_first"] is True
    assert data["slot"]["mode"] in ("slot", "in-process")
    assert "console" not in data["capabilities"], "cdp 刻意不发 Runtime.enable"
    assert "network" in data["capabilities"]


def test_status_echoes_profile_reuse_and_relogin_reason(monkeypatch, tmp_path):
    """N10：browser_status 回显登录态复用 / 重新登录 + 原因。"""
    import slot as slot_mod

    monkeypatch.setattr(slot_mod, "PROFILES_DIR", str(tmp_path))
    profile = slot_mod.shared_profile_dir("A")
    slot_mod.write_profile_state(profile, {
        "login_state": "relogin",
        "relogin_reason": "健康检查命中登录页",
        "profile_reused": True,
    })

    class Client:
        key = "42/A"
        directory = str(tmp_path / "42" / "A")
        port = 47831
        engine = "cdp"
        profile_dir = profile
        profile_reuse = True

        def call(self, *args, **kwargs):
            return {}

    class FakeEngine:
        CAPABILITIES = frozenset({"network"})
        engine_name = "cdp"
        client = Client()

        def status(self, probe=False):
            return {"engine": "cdp", "connected": True}

    monkeypatch.setattr(m, "E", FakeEngine())
    data = m.call_tool("browser_status", {})["structuredContent"]
    assert data["slot"]["profile"]["login_state"] == "relogin"
    assert data["slot"]["relogin_reason"] == "健康检查命中登录页"
    assert data["profile"]["login_state"] == "relogin"


def test_capability_gate_blocks_console_on_cdp(monkeypatch):
    """能力声明即闸门：cdp 没有 console，直接给可读错误，不去调空函数。"""
    monkeypatch.setattr(m, "E", m.engines.get_engine("cdp"))
    out = m.call_tool("browser_console_messages", {})["structuredContent"]
    assert out["capability"] == "console"
    assert "patchright" in out["supported_by"]
    assert "error" in out


def test_capability_gate_allows_network_on_cdp(monkeypatch):
    monkeypatch.setattr(m, "E", m.engines.get_engine("cdp"))
    assert m._capability_error("browser_network_requests") is None


def test_shutdown_closes_current_engine(monkeypatch):
    """退出时必须让引擎收尾：扩展桥停监听、公告文件删掉。"""
    called = []
    monkeypatch.setattr(m, "E", type("Fake", (), {"close": staticmethod(lambda: called.append("engine"))})())
    monkeypatch.setattr(m.bs, "stop_browser", lambda: called.append("browser"))
    m._shutdown()
    assert called == ["engine", "browser"]


def test_as_curl_reveal_makes_runnable_command():
    """默认脱敏保留（结论里不泄露 token）；reveal=true 才给可执行原文。"""
    from protocol_http import as_curl

    headers = {"Authorization": "Bearer topsecretvalue1"}
    masked = as_curl("GET", "https://a.test/api", headers, None, {"sid": "abc123"})
    assert "topsecretvalue1" not in masked and "sid=***" in masked
    plain = as_curl("GET", "https://a.test/api", headers, None, {"sid": "abc123"}, reveal=True)
    assert "Bearer topsecretvalue1" in plain and "sid=abc123" in plain


def test_batch_normalizes_json_and_follow_redirects(monkeypatch):
    from engines import protocol as P

    captured = {}

    def fake_request(**kwargs):
        captured.update(kwargs)
        return {"status": 200, "url": kwargs.get("url", ""), "body_len": 2,
                "impersonate": "chrome142", "body": "ok"}

    monkeypatch.setattr(P, "http_request", fake_request)
    out = P.batch([{"method": "POST", "url": "https://a.test/api",
                    "json": {"scope": "all"}, "follow_redirects": False}],
                  concurrency=1)
    assert out["rows"][0]["status"] == 200
    assert captured["payload"] == {"scope": "all"}
    assert captured["allow_redirects"] is False
    assert "json" not in captured and "follow_redirects" not in captured


def test_protocol_http_respects_block_hosts(monkeypatch):
    from engines import protocol as P

    monkeypatch.setattr(P, "_cfg", lambda: {"block_hosts": ["blocked.test"]})
    with pytest.raises(RuntimeError, match="block_hosts"):
        P.http_request("GET", url="https://blocked.test/")


def test_protocol_capability_gate_blocks_browser_tools(monkeypatch):
    monkeypatch.setattr(m, "E", m.engines.get_engine("protocol"))
    blocked = m._capability_error("browser_snapshot")
    assert blocked and blocked["capability"] == "browser"
    assert m._capability_error("browser_http_request") is None
    out = m.call_tool("browser_snapshot", {})
    assert out["isError"] is True
    assert out["structuredContent"]["capability"] == "browser"


def test_batch_runs_concurrently_and_keeps_order(monkeypatch):
    import time as _time

    from engines import protocol as P

    def slow_request(method="GET", url="", **kwargs):
        _time.sleep(0.12)
        return {"status": 200, "url": url, "body_len": 3, "impersonate": "chrome142",
                "body": "abc"}

    monkeypatch.setattr(P, "http_request", slow_request)
    specs = [{"url": f"https://a.test/{i}"} for i in range(8)]

    started = _time.monotonic()
    serial = P.batch(specs, concurrency=1)
    serial_s = _time.monotonic() - started

    started = _time.monotonic()
    parallel = P.batch(specs, concurrency=0)      # 0 = 按请求条数开满，不设自带上限
    parallel_s = _time.monotonic() - started

    assert [row["url"] for row in parallel["rows"]] == [row["url"] for row in serial["rows"]]
    assert parallel["concurrency"] == len(specs)
    assert parallel_s < serial_s * 0.25
    explicit = P.batch(specs, concurrency=12)     # 显式大于条数也不截断
    assert explicit["concurrency"] == 12


def test_chrome_cookies_set_transplants_extension_jar(monkeypatch):
    """多实例移植登录态：扩展导出的 jar 要能原样灌进 chrome 引擎实例。"""
    from engines import chrome

    calls = []

    class FakeTab:
        url = "https://example.com/"

        def run_cdp(self, method, **kwargs):
            calls.append((method, kwargs))
            return {"success": kwargs.get("name") != "broken"}

    monkeypatch.setattr(chrome, "_tab", lambda tab_id=None: FakeTab())
    jar = [
        {"name": "cf_clearance", "value": "abc", "domain": ".example.com", "path": "/",
         "secure": True, "httpOnly": True, "sameSite": "no_restriction",
         "expirationDate": 1893456000.5},
        {"name": "broken", "value": "x", "domain": ".example.com", "path": "/"},
        {"value": "no-name"},
    ]
    out = chrome.cookies(action="set", items=jar)

    assert out["set"] == 1
    assert [row["name"] for row in out["failed"]] == ["broken", ""]
    method, kwargs = calls[0]
    assert method == "Network.setCookie"
    assert kwargs["expires"] == 1893456000.5
    assert kwargs["sameSite"] == "None"
    assert kwargs["httpOnly"] is True


def test_chrome_cookies_list_redacts_unless_reveal(monkeypatch):
    from engines import chrome

    class FakeTab:
        url = "https://example.com/"

    monkeypatch.setattr(chrome, "_tab", lambda tab_id=None: FakeTab())
    monkeypatch.setattr(chrome.ss, "export_state",
                        lambda tab: {"cookies": [{"name": "sid", "value": "0123456789abcdef0123456789"}]})

    hidden = chrome.cookies()["cookies"][0]["value"]
    shown = chrome.cookies(reveal=True)["cookies"][0]["value"]
    assert hidden != shown and "…" in hidden
    assert shown == "0123456789abcdef0123456789"


def test_browser_slot_schema_includes_health_and_url():
    tools = {tool["name"]: tool for tool in m.TOOLS}
    props = tools["browser_slot"]["inputSchema"]["properties"]
    assert "health" in props["action"]["enum"]
    assert "url" in props


def test_slot_tool_health_calls_check_login(monkeypatch, tmp_path):
    calls = []

    class Client:
        key = "42/A"
        directory = str(tmp_path / "42" / "A")
        port = 47831
        engine = "cdp"
        profile_dir = str(tmp_path / "profile")
        profile_reuse = True

        def call(self, method, args=(), kwargs=None):
            calls.append((method, kwargs))
            return {"login_state": "reused", "relogin_reason": ""}

    class FakeEngine:
        CAPABILITIES = frozenset({"browser"})
        engine_name = "cdp"
        client = Client()

        def status(self, probe=False):
            return {"engine": "cdp", "connected": True}

    monkeypatch.setattr(m, "E", FakeEngine())
    out = m.call_tool("browser_slot", {"action": "health"})["structuredContent"]
    assert out["ok"] is True
    assert calls == [("check_login", {})]


def test_http_batch_tool_accepts_json_spec(monkeypatch):
    captured = {}

    def fake_request(**kwargs):
        captured.update(kwargs)
        return {"status": 200, "url": kwargs.get("url", ""), "body_len": 2,
                "impersonate": "chrome142", "body": "ok"}

    monkeypatch.setattr(m.P, "http_request", fake_request)
    out = m.call_tool("browser_http_batch", {"requests": [
        {"method": "POST", "url": "https://a.test/api", "json": {"scope": "all"}}]})
    assert out["isError"] is False
    assert captured["payload"] == {"scope": "all"}


def test_slot_tool_lists_and_switches(monkeypatch, tmp_path):
    """槽位工具：list 不拉起浏览器；use 切槽位后 engine 代理指向新槽位。"""
    import slot as slot_mod
    monkeypatch.setattr(slot_mod, "PROFILES_DIR", str(tmp_path))
    listed = m.call_tool("browser_slot", {"action": "list"})["structuredContent"]
    assert "slots" in listed and "current" in listed
    switched = m.call_tool("browser_slot", {"action": "use", "task": "42",
                                            "identity": "B"})["structuredContent"]
    assert switched["ok"] is True
    assert switched["slot"]["key"] == "42/B"
    assert m.CONFIG_STATE["slot"] == ("42", "B")
    m.CONFIG_STATE["slot"] = ("", "")
    m._set_engine("patchright")
