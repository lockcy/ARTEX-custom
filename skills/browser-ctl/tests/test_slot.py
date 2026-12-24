# -*- coding: utf-8 -*-
"""槽位基础：键、目录、端口、token、锁、进程存活。不碰浏览器。"""
import os

import pytest

import slot


@pytest.fixture()
def profiles(tmp_path, monkeypatch):
    monkeypatch.setattr(slot, "PROFILES_DIR", str(tmp_path))
    return tmp_path


def test_slot_key_prefers_env_then_config(monkeypatch):
    monkeypatch.delenv("ARTEX_TASK_ID", raising=False)
    monkeypatch.delenv("ARTEX_SLOT_IDENTITY", raising=False)
    assert slot.slot_key({}) == (slot.DEFAULT_TASK, slot.DEFAULT_IDENTITY)
    assert slot.slot_key({"slot_task": "7", "slot_identity": "B"}) == ("7", "B")
    monkeypatch.setenv("ARTEX_TASK_ID", "42")
    monkeypatch.setenv("ARTEX_SLOT_IDENTITY", "A")
    assert slot.slot_key({"slot_task": "7", "slot_identity": "B"}) == ("42", "A")


def test_slot_key_sanitises_path_traversal(monkeypatch):
    monkeypatch.delenv("ARTEX_TASK_ID", raising=False)
    monkeypatch.delenv("ARTEX_SLOT_IDENTITY", raising=False)
    task, identity = slot.slot_key({"slot_task": "../../etc", "slot_identity": "A/B"})
    assert "/" not in task and ".." not in task
    assert "/" not in identity


def test_slot_dir_is_task_then_identity(profiles):
    directory = slot.slot_dir("42", "A")
    assert directory == os.path.join(str(profiles), "42", "A")
    assert os.path.isdir(directory)


def test_port_is_stable_and_in_range(profiles):
    first = slot.port_for("42", "A")
    assert first == slot.port_for("42", "A")
    assert slot.PORT_BASE <= first < slot.PORT_BASE + slot.PORT_SPAN
    assert slot.port_for("42", "B") != first


def test_token_is_created_once_and_persisted(profiles):
    directory = slot.slot_dir("42", "A")
    token = slot.ensure_token(directory)
    assert len(token) > 20
    assert slot.ensure_token(directory) == token
    assert slot.read_token(directory) == token


def test_lock_roundtrip_and_liveness(profiles):
    directory = slot.slot_dir("42", "A")
    slot.write_lock(directory, {"pid": os.getpid(), "port": 47831, "engine": "cdp"})
    payload = slot.read_lock(directory)
    assert payload["pid"] == os.getpid() and payload["port"] == 47831
    assert slot.lock_alive(directory)["engine"] == "cdp"
    slot.clear_lock(directory, os.getpid())
    assert slot.read_lock(directory) == {}


def test_stale_lock_is_dropped(profiles):
    directory = slot.slot_dir("42", "A")
    slot.write_lock(directory, {"pid": 999999, "port": 47831, "engine": "cdp"})
    assert slot.lock_alive(directory) == {}
    assert slot.read_lock(directory) == {}


def test_pid_alive_handles_self_and_zero():
    assert slot.pid_alive(os.getpid()) is True
    assert slot.pid_alive(0) is False


def test_list_slots_reports_created_slots(profiles):
    directory = slot.slot_dir("42", "B")
    slot.write_lock(directory, {"pid": os.getpid(), "port": 47840, "engine": "patchright"})
    rows = slot.list_slots()
    assert any(row["task"] == "42" and row["identity"] == "B" and row["alive"]
               for row in rows)


def test_profile_dir_is_per_slot_and_under_profiles(profiles):
    a = slot.profile_dir("42", "A")
    b = slot.profile_dir("42", "B")
    assert a == os.path.join(str(profiles), "42", "A", "chrome-profile")
    assert b == os.path.join(str(profiles), "42", "B", "chrome-profile")
    assert a != b and os.path.isdir(a) and os.path.isdir(b)


def test_shared_profile_is_identity_scoped_and_state_roundtrips(profiles):
    import pathlib

    a1 = slot.profile_dir_for("42", "A")
    a2 = slot.profile_dir_for("43", "A")
    b = slot.profile_dir_for("42", "B")
    scoped = slot.profile_dir_for("42", "A", reuse=False)
    assert a1 == a2 == os.path.join(str(profiles), "_shared", "A", "chrome-profile")
    assert a1 != b
    assert scoped == os.path.join(str(profiles), "42", "A", "chrome-profile")
    assert slot.profile_has_data(a1) is False
    (pathlib.Path(a1) / "Default").mkdir(parents=True, exist_ok=True)
    (pathlib.Path(a1) / "Default" / "Cookies").write_text("x", encoding="utf-8")
    assert slot.profile_has_data(a1) is True
    slot.write_profile_state(a1, {"login_state": "reused", "relogin_reason": ""})
    assert slot.read_profile_state(a1)["login_state"] == "reused"
    rows = slot.list_slots()
    shared = [row for row in rows if row["task"] == "_shared" and row["identity"] == "A"]
    assert shared and shared[0]["profile_dir"] == a1 and shared[0]["shared"] is True


def test_list_slots_reports_real_profile_paths(profiles):
    directory = slot.slot_dir("42", "A")
    slot.write_lock(directory, {"pid": os.getpid(), "port": 47840, "engine": "patchright"})
    row = next(r for r in slot.list_slots() if r["task"] == "42" and r["identity"] == "A")
    assert row["profile_dir"] == slot.shared_profile_path("A")
    assert row["profile_reuse"] is True and row["shared"] is False

    slot.write_lock(directory, {"pid": os.getpid(), "port": 47840, "engine": "patchright",
                                "profile_reuse": False})
    row = next(r for r in slot.list_slots() if r["task"] == "42" and r["identity"] == "A")
    assert row["profile_dir"] == slot.profile_dir_path("42", "A")


def test_slot_client_ensure_rejects_port_collision(profiles, monkeypatch):
    import slot_client

    client = slot_client.SlotClient("patchright", task="42", identity="A")
    client.port = 47830
    other = {"app": slot_client.APP_NAME, "task": "43", "identity": "B",
             "engine": "patchright", "port": 47830}
    mine = {"app": slot_client.APP_NAME, "task": "42", "identity": "A",
            "engine": "patchright", "port": 47831}
    spawned = {"done": False}

    def fake_ping(port, timeout=0.6):
        if port == 47830:
            return other
        if port == 47831 and spawned["done"]:
            return mine
        return {}

    def fake_spawn():
        spawned["done"] = True

    monkeypatch.setattr(client, "_ping_at", fake_ping)
    monkeypatch.setattr(client, "_spawn", fake_spawn)
    monkeypatch.setattr(slot, "lock_alive",
                        lambda directory, max_age_s=30.0: (
                            {"task": "42", "identity": "A", "port": 47831,
                             "pid": os.getpid(), "engine": "patchright"}
                            if spawned["done"] else {}))
    monkeypatch.setattr(client, "shutdown", lambda: (_ for _ in ()).throw(
        AssertionError("端口碰撞时绝不能 shutdown 别的槽位")))
    info = client.ensure()
    assert info["task"] == "42" and info["identity"] == "A"
    assert client.port == 47831


def test_slot_client_sanitises_task_and_identity(profiles):
    import slot_client

    client = slot_client.SlotClient("patchright", task="../../x", identity="A/B")
    assert "/" not in client.task and ".." not in client.task
    assert "/" not in client.identity
    assert client.key == f"{client.task}/{client.identity}"
    assert client.directory.startswith(str(profiles))
