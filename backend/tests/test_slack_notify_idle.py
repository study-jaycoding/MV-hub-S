"""Slack worker scheduling and database races. Only isolated DBs and fake Slack."""
import asyncio
import contextlib
import json
import os
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace

import pytest

from app import db, repo
from app.repo import slack_notifications as store
from app.services import slack_client as client, slack_notify as worker
from test_slack_link import linked_world  # noqa: F401
from test_slack_notifications import rows, world  # noqa: F401

NOW = 1_800_000_000


@pytest.fixture
def queue(tmp_path, monkeypatch):
    monkeypatch.setenv('CONTENT_HUB_DB', str(tmp_path / 'queue.db'))
    monkeypatch.setattr(worker, '_send_pause_until', 0)
    db.init_db()
    store.reset_floor(NOW - 100)
    with db.get_connection() as conn:
        generation = store.generation(conn)
    yield generation
    db.flush_pool()


def insert(generation, state='pending', *, created=NOW, retry=0, lease=None, revision=1, team='T', cid='c'):
    with db.get_connection() as conn:
        conn.execute("""INSERT INTO slack_dm_outbox
            (comment_id,recipient_email,kind,created_at,db_generation,slack_team_id,state,
             next_retry_at,lease_until,token_revision) VALUES(?,'owner','comment',?,?,?,?,?,?,?)""",
                     (cid, created, generation, team, state, retry, lease, revision))


def count_locks(monkeypatch):
    locks = []
    connect = db._connect

    def trace(sql):
        if sql.upper().startswith('BEGIN IMMEDIATE'):
            locks.append(1)

    def traced(path):
        conn = connect(path)
        conn.set_trace_callback(trace)
        return conn

    monkeypatch.setattr(db, '_connect', traced)
    return locks


@pytest.mark.parametrize('options', [
    {'retry': NOW + 1}, {'lease': NOW + 1}, {'state': 'sending', 'lease': NOW + 1},
    {'state': 'auth_wait'}, {'state': 'auth_wait', 'revision': None},
])
def test_idle_rows_read_only(queue, options, monkeypatch):
    insert(queue, **options)
    locks = count_locks(monkeypatch)
    assert store.scan_context(NOW) == (queue, NOW - 100)
    assert store.claim(NOW, 'T', 1) is None
    assert not locks


@pytest.mark.parametrize('change', [store.FLOOR_KEY, store.GENERATION_KEY, 'generation', 'mixed'])
def test_scan_repairs(queue, change, monkeypatch):
    monkeypatch.setattr(db, '_POOL_ENABLED', True)
    for state in ('pending', 'sending', 'auth_wait', 'sent'):
        insert('old' if change == 'mixed' else queue, state, cid=state)
    with db.get_connection() as conn:
        if change == 'generation':
            conn.execute("UPDATE app_setting SET value='new' WHERE key='share_db_generation'")
        else:
            conn.execute("DELETE FROM app_setting WHERE key=?", (change,))
    generation = 'new' if change == 'generation' else queue
    floor = NOW - 100 if change == 'mixed' else NOW
    assert store.scan_context(NOW) == (generation, floor)
    assert store.scan_context(NOW + 1) == (generation, floor)
    assert rows()[-1]['state'] == 'sent'
    if change in ('mixed', 'generation'):
        assert [r['close_reason'] for r in rows()[:3]] == ['db_changed'] * 3
    else:
        assert [r['state'] for r in rows()[:3]] == ['pending', 'sending', 'auth_wait']


def after_read(monkeypatch, action):
    connection = store.get_connection

    @contextlib.contextmanager
    def first_read():
        with connection() as conn:
            yield conn
            assert not conn.in_transaction
        monkeypatch.setattr(store, 'get_connection', connection)
        action()

    monkeypatch.setattr(store, 'get_connection', first_read)


def test_concurrent_prechecks_single_claim(queue, monkeypatch):
    insert(queue)
    both_read = threading.Barrier(2, timeout=10)

    @contextlib.contextmanager
    def synchronized():
        with db.get_connection() as conn:
            yield conn
            read_only = not conn.in_transaction
        if read_only:
            both_read.wait()

    monkeypatch.setattr(store, 'get_connection', synchronized)
    with ThreadPoolExecutor(max_workers=2) as pool:
        claims = list(pool.map(lambda _: store.claim(NOW, 'T', 1), range(2)))
    assert sum(item is not None for item in claims) == 1


