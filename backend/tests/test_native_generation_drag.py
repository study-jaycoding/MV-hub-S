"""Isolated result export: fake drag worker and authenticated remote responses only."""
import asyncio
import contextvars
import json
import os
import sys
from pathlib import Path
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import Mock

import pytest
from fastapi import HTTPException
from pydantic import ValidationError
from starlette.requests import Request

# Load imported setting aliases before fixtures replace shared_connection functions.
import app.main
from app import active_account, config, db, repo
from app.routers import assets, _proxy
from app.services import asset_sync, media_cache, shared_connection, windows_drag, mvboard_connection
from app.services.shared_connection import stored_connection as read_stored_connection
from app.mutation_notify import _ASSET_NO_CHANGE_PATHS


def test_complete_asgi_start_does_not_wait_for_either_shared_thread_pool(env,monkeypatch,caplog):
    import anyio
    import httpx
    import re
    from app import main
    generation(env)
    monkeypatch.setenv('MVHUB_DRAG_TRACE','1')
    monkeypatch.setattr(main,'AUTH_ENABLED',False)
    monkeypatch.setattr(main,'READ_ONLY',False)
    monkeypatch.setattr(main,'session_token',lambda _:None)
    caplog.set_level('INFO',logger=windows_drag.__name__)
    busy,anyio_busy,release=threading.Event(),threading.Event(),threading.Event()
    def block(event):
        event.set(); assert release.wait(4)
    async def scenario():
        loop=asyncio.get_running_loop()
        loop.set_default_executor(ThreadPoolExecutor(max_workers=1))
        blocked=loop.run_in_executor(None,block,busy)
        limiter=anyio.to_thread.current_default_thread_limiter()
        previous=limiter.total_tokens; limiter.total_tokens=1
        blocked_anyio=asyncio.create_task(anyio.to_thread.run_sync(block,anyio_busy))
        try:
            while not (busy.is_set() and anyio_busy.is_set()): await asyncio.sleep(.001)
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app),base_url='http://127.0.0.1') as client:
                task=asyncio.create_task(client.post('/api/assets/native-drag-generations',json=body().model_dump(),
                    headers={'Origin':'http://127.0.0.1','X-MVHub-Expect-Account':'local'}))
                await asyncio.sleep(.12)
                completed_before_release=task.done()
                if not completed_before_release: release.set()
                response=await asyncio.wait_for(task,2)
                assert response.status_code==200 and response.json()['dropped']
                for _ in range(11):
                    response=await asyncio.wait_for(client.post('/api/assets/native-drag-generations',json=body().model_dump(),
                        headers={'Origin':'http://127.0.0.1','X-MVHub-Expect-Account':'local'}),1)
                    assert response.status_code==200 and response.json()['dropped']
                return completed_before_release
        finally:
            release.set(); await asyncio.gather(blocked,blocked_anyio); limiter.total_tokens=previous
    completed=asyncio.run(scenario())
    entries=[record.message for record in caplog.records if record.message.startswith('native_drag stage=')]
    requests={}
    for line in entries:
        stage=re.search(r'stage=(\w+)',line).group(1)
        entry={key:float(value) for key,value in re.findall(r'(at_ns|request_id|span_id|parent_id|elapsed_ms)=([\d.]+)',line)}
        requests.setdefault(int(entry['request_id']),[]).append((stage,entry))
    body_gaps,dispatches,uncovered,handlers=[],[],[],[]
    for request_id,records in requests.items():
        assert request_id>0
        stamps={}
        for stage,entry in records: stamps.setdefault(stage,entry)
        assert {'http','admission','body_limit','gzip','cors','auth','proxy','handler','response_send'} <= stamps.keys()
        assert sum(stage=='worker_roundtrip' for stage,_ in records)==2
        assert sum(stage=='check_context' for stage,_ in records)==2
        handlers.append(stamps['handler']['elapsed_ms'])
        body_gaps.append((stamps['arrival']['at_ns']-stamps['body_receive']['at_ns'])/1e6)
        dispatch=(stamps['helper_handoff']['at_ns']-stamps['arrival']['at_ns'])/1e6
        dispatches.append(dispatch)
        handler=stamps['handler_enter']['span_id']
        covered=sum(entry['elapsed_ms'] for stage,entry in records if 'elapsed_ms' in entry
            and entry['parent_id']==handler and stage!='body_receive' and entry['at_ns']<stamps['helper_handoff']['at_ns'])
        uncovered.append(max(0,dispatch-covered))
    print(json.dumps({'n':len(requests),'body_to_handler_max_ms':round(max(body_gaps),3),
        'arrival_to_handoff_p95_ms':round(sorted(dispatches)[-1],3),'uncovered_max_ms':round(max(uncovered),3),
        'handler_p95_ms':round(max(handlers),3),
        'completed_before_shared_pools_released':completed}))
    assert len(requests)==12
    assert max(dispatches)<100 and max(uncovered)<30
    assert completed


def test_maintenance_capture_wait_expires_without_holding_drag_lock_or_blocking_loop(env):
    generation(env)
    async def scenario():
        tasks=[]
        active_account.transition_lock.acquire()
        try:
            tasks=[asyncio.create_task(assets.native_drag_generations(body(started=0),request())) for _ in range(4)]
            await asyncio.sleep(.05)
            assert not any(task.done() for task in tasks)
            assert not assets._native_drag_lock.locked()
        finally:
            active_account.transition_lock.release()
        results=await asyncio.wait_for(asyncio.gather(*tasks),2)
        assert all(result=={'dropped':False,'reason':'expired'} for result in results)
    asyncio.run(scenario())
    env[3].assert_not_called()
    assert not assets._native_drag_lock.locked()


def test_async_native_access_guard_preserves_local_rejection(env,monkeypatch):
    import httpx
    from fastapi import FastAPI
    def refuse(_request): raise HTTPException(403,'local-only')
    monkeypatch.setattr(assets,'_require_local_assets',refuse)
    app=FastAPI(); app.include_router(assets.router)
    async def scenario():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),base_url='http://127.0.0.1') as client:
            result=await client.post('/api/assets/native-drag-generations',json=body().model_dump())
            assert result.status_code==403 and result.json()['detail']=='local-only'
    asyncio.run(scenario())
    env[3].assert_not_called()


@pytest.mark.parametrize('route,prepare',[('native-drag-generations',False),('native-drag-generations',True),('native-drag',False)])
@pytest.mark.parametrize('outcome',['ok','invalid','wrong-account'])
def test_native_drag_authenticates_with_bearer_without_cookie(env,project,monkeypatch,route,prepare,outcome):
    import httpx
    from fastapi import FastAPI
    from app import main
    generation(env)
    email='person@fixture.invalid'
    account={'email':email,'creator_uid':'mine','status':'approved'}
    monkeypatch.setattr(main,'AUTH_ENABLED',True)
    monkeypatch.setattr(assets,'AUTH_ENABLED',True)
    monkeypatch.setattr(active_account,'capture_account_pin',lambda:(email,'mine'))
    monkeypatch.setattr(active_account,'active_email',lambda:email)
    monkeypatch.setattr(main.auth_svc,'verify_token',lambda token,**_:email if token=='fixture-bearer' else None)
    monkeypatch.setattr(main.repo,'get_account',lambda _:account)
    app=FastAPI(); app.include_router(assets.router)
    app.middleware('http')(main.auth_enforcement)
    async def scenario():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),base_url='http://127.0.0.1') as client:
            payload=body(prepare=prepare).model_dump() if route.endswith('generations') else {
                'project':'P','paths':['ref.png'],'started_at_ms':int(time.time()*1000)}
            response=await client.post('/api/assets/'+route,json=payload,headers={
                'Authorization':'Bearer '+('invalid' if outcome=='invalid' else 'fixture-bearer'),
                'Origin':'http://127.0.0.1',
                'X-MVHub-Expect-Account':'acct:'+('other@fixture.invalid' if outcome=='wrong-account' else email)})
            assert 'cookie' not in response.request.headers
            assert response.status_code=={'ok':200,'invalid':401,'wrong-account':409}[outcome]
            if outcome=='ok': assert response.json()['ready' if prepare else 'dropped'] is True
            elif outcome=='invalid':
                assert response.json()['detail']=='로그인이 필요합니다'
                assert response.headers[_proxy.AUTH_STATE_HEADER]==_proxy.AUTH_STATE_INVALID
            else:
                assert response.json()['detail']==('asset_account_changed' if route.endswith('generations') else
                    '계정이 바뀌었습니다. 새로고침 후 다시 끌어주세요.')
    asyncio.run(scenario())
    if outcome=='ok' and not prepare: env[3].assert_called_once()
    else: env[3].assert_not_called()


def test_start_and_path_only_auth_bypass_saturated_default_pool(env, monkeypatch):
    from app import main
    generation(env)
    busy, release = threading.Event(), threading.Event()
    queried = []
    account = {'email':'person@fixture.invalid','status':'approved','uid':'mine'}
    monkeypatch.setattr(main,'AUTH_ENABLED',False)
    monkeypatch.setattr(main,'session_token',lambda _: 'test-only')
    monkeypatch.setattr(main.auth_svc,'verify_token',lambda *a,**k:account['email'])
    def read_account(email):
        queried.append((email,threading.current_thread().name))
        return dict(account)
    monkeypatch.setattr(main.repo,'get_account',read_account)
    def block():
        busy.set(); assert release.wait(4)
    async def scenario():
        loop = asyncio.get_running_loop()
        loop.set_default_executor(ThreadPoolExecutor(max_workers=1))
        blocked = loop.run_in_executor(None,block)
        while not busy.is_set(): await asyncio.sleep(.001)
        req = request(expected=account['email'])
        async def no_body(): pytest.fail('authentication read the body')
        req._receive = no_body
        async def start(current):
            # The middleware never reads the body. The route's disconnect watcher may.
            current._receive = request()._receive
            return await assets.native_drag_generations(body(),current)
        try:
            result = await asyncio.wait_for(main.auth_enforcement(req,start),1)
            assert result['dropped'] and queried[0][1].startswith('native-drag')
            account['status'] = 'disabled'
            async def echo(current): return current.state.account
            assert await asyncio.wait_for(main.auth_enforcement(request(),echo),1) is None
            assert len(queried) == 2  # No authorization TTL.
            ordinary = request(); ordinary.scope['method'] = 'GET'
            pending = asyncio.create_task(main.auth_enforcement(ordinary,echo))
            await asyncio.sleep(.03)
            assert not pending.done()
        finally:
            release.set(); await blocked
        await pending
        assert not queried[-1][1].startswith('native-drag')
    asyncio.run(scenario())


def test_hundred_cached_urls_use_one_worker_batch_and_keep_order(env, monkeypatch):
    media, rows, _, drag = env
    for index in range(100):
        gid = str(index)
        rows[gid] = {'id':gid,'creator_uid':'mine','assets':[
            {'type':'image','file_path':f'https://fixture.invalid/{index}.png'}]}
        (media/f'{index}.png').write_bytes(b'fixture')
    lookups, stages = [], []
    def cached(url, **_checks):
        lookups.append((url,threading.current_thread().name))
        return '/media/'+url.rsplit('/',1)[-1]
    monkeypatch.setattr(media_cache,'cached_rel_for',cached)
    monkeypatch.setenv('MVHUB_DRAG_TRACE','1')
    monkeypatch.setattr(windows_drag,'trace',lambda stage,*_events,**kwargs:stages.append(stage))
    result = run_prepared(body([str(index) for index in reversed(range(100))]), before_start=stages.clear)
    assert result['dropped']
    assert [Path(path).name for path in drag.call_args.args[0]] == [f'{index}.png' for index in reversed(range(100))]
    assert len(lookups) == 100  # All discovery belongs to the preceding cache check, never start.
    assert stages.count('cache') == 1
    assert stages.count('worker_wait') == 2
    assert stages.count('check_context') == 2


def test_present_local_original_never_checks_its_source_url_cache(env,monkeypatch):
    row = generation(env)
    row['assets'][0]['source_url'] = 'https://fixture.invalid/source.png'
    monkeypatch.setattr(media_cache,'cached_rel_for',lambda _, **_checks:pytest.fail('unnecessary cache lookup'))
    assert run()['dropped']


def test_start_uses_two_workers_with_pins_and_only_two_checks_before_handoff(env,monkeypatch,caplog):
    from contextvars import ContextVar
    generation(env)
    monkeypatch.setenv('MVHUB_DRAG_TRACE','1')
    caplog.set_level('INFO',logger=windows_drag.__name__)
    extra=ContextVar('drag_test_context',default=None)
    token=extra.set('copied')
    calls=[]
    original=assets._drag_start_thread
    async def worker(stage,func,*args,**kwargs):
        calls.append(stage)
        return await original(stage,func,*args,**kwargs)
    monkeypatch.setattr(assets,'_drag_start_thread',worker)
    def check_pins():
        assert extra.get()=='copied'
        assert db._share_operation.get()[0]==('', 'mine')
        assert shared_connection.PINNED_CONNECTION.get()==('http://shared.invalid','fixture')
        assert active_account.active_uid()=='mine'
    original_lookup=repo.get_drag_generations_batch
    def lookup(ids): check_pins(); return original_lookup(ids)
    monkeypatch.setattr(repo,'get_drag_generations_batch',lookup)
    def drag(*args,**kwargs): check_pins(); return True
    env[3].side_effect=drag
    try:
        assert run()['dropped']
    finally:
        extra.reset(token)
    assert calls==['prepare','helper']
    checks=[r for r in caplog.records if 'stage=check_context ' in r.message]
    assert len(checks)==2
    assert shared_connection.PINNED_CONNECTION.get() is None and db._share_operation.get() is None


@pytest.mark.parametrize('change',['account','base_url','token','database','disconnect','cancel'])
def test_start_watchers_cancel_while_single_preparation_worker_is_blocked(env,monkeypatch,change):
    entered,seen,finish,disconnected=[threading.Event() for _ in range(4)]
    def prepare(cancelled,_check):
        entered.set()
        if cancelled.wait(2): seen.set()
        assert finish.wait(3)
    async def scenario():
        async def start():
            async with assets._generation_request(request(disconnected=disconnected),start=True,prepare_start=prepare):
                pytest.fail('cancelled preparation reached handoff')
        task=asyncio.create_task(start())
        try:
            assert await asyncio.to_thread(entered.wait,1)
            if change=='account': active_account.bump_account_epoch()
            elif change in ('base_url','token'): monkeypatch.setattr(shared_connection,change,lambda:'changed')
            elif change=='database':
                def changed(**_): raise db.DatabaseEpochChanged()
                monkeypatch.setattr(db,'require_share_operation_epoch',changed)
            elif change=='disconnect': disconnected.set()
            else: task.cancel()
            assert await asyncio.to_thread(seen.wait,.7)
            assert not task.done()  # The preparation thread still owns its pinned resources.
        finally:
            finish.set()
            with pytest.raises(asyncio.CancelledError if change=='cancel' else HTTPException):
                await task
        assert not [t for t in asyncio.all_tasks() if t is not asyncio.current_task() and not t.done()]
    asyncio.run(scenario())


def test_cancelled_single_preparation_drains_before_releasing_drag_lock(env,monkeypatch):
    generation(env)
    entered,finish=threading.Event(),threading.Event()
    def lookup(_):
        entered.set(); assert finish.wait(3)
        return {}
    monkeypatch.setattr(repo,'get_drag_generations_batch',lookup)
    async def scenario():
        task=asyncio.create_task(assets.native_drag_generations(body(),request()))
        try:
            assert await asyncio.to_thread(entered.wait,1)
            task.cancel()
            await asyncio.sleep(.03)
            assert not task.done() and assets._native_drag_lock.locked()
        finally:
            finish.set()
            with pytest.raises(asyncio.CancelledError): await task
        assert not assets._native_drag_lock.locked()
    asyncio.run(scenario())
    env[3].assert_not_called()


