import json
import os
from pathlib import Path
import stat
import subprocess
import sys
from types import SimpleNamespace
import zipfile

import pytest

from app.services import mvboard_install as service
from mvboard_helpers import board, installed, package, publish

WINDOWS_INTEGRATE = service.integrate


def test_install_update_rollback_and_no_deletion(board, monkeypatch):
    first = installed(board)
    old = board.core.current(board.home)
    monkeypatch.setattr(service, "running_exes", lambda: [old["exe"]])
    installed(board, "1.1.0")
    installed(board, "1.2.0")
    assert service.status()["state"] == "restart_required"
    assert len(list((board.home / "app").glob("1.*"))) == 3
    service.rollback("1.2.0")
    now = board.core.current(board.home)
    assert now["version"] == "1.1.0"
    assert now["previous"]["version"] == "1.2.0"
    assert [entry["version"] for entry in board.integrations] == ["1.0.0", "1.1.0", "1.2.0", "1.1.0"]
    assert board.core.ref(old) == first


@pytest.mark.parametrize("change", ["size", "sha256"])
def test_mismatched_package_preserves_current(board, change):
    installed(board)
    before = (board.home / "current.json").read_bytes()
    selected = package(board, "1.1.0")
    publish(board, selected)
    path = board.source / "versions/1.1.0/MVBoard-1.1.0-win-x64.zip"
    data = path.read_bytes()
    path.write_bytes(data + b"x" if change == "size" else bytes([data[0] ^ 1]) + data[1:])
    with pytest.raises(ValueError):
        service.install(selected["manifest_sha256"], "1.0.0")
    assert (board.home / "current.json").read_bytes() == before


@pytest.mark.parametrize("name", ["../escape", "/absolute", "C:/absolute", "C:relative", "a\\b", "a:stream", "NUL.txt", "a./x", "a /x"])
def test_malicious_zip_paths(board, name):
    selected = package(board, entries=[("MV Board.exe", b"good"), (name, b"evil")])
    # 모의 게시자는 해시가 일치하는 악성 ZIP도 공개할 수 있다. 설치 쪽이 다시 거절해야 한다.
    board.core.atomic(board.source / "published.json", {"schema": 1, **selected, "published_at": "now", "published_by": "test", "previous": None})
    with pytest.raises(ValueError):
        service.install(selected["manifest_sha256"], None)
    assert not (board.home / "current.json").exists()


@pytest.mark.parametrize("kind", ["duplicate", "case", "link", "file_parent", "no_exe", "count", "size"])
def test_zip_structure_limits(board, kind, monkeypatch):
    link = zipfile.ZipInfo("link")
    link.create_system = 3
    link.external_attr = (stat.S_IFLNK | 0o777) << 16
    entries = [("MV Board.exe", b"good")]
    entries += {"duplicate": [("a", b"1"), ("a", b"2")], "case": [("a", b"1"), ("A", b"2")],
                "link": [(link, b"target")], "file_parent": [("a", b"1"), ("a/b", b"2")],
                "no_exe": [], "count": [("a", b"1")], "size": [("a", b"12345")]}[kind]
    if kind == "no_exe":
        entries = [("other.exe", b"bad")]
    selected = package(board, entries=entries)
    if kind == "count":
        monkeypatch.setattr(board.core, "MAX_FILES", 1)
    if kind == "size":
        monkeypatch.setattr(board.core, "MAX_UNPACKED", 1)
    with pytest.raises(ValueError):
        publish(board, selected)


def test_disk_full_copy_interruption_and_pointer_replace_failure(board, monkeypatch):
    installed(board)
    before = (board.home / "current.json").read_bytes()
    selected = package(board, "1.1.0")
    publish(board, selected)
    original_disk = board.core.shutil.disk_usage
    monkeypatch.setattr(board.core.shutil, "disk_usage", lambda _: SimpleNamespace(free=0))
    with pytest.raises(ValueError, match="공간"):
        service.install(selected["manifest_sha256"], "1.0.0")
    monkeypatch.setattr(board.core.shutil, "disk_usage", original_disk)
    copy = board.core.shutil.copyfileobj
    monkeypatch.setattr(board.core.shutil, "copyfileobj", lambda *a, **kw: (_ for _ in ()).throw(OSError("disconnected")))
    with pytest.raises(OSError):
        service.install(selected["manifest_sha256"], "1.0.0")
    monkeypatch.setattr(board.core.shutil, "copyfileobj", copy)
    atomic = board.core.atomic
    def fail_pointer(path, value):
        if Path(path).name == "current.json":
            raise OSError("interrupted")
        atomic(path, value)
    monkeypatch.setattr(board.core, "atomic", fail_pointer)
    with pytest.raises(OSError):
        service.install(selected["manifest_sha256"], "1.0.0")
    assert (board.home / "current.json").read_bytes() == before
    assert board.integrations[-1]["version"] == "1.0.0"


def test_changed_publication_during_install_and_stale_pc(board, monkeypatch):
    installed(board)
    next_ref = package(board, "1.1.0")
    publish(board, next_ref)
    third = package(board, "1.2.0")
    original = board.core.file_hash
    changed = False
    def change_during_unpack(path):
        nonlocal changed
        if "unpacked" in Path(path).parts and not changed:
            changed = True
            publish(board, third)
        return original(path)
    monkeypatch.setattr(board.core, "file_hash", change_during_unpack)
    with pytest.raises(ValueError, match="공개판"):
        service.install(next_ref["manifest_sha256"], "1.0.0")
    assert board.core.current(board.home)["version"] == "1.0.0"
    with pytest.raises(ValueError, match="기준"):
        service.install(third["manifest_sha256"], None)


