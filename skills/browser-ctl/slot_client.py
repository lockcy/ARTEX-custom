# -*- coding: utf-8 -*-
"""槽位客户端：找到（或拉起）该槽位的守护进程，把调用转发过去。

mcp_server 里每个浏览器引擎都走这里，所以「同槽位内多个 mcp_server 共用同一浏览器」
是默认行为，不需要额外配置。协议引擎（protocol）不走这里——它不开浏览器。
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from typing import Any, Dict, Optional, Tuple

APP_DIR = os.path.dirname(os.path.abspath(__file__))
if APP_DIR not in sys.path:
    sys.path.insert(0, APP_DIR)

import slot  # noqa: E402

DAEMON_SCRIPT = os.path.join(APP_DIR, "slot_daemon.py")
APP_NAME = "artex-slot-daemon"
DEFAULT_CALL_TIMEOUT = 180.0
DEFAULT_START_TIMEOUT = 25.0


class SlotError(RuntimeError):
    """槽位不可用（守护进程起不来 / 端口被占 / 鉴权失败）。"""


def _request(url: str, token: str = "", payload: Optional[Dict[str, Any]] = None,
             timeout: float = 5.0) -> Dict[str, Any]:
    data = None
    headers = {"Accept": "application/json"}
    if token:
        headers["X-Artex-Slot-Token"] = token
    if payload is not None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(url, data=data, headers=headers,
                                     method="POST" if data is not None else "GET")
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            body = response.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        # 4xx 也带 JSON 体（unauthorized / bad request），解析出来给调用方判断
        body = exc.read().decode("utf-8", "replace")
        if not body:
            raise
    parsed = json.loads(body or "{}")
    if not isinstance(parsed, dict):
        raise SlotError(f"槽位返回了非对象：{body[:120]}")
    return parsed


class SlotClient:
    """一个槽位的 RPC 客户端（线程安全）。"""

    def __init__(self, engine: str, task: str = "", identity: str = "",
                 idle_s: float = 900.0, start_timeout: float = DEFAULT_START_TIMEOUT,
                 call_timeout: float = DEFAULT_CALL_TIMEOUT, log=None,
                 profile_reuse: bool = True, health_url: str = "",
                 health_timeout_s: float = 10.0) -> None:
        self.engine = str(engine or "patchright")
        self.task = slot.safe(task, slot.DEFAULT_TASK)
        self.identity = slot.safe(identity, slot.DEFAULT_IDENTITY)
        self.idle_s = float(idle_s or 0)
        self.start_timeout = float(start_timeout or DEFAULT_START_TIMEOUT)
        self.call_timeout = float(call_timeout or DEFAULT_CALL_TIMEOUT)
        self.profile_reuse = bool(profile_reuse)
        self.health_url = str(health_url or "").strip()
        self.health_timeout_s = float(health_timeout_s or 10.0)
        self.directory = slot.slot_dir(self.task, self.identity)
        self.profile_dir = slot.profile_dir_for(self.task, self.identity, reuse=self.profile_reuse)
        self.port = slot.port_for(self.task, self.identity)
        self._token = ""
        self._lock = threading.RLock()
        self._log = log or (lambda message: None)

    # ---------------------------------------------------------------- 基础

    @property
    def key(self) -> str:
        return f"{self.task}/{self.identity}"

    def _base(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def _ping_at(self, port: int, timeout: float = 0.6) -> Dict[str, Any]:
        if not port:
            return {}
        try:
            payload = _request(f"http://127.0.0.1:{int(port)}/v1/ping", timeout=timeout)
        except (urllib.error.URLError, OSError, ValueError):
            return {}
        return payload if payload.get("app") == APP_NAME else {}

    def ping(self, timeout: float = 0.6) -> Dict[str, Any]:
        return self._ping_at(self.port, timeout=timeout)

    def _same_slot(self, info: Dict[str, Any]) -> bool:
        return (str(info.get("task") or "") == self.task
                and str(info.get("identity") or "") == self.identity)

    def _matches(self, info: Dict[str, Any]) -> bool:
        return self._same_slot(info) and str(info.get("engine") or "") == self.engine

    def _lock_matches(self, lock: Dict[str, Any]) -> bool:
        if not lock:
            return False
        task = str(lock.get("task") or "")
        identity = str(lock.get("identity") or "")
        return (not task or task == self.task) and (not identity or identity == self.identity)

    def _token_value(self) -> str:
        if not self._token:
            self._token = slot.read_token(self.directory) or slot.ensure_token(self.directory)
        return self._token

    def _spawn(self) -> None:
        os.makedirs(self.directory, exist_ok=True)
        log_file = open(slot.log_path(self.directory), "a", encoding="utf-8")
        argv = [sys.executable, DAEMON_SCRIPT, "--slot", self.key,
                "--engine", self.engine, "--idle-s", str(self.idle_s),
                "--profile-reuse" if self.profile_reuse else "--no-profile-reuse",
                "--health-url", self.health_url,
                "--health-timeout-s", str(self.health_timeout_s)]
        kwargs: Dict[str, Any] = {"stdout": log_file, "stderr": log_file,
                                  "stdin": subprocess.DEVNULL, "close_fds": True}
        if os.name == "nt":
            kwargs["creationflags"] = (subprocess.DETACHED_PROCESS
                                       | subprocess.CREATE_NEW_PROCESS_GROUP)
        else:
            kwargs["start_new_session"] = True
        try:
            subprocess.Popen(argv, **kwargs)
        except OSError as exc:
            raise SlotError(f"拉起槽位守护进程失败：{type(exc).__name__}: {exc}") from exc
        finally:
            try:
                log_file.close()
            except OSError:
                pass

    def ensure(self) -> Dict[str, Any]:
        """确保守护进程在跑且 task/identity/engine 一致；返回 ping 结果。

        端口哈希可能碰撞：ping 回来的 task/identity 不匹配时绝不能复用或 shutdown 对方，
        而是让本槽位守护进程绑定临时端口，再从本槽位 lock 文件发现真实端口。
        """
        with self._lock:
            info = self._ping_at(self.port)
            if info and self._matches(info):
                self.port = int(info.get("port") or self.port)
                return info
            if info and self._same_slot(info) and str(info.get("engine") or "") != self.engine:
                # 配置换了引擎：让旧守护进程退出，再按新引擎拉起
                self._log(f"[slot] 引擎从 {info.get('engine')} 切到 {self.engine}，重启守护进程")
                self.shutdown()
                info = {}
            elif info and not self._same_slot(info):
                self._log(f"[slot] 端口 {self.port} 被槽位 {info.get('task')}/{info.get('identity')} 占用，"
                          "改用本槽位锁文件端口")
                info = {}
            lock = slot.lock_alive(self.directory)
            if lock and self._lock_matches(lock):
                lock_port = int(lock.get("port") or 0)
                if lock_port:
                    self.port = lock_port
                    info = self._ping_at(lock_port)
                    if info and self._matches(info):
                        return info
                # 锁说活着但 ping 不通：可能正在启动，等一会儿
                deadline = time.time() + min(5.0, self.start_timeout)
                while time.time() < deadline:
                    time.sleep(0.2)
                    lock = slot.lock_alive(self.directory)
                    if lock and self._lock_matches(lock):
                        lock_port = int(lock.get("port") or 0)
                        if lock_port:
                            self.port = lock_port
                            info = self._ping_at(lock_port)
                            if info and self._matches(info):
                                return info
                slot.clear_lock(self.directory)
            self._spawn()
            deadline = time.time() + self.start_timeout
            last_error = ""
            while time.time() < deadline:
                lock = slot.lock_alive(self.directory)
                if lock and self._lock_matches(lock):
                    lock_port = int(lock.get("port") or 0)
                    if lock_port:
                        self.port = lock_port
                info = self._ping_at(self.port)
                if info:
                    if not self._same_slot(info):
                        last_error = f"端口 {self.port} 上是 {info.get('task')}/{info.get('identity')} 的槽位"
                    elif str(info.get("engine") or "") != self.engine:
                        last_error = f"端口 {self.port} 上是 {info.get('engine')} 的槽位"
                    else:
                        self.port = int(info.get("port") or self.port)
                        return info
                time.sleep(0.25)
            raise SlotError(
                f"槽位 {self.key} 的守护进程没起来（端口 {self.port}，{self.start_timeout:.0f}s）"
                + (f"：{last_error}" if last_error else "")
                + f"；日志见 {slot.log_path(self.directory)}")

    # ---------------------------------------------------------------- 调用

    def call(self, method: str, args: Tuple[Any, ...] = (), kwargs: Optional[Dict[str, Any]] = None,
             timeout: float = 0.0) -> Any:
        payload = {"method": str(method), "args": list(args or ()), "kwargs": dict(kwargs or {})}
        deadline = time.time() + float(timeout or self.call_timeout)
        last_error: Optional[Exception] = None
        for attempt in range(2):
            self.ensure()
            try:
                reply = _request(f"{self._base()}/v1/call", token=self._token_value(),
                                 payload=payload, timeout=max(1.0, deadline - time.time()))
            except (urllib.error.URLError, OSError) as exc:
                last_error = exc
                if attempt == 0:
                    time.sleep(0.3)
                    continue
                raise SlotError(f"槽位 {self.key} 调用 {method} 失败：{exc}") from exc
            if not reply.get("ok"):
                raise RuntimeError(str(reply.get("error") or f"槽位调用 {method} 失败"))
            return reply.get("result")
        raise SlotError(f"槽位 {self.key} 调用 {method} 失败：{last_error}")

    def status(self, spawn: bool = False) -> Dict[str, Any]:
        """读状态。默认不拉起守护进程——browser_status 不该顺手开一个浏览器。"""
        if spawn:
            self.ensure()
        info = self.ping()
        if not info:
            state = slot.read_profile_state(self.profile_dir)
            return {"connected": False, "slot": self.key, "dir": self.directory,
                    "port": self.port, "engine": self.engine, "capabilities": [],
                    "profile_dir": self.profile_dir,
                    "profile_reuse": self.profile_reuse,
                    "profile_reused": slot.profile_has_data(self.profile_dir),
                    "profile_state": state,
                    "login_state": state.get("login_state", ""),
                    "relogin_reason": state.get("relogin_reason", ""),
                    "note": "槽位守护进程未启动（首次调用浏览器工具时懒启动）"}
        try:
            reply = _request(f"{self._base()}/v1/status", token=self._token_value(), timeout=10)
        except (urllib.error.URLError, OSError) as exc:
            raise SlotError(f"槽位 {self.key} 状态读取失败：{exc}") from exc
        return reply.get("status") or {}

    def shutdown(self) -> bool:
        try:
            _request(f"{self._base()}/v1/shutdown", token=self._token_value(),
                     payload={}, timeout=5)
        except (urllib.error.URLError, OSError, ValueError):
            return False
        # 守护进程要关浏览器（Playwright 驱动可能慢），给足 30s 再判失败
        deadline = time.time() + 30
        while time.time() < deadline:
            if not self.ping(timeout=0.3):
                return True
            time.sleep(0.2)
        return False


def client_for(engine: str, cfg: Optional[Dict[str, Any]] = None, log=None,
               task: str = "", identity: str = "") -> SlotClient:
    """按配置建客户端：显式槽位 > 环境变量 > 配置 > 默认。"""
    cfg = cfg or {}
    if not task or not identity:
        env_task, env_identity = slot.slot_key(cfg)
        task = task or env_task
        identity = identity or env_identity
    return SlotClient(
        engine=engine, task=task, identity=identity,
        idle_s=float(cfg.get("slot_idle_s", 900) or 0),
        start_timeout=float(cfg.get("slot_start_s", 25) or 25),
        call_timeout=float(cfg.get("slot_call_timeout_s", 180) or 180),
        log=log,
        profile_reuse=bool(cfg.get("slot_profile_reuse", True)),
        health_url=str(cfg.get("slot_health_url", "") or ""),
        health_timeout_s=float(cfg.get("slot_health_timeout_s", 10) or 10),
    )
