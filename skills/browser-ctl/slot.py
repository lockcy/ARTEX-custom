# -*- coding: utf-8 -*-
"""槽位（slot）：一槽位 = 一浏览器进程 = 一 profile = 一 IP。

为什么按「任务 + 身份」分而不是按 host 分：profile 是浏览器级 cookie jar，
按 host 分会把 A/B 两个身份混进同一个 jar，双账号对照直接失效；而同一 host 下
A/B 两个独立 profile 才是越权对照要的东西。

槽位目录：`profiles/<task>/<A|B|anon>/`
  - `rpc.token`  本地 RPC 的一次性 token（0600）
  - `lock`       守护进程公告（pid / port / engine / profile_dir / heartbeat）
  - `daemon.log` 守护进程日志
  - `chrome-profile/` 任务隔离模式下的槽位浏览器 profile（cookie / cf_clearance / 登录态）

跨任务复用：`profiles/_shared/<identity>/chrome-profile/`（同 identity 复用；`profile_state.json` 记录登录态复用 / 重新登录原因）。

只用标准库；不依赖任何引擎模块，避免循环导入。
"""
from __future__ import annotations

import hashlib
import json
import os
import pathlib
import secrets
import time
from typing import Any, Dict, Optional, Tuple

APP_DIR = os.path.dirname(os.path.abspath(__file__))
PROFILES_DIR = (os.environ.get("ARTEX_BROWSER_PROFILES_DIR")
                or os.path.join(os.environ.get("ARTEX_BROWSER_STATE_DIR") or APP_DIR, "profiles"))

PORT_BASE = 47830
PORT_SPAN = 200
DEFAULT_TASK = "default"
DEFAULT_IDENTITY = "anon"
IDENTITIES = ("A", "B", "anon")

TOKEN_FILE = "rpc.token"
LOCK_FILE = "lock"
LOG_FILE = "daemon.log"
STATE_FILE = "profile_state.json"
SHARED_DIR = "_shared"


def safe(text: Any, fallback: str) -> str:
    cleaned = "".join(ch for ch in str(text or "") if ch.isalnum() or ch in "-_.")[:48]
    cleaned = cleaned.replace("..", "").strip(".-_")
    return cleaned or fallback


_safe = safe


def slot_key(cfg: Optional[Dict[str, Any]] = None) -> Tuple[str, str]:
    """当前槽位：环境变量 > 配置 > 默认。"""
    cfg = cfg or {}
    task = os.environ.get("ARTEX_TASK_ID") or cfg.get("slot_task") or DEFAULT_TASK
    identity = os.environ.get("ARTEX_SLOT_IDENTITY") or cfg.get("slot_identity") or DEFAULT_IDENTITY
    return safe(task, DEFAULT_TASK), safe(identity, DEFAULT_IDENTITY)


def slot_dir(task: str, identity: str) -> str:
    path = os.path.join(PROFILES_DIR, safe(task, DEFAULT_TASK), safe(identity, DEFAULT_IDENTITY))
    os.makedirs(path, exist_ok=True)
    return path


def profile_dir_path(task: str, identity: str) -> str:
    """任务隔离 profile 的纯路径（不创建目录）。"""
    return os.path.join(PROFILES_DIR, safe(task, DEFAULT_TASK),
                        safe(identity, DEFAULT_IDENTITY), "chrome-profile")


def profile_dir(task: str, identity: str) -> str:
    """槽位专属浏览器 profile：profiles/<task>/<identity>/chrome-profile/。"""
    path = profile_dir_path(task, identity)
    os.makedirs(path, exist_ok=True)
    return path


def shared_profile_path(identity: str) -> str:
    """跨任务复用 profile 的纯路径（不创建目录）。"""
    return os.path.join(PROFILES_DIR, SHARED_DIR, safe(identity, DEFAULT_IDENTITY), "chrome-profile")


def shared_profile_dir(identity: str) -> str:
    """同 identity 跨任务复用的浏览器 profile：profiles/_shared/<identity>/chrome-profile/。"""
    path = shared_profile_path(identity)
    os.makedirs(path, exist_ok=True)
    return path


def profile_dir_for_path(task: str, identity: str, reuse: bool = True) -> str:
    """槽位 profile 的纯路径：默认按 identity 跨任务复用；reuse=False 退回任务隔离。"""
    return shared_profile_path(identity) if reuse else profile_dir_path(task, identity)


def profile_dir_for(task: str, identity: str, reuse: bool = True) -> str:
    """槽位使用的 profile 路径：默认按 identity 跨任务复用；reuse=False 退回任务隔离。"""
    path = profile_dir_for_path(task, identity, reuse=reuse)
    os.makedirs(path, exist_ok=True)
    return path


def profile_has_data(path: str) -> bool:
    """profile 目录里是否已有浏览器数据（cookie / 历史 / 偏好），用于判断是否复用。"""
    root = pathlib.Path(path)
    if not root.is_dir():
        return False
    for marker in ("Default/Cookies", "Default/History", "Default/Preferences", "Local State"):
        if (root / marker).exists():
            return True
    for child in root.iterdir():
        if child.is_file():
            return True
        if child.is_dir() and child.name == "Default" and any(child.iterdir()):
            return True
    return False


def profile_state_path(profile_dir: str) -> str:
    return os.path.join(os.path.dirname(profile_dir), STATE_FILE)


