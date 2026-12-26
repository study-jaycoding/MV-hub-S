"""SET destinations: no paid work, only fixture-owned databases and folders."""
import asyncio
import json
import sqlite3
import threading
import time
from pathlib import Path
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
from test_asset_sync import storage, root_probe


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


def test_account_switch_during_folder_check_keeps_request_account_in_ledger(setup, monkeypatch):
    # 폴더 확인(await) 도중 계정이 바뀌어도 장부는 접수 때 키·주인 — 작업자는 같은 키 장부만 집는다(배포판 이후 검토 12-05)
    from app import active_account
    current = {'key': 'artist@example.com', 'uid': 'user_artist'}
    monkeypatch.setattr(active_account, 'account_key', lambda: current['key'])
    monkeypatch.setattr(active_account, 'active_uid', lambda: current['uid'])
    check = assets.generation_destinations
    def switch_after_check(*a, **kw):
        result = check(*a, **kw)
        current.update(key='other@example.com', uid='user_other')
        return result
    monkeypatch.setattr(assets, 'generation_destinations', switch_after_check)
    submit(setup, [{'project': 'Project', 'dir': 'first', 'project_id': 'p'}])
    row = setup[0].execute('SELECT request_account_email, account_key, owner_uid FROM generation_asset_destination').fetchone()
    assert tuple(row) == ('artist@example.com', 'artist@example.com', 'user_artist')


def test_account_switch_while_reading_request_account_keeps_one_account_in_ledger(setup, monkeypatch):
    # 접수 계정을 읽는 순간 다른 스레드가 계정을 바꿔도 장부의 접수 계정·키·주인은 한 계정(배포판 이후 검토 12-05 Codex)
    from app import active_account
    pointer = {'email': 'artist@example.com', 'uid': 'user_artist'}
    monkeypatch.setattr(active_account, '_read_pointer', lambda: pointer)
    def read_then_switch(request):
        acc = {'email': active_account.active_email(), 'creator_uid': 'artist'}  # AUTH off 의 실제 규칙 — 활성 계정 이메일
        pointer.update(email='other@example.com', uid='user_other')
        return acc
    monkeypatch.setattr(gen_requests, '_require_account', read_then_switch)
    submit(setup, [{'project': 'Project', 'dir': 'first', 'project_id': 'p'}])
    row = setup[0].execute('SELECT request_account_email, account_key, owner_uid FROM generation_asset_destination').fetchone()
    assert tuple(row) == ('artist@example.com', 'artist@example.com', 'user_artist')


def test_signed_out_submit_keys_ledger_to_account_the_usecase_writes_to(setup, monkeypatch):
    # 미로그인('local') 제출 중 로그인되면 usecase 는 그 계정 DB 에 쓴다 — 장부 키·주인도 그 계정이어야 그 계정 작업자가 집어
    #   기존 검사(키≠접수 계정)로 실패를 드러낸다. 빈 키·접수 때 주인이면 아무도 안 집어 영구 대기(배포판 이후 검토 12-05 Codex 재확인 [6]·[7])
    from app import active_account
    pointer = {'value': None}
    monkeypatch.setattr(active_account, '_read_pointer', lambda: pointer['value'])
    monkeypatch.setattr(gen_requests, '_require_account',
                        lambda request: {'email': active_account.active_email() or 'local', 'creator_uid': None})
    def login_while_checking_account(*a):
        pointer['value'] = {'email': 'other@example.com', 'uid': 'user_other'}
    monkeypatch.setattr(gen_requests, 'assert_account_current', login_while_checking_account)
    submit(setup, [{'project': 'Project', 'dir': 'first', 'project_id': 'p'}])
    row = setup[0].execute('SELECT request_account_email, account_key, owner_uid FROM generation_asset_destination').fetchone()
    assert tuple(row) == ('local', 'other@example.com', 'user_other')


def test_internal_virtual_root_maps_only_to_real_child_and_manual_is_workspace_independent(setup, monkeypatch):
    conn, base, request = setup
    (base / 'internal/imports').mkdir(parents=True)
    item = assets.generation_destinations(request, [{'project': 'imp/cap', 'dir': 'imports'}],
        {'scope': 'personal'}, 'artist')[0]
    assert (item['kind'], item['project_name'], item['relative_dir']) == ('internal', 'imports', '')
    monkeypatch.setattr(assets, '_owner_mounts', lambda owner: [{'name': 'Manual', 'path': str(base / 'assets'), 'owner': owner}])
    assert assets.generation_destinations(request, [{'project': 'Manual', 'dir': ''}],
        {'scope': 'team', 'id': 'other'}, 'artist')[0]['kind'] == 'manual'


@pytest.mark.parametrize('stage', ['root', 'child', 'restore'])
def test_admission_bounds_all_filesystem_checks(setup, monkeypatch, stage):
    conn, base, request = setup
    entered, release = threading.Event(), threading.Event()
    root = base / 'assets'
    monkeypatch.setattr(admission, '_CHECK_TIMEOUT', .02)
    monkeypatch.setattr(admission, '_check_slots', threading.BoundedSemaphore(4))
    original_is_dir, original_resolve = Path.is_dir, Path.resolve
    def matches(path, expected):
        return str(path).removeprefix('\\\\?\\') == str(expected)
    def hold():
        entered.set()
        assert release.wait(3)
    def is_dir(path):
        if matches(path, root if stage == 'root' else root / 'first') and stage != 'restore': hold()
        return original_is_dir(path)
    def resolve(path, *args, **kwargs):
        if matches(path, root): hold()
        return original_resolve(path, *args, **kwargs)
    monkeypatch.setattr(Path, 'is_dir', is_dir)
    if stage == 'restore':
        monkeypatch.setattr(assets, '_restore_state', lambda: {'id': 'restore', 'confirmed': [{'name': 'Project', 'path': str(root)}]})
        monkeypatch.setattr(assets.project_names, 'manual_names', lambda owner: ())
        monkeypatch.setattr(Path, 'resolve', resolve)
    try:
        started = time.monotonic()
        with pytest.raises(HTTPException) as caught:
            submit(setup, [{'project': 'Project', 'dir': 'first'}])
        assert time.monotonic() - started < .5
        assert entered.is_set()
        assert caught.value.status_code == 503 and caught.value.detail == 'asset_root_unreachable'
        assert caught.value.headers['X-MVHub-Submission'] == 'not-started'
    finally:
        release.set()
        for thread in threading.enumerate():
            if thread.name == 'asset-admission-check':
                thread.join(1)
                assert not thread.is_alive()
    for table in ('generation', 'gen_request', 'generation_asset_destination'):
        assert conn.execute(f'SELECT COUNT(*) FROM {table}').fetchone()[0] == 0


