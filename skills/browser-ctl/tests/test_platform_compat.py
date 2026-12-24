# -*- coding: utf-8 -*-
"""平台适配：Linux 路径、容器参数、无显示退回 headless、后台进程参数、原生点击。"""
import subprocess

import platform_compat as pc


def _as_linux(monkeypatch):
    monkeypatch.setattr(pc, "IS_WINDOWS", False)
    monkeypatch.setattr(pc, "IS_MAC", False)
    monkeypatch.setattr(pc, "IS_LINUX", True)


def test_linux_candidates_come_first(monkeypatch):
    _as_linux(monkeypatch)
    monkeypatch.setattr(pc.shutil, "which", lambda name: None)
    cands = pc.chrome_candidates()
    assert cands[0] == "/usr/bin/google-chrome"
    assert "/usr/bin/chromium" in cands
    assert cands.index("/usr/bin/chromium") < len(pc._LINUX_CHROME)


def test_find_chrome_prefers_explicit_then_env(monkeypatch, tmp_path):
    exe = tmp_path / "chrome"
    exe.write_text("x")
    other = tmp_path / "env-chrome"
    other.write_text("x")
    monkeypatch.setenv("CHROME_PATH", str(other))
    assert pc.find_chrome(str(exe)) == str(exe)
    assert pc.find_chrome() == str(other)
    monkeypatch.setenv("CHROME_PATH", "")
    monkeypatch.setattr(pc, "chrome_candidates", lambda: [str(tmp_path / "missing")])
    assert pc.find_chrome() == ""


def test_container_args_on_linux(monkeypatch):
    _as_linux(monkeypatch)
    monkeypatch.delenv("ARTEX_CHROME_NO_SANDBOX", raising=False)
    monkeypatch.setattr(pc, "_is_root", lambda: False)
    assert pc.container_chrome_args() == ["--disable-dev-shm-usage"]
    monkeypatch.setattr(pc, "_is_root", lambda: True)
    assert pc.container_chrome_args() == ["--disable-dev-shm-usage", "--no-sandbox"]
    monkeypatch.setattr(pc, "_is_root", lambda: False)
    monkeypatch.setenv("ARTEX_CHROME_NO_SANDBOX", "1")
    assert "--no-sandbox" in pc.container_chrome_args()


def test_container_args_empty_off_linux(monkeypatch):
    monkeypatch.setattr(pc, "IS_LINUX", False)
    assert pc.container_chrome_args() == []


def test_effective_headless_without_display(monkeypatch):
    _as_linux(monkeypatch)
    monkeypatch.delenv("DISPLAY", raising=False)
    monkeypatch.delenv("WAYLAND_DISPLAY", raising=False)
    notes = []
    assert pc.effective_headless(False, log=notes.append) is True
    assert notes and "Xvfb" in notes[0]
    monkeypatch.setenv("DISPLAY", ":99")
    monkeypatch.setattr(pc, "_x_display_alive", lambda d: True)
    assert pc.effective_headless(False) is False
    assert pc.effective_headless(True) is True


def test_detached_popen_kwargs_posix(monkeypatch):
    monkeypatch.setattr(pc, "IS_WINDOWS", False)
    assert pc.detached_popen_kwargs() == {"start_new_session": True}


def test_curl_command(monkeypatch):
    monkeypatch.setattr(pc, "IS_WINDOWS", False)
    assert pc.curl_command() == "curl"
    monkeypatch.setattr(pc, "IS_WINDOWS", True)
    assert pc.curl_command() == "curl.exe"


def test_default_user_agent_matches_platform(monkeypatch):
    _as_linux(monkeypatch)
    assert "X11; Linux x86_64" in pc.default_user_agent()


def test_native_click_linux_needs_display(monkeypatch):
    _as_linux(monkeypatch)
    monkeypatch.delenv("DISPLAY", raising=False)
    out = pc.native_click(10, 20)
    assert out["ok"] is False and "DISPLAY" in out["reason"]


def test_native_click_linux_uses_xdotool(monkeypatch):
    _as_linux(monkeypatch)
    monkeypatch.setenv("DISPLAY", ":99")
    monkeypatch.setattr(pc.shutil, "which", lambda name: "/usr/bin/xdotool" if name == "xdotool" else None)
    calls = []

    def fake_run(argv, **kwargs):
        calls.append(argv)
        return subprocess.CompletedProcess(argv, 0)

    monkeypatch.setattr(pc.subprocess, "run", fake_run)
    out = pc.native_click(10.4, 20.6)
    assert out["ok"] is True and out["via"] == "xdotool"
    assert calls[0][:4] == ["/usr/bin/xdotool", "mousemove", "10", "21"]
    assert calls[0][-2:] == ["click", "1"]


def test_as_curl_uses_platform_curl(monkeypatch):
    import protocol_http

    monkeypatch.setattr(pc, "IS_WINDOWS", False)
    assert protocol_http.as_curl("GET", "https://a.test/").startswith("curl -i -X GET")


def test_patchright_executable_falls_back_to_chromium(monkeypatch, tmp_path):
    _as_linux(monkeypatch)
    chromium = tmp_path / "chromium"
    chromium.write_text("x")
    monkeypatch.setattr(pc, "GOOGLE_CHROME_LINUX", str(tmp_path / "no-google-chrome"))
    monkeypatch.setattr(pc, "chrome_candidates", lambda: [str(chromium)])
    monkeypatch.setenv("CHROME_PATH", "")
    assert pc.patchright_executable("chrome") == str(chromium)
    assert pc.patchright_executable("chromium") == ""
    google = tmp_path / "google-chrome"
    google.write_text("x")
    monkeypatch.setattr(pc, "GOOGLE_CHROME_LINUX", str(google))
    assert pc.patchright_executable("chrome") == ""


def test_patchright_executable_noop_off_linux(monkeypatch):
    monkeypatch.setattr(pc, "IS_LINUX", False)
    assert pc.patchright_executable("chrome") == ""


def test_dead_x_display_counts_as_no_display(monkeypatch, tmp_path):
    _as_linux(monkeypatch)
    monkeypatch.delenv("WAYLAND_DISPLAY", raising=False)
    monkeypatch.setenv("DISPLAY", ":987")
    real_exists = pc.os.path.exists
    monkeypatch.setattr(pc.os.path, "exists",
                        lambda p: False if p == "/tmp/.X11-unix/X987" else real_exists(p))
    assert pc.has_display() is False
    assert pc.effective_headless(False) is True
    monkeypatch.setattr(pc.os.path, "exists",
                        lambda p: True if p == "/tmp/.X11-unix/X987" else real_exists(p))
    assert pc.has_display() is True
    monkeypatch.setenv("DISPLAY", "remotehost:0")
    assert pc.has_display() is True
