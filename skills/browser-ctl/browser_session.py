# -*- coding: utf-8 -*-
"""浏览器会话管理（线程本地 browser / page），复刻 grokRegister-cpa 的 browser_session.py 手法。

要点（均来自本机 DrissionPage 4.1.1.4 实测）：
- 驱动**本机已装 Chrome**，不需要下载任何浏览器内核；
- 并发隔离用 set_local_port(空闲端口) + set_user_data_path(独立目录)，
  **不要**同时用 auto_port()：set_user_data_path 会破坏 auto_port 的 address 解析；
- 有界面内核过 Cloudflare 更稳，所以默认 headless=false + 屏外窗口 + IDLE 优先级；
- 启动失败连续 N 次即熔断，避免 agent 反复重试把机器塞满 chrome 进程。
"""
from __future__ import annotations

import atexit
import gc
import os
import socket
import tempfile
import threading
import time
import uuid
from typing import Callable, Dict, List, Optional, Tuple

import platform_compat as pc

try:
    import psutil
except ImportError:  # 只装 patchright 的机器没有 psutil 也能启动 MCP
    psutil = None


def _drission():
    from DrissionPage import Chromium, ChromiumOptions

    return Chromium, ChromiumOptions

if os.name == "nt":
    import ctypes
    from ctypes import wintypes

    _user32 = ctypes.windll.user32
    _enum_cb = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    _user32.EnumWindows.argtypes = [_enum_cb, wintypes.LPARAM]
    _user32.EnumWindows.restype = wintypes.BOOL
    _user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
    _user32.GetWindowThreadProcessId.restype = wintypes.DWORD
    _user32.SetWindowPos.argtypes = [wintypes.HWND, wintypes.HWND, ctypes.c_int, ctypes.c_int,
                                     ctypes.c_int, ctypes.c_int, wintypes.UINT]
    _user32.SetWindowPos.restype = wintypes.BOOL
    _user32.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
    _user32.ShowWindow.restype = wintypes.BOOL
    _user32.IsWindow.argtypes = [wintypes.HWND]
    _user32.IsWindow.restype = wintypes.BOOL
    _user32.GetForegroundWindow.argtypes = []
    _user32.GetForegroundWindow.restype = wintypes.HWND
    _user32.SetForegroundWindow.argtypes = [wintypes.HWND]
    _user32.SetForegroundWindow.restype = wintypes.BOOL

_tls = threading.local()
_cfg: Dict = {}

# 模块级登记表：线程本地变量只有创建它的线程看得见，回收线程与退出钩子看不到，
# 所以这里再存一份。任何“这个浏览器还活着吗 / 它多久没动过”的判断都读这张表。
_SESSION: Dict = {
    "browser": None,
    "page": None,
    "attached": False,
    "last_active": time.time(),
    "guard_stop": None,
}
_reaper_lock = threading.Lock()
_reaper_started = False

# 空闲回收的检查间隔（秒）：粒度不需要很细，但也不能太粗，否则“空闲”会拖很久才收
REAPER_TICK_S = 10.0


def touch() -> None:
    """每次工具调用都记一次活跃时间；空闲回收以它为准。"""
    _SESSION["last_active"] = time.time()


def idle_for() -> float:
    return max(0.0, time.time() - float(_SESSION.get("last_active") or 0))


def idle_close_s() -> int:
    try:
        return int(cfg().get("idle_close_s", 600) or 0)
    except (TypeError, ValueError):
        return 600


def _ensure_reaper() -> None:
    """起一个后台线程：浏览器空闲超过 idle_close_s 就回收。

    自己启动的浏览器连进程一起收；attach 的外部 Chrome 只断开连接，绝不杀进程。
    """
    global _reaper_started
    with _reaper_lock:
        if _reaper_started:
            return
        _reaper_started = True

    def _loop():
        while True:
            time.sleep(REAPER_TICK_S)
            try:
                limit = idle_close_s()
                if limit <= 0 or active_browser() is None:
                    continue
                if idle_for() >= limit:
                    log(f"[*] 浏览器空闲 {int(idle_for())}s ≥ idle_close_s={limit}，回收（attach 只断开连接）")
                    stop_browser()
            except Exception as exc:  # noqa: BLE001
                log(f"[debug] 空闲回收线程异常（继续运行）：{exc}")

    threading.Thread(target=_loop, name="artex-browser-idle-reaper", daemon=True).start()
