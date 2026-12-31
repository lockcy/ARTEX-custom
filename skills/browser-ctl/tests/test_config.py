# -*- coding: utf-8 -*-
"""配置层单测：不触浏览器、不触网。"""
import os

import config


def test_defaults_cover_every_tool_limit_key():
    cfg = config.load_config(os.devnull)
    for key in ("engine", "headless", "offscreen", "snapshot_max_nodes", "body_limit",
                "capture_limit", "capture_body_limit", "max_tabs", "start_fail_threshold",
                "block_hosts"):
        assert key in cfg, key


def test_comment_keys_are_dropped():
    cfg = config.load_config()
    assert not any(str(k).startswith("_comment") for k in cfg), "注释键不应进入运行时配置"


def test_int_coercion_survives_string_and_junk():
    original = config.load_config
    path = os.path.join(os.path.dirname(config.__file__), "_t_numeric.json")
    with open(path, "w", encoding="utf-8") as f:
        f.write('{"local_port": "9455", "body_limit": "abc", "engine": "BOGUS"}')
    try:
        cfg = original(path)
        assert cfg["local_port"] == 9455
        assert cfg["body_limit"] == 20000  # 脏值回落默认
        assert cfg["engine"] == "patchright"  # 非法引擎回落默认
    finally:
        os.remove(path)


def test_env_overrides_file(monkeypatch):
    monkeypatch.setenv("ARTEX_BROWSER_ENGINE", "hybrid")
    monkeypatch.setenv("ARTEX_BROWSER_PORT", "9911")
    cfg = config.load_config(os.devnull)
    assert cfg["engine"] == "hybrid"
    assert cfg["local_port"] == 9911


def test_resolve_dir_creates_and_honours_absolute(tmp_path, monkeypatch):
    target = str(tmp_path / "evidence")
    assert config.resolve_dir({"evidence_dir": target}, "evidence_dir", "evidence") == target
    assert os.path.isdir(target)
    # 留空时落 APP_DIR 子目录：把 APP_DIR 指到 tmp，别在技能目录里造垃圾
    monkeypatch.delenv("ARTEX_BROWSER_STATE_DIR", raising=False)
    monkeypatch.setattr(config, "APP_DIR", str(tmp_path))
    fallback = config.resolve_dir({}, "evidence_dir", "evidence_fallback")
    assert fallback == str(tmp_path / "evidence_fallback")
    assert os.path.isdir(fallback)


def test_slot_defaults_are_present():
    """槽位是这一版的核心：默认值必须在，且 identity 留空（由环境变量/工具决定）。"""
    cfg = config.load_config(os.devnull)
    assert cfg["slot_idle_s"] == 900
    assert cfg["slot_start_s"] == 25
    assert cfg["slot_call_timeout_s"] == 180
    assert cfg["slot_task"] == "" and cfg["slot_identity"] == ""
    assert cfg["slot_profile_reuse"] is True
    assert cfg["slot_health_url"] == ""
    assert cfg["slot_health_timeout_s"] == 10
    assert cfg["engine"] == "patchright"


def test_extension_keys_are_gone():
    """扩展路线已下线：配置里不该再有 extension_* 键。"""
    cfg = config.load_config(os.devnull)
    assert not [key for key in cfg if str(key).startswith("extension_")]


def test_connectivity_checks_patchright(monkeypatch):
    import connectivity

    real_import = __import__

    def fake_import(name, *args, **kwargs):
        if name == "patchright":
            raise ImportError("missing patchright")
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(connectivity, "__import__", fake_import, raising=False)
    name, ok, detail = connectivity.check_deps({})
    assert name == "deps" and ok is False
    assert "patchright" in detail


def test_capture_types_include_document_by_default():
    """回归护栏：默认过滤器一旦漏掉 document，刚导航完查留痕就是空的。"""
    cfg = config.load_config(os.devnull)
    assert "document" in cfg["capture_types"], cfg["capture_types"]
    assert {"xhr", "fetch"} <= set(cfg["capture_types"])
    assert config.DEFAULTS["capture_types"] == cfg["capture_types"]


def test_resolve_dir_uses_state_dir(tmp_path, monkeypatch):
    """沙箱镜像里技能目录只读，产物必须落到 ARTEX_BROWSER_STATE_DIR。"""
    monkeypatch.setenv("ARTEX_BROWSER_STATE_DIR", str(tmp_path / "state"))
    got = config.resolve_dir({}, "evidence_dir", "evidence")
    assert got == str(tmp_path / "state" / "evidence")
    assert os.path.isdir(got)
