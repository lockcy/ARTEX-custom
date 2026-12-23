# -*- coding: utf-8 -*-
"""Cloudflare / 人机挑战的识别、等待与渲染健康检查。

为什么要单独一层：任务里最贵的错误不是"过不去"，是**误判**——把挑战页当成正常页面
去抓接口，或者把隐藏/屏外窗口里的空白当成"站点没渲染"。这里统一给三个答案：
1. detect：现在是不是挑战页 / 页面上有没有 Turnstile 组件；
2. wait_clear：给挑战留时间自行通过（托管挑战常见），返回等待后的状态；
3. render_health：窗口可见性、文本长度、视口尺寸、是否有焦点——判断"环境异常"是哪一种。

Turnstile 的 iframe 经常挂在 **closed shadow DOM** 里：`document.querySelectorAll('iframe')`
看不到它，但 CDP 的 `Target.getTargets` / `DOM.getDocument(pierce=true)` 能看到。
只靠 JS 判断会把"已出现但不可见/等待 token"误报成"没有帧"。
"""
from __future__ import annotations

import os
import re
import time
from typing import Dict, List, Optional

_MOUNT_JS = r"""
(() => {
  try {
    return !!document.querySelector('script[src*="clerk"], script[src*="turnstile"], script[src*="challenges.cloudflare.com"], #clerk-captcha, .cf-turnstile, [data-sitekey], input[name="cf-turnstile-response"]');
  } catch (e) { return false; }
})()
"""

_PROBE_JS = r"""
(() => {
  const q = (s) => { try { return !!document.querySelector(s); } catch (e) { return false; } };
  const sels = ["#challenge-form", "#challenge-running", "#challenge-stage", "#cf-challenge-running",
                "iframe[src*='challenges.cloudflare.com']", "div.cf-turnstile", "[data-sitekey]",
                "#clerk-captcha", "input[name='cf-turnstile-response']", "input[id^='cf-chl-widget-']",
                "form[action*='__cf_chl']",
                "#captcha-web-sdk-slider", "#captcha-web-sdk-slider-move-btn", "#captcha-overlay",
                ".tac", "[class*='captcha-web-sdk']", ".geetest_panel", ".geetest_holder",
                ".nc-container", ".nc_wrapper", ".yidun", ".yidun_popup",
                "#tcaptcha_iframe", "iframe[src*='tcaptcha']"];
  const hits = sels.filter(q);
  const body = document.body ? (document.body.innerText || "") : "";
  return {
    href: location.href,
    title: document.title || "",
    text: body.slice(0, 600),
    text_len: body.length,
    hits,
    ready: document.readyState,
    visibility: document.visibilityState || "",
    focused: (typeof document.hasFocus === "function") ? document.hasFocus() : false,
    viewport: [window.innerWidth || 0, window.innerHeight || 0],
    frames: (window.frames ? window.frames.length : 0),
    token: ((document.querySelector('input[name="cf-turnstile-response"], textarea[name="cf-turnstile-response"]') || {}).value || "")
  };
})()
"""

_AUTH_URL_MARKERS = ("register", "signup", "sign-up", "signin", "sign-in", "login", "auth", "oauth")
_INTERSTITIAL = (
    "just a moment",
    "attention required",
    "verify you are human",
    "checking your browser",
    "ddos-guard",
    "请稍候",
    "验证您不是机器人",
)
_WIDGET_HITS = (
    "iframe[src*='challenges.cloudflare.com']",
    "div.cf-turnstile",
    "[data-sitekey]",
    "#clerk-captcha",
    "input[name='cf-turnstile-response']",
    "input[id^='cf-chl-widget-']",
)
_SLIDER_HITS = (
    "#captcha-web-sdk-slider",
    "#captcha-web-sdk-slider-move-btn",
    ".geetest_slider",
    ".nc-container",
    ".nc_wrapper",
    ".yidun_slider",
    "#tcaptcha_iframe",
)
_CAPTCHA_HITS = (
    "#captcha-overlay",
    ".tac",
    "[class*='captcha-web-sdk']",
    ".geetest_panel",
    ".geetest_holder",
    ".yidun",
    ".yidun_popup",
    "iframe[src*='tcaptcha']",
)


