# -*- coding: utf-8 -*-
"""配置读写（沿用 grokRegister-cpa 的方式：APP_DIR 定位 + config.example.json → config.json）。

优先级（低 → 高）：DEFAULTS < config.example.json < config.json < 环境变量
以 _ 开头的键视为注释，加载时丢弃。
"""
from __future__ import annotations

import json
import os
from typing import Any, Dict, Optional

APP_DIR = os.path.dirname(os.path.abspath(__file__))
CONFIG_FILE = os.path.join(APP_DIR, "config.json")
EXAMPLE_FILE = os.path.join(APP_DIR, "config.example.json")

DEFAULTS: Dict[str, Any] = {
    "engine": "patchright",
    # connect_mode: launch = 自己起 Chrome（每次独立临时 profile）；attach = 连到外部已启动的
    # 真实 Chrome（--remote-debugging-port），profile 里有人工登录态与 cf_clearance。
    "connect_mode": "auto",
    "debug_addr": "127.0.0.1:9222",
    "challenge_wait_s": 20,
    "challenge_settle_s": 8,
    # 槽位：一槽位 = 一浏览器进程 = 一 profile = 一 IP。
    # 槽位键 = (task, identity)；profile 默认按 identity 跨任务复用（profiles/_shared/<identity>/chrome-profile/），
    # slot_profile_reuse=false 时退回 profiles/<task>/<identity>/chrome-profile/。
    "slot_task": "",
    "slot_identity": "",
    "slot_idle_s": 900,
    "slot_start_s": 25,
    "slot_call_timeout_s": 180,
    # 同 identity 的 profile 跨任务复用；启动时可用 slot_health_url 做一次只读登录态检查。
    "slot_profile_reuse": True,
    "slot_health_url": "",
    "slot_health_timeout_s": 10,
    # 后台标签页也按「可见且聚焦」跑（rAF 不停、输入不被节流），但不抢用户前台。
    "focus_emulation": True,
    "keep_awake": True,
    "live_view_port": 0,
    "live_view_quality": 60,
    "idle_close_s": 600,
    "auto_show_on_challenge": True,
    "chrome_path": "",
    "local_port": 0,
    "unique_profile": True,
    "profile_dir": "",
    "headless": False,
    "offscreen": True,
    # 最小化/隐藏会让 Chrome 停止出帧、截图超时，默认只挪到屏外
    "offscreen_minimize": False,
    "offscreen_hide": False,
    # 留空 = 按当前平台自动选 UA（platform_compat.default_user_agent），避免 UA 与 navigator.platform 不一致
    "user_agent": "",
    "load_mode": "normal",
    "incognito": False,
    "mute": True,
    "ignore_certificate_errors": True,
    "extensions": [],
    "block_hosts": [],
    "proxy": "",
    "element_wait_s": 8,
    "timeout_base": 10,
    "timeout_page_load": 30,
    "timeout_script": 30,
    "retry_times": 3,
    "retry_interval": 2,
    "snapshot_max_nodes": 400,
    "body_limit": 20000,
    "capture_limit": 200,
    "capture_body_limit": 1000000,
    "capture_types": ["document", "xhr", "fetch", "websocket"],
    "max_tabs": 10,
    "start_fail_threshold": 3,
    "evidence_dir": "",
    "screenshot_dir": "",
    "storage_state_dir": "",
    "log_level": "info",
}

ENV_MAP = {
    "engine": "ARTEX_BROWSER_ENGINE",
    "proxy": "ARTEX_BROWSER_PROXY",
    "chrome_path": "ARTEX_BROWSER_CHROME_PATH",
    "local_port": "ARTEX_BROWSER_PORT",
    "log_level": "ARTEX_BROWSER_LOG_LEVEL",
}


def _read_json(path: str) -> Optional[dict]:
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def _as_int(value: Any, fallback: int) -> int:
    try:
        return int(str(value).strip())
    except (TypeError, ValueError):
        return fallback


