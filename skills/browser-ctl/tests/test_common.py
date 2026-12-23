# -*- coding: utf-8 -*-
"""engines/common.py 工具层单测。"""
import pytest

from engines import common


@pytest.mark.parametrize("raw,expect", [
    ("example.com", "https://example.com/"),
    ("http://a.test/x?y=1", "http://a.test/x?y=1"),
    ("<https://a.test/p>", "https://a.test/p"),
    ("file:///C:/t/a.html", "file:///C:/t/a.html"),
    ("about:blank", "about:blank"),
])
def test_normalize_url_accepts(raw, expect):
    assert common.normalize_url(raw) == expect


@pytest.mark.parametrize("bad", ["", "   ", "javascript:alert(1)", "https://", "ftp://x/y"])
def test_normalize_url_rejects(bad):
    with pytest.raises(ValueError):
        common.normalize_url(bad)


def test_file_url_can_be_forbidden():
    with pytest.raises(ValueError):
        common.normalize_url("file:///C:/secret", allow_file=False)


def test_is_blocked_matches_domain_and_subdomains():
    """语义：命中该域及其所有子域；前导点是装饰性的，不做「仅子域」区分。

    对封 Google 遥测这类用途，宁可多挡一层，也不要漏掉 api.example.com。
    """
    blocked = ["update.googleapis.com", ".example.org"]
    assert common.is_blocked("https://update.googleapis.com/a", blocked)
    assert common.is_blocked("https://cdn.example.org/x.js", blocked)
    assert common.is_blocked("https://example.org/", blocked)
    assert not common.is_blocked("https://notexample.org/", blocked), "后缀匹配不能误伤"
    assert not common.is_blocked("https://example.com/", blocked)
    assert not common.is_blocked("https://a.test/", [])


def test_sensitive_headers_are_redacted():
    secret = "Bearer sk-super-secret-value-1234567890"
    shown = common.redact("Authorization", secret)
    assert secret not in shown
    assert shown == "Bear…7890（已脱敏，原文见留痕文件）"
    assert common.redact("Cookie", "short") == "***"
    assert common.redact("Content-Type", "application/json") == "application/json"


def test_clip_flags_truncation():
    text, truncated = common.clip("x" * 50, 20)
    assert truncated and text.endswith("[截断，共 50 字符]")
    same, flag = common.clip({"a": 1}, 0)
    assert not flag and '"a"' in same


@pytest.mark.parametrize("raw,expect", [
    ("3", "@ref=3"), ("e12", "@ref=12"), ("ref.7", "@ref=7"),
    ("[3]", "@ref=3"), ("e[12]", "@ref=12"),
    ("css:#a", "css:#a"), ("//div[1]", "xpath://div[1]"),
    ("#id", "css:#id"), (".cls", "css:.cls"), ("[name=q]", "css:[name=q]"),
    ("tag:input", "tag:input"),
])
def test_coerce_locator(raw, expect):
    assert common.coerce_locator(raw) == expect


def test_coerce_locator_rejects_empty():
    with pytest.raises(ValueError):
        common.coerce_locator("  ")


def test_parse_kv_pairs_handles_both_shapes():
    assert common.parse_kv_pairs({"a": 1, "b": None}) == {"a": "1", "b": ""}
    assert common.parse_kv_pairs([{"name": "u", "value": "x"}, {"key": "k", "value": "v"}]) \
        == {"u": "x", "k": "v"}
    assert common.parse_kv_pairs("not a list") == {}


def test_evidence_name_is_filename_safe():
    name = common.evidence_name("http", "https://a.test/x?q=<>&")
    assert all(ch not in name for ch in '<>:"/\\|?*'), name
    assert name.endswith(".json")


def test_evidence_name_does_not_collide_within_same_second():
    first = common.evidence_name("http", "https://a.test/api")
    second = common.evidence_name("http", "https://a.test/api")
    assert first != second
    assert first.endswith(".json") and second.endswith(".json")


def test_sha16_is_stable_and_short():
    assert common.sha16({"a": 1, "b": 2}) == common.sha16({"b": 2, "a": 1})
    assert len(common.sha16("abc")) == 16


def test_find_matches_extracts_refs_from_dash_prefixed_lines():
    """chrome 引擎的快照行是 "- [1] textbox ..."，ref 也要能提出来。"""
    snap = "- [1] textbox \"query\" #q\n- [2] button Go #go type=submit\n[e3] link Home"
    out = common.find_matches(snap, text="go")
    assert out["refs"] == ["2"]
    assert common.find_matches(snap, text="home")["refs"] == ["e3"]
