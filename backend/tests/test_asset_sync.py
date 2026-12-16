from __future__ import annotations

import hashlib
import asyncio
import threading
import sqlite3
import time
from datetime import datetime, timedelta
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import db
from app.repo import asset_sync as ledger, projects, trash
from app.routers import asset_sync as api
from app.services import asset_sync as sync
from test_shared_transport import certificates, required_tls, transport_server
from test_shared_server_url_escape import account_hub


@pytest.mark.parametrize('prepare,wait',[(False,False),(False,True),(True,True)])
def test_remote_cached_file_keeps_fresh_acl_and_only_start_skips_cache_wait(monkeypatch,prepare,wait):
    from types import SimpleNamespace
    from fastapi import HTTPException
    calls, operations = [], []
    monkeypatch.setattr(sync.shared_connection,'base_url',lambda:'http://fixture.invalid')
    monkeypatch.setattr(sync.shared_connection,'token',lambda:'test-only')
    monkeypatch.setattr(sync.active_account,'account_key',lambda:'fixture')
    monkeypatch.setattr(sync.db,'require_share_operation_epoch',lambda:None)
    def metadata(*args):
        calls.append(args)
        return {'name':'original.png','sha256':'b'*64,'bytes':10,'location_id':'a'*32,'state':'ready',
                'asset_content_id':'sha256:'+'b'*64,'file_path':'asset-sync:'+'a'*32,
                'url':'/api/asset-sync/files/'+'a'*32,'owner_uid':'owner','project_id':'project',
                'storage_id':'storage','root_revision':'revision'}
    proxy = SimpleNamespace(base_url=sync.shared_connection.base_url,token=sync.shared_connection.token,
        proxy_json=metadata,stream_download=lambda *_a,**_k:pytest.fail('unexpected download'))
    def cached(info,**kwargs):
        assert kwargs.get('wait',True) is wait
        kwargs['check_context']()
        return None
    monkeypatch.setattr(sync.asset_sync_cache,'cached_file',cached)
    for _ in range(2):
        assert sync.remote_cached_file('a'*32,None,proxy=proxy,owner_for=lambda _:'owner',prepare=prepare,
            wait_for_cache=wait,check_operation=lambda:operations.append(True)) == (None,'original.png')
    assert len(calls) == 2 and operations
    def forbidden(*_): raise HTTPException(403,'permission revoked')
    proxy.proxy_json = forbidden
    monkeypatch.setattr(sync.asset_sync_cache,'cached_file',lambda *_a,**_k:pytest.fail('cached permission'))
    with pytest.raises(HTTPException) as caught:
        sync.remote_cached_file('a'*32,None,proxy=proxy,owner_for=lambda _:'owner',prepare=prepare,wait_for_cache=wait)
    assert caught.value.status_code == 403


def test_drag_metadata_only_rechecks_acl_without_cache_file_or_lock(monkeypatch):
    from types import SimpleNamespace
    from fastapi import HTTPException
    monkeypatch.setattr(sync.shared_connection,'base_url',lambda:'http://fixture.invalid')
    monkeypatch.setattr(sync.shared_connection,'token',lambda:'fixture-token')
    monkeypatch.setattr(sync.active_account,'account_key',lambda:'fixture')
    monkeypatch.setattr(sync.db,'require_share_operation_epoch',lambda:None)
    calls=[]
    def metadata(*args):
        calls.append(args)
        return {'name':'original.png','sha256':'b'*64,'bytes':10,'location_id':'a'*32,'state':'ready',
                'asset_content_id':'sha256:'+'b'*64,'file_path':'asset-sync:'+'a'*32,
                'url':'/api/asset-sync/files/'+'a'*32,'owner_uid':'owner','project_id':'project',
                'storage_id':'storage','root_revision':'revision'}
    proxy=SimpleNamespace(base_url=sync.shared_connection.base_url,token=sync.shared_connection.token,proxy_json=metadata)
    monkeypatch.setattr(sync.asset_sync_cache,'cached_file',lambda *_a,**_k:pytest.fail('file discovery during D start'))
    for _ in range(2):
        locator,name=sync.remote_cached_file('a'*32,None,proxy=proxy,owner_for=lambda _:'owner',prepare=False,
            metadata_only=True)
        assert name=='original.png' and locator[1].endswith('/'+'b'*64+'.png') and locator[2]==10
    assert len(calls)==2
    proxy.proxy_json=lambda *_:(_ for _ in ()).throw(HTTPException(403,'revoked'))
    with pytest.raises(HTTPException) as caught:
        sync.remote_cached_file('a'*32,None,proxy=proxy,owner_for=lambda _:'owner',prepare=False,metadata_only=True)
    assert caught.value.status_code==403


@pytest.mark.parametrize('route', ['register', 'ingest', 'retry'])
def test_local_routes_wake_idle_workers_after_commit_only(storage, monkeypatch, route):
    from io import BytesIO
    from app.services import asset_backfill, asset_destination, generation_asset_destinations

    conn, base = storage
    source = base / 'input.png'
    source.write_bytes(PNG)
    monkeypatch.setattr(api.config, 'ASSETS_ROOT', base / 'local-assets')
    monkeypatch.setattr(api, '_local_owner', lambda request: 'user_a')
    monkeypatch.setattr(api, 'local_status', lambda request: {})
    monkeypatch.setattr(api._proxy, 'base_url', lambda: 'http://sync.invalid')
    monkeypatch.setattr(sync.shared_connection, 'base_url', lambda: 'http://sync.invalid')
    monkeypatch.setattr(sync.active_account, 'account_key', lambda: 'a')
    monkeypatch.setattr(sync.config, 'READ_ONLY', False)
    monkeypatch.setattr(sync.config, 'AUTH_ENABLED', False)
    monkeypatch.setenv('CONTENT_HUB_NO_PROXY', '0')
    monkeypatch.setattr(asset_backfill, 'tick', lambda: None)
    monkeypatch.setattr(asset_backfill, 'request_rescan', lambda: None)
    monkeypatch.setattr(asset_destination, 'process_one', lambda: False)
    monkeypatch.setattr(sync, 'verify_one', lambda changed: False)
    if route == 'retry':
        sync.register_local(source, 'input.png', hashlib.sha256(PNG).hexdigest(), len(PNG), 'image', 'user_a', 'p')
        conn.execute("UPDATE asset_sync_outbox SET state='retrying',next_retry_at=9999999999")

    async def submit(project):
        if route == 'register':
            body = api.RegisterIn(file_path='input.png', target_project_id=project)
            return await asyncio.to_thread(api._snapshot_registration, body, None, source)
        if route == 'ingest':
            upload = api.UploadFile(file=BytesIO(PNG), filename='input.png')
            return await api._local_ingest(None, upload, 'input.png', project, '', 'user_a')
        return await asyncio.to_thread(api.retry, None)

    async def exercise():
        loop = asyncio.get_running_loop()
        transferred, copied = asyncio.Event(), asyncio.Event()
        wakes = []
        wake = sync.wake

        def observe_wake():
            with db.get_connection() as other:
                wakes.append(other.execute("SELECT state FROM asset_sync_outbox WHERE project_id='p'").fetchone()[0])
            wake()

        def transfer(changed):
            loop.call_soon_threadsafe(transferred.set)
            return False

        async def copy():
            copied.set()
            return False

        async def both():
            await asyncio.wait_for(asyncio.gather(transferred.wait(), copied.wait()), 1)
            transferred.clear()
            copied.clear()

        monkeypatch.setattr(sync, 'process_one', transfer)
        monkeypatch.setattr(generation_asset_destinations, 'process_one', copy)
        monkeypatch.setattr(sync, 'wake', observe_wake)
        sync.start()
        try:
            await both()
            if route != 'retry':
                assert (await submit(''))['sync_state'] == 'project_required'
                assert not wakes
            await submit('p')
            await both()
            assert wakes == ['queued']
            sync.signal_stop()
            assert len(wakes) == 2  # 종료 정리 자체는 깨운다.
            await submit('p')
            assert len(wakes) == 2
        finally:
            await sync.stop()
        assert sync._worker_loop is None
        wake()
        assert sync._task is sync._generation_task is None

    asyncio.run(exercise())


@pytest.mark.parametrize('during_work', [True, False])
def test_worker_keeps_mid_step_wake_and_five_second_fallback(monkeypatch, during_work):
    from types import SimpleNamespace

    async def exercise():
        elapsed = 0
        found = asyncio.Event()
        event = asyncio.Event()
        calls = []

        async def wait_for(wait, timeout):
            nonlocal elapsed
            assert timeout == 5
            if event.is_set():
                return await wait
            wait.close()
            elapsed += timeout
            raise asyncio.TimeoutError

        async def step(fn):
            calls.append(elapsed)
            if len(calls) == 1:
                if during_work:
                    event.set()
                return False
            found.set()
            await asyncio.Event().wait()

        monkeypatch.setattr(sync, 'asyncio', SimpleNamespace(wait_for=wait_for, TimeoutError=asyncio.TimeoutError))
        monkeypatch.setattr(sync.config, 'AUTH_ENABLED', True)
        monkeypatch.setattr(sync, '_wake_event', event)
        monkeypatch.setattr(sync, 'to_thread_non_abandon', step)
        worker = asyncio.create_task(sync.run_worker())
        try:
            await asyncio.wait_for(found.wait(), 1)
            assert calls == [0, 0 if during_work else 5]
        finally:
            worker.cancel()
            with pytest.raises(asyncio.CancelledError):
                await worker

    asyncio.run(exercise())


