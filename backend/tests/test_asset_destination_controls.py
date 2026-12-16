"""Explicit folder approval and copy/control races, using isolated local files."""
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from app import active_account, db
from app.routers import asset_sync as api, assets
from app.services import asset_destination as destination, asset_destination_admission as admission
from test_asset_sync import PNG, storage
from test_followup_asset_destination import register
from test_generation_asset_destinations import setup, worker


def row(conn, sid=None):
    return conn.execute('SELECT * FROM asset_destination_outbox' + (' WHERE sync_id=?' if sid else ''), (sid,) if sid else ()).fetchone()


def operate(conn, action, ids=None, target=None, context=None, revisions=None):
    rows = [row(conn, sid) for sid in ids] if ids else [row(conn)]
    return destination.control(owner='user_a', expected_context=context or destination.context('user_a'),
        items=[{'sync_id': item['sync_id'], 'revision': revisions[index] if revisions else destination.revision(item)} for index, item in enumerate(rows)],
        action=action, destination=target)


def target(base, folder):
    return {'kind': 'project', 'project_name': 'Project', 'project_id': 'p', 'root_path': str(base/'assets'), 'relative_dir': folder}


def test_new_drop_is_held_never_claimed_and_ready_redrop_requires_approval(storage, monkeypatch):
    conn, base = storage
    receipt = register(conn, base, monkeypatch, approved=False)
    assert receipt['sync_state'] == row(conn)['state'] == 'held'
    assert not destination.process_one()
    assert not list((base/'assets/selected').iterdir())
    assert operate(conn, 'approve')[0]['result'] == 'approved'
    assert destination.process_one()
    assert (base/'assets/selected/original.png').read_bytes() == PNG
    register(conn, base, monkeypatch, approved=False)
    assert row(conn)['state'] == 'held'
    assert not destination.process_one()


@pytest.mark.parametrize('state', ['queued','copying','retrying'])
def test_redrop_preserves_existing_approval(storage, monkeypatch, state):
    conn, base = storage
    register(conn, base, monkeypatch)
    conn.execute('UPDATE asset_destination_outbox SET state=?,lease_token=?,attempts=3', (state,'token'))
    before = tuple(row(conn))
    register(conn, base, monkeypatch, approved=False)
    assert tuple(row(conn)) == before


def test_duplicate_approval_has_one_transition_and_retry_skips_wait(storage, monkeypatch):
    conn, base = storage
    register(conn, base, monkeypatch, approved=False)
    revision = destination.revision(row(conn))
    assert operate(conn, 'approve', revisions=[revision])[0]['result'] == 'approved'
    assert operate(conn, 'approve', revisions=[revision])[0]['code'] == 'asset_destination_revision_changed'
    assert operate(conn, 'approve')[0]['result'] == 'unchanged'
    conn.execute("UPDATE asset_destination_outbox SET state='retrying',next_retry_at=99999999999")
    assert operate(conn, 'approve')[0]['result'] == 'approved'
    assert row(conn)['next_retry_at'] == 0


@pytest.mark.parametrize('state,lease,allowed', [('held',None,True),('retrying',0,True),('queued',None,False),('copying',0,False),('held',99999999999,False),('ready',None,False)])
def test_retarget_state_and_lease_rules(storage, monkeypatch, state, lease, allowed):
    conn, base = storage
    register(conn, base, monkeypatch)
    conn.execute("UPDATE asset_destination_outbox SET state=?,lease_until=?,attempts=7,target_name='old.png',last_error_code='failed'", (state,lease))
    result = operate(conn, 'retarget', target=target(base,'other'))[0]
    assert (result['result'] == 'retargeted') is allowed
    if allowed:
        item = row(conn)
        assert (item['state'], item['relative_dir'], item['target_name'],item['attempts'],item['last_error_code']) == ('held','other',None,0,None)


