"""SET destinations: no paid work, only fixture-owned databases and folders."""
import asyncio
import json
import sqlite3
from contextlib import closing
from unittest.mock import patch

import pytest
from fastapi import HTTPException
from starlette.requests import Request

from app import db, repo
from app.models import GenerationCreate, GenRequestIn, WorkspaceContext
from app.repo import generation_asset_destinations as ledger
from app.routers import assets, gen_requests
from app.services import asset_destination_admission as admission, db_scrub
from app.usecases import gen_requests as flow
from test_asset_sync import storage


@pytest.fixture
def setup(storage, monkeypatch):
    conn, base = storage
    repo.ensure_default_worker()
    root = base / 'assets'
    (root / 'first').mkdir(parents=True)
    (root / 'second').mkdir()
    monkeypatch.setattr(assets, 'ASSETS_ROOT', base / 'internal')
    monkeypatch.setattr(assets, '_owner_mounts', lambda owner: [])
    monkeypatch.setattr(assets, '_auto_project_mounts', lambda *args, **kwargs: [
        {'name': 'Project', 'project_id': 'p', 'path': str(root)}])
    monkeypatch.setattr(flow, 'MANAGE_ENABLED', False)
    monkeypatch.setattr(flow.agent_signals, 'signal', lambda *a: None)
    monkeypatch.setattr(flow, 'journal_generation_event', lambda *a, **kw: None)
    monkeypatch.setattr(gen_requests, 'schedule_telemetry_drain', lambda *a, **kw: None)
    monkeypatch.setattr(gen_requests, '_require_account', lambda request: {'email': 'artist@example.com', 'creator_uid': 'artist'})
    monkeypatch.setattr(gen_requests, 'assert_account_current', lambda *a: None)
    monkeypatch.setattr(gen_requests, 'expected_account_differs', lambda *a: False)
    monkeypatch.setattr(gen_requests, 'AUTH_ENABLED', False)
    request = Request({'type': 'http', 'method': 'POST', 'path': '/', 'headers': [], 'client': ('127.0.0.1', 1)})
    return conn, base, request


def submit(setup, destinations, key='11111111-1111-4111-8111-111111111111'):
    return asyncio.run(gen_requests.create_gen_request(GenRequestIn(kind='create',
        workspace=WorkspaceContext(scope='personal'), idempotency_key=key,
        create=GenerationCreate(prompt='test', model='model', asset_destinations=destinations)), setup[2]))


def test_same_request_is_one_generation_and_destinations_never_enter_recipe(setup):
    items = [{'project': 'Project', 'dir': 'first', 'project_id': 'p'}]
    first = submit(setup, items + items)
    assert submit(setup, items)['id'] == first['id']
    conn = setup[0]
    assert conn.execute('SELECT COUNT(*) FROM generation').fetchone()[0] == 1
    assert conn.execute('SELECT COUNT(*) FROM generation_asset_destination').fetchone()[0] == 1
    assert 'asset_destinations' not in repo.gen_recipe(first['id'])
    with pytest.raises(HTTPException) as caught:
        submit(setup, [{'project': 'Project', 'dir': 'second'}])
    assert caught.value.status_code == 409


@pytest.mark.parametrize('item,status', [
    ({'project': 'Project', 'dir': '../outside'}, 400),
    ({'project': 'Project', 'dir': 'missing'}, 404),
    ({'project': 'Project', 'dir': 'first', 'project_id': 'q'}, 409),
    ({'project': 'imp/cap', 'dir': ''}, 400),
])
def test_invalid_destination_leaves_no_placeholder_intent_or_claimable_request(setup, item, status):
    with pytest.raises(HTTPException) as caught:
        submit(setup, [item])
    assert caught.value.status_code == status
    assert caught.value.headers['X-MVHub-Submission'] == 'not-started'
    for table in ('generation', 'generation_asset_destination', 'gen_request'):
        assert setup[0].execute(f'SELECT COUNT(*) FROM {table}').fetchone()[0] == 0