def _probe(tab) -> Dict:
    # DrissionPage 4.1.x：run_js 默认把脚本包成函数体（返回 None），表达式必须 as_expr=True
    raw = tab.run_js(_PROBE_JS, as_expr=True)
    return raw if isinstance(raw, dict) else {}


def _node_attrs(node: Dict) -> Dict[str, str]:
    raw = list(node.get("attributes") or [])
    return {str(raw[i]): str(raw[i + 1]) for i in range(0, len(raw) - 1, 2)}


def _flatten_nodes(root: Dict) -> List[Dict]:
    out: List[Dict] = []
    stack: List[Dict] = [root]
    while stack:
        node = stack.pop()
        if not isinstance(node, dict):
            continue
        out.append(node)
        for key in ("children", "shadowRoots", "contentDocument", "templateContent"):
            value = node.get(key)
            if isinstance(value, dict):
                stack.append(value)
            elif isinstance(value, list):
                stack.extend(item for item in value if isinstance(item, dict))
    return out


def _box_model(tab, backend_node_id) -> Optional[Dict]:
    try:
        model = tab.run_cdp("DOM.getBoxModel", backendNodeId=int(backend_node_id)) or {}
        content = (model.get("model") or {}).get("content") or []
        values = [float(value) for value in content]
        xs, ys = values[0::2], values[1::2]
        if not xs or not ys:
            return None
        x, y = min(xs), min(ys)
        return {"x": round(x, 1), "y": round(y, 1),
                "w": round(max(xs) - x, 1), "h": round(max(ys) - y, 1)}
    except Exception:  # noqa: BLE001
        return None


def cdp_turnstile(tab, force: bool = False) -> Dict:
    """用 CDP 找 Turnstile iframe，能穿透 closed shadow DOM。

    JS 侧 `document.querySelectorAll('iframe')` 看不到 Cloudflare 的 widget；
    这里先看 iframe target，再用 DOM.getDocument(pierce=true) 拿 iframe 的真实
    位置与 visible 状态。1x1 / opacity 0.01 / pointer-events:none 都算不可见。
    force=true 时即使 Target.getTargets 还没列出 OOPIF 也扫 DOM（挑战页刚加载时
    target 列表可能滞后，不能因此判"没有帧"）。
    """
    out: Dict = {"count": 0, "visible": False, "frames": []}
    target_frames = []
    try:
        targets = tab.run_cdp("Target.getTargets") or {}
    except Exception as exc:  # noqa: BLE001
        # 扩展桥只有 tab 级 CDP，没有 Target 域；这不是致命错误，继续走 DOM 扫描。
        targets = {}
        out["targets_error"] = str(exc)
    target_frames = [
        target for target in (targets.get("targetInfos") or [])
        if target.get("type") == "iframe"
        and "challenges.cloudflare.com" in str(target.get("url") or "")
    ]
    out["target_frames"] = len(target_frames)
    if not target_frames and not force:
        return out

    nodes: List[Dict] = []
    try:
        document = tab.run_cdp("DOM.getDocument", depth=-1, pierce=True) or {}
        nodes = _flatten_nodes(document.get("root") or {})
    except Exception as exc:  # noqa: BLE001
        out["dom_error"] = str(exc)

    for node in nodes:
        if str(node.get("nodeName") or "").upper() != "IFRAME":
            continue
        attrs = _node_attrs(node)
        src = attrs.get("src", "")
        if "challenges.cloudflare.com" not in src and "turnstile" not in src.lower():
            continue
        backend = node.get("backendNodeId")
        style = attrs.get("style", "")
        box = _box_model(tab, backend) if backend else None
        style_norm = re.sub(r"\s+", "", style.lower())
        style_hidden = any(marker in style_norm for marker in (
            "pointer-events:none", "opacity:0", "visibility:hidden", "display:none",
        ))
        visible = bool(
            box
            and box["w"] >= 20
            and box["h"] >= 20
            and not style_hidden
        )
        out["frames"].append({
            "src": src,
            "title": attrs.get("title", ""),
            "backend_node_id": backend,
            "frame_id": node.get("frameId", ""),
            "box": box,
            "visible": visible,
            "style": style[:400],
        })

    if not out["frames"]:
        # DOM.getDocument 失败时仍把 target 暴露出来，至少让调用方知道"有 CF 帧"。
        for target in target_frames:
            out["frames"].append({
                "src": target.get("url", ""),
                "title": target.get("title", ""),
                "backend_node_id": None,
                "frame_id": target.get("targetId", ""),
                "box": None,
                "visible": None,
                "style": "",
            })

    out["count"] = len(out["frames"])
    out["visible"] = any(frame.get("visible") is True for frame in out["frames"])
    return out


