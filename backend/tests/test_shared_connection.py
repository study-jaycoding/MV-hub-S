"""공유 서버 연결 정보 단일 출처(services.shared_connection) 계약."""

from __future__ import annotations

import os
import tempfile
import threading
import unittest
from contextlib import contextmanager

import pytest

from app import db, repo
from app.services import shared_connection


@pytest.mark.parametrize("left,right,expected", [
    ("http://HOST:8010/", "https://host:8010", True),
    ("http://host", "https://host", False),
    ("http://host", "https://host:80", True),
    ("http://host:443", "https://host", True),
    ("http://host:8010/Base/", "https://host:8010/Base", True),
    ("http://host:8010/Base", "https://host:8010/base", False),
    ("http://host:8010/a", "https://host:8010/b", False),
    ("http://host:8010", "https://other:8010", False),
    ("http://host:8010", "https://host:8011", False),
    ("http://[::1]:8010", "https://[::1]:8010/", True),
])
def test_same_shared_server(left, right, expected):
    assert shared_connection.same_shared_server(left, right) is expected
    assert shared_connection.same_shared_server(right, left) is expected


@pytest.mark.parametrize("url", [
    "", "host:8010", "http://", "ftp://host:8010", "http://host:0",
    "http://host:-1", "http://host:65536", "http://host:bad", "http://[bad",
    "http://user@host:8010", "http://@host:8010", "http://host:8010?q=1",
    "http://host:8010#fragment", "http://ho\nst:8010",
])
def test_invalid_urls_only_match_identical_values(url):
    assert shared_connection.same_shared_server(url, url)
    assert not shared_connection.same_shared_server(url, "https://host:8010")


def test_identical_legacy_url_short_circuits_validation(monkeypatch):
    def unexpected_validation(url):
        raise AssertionError("identical URL must not need a parsed key")

    monkeypatch.setattr(shared_connection, "_shared_server_key", unexpected_validation)
    assert shared_connection.same_shared_server(" http://legacy:0/ ", "http://legacy:0")


@pytest.fixture
def stored_pair_db(tmp_path, monkeypatch):
    from app.repo import identity

    path = db.init_db(tmp_path / "stored-pair.db")
    monkeypatch.setattr(db, "get_db_path", lambda: path)
    monkeypatch.setattr(db, "_tls", threading.local())
    monkeypatch.setattr(identity, "get_connection", db.get_connection)
    monkeypatch.setenv("MVHUB_DRAG_TRACE", "0")
    yield identity, path
    holder = getattr(db._tls, "holder", None)
    if holder is not None and holder.conn is not None:
        holder.conn.close()
        holder.conn = None


def test_get_settings_preserves_requested_missing_null_empty_and_fresh_values(stored_pair_db):
    identity, _ = stored_pair_db
    repo.set_setting("batch-null", None)
    repo.set_setting("batch-empty", "")
    repo.set_setting("batch-value", "first")
    keys = ("batch-missing", "batch-null", "batch-empty", "batch-value", "batch-value")
    expected = {"batch-missing": None, "batch-null": None, "batch-empty": "", "batch-value": "first"}
    assert repo.get_settings(keys) == identity.get_settings(keys) == expected
    repo.set_setting("batch-value", "second")
    assert repo.get_settings(keys)["batch-value"] == "second"
    assert repo.get_settings(()) == {}


@pytest.mark.parametrize("stored_url", [None, "", "  ", "http://pair.invalid/", "http://pair.invalid///", " http://pair.invalid/ "])
@pytest.mark.parametrize("stored_token", [None, "", "pair-private-token"])
def test_stored_connection_matches_existing_normalization(stored_pair_db, stored_url, stored_token):
    repo.set_setting(shared_connection.K_URL, stored_url)
    repo.set_setting(shared_connection.K_TOKEN, stored_token)
    assert shared_connection.stored_connection() == (shared_connection.base_url(), shared_connection.token())


def test_stored_connection_missing_rows_and_pinned_connection_are_independent(stored_pair_db):
    assert shared_connection.stored_connection() == (shared_connection.DEFAULT_SHARED_URL.rstrip("/"), None)
    pin = shared_connection.PINNED_CONNECTION.set(("http://pinned.invalid", "pinned-private-token"))
    try:
        repo.set_setting(shared_connection.K_URL, "http://stored.invalid/")
        repo.set_setting(shared_connection.K_TOKEN, "stored-private-token")
        assert shared_connection.pinned_base_url() == "http://pinned.invalid"
        assert shared_connection.stored_connection() == ("http://stored.invalid", "stored-private-token")
        repo.set_setting(shared_connection.K_TOKEN, "changed-private-token")
        assert shared_connection.stored_connection() == ("http://stored.invalid", "changed-private-token")
    finally:
        shared_connection.PINNED_CONNECTION.reset(pin)