@pytest.mark.parametrize('action', ['retarget','remove'])
def test_long_copy_does_not_hold_control_lock_and_expired_copy_is_still_busy(storage, monkeypatch, action):
    conn, base = storage
    receipt = register(conn, base, monkeypatch)
    entered, release = threading.Event(), threading.Event()
    copy = destination.copy_one
    def slow(**kwargs):
        entered.set()
        assert release.wait(5)
        return copy(**kwargs)
    monkeypatch.setattr(destination, 'copy_one', slow)
    with ThreadPoolExecutor(max_workers=1) as pool:
        work = pool.submit(destination.process_one)
        try:
            assert entered.wait(3)
            conn.execute('UPDATE asset_destination_outbox SET lease_until=0')
            start = time.monotonic()
            assert operate(conn, action, target=target(base,'other'))[0]['code'] == 'asset_destination_busy'
            assert time.monotonic()-start < 1
            assert row(conn)['sync_id'] == receipt['sync_id']
        finally:
            release.set()
        assert work.result(timeout=5)
    assert (base/'assets/selected/original.png').read_bytes() == PNG


@pytest.mark.parametrize('action', ['approve','retarget','remove'])
@pytest.mark.parametrize('change', ['account_aba','database','server','uid'])
def test_stale_context_never_mutates(storage, monkeypatch, action, change):
    conn, base = storage
    register(conn, base, monkeypatch, approved=False)
    context = destination.context('user_a')
    if change == 'account_aba':
        active_account.bump_account_epoch(); active_account.bump_account_epoch()
    elif change == 'database':
        epoch = db.pool_epoch()
        monkeypatch.setattr(db, 'capture_share_operation', lambda: (('', 'user_a'), epoch+1))
    elif change == 'server':
        monkeypatch.setattr(destination.shared_connection,'base_url',lambda:'http://other.invalid')
    else:
        monkeypatch.setattr(destination.active_account,'active_uid',lambda:'other')
    with pytest.raises(HTTPException) as error:
        operate(conn, action, context=context, target=target(base,'other'))
    assert error.value.status_code == 409
    assert row(conn)['state'] == 'held'


def test_account_switch_during_probe_is_rechecked_before_commit(storage, monkeypatch):
    conn, base = storage
    register(conn, base, monkeypatch, approved=False)
    probe = admission.check_filesystem
    def changed(check):
        result = probe(check)
        active_account.bump_account_epoch()
        return result
    monkeypatch.setattr(admission, 'check_filesystem', changed)
    with pytest.raises(HTTPException): operate(conn,'approve')
    assert row(conn)['state'] == 'held'


@pytest.mark.parametrize('state,lease,allowed', [('held',None,True),('retrying',0,True),('ready',None,True),('copying',0,False),('queued',None,False),('held',99999999999,False)])
def test_merge_rechecks_canonical_preserves_name_and_maps_id(storage, monkeypatch, state, lease, allowed):
    conn, base = storage
    source = register(conn,base,monkeypatch,approved=False)['sync_id']
    canonical = register(conn,base,monkeypatch,folder='other',approved=False)['sync_id']
    conn.execute("UPDATE asset_destination_outbox SET state=?,lease_until=?,original_name='canonical.png' WHERE sync_id=?", (state,lease,canonical))
    result = operate(conn,'retarget',[source],target(base,'other'))[0]
    assert (result['result'] == 'retargeted') is allowed
    if allowed:
        assert result['canonical_sync_id'] == canonical
        assert result['code'] == 'asset_destination_name_kept'
        assert row(conn,source) is None
        assert row(conn,canonical)['original_name'] == 'canonical.png'
        assert row(conn,canonical)['state'] == 'held'
    else:
        assert result['code'] == 'asset_destination_busy'
        assert row(conn,source)['state'] == 'held'