def test_permission_and_workspace_fail_before_submission(setup, monkeypatch):
    def forbidden(*a, **kw):
        raise HTTPException(403, 'test-denied')
    monkeypatch.setattr('app.deps.require_project_role', forbidden)
    with pytest.raises(HTTPException) as caught:
        submit(setup, [{'project': 'Project', 'dir': 'first'}])
    assert caught.value.status_code == 403
    monkeypatch.setattr('app.deps.require_project_role', lambda *a, **kw: None)
    setup[0].execute("UPDATE project SET workspace_scope='team',workspace_id='team-one' WHERE id='p'")
    with pytest.raises(HTTPException) as caught:
        submit(setup, [{'project': 'Project', 'dir': 'first'}])
    assert caught.value.status_code == 409
    assert setup[0].execute('SELECT COUNT(*) FROM gen_request').fetchone()[0] == 0


def test_destination_insert_failure_rolls_back_placeholder_and_cannot_be_claimed(setup, monkeypatch):
    def fail(*a, **kw):
        raise RuntimeError('injected intent failure')
    monkeypatch.setattr(ledger, 'store', fail)
    with pytest.raises(RuntimeError, match='injected'):
        submit(setup, [{'project': 'Project', 'dir': 'first'}])
    conn = setup[0]
    assert conn.execute('SELECT COUNT(*) FROM generation').fetchone()[0] == 0
    assert conn.execute('SELECT COUNT(*) FROM generation_asset_destination').fetchone()[0] == 0
    assert conn.execute("SELECT COUNT(*) FROM gen_request WHERE status!='preparing'").fetchone()[0] == 0


def test_old_contract_without_field_equals_empty_list(setup):
    first = submit(setup, [])
    row = setup[0].execute('SELECT payload FROM gen_request').fetchone()
    assert 'asset_destinations' not in json.loads(row[0])['_idempotency_contract']['create']
    assert submit(setup, [])['id'] == first['id']


def test_internal_virtual_root_maps_only_to_real_child_and_manual_is_workspace_independent(setup, monkeypatch):
    conn, base, request = setup
    (base / 'internal/imports').mkdir(parents=True)
    item = assets.generation_destinations(request, [{'project': 'imp/cap', 'dir': 'imports'}],
        {'scope': 'personal'}, 'artist')[0]
    assert (item['kind'], item['project_name'], item['relative_dir']) == ('internal', 'imports', '')
    monkeypatch.setattr(assets, '_owner_mounts', lambda owner: [{'name': 'Manual', 'path': str(base / 'assets'), 'owner': owner}])
    assert assets.generation_destinations(request, [{'project': 'Manual', 'dir': ''}],
        {'scope': 'team', 'id': 'other'}, 'artist')[0]['kind'] == 'manual'


@pytest.mark.parametrize('profile', ['transfer', 'snapshot'])
def test_both_export_profiles_remove_all_generation_destination_rows(tmp_path, profile):
    path = tmp_path / 'export.db'
    with closing(sqlite3.connect(path)) as conn, conn:
        conn.execute('CREATE TABLE app_setting(key TEXT PRIMARY KEY, value TEXT)')
        conn.execute('CREATE TABLE generation_asset_destination(root_path TEXT)')
        conn.execute('INSERT INTO generation_asset_destination VALUES(?)', (str(tmp_path / 'private'),))
    if profile == 'transfer':
        db_scrub.strip_transfer_secrets(path)
    else:
        db_scrub.scrub_test_snapshot_db(path, create_test_admin=False)
    with closing(sqlite3.connect(path)) as conn:
        assert conn.execute('SELECT COUNT(*) FROM generation_asset_destination').fetchone()[0] == 0


def test_scrub_fails_if_rows_cannot_be_removed(tmp_path):
    path = tmp_path / 'blocked.db'
    with closing(sqlite3.connect(path)) as conn, conn:
        conn.execute('CREATE TABLE generation_asset_destination(root_path TEXT)')
        conn.execute("INSERT INTO generation_asset_destination VALUES('fake')")
        conn.execute("CREATE TRIGGER keep_intent BEFORE DELETE ON generation_asset_destination BEGIN SELECT RAISE(IGNORE); END")
        with pytest.raises(RuntimeError, match='remain'):
            db_scrub.scrub_generation_asset_destinations(conn)