def test_generation_copy_does_not_block_transfer_or_verify(monkeypatch):
    from app.services import asset_backfill, asset_destination, generation_asset_destinations

    async def exercise():
        loop = asyncio.get_running_loop()
        entered, release, verified = asyncio.Event(), asyncio.Event(), asyncio.Event()
        transfers = []

        async def copy():
            entered.set()
            await release.wait()
            return False

        def transfer(changed):
            transfers.append(True)
            return False

        monkeypatch.delenv('CONTENT_HUB_NO_PROXY', raising=False)
        monkeypatch.setattr(sync.config, 'READ_ONLY', False)
        monkeypatch.setattr(sync.config, 'AUTH_ENABLED', False)
        monkeypatch.setattr(sync, 'process_one', transfer)
        monkeypatch.setattr(sync, 'verify_one', lambda changed: loop.call_soon_threadsafe(verified.set))
        monkeypatch.setattr(asset_destination, 'process_one', lambda: False)
        monkeypatch.setattr(asset_backfill, 'tick', lambda: None)
        monkeypatch.setattr(generation_asset_destinations, 'process_one', copy)
        sync.start()
        tasks = (sync._task, sync._backfill_task, sync._generation_task)
        try:
            await asyncio.wait_for(entered.wait(), 1)
            await asyncio.wait_for(verified.wait(), 1)
            assert transfers and not release.is_set()
        finally:
            release.set()
            await sync.stop()
        assert all(task.done() for task in tasks)
        assert sync._task is sync._generation_task is sync._backfill_task is None

    asyncio.run(exercise())


def test_generation_worker_is_single_and_wake_reaches_both_loops(monkeypatch):
    from app.services import asset_destination, generation_asset_destinations

    async def exercise():
        copies, transfers = 0, 0
        active, maximum = 0, 0
        copied, transferred, release = asyncio.Event(), asyncio.Event(), asyncio.Event()
        loop = asyncio.get_running_loop()

        async def copy():
            nonlocal copies, active, maximum
            copies += 1
            active += 1
            maximum = max(maximum, active)
            copied.set()
            try:
                if copies == 2:
                    await release.wait()
                return False
            finally:
                active -= 1

        def transfer():
            nonlocal transfers
            transfers += 1
            loop.call_soon_threadsafe(transferred.set)
            return False

        monkeypatch.delenv('CONTENT_HUB_NO_PROXY', raising=False)
        monkeypatch.setattr(sync.config, 'READ_ONLY', False)
        monkeypatch.setattr(sync.config, 'AUTH_ENABLED', True)
        monkeypatch.setattr(asset_destination, 'process_one', transfer)
        monkeypatch.setattr(generation_asset_destinations, 'process_one', copy)
        sync.start()
        tasks = (sync._task, sync._generation_task)
        try:
            await asyncio.wait_for(copied.wait(), 1)
            await asyncio.wait_for(transferred.wait(), 1)
            copied.clear()
            transferred.clear()
            sync.start()
            assert tasks == (sync._task, sync._generation_task)
            sync.wake()
            await asyncio.wait_for(copied.wait(), 1)
            await asyncio.wait_for(transferred.wait(), 1)
            for _ in range(10):
                sync.start()
                sync.wake()
            sync.signal_stop()
            release.set()
            await asyncio.wait_for(tasks[1], 1)
            assert copies == 2 and transfers >= 2 and maximum == 1
        finally:
            release.set()
            await sync.stop()
        assert all(task.done() for task in tasks)

    asyncio.run(exercise())


@pytest.mark.parametrize('readonly,no_proxy', [(True, '0'), (False, '1')])
def test_worker_start_stop_respects_modes_and_drains_tasks(monkeypatch, readonly, no_proxy):
    async def exercise():
        monkeypatch.setattr(sync.config, 'READ_ONLY', readonly)
        monkeypatch.setenv('CONTENT_HUB_NO_PROXY', no_proxy)
        sync.start()
        sync.wake()
        assert sync._task is sync._backfill_task is sync._generation_task is None
        await sync.stop()
        assert sync._worker_loop is sync._wake_event is sync._generation_wake_event is None

    asyncio.run(exercise())


def test_worker_stop_cancels_all_loops_before_waiting_for_file_work(monkeypatch):
    from app.services import asset_destination, generation_asset_destinations

    async def exercise():
        loop = asyncio.get_running_loop()
        entered = asyncio.Event()
        release = threading.Event()
        copy_entered, copy_cancelled = asyncio.Event(), asyncio.Event()

        def transfer():
            loop.call_soon_threadsafe(entered.set)
            release.wait()
            return False

        async def copy():
            copy_entered.set()
            try:
                await asyncio.Event().wait()
            finally:
                copy_cancelled.set()

        monkeypatch.delenv('CONTENT_HUB_NO_PROXY', raising=False)
        monkeypatch.setattr(sync.config, 'READ_ONLY', False)
        monkeypatch.setattr(sync.config, 'AUTH_ENABLED', True)
        monkeypatch.setattr(asset_destination, 'process_one', transfer)
        monkeypatch.setattr(generation_asset_destinations, 'process_one', copy)
        sync.start()
        tasks = (sync._task, sync._generation_task)
        stopping = None
        try:
            await asyncio.wait_for(entered.wait(), 1)
            await asyncio.wait_for(copy_entered.wait(), 1)
            stopping = asyncio.create_task(sync.stop())
            await asyncio.wait_for(copy_cancelled.wait(), 1)
            assert not stopping.done() and not tasks[0].done()
            sync.start()
            assert tasks == (sync._task, sync._generation_task)
        finally:
            release.set()
            if stopping is not None:
                await stopping
            else:
                await sync.stop()
        assert all(task.done() for task in tasks)

    asyncio.run(exercise())


def test_asset_json_and_upload_use_shared_tls(required_tls, tmp_path):
    path = tmp_path / 'asset.bin'
    path.write_bytes(b'asset')
    row = {'path': str(path), 'bytes': 5, 'sha256': hashlib.sha256(b'asset').hexdigest()}
    with transport_server(required_tls) as (base, seen):
        assert sync._json_call(base, 'synthetic', '/prepare', {}) == {}
        assert sync._upload(base, 'synthetic', {'token': 'ticket'}, row) == {}
        assert [r[0] for r in seen] == ['/prepare', '/api/asset-sync/uploads/ticket']
        assert all(r[1]['Authorization'] == 'Bearer synthetic' for r in seen)
        assert seen[1][2] == b'asset'
    with transport_server(required_tls, status=302) as (base, seen):
        with pytest.raises(sync.SyncError, match='asset_server_redirect'):
            sync._json_call(base, 'synthetic', '/prepare', {})
        assert len(seen) == 1


PNG = b'\x89PNG\r\n\x1a\n' + b'asset test payload'


def test_scheme_login_keeps_target_account_outbox(account_hub, tmp_path):
    from app import active_account
    from app.services import shared_connection

    hub = account_hub
    source = tmp_path / "scheme.png"
    source.write_bytes(PNG)
    args = dict(path=source, file_path="asset:captures|scheme.png",
                digest=hashlib.sha256(PNG).hexdigest(), size=len(PNG), media_type="image",
                owner_uid="batch3-uid", project_id="p", account_key=hub.b)
    with active_account.pinned_account_scope((hub.b, "batch3-uid")), db.get_connection() as conn:
        ledger.register_local(conn, **args, server_origin=shared_connection.base_url())
    hub.login()
    with db.get_connection() as conn:
        ledger.register_local(conn, **args, server_origin=shared_connection.base_url())
        conn.commit()
        assert conn.execute("SELECT count(*) FROM asset_sync_outbox").fetchone()[0] == 1
        row = ledger.claim(conn, "batch3-uid", shared_connection.base_url(), hub.b)
        assert row is not None and row["server_origin"] == hub.original
        conn.commit()
        assert ledger.settle(conn, row, receipt={"location_id": "synthetic-location"})
        assert ledger.status_rows(conn, "batch3-uid")[0]["state"] == "ready"


@pytest.fixture
def storage(tmp_path,monkeypatch):
    path=db.init_db(tmp_path/'content.db')
    monkeypatch.setenv('CONTENT_HUB_DB',str(path))
    conn=sqlite3.connect(path,isolation_level=None)
    conn.row_factory=sqlite3.Row
    conn.execute("INSERT INTO project(id,name,asset_root_path) VALUES('p','Project',?)",(str(tmp_path/'assets'),))
    conn.execute("INSERT INTO project(id,name,asset_root_path) VALUES('q','Other project',?)",(str(tmp_path/'other'),))
    yield conn,tmp_path
    conn.close()


def prep(conn,*,owner='user_a',name='제이',digest=None,project='p',filename='capture.png',size=len(PNG)):
    result=sync.prepare(owner_uid=owner,display_name=name,project_id=project,digest=digest or hashlib.sha256(PNG).hexdigest(),size=size,media_type='image',original_name=filename)
    conn.commit()
    return result


def upload(conn,base,ticket,*,owner='user_a',content=PNG):
    tmp=base/'input.png'
    tmp.write_bytes(content)
    result=sync.accept_upload(ticket['token'],owner,tmp,hashlib.sha256(content).hexdigest(),len(content))
    conn.commit()
    return result