def read_profile_state(profile_dir: str) -> Dict[str, Any]:
    try:
        payload = json.loads(pathlib.Path(profile_state_path(profile_dir)).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return payload if isinstance(payload, dict) else {}


def write_profile_state(profile_dir: str, payload: Dict[str, Any]) -> str:
    path = profile_state_path(profile_dir)
    body = dict(payload)
    body["updated_at"] = round(time.time(), 3)
    tmp = path + ".tmp"
    pathlib.Path(tmp).write_text(json.dumps(body, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, path)
    return path


def port_for(task: str, identity: str) -> int:
    """按槽位哈希落位，固定端口段：同一槽位永远同一个端口，不同槽位不抢。"""
    digest = hashlib.sha1(f"{task}/{identity}".encode("utf-8")).hexdigest()
    return PORT_BASE + int(digest[:8], 16) % PORT_SPAN


def token_path(directory: str) -> str:
    return os.path.join(directory, TOKEN_FILE)


def lock_path(directory: str) -> str:
    return os.path.join(directory, LOCK_FILE)


def log_path(directory: str) -> str:
    return os.path.join(directory, LOG_FILE)


def ensure_token(directory: str) -> str:
    """读已有 token；没有就生成一个（0600）。"""
    path = token_path(directory)
    try:
        token = pathlib.Path(path).read_text(encoding="utf-8").strip()
        if token:
            return token
    except OSError:
        pass
    token = secrets.token_urlsafe(24)
    pathlib.Path(path).write_text(token, encoding="utf-8")
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass
    return token


def read_token(directory: str) -> str:
    try:
        return pathlib.Path(token_path(directory)).read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def write_lock(directory: str, payload: Dict[str, Any]) -> str:
    path = lock_path(directory)
    body = dict(payload)
    body["heartbeat"] = round(time.time(), 3)
    tmp = path + ".tmp"
    pathlib.Path(tmp).write_text(json.dumps(body, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, path)
    return path


def read_lock(directory: str) -> Dict[str, Any]:
    try:
        payload = json.loads(pathlib.Path(lock_path(directory)).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return payload if isinstance(payload, dict) else {}


def clear_lock(directory: str, pid: int = 0) -> None:
    """只删自己的锁：pid 对不上说明锁已经被别的进程接管。"""
    payload = read_lock(directory)
    if pid and int(payload.get("pid") or 0) not in (0, int(pid)):
        return
    try:
        os.remove(lock_path(directory))
    except OSError:
        pass


def pid_alive(pid: int) -> bool:
    """进程是否还活着。

    Windows 上不能用 os.kill(pid, 0)：那会走 TerminateProcess 直接把进程杀掉。
    """
    pid = int(pid or 0)
    if pid <= 0:
        return False
    if os.name != "nt":
        try:
            os.kill(pid, 0)
            return True
        except OSError:
            return False
    import ctypes

    synchronize = 0x00100000
    kernel32 = ctypes.windll.kernel32
    handle = kernel32.OpenProcess(synchronize, False, pid)
    if not handle:
        return False
    try:
        return kernel32.WaitForSingleObject(handle, 0) == 0x102  # WAIT_TIMEOUT = 还在跑
    finally:
        kernel32.CloseHandle(handle)


def lock_alive(directory: str, max_age_s: float = 30.0) -> Dict[str, Any]:
    """锁还活着就返回它；进程没了或心跳过期就当作没有。"""
    payload = read_lock(directory)
    if not payload:
        return {}
    if not pid_alive(int(payload.get("pid") or 0)):
        clear_lock(directory)
        return {}
    age = time.time() - float(payload.get("heartbeat") or 0)
    if max_age_s > 0 and age > max_age_s:
        return {}
    return payload


def list_slots() -> list:
    """列出磁盘上已有的槽位（给 browser_slot list 用）。

    profile_dir 必须回真实路径：默认跨任务复用落 _shared/<identity>/chrome-profile/，
    只有 slot_profile_reuse=false 才落 <task>/<identity>/chrome-profile/；_shared 下已有
    数据的 identity 也单独列出，避免 agent 误判登录态所在目录。
    """
    out = []
    root = pathlib.Path(PROFILES_DIR)
    if not root.is_dir():
        return out
    for task_dir in sorted(p for p in root.iterdir() if p.is_dir() and not p.name.startswith("_")):
        for identity_dir in sorted(p for p in task_dir.iterdir() if p.is_dir()):
            lock = read_lock(str(identity_dir))
            reuse = bool(lock.get("profile_reuse", True)) if lock else True
            profile_dir = str(lock.get("profile_dir") or "") or profile_dir_for_path(
                task_dir.name, identity_dir.name, reuse=reuse)
            out.append({
                "task": task_dir.name,
                "identity": identity_dir.name,
                "dir": str(identity_dir),
                "profile_dir": profile_dir,
                "profile_reuse": reuse,
                "port": int(lock.get("port") or port_for(task_dir.name, identity_dir.name)),
                "pid": int(lock.get("pid") or 0),
                "engine": str(lock.get("engine") or ""),
                "alive": bool(lock) and pid_alive(int(lock.get("pid") or 0)),
                "shared": False,
            })
    shared_root = root / SHARED_DIR
    if shared_root.is_dir():
        for identity_dir in sorted(p for p in shared_root.iterdir() if p.is_dir()):
            profile_dir = shared_profile_path(identity_dir.name)
            if not os.path.isdir(profile_dir) and not (identity_dir / STATE_FILE).exists():
                continue
            out.append({
                "task": SHARED_DIR,
                "identity": identity_dir.name,
                "dir": str(identity_dir),
                "profile_dir": profile_dir,
                "profile_reuse": True,
                "port": 0,
                "pid": 0,
                "engine": "",
                "alive": False,
                "shared": True,
            })
    return out