def test_schema_guard_requires_columns_and_unique_due_indexes(storage):
    conn, _ = storage
    ledger.validate_schema(conn)
    conn.execute('DROP INDEX idx_generation_asset_destination_due')
    with pytest.raises(RuntimeError, match='schema_mismatch'):
        ledger.validate_schema(conn)
    assert not conn.execute("SELECT 1 FROM schema_migrations WHERE migration_id LIKE '%generation_asset_destination%'").fetchone()


@pytest.fixture
def worker(setup, monkeypatch):
    from app import active_account, config
    from app.services import generation_asset_destinations as worker, media_cache, shared_connection
    from test_asset_sync import PNG
    conn, base, _ = setup
    monkeypatch.setattr(active_account, 'account_key', lambda: '')
    monkeypatch.setattr(active_account, 'active_uid', lambda: 'artist')
    monkeypatch.setattr(shared_connection, 'base_url', lambda: 'http://test.invalid')
    monkeypatch.setattr(config, 'AUTH_ENABLED', False)
    monkeypatch.setattr(config, 'READ_ONLY', False)
    monkeypatch.setattr(config, 'MEDIA_DIR', base / 'media')
    monkeypatch.setattr(config, 'ASSETS_ROOT', base / 'internal')
    monkeypatch.setattr(media_cache, 'MEDIA_DIR', base / 'media')
    (base / 'media').mkdir()
    (base / 'media/one.png').write_bytes(PNG)
    (base / 'media/two.png').write_bytes(PNG + b'other')
    async def cache(url, **kwargs):
        return media_cache.MediaCacheResult('/media/' + url.rsplit('/', 1)[-1], 'cached')
    monkeypatch.setattr(media_cache, 'cache_url_result', cache)
    gen = submit(setup, [{'project': 'Project', 'dir': 'first'}, {'project': 'Project', 'dir': 'second'}])
    return worker, gen['id'], conn, base


def finish(worker, mode='fulfill'):
    service, gid, conn, base = worker
    if mode == 'fulfill':
        rid = conn.execute('SELECT id FROM gen_request WHERE gen_id=?', (gid,)).fetchone()[0]
        assert repo.apply_local_fulfillment(gid, rid, asset_type='image', asset_path='https://test.invalid/one.png',
            asset_thumb=None, job_id='fake-job', created_at=None, sort_ts=None, status='done', error=None, request_status='done')
    else:
        from app.repo import generation_sync
        conn.execute('UPDATE generation SET job_id=? WHERE id=?', ('fake-job', gid))
        repo.upsert_synced_generation({'generation': {'id': 'fake-job', 'status': 'done', 'prompt': 'test',
            'model': 'model', 'params': {}, 'creator_uid': 'artist'}, 'asset': {'type': 'image', 'file_path': 'https://test.invalid/one.png'},
            'references': []}, 'me', workspace={'scope': 'personal', 'id': None, 'name': None})
    conn.execute("INSERT INTO asset(id,generation_id,type,file_path) VALUES('second-result',?,'image','/media/two.png')", (gid,))


def tick(worker):
    service, _, conn, _ = worker
    conn.execute('UPDATE generation_asset_destination SET next_attempt_at=0')
    return asyncio.run(service.process_one())


@pytest.mark.parametrize('mode', ['fulfill', 'sync'])
def test_all_results_copy_to_all_folders_without_extra_generation_or_overwrite(worker, mode):
    from app.services import asset_destination
    service, gid, conn, base = worker
    assert not tick(worker)
    finish(worker, mode)
    (base / 'assets/first/one.png').write_bytes(b'user original')
    assert tick(worker)
    assert tick(worker)
    for _ in range(4):
        assert asset_destination.process_one()
    for _ in range(4):
        tick(worker)
    assert {row[0] for row in conn.execute('SELECT state FROM generation_asset_destination')} == {'ready'}
    assert (base / 'assets/first/one.png').read_bytes() == b'user original'
    assert (base / 'assets/first/one_2.png').read_bytes() == (base / 'media/one.png').read_bytes()
    assert (base / 'assets/second/two.png').read_bytes() == (base / 'media/two.png').read_bytes()
    assert conn.execute('SELECT COUNT(*) FROM generation').fetchone()[0] == 1
    assert conn.execute('SELECT COUNT(*) FROM gen_request').fetchone()[0] == 1
    assert not asset_destination.process_one()


