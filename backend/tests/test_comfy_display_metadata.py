"""H4: display memory is private, bounded and never execution evidence."""
import json
import importlib
import sqlite3
from contextlib import contextmanager
from concurrent.futures import ThreadPoolExecutor
from unittest import mock

import pytest

from app.services import comfy_display_metadata as memory, comfy_workflow, db_scrub


@pytest.fixture
def db(tmp_path):
    path = tmp_path / 'display.db'
    with sqlite3.connect(path) as conn:
        conn.execute('CREATE TABLE app_setting(key TEXT PRIMARY KEY, value TEXT)')
    return path


def metadata(label='latest'):
    return comfy_workflow.extract_node_metadata({'Node': {
        'input': {'required': {
            'sampling': [[label, 'other'], {'default': 'DEFAULT_SENTINEL'}],
            'file': [['FILE_SENTINEL'], {'file_upload': True}],
            'api_key': [['SECRET_SENTINEL'], {'default': 'SECRET_SENTINEL'}],
        }}, 'output': ['IMAGE'], 'output_name': ['picture'],
        'unrelated': 'RAW_SENTINEL',
    }}, ['Node'])


def remember(db, meta, scope='opaque', seq=None):
    return memory.remember(db, scope, seq or memory.begin_request(scope), meta, 1234)


@mock.patch.dict(vars(memory))  # 다시 불러오면 함수·잠금까지 새것이 된다 — 끝나면 원래 것으로
def test_restart_incomplete_and_allowlist(db):
    remember(db, metadata())
    importlib.reload(memory)
    result = remember(db, {'Node': {'incomplete': True}})
    assert result['Node']['metadata']['outputs'][0]['name'] == 'picture'
    assert result['Node']['checked_at'] == 1234
    with sqlite3.connect(db) as conn:
        raw = conn.execute('SELECT value FROM app_setting').fetchone()[0]
    for forbidden in ('FILE_SENTINEL', 'SECRET_SENTINEL', 'DEFAULT_SENTINEL', 'RAW_SENTINEL', 'default', 'api_node'):
        assert forbidden not in raw
    assert 'latest' in raw
    assert remember(db, {}) == result


def test_scope_is_opaque_and_separates_every_identity(db):
    settings = {'comfy_target': 'cloud', 'comfy_key_source': 'personal', 'comfy_api_key': 'SYNTHETIC_CREDENTIAL'}
    target = {'base': 'https://EXAMPLE.invalid:443/', 'prefix': '/api', 'cloud': True}
    scope = memory.scope_key(db, ('one', 'uid'), settings, target, 'hub-one')
    assert len(scope) == 64 and 'SYNTHETIC' not in scope
    assert scope == memory.scope_key(db, ('one', 'uid'), settings, {**target, 'base': 'https://example.invalid'}, 'hub-one')
    assert scope != memory.scope_key(db, ('one', 'uid'), settings, target, 'hub-two')
    for path, pin, config, dest in (
        (db.with_name('other.db'), ('one', 'uid'), settings, target),
        (db, ('two', 'uid'), settings, target),
        (db, ('one', 'other'), settings, target),
        (db, ('one', 'uid'), {**settings, 'comfy_target': 'local'}, target),
        (db, ('one', 'uid'), {**settings, 'comfy_key_source': 'team'}, target),
        (db, ('one', 'uid'), {**settings, 'comfy_api_key': 'OTHER'}, target),
        (db, ('one', 'uid'), settings, {**target, 'base': 'https://other.invalid'}),
    ):
        assert memory.scope_key(path, pin, config, dest, 'hub-one') != scope
    remember(db, metadata(), scope)
    assert remember(db, {}, 'different') == {}


def test_reversed_response_keeps_new_memory_and_unchanged_does_not_write(db):
    old = memory.begin_request('order')
    new = memory.begin_request('order')
    remember(db, metadata('new'), 'order', new)
    remember(db, metadata('old'), 'order', old)
    with sqlite3.connect(db) as conn:
        conn.execute("CREATE TRIGGER no_rewrite BEFORE UPDATE ON app_setting BEGIN SELECT RAISE(FAIL, 'rewrite'); END")
    result = remember(db, metadata('new'), 'order')
    assert result['Node']['metadata']['input_definitions'][0]['choices'][0] == 'new'
    assert remember(db, {}, 'order') == result


