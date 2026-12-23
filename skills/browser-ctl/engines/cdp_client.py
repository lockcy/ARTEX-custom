# -*- coding: utf-8 -*-
"""零依赖 CDP 客户端：手写 WebSocket + CDP，只用标准库。

被两处复用：
- `cmd/cdp_native.py`：独立 CLI，一次跑完「起 Chrome → 过 Turnstile → 输出 token」；
- `engines/cdp.py`：MCP 的 `engine=cdp`，常驻连接、按工具调用分发。

设计取舍：
- 只发 `Runtime.evaluate`，**从不发 `Runtime.enable`**——后者会让页面通过 console 序列化
  侧信道发现 CDP 客户端（Playwright/Puppeteer 默认就开）。
- 不带 `--enable-automation`；窗口正常可见，不屏外/最小化（rAF 不被节流）。
"""
from __future__ import annotations

import base64
import concurrent.futures
import json
import os
import socket
import struct
import subprocess
import threading
import time
from typing import Any, Callable, Dict, List, Optional, Tuple

CHROME_CANDIDATES = (
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    os.path.join(os.environ.get("LOCALAPPDATA", ""), "Google", "Chrome", "Application", "chrome.exe"),
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
)


def find_chrome() -> str:
    env = (os.environ.get("CHROME_PATH") or "").strip()
    if env and os.path.exists(env):
        return env
    for path in CHROME_CANDIDATES:
        if path and os.path.exists(path):
            return path
    raise RuntimeError("找不到 chrome.exe，用 --chrome 或 config.chrome_path 指定")


def frame(payload: bytes, opcode: int = 0x1) -> bytes:
    """客户端帧：FIN + opcode，必带掩码（RFC 6455 要求客户端掩码）。"""
    header = bytearray([0x80 | (opcode & 0x0F)])
    size = len(payload)
    if size < 126:
        header.append(0x80 | size)
    elif size < 65536:
        header.append(0x80 | 126)
        header += struct.pack(">H", size)
    else:
        header.append(0x80 | 127)
        header += struct.pack(">Q", size)
    mask = os.urandom(4)
    header += mask
    return bytes(header) + bytes(b ^ mask[i % 4] for i, b in enumerate(payload))


def unframe(data: bytes) -> Tuple[int, bytes]:
    """把一帧拆回 (opcode, payload)，只用于自检/测试。"""
    b1, b2 = data[0], data[1]
    size = b2 & 0x7F
    offset = 2
    if size == 126:
        size = struct.unpack(">H", data[2:4])[0]
        offset = 4
    elif size == 127:
        size = struct.unpack(">Q", data[2:10])[0]
        offset = 10
    mask = data[offset:offset + 4] if b2 & 0x80 else b""
    offset += 4 if mask else 0
    body = data[offset:offset + size]
    if mask:
        body = bytes(b ^ mask[i % 4] for i, b in enumerate(body))
    return b1 & 0x0F, body


class WS:
    """最小 WebSocket 客户端：只做文本帧 + ping/pong + 分片重组。"""

    def __init__(self, host: str, port: int, path: str, timeout: float = 30.0):
        self.sock = socket.create_connection((host, port), timeout=timeout)
        self.sock.settimeout(timeout)
        key = base64.b64encode(os.urandom(16)).decode()
        request = (
            f"GET {path} HTTP/1.1\r\nHost: {host}:{port}\r\n"
            "Upgrade: websocket\r\nConnection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n"
        )
        self.sock.sendall(request.encode())
        head = b""
        while b"\r\n\r\n" not in head:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise RuntimeError("WebSocket 握手被断开")
            head += chunk
        status = head.split(b"\r\n", 1)[0]
        if b"101" not in status:
            raise RuntimeError(f"WebSocket 握手失败：{status[:80]!r}")

    def _recv_exact(self, n: int) -> bytes:
        buf = b""
        while len(buf) < n:
            chunk = self.sock.recv(n - len(buf))
            if not chunk:
                raise RuntimeError("WebSocket 连接已关闭")
            buf += chunk
        return buf

    def send(self, text: str) -> None:
        self.sock.sendall(frame(text.encode("utf-8")))

    def recv(self) -> str:
        chunks: List[bytes] = []
        while True:
            b1, b2 = self._recv_exact(2)
            opcode = b1 & 0x0F
            masked = bool(b2 & 0x80)
            size = b2 & 0x7F
            if size == 126:
                size = struct.unpack(">H", self._recv_exact(2))[0]
            elif size == 127:
                size = struct.unpack(">Q", self._recv_exact(8))[0]
            mask = self._recv_exact(4) if masked else b""
            data = self._recv_exact(size) if size else b""
            if masked:
                data = bytes(b ^ mask[i % 4] for i, b in enumerate(data))
            if opcode == 0x9:  # ping
                self.sock.sendall(b"\x8a\x80" + os.urandom(4))
                continue
            if opcode == 0xA:  # pong
                continue
            if opcode == 0x8:  # close
                raise RuntimeError("WebSocket 被对端关闭")
            chunks.append(data)
            if b1 & 0x80:  # FIN
                return b"".join(chunks).decode("utf-8", "replace")

    def close(self) -> None:
        try:
            self.sock.close()
        except Exception:  # noqa: BLE001
            pass