@pytest.mark.parametrize('phase', ['fsync', 'hash'])
def test_upload_file_io_releases_maintenance_gate(storage, monkeypatch, phase):
    conn, base = storage
    ticket = prep(conn)
    module, name = (sync.os, 'fsync') if phase == 'fsync' else (sync.asset_io, 'sha256_file')
    original = getattr(module, name)
    observed = []

    def checked(*args, **kwargs):
        started = time.monotonic()
        with db.maintenance_gate(timeout=4):
            observed.append(time.monotonic() - started)
        return original(*args, **kwargs)

    monkeypatch.setattr(module, name, checked)
    monkeypatch.setattr(api, 'require_project_role', lambda *a, **kw: None)
    monkeypatch.setattr(api, 'actor_id', lambda request: 'user_a')
    monkeypatch.setattr(api._proxy, 'proxying', lambda: False)
    app = FastAPI()
    app.include_router(api.router)
    with TestClient(app) as client:
        response = client.put('/api/asset-sync/uploads/' + ticket['token'], content=PNG)
    assert response.status_code == 200, response.text
    assert observed and max(observed) < 5


@pytest.mark.parametrize('mutation', [
    'DELETE FROM asset_upload_token WHERE token=?',
    'UPDATE asset_upload_token SET expires_at=0 WHERE token=?',
    "UPDATE asset_upload_token SET original_name='changed.png' WHERE token=?",
    "UPDATE asset_upload_token SET project_id='q' WHERE token=?",
])
def test_upload_rechecks_ticket_after_file_io(storage, monkeypatch, mutation):
    conn, base = storage
    ticket = prep(conn)
    original = sync.asset_io.sha256_file

    def changed(path):
        with db.get_connection() as other:
            other.execute(mutation, (ticket['token'],))
        return original(path)

    monkeypatch.setattr(sync.asset_io, 'sha256_file', changed)
    with pytest.raises(sync.SyncError, match='asset_upload_(expired|changed)'):
        upload(conn, base, ticket)
    assert conn.execute('SELECT count(*) FROM asset_location').fetchone()[0] == 0
    assert conn.execute('SELECT count(*) FROM asset_blob').fetchone()[0] == 0


def test_upload_rejects_database_replacement_during_file_io(storage, monkeypatch):
    conn, base = storage
    ticket = prep(conn)
    original = sync.asset_io.sha256_file

    def replaced(path):
        with db.maintenance_gate(timeout=4):
            db.flush_pool()
        return original(path)

    monkeypatch.setattr(sync.asset_io, 'sha256_file', replaced)
    monkeypatch.setattr(api, 'require_project_role', lambda *a, **kw: None)
    monkeypatch.setattr(api, 'actor_id', lambda request: 'user_a')
    monkeypatch.setattr(api._proxy, 'proxying', lambda: False)
    app = FastAPI()
    app.include_router(api.router)
    with TestClient(app) as client:
        response = client.put('/api/asset-sync/uploads/' + ticket['token'], content=PNG)
    assert response.status_code == 409
    assert response.json()['detail'] == 'share_database_changed'
    assert conn.execute('SELECT count(*) FROM asset_location').fetchone()[0] == 0


def test_roundtrip_owner_folder_dedup_restore_and_content_identity(storage):
    conn,base=storage
    ticket=prep(conn)
    assert conn.execute('SELECT count(*) FROM asset_blob').fetchone()[0]==0  # prepare is untrusted
    result=upload(conn,base,ticket)
    assert result['asset_content_id']=='sha256:'+hashlib.sha256(PNG).hexdigest()
    assert result['file_path']=='asset-sync:'+result['location_id']
    files=list((base/'assets'/'imp_cap'/'제이').glob('*.png'))
    assert len(files)==1 and files[0].read_bytes()==PNG
    again=prep(conn,filename='different.png')
    assert again['state']=='ready' and again['location_id']==result['location_id']
    # A DB-only restore must not claim that absent bytes are ready.
    files[0].unlink()
    restored=prep(conn)
    assert restored['state']=='upload_required'
    assert upload(conn,base,restored)['location_id']==result['location_id']


def test_same_name_different_users_and_projects_are_separate(storage):
    conn,base=storage
    one=upload(conn,base,prep(conn))
    two=upload(conn,base,prep(conn,owner='user_b'),owner='user_b')
    three=upload(conn,base,prep(conn,project='q'))
    assert len({one['location_id'],two['location_id'],three['location_id']})==3
    labels=[r[0] for r in conn.execute("SELECT folder_label FROM asset_owner_folder WHERE project_id='p'")]
    assert '제이' in labels and len(set(map(str.casefold,labels)))==2
    assert conn.execute('SELECT count(*) FROM asset_blob').fetchone()[0]==1


def test_media_hash_size_owner_root_and_nonoverwrite_boundaries(storage):
    conn,base=storage
    ticket=prep(conn)
    with pytest.raises(sync.SyncError,match='expired'):
        upload(conn,base,ticket,owner='someone_else')
    with pytest.raises(sync.SyncError,match='digest_mismatch'):
        upload(conn,base,ticket,content=PNG+b'bad')
    conn.execute("UPDATE project SET asset_root_path=? WHERE id='p'",(str(base/'changed'),))
    with pytest.raises(sync.SyncError,match='context_changed'):
        upload(conn,base,ticket)
    bad=prep(conn,digest=hashlib.sha256(b'<script>html</script>').hexdigest(),size=21)
    with pytest.raises(sync.SyncError,match='media_mismatch|digest_mismatch'):
        upload(conn,base,bad,content=b'<script>html</script>')
    new=prep(conn)
    token=conn.execute('SELECT relative_path FROM asset_upload_token WHERE token=?',(new['token'],)).fetchone()[0]
    path=base/'changed'/token
    path.parent.mkdir(parents=True,exist_ok=True)
    path.write_bytes(b'preserve this unrelated content')
    with pytest.raises(sync.SyncError,match='destination_conflict'):
        upload(conn,base,new)
    assert path.read_bytes()==b'preserve this unrelated content'


def test_folder_sanitization_freezes_display_name_and_path_traversal(storage):
    conn,base=storage
    ticket=prep(conn,name='../CON: /')
    result=upload(conn,base,ticket)
    folder=conn.execute('SELECT folder_label FROM asset_owner_folder').fetchone()[0]
    assert '/' not in folder and '\\' not in folder and ':' not in folder
    assert prep(conn,name='changed')['location_id']==result['location_id']
    with pytest.raises(sync.SyncError,match='unsafe_asset_path'):
        sync._file_path(base/'assets','../secret')


def test_local_outbox_account_scope_lease_recovery_and_restart(storage):
    conn,base=storage
    source=base/'capture.png'
    source.write_bytes(PNG)
    args=dict(path=source,file_path='asset:captures|one.png',digest=hashlib.sha256(PNG).hexdigest(),size=len(PNG),media_type='image',owner_uid='user_a',project_id='p',server_origin='http://example.invalid',account_key='a')
    result=ledger.register_local(conn,**args)
    assert result['sync_state']=='queued'
    assert ledger.claim(conn,'user_b','http://example.invalid','b') is None
    conn.commit()
    assert ledger.claim(conn,'user_a','http://example.invalid','a',now=time.time()) is not None
    conn.commit()
    assert ledger.claim(conn,'user_a','http://example.invalid','a',now=time.time()) is None
    conn.commit()
    recovered=ledger.claim(conn,'user_a','http://example.invalid','a',now=time.time()+601)
    conn.commit()
    assert recovered is not None
    assert not ledger.settle(conn,{**recovered,'lease_token':'stale'},receipt={'location_id':'wrong'})
    assert ledger.settle(conn,recovered,receipt={'location_id':'good','file_path':'asset-sync:good','storage_id':'server','root_revision':'root'})
    rows=ledger.status_rows(conn,'user_a')
    assert rows[0]['server_file_path']=='asset-sync:good'
    assert rows[0]['original_file_path']=='asset:captures|one.png'
    assert ledger.status_rows(conn,'user_b')==[]


def test_http_upload_stream_and_immutable_file_download(storage,monkeypatch):
    conn,base=storage
    app=FastAPI()
    app.include_router(api.router)
    monkeypatch.setattr(api,'require_project_role',lambda *a,**kw:None)
    monkeypatch.setattr(api,'actor_id',lambda request:'user_a')
    monkeypatch.setattr(api._proxy,'proxying',lambda:False)
    with TestClient(app) as client:
        result=client.post('/api/asset-sync/prepare',json={'project_id':'p','sha256':hashlib.sha256(PNG).hexdigest(),'bytes':len(PNG),'media_type':'image','original_name':'capture.png'})
        assert result.status_code==200,result.text
        ticket=result.json()
        result=client.put('/api/asset-sync/uploads/'+ticket['token'],content=PNG)
        assert result.status_code==200,result.text
        receipt=result.json()
        downloaded=client.get('/api/asset-sync/files/'+receipt['location_id'])
        assert downloaded.status_code==200 and downloaded.content==PNG
        assert downloaded.headers['x-content-type-options']=='nosniff'
        assert client.post('/api/asset-sync/prepare',json={'project_id':'p','sha256':'bad','bytes':1,'media_type':'image','original_name':'bad.png'}).status_code==422


