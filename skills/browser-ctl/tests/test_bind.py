# -*- coding: utf-8 -*-
"""派发实参 × 引擎签名：任何一个工具在任何引擎上都不能「参数绑不上」。

这是 M1 的回归护栏：TOOLS ↔ DISPATCH 只校验名字集合，抓不到
`browser_tabs(activate=...)` 打到没有 activate 的引擎上这种漂移。
"""
import ast
import inspect
import pathlib

import pytest

import engines
import mcp_server as m

HELPERS = ("_open_browser", "_challenge_tool", "_turnstile_tool", "_drop", "_drag",
           "_dialog", "_resize", "_emulate_media", "_console")

#: 不走 `E.<fn>` 的派发（自己挑引擎），单独列出来
EXTRA = [
    ("browser_navigate", "navigate", ["url", "tab_id", "snapshot", "capture", "wait_idle"], 0),
]


def _dispatch_calls():
    tree = ast.parse(pathlib.Path(m.__file__).read_text(encoding="utf-8"))
    helpers = {}
    for node in ast.walk(tree):
        if isinstance(node, ast.FunctionDef) and node.name in HELPERS:
            for sub in ast.walk(node):
                if (isinstance(sub, ast.Call) and isinstance(sub.func, ast.Attribute)
                        and isinstance(sub.func.value, ast.Name) and sub.func.value.id == "E"):
                    helpers[node.name] = (sub.func.attr,
                                          [kw.arg for kw in sub.keywords if kw.arg],
                                          len(sub.args))
                    break
    calls = list(EXTRA)
    for node in ast.walk(tree):
        if not isinstance(node, ast.Dict):
            continue
        for key, value in zip(node.keys, node.values):
            if not (isinstance(key, ast.Constant) and isinstance(key.value, str)
                    and key.value.startswith("browser_")):
                continue
            if not (isinstance(value, ast.Lambda) and isinstance(value.body, ast.Call)):
                continue
            fn = value.body.func
            if isinstance(fn, ast.Name) and fn.id in helpers:
                real, kwargs, npos = helpers[fn.id]
                calls.append((key.value, real, kwargs, npos))
                continue
            name = fn.attr if isinstance(fn, ast.Attribute) else None
            if not name:
                continue
            if name in helpers:
                real, kwargs, npos = helpers[name]
                calls.append((key.value, real, kwargs, npos))
            else:
                calls.append((key.value, name,
                              [kw.arg for kw in value.body.keywords if kw.arg],
                              len(value.body.args)))
    return calls


@pytest.mark.parametrize("engine_name", ["chrome", "cdp", "patchright", "protocol"])
def test_dispatch_kwargs_bind_to_engine(engine_name):
    engine = engines.get_engine(engine_name)
    problems = []
    for tool, fn, kwargs, npos in _dispatch_calls():
        try:
            inspect.getattr_static(engine, fn)
        except AttributeError:
            continue
        target = getattr(engine, fn, None)
        if target is None:
            continue
        try:
            signature = inspect.signature(target)
        except (TypeError, ValueError):
            continue
        if any(p.kind == p.VAR_KEYWORD for p in signature.parameters.values()):
            continue
        try:
            signature.bind(*([object()] * npos), **{key: None for key in kwargs})
        except TypeError as exc:
            problems.append(f"{tool} → {fn}: {exc}")
    assert not problems, problems


def test_every_tool_reaches_an_engine_method():
    """每个工具至少能在一个引擎上找到实现（防止工具名写错、悄悄落到兜底函数）。"""
    calls = _dispatch_calls()
    assert len(calls) >= 30, f"只解析到 {len(calls)} 个派发，AST 规则可能失效"
    names = {tool for tool, _fn, _kw, _n in calls}
    for tool in ("browser_navigate", "browser_network_requests", "browser_tabs",
                 "browser_console_messages", "browser_live_view"):
        assert tool in names, tool
    engine_names = ("chrome", "cdp", "patchright", "protocol")
    engine_objs = [engines.get_engine(name) for name in engine_names]
    missing = []
    for tool, fn, _kw, _n in calls:
        if not any(_has_static(engine, fn) for engine in engine_objs):
            missing.append(f"{tool} → {fn}")
    assert not missing, missing


def _has_static(engine, name):
    try:
        inspect.getattr_static(engine, name)
        return True
    except AttributeError:
        return False