@pytest.mark.parametrize("tracing", [False, True])
def test_stored_connection_uses_one_statement_and_connection_per_fresh_call(stored_pair_db, monkeypatch, tracing):
    from app.services import windows_drag

    identity, _ = stored_pair_db
    repo.set_setting(shared_connection.K_URL, "http://count.invalid/")
    repo.set_setting(shared_connection.K_TOKEN, "private-count-token")
    counts = {"connections": 0, "queries": 0}

    class CountedConnection:
        def __init__(self, connection):
            self.connection = connection

        def execute(self, *args, **kwargs):
            counts["queries"] += 1
            return self.connection.execute(*args, **kwargs)

    @contextmanager
    def counted_connection():
        counts["connections"] += 1
        with db.get_connection() as connection:
            yield CountedConnection(connection)

    monkeypatch.setattr(identity, "get_connection", counted_connection)
    monkeypatch.setenv("MVHUB_DRAG_TRACE", "1" if tracing else "0")
    monkeypatch.setattr(windows_drag, "trace", lambda *args, **kwargs: None)
    request = windows_drag._trace_request.set(905)
    try:
        for number in (1, 2):
            assert shared_connection.stored_connection() == ("http://count.invalid", "private-count-token")
            assert counts == {"connections": number, "queries": number}
    finally:
        windows_drag._trace_request.reset(request)


def test_stored_connection_follows_account_db_pins_without_cache(stored_pair_db, monkeypatch, tmp_path):
    from app import active_account, config, db_paths

    _, default_path = stored_pair_db
    paths = {"synthetic-a": default_path, "synthetic-b": db.init_db(tmp_path / "other-pair.db")}
    for account, path in paths.items():
        with db.get_connection(path) as connection:
            connection.executemany("INSERT OR REPLACE INTO app_setting(key,value) VALUES(?,?)", [
                (shared_connection.K_URL, f"http://{account}.invalid/"),
                (shared_connection.K_TOKEN, f"private-{account}"),
            ])
    monkeypatch.setenv("CONTENT_HUB_DB", "")
    monkeypatch.setattr(config, "AUTH_ENABLED", False)
    monkeypatch.setattr(active_account, "account_db_path", lambda account: paths[account])
    monkeypatch.setattr(db, "get_db_path", db_paths.get_db_path)
    with active_account.pinned_account_scope(("synthetic-a", "uid-a")):
        assert shared_connection.stored_connection() == ("http://synthetic-a.invalid", "private-synthetic-a")
        with active_account.pinned_account_scope(("synthetic-b", "uid-b")):
            assert shared_connection.stored_connection() == ("http://synthetic-b.invalid", "private-synthetic-b")
            repo.set_setting(shared_connection.K_TOKEN, "private-b-updated")
            assert shared_connection.stored_connection()[1] == "private-b-updated"
        assert shared_connection.stored_connection()[1] == "private-synthetic-a"
    # An explicit DB pin takes precedence over the account's DB selector.
    monkeypatch.setenv("CONTENT_HUB_DB", str(paths["synthetic-b"]))
    with active_account.pinned_account_scope(("synthetic-a", "uid-a")):
        assert shared_connection.stored_connection()[1] == "private-b-updated"


def test_stored_pair_trace_keeps_setting_stages_and_excludes_private_values(stored_pair_db, monkeypatch):
    from app.services import windows_drag

    _, path = stored_pair_db
    repo.set_setting(shared_connection.K_URL, "http://private-pair.invalid")
    repo.set_setting(shared_connection.K_TOKEN, "private-pair-token")
    monkeypatch.setenv("MVHUB_DRAG_TRACE", "1")
    events = []
    monkeypatch.setattr(windows_drag, "trace", lambda stage, *args, **fields: events.append(
        (stage, args, fields, windows_drag._trace_request.get(), db._pool_condition._is_owned())))
    request = windows_drag._trace_request.set(906)
    try:
        assert shared_connection.stored_connection() == ("http://private-pair.invalid", "private-pair-token")
    finally:
        windows_drag._trace_request.reset(request)
    stages = [event[0] for event in events]
    assert {"setting_read_enter", "setting_context_enter", "setting_connection", "setting_sql", "setting_context_exit"} <= set(stages)
    assert stages.count("setting_read_enter") == stages.count("setting_sql") == 1
    assert all(request_id == 906 and not locked for _, _, _, request_id, locked in events)
    assert db._native_setting_trace.get() is None
    assert not any(secret in repr(events) for secret in (
        shared_connection.K_URL, shared_connection.K_TOKEN, "private-pair.invalid", "private-pair-token", str(path)))