def test_manual_aliases_merge_by_normalized_destination_not_display_name(storage, monkeypatch):
    conn, base = storage
    source = register(conn, base, monkeypatch, approved=False)['sync_id']
    canonical = register(conn, base, monkeypatch, folder='other', approved=False)['sync_id']
    conn.execute("UPDATE asset_destination_outbox SET destination_kind='manual',project_name='Old alias',project_id='' WHERE sync_id=?", (canonical,))
    monkeypatch.setattr(destination.asset_mounts, 'load', lambda path: [{'name':'New alias', 'path':str(base/'assets'), 'owner':'user_a'}])
    requested = {**target(base,'other'), 'kind':'manual', 'project_id':'', 'project_name':'New alias'}
    result = operate(conn, 'retarget', [source], requested)[0]
    assert result['canonical_sync_id'] == canonical
    assert row(conn, source) is None


@pytest.mark.parametrize('same_folder', [False, True])
def test_merge_keeps_legacy_duplicates_without_unique_key_collision(storage, monkeypatch, same_folder):
    conn, base = storage
    source = register(conn, base, monkeypatch, approved=False)['sync_id']
    previous = register(conn, base, monkeypatch, folder='other', approved=False)['sync_id']
    folder = 'selected' if same_folder else 'other'
    conn.execute("UPDATE asset_destination_outbox SET project_name='Previous name',relative_dir=? WHERE sync_id=?", (folder, previous))
    canonical = previous
    if not same_folder:
        duplicate = {**dict(row(conn, previous)), 'sync_id':uuid.uuid4().hex, 'project_name':'Project'}
        conn.execute('INSERT INTO asset_destination_outbox('+','.join(duplicate)+') VALUES('+','.join('?' for _ in duplicate)+')', tuple(duplicate.values()))
        canonical = duplicate['sync_id']
    result = operate(conn, 'retarget', [source], target(base, folder))[0]
    assert result['result'] == 'retargeted' and result['canonical_sync_id'] == canonical
    assert row(conn, source) is None
    assert conn.execute('SELECT count(*) FROM asset_destination_outbox').fetchone()[0] == (1 if same_folder else 2)


def test_partial_approval_leaves_missing_destination_held_and_connection_keeps_target(storage, monkeypatch):
    conn,base = storage
    good = register(conn,base,monkeypatch,approved=False)['sync_id']
    bad = register(conn,base,monkeypatch,folder='gone',approved=False)['sync_id']
    conn.execute("UPDATE asset_destination_outbox SET relative_dir='missing' WHERE sync_id=?", (bad,))
    results = operate(conn,'approve',[good,bad])
    assert [item['result'] for item in results] == ['approved','rejected']
    assert results[1]['code'] == 'asset_destination_not_found'
    assert row(conn,bad)['state'] == 'held'
    monkeypatch.setattr(admission,'check_filesystem',lambda check: (_ for _ in ()).throw(admission.DestinationError('asset_root_check_busy',503)))
    conn.execute("UPDATE asset_destination_outbox SET state='held' WHERE sync_id=?", (good,))
    assert operate(conn,'approve',[good])[0]['code'] == 'asset_root_check_busy'
    assert row(conn,good)['relative_dir'] == 'selected'


def test_remove_only_queue_preserves_local_and_previously_copied_files(storage,monkeypatch):
    conn,base = storage
    register(conn,base,monkeypatch)
    assert destination.process_one()
    conn.execute("UPDATE asset_destination_outbox SET state='held'")
    counts = [conn.execute('SELECT count(*) FROM '+table).fetchone()[0] for table in ('asset_blob','asset_location')]
    assert operate(conn,'remove')[0]['result'] == 'removed'
    assert row(conn) is None
    assert (base/'local.png').read_bytes() == (base/'assets/selected/original.png').read_bytes() == PNG
    assert counts == [conn.execute('SELECT count(*) FROM '+table).fetchone()[0] for table in ('asset_blob','asset_location')]