@pytest.mark.parametrize('enabled',[False,True])
def test_start_stage_timing_is_opt_in_and_never_logs_file_or_account(env,monkeypatch,caplog,enabled):
    generation(env, paths=('private-original-name.png',))
    if enabled: monkeypatch.setenv('MVHUB_DRAG_TRACE','1')
    else: monkeypatch.delenv('MVHUB_DRAG_TRACE',raising=False)
    caplog.set_level('INFO',logger=windows_drag.__name__)
    assert run()['dropped']
    text = caplog.text
    for stage in ['worker_wait','lookup','cache','marker','helper_handoff','helper_complete']:
        assert ('stage='+stage+' ') in text if enabled else ('stage='+stage+' ') not in text
    assert 'private-original-name' not in text and 'person@' not in text


def test_start_with_in_progress_asset_download_sends_marker_without_waiting(env,monkeypatch,tmp_path):
    from app.services import asset_sync_cache
    from test_asset_sync_cache import metadata, PNG, LOCATION
    monkeypatch.setattr(config,'DATA_DIR',tmp_path/'cache')
    monkeypatch.setattr(active_account,'account_key',lambda:'')
    monkeypatch.setattr(active_account,'active_uid',lambda:'mine')
    env[1]['g'] = {'id':'g','creator_uid':'mine','assets':[{'type':'image','file_path':'asset-sync:'+LOCATION}]}
    env[2].side_effect = lambda method,path: metadata()
    entered,release = threading.Event(),threading.Event()
    def download(_url,path,**_kwargs):
        entered.set(); assert release.wait(4); path.write_bytes(PNG)
    with ThreadPoolExecutor(max_workers=1) as pool:
        pending = pool.submit(asset_sync_cache.cached_file,metadata(),account_key='',owner_uid='mine',
            server_origin='http://shared.invalid',download=download,check_context=lambda:None)
        assert entered.wait(2)
        try:
            result = run()
            assert result['dropped'] and result['missing'] == 1
            assert not pending.done() and env[3].call_args.args[0] == []
            assert marker(env)['items'][0]['name'] == metadata()['name']
            env[2].assert_called_once_with('GET','/api/asset-sync/locations/'+LOCATION)
        finally:
            release.set()
            pending.result(timeout=3)


def request(client="127.0.0.1", expected="local", origin="http://127.0.0.1:5300", disconnected=None):
    async def receive():
        return {"type": "http.disconnect"} if disconnected and disconnected.is_set() else {
            "type": "http.request", "body": b"", "more_body": False}
    return Request({"type": "http", "method": "POST", "path": "/api/assets/native-drag-generations",
                    "client": (client, 1234), "headers": [(b"host", b"127.0.0.1:8030"),
                    (b"origin", origin.encode()), (b"x-mvhub-expect-account", expected.encode())]}, receive)


def body(ids=("g",), prepare=False, started=None):
    return assets.NativeGenerationDragIn(generation_ids=list(ids), prepare=prepare,
        started_at_ms=int(time.time() * 1000) if started is None else started)


@pytest.fixture
def env(tmp_path, monkeypatch):
    media = tmp_path / "media"
    media.mkdir()
    monkeypatch.setattr(config, "MEDIA_DIR", media)
    monkeypatch.setattr(assets, "AUTH_ENABLED", False)
    monkeypatch.setattr(assets, "_native_drag_lock", threading.Lock())
    monkeypatch.setattr(active_account, "capture_account_pin", lambda: ("", "mine"))
    monkeypatch.setattr(repo, "get_my_uid", lambda: "mine")
    monkeypatch.setattr(shared_connection, "base_url", lambda: "http://shared.invalid")
    monkeypatch.setattr(shared_connection, "token", lambda: "fixture")
    monkeypatch.setattr(shared_connection, "stored_connection",
                        lambda: (shared_connection.base_url(), shared_connection.token()))
    monkeypatch.setattr(shared_connection, "is_shared_team_server", lambda: False)
    monkeypatch.setattr(_proxy, "proxying", lambda: True)
    monkeypatch.setattr(windows_drag, "available", lambda: True)
    monkeypatch.setattr(windows_drag, "ready", lambda: True)
    monkeypatch.setattr(mvboard_connection, "identity", lambda account=None: {"hub_id": "fixturehub", "account_id": ""})
    monkeypatch.setattr(windows_drag, "capture_source", lambda: (1, 2, 3))
    rows = {}
    lookup = lambda ids: {gid: rows[gid] for gid in ids if gid in rows}
    monkeypatch.setattr(repo, "get_generations_batch", lookup)
    monkeypatch.setattr(repo, "get_drag_generations_batch", lookup)
    remote = Mock(side_effect=HTTPException(404, "private"))
    monkeypatch.setattr(_proxy, "proxy_json", remote)
    async def no_download(*args, **kwargs):
        return None
    monkeypatch.setattr(media_cache, "cache_url", no_download)
    drag = Mock(return_value=True)
    monkeypatch.setattr(windows_drag, "drag_files", drag)
    return media, rows, remote, drag