def test_upload_permission_db_wait_keeps_event_loop_responsive(storage, monkeypatch):
    import httpx

    conn, _ = storage
    ticket = prep(conn)
    entered = threading.Event()
    progressed = threading.Event()
    workers = []
    monkeypatch.setattr(api, 'actor_id', lambda request: 'user_a')
    monkeypatch.setattr(api._proxy, 'proxying', lambda: False)

    def maintenance():
        with db.maintenance_gate():
            entered.set()
            progressed.wait(1)

    def permission(*args, **kwargs):
        worker = threading.Thread(target=maintenance)
        workers.append(worker)
        worker.start()
        assert entered.wait(2)
        with db.get_connection() as connection:
            connection.execute('SELECT 1')

    monkeypatch.setattr(api, 'require_project_role', permission)
    app = FastAPI()
    app.include_router(api.router)

    @app.get('/ping')
    async def ping():
        return {'ok': True}

    async def scenario():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as client:
            async def other_request():
                while not entered.is_set():
                    await asyncio.sleep(0)
                response = await client.get('/ping')
                assert response.status_code == 200
                progressed.set()
            other = asyncio.create_task(other_request())
            try:
                response = await client.put('/api/asset-sync/uploads/' + ticket['token'], content=b'')
                assert response.status_code == 400
                assert response.json()['detail'] == 'asset_size_mismatch'
                # Inspect before yielding again: /ping must respond during the DB wait.
                assert progressed.is_set()
            finally:
                await other
                for worker in workers:
                    worker.join(2)
                    assert not worker.is_alive()

    asyncio.run(scenario())


@pytest.mark.parametrize('route', ['file', 'location', 'resolve', 'verify', 'prepare', 'register'])
def test_server_reads_hash_outside_db_and_reuse_unchanged_file(storage, monkeypatch, route):
    from types import SimpleNamespace

    conn, base = storage
    receipt = upload(conn, base, prep(conn))
    request = SimpleNamespace(state=SimpleNamespace(account={}))
    monkeypatch.setattr(api, 'actor_id', lambda request: 'user_a')
    monkeypatch.setattr(api, '_local_owner', lambda request: 'user_a')
    monkeypatch.setattr(api, 'require_project_role', lambda *a, **kw: None)
    monkeypatch.setattr(api._proxy, 'proxying', lambda: False)
    actual_hash = sync.asset_io.sha256_file
    active_contexts = []

    def tracked_hash(path):
        active_contexts.append(db._active_connection_contexts)
        return actual_hash(path)

    monkeypatch.setattr(sync.asset_io, 'sha256_file', tracked_hash)
    verify_body = api.VerifyIn(**{key: receipt[key] for key in
        ('location_id', 'asset_content_id', 'project_id', 'storage_id', 'root_revision')})
    calls = {
        'file': lambda: api.get_file(receipt['location_id'], request),
        'location': lambda: api.location_info(receipt['location_id'], request),
        'resolve': lambda: api.resolve(api.ResolveIn(project_id='p', asset_content_ids=[receipt['asset_content_id']]), request),
        'verify': lambda: api.verify(verify_body, request),
        'prepare': lambda: api.prepare(api.PrepareIn(project_id='p', sha256=receipt['asset_content_id'][7:],
            bytes=len(PNG), media_type='image', original_name='capture.png'), request),
        'register': lambda: api._registration_source(receipt['file_path'], request),
    }
    calls[route]()
    calls[route]()
    assert active_contexts == ([0, 0] if route == 'verify' else [0])


@pytest.mark.parametrize('change', ['size', 'mtime'])
def test_server_hash_cache_rejects_changed_file(storage, monkeypatch, change):
    import os
    from types import SimpleNamespace
    from fastapi import HTTPException

    conn, base = storage
    receipt = upload(conn, base, prep(conn))
    monkeypatch.setattr(api, 'require_project_role', lambda *a, **kw: None)
    request = SimpleNamespace()
    api.location_info(receipt['location_id'], request)
    row = conn.execute('SELECT path FROM asset_location WHERE location_id=?', (receipt['location_id'],)).fetchone()
    path = base / 'assets' / row['path']
    previous = path.stat()
    path.write_bytes(PNG + b'x' if change == 'size' else b'x' * len(PNG))
    os.utime(path, ns=(previous.st_atime_ns, previous.st_mtime_ns + 1_000_000))
    with pytest.raises(HTTPException) as raised:
        api.location_info(receipt['location_id'], request)
    assert raised.value.detail == 'asset_server_copy_changed'


def test_verify_bypasses_and_refreshes_hash_cache(storage, monkeypatch):
    import os
    from types import SimpleNamespace
    from fastapi import HTTPException

    conn, base = storage
    receipt = upload(conn, base, prep(conn))
    monkeypatch.setattr(api, 'actor_id', lambda request: 'user_a')
    monkeypatch.setattr(api, 'require_project_role', lambda *a, **kw: None)
    request = SimpleNamespace()
    api.location_info(receipt['location_id'], request)
    row = conn.execute('SELECT path FROM asset_location WHERE location_id=?', (receipt['location_id'],)).fetchone()
    path = base / 'assets' / row['path']
    previous = path.stat()
    path.write_bytes(b'x' * len(PNG))
    os.utime(path, ns=(previous.st_atime_ns, previous.st_mtime_ns))
    body = api.VerifyIn(**{key: receipt[key] for key in
        ('location_id', 'asset_content_id', 'project_id', 'storage_id', 'root_revision')})
    assert api.verify(body, request)['state'] == 'changed'
    with pytest.raises(HTTPException, match='asset_server_copy_changed'):
        api.location_info(receipt['location_id'], request)


def test_project_tree_hides_only_display_not_registry_scan():
    from app.routers.assets import _tree_hidden_names
    from app.services.asset_registry_scan import hidden_name
    assert 'imp_cap' in _tree_hidden_names('Project',auto_project=True)
    assert not hidden_name('imp_cap')


def test_worker_queues_local_first_and_settles_only_verified_server_receipt(storage,monkeypatch):
    conn,base=storage
    source=base/'local.png'
    source.write_bytes(PNG)
    origin='http://sync.invalid'
    monkeypatch.setattr(sync.active_account,'active_uid',lambda:'user_a')
    monkeypatch.setattr(sync.active_account,'account_key',lambda:'')
    monkeypatch.setattr(sync.shared_connection,'base_url',lambda:origin)
    monkeypatch.setattr(sync.shared_connection,'token',lambda:'test-only-token')
    local=sync.register_local(source,'asset:captures|one.png',hashlib.sha256(PNG).hexdigest(),len(PNG),'image','user_a','p')
    assert local['sync_state']=='queued' and not (base/'assets').exists()
    def call(server,token,path,body):
        assert server==origin and path=='/api/asset-sync/prepare'
        return sync.prepare(owner_uid='user_a',display_name='제이',project_id=body['project_id'],digest=body['sha256'],size=body['bytes'],media_type=body['media_type'],original_name=body['original_name'])
    def transfer(server,token,ticket,row):
        return sync.accept_upload(ticket['token'],'user_a',Path(row['path']),row['sha256'],row['bytes'])
    monkeypatch.setattr(sync,'_json_call',call)
    monkeypatch.setattr(sync,'_upload',transfer)
    changed = []
    assert sync.process_one(changed) and changed == [True]
    rows=ledger.status_rows(conn,'user_a')
    assert rows[0]['state']=='ready' and rows[0]['server_file_path'].startswith('asset-sync:')
    assert rows[0]['server_origin']==origin
    assert source.read_bytes()==PNG  # server promotion keeps local cache
    assert len(list((base/'assets'/'imp_cap'/'제이').glob('*.png')))==1
    assert not sync.process_one()


def test_worker_rejects_wrong_owner_ack_and_does_not_publish_ready(storage,monkeypatch):
    conn,base=storage
    source=base/'local.png'
    source.write_bytes(PNG)
    monkeypatch.setattr(sync.active_account,'active_uid',lambda:'user_a')
    monkeypatch.setattr(sync.active_account,'account_key',lambda:'')
    monkeypatch.setattr(sync.shared_connection,'base_url',lambda:'http://sync.invalid')
    monkeypatch.setattr(sync.shared_connection,'token',lambda:'test-only-token')
    sync.register_local(source,'asset:captures|one.png',hashlib.sha256(PNG).hexdigest(),len(PNG),'image','user_a','p')
    monkeypatch.setattr(sync,'_json_call',lambda *args:{'owner_uid':'someone_else','state':'ready'})
    changed = []
    assert sync.process_one(changed) and not changed
    row=ledger.status_rows(conn,'user_a')[0]
    assert row['state']=='retrying' and row['server_file_path'] is None
    assert row['last_error_code']=='asset_receipt_mismatch'
    assert source.read_bytes()==PNG


def test_server_location_alias_keeps_old_canonical_token_readable(storage,monkeypatch):
    conn,base=storage
    result=upload(conn,base,prep(conn))
    alias='a'*32
    conn.execute('INSERT INTO asset_location_alias VALUES(?,?)',(alias,result['location_id']))
    app=FastAPI()
    app.include_router(api.router)
    monkeypatch.setattr(api,'require_project_role',lambda *a,**kw:None)
    monkeypatch.setattr(api._proxy,'proxying',lambda:False)
    with TestClient(app) as client:
        assert client.get('/api/asset-sync/files/'+alias).content==PNG
        assert client.get('/api/asset-sync/files/bad-id').status_code==404