_log: Optional[Callable[[str], None]] = None
_start_fail_lock = threading.Lock()
_start_fail_streak = 0

SW_MINIMIZE = 6
SW_HIDE = 0
_FLAG_NOSIZE = 0x0001
_FLAG_NOMOVE = 0x0002
_FLAG_NOACTIVATE = 0x0010
_FLAG_ASYNC = 0x4000
_HWND_BOTTOM = 1


def configure(cfg: Optional[Dict] = None, log_callback: Optional[Callable[[str], None]] = None) -> Dict:
    """注入配置与日志回调（对应 grokRegister-cpa 的 configure()）。"""
    global _cfg, _log
    if cfg is not None:
        _cfg = dict(cfg)
    if log_callback is not None:
        _log = log_callback
    return _cfg


def log(message: str) -> None:
    if _log:
        try:
            _log(message)
        except Exception:  # noqa: BLE001
            pass


def cfg() -> Dict:
    return _cfg or {}


def get_start_fail_streak() -> int:
    with _start_fail_lock:
        return _start_fail_streak


def _note_start_success() -> None:
    global _start_fail_streak
    with _start_fail_lock:
        _start_fail_streak = 0


def _note_start_failure() -> int:
    global _start_fail_streak
    with _start_fail_lock:
        _start_fail_streak += 1
        return _start_fail_streak


def _threshold() -> int:
    try:
        return max(1, int(cfg().get("start_fail_threshold", 3)))
    except (TypeError, ValueError):
        return 3


def active_browser():
    current = getattr(_tls, "browser", None)
    shared = _SESSION.get("browser")
    if current is not None and current is not shared:
        # 已经被回收（别的线程收的），把本线程的陈旧引用也清掉
        _tls.browser = None
        _tls.page = None
        current = None
    return current if current is not None else shared


def active_page():
    current = getattr(_tls, "page", None)
    return current if current is not None else _SESSION.get("page")


def set_browser_session(browser_obj=None, page_obj=None) -> None:
    _tls.browser = browser_obj
    _tls.page = page_obj
    _SESSION["browser"] = browser_obj
    _SESSION["page"] = page_obj
    if browser_obj is None:
        _SESSION["attached"] = False


class _SessionProxy:
    """模块级懒代理：调用方写 browser.xxx / page.xxx，未启动则抛错。"""

    __slots__ = ("_key",)

    def __init__(self, key: str):
        self._key = key

    def _obj(self):
        return getattr(_tls, self._key, None)

    def __bool__(self) -> bool:
        return self._obj() is not None

    def __getattr__(self, name):
        obj = self._obj()
        if obj is None:
            raise RuntimeError(f"{self._key} 未启动，先调 start_browser()")
        return getattr(obj, name)


browser = _SessionProxy("browser")
page = _SessionProxy("page")


def _free_local_port() -> int:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])
    finally:
        try:
            sock.close()
        except OSError:
            pass


def _profile_dir(unique: bool = True) -> str:
    """独立 profile：槽位注入 > 配置项 > 临时目录（pid-线程-随机）。

    槽位守护进程通过 engines.profile_override() 注入 profiles/_shared/<identity>/chrome-profile/
    （或 slot_profile_reuse=false 时的 profiles/<task>/<identity>/chrome-profile/），
    此时不再按 pid/线程分目录，保证同槽位复用、不同槽位隔离。
    unique=False 时使用稳定的 profile 目录，让 cookie / cf_clearance / 登录态
    能跨启动复用；这更接近桌面内置浏览器的真实访客状态。
    """
    try:
        import engines

        override = engines.profile_override()
    except Exception:  # noqa: BLE001
        override = ""
    if override:
        os.makedirs(override, exist_ok=True)
        return override
    base = str(cfg().get("profile_dir") or "").strip()
    if unique:
        if base:
            path = os.path.join(base, f"p{os.getpid()}t{threading.get_ident()}")
        else:
            path = os.path.join(tempfile.gettempdir(), "artex-browser-chrome",
                                f"{os.getpid()}-{threading.get_ident()}-{uuid.uuid4().hex[:8]}")
    else:
        path = base or os.path.join(tempfile.gettempdir(), "artex-browser-chrome", "persistent")
    os.makedirs(path, exist_ok=True)
    return path


def _proxies() -> Dict[str, str]:
    proxy = str(cfg().get("proxy") or os.environ.get("ARTEX_BROWSER_PROXY") or "").strip()
    return {"http": proxy, "https": proxy} if proxy else {}