def test_admission_busy_and_late_completion_never_submit(setup, monkeypatch):
    release = threading.Event()
    monkeypatch.setattr(admission, '_CHECK_TIMEOUT', .02)
    monkeypatch.setattr(admission, '_check_slots', threading.BoundedSemaphore(4))
    def held():
        assert release.wait(3)
        return True
    try:
        for _ in range(4):
            with pytest.raises(admission.DestinationError, match='asset_root_unreachable'):
                admission.check_filesystem(held)
        started = time.monotonic()
        with pytest.raises(HTTPException) as caught:
            submit(setup, [{'project': 'Project', 'dir': 'first'}])
        assert time.monotonic() - started < .5
        assert caught.value.status_code == 503 and caught.value.detail == 'asset_root_check_busy'
        assert caught.value.headers['X-MVHub-Submission'] == 'not-started'
    finally:
        release.set()
        for thread in threading.enumerate():
            if thread.name == 'asset-admission-check':
                thread.join(1)
                assert not thread.is_alive()
    for table in ('generation', 'gen_request', 'generation_asset_destination'):
        assert setup[0].execute(f'SELECT COUNT(*) FROM {table}').fetchone()[0] == 0
    assert submit(setup, [{'project': 'Project', 'dir': 'first'}])['id']


def test_admission_ignores_worker_late_success_cache(setup, monkeypatch):
    from app.services import asset_destination
    monkeypatch.setattr(asset_destination, 'root_reachable', lambda root: True)
    original = Path.is_dir
    root = setup[1] / 'assets'
    monkeypatch.setattr(Path, 'is_dir', lambda path: False if path == root else original(path))
    with pytest.raises(HTTPException) as caught:
        submit(setup, [{'project': 'Project', 'dir': 'first'}])
    assert caught.value.status_code == 503 and caught.value.detail == 'asset_root_unreachable'


@pytest.mark.parametrize('directory,status,code', [
    ('absent', 404, 'asset_destination_not_found'), ('../escape', 400, 'unsafe_asset_destination')])
def test_admission_keeps_missing_child_and_path_guards(setup, directory, status, code):
    with pytest.raises(HTTPException) as caught:
        submit(setup, [{'project': 'Project', 'dir': directory}])
    assert caught.value.status_code == status and caught.value.detail == code
    assert caught.value.headers['X-MVHub-Submission'] == 'not-started'
    assert setup[0].execute('SELECT COUNT(*) FROM generation').fetchone()[0] == 0


@pytest.mark.parametrize('kind,project,status,detail', [
    ('internal', 'imports', 404, 'asset_destination_not_found'),
    ('internal', 'captures', 404, 'asset_destination_not_found'),
    ('local', 'Local', 404, '프로젝트 없음'),
    ('manual', 'Manual', 503, 'asset_root_unreachable'),
    ('project', 'Project', 503, 'asset_root_unreachable'),
])
def test_definitely_missing_destination_root_keeps_original_status(setup, monkeypatch, kind, project, status, detail):
    _, base, _ = setup
    missing = base / 'absent'
    if kind == 'manual':
        monkeypatch.setattr(assets, '_owner_mounts', lambda owner: [{'name': project, 'path': str(missing), 'owner': owner}])
    elif kind == 'project':
        monkeypatch.setattr(assets, '_auto_project_mounts', lambda *a: [{'name': project, 'project_id': 'p', 'path': str(missing)}])
    with pytest.raises(HTTPException) as caught:
        submit(setup, [{'project': project, 'dir': ''}])
    assert (caught.value.status_code, caught.value.detail) == (status, detail)
    assert caught.value.headers['X-MVHub-Submission'] == 'not-started'


@pytest.mark.parametrize('project', ['imports', 'Local'])
def test_local_root_os_error_is_not_classified_as_missing(setup, monkeypatch, project):
    root = setup[1] / 'internal' / project
    original = Path.stat
    def denied(path, *args, **kwargs):
        if str(path).removeprefix('\\\\?\\') == str(root):
            raise PermissionError('unreadable test root')
        return original(path, *args, **kwargs)
    monkeypatch.setattr(Path, 'stat', denied)
    with pytest.raises(HTTPException) as caught:
        submit(setup, [{'project': project, 'dir': ''}])
    assert (caught.value.status_code, caught.value.detail) == (503, 'asset_root_unreachable')


@pytest.mark.parametrize('strict,allowed,status', [(False, False, 404), (False, True, 403), (True, False, 403)])
def test_automatic_mount_checks_role_only_after_allowed_for_upload(setup, monkeypatch, strict, allowed, status):
    calls = []
    monkeypatch.setattr(assets, '_allowed_mount', lambda *a: allowed)
    def forbidden(*args, **kwargs):
        calls.append(True)
        raise HTTPException(403, 'test-denied')
    monkeypatch.setattr('app.deps.require_project_role', forbidden)
    with pytest.raises(HTTPException) as caught:
        assets.folder_destination(setup[2], 'Project', 'first', 'artist', strict=strict, workspace={'scope': 'personal'})
    assert caught.value.status_code == status
    assert bool(calls) is (strict or allowed)
    if status == 404:
        assert caught.value.detail == '프로젝트 폴더를 확인할 수 없습니다'


@pytest.mark.parametrize('change', ['account', 'database'])
def test_context_change_during_admission_is_not_started_and_creates_nothing(setup, monkeypatch, change):
    from app import active_account
    entered, release = threading.Event(), threading.Event()
    original = admission.admit
    epoch = [active_account.account_epoch()]
    monkeypatch.setattr(active_account, 'account_epoch', lambda: epoch[0])
    def held(*args, **kwargs):
        entered.set()
        assert release.wait(3)
        return original(*args, **kwargs)
    monkeypatch.setattr(admission, 'admit', held)
    async def check():
        task = asyncio.create_task(asyncio.to_thread(submit, setup, [{'project': 'Project', 'dir': 'first'}]))
        try:
            assert await asyncio.to_thread(entered.wait, 1)
            if change == 'account':
                epoch[0] += 1
            else:
                def changed(**kwargs):
                    raise db.DatabaseEpochChanged(db.DatabaseEpochChanged.code)
                monkeypatch.setattr(db, 'require_share_operation_epoch', changed)
        finally:
            release.set()
            with pytest.raises(HTTPException) as caught:
                await task
        assert caught.value.status_code == 409
        assert caught.value.headers['X-MVHub-Submission'] == 'not-started'
        assert caught.value.detail == ('asset_destination_account_changed' if change == 'account' else db.DatabaseEpochChanged.code)
    asyncio.run(check())
    for table in ('generation', 'gen_request', 'generation_asset_destination'):
        assert setup[0].execute(f'SELECT COUNT(*) FROM {table}').fetchone()[0] == 0