def test_stored_pair_trace_off_calls_no_diagnostic_helpers_or_clocks(stored_pair_db, monkeypatch):
    from app.services import windows_drag

    identity, _ = stored_pair_db
    assert shared_connection.stored_connection()[1] is None  # Open the pooled connection before clock guards.

    def forbidden(*args, **kwargs):
        pytest.fail("disabled batch diagnostics performed work")

    for name in ("_native_setting_span", "_setting_pool_lock", "_setting_sample", "_flush_native_setting_trace"):
        monkeypatch.setattr(db, name, forbidden)
    monkeypatch.setattr(identity, "_setting_read_connection", forbidden)
    monkeypatch.setattr(windows_drag, "trace_span", forbidden)
    monkeypatch.setattr(db.time, "perf_counter_ns", forbidden)
    assert shared_connection.stored_connection() == (shared_connection.DEFAULT_SHARED_URL.rstrip("/"), None)


class SharedConnectionContractTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.old_db = os.environ.get("CONTENT_HUB_DB")
        os.environ["CONTENT_HUB_DB"] = os.path.join(self.tmp.name, "content_hub.db")
        db.flush_pool()
        db.init_db()

    def tearDown(self):
        db.flush_pool()
        if self.old_db is None:
            os.environ.pop("CONTENT_HUB_DB", None)
        else:
            os.environ["CONTENT_HUB_DB"] = self.old_db
        db.flush_pool()
        self.tmp.cleanup()

    def test_default_url_is_fixed_at_import_time(self):
        if os.environ.get("CONTENT_HUB_SHARED_URL"):
            self.skipTest("env 가 설정된 환경에서는 기본값 리터럴 검증을 건너뛴다")
        self.assertEqual(shared_connection.DEFAULT_SHARED_URL, "http://192.168.1.171:8010")  # 2026-10-02 서버 이사

    def test_setting_wins_and_trailing_slash_is_stripped(self):
        repo.set_setting(shared_connection.K_URL, "http://share.example.test/")
        self.assertEqual(shared_connection.base_url(), "http://share.example.test")

    def test_empty_setting_falls_back_to_default(self):
        repo.set_setting(shared_connection.K_URL, "")
        self.assertEqual(shared_connection.base_url(), shared_connection.DEFAULT_SHARED_URL)

    def test_whitespace_setting_is_used_verbatim(self):
        # 특성화: 공백뿐인 문자열은 truthy 라 종전대로 그대로 쓰인다(빈 문자열과 다름).
        repo.set_setting(shared_connection.K_URL, "  ")
        self.assertEqual(shared_connection.base_url(), "  ")

    def test_base_url_rereads_setting_on_every_call(self):
        repo.set_setting(shared_connection.K_URL, "http://first.test")
        self.assertEqual(shared_connection.base_url(), "http://first.test")
        repo.set_setting(shared_connection.K_URL, "http://second.test")
        self.assertEqual(shared_connection.base_url(), "http://second.test")

    def test_tokens_read_settings_or_none(self):
        self.assertIsNone(shared_connection.token())
        self.assertIsNone(shared_connection.elevation_token())
        repo.set_setting(shared_connection.K_TOKEN, "tok")
        repo.set_setting(shared_connection.K_ELEV_TOKEN, "elev")
        self.assertEqual(shared_connection.token(), "tok")
        self.assertEqual(shared_connection.elevation_token(), "elev")

    def test_proxy_and_publish_delegate_to_single_source(self):
        from app.routers import _proxy, publish

        # MCP v2(2026-10-15)가 _proxy.base_url·token 을 '고정 연결' 래퍼로 감쌌다 — 고정이 없으면 공유 연결로 되돌아간다.
        #  원천이 공유 연결 함수 그 자체이고 고정이 없을 때 같은 값을 주는지 본다(test_comment_byid_account_pin 의 f637b8e3 과 같은 맞춤).
        self.assertIsNone(_proxy._PINNED_CONNECTION.get())
        self.assertIs(_proxy._stored_base_url, shared_connection.base_url)
        self.assertIs(_proxy._stored_token, shared_connection.token)
        self.assertEqual((_proxy.base_url(), _proxy.token()), (shared_connection.base_url(), shared_connection.token()))
        self.assertIs(_proxy.elevation_token, shared_connection.elevation_token)
        self.assertIs(publish._effective_url, shared_connection.base_url)
        self.assertEqual(_proxy._K_TOKEN, shared_connection.K_TOKEN)
        self.assertEqual(publish._K_URL, shared_connection.K_URL)


if __name__ == "__main__":
    unittest.main()
