# -*- coding: utf-8 -*-
"""实时画面：把 CDP screencast 帧转成 MJPEG，控制台用 <img> 就能看。

两条纪律（上一版踩过的坑，写死在这里）：

1. **ack 绝不在事件回调线程里同步发**。CDP 的 screencast 帧回调跑在读线程里，
   在回调里调 `call` 会等自己（死锁到超时），Chrome 收不到 ack 就停发帧。
   这里把 ack 丢进队列，由独立线程发——回调只做入队。
2. **观察面与控制面分离**：帧走本地 HTTP，控制走 MCP 工具，浏览器上始终只有一个
   CDP 客户端。
"""
from __future__ import annotations

import base64
import hmac
import json
import queue
import secrets
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit
from typing import Any, Callable, Dict, Optional


class LiveView:
    """一个进程一个实例；同一时刻只直播一个标签页。"""

    def __init__(self, log: Optional[Callable[[str], None]] = None) -> None:
        self.tab_id = ""
        self.frame = b""
        self.seq = 0
        self.frames = 0
        self.started = 0.0
        self.url = ""
        self._lock = threading.Lock()
        self._server: Optional[ThreadingHTTPServer] = None
        self._thread: Optional[threading.Thread] = None
        self._stop = threading.Event()
        self._ack_queue: "queue.Queue[int]" = queue.Queue(maxsize=64)
        self._ack_thread: Optional[threading.Thread] = None
        self._ack: Optional[Callable[[Any], None]] = None
        self._stop_screencast: Optional[Callable[[], None]] = None
        self._log = log or (lambda message: None)
        self.token = ""

    # ---------------------------------------------------------------- 生命周期

    def start(self, tab_id: str, start: Callable[[], None], stop: Callable[[], None],
              ack: Callable[[Any], None], quality: int = 60, max_width: int = 1280,
              port: int = 0, url: str = "") -> Dict[str, Any]:
        self.stop()
        self.tab_id = str(tab_id)
        self.url = str(url or "")
        self.frame = b""
        self.seq = 0
        self.frames = 0
        self._stop.clear()
        self._ack = ack
        self._stop_screencast = stop
        self._start_ack_thread()
        start()
        self.token = secrets.token_urlsafe(24)
        self._serve(int(port or 0))
        self.started = time.time()
        bound = self._server.server_address[1] if self._server is not None else 0
        q = f"?token={self.token}"
        return {"stream": f"http://127.0.0.1:{bound}/live.mjpg{q}",
                "frame": f"http://127.0.0.1:{bound}/frame.jpg{q}",
                "state": f"http://127.0.0.1:{bound}/state{q}",
                "tab_id": self.tab_id, "url": self.url,
                "quality": int(quality), "max_width": int(max_width)}

    def stop(self) -> Dict[str, Any]:
        self._stop.set()
        stop_screencast = self._stop_screencast
        self._stop_screencast = None
        if stop_screencast is not None:
            try:
                stop_screencast()
            except Exception:  # noqa: BLE001
                pass
        self._ack = None
        if self._server is not None:
            try:
                self._server.shutdown()
            except Exception:  # noqa: BLE001
                pass
            try:
                self._server.server_close()
            except Exception:  # noqa: BLE001
                pass
            self._server = None
        return {"stopped": True, "frames": self.frames}

    def status(self) -> Dict[str, Any]:
        return {"running": self._server is not None, "tab_id": self.tab_id,
                "url": self.url, "frames": self.frames, "bytes": len(self.frame),
                "seq": self.seq, "started_at": self.started}

    # ---------------------------------------------------------------- 帧与 ack

    def on_frame(self, tab_id: Any, data_b64: Any, session_id: Any = None) -> None:
        """事件回调：只解码 + 入队，绝不做阻塞调用。"""
        if str(tab_id) != self.tab_id:
            return
        try:
            data = base64.b64decode(data_b64 or "")
        except Exception:  # noqa: BLE001
            return
        with self._lock:
            self.frame = data
            self.frames += 1
            self.seq += 1
        if session_id is not None and self._ack is not None:
            try:
                self._ack_queue.put_nowait(session_id)
            except queue.Full:
                # 丢一帧 ack 好过阻塞渲染线程；Chrome 会重发
                pass

    def _start_ack_thread(self) -> None:
        if self._ack_thread is not None and self._ack_thread.is_alive():
            return
        self._ack_thread = threading.Thread(target=self._ack_loop, name="live-view-ack",
                                            daemon=True)
        self._ack_thread.start()

    def _ack_loop(self) -> None:
        while not self._stop.is_set():
            try:
                session_id = self._ack_queue.get(timeout=0.2)
            except queue.Empty:
                continue
            ack = self._ack
            if ack is None:
                continue
            try:
                ack(session_id)
            except Exception as exc:  # noqa: BLE001
                self._log(f"[live] ack 失败（继续）：{type(exc).__name__}: {exc}")

    # ---------------------------------------------------------------- HTTP

    def _serve(self, port: int) -> None:
        view = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args) -> None:  # 静音
                return

            def do_GET(self) -> None:  # noqa: N802
                # 本机任何进程都能连 127.0.0.1，画面里可能有登录态页面：要求随机 token。
                given = (parse_qs(urlsplit(self.path).query).get("token") or [""])[0]
                if not view.token or not hmac.compare_digest(given, view.token):
                    self.send_error(403, "token required")
                    return
                if self.path.startswith("/state"):
                    body = json.dumps(view.status(), ensure_ascii=False).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json; charset=utf-8")
                    self.send_header("Content-Length", str(len(body)))
                    self.send_header("Cache-Control", "no-store")
                    self.end_headers()
                    self.wfile.write(body)
                    return
                if self.path.startswith("/frame.jpg"):
                    with view._lock:
                        data = view.frame
                    if not data:
                        self.send_error(503, "no frame yet")
                        return
                    self.send_response(200)
                    self.send_header("Content-Type", "image/jpeg")
                    self.send_header("Content-Length", str(len(data)))
                    self.send_header("Cache-Control", "no-store")
                    self.end_headers()
                    self.wfile.write(data)
                    return
                self.send_response(200)
                self.send_header("Content-Type", "multipart/x-mixed-replace; boundary=frame")
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                last = -1
                try:
                    while not view._stop.is_set():
                        with view._lock:
                            seq, data = view.seq, view.frame
                        if data and seq != last:
                            last = seq
                            head = ("--frame\r\nContent-Type: image/jpeg\r\nContent-Length: "
                                    + str(len(data)) + "\r\n\r\n").encode("ascii")
                            self.wfile.write(head + data + b"\r\n")
                            self.wfile.flush()
                        time.sleep(0.05)
                except (BrokenPipeError, ConnectionResetError):
                    return

        self._server = ThreadingHTTPServer(("127.0.0.1", int(port or 0)), Handler)
        self._thread = threading.Thread(target=self._server.serve_forever,
                                        name="live-view-http", daemon=True)
        self._thread.start()