def test_lock_shared_between_hubs_and_processes(board):
    selected = package(board)
    publish(board, selected)
    with board.core.exclusive_lock(board.home / "install.lock"):
        with pytest.raises(ValueError):
            service.install(selected["manifest_sha256"], None)
        assert service.status()["state"] != "installing"  # 상태 조회가 설치 잠금을 잠깐이라도 잡지 않는다.
        script = "import importlib.util,sys; s=importlib.util.spec_from_file_location('m',sys.argv[1]); m=importlib.util.module_from_spec(s); s.loader.exec_module(m); m.install(sys.argv[2],sys.argv[3],sys.argv[4],None,lambda x:None)"
        result = subprocess.run([sys.executable, "-c", script, str(service.ROOT / "tools/mvboard_update.py"), str(board.source), str(board.home), selected["manifest_sha256"]], capture_output=True)
        assert result.returncode != 0
    service.install(selected["manifest_sha256"], None)


def test_damaged_pointer_and_immutable_version(board):
    selected = installed(board)
    before = (board.home / "current.json").read_bytes()
    changed = package(board, entries=[("MV Board.exe", b"changed")])
    publish(board, changed)
    assert service.status()["state"] == "damaged"
    with pytest.raises(ValueError):
        service.install(changed["manifest_sha256"], "1.0.0")
    assert (board.home / "current.json").read_bytes() == before
    (board.home / "current.json").write_bytes(b"{")
    assert service.status()["state"] == "damaged"
    with pytest.raises(ValueError):
        service.launch(hub_url="http://127.0.0.1:8030", spawn=lambda *a, **k: pytest.fail("must not launch"))


def test_launch_offline_is_detached_and_has_no_browser_args(board, monkeypatch):
    installed(board)
    monkeypatch.setattr(service, "source", lambda: pytest.fail("launch queried NAS"))
    monkeypatch.setenv("ELECTRON_RUN_AS_NODE", "1")
    calls = []
    service.launch(hub_url="http://127.0.0.1:8030", spawn=lambda *a, **kw: calls.append((a, kw)))
    args, kwargs = calls[0]
    assert len(args[0]) == 1
    assert Path(args[0][0]).is_relative_to(board.home / "app")
    assert "ELECTRON_RUN_AS_NODE" not in kwargs["env"]
    assert kwargs["creationflags"] == 0x01000000 | 8 | 0x200 if os.name == "nt" else kwargs["start_new_session"]


def test_launch_brings_board_forward_only_after_successful_spawn(board):
    installed(board)
    fronted = []
    service.launch(hub_url="http://127.0.0.1:8030", spawn=lambda *a, **k: None, front=fronted.append)
    assert fronted == [Path(board.core.current(board.home)["exe"]).name]
    with pytest.raises(OSError):
        service.launch(hub_url="http://127.0.0.1:8030", spawn=lambda *a, **k: (_ for _ in ()).throw(OSError("x")), front=fronted.append)
    assert len(fronted) == 1


def test_board_process_running_reads_process_ids(monkeypatch):
    monkeypatch.setattr(service, "process_ids", lambda name: {4, 5})
    assert service.board_process_running("MV Board.exe") is True
    monkeypatch.setattr(service, "process_ids", lambda name: set())
    assert service.board_process_running("MV Board.exe") is False
    monkeypatch.setattr(service, "process_ids", lambda name: None)
    assert service.board_process_running("MV Board.exe") is None


def test_launch_escape_and_missing_binary_rejected(board, tmp_path):
    installed(board)
    path = board.home / "current.json"
    value = json.loads(path.read_bytes())
    value["exe"] = str(tmp_path / "outside.exe")
    (tmp_path / "outside.exe").write_bytes(b"evil")
    board.core.atomic(path, value)
    with pytest.raises(ValueError):
        service.launch(hub_url="http://127.0.0.1:8030", spawn=lambda *a, **k: pytest.fail("escape launched"))
    value["exe"] = str(board.home / "app/1.0.0/MV Board.exe")
    board.core.atomic(path, value)
    Path(value["exe"]).unlink()
    with pytest.raises(ValueError):
        service.launch(hub_url="http://127.0.0.1:8030", spawn=lambda *a, **k: pytest.fail("damaged launched"))


def test_unpublished_offline_latest_and_rollback_status(board, monkeypatch):
    assert service.status()["state"] == "unpublished"
    selected = package(board)
    publish(board, selected)
    assert service.status()["state"] == "not_installed"
    service.install(selected["manifest_sha256"], None)
    assert service.status()["state"] == "up_to_date"
    second = package(board, "1.1.0")
    publish(board, second)
    assert service.status()["state"] == "update_available"
    service.install(second["manifest_sha256"], "1.0.0")
    assert service.status()["state"] == "rollback_available"
    monkeypatch.setattr(service, "source", lambda: (_ for _ in ()).throw(OSError("offline")))
    status = service.status()
    assert status["state"] == "unavailable" and status["local"]["version"] == "1.1.0"


def test_process_killed_before_pointer_preserves_active_install(board):
    installed(board)
    selected = package(board, "1.1.0")
    publish(board, selected)
    before = (board.home / "current.json").read_bytes()
    script = "import importlib.util,sys,os; s=importlib.util.spec_from_file_location('m',sys.argv[1]); m=importlib.util.module_from_spec(s); s.loader.exec_module(m); m.install(sys.argv[2],sys.argv[3],sys.argv[4],'1.0.0',lambda x:os._exit(17))"
    result = subprocess.run([sys.executable, "-c", script, str(service.ROOT / "tools/mvboard_update.py"), str(board.source), str(board.home), selected["manifest_sha256"]], capture_output=True)
    assert result.returncode == 17
    assert (board.home / "current.json").read_bytes() == before
    service.install(selected["manifest_sha256"], "1.0.0")
    assert board.core.current(board.home)["version"] == "1.1.0"


def test_source_uses_existing_release_reader_and_rejects_http(board, monkeypatch):
    monkeypatch.delenv("MVHUB_MVBOARD_SOURCE")
    calls = []
    monkeypatch.setattr(service.release_update, "install_source", lambda root: calls.append(root) or str(board.source))
    assert service.source() == board.source / "mvboard"
    assert calls == [service.ROOT]
    monkeypatch.setattr(service.release_update, "install_source", lambda root: "https://example.invalid/packages")
    with pytest.raises(ValueError):
        service.source()