@pytest.mark.parametrize('renamed,approved', [(False, True), (True, True), (True, False)])
def test_admission_restored_approval_and_metadata_stay_outside_probe(setup, monkeypatch, renamed, approved):
    _, base, request = setup
    root = base / 'assets'
    if renamed:
        repo.update_project_identity('p', name='Renamed')
    name = 'Renamed' if renamed else 'Project'
    monkeypatch.setattr(assets, '_auto_project_mounts', lambda *args: [
        {'name': name, 'project_id': 'p', 'path': str(root)}])
    state = {'id': 'restore', 'confirmed': [{'name': 'Project', 'path': str(root if approved else base / 'other')} ]}
    monkeypatch.setattr(assets, '_restore_state', lambda: state)
    def metadata(owner):
        assert threading.current_thread().name != 'asset-admission-check'
        return ()
    monkeypatch.setattr(assets, '_owner_mounts', metadata)
    monkeypatch.setattr(assets.project_names, 'manual_names', metadata)
    if approved:
        result = assets.generation_destinations(request, [{'project': name, 'dir': 'first'}], {'scope': 'personal'}, 'artist')
        assert result[0]['project_id'] == 'p'
        assert result[0]['root_fingerprint'] == admission.root_fingerprint(str(root))
    else:
        with pytest.raises(HTTPException) as caught:
            assets.generation_destinations(request, [{'project': name, 'dir': 'first'}], {'scope': 'personal'}, 'artist')
        assert caught.value.status_code == 404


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
    assert not asset_destination.process_one()
    assert conn.execute('SELECT COUNT(*) FROM asset_destination_outbox').fetchone()[0] == 0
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
    assert conn.execute('SELECT COUNT(*) FROM asset_destination_outbox').fetchone()[0] == 0
    assert all(len(json.loads(r[0])) == 2 for r in conn.execute('SELECT results_json FROM generation_asset_destination'))
    assert len(list((base / 'assets/first').iterdir())) == 2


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
    repo.delete_generation(gid)
    approve_uploaded_result(worker)
    assert not tick(worker)
    assert asset_destination.process_one()
    assert (base / 'assets/first/one.png').read_bytes() == (base / 'media/one.png').read_bytes()


@pytest.mark.parametrize('change', ['delete', 'permission', 'root', 'owner', 'workspace', 'account', 'target_workspace'])
def test_rechecks_before_copy_and_never_writes_revoked_destinations(worker, monkeypatch, change):
    from app import config
    from app.services import asset_destination
    service, gid, conn, base = worker
    finish(worker)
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
    tick(worker)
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
    original_open = type(base).open
    def fail_stage(path, *args, **kwargs):
        if path.name.startswith('.asset-destination-') and (base / 'assets/first/one.png').exists():
            raise OSError('synthetic disk full')
        return original_open(path, *args, **kwargs)
    with monkeypatch.context() as patcher:
        patcher.setattr(type(base), 'open', fail_stage)
        tick(worker)
        first = service.status(conn, 'artist')
        assert any(item['ready'] == 1 and item['total'] == 2 for item in first)
        for _ in range(12):
            tick(worker)
    failed = conn.execute("SELECT attempts FROM generation_asset_destination WHERE state='failed'").fetchall()
    assert len(failed) == 2 and all(row[0] == 5 for row in failed)
    assert conn.execute('SELECT COUNT(*) FROM asset_destination_outbox').fetchone()[0] == 0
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
def test_backup_strips_intents_and_contracts_but_preserves_uploads(worker, profile):
    service, gid, conn, base = worker
    finish(worker)
    tick(worker)
    queue_uploaded_result(worker)
    copied = base / 'export.db'
    with closing(sqlite3.connect(copied)) as output:
        conn.backup(output)
    if profile == 'transfer':
        db_scrub.strip_transfer_secrets(copied)
    else:
        db_scrub.scrub_test_snapshot_db(copied, create_test_admin=False)
    with closing(sqlite3.connect(copied)) as exported:
        assert exported.execute('SELECT COUNT(*) FROM generation_asset_destination').fetchone()[0] == 0
        assert exported.execute('SELECT COUNT(*) FROM asset_destination_outbox').fetchone()[0] == 1
        payload = exported.execute('SELECT payload FROM gen_request').fetchone()[0]
        assert 'asset_destinations' not in payload



def queue_uploaded_result(worker):
    import hashlib
    from app.services import asset_destination
    _, _, _, base = worker
    path = base / 'media/one.png'
    return asset_destination.register(worker[2], path=path, file_path='asset:imports|one.png',
        digest=hashlib.sha256(path.read_bytes()).hexdigest(), size=path.stat().st_size,
        media_type='image', owner='artist', name='one.png',
        destination={'kind': 'project', 'project_name': 'Project', 'project_id': 'p',
                     'root_path': str(base / 'assets'), 'relative_dir': 'first'})


def test_changed_upload_is_held_until_manual_approval(worker):
    from app.services import asset_destination
    _, _, conn, base = worker
    approve_uploaded_result(worker)
    (base / "media/one.png").write_bytes(b"changed")
    assert asset_destination.process_one()
    row = conn.execute("SELECT * FROM asset_destination_outbox").fetchone()
    assert (row["state"], row["last_error_code"]) == ("held", "asset_content_changed")
    conn.execute("UPDATE asset_destination_outbox SET next_retry_at=0")
    conn.commit()
    assert not asset_destination.process_one()
    item, = asset_destination.status(conn, "artist")
    result, = asset_destination.control(
        owner="artist", expected_context=asset_destination.context("artist"), action="approve",
        items=[{"sync_id": item["sync_id"], "revision": item["revision"]}])
    assert (result["result"], result["state"]) == ("approved", "queued")


def approve_uploaded_result(worker):
    from app.services import asset_destination
    receipt = queue_uploaded_result(worker)
    assert receipt['sync_state'] == 'held'
    result, = asset_destination.control(
        owner='artist', expected_context=asset_destination.context('artist'), action='approve',
        items=[{'sync_id': receipt['sync_id'], 'revision': receipt['revision']}])
    assert (result['result'], result['state']) == ('approved', 'queued')


