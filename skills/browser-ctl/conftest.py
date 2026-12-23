# -*- coding: utf-8 -*-
import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))


@pytest.fixture(autouse=True)
def _isolate_slot_profiles(tmp_path, monkeypatch):
    """单测不碰真实槽位：目录落临时目录，也不允许拉起守护进程。"""
    import slot
    import slot_client

    monkeypatch.setattr(slot, "PROFILES_DIR", str(tmp_path / "profiles"))
    monkeypatch.setattr(slot_client.SlotClient, "_ping_at",
                        lambda self, port, timeout=0.6: {})

    def _no_spawn(self):
        raise slot_client.SlotError("单测不拉起槽位守护进程")

    monkeypatch.setattr(slot_client.SlotClient, "_spawn", _no_spawn)