@pytest.mark.parametrize("has_default", [True, False])
def test_windows_registration_preserves_existing_default_with_fake_registry(board, monkeypatch, has_default):
    from contextlib import contextmanager
    writes = []
    @contextmanager
    def key(root, name):
        yield (root, name)
    def query(handle, name):
        if not has_default:
            raise FileNotFoundError()
        return ("Other.App", 1)
    registry = SimpleNamespace(HKEY_CURRENT_USER="user", HKEY_CLASSES_ROOT="merged", REG_SZ=1, REG_NONE=0,
                               OpenKey=key, CreateKey=key, QueryValueEx=query,
                               SetValueEx=lambda handle, name, zero, kind, value: writes.append((handle, name, value)))
    monkeypatch.setitem(sys.modules, "winreg", registry)
    calls = []
    monkeypatch.setattr(service.subprocess, "run", lambda *args, **kw: calls.append((args, kw)) or SimpleNamespace(returncode=0))
    entry = {"exe": str(board.home / "app/1.0.0/MV Board.exe"), "icon": str(board.home / "app/1.0.0/MV Board.exe")}
    WINDOWS_INTEGRATE(entry)
    defaults = [value for (root, name), _, value in writes if name == "Software\\Classes\\.mvboard"]
    assert defaults == ([] if has_default else ["MVBoard.Document"])
    assert not any("UserChoice" in handle[1] for handle, _, _ in writes)
    assert calls[0][1]["env"]["MVBOARD_EXE"] == entry["exe"]
    assert any(value == f'"{entry["exe"]}" "%1"' for _, _, value in writes)


def test_integration_and_spawn_failures_preserve_current(board, monkeypatch):
    installed(board)
    before = (board.home / "current.json").read_bytes()
    selected = package(board, "1.1.0")
    publish(board, selected)
    def fail_new(entry):
        if entry["version"] == "1.1.0":
            raise OSError("shortcut failure")
    with pytest.raises(OSError):
        service.install(selected["manifest_sha256"], "1.0.0", integration=fail_new)
    with pytest.raises(OSError):
        service.launch(hub_url="http://127.0.0.1:8030", spawn=lambda *a, **k: (_ for _ in ()).throw(OSError("cannot launch")))
    assert (board.home / "current.json").read_bytes() == before


def test_builder_zip_dot_prefix_and_duplicate_after_normalization(board):
    selected = package(board, entries=[("./", b""), ("./MV Board.exe", b"exe"), ("./resources/app.asar", b"data")])
    publish(board, selected)
    service.install(selected["manifest_sha256"], None)
    assert Path(board.core.current(board.home)["exe"]).name == "MV Board.exe"
    bad = package(board, "1.1.0", entries=[("MV Board.exe", b"exe"), ("./a", b"1"), ("a", b"2")])
    with pytest.raises(ValueError, match="중복"):
        publish(board, bad)


def test_nas_copy_read_interruption_preserves_current(board, monkeypatch):
    installed(board)
    before = (board.home / "current.json").read_bytes()
    selected = package(board, "1.1.0")
    publish(board, selected)
    real_open = Path.open
    class Interrupted:
        def __init__(self, handle):
            self.handle = handle
            self.first = True
        def __enter__(self):
            return self
        def __exit__(self, *args):
            self.handle.close()
        def read(self, size):
            if self.first:
                self.first = False
                return self.handle.read(4)
            raise OSError("NAS disconnected")
    def open_file(path, *args, **kwargs):
        handle = real_open(path, *args, **kwargs)
        return Interrupted(handle) if path.suffix == ".zip" and args == ("rb",) else handle
    monkeypatch.setattr(Path, "open", open_file)
    with pytest.raises(OSError, match="NAS"):
        service.install(selected["manifest_sha256"], "1.0.0")
    assert (board.home / "current.json").read_bytes() == before


def test_launch_breakaway_denial_is_reported_without_retry(board):
    installed(board)
    calls = []
    def denied(*args, **kwargs):
        calls.append(kwargs)
        raise PermissionError("breakaway denied")
    with pytest.raises(PermissionError):
        service.launch(hub_url="http://127.0.0.1:8030", spawn=denied)
    assert len(calls) == 1
    if os.name == "nt":
        assert calls[0]["creationflags"] & 0x01000000


@pytest.mark.parametrize("broken", ["missing", "outside", "malformed", "invalid_exe"])
def test_bad_previous_does_not_block_current_launch_or_update(board, tmp_path, broken):
    import shutil
    installed(board)
    installed(board, "1.1.0")
    path = board.home / "current.json"
    value = board.core.decode(path.read_bytes())
    if broken == "missing":
        shutil.rmtree(board.home / "app/1.0.0")
    elif broken == "outside":
        value["previous"]["exe"] = str(tmp_path / "outside.exe")
        board.core.atomic(path, value)
    elif broken == "invalid_exe":
        value["previous"]["exe"] = None
        board.core.atomic(path, value)
    else:
        value["previous"] = "bad"
        board.core.atomic(path, value)
    assert board.core.current(board.home)["previous"] is None
    assert service.status()["local"] == {"version": "1.1.0", "manifest_sha256": value["manifest_sha256"], "previous_version": None}
    assert service.launch(hub_url="http://127.0.0.1:8030", spawn=lambda *a, **k: None) == {"ok": True}

    before = path.read_bytes()
    with pytest.raises(ValueError):
        service.rollback("1.1.0")
    assert path.read_bytes() == before
    installed(board, "1.2.0")
    assert board.core.current(board.home)["previous"]["version"] == "1.1.0"


@pytest.mark.parametrize("damage", ["missing_exe", "bad_bytes", "bad_pointer", "missing_manifest", "corrupt_manifest",
                                    "bad_pointer_missing_manifest", "bad_pointer_corrupt_manifest"])
