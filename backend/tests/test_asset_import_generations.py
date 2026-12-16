"""Generation imports use disposable copies and the same upload admission/commit path."""
import asyncio
from pathlib import Path
import threading
from unittest.mock import Mock

import pytest
from fastapi import HTTPException
from pydantic import ValidationError

from app import active_account, db
from app.routers import assets
from app.services import asset_destination, asset_sync, generation_asset_destinations, shared_connection
from test_asset_sync import storage
from test_native_generation_drag import env, generation, request


@pytest.fixture
def imports(storage, env, monkeypatch):
    conn, base = storage
    local = base / 'local-assets'
    for name in ('imports', 'captures'):
        (local / name).mkdir(parents=True)
    (base / 'assets' / 'selected').mkdir(parents=True)
    monkeypatch.setattr(assets, 'ASSETS_ROOT', local)
    monkeypatch.setattr(assets, '_owner_mounts', lambda owner: [
        {'name': 'Project', 'path': str(base / 'assets'), 'owner': owner}])
    monkeypatch.setattr(assets, '_auto_project_mounts', lambda *args: [])
    wake = Mock()
    monkeypatch.setattr(asset_sync, 'wake', wake)
    return conn, base, env, wake


def body(project='Project', directory='selected', ids=('g',)):
    return assets.GenerationImportIn(project=project, dir=directory, generation_ids=list(ids))


def run(value=None, req=None):
    return asyncio.run(assets.import_generations(value or body(), req or request()))


@pytest.mark.parametrize('project,directory', [('Project','selected'), ('imports',''), ('captures',''), ('imp/cap','')])
@pytest.mark.parametrize('verified', [False, True])
def test_copies_original_and_uses_upload_destination_contract(imports, monkeypatch, project, directory, verified):
    conn, base, env, wake = imports
    gen = generation(env)
    original = env[0] / 'one.png'
    if verified:
        original = base / 'verified-cache.png'
        original.write_bytes(b'verified-original')
        gen['assets'][0]['file_path'] = 'asset-sync:' + 'a'*32
        monkeypatch.setattr('app.services.asset_sync.remote_cached_file', lambda *a, **kw: (original, 'original.png'))
    before = original.read_bytes()
    result = run(body(project,directory))
    assert original.is_file() and original.read_bytes() == before
    if project == 'Project':
        assert result['saved'] == [] and result['queued'][0]['sync_id']
        assert conn.execute('SELECT count(*) FROM asset_destination_outbox').fetchone()[0] == 1
        assert result['queued'][0]['sync_state'] == 'held'
        assert not asset_destination.process_one()
    else:
        assert len(result['saved']) == len(result['registered']) == 1 and 'queued' not in result
        target = base / 'local-assets' / ('imports' if project == 'imp/cap' else project) / original.name
        assert target.read_bytes() == before
        assert result['saved'] == [('imports/' if project == 'imp/cap' else '') + original.name]
    if project == 'Project':
        wake.assert_not_called()
    else:
        wake.assert_called_once()
    assert not list((base/'local-assets/imports').glob('*.part'))


def test_same_result_same_folder_reuses_work_and_file(imports):
    conn, base, env, wake = imports
    generation(env)
    first, second = run(), run()
    assert first['queued'][0]['sync_id'] == second['queued'][0]['sync_id']
    assert conn.execute('SELECT count(*) FROM asset_destination_outbox').fetchone()[0] == 1
    assert [p.name for p in (base/'local-assets/imports').iterdir()] == ['one.png']


def test_parallel_lookup_preserves_import_order_and_originals(imports, monkeypatch):
    conn, base, env, _ = imports
    originals = [env[0] / name for name in ('first.png', 'second.png')]
    entered, release = threading.Event(), threading.Event()
    for index, (gid, original) in enumerate(zip(('first', 'second'), originals)):
        row = generation(env, gid=gid, paths=(original.name,))
        original.write_bytes(gid.encode())
        row['assets'][0]['file_path'] = f'asset-sync:{index:032x}'
    def cached(location, *args, **kwargs):
        index = int(location, 16)
        if index == 0:
            entered.set()
            assert release.wait(2)
        else:
            assert entered.wait(1)
            release.set()
        return originals[index], None
    monkeypatch.setattr(asset_sync, 'remote_cached_file', cached)
    try:
        result = run(body('imports', '', ('first', 'second')))
    finally:
        release.set()
    assert result['saved'] == ['first.png', 'second.png']
    assert [path.read_bytes() for path in originals] == [b'first', b'second']