def test_restart_reclaims_expired_lease_and_deduplicates_result_identity(worker):
    service, gid, conn, base = worker
    finish(worker)
    conn.execute("UPDATE generation_asset_destination SET state='preparing',lease_token='old-process',lease_until=1")
    assert tick(worker)
    conn.execute("UPDATE asset SET id='new-asset-id' WHERE id='second-result'")
    conn.execute("UPDATE generation_asset_destination SET state='preparing',lease_token=NULL,lease_until=NULL")
    for _ in range(2):
        tick(worker)
    assert conn.execute('SELECT COUNT(*) FROM asset_destination_outbox').fetchone()[0] == 4


def test_new_generation_with_same_results_reaches_ready_independently(worker, setup):
    from app.services import asset_destination
    service, _, conn, base = worker
    finish(worker)
    for _ in range(2):
        tick(worker)
    for _ in range(4):
        asset_destination.process_one()
    for _ in range(2):
        tick(worker)
    assert {item['state'] for item in service.status(conn, 'artist')} == {'ready'}
    second = submit(setup, [{'project': 'Project', 'dir': 'first'}], key='22222222-2222-4222-8222-222222222222')
    second_worker = (service, second['id'], conn, base)
    conn.execute("UPDATE asset SET id='first-second-result' WHERE id='second-result'")
    finish(second_worker)
    tick(second_worker)
    for _ in range(2):
        asset_destination.process_one()
    for _ in range(3):
        tick(second_worker)
    assert {item['state'] for item in service.status(conn, 'artist')} == {'ready'}
    assert len(list((base / 'assets/first').iterdir())) == 2


def test_explicit_upload_is_not_blocked_by_deleted_generation_with_same_content(worker):
    from pathlib import Path
    from app.services import asset_destination
    _, gid, conn, base = worker
    finish(worker)
    tick(worker)
    queued = dict(conn.execute("SELECT o.*,l.path,l.original_file_path,b.sha256,b.bytes,b.media_type "
        "FROM asset_destination_outbox o JOIN asset_location l ON l.location_id=o.local_location_id "
        "JOIN asset_blob b ON b.asset_content_id=o.asset_content_id WHERE o.original_name='one.png'").fetchone())
    repo.delete_generation(gid)
    asset_destination.register(conn, path=Path(queued['path']), file_path=queued['original_file_path'],
        digest=queued['sha256'], size=queued['bytes'], media_type=queued['media_type'], owner='artist', name='one.png',
        destination={'kind': queued['destination_kind'], 'project_name': queued['project_name'], 'project_id': queued['project_id'],
            'root_path': queued['root_path'], 'relative_dir': queued['relative_dir']})
    assert asset_destination.process_one()
    assert (base / 'assets/first/one.png').read_bytes() == (base / 'media/one.png').read_bytes()


@pytest.mark.parametrize('change', ['delete', 'permission', 'root', 'owner', 'workspace', 'account', 'target_workspace'])
def test_rechecks_before_copy_and_never_writes_revoked_destinations(worker, monkeypatch, change):
    from app import config
    from app.services import asset_destination
    service, gid, conn, base = worker
    finish(worker)
    tick(worker)
    if change == 'delete':
        repo.delete_generation(gid)
        assert repo.restore_generation(gid)
    elif change == 'permission':
        monkeypatch.setattr(config, 'AUTH_ENABLED', True)
    elif change == 'root':
        conn.execute("UPDATE project SET asset_root_path=? WHERE id='p'", (str(base / 'other'),))
    elif change == 'owner':
        conn.execute("UPDATE generation SET creator_uid='another' WHERE id=?", (gid,))
    elif change == 'account':
        conn.execute("INSERT INTO project_member VALUES('p','artist','creator')")
        conn.execute("INSERT INTO account(email,password_hash,status) VALUES('','unused','rejected')")
        monkeypatch.setattr(config, 'AUTH_ENABLED', True)
    elif change == 'target_workspace':
        conn.execute("UPDATE project SET workspace_scope='team',workspace_id='other' WHERE id='p'")
    else:
        conn.execute("UPDATE generation SET workspace_scope='team',workspace_id='other' WHERE id=?", (gid,))
    assert asset_destination.process_one()
    assert not list((base / 'assets/first').iterdir())
    assert (base / 'media/one.png').is_file()
    if change == 'delete':
        assert {r[0] for r in conn.execute('SELECT state FROM generation_asset_destination')} == {'skipped'}