def test_settle_between_read_and_lock(queue, monkeypatch):
    insert(queue)

    def deliver():
        item = store.claim(NOW, 'T', 1)
        assert store.begin_send(item, NOW, 1)
        store.settle(item, 'sent')

    after_read(monkeypatch, deliver)
    assert store.claim(NOW, 'T', 1) is None
    assert rows()[0]['state'] == 'sent'


def test_scan_rechecks_settings_after_lock(queue, monkeypatch):
    with db.get_connection() as conn:
        conn.execute('DELETE FROM app_setting WHERE key=?', (store.FLOOR_KEY,))
    after_read(monkeypatch, lambda: store.reset_floor(NOW - 5))
    assert store.scan_context(NOW) == (queue, NOW - 5)


def test_epoch_change_between_precheck_and_lock_aborts_cycle(queue, monkeypatch):
    insert(queue)
    operations = []

    def read():
        operations.append(db.capture_share_operation())
        return {'state': 'ok', 'enabled': True, 'team_id': 'T', 'revision': 1}

    monkeypatch.setattr(client, 'read_config', read)
    monkeypatch.setattr(store, 'window_candidates', lambda *args: [])
    original = store.claim

    def swap(*args):
        after_read(monkeypatch, db.flush_pool)
        return original(*args)

    monkeypatch.setattr(store, 'claim', swap)
    with pytest.raises(db.DatabaseEpochChanged):
        worker.run_cycle()
    assert len(operations) == 2 and operations[0] is operations[1]
    assert rows()[0]['lease_until'] is None


@pytest.fixture
def decryptions(queue, monkeypatch):
    calls = []

    def unprotect(_):
        calls.append(1)
        return 'test-only'

    monkeypatch.setattr(client.comfy_team_key, 'unprotect', unprotect)
    repo.set_setting(client.SETTING_KEY, json.dumps(dict(
        enabled=True, team_id='T', revision=1, data='fixture', nested=[])))
    return calls


def test_worker_cache_scope_changes_and_isolation(decryptions):
    with client.worker_config_cache() as cache, db.pinned_share_operation():
        config = client.read_config()
        config['nested'].append(1)
        config.pop('token')
        assert not client.read_config()['nested']
        assert 'token' in client.read_config()
        assert len(decryptions) == 1
        client.set_paused(True)
        assert not client.available(client.read_config())
        client.set_paused(False)
        assert client.available(client.read_config())
        assert len(decryptions) == 3
        data = json.loads(repo.get_setting(client.SETTING_KEY))
        for change in (dict(restored=True, paused=True), dict(data='replacement', paused=False, revision=2)):
            data.update(change)
            repo.set_setting(client.SETTING_KEY, json.dumps(data))
            assert bool(client.available(client.read_config())) != data['paused']
        assert len(decryptions) == 5
    assert not cache
    client.read_config()
    client.read_config()
    assert len(decryptions) == 7


def test_clear_and_reconnect_same_row(decryptions, queue, monkeypatch):
    insert(queue)
    raw = repo.get_setting(client.SETTING_KEY)
    sends = []
    monkeypatch.setattr(client, 'send_dm', lambda *a, **k: sends.append(1))
    with client.worker_config_cache() as cache:
        client.read_config()
        client.clear_config()
        worker.run_cycle()
        assert not cache and not sends and rows()[0]['lease_until'] is None
        assert len(decryptions) == 1
        repo.set_setting(client.SETTING_KEY, raw)
        assert client.available(client.read_config())
        assert len(decryptions) == 2


def test_cache_invalidated_by_epoch_and_path(decryptions, monkeypatch, tmp_path):
    with client.worker_config_cache():
        worker.run_cycle()
        worker.run_cycle()
        assert len(decryptions) == 1
        db.flush_pool()
        worker.run_cycle()
        assert len(decryptions) == 2
        raw = repo.get_setting(client.SETTING_KEY)
        monkeypatch.setenv('CONTENT_HUB_DB', str(tmp_path / 'replacement.db'))
        db.init_db()
        repo.set_setting(client.SETTING_KEY, raw)
        worker.run_cycle()
        assert len(decryptions) == 3


