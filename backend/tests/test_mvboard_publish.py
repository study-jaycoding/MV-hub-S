from pathlib import Path
import sys
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from mvboard_helpers import board, installed, package, publish
from app.services import mvboard_install as service

sys.path.insert(0, str(service.ROOT / "tools"))
from server_console import mvboard_stage, ui, server_api


def test_publication_compare_and_swap_and_server_rollback(board):
    first = installed(board)
    local_before = (board.home / "current.json").read_bytes()
    view = board.core.publication_view(board.source)
    second = package(board, "1.1.0")
    publish(board, second)
    with pytest.raises(ValueError, match="기준"):
        board.core.publish(board.source, first, view["token"], "test")
    board.core.publish(board.source, None, board.core.pointer_token(board.source), "test", rollback=True)
    assert board.core.published(board.source) == first
    assert (board.home / "current.json").read_bytes() == local_before


def test_console_missing_release_parent_is_error_not_empty_publication(board, monkeypatch):
    inst = SimpleNamespace(root=service.ROOT)
    assert not mvboard_stage.view(inst)["error"]
    monkeypatch.setenv("MVHUB_MVBOARD_SOURCE", str(board.source.parent / "absent" / "mvboard"))
    assert mvboard_stage.view(inst)["error"]


def test_only_valid_candidates_are_shown_and_lock_blocks_publish(board):
    first = package(board)
    bad = package(board, "1.1.0")
    (board.source / "versions/1.1.0/MVBoard-1.1.0-win-x64.zip").write_bytes(b"corrupt")
    (board.source / "versions/invalid").mkdir()
    assert [row["version"] for row in board.core.publication_view(board.source)["rows"]] == ["1.1.0", "1.0.0"]
    with pytest.raises(ValueError):
        publish(board, bad)  # ZIP 검사는 목록 조회가 아니라 공개 직전에 한다.
    with board.core.exclusive_lock(board.source / "publish.lock"):
        with pytest.raises(ValueError):
            publish(board, first)
    assert not (board.source / "published.json").exists()


def test_bad_publication_pointer_is_never_overwritten(board):
    selected = package(board)
    (board.source / "published.json").write_bytes(b"{")
    with pytest.raises(ValueError):
        publish(board, selected)
    assert (board.source / "published.json").read_bytes() == b"{"


def test_console_uses_frozen_source_and_validated_manifest(board, monkeypatch):
    inst = SimpleNamespace(root=service.ROOT)
    selected = package(board)
    view = mvboard_stage.view(inst)
    mvboard_stage.publish(inst, selected, view, "admin")
    assert board.core.published(board.source) == selected
    monkeypatch.setenv("MVHUB_MVBOARD_SOURCE", str(board.source / "different"))
    with pytest.raises(ValueError, match="위치"):
        mvboard_stage.publish(inst, selected, view, "admin")


def console(board):
    app = ui.App.__new__(ui.App)
    app.inst = SimpleNamespace(root=service.ROOT)
    app.session = SimpleNamespace(server="http://127.0.0.1:1", token="fake", email="admin@test")
    app.stop = ui.threading.Event()
    app._put = Mock()
    return app


def test_console_mutation_requires_admin_session_and_runs_before_publish(board, monkeypatch):
    app = console(board)
    row = package(board)
    snapshot = mvboard_stage.view(app.inst)
    called = []
    def authorize(server, token):
        assert not (board.source / "published.json").exists()
        called.append((server, token))
    monkeypatch.setattr(server_api, "read_intake", authorize)
    app._mvboard_worker("publish", row, snapshot, app.session)
    assert called and board.core.published(board.source) == row
    assert not app._put.call_args.args[0][2]["error"]
    stale = SimpleNamespace(server="http://127.0.0.1:1", token="fake", email="old@test")
    app._mvboard_worker("publish", row, snapshot, stale)
    assert app._put.call_args.args[0][2]["error"]


def test_console_expired_or_switched_session_does_not_publish(board, monkeypatch):
    app = console(board)
    row = package(board)
    snapshot = mvboard_stage.view(app.inst)
    monkeypatch.setattr(server_api, "read_intake", Mock(side_effect=server_api.AuthExpired("다시 로그인하세요")))
    app._mvboard_worker("publish", row, snapshot, app.session)
    assert app._put.call_args.args[0][2]["auth_expired"]
    assert not (board.source / "published.json").exists()
    def switch(*args):
        app.session = None
    monkeypatch.setattr(server_api, "read_intake", switch)
    old = app.session
    app._mvboard_worker("publish", row, snapshot, old)
    assert not (board.source / "published.json").exists()


def test_console_discards_results_from_previous_session(board):
    app = console(board)
    app.mvboard_buttons = [Mock(), Mock(), Mock()]
    app.mvboard_tree = Mock()
    app.mvboard_note = Mock()
    app._mvboard_selection = Mock()
    app._on_mvboard_result(object(), {"view": {"rows": []}, "error": "", "note": "old"})
    app.mvboard_tree.delete.assert_not_called()
    app.mvboard_note.configure.assert_not_called()
    assert app.mvboard_busy is False