def test_remote_api_enforces_write_membership_and_read_acl(storage,monkeypatch):
    from app import deps
    conn,base=storage
    result=upload(conn,base,prep(conn))
    monkeypatch.setattr(deps,'AUTH_ENABLED',True)
    monkeypatch.setattr(api._proxy,'proxying',lambda:False)
    app=FastAPI()
    @app.middleware('http')
    async def account(request,call_next):
        request.state.account={'creator_uid':'user_a','global_role':'admin'}
        return await call_next(request)
    app.include_router(api.router)
    body={'project_id':'p','sha256':hashlib.sha256(PNG).hexdigest(),'bytes':len(PNG),'media_type':'image','original_name':'capture.png'}
    with TestClient(app) as client:
        # Admin read_all can read project media, but cannot write without membership.
        assert client.post('/api/asset-sync/prepare',json=body).status_code==403
        assert client.get('/api/asset-sync/files/'+result['location_id']).status_code==200
        conn.execute("INSERT INTO project_member VALUES('p','user_a','creator')")
        assert client.post('/api/asset-sync/prepare',json=body).status_code==200


def test_local_ingest_hashes_bytes_without_waiting_for_remote_and_rejects_remote_peer(storage,monkeypatch):
    conn,base=storage
    monkeypatch.setattr(api.config,'ASSETS_ROOT',base/'local-assets')
    monkeypatch.setattr(api,'actor_id',lambda request:'user_a')
    monkeypatch.setattr(api.active_account,'active_uid',lambda:'user_a')
    app=FastAPI()
    app.include_router(api.local_router)
    with TestClient(app,base_url='http://127.0.0.1',client=('127.0.0.1',5000)) as client:
        first=client.post('/api/local-asset-sync/ingest',data={'original_file_path':'https://example.invalid/input.png','target_project_id':'p'},files={'file':('input.png',PNG,'image/png')})
        assert first.status_code==200,first.text
        body=first.json()
        assert body['sync_state']=='queued' and body['bytes']==len(PNG)
        assert body['asset_content_id']=='sha256:'+hashlib.sha256(PNG).hexdigest()
        assert not (base/'assets').exists()
        second=client.post('/api/local-asset-sync/ingest',data={'original_file_path':'other.png','target_project_id':'p'},files={'file':('renamed.png',PNG,'image/png')})
        assert second.json()['asset_content_id']==body['asset_content_id']
        assert len(list((base/'local-assets'/'imports').glob('*.png')))==1
    with TestClient(app,base_url='http://127.0.0.1',client=('198.51.100.2',5000)) as client:
        assert client.get('/api/local-asset-sync/status').status_code==403


def test_local_resolve_restored_content_ids_uses_server_and_keeps_origin(storage,monkeypatch):
    conn,base=storage
    cid='sha256:'+hashlib.sha256(PNG).hexdigest()
    monkeypatch.setattr(api._proxy,'proxying',lambda:True)
    monkeypatch.setattr(api._proxy,'base_url',lambda:'http://sync.invalid')
    monkeypatch.setattr(api._proxy,'proxy_json',lambda *args,**kwargs:{'items':[{'asset_content_id':cid,'project_id':'p','owner_uid':'user_a','location_id':'a'*32,'state':'ready','file_path':'asset-sync:'+'a'*32}]})
    request=__import__('types').SimpleNamespace()
    monkeypatch.setattr(api,'actor_id',lambda request:'user_a')
    monkeypatch.setattr(api.active_account,'active_uid',lambda:'user_a')
    rows=api.local_resolve(api.ResolveIn(project_id='p',asset_content_ids=[cid]),request)['items']
    assert rows[0]['server_origin']=='http://sync.invalid' and rows[0]['server_file_path']=='asset-sync:'+'a'*32


def test_verified_media_registration_can_refine_unknown_agent_type(storage):
    conn,base=storage
    sha=hashlib.sha256(PNG).hexdigest()
    cid=ledger.register_verified_blob(conn,sha,len(PNG),'application/octet-stream')
    assert ledger.register_verified_blob(conn,sha,len(PNG),'image')==cid
    assert conn.execute('SELECT media_type FROM asset_blob WHERE asset_content_id=?',(cid,)).fetchone()[0]=='image'
    with pytest.raises(ValueError,match='content_conflict'):
        ledger.register_verified_blob(conn,sha,len(PNG)+1,'image')


def test_asset_sync_component_has_fixed_versioned_boundary_and_rejects_old_reader(storage,monkeypatch):
    from app import schema_compat
    from types import MappingProxyType
    conn,base=storage
    inspection=schema_compat.inspect_schema(conn,'content')
    assert inspection.schema_version==2 and 'content_asset_sync' in inspection.components
    original=dict(schema_compat.BASELINES)
    old={key:value for key,value in original.items() if key!='content_asset_sync'}
    monkeypatch.setattr(schema_compat,'BASELINES',MappingProxyType(old))
    with pytest.raises(schema_compat.SchemaCompatibilityError,match='unknown_migration'):
        schema_compat.inspect_schema(conn,'content')


def test_register_media_canonical_reuse_and_expected_content_guard(storage,monkeypatch):
    conn,base=storage
    media=base/'media'
    media.mkdir()
    (media/'result.png').write_bytes(PNG)
    monkeypatch.setattr(api.config,'MEDIA_DIR',media)
    monkeypatch.setattr(api.config,'ASSETS_ROOT',base/'local-assets')
    monkeypatch.setattr(api.active_account,'active_uid',lambda:'user_a')
    monkeypatch.setattr(api,'actor_id',lambda request:'user_a')
    monkeypatch.setattr(api._proxy,'proxying',lambda:False)
    app=FastAPI()
    app.include_router(api.local_router)
    cid='sha256:'+hashlib.sha256(PNG).hexdigest()
    ledger.register_local(conn,path=media/'result.png',file_path='/media/result.png',digest=hashlib.sha256(PNG).hexdigest(),size=len(PNG),media_type='image',owner_uid='user_a')
    with TestClient(app,base_url='http://127.0.0.1',client=('127.0.0.1',5000)) as client:
        body={'file_path':'/media/result.png','target_project_id':'p','expected_asset_content_id':cid}
        result=client.post('/api/local-asset-sync/register',json=body)
        assert result.status_code==200,result.text
        assert result.json()['asset_content_id']==cid
        assert client.post('/api/local-asset-sync/register',json={**body,'expected_asset_content_id':'sha256:'+'0'*64}).status_code==409
        server=upload(conn,base,prep(conn))
        copied=client.post('/api/local-asset-sync/register',json={'file_path':server['file_path'],'target_project_id':'q','expected_asset_content_id':cid})
        assert copied.status_code==200,copied.text
        assert copied.json()['target_project_id']=='q' and copied.json()['asset_content_id']==cid
        assert client.post('/api/local-asset-sync/register',json={'file_path':'https://example.invalid/arbitrary.png'}).status_code==400
        assert client.post('/api/local-asset-sync/register',json={'file_path':'/media/../secret.png'}).status_code==404


def test_register_account_switch_keeps_admitted_owner_and_account(storage,monkeypatch):
    from starlette.requests import Request
    from app import active_account
    conn,base=storage
    media=base/'media'
    media.mkdir()
    (media/'result.png').write_bytes(PNG)
    monkeypatch.setattr(api.config,'MEDIA_DIR',media)
    monkeypatch.setattr(api.config,'ASSETS_ROOT',base/'local-assets')
    monkeypatch.setattr(active_account,'_POINTER',base/'active.json')
    monkeypatch.setattr(active_account,'_cache',[False,None])
    active_account.set_active('a@example.invalid','user_a')
    ledger.register_local(conn,path=media/'result.png',file_path='/media/result.png',digest=hashlib.sha256(PNG).hexdigest(),size=len(PNG),media_type='image',owner_uid='user_a',account_key='a@example.invalid')
    original=api._snapshot_registration
    def switched(body,request,path):
        active_account.set_active('b@example.invalid','user_b')
        return original(body,request,path)
    monkeypatch.setattr(api,'_snapshot_registration',switched)
    request=Request({'type':'http','method':'POST','path':'/','headers':[(b'x-mvhub-expect-account',b'acct:a@example.invalid')],'client':('127.0.0.1',5000)})
    result=api.local_register(api.RegisterIn(file_path='/media/result.png',target_project_id='p'),request)
    row=conn.execute('SELECT owner_uid,account_key FROM asset_sync_outbox').fetchone()
    assert result['sync_state']=='queued' and tuple(row)==('user_a','a@example.invalid')
    assert active_account.capture_account_pin()==('b@example.invalid','user_b')


def test_same_content_with_conflicting_extensions_has_one_server_file(storage):
    conn,base=storage
    jpg_named=prep(conn,filename='wrong.jpg')
    png_named=prep(conn,filename='correct.png')
    one=upload(conn,base,jpg_named)
    two=upload(conn,base,png_named)
    assert one['location_id']==two['location_id']
    assert len(list((base/'assets'/'imp_cap'/'제이').glob('*')))==1


