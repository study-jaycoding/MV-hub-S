"""R9 DB-2 — 기존 계정 DB 멱등 마이그레이션과 전환 공개 순서 계약."""

from __future__ import annotations

import sqlite3
import threading
from contextlib import closing
from pathlib import Path

import pytest
from fastapi import Request

from app import active_account, config, db
from app.routers import publish


EMAIL = "db2@example.com"
UID = "db2-uid"


@pytest.fixture
def isolated_accounts(tmp_path, monkeypatch):
    """실제 active.json·레거시 DB 와 분리된 로컬 계정 환경."""
    data_dir = tmp_path / "data"
    token = active_account.set_override(None)
    monkeypatch.delenv("CONTENT_HUB_DB", raising=False)
    monkeypatch.setattr(config, "AUTH_ENABLED", False)
    monkeypatch.setattr(config, "DATA_DIR", data_dir)
    monkeypatch.setattr(db, "DEFAULT_DB_PATH", data_dir / "db" / "content_hub.db")
    monkeypatch.setattr(db, "_LEGACY_DB_PATH", tmp_path / "missing-legacy.db")
    monkeypatch.setattr(active_account, "_POINTER", data_dir / "active.json")
    monkeypatch.setattr(active_account, "_cache", [False, None])
    monkeypatch.setattr(publish, "AUTH_ENABLED", False)
    monkeypatch.setattr(publish.agent_signals.agent_signals, "signal", lambda *_args: None)
    db.flush_pool()
    try:
        yield
    finally:
        db.flush_pool()
        active_account.reset_override(token)


def _create_legacy_account_db(path: Path) -> None:
    """초기 generation 스키마만 있고 후대 테이블·컬럼·기본 worker 가 없는 DB."""
    path.parent.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(path) as conn:
        conn.executescript(
            """
            CREATE TABLE worker (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                account_type TEXT NOT NULL DEFAULT 'personal'
            );
            CREATE TABLE generation (
                id TEXT PRIMARY KEY,
                worker_id TEXT NOT NULL REFERENCES worker(id),
                prompt TEXT NOT NULL,
                model TEXT,
                params TEXT,
                color TEXT,
                status TEXT NOT NULL DEFAULT 'pending',
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            INSERT INTO worker(id, name, account_type)
            VALUES('legacy-worker', 'Legacy Worker', 'personal');
            INSERT INTO generation(id, worker_id, prompt, status)
            VALUES('legacy-generation', 'legacy-worker', 'keep me', 'done');
            """
        )


def _schema(path: Path) -> dict[str, set[str]]:
    with sqlite3.connect(path) as conn:
        tables = {
            row[0]
            for row in conn.execute(
                "SELECT name FROM sqlite_master "
                "WHERE type='table' AND name NOT LIKE 'sqlite_%'"
            )
        }
        return {
            table: {row[1] for row in conn.execute(f'PRAGMA table_info("{table}")')}
            for table in tables
        }


def test_legacy_owner_excludes_uuid_synced_rows(tmp_path):
    path = tmp_path / "owner.db"
    with closing(sqlite3.connect(path, isolation_level=None)) as conn:
        conn.execute("CREATE TABLE app_setting(key, value)")
        conn.execute("CREATE TABLE generation(id, job_id, creator_uid)")
        conn.execute("INSERT INTO generation VALUES('same','same','ignored')")
        conn.execute("INSERT INTO generation VALUES('uuid','job','other')")
        assert db._legacy_owner(path) == "other"  # origin 열 이전
        conn.execute("ALTER TABLE generation ADD COLUMN origin TEXT")
        assert db._legacy_owner(path) == "other"  # NULL 백필 전
        conn.execute("UPDATE generation SET origin='synced' WHERE id='uuid'")
        assert db._legacy_owner(path) is None
        conn.execute("INSERT INTO generation VALUES('local','j2','owner','local')")
        assert db._legacy_owner(path) == "owner"
        conn.execute("INSERT INTO app_setting VALUES('my_creator_uid','configured')")
        assert db._legacy_owner(path) == "configured"