def test_reinstall_repairs_in_new_immutable_folder(board, damage):
    selected = installed(board)
    folder = board.home / "app/1.0.0"
    if damage == "missing_exe":
        (folder / "MV Board.exe").unlink()
    elif damage == "bad_bytes":
        (folder / "MV Board.exe").write_bytes(b"quarantined")
    elif damage.endswith("corrupt_manifest"):
        (folder / ".mvboard-manifest.json").write_bytes(b"{")
    elif damage == "bad_pointer":
        (board.home / "current.json").write_bytes(b"{")
    else:
        (folder / ".mvboard-manifest.json").unlink()
    if damage.startswith("bad_pointer_"):
        (board.home / "current.json").write_bytes(b"{")
        before = {p: p.read_bytes() for p in folder.rglob("*") if p.is_file()}
    status = service.status()
    assert status["state"] == "damaged"
    baseline = (status["local"] or {}).get("version")
    service.install(selected["manifest_sha256"], baseline)
    repaired = board.core.current(board.home, True)
    assert repaired["version"] == "1.0.0" and repaired["previous"] is None
    assert folder.is_dir()
    if damage.startswith("bad_pointer_"):
        assert {p: p.read_bytes() for p in folder.rglob("*") if p.is_file()} == before
    if damage != "bad_pointer":
        assert Path(repaired["exe"]).parent.name.startswith("1.0.0-repair-")
    assert service.launch(hub_url="http://127.0.0.1:8030", spawn=lambda *a, **k: None) == {"ok": True}
    folders_before = set((board.home / "app").iterdir())
    service.install(selected["manifest_sha256"], "1.0.0")
    assert board.core.current(board.home)["exe"] == repaired["exe"]
    assert set((board.home / "app").iterdir()) == folders_before


def test_repair_still_checks_zip_hash_and_current_baseline(board):
    selected = installed(board)
    (board.home / "app/1.0.0/MV Board.exe").unlink()
    before = (board.home / "current.json").read_bytes()
    archive = board.source / "versions/1.0.0/MVBoard-1.0.0-win-x64.zip"
    archive.write_bytes(b"not verified")
    with pytest.raises(ValueError):
        service.install(selected["manifest_sha256"], None)
    with pytest.raises(ValueError):
        service.install(selected["manifest_sha256"], "1.0.0")
    assert (board.home / "current.json").read_bytes() == before


def test_local_scope_and_uninstalled_status_never_query_nas_or_powershell(board, monkeypatch):
    def forbidden():
        pytest.fail("local tab waited for NAS or PowerShell")
    monkeypatch.setattr(service, "running_exes", forbidden)
    names = []
    monkeypatch.setattr(service, "board_process_running", lambda name: names.append(name) or True)
    assert service.status()["state"] == "unpublished"
    assert service.status("local")["running"] is None and names == []  # 설치 안 됐으면 확인도 안 함
    installed(board)
    monkeypatch.setattr(service, "source", forbidden)
    monkeypatch.setattr(board.core, "file_hash", lambda *a: pytest.fail("local status hashed app"))
    status = service.status("local")
    assert status["local"]["version"] == "1.0.0" and status["server"] is None
    # Board 탭 라임 표시: 이름만 보는 가벼운 확인 결과를 그대로 준다
    assert status["running"] is True and names == ["MV Board.exe"]


@pytest.mark.skipif(os.name != "nt", reason="Toolhelp 스냅샷은 Windows 전용")
def test_board_process_running_reads_the_real_process_list():
    assert service.board_process_running(Path(sys.executable).name.upper()) is True  # 이 시험 자신(대소문자 무시)
    assert service.board_process_running("mvboard-no-such-process-7f3c.exe") is False


def test_launch_and_status_do_not_take_install_lock_or_hash_on_launch(board, monkeypatch):
    installed(board)
    spawn = []
    with board.core.exclusive_lock(board.home / "install.lock"):
        monkeypatch.setattr(board.core, "exclusive_lock", lambda *a: pytest.fail("read took install lock"))
        service.status()  # 설정 조회는 필요한 무결성 검사만 하고 잠금은 잡지 않는다.
        monkeypatch.setattr(board.core, "file_hash", lambda *a: pytest.fail("launch hashed app"))
        for _ in range(2):
            service.launch(hub_url="http://127.0.0.1:8030", spawn=lambda *a, **k: spawn.append(a))
        service.status("local")
    assert len(spawn) == 2


def test_copy_percentage_is_visible_without_nas_or_process_query(board, monkeypatch):
    selected = package(board, entries=[("MV Board.exe", os.urandom(2 * 1024 * 1024))])
    publish(board, selected)
    original = board.core.atomic
    observed = []
    def track(path, value):
        original(path, value)
        if Path(path).name == "install-progress.json" and value["stage"] == "copying":
            monkeypatch.setattr(service, "source", lambda: pytest.fail("progress queried NAS"))
            monkeypatch.setattr(service, "running_exes", lambda: pytest.fail("progress queried processes"))
            observed.append(service.status())
    monkeypatch.setattr(board.core, "atomic", track)
    service.install(selected["manifest_sha256"], None)
    percentages = [item["progress"]["percent"] for item in observed]
    assert all(item["state"] == "installing" for item in observed)
    assert percentages == sorted(percentages) and percentages[0] == 0 and percentages[-1] == 100
    assert any(0 < value < 100 for value in percentages)
    assert not (board.home / "install-progress.json").exists()


def test_stale_progress_is_not_installing(board, monkeypatch):
    import time
    installed(board)
    board.core.atomic(board.home / "install-progress.json", {"pid": 999999, "at": time.time(), "stage": "copying", "percent": 63})
    monkeypatch.setattr(service, "_process_alive", lambda pid: False)
    assert service.status()["state"] == "up_to_date"


