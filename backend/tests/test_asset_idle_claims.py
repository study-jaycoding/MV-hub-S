"""Exercise the four real selectors on isolated SQLite connections."""
import asyncio
import json
import threading
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace

import pytest

from app import active_account, config, db
from app.repo import asset_sync as ledger
from app.services import asset_destination as destination, asset_sync as sync
from app.services import generation_asset_destinations as generation, shared_connection
from test_asset_sync import storage


ORIGIN = 'http://sync.invalid'


@pytest.fixture
def clock(storage, monkeypatch):
    now = SimpleNamespace(seconds=1000)
    for module in (ledger, sync, destination, generation):
        monkeypatch.setattr(module, 'time', SimpleNamespace(time=lambda: now.seconds))
    monkeypatch.setattr(config, 'AUTH_ENABLED', False)
    monkeypatch.setattr(config, 'READ_ONLY', False)
    monkeypatch.setattr(active_account, 'active_uid', lambda: 'owner')
    monkeypatch.setattr(active_account, 'account_key', lambda: 'account')
    monkeypatch.setattr(shared_connection, 'base_url', lambda: ORIGIN)
    monkeypatch.setattr(shared_connection, 'token', lambda: 'fake')
    monkeypatch.setattr(destination, 'root_reachable', lambda root: False)
    monkeypatch.setattr(sync, '_json_call', lambda origin, token, route, body:
                        {**body, 'owner_uid': 'owner', 'state': 'ready'})
    return now


def seed(conn):
    item = ledger.register_local(conn, path='unused', file_path='image.png', digest='a' * 64,
        size=1, media_type='image', owner_uid='owner', project_id='p', account_key='account', server_origin=ORIGIN)
    conn.execute("INSERT INTO asset_destination_outbox(sync_id,asset_content_id,local_location_id,owner_uid,"
                 "account_key,server_origin,project_name,destination_kind,root_path,relative_dir,original_name,updated_at) "
                 "VALUES('d',?,?,'owner','account',?,'Project','internal','unused','','image.png',0)",
                 (item['asset_content_id'], item['local_location_id'], ORIGIN))
    conn.execute('BEGIN')
    generation.ledger.store(conn, 'g', [dict(kind='internal', project_name='Project', relative_dir='',
        root_fingerprint='test')], dict(request_account_email='account', account_key='account',
        owner_uid='owner', server_origin=ORIGIN, workspace={}))
    conn.commit()


def trace_connections(monkeypatch, callback):
    connect = db._connect

    def traced(path):
        conn = connect(path)
        conn.set_trace_callback(callback)
        return conn

    monkeypatch.setattr(db, '_connect', traced)


def transfer():
    with db.get_connection() as conn:
        return ledger.claim(conn, 'owner', ORIGIN, 'account')


def test_no_idle_writer_for_300_seconds(storage, clock, monkeypatch):
    statements = []
    trace_connections(monkeypatch, statements.append)
    for _ in range(60):
        assert not sync.process_one()
        assert not sync.verify_one()
        assert not destination.process_one()
        assert not generation._claim()
        clock.seconds += 5
    assert sum(sql.startswith('SELECT 1 FROM ') for sql in statements) >= 4 * 60
    conn = storage[0]
    seed(conn)
    conn.execute("UPDATE asset_sync_outbox SET next_retry_at=?", (clock.seconds + 1,))
    conn.execute("UPDATE asset_destination_outbox SET state='copying',lease_token='busy',lease_until=?",
                 (clock.seconds,))
    conn.execute("UPDATE generation_asset_destination SET next_attempt_at=?", (clock.seconds + 1,))
    assert not transfer()
    assert not destination.process_one()
    assert not generation._claim()
    conn.execute("UPDATE asset_sync_outbox SET state='ready'")
    assert not sync.verify_one()
    assert not [sql for sql in statements if sql.strip().upper().startswith(
        ('BEGIN IMMEDIATE', 'UPDATE ', 'INSERT ', 'DELETE '))]


@pytest.mark.parametrize('worker', [transfer, sync.verify_one, destination.process_one, generation._claim])
def test_two_prechecks_then_one_claim(storage, clock, monkeypatch, worker):
    conn = storage[0]
    seed(conn)
    if worker is sync.verify_one:
        receipt = dict(location_id='id', asset_content_id='cid', project_id='p', storage_id='s', root_revision='r')
        conn.execute("UPDATE asset_sync_outbox SET state='ready',receipt_json=?,storage_id='s',root_revision='r'",
                     (json.dumps(receipt),))
    barrier = threading.Barrier(2, timeout=5)
    starts = []

    def before_lock(sql):
        if sql == 'BEGIN IMMEDIATE':
            starts.append(threading.get_ident())
            barrier.wait()

    trace_connections(monkeypatch, before_lock)
    with ThreadPoolExecutor(2) as pool:
        results = [pool.submit(worker) for _ in range(2)]
        assert sum(bool(result.result(timeout=10)) for result in results) == 1
    assert len(set(starts)) == 2 and not barrier.broken
    if worker is sync.verify_one:
        assert conn.execute("SELECT next_retry_at FROM asset_sync_outbox").fetchone()[0] == clock.seconds + 3600
    elif worker is destination.process_one:
        assert conn.execute("SELECT attempts FROM asset_destination_outbox").fetchone()[0] == 1


def test_reclaim_expired_generation_lease(storage, clock):
    seed(storage[0])
    first = generation._claim()
    clock.seconds += 600
    assert not generation._claim()
    clock.seconds += 1
    recovered = generation._claim()
    assert recovered['id'] == first['id']
    assert recovered['lease_token'] != first['lease_token']


def test_nested_origin_read_does_not_commit_before_claim(storage, clock, monkeypatch):
    seed(storage[0])
    monkeypatch.setattr(db, '_POOL_ENABLED', True)
    statements = []
    trace_connections(monkeypatch, statements.append)

    def origin():
        with db.get_connection() as conn:
            return conn.execute('SELECT ?', (ORIGIN,)).fetchone()[0]

    monkeypatch.setattr(shared_connection, 'base_url', origin)
    try:
        assert generation._claim()
    finally:
        db._discard_pooled_conn()
    locked = statements[statements.index('BEGIN IMMEDIATE'):]
    update = next(i for i, sql in enumerate(locked) if sql.startswith('UPDATE generation_asset_destination'))
    assert update < locked.index('COMMIT;')
    assert locked.count("SELECT '" + ORIGIN + "'") == 1


def test_generation_server_change_before_lock_never_claims(storage, clock, monkeypatch):
    conn = storage[0]
    seed(conn)
    origins = [ORIGIN]

    def switch(sql):
        if sql == 'BEGIN IMMEDIATE':
            origins.append('http://other.invalid')

    trace_connections(monkeypatch, switch)
    monkeypatch.setattr(shared_connection, 'base_url', lambda: origins[-1])
    assert not asyncio.run(generation.process_one())
    assert len(origins) == 2
    row = conn.execute('SELECT state,attempts,lease_token,last_error FROM generation_asset_destination').fetchone()
    assert tuple(row) == ('waiting_result', 0, None, None)