def load_config(path: Optional[str] = None) -> Dict[str, Any]:
    """合并出最终配置；任何一层缺失都不报错。"""
    cfg = dict(DEFAULTS)
    explicit = path or os.environ.get("ARTEX_BROWSER_CONFIG", "")
    for candidate in (EXAMPLE_FILE, CONFIG_FILE, explicit):
        if not candidate or not os.path.isfile(candidate):
            continue
        loaded = _read_json(candidate) or {}
        for key, value in loaded.items():
            if key.startswith("_"):
                continue
            cfg[key] = value

    for key, env in ENV_MAP.items():
        raw = os.environ.get(env)
        if raw:
            cfg[key] = _as_int(raw, cfg[key]) if key == "local_port" else raw

    cfg["timeout_base"] = _as_int(cfg.get("timeout_base"), 10)
    cfg["timeout_page_load"] = _as_int(cfg.get("timeout_page_load"), 30)
    cfg["timeout_script"] = _as_int(cfg.get("timeout_script"), 30)
    cfg["local_port"] = _as_int(cfg.get("local_port"), 0)
    cfg["snapshot_max_nodes"] = _as_int(cfg.get("snapshot_max_nodes"), 400)
    cfg["body_limit"] = _as_int(cfg.get("body_limit"), 20000)
    cfg["capture_limit"] = _as_int(cfg.get("capture_limit"), 200)
    cfg["capture_body_limit"] = _as_int(cfg.get("capture_body_limit"), 1000000)
    cfg["max_tabs"] = _as_int(cfg.get("max_tabs"), 10)
    cfg["start_fail_threshold"] = _as_int(cfg.get("start_fail_threshold"), 3)
    cfg["challenge_wait_s"] = _as_int(cfg.get("challenge_wait_s"), 20)
    cfg["challenge_settle_s"] = _as_int(cfg.get("challenge_settle_s"), 8)
    cfg["idle_close_s"] = _as_int(cfg.get("idle_close_s"), 600)
    cfg["connect_mode"] = str(cfg.get("connect_mode") or "launch").strip().lower()
    if cfg["connect_mode"] not in ("launch", "attach", "auto"):
        cfg["connect_mode"] = "launch"
    cfg["debug_addr"] = str(cfg.get("debug_addr") or "127.0.0.1:9222").strip()
    cfg["engine"] = str(cfg.get("engine") or "patchright").strip().lower()
    if cfg["engine"] not in ("chrome", "protocol", "hybrid", "cdp", "patchright"):
        cfg["engine"] = "patchright"
    cfg["slot_task"] = str(cfg.get("slot_task") or "").strip()
    cfg["slot_identity"] = str(cfg.get("slot_identity") or "").strip()
    cfg["slot_idle_s"] = _as_int(cfg.get("slot_idle_s"), 900)
    cfg["slot_start_s"] = _as_int(cfg.get("slot_start_s"), 25)
    cfg["slot_call_timeout_s"] = _as_int(cfg.get("slot_call_timeout_s"), 180)
    reuse = cfg.get("slot_profile_reuse", True)
    if isinstance(reuse, str):
        cfg["slot_profile_reuse"] = reuse.strip().lower() not in ("0", "false", "no", "off", "")
    else:
        cfg["slot_profile_reuse"] = bool(reuse)
    cfg["slot_health_url"] = str(cfg.get("slot_health_url") or "").strip()
    cfg["slot_health_timeout_s"] = _as_int(cfg.get("slot_health_timeout_s"), 10)
    return cfg


def save_config(cfg: Dict[str, Any], path: Optional[str] = None) -> str:
    target = path or CONFIG_FILE
    payload = {k: v for k, v in cfg.items() if not str(k).startswith("_")}
    with open(target, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)
        f.write("\n")
    return target


def resolve_dir(cfg: Dict[str, Any], key: str, fallback_subdir: str) -> str:
    """配置里的目录：绝对路径原样用，空则落 ARTEX_BROWSER_STATE_DIR（未设则为技能目录）下的子目录。"""
    raw = str(cfg.get(key) or "").strip()
    path = raw if raw else os.path.join(os.environ.get("ARTEX_BROWSER_STATE_DIR") or APP_DIR, fallback_subdir)
    os.makedirs(path, exist_ok=True)
    return path


if __name__ == "__main__":
    print(json.dumps(load_config(), ensure_ascii=False, indent=2))