class CDP:
    """扁平会话的 CDP 客户端：call 等 id，事件进缓冲。

    两种模式：
    - 默认同步：`call` 自己读 socket，读到别的消息就塞进 `events`（cmd/cdp_native.py 用）；
    - 事件模式：`start_events()` 起一个读线程，`call` 用 future 等结果，事件实时进
      `events` 并分发给 `add_listener` 注册的回调（抓包 / screencast 用）。

    事件模式下回调跑在读线程里，**回调里不能调 `call`**（会等自己），要发命令就丢给
    别的线程——`live_view` 的 ack 线程就是为此存在的。
    """

    def __init__(self, ws: WS):
        self.ws = ws
        self._id = 0
        self.events: List[Dict[str, Any]] = []
        self._pending: Dict[int, concurrent.futures.Future] = {}
        self._lock = threading.Lock()
        self._listeners: List[Callable[[Dict[str, Any]], None]] = []
        self._reader: Optional[threading.Thread] = None
        self._closed = False

    # ---------------------------------------------------------------- 事件模式

    def add_listener(self, fn: Callable[[Dict[str, Any]], None]) -> None:
        self._listeners.append(fn)

    def remove_listener(self, fn: Callable[[Dict[str, Any]], None]) -> None:
        try:
            self._listeners.remove(fn)
        except ValueError:
            pass

    def start_events(self) -> bool:
        """起读线程；已经在跑就返回 False。"""
        with self._lock:
            if self._reader is not None and self._reader.is_alive():
                return False
            self._closed = False
            self._reader = threading.Thread(target=self._read_loop, name="cdp-events",
                                            daemon=True)
            self._reader.start()
            return True

    @property
    def event_mode(self) -> bool:
        return self._reader is not None and self._reader.is_alive()

    def _read_loop(self) -> None:
        while not self._closed:
            try:
                raw = self.ws.recv()
            except Exception:  # noqa: BLE001
                break
            try:
                data = json.loads(raw)
            except ValueError:
                continue
            rid = data.get("id")
            if rid is not None:
                with self._lock:
                    future = self._pending.pop(int(rid), None)
                if future is not None and not future.done():
                    future.set_result(data)
                continue
            self.events.append(data)
            if len(self.events) > 5000:
                del self.events[:1000]
            for fn in list(self._listeners):
                try:
                    fn(data)
                except Exception:  # noqa: BLE001
                    continue

    # ---------------------------------------------------------------- 调用

    def call(self, method: str, params: Optional[Dict[str, Any]] = None,
             session: Optional[str] = None, timeout: float = 30.0) -> Dict[str, Any]:
        if not self.event_mode:
            return self._call_sync(method, params, session, timeout)
        with self._lock:
            self._id += 1
            rid = self._id
            future: concurrent.futures.Future = concurrent.futures.Future()
            self._pending[rid] = future
        msg: Dict[str, Any] = {"id": rid, "method": method, "params": params or {}}
        if session:
            msg["sessionId"] = session
        self.ws.send(json.dumps(msg))
        try:
            data = future.result(timeout)
        except concurrent.futures.TimeoutError:
            with self._lock:
                self._pending.pop(rid, None)
            raise TimeoutError(f"{method} 超时")
        if "error" in data:
            raise RuntimeError(f"{method}: {data['error'].get('message')}")
        return data.get("result") or {}

    def _call_sync(self, method: str, params: Optional[Dict[str, Any]] = None,
                   session: Optional[str] = None, timeout: float = 30.0) -> Dict[str, Any]:
        self._id += 1
        msg: Dict[str, Any] = {"id": self._id, "method": method, "params": params or {}}
        if session:
            msg["sessionId"] = session
        self.ws.send(json.dumps(msg))
        deadline = time.time() + timeout
        while time.time() < deadline:
            data = json.loads(self.ws.recv())
            if data.get("id") == self._id:
                if "error" in data:
                    raise RuntimeError(f"{method}: {data['error'].get('message')}")
                return data.get("result") or {}
            self.events.append(data)
        raise TimeoutError(f"{method} 超时")

    def eval(self, expression: str, session: str, timeout: float = 20.0) -> Any:
        result = self.call("Runtime.evaluate",
                           {"expression": expression, "returnByValue": True, "awaitPromise": True},
                           session=session, timeout=timeout)
        return (result.get("result") or {}).get("value")

    def close(self) -> None:
        self._closed = True
        try:
            self.ws.close()
        except Exception:  # noqa: BLE001
            pass