def test_legacy_owner_ambiguous_preserves_original(isolated_accounts, capsys):
    legacy = db.DEFAULT_DB_PATH
    _create_legacy_account_db(legacy)
    with closing(sqlite3.connect(legacy, isolation_level=None)) as conn:
        conn.execute("CREATE TABLE app_setting(key TEXT PRIMARY KEY, value TEXT)")
        conn.execute("ALTER TABLE generation ADD COLUMN job_id TEXT")
        conn.execute("ALTER TABLE generation ADD COLUMN creator_uid TEXT")
        conn.execute("UPDATE generation SET job_id='j1', creator_uid=?", (UID,))
        conn.execute("INSERT INTO generation(id, worker_id, prompt, job_id, creator_uid) "
                     "VALUES('g2','legacy-worker','second','j2',?)", (UID,))
        assert db._legacy_owner(legacy) == UID
        conn.execute("INSERT INTO generation(id, worker_id, prompt, job_id, creator_uid) "
                     "VALUES('g3','legacy-worker','third','j3','second-owner')")
        assert db._legacy_owner(legacy) is None
        conn.execute("ALTER TABLE generation ADD COLUMN origin TEXT")
        conn.execute("UPDATE generation SET origin='' WHERE id='g3'")
    capsys.readouterr()
    account = db.ensure_account_db(EMAIL, UID)
    log = capsys.readouterr().out
    assert "[migrate]" in log and UID not in log and "second-owner" not in log
    with closing(sqlite3.connect(account)) as conn:
        assert conn.execute("SELECT COUNT(*) FROM generation").fetchone()[0] == 0
    with closing(sqlite3.connect(legacy, isolation_level=None)) as conn:
        assert conn.execute("SELECT COUNT(*) FROM generation").fetchone()[0] == 3
        conn.execute("INSERT INTO app_setting VALUES('my_creator_uid', ?)", (UID,))
        assert db._legacy_owner(legacy) == UID


@pytest.fixture
def legacy_set(isolated_accounts):
    legacy = db.DEFAULT_DB_PATH
    _create_legacy_account_db(legacy)
    with closing(sqlite3.connect(legacy, isolation_level=None)) as conn:
        conn.execute("CREATE TABLE app_setting(key TEXT PRIMARY KEY, value TEXT)")
        conn.execute("INSERT INTO app_setting VALUES('my_creator_uid', ?)", (UID,))
    with closing(sqlite3.connect(legacy.with_name("content_hub_trash.db"), isolation_level=None)) as conn:
        conn.execute("CREATE TABLE trashed(id TEXT PRIMARY KEY)")
        conn.execute("INSERT INTO trashed VALUES('saved')")
    (config.DATA_DIR / "asset_mounts.json").write_bytes(b"not-json\xff")
    return active_account.account_db_path(EMAIL)


def _assert_retry(path):
    assert not path.exists()
    assert not any(p.is_dir() for p in path.parent.iterdir())
    assert db.ensure_account_db(EMAIL, UID) == path
    with closing(sqlite3.connect(path)) as conn:
        assert conn.execute("SELECT prompt FROM generation").fetchone() == ("keep me",)
    with closing(sqlite3.connect(path.with_name("content_hub_trash.db"))) as conn:
        assert conn.execute("SELECT id FROM trashed").fetchone() == ("saved",)
    assert path.with_name("asset_mounts.json").read_bytes() == b"not-json\xff"


@pytest.mark.parametrize("member", ["content_hub.db", "content_hub_trash.db"])
def test_legacy_account_copy_failure_retries(legacy_set, monkeypatch, member):
    original = sqlite3.connect

    class Interrupted(sqlite3.Connection):
        def backup(self, target, **kwargs):
            super().backup(target, **kwargs)
            if Path(target.execute("PRAGMA database_list").fetchone()[2]).name == member:
                raise sqlite3.OperationalError("copy interrupted")

    with monkeypatch.context() as patch:
        patch.setattr(sqlite3, "connect", lambda *a, **kw: original(*a, factory=Interrupted, **kw))
        with pytest.raises(sqlite3.OperationalError, match="copy interrupted"):
            db.ensure_account_db(EMAIL, UID)
    assert not list(legacy_set.parent.iterdir())
    _assert_retry(legacy_set)