@pytest.fixture
def lean_db(env, tmp_path, monkeypatch):
    from app.repo import generations_query, generation_rows
    path = db.init_db(tmp_path / 'lean.db')
    monkeypatch.setattr(generations_query, 'get_connection', lambda: db.get_connection(path))
    monkeypatch.setattr(generation_rows, 'get_my_uid', lambda: 'mine')
    with db.get_connection(path) as conn:
        conn.execute("INSERT INTO worker(id,name) VALUES('lean-worker','fixture')")
        conn.execute("INSERT INTO worker(id,name) VALUES('other','other fixture')")
        conn.execute("INSERT INTO project(id,name) VALUES('lean-project','fixture')")
        conn.execute("INSERT INTO app_setting(key,value) VALUES('shared_server_url','http://shared.invalid') "
                     "ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    return path, generations_query


@pytest.mark.parametrize('owner,shared,deleted,scope,remote_ok', [
    ('mine',False,False,'personal',True), ('mine',True,False,'team',True),
    ('mine',False,True,'personal',True), ('other',True,False,'team',True),
    ('other',True,False,'team',False), ('other',False,False,'personal',False),
    ('',False,False,'unknown',True), ('',True,False,'team',False),
])
def test_lean_start_matches_full_lookup_files_authority_and_team_recheck(env, lean_db, monkeypatch,
                                                                      owner, shared, deleted, scope, remote_ok):
    path, query = lean_db
    (env[0] / 'lean.png').write_bytes(b'fixture')
    with db.get_connection(path) as conn:
        conn.execute("INSERT INTO generation(id,worker_id,prompt,creator_uid,deleted_at,workspace_scope,workspace_id,project_id) "
                     "VALUES('lean','lean-worker','',?,?,?,'team-space','lean-project')",
                     (owner, 'deleted' if deleted else None, scope))
        conn.execute("INSERT INTO asset(id,generation_id,type,file_path) VALUES('lean-asset','lean','image','/media/lean.png')")
        if shared:
            conn.execute("INSERT INTO share(id,generation_id,shared_by) VALUES('lean-share','lean','other')")
    full = query.get_generations_batch(['lean'])['lean']
    env[2].side_effect = None if remote_ok else HTTPException(403, 'fixture denial')
    env[2].return_value = {'items':{'lean':{**full,'shared':shared}}}
    monkeypatch.setattr(media_cache, 'cached_rel_for', lambda _, **_checks: None)
    def export(reader):
        monkeypatch.setattr(repo, 'get_drag_generations_batch', reader)
        env[2].reset_mock(); env[3].reset_mock()
        result = run(body(['lean','missing','lean']))
        files = env[3].call_args.args[0] if env[3].called else []
        items = marker(env)['items'] if env[3].called else []
        return result, files, items, env[2].call_args_list
    assert export(query.get_drag_generations_batch) == export(query.get_generations_batch)
    if owner == 'other':
        env[2].assert_called_once_with('POST','/api/generations/batch',body={'gen_ids':['lean','missing'],'authority':'team'})


def test_lean_lookup_is_fresh_skips_full_enrichment_and_has_no_disabled_trace_cost(env, lean_db, monkeypatch):
    path, query = lean_db
    with db.get_connection(path) as conn:
        conn.execute("INSERT INTO generation(id,worker_id,prompt,creator_uid,params) VALUES('lean','lean-worker','','mine','not-json')")
        conn.execute("INSERT INTO asset(id,generation_id,type,file_path) VALUES('lean-a','lean','image','/media/a.png')")
    monkeypatch.setenv('MVHUB_DRAG_TRACE','0')
    monkeypatch.setattr(query,'_fetch_gens',lambda *_a,**_k:pytest.fail('full enrichment'))
    monkeypatch.setattr(windows_drag,'trace_span',lambda *_:pytest.fail('disabled lookup timing'))
    first = query.get_drag_generations_batch(['lean','missing','lean'])
    assert list(first) == ['lean'] and 'params' not in first['lean']
    assert first['lean']['assets'][0]['file_path'] == '/media/a.png'
    with db.get_connection(path) as conn:
        conn.execute("UPDATE generation SET deleted_at='gone',creator_uid='other' WHERE id='lean'")
        conn.execute("INSERT INTO share(id,generation_id,shared_by) VALUES('fresh-share','lean','other')")
        conn.execute("UPDATE asset SET file_path='/media/new.png' WHERE id='lean-a'")
    second = query.get_drag_generations_batch(['lean'])['lean']
    assert second['deleted_at'] == 'gone' and second['creator_uid'] == 'other' and second['shared']
    assert second['assets'][0]['file_path'] == '/media/new.png'


@pytest.mark.parametrize('remote',[False,True])
def test_planning_final_path_validation_has_no_separate_worker_roundtrip(env, monkeypatch, remote):
    row = generation(env)
    if remote:
        row['assets'][0]['file_path'] = 'https://fixture.invalid/remote.png'
        async def cached(*_a,**_k):
            return '/media/one.png'
        monkeypatch.setattr(media_cache,'cache_url',cached)
    calls = []
    original = assets.to_thread_non_abandon
    async def worker(func,*args,**kwargs):
        calls.append(func.__name__)
        return await original(func,*args,**kwargs)
    monkeypatch.setattr(assets,'to_thread_non_abandon',worker)
    assert run(body(prepare=True))['files'] == 1
    assert calls.count('existing_target') == 1
    assert calls.count('validate_relative') == int(remote)
    assert 'validated_target' not in calls and 'safe_join' not in calls


def test_lean_lookup_traces_connection_sql_rows_and_shared_projection(env, lean_db, monkeypatch, caplog):
    _path, query = lean_db
    monkeypatch.setenv('MVHUB_DRAG_TRACE','1')
    caplog.set_level('INFO',logger=windows_drag.__name__)
    with windows_drag.trace_request():
        assert query.get_drag_generations_batch(['missing']) == {}
    stages = [record.getMessage().split('stage=',1)[1].split()[0] for record in caplog.records
              if record.name == windows_drag.__name__ and 'stage=' in record.getMessage()]
    assert stages == [item for stage in ('lookup_connection','lookup_sql','lookup_rows','lookup_projection')
                      for item in (stage+'_enter',stage)]


def test_lean_lookup_follows_current_account_database_without_cross_account_cache(env, tmp_path, monkeypatch):
    from app.repo import generations_query
    from app.services.async_tools import to_native_drag_thread
    paths = {key:db.init_db(tmp_path / (key+'.db')) for key in ('account-a','account-b')}
    for key,path in paths.items():
        with db.get_connection(path) as conn:
            conn.execute("INSERT INTO worker(id,name) VALUES('lean-worker','fixture')")
            conn.execute("INSERT INTO generation(id,worker_id,prompt,creator_uid) VALUES('same','lean-worker','',?)", (key,))
            conn.execute("INSERT INTO asset(id,generation_id,type,file_path) VALUES('same-asset','same','image',?)",
                         ('/media/'+key+'.png',))
    monkeypatch.setattr(generations_query,'get_connection',db.get_connection)
    monkeypatch.setattr(db,'get_db_path',lambda:paths[active_account._override.get()])
    async def scenario():
        for key in ('account-a','account-b','account-a'):
            token = active_account.set_override(key)
            try:
                result = await to_native_drag_thread('lookup',generations_query.get_drag_generations_batch,['same'])
                assert result['same']['creator_uid'] == key
                assert result['same']['assets'][0]['file_path'] == '/media/'+key+'.png'
            finally:
                active_account.reset_override(token)
    asyncio.run(scenario())


def test_lean_asset_sync_projection_and_reference_url_types_match_full_metadata(env, lean_db, monkeypatch):
    path, query = lean_db
    digest, location, local, revision = 'a'*64, 'd'*32, 'e'*32, 'c'*64
    cid = 'sha256:' + digest
    urls = ['https://cdn.invalid/ref-'+str(i) for i in range(3)]
    receipt = {'state':'ready','asset_content_id':cid,'owner_uid':'mine','project_id':'lean-project',
               'storage_id':'server','root_revision':revision,'location_id':location,
               'file_path':'asset-sync:'+location,'server_origin':'http://shared.invalid'}
    with db.get_connection(path) as conn:
        conn.execute("INSERT INTO generation(id,worker_id,prompt,creator_uid,project_id) "
                     "VALUES('lean','lean-worker','','mine','lean-project')")
        conn.execute("INSERT INTO asset_blob(asset_content_id,sha256,bytes,media_type) VALUES(?,?,7,'image')", (cid,digest))
        conn.execute("INSERT INTO asset_location(location_id,asset_content_id,owner_uid,project_id,storage_id,kind,path) "
                     "VALUES(?,?,'mine','lean-project','local','local','fixture.png')", (local,cid))
        conn.execute("INSERT INTO asset_sync_outbox(sync_id,asset_content_id,local_location_id,owner_uid,project_id,"
                     "account_key,server_origin,storage_id,root_revision,state,receipt_json,updated_at) "
                     "VALUES('lean-sync',?,?,'mine','lean-project','','http://shared.invalid','server',?,'ready',?,0)",
                     (cid,local,revision,json.dumps(receipt)))
        conn.execute("INSERT INTO asset(id,generation_id,type,file_path,asset_content_id) "
                     "VALUES('lean-a','lean','image','/media/fixture.png',?)", (cid,))
        for i,(sha,size) in enumerate(((digest,7),('b'*64,7),(digest,8))):
            conn.execute("INSERT INTO reference(id,type,file_path,asset_content_id,content_sha,content_bytes) "
                         "VALUES(?,'video',?,?,?,?)", ('lean-r'+str(i),urls[i],cid,sha,size))
            conn.execute("INSERT INTO gen_reference(generation_id,reference_id,role,position) VALUES('lean',?,'',?)",
                         ('lean-r'+str(i),i))
    full = query.get_generations_batch(['lean'])['lean']
    lean = query.get_drag_generations_batch(['lean'])['lean']
    for kind in ('assets','references'):
        fields = ('type','file_path','source_url','content_sha','content_bytes','server_location')
        assert [{key:item.get(key) for key in fields} for item in lean[kind]] == [
            {key:item.get(key) for key in fields} for item in full[kind]]
    assert lean['assets'][0]['file_path'] == 'asset-sync:'+location
    assert [ref['file_path'] for ref in lean['references']] == ['asset-sync:'+location,*urls[1:]]
    monkeypatch.setattr(media_cache,'cached_rel_for',lambda _, **_checks:None)
    value = assets.NativeGenerationDragIn(generation_ids=['lean'],urls=urls,started_at_ms=int(time.time()*1000))
    def export(reader):
        monkeypatch.setattr(repo,'get_drag_generations_batch',reader)
        env[3].reset_mock()
        run(value)
        return marker(env)['items']
    assert export(query.get_drag_generations_batch) == export(query.get_generations_batch)
    types = {item['url']:item['type'] for item in marker(env)['items'] if item['kind']=='url'}
    assert types == {urls[0]:'image',urls[1]:'video',urls[2]:'video'}


def generation(env, gid="g", paths=("one.png",), owner="mine"):
    media, rows, _, _ = env
    for path in paths:
        (media / path).write_bytes(b"original")
    rows[gid] = {"id": gid, "creator_uid": owner, "shared": owner != "mine", "assets": [
        {"file_path": "/media/" + path, "type": "image"} for path in paths]}
    return rows[gid]


def run(value=None, req=None):
    return asyncio.run(assets.native_drag_generations(value or body(), req or request()))


def run_prepared(value=None, req=None, *, before_start=None):
    from unittest.mock import patch
    import uuid
    value, req = value or body(), req or request()
    if value.prepare or value.cache_only:
        return run(value, req)
    value = value.model_copy(update={"drag_id": uuid.uuid4().hex})
    def finished(locations):
        checks = assets._DragFileRecheck()
        assets._recheck_drag_locations(locations, on_checked=checks.publish)
        return checks
    async def scenario():
        await assets.native_drag_generations(value.model_copy(update={"cache_only":True}),req)
        if before_start is not None:
            before_start()
        with patch.object(assets, '_start_drag_file_recheck', finished):
            return await assets.native_drag_generations(value,req)
    return asyncio.run(scenario())


@pytest.fixture
def setting_trace_db(tmp_path, monkeypatch):
    from app.repo import identity
    path = db.init_db(tmp_path / 'setting-trace.db')
    with db.get_connection(path) as conn:
        conn.execute("INSERT OR REPLACE INTO app_setting(key,value) VALUES(?,?)",
                     ('private-setting-key', 'private-setting-value'))
    monkeypatch.setattr(db, 'get_db_path', lambda:path)
    monkeypatch.setattr(db, '_tls', threading.local())
    monkeypatch.setattr(identity, 'get_connection', db.get_connection)
    yield identity, path
    holder = getattr(db._tls, 'holder', None)
    if holder is not None and holder.conn is not None:
        holder.conn.close()
        holder.conn = None


@pytest.mark.parametrize('pooled', [False, True])
def test_setting_trace_splits_context_pool_security_sql_and_exit_without_private_data(setting_trace_db, monkeypatch, pooled):
    identity, path = setting_trace_db
    monkeypatch.setattr(db, '_POOL_ENABLED', pooled)
    monkeypatch.setenv('MVHUB_DRAG_TRACE', '1')
    events = []
    def record(stage, *entries, **fields):
        events.append((stage, entries, fields, windows_drag._trace_request.get(), db._pool_condition._is_owned()))
    monkeypatch.setattr(windows_drag, 'trace', record)
    request_token = windows_drag._trace_request.set(701)
    try:
        assert identity.get_setting('private-setting-key') == 'private-setting-value'
        assert identity.get_setting('private-missing-key', 'private-default') == 'private-default'
    finally:
        windows_drag._trace_request.reset(request_token)
    stages = [entry[0] for entry in events]
    assert {'setting_read_enter','setting_context_enter','setting_epoch_check','setting_recovery','setting_admission',
            'setting_connection','setting_connect_open','setting_connect_schema','setting_connect_transfer',
            'setting_sql','setting_context_exit','setting_admission_pool_wait','setting_leave_pool_wait'} <= set(stages)
    assert stages.count('setting_read_enter') == stages.count('setting_sql') == 2
    assert ('setting_security' in stages) is pooled
    assert ('setting_connection_pool_wait' in stages) is pooled
    assert all(request_id == 701 and not owned for _, _, _, request_id, owned in events)
    assert all(event[2]['elapsed_ms'] >= 0 and type(event[2]['at_ns']) is int for event in events
               if event[0].endswith('_pool_wait'))
    assert db._native_setting_trace.get() is None
    assert not any(secret in repr(events) for secret in ('private-setting-key','private-setting-value','private-default',str(path)))


def test_setting_trace_off_invokes_no_new_helpers_or_clock(setting_trace_db, monkeypatch):
    identity, _ = setting_trace_db
    assert identity.get_setting('private-setting-key') == 'private-setting-value'
    monkeypatch.setenv('MVHUB_DRAG_TRACE', '0')
    def forbidden(*_args, **_kwargs):
        pytest.fail('disabled settings diagnostics performed work')
    for name in ('_native_setting_span','_setting_pool_lock','_setting_sample','_flush_native_setting_trace'):
        monkeypatch.setattr(db, name, forbidden)
    monkeypatch.setattr(identity, '_get_setting_traced', forbidden)
    monkeypatch.setattr(identity, '_native_setting_span', forbidden)
    monkeypatch.setattr(windows_drag, 'trace_span', forbidden)
    monkeypatch.setattr(db.time, 'perf_counter_ns', forbidden)
    assert identity.get_setting('private-setting-key') == 'private-setting-value'


@pytest.mark.parametrize('context_active', [False, True])
@pytest.mark.parametrize('tracing', [False, True])
@pytest.mark.parametrize('pooled', [False, True])
@pytest.mark.parametrize('fail_body', [False, True])
def test_db_setting_diagnostics_check_context_before_environment(
        setting_trace_db, monkeypatch, context_active, tracing, pooled, fail_body):
    identity, _ = setting_trace_db
    monkeypatch.setattr(db, '_POOL_ENABLED', pooled)
    monkeypatch.setenv('MVHUB_DRAG_TRACE', '1' if tracing else '0')
    events, db_reads, identity_reads = [], [], []
    monkeypatch.setattr(windows_drag, 'trace', lambda stage, *args, **kwargs: events.append(stage))
    original_get = os.environ.get
    def tracked_get(key, default=None):
        if key == 'MVHUB_DRAG_TRACE':
            caller = sys._getframe(1)
            if caller.f_code.co_filename == db.__file__:
                db_reads.append(caller.f_code.co_name)
            elif caller.f_code.co_filename == identity.__file__:
                identity_reads.append(caller.f_code.co_name)
        return original_get(key, default)
    monkeypatch.setattr(os.environ, 'get', tracked_get)
    request_token = windows_drag._trace_request.set(0)  # identity must not install its own trace context.
    trace_token = db._native_setting_trace.set((windows_drag, []) if context_active else None)
    operation_token = db._share_operation.set((('', None), db._pool_epoch))
    before = db._active_connection_contexts
    error = RuntimeError('synthetic DB body failure')
    try:
        def read():
            with db.get_connection() as connection:
                row = connection.execute('SELECT value FROM app_setting WHERE key=?', ('private-setting-key',)).fetchone()
                assert row['value'] == 'private-setting-value'
                if fail_body:
                    raise error
        if fail_body:
            with pytest.raises(RuntimeError) as caught:
                read()
            assert caught.value is error
            holder = getattr(db._tls, 'holder', None)
            assert holder is None or holder.conn is None
        else:
            read()
        assert db._active_connection_contexts == before
        if context_active and tracing:
            db._flush_native_setting_trace()
        assert bool(events) is (context_active and tracing)
        assert bool(db_reads) is context_active
        if context_active:
            assert '_get_connection_sqlite' in db_reads and '_leave_connection_context' in db_reads
            assert 'require_share_operation_epoch' in db_reads
            if fail_body and pooled:
                assert '_discard_pooled_conn' in db_reads
        # Keep the reader's existing environment-first behavior outside this change's scope.
        assert identity.get_setting('private-setting-key') == 'private-setting-value'
        assert identity_reads == ['get_setting']
        assert bool(db_reads) is context_active
    finally:
        db._share_operation.reset(operation_token)
        db._native_setting_trace.reset(trace_token)
        windows_drag._trace_request.reset(request_token)


@pytest.mark.parametrize('pooled', [False, True])
def test_db_setting_diagnostics_stop_immediately_when_trace_is_disabled_in_active_context(
        setting_trace_db, monkeypatch, pooled):
    _, _path = setting_trace_db
    monkeypatch.setattr(db, '_POOL_ENABLED', pooled)
    monkeypatch.setenv('MVHUB_DRAG_TRACE', '1')
    events = []
    monkeypatch.setattr(windows_drag, 'trace', lambda stage, *args, **kwargs: events.append(stage))
    trace_token = db._native_setting_trace.set((windows_drag, []))
    before = db._active_connection_contexts
    try:
        with db.get_connection() as connection:
            assert events
            assert connection.execute('SELECT 1').fetchone()[0] == 1
            monkeypatch.setenv('MVHUB_DRAG_TRACE', '0')
            count = len(events)
            def forbidden(*args, **kwargs):
                pytest.fail('DB diagnostics continued after disabling trace')
            for name in ('_native_setting_span', '_setting_pool_lock', '_setting_sample'):
                monkeypatch.setattr(db, name, forbidden)
            monkeypatch.setattr(db.time, 'perf_counter_ns', forbidden)
            db.require_share_operation_epoch()
        assert db._active_connection_contexts == before
        assert len(events) == count
    finally:
        db._native_setting_trace.reset(trace_token)


def test_setting_trace_is_scoped_to_valid_native_request_and_does_not_recurse(setting_trace_db, monkeypatch):
    identity, _ = setting_trace_db
    monkeypatch.setenv('MVHUB_DRAG_TRACE', '1')
    stages = []
    monkeypatch.setattr(windows_drag, 'trace', lambda stage, *args, **kwargs: stages.append(stage))
    assert identity.get_setting('private-setting-key') == 'private-setting-value'
    assert not stages
    original = db.schema_compat.inspect_schema
    nested = []
    def schema(conn, *args, **kwargs):
        # A nested reader must use the existing context rather than recursively
        # create another diagnostic setting_read operation.
        if not nested:
            nested.append(True)
            assert identity.get_setting('private-setting-key') == 'private-setting-value'
        return original(conn, *args, **kwargs)
    monkeypatch.setattr(db.schema_compat, 'inspect_schema', schema)
    token = windows_drag._trace_request.set(702)
    try:
        assert identity.get_setting('private-setting-key') == 'private-setting-value'
    finally:
        windows_drag._trace_request.reset(token)
    assert stages.count('setting_read_enter') == 1 and db._native_setting_trace.get() is None


@pytest.mark.parametrize('tracing', [False, True])
@pytest.mark.parametrize('error_type', [ValueError, RuntimeError, asyncio.CancelledError])
@pytest.mark.parametrize('batch', [False, True])
def test_setting_trace_preserves_query_exception_and_context_exit(monkeypatch, tracing, error_type, batch):
    from contextlib import contextmanager
    from app.repo import identity
    error, exits = error_type('private query failure'), []
    class Broken:
        def execute(self, *args):
            raise error
    @contextmanager
    def connection():
        try:
            yield Broken()
        except BaseException as caught:
            exits.append(caught)
            raise
    monkeypatch.setattr(identity, 'get_connection', connection)
    monkeypatch.setenv('MVHUB_DRAG_TRACE', '1' if tracing else '0')
    monkeypatch.setattr(windows_drag, 'trace', lambda *args, **kwargs:None)
    token = windows_drag._trace_request.set(703)
    try:
        with pytest.raises(error_type) as caught:
            if batch:
                identity.get_settings(('private-setting-key', 'private-other-key'))
            else:
                identity.get_setting('private-setting-key')
        assert caught.value is error and exits == [error]
        assert db._native_setting_trace.get() is None
    finally:
        windows_drag._trace_request.reset(token)


def test_setting_trace_output_failure_cannot_leak_admission_or_replace_return(setting_trace_db, monkeypatch):
    identity, _ = setting_trace_db
    monkeypatch.setenv('MVHUB_DRAG_TRACE', '1')
    def broken(*args, **kwargs):
        raise RuntimeError('diagnostic sink failed')
    monkeypatch.setattr(windows_drag, 'trace', broken)
    active = db._active_connection_contexts
    token = windows_drag._trace_request.set(704)
    try:
        assert identity.get_setting('private-setting-key') == 'private-setting-value'
        assert db._active_connection_contexts == active and db._native_setting_trace.get() is None
    finally:
        windows_drag._trace_request.reset(token)


def test_setting_pool_wait_is_timed_before_admission_and_emitted_after_unlock(setting_trace_db, monkeypatch):
    identity, _ = setting_trace_db
    monkeypatch.setenv('MVHUB_DRAG_TRACE', '1')
    held, release, admission = threading.Event(), threading.Event(), threading.Event()
    events = []
    def record(stage, *args, **fields):
        events.append((stage, fields, windows_drag._trace_request.get(), db._pool_condition._is_owned()))
        if stage == 'setting_admission_enter':
            admission.set()
    monkeypatch.setattr(windows_drag, 'trace', record)
    def hold():
        with db._pool_condition:
            held.set()
            assert release.wait(3)
    holder = threading.Thread(target=hold)
    holder.start()
    assert held.wait(2)
    token = windows_drag._trace_request.set(705)
    try:
        with ThreadPoolExecutor(max_workers=1) as executor:
            context = contextvars.copy_context()
            worker = executor.submit(context.run, identity.get_setting, 'private-setting-key')
            try:
                assert admission.wait(2)
                time.sleep(.025)
            finally:
                release.set()
            assert worker.result(timeout=2) == 'private-setting-value'
    finally:
        release.set()
        holder.join(timeout=2)
        windows_drag._trace_request.reset(token)
    wait = next(fields for stage, fields, _, _ in events if stage == 'setting_admission_pool_wait')
    assert wait['elapsed_ms'] >= 20
    assert all(request_id == 705 and not owned for _, _, request_id, owned in events)


@pytest.mark.parametrize('tracing', [False, True])
@pytest.mark.parametrize('pooled', [False, True])
@pytest.mark.parametrize('batch', [False, True])
def test_setting_security_exception_preserves_original_and_admission_count(setting_trace_db, monkeypatch, tracing, pooled, batch):
    identity, _ = setting_trace_db
    monkeypatch.setattr(db, '_POOL_ENABLED', pooled)
    assert identity.get_setting('private-setting-key') == 'private-setting-value'
    error = RuntimeError('private schema refusal')
    def refuse(*_args, **_kwargs):
        raise error
    monkeypatch.setattr(db.schema_compat, 'inspect_schema', refuse)
    monkeypatch.setenv('MVHUB_DRAG_TRACE', '1' if tracing else '0')
    monkeypatch.setattr(windows_drag, 'trace', lambda *_args, **_kwargs:None)
    before = db._active_connection_contexts
    token = windows_drag._trace_request.set(706)
    try:
        with pytest.raises(RuntimeError) as caught:
            if batch:
                identity.get_settings(('private-setting-key', 'private-other-key'))
            else:
                identity.get_setting('private-setting-key')
        assert caught.value is error and db._active_connection_contexts == before
        assert db._native_setting_trace.get() is None
        holder = getattr(db._tls, 'holder', None)
        assert holder is None or holder.conn is None
    finally:
        windows_drag._trace_request.reset(token)


@pytest.mark.parametrize('tracing', [False, True])
def test_planning_thread_diagnostics_are_only_installed_when_enabled(env, monkeypatch, caplog, tracing):
    generation(env)['assets'][0]['file_path'] = 'https://fixture.invalid/one.png'
    async def cached(url, *, before_download):
        assert media_cache._WEB_DOWNLOAD.get() is False
        before_download()
        return '/media/one.png'
    monkeypatch.setattr(media_cache, 'cache_url', cached)
    monkeypatch.setenv('MVHUB_DRAG_TRACE', '1' if tracing else '0')
    caplog.set_level('INFO', logger=windows_drag.__name__)
    if not tracing:
        monkeypatch.setattr(assets, 'to_traced_thread', lambda *_a, **_k: pytest.fail('disabled diagnostic thread helper called'))
    with windows_drag.trace_request():
        assert run(body(prepare=True))['files'] == 1
    stages = {record.message.split('stage=',1)[1].split(' ',1)[0] for record in caplog.records
              if record.message.startswith('native_drag stage=')}
    expected = {'resolve_semaphore','resolve_thread_roundtrip','resolve_file_check','resolve_final_check'}
    assert expected <= stages if tracing else not stages


def test_hundred_prepared_downloads_bound_full_checks_and_keep_pre_and_post_guards(env, monkeypatch):
    media, rows, _, _ = env
    reads, boundaries, post_checks = [], {}, set()
    monkeypatch.setattr(shared_connection, 'base_url', lambda: reads.append(True) or 'http://shared.invalid')
    ids = [f'prepared-{i}' for i in range(100)]
    for gid in ids:
        rows[gid] = {'id':gid, 'creator_uid':'mine', 'assets':[{'type':'image','file_path':f'https://fixture.invalid/{gid}.png'}]}
    async def download(url, *, before_download):
        before = len(reads)
        before_download()
        assert len(reads) > before
        name = url.rsplit('/',1)[-1]
        (media/name).write_bytes(b'fixture')
        boundaries[media/name] = len(reads)
        return '/media/' + name
    monkeypatch.setattr(media_cache, 'cache_url', download)
    original = Path.is_file
    def is_file(path):
        if path in boundaries:
            assert len(reads) > boundaries[path]
            post_checks.add(path)
        return original(path)
    monkeypatch.setattr(Path, 'is_file', is_file)
    result = run(body(ids, prepare=True))
    assert result['files'] == len(boundaries) == 100
    assert len(post_checks) == 100
    assert 200 <= len(reads) <= 215


@pytest.mark.parametrize('ending', ['not_ready', 'expired', 'source_changed', 'dropped'])
def test_start_response_trace_links_actual_result_to_request(env, monkeypatch, caplog, ending):
    monkeypatch.setenv('MVHUB_DRAG_TRACE','1')
    caplog.set_level('INFO',logger=windows_drag.__name__)
    generation(env)
    if ending == 'not_ready': monkeypatch.setattr(windows_drag,'ready',lambda:False)
    if ending == 'source_changed': monkeypatch.setattr(windows_drag,'capture_source',lambda:None)
    with windows_drag.trace_request():
        result = run(body(started=0 if ending=='expired' else None))
    records = [r.message for r in caplog.records if r.message.startswith('native_drag {')]
    outcome = next(json.loads(line.removeprefix('native_drag ')) for line in records if 'start_response' in line)
    assert outcome['request_id'] > 0
    assert outcome['events'] == [{'reason':result.get('reason'),'dropped':result['dropped']}]




def test_prepare_and_export_originals_with_two_result_formats(env):
    media, _, remote, drag = env
    generation(env, paths=("one.png", "two.jpg"))
    assert run_prepared(body(prepare=True))["files"] == 2
    drag.assert_not_called()
    assert run_prepared() == {"dropped": True}
    paths, formats = drag.call_args.args[:2]
    assert paths == [str((media / name).resolve()) for name in ("one.png", "two.jpg")]
    assert formats[:2] == [("application/x-ch-genlist", "g"), ("application/x-ch-gen", "g")]
    assert [kind for kind, _ in formats] == ['application/x-ch-genlist', 'application/x-ch-gen',
        'application/x-mvhub-items', 'application/x-mvhub-drag-origin']
    assert dict(formats)['application/x-mvhub-drag-origin'] == 'fixturehub'
    assert len(dict(formats)) == len(formats)
    assert json.loads(dict(formats)['application/x-mvhub-items'])['items'] == [
        {'kind': 'generation', 'generation_id': 'g', 'file_path': '/media/' + name, 'type': 'image', 'name': name}
        for name in ('one.png', 'two.jpg')]
    remote.assert_not_called()
    assert "/api/assets/native-drag-generations" in _ASSET_NO_CHANGE_PATHS


@pytest.mark.parametrize('prepare', [False, True])
def test_cache_only_does_not_download_lock_capture_or_expire(env, monkeypatch, prepare):
    from unittest.mock import AsyncMock
    media, rows, remote, drag = env
    generation(env)
    rows['external'] = {'id': 'external', 'creator_uid': 'mine', 'assets': [
        {'type': 'video', 'file_path': 'https://example.invalid/video.mp4'}]}
    rows['sync'] = {'id': 'sync', 'creator_uid': 'mine', 'assets': [
        {'type': 'image', 'file_path': 'asset-sync:' + 'a' * 32}]}
    download = AsyncMock(); monkeypatch.setattr(media_cache, 'cache_url', download)
    monkeypatch.setattr(media_cache, 'cached_rel_for', lambda url, **_checks: None)
    cached = Mock(return_value=(None, None)); monkeypatch.setattr(asset_sync, 'remote_cached_file', cached)
    capture = Mock(); monkeypatch.setattr(windows_drag, 'capture_source', capture)
    assets._native_drag_lock.acquire()
    try:
        result = run(assets.NativeGenerationDragIn(generation_ids=['g', 'external', 'sync', 'private'],
            grabbed_id='g', cache_only=True, prepare=prepare, started_at_ms=0))
        assert assets._native_drag_lock.locked()
    finally:
        assets._native_drag_lock.release()
    assert result['ready'] and result['files'] == 1
    assert result['generation_ids'] == ['g', 'external', 'sync']
    assert [item['generation_id'] for item in result['items']] == ['g', 'external', 'sync']
    download.assert_not_called(); capture.assert_not_called(); drag.assert_not_called()
    assert cached.call_args.kwargs['prepare'] is False


@pytest.mark.parametrize('grabbed,representative', [('second','second'), ('private','empty')])
def test_library_ids_keep_authorized_selection_without_files_or_with_duplicate_files(env, grabbed, representative):
    generation(env, gid='first'); generation(env, gid='second')
    generation(env, gid='empty', paths=())
    generation(env, gid='deleted')['deleted'] = True
    value = assets.NativeGenerationDragIn(generation_ids=['empty','first','second','private','deleted'],
        grabbed_id=grabbed, started_at_ms=int(time.time()*1000))
    assert run_prepared(value) == {'dropped': True}
    paths, formats = env[3].call_args.args[:2]
    assert len(paths) == 1
    assert formats[:2] == [('application/x-ch-genlist','empty,first,second'), ('application/x-ch-gen',representative)]


@pytest.mark.parametrize("args,status", [({"client": "192.0.2.3"}, 403),
    ({"origin": "https://evil.invalid"}, 403), ({"expected": ""}, 409),
    ({"expected": "acct:other@invalid"}, 409)])
def test_browser_and_account_guards(env, args, status):
    with pytest.raises(HTTPException) as error:
        run(req=request(**args))
    assert error.value.status_code == status
    env[3].assert_not_called()


def test_shared_server_refused_even_from_loopback(env, monkeypatch):
    monkeypatch.setattr(shared_connection, "is_shared_team_server", lambda: True)
    with pytest.raises(HTTPException) as error:
        run()
    assert error.value.status_code == 403


def test_schema_refuses_paths_and_more_than_100_ids():
    with pytest.raises(ValidationError):
        assets.NativeGenerationDragIn(generation_ids=["g"], started_at_ms=0, paths=["private"])
    with pytest.raises(ValidationError):
        body([str(i) for i in range(101)])
    with pytest.raises(ValidationError):
        body([])


@pytest.mark.parametrize("owner,shared,allowed", [
    (None, False, True), ("", False, True), (None, True, False),
    ("", True, False), ("other", False, False),
])
def test_drag_without_owners_only_accepts_unattributed_private_rows(env, monkeypatch, owner, shared, allowed):
    from app import deps
    monkeypatch.setattr(deps, "account_author_uids", lambda account: set())
    monkeypatch.setattr(active_account, "active_uid", lambda: None)
    monkeypatch.setattr(repo, "get_my_uid", lambda: None)
    generation(env, owner=owner)["shared"] = shared
    assert run(body(prepare=True))["ready"] is allowed
    assert run()["dropped"] is allowed
    assert env[2].call_count == (0 if allowed else 2)
    assert env[3].called is allowed


def test_shared_permission_is_rechecked_with_auth_disabled(env):
    media, _, remote, drag = env
    gen = generation(env, owner="someone-else")
    gen["assets"][0]["source_url"] = "https://cdn.invalid/one.png"
    remote.return_value = {"items": {"g": gen}}
    remote.side_effect = None
    # A remote /media path must never accidentally match a local file of that name.
    assert run(body(prepare=True))["ready"] is False
    remote.assert_called_once_with("POST", "/api/generations/batch", body={"gen_ids": ["g"], "authority": "team"})
    remote.side_effect = HTTPException(403, "permission revoked")
    assert run()["reason"] == "unavailable"
    assert remote.call_count == 2
    drag.assert_not_called()


def test_server_only_generation_and_external_source_cache(env, monkeypatch):
    media, _, remote, drag = env
    (media / "cache.png").write_bytes(b"cached")
    remote.side_effect = None
    remote.return_value = {"items": {"remote": {"id": "remote", "creator_uid": "other", "shared": True,
        "assets": [{"type": "image", "file_path": "/media/server.png", "source_url": "https://cdn.invalid/image"}]}}}
    downloads = []
    async def cache(url, **kwargs):
        downloads.append(url)
        return "/media/cache.png"
    monkeypatch.setattr(media_cache, "cache_url", cache)
    monkeypatch.setattr(media_cache, "cached_rel_for", lambda url, **_checks: "/media/cache.png")
    assert run_prepared(body(["remote"], prepare=True))["ready"]
    assert run_prepared(body(["remote"]))["dropped"]
    assert downloads == ["https://cdn.invalid/image"]
    assert drag.call_args.args[1][0][1] == "remote"
    assert remote.call_count == 3  # explicit prepare + cache-only location publication + fresh start authority


@pytest.mark.parametrize("path", ["/media/../secret.png", "C:/private.png", "/media/x.part", "/media/x.txt"])
def test_unusable_outputs_are_excluded(env, path):
    media, rows, _, drag = env
    (media.parent / "secret.png").write_bytes(b"secret")
    (media / "zero.png").touch()
    rows["g"] = {"id": "g", "creator_uid": "mine", "assets": [{"type": "image", "file_path": path}]}
    assert run()["reason"] == "unavailable"
    drag.assert_not_called()


def test_deduplicates_paths_and_only_exports_ids_with_files(env):
    generation(env, paths=("one.png", "one.png"))
    generation(env, gid="empty", paths=())
    assert run_prepared(body(["empty", "g", "g"]))["dropped"]
    assert len(env[3].call_args.args[0]) == 1
    assert env[3].call_args.args[1][0][1] == "g"


@pytest.mark.parametrize('prepare',[False,True])
def test_total_output_limit_refuses_whole_drag(env,prepare):
    generation(env, paths=tuple(f"{i}.png" for i in range(101)))
    with pytest.raises(HTTPException) as error:
        run_prepared(body(prepare=prepare))
    assert error.value.status_code == 422
    env[3].assert_not_called()


def test_prepare_over_limit_stops_new_downloads_and_drains_started_workers(env, monkeypatch):
    gen = generation(env, paths=tuple(f'{i}.png' for i in range(150)))
    gen['assets'] = [{'type': 'image', 'file_path': f'asset-sync:{i:032x}'} for i in range(150)]
    release, reached = threading.Event(), threading.Event()
    started, finished = [], []
    def cached(location, *args, **kwargs):
        index = int(location, 16)
        assert kwargs['prepare'] is True
        started.append(index)
        try:
            if index < 7:
                assert release.wait(5)
            if index == 107:
                reached.set()  # Seven held workers plus 101 completed unique paths.
            return env[0] / f'{index}.png', None
        finally:
            finished.append(index)
    monkeypatch.setattr(asset_sync, 'remote_cached_file', cached)
    async def check():
        task = asyncio.create_task(assets.native_drag_generations(body(prepare=True), request()))
        try:
            assert await asyncio.to_thread(reached.wait, 3)
            assert not task.done()  # Cancellation must still drain the seven held threads.
        finally:
            release.set()
            with pytest.raises(HTTPException) as caught:
                await task
        assert caught.value.status_code == 422
        assert caught.value.detail == '한 번에 100개까지 끌어낼 수 있습니다'
        assert 101 <= len(started) <= 108
        assert sorted(started) == sorted(finished)
        assert not [job for job in asyncio.all_tasks() if job is not asyncio.current_task() and not job.done()]
    asyncio.run(check())
    env[3].assert_not_called()


def test_completed_path_limit_ignores_missing_and_casefold_duplicates(env, monkeypatch):
    gen = generation(env, paths=('one.png',))
    gen['assets'] = [{'type': 'image', 'file_path': f'asset-sync:{i:032x}'} for i in range(150)]
    monkeypatch.setattr(asset_sync, 'remote_cached_file', lambda location, *a, **kw:
        (None if int(location, 16) % 3 == 0 else env[0] / 'one.png', None))
    keys = iter(['C:/fixture/One.png', 'c:/FIXTURE/one.PNG'] * 50)
    monkeypatch.setattr(assets, 'path_comparison_key', lambda path: next(keys))
    result = run(body(prepare=True))
    assert result['files'] == 1 and result['generation_ids'] == ['g']


def test_asset_sync_start_rechecks_authority_without_opening_cache(env, monkeypatch):
    media, rows, _, drag = env
    cache = media.parent / "verified.png"
    cache.write_bytes(b"verified")
    rows["g"] = {"id": "g", "creator_uid": "mine", "assets": [{"type": "image", "file_path": "asset-sync:" + "a" * 32}]}
    calls = []
    def cached(location, req, *, proxy, owner_for, prepare, check_operation, wait_for_cache=True, metadata_only=False):
        assert proxy is _proxy
        check_operation()
        assert prepare or metadata_only
        calls.append((location, prepare))
        return cache, "original.png"
    monkeypatch.setattr(asset_sync, "remote_cached_file", cached)
    assert run(body(prepare=True))["ready"]
    assert run()["dropped"]
    assert calls == [("a" * 32, True), ("a" * 32, False)]
    assert drag.call_args.args[0] == []  # No same-gesture published location; D still carries the file.
    assert marker(env)['items'][0]['name'] == 'original.png'


def test_prepare_does_not_take_drag_lock_but_execute_shares_it(env):
    generation(env)
    assets._native_drag_lock.acquire()
    try:
        assert run(body(prepare=True))["ready"]
        with pytest.raises(HTTPException) as error:
            run()
        assert error.value.status_code == 409
    finally:
        assets._native_drag_lock.release()
    assert run(body(started=0)) == {"dropped": False, "reason": "expired"}
    env[3].assert_not_called()


@pytest.mark.parametrize("change", ["account", "server", "database"])
@pytest.mark.parametrize('prepare',[False,True])
def test_context_switch_during_preparation_stops_export(env, monkeypatch, change, prepare):
    gen = generation(env)
    def changed(gid):
        if change == "account":
            active_account.bump_account_epoch()
        elif change == "server":
            monkeypatch.setattr(shared_connection, "base_url", lambda: "http://changed.invalid")
        else:
            monkeypatch.setattr(db, "require_share_operation_epoch", lambda **kw: (_ for _ in ()).throw(db.DatabaseEpochChanged()))
        return {"g": gen}
    monkeypatch.setattr(repo, "get_generations_batch" if prepare else "get_drag_generations_batch", changed)
    with pytest.raises(HTTPException) as error:
        run(body(prepare=prepare))
    assert error.value.status_code == 409
    env[3].assert_not_called()


@pytest.mark.parametrize("ending", ["cancel", "disconnect", "account"])
def test_worker_finishes_before_lock_released(env, ending):
    generation(env)
    entered, finish, seen, disconnected = [threading.Event() for _ in range(4)]
    def worker(paths, payload, started, cancelled, source, *, before_drop=None):
        entered.set()
        if cancelled.wait(3): seen.set()
        assert finish.wait(3)
        return False
    env[3].side_effect = worker
    async def check():
        task = asyncio.create_task(assets.native_drag_generations(body(), request(disconnected=disconnected)))
        try:
            assert await asyncio.to_thread(entered.wait, 3)
            if ending == "cancel": task.cancel()
            elif ending == "disconnect": disconnected.set()
            else: active_account.bump_account_epoch()
            assert await asyncio.to_thread(seen.wait, 3)
            assert assets._native_drag_lock.locked()
        finally:
            finish.set()
            with pytest.raises(asyncio.CancelledError if ending == "cancel" else HTTPException):
                await task
        assert not assets._native_drag_lock.locked()
    asyncio.run(check())


def test_drag_worker_timeout_returns_expired_and_releases_lock(env):
    generation(env)
    env[3].side_effect = TimeoutError("Drag gesture expired")
    try:
        assert run() == {"dropped": False, "reason": "expired"}
    finally:
        assert not assets._native_drag_lock.locked()
    env[3].assert_called_once()


def test_errors_do_not_expose_paths(env):
    generation(env)
    env[3].side_effect = OSError("C:/private/secret.png")
    with pytest.raises(HTTPException) as error:
        run()
    assert error.value.status_code == 503 and "private" not in error.value.detail
    assert not assets._native_drag_lock.locked()


@pytest.mark.parametrize('prepare', [False, True])
def test_shared_batch_lookup_is_bounded_and_ordered(env, monkeypatch, prepare):
    media, _, remote, drag = env
    ids = [f'g{i}' for i in range(50)]
    remote.side_effect = None
    remote.return_value = {'items': {gid: {'id': gid, 'shared': True, 'assets': [
        {'type': 'image', 'file_path': f'asset-sync:{i:032x}'}]} for i, gid in enumerate(ids)}}
    local = Mock(return_value={})
    monkeypatch.setattr(repo, 'get_generations_batch' if prepare else 'get_drag_generations_batch', local)
    calls, active, maximum = [], 0, 0
    lock = threading.Lock()
    for i in range(50):
        (media / f'{i}.png').write_bytes(b'cached')
    def cached(location, *args, **kwargs):
        nonlocal active, maximum
        with lock:
            calls.append(location); active += 1; maximum = max(maximum, active)
        try:
            time.sleep(.02)  # Synthetic location latency specified by the contract.
            return media / f'{int(location, 16)}.png', None
        finally:
            with lock: active -= 1
    monkeypatch.setattr(asset_sync, 'remote_cached_file', cached)
    started = time.monotonic()
    result = run(body(ids, prepare=prepare))
    assert time.monotonic() - started < (1 if prepare else 1.5)
    local.assert_called_once_with(ids)
    remote.assert_called_once_with('POST', '/api/generations/batch', body={'gen_ids': ids, 'authority': 'team'})
    assert len(calls) == 50 and active == 0
    assert 1 < maximum <= 8 if prepare else maximum == 1
    if prepare:
        assert result['generation_ids'] == ids and result['files'] == 50
    else:
        assert drag.call_args.args[0] == []
        assert drag.call_args.args[1][0][1] == ','.join(ids)


def test_duplicate_locations_are_resolved_once_per_request(env, monkeypatch):
    gen = generation(env)
    gen['assets'] = [{'type': 'image', 'file_path': 'asset-sync:' + 'a' * 32,
                      'source_url': f'https://cdn.invalid/{i}.png'} for i in range(3)]
    cached = Mock(return_value=(env[0] / 'one.png', None))
    monkeypatch.setattr(asset_sync, 'remote_cached_file', cached)
    assert run(body(prepare=True))['files'] == 1
    assert run()['dropped']
    assert cached.call_count == 2  # Prepare never lends its authorization to the later drag.


@pytest.mark.parametrize('patch', [{'id': 'other'}, {'shared': False}, {'deleted': True}, {'deleted_at': 'now'}])
@pytest.mark.parametrize('prepare',[False,True])
def test_shared_batch_rejects_mismatched_or_revoked_rows(env, patch,prepare):
    row = generation(env, owner='other')
    env[2].side_effect = None
    env[2].return_value = {'items': {'g': {**row, **patch}}}
    result=run(body(prepare=prepare))
    if prepare: assert result['generation_ids'] == []
    else:
        assert result['reason']=='unavailable'
        env[3].assert_not_called()


def test_context_watch_limits_setting_reads(env, monkeypatch):
    reads = []
    monkeypatch.setattr(shared_connection, 'base_url', lambda: reads.append('url') or 'http://shared.invalid')
    monkeypatch.setattr(shared_connection, 'token', lambda: reads.append('token') or 'fixture')
    async def check():
        async with assets._generation_request(request()):
            reads.clear()  # Capture/boundary checks are outside the watcher budget.
            await asyncio.sleep(1.01)
            assert len(reads) <= 8
    asyncio.run(check())


def test_slow_connection_read_does_not_delay_account_cancel(env, monkeypatch):
    entered, release = threading.Event(), threading.Event()
    async def check():
        async with assets._generation_request(request()) as (cancelled, _):
            def slow():
                entered.set()
                assert release.wait(3)
                return 'http://shared.invalid'
            monkeypatch.setattr(shared_connection, 'base_url', slow)
            try:
                assert await asyncio.to_thread(entered.wait, 1)
                active_account.bump_account_epoch()
                assert await asyncio.to_thread(cancelled.wait, .3)
            finally:
                release.set()
    asyncio.run(check())


@pytest.mark.parametrize('setting', ['base_url', 'token'])
def test_connection_change_before_drop_returns_409(env, monkeypatch, setting):
    generation(env)
    acknowledgements = []
    def worker(*args, before_drop):
        monkeypatch.setattr(shared_connection, setting, lambda: 'changed')
        before_drop()
        acknowledgements.append(True)
    env[3].side_effect = worker
    with pytest.raises(HTTPException) as caught:
        run()
    assert caught.value.status_code == 409 and not acknowledgements
    assert not assets._native_drag_lock.locked()


def test_failed_parallel_resolution_drains_started_workers(env, monkeypatch):
    gen = generation(env)
    gen['assets'] = [{'type': 'image', 'file_path': 'asset-sync:' + value * 32} for value in ('a', 'b')]
    entered, failed, release, finished = [threading.Event() for _ in range(4)]
    def cached(location, *args, **kwargs):
        if location.startswith('a'):
            entered.set()
            assert release.wait(3)
            finished.set()
            return None, None
        assert entered.wait(1)
        active_account.bump_account_epoch()
        failed.set()
        kwargs['check_operation']()
    monkeypatch.setattr(asset_sync, 'remote_cached_file', cached)
    async def check():
        task = asyncio.create_task(assets.native_drag_generations(body(prepare=True), request()))
        try:
            assert await asyncio.to_thread(failed.wait, 1)
            assert not task.done()
        finally:
            release.set()
            with pytest.raises(HTTPException): await task
        assert finished.is_set()
    asyncio.run(check())


# --- 고른 파일·레퍼런스 어셋/주소 (MVBoard_Hub끌어오기_늘되게_2026-12-11) ---

def test_inputs_need_one_and_only_http_urls():
    with pytest.raises(ValidationError):
        assets.NativeGenerationDragIn(started_at_ms=0)
    with pytest.raises(ValidationError):
        assets.NativeGenerationDragIn(urls=['file:///C:/secret.png'], started_at_ms=0)
    with pytest.raises(ValidationError):  # 누른 채 기다리기는 D안으로 빠졌다(12-12)
        assets.NativeGenerationDragIn(generation_ids=['g'], started_at_ms=0, wait_while_held=True)


def test_generation_assets_send_only_the_picked_file(env):
    media, rows, _, drag = env
    gen = generation(env, paths=('one.png', 'two.png'))
    gen['assets'][1]['source_url'] = 'https://cdn.invalid/two.png'
    pick = lambda path: assets.NativeDragPickIn(generation_id='g', file_path=path)
    assert run_prepared(assets.NativeGenerationDragIn(generation_assets=[pick('/media/two.png')],
                                             started_at_ms=int(time.time() * 1000))) == {'dropped': True}
    assert drag.call_args.args[0] == [str((media / 'two.png').resolve())]
    assert drag.call_args.args[1][:2] == [('application/x-ch-genlist', 'g'), ('application/x-ch-gen', 'g')]
    # 레퍼런스는 원본 주소로 담겨 있을 수 있다
    plan = run_prepared(assets.NativeGenerationDragIn(generation_assets=[pick('https://cdn.invalid/two.png')], prepare=True, started_at_ms=0))
    assert plan['files'] == 1
    # 그 결과에 없는 파일·권한 없는 결과는 싣지 않는다
    assert run_prepared(assets.NativeGenerationDragIn(generation_assets=[pick('/media/other.png')], prepare=True, started_at_ms=0))['files'] == 0
    generation(env, gid='theirs', paths=('three.png',), owner='other')
    other = assets.NativeDragPickIn(generation_id='theirs', file_path='/media/three.png')
    assert run_prepared(assets.NativeGenerationDragIn(generation_assets=[other], prepare=True, started_at_ms=0))['files'] == 0


def canvas_native_format_fixture():
    # Shared fixed fixture: both prompt/canvas receiver tests use this exact MIME list.
    import re
    source = (Path(__file__).resolve().parents[2] / 'frontend/tests/mvhubPromptDrop.test.tsx').read_text(encoding='utf-8')
    value = re.search(r'const CANVAS_NATIVE_FORMAT_TYPES = (\[.*?\]) as const;', source, re.S)
    assert value is not None
    return json.loads(value[1])


@pytest.mark.parametrize('count', [1, 4])
@pytest.mark.parametrize('canvas', [False, True])
@pytest.mark.parametrize('prepared', [False, True])
def test_canvas_marker_preserves_legacy_formats_d_origin_and_files(env, count, canvas, prepared):
    ids = [f'g{i}' for i in range(count)]
    picks = []
    for gid in ids:
        generation(env, gid=gid, paths=(gid + '.png',))
        picks.append({'generation_id': gid, 'file_path': '/media/' + gid + '.png'})
    value = assets.NativeGenerationDragIn(
        generation_assets=picks if canvas else [], generation_ids=[] if canvas else ids,
        ordered_items=[{'kind': 'generation', **pick} for pick in picks] if canvas else [],
        started_at_ms=int(time.time() * 1000))
    assert (run_prepared(value) if prepared else run(value))['dropped']
    paths, payload = env[3].call_args.args[:2]
    expected = canvas_native_format_fixture()
    if not canvas:
        expected = [kind for kind in expected if kind != 'application/x-mvhub-canvas-drag']
    assert [kind for kind, _ in payload] == expected
    assert payload[:2] == [('application/x-ch-genlist', ','.join(ids)), ('application/x-ch-gen', ids[0])]
    assert dict(payload)['application/x-mvhub-drag-origin'] == 'fixturehub'
    if canvas:
        assert dict(payload)['application/x-mvhub-canvas-drag'] == '1'
    assert [item['generation_id'] for item in marker(env)['items']] == ids
    assert paths == ([str((env[0] / (gid + '.png')).resolve()) for gid in ids] if prepared else [])


@pytest.fixture
def project(tmp_path, monkeypatch):
    folder = tmp_path / 'project'
    folder.mkdir()
    (folder / 'ref.png').write_bytes(b'reference')
    (folder / 'note.txt').write_bytes(b'text')
    monkeypatch.setattr(assets, '_safe_project_dir', lambda name, req: folder if name == 'P' else None)
    return folder


def asset(path, project='P'):
    return assets.NativeDragAssetIn(project=project, path=path)


def test_reference_assets_carry_asset_marker_and_refuse_outside_or_non_media(env, project):
    drag = env[3]
    value = assets.NativeGenerationDragIn(assets=[asset('ref.png'), asset('../escape.png'), asset('note.txt'),
                                                  asset('ref.png', 'Other'), asset('ref.png')],
                                          started_at_ms=int(time.time() * 1000))
    assert run_prepared(value) == {'dropped': True}
    paths, payload = drag.call_args.args[:2]
    assert paths == [str((project / 'ref.png').resolve())]
    (mime, text), marker, origin = payload
    assert mime == 'application/x-ch-asset'
    assert json.loads(text) == [{'project': 'P', 'path': 'ref.png', 'name': 'ref.png', 'type': 'image'}]


def test_mixed_reference_kinds_carry_files_and_d_marker(env, project, monkeypatch):
    media, rows, _, drag = env
    generation(env)
    (media / 'web.png').write_bytes(b'web')
    monkeypatch.setattr(media_cache, 'cached_rel_for', lambda url, **_checks: '/media/web.png')
    for extra in ({'generation_ids': ['g']}, {'urls': ['https://cdn.invalid/web.png']}):
        drag.reset_mock()
        value = assets.NativeGenerationDragIn(assets=[asset('ref.png')], started_at_ms=int(time.time() * 1000), **extra)
        assert run_prepared(value) == {'dropped': True}
        assert len(drag.call_args.args[0]) == 2
        assert [pair[0] for pair in drag.call_args.args[1]] == ['application/x-mvhub-items', 'application/x-mvhub-drag-origin']
    drag.reset_mock()
    assert run_prepared(assets.NativeGenerationDragIn(urls=['https://cdn.invalid/web.png'], started_at_ms=int(time.time() * 1000))) == {'dropped': True}
    assert drag.call_args.args[0] == [str((media / 'web.png').resolve())]
    assert [pair[0] for pair in drag.call_args.args[1]] == ['application/x-mvhub-items', 'application/x-mvhub-drag-origin']


def test_all_kinds_together_stop_at_one_hundred_files(env, project):
    for i in range(100):
        (project / f'{i}.png').write_bytes(b'x')
    generation(env)  # 결과 1개 + 어셋 100개 = 101개
    with pytest.raises(HTTPException) as error:
        run_prepared(assets.NativeGenerationDragIn(assets=[asset(f'{i}.png') for i in range(100)],
                                          generation_ids=['g'], started_at_ms=int(time.time() * 1000)))
    assert error.value.status_code == 422
    env[3].assert_not_called()


def marker(env):
    return json.loads(dict(env[3].call_args.args[1])['application/x-mvhub-items'])


def test_not_ready_fails_before_reading_generations_or_downloading(env, monkeypatch):
    monkeypatch.setattr(windows_drag, 'ready', lambda: False)
    lookup = Mock(side_effect=AssertionError('late preparation'))
    monkeypatch.setattr(repo, 'get_drag_generations_batch', lookup)
    assert run()['reason'] == 'not_ready'
    lookup.assert_not_called()
    env[2].assert_not_called()
    env[3].assert_not_called()


def test_marker_only_generation_never_downloads_and_keeps_selected_file(env, monkeypatch):
    from unittest.mock import AsyncMock
    media, rows, _, drag = env
    rows['g'] = {'id': 'g', 'creator_uid': 'mine', 'assets': [
        {'type': 'video', 'file_path': '/media/missing.mp4'},
        {'type': 'image', 'file_path': '/media/other.png'}]}
    download = AsyncMock(side_effect=AssertionError('download on drag'))
    monkeypatch.setattr(media_cache, 'cache_url', download)
    result = run(assets.NativeGenerationDragIn(generation_assets=[
        assets.NativeDragPickIn(generation_id='g', file_path='/media/missing.mp4')],
        started_at_ms=int(time.time() * 1000)))
    assert result['dropped'] and result['missing'] == 1
    assert '폴더용 파일은 0/1개 준비됐어요' in result['message']
    assert drag.call_args.args[0] == []
    assert marker(env)['items'] == [{'kind': 'generation', 'generation_id': 'g',
        'file_path': '/media/missing.mp4', 'type': 'video', 'name': 'missing.mp4'}]
    download.assert_not_called()


def test_mixed_marker_and_files_follow_original_selection_order(env, project, monkeypatch):
    generation(env, paths=('one.png', 'two.png'))
    (env[0] / 'web.png').write_bytes(b'web')
    monkeypatch.setattr(media_cache, 'cached_rel_for', lambda url, **_checks: '/media/web.png')
    order = [{'kind': 'url', 'url': 'https://cdn.invalid/web.png'},
             {'kind': 'asset', 'project': 'P', 'path': 'ref.png'},
             {'kind': 'generation', 'generation_id': 'g', 'file_path': '/media/two.png'}]
    value = assets.NativeGenerationDragIn(assets=[asset('ref.png')], urls=['https://cdn.invalid/web.png'],
        generation_assets=[assets.NativeDragPickIn(generation_id='g', file_path='/media/two.png')],
        ordered_items=order, started_at_ms=int(time.time() * 1000))
    assert run_prepared(value) == {'dropped': True}
    assert [it['kind'] for it in marker(env)['items']] == ['url', 'asset', 'generation']
    assert [Path(path).name for path in env[3].call_args.args[0]] == ['web.png', 'ref.png', 'two.png']
    assert [pair[0] for pair in env[3].call_args.args[1]] == canvas_native_format_fixture()[2:]
    assert dict(env[3].call_args.args[1])['application/x-mvhub-canvas-drag'] == '1'
    assert all('_file' not in item for item in marker(env)['items'])


def test_source_url_pick_is_preserved_in_generation_marker(env):
    gen = generation(env, paths=('one.png',))
    gen['assets'][0]['source_url'] = 'https://cdn.invalid/picked.png'
    run(assets.NativeGenerationDragIn(generation_assets=[assets.NativeDragPickIn(
        generation_id='g', file_path='https://cdn.invalid/picked.png')], started_at_ms=int(time.time() * 1000)))
    assert marker(env)['items'][0]['file_path'] == 'https://cdn.invalid/picked.png'


def test_duplicate_cached_file_is_not_reported_missing(env):
    generation(env, gid='g')
    generation(env, gid='second')
    assert run_prepared(body(['g', 'second'])) == {'dropped': True}
    assert len(env[3].call_args.args[0]) == 1 and len(marker(env)['items']) == 2


def test_no_hub_identity_omits_d_but_keeps_existing_formats_and_notice(env, monkeypatch):
    generation(env)
    monkeypatch.setattr(mvboard_connection, 'identity', lambda account=None: {'hub_id': '', 'account_id': ''})
    result = run_prepared()
    assert result['dropped'] and '식별자' in result['message']
    assert [pair[0] for pair in env[3].call_args.args[1]] == ['application/x-ch-genlist', 'application/x-ch-gen']


@pytest.mark.parametrize('cause',['identity','unready'])
def test_no_d_marker_reports_file_count_without_promising_app_import(env,monkeypatch,cause):
    generation(env)
    if cause=='identity':
        monkeypatch.setattr(mvboard_connection,'identity',lambda account=None:{'hub_id':'','account_id':''})
    else:
        monkeypatch.setattr(assets,'_drag_marker',lambda *_args:(None,'앱 사이 표시가 준비되지 않았어요.'))
    result=run()
    assert result['reason']=='unavailable' and (result['files'],result['total'])==(0,1)
    assert result['message'].startswith('폴더용 파일은 0/1개 준비됐어요.')
    assert '원본을 가져옵니다' not in result['message']
    env[3].assert_not_called()


@pytest.mark.parametrize('items', [
    [{'kind': 'asset', 'project': 'P', 'path': 'a.png', 'type': 'image', 'name': 'a.png'}] * 101,
    [{'kind': 'asset', 'project': 'P', 'path': '가' * 3000 + '.png', 'type': 'image', 'name': 'a.png'}] * 100,
])
def test_marker_limits_omit_d_with_notice(env, items):
    pair, message = assets._drag_marker(items, request())
    assert pair is None and '표시' in message
    assert assets._drag_marker_formats(pair) == []


def test_missing_local_reference_can_travel_as_marker(env, project):
    value = assets.NativeGenerationDragIn(assets=[asset('missing.png')], started_at_ms=int(time.time() * 1000))
    result = run(value)
    assert result['dropped'] and result['missing'] == 1
    assert env[3].call_args.args[0] == []
    assert marker(env)['items'][0]['path'] == 'missing.png'


def test_zero_byte_output_is_marker_only_and_reports_unavailable_file(env):
    media, rows, _, drag = env
    (media / 'zero.png').write_bytes(b'')
    rows['g'] = {'id':'g', 'creator_uid':'mine', 'assets':[{'type':'image','file_path':'/media/zero.png'}]}
    result = run()
    assert result['dropped'] and result['missing'] == 1 and drag.call_args.args[0] == []
    assert marker(env)['items'][0]['file_path'] == '/media/zero.png'


def test_ready_helper_dying_before_dispatch_gets_short_retry_notice(env):
    generation(env)
    env[3].side_effect = windows_drag.NotReadyError('not ready')
    assert run()['reason'] == 'not_ready'


@pytest.mark.parametrize('hint', [{'kind':'x'*4097}, {'k'*33:'value'}, {str(i):'value' for i in range(6)}])
def test_order_hint_cannot_bypass_input_size_limits(hint):
    with pytest.raises(ValidationError):
        assets.NativeGenerationDragIn(generation_ids=['g'], ordered_items=[hint], started_at_ms=0)


@pytest.fixture
def stored_url(env, tmp_path, monkeypatch):
    path = db.init_db(tmp_path / 'url-types.db')
    url = 'https://cdn.invalid/media-without-extension'
    monkeypatch.setattr('app.repo.generations_query.get_connection', lambda: db.get_connection(path))
    monkeypatch.setattr(media_cache, 'cached_rel_for', lambda value, **_checks: None)
    def store(source='reference', owner='mine', deleted=False):
        with db.get_connection(path) as conn:
            conn.execute("INSERT INTO worker(id,name) VALUES('typed-worker','fixture')")
            conn.execute("INSERT INTO generation(id,worker_id,prompt,creator_uid,deleted_at) VALUES('typed','typed-worker','',?,?)",
                         (owner, 'deleted' if deleted else None))
            if source == 'reference':
                conn.execute("INSERT INTO reference(id,type,file_path,source_url) VALUES('typed-ref','video','/media/local.mp4',?)", (url,))
                conn.execute("INSERT INTO gen_reference(generation_id,reference_id,role) VALUES('typed','typed-ref','')")
            else:
                conn.execute("INSERT INTO asset(id,generation_id,type,file_path) VALUES('typed-asset','typed','video',?)", (url,))
        return url
    return store


def test_extensionless_url_uses_owned_stored_media_type_without_network(env, stored_url):
    url = stored_url('asset')
    result = run(assets.NativeGenerationDragIn(urls=[url], started_at_ms=int(time.time() * 1000)))
    assert result['dropped'] and result['missing'] == 1
    assert marker(env)['items'][0]['type'] == 'video'
    env[2].assert_not_called()


@pytest.mark.parametrize('owner,deleted', [('other', False), ('mine', True)])
def test_url_type_does_not_use_foreign_deleted_or_client_claimed_type(env, stored_url, owner, deleted):
    url = stored_url('asset', owner=owner, deleted=deleted)
    result = run(assets.NativeGenerationDragIn(urls=[url], ordered_items=[{'kind': 'url', 'url': url, 'type': 'video'}],
                                              started_at_ms=int(time.time() * 1000)))
    assert result['dropped']
    assert marker(env)['items'][0]['type'] == 'image'  # 미확인 URL의 기존 폴백.
    env[2].assert_not_called()


def test_unknown_url_type_and_asset_sync_name_keep_existing_fallback(env, monkeypatch):
    monkeypatch.setattr(media_cache, 'cached_rel_for', lambda url, **_checks: None)
    run(assets.NativeGenerationDragIn(urls=['https://cdn.invalid/unknown'], started_at_ms=int(time.time() * 1000)))
    assert marker(env)['items'][0] == {'kind': 'url', 'url': 'https://cdn.invalid/unknown', 'type': 'image', 'name': 'unknown'}
    row = generation(env)
    row['assets'][0]['file_path'] = 'asset-sync:' + 'a' * 32
    monkeypatch.setattr(asset_sync, 'remote_cached_file', lambda *args, **kwargs: (None, None))
    run()
    assert marker(env)['items'][0]['name'] == 'a' * 32


def test_extensionless_url_reuses_existing_cache_media_type(env, monkeypatch):
    (env[0] / 'cached.mp4').write_bytes(b'video')
    monkeypatch.setattr(media_cache, 'cached_rel_for', lambda url, **_checks: '/media/cached.mp4')
    run_prepared(assets.NativeGenerationDragIn(urls=['https://cdn.invalid/uncatalogued'], started_at_ms=int(time.time() * 1000)))
    assert marker(env)['items'][0]['type'] == 'video'
    env[2].assert_not_called()


def test_extensionless_url_reuses_already_authorized_selected_reference_type(env, monkeypatch):
    url = 'https://cdn.invalid/selected-video-without-extension'
    row = generation(env)
    row['references'] = [{'file_path': '/media/ref.mp4', 'source_url': url, 'type': 'video'}]
    monkeypatch.setattr(media_cache, 'cached_rel_for', lambda value, **_checks: None)
    run(assets.NativeGenerationDragIn(generation_ids=['g'], urls=[url], started_at_ms=int(time.time() * 1000)))
    assert next(it for it in marker(env)['items'] if it['kind'] == 'url')['type'] == 'video'
    env[2].assert_not_called()


def test_unselected_stored_reference_does_not_require_a_full_scan(env, stored_url):
    url = stored_url('reference')
    assert repo.get_owned_asset_url_types([url], {'mine'}) == {}
    run(assets.NativeGenerationDragIn(urls=[url], started_at_ms=int(time.time() * 1000)))
    assert marker(env)['items'][0]['type'] == 'image'


def test_hundred_url_metadata_uses_one_indexed_asset_query(env, stored_url, monkeypatch):
    from contextlib import contextmanager
    from app.repo import generations_query
    url = stored_url('asset')
    original = generations_query.get_connection
    statements, plan = [], []
    @contextmanager
    def traced():
        with original() as conn:
            conn.set_trace_callback(statements.append)
            try:
                yield conn
            finally:
                conn.set_trace_callback(None)
                for statement in statements:
                    if statement.startswith('SELECT a.type'):
                        plan.extend(row[3] for row in conn.execute('EXPLAIN QUERY PLAN ' + statement))
    monkeypatch.setattr(generations_query, 'get_connection', traced)
    urls = [url, *(f'https://cdn.invalid/{i}' for i in range(99))]
    assert repo.get_owned_asset_url_types(urls, {'mine'}) == {url: 'video'}
    assert len([s for s in statements if s.startswith('SELECT a.type')]) == 1
    assert any('idx_asset_file_path' in step for step in plan)
    assert any('idx_asset_source_url' in step for step in plan)
    assert not any(step.startswith('SCAN') for step in plan)


def test_blank_owner_cannot_claim_unattributed_shared_asset_type(env, stored_url):
    url = stored_url('asset', owner='')
    from app.repo import generations_query
    with generations_query.get_connection() as conn:
        conn.execute("INSERT INTO share(id,generation_id,shared_by) VALUES('typed-share','typed','typed-worker')")
    assert repo.get_owned_asset_url_types([url], {'mine', ''}) == {}


def test_unprepared_asset_sync_marker_uses_already_authorized_original_name(env, monkeypatch):
    from app.services import asset_sync_cache
    row = generation(env)
    row['assets'][0]['file_path'] = 'asset-sync:' + 'a'*32
    env[2].side_effect = None
    env[2].return_value = {'name':'original image.png','sha256':'b'*64,'bytes':10,'location_id':'a'*32,'state':'ready',
        'asset_content_id':'sha256:'+'b'*64,'file_path':'asset-sync:'+'a'*32,'url':'/api/asset-sync/files/'+'a'*32,
        'owner_uid':'owner','project_id':'project','storage_id':'storage','root_revision':'revision'}
    def not_cached(info, **kwargs):
        pytest.fail('metadata-only start must not inspect the file cache')
    monkeypatch.setattr(asset_sync_cache, 'cached_file', not_cached)
    download = Mock(side_effect=AssertionError('download on drag'))
    monkeypatch.setattr(_proxy, 'stream_download', download)
    result = run()
    assert result['dropped'] and result['missing'] == 1
    assert marker(env)['items'][0]['name'] == 'original image.png'
    assert env[2].call_count == 1
    download.assert_not_called()


def test_start_and_planning_markers_reject_credential_control_and_malformed_urls(env,monkeypatch):
    valid='https://fixture.invalid/valid.png'
    urls=[valid,'https://user:password@fixture.invalid/private.png','https://fixture.invalid/a\nb.png','https://[broken']
    monkeypatch.setattr(media_cache,'cached_rel_for',lambda _, **_checks:None)
    planned=[]
    async def plan():
        async with assets._generation_request(request()) as (_,check):
            await assets._generation_drag_files(assets.NativeGenerationDragIn(urls=urls,cache_only=True,started_at_ms=0),
                request(),check,marker_items=planned)
    asyncio.run(plan())
    assert run(assets.NativeGenerationDragIn(urls=urls,started_at_ms=int(time.time()*1000)))['dropped']
    expected=[{k:v for k,v in item.items() if k!='_file'} for item in planned]
    assert marker(env)['items']==expected==[{'kind':'url','url':valid,'type':'image','name':'valid.png'}]


def test_invalid_generation_source_is_rejected_before_display_parsing(env,monkeypatch):
    row=generation(env)
    row['assets'][0]['file_path']='https://[broken'
    monkeypatch.setattr(media_cache,'cached_rel_for',lambda _, **_checks:None)
    assert run()['reason']=='unavailable'
    env[3].assert_not_called()


@pytest.mark.parametrize('prepare',[False,True])
def test_planning_strict_media_root_check_cannot_be_bypassed(env,prepare):
    row=generation(env)
    row['assets'][0]['file_path']='/media/../private.png'
    with pytest.raises(HTTPException) as caught:
        asyncio.run(assets._generation_drag_files(body(prepare=prepare),request(),lambda:None,strict=True))
    assert caught.value.status_code==403


@pytest.mark.parametrize('phase', ['resolve', 'stat'])
def test_planning_local_filesystem_does_not_stall_loop(env, monkeypatch, phase):
    generation(env)
    entered, release = threading.Event(), threading.Event()
    seen = []
    original_join, original_stat = assets.safe_join, Path.stat
    def block():
        seen.append(threading.get_ident())
        if not entered.is_set():
            entered.set()
            assert release.wait(3)
    def join(*args, **kwargs):
        if phase == 'resolve':
            block()
        return original_join(*args, **kwargs)
    def stat(path, *args, **kwargs):
        if phase == 'stat' and path == env[0] / 'one.png':
            block()
        return original_stat(path, *args, **kwargs)
    monkeypatch.setattr(assets, 'safe_join', join)
    monkeypatch.setattr(Path, 'stat', stat)
    async def scenario():
        loop_thread = threading.get_ident()
        task = asyncio.create_task(assets.native_drag_generations(body(prepare=True), request()))
        try:
            async with asyncio.timeout(2):
                while not entered.is_set():
                    await asyncio.sleep(.001)
            await asyncio.sleep(.01)
            assert not task.done() and seen[0] != loop_thread
        finally:
            release.set()
        assert (await task)['files'] == 1
        assert all(thread != loop_thread for thread in seen)
    asyncio.run(scenario())


@pytest.fixture
def stored_start_db(env, setting_trace_db, monkeypatch):
    identity, path = setting_trace_db
    monkeypatch.setattr(shared_connection, 'stored_connection', read_stored_connection)
    repo.set_setting(shared_connection.K_URL, 'http://shared.invalid/')
    repo.set_setting(shared_connection.K_TOKEN, 'fixture')
    return identity, path


@pytest.mark.parametrize('tracing', [False, True])
def test_start_reads_three_fresh_setting_contexts_then_separate_drop_approval(
        env, stored_start_db, monkeypatch, tracing):
    from contextlib import contextmanager
    identity, _ = stored_start_db
    generation(env)
    monkeypatch.setenv('MVHUB_DRAG_TRACE', '1' if tracing else '0')
    reads, statements, stages = [], [], []
    original = identity.get_connection
    class Query:
        def __init__(self, connection): self.connection = connection
        def execute(self, sql, parameters):
            statements.append((sql, parameters))
            return self.connection.execute(sql, parameters)
    @contextmanager
    def connection():
        with original() as conn:
            reads.append(threading.current_thread().name)
            yield Query(conn)
    monkeypatch.setattr(identity, 'get_connection', connection)
    monkeypatch.setattr(windows_drag, 'trace', lambda stage, *_events, **_fields: stages.append(stage))
    def drag(*_args, before_drop):
        assert len(reads) == len(statements) == 3  # capture + two guards, before helper work
        assert shared_connection.PINNED_CONNECTION.get() == ('http://shared.invalid', 'fixture')
        before_drop()
        assert len(reads) == len(statements) == 4  # approval is a separate full read
        return True
    env[3].side_effect = drag
    with windows_drag.trace_request():
        assert run()['dropped']
    assert all(name.startswith('native-drag') for name in reads)
    assert all('WHERE key IN (?,?)' in sql and parameters == (shared_connection.K_URL, shared_connection.K_TOKEN)
               for sql, parameters in statements)
    assert stages.count('setting_read') == (4 if tracing else 0)
    assert stages.count('setting_sql') == (4 if tracing else 0)


def test_hundred_prepare_pairs_halves_main_setting_contexts_and_keeps_watchers_separate(
        env, stored_start_db, monkeypatch):
    from contextlib import contextmanager
    from app.services.shared_connection import K_URL, K_TOKEN
    identity, _ = stored_start_db
    real_connection=identity.get_connection
    real_thread=assets.to_thread_non_abandon
    watching=contextvars.ContextVar('count_prepare_setting_watcher',default=False)
    reads=[]
    @contextmanager
    def counted_connection():
        with real_connection() as conn:
            reads.append(watching.get())
            yield conn
    async def tagged_thread(function,*args,**kwargs):
        task=asyncio.current_task()
        token=watching.set(task.get_coro().__qualname__.endswith('.watch_connection'))
        try:
            return await real_thread(function,*args,**kwargs)
        finally:
            watching.reset(token)
    def legacy_url():
        return (identity.get_setting(K_URL) or shared_connection.DEFAULT_SHARED_URL).rstrip('/')
    def legacy_token():
        return identity.get_setting(K_TOKEN)
    monkeypatch.setattr(identity,'get_connection',counted_connection)
    monkeypatch.setattr(assets,'to_thread_non_abandon',tagged_thread)
    monkeypatch.setattr(shared_connection,'base_url',legacy_url)
    monkeypatch.setattr(shared_connection,'token',legacy_token)
    monkeypatch.setenv('MVHUB_DRAG_TRACE','0')
    ids=[f'counted-{i}' for i in range(100)]
    for gid in ids:
        env[1][gid]={'id':gid,'creator_uid':'mine','assets':[{'type':'image','file_path':f'https://fixture.invalid/{gid}.png'}]}
    guards=[]
    async def download(url,*,before_download):
        def receive():
            before_download(); guards.append(True)
            name=url.rsplit('/',1)[-1]
            (env[0]/name).write_bytes(b'fixture')
            return '/media/'+name
        return await real_thread(receive)
    monkeypatch.setattr(media_cache,'cache_url',download)
    counts={}
    for mode,reader in [('individual',lambda:(legacy_url(),legacy_token())),('paired',read_stored_connection)]:
        reads.clear(); guards.clear()
        monkeypatch.setattr(shared_connection,'stored_connection',reader)
        assert run(body(ids,prepare=True))['files']==100
        assert len(guards)==100
        counts[mode]={'main':reads.count(False),'watcher':reads.count(True)}
    print(json.dumps({'prepare_100_setting_contexts':counts}))
    assert counts['individual']['main']==412
    assert counts['paired']['main']==206


@pytest.mark.parametrize('url',[None,'http://shared.invalid///'])
@pytest.mark.parametrize('token_state',['missing','null','empty'])
def test_preparation_pair_keeps_default_url_trailing_slash_and_empty_token_meanings(
        env,stored_start_db,monkeypatch,url,token_state):
    identity,_=stored_start_db
    with identity.get_connection() as conn:
        conn.execute('DELETE FROM app_setting WHERE key IN (?,?)',
                     (shared_connection.K_URL,shared_connection.K_TOKEN))
    if url is not None:
        repo.set_setting(shared_connection.K_URL,url)
    if token_state!='missing':
        repo.set_setting(shared_connection.K_TOKEN,None if token_state=='null' else '')
    expected=((url or shared_connection.DEFAULT_SHARED_URL).rstrip('/'),'' if token_state=='empty' else None)
    reads=[]
    def read_pair():
        value=read_stored_connection(); reads.append(value); return value
    monkeypatch.setattr(shared_connection,'stored_connection',read_pair)
    generation(env)
    assert run(body(prepare=True))['files']==1
    assert len(reads)>=3 and all(value==expected for value in reads)
    env[3].assert_not_called()


@pytest.mark.parametrize('setting',[shared_connection.K_URL,shared_connection.K_TOKEN])
@pytest.mark.parametrize('boundary',['before_download','final_check'])
def test_preparation_pair_rechecks_stored_change_at_each_download_boundary(
        env,stored_start_db,monkeypatch,setting,boundary):
    generation(env)['assets'][0]['file_path']='https://fixture.invalid/one.png'
    guards=[]
    def change():
        assert shared_connection.PINNED_CONNECTION.get()==('http://shared.invalid','fixture')
        repo.set_setting(setting,'http://changed.invalid' if setting==shared_connection.K_URL else 'changed')
        assert (_proxy.base_url(),_proxy.token())==('http://shared.invalid','fixture')
    async def download(url,*,before_download):
        if boundary=='before_download': change()
        before_download(); guards.append(True)
        if boundary=='final_check': change()
        return '/media/one.png'
    monkeypatch.setattr(media_cache,'cache_url',download)
    with pytest.raises(HTTPException) as caught:
        run(body(prepare=True))
    assert caught.value.status_code==409
    assert len(guards)==(1 if boundary=='final_check' else 0)
    env[3].assert_not_called()


@pytest.mark.parametrize('change',['account','database'])
def test_preparation_pair_keeps_account_and_db_epoch_guards(env,stored_start_db,monkeypatch,change):
    generation(env)
    original=repo.get_generations_batch
    def lookup(ids):
        if change=='account': active_account.bump_account_epoch()
        else: db.flush_pool()
        return original(ids)
    monkeypatch.setattr(repo,'get_generations_batch',lookup)
    with pytest.raises(HTTPException) as caught:
        run(body(prepare=True))
    assert caught.value.status_code==409
    env[3].assert_not_called()


def test_preparation_connection_watcher_uses_fresh_pair_without_changing_poll_periods(
        env,stored_start_db,monkeypatch):
    reads,delays=[],[]
    original_sleep=asyncio.sleep
    def read_pair():
        value=read_stored_connection(); reads.append(value); return value
    async def sleep(delay):
        delays.append(delay)
        await original_sleep(delay)
    monkeypatch.setattr(shared_connection,'stored_connection',read_pair)
    monkeypatch.setattr(assets.asyncio,'sleep',sleep)
    async def scenario():
        async with assets._generation_request(request(),paired_settings=True) as (cancelled,check_context):
            assert len(reads)==2  # Capture and initial guard; no timer has fired yet.
            repo.set_setting(shared_connection.K_TOKEN,'changed')
            assert await asyncio.to_thread(cancelled.wait,1)
            with pytest.raises(HTTPException) as caught:
                check_context()
            assert caught.value.status_code==409
    asyncio.run(scenario())
    assert reads[:2]==[('http://shared.invalid','fixture')]*2
    assert reads[2:]==[('http://shared.invalid','changed')]
    assert .02 in delays and .25 in delays


def test_start_connection_watcher_adds_one_setting_context_outside_three_boundaries(
        env, stored_start_db, monkeypatch):
    from contextlib import contextmanager
    identity, _ = stored_start_db
    reads, watcher_finished, finish = [], threading.Event(), threading.Event()
    original = identity.get_connection
    @contextmanager
    def connection():
        with original() as conn:
            reads.append(True)
            yield conn
        if len(reads) == 3:
            watcher_finished.set()
    monkeypatch.setattr(identity, 'get_connection', connection)
    def prepare(_cancelled, _check):
        assert len(reads) == 2  # capture and initial guard
        assert finish.wait(2)
        return 'prepared'
    async def scenario():
        async def worker():
            async with assets._generation_request(request(), start=True, prepare_start=prepare) as (_, _, prepared):
                assert prepared == 'prepared' and len(reads) == 4  # three boundaries + one watcher
        task = asyncio.create_task(worker())
        try:
            assert await asyncio.to_thread(watcher_finished.wait, 1)
        finally:
            finish.set()
        await task
    asyncio.run(scenario())


@pytest.mark.parametrize('setting', [shared_connection.K_URL, shared_connection.K_TOKEN])
@pytest.mark.parametrize('boundary', ['prepare', 'drop'])
def test_stored_pair_change_rejects_even_while_old_connection_is_pinned(
        env, stored_start_db, monkeypatch, setting, boundary):
    generation(env)
    def change():
        assert shared_connection.PINNED_CONNECTION.get() == ('http://shared.invalid', 'fixture')
        repo.set_setting(setting, 'http://changed.invalid' if setting == shared_connection.K_URL else 'changed')
        assert (_proxy.base_url(), _proxy.token()) == ('http://shared.invalid', 'fixture')
    if boundary == 'prepare':
        original = repo.get_drag_generations_batch
        def lookup(ids):
            change()
            return original(ids)
        monkeypatch.setattr(repo, 'get_drag_generations_batch', lookup)
    else:
        def drag(*_args, before_drop):
            change()
            before_drop()
            pytest.fail('changed connection was approved')
        env[3].side_effect = drag
    with pytest.raises(HTTPException) as caught:
        run()
    assert caught.value.status_code == 409
    if boundary == 'prepare': env[3].assert_not_called()
    assert not assets._native_drag_lock.locked()


@pytest.mark.parametrize('change', ['account', 'database'])
def test_stored_start_pair_does_not_hide_account_or_database_switch(
        env, stored_start_db, monkeypatch, change):
    generation(env)
    original = repo.get_drag_generations_batch
    def lookup(ids):
        if change == 'account': active_account.bump_account_epoch()
        else: db.flush_pool()
        return original(ids)
    monkeypatch.setattr(repo, 'get_drag_generations_batch', lookup)
    with pytest.raises(HTTPException) as caught:
        run()
    assert caught.value.status_code == 409
    env[3].assert_not_called()
    assert not assets._native_drag_lock.locked()


@pytest.mark.parametrize("state", ["unprepared", "downloading", "complete"])
def test_d_first_never_discovers_files_or_waits_for_prepare(env, monkeypatch, state):
    media, rows, _, drag = env
    generation(env)
    if state == "complete":
        (media / "unknown.png").write_bytes(b"already exists but unpublished")
    if state == "downloading":
        (media / "a.part").write_bytes(b"receiving")
    monkeypatch.setattr(media_cache, "cached_rel_for", lambda *_a, **_k: pytest.fail("start discovers cache"))
    monkeypatch.setattr(assets, "safe_join", lambda *_a, **_k: pytest.fail("start resolves files"))
    result = run()
    assert result["dropped"] and drag.call_args.args[0] == []
    assert len(marker(env)["items"]) == len(rows["g"]["assets"])


def test_d_first_prepare_blocked_late_completion_cannot_publish_after_consume(env, monkeypatch):
    generation(env)
    entered, release = threading.Event(), threading.Event()
    original = assets._generation_drag_files
    async def blocked(*args, **kwargs):
        entered.set()
        await asyncio.to_thread(release.wait, 3)
        return await original(*args, **kwargs)
    monkeypatch.setattr(assets, "_generation_drag_files", blocked)
    value = body().model_copy(update={"drag_id":"late-prepare-fixture"})
    async def scenario():
        planning = asyncio.create_task(assets.native_drag_generations(value.model_copy(update={"prepare":True}),request()))
        while not entered.is_set(): await asyncio.sleep(.001)
        try:
            started = await asyncio.wait_for(assets.native_drag_generations(value,request()), .8)
            assert started["dropped"] and env[3].call_args.args[0] == []
        finally:
            release.set()
        await planning
        await assets.native_drag_generations(value,request())
        assert env[3].call_args.args[0] == []
    asyncio.run(scenario())


@pytest.mark.parametrize('start_during',[False,True])
def test_active_preparation_keeps_published_files_past_ttl_and_starts_ttl_on_completion(env,monkeypatch,start_during):
    import uuid
    gen=generation(env)
    gen['assets'].append({'type':'video','file_path':'https://fixture.invalid/slow.mp4'})
    clock=Mock(wraps=time); now=[100.0]; clock.monotonic.side_effect=lambda:now[0]
    monkeypatch.setattr(assets,'time',clock)
    published,receiving,release=asyncio.Event(),asyncio.Event(),asyncio.Event()
    original=assets._publish_drag_location
    records=[]
    def publish(record,*args):
        original(record,*args)
        if record and record['files']:
            records.append(record)
            # Publication happens in a worker; signal the loop without touching asyncio there.
            loop.call_soon_threadsafe(published.set)
    monkeypatch.setattr(assets,'_publish_drag_location',publish)
    async def download(url,*,before_download):
        before_download(); receiving.set()
        await release.wait()
        (env[0]/'slow.mp4').write_bytes(b'video')
        return '/media/slow.mp4'
    monkeypatch.setattr(media_cache,'cache_url',download)
    def recheck(locations):
        checks=assets._DragFileRecheck()
        assets._recheck_drag_locations(locations,on_checked=checks.publish)
        return checks
    monkeypatch.setattr(assets,'_start_drag_file_recheck',recheck)
    value=body().model_copy(update={'drag_id':uuid.uuid4().hex})
    async def scenario():
        nonlocal loop
        loop=asyncio.get_running_loop()
        planning=asyncio.create_task(assets.native_drag_generations(value.model_copy(update={'prepare':True}),request()))
        try:
            await asyncio.wait_for(asyncio.gather(published.wait(),receiving.wait()),2)
            record=records[0]
            now[0]+=16
            assert record['preparing']==1 and record['expires']<now[0]
            if start_during:
                result=await asyncio.wait_for(assets.native_drag_generations(value,request()),1)
                assert result['dropped'] and (result['files'],result['total'])==(1,2)
                assert env[3].call_args.args[0]==[str((env[0]/'one.png').resolve())]
            now[0]+=20
        finally:
            release.set()
            await planning
        assert record['preparing']==0
        assert record['expires']==now[0]+assets._DRAG_LOCATION_TTL
        if start_during:
            assert record['closed'] and not record['files']  # Late publication cannot revive a consumed id.
        else:
            assert len(record['files'])==2
            now[0]+=14
            result=await assets.native_drag_generations(value,request())
            assert result['dropped'] and result.get('files',2)==2
            assert len(env[3].call_args.args[0])==2
    loop=None
    asyncio.run(scenario())


@pytest.mark.parametrize('ending',['failure','cancel'])
def test_failed_or_cancelled_preparation_releases_active_record_and_fences_late_publication(env,monkeypatch,ending):
    import uuid
    generation(env)
    entered,release=asyncio.Event(),asyncio.Event()
    captured=[]
    async def blocked(*args,location_record,**kwargs):
        captured.append(location_record); entered.set()
        await release.wait()
        raise RuntimeError('fixture preparation failure')
    monkeypatch.setattr(assets,'_generation_drag_files',blocked)
    value=body(prepare=True).model_copy(update={'drag_id':uuid.uuid4().hex})
    async def scenario():
        task=asyncio.create_task(assets.native_drag_generations(value,request()))
        await asyncio.wait_for(entered.wait(),1)
        if ending=='cancel': task.cancel()
        else: release.set()
        with pytest.raises(asyncio.CancelledError if ending=='cancel' else RuntimeError):
            await task
        record=captured[0]
        assert record['preparing']==0 and record['closed'] and not record['files']
        assets._publish_drag_location(record,('late',),env[0],'one.png',env[0]/'one.png')
        assert not record['files']
    asyncio.run(scenario())


@pytest.fixture
def location_fixture(env):
    import uuid
    from types import SimpleNamespace
    generation(env)
    value = body().model_copy(update={"drag_id":uuid.uuid4().hex})
    check = SimpleNamespace(file_scope=((('local','mine'),1),1,('fixture','token')))
    key = assets._drag_location_key(value, check)
    record = assets._drag_location_record(key)
    path = env[0] / 'proof.png'
    path.write_bytes(b'original')
    assets._publish_drag_location(record, ('proof',), env[0], 'proof.png', path.resolve())
    return value, check, key, record, path


def test_overlapping_preparations_keep_record_active_until_last_request_finishes(location_fixture):
    _,_,key,record,_=location_fixture
    assert assets._drag_location_record(key,preparing=True) is record
    assert assets._drag_location_record(key,preparing=True) is record
    assets._finish_drag_location_record(record)
    record['expires']=0
    assert record['preparing']==1 and assets._drag_location_record(key) is record
    assets._finish_drag_location_record(record)
    assert record['preparing']==0 and record['expires']>time.monotonic()
    assert assets._drag_location_record(key,consume=True)


@pytest.mark.parametrize("mismatch", ["gesture", "selection", "order", "account", "connection", "db", "expired", "consumed", "cancelled"])
def test_d_first_locations_are_scoped_expiring_and_single_use(location_fixture, mismatch):
    value, check, key, record, path = location_fixture
    if mismatch == "gesture": value = value.model_copy(update={"drag_id":"another-gesture-fixture"})
    if mismatch == "selection": value = value.model_copy(update={"generation_ids":["other"]})
    if mismatch == "order": value = value.model_copy(update={"ordered_items":[{"kind":"generation","generation_id":"g"}]})
    if mismatch == "account": check.file_scope = ((('another','other'),1),1,('fixture','token'))
    if mismatch == "connection": check.file_scope = ((('local','mine'),1),1,('changed','token'))
    if mismatch == "db": check.file_scope = ((('local','mine'),2),1,('fixture','token'))
    if mismatch == "expired": record["expires"] = 0
    if mismatch in {"consumed", "cancelled"}: assets._drag_location_record(key, consume=True)
    assert assets._drag_location_record(assets._drag_location_key(value, check), consume=True) == {}


@pytest.mark.parametrize("change", ["none", "deleted", "replaced", "modified", "junction"])
def test_d_first_positive_location_rechecks_reject_file_changes(location_fixture, tmp_path, monkeypatch, change):
    _, _, key, _, path = location_fixture
    locations = assets._drag_location_record(key, consume=True)
    if change == "deleted": path.unlink()
    if change == "replaced":
        path.unlink(); path.write_bytes(b"replacement")
    if change == "modified": path.write_bytes(b"changed in place")
    if change == "junction":
        outside = tmp_path / 'outside.png'; outside.write_bytes(b'original')
        monkeypatch.setattr(assets, 'safe_join', lambda *_a, **_k: None)
    found = assets._recheck_drag_locations(locations)
    assert found == ({('proof',):str(path.resolve())} if change == "none" else {})


def test_d_first_slow_recheck_cannot_block_helper_and_slots_are_returned(env, monkeypatch):
    from concurrent.futures import Future
    generation(env)
    pending = Future()
    checks=assets._DragFileRecheck(); checks.future=pending
    monkeypatch.setattr(assets, '_start_drag_file_recheck', lambda _:checks)
    assert run()['dropped'] and not pending.done()
    pending.set_result({})


def test_d_first_prepared_files_are_rechecked_and_authority_is_fresh(env, monkeypatch):
    generation(env)
    result = run_prepared()
    assert result['dropped'] and env[3].call_args.args[0]
    original = repo.get_drag_generations_batch
    monkeypatch.setattr(repo,'get_drag_generations_batch',lambda ids:{})
    env[3].reset_mock()
    assert not run_prepared()['dropped']
    env[3].assert_not_called()
    monkeypatch.setattr(repo,'get_drag_generations_batch',original)


def test_d_first_hundred_order_duplicates_and_notice(env):
    media, rows, _, drag = env
    ids = [str(i) for i in range(100)]
    for gid in ids:
        rows[gid]={'id':gid,'creator_uid':'mine','assets':[{'type':'image','file_path':'/media/same.png'}]}
    value = body(list(reversed(ids)) + [])
    result = run(value)
    items = marker(env)['items']
    assert [x['generation_id'] for x in items] == list(reversed(ids))
    assert all(x['file_path']=='/media/same.png' for x in items)
    assert result['files']==0 and result['total']==100 and result['missing']==100
    assert result['message']=='폴더용 파일은 0/100개 준비됐어요. 보드·Hub는 파일이 준비되지 않은 항목도 받아 원본을 가져옵니다.'
    assert drag.call_args.args[0] == []


def test_d_first_cancel_fences_late_publication(env):
    generation(env)
    value = body().model_copy(update={'drag_id':'cancelled-fixture-gesture'})
    async def scenario():
        await assets.native_drag_generations(value.model_copy(update={'prepare':True}),request())
        await assets.native_drag_generations(value.model_copy(update={'cache_only':True,'discard_prepared':True}),request())
        await assets.native_drag_generations(value,request())
    asyncio.run(scenario())
    assert env[3].call_args.args[0] == []


def test_d_first_real_slow_recheck_uses_own_workers_and_never_delays_ole(env, monkeypatch):
    import uuid
    generation(env)
    value = body().model_copy(update={'drag_id':uuid.uuid4().hex})
    entered, release, finished = threading.Event(), threading.Event(), threading.Event()
    original = assets._recheck_drag_locations
    def blocked(locations, *, on_checked=None):
        assert threading.current_thread().name.startswith('drag-file-check')
        entered.set()
        try:
            assert release.wait(3)
            return original(locations,on_checked=on_checked)
        finally:
            finished.set()
    async def scenario():
        await assets.native_drag_generations(value.model_copy(update={'prepare':True}),request())
        monkeypatch.setattr(assets,'_recheck_drag_locations',blocked)
        try:
            result = await asyncio.wait_for(assets.native_drag_generations(value,request()),.8)
            assert result['dropped'] and entered.is_set() and not finished.is_set()
            assert env[3].call_args.args[0] == []
        finally:
            release.set()
            assert await asyncio.to_thread(finished.wait,2)
    asyncio.run(scenario())


@pytest.mark.skipif(os.name != 'nt', reason='Windows junctions')
@pytest.mark.parametrize('replace_root',[False,True])
def test_d_first_recheck_rejects_real_junction_replacement(env,tmp_path,replace_root):
    import _winapi
    root = tmp_path/'root'; root.mkdir()
    inside = tmp_path/'inside' if replace_root else root/'inside'
    outside = tmp_path/'outside'
    inside.mkdir(); outside.mkdir()
    (inside/'file.png').write_bytes(b'original')
    (outside/'file.png').write_bytes(b'outside')
    link = (tmp_path/'root-link') if replace_root else root/'link'
    _winapi.CreateJunction(str(inside),str(link))
    base, relative = (link,'file.png') if replace_root else (root,'link/file.png')
    record = {'files':{},'closed':False,'expires':time.monotonic()+10}
    assets._publish_drag_location(record,('file',),base,relative,assets.safe_join(base,relative))
    assert record['files']
    link.rmdir(); _winapi.CreateJunction(str(outside),str(link))
    assert assets._recheck_drag_locations(record['files']) == {}


def test_d_first_duplicate_picks_and_urls_keep_interleaved_selection_order(env):
    generation(env,paths=('one.png','two.png'))
    selected = [assets.NativeDragPickIn(generation_id='g',file_path='/media/'+name)
                for name in ('one.png','two.png','one.png')]
    order=[{'kind':'generation','generation_id':'g','file_path':pick.file_path} for pick in selected]
    value=assets.NativeGenerationDragIn(generation_assets=selected,ordered_items=order,started_at_ms=int(time.time()*1000))
    assert run(value)['dropped']
    assert [item['file_path'] for item in marker(env)['items']]==[pick.file_path for pick in selected]
    urls=['https://fixture.invalid/a.png','https://fixture.invalid/b.png','https://fixture.invalid/a.png']
    assert run(assets.NativeGenerationDragIn(urls=urls,ordered_items=[{'kind':'url','url':url} for url in urls],
        started_at_ms=int(time.time()*1000)))['dropped']
    assert [item['url'] for item in marker(env)['items']]==urls


@pytest.mark.parametrize('failure',[False,True])
def test_d_first_optional_recheck_failure_returns_slots_and_has_no_wait_queue(monkeypatch,failure):
    entered, release = threading.Event(), threading.Event()
    calls=[]
    def blocked(_locations, **_kwargs):
        calls.append(True); entered.set()
        assert release.wait(3)
        if failure:
            raise OSError('injected file IO failure')
        return {}
    monkeypatch.setattr(assets,'_recheck_drag_locations',blocked)
    first = assets._start_drag_file_recheck({'one':None})
    second = assets._start_drag_file_recheck({'two':None})
    try:
        assert entered.wait(1)
        assert assets._start_drag_file_recheck({'never-queued':None}) is None
    finally:
        release.set()
        for future in (first.future,second.future):
            returned=threading.Event()
            future.add_done_callback(lambda _, done=returned:done.set())
            if failure:
                with pytest.raises(OSError): future.result(timeout=2)
            else:
                assert future.result(timeout=2)=={}
            assert returned.wait(2)
    assert len(calls)==2
    assert assets._drag_file_slots.acquire(blocking=False)
    assert assets._drag_file_slots.acquire(blocking=False)
    assets._drag_file_slots.release(); assets._drag_file_slots.release()


@pytest.mark.parametrize('changed_content',[False,True])
def test_d_first_asset_sync_reuses_location_only_after_fresh_metadata(env,tmp_path,monkeypatch,changed_content):
    import hashlib
    from app.services import asset_sync_cache
    monkeypatch.setattr(config,'DATA_DIR',tmp_path/'cache-scope')
    monkeypatch.setattr(active_account,'account_key',lambda:'fixture')
    monkeypatch.setattr(_proxy,'base_url',shared_connection.base_url)
    monkeypatch.setattr(_proxy,'token',shared_connection.token)
    data=b'original prepared bytes'
    digest=hashlib.sha256(data).hexdigest()
    location='a'*32
    info={'name':'original.png','sha256':digest,'bytes':len(data),'location_id':location,'state':'ready',
          'asset_content_id':'sha256:'+digest,'file_path':'asset-sync:'+location,
          'url':'/api/asset-sync/files/'+location,'owner_uid':'mine','project_id':'project',
          'storage_id':'storage','root_revision':'revision'}
    env[1]['g']={'id':'g','creator_uid':'mine','assets':[{'type':'image','file_path':'asset-sync:'+location}]}
    env[2].side_effect=None; env[2].return_value=info
    owner='mine'  # env's pinned account UID during prepare/start.
    root,relative,_=asset_sync_cache.file_location(info,account_key='fixture',owner_uid=owner,server_origin=_proxy.base_url())
    target=root/relative; target.parent.mkdir(parents=True); target.write_bytes(data)
    def change():
        if changed_content:
            info['sha256']='b'*64; info['asset_content_id']='sha256:'+'b'*64
    assert run_prepared(before_start=change)['dropped']
    assert env[3].call_args.args[0]==([] if changed_content else [str(target.resolve())])
    assert env[2].call_count==2  # Project authority is never borrowed from prepare.


def test_real_recheck_publishes_ready_prefix_without_waiting_or_later_append(env,monkeypatch):
    import uuid
    generation(env,paths=('one.png','two.png'))
    value=body().model_copy(update={'drag_id':uuid.uuid4().hex})
    second_entered,release,done=threading.Event(),threading.Event(),threading.Event()
    original_join,original_lookup,original_start=assets.safe_join,repo.get_drag_generations_batch,assets._start_drag_file_recheck
    checks=[]
    def slow_join(root,relative,**kwargs):
        if str(relative)=='two.png':
            second_entered.set(); assert release.wait(3)
        return original_join(root,relative,**kwargs)
    def lookup(ids):
        assert second_entered.wait(2)
        return original_lookup(ids)
    def start(locations):
        # Prepare jobs publish in completion order. Give the real worker a
        # deterministic first/blocked-second input, without faking completion.
        state=original_start(dict(sorted(locations.items(),key=lambda item:item[0][0])))
        state.future.add_done_callback(lambda _:done.set())
        checks.append(state)
        return state
    async def scenario():
        await assets.native_drag_generations(value.model_copy(update={'prepare':True}),request())
        monkeypatch.setattr(assets,'safe_join',slow_join)
        monkeypatch.setattr(repo,'get_drag_generations_batch',lookup)
        monkeypatch.setattr(assets,'_start_drag_file_recheck',start)
        try:
            result=await asyncio.wait_for(assets.native_drag_generations(value,request()),.8)
            assert result['dropped'] and (result['files'],result['total'])==(1,2)
            assert not checks[0].future.done()
            assert env[3].call_args.args[0]==[str((env[0]/'one.png').resolve())]
            assert [item['file_path'] for item in marker(env)['items']]==['/media/one.png','/media/two.png']
        finally:
            release.set(); assert await asyncio.to_thread(done.wait,2)
        assert len(checks[0].snapshot())==2
        assert env[3].call_args.args[0]==[str((env[0]/'one.png').resolve())]
    asyncio.run(scenario())


@pytest.mark.parametrize('prepared',[False,True])
def test_more_than_hundred_d_items_omit_only_marker_and_preserve_file_limit(env,prepared):
    generation(env)
    env[1]['g']['assets']=[{'type':'image','file_path':'/media/one.png',
        'source_url':f'https://fixture.invalid/{i}.png'} for i in range(101)]
    result=run_prepared() if prepared else run()
    assert '100개를 넘어 앱 사이 표시를 싣지 못했어요' in result['message']
    assert '. .' not in result['message']
    assert '원본을 가져옵니다' not in result['message']
    if prepared:
        assert result['dropped']
        assert env[3].call_args.args[0]==[str((env[0]/'one.png').resolve())]
        assert 'application/x-mvhub-items' not in dict(env[3].call_args.args[1])
    else:
        assert result['reason']=='unavailable'
        env[3].assert_not_called()