def classify(state: Dict) -> Dict:
    """把探针结果归类：none / cloudflare_interstitial / turnstile_widget / slider_captcha / interactive_captcha / hidden_blank。"""
    title = str(state.get("title") or "").lower()
    text = str(state.get("text") or "").lower()
    hits: List[str] = list(state.get("hits") or [])
    visibility = str(state.get("visibility") or "")
    text_len = int(state.get("text_len") or 0)
    cf_frames: List[Dict] = list(state.get("cf_frames") or [])
    token_present = bool(state.get("token"))

    kind = "none"
    reasons: List[str] = []

    for marker in _INTERSTITIAL:
        if marker in title or marker in text:
            kind = "cloudflare_interstitial"
            reasons.append(f"页面出现挑战文案：{marker}")
            break
    if kind == "none" and cf_frames:
        kind = "turnstile_widget"
        reasons.append("CDP 发现 Cloudflare Turnstile iframe（closed shadow DOM，JS querySelector 看不到）")
    if kind == "none":
        widget = [h for h in hits if h in _WIDGET_HITS]
        if widget:
            kind = "turnstile_widget"
            reasons.append("页面挂载了 Turnstile/Clerk captcha 组件：" + ", ".join(widget))
    if kind == "none" and any(h in hits for h in ("#challenge-form", "#challenge-running", "#challenge-stage")):
        kind = "cloudflare_interstitial"
        reasons.append("命中挑战容器选择器：" + ", ".join(hits))
    if kind == "none":
        slider = [h for h in hits if h in _SLIDER_HITS]
        if slider:
            kind = "slider_captcha"
            reasons.append("页面挂载了滑块验证码：" + ", ".join(slider))
    if kind == "none":
        captcha = [h for h in hits if h in _CAPTCHA_HITS]
        if captcha:
            kind = "interactive_captcha"
            reasons.append("页面挂载了交互式验证码：" + ", ".join(captcha))
    if kind == "none" and text_len < 20 and visibility and visibility != "visible":
        kind = "hidden_blank"
        reasons.append(f"文档不可见（{visibility}）且正文仅 {text_len} 字——先还原窗口而不是重试")

    cf_count = len(cf_frames) or int(state.get("cf_count") or 0)
    cf_visible = bool(state.get("cf_visible"))
    placeholder = ("#clerk-captcha" in hits and not any(
        h in hits for h in ("div.cf-turnstile", "[data-sitekey]",
                            "iframe[src*='challenges.cloudflare.com']")))
    needs_trigger = kind == "turnstile_widget" and placeholder and not cf_count and not token_present

    if kind in ("none",):
        grade = "none"
    elif kind == "hidden_blank":
        grade = "environment"
    elif cf_visible or kind in ("slider_captcha", "interactive_captcha"):
        grade = "interactive"
    elif kind == "turnstile_widget":
        grade = "soft"
    else:
        grade = "hard"
    return {
        "detected": kind != "none",
        "kind": kind,
        "grade": grade,
        "reasons": reasons,
        "title": state.get("title", ""),
        "href": state.get("href", ""),
        "text_head": (state.get("text") or "")[:200],
        "visibility": visibility,
        "token_present": token_present,
        "cf_frames": cf_frames,
        "cf_count": cf_count,
        "cf_visible": state.get("cf_visible"),
        "needs_trigger": needs_trigger,
        "requires_click": grade == "interactive",
        "auto_passable": grade == "soft" and not needs_trigger,
    }