@pytest.mark.parametrize("key", ["exe", "icon"])
def test_damaged_pointer_unc_is_rejected_before_filesystem_access(board, monkeypatch, key):
    installed(board)
    path = board.home / "current.json"
    value = board.core.decode(path.read_bytes())
    value[key] = "\\\\192.0.2.1\\share\\evil.exe"
    board.core.atomic(path, value)
    original = board.core.plain
    def no_unc(path):
        if str(path).startswith("\\\\"):
            pytest.fail("damaged pointer touched NAS")
        return original(path)
    monkeypatch.setattr(board.core, "plain", no_unc)
    assert service.status("local")["state"] == "damaged"


@pytest.mark.parametrize("key", ["exe", "icon"])
def test_damaged_pointer_path_type_is_not_an_unhandled_error(board, key):
    installed(board)
    path = board.home / "current.json"
    value = board.core.decode(path.read_bytes())
    value[key] = None
    board.core.atomic(path, value)
    assert service.status("local")["state"] == "damaged"


@pytest.mark.skipif(os.name != "nt", reason="Windows file sharing violation")
def test_progress_reader_cannot_fail_install_or_leave_buttons_locked(board, monkeypatch):
    selected = package(board)
    publish(board, selected)
    progress = board.home / "install-progress.json"
    original = board.core.atomic
    readers, denied = [], []
    def hold_progress(path, value):
        try:
            original(path, value)
        except PermissionError:
            if Path(path) == progress:
                denied.append(True)
            raise
        if Path(path) == progress and not readers:
            readers.append(progress.open("rb"))
    monkeypatch.setattr(board.core, "atomic", hold_progress)
    try:
        assert service.install(selected["manifest_sha256"], None) == {"ok": True}
        assert denied and progress.exists()  # 읽기 핸들이 교체와 마지막 삭제를 실제로 막았다.
        assert board.core.decode(progress.read_bytes())["stage"] == "done"
        assert not board.core.installation_active(board.home)
        assert service.status()["state"] == "up_to_date"
        assert board.core.current(board.home, True)["version"] == "1.0.0"
    finally:
        for reader in readers:
            reader.close()


def test_progress_io_errors_are_display_only_and_active_memory_is_cleared(board, monkeypatch):
    selected = package(board)
    publish(board, selected)
    original_atomic, original_unlink, original_plain = board.core.atomic, Path.unlink, board.core.plain
    def no_metadata(path):
        if Path(path).name == "install-progress.json":
            raise OSError("display file metadata unavailable")
        return original_plain(path)
    def no_progress(path, value):
        if Path(path).name == "install-progress.json":
            raise OSError("display file unavailable")
        original_atomic(path, value)
    def no_cleanup(path, *args, **kwargs):
        if path.name == "install-progress.json":
            raise OSError("display file cleanup unavailable")
        return original_unlink(path, *args, **kwargs)
    monkeypatch.setattr(board.core, "atomic", no_progress)
    monkeypatch.setattr(board.core, "plain", no_metadata)
    monkeypatch.setattr(Path, "unlink", no_cleanup)
    def integrate(entry):
        assert board.core.installation_active(board.home)
        assert service.status()["state"] == "installing"
        board.integrations.append(entry)
    service.install(selected["manifest_sha256"], None, integration=integrate)
    assert not board.core.installation_active(board.home)
    assert service.status()["state"] == "up_to_date"


def test_progress_read_sharing_violation_is_treated_as_no_progress(board, monkeypatch):
    installed(board)
    original = board.core.read
    def shared_read(path):
        if Path(path).name == "install-progress.json":
            raise PermissionError("progress read sharing violation")
        return original(path)
    monkeypatch.setattr(board.core, "read", shared_read)
    assert service.status()["state"] == "up_to_date"
    with board.core.installation_progress(board.home):
        status = service.status()
        assert status["state"] == "installing" and "progress" not in status
    assert service.status()["state"] == "up_to_date"


def test_idle_hub_ignores_its_own_recent_progress_file(board):
    import time
    installed(board)
    board.core.atomic(board.home / "install-progress.json", {"pid": os.getpid(), "at": time.time(), "stage": "copying", "percent": 63})
    assert service.status()["state"] == "up_to_date"


def test_old_progress_from_another_live_hub_expires(board, monkeypatch):
    import time
    installed(board)
    monkeypatch.setattr(service, "_process_alive", lambda pid: True)
    board.core.atomic(board.home / "install-progress.json", {"pid": os.getpid() + 1, "at": time.time() - 6, "stage": "copying", "percent": 63})
    assert service.status()["state"] == "up_to_date"


@pytest.mark.skipif(os.name != "nt", reason="Windows file sharing violation")
def test_current_pointer_retries_until_launch_reader_closes(board, monkeypatch):
    import threading
    installed(board)
    selected = package(board, "1.1.0")
    publish(board, selected)
    path = board.home / "current.json"
    opened, denied, closed = threading.Event(), threading.Event(), threading.Event()
    def reader():
        try:
            with path.open("rb"):
                opened.set()
                denied.wait(3)
        finally:
            closed.set()
    thread = threading.Thread(target=reader)
    thread.start()
    original = board.core.atomic
    attempts = []
    def replace(path, value):
        if Path(path).name == "current.json":
            attempts.append(True)
        try:
            original(path, value)
        except PermissionError:
            if Path(path).name == "current.json":
                denied.set()
                assert closed.wait(3)
            raise
    monkeypatch.setattr(board.core, "atomic", replace)
    try:
        assert opened.wait(2)
        assert service.install(selected["manifest_sha256"], "1.0.0") == {"ok": True}
        assert denied.is_set() and len(attempts) >= 2
        assert board.core.current(board.home)["version"] == "1.1.0"
    finally:
        denied.set()
        thread.join(3)
    assert not thread.is_alive()