def test_publish_manifest_changed_since_candidate_view_is_rejected(board):
    selected = package(board)
    snapshot = board.core.publication_view(board.source)
    package(board, entries=[("MV Board.exe", b"different")])
    with pytest.raises(ValueError):
        board.core.publish(board.source, selected, snapshot["token"], "test")
    assert not (board.source / "published.json").exists()


def test_logout_during_candidate_verification_blocks_final_write(board, monkeypatch):
    app = console(board)
    row = package(board)
    snapshot = mvboard_stage.view(app.inst)
    module = mvboard_stage.updater(app.inst.root)
    verify = module.verify_package
    def logout_during_verify(*args):
        verify(*args)
        app.session = None
    monkeypatch.setattr(module, "verify_package", logout_during_verify)
    monkeypatch.setattr(server_api, "read_intake", lambda *args: None)
    session = app.session
    app._mvboard_worker("publish", row, snapshot, session)
    assert not (board.source / "published.json").exists()
    assert app._put.call_args.args[0][2]["error"]


def test_candidate_list_reads_only_manifests_and_sorts_numbers(board, monkeypatch):
    import datetime
    import os
    for ver in ("1.9.0", "1.10.0", "2.0.0"):
        package(board, ver)
    stamp = 1796890000
    os.utime(board.source / "versions/1.10.0/manifest.json", (stamp, stamp))
    monkeypatch.setattr(board.core, "verify_package", lambda *a: pytest.fail("listing read ZIP"))
    monkeypatch.setattr(board.core, "file_hash", lambda *a: pytest.fail("listing hashed ZIP"))
    rows = board.core.publication_view(board.source)["rows"]
    assert [row["version"] for row in rows] == ["2.0.0", "1.10.0", "1.9.0"]
    assert rows[1]["uploaded_at"] == datetime.datetime.fromtimestamp(stamp).strftime("%Y-%m-%d %H:%M")


def test_console_candidate_row_includes_uploaded_date(board):
    app = console(board)
    app.mvboard_buttons = [Mock(), Mock(), Mock()]
    app.mvboard_tree, app.mvboard_source, app.mvboard_note = Mock(), Mock(), Mock()
    app.mvboard_tree.get_children.return_value = ()
    app._mvboard_selection = Mock()
    row = {"version": "1.10.0", "uploaded_at": "2026-12-10 12:30", "size": 1024 ** 2, "state": "후보"}
    app._on_mvboard_result(app.session, {"view": {"rows": [row], "source": str(board.source)}, "error": "", "note": "ready"})
    assert app.mvboard_tree.insert.call_args.kwargs["values"] == ("1.10.0", "2026-12-10 12:30", "1.0 MB", "통과", "후보")


def test_handoff_has_frontmatter_and_records_final_3d_decision():
    path = next((service.ROOT / "docs/status").glob("MVBoard_Hub_*2026-12-10.md"))
    text = path.read_text(encoding="utf-8")
    assert text.startswith("---\n") and "status: active\n" in text.split("---", 2)[1]
    assert "MV Hub로는 그림·영상·소리만, 3D는 넣지 않음" in text
    assert "Jay 결정 대기" not in text


@pytest.mark.parametrize("closing", [False, True])
def test_board_completion_retries_until_stopped(board, closing):
    app = console(board)
    def enqueue(item):
        if closing:
            app.stop.set()
        return app._put.call_count == 3
    app._put.side_effect = enqueue
    app._mvboard_worker("view", None, {}, app.session)
    assert app._put.call_count == (1 if closing else 3)
    assert all(call.args == app._put.call_args.args for call in app._put.call_args_list)


def test_zip_receipt_size_matches_installation(board, monkeypatch):
    files = ["MV Board.exe", "폴더/" + "한글"*80 + ".txt"]
    entries = [("./폴더/", b"")] + [("./"+name, b"file") for name in files]
    selected = package(board, entries=entries)
    size = len(board.core._io._bytes({name: "0"*64 for name in files}))
    monkeypatch.setattr(board.core, "MAX_JSON", size-1)
    with pytest.raises(ValueError, match="확인 정보"):
        publish(board, selected)
    monkeypatch.setattr(board.core, "MAX_JSON", size)
    publish(board, selected)
    service.install(selected["manifest_sha256"], None)
    assert (board.home / "app/1.0.0/.mvboard-files.json").stat().st_size == size


@pytest.mark.parametrize("delta", [-1, 0, 1])
def test_zip_receipt_one_mib_boundary(delta):
    import zipfile
    from app.services.mvboard_install import core
    module = core()
    names = {module.EXE_NAME: "0"*64}
    for i in range(5000):
        names[f"{i:05d}/" + "한"*40] = "0"*64
    names["a"] = "0"*64
    padding = module.MAX_JSON + delta - len(module._io._bytes(names))
    names["a"*(padding+1)] = names.pop("a")
    assert len(module._io._bytes(names)) == module.MAX_JSON + delta
    entries = [zipfile.ZipInfo(name) for name in names]
    archive = SimpleNamespace(infolist=lambda: entries)
    if delta > 0:
        with pytest.raises(ValueError, match="확인 정보"):
            module.zip_entries(archive)
    else:
        assert len(module.zip_entries(archive)) == len(entries)