def test_status_restores_501_rows_with_logical_copies_and_no_absolute_paths(storage,monkeypatch):
    conn,base = storage
    register(conn,base,monkeypatch,approved=False)
    original = dict(row(conn))
    for index in range(500):
        other = {**original, 'sync_id': uuid.uuid4().hex, 'relative_dir': str(index)}
        conn.execute('INSERT INTO asset_destination_outbox('+','.join(other)+') VALUES('+','.join('?' for _ in other)+')',tuple(other.values()))
    rows = destination.status(conn,'user_a')
    assert len(rows) == 501
    assert rows[0]['file_path'] == 'asset:imports|local.png'
    assert rows[0]['media_type'] == 'image'
    assert len(rows[0]['revision']) == 64
    assert not {'path','root_path','lease_token'} & rows[0].keys()


def test_status_bounds_ready_history_and_shares_mount_reads_only_for_unfinished_rows(storage, monkeypatch):
    from unittest.mock import Mock
    conn, base = storage
    register(conn, base, monkeypatch, approved=False)
    original = dict(row(conn))
    template = {**original, 'destination_kind': 'manual', 'project_id': '', 'state': 'ready'}
    conn.execute('BEGIN')
    conn.executemany('INSERT INTO asset_destination_outbox('+','.join(template)+') VALUES('+','.join('?' for _ in template)+')',
        (tuple({**template, 'sync_id': uuid.uuid4().hex, 'relative_dir': str(i), 'updated_at': i,
                'owner_uid': 'other' if i >= 3000 else 'user_a'}.values()) for i in range(3010)))
    conn.execute("UPDATE asset_destination_outbox SET state='retrying',project_name='Second' WHERE relative_dir='0'")
    conn.execute("UPDATE asset_destination_outbox SET state='queued' WHERE relative_dir='1'")
    conn.commit()
    restore = Mock(return_value=None)
    mounts = Mock(return_value=[{'name': name, 'path': str(base / 'assets')} for name in ('Project', 'Second')])
    monkeypatch.setattr(destination.asset_mounts, 'restore_state', restore)
    monkeypatch.setattr(destination.asset_mounts, 'load', mounts)
    current = Mock(wraps=destination._current_root)
    monkeypatch.setattr(destination, '_current_root', current)
    rows = destination.status(conn, 'user_a')
    assert [int(item['relative_dir']) for item in rows if item['state'] == 'ready'] == list(range(2999, 2799, -1))
    assert {item['state'] for item in rows if item['state'] != 'ready'} == {'held', 'queued', 'retrying'}
    assert len(rows) == 203 and all(item['destination_valid'] for item in rows)
    restore.assert_called_once_with(conn)
    mounts.assert_called_once()
    assert current.call_count == 3
    assert all(call.args[1]['state'] != 'ready' for call in current.call_args_list)
    conn.execute("UPDATE asset_destination_outbox SET state='ready' WHERE state!='ready'")
    assert len(destination.status(conn, 'user_a')) == 200
    assert current.call_count == 3 and restore.call_count == mounts.call_count == 1


def test_missing_upload_folder_is_invalid_after_approval_without_changing_generation_error(storage, monkeypatch):
    conn, base = storage
    register(conn, base, monkeypatch, approved=False)
    assert operate(conn, 'approve')[0]['result'] == 'approved'
    (base / 'assets/selected').rmdir()
    assert destination.process_one()
    item, = destination.status(conn, 'user_a')
    assert (item['state'], item['last_error_code'], item['destination_valid']) == ('retrying', 'asset_destination_not_found', False)


def test_approval_rejects_row_that_entered_owner_scope_during_probe(storage, monkeypatch):
    conn, base = storage
    first = register(conn, base, monkeypatch, approved=False)['sync_id']
    second = register(conn, base, monkeypatch, folder='other', approved=False)['sync_id']
    versions = [destination.revision(row(conn, sid)) for sid in (first, second)]
    conn.execute("UPDATE asset_destination_outbox SET owner_uid='other' WHERE sync_id=?", (second,))
    assert destination.revision(row(conn, second)) != versions[1]
    def change_owner(check):
        conn.execute("UPDATE asset_destination_outbox SET owner_uid='user_a' WHERE sync_id=?", (second,))
        return check()
    monkeypatch.setattr(admission, 'check_filesystem', change_owner)
    results = operate(conn, 'approve', [first, second], revisions=versions)
    assert results[0]['result'] == 'approved'
    assert results[1] == {'sync_id': second, 'result': 'rejected', 'code': 'asset_destination_revision_changed'}
    assert row(conn, second)['state'] == 'held'