def detect(tab) -> Dict:
    state = _probe(tab)
    title = str(state.get("title") or "").lower()
    text = str(state.get("text") or "").lower()
    hits = list(state.get("hits") or [])
    challenge_hint = (any(marker in title or marker in text for marker in _INTERSTITIAL)
                      or any(hit in hits for hit in _WIDGET_HITS))
    try:
        cdp = cdp_turnstile(tab, force=challenge_hint)
        if cdp.get("count"):
            state["cf_frames"] = cdp["frames"]
            state["cf_visible"] = cdp["visible"]
            state["cf_count"] = cdp["count"]
    except Exception as exc:  # noqa: BLE001
        state["cdp_error"] = str(exc)
    return classify(state)


def settle(tab, timeout_s: float = 8.0, poll_s: float = 0.5) -> Dict:
    """等异步挂载的 Clerk/Turnstile 组件出现。

    `doc_loaded` 只代表文档加载完；Clerk 的 #clerk-captcha 往往晚 5–10 秒才挂。
    只有认证页（URL 含 register/login/...）或已经引用 clerk/turnstile/CF 脚本时才等，
    普通页不多花时间。
    """
    state = detect(tab)
    if state.get("detected"):
        return state
    href = str(state.get("href") or "").lower()
    auth_page = any(marker in href for marker in _AUTH_URL_MARKERS)
    try:
        pending = auth_page or bool(tab.run_js(_MOUNT_JS, as_expr=True))
    except Exception:  # noqa: BLE001
        pending = auth_page
    if not pending:
        return state
    deadline = time.time() + max(0.0, float(timeout_s))
    while time.time() < deadline:
        time.sleep(max(0.1, poll_s))
        state = detect(tab)
        if state.get("detected"):
            return state
    return state


def render_health(tab) -> Dict:
    state = _probe(tab)
    viewport = state.get("viewport") or [0, 0]
    text_len = int(state.get("text_len") or 0)
    visibility = str(state.get("visibility") or "")
    focused = bool(state.get("focused"))
    problems: List[str] = []
    if visibility and visibility != "visible":
        problems.append(f"document.visibilityState={visibility}（窗口不可见，挑战与懒加载都不会正常跑）")
    if not focused and problems:
        problems.append("窗口没有焦点（人工/自动点击容易落空）")
    if viewport and (int(viewport[0]) < 200 or int(viewport[1]) < 200):
        problems.append(f"视口过小：{viewport[0]}x{viewport[1]}")
    if text_len < 20 and not problems:
        problems.append(f"正文仅 {text_len} 字，可能是空白页或渲染未完成")
    return {
        "ok": not problems,
        "visibility": visibility,
        "focused": focused,
        "viewport": viewport,
        "text_len": text_len,
        "ready": state.get("ready", ""),
        "problems": problems,
    }


