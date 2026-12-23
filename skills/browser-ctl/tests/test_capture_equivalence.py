# -*- coding: utf-8 -*-
"""抓包字段级等价：chrome / patchright / cdp 三个引擎产出的行结构必须一致。

agent 学过的字段是契约，换引擎不能让键变——这是「抓包迁移」的验收条件。
"""
import pytest

import net_capture as nc
from engines import cdp, patchright

CHROME_KEYS = set(nc.make_row(1, "POST", "https://a.test/api", "XHR", 200, False, "",
                              {"Cookie": "sid=abcdefghijklmnop"}, "q=1",
                              {"Set-Cookie": "x=1"}, "").keys())


class FakeRequest:
    method = "POST"
    url = "https://a.test/api"
    resource_type = "xhr"
    headers = {"Cookie": "sid=abcdefghijklmnop"}
    post_data = "q=1"


class FakeResponse:
    status = 200
    headers = {"Set-Cookie": "x=1"}

    def __init__(self, request):
        self.request = request

    def body(self):
        return b'{"ok":true}'


@pytest.fixture()
def clean_state():
    patchright._CAP.update({"tabs": {}, "attached": False})
    cdp._CAP.update({"tabs": {}, "listener": None})
    patchright._STATE["current"] = ""
    cdp._STATE["current"] = ""
    cdp._STATE["sessions"] = {}
    yield
    patchright._CAP.update({"tabs": {}, "attached": False})
    cdp._CAP.update({"tabs": {}, "listener": None})
    patchright._STATE["current"] = ""
    cdp._STATE["current"] = ""
    cdp._STATE["sessions"] = {}


def test_patchright_row_matches_chrome_keys(clean_state):
    request = FakeRequest()
    patchright._on_request(request)
    patchright._on_response(FakeResponse(request))
    rows = list(patchright._bucket("")["rows"].values())
    assert len(rows) == 1
    assert set(rows[0].keys()) == CHROME_KEYS
    assert rows[0]["status"] == 200
    assert rows[0]["host"] == "a.test"
    assert "abcdefghijklmnop" not in rows[0]["req_headers"]["Cookie"], "清单默认脱敏"


def test_cdp_row_matches_chrome_keys(clean_state):
    cdp._on_network_event({
        "method": "Network.requestWillBeSent", "sessionId": "s1",
        "params": {"requestId": "1", "type": "XHR",
                   "request": {"method": "POST", "url": "https://a.test/api",
                               "headers": {"Cookie": "sid=abcdefghijklmnop"},
                               "postData": "q=1"}}})
    cdp._on_network_event({
        "method": "Network.responseReceived", "sessionId": "s1",
        "params": {"requestId": "1", "response": {"status": 200,
                                                  "headers": {"Set-Cookie": "x=1"}}}})
    rows = list(cdp._bucket("")["rows"].values())
    assert len(rows) == 1
    assert set(rows[0].keys()) == CHROME_KEYS
    assert rows[0]["status"] == 200 and rows[0]["host"] == "a.test"
    assert "abcdefghijklmnop" not in rows[0]["req_headers"]["Cookie"]


def test_cdp_redirect_updates_in_place(clean_state):
    base = {"method": "Network.requestWillBeSent", "sessionId": "s1",
            "params": {"requestId": "9", "type": "Document",
                       "request": {"method": "GET", "url": "https://a.test/old",
                                   "headers": {}}}}
    cdp._on_network_event(base)
    cdp._on_network_event({
        "method": "Network.requestWillBeSent", "sessionId": "s1",
        "params": {"requestId": "9", "type": "Document",
                   "request": {"method": "GET", "url": "https://a.test/new", "headers": {}},
                   "redirectResponse": {"status": 302, "headers": {}}}})
    bucket = cdp._bucket("")
    assert len(bucket["order"]) == 1
    row = bucket["rows"]["9"]
    assert row["url"] == "https://a.test/new" and row["status"] == 302