def debug_ws(addr: str, timeout: float = 2.0) -> Tuple[str, int, str]:
    """从外部 Chrome 的 /json/version 取 WebSocket 地址，拆成 (host, port, path)。"""
    import urllib.request
    from urllib.parse import urlsplit

    target = str(addr or "127.0.0.1:9222").strip()
    with urllib.request.urlopen(f"http://{target}/json/version", timeout=timeout) as resp:  # noqa: S310
        info = json.loads(resp.read().decode("utf-8", "replace") or "{}")
    ws_url = str(info.get("webSocketDebuggerUrl") or "").strip()
    if not ws_url:
        raise RuntimeError(f"{target} 没有 webSocketDebuggerUrl")
    parts = urlsplit(ws_url)
    host = parts.hostname or "127.0.0.1"
    port = int(parts.port or (443 if parts.scheme == "wss" else 80))
    path = parts.path or "/"
    if parts.query:
        path += "?" + parts.query
    return host, port, path


def launch_chrome(chrome: str, profile: str, proxy: str = "", headless: bool = False,
                  width: int = 900, height: int = 700,
                  ignore_certificate_errors: bool = True,
                  keep_awake: bool = True) -> Tuple[subprocess.Popen, int, str]:
    os.makedirs(profile, exist_ok=True)
    args = [
        chrome,
        f"--user-data-dir={profile}",
        "--remote-debugging-port=0",
        "--remote-debugging-address=127.0.0.1",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-blink-features=AutomationControlled",
        f"--window-size={width},{height}",
        "about:blank",
    ]
    if headless:
        args.insert(1, "--headless=new")
    if proxy:
        args.insert(1, f"--proxy-server={proxy}")
    if ignore_certificate_errors:
        args.insert(1, "--ignore-certificate-errors")
    if keep_awake:
        args.insert(1, "--disable-backgrounding-occluded-windows")
        args.insert(1, "--disable-renderer-backgrounding")
        args.insert(1, "--disable-background-timer-throttling")
    proc = subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    port_file = os.path.join(profile, "DevToolsActivePort")
    deadline = time.time() + 30
    while time.time() < deadline:
        if os.path.exists(port_file):
            try:
                lines = open(port_file, encoding="utf-8").read().splitlines()
                if len(lines) >= 2:
                    return proc, int(lines[0]), lines[1].strip()
            except Exception:  # noqa: BLE001
                pass
        if proc.poll() is not None:
            raise RuntimeError("Chrome 启动即退出（profile 可能被占用）")
        time.sleep(0.2)
    raise RuntimeError("等不到 DevToolsActivePort")