@pytest.mark.parametrize('trashed', [False, True])
def test_root_change_requeues_with_cas_receipt_and_remote_resolve_proof(storage,monkeypatch,trashed):
    conn,base=storage
    source=base/'local.png'
    source.write_bytes(PNG)
    monkeypatch.setattr(sync.active_account,'active_uid',lambda:'user_a')
    monkeypatch.setattr(sync.active_account,'account_key',lambda:'')
    monkeypatch.setattr(sync.shared_connection,'base_url',lambda:'http://sync.invalid')
    monkeypatch.setattr(sync.shared_connection,'token',lambda:'test-only-token')
    monkeypatch.setattr(api,'actor_id',lambda request:'user_a')
    monkeypatch.setattr(api,'require_project_role',lambda *args,**kw:None)
    sync.register_local(source,'asset:captures|one.png',hashlib.sha256(PNG).hexdigest(),len(PNG),'image','user_a','p')
    def call(server,token,path,body):
        return sync.prepare(owner_uid='user_a',display_name='제이',project_id=body['project_id'],digest=body['sha256'],size=body['bytes'],media_type=body['media_type'],original_name=body['original_name'])
    def transfer(server,token,ticket,row):
        return sync.accept_upload(ticket['token'],'user_a',Path(row['path']),row['sha256'],row['bytes'])
    monkeypatch.setattr(sync,'_json_call',call)
    monkeypatch.setattr(sync,'_upload',transfer)
    assert sync.process_one()
    first=ledger.status_rows(conn,'user_a')[0]
    if trashed:
        from app import repo
        repo.ensure_default_worker()
        conn.execute("INSERT INTO generation(id,worker_id,prompt,status,created_at,creator_uid,project_id) VALUES('g','me','test','done','2026-10-21','user_a','p')")
        conn.execute("INSERT INTO asset(id,generation_id,type,file_path,asset_content_id) VALUES('a','g','image','local.png',?)", (first['asset_content_id'],))
        assert trash.move_to_trash('g')
    projects.set_asset_root('p', str(base/'new-root'))
    if trashed:
        assert trash.restore_from_trash('g')
    assert ledger.status_rows(conn,'user_a')[0]['state']=='queued'  # old receipt cannot override row state
    assert sync.process_one()
    second=ledger.status_rows(conn,'user_a')[0]
    assert second['state']=='ready' and second['location_id']!=first['location_id']
    assert second['supersedes_location_id']==first['location_id']
    assert second['storage_id']==first['storage_id'] and second['root_revision']!=first['root_revision']
    body=api.ResolveIn(project_id='p',asset_content_ids=[first['asset_content_id']],previous_location_ids={first['asset_content_id']:[first['location_id'],'f'*32]})
    rows=api.resolve(body,__import__('types').SimpleNamespace())['items']
    assert any(row.get('supersedes_location_id')==first['location_id'] for row in rows)
    assert not any(row.get('supersedes_location_id')=='f'*32 for row in rows)


def test_local_proxy_rejects_remote_file_reader_and_upload_relay(storage,monkeypatch):
    conn,base=storage
    monkeypatch.setattr(api._proxy,'proxying',lambda:True)
    app=FastAPI()
    app.include_router(api.router)
    with TestClient(app,base_url='http://127.0.0.1',client=('198.51.100.2',5000)) as client:
        assert client.get('/api/asset-sync/files/'+'a'*32).status_code==403
        assert client.put('/api/asset-sync/uploads/'+'a'*32,content=PNG).status_code==404


def test_unknown_upload_result_keeps_server_context_pin(storage,monkeypatch):
    conn,base=storage
    source=base/'local.png'
    source.write_bytes(PNG)
    monkeypatch.setattr(sync.active_account,'active_uid',lambda:'user_a')
    monkeypatch.setattr(sync.active_account,'account_key',lambda:'')
    monkeypatch.setattr(sync.shared_connection,'base_url',lambda:'http://sync.invalid')
    monkeypatch.setattr(sync.shared_connection,'token',lambda:'test-only-token')
    sync.register_local(source,'asset:captures|one.png',hashlib.sha256(PNG).hexdigest(),len(PNG),'image','user_a','p')
    def prepare_call(server,token,path,body):
        return sync.prepare(owner_uid='user_a',display_name='제이',project_id=body['project_id'],digest=body['sha256'],size=body['bytes'],media_type=body['media_type'],original_name=body['original_name'])
    monkeypatch.setattr(sync,'_json_call',prepare_call)
    monkeypatch.setattr(sync,'_upload',lambda *args:(_ for _ in ()).throw(OSError('unknown result')))
    assert sync.process_one()
    first=ledger.status_rows(conn,'user_a')[0]
    assert first['state']=='retrying' and first['storage_id'] and first['root_revision']
    conn.execute("UPDATE project SET asset_root_path=? WHERE id='p'",(str(base/'new-root'),))
    conn.execute('UPDATE asset_sync_outbox SET next_retry_at=0')
    assert sync.process_one()
    assert ledger.status_rows(conn,'user_a')[0]['last_error_code']=='asset_context_changed'


def test_asset_root_mount_and_registry_do_not_change_render_results_root(storage,monkeypatch):
    from app.routers import assets
    from app.services import asset_registry,project_folders
    from types import SimpleNamespace
    conn,base=storage
    asset_root=str(base/'assets')
    render_root=str(base/'production')
    project={'id':'p','name':'Project','asset_root_path':asset_root,'render_root_path':render_root}
    monkeypatch.setattr(assets,'MANAGE_ENABLED',True)
    monkeypatch.setattr(assets.repo,'list_projects',lambda **kwargs:{'projects':[project]})
    monkeypatch.setattr(asset_registry.repo,'get_project',lambda pid:project)
    monkeypatch.setattr(project_folders,'effective_root_path',lambda pid:render_root)
    assert assets._auto_project_mounts(SimpleNamespace())[0]['path']==asset_root
    assert asset_registry.pm_projects()==[('p','Project',asset_root)]
    assert asset_registry.AssetRegistryController()._results_root('p',asset_root)==render_root
    from app.services.asset_registry_helper import HelperController
    helper=HelperController()
    helper._lease={'unc':asset_root,'results_unc':render_root}
    assert helper._results_root('p',asset_root)==render_root


def test_asset_root_context_uses_same_mapping_proof_for_reads_and_writes(storage,monkeypatch):
    from app.services.path_safety import asset_storage_context
    conn,base=storage
    monkeypatch.setattr(sync.config,'ASSET_REGISTRY_DRIVES',r'Q:=\\example.invalid\assets')
    conn.execute("UPDATE project SET asset_root_path=? WHERE id='p'",(r'Q:\project',))
    expected=asset_storage_context(r'Q:\project',r'Q:=\\example.invalid\assets')
    actual=sync.root_context(conn,'p')
    assert actual[:2]==expected
    assert asset_storage_context('../relative') is None


def test_registry_discards_scan_from_previous_explicit_asset_root(storage):
    from app.services import asset_registry
    from app.repo import asset_registry as registry
    conn,base=storage
    scan=registry.RegistryScan(True,[registry.RegistryFile('old.png',len(PNG),1,hashlib.sha256(PNG).hexdigest(),'ok')])
    result=asset_registry.AssetRegistryController()._apply('p','Project',scan,{'root':str(base/'old-root'),'state':'ok','complete':True,'clean':True})
    assert result=={'discarded_root_changed':1}
    assert not conn.execute("SELECT 1 FROM asset_registry WHERE project_id='p'").fetchone()


@pytest.mark.parametrize('change', ['missing', 'edited'])
def test_later_registry_scans_recheck_verified_upload(storage,monkeypatch,change):
    from app.repo import asset_registry as registry
    from app.services import asset_registry
    conn,base=storage
    receipt=upload(conn,base,prep(conn))
    row=conn.execute('SELECT * FROM asset_registry').fetchone()
    path=base/'assets'/row['path']
    if change=='missing':
        path.unlink()
        files=[]
    else:
        path.write_bytes(PNG+b'edited')
        files=[registry.RegistryFile(row['path'],path.stat().st_size,path.stat().st_mtime_ns,
                                    hashlib.sha256(path.read_bytes()).hexdigest(),'ok')]
    uploaded_at=datetime.strptime(row['updated_at'],'%Y-%m-%dT%H:%M:%SZ')
    ctl=asset_registry.AssetRegistryController()
    for count in range(1,registry.MISSING_AFTER+1 if change=='missing' else 2):
        started_at=(uploaded_at+timedelta(seconds=count*2)).strftime('%Y-%m-%dT%H:%M:%SZ')
        monkeypatch.setattr(registry,'utc_now',lambda:started_at)
        kinds=ctl._apply('p','',registry.RegistryScan(True,files),{
            'root':str(base/'assets'),'state':'ok','started_at':started_at,'complete':True,'clean':True})
        current=conn.execute('SELECT * FROM asset_registry').fetchone()
        assert current['registry_asset_id']==row['registry_asset_id']
        if change=='missing':
            assert current['miss_count']==count
            assert current['state']==('missing' if count>=registry.MISSING_AFTER else 'present')
        else:
            assert current['sha256']==files[0].sha256
            assert current['bytes']==files[0].bytes
    assert kinds=={change:1}
    assert conn.execute('SELECT count(*) FROM asset_registry_event WHERE kind=?',(change,)).fetchone()[0]==1
    assert conn.execute('SELECT state FROM asset_location WHERE location_id=?',(receipt['location_id'],)).fetchone()[0]=='ready'