def test_cdp_failure_marks_row(clean_state):
    cdp._on_network_event({
        "method": "Network.requestWillBeSent", "sessionId": "s1",
        "params": {"requestId": "2", "type": "Fetch",
                   "request": {"method": "GET", "url": "https://a.test/x", "headers": {}}}})
    cdp._on_network_event({
        "method": "Network.loadingFailed", "sessionId": "s1",
        "params": {"requestId": "2", "errorText": "net::ERR_ABORTED"}})
    row = cdp._bucket("")["rows"]["2"]
    assert row["failed"] is True and "ERR_ABORTED" in row["fail_info"]


def test_filter_rows_hides_heavy_fields_and_static():
    items = [nc.make_row(1, "GET", "https://a.test/app.js", "Script", 200),
             nc.make_row(2, "GET", "https://a.test/api", "XHR", 200)]
    rows = nc.filter_rows(items, limit=10)
    assert [row["n"] for row in rows] == [2]
    assert "req_headers" not in rows[0]
    assert len(nc.filter_rows(items, limit=10, static=True)) == 2


def test_detail_row_defaults_to_masked_and_lands_evidence(tmp_path):
    row = nc.make_row(1, "POST", "https://a.test/api", "XHR", 200, False, "",
                      {"Authorization": "Bearer topsecretvalue1"}, "p" * 50,
                      {"Set-Cookie": "sid=abcdefghijklmnop"}, "b" * 50)
    row["body_full"] = "b" * 5000
    row["body_len"] = 5000
    out = nc.detail_row([row], 1, body_limit=100, evidence_dir=str(tmp_path))
    assert "topsecretvalue1" not in out["req_headers"]["Authorization"]
    assert out["evidence_file"]
    raw = nc.detail_row([row], 1, body_limit=100, reveal=True)
    assert raw["req_headers"]["Authorization"] == "Bearer topsecretvalue1"


def test_patchright_detail_reveals_raw_response_headers(clean_state, tmp_path, monkeypatch):
    """reveal=true 给原文头；reveal=false 只脱敏一次，不能二次脱敏。"""
    request = FakeRequest()
    response = FakeResponse(request)
    response.headers = {"Set-Cookie": "session=" + "x" * 80,
                        "Access-Control-Allow-Origin": "*"}
    patchright._on_request(request)
    patchright._on_response(response)
    monkeypatch.setattr(patchright, "_ensure", lambda: object())
    monkeypatch.setattr(patchright, "_cfg", lambda: {"body_limit": 20000})
    monkeypatch.setattr(patchright, "_dirs", lambda: {
        "evidence": str(tmp_path), "screenshots": str(tmp_path), "states": str(tmp_path)})
    raw = patchright.request_detail(1, reveal=True)
    assert raw["resp_headers"]["Set-Cookie"] == response.headers["Set-Cookie"]
    assert "已脱敏" not in raw["resp_headers"]["Set-Cookie"]
    masked = patchright.request_detail(1, reveal=False)
    assert masked["resp_headers"]["Set-Cookie"].count("已脱敏") == 1
    assert "x" * 80 not in masked["resp_headers"]["Set-Cookie"]


def test_cdp_detail_reveals_raw_response_headers(clean_state, tmp_path, monkeypatch):
    cdp._on_network_event({
        "method": "Network.requestWillBeSent", "sessionId": "s1",
        "params": {"requestId": "1", "type": "XHR",
                   "request": {"method": "GET", "url": "https://a.test/api",
                               "headers": {"Cookie": "sid=abcdefghijklmnop"}}}})
    cdp._on_network_event({
        "method": "Network.responseReceived", "sessionId": "s1",
        "params": {"requestId": "1", "response": {
            "status": 200, "headers": {"Set-Cookie": "session=" + "x" * 80,
                                       "Access-Control-Allow-Origin": "*"}}}})
    monkeypatch.setattr(cdp, "_ensure_capture", lambda: None)
    monkeypatch.setattr(cdp, "_fetch_body", lambda *a, **k: "")
    monkeypatch.setattr(cdp, "_cfg", lambda: {"body_limit": 20000})
    monkeypatch.setattr(cdp, "_dirs", lambda: {
        "evidence": str(tmp_path), "screenshots": str(tmp_path), "states": str(tmp_path)})
    raw = cdp.request_detail(1, reveal=True)
    assert raw["resp_headers"]["Set-Cookie"] == "session=" + "x" * 80
    assert "已脱敏" not in raw["resp_headers"]["Set-Cookie"]
    masked = cdp.request_detail(1, reveal=False)
    assert masked["resp_headers"]["Set-Cookie"].count("已脱敏") == 1