def attach(cdp: CDP, url: str = "about:blank") -> str:
    target = cdp.call("Target.createTarget", {"url": url})
    session = cdp.call("Target.attachToTarget",
                       {"targetId": target["targetId"], "flatten": True})["sessionId"]
    cdp.call("Page.enable", session=session)
    return session


def wait_ready(cdp: CDP, session: str, timeout: float = 30.0) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            if cdp.eval("document.readyState", session) == "complete":
                return
        except Exception:  # noqa: BLE001
            pass
        time.sleep(0.3)


def navigate(cdp: CDP, session: str, url: str, timeout: float = 45.0) -> None:
    cdp.call("Page.navigate", {"url": url}, session=session, timeout=timeout)
    wait_ready(cdp, session, timeout=timeout)


def click(cdp: CDP, session: str, x: float, y: float) -> None:
    for step in range(6):  # 先移过去，别瞬移
        cdp.call("Input.dispatchMouseEvent",
                 {"type": "mouseMoved", "x": x - 40 + step * 8, "y": y - 6 + step, "button": "none"},
                 session=session)
        time.sleep(0.02)
    cdp.call("Input.dispatchMouseEvent",
             {"type": "mousePressed", "x": x, "y": y, "button": "left", "buttons": 1, "clickCount": 1},
             session=session)
    time.sleep(0.05)
    cdp.call("Input.dispatchMouseEvent",
             {"type": "mouseReleased", "x": x, "y": y, "button": "left", "buttons": 0, "clickCount": 1},
             session=session)


WIDGET_RECT_JS = """
(() => {
  const host = document.querySelector('.cf-turnstile') || document.querySelector('[data-sitekey]');
  if (!host) return null;
  const sr = host.shadowRoot;
  const iframe = sr && sr.querySelector('iframe');
  const box = (iframe || host).getBoundingClientRect();
  return {x: box.left + 30, y: box.top + box.height / 2, w: box.width, h: box.height};
})()
"""

TOKEN_JS = """
(() => {
  const input = document.querySelector('input[name="cf-turnstile-response"]');
  if (input && input.value) return input.value;
  try { if (window.turnstile && turnstile.getResponse) return turnstile.getResponse() || ''; } catch (e) {}
  return '';
})()
"""

INJECT_JS = """
(() => {
  if (window.__artexInjected) return 'already';
  window.__artexInjected = true;
  const d = document.createElement('div');
  d.className = 'cf-turnstile';
  d.setAttribute('data-sitekey', '%s');
  d.style.cssText = 'position:fixed;top:20px;left:20px;z-index:2147483647;background:#fff;padding:10px;width:300px;height:70px';
  document.body.appendChild(d);
  const render = () => window.turnstile && turnstile.render(d, {sitekey: '%s'});
  if (window.turnstile) { render(); return 'rendered'; }
  const s = document.createElement('script');
  s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js';
  s.onload = () => setTimeout(render, 800);
  document.head.appendChild(s);
  return 'loading';
})()
"""


def pass_turnstile(cdp: CDP, session: str, site_key: str = "", timeout: float = 90.0,
                   settle: float = 3.0) -> Dict[str, Any]:
    started = time.time()
    if site_key:
        cdp.eval(INJECT_JS % (site_key, site_key), session)
    time.sleep(settle)
    clicks = 0
    last = ""
    while time.time() - started < timeout:
        token = cdp.eval(TOKEN_JS, session) or ""
        if isinstance(token, str) and len(token) > 20:
            return {"ok": True, "token": token, "clicks": clicks,
                    "elapsed_s": round(time.time() - started, 1)}
        rect = cdp.eval(WIDGET_RECT_JS, session)
        if rect and clicks < 6:
            click(cdp, session, float(rect["x"]), float(rect["y"]))
            clicks += 1
            time.sleep(1.2)
            continue
        last = "no-widget" if not rect else "no-token"
        time.sleep(0.8)
    return {"ok": False, "token": "", "clicks": clicks,
            "elapsed_s": round(time.time() - started, 1), "reason": last or "timeout"}