def test_current_pointer_retry_is_bounded_and_preserves_previous_install(board, monkeypatch):
    import time
    installed(board)
    selected = package(board, "1.1.0")
    publish(board, selected)
    before = (board.home / "current.json").read_bytes()
    attempts, sleeps = [], []
    original = board.core.atomic
    def deny(path, value):
        if Path(path).name == "current.json":
            attempts.append(True)
            raise PermissionError("still shared")
        original(path, value)
    monkeypatch.setattr(board.core, "atomic", deny)
    monkeypatch.setattr(board.core, "time", SimpleNamespace(time=time.time, sleep=sleeps.append))
    with pytest.raises(PermissionError):
        service.install(selected["manifest_sha256"], "1.0.0")
    assert len(attempts) == 10 and sleeps == [0.025] * 9
    assert (board.home / "current.json").read_bytes() == before
    assert not board.core.installation_active(board.home)
    assert service.status()["state"] != "installing"


def test_unchanged_full_status_reuses_file_hash_verification(board, monkeypatch):
    installed(board)
    original = board.core.file_hash
    calls = []
    def counted(path):
        calls.append(Path(path))
        return original(path)
    monkeypatch.setattr(board.core, "file_hash", counted)
    assert service.status()["state"] == "up_to_date"
    first = len(calls)
    assert first == 2
    for _ in range(3):
        assert service.status()["state"] == "up_to_date"
    assert len(calls) == first


@pytest.mark.parametrize("change", ["size", "mtime", "content", "receipt", "current", "file_list"])
def test_verification_cache_invalidates_on_pointer_or_file_fingerprint_change(board, monkeypatch, change):
    installed(board)
    original = board.core.file_hash
    calls = []
    def counted(path):
        calls.append(Path(path))
        return original(path)
    monkeypatch.setattr(board.core, "file_hash", counted)
    assert service.status()["state"] == "up_to_date"
    exe = board.home / "app/1.0.0/MV Board.exe"
    receipt = exe.parent / ".mvboard-files.json"
    if change == "size":
        exe.write_bytes(exe.read_bytes() + b"x")
    elif change == "mtime":
        info = exe.stat()
        os.utime(exe, ns=(info.st_atime_ns, info.st_mtime_ns + 1000000))
    elif change == "content":
        info = exe.stat()
        data = exe.read_bytes()
        exe.write_bytes(bytes([data[0] ^ 1]) + data[1:])
        os.utime(exe, ns=(info.st_atime_ns, info.st_mtime_ns + 1000000))
    elif change == "receipt":
        receipt.write_bytes(receipt.read_bytes() + b" ")
    elif change == "current":
        path = board.home / "current.json"
        value = board.core.decode(path.read_bytes())
        value["installed_at"] += " changed"
        board.core.atomic(path, value)
    else:
        extra = exe.parent / "extra.dat"
        extra.write_bytes(b"extra")
        value = board.core.decode(receipt.read_bytes())
        value[extra.name] = original(extra)
        board.core.atomic(receipt, value)
    count = len(calls)
    result = service.status()
    assert len(calls) > count
    assert result["state"] == ("damaged" if change in ("size", "content") else "up_to_date")


def test_cached_verification_does_not_hide_missing_files(board):
    installed(board)
    assert service.status()["state"] == "up_to_date"
    (board.home / "app/1.0.0/resources/app.asar").unlink()
    assert service.status()["state"] == "damaged"


def test_files_changed_during_hash_are_not_cached(board, monkeypatch):
    installed(board)
    original = board.core.file_hash
    changed = False
    calls = []
    def change_during_hash(path):
        nonlocal changed
        calls.append(Path(path))
        result = original(path)
        if not changed and Path(path).name == "MV Board.exe":
            changed = True
            info = Path(path).stat()
            os.utime(path, ns=(info.st_atime_ns, info.st_mtime_ns + 1000000))
        return result
    monkeypatch.setattr(board.core, "file_hash", change_during_hash)
    assert service.status()["state"] == "damaged"
    count = len(calls)
    assert service.status()["state"] == "up_to_date"
    assert len(calls) > count
    count = len(calls)
    assert service.status()["state"] == "up_to_date" and len(calls) == count


def test_source_status_reads_only_publication_metadata(board, monkeypatch):
    selected = installed(board)
    monkeypatch.setattr(service, "home", lambda: pytest.fail("source read local installation"))
    monkeypatch.setattr(service, "running_exes", lambda: pytest.fail("source queried PowerShell"))
    monkeypatch.setattr(service, "_verify_installation", lambda *a: pytest.fail("source verified app bytes"))
    monkeypatch.setattr(board.core, "file_hash", lambda *a: pytest.fail("source hashed package"))
    monkeypatch.setattr(board.core, "verify_package", lambda *a: pytest.fail("source read ZIP"))
    status = service.status("source")
    assert status["server"] == selected and status["local"] is None and status["running"] is None


def test_unchanged_progress_heartbeat_keeps_other_hub_installing(board, monkeypatch):
    import threading
    installed(board)
    original = board.core.atomic
    beats, refreshed = [], threading.Event()
    def observe(path, value):
        original(path, value)
        if Path(path).name == "install-progress.json" and (value["stage"], value["percent"]) == ("checking", 100):
            beats.append(value["at"])
            if len(beats) >= 4:
                refreshed.set()
    monkeypatch.setattr(board.core, "atomic", observe)
    owner_pid = os.getpid()
    other_os = SimpleNamespace(**vars(os))
    other_os.getpid = lambda: owner_pid + 1
    other_core = SimpleNamespace(**vars(board.core))
    other_core.installation_active = lambda home: False
    monkeypatch.setattr(service, "os", other_os)
    monkeypatch.setattr(service, "core", lambda: other_core)
    monkeypatch.setattr(service, "_process_alive", lambda pid: pid == owner_pid)
    with board.core.installation_progress(board.home) as update:
        update("checking", 100)
        assert refreshed.wait(9)
        assert beats[-1] - beats[0] >= 5
        assert beats == sorted(set(beats))
        status = service.status()
        assert status["state"] == "installing" and status["progress"] == {"stage": "checking", "percent": 100}
    assert not any(thread.name == "mvboard-progress" for thread in threading.enumerate())