def test_patchright_cache_is_bounded(clean_state, monkeypatch):
    monkeypatch.setattr(patchright, "_cfg", lambda: {"capture_limit": 2})
    for i in range(3):
        req = FakeRequest()
        req.url = f"https://a.test/{i}"
        patchright._on_request(req)
    bucket = patchright._bucket("")
    assert len(bucket["order"]) == 2
    assert [bucket["rows"][key]["n"] for key in bucket["order"]] == [1, 2]


def test_cdp_cache_is_bounded(clean_state, monkeypatch):
    monkeypatch.setattr(cdp, "_cfg", lambda: {"capture_limit": 2})
    for i in range(3):
        cdp._on_network_event({
            "method": "Network.requestWillBeSent", "sessionId": "s1",
            "params": {"requestId": str(i), "type": "XHR",
                       "request": {"method": "GET", "url": f"https://a.test/{i}",
                                   "headers": {}}}})
    bucket = cdp._bucket("")
    assert len(bucket["order"]) == 2
    assert [bucket["rows"][key]["n"] for key in bucket["order"]] == [1, 2]


def test_patchright_capture_buckets_are_per_tab(clean_state, monkeypatch):
    class PageRequest(FakeRequest):
        def __init__(self, page, url):
            self.frame = type("Frame", (), {"page": page})()
            self.url = url

    p1, p2 = object(), object()
    r1, r2 = PageRequest(p1, "https://a.test/one"), PageRequest(p2, "https://a.test/two")
    patchright._on_request(r1)
    patchright._on_response(FakeResponse(r1))
    patchright._on_request(r2)
    patchright._on_response(FakeResponse(r2))
    monkeypatch.setattr(patchright, "_ensure", lambda: object())
    monkeypatch.setattr(patchright, "_cfg", lambda: {"capture_limit": 200})
    monkeypatch.setattr(patchright, "_dirs", lambda: {
        "evidence": "", "screenshots": "", "states": ""})
    assert patchright.requests_list(tab_id=str(id(p1)))["captured_total"] == 1
    assert patchright.requests_list(tab_id=str(id(p2)))["captured_total"] == 1
    assert patchright.requests_list(tab_id="missing")["captured_total"] == 0


def test_cdp_capture_buckets_are_per_tab(clean_state, monkeypatch):
    cdp._STATE["sessions"] = {"t1": "s1", "t2": "s2"}
    for session, rid, url in (("s1", "1", "https://a.test/one"),
                              ("s2", "2", "https://a.test/two")):
        cdp._on_network_event({
            "method": "Network.requestWillBeSent", "sessionId": session,
            "params": {"requestId": rid, "type": "XHR",
                       "request": {"method": "GET", "url": url, "headers": {}}}})
        cdp._on_network_event({
            "method": "Network.responseReceived", "sessionId": session,
            "params": {"requestId": rid, "response": {"status": 200, "headers": {}}}})
    monkeypatch.setattr(cdp, "_ensure_capture", lambda: None)
    monkeypatch.setattr(cdp, "_cfg", lambda: {"capture_limit": 200})
    monkeypatch.setattr(cdp, "_dirs", lambda: {
        "evidence": "", "screenshots": "", "states": ""})
    assert cdp.requests_list(tab_id="t1")["captured_total"] == 1
    assert cdp.requests_list(tab_id="t2")["captured_total"] == 1
    assert cdp.requests_list(tab_id="missing")["captured_total"] == 0