@pytest.mark.parametrize('deleted', [False, True])
def test_waiting_upload_survives_preparing_or_deleted_generation(worker, deleted):
    from app.services import asset_destination
    service, gid, conn, base = worker
    approve_uploaded_result(worker)
    finish(worker)
    if deleted:
        repo.delete_generation(gid)
    assert asset_destination.process_one()
    tick(worker)
    assert (base / 'assets/first/one.png').read_bytes() == (base / 'media/one.png').read_bytes()
    assert not list((base / 'assets/first').glob('one_*.png'))
    assert conn.execute('SELECT COUNT(*) FROM asset_destination_outbox').fetchone()[0] == 1
    if deleted:
        assert {row['state'] for row in service.status(conn, 'artist')} == {'skipped'}
        assert not (base / 'assets/first/two.png').exists()
    else:
        assert conn.execute("SELECT state FROM generation_asset_destination WHERE relative_dir='first'").fetchone()[0] == 'ready'


def test_generation_only_copy_requires_a_current_requester(worker):
    from app.services import asset_destination
    _, gid, conn, base = worker
    finish(worker)
    repo.delete_generation(gid)
    assert not tick(worker)
    assert not asset_destination.process_one()
    assert not list((base / 'assets/first').iterdir())
    assert conn.execute('SELECT COUNT(*) FROM asset_destination_outbox').fetchone()[0] == 0


def test_one_current_generation_can_copy_but_revoked_requester_is_not_ready(worker, setup):
    service, gid, conn, base = worker
    finish(worker)
    second = submit(setup, [{'project': 'Project', 'dir': 'first'}], key='33333333-3333-4333-8333-333333333333')
    conn.execute("UPDATE asset SET id='first-second-result' WHERE id='second-result'")
    finish((service, second['id'], conn, base))
    conn.execute("UPDATE generation SET workspace_scope='team',workspace_id='revoked' WHERE id=?", (gid,))
    for _ in range(6):
        tick(worker)
    assert conn.execute('SELECT state FROM generation_asset_destination WHERE generation_id=?', (second['id'],)).fetchone()[0] == 'ready'
    assert {row[0] for row in conn.execute('SELECT state FROM generation_asset_destination WHERE generation_id=?', (gid,))} == {'failed'}
    assert len(list((base / 'assets/first').iterdir())) == 2
    assert not list((base / 'assets/second').iterdir())


@pytest.mark.parametrize('state', ['queued', 'copying', 'retrying', 'ready'])
def test_generation_does_not_change_existing_upload_state_or_attempts(worker, state):
    conn = worker[2]
    queue_uploaded_result(worker)
    conn.execute('UPDATE asset_destination_outbox SET state=?,attempts=3', (state,))
    before = [tuple(row) for row in conn.execute('SELECT * FROM asset_destination_outbox')]
    finish(worker)
    tick(worker)
    assert [tuple(row) for row in conn.execute('SELECT * FROM asset_destination_outbox')] == before


def test_old_upload_worker_cannot_process_generation_intents_and_schema_is_v1(worker):
    from app import schema_compat
    from app.services import asset_destination
    conn, base = worker[2:]
    finish(worker)
    assert not asset_destination.process_one()
    assert not list((base / 'assets/first').iterdir())
    assert 'upload_requested' not in {row[1] for row in conn.execute('PRAGMA table_info(asset_destination_outbox)')}
    assert schema_compat.BASELINES['content_asset_destination'].migration_id == 'content_asset_destination.v1'
    assert schema_compat.inspect_schema(conn, 'content').status == 'compatible'
    tick(worker)
    assert (base / 'assets/first/one.png').is_file()
    assert conn.execute('SELECT COUNT(*) FROM asset_destination_outbox').fetchone()[0] == 0


@pytest.mark.parametrize('active_uid,late_uid', [(None, False), ('local-owner', False), (None, True)])
def test_copy_owner_is_independent_of_creator_and_late_sync_identity(worker, setup, monkeypatch, active_uid, late_uid):
    from app import active_account, config
    from app.repo import identity
    service, _, conn, base = worker
    conn.execute('DELETE FROM generation_asset_destination')
    monkeypatch.setattr(active_account, 'active_uid', lambda: active_uid)
    monkeypatch.setattr(gen_requests, '_require_account', lambda request: {
        'email': 'artist@example.com', 'creator_uid': None if late_uid else 'user_x'})
    monkeypatch.setattr(identity, 'get_my_uid', lambda: None)
    conn.execute("INSERT INTO account(email,password_hash,status,creator_uid) VALUES('artist@example.com','fake','approved',NULL)")
    gen = submit(setup, [{'project': 'Project', 'dir': 'first'}], key='44444444-4444-4444-8444-444444444444')
    current = (service, gen['id'], conn, base)
    assert conn.execute('SELECT owner_uid FROM generation_asset_destination').fetchone()[0] == (active_uid or config.DEFAULT_WORKER_ID)
    if late_uid:
        assert not conn.execute('SELECT creator_uid FROM generation WHERE id=?', (gen['id'],)).fetchone()[0]
        conn.execute("UPDATE account SET creator_uid='artist' WHERE email='artist@example.com'")
        finish(current, 'sync')
    else:
        finish(current)
    tick(current)
    assert service.status(conn, active_uid or config.DEFAULT_WORKER_ID)[0]['state'] == 'ready'
    assert (base / 'assets/first/one.png').is_file()


@pytest.mark.parametrize('change', ['creator', 'request_account'])
def test_unrelated_generation_is_rejected_independently_of_copy_owner(worker, change):
    service, gid, conn, base = worker
    finish(worker)
    if change == 'creator':
        conn.execute("UPDATE generation SET creator_uid='someone-else' WHERE id=?", (gid,))
    else:
        conn.execute("UPDATE gen_request SET account_email='someone-else@example.com' WHERE gen_id=?", (gid,))
    tick(worker)
    assert not list((base / 'assets/first').iterdir())
    assert service.status(conn, 'artist')[0]['ready'] == 0