@pytest.mark.parametrize("failure", ["copy", "content_hub_trash.db", "asset_mounts.json", "content_hub.db"])
def test_legacy_mount_or_replace_failure_retries(legacy_set, monkeypatch, failure):
    real_replace = db.os.replace
    published = []

    def replace(src, dst):
        if Path(dst).parent == legacy_set.parent:
            if Path(dst).name == failure:
                raise PermissionError("locked")
            published.append(Path(dst).name)
        return real_replace(src, dst)

    def fail_copy(*args):
        raise PermissionError("locked")

    with monkeypatch.context() as patch:
        if failure == "copy":
            patch.setattr(db.shutil, "copy2", fail_copy)
        patch.setattr(db.os, "replace", replace)
        with pytest.raises(PermissionError, match="locked"):
            db.ensure_account_db(EMAIL, UID)
    order = ["content_hub_trash.db", "asset_mounts.json", "content_hub.db"]
    assert published == ([] if failure == "copy" else order[:order.index(failure)])
    _assert_retry(legacy_set)
    assert not list(legacy_set.parent.glob("*.before-migrate-*"))


def test_legacy_copy_failure_reaches_login_without_switch(legacy_set, monkeypatch):
    active_account.set_active("old@example.com", "old")
    monkeypatch.setattr(publish, "_http_json", lambda *a, **kw: (200, {"token": "test", "account": {"creator_uid": UID}}))
    monkeypatch.setattr(publish, "_save_shared_session", lambda **kw: pytest.fail("session published"))

    def fail_copy(*args):
        raise PermissionError("mount copy")

    monkeypatch.setattr(db.shutil, "copy2", fail_copy)
    body = publish.SharedLoginIn(email=EMAIL, password="test", url="http://example.invalid")
    request = Request({"type": "http", "client": ("127.0.0.1", 40000), "headers": []})
    with pytest.raises(PermissionError, match="mount copy"):
        publish.shared_server_login(body, request)
    assert active_account.account_key() == "old@example.com"
    assert not legacy_set.exists()


def test_legacy_cleanup_only_after_success(legacy_set, monkeypatch):
    root = legacy_set.parent
    stale = root / ".migrate-interrupted"
    stale.mkdir(parents=True)
    (stale / "content_hub.db").write_bytes(b"incomplete")
    keep = root / ".migrate-not-a-folder"
    keep.write_bytes(b"keep")
    other = root / "unrelated"
    other.mkdir()
    marker = other / "keep"
    marker.write_bytes(b"keep")
    link = root / ".migrate-link"
    try:
        link.symlink_to(other, target_is_directory=True)
    except OSError:  # Windows에서 링크 생성 권한이 없어도 링크 판정 분기는 검사한다.
        link.mkdir()
        is_symlink = Path.is_symlink
        monkeypatch.setattr(Path, "is_symlink", lambda p: p == link or is_symlink(p))

    def interrupted(*args):
        raise PermissionError("interrupted")

    with monkeypatch.context() as patch:
        patch.setattr(db.shutil, "copy2", interrupted)
        with pytest.raises(PermissionError, match="interrupted"):
            db.ensure_account_db(EMAIL, UID)
    assert stale.is_dir()
    assert db.ensure_account_db(EMAIL, UID) == legacy_set
    assert not stale.exists()
    assert link.is_dir() and marker.read_bytes() == keep.read_bytes() == b"keep"
    if link.is_symlink() and link.is_dir() and link.resolve() == other.resolve():
        link.unlink()


def test_legacy_cleanup_failure_does_not_fail_login(legacy_set, monkeypatch):
    original = db.tempfile.TemporaryDirectory
    options = []

    def observe(*args, **kwargs):
        if kwargs.get("prefix") == ".migrate-":
            options.append(kwargs.get("ignore_cleanup_errors"))
        return original(*args, **kwargs)

    stale = legacy_set.parent / ".migrate-locked"
    stale.mkdir(parents=True)
    remove = db.shutil.rmtree

    def locked(path, *args, **kwargs):
        if Path(path) == stale:
            raise PermissionError("locked")
        return remove(path, *args, **kwargs)

    monkeypatch.setattr(db.tempfile, "TemporaryDirectory", observe)
    monkeypatch.setattr(db.shutil, "rmtree", locked)
    assert db.ensure_account_db(EMAIL, UID) == legacy_set
    assert options == [True]
    assert stale.exists()


def test_legacy_missing_staged_mounts_never_publishes(legacy_set, monkeypatch):
    with monkeypatch.context() as patch:
        patch.setattr(db.shutil, "copy2", lambda *args: None)
        with pytest.raises(FileNotFoundError):
            db.ensure_account_db(EMAIL, UID)
    _assert_retry(legacy_set)


