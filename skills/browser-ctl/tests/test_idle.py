# -*- coding: utf-8 -*-
"""空闲回收的边界：时钟、登记表、陈旧引用清理。"""
import time

import browser_session as bs


def setup_function(_func=None):
    bs.set_browser_session(None, None)
    bs.touch()


def teardown_function(_func=None):
    # 这些用例会往 _SESSION 里塞假对象，必须清干净，否则污染后面的 test_mcp
    bs.set_browser_session(None, None)
    bs._SESSION["attached"] = False
    bs.configure({})


def test_touch_resets_idle_clock():
    time.sleep(0.05)
    before = bs.idle_for()
    assert before > 0
    bs.touch()
    assert bs.idle_for() < before


def test_idle_close_default_and_override():
    bs.configure({"idle_close_s": 12})
    assert bs.idle_close_s() == 12
    bs.configure({"idle_close_s": 0})
    assert bs.idle_close_s() == 0  # 0 = 关闭自动回收
    bs.configure({})
    assert bs.idle_close_s() == 600


def test_session_registry_cleared_on_stop():
    class _Fake:
        process_id = 0

    bs.set_browser_session(_Fake(), None)
    bs._SESSION["attached"] = True
    assert bs.active_browser() is not None
    bs.stop_browser()
    assert bs._SESSION["browser"] is None
    assert bs._SESSION["page"] is None
    assert bs._SESSION["attached"] is False


def test_stale_threadlocal_ref_is_dropped():
    class _Fake:
        process_id = 0

    first, second = _Fake(), _Fake()
    bs.set_browser_session(first, None)
    bs._SESSION["browser"] = second  # 模拟别的线程换掉了会话
    assert bs.active_browser() is second


def test_profile_dir_honours_persistent_mode(tmp_path):
    import os

    bs.configure({"profile_dir": str(tmp_path), "unique_profile": False})
    persistent = bs._profile_dir(False)
    unique = bs._profile_dir(True)
    assert persistent == str(tmp_path)
    assert os.path.dirname(unique) == str(tmp_path)
    assert os.path.basename(unique).startswith("p")
    assert unique != persistent
    bs.configure({})
