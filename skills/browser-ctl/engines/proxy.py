# -*- coding: utf-8 -*-
"""槽位代理：把引擎模块的调用面转发到槽位守护进程。

mcp_server 只认「一个能调 48 个方法的对象」，不关心它在本地还是守护进程里。
代理用 `__getattr__` 动态生成转发函数，所以新增引擎方法不需要改这里。
"""
from __future__ import annotations

from typing import Any, Dict, Optional


class SlotProxy:
    """把 `E.<method>(*args, **kwargs)` 变成一次槽位 RPC。"""

    def __init__(self, engine_name: str, client, log=None) -> None:
        self.engine_name = str(engine_name)
        self.__name__ = f"slot.{self.engine_name}"
        self._client = client
        self._log = log or (lambda message: None)

    @property
    def client(self):
        return self._client

    @property
    def slot_key(self) -> str:
        return getattr(self._client, "key", "")

    def status(self, probe: bool = False) -> Dict[str, Any]:
        """状态走守护进程：引擎状态 + 槽位信息一起回（不拉起浏览器）。"""
        info = self._client.status(spawn=False)
        out = dict(info.get("engine_state") or {})
        out.update({
            "slot": self.slot_key,
            "slot_dir": info.get("dir", ""),
            "slot_pid": info.get("pid", 0),
            "slot_port": info.get("port", 0),
            "slot_calls": info.get("calls", 0),
            "slot_idle_for": info.get("idle_for", 0),
            "engine": self.engine_name,
            "engine_effective": self.engine_name,
            "capabilities": info.get("capabilities") or [],
            "mode": "slot",
        })
        return out

    def __getattr__(self, name: str):
        if name.startswith("_"):
            raise AttributeError(name)

        def _forward(*args: Any, **kwargs: Any) -> Any:
            return self._client.call(name, args, kwargs)

        _forward.__name__ = name
        _forward.__doc__ = f"槽位转发：{self.engine_name}.{name}"
        return _forward

    def __repr__(self) -> str:
        return f"<SlotProxy {self.engine_name} slot={self.slot_key}>"