def test_revision_changes_for_claim_redrop_and_remember_name_without_timestamp(storage,monkeypatch):
    conn,base = storage
    register(conn,base,monkeypatch,approved=False)
    versions = [destination.revision(row(conn))]
    for sql in ("state='ready'", "state='held'", "state='copying',attempts=attempts+1,lease_token='lease',lease_until=1", "target_name='different.png'"):
        conn.execute('UPDATE asset_destination_outbox SET '+sql)
        versions.append(destination.revision(row(conn)))
    assert all(before != after for before, after in zip(versions, versions[1:]))


def test_real_claim_remember_name_and_redrop_change_revision(storage, monkeypatch):
    conn, base = storage
    register(conn, base, monkeypatch)
    original = row(conn)
    versions = [destination.revision(original)]
    def copy(**kwargs):
        claimed = row(conn)
        assert claimed['updated_at'] == original['updated_at']
        versions.append(destination.revision(claimed))
        kwargs['remember_name']('assigned.png')
        remembered = row(conn)
        assert remembered['updated_at'] == original['updated_at']
        versions.append(destination.revision(remembered))
        return 'assigned.png'
    monkeypatch.setattr(destination, 'copy_one', copy)
    assert destination.process_one()
    assert len(set(versions)) == 3
    ready = destination.revision(row(conn))
    register(conn, base, monkeypatch, approved=False)
    assert destination.revision(row(conn)) != ready
    assert row(conn)['state'] == 'held'


def test_generation_auto_storage_does_not_approve_explicit_drop(worker):
    from test_generation_asset_destinations import finish, queue_uploaded_result, tick
    service, _, conn, _ = worker
    queue_uploaded_result(worker)
    assert row(conn)['state'] == 'held'
    assert not destination.process_one()
    finish(worker)
    for _ in range(3):
        tick(worker)
    assert {item['state'] for item in service.status(conn, 'artist')} == {'ready'}
    assert row(conn)['state'] == 'held'


def test_database_replacement_epoch_during_probe_rolls_back(storage, monkeypatch):
    conn, base = storage
    register(conn, base, monkeypatch, approved=False)
    probe = admission.check_filesystem
    def replace_epoch(check):
        value = probe(check)
        with db.maintenance_gate():
            db.flush_pool()
        return value
    monkeypatch.setattr(admission, 'check_filesystem', replace_epoch)
    with pytest.raises(HTTPException):
        operate(conn, 'approve')
    assert row(conn)['state'] == 'held'


def test_canonical_claim_during_target_probe_rejects_merge(storage, monkeypatch):
    conn, base = storage
    source = register(conn, base, monkeypatch, approved=False)['sync_id']
    canonical = register(conn, base, monkeypatch, folder='other', approved=False)['sync_id']
    probe = admission.check_filesystem
    def claim(check):
        value = probe(check)
        conn.execute("UPDATE asset_destination_outbox SET state='copying',lease_until=0 WHERE sync_id=?", (canonical,))
        return value
    monkeypatch.setattr(admission, 'check_filesystem', claim)
    assert operate(conn, 'retarget', [source], target(base, 'other'))[0]['code'] == 'asset_destination_busy'
    assert row(conn, source)['state'] == 'held'


@pytest.mark.parametrize('read_only,no_proxy,stopping,running,reason', [
    (True,False,False,True,'read_only'), (False,True,False,True,'no_proxy'),
    (False,False,True,True,'stopping'), (False,False,False,False,'not_running'),
    (False,False,False,True,None)])