@pytest.mark.parametrize('upload_delay', [0, 1])
def test_registry_scan_preserves_upload_completed_after_start(storage,upload_delay):
    from app.repo import asset_registry as registry
    from app.services import asset_registry
    conn,base=storage
    started_at=registry.utc_now()
    upload(conn,base,prep(conn))
    uploaded_at=(datetime.strptime(started_at,'%Y-%m-%dT%H:%M:%SZ')+
                 timedelta(seconds=upload_delay)).strftime('%Y-%m-%dT%H:%M:%SZ')
    conn.execute('UPDATE asset_registry SET updated_at=?',(uploaded_at,))
    before=dict(conn.execute('SELECT * FROM asset_registry').fetchone())
    ctl=asset_registry.AssetRegistryController()
    for files in ([],[registry.RegistryFile(before['path'],3,1,'b'*64,'ok')]):
        assert ctl._apply('p','',registry.RegistryScan(True,files),{
            'root':str(base/'assets'),'state':'ok','started_at':started_at,'complete':True,'clean':True})=={}
        assert dict(conn.execute('SELECT * FROM asset_registry').fetchone())==before
    assert conn.execute('SELECT count(*) FROM asset_registry_event').fetchone()[0]==0


def test_register_rejects_adopting_another_accounts_unshared_media(storage,monkeypatch):
    conn,base=storage
    media=base/'media'
    media.mkdir()
    path=media/'private.png'
    path.write_bytes(PNG)
    ledger.register_local(conn,path=path,file_path='/media/private.png',digest=hashlib.sha256(PNG).hexdigest(),size=len(PNG),media_type='image',owner_uid='user_a')
    monkeypatch.setattr(api.config,'MEDIA_DIR',media)
    monkeypatch.setattr(api.config,'ASSETS_ROOT',base/'local-assets')
    monkeypatch.setattr(api.active_account,'active_uid',lambda:'user_b')
    monkeypatch.setattr(api,'actor_id',lambda request:'user_b')
    app=FastAPI()
    app.include_router(api.local_router)
    with TestClient(app,base_url='http://127.0.0.1',client=('127.0.0.1',5000)) as client:
        result=client.post('/api/local-asset-sync/register',json={'file_path':'/media/private.png','target_project_id':'p'})
        assert result.status_code==403
    assert ledger.status_rows(conn,'user_b')==[]


def test_archived_project_keeps_authorized_history_reads_and_blocks_new_writes(storage,monkeypatch):
    from app import deps
    from app.repo.asset_locations import verified_locations
    conn,base=storage
    result=upload(conn,base,prep(conn))
    pending=prep(conn,digest=hashlib.sha256(PNG+b'new').hexdigest(),size=len(PNG)+3)
    conn.execute("UPDATE project SET archived=1 WHERE id='p'")
    conn.execute("INSERT INTO project_member VALUES('p','user_a','creator')")
    monkeypatch.setattr(deps,'AUTH_ENABLED',True)
    monkeypatch.setattr(api._proxy,'proxying',lambda:False)
    app=FastAPI()
    actor=['user_a']
    @app.middleware('http')
    async def account(request,call_next):
        request.state.account={'creator_uid':actor[0],'global_role':'member'}
        return await call_next(request)
    app.include_router(api.router)
    with TestClient(app) as client:
        assert client.get('/api/asset-sync/files/'+result['location_id']).content==PNG
        assert client.get('/api/asset-sync/locations/'+result['location_id']).status_code==200
        body={'project_id':'p','asset_content_ids':[result['asset_content_id']]}
        assert client.post('/api/asset-sync/resolve',json=body).json()['items'][0]['location_id']==result['location_id']
        create={'project_id':'p','sha256':hashlib.sha256(PNG).hexdigest(),'bytes':len(PNG),'media_type':'image','original_name':'capture.png'}
        assert client.post('/api/asset-sync/prepare',json=create).status_code==409
        assert client.put('/api/asset-sync/uploads/'+pending['token'],content=PNG+b'new').status_code==409
        actor[0]='non_member'
        assert client.get('/api/asset-sync/files/'+result['location_id']).status_code==403
        assert client.post('/api/asset-sync/resolve',json=body).status_code==403
    key=('user_a','p',result['asset_content_id'])
    assert verified_locations(conn,[key])[key]['location']['location_id']==result['location_id']


@pytest.fixture
def root_probe(monkeypatch):
    from app.services import asset_destination as destination
    clock = [1000.0]
    blocks, calls, threads = {}, [], set()
    monkeypatch.setattr(destination, '_ROOT_CHECK_TIMEOUT', 0.02)
    monkeypatch.setattr(destination, '_root_clock', lambda: clock[0])
    for name in ('_root_checks', '_root_unreachable', '_root_late_success'):
        monkeypatch.setattr(destination, name, {})
    def isdir(root):
        threads.add(threading.current_thread())
        calls.append(str(root))
        block = blocks.get(str(root))
        if block:
            release, started, result = block
            started.set()
            release.wait()
            if isinstance(result, Exception):
                raise result
            return result
        return True
    monkeypatch.setattr(destination, '_root_isdir', isdir)
    def block(root, result=True):
        release, started = threading.Event(), threading.Event()
        blocks[str(root)] = release, started, result
        return release, started
    try:
        yield destination, clock, block, calls
    finally:
        for release, _, _ in blocks.values():
            release.set()
        with destination._root_lock:
            pending = list(destination._root_checks.values())
        for thread in threads | set(pending):
            thread.join(2)
            assert not thread.is_alive()
        assert not destination._root_checks


def test_root_probe_timeout_same_root_and_negative_cache_expiry(root_probe, tmp_path):
    destination, clock, block, calls = root_probe
    root = tmp_path / 'offline'
    release, started = block(root, False)
    start = time.monotonic()
    assert destination.root_reachable(root) is False
    assert time.monotonic() - start < 1
    assert started.is_set()
    assert all(t.daemon for t in destination._root_checks.values())
    clock[0] += 31
    assert destination.root_reachable(str(root / '.')) is False
    assert len(calls) == 1
    thread = next(iter(destination._root_checks.values()))
    release.set(); thread.join(2)
    assert not destination._root_checks and not destination._root_late_success
    assert destination.root_reachable(root) is False
    assert len(calls) == 2
    clock[0] += 29
    assert destination.root_reachable(root) is False
    assert len(calls) == 2
    clock[0] += 1
    assert destination.root_reachable(root) is False
    assert len(calls) == 3


@pytest.mark.parametrize('result', [False, OSError('synthetic offline')])
def test_root_probe_false_and_oserror_cached_for_thirty_seconds(root_probe, tmp_path, result):
    destination, clock, block, calls = root_probe
    root = tmp_path / 'offline'
    release, _ = block(root, result)
    release.set()
    assert destination.root_reachable(root) is False
    clock[0] += 29.99
    assert destination.root_reachable(root) is False and len(calls) == 1
    clock[0] += 0.01
    assert destination.root_reachable(root) is False and len(calls) == 2


def test_root_probe_four_slots_busy_does_not_cache_and_release_allows_new_root(root_probe, tmp_path):
    destination, clock, block, calls = root_probe
    roots = [tmp_path / str(i) for i in range(5)]
    releases = [block(root, False)[0] for root in roots[:4]]
    for root in roots[:4]:
        assert destination.root_reachable(root) is False
    assert len(destination._root_checks) == 4
    assert destination.root_reachable(roots[4]) is None
    key = destination.asset_mounts.normalized_path(roots[4])
    assert key not in destination._root_unreachable and len(calls) == 4
    thread = destination._root_checks[destination.asset_mounts.normalized_path(roots[0])]
    releases[0].set(); thread.join(2)
    assert destination.root_reachable(roots[4]) is True
    assert len(calls) == 5


def test_root_probe_late_true_precedes_negative_cache_lasts_600_seconds_and_expires(root_probe, tmp_path):
    destination, clock, block, calls = root_probe
    root = tmp_path / 'slow'
    release, _ = block(root)
    assert destination.root_reachable(root) is False
    thread = next(iter(destination._root_checks.values()))
    clock[0] += 4
    release.set(); thread.join(2)
    key = destination.asset_mounts.normalized_path(root)
    assert key in destination._root_unreachable
    for advance in (0, 1, 300, 298.99):
        clock[0] += advance
        assert destination.root_reachable(root) is True and len(calls) == 1
    clock[0] += 0.01
    assert destination.root_reachable(root) is True and len(calls) == 2
    assert not destination._root_late_success and not destination._root_unreachable


def test_root_probe_late_success_cache_bounded_to_64(root_probe, tmp_path):
    destination, clock, block, calls = root_probe
    for index in range(65):
        root = tmp_path / str(index)
        release, _ = block(root)
        assert destination.root_reachable(root) is False
        thread = next(iter(destination._root_checks.values()))
        clock[0] += 1
        release.set(); thread.join(2)
    assert len(destination._root_late_success) == 64
    assert destination.asset_mounts.normalized_path(tmp_path / '0') not in destination._root_late_success
    clock[0] += 601
    assert destination.root_reachable(tmp_path / 'fresh') is True
    assert not destination._root_late_success and not destination._root_unreachable