@pytest.mark.parametrize('change', ['account', 'owner', 'server'])
def test_download_rechecks_live_context_before_any_copy(worker, monkeypatch, change):
    from app import active_account
    from app.services import media_cache, shared_connection
    service, gid, conn, base = worker
    finish(worker)
    async def download(*args, **kwargs):
        if change == 'account':
            monkeypatch.setattr(active_account, 'account_key', lambda: 'changed@example.com')
        elif change == 'owner':
            monkeypatch.setattr(active_account, 'active_uid', lambda: 'changed-owner')
        else:
            monkeypatch.setattr(shared_connection, 'base_url', lambda: 'http://changed.invalid')
        return media_cache.MediaCacheResult('/media/one.png', 'cached')
    monkeypatch.setattr(media_cache, 'cache_url_result', download)
    tick(worker)
    assert not list((base / 'assets/first').iterdir())
    assert conn.execute("SELECT last_error FROM generation_asset_destination WHERE relative_dir='first'").fetchone()[0] == 'asset_context_changed'


def test_maintenance_wait_does_not_block_the_event_loop(worker):
    import threading
    service = worker[0]
    entered, release = threading.Event(), threading.Event()
    def maintenance():
        with db.maintenance_gate():
            entered.set()
            release.wait(3)
    thread = threading.Thread(target=maintenance)
    thread.start()
    assert entered.wait(2)
    async def exercise():
        task = asyncio.create_task(service.process_one())
        await asyncio.sleep(0.05)
        responsive = not release.is_set() and not task.done()
        release.set()
        await task
        return responsive
    try:
        assert asyncio.run(exercise())
    finally:
        release.set()
        thread.join(4)
    assert not thread.is_alive()


def test_shared_copy_recheck_failure_leaves_no_target_or_part(worker):
    import hashlib
    from app.services import asset_destination
    base = worker[3]
    path = base / 'media/one.png'
    remembered = []
    def reject():
        raise admission.DestinationError('generation_unavailable', 404)
    with pytest.raises(admission.DestinationError):
        asset_destination.copy_one(root=base / 'assets', relative_dir='first', source=path,
            expected_size=path.stat().st_size, expected_digest=hashlib.sha256(path.read_bytes()).hexdigest(),
            original_name='one.png', target_name=None, recheck=reject, remember_name=remembered.append)
    assert remembered == []
    assert not list((base / 'assets/first').iterdir())


@pytest.mark.parametrize('kind', ['generation', 'upload'])
def test_share_write_lock_contains_only_file_commit_not_db_access(worker, monkeypatch, kind):
    from contextlib import contextmanager
    from app.services import asset_destination
    inside = [False]
    commits = []
    original_write, original_connection, original_link = db.share_operation_write, db.get_connection, asset_destination.os.link
    @contextmanager
    def locked():
        with original_write():
            inside[0] = True
            try:
                yield
            finally:
                inside[0] = False
    def connection(*args, **kwargs):
        assert not inside[0]
        return original_connection(*args, **kwargs)
    def link(*args, **kwargs):
        if args[0].name.startswith('.asset-destination-'):
            assert inside[0]
            commits.append(True)
        return original_link(*args, **kwargs)
    monkeypatch.setattr(db, 'share_operation_write', locked)
    monkeypatch.setattr(db, 'get_connection', connection)
    monkeypatch.setattr(asset_destination.os, 'link', link)
    if kind == 'upload':
        approve_uploaded_result(worker)
        assert asset_destination.process_one()
    else:
        finish(worker)
        tick(worker)
    assert commits


@pytest.mark.parametrize('profile', ['transfer', 'snapshot'])
def test_old_backup_without_new_scrubber_contains_no_absolute_paths(worker, monkeypatch, profile):
    service, gid, conn, base = worker
    finish(worker)
    tick(worker)
    copied = base / 'old-export.db'
    with closing(sqlite3.connect(copied)) as output:
        conn.backup(output)
    monkeypatch.setattr(db_scrub, 'scrub_generation_asset_destinations', lambda conn: False)
    if profile == 'transfer':
        db_scrub.strip_transfer_secrets(copied)
    else:
        db_scrub.scrub_test_snapshot_db(copied, create_test_admin=False)
    with closing(sqlite3.connect(copied)) as exported:
        rows = exported.execute('SELECT * FROM generation_asset_destination').fetchall()
        assert len(rows) == 2
        for row in rows:
            text = ' '.join(str(value) for value in row)
            assert str(base) not in text and base.as_posix() not in text
            assert str(base).replace('\\', '\\\\') not in text
            assert ':\\' not in text and ':/' not in text.replace('http://test.invalid', '')
    other = base / 'restored-assets'
    (other / 'first').mkdir(parents=True)
    (other / 'second').mkdir()
    conn.execute('UPDATE project SET asset_root_path=? WHERE id=?', (str(other), 'p'))
    tick(worker)
    assert not list((other / 'second').iterdir())
    assert conn.execute("SELECT state,last_error FROM generation_asset_destination WHERE relative_dir='second'").fetchone()[:] == ('failed', 'asset_destination_changed')


@pytest.fixture
def s2_worker(worker, monkeypatch):
    from types import SimpleNamespace
    service, _, conn, base = worker
    finish(worker)
    conn.execute("UPDATE generation_asset_destination SET state='ready' WHERE relative_dir='second'")
    clock = [1000.0]
    monkeypatch.setattr(service, 'time', SimpleNamespace(time=lambda: clock[0]))
    return service, conn, base, clock


def s2_row(conn):
    return dict(conn.execute("SELECT * FROM generation_asset_destination WHERE relative_dir='first'").fetchone())


@pytest.mark.parametrize('code', ['asset_destination_not_found', 'asset_destination_unavailable'])
@pytest.mark.parametrize('failures', [1, 5])
def test_s2_folder_retry_deadlines_limit_and_recovery(s2_worker, monkeypatch, code, failures):
    service, conn, base, clock = s2_worker
    folder = base / 'assets/first'
    offline = [True]
    original_copy = service.asset_destination.copy_one
    def copy(**kwargs):
        if offline[0]:
            folder.rmdir()
        return original_copy(**kwargs)
    if code == 'asset_destination_not_found':
        folder.rmdir()
    else:
        monkeypatch.setattr(service.asset_destination, 'copy_one', copy)
    for attempt, delay in enumerate([60, 120, 240, 300, 300][:failures], 1):
        if code == 'asset_destination_unavailable':
            folder.mkdir(exist_ok=True)
        assert asyncio.run(service.process_one())
        row = s2_row(conn)
        assert (row['state'], row['attempts'], row['last_error']) == (
            'failed' if attempt == 5 else 'retrying', attempt, code)
        assert row['next_attempt_at'] == clock[0] + delay
        assert row['lease_token'] is None and row['lease_until'] is None
        assert not list((base / 'assets').rglob('*.png'))
        assert not list(base.rglob('*.part'))
        if attempt < failures:
            clock[0] = row['next_attempt_at'] - 0.01
            assert not asyncio.run(service.process_one())
            assert s2_row(conn) == row
            clock[0] += 0.02
    offline[0] = False
    folder.mkdir(exist_ok=True)
    if failures == 5:
        clock[0] += 1000
        assert not asyncio.run(service.process_one())
        assert s2_row(conn) == row
        service.retry(conn, 'artist')
        assert (s2_row(conn)['state'], s2_row(conn)['attempts'], s2_row(conn)['next_attempt_at']) == ('waiting_result', 0, 0)
    else:
        clock[0] = row['next_attempt_at'] - 0.01
        assert not asyncio.run(service.process_one())
        clock[0] += 0.02
    assert asyncio.run(service.process_one())
    row = s2_row(conn)
    assert (row['state'], row['attempts'], row['last_error']) == ('ready', 0 if failures == 5 else 1, None)
    assert row['next_attempt_at'] == clock[0] + 5
    assert len(json.loads(row['results_json'])) == 2
    assert all(item['ready'] for item in json.loads(row['results_json']))
    assert {p.name for p in folder.iterdir()} == {'one.png', 'two.png'}
    for name in ('one.png', 'two.png'):
        assert (folder / name).read_bytes() == (base / 'media' / name).read_bytes()