def test_decrypt_failure_retried(decryptions, monkeypatch):
    def fail(_):
        raise client.comfy_team_key.ProtectError()

    with client.worker_config_cache() as cache:
        with monkeypatch.context() as patch:
            patch.setattr(client.comfy_team_key, 'unprotect', fail)
            assert not client.available(client.read_config())
            assert not cache
        assert client.available(client.read_config())
        assert len(decryptions) == 1


class Clock:
    elapsed = 0

    def time(self):
        return NOW + self.elapsed

    def monotonic(self):
        return 500 + self.elapsed


@pytest.fixture
def clock(monkeypatch):
    clock = Clock()
    monkeypatch.setattr(worker, 'time', clock)
    return clock


def test_idle_600_seconds(queue, clock, monkeypatch):
    # Exercise DPAPI with synthetic input on Windows. Other hosts lack DPAPI.
    key = client.comfy_team_key
    if os.name == 'nt':
        encrypted = key.protect('fixture')
        decrypt = key.unprotect
    else:
        encrypted = 'fixture'
        decrypt = str
    decryptions = []

    def count_success(value):
        result = decrypt(value)
        decryptions.append(1)
        return result

    monkeypatch.setattr(key, 'unprotect', count_success)
    repo.set_setting(client.SETTING_KEY, json.dumps(dict(enabled=True, team_id='T', revision=1, data=encrypted)))
    locks = count_locks(monkeypatch)
    cycles = []
    notifier = worker.SlackNotifier()
    notifier._event = asyncio.Event()

    async def advance(wait, timeout):
        wait.close()
        cycles.append(clock.elapsed)
        assert 0 < timeout <= 60
        if clock.elapsed >= 600:
            raise asyncio.CancelledError
        clock.elapsed += timeout
        raise TimeoutError

    monkeypatch.setattr(asyncio, 'wait_for', advance)
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(notifier._run())
    print(f'idle 600s: locks={len(locks)} decryptions={len(decryptions)} cycles={len(cycles)}')
    assert not locks and len(decryptions) == 1
    assert cycles == list(range(0, 601, 60))


@pytest.mark.parametrize('options,reason', [
    (dict(retry=NOW + 10), None),
    (dict(lease=NOW + 10, retry=NOW + 5), None),
    (dict(lease=NOW + 5, retry=NOW + 10), None),
    (dict(state='sending', lease=NOW + 10, created=NOW - 1000, team='other'), 'unknown'),
    (dict(retry=NOW + 100, created=NOW - 890), 'stale'),
    (dict(state='auth_wait', created=NOW - 890), 'stale'),
])
@pytest.mark.parametrize('offset', [0, 0.01])
def test_deadline_and_claim_agree(queue, clock, options, reason, offset):
    insert(queue, **options)
    config = dict(state='ok', enabled=True, revision=1, team_id='T')
    clock.elapsed = 9.99
    assert worker._next_delay(config) == pytest.approx(0.01, abs=1e-6)
    assert store.claim(clock.time(), 'T', 1) is None
    clock.elapsed = 10 + offset
    assert worker._next_delay(config) == 0
    assert bool(store.claim(clock.time(), 'T', 1)) == (reason is None)
    assert rows()[0]['close_reason'] == reason
    assert worker._next_delay(config) == 60


def test_immediate_changes_and_nulls(queue):
    insert(queue, 'auth_wait', revision=None, cid='null')
    insert(queue, 'sending', lease=None, cid='sending')
    insert(queue, 'auth_wait', cid='resume')
    assert store.next_due_at('T', 1) == NOW + 900
    assert store.next_due_at('T', 2) == 0
    assert store.claim(NOW, 'T', 2)['comment_id'] == 'resume'
    assert store.next_due_at('T', 2) == NOW + 60
    insert(queue, created=NOW - 900, cid='stale')
    assert store.next_due_at('other', 2) == 0
    assert store.claim(NOW, 'other', 2) is None
    assert [r['close_reason'] for r in rows()] == ['team_changed', None, 'team_changed', 'stale']
    assert store.next_due_at('other', 2) is None
    with db.get_connection() as conn:
        conn.execute('DELETE FROM app_setting WHERE key=?', (store.FLOOR_KEY,))
    assert store.next_due_at('other', 2) == 0
    store.scan_context(NOW)
    insert('obsolete', 'sending', cid='old')
    assert store.next_due_at('other', 2) == 0