@pytest.mark.parametrize('failure', ['capacity', 'transient', 'permanent'])
def test_download_failures_are_classified_and_capped_at_five(worker, monkeypatch, failure):
    from app.services import media_cache
    service, gid, conn, base = worker
    finish(worker)
    async def fail(*a, **kw):
        return media_cache.MediaCacheResult(None, failure)
    monkeypatch.setattr(media_cache, 'cache_url_result', fail)
    for _ in range(12):
        tick(worker)
    rows = conn.execute('SELECT state,attempts,last_error FROM generation_asset_destination').fetchall()
    assert {(r['state'], r['attempts']) for r in rows} == {('failed', 1 if failure == 'permanent' else 5)}
    assert not conn.execute('SELECT 1 FROM asset_destination_outbox').fetchone()
    assert all('http' not in r['last_error'] and str(base) not in r['last_error'] for r in rows)


def test_read_only_direct_calls_and_account_server_changes_do_not_write(worker, monkeypatch):
    from app import config, active_account
    from app.services import shared_connection, asset_destination
    service, gid, conn, base = worker
    finish(worker)
    before = [tuple(row) for row in conn.execute('SELECT * FROM generation_asset_destination')]
    monkeypatch.setattr(config, 'READ_ONLY', True)
    assert not tick(worker)
    assert not asset_destination.process_one()
    assert before == [tuple(row) for row in conn.execute('SELECT * FROM generation_asset_destination')]
    monkeypatch.setattr(config, 'READ_ONLY', False)
    monkeypatch.setattr(active_account, 'account_key', lambda: 'other@example.com')
    assert not tick(worker)
    monkeypatch.setattr(active_account, 'account_key', lambda: '')
    monkeypatch.setattr(shared_connection, 'base_url', lambda: 'http://other.invalid')
    assert not tick(worker)


def test_copy_retry_is_bounded_reports_partial_and_never_recreates_generation(worker, monkeypatch):
    from app.services import asset_destination
    service, gid, conn, base = worker
    finish(worker)
    tick(worker)
    tick(worker)
    assert asset_destination.process_one()
    first = service.status(conn, 'artist')
    assert any(item['ready'] == 1 and item['total'] == 2 for item in first)
    original_open = type(base).open
    def fail_stage(path, *args, **kwargs):
        if path.name.startswith('.asset-destination-'):
            raise OSError('synthetic disk full')
        return original_open(path, *args, **kwargs)
    with monkeypatch.context() as patcher:
        patcher.setattr(type(base), 'open', fail_stage)
        for _ in range(20):
            conn.execute('UPDATE asset_destination_outbox SET next_retry_at=0')
            asset_destination.process_one()
    failed = conn.execute("SELECT attempts FROM asset_destination_outbox WHERE state='failed'").fetchall()
    assert len(failed) == 3 and all(row[0] == 5 for row in failed)
    for _ in range(2):
        tick(worker)
    service.retry(conn, 'artist')
    for _ in range(2):
        tick(worker)
    for _ in range(3):
        asset_destination.process_one()
    for _ in range(2):
        tick(worker)
    assert {item['state'] for item in service.status(conn, 'artist')} == {'ready'}
    assert conn.execute('SELECT COUNT(*) FROM gen_request').fetchone()[0] == 1


@pytest.mark.parametrize('profile', ['transfer', 'snapshot'])
def test_backup_strips_linked_copy_jobs_and_request_destination_contracts(worker, profile):
    service, gid, conn, base = worker
    finish(worker)
    tick(worker)
    copied = base / 'export.db'
    with closing(sqlite3.connect(copied)) as output:
        conn.backup(output)
    if profile == 'transfer':
        db_scrub.strip_transfer_secrets(copied)
    else:
        db_scrub.scrub_test_snapshot_db(copied, create_test_admin=False)
    with closing(sqlite3.connect(copied)) as exported:
        assert exported.execute('SELECT COUNT(*) FROM generation_asset_destination').fetchone()[0] == 0
        assert exported.execute('SELECT COUNT(*) FROM asset_destination_outbox').fetchone()[0] == 0
        payload = exported.execute('SELECT payload FROM gen_request').fetchone()[0]
        assert 'asset_destinations' not in payload