def test_concurrent_merge_and_capacity(db, monkeypatch):
    def save(index):
        remember(db, {f'Class{index}': metadata()['Node']}, 'parallel')
    with ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(save, range(8)))
    assert len(remember(db, {}, 'parallel')) == 8
    monkeypatch.setattr(memory, 'MAX_BYTES', 1)
    assert remember(db, metadata(), 'overflow') == {}
    assert len(remember(db, {}, 'parallel')) == 8


def test_begin_request_does_not_wait_for_storage_lock():
    with ThreadPoolExecutor(max_workers=1) as pool:
        with memory._lock:
            assert pool.submit(memory.begin_request, 'busy').result(timeout=1) > 0


@mock.patch.dict(vars(memory))
def test_h5_observation_beats_start_order_and_merges_classes_after_restart(db):
    first = memory.begin_request('observed')
    second = memory.begin_request('observed')
    memory.remember(db, 'observed', second, {'Node': metadata('old')['Node'], 'OnlyOld': metadata()['Node']}, 100)
    memory.remember(db, 'observed', first, {'Node': metadata('new')['Node'], 'OnlyNew': metadata()['Node']}, 200)
    importlib.reload(memory)
    result = memory.remember(db, 'observed', memory.begin_request('observed'), {'Node': metadata('older')['Node']}, 150)
    assert set(result) == {'Node', 'OnlyOld', 'OnlyNew'}
    assert result['Node']['metadata']['input_definitions'][0]['choices'][0] == 'new'
    assert result['Node']['checked_at'] == 200


def test_h5_unchanged_observation_still_prevents_older_different_content(db):
    memory.remember(db, 'unchanged', memory.begin_request('unchanged'), metadata('new'), 100)
    memory.remember(db, 'unchanged', memory.begin_request('unchanged'), metadata('new'), 300)
    result = memory.remember(db, 'unchanged', memory.begin_request('unchanged'), metadata('old'), 200)
    assert result['Node']['metadata']['input_definitions'][0]['choices'][0] == 'new'


def test_h5_missing_observation_keeps_last_clock_before_older_content(db):
    scope = 'missing-observation'
    memory.remember(db, scope, memory.begin_request(scope), metadata('new'), 300)
    memory.remember(db, scope, memory.begin_request(scope), metadata('new'), None)
    result = memory.remember(db, scope, memory.begin_request(scope), metadata('old'), 200)
    assert result['Node']['metadata']['input_definitions'][0]['choices'][0] == 'new'
    assert result['Node']['checked_at'] == 300


@pytest.mark.parametrize('meta', [{}, {'Node': {'incomplete': True}}])
def test_no_complete_class_reads_memory_without_a_write_transaction(db, monkeypatch, meta):
    expected = remember(db, metadata())
    statements = []
    get_connection = memory.get_connection

    @contextmanager
    def traced(path):
        with get_connection(path) as conn:
            conn.set_trace_callback(statements.append)
            try:
                yield conn
            finally:
                conn.set_trace_callback(None)

    monkeypatch.setattr(memory, 'get_connection', traced)
    assert remember(db, meta) == expected
    assert not any(sql.startswith('BEGIN IMMEDIATE') for sql in statements)


@pytest.mark.parametrize('profile', ['transfer', 'test'])
def test_memory_removed_from_transfer_and_test_snapshot(db, profile):
    remember(db, metadata())
    if profile == 'transfer':
        db_scrub.strip_transfer_secrets(db)
    else:
        db_scrub.scrub_test_snapshot_db(db, create_test_admin=False)
    with sqlite3.connect(db) as conn:
        assert conn.execute('SELECT COUNT(*) FROM app_setting').fetchone()[0] == 0
    assert b'latest' not in db.read_bytes()