def test_worker_status_reports_actual_task_and_gates(monkeypatch, read_only, no_proxy, stopping, running, reason):
    from types import SimpleNamespace
    from app.services import asset_sync
    monkeypatch.setattr(asset_sync.config, 'READ_ONLY', read_only)
    monkeypatch.setenv('CONTENT_HUB_NO_PROXY', '1' if no_proxy else '0')
    monkeypatch.setattr(asset_sync, '_stopping', stopping)
    monkeypatch.setattr(asset_sync, '_task', SimpleNamespace(done=lambda: not running))
    assert asset_sync.destination_worker_status() == {'enabled': reason is None, 'reason': reason}


def test_http_contract_scope_and_worker_disabled_but_approval_commits(storage,monkeypatch):
    conn,base = storage
    register(conn,base,monkeypatch,approved=False)
    monkeypatch.setattr(api,'_local_owner',lambda request:'user_a')
    monkeypatch.setenv('CONTENT_HUB_NO_PROXY','1')
    app=FastAPI(); app.include_router(api.local_router)
    with TestClient(app,base_url='http://127.0.0.1',client=('127.0.0.1',123)) as client:
        response=client.get('/api/local-asset-sync/status')
        assert response.status_code == 200, response.text
        status=response.json()
        assert status['worker'] == {'enabled':False,'reason':'no_proxy'}
        payload={'context':status['context'],'items':[{'sync_id':row(conn)['sync_id'],'revision':status['destinations'][0]['revision']}]}
        result=client.post('/api/local-asset-sync/destinations/approve',json=payload)
        assert result.status_code == 200, result.text
        assert result.json()['results'][0]['result'] == 'approved'
        unknown={**payload,'items':[{'sync_id':uuid.uuid4().hex,'revision':'a'*64}]}
        assert client.post('/api/local-asset-sync/destinations/remove',json=unknown).json()['results'][0]['code'] == 'asset_destination_not_found'
        conn.execute("UPDATE asset_destination_outbox SET owner_uid='another'")
        assert client.post('/api/local-asset-sync/destinations/remove',json=payload).json()['results'][0]['code'] == 'asset_destination_not_found'


@pytest.mark.parametrize('project,folder', [('imports',''), ('captures',''), ('imp/cap',''), ('imp/cap','imports/one')])
def test_http_retarget_rejects_direct_save_folders_without_changing_queue(storage, monkeypatch, project, folder):
    conn, base = storage
    receipt = register(conn, base, monkeypatch, approved=False)
    before = dict(row(conn))
    monkeypatch.setattr(api, '_local_owner', lambda request: 'user_a')
    app = FastAPI()
    app.include_router(api.local_router)
    with TestClient(app, base_url='http://127.0.0.1', client=('127.0.0.1', 1)) as client:
        payload = {'context': destination.context('user_a'), 'project': project, 'dir': folder,
                   'items': [{'sync_id': receipt['sync_id'], 'revision': receipt['revision']}]}
        response = client.post('/api/local-asset-sync/destinations/retarget', json=payload)
        assert response.status_code == 200
        assert response.json()['results'] == [{'sync_id': receipt['sync_id'], 'result': 'rejected', 'code': 'asset_destination_internal'}]
    assert dict(row(conn)) == before