def queue_uploaded_result(worker, source='upload'):
    import hashlib
    from app.services import asset_destination
    _, _, _, base = worker
    path = base / 'media/one.png'
    return asset_destination.register(worker[2], path=path, file_path='asset:imports|one.png',
        digest=hashlib.sha256(path.read_bytes()).hexdigest(), size=path.stat().st_size,
        media_type='image', owner='artist', name='one.png', source=source,
        destination={'kind': 'project', 'project_name': 'Project', 'project_id': 'p',
                     'root_path': str(base / 'assets'), 'relative_dir': 'first'})


@pytest.mark.parametrize('deleted', [False, True])
def test_waiting_upload_survives_preparing_or_deleted_generation(worker, deleted):
    from app.services import asset_destination
    service, gid, conn, base = worker
    upload = queue_uploaded_result(worker)
    finish(worker)
    tick(worker)
    conn.execute("UPDATE generation_asset_destination SET state='preparing' WHERE relative_dir='first'")
    assert conn.execute('SELECT upload_requested FROM asset_destination_outbox WHERE sync_id=?',
                        (upload['sync_id'],)).fetchone()[0] == 1
    if deleted:
        repo.delete_generation(gid)
    assert asset_destination.process_one()
    assert (base / 'assets/first/one.png').read_bytes() == (base / 'media/one.png').read_bytes()
    if deleted:
        assert {row['state'] for row in service.status(conn, 'artist')} == {'skipped'}


def test_generation_only_copy_requires_a_current_requester(worker):
    from app.services import asset_destination
    _, gid, conn, base = worker
    finish(worker)
    tick(worker)
    assert {row[0] for row in conn.execute('SELECT upload_requested FROM asset_destination_outbox')} == {0}
    repo.delete_generation(gid)
    assert asset_destination.process_one()
    assert not list((base / 'assets/first').iterdir())
    assert conn.execute("SELECT state FROM asset_destination_outbox WHERE original_name='one.png'").fetchone()[0] == 'failed'


def test_one_current_generation_can_copy_but_revoked_requester_is_not_ready(worker, setup):
    from app.services import asset_destination
    service, gid, conn, base = worker
    finish(worker)
    second = submit(setup, [{'project': 'Project', 'dir': 'first'}], key='33333333-3333-4333-8333-333333333333')
    conn.execute("UPDATE asset SET id='first-second-result' WHERE id='second-result'")
    finish((service, second['id'], conn, base))
    for _ in range(6):
        tick(worker)
    assert {row[0] for row in conn.execute('SELECT state FROM generation_asset_destination')} == {'copying'}
    conn.execute("UPDATE generation SET workspace_scope='team',workspace_id='revoked' WHERE id=?", (gid,))
    for _ in range(4):
        asset_destination.process_one()
    for _ in range(6):
        tick(worker)
    assert conn.execute('SELECT state FROM generation_asset_destination WHERE generation_id=?', (second['id'],)).fetchone()[0] == 'ready'
    assert {row[0] for row in conn.execute('SELECT state FROM generation_asset_destination WHERE generation_id=?', (gid,))} == {'failed'}
    assert len(list((base / 'assets/first').iterdir())) == 2
    assert not list((base / 'assets/second').iterdir())


@pytest.mark.parametrize('state', ['ready', 'failed'])
@pytest.mark.parametrize('source', ['upload', 'generation'])
def test_new_request_resets_completed_or_failed_copy_and_its_source(worker, state, source):
    conn = worker[2]
    receipt = queue_uploaded_result(worker)
    conn.execute("UPDATE asset_destination_outbox SET state=?,attempts=5,last_error_code='old',next_retry_at=9999999999,upload_requested=?",
                 (state, int(source != 'upload')))
    again = queue_uploaded_result(worker, source)
    row = conn.execute('SELECT state,attempts,last_error_code,next_retry_at,upload_requested FROM asset_destination_outbox').fetchone()
    assert again['sync_id'] == receipt['sync_id']
    assert tuple(row) == ('queued', 0, None, 0, int(source == 'upload'))