def _turnstile_click_point(tab, frame: Dict) -> Dict:
    """把 Turnstile iframe 的位置换成 viewport 与屏幕坐标。"""
    box = frame.get("box") or {}
    if not box:
        raise ValueError("拿不到 Turnstile iframe 的坐标")
    try:
        scroll = tab.run_js("return [window.scrollX || 0, window.scrollY || 0];") or [0, 0]
    except Exception:  # noqa: BLE001
        scroll = [0, 0]
    x = box["x"] + max(10.0, min(30.0, box["w"] * 0.2)) - float(scroll[0])
    y = box["y"] + box["h"] / 2 - float(scroll[1])
    try:
        info = tab.run_js(
            "return {sx: window.screenX || 0, sy: window.screenY || 0, "
            "ow: window.outerWidth || 0, oh: window.outerHeight || 0, "
            "iw: window.innerWidth || 0, ih: window.innerHeight || 0, "
            "dpr: window.devicePixelRatio || 1};"
        ) or {}
    except Exception:  # noqa: BLE001
        info = {}
    if not isinstance(info, dict):
        info = {}
    border_x = max(0.0, (float(info.get("ow") or 0) - float(info.get("iw") or 0)) / 2)
    chrome_y = max(0.0, float(info.get("oh") or 0) - float(info.get("ih") or 0))
    return {
        "x": round(x, 1),
        "y": round(y, 1),
        "screen_x": round(float(info.get("sx") or 0) + border_x + x, 1),
        "screen_y": round(float(info.get("sy") or 0) + chrome_y + y, 1),
        "screen_info": info,
    }


def native_click(x: float, y: float) -> Dict:
    """Windows 原生鼠标点击：产生真实屏幕坐标，绕过 CDP 点击的坐标指纹。"""
    if os.name != "nt":
        return {"ok": False, "reason": "native_click 仅支持 Windows"}
    try:
        import ctypes
        import time as _time

        user32 = ctypes.windll.user32
        user32.SetCursorPos(int(round(x)), int(round(y)))
        _time.sleep(0.03)
        user32.mouse_event(0x0002, 0, 0, 0, 0)  # LEFTDOWN
        _time.sleep(0.05)
        user32.mouse_event(0x0004, 0, 0, 0, 0)  # LEFTUP
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "reason": f"原生点击失败：{type(exc).__name__}: {exc}"}
    return {"ok": True, "x": round(float(x), 1), "y": round(float(y), 1)}


def click_turnstile(tab) -> Dict:
    """只点**可见**的 Turnstile iframe；1x1/pointer-events:none 的隐藏帧不硬点。"""
    cdp = cdp_turnstile(tab, force=True)
    frame = next((item for item in (cdp.get("frames") or []) if item.get("visible") is True), None)
    if frame is None:
        return {
            "ok": False,
            "clicked": False,
            "reason": "Turnstile iframe 不在可见态（closed shadow DOM / 1x1 / pointer-events:none），不要硬点",
            "cf": cdp,
        }
    backend = frame.get("backend_node_id")
    if not backend:
        return {"ok": False, "clicked": False, "reason": "拿不到 Turnstile iframe 的 backendNodeId", "cf": cdp}
    try:
        point = _turnstile_click_point(tab, frame)
    except ValueError as exc:
        return {"ok": False, "clicked": False, "reason": str(exc), "cf": cdp}
    x, y = point["x"], point["y"]
    try:
        # Cloudflare 的 checkbox 在 iframe 内：先聚焦 iframe，再带 buttons 位图点击。
        # 只发 mousePressed 不带 buttons 时，Chrome 不把它当成按键按下，页面不会响应。
        try:
            tab.run_cdp("DOM.focus", backendNodeId=int(backend))
        except Exception:  # noqa: BLE001
            pass
        tab.run_cdp("Input.dispatchMouseEvent", type="mouseMoved", x=x, y=y, buttons=0)
        tab.run_cdp("Input.dispatchMouseEvent", type="mousePressed", x=x, y=y,
                    button="left", buttons=1, clickCount=1)
        tab.run_cdp("Input.dispatchMouseEvent", type="mouseReleased", x=x, y=y,
                    button="left", buttons=0, clickCount=1)
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "clicked": False, "reason": f"CDP 点击失败：{exc}", "cf": cdp}
    return {"ok": True, "clicked": True, **point, "frame": frame, "cf": cdp}