@pytest.mark.parametrize("team", [True, False])
def test_http_retarget_and_remove_validate_target_and_return_versions(storage, monkeypatch, team):
    conn, base = storage
    register(conn, base, monkeypatch, approved=False)
    monkeypatch.setattr(api, '_local_owner', lambda request: 'user_a')
    monkeypatch.setattr(assets, '_owner_mounts', lambda owner: [])
    monkeypatch.setattr(assets, '_auto_project_mounts', lambda *args, **kwargs: [
        {'name':'Project', 'project_id':'p', 'path':str(base/'assets')}])
    app = FastAPI(); app.include_router(api.local_router)
    with TestClient(app, base_url='http://127.0.0.1', client=('127.0.0.1',1)) as client:
        status = client.get('/api/local-asset-sync/status').json()
        item = status['destinations'][0]
        payload = {'context':status['context'], 'items':[{'sync_id':item['sync_id'], 'revision':item['revision']}],
                   'project':'Project', 'project_id':'p', 'dir':'selected'}
        assert client.post('/api/local-asset-sync/destinations/retarget', json={**payload, 'root_path':str(base/'assets')}).status_code == 422
        assert client.post('/api/local-asset-sync/destinations/retarget', json={**payload, 'dir':'../outside'}).status_code == 400
        endpoint = '/api/local-asset-sync/destinations/retarget'
        if team:
            conn.execute("UPDATE project SET workspace_scope='team',workspace_id='team-a' WHERE id='p'")
            for params in ({}, {'workspace_id': 'team-b'}):
                assert client.post(endpoint, params=params, json=payload).status_code == 409
            endpoint += '?workspace_id=team-a'
            with monkeypatch.context() as denied:
                from app import deps
                def forbid(*args, **kwargs):
                    raise HTTPException(403)
                denied.setattr(deps, 'require_project_role', forbid)
                assert client.post(endpoint, json=payload).status_code == 403
        response = client.post(endpoint, json=payload)
        assert response.status_code == 200, response.text
        result = response.json()['results'][0]
        assert result['result'] == 'retargeted' and result['state'] == 'held'
        assert result['revision'] != item['revision']
        removed = client.post('/api/local-asset-sync/destinations/remove', json={'context':status['context'],
            'items':[{'sync_id':item['sync_id'], 'revision':result['revision']}]})
        assert removed.status_code == 200 and removed.json()['results'][0]['result'] == 'removed'
        assert row(conn) is None


@pytest.mark.parametrize('change', ['none', 'failure', 'revision', 'lease', 'root'])
def test_approval_probes_once_per_registered_destination(storage, monkeypatch, change):
    conn, base = storage
    first = register(conn, base, monkeypatch, approved=False)['sync_id']
    other = register(conn, base, monkeypatch, folder='other', approved=False)['sync_id']
    ids = [first]
    for _ in range(10):
        duplicate = {**dict(row(conn, first)), 'sync_id': uuid.uuid4().hex, 'asset_content_id': 'sha256:'+uuid.uuid4().hex*2}
        conn.execute('INSERT INTO asset_destination_outbox('+','.join(duplicate)+') VALUES('+','.join('?' for _ in duplicate)+')', tuple(duplicate.values()))
        ids.append(duplicate['sync_id'])
    probes = []
    def probe(check):
        probes.append(1)
        if len(probes) == 1:
            if change == 'failure':
                raise admission.DestinationError('asset_root_unreachable', 503)
            if change == 'revision':
                conn.execute("UPDATE asset_destination_outbox SET last_error_code='changed' WHERE sync_id=?", (ids[-1],))
            if change == 'lease':
                conn.execute("UPDATE asset_destination_outbox SET lease_until=99999999999 WHERE sync_id=?", (ids[-1],))
        check()
        if change == 'root' and len(probes) == 2:
            conn.execute("UPDATE project SET asset_root_path='changed' WHERE id='p'")
    monkeypatch.setattr(admission, 'check_filesystem', probe)
    results = operate(conn, 'approve', ids + [other])
    assert len(probes) == 2
    if change == 'failure':
        assert all(item['code'] == 'asset_root_unreachable' for item in results[:-1])
    elif change == 'root':
        assert all(item['code'] == 'asset_destination_changed' for item in results)
    elif change in ('lease', 'revision'):
        assert results[-2]['code'] == 'asset_destination_revision_changed'  # 임대 만료 시각도 revision에 포함
    else:
        assert all(item['result'] == 'approved' for item in results)