def test_s2_partial_results_survive_folder_error_and_manual_retry(s2_worker, monkeypatch):
    service, conn, base, clock = s2_worker
    original_copy = service.asset_destination.copy_one
    original_cache = service.media_cache.cache_url_result
    downloads = []
    offline = [True]
    def copy(**kwargs):
        if offline[0] and kwargs['original_name'] == 'two.png':
            raise ValueError('asset_destination_unavailable')
        return original_copy(**kwargs)
    async def cache(url, **kwargs):
        downloads.append(url)
        return await original_cache(url, **kwargs)
    monkeypatch.setattr(service.asset_destination, 'copy_one', copy)
    monkeypatch.setattr(service.media_cache, 'cache_url_result', cache)
    assert asyncio.run(service.process_one())
    row = s2_row(conn)
    saved = json.loads(row['results_json'])
    assert row['state'] == 'retrying' and row['attempts'] == 1
    assert [item['ready'] for item in saved] == [True, False]
    first = base / 'assets/first/one.png'
    stamp = first.stat().st_mtime_ns
    assert service.status(conn, 'artist')[0]['ready'] == 1
    service.retry(conn, 'artist')
    assert s2_row(conn)['results_json'] == row['results_json']
    assert s2_row(conn)['attempts'] == 0
    offline[0] = False
    assert asyncio.run(service.process_one())
    final = s2_row(conn)
    assert final['state'] == 'ready'
    assert json.loads(final['results_json'])[0] == saved[0]
    assert first.stat().st_mtime_ns == stamp
    assert len(list(first.parent.iterdir())) == 2
    assert sum(url.endswith('one.png') for url in downloads) == 1
    assert sum(url.endswith('two.png') for url in downloads) == 2


def test_s2_valid_lease_blocks_manual_retry_and_expired_lease_is_reclaimed(s2_worker):
    service, conn, base, clock = s2_worker
    folder = base / 'assets/first'
    folder.rmdir()
    assert asyncio.run(service.process_one())
    conn.execute("UPDATE generation_asset_destination SET lease_token='busy',lease_until=? WHERE relative_dir='first'", (clock[0] + 600,))
    row = s2_row(conn)
    service.retry(conn, 'artist')
    assert s2_row(conn) == row
    folder.mkdir()
    clock[0] = row['lease_until']
    assert not asyncio.run(service.process_one())
    clock[0] += 0.01
    assert asyncio.run(service.process_one())
    final = s2_row(conn)
    assert (final['state'], final['attempts'], final['lease_token'], final['lease_until']) == ('ready', 1, None, None)
    assert len(list(folder.iterdir())) == 2


@pytest.mark.parametrize('changed_root', [False, True])
def test_s2_restored_missing_root_precedes_canonical_and_visible_changed_root_fails(s2_worker, monkeypatch, changed_root):
    service, conn, base, clock = s2_worker
    root = base / 'assets'
    original_canonical = service.asset_mounts.canonical_path
    calls = []
    def canonical(path):
        calls.append(path)
        return original_canonical(path)
    state = {'id': 'restored', 'confirmed': [{'name': 'Project', 'path': str(root)}]}
    monkeypatch.setattr(service.asset_mounts, 'restore_state', lambda *args: state)
    monkeypatch.setattr(service.asset_mounts, 'canonical_path', canonical)
    monkeypatch.setattr(service.asset_destination, '_root_clock', lambda: clock[0])
    if changed_root:
        other = base / 'other'
        (other / 'first').mkdir(parents=True)
        conn.execute("UPDATE project SET asset_root_path=? WHERE id='p'", (str(other),))
    else:
        root.rename(base / 'offline')
    assert asyncio.run(service.process_one())
    row = s2_row(conn)
    assert row['attempts'] == (1 if changed_root else 0)
    assert not list((base / 'other' if changed_root else base / 'offline').rglob('*.png'))
    if changed_root:
        assert calls
        assert (row['state'], row['last_error']) == ('failed', 'asset_destination_changed')
    else:
        assert calls == []
        assert (row['state'], row['last_error'], row['next_attempt_at']) == ('retrying', 'asset_root_unreachable', clock[0] + 300)
        (base / 'offline').rename(root)
        clock[0] = row['next_attempt_at'] + 0.01
        assert asyncio.run(service.process_one())
        assert calls and s2_row(conn)['state'] == 'ready'
        assert len(list((root / 'first').iterdir())) == 2


@pytest.mark.parametrize('error,state,code', [
    (ValueError('unsafe_asset_destination'), 'failed', 'unsafe_asset_destination'),
    (ValueError('asset_destination_changed'), 'failed', 'asset_destination_changed'),
    (ValueError('asset_content_changed'), 'failed', 'asset_content_changed'),
    (ValueError('unrecognized'), 'failed', 'generation_copy_failed'),
    (admission.DestinationError('asset_context_changed', 409), 'failed', 'asset_context_changed'),
    (admission.DestinationError('generation_unavailable', 404), 'skipped', 'generation_unavailable'),
    (OSError('synthetic disk failure'), 'retrying', 'generation_copy_retry'),
    (RuntimeError('generation_media_capacity'), 'retrying', 'generation_media_capacity'),
])
def test_s2_other_errors_keep_classification_and_fast_delay(s2_worker, monkeypatch, error, state, code):
    service, conn, base, clock = s2_worker
    def fail(row):
        raise error
    monkeypatch.setattr(service, '_results', fail)
    for attempts in range(5 if state == 'retrying' else 1):
        assert asyncio.run(service.process_one())
        row = s2_row(conn)
        assert (row['state'], row['attempts'], row['last_error']) == ('failed' if attempts == 4 else state, attempts + 1, code)
        assert row['next_attempt_at'] == clock[0] + 2 * 2 ** attempts
        clock[0] = row['next_attempt_at'] + 0.01
    assert not list((base / 'assets').rglob('*.png'))