@pytest.mark.parametrize('project,directory', [('Project','selected'), ('imports','')])
def test_upload_uses_same_registration_and_only_direct_storage_wakes_worker(imports, project, directory):
    import io
    from fastapi import UploadFile
    result = asyncio.run(assets.upload_assets(request(), project=project, dir=directory,
        files=[UploadFile(io.BytesIO(b'upload-original'), filename='upload.png')]))
    assert result['queued' if project == 'Project' else 'registered']
    if project == 'Project':
        assert result['queued'][0]['sync_state'] == 'held'
        imports[3].assert_not_called()
    else:
        imports[3].assert_called_once()


@pytest.mark.parametrize('args,status', [({'client':'192.0.2.3'},403), ({'origin':'https://evil.invalid'},403),
    ({'expected':''},409), ({'expected':'acct:other@invalid'},409)])
def test_local_and_account_guards(imports, args, status):
    with pytest.raises(HTTPException) as error: run(req=request(**args))
    assert error.value.status_code == status
    assert imports[0].execute('SELECT count(*) FROM asset_destination_outbox').fetchone()[0] == 0


def test_shared_server_and_browser_paths_refused(imports, monkeypatch):
    monkeypatch.setattr(shared_connection, 'is_shared_team_server', lambda: True)
    with pytest.raises(HTTPException) as error: run()
    assert error.value.status_code == 403
    with pytest.raises(ValidationError):
        assets.GenerationImportIn(project='P', generation_ids=['g'], paths=['C:/private.png'])
    with pytest.raises(ValidationError): body(ids=[str(i) for i in range(101)])


def test_missing_unauthorized_legacy_and_nonmedia_results_are_excluded(imports):
    conn, base, env, _wake = imports
    generation(env)
    generation(env, gid='private', owner='other')
    old = generation(env, gid='old', owner='other')
    old['assets'][0]['file_path'] = '/media/server-only.png'
    text = generation(env, gid='text'); text['assets'][0]['type'] = 'text'
    result = run(body(ids=['g','private','missing','old','text']))
    assert len(result['queued']) == 1 and result['excluded_generations'] == 4


def test_file_limit_skips_only_large_file_and_batch_limit_registers_nothing(imports, monkeypatch):
    conn, base, env, wake = imports
    generation(env, paths=('one.png','two.png'))
    (env[0]/'one.png').write_bytes(b'123')
    (env[0]/'two.png').write_bytes(b'123456')
    monkeypatch.setattr(assets.asset_io, 'UPLOAD_MAX_BYTES', 5)
    result = run()
    assert result['skipped'] == ['two.png'] and len(result['queued']) == 1
    monkeypatch.setattr(assets, '_UPLOAD_TOTAL_MAX_BYTES', 2)
    before = conn.execute('SELECT count(*) FROM asset_destination_outbox').fetchone()[0]
    with pytest.raises(HTTPException) as error: run(body(directory='other'))
    assert error.value.status_code == 413
    assert conn.execute('SELECT count(*) FROM asset_destination_outbox').fetchone()[0] == before


def test_copy_enforces_limit_if_source_grows(imports, monkeypatch):
    conn, base, env, _wake = imports
    generation(env); original = env[0]/'one.png'; original.write_bytes(b'123')
    monkeypatch.setattr(assets.asset_io, 'UPLOAD_MAX_BYTES', 5)
    copy = assets._copy_generation_original
    def grow(*args):
        original.write_bytes(b'123456')
        return copy(*args)
    monkeypatch.setattr(assets, '_copy_generation_original', grow)
    assert run()['skipped'] == ['one.png']
    assert conn.execute('SELECT count(*) FROM asset_destination_outbox').fetchone()[0] == 0
    assert not list((base/'local-assets/imports').iterdir())