def test_legacy_transfer_pair_is_pinned_and_validated(isolated_accounts, monkeypatch):
    from app.repo import trash
    from app.services import backup_verify, trash_transfer

    legacy = db.init_db(db.DEFAULT_DB_PATH)
    with closing(sqlite3.connect(legacy, isolation_level=None)) as conn:
        conn.execute("INSERT INTO app_setting VALUES('my_creator_uid', ?)", (UID,))
    trash.activate_transfer(legacy, storage_evidence="fixture-only", writer_evidence="fixture-only")
    original = backup_verify.snapshot_database_set
    captured = []

    def capture(sources, snapshots):
        result = original(sources, snapshots)
        captured.append(result["consistency_kind"])
        return result

    monkeypatch.setattr(backup_verify, "snapshot_database_set", capture)
    path = db.ensure_account_db(EMAIL, UID)
    assert captured == ["b1_pair_pinned_reconcilable"]
    trash_transfer.validate_pair(path, path.with_name("content_hub_trash.db"))


def test_legacy_preserves_conflicts_and_reads_wal(legacy_set):
    path = legacy_set
    path.parent.mkdir(parents=True)
    stale = ["content_hub_trash.db", "asset_mounts.json", "content_hub.db-wal",
             "content_hub.db-shm", "content_hub_trash.db-journal"]
    for name in stale:
        path.with_name(name).write_bytes(b"old")
    with closing(sqlite3.connect(db.DEFAULT_DB_PATH, isolation_level=None)) as conn:
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("UPDATE generation SET prompt='in wal'")
        assert Path(str(db.DEFAULT_DB_PATH) + "-wal").stat().st_size
        db.ensure_account_db(EMAIL, UID)
    for name in stale:
        assert [p.read_bytes() for p in path.parent.glob(name + ".before-migrate-*")] == [b"old"]
    with closing(sqlite3.connect(path)) as conn:
        assert conn.execute("SELECT prompt FROM generation").fetchone() == ("in wal",)
    with closing(sqlite3.connect(path.with_name("content_hub_trash.db"))) as conn:
        assert conn.execute("SELECT id FROM trashed").fetchone() == ("saved",)
    assert path.with_name("asset_mounts.json").read_bytes() == b"not-json\xff"


@pytest.mark.parametrize("suffix", ["-wal", "-journal"])
def test_legacy_rejects_unmerged_snapshot(legacy_set, monkeypatch, suffix):
    from app.services import backup_verify

    original = backup_verify.snapshot_database_set

    def interrupted(sources, snapshots):
        original(sources, snapshots)
        Path(str(snapshots[0][2]) + suffix).write_bytes(b"pending")

    with monkeypatch.context() as patch:
        patch.setattr(backup_verify, "snapshot_database_set", interrupted)
        with pytest.raises(OSError):
            db.ensure_account_db(EMAIL, UID)
    assert not list(legacy_set.parent.iterdir())
    _assert_retry(legacy_set)


def test_legacy_absent_members_archive_old_copies(legacy_set):
    legacy_set.parent.mkdir(parents=True)
    for source in (config.DATA_DIR / "asset_mounts.json", db.DEFAULT_DB_PATH.with_name("content_hub_trash.db")):
        source.unlink()
        legacy_set.with_name(source.name).write_bytes(b"old")
    db.ensure_account_db(EMAIL, UID)
    for name in ("asset_mounts.json", "content_hub_trash.db"):
        assert not legacy_set.with_name(name).exists()
        assert [p.read_bytes() for p in legacy_set.parent.glob(name + ".before-migrate-*")] == [b"old"]