def test_heartbeat_write_failure_does_not_escape_or_leave_thread(board, monkeypatch):
    import threading
    installed(board)
    original = board.core.atomic
    failed = threading.Event()
    def fail_heartbeat(path, value):
        if Path(path).name == "install-progress.json" and threading.current_thread().name == "mvboard-progress":
            failed.set()
            raise OSError("heartbeat write sharing violation")
        original(path, value)
    monkeypatch.setattr(board.core, "atomic", fail_heartbeat)
    with board.core.installation_progress(board.home) as update:
        update("checking", 100)
        assert failed.wait(4)
        assert service.status()["state"] == "installing"
    assert not board.core.installation_active(board.home)
    assert not any(thread.name == "mvboard-progress" for thread in threading.enumerate())
    assert service.status()["state"] == "up_to_date"


def test_heartbeat_start_failure_does_not_fail_install(board, monkeypatch):
    selected = package(board)
    publish(board, selected)
    class CannotStart:
        ident = None
        def __init__(self, **kwargs):
            pass
        def start(self):
            raise RuntimeError("cannot start display thread")
    monkeypatch.setattr(board.core.threading, "Thread", CannotStart)
    assert service.install(selected["manifest_sha256"], None) == {"ok": True}
    assert not board.core.installation_active(board.home)


@pytest.mark.parametrize("scope", ["source", "full"])
@pytest.mark.parametrize("problem", ["missing_parent", "network", "denied"])
def test_unreachable_release_parent_is_unavailable(board, monkeypatch, scope, problem):
    selected = installed(board)
    target = board.source.parent / "absent" / "mvboard" if problem == "missing_parent" else board.source
    monkeypatch.setenv("MVHUB_MVBOARD_SOURCE", str(target))
    if problem != "missing_parent":
        original_read, original_scan = board.core.read, board.core.os.scandir
        failure = FileNotFoundError(2, "network path unavailable") if problem == "network" else PermissionError(13, "access denied")
        if problem == "network":
            failure.winerror = 53
        def missing_pointer(path):
            if Path(path) == target / "published.json":
                raise failure
            return original_read(path)
        def unreachable_parent(path):
            if Path(path) == target.parent:
                raise failure
            return original_scan(path)
        monkeypatch.setattr(board.core, "read", missing_pointer)
        monkeypatch.setattr(board.core.os, "scandir", unreachable_parent)
    result = service.status(scope)
    assert result["state"] == "unavailable" and result["server"] is None
    if scope == "full":
        assert result["local"]["manifest_sha256"] == selected["manifest_sha256"]


@pytest.mark.parametrize("scope", ["source", "full"])
@pytest.mark.parametrize("board_folder_exists", [True, False])
def test_reachable_release_without_publication_is_unpublished(board, monkeypatch, scope, board_folder_exists):
    if not board_folder_exists:
        monkeypatch.setenv("MVHUB_MVBOARD_SOURCE", str(board.source.parent / "not-yet-created"))
    assert service.status(scope)["state"] == "unpublished"


def test_local_status_returns_manifest_reference_without_hashing(board, monkeypatch):
    selected = installed(board)
    monkeypatch.setattr(board.core, "file_hash", lambda *a: pytest.fail("local status hashed app files"))
    assert service.status("local")["local"] == {**selected, "previous_version": None}


@pytest.mark.parametrize("failures", [2, 10])
def test_progress_cleanup_retries_and_done_is_ignored_by_other_hub(board, monkeypatch, failures):
    installed(board)
    progress = board.home / "install-progress.json"
    original = Path.unlink
    attempts, sleeps = [], []
    def busy_reader(path, *args, **kwargs):
        if path == progress:
            attempts.append(path)
            if len(attempts) <= failures:
                raise PermissionError(13, "sharing violation")
        return original(path, *args, **kwargs)
    monkeypatch.setattr(Path, "unlink", busy_reader)
    monkeypatch.setattr(board.core, "time", SimpleNamespace(time=service.time.time, sleep=sleeps.append))
    with board.core.installation_progress(board.home):
        pass
    assert len(attempts) == min(failures + 1, 10)
    assert sleeps == [0.025] * min(failures, 9)
    if failures < 10:
        assert not progress.exists()
    else:
        assert board.core.decode(progress.read_bytes())["stage"] == "done"
        owner_pid = os.getpid()
        other_os = SimpleNamespace(**vars(os))
        other_os.getpid = lambda: owner_pid + 1
        monkeypatch.setattr(service, "os", other_os)
        monkeypatch.setattr(service, "_process_alive", lambda pid: pid == owner_pid)
    assert service.status()["state"] == "up_to_date"
    assert not board.core.installation_active(board.home)


def test_indicator_never_takes_process_snapshot(board, monkeypatch):
    monkeypatch.setattr(service, "process_ids", lambda *_: pytest.fail("Toolhelp"))
    monkeypatch.setattr(service.app_windows, "visible_windows_by_exe", lambda _: [])
    assert service.status("local", indicator=True)["window_visible"] is False
    installed(board)
    for windows, expected in ((None, None), ([(1, 2)], True), ([], False)):
        monkeypatch.setattr(service.app_windows, "visible_windows_by_exe", lambda _: windows)
        status = service.status("local", indicator=True)
        assert status["window_visible"] is expected and status["running"] is None


def test_front_uses_window_owners(monkeypatch):
    from types import SimpleNamespace
    seen = []
    monkeypatch.setattr(service, "process_ids", lambda *_: pytest.fail("Toolhelp"))
    monkeypatch.setattr(service.app_windows, "Win32", lambda: SimpleNamespace(foreground=lambda: 99))
    monkeypatch.setattr(service.app_windows, "visible_windows_by_exe", lambda *_: [(10, 20)])
    monkeypatch.setattr(service.app_windows, "bring_forward", lambda title, pids, clicked, api: seen.append((pids(), clicked)))
    monkeypatch.setattr(service.threading, "Thread", lambda target, **kw: SimpleNamespace(start=target))
    service.bring_board_forward("MV Board.exe")
    assert seen == [({20}, 99)]