def connect_mode() -> str:
    return str(cfg().get("connect_mode") or "launch").strip().lower()


def debug_addr() -> str:
    return str(cfg().get("debug_addr") or "127.0.0.1:9222").strip()


def debug_endpoint_info(addr: Optional[str] = None, timeout: float = 2.0) -> Dict:
    """探 /json/version：确认外部 Chrome 的调试端口真的在。"""
    import json
    import urllib.request

    target = str(addr or debug_addr()).strip()
    with urllib.request.urlopen(f"http://{target}/json/version", timeout=timeout) as resp:  # noqa: S310
        return json.loads(resp.read().decode("utf-8", "replace") or "{}")


def attach_browser(addr: Optional[str] = None) -> Tuple[object, object]:
    """连到外部已启动的真实 Chrome。

    launch 模式下浏览器是本进程的孩子，退出时可以一起收掉；attach 模式下进程不归我们管，
    退出时**只断开连接**。这条路径的意义在于：浏览器的启动者不是自动化工具，
    profile 里有人工登录态与 cf_clearance，Cloudflare 的拦截面显著变小。
    """
    target = str(addr or debug_addr()).strip()
    try:
        info = debug_endpoint_info(target)
    except Exception as exc:  # noqa: BLE001
        raise RuntimeError(
            f"attach 失败：{target} 上没有可用的调试端口（{exc}）。先执行 "
            f"python cmd/open_debug_chrome.py 启动有头 Chrome（Chrome 136+ 必须带 --user-data-dir）"
        ) from exc

    Chromium, _ = _drission()
    browser_obj = Chromium(target)
    tabs = browser_obj.get_tabs()
    page_obj = tabs[-1] if tabs else browser_obj.new_tab()
    set_browser_session(browser_obj, page_obj)
    _tls.attached = True
    _tls.debug_addr = target
    _tls.started_at = time.time()
    _SESSION["attached"] = True
    touch()
    _note_start_success()
    _ensure_reaper()
    log(f"[*] 已 attach 到外部 Chrome：{target}（{info.get('Browser', '?')}）")
    return browser_obj, page_obj


def show_window(browser_obj=None) -> Dict:
    """把浏览器窗口搬回屏幕并激活。

    Turnstile / 交互式挑战需要在**真实可见窗口**里出帧并接受点击；屏外窗口虽然还在渲染，
    但拿不到焦点，人工与自动点击都容易落空。这里先停掉屏外守护再还原窗口。
    """
    if os.name != "nt":
        return {"ok": False, "reason": "仅 Windows 支持"}
    browser = browser_obj or active_browser()
    root_pid = int(getattr(browser, "process_id", 0) or 0)
    if root_pid <= 0:
        return {"ok": False, "reason": "取不到浏览器 PID"}
    _stop_guard()
    handles: List[int] = []

    def _collect(hwnd, _lparam):
        pid = wintypes.DWORD()
        _user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        if int(pid.value) in _process_tree(root_pid):
            handles.append(int(hwnd))
        return True

    _user32.EnumWindows(_enum_cb(_collect), 0)
    for hwnd in handles:
        try:
            _user32.ShowWindow(hwnd, 9)  # SW_RESTORE
            _user32.SetWindowPos(hwnd, wintypes.HWND(0), 60, 40, 0, 0,
                                 _FLAG_NOSIZE | 0x0040)  # SWP_NOSIZE | SWP_SHOWWINDOW
            _user32.SetForegroundWindow(hwnd)
        except Exception:  # noqa: BLE001
            continue
    log(f"[*] 浏览器窗口已还原到桌面（{len(handles)} 个窗口）")
    return {"ok": bool(handles), "windows": len(handles), "pid": root_pid}