def test_s2_folder_delay_uses_attempts_already_spent_on_other_errors(s2_worker, monkeypatch):
    service, conn, base, clock = s2_worker
    original = service._results
    def fail(row):
        raise OSError('synthetic')
    monkeypatch.setattr(service, '_results', fail)
    assert asyncio.run(service.process_one())
    row = s2_row(conn)
    assert (row['attempts'], row['next_attempt_at']) == (1, clock[0] + 2)
    monkeypatch.setattr(service, '_results', original)
    (base / 'assets/first').rmdir()
    for attempts, delay in [(2, 120), (3, 240), (4, 300), (5, 300)]:
        clock[0] = row['next_attempt_at'] + 0.01
        assert asyncio.run(service.process_one())
        row = s2_row(conn)
        assert row['attempts'] == attempts
        assert row['state'] == ('failed' if attempts == 5 else 'retrying')
        assert row['last_error'] == 'asset_destination_not_found'
        assert row['next_attempt_at'] == clock[0] + delay



def test_root_unreachable_repeats_without_consuming_attempts_and_recovers(s2_worker, monkeypatch):
    service, conn, base, clock = s2_worker
    conn.execute("UPDATE generation_asset_destination SET attempts=4 WHERE relative_dir='first'")
    monkeypatch.setattr(service.asset_destination, 'root_reachable', lambda root: False)
    for _ in range(7):
        assert asyncio.run(service.process_one())
        row = s2_row(conn)
        assert (row['state'], row['attempts'], row['last_error'], row['next_attempt_at']) == (
            'retrying', 4, 'asset_root_unreachable', clock[0] + 300)
        assert not list((base / 'assets/first').iterdir())
        clock[0] = row['next_attempt_at'] - 0.01
        assert not asyncio.run(service.process_one())
        clock[0] += 0.02
    monkeypatch.setattr(service.asset_destination, 'root_reachable', lambda root: True)
    assert asyncio.run(service.process_one())
    assert (s2_row(conn)['state'], s2_row(conn)['attempts']) == ('ready', 4)
    assert len(list((base / 'assets/first').iterdir())) == 2


@pytest.mark.parametrize('release_slot', [False, True])
def test_generation_probe_busy_then_released_slot(s2_worker, root_probe, release_slot):
    service, conn, base, clock = s2_worker
    destination, probe_clock, block, calls = root_probe
    roots = [base / f'blocked-{i}' for i in range(4)]
    releases = [block(root, False)[0] for root in roots]
    for root in roots:
        assert destination.root_reachable(root) is False
    assert destination.root_reachable(roots[0]) is False
    conn.execute("UPDATE generation_asset_destination SET attempts=2 WHERE relative_dir='first'")
    assert asyncio.run(service.process_one())
    row = s2_row(conn)
    assert (row['state'], row['attempts'], row['last_error'], row['next_attempt_at']) == (
        'retrying', 2, 'asset_root_check_busy', clock[0] + 30)
    assert not list((base / 'assets/first').iterdir())
    assert destination.asset_mounts.normalized_path(base / 'assets') not in destination._root_unreachable
    if release_slot:
        thread = destination._root_checks[destination.asset_mounts.normalized_path(roots[0])]
        releases[0].set(); thread.join(2)
        clock[0] = row['next_attempt_at'] + 0.01
        assert asyncio.run(service.process_one())
        assert (s2_row(conn)['state'], s2_row(conn)['attempts']) == ('ready', 2)
        assert len(list((base / 'assets/first').iterdir())) == 2


def test_generation_always_four_seconds_late_true_eventually_copies(s2_worker, root_probe):
    service, conn, base, clock = s2_worker
    destination, probe_clock, block, calls = root_probe
    release, _ = block(base / 'assets')
    assert asyncio.run(service.process_one())
    row = s2_row(conn)
    assert (row['state'], row['attempts'], row['last_error']) == ('retrying', 0, 'asset_root_unreachable')
    thread = next(iter(destination._root_checks.values()))
    probe_clock[0] += 4
    release.set(); thread.join(2)
    clock[0] = row['next_attempt_at'] + 0.01
    probe_clock[0] += 300
    assert asyncio.run(service.process_one())
    assert s2_row(conn)['state'] == 'ready'
    assert len(calls) == 1
    assert len(list((base / 'assets/first').iterdir())) == 2


@pytest.mark.parametrize('restored,reason', [
    (False, 'permission'), (True, 'permission'),
    (False, 'archived'), (True, 'archived'),
    (True, 'unapproved'), (True, 'invalid_restore'),
    (False, 'manual_removed'), (True, 'manual_removed'),
    (False, 'fingerprint'),
])
def test_definitive_rejection_precedes_unreachable_probe(s2_worker, monkeypatch, restored, reason):
    service, conn, base, clock = s2_worker
    state = {'id': 'restored', 'confirmed': [{'name': 'Project', 'path': str(base / 'assets')}]}
    if reason == 'permission':
        monkeypatch.setattr(service.config, 'AUTH_ENABLED', True)
        conn.execute("INSERT INTO account(email,password_hash,status) VALUES('artist@example.com','fake','approved')")
    elif reason == 'archived':
        conn.execute("UPDATE project SET archived=1 WHERE id='p'")
    elif reason in ('unapproved', 'invalid_restore'):
        state = {'id': '', 'confirmed': [], 'invalid': reason == 'invalid_restore'}
    elif reason == 'manual_removed':
        conn.execute("UPDATE generation_asset_destination SET destination_kind='manual',project_id='',project_name='Manual' WHERE relative_dir='first'")
        monkeypatch.setattr(service.asset_mounts, 'load', lambda *args: [])
    else:
        conn.execute("UPDATE generation_asset_destination SET root_fingerprint='changed' WHERE relative_dir='first'")
    monkeypatch.setattr(service.asset_mounts, 'restore_state', lambda *args: state if restored else None)
    def forbidden(*args):
        pytest.fail('definitive rejection must precede probe and physical resolution')
    monkeypatch.setattr(service.asset_destination, 'root_reachable', forbidden)
    monkeypatch.setattr(service.asset_mounts, 'canonical_path', forbidden)
    assert asyncio.run(service.process_one())
    row = s2_row(conn)
    assert (row['state'], row['last_error']) == ('failed', 'asset_destination_changed')
    assert not list((base / 'assets/first').iterdir())