@pytest.mark.parametrize("failure", ["shortcut", "registration", "cancel", "pointer", "interrupted", "committed"])
def test_first_activation_restores_registration(board, monkeypatch, failure):
    selected = package(board)
    publish(board, selected)
    old = {"shortcut": "other", "default": "other", "UserChoice": "untouched"}
    state = dict(old)
    class Registration:
        def snapshot(self):
            return dict(state)
        def restore(self, before):
            if failure in ("interrupted", "committed") and blocked:
                raise OSError("interrupted cleanup")
            state.clear()
            state.update(before)
        def __call__(self, entry):
            state["shortcut"] = entry["exe"]
            if failure == "shortcut":
                raise OSError("shortcut")
            state["command"] = entry["exe"]
            if failure in ("registration", "interrupted"):
                raise OSError("registration")
    registration = Registration()
    blocked = True
    replace = board.core.replace_current
    def pointer(home, value):
        if failure == "committed":
            replace(home, value)
        raise OSError("pointer")
    monkeypatch.setattr(board.core, "replace_current", pointer)
    with pytest.raises((OSError, ValueError)):
        service.install(selected["manifest_sha256"], None, integration=registration,
                        cancelled=lambda: failure == "cancel" and "command" in state)
    if failure in ("interrupted", "committed"):
        blocked = False
        with pytest.raises(ValueError):
            service.install(selected["manifest_sha256"], "stale", integration=registration)
    if failure == "committed":
        assert state["command"] == board.core.current(board.home)["exe"]
    else:
        assert state == old
        assert board.core.current(board.home) is None


@pytest.mark.parametrize("missing", ["manifest", "pointer"])
def test_one_remaining_identity_cannot_authorize_different_release(board, missing):
    installed(board)
    folder = board.home / "app/1.0.0"
    if missing == "manifest":
        (folder / ".mvboard-manifest.json").unlink()
    else:
        (board.home / "current.json").unlink()
    changed = package(board, entries=[("MV Board.exe", b"changed")])
    publish(board, changed)
    with pytest.raises(ValueError):
        service.install(changed["manifest_sha256"], "1.0.0" if missing == "manifest" else None)


@pytest.mark.skipif(os.name != "nt", reason="Windows")
def test_shortcut_allows_redirected_programs_but_not_linked_file(tmp_path, monkeypatch):
    import ctypes
    programs = tmp_path / "Programs"
    programs.mkdir()
    redirected = tmp_path / "Redirected"
    subprocess.run(["cmd.exe", "/c", "mklink", "/J", str(redirected), str(programs)], check=True)
    def locate(_window, _folder, _token, _flags, path):
        path.value = str(redirected)
        return 0
    monkeypatch.setattr(ctypes.windll.shell32, "SHGetFolderPathW", locate)
    shortcut = programs / "MV Board.lnk"
    shortcut.write_bytes(b"previous")
    assert service.core().read(service._shortcut_path()) == b"previous"
    monkeypatch.setattr(Path, "is_symlink", lambda path: path == shortcut)
    with pytest.raises(ValueError, match="링크"):
        service._shortcut_path()


@pytest.mark.parametrize("failed_step", range(6))
def test_windows_partial_registration_restores_original_values(board, monkeypatch, failed_step):
    from contextlib import contextmanager

    shortcut = board.home.parent / "test.lnk"
    if failed_step % 2:
        shortcut.write_bytes(b"previous")
    monkeypatch.setattr(service, "_shortcut_path", lambda: shortcut)
    original = {r"Software\Classes\MVBoard.Document": {"": ("old", 1), "extra": ("untouched", 1)},
                r"Software\Classes\.mvboard\OpenWithProgids": {"MVBoard.Document": (b"old", 3)},
                r"Software\Classes\.mvboard": {"other": ("untouched", 1)}}
    values = {key: dict(row) for key, row in original.items()}
    writes = []

    @contextmanager
    def create(root, key):
        assert root == "user" and "UserChoice" not in key
        values.setdefault(key, {})
        yield key

    @contextmanager
    def opened(root, key, *args):
        assert "UserChoice" not in key
        if root == "merged" or key not in values:
            raise FileNotFoundError()
        yield key

    def query(key, name):
        if name not in values[key]:
            raise FileNotFoundError()
        return values[key][name]

    def write(key, name, _, kind, data):
        writes.append(key)
        values[key][name] = (data, kind)
        if len(writes) == failed_step:
            raise OSError("interrupted")

    registry = SimpleNamespace(HKEY_CURRENT_USER="user", HKEY_CLASSES_ROOT="merged", REG_SZ=1,
        REG_NONE=0, KEY_READ=1, KEY_SET_VALUE=2, OpenKey=opened, CreateKey=create, QueryValueEx=query,
        SetValueEx=write, DeleteValue=lambda key, name: values[key].pop(name, None),
        QueryInfoKey=lambda key: (0, len(values[key]), 0), DeleteKey=lambda root, key: values.pop(key))
    monkeypatch.setitem(sys.modules, "winreg", registry)
    def link(*args, **kwargs):
        shortcut.write_bytes(b"installed")
        return SimpleNamespace(returncode=int(failed_step == 0))
    monkeypatch.setattr(service.subprocess, "run", link)
    selected = package(board)
    publish(board, selected)
    with pytest.raises((OSError, ValueError)):
        service.install(selected["manifest_sha256"], None, integration=WINDOWS_INTEGRATE)
    assert values == original
    assert (shortcut.read_bytes() if shortcut.exists() else None) == (b"previous" if failed_step % 2 else None)