def test_legacy_failed_archive_leaves_content_absent(legacy_set, monkeypatch):
    path = legacy_set.with_name("asset_mounts.json")
    path.parent.mkdir(parents=True)
    path.write_bytes(b"old")
    original = db.os.rename

    def locked(src, dst, *args, **kwargs):
        if Path(src) == path:
            raise PermissionError("archive locked")
        return original(src, dst, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(db.os, "rename", locked)
        with pytest.raises(PermissionError, match="archive locked"):
            db.ensure_account_db(EMAIL, UID)
    assert path.read_bytes() == b"old"
    _assert_retry(legacy_set)
    assert [p.read_bytes() for p in path.parent.glob(path.name + ".before-migrate-*")] == [b"old"]


def test_existing_legacy_account_db_gets_full_schema_and_default_worker(
    isolated_accounts, tmp_path
):
    path = active_account.account_db_path(EMAIL)
    _create_legacy_account_db(path)
    expected_path = tmp_path / "expected-latest.db"
    db.init_db(expected_path)

    assert db.ensure_account_db(EMAIL, UID) == path

    expected_schema = _schema(expected_path)
    actual_schema = _schema(path)
    assert expected_schema.keys() <= actual_schema.keys()
    for table, expected_columns in expected_schema.items():
        assert expected_columns <= actual_schema[table], table

    with sqlite3.connect(path) as conn:
        assert conn.execute(
            "SELECT prompt, origin, workspace_scope FROM generation WHERE id=?",
            ("legacy-generation",),
        ).fetchone() == ("keep me", "local", "unknown")
        assert conn.execute(
            "SELECT name FROM worker WHERE id=?", (config.DEFAULT_WORKER_ID,)
        ).fetchone() == (config.DEFAULT_WORKER_NAME,)


def test_latest_account_db_reensure_preserves_data(isolated_accounts, monkeypatch):
    path = db.ensure_account_db(EMAIL, UID)
    with sqlite3.connect(path) as conn:
        conn.execute(
            "INSERT INTO app_setting(key, value) VALUES('db2-sentinel', 'preserved')"
        )
        conn.execute(
            "INSERT INTO worker(id, name, account_type) VALUES('custom', 'Custom', 'personal')"
        )

    init_paths: list[Path | None] = []
    real_init_db = db.init_db

    def observed_init(db_path=None):
        init_paths.append(db_path)
        return real_init_db(db_path)

    monkeypatch.setattr(db, "init_db", observed_init)
    assert db.ensure_account_db(EMAIL, UID) == path
    assert init_paths == [path]

    with sqlite3.connect(path) as conn:
        assert conn.execute(
            "SELECT value FROM app_setting WHERE key='db2-sentinel'"
        ).fetchone() == ("preserved",)
        assert conn.execute("SELECT name FROM worker WHERE id='custom'").fetchone() == (
            "Custom",
        )
        assert conn.execute(
            "SELECT COUNT(*) FROM worker WHERE id=?", (config.DEFAULT_WORKER_ID,)
        ).fetchone() == (1,)


def test_switch_migrates_under_lock_before_publishing_pointer(
    isolated_accounts, monkeypatch
):
    old_email = "old@example.com"
    active_account.set_active(old_email, "old-uid")
    target_path = active_account.account_db_path(EMAIL)
    _create_legacy_account_db(target_path)

    entered_migration = threading.Event()
    release_migration = threading.Event()
    migration_finished = threading.Event()
    switch_finished = threading.Event()
    errors: list[BaseException] = []
    real_init_db = db.init_db

    def blocking_init(db_path=None):
        entered_migration.set()
        if not release_migration.wait(2.0):
            raise TimeoutError("마이그레이션 해제 신호를 기다리다 시간 초과")
        result = real_init_db(db_path)
        migration_finished.set()
        return result

    monkeypatch.setattr(db, "init_db", blocking_init)

    def switch_account() -> None:
        try:
            publish._switch_account_db(EMAIL, UID)
        except BaseException as exc:  # 스레드 예외를 본 테스트로 전달
            errors.append(exc)
        finally:
            switch_finished.set()

    switcher = threading.Thread(target=switch_account)
    switcher.start()
    try:
        assert entered_migration.wait(2.0)
        assert active_account.account_key() == old_email
        assert db.get_db_path() == active_account.account_db_path(old_email)
        assert not switch_finished.is_set()
        assert not active_account.transition_lock.acquire(timeout=0.15)
    finally:
        release_migration.set()
        switcher.join(timeout=3.0)

    assert not switcher.is_alive()
    assert errors == []
    assert migration_finished.is_set()
    assert switch_finished.is_set()
    assert active_account.account_key() == EMAIL
    assert "share_state_intent" in _schema(target_path)
    with sqlite3.connect(target_path) as conn:
        assert conn.execute(
            "SELECT 1 FROM worker WHERE id=?", (config.DEFAULT_WORKER_ID,)
        ).fetchone() == (1,)