def create_browser_options(unique_profile: Optional[bool] = None) -> ChromiumOptions:
    """构造 ChromiumOptions（headless / 屏外 / UA / 代理 / 扩展 全在这里）。

    unique_profile 缺省时读取 config；false 会复用稳定 profile，便于保留
    cf_clearance / cookie / 登录态。
    """
    if unique_profile is None:
        unique_profile = bool(cfg().get("unique_profile", True))
    _, ChromiumOptions = _drission()
    options = ChromiumOptions()
    options.set_timeouts(base=int(cfg().get("timeout_base", 10) or 10),
                         page_load=int(cfg().get("timeout_page_load", 30) or 30),
                         script=int(cfg().get("timeout_script", 30) or 30))
    try:
        options.retry_times = int(cfg().get("retry_times", 3) or 3)
        options.retry_interval = float(cfg().get("retry_interval", 2) or 2)
    except Exception:  # noqa: BLE001
        pass

    proxy = str(_proxies().get("https") or "").strip()
    if proxy:
        options.set_proxy(proxy)

    chrome_path = str(cfg().get("chrome_path") or "").strip()
    if chrome_path and os.path.isfile(chrome_path):
        options.set_browser_path(chrome_path)

    ua = str(cfg().get("user_agent") or "").strip() or pc.default_user_agent()
    if ua:
        options.set_user_agent(ua)

    load_mode = str(cfg().get("load_mode") or "normal").strip()
    if load_mode and load_mode != "normal":
        try:
            options.set_load_mode(load_mode)
        except Exception:  # noqa: BLE001
            pass

    if cfg().get("mute"):
        options.mute(True)
    if cfg().get("incognito"):
        options.incognito(True)
    if cfg().get("ignore_certificate_errors", True):
        options.ignore_certificate_errors(True)
    for ext in cfg().get("extensions") or []:
        if ext and os.path.exists(ext):
            options.add_extension(ext)

    port = int(cfg().get("local_port") or 0) or _free_local_port()
    profile = _profile_dir(bool(unique_profile))
    options.set_local_port(port)
    options.set_user_data_path(profile)
    options.set_download_path(os.path.join(profile, "downloads"))
    _tls.profile_dir = profile
    _tls.debug_port = port
    for arg in pc.container_chrome_args():
        options.set_argument(arg)
    if pc.effective_headless(bool(cfg().get("headless")), log=log):
        try:
            options.headless(True)
        except Exception:  # noqa: BLE001
            options.set_argument("--headless=new")
        options.set_argument("--disable-gpu")
        options.set_argument("--window-size=1280,900")
        options.set_argument("--disable-blink-features=AutomationControlled")
    elif cfg().get("offscreen", True):
        # 有界面内核过 CF，但启动即屏外 + 最小化，尽量不闪窗。
        # 关键：窗口只是移出屏幕/压到底，仍要保持渲染，否则截图会卡死，
        # 所以必须关掉 Chrome 对不可见窗口的后台节流。
        options.set_argument("--window-position=-32000,-32000")
        options.set_argument("--window-size=1280,900")
        options.set_argument("--disable-blink-features=AutomationControlled")
        options.set_argument("--disable-backgrounding-occluded-windows")
        options.set_argument("--disable-renderer-backgrounding")
        options.set_argument("--disable-background-timer-throttling")
    options.set_argument("--no-first-run")
    options.set_argument("--no-default-browser-check")
    return options


def _process_tree(root_pid: int) -> set:
    if root_pid <= 0 or psutil is None:
        return {root_pid} if root_pid > 0 else set()
    try:
        root = psutil.Process(root_pid)
        return {root_pid, *(c.pid for c in root.children(recursive=True))}
    except (psutil.Error, OSError):
        return {root_pid}


def _set_idle_priority(pids: set) -> int:
    if psutil is None:
        return 0
    changed = 0
    for pid in pids:
        try:
            psutil.Process(pid).nice(psutil.IDLE_PRIORITY_CLASS)
            changed += 1
        except (psutil.Error, OSError):
            pass
    return changed


def _hide_windows(pids: set) -> int:
    """把窗口挪到屏外并压到底，但**保持尺寸与可渲染状态**。

    两个实测出来的坑（grokRegister-cpa 不截图，所以它没暴露）：
    - SetWindowPos 不带 SWP_NOSIZE 时会把窗口缩成传入的 1×1，Chrome 出不了帧，
      Page.captureScreenshot 直接 30s 超时；
    - SW_MINIMIZE / SW_HIDE 同样让 Chrome 停止绘制。
    所以默认只挪位置不动显示状态；要彻底隐身再显式开 offscreen_minimize / offscreen_hide。
    """
    if os.name != "nt" or not pids:
        return 0
    handles: List[int] = []

    def _collect(hwnd, _lparam):
        pid = wintypes.DWORD()
        _user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        if int(pid.value) in pids:
            handles.append(int(hwnd))
        return True

    _user32.EnumWindows(_enum_cb(_collect), 0)
    move_flags = _FLAG_NOSIZE | _FLAG_NOACTIVATE | _FLAG_ASYNC
    bottom_flags = _FLAG_NOSIZE | _FLAG_NOMOVE | _FLAG_NOACTIVATE | _FLAG_ASYNC
    moved = 0
    for hwnd in handles:
        try:
            if cfg().get("offscreen_minimize", False):
                _user32.ShowWindow(hwnd, SW_MINIMIZE)
            _user32.SetWindowPos(hwnd, wintypes.HWND(_HWND_BOTTOM), -32000, -32000, 0, 0,
                                 move_flags)
            _user32.SetWindowPos(hwnd, wintypes.HWND(_HWND_BOTTOM), 0, 0, 0, 0, bottom_flags)
            if cfg().get("offscreen_hide", False):
                _user32.ShowWindow(hwnd, SW_HIDE)
            moved += 1
        except Exception:  # noqa: BLE001
            pass
    return moved