@pytest.mark.parametrize('state', ['paused', 'disabled', 'undecryptable'])
def test_inactive_ignores_overdue(queue, clock, state, monkeypatch):
    insert(queue, created=NOW - 901)
    monkeypatch.setattr(client, 'read_config', lambda: dict(
        enabled=state != 'disabled', paused=state == 'paused', state='undecryptable' if state == 'undecryptable' else 'ok'))
    assert worker.run_cycle() == 60
    assert rows()[0]['state'] == 'pending'


def add_comments(world, *times):
    store.reset_floor(NOW - 2000)  # world initializes the floor from the real clock.
    with db.get_connection() as conn:
        conn.executemany("""INSERT INTO generation_comment(id,gen_id,author,text,created_at)
            VALUES(?,'g',?,'example',datetime(?,'unixepoch'))""",
                         [(f'c{i}', world[0]['author']['creator_uid'], t) for i, t in enumerate(times)])


def test_retry_after_keeps_collecting(world, clock, monkeypatch):
    add_comments(world, NOW)
    calls = []

    def post(*args, **kwargs):
        calls.append(clock.elapsed)
        if len(calls) == 1:
            raise client.SlackError('rate_limited', 75)

    monkeypatch.setattr(client, 'send_dm', post)
    assert worker.run_cycle() == 60
    with db.get_connection() as conn:
        conn.execute("INSERT INTO generation_comment(id,gen_id,author,text,created_at) "
                     "SELECT 'new',gen_id,author,text,created_at FROM generation_comment")
    insert(rows()[0]['db_generation'], created=NOW - 890, cid='stale', team='TUNIT')
    clock.elapsed = 60
    assert worker.run_cycle() == 15
    assert len(rows()) == 3 and all(r['state'] == 'pending' for r in rows())
    clock.elapsed = 74.99
    assert worker.run_cycle() == pytest.approx(0.01)
    assert calls == [0]
    clock.elapsed = 75
    assert worker.run_cycle() == 60
    assert rows()[1]['close_reason'] == 'stale'
    clock.elapsed += 0.01
    assert worker.run_cycle() == 60
    assert calls == [0, 75, 75]


@pytest.mark.parametrize('limit', [1, 100])
def test_immediate_continuation_at_budget(world, clock, monkeypatch, limit):
    monkeypatch.setattr(db, '_POOL_ENABLED', True)
    add_comments(world, *([NOW] * (limit + 1)))
    sent = []

    def post(*a, **k):
        sent.append(1)
        if limit == 1:
            clock.elapsed += 5

    monkeypatch.setattr(client, 'send_dm', post)
    assert worker.run_cycle() == 0 and len(sent) == limit
    assert worker.run_cycle() == 60 and len(sent) == limit + 1


def test_window_edges(world, clock, monkeypatch):
    add_comments(world, NOW - 1801, NOW - 1800, NOW + 120, NOW + 121)
    monkeypatch.setattr(client, 'send_dm', lambda *a, **k: None)
    assert worker.run_cycle() == 60
    assert [r['comment_id'] for r in rows()] == ['c1', 'c2']
    clock.elapsed += 60
    worker.run_cycle()
    assert [r['comment_id'] for r in rows()] == ['c1', 'c2', 'c3']


def test_idle_and_coalesced_kicks_and_stop(monkeypatch):
    notifier = worker.SlackNotifier()
    monkeypatch.setenv('CONTENT_HUB_SLACK_TEST_SEND', '1')
    monkeypatch.setattr(worker.shared_connection, 'is_shared_team_server', lambda: False)
    started = []
    blocked = threading.Event()
    release = threading.Event()

    def cycle():
        started.append(time.monotonic())
        if len(started) == 2:
            notifier.kick()
            notifier.kick()
        if len(started) == 3:
            blocked.set()
            release.wait(5)
        return 60

    async def run():
        notifier.start()
        try:
            async with asyncio.timeout(3):
                while not started:
                    await asyncio.sleep(0.01)
                await asyncio.sleep(0.05)
                kicked = time.monotonic()
                notifier.kick()
                assert await asyncio.to_thread(blocked.wait, 2)
                assert 0 <= started[1] - kicked < 1
                stopping = asyncio.create_task(notifier.stop())
                await asyncio.sleep(0.05)
                assert not stopping.done()
                release.set()
                await stopping
        finally:
            release.set()
            await notifier.stop()

    monkeypatch.setattr(worker, 'run_cycle', cycle)
    asyncio.run(run())
    assert len(started) == 3 and notifier._task is None