@pytest.mark.parametrize('state', ['queued', 'copying', 'retrying'])
@pytest.mark.parametrize('upload_requested,source', [(0, 'upload'), (1, 'generation')])
def test_pending_upload_intent_is_promoted_and_never_lowered(worker, state, upload_requested, source):
    conn = worker[2]
    queue_uploaded_result(worker)
    conn.execute('UPDATE asset_destination_outbox SET state=?,upload_requested=?,attempts=3', (state, upload_requested))
    queue_uploaded_result(worker, source)
    assert tuple(conn.execute('SELECT state,upload_requested,attempts FROM asset_destination_outbox').fetchone()) == (state, 1, 3)


def test_upload_promotion_during_copy_keeps_the_upload_retry_policy(worker, monkeypatch):
    from app.services import asset_destination
    _, gid, conn, base = worker
    finish(worker)
    tick(worker)
    conn.execute("UPDATE asset_destination_outbox SET attempts=4 WHERE original_name='one.png'")
    original_open = type(base).open
    def fail_stage(path, *args, **kwargs):
        if path.name.startswith('.asset-destination-'):
            queue_uploaded_result(worker)
            raise OSError('synthetic disk full')
        return original_open(path, *args, **kwargs)
    monkeypatch.setattr(type(base), 'open', fail_stage)
    assert asset_destination.process_one()
    row = conn.execute("SELECT state,attempts,upload_requested FROM asset_destination_outbox WHERE original_name='one.png'").fetchone()
    assert tuple(row) == ('retrying', 5, 1)
    repo.delete_generation(gid)
    conn.execute('UPDATE asset_destination_outbox SET next_retry_at=0')
    for _ in range(2):
        assert asset_destination.process_one()
    assert tuple(conn.execute("SELECT state,attempts FROM asset_destination_outbox WHERE original_name='one.png'").fetchone()) == ('retrying', 6)


def test_old_outbox_gains_upload_flag_without_changing_rows_or_v1_baseline(worker):
    from app import db_asset_destination, schema_compat
    conn = worker[2]
    queue_uploaded_result(worker)
    conn.execute('ALTER TABLE asset_destination_outbox DROP COLUMN upload_requested')
    before = [tuple(row) for row in conn.execute('SELECT * FROM asset_destination_outbox')]
    migrations = [tuple(row) for row in conn.execute('SELECT * FROM schema_migrations')]
    indexes = [tuple(row) for row in conn.execute('PRAGMA index_list(asset_destination_outbox)')]
    db_asset_destination.migrate(conn)
    db_asset_destination.migrate(conn)
    columns = [row[1] for row in conn.execute('PRAGMA table_info(asset_destination_outbox)')]
    assert columns[-1] == 'upload_requested'
    assert [tuple(row)[:-1] for row in conn.execute('SELECT * FROM asset_destination_outbox')] == before
    assert conn.execute('SELECT upload_requested FROM asset_destination_outbox').fetchone()[0] == 1
    assert [tuple(row) for row in conn.execute('PRAGMA index_list(asset_destination_outbox)')] == indexes
    assert [tuple(row) for row in conn.execute('SELECT * FROM schema_migrations')] == migrations
    assert schema_compat.BASELINES['content_asset_destination'].migration_id == 'content_asset_destination.v1'
    assert schema_compat.inspect_schema(conn, 'content').status == 'compatible'
    old_insert = dict(conn.execute('SELECT * FROM asset_destination_outbox').fetchone())
    old_insert.pop('upload_requested')
    old_insert.update(sync_id='old-code-insert', original_name='other.png')
    conn.execute('INSERT INTO asset_destination_outbox (' + ','.join(old_insert) + ') VALUES (' + ','.join('?' for _ in old_insert) + ')', tuple(old_insert.values()))
    assert conn.execute("SELECT upload_requested FROM asset_destination_outbox WHERE sync_id='old-code-insert'").fetchone()[0] == 1