def _stop_guard() -> None:
    for event in (getattr(_tls, "guard_stop", None), _SESSION.get("guard_stop")):
        if event is not None:
            try:
                event.set()
            except Exception:  # noqa: BLE001
                pass
    _tls.guard_stop = None
    _tls.guard_thread = None
    _SESSION["guard_stop"] = None


def _start_guard(browser_obj) -> None:
    """后台守护：持续把浏览器进程降优先级并压到屏外（对应 _start_background_guard）。"""
    _stop_guard()
    if os.name != "nt":
        return
    try:
        root_pid = int(getattr(browser_obj, "process_id", 0) or 0)
    except Exception:  # noqa: BLE001
        root_pid = 0
    if root_pid <= 0:
        log("[debug] 取不到浏览器 PID，未设置窗口/优先级")
        return

    stop_event = threading.Event()
    _tls.guard_stop = stop_event
    _SESSION["guard_stop"] = stop_event
    known: set = set()

    def _apply():
        pids = _process_tree(root_pid)
        changed = _set_idle_priority(pids - known)
        known.update(pids)
        return changed, _hide_windows(pids)

    try:
        changed, moved = _apply()
        log(f"[debug] 浏览器已降优先级并屏外（进程={changed}，窗口={moved}）")
    except Exception as exc:  # noqa: BLE001
        log(f"[debug] 设置窗口/优先级失败: {exc}")

    def _guard():
        while not stop_event.wait(2.0):
            if psutil is not None:
                try:
                    if not psutil.Process(root_pid).is_running():
                        break
                except (psutil.Error, OSError):
                    break
            try:
                _apply()
            except Exception:  # noqa: BLE001
                pass

    thread = threading.Thread(target=_guard, name=f"artex-browser-bg-{root_pid}", daemon=True)
    _tls.guard_thread = thread
    thread.start()


def start_browser(attempts: int = 4) -> Tuple[object, object]:
    """启动（或复用）浏览器，返回 (browser, page)；连续失败达阈值直接抛错。"""
    streak = get_start_fail_streak()
    if streak >= _threshold():
        raise RuntimeError(
            f"浏览器已连续启动失败 {streak} 次，熔断中；先跑 cmd/probe.py 或查 connectivity 结果")

    if connect_mode() in ("attach", "auto"):
        target = debug_addr()
        try:
            return attach_browser(target)
        except Exception as exc:  # noqa: BLE001
            if connect_mode() == "attach":
                raise
            log(f"[debug] 没接上外部 Chrome（{target}），回落自己启动：{exc}")

    last_exc = None
    for attempt in range(1, attempts + 1):
        browser_obj = None
        try:
            Chromium, _ = _drission()
            browser_obj = Chromium(create_browser_options())
            tabs = browser_obj.get_tabs()
            page_obj = tabs[-1] if tabs else browser_obj.new_tab()
            set_browser_session(browser_obj, page_obj)
            if not bool(cfg().get("headless")) and cfg().get("offscreen", True):
                _start_guard(browser_obj)
            _note_start_success()
            _tls.started_at = time.time()
            touch()
            _ensure_reaper()
            _tls.start_attempt = attempt
            log(f"[debug] 浏览器就绪（第 {attempt} 次尝试，端口={getattr(_tls, 'debug_port', '?')}）")
            return browser_obj, page_obj
        except Exception as exc:  # noqa: BLE001
            last_exc = exc
            failed_streak = _note_start_failure()
            _stop_guard()
            log(f"[debug] 启动失败(第{attempt}/{attempts}次, 连续{failed_streak}): {exc}")
            try:
                cur = active_browser() or browser_obj
                if cur is not None:
                    cur.quit(del_data=False if _slot_profile_active()
                             else bool(cfg().get("unique_profile", True)))
            except Exception:  # noqa: BLE001
                pass
            set_browser_session(None, None)
            if failed_streak >= _threshold():
                break
            time.sleep(min(1.5 * attempt, 4))
    raise RuntimeError(f"浏览器启动失败（已试 {attempts} 次）：{last_exc}")