@pytest.fixture
def wakes(monkeypatch):
    events = []
    monkeypatch.setattr(worker.notifier, 'kick', lambda: events.append('kick'))
    return events


def test_restore_wakes_near_window_end(world, wakes, clock, monkeypatch):
    from app.repo import trash
    from app.routers import generation
    from test_comment_drawings import _Request

    monkeypatch.setattr(generation, 'AUTH_ENABLED', False)
    add_comments(world, NOW - 1799)
    assert trash.move_to_trash('g')
    monkeypatch.setattr(client, 'send_dm', lambda *a, **k: wakes.append('post'))
    assert worker.run_cycle() == 60 and not wakes
    assert generation.restore_generation('g', _Request()) == {'restored': True}
    assert wakes == ['kick']
    worker.run_cycle()
    assert wakes == ['kick', 'post']
    assert generation.restore_generation('missing', _Request()) == {'restored': False}
    assert wakes == ['kick', 'post']


@pytest.mark.parametrize('fail', [False, True])
def test_bundle_wakes_even_after_partial_commit(queue, wakes, monkeypatch, fail):
    from app.repo import share
    from app.routers import publish
    from test_comment_drawings_publish import _SERVER_REQUEST

    repo.ensure_default_worker()
    real = share.import_bundle_item

    def merge(item, *a, **k):
        if item['generation']['id'] == 'second' and fail:
            raise RuntimeError('second item failed')
        return real(item, *a, **k)

    monkeypatch.setattr(share, 'import_bundle_item', merge)
    items = [dict(generation=dict(id=anchor, prompt='p', model='m', status='done', creator_uid='u9', project_id='proj'),
                  asset=dict(type='image', file_path=f'https://cdn.example/{anchor}.png'),
                  tags=[], auto_tags=[], comments=[dict(id='comment-' + anchor, author='u1', text='hello')])
             for anchor in ('first', 'second')]
    body = publish.PublishBundleIn(bundle={'generations': items})
    if fail:
        with pytest.raises(RuntimeError, match='second item failed'):
            publish.receive_published_bundle(body, _SERVER_REQUEST)
    else:
        assert publish.receive_published_bundle(body, _SERVER_REQUEST)['inserted'] == 2
    with db.get_connection() as conn:
        assert conn.execute('SELECT count(*) FROM generation_comment').fetchone()[0] == (1 if fail else 2)
    assert wakes == ['kick']


def test_link_wakes_before_confirmation(linked_world, wakes, monkeypatch):
    from app.services import slack_link

    slack_link.start('owner@unit.test', 'new@slack.test')
    monkeypatch.setattr(client, 'send_dm', lambda *a, **k: wakes.append('confirmation'))
    assert slack_link.verify('owner@unit.test', '123456')['linked']
    assert wakes == ['kick', 'confirmation']


def test_admin_wakes_on_each_change(queue, wakes, monkeypatch):
    from app.routers import slack

    async def body():
        return {'bot_token': 'test-only'}

    request = SimpleNamespace(json=body)
    monkeypatch.setattr(slack, '_admin', lambda _: None)
    monkeypatch.setattr(slack.deps, 'current_account', lambda _: None)
    monkeypatch.setattr(client, '_slack_api', lambda *a: {'team_id': 'T'})
    monkeypatch.setattr(client.comfy_team_key, 'protect', lambda _: 'fixture')
    monkeypatch.setattr(client.comfy_team_key, 'unprotect', lambda _: 'test-only')
    asyncio.run(slack.admin_put(request))
    assert wakes == ['kick']
    for change in (slack.admin_pause, slack.admin_resume, slack.admin_delete):
        wakes.clear()
        change(request)
        assert wakes == ['kick']


def test_public_generation_only_wakes(world, wakes):
    from app.routers import generation, assets_metadata as assets
    from test_asset_comment_drawings import _Request as AssetRequest, _body
    from test_comment_drawings import _Request

    for private in (False, True):
        generation.add_gen_comment('g', generation.GenCommentAddIn(text='example', private=private), _Request())
        assert wakes == ['kick']
    assets.add_comment(assets.CommentAddIn(project='P1', path='shots/a.png', text='example'), AssetRequest())
    assets.add_comment_v2(assets.AssetCommentV2In(**_body()), AssetRequest())
    assert wakes == ['kick']
