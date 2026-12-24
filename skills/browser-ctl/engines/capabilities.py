# -*- coding: utf-8 -*-
"""引擎能力声明。

引擎自己声明支持哪些能力：

- `browser_status.capabilities` 直接告诉 agent 这个引擎能做什么，不用等空返回再猜；
- `mcp_server` 在派发前按 `TOOL_CAPABILITY` 做一次闸门，缺能力立刻给可读错误；
- 新增引擎只要注册一个模块 + 一份能力集合，不用改派发逻辑。

能力名是稳定的对外契约，改名前先看 `references/tools.md`。
"""
from __future__ import annotations

from typing import Dict, FrozenSet, Iterable

BROWSER = "browser"
NETWORK = "network"
CONSOLE = "console"
LIVE_VIEW = "live_view"
UPLOAD = "upload"
DRAG = "drag"
DROP = "drop"
DIALOG = "dialog"
RESIZE = "resize"
EMULATE_MEDIA = "emulate_media"
STORAGE = "storage"
COOKIES = "cookies"
SCREENSHOT = "screenshot"
TABS = "tabs"
CHALLENGE = "challenge"
TURNSTILE = "turnstile"
EVALUATE = "evaluate"
HEADERS = "headers"
INIT_JS = "init_js"
HTTP = "http"

#: 浏览器引擎的完整能力面（patchright 声明这一份）
BROWSER_ALL: FrozenSet[str] = frozenset({
    BROWSER, NETWORK, CONSOLE, LIVE_VIEW, UPLOAD, DRAG, DROP, DIALOG, RESIZE,
    EMULATE_MEDIA, STORAGE, COOKIES, SCREENSHOT, TABS, CHALLENGE,
    TURNSTILE, EVALUATE, HEADERS, INIT_JS,
})

#: chrome（DrissionPage）没有 live_view（用 browser_take_screenshot 轮询）
CHROME: FrozenSet[str] = BROWSER_ALL - frozenset({LIVE_VIEW})

#: 零依赖 CDP 刻意不发 Runtime.enable（console 序列化会暴露客户端），所以没有 console
CDP: FrozenSet[str] = BROWSER_ALL - frozenset({CONSOLE})

#: 协议引擎只做 HTTP 复放，不开浏览器
PROTOCOL: FrozenSet[str] = frozenset({HTTP})

#: 能力 → 一句话说明（错误信息里用）
DESCRIPTIONS: Dict[str, str] = {
    BROWSER: "浏览器 DOM/页面操作（快照、点击、输入、标签页等）",
    NETWORK: "抓 XHR/WS 留痕（browser_network_requests / browser_capture_*）",
    CONSOLE: "读 console 与页面错误",
    LIVE_VIEW: "实时画面（MJPEG 取帧）",
    UPLOAD: "文件上传",
    DRAG: "元素拖拽",
    DROP: "文件/文本拖放",
    DIALOG: "alert/confirm/prompt",
    RESIZE: "改窗口尺寸",
    EMULATE_MEDIA: "媒体特性仿真",
    STORAGE: "storage_state 导出/灌入",
    COOKIES: "cookie 读写",
    SCREENSHOT: "截图",
    TABS: "标签页管理",
    CHALLENGE: "CF/人机挑战判定",
    TURNSTILE: "Turnstile 专用检测与点击",
    EVALUATE: "执行 JS",
    HEADERS: "自定义请求头",
    INIT_JS: "document-start 注入",
    HTTP: "协议复放（browser_http_request / browser_http_batch）",
}


def supports(capabilities: Iterable[str], cap: str) -> bool:
    return str(cap or "") in set(capabilities or ())


def describe(cap: str) -> str:
    return DESCRIPTIONS.get(str(cap or ""), str(cap or ""))