def _slot_profile_active() -> bool:
    """槽位守护进程注入的 profile 是跨任务复用的持久目录，任何路径都不能删。"""
    try:
        import engines

        return bool(engines.profile_override())
    except Exception:  # noqa: BLE001
        return False


def stop_browser(del_data: Optional[bool] = None) -> None:
    if del_data is None:
        # 持久 profile 默认保留；临时 profile 才随进程删除；槽位 profile 永不删除。
        del_data = False if _slot_profile_active() else bool(cfg().get("unique_profile", True))
    _stop_guard()
    attached = bool(getattr(_tls, "attached", False) or _SESSION.get("attached"))
    current = active_browser()
    set_browser_session(None, None)
    _tls.attached = False
    _SESSION["attached"] = False
    if current is None:
        return
    if attached:
        # 外部 Chrome 的进程不归我们管，绝不能 quit（那会关掉用户/人工登录的窗口）
        log("[*] 已断开与外部 Chrome 的连接（浏览器保持运行）")
        return
    try:
        current.quit(del_data=del_data)
    except Exception:  # noqa: BLE001
        pass


def restart_browser() -> Tuple[object, object]:
    stop_browser()
    return start_browser()


def cleanup_runtime_memory(reason: str = "定期清理") -> int:
    stop_browser()
    log(f"[*] {reason}: 已关闭浏览器，回收 Python 对象")
    return gc.collect()


def ensure_page(tab_id: Optional[str] = None, url: Optional[str] = None):
    """取标签页：指定 tab_id 则取之，否则复用最新页；都没有就启动浏览器。"""
    browser_obj = active_browser()
    if browser_obj is None:
        browser_obj, page_obj = start_browser()
    else:
        page_obj = None

    if tab_id:
        try:
            return browser_obj.get_tab(tab_id)
        except Exception as exc:  # noqa: BLE001
            raise RuntimeError(f"找不到 tab_id={tab_id}: {exc}") from exc

    if url:
        if len(browser_obj.tab_ids) >= int(cfg().get("max_tabs", 10) or 10):
            raise RuntimeError(f"标签数已达 max_tabs={cfg().get('max_tabs', 10)}，先 browser_tabs close")
        return browser_obj.new_tab(url)

    try:
        page_obj = browser_obj.latest_tab
    except Exception:  # noqa: BLE001
        page_obj = None
    if page_obj is None or not page_obj.states.is_alive:
        page_obj = browser_obj.new_tab()
    set_browser_session(browser_obj, page_obj)
    return page_obj


def list_tabs() -> List[Dict[str, str]]:
    browser_obj = active_browser()
    if browser_obj is None:
        return []
    out: List[Dict[str, str]] = []
    for tab_id in browser_obj.tab_ids:
        try:
            tab = browser_obj.get_tab(tab_id)
            out.append({"tab_id": tab_id, "url": tab.url or "", "title": tab.title or ""})
        except Exception:  # noqa: BLE001
            out.append({"tab_id": tab_id, "url": "", "title": "(不可访问)"})
    return out


def _shutdown_hook() -> None:
    try:
        if active_browser() is not None:
            stop_browser()
    except Exception:  # noqa: BLE001
        pass


atexit.register(_shutdown_hook)


def runtime_info() -> Dict:
    browser_obj = active_browser()
    return {
        "running": browser_obj is not None,
        "address": getattr(browser_obj, "address", "") if browser_obj else "",
        "process_id": getattr(browser_obj, "process_id", 0) if browser_obj else 0,
        "tabs": len(browser_obj.tab_ids) if browser_obj else 0,
        "connect_mode": connect_mode(),
        "attached": bool(getattr(_tls, "attached", False)),
        "debug_addr": debug_addr(),
        "profile_dir": getattr(_tls, "profile_dir", ""),
        "debug_port": getattr(_tls, "debug_port", 0),
        "start_fail_streak": get_start_fail_streak(),
        "engine": cfg().get("engine", "patchright"),
        "idle_close_s": idle_close_s(),
        "idle_for_s": round(idle_for(), 1),
        "headless": bool(cfg().get("headless")),
        "proxy": str(cfg().get("proxy") or ""),
    }