def test_root_probe_concurrent_same_root_reserves_one_slot(root_probe, tmp_path):
    from concurrent.futures import ThreadPoolExecutor
    destination, clock, block, calls = root_probe
    root = tmp_path / 'same'
    release, started = block(root, False)
    with ThreadPoolExecutor(max_workers=8) as pool:
        futures = [pool.submit(destination.root_reachable, root) for _ in range(8)]
        assert started.wait(1)
        assert all(future.result(timeout=1) is False for future in futures)
    assert len(calls) == len(destination._root_checks) == 1


@pytest.mark.parametrize('busy', [False, True])
def test_upload_root_wait_preserves_unbounded_retry_policy_and_skips_copy(storage, monkeypatch, busy):
    from test_followup_asset_destination import register
    from app.services import asset_destination as destination
    conn, base = storage
    register(conn, base, monkeypatch)
    conn.execute('UPDATE asset_destination_outbox SET attempts=8')
    monkeypatch.setattr(destination, 'root_reachable', lambda root: None if busy else False)
    def forbidden(*args, **kwargs):
        pytest.fail('unreachable upload must not check physical paths or copy')
    monkeypatch.setattr(destination, '_root_matches', forbidden)
    monkeypatch.setattr(destination, 'copy_one', forbidden)
    start = time.time()
    assert destination.process_one()
    row = conn.execute('SELECT * FROM asset_destination_outbox').fetchone()
    assert (row['state'], row['attempts'], row['last_error_code']) == (
        'retrying', 9, 'asset_root_check_busy' if busy else 'asset_root_unreachable')
    assert start + 256 <= row['next_retry_at'] <= time.time() + 256
    assert not list((base / 'assets/selected').iterdir())


def test_upload_always_four_seconds_late_true_eventually_copies(storage, monkeypatch, root_probe):
    from test_followup_asset_destination import register
    destination, clock, block, calls = root_probe
    conn, base = storage
    register(conn, base, monkeypatch)
    release, _ = block(base / 'assets')
    assert destination.process_one()
    assert conn.execute('SELECT state FROM asset_destination_outbox').fetchone()[0] == 'retrying'
    thread = next(iter(destination._root_checks.values()))
    clock[0] += 4
    release.set(); thread.join(2)
    conn.execute('UPDATE asset_destination_outbox SET next_retry_at=0')
    assert destination.process_one()
    assert conn.execute('SELECT state FROM asset_destination_outbox').fetchone()[0] == 'ready'
    assert len(calls) == 1
    assert (base / 'assets/selected/original.png').read_bytes() == PNG


def test_status_rows_limit_and_scope(storage):
    conn, base = storage
    conn.execute("BEGIN")
    def register(i, owner="user_a", project="p"):
        return ledger.register_local(conn, path=base / str(i), file_path=str(i), digest=f"{i:064x}",
            size=1, media_type="image", owner_uid=owner, project_id=project)["asset_content_id"]
    ids = [register(i) for i in range(501)]
    register(0, "user_b")
    register(0, project="q")
    conn.execute("UPDATE asset_sync_outbox SET receipt_json=?", ('{"state":"ready","file_path":"old"}',))
    assert len(ledger.status_rows(conn, "user_a")) == 502
    for n in (0, 1, 500, 501):
        queries = []
        conn.set_trace_callback(queries.append)
        rows = ledger.status_rows(conn, "user_a", "p", asset_content_ids=ids[:n] * 2)
        assert len(queries) == (n + 499) // 500
        assert sorted(r["asset_content_id"] for r in rows) == ids[:n]
        assert all(r["state"] == "queued" and r["server_file_path"] == "old" for r in rows)


def test_items_views_skip_all_summaries(storage, monkeypatch):
    from app.services import asset_destination, generation_asset_destinations
    conn, base = storage
    cid = ledger.register_local(conn, path=base / "a", file_path="a", digest="a"*64,
        size=1, media_type="image", owner_uid="user_a", project_id="p")["asset_content_id"]
    monkeypatch.setattr(api, "actor_id", lambda request: "user_a")
    monkeypatch.setattr(api.active_account, "active_uid", lambda: "user_a")
    monkeypatch.setattr(api._proxy, "proxying", lambda: False)
    app = FastAPI()
    app.include_router(api.local_router)
    url = "/api/local-asset-sync/"
    body = {"project_id": "p", "asset_content_ids": [cid]}
    with TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 5000)) as client:
        full = client.get(url + "status?view=full").json()
        assert "summary" in full and len(full["items"]) == 1
        assert "summary" in client.get(url + "receipts?view=items").json()
        monkeypatch.setattr(api.asset_backfill, "request_rescan", lambda: None)
        assert "summary" in client.post(url + "retry").json()
        assert client.post(url + "resolve", json=body).json()["items"] == full["items"]
        assert client.get(url + "status?view=bad").status_code == 422
        assert client.post(url + "resolve?view=bad", json=body).status_code == 422
        for module, name in ((asset_destination, "context"), (sync, "destination_worker_status"),
                             (asset_destination, "status"), (generation_asset_destinations, "status"),
                             (ledger, "transfer_summary"), (api.asset_backfill, "skipped_count"),
                             (api.asset_backfill, "rescanning")):
            monkeypatch.setattr(module, name, lambda *a, **kw: pytest.fail("full only"))
        expected = {"items": full["items"]}
        assert client.get(url + "status?view=items").json() == expected
        assert client.post(url + "resolve?view=items", json=body).json() == expected


def test_origin_resolve_filters_and_forwards_previous_even_with_local_ready(storage, monkeypatch):
    conn, base = storage
    origin = "http://sync.invalid"
    cid = ledger.register_local(conn, path=base / "asset", file_path="a", digest="a"*64, size=1,
        media_type="image", owner_uid="user_a", project_id="p", server_origin=origin)["asset_content_id"]
    conn.execute("UPDATE asset_sync_outbox SET state='ready'")
    monkeypatch.setattr(api, "actor_id", lambda request: "user_a")
    monkeypatch.setattr(api.active_account, "active_uid", lambda: "user_a")
    monkeypatch.setattr(api._proxy, "proxying", lambda: True)
    monkeypatch.setattr(api._proxy, "base_url", lambda: origin)
    old = "b"*32
    requests = []
    def resolve(*args, body):
        requests.append(body)
        return {"items": [{"asset_content_id": cid, "project_id": "q"},
                          {"asset_content_id": "sha256:"+"d"*64, "project_id": "p"},
                          {"asset_content_id": cid, "project_id": "p", "supersedes_location_id": old}]}
    monkeypatch.setattr(api._proxy, "proxy_json", resolve)
    body = api.ResolveIn(project_id="p", asset_content_ids=[cid])
    request = __import__("types").SimpleNamespace()
    assert len(api.local_resolve(body, request, "items")["items"]) == 1 and not requests
    body.previous_location_ids = {cid: [old]}
    for view in ("items", "full"):
        rows = api.local_resolve(body, request, view)["items"]
        assert len(rows) == 2 and rows[-1]["supersedes_location_id"] == old
        assert requests[-1] == body.model_dump()


def test_local_resolve_keeps_remote_401_after_token_removal(storage, monkeypatch):
    from fastapi import HTTPException
    from types import SimpleNamespace

    proxy = api._proxy
    proxy.repo.set_setting(proxy._K_TOKEN, "expired")
    monkeypatch.setattr(api, "_status", lambda *args: {"items": []})
    monkeypatch.setattr(proxy, "proxying", lambda: True)
    monkeypatch.setattr(proxy, "raw_request", lambda *args, **kwargs: (401, {}))
    monkeypatch.setattr(proxy, "_probe_token_state", lambda *args: "invalid")
    body = api.ResolveIn(project_id="p", asset_content_ids=["sha256:" + "a" * 64])
    with pytest.raises(HTTPException) as error:
        api.local_resolve(body, SimpleNamespace())
    assert not proxy.repo.get_setting(proxy._K_TOKEN)
    assert error.value.status_code == 401
    assert error.value.headers["X-MVHub-Auth-State"] == "invalid"


@pytest.mark.parametrize("stage", ["before", "during", "local"])
@pytest.mark.parametrize("change", ["aba", "db", "server", "token"])
def test_local_resolve_rejects_changed_context(storage, monkeypatch, stage, change):
    from fastapi import HTTPException
    from types import SimpleNamespace
    cid = "sha256:" + "a"*64
    pair = ["http://sync.invalid", "test"]
    monkeypatch.setattr(api.shared_connection, "stored_connection", lambda: tuple(pair))
    monkeypatch.setattr(api._proxy, "proxying", lambda: stage != "local")
    def switch():
        if change == "aba":
            api.active_account.bump_account_epoch()
            api.active_account.bump_account_epoch()
        elif change == "db":
            monkeypatch.setattr(db, "_pool_epoch", db.pool_epoch()+1)
        else:
            pair[int(change == "token")] += "2"
    calls = []
    def status(*args):
        if stage != "during":
            switch()
        return {"items": []}
    def remote(*args, **kwargs):
        calls.append(1)
        switch()
        return {"items": [{"asset_content_id": cid, "project_id": "p"}]}
    monkeypatch.setattr(api, "_status", status)
    monkeypatch.setattr(api._proxy, "proxy_json", remote)
    with pytest.raises(HTTPException) as error:
        api.local_resolve(api.ResolveIn(project_id='p', asset_content_ids=[cid]), SimpleNamespace())
    assert error.value.status_code == 409
    assert len(calls) == int(stage == "during")
