# -*- coding: utf-8 -*-
"""槽位守护进程：一个槽位一个浏览器进程，多个 mcp_server 经本地 HTTP 共用它。

为什么不是「每个 mcp_server 自己起浏览器」：patchright 的 `launch_persistent_context`
对同一个 profile 目录是独占的，第二个进程会直接起不来；而「同槽位共享登录态」又要求
它们看的是同一个浏览器。所以把浏览器放进守护进程，mcp_server 只做 RPC 客户端。

传输：127.0.0.1 + JSON over HTTP（不用 WebSocket，不需要帧编解码）。
鉴权：`profiles/<task>/<identity>/rpc.token`，请求头 `X-Artex-Slot-Token`。
profile：默认 `profiles/_shared/<identity>/chrome-profile/`（同 identity 跨任务复用；`--no-profile-reuse` 退回任务隔离），
         启动时可按 `--health-url` 做一次只读登录态健康检查并回填 `profile_state.json`。
生命周期：懒启动（客户端第一次调用时拉起）、空闲 TTL 回收、锁文件带 PID + 心跳。

用法（一般由 slot_client 拉起，不手工执行）：
    python slot_daemon.py --slot 42/A --engine patchright
"""
from __future__ import annotations

import argparse
import hmac
import inspect
import json
import os
import queue
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Dict, Optional
from urllib.parse import urlsplit

APP_DIR = os.path.dirname(os.path.abspath(__file__))
if APP_DIR not in sys.path:
    sys.path.insert(0, APP_DIR)

import slot  # noqa: E402

APP_NAME = "artex-slot-daemon"
PROTOCOL_VERSION = 1
MAX_BODY = 8 * 1024 * 1024