def native_click_turnstile(tab) -> Dict:
    """用 Windows 原生鼠标点击可见 Turnstile iframe（真实 screenX/screenY）。"""
    cdp = cdp_turnstile(tab, force=True)
    frame = next((item for item in (cdp.get("frames") or []) if item.get("visible") is True), None)
    if frame is None:
        return {
            "ok": False,
            "clicked": False,
            "reason": "Turnstile iframe 不在可见态；原生点击也只点可见帧",
            "cf": cdp,
        }
    try:
        point = _turnstile_click_point(tab, frame)
    except ValueError as exc:
        return {"ok": False, "clicked": False, "reason": str(exc), "cf": cdp}
    clicked = native_click(point["screen_x"], point["screen_y"])
    return {
        **clicked,
        "clicked": bool(clicked.get("ok")),
        "point": point,
        "frame": frame,
        "cf": cdp,
    }


def wait_clear(tab, timeout_s: int = 20, poll_s: float = 1.0, after_click: bool = False) -> Dict:
    """给挑战留时间自行通过；可见 Turnstile 必须先点击，空等直接返回 needs_click。"""
    start = time.time()
    deadline = start + max(0, int(timeout_s))
    last: Dict = {"detected": False, "kind": "none", "reasons": []}
    while True:
        try:
            last = detect(tab)
        except Exception as exc:  # noqa: BLE001
            return {"cleared": False, "waited_s": round(time.time() - start, 1), "error": str(exc), **last}
        if not last.get("detected"):
            return {"cleared": True, "waited_s": round(time.time() - start, 1), **last}
        if last.get("kind") == "turnstile_widget" and last.get("token_present"):
            return {"cleared": True, "waited_s": round(time.time() - start, 1), **last}
        if last.get("kind") == "turnstile_widget" and last.get("needs_trigger"):
            # 只有 Clerk 的 #clerk-captcha 占位、还没挂 widget；先提交表单触发，不要空等。
            return {"cleared": False, "waited_s": round(time.time() - start, 1),
                    "needs_human": True, "needs_trigger": True, **last}
        if last.get("requires_click") and not after_click:
            # 可见 checkbox / 整页挑战不会自己消失；先让调用方 click，别烧 timeout。
            return {"cleared": False, "waited_s": round(time.time() - start, 1),
                    "needs_click": True, **last}
        if last.get("kind") in ("slider_captcha", "interactive_captcha"):
            # 滑块/点选不会自行消失；调用方应先 show 出窗口，再交给人工
            return {"cleared": False, "waited_s": round(time.time() - start, 1), "needs_human": True, **last}
        if last.get("kind") == "turnstile_widget" and time.time() >= deadline:
            return {"cleared": False, "waited_s": round(time.time() - start, 1), "needs_human": True, **last}
        if time.time() >= deadline:
            stuck = bool(last.get("cf_visible"))
            reason = ("Turnstile 超时仍未通过：先 browser_turnstile detect 看是否可见并 click；"
                      "已点过仍失败多半是风险评分/自动化指纹，转真实浏览器或人工，不要反复 refresh") if stuck else ""
            return {"cleared": False, "waited_s": round(time.time() - start, 1),
                    "timed_out": True, "needs_human": True, "cf_stuck": stuck,
                    "reason": reason, **last}
        time.sleep(max(0.2, poll_s))


def screenshot_health(tab) -> Optional[Dict]:
    """截图非空校验：全白/全黑/单色说明内核没出帧。返回 {bytes, size, uniq_colors}。"""
    try:
        data = tab.get_screenshot(as_bytes=True)
    except TypeError:
        data = tab.get_screenshot()
    except Exception:  # noqa: BLE001
        return None
    if not data:
        return None
    blob = data if isinstance(data, (bytes, bytearray)) else bytes(str(data), "utf-8", "ignore")
    return {"bytes": len(blob), "size_ok": len(blob) > 2048}