@pytest.mark.parametrize('renamed', [False, True])
def test_restored_alias_checks_approval_before_probe_and_resolves_after(s2_worker, monkeypatch, renamed):
    from app import repo
    service, conn, base, clock = s2_worker
    root, alias = base / 'assets', base / 'mapped-alias'
    state = {'id': 'restored', 'confirmed': [{'name': 'Project', 'path': str(root)}]}
    monkeypatch.setattr(service.asset_mounts, 'restore_state', lambda *args: state)
    if renamed:
        repo.update_project_identity('p', name='Renamed')
    conn.execute("UPDATE project SET asset_root_path=? WHERE id='p'", (str(alias),))
    calls = []
    def probe(path):
        assert str(path) == str(alias)
        calls.append('probe')
        return True
    canonical = service.asset_mounts.canonical_path
    def resolve(path):
        assert calls and calls[0] == 'probe'
        return canonical(root if str(path) == str(alias) else path)
    monkeypatch.setattr(service.asset_destination, 'root_reachable', probe)
    monkeypatch.setattr(service.asset_mounts, 'canonical_path', resolve)
    assert asyncio.run(service.process_one())
    assert s2_row(conn)['state'] == 'ready'
    assert len(list((root / 'first').iterdir())) == 2
    assert not alias.exists()


@pytest.mark.parametrize('code', ['asset_destination_changed', 'unsafe_asset_destination'])
def test_post_probe_failure_keeps_original_permanent_classification(s2_worker, monkeypatch, code):
    service, conn, base, clock = s2_worker
    checked = []
    monkeypatch.setattr(service.asset_destination, 'root_reachable', lambda root: checked.append(root) or True)
    def fail(*args, **kwargs):
        raise admission.DestinationError(code, 409)
    if code == 'asset_destination_changed':
        monkeypatch.setattr(service.asset_mounts, 'restore_state', lambda *args: {
            'id': 'restored', 'confirmed': [{'name': 'Project', 'path': str(base / 'assets')}]})
        monkeypatch.setattr(service.asset_mounts, 'canonical_path', fail)
    else:
        monkeypatch.setattr(service, 'admit', fail)
    assert asyncio.run(service.process_one())
    assert checked
    assert (s2_row(conn)['state'], s2_row(conn)['last_error']) == ('failed', code)
    assert not list((base / 'assets/first').iterdir())


def test_root_wait_preserves_partial_results_live_lease_and_manual_retry(s2_worker, monkeypatch):
    service, conn, base, clock = s2_worker
    original_cache = service.media_cache.cache_url_result
    offline = [False]
    async def cache(url, **kwargs):
        offline[0] = url.endswith('two.png')
        return await original_cache(url, **kwargs)
    monkeypatch.setattr(service.media_cache, 'cache_url_result', cache)
    monkeypatch.setattr(service.asset_destination, 'root_reachable', lambda root: not offline[0])
    assert asyncio.run(service.process_one())
    row = s2_row(conn)
    assert (row['state'], row['attempts'], row['last_error']) == ('retrying', 0, 'asset_root_unreachable')
    saved = row['results_json']
    assert len(json.loads(saved)) == 1 and json.loads(saved)[0]['ready']
    stamp = (base / 'assets/first/one.png').stat().st_mtime_ns
    conn.execute("UPDATE generation_asset_destination SET lease_token='live',lease_until=? WHERE relative_dir='first'", (clock[0] + 600,))
    live = s2_row(conn)
    service.retry(conn, 'artist')
    assert s2_row(conn) == live
    clock[0] += 601
    service.retry(conn, 'artist')
    assert s2_row(conn)['results_json'] == saved and s2_row(conn)['attempts'] == 0
    monkeypatch.setattr(service.media_cache, 'cache_url_result', original_cache)
    offline[0] = False
    assert asyncio.run(service.process_one())
    assert s2_row(conn)['state'] == 'ready'
    assert (base / 'assets/first/one.png').stat().st_mtime_ns == stamp
    assert len(list((base / 'assets/first').iterdir())) == 2


@pytest.mark.parametrize('outcome', ['learned', 'unknown', 'different', 'workspace'])
def test_generation_identity_pending_is_bounded_and_requires_workspace(s2_worker, monkeypatch, outcome):
    service, conn, base, clock = s2_worker
    conn.execute('UPDATE gen_request SET creator_uid=NULL')
    conn.execute("DELETE FROM app_setting WHERE key='my_creator_uid'")
    if outcome == 'different':
        conn.execute("INSERT INTO app_setting(key,value) VALUES('my_creator_uid','other')")
    if outcome == 'workspace':
        conn.execute("UPDATE generation SET workspace_scope='team',workspace_id='other'")
    assert asyncio.run(service.process_one())
    row = s2_row(conn)
    if outcome in ('different', 'workspace'):
        assert (row['state'], row['last_error']) == (
            ('skipped', 'generation_unavailable') if outcome == 'different' else ('failed', 'asset_workspace_changed'))
    else:
        assert (row['state'], row['attempts'], row['last_error'], row['next_attempt_at']) == (
            'retrying', 1, 'generation_identity_pending', clock[0] + 2)
        assert not list((base / 'assets/first').iterdir())
        if outcome == 'learned':
            conn.execute("INSERT INTO app_setting(key,value) VALUES('my_creator_uid','artist')")
            clock[0] = row['next_attempt_at'] + 0.01
            assert asyncio.run(service.process_one())
            assert s2_row(conn)['state'] == 'ready'
            assert len(list((base / 'assets/first').iterdir())) == 2
            return
        for attempt in range(2, 6):
            clock[0] = row['next_attempt_at'] + 0.01
            assert asyncio.run(service.process_one())
            row = s2_row(conn)
            assert (row['state'], row['attempts'], row['last_error']) == (
                'skipped' if attempt == 5 else 'retrying', attempt, 'generation_identity_pending')
            assert row['next_attempt_at'] == clock[0] + 2 ** attempt
        clock[0] += 100
        assert not asyncio.run(service.process_one())
        assert s2_row(conn) == row
    assert not list((base / 'assets/first').iterdir())