def test_total_growth_during_copy_registers_nothing_and_cleans_all_copies(imports, monkeypatch):
    conn, base, env, wake = imports
    generation(env, paths=('one.png','two.png'))
    for name in ('one.png','two.png'): (env[0]/name).write_bytes(b'123')
    monkeypatch.setattr(assets, '_UPLOAD_TOTAL_MAX_BYTES', 7)
    copy = assets._copy_generation_original
    def grow(source, *args):
        if Path(source).name == 'two.png': Path(source).write_bytes(b'12345')
        return copy(source, *args)
    monkeypatch.setattr(assets, '_copy_generation_original', grow)
    with pytest.raises(HTTPException) as error: run()
    assert error.value.status_code == 413
    assert conn.execute('SELECT count(*) FROM asset_destination_outbox').fetchone()[0] == 0
    assert not list((base/'local-assets/imports').iterdir())
    assert (env[0]/'one.png').read_bytes() == b'123'
    assert (env[0]/'two.png').read_bytes() == b'12345'
    wake.assert_not_called()


@pytest.mark.parametrize('change', ['account','server','database'])
def test_context_change_after_copy_stops_registration_and_cleans_temporary(imports, monkeypatch, change):
    conn, base, env, _wake = imports
    generation(env)
    copy = assets._copy_generation_original
    def switch(*args):
        result = copy(*args)
        if change == 'account': active_account.bump_account_epoch()
        elif change == 'server': monkeypatch.setattr(shared_connection, 'base_url', lambda: 'http://changed.invalid')
        else: monkeypatch.setattr(db, 'require_share_operation_epoch', lambda **kw: (_ for _ in ()).throw(db.DatabaseEpochChanged()))
        return result
    monkeypatch.setattr(assets, '_copy_generation_original', switch)
    with pytest.raises(HTTPException) as error: run()
    assert error.value.status_code == 409
    assert not list((base/'local-assets/imports').iterdir())


def test_import_ignores_windows_drag_lock_and_sanitizes_os_errors(imports, monkeypatch):
    generation(imports[2])
    assets._native_drag_lock.acquire()
    try: assert run()['queued']
    finally: assets._native_drag_lock.release()
    monkeypatch.setattr(assets, '_copy_generation_original', Mock(side_effect=OSError('C:/private/secret.png')))
    with pytest.raises(HTTPException) as error: run()
    assert error.value.status_code == 503 and 'private' not in error.value.detail


@pytest.mark.parametrize('during_work', [False, True])
def test_worker_wakes_from_thread_and_does_not_lose_signal_during_work(monkeypatch, during_work):
    entered, release = threading.Event(), threading.Event()
    calls = []
    def work():
        calls.append(True); entered.set()
        if during_work and len(calls) == 1: assert release.wait(2)
        return False
    async def no_work(): return False
    monkeypatch.setattr(asset_sync.config, 'AUTH_ENABLED', True)
    monkeypatch.setattr(asset_sync.config, 'READ_ONLY', False)
    monkeypatch.setenv('CONTENT_HUB_NO_PROXY', '0')
    monkeypatch.setattr(asset_destination, 'process_one', work)
    monkeypatch.setattr(generation_asset_destinations, 'process_one', no_work)
    async def check():
        monkeypatch.setattr(asset_sync, '_worker_loop', asyncio.get_running_loop())
        monkeypatch.setattr(asset_sync, '_wake_event', asyncio.Event())
        task = asyncio.create_task(asset_sync.run_worker())
        monkeypatch.setattr(asset_sync, '_task', task)
        try:
            assert await asyncio.to_thread(entered.wait, 2)
            if not during_work: await asyncio.sleep(0.03)
            await asyncio.to_thread(asset_sync.wake)
            release.set()
            async def again():
                while len(calls) < 2: await asyncio.sleep(.005)
            await asyncio.wait_for(again(), 1)
        finally:
            release.set(); task.cancel()
            with pytest.raises(asyncio.CancelledError): await task
    asyncio.run(check())


def test_disabled_worker_wake_does_nothing(monkeypatch):
    loop = Mock()
    monkeypatch.setattr(asset_sync, '_task', object())
    monkeypatch.setattr(asset_sync, '_worker_loop', loop)
    monkeypatch.setattr(asset_sync, '_wake_event', object())
    monkeypatch.setenv('CONTENT_HUB_NO_PROXY', '1')
    asset_sync.wake()
    loop.call_soon_threadsafe.assert_not_called()
