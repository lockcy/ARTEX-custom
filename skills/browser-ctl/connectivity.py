# -*- coding: utf-8 -*-
"""启动前连通性自检：返回 (name, ok, detail) 列表，每一项都给可读结论。"""
from __future__ import annotations

import os
import socket
import sys
from typing import Dict, List, Tuple

CheckResult = Tuple[str, bool, str]

DEFAULT_CHROME = [
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    os.path.expandvars(r"%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe"),
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
]


def _tcp_open(host: str, port: int, timeout: float = 2.0) -> bool:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.settimeout(timeout)
    try:
        return sock.connect_ex((host, int(port))) == 0
    except OSError:
        return False
    finally:
        try:
            sock.close()
        except OSError:
            pass


def check_python(cfg: Dict) -> CheckResult:
    ver = sys.version_info
    ok = ver >= (3, 9)
    return ("python", ok, f"{ver.major}.{ver.minor}.{ver.micro} @ {sys.executable}"
            + ("" if ok else " —— 需要 3.9+"))


def check_deps(cfg: Dict) -> CheckResult:
    missing = []
    versions = []
    for mod, imp in (("DrissionPage", "DrissionPage"), ("curl_cffi", "curl_cffi"),
                     ("psutil", "psutil"), ("patchright", "patchright")):
        try:
            m = __import__(imp)
            versions.append(f"{mod} {getattr(m, '__version__', '?')}")
        except ImportError:
            missing.append(mod)
    if missing:
        return ("deps", False, "缺包 " + ", ".join(missing)
                + f"；装法：{sys.executable} -m pip install -r requirements.txt")
    return ("deps", True, "; ".join(versions))


def check_chrome(cfg: Dict) -> CheckResult:
    """找可执行文件：配置项 → DrissionPage 探测 → 常见路径。"""
    explicit = str(cfg.get("chrome_path") or "").strip()
    if explicit:
        if os.path.isfile(explicit):
            return ("chrome", True, f"配置指定 {explicit}")
        return ("chrome", False, f"配置的 chrome_path 不存在：{explicit}")
    for path in DEFAULT_CHROME:
        if os.path.isfile(path):
            return ("chrome", True, f"{path}（DrissionPage 直接驱动，无需下载内核）")
    return ("chrome", False, "本机没有 Chrome/Edge；安装 Chrome 或 Edge 即可")


def check_port(cfg: Dict) -> CheckResult:
    port = int(cfg.get("local_port") or 0)
    if not port:
        return ("port", True, "local_port=0，启动时自动挑空闲端口")
    if _tcp_open("127.0.0.1", port, 0.5):
        return ("port", True, f"{port} 已有监听：会复用该调试端口上的浏览器")
    return ("port", True, f"{port} 空闲，可用于新实例")


def check_proxy(cfg: Dict) -> CheckResult:
    proxy = str(cfg.get("proxy") or "").strip()
    if not proxy:
        return ("proxy", True, "未配 proxy（直连；要接 ARTEX 捕获代理就填它的地址）")
    host, _, port = proxy.rsplit("://", 1)[-1].rpartition(":")
    if not port:
        return ("proxy", False, f"proxy 缺端口：{proxy}")
    ok = _tcp_open(host or "127.0.0.1", port, 1.5)
    return ("proxy", ok, f"{proxy} {'可达' if ok else '不可达（浏览器会起不来或裸奔出网）'}")


def check_dirs(cfg: Dict) -> CheckResult:
    from config import resolve_dir

    try:
        paths = [resolve_dir(cfg, "evidence_dir", "evidence"),
                 resolve_dir(cfg, "screenshot_dir", "screenshots"),
                 resolve_dir(cfg, "storage_state_dir", "storage_state")]
    except OSError as exc:
        return ("dirs", False, f"目录不可写：{exc}")
    probe = os.path.join(paths[0], ".write_test")
    try:
        with open(probe, "w", encoding="utf-8") as f:
            f.write("ok")
        os.remove(probe)
    except OSError as exc:
        return ("dirs", False, f"{paths[0]} 不可写：{exc}")
    return ("dirs", True, "; ".join(os.path.basename(p) for p in paths))


def check_config_sanity(cfg: Dict) -> CheckResult:
    notes = []
    if cfg.get("headless"):
        ua = str(cfg.get("user_agent") or "")
        if "HeadlessChrome" in ua or not ua:
            notes.append("headless 且 UA 未覆写 → 指纹会被识别")
    if not cfg.get("offscreen", True) and not cfg.get("headless"):
        notes.append("有界面且未屏外 → 会闪窗口")
    if not cfg.get("block_hosts"):
        notes.append("block_hosts 为空 → Google 遥测会混进流量留痕")
    return ("config", True, "；".join(notes) if notes else "无提醒")


CHECKS = (check_python, check_deps, check_chrome, check_port, check_proxy, check_dirs,
          check_config_sanity)


def run_connectivity_checks(cfg: Dict) -> List[CheckResult]:
    out: List[CheckResult] = []
    for fn in CHECKS:
        try:
            out.append(fn(cfg))
        except Exception as exc:  # noqa: BLE001
            out.append((fn.__name__.replace("check_", ""), False, f"自检异常：{type(exc).__name__}: {exc}"))
    return out


def format_check_results(results: List[CheckResult]) -> str:
    width = max((len(name) for name, _, _ in results), default=6)
    lines = ["连通性自检"]
    for name, ok, detail in results:
        lines.append(f"  [{'ok' if ok else '!!'}] {name.ljust(width)}  {detail}")
    bad = [n for n, ok, _ in results if not ok]
    lines.append("结论：" + ("全部通过" if not bad else "需处理 -> " + ", ".join(bad)))
    return "\n".join(lines)


if __name__ == "__main__":
    from config import load_config

    print(format_check_results(run_connectivity_checks(load_config())))