class Daemon:
    def __init__(self, task: str, identity: str, engine_name: str,
                 idle_s: float = 900.0, port: Optional[int] = None,
                 profile_reuse: bool = True, health_url: str = "",
                 health_timeout_s: float = 10.0) -> None:
        self.task = slot.safe(task, slot.DEFAULT_TASK)
        self.identity = slot.safe(identity, slot.DEFAULT_IDENTITY)
        self.engine_name = engine_name
        self.directory = slot.slot_dir(self.task, self.identity)
        self.profile_reuse = bool(profile_reuse)
        self.profile_dir = slot.profile_dir_for(self.task, self.identity, reuse=self.profile_reuse)
        self.profile_reused = slot.profile_has_data(self.profile_dir)
        self.health_url = str(health_url or "").strip()
        self.health_timeout_s = float(health_timeout_s or 10.0)
        self.profile_state: Dict[str, Any] = slot.read_profile_state(self.profile_dir) or {
            "profile_reused": self.profile_reused,
            "profile_reuse": self.profile_reuse,
            "login_state": "reused" if self.profile_reused else "new",
            "relogin_reason": "",
            "health_url": self.health_url,
        }
        self.token = slot.ensure_token(self.directory)
        self.port = int(port) if port is not None else slot.port_for(task, identity)
        self.idle_s = float(idle_s or 0)
        self.started_at = time.time()
        self.last_call = time.time()
        self.calls = 0
        self.errors = 0
        self.inflight = 0
        self._lock = threading.RLock()
        self._stop = threading.Event()
        self._server: Optional[ThreadingHTTPServer] = None
        self.engine = None
        # 引擎 close 可能卡在 Playwright 驱动上；超时就放弃等待，别把槽位锁死
        self.close_timeout = 20.0
        # Playwright sync API 绑定创建它的线程：所有引擎调用都放到同一个工作线程
        self._engine_queue: "queue.Queue" = queue.Queue()
        self._engine_thread = threading.Thread(target=self._engine_loop,
                                               name="slot-engine", daemon=True)
        self._engine_thread.start()

    def _engine_loop(self) -> None:
        while True:
            item = self._engine_queue.get()
            if item is None:
                return
            fn, args, kwargs, done = item
            try:
                done["result"] = fn(*args, **kwargs)
            except BaseException as exc:  # noqa: BLE001
                done["error"] = exc
            finally:
                done["event"].set()

    def _run_on_engine_timeout(self, fn, args: tuple, kwargs: Dict[str, Any],
                               timeout: Optional[float]) -> Any:
        done = {"event": threading.Event(), "result": None, "error": None}
        self._engine_queue.put((fn, args, kwargs, done))
        if not done["event"].wait(timeout):
            raise TimeoutError(f"引擎调用超时（{timeout}s）")
        if done["error"] is not None:
            raise done["error"]
        return done["result"]

    def _run_on_engine(self, fn, *args, **kwargs) -> Any:
        return self._run_on_engine_timeout(fn, args, kwargs, None)

    # ---------------------------------------------------------------- 引擎

    def load_engine(self) -> Any:
        import browser_session as bs
        import engines
        from config import load_config

        resolved = engines.resolve(self.engine_name)
        if resolved == "protocol":
            raise SystemExit("槽位守护进程只托管浏览器引擎；protocol 在 mcp_server 进程内直接跑")
        cfg = load_config()
        cfg["engine"] = resolved
        bs.configure(cfg)
        engines.set_profile_override(self.profile_dir)
        self.engine = engines.get_engine(resolved)
        self.engine_name = resolved
        self._check_login_state()
        return self.engine

    def _set_profile_state(self, login_state: str, reason: str = "", **extra: Any) -> Dict[str, Any]:
        state: Dict[str, Any] = {
            "profile_reused": self.profile_reused,
            "profile_reuse": self.profile_reuse,
            "login_state": login_state,
            "relogin_reason": reason,
            "health_url": self.health_url,
            "checked_at": round(time.time(), 3),
        }
        state.update(extra)
        self.profile_state = state
        try:
            slot.write_profile_state(self.profile_dir, state)
        except OSError:
            pass
        return state

    def _check_login_state(self, url: str = "") -> Dict[str, Any]:
        """启动时做一次只读登录态健康检查；失效才标记重新登录并回填原因。"""
        health_url = str(url or self.health_url).strip()
        if not self.profile_reused:
            return self._set_profile_state("new", "首次使用该 identity 的 profile",
                                           health_url=health_url)
        if not health_url:
            return self._set_profile_state("reused", "", health_url=health_url)
        timeout = self.health_timeout_s if self.health_timeout_s > 0 else None
        try:
            result = self._run_on_engine_timeout(
                self.engine.navigate, (health_url,), {"snapshot": False}, timeout)
        except TimeoutError as exc:
            return self._set_profile_state(
                "relogin", f"健康检查超时: {exc}", health_url=health_url)
        except Exception as exc:  # noqa: BLE001
            return self._set_profile_state(
                "relogin", f"健康检查失败: {type(exc).__name__}: {exc}", health_url=health_url)
        result = result if isinstance(result, dict) else {}
        final_url = str(result.get("url") or "")
        title = str(result.get("title") or "")
        challenge = result.get("challenge") or {}
        try:
            parts = urlsplit(final_url)
            path = (parts.path or "").lower().rstrip("/") or "/"
            host = (parts.hostname or "").lower()
        except ValueError:
            path, host = "", ""
        path_markers = ("/login", "/signin", "/sign-in", "/auth", "/oauth")
        path_hit = any(path == marker or path.startswith(marker + "/") for marker in path_markers)
        host_hit = host.startswith(("login.", "signin."))
        if (challenge.get("detected") or path_hit or host_hit
                or "login" in title.lower() or "sign in" in title.lower()):
            return self._set_profile_state(
                "relogin", f"健康检查命中登录页/挑战: url={final_url} title={title}",
                health_url=health_url)
        return self._set_profile_state("reused", "", health_url=health_url)

    def check_login(self, url: str = "") -> Dict[str, Any]:
        return self._check_login_state(url)

    def capabilities(self) -> list:
        caps = getattr(self.engine, "CAPABILITIES", frozenset())
        return sorted(caps)

    def dispatch(self, method: str, args: list, kwargs: Dict[str, Any]) -> Any:
        name = str(method or "").strip()
        if not name or name.startswith("_"):
            raise ValueError(f"非法方法名：{method!r}")
        if name == "check_login":
            with self._lock:
                self.inflight += 1
                try:
                    return self.check_login(*list(args or []), **dict(kwargs or {}))
                finally:
                    self.inflight -= 1
                    self.calls += 1
                    self.last_call = time.time()
        try:
            inspect.getattr_static(self.engine, name)
        except AttributeError as exc:
            raise ValueError(f"引擎 {self.engine_name} 没有方法 {name}") from exc
        fn = getattr(self.engine, name, None)
        if fn is None or not callable(fn):
            raise ValueError(f"引擎 {self.engine_name} 没有方法 {name}")
        with self._lock:  # 浏览器是有状态的，同一槽位内串行执行
            self.inflight += 1
            try:
                return self._run_on_engine(fn, *list(args or []), **dict(kwargs or {}))
            finally:
                self.inflight -= 1
                self.calls += 1
                self.last_call = time.time()

    # ---------------------------------------------------------------- 生命周期

    def heartbeat(self) -> None:
        while not self._stop.is_set():
            try:
                slot.write_lock(self.directory, {
                    "app": APP_NAME, "protocolVersion": PROTOCOL_VERSION,
                    "task": self.task, "identity": self.identity,
                    "pid": os.getpid(), "port": self.port, "engine": self.engine_name,
                    "profile_dir": self.profile_dir,
                    "profile_reuse": self.profile_reuse,
                    "profile_reused": self.profile_reused,
                    "login_state": self.profile_state.get("login_state", ""),
                    "started_at": self.started_at, "calls": self.calls,
                })
            except OSError:
                pass
            self._stop.wait(5.0)

    def reaper(self) -> None:
        if self.idle_s <= 0:
            return
        while not self._stop.is_set():
            self._stop.wait(15.0)
            if self._stop.is_set():
                return
            if self.inflight:
                continue
            if time.time() - self.last_call >= self.idle_s:
                self.shutdown("idle")
                return

    def _close_engine(self) -> None:
        try:
            if self.engine is not None:
                self._run_on_engine(self.engine.close)
        except Exception:  # noqa: BLE001
            pass

    def shutdown(self, reason: str = "request") -> None:
        """关引擎最多等 close_timeout：卡在 Playwright 驱动上也要放锁退出，不把槽位锁死。"""
        if self._stop.is_set():
            return
        self._stop.set()
        closer = threading.Thread(target=self._close_engine, name="slot-close", daemon=True)
        closer.start()
        closer.join(self.close_timeout)
        slot.clear_lock(self.directory, os.getpid())
        server = self._server
        if server is not None:
            threading.Thread(target=server.shutdown, daemon=True).start()

    def _engine_status(self) -> Dict[str, Any]:
        if self.engine is None:
            return {}
        try:
            return self._run_on_engine(self.engine.status, probe=True)
        except TypeError:
            return self._run_on_engine(self.engine.status)

    def status(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {
            "app": APP_NAME, "protocolVersion": PROTOCOL_VERSION,
            "task": self.task, "identity": self.identity, "dir": self.directory,
            "profile_dir": self.profile_dir,
            "profile_reuse": self.profile_reuse,
            "profile_reused": self.profile_reused,
            "profile_state": self.profile_state,
            "login_state": self.profile_state.get("login_state", ""),
            "relogin_reason": self.profile_state.get("relogin_reason", ""),
            "profile": {
                "dir": self.profile_dir,
                "reuse": self.profile_reuse,
                "reused": self.profile_reused,
                "state": self.profile_state,
                "login_state": self.profile_state.get("login_state", ""),
                "relogin_reason": self.profile_state.get("relogin_reason", ""),
                "health_url": self.health_url,
                "checked_at": self.profile_state.get("checked_at"),
            },
            "pid": os.getpid(), "port": self.port, "engine": self.engine_name,
            "capabilities": self.capabilities(),
            "started_at": self.started_at, "calls": self.calls, "errors": self.errors,
            "idle_s": self.idle_s, "idle_for": round(time.time() - self.last_call, 1),
        }
        try:
            out["engine_state"] = self._engine_status()
        except Exception as exc:  # noqa: BLE001
            out["engine_state"] = {"error": f"{type(exc).__name__}: {exc}"}
        return out


def _make_handler(daemon: Daemon):
    class Handler(BaseHTTPRequestHandler):
        server_version = "artex-slot/1"

        def log_message(self, *args) -> None:  # 静音：日志走 daemon.log
            return

        # ---- 工具 ----
        def _json(self, payload: Dict[str, Any], status: str = "200 OK") -> None:
            body = json.dumps(payload, ensure_ascii=False, default=str).encode("utf-8")
            self.send_response(int(status.split()[0]))
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Connection", "close")
            self.end_headers()
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass

        def _authorized(self) -> bool:
            token = self.headers.get("X-Artex-Slot-Token", "")
            return bool(daemon.token) and hmac.compare_digest(token, daemon.token)

        def _body(self) -> Optional[Dict[str, Any]]:
            try:
                length = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                return None
            if length <= 0 or length > MAX_BODY:
                return {}
            try:
                raw = self.rfile.read(length)
                payload = json.loads(raw.decode("utf-8") or "{}")
            except (OSError, ValueError):
                return None
            return payload if isinstance(payload, dict) else None

        # ---- 路由 ----
        def do_GET(self) -> None:  # noqa: N802
            path = self.path.split("?")[0].rstrip("/")
            if path.endswith("/v1/ping"):
                self._json({"app": APP_NAME, "protocolVersion": PROTOCOL_VERSION,
                            "task": daemon.task, "identity": daemon.identity,
                            "pid": os.getpid(), "port": daemon.port,
                            "engine": daemon.engine_name,
                            "capabilities": daemon.capabilities()})
                return
            if not self._authorized():
                self._json({"ok": False, "error": "unauthorized"}, "403 Forbidden")
                return
            if path.endswith("/v1/status"):
                self._json({"ok": True, "status": daemon.status()})
                return
            self._json({"ok": False, "error": "not found"}, "404 Not Found")

        def do_POST(self) -> None:  # noqa: N802
            path = self.path.split("?")[0].rstrip("/")
            if not self._authorized():
                self._json({"ok": False, "error": "unauthorized"}, "403 Forbidden")
                return
            payload = self._body()
            if payload is None:
                self._json({"ok": False, "error": "bad request body"}, "400 Bad Request")
                return
            if path.endswith("/v1/shutdown"):
                self._json({"ok": True, "stopping": True})
                daemon.shutdown("rpc")
                return
            if not path.endswith("/v1/call"):
                self._json({"ok": False, "error": "not found"}, "404 Not Found")
                return
            method = str(payload.get("method") or "")
            args = payload.get("args") or []
            kwargs = payload.get("kwargs") or {}
            if not isinstance(args, list) or not isinstance(kwargs, dict):
                self._json({"ok": False, "error": "args 必须是数组、kwargs 必须是对象"},
                           "400 Bad Request")
                return
            try:
                result = daemon.dispatch(method, args, kwargs)
                self._json({"ok": True, "result": result})
            except Exception as exc:  # noqa: BLE001
                with daemon._lock:
                    daemon.errors += 1
                self._json({"ok": False, "error": f"{type(exc).__name__}: {exc}"})

    return Handler


class _SlotHTTPServer(ThreadingHTTPServer):
    # Windows 上 SO_REUSEADDR 允许抢占已占用端口；关掉它，让 bind 在冲突时明确失败。
    allow_reuse_address = os.name != "nt"


def _port_in_use(port: int) -> bool:
    """端口是否已被占用：用独占 bind 探测，避免 connect 探测受 backlog 影响。"""
    if not port:
        return False
    import socket

    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        if os.name == "nt" and hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        sock.bind(("127.0.0.1", int(port)))
        return False
    except OSError:
        return True
    finally:
        try:
            sock.close()
        except OSError:
            pass


def main(argv: Optional[list] = None) -> int:
    ap = argparse.ArgumentParser(description="ARTEX 槽位守护进程（一槽位一浏览器）")
    ap.add_argument("--slot", required=True, help="<task>/<identity>，例如 42/A")
    ap.add_argument("--engine", default="patchright")
    ap.add_argument("--idle-s", type=float, default=900.0)
    ap.add_argument("--port", type=int, default=None,
                    help="固定端口；缺省按槽位哈希，0=临时端口")
    ap.add_argument("--profile-reuse", dest="profile_reuse", action="store_true", default=True,
                    help="同 identity 的 profile 跨任务复用（默认开启）")
    ap.add_argument("--no-profile-reuse", dest="profile_reuse", action="store_false",
                    help="退回按任务隔离的 profile")
    ap.add_argument("--health-url", default="", help="启动时只读登录态健康检查 URL（留空跳过）")
    ap.add_argument("--health-timeout-s", type=float, default=10.0)
    args = ap.parse_args(argv)

    task, _, identity = str(args.slot).partition("/")
    task = task or slot.DEFAULT_TASK
    identity = identity or slot.DEFAULT_IDENTITY

    daemon = Daemon(task, identity, args.engine, idle_s=args.idle_s, port=args.port,
                    profile_reuse=args.profile_reuse, health_url=args.health_url,
                    health_timeout_s=args.health_timeout_s)
    daemon.load_engine()

    bind_port = daemon.port
    if bind_port and _port_in_use(bind_port):
        print(f"[slot] 端口 {bind_port} 已被占用，改用临时端口",
              file=sys.stderr, flush=True)
        bind_port = 0
    try:
        server = _SlotHTTPServer(("127.0.0.1", bind_port), _make_handler(daemon))
    except OSError as exc:
        if bind_port == 0:
            print(json.dumps({"ok": False, "error": f"端口绑定失败：{exc}"},
                             ensure_ascii=False), flush=True)
            return 2
        print(f"[slot] 端口 {bind_port} 被占用，改用临时端口：{exc}",
              file=sys.stderr, flush=True)
        try:
            server = _SlotHTTPServer(("127.0.0.1", 0), _make_handler(daemon))
        except OSError as exc2:
            print(json.dumps({"ok": False, "error": f"端口绑定失败：{exc2}"},
                             ensure_ascii=False), flush=True)
            return 2
    daemon._server = server
    daemon.port = int(server.server_address[1])
    slot.write_lock(daemon.directory, {
        "app": APP_NAME, "protocolVersion": PROTOCOL_VERSION,
        "task": daemon.task, "identity": daemon.identity, "pid": os.getpid(),
        "port": daemon.port, "engine": daemon.engine_name,
        "profile_dir": daemon.profile_dir,
        "profile_reuse": daemon.profile_reuse,
        "profile_reused": daemon.profile_reused,
        "login_state": daemon.profile_state.get("login_state", ""),
        "started_at": daemon.started_at, "calls": 0,
    })
    print(json.dumps({"ok": True, "port": daemon.port, "pid": os.getpid(),
                      "engine": daemon.engine_name,
                      "slot": f"{daemon.task}/{daemon.identity}",
                      "profile_dir": daemon.profile_dir,
                      "profile_reuse": daemon.profile_reuse,
                      "profile_reused": daemon.profile_reused,
                      "login_state": daemon.profile_state.get("login_state", ""),
                      "relogin_reason": daemon.profile_state.get("relogin_reason", "")},
                     ensure_ascii=False), flush=True)

    threading.Thread(target=daemon.heartbeat, name="slot-heartbeat", daemon=True).start()
    threading.Thread(target=daemon.reaper, name="slot-reaper", daemon=True).start()
    try:
        server.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        pass
    finally:
        daemon.shutdown("exit")
        try:
            server.server_close()
        except Exception:  # noqa: BLE001
            pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
