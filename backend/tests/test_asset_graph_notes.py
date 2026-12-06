"""Graph board contracts against isolated SQLite and the actual HTTP middleware."""
import json
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from threading import Barrier, Event

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import active_account, config, db, repo
from app.repo import asset_graph_notes as store
from app.routers import asset_graph_notes as routes
from app.usecases.asset_graph_owner import owner_for
from app.services.upload_limits import UploadBodyLimitMiddleware
from test_scene_notebook import notebook_db, restore_generation

PATH = '/api/assets/graph-notes'
PLACE = {'workspace_id': 'ws', 'project': 'P', 'dir': 'a/b', 'view': 'files'}


def memo(sid='memo', text='노트', **extra):
    return {'id': sid, 'kind': 'memo', 'x': 1, 'y': 2, 'text': text, **extra}


def board(*items):
    return {'v': 1, 'items': list(items)}


def insert_raw(raw, revision=3, owner='u', **place):
    key = {**PLACE, **place}
    with db.get_connection() as conn:
        conn.execute('INSERT INTO asset_graph_note(owner_uid,workspace_id,project,dir,view,data,revision) VALUES(?,?,?,?,?,?,?)',
                     (owner, *key.values(), raw, revision))


def stored():
    with db.get_connection() as conn:
        return [tuple(row) for row in conn.execute('SELECT * FROM asset_graph_note ORDER BY owner_uid,dir')]


def group(gid='g', **extra):
    return {'id': gid, 'name': '그룹', 'color': '#AaBbcC', **extra}


def test_groups_optional_roundtrip_and_exact_bounds(client):
    data = {**board(memo()), 'groups': [group('g' * 200, name=' ' + '가' * 40 + ' ')], 'members': {'p' * 1000: 'g' * 200}}
    assert put(client, data).status_code == 200
    assert client.get(PATH, params=PLACE).json()['data'] == data
    for data in ({**board(), 'groups': []}, {**board(), 'members': {}}, board()):
        store.validate_shape(data)
    fifty = {**board(), 'groups': [group(str(i)) for i in range(50)]}
    assert put(client, fifty, 1).status_code == 200


@pytest.mark.parametrize('change', [
    {'groups': None}, {'groups': {}}, {'groups': [None]},
    {'groups': [group('')]}, {'groups': [group('x' * 201)]}, {'groups': [group(3)]},
    {'groups': [group(), group()]}, {'groups': [group(name='   ')]},
    {'groups': [group(name='a' * 41)]}, {'groups': [group(name=3)]},
    {'groups': [group(color='#abc')]}, {'groups': [group(color='#abcdef\n')]},
    {'groups': [group(color='abcdef')]}, {'groups': [group(color='#gg1234')]},
    {'members': []}, {'members': None}, {'members': {'': 'g'}},
    {'members': {'p' * 1001: 'g'}}, {'members': {'p': 'missing'}}, {'members': {'p': []}},
])
def test_invalid_groups_reject_write_and_mark_saved_row_corrupt(client, change):
    data = {**board(memo()), 'groups': [group()], 'members': {'p': 'g'}, **change}
    response = put(client, data)
    assert response.status_code == 400
    assert response.json()['detail'] == 'invalid_graph_note_group'
    assert stored() == []
    insert_raw(store.encode(data))
    before = stored()
    assert client.get(PATH, params=PLACE).json()['corrupt'] is True
    assert stored() == before


def test_non_string_member_key_rejected_before_json_conversion():
    with pytest.raises(ValueError, match='^invalid_graph_note_group$'):
        store.validate_shape({**board(), 'groups': [group()], 'members': {1: 'g'}})


def test_51_groups_are_over_limit_not_corrupt_and_reducible(client):
    data = {**board(), 'groups': [group(str(i)) for i in range(51)]}
    response = put(client, data)
    assert response.status_code == 400
    assert response.json()['detail'] == 'graph_notes_limit_exceeded'
    insert_raw(store.encode(data))
    result = client.get(PATH, params=PLACE).json()
    assert result['over_limit'] is True and not result.get('corrupt')
    assert result['data'] == data
    data['groups'].pop()
    assert put(client, data, 3).status_code == 200


@pytest.fixture
def client(notebook_db, monkeypatch):
    monkeypatch.setattr(repo, 'get_my_uid', lambda: 'u')
    app = FastAPI()
    app.include_router(routes.router)
    app.add_middleware(UploadBodyLimitMiddleware)
    with TestClient(app, headers={'X-MVHub-Expect-Account': 'local'}) as client:
        yield client


def put(client, data=None, base=None, **extra):
    return client.put(PATH, json={**PLACE, 'data': board(memo()) if data is None else data,
                                 'base_revision': base, 'restore_generation': restore_generation(), **extra})


def test_empty_roundtrip_empty_board_retry_and_revision(client):
    generation = restore_generation()
    assert client.get(PATH, params=PLACE).json() == {'data': board(), 'revision': None, 'restore_generation': generation}
    data = board(memo(future={'color': 'preserved'}), {'id': 'h', 'kind': 'head', 'x': 0, 'y': 0, 'text': ''},
                 {'id': 't', 'kind': 'table', 'x': 0, 'y': 0, 'table': {'cols': [100], 'rows': [36], 'cells': [['표']]}},
                 {'id': 's', 'kind': 'stroke', 'x': 0, 'y': 0, 'w': 12, 'h': 12, 'stroke': {'points': [1, 2, 3, 4], 'width': 2}})
    assert put(client, data).json() == {'revision': 1}
    assert client.get(PATH, params=PLACE).json() == {'data': data, 'revision': 1, 'over_limit': False, 'restore_generation': generation}
    retry = put(client, data)
    assert retry.status_code == 409
    assert retry.json()['detail'] == {'code': 'revision_conflict', 'data': data, 'revision': 1, 'over_limit': False, 'restore_generation': generation}
    assert put(client, board(), 1).json() == {'revision': 2}
    assert len(stored()) == 1
    assert put(client, data, 2).json() == {'revision': 3}
    assert put(client, board(), 1).status_code == 409


@pytest.mark.parametrize('change', [
    {'v': 2}, {'v': True}, {'items': [memo(), memo()]}, {'items': [memo('x' * 201)]},
    {'items': [memo(kind='image')]}, {'items': [memo(x='1')]}, {'items': [memo(w=None)]},
    {'items': [memo(text=1)]}, {'items': [{'id': 'x', 'kind': 'head', 'x': 0, 'y': 0}]},
    {'items': [memo(kind='table')]}, {'items': [memo(kind='stroke')]},
    {'items': [memo(kind='stroke', stroke={'width': 2, 'points': [1, 2, 3]})]},
    {'items': [memo(kind='table', table={'rows': [10], 'cols': [10], 'cells': [[1]]})]},
    {'items': [memo(str(i)) for i in range(501)]}, {'items': [memo(text='가' * (store.MAX_BYTES // 3))]},
])
def test_invalid_write_preserves_original(client, change):
    assert put(client).status_code == 200
    before = stored()
    response = put(client, {**board(memo()), **change}, 1)
    assert 400 <= response.status_code < 500, response.text
    assert stored() == before


@pytest.mark.parametrize('value', ['NaN', 'Infinity', '-Infinity', '1e999'])
def test_nonfinite_json_rejected_without_write(client, value):
    assert put(client).status_code == 200
    before = stored()
    payload = json.dumps({**PLACE, 'base_revision': 1, 'restore_generation': restore_generation(), 'data': board(memo(x='NUMBER'))})
    response = client.put(PATH, content=payload.replace('"NUMBER"', value), headers={'Content-Type': 'application/json'})
    assert response.status_code == 400
    assert stored() == before


@pytest.mark.parametrize('raw', ['{broken', '{"v":1,"items":[{}]}', '{"v":1,"items":false}'])
def test_corrupt_read_does_not_create_empty_board(client, raw):
    insert_raw(raw)
    before = stored()
    assert client.get(PATH, params=PLACE).json() == {'revision': 3, 'corrupt': True, 'restore_generation': restore_generation()}
    response = put(client)
    assert response.status_code == 409
    assert response.json()['detail']['corrupt'] is True
    assert 'data' not in response.json()['detail']
    assert stored() == before


@pytest.mark.parametrize('data', [board(*(memo(str(i)) for i in range(501))), board(memo(text='한' * 180000))])
def test_over_limit_read_is_complete_and_can_be_reduced(client, data):
    insert_raw(store.encode(data))
    before = stored()
    assert client.get(PATH, params=PLACE).json() == {'data': data, 'revision': 3, 'over_limit': True, 'restore_generation': restore_generation()}
    assert put(client, data, 3).status_code == 400
    assert stored() == before
    assert put(client, board(memo()), 3).json() == {'revision': 4}


@pytest.mark.parametrize('field,value', [('base_revision', True), ('base_revision', 0), ('base_revision', '1'), ('view', 'invalid')])
def test_envelope_types(client, field, value):
    assert put(client, **{field: value}).status_code == 422
    assert stored() == []


@pytest.mark.parametrize('header', [None, 'acct:other@example.test', ''])
def test_account_header_required_on_both_methods(client, header):
    client.headers.pop('X-MVHub-Expect-Account')
    if header is not None:
        client.headers['X-MVHub-Expect-Account'] = header
    assert client.get(PATH, params=PLACE).status_code == 409
    assert put(client).status_code == 409
    assert stored() == []


def test_owner_and_all_board_dimensions_are_separate(client):
    insert_raw(store.encode(board(memo(text='other'))), owner='other')
    assert client.get(PATH, params=PLACE).json()['revision'] is None
    assert put(client).status_code == 200
    for field, value in [('workspace_id', 'ws2'), ('project', 'P2'), ('dir', 'a'), ('view', 'folders')]:
        assert client.get(PATH, params={**PLACE, field: value}).json()['revision'] is None
        assert put(client, **{field: value}).json() == {'revision': 1}
    assert len(stored()) == 6


def test_concurrent_puts_only_one_wins(notebook_db):
    barrier = Barrier(2)
    generation = restore_generation()
    def save(text):
        barrier.wait(timeout=5)
        try:
            return store.put_notes('u', **PLACE, data=board(memo(text=text)), base_revision=None, restore_generation=generation)
        except store.RevisionConflict as exc:
            return exc.detail
    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(save, ['a', 'b']))
    assert sum(result == {'revision': 1} for result in results) == 1
    assert sum(result.get('code') == 'revision_conflict' for result in results) == 1
    assert len(stored()) == 1


def test_concurrent_http_puts_share_revision_gate(client):
    barrier = Barrier(2)
    def save(text):
        barrier.wait(5)
        return put(client, board(memo(text=text))).status_code
    with ThreadPoolExecutor(2) as pool:
        assert sorted(pool.map(save, ['a', 'b'])) == [200, 409]


def test_exact_write_limits_accept_utf8_and_500_items(client):
    data = board(memo(text='가'))
    data['items'][0]['text'] += 'x' * (store.MAX_BYTES - len(store.encode(data).encode('utf-8')))
    assert put(client, data).status_code == 200
    data['items'][0]['text'] += 'x'
    assert put(client, data, 1).status_code == 400
    assert put(client, board(*(memo(str(i)) for i in range(500))), 1).status_code == 200


def test_pinned_account_database_and_owner_ignore_stale_request_account(notebook_db, monkeypatch):
    from app import main
    from app.services import auth as auth_service
    monkeypatch.delenv('CONTENT_HUB_DB')
    monkeypatch.setattr(active_account, '_cache', [True, {'email': 'a@example.test', 'uid': 'user_a'}])
    monkeypatch.setattr(active_account, 'account_db_path', lambda key: notebook_db / (key + '.db'))
    for email, uid in [('a@example.test', 'user_a'), ('b@example.test', 'user_b')]:
        path = active_account.account_db_path(email)
        db.init_db(path)
        with closing(sqlite3.connect(path)) as conn:
            conn.execute("INSERT INTO app_setting(key,value) VALUES('my_creator_uid',?)", (uid,))
            conn.commit()
    monkeypatch.setattr(main, 'AUTH_ENABLED', False)
    monkeypatch.setattr(auth_service, 'verify_token', lambda *a, **k: 'stale@example.test')
    monkeypatch.setattr(main.repo, 'get_account', lambda email: {'email': email, 'creator_uid': 'stale', 'status': 'approved'})
    pin = active_account.set_override(None)
    app_client = TestClient(main.app, client=('127.0.0.1', 1234), base_url='http://127.0.0.1',
                            headers={'X-MVHub-Expect-Account': 'acct:a@example.test', 'Authorization': 'Bearer synthetic'})
    try:
        first = app_client.get(PATH, params=PLACE).json()
        response = app_client.put(PATH, json={**PLACE, 'data': board(memo()), 'restore_generation': first['restore_generation']})
        assert response.status_code == 200, response.text
        monkeypatch.setattr(active_account, '_cache', [True, {'email': 'b@example.test', 'uid': 'user_b'}])
        assert app_client.get(PATH, params=PLACE).status_code == 409
        app_client.headers['X-MVHub-Expect-Account'] = 'acct:b@example.test'
        assert app_client.get(PATH, params=PLACE).json()['revision'] is None
        for email, owners in [('a@example.test', [('user_a',)]), ('b@example.test', [])]:
            with closing(sqlite3.connect(active_account.account_db_path(email))) as conn:
                assert conn.execute('SELECT owner_uid FROM asset_graph_note').fetchall() == owners
    finally:
        app_client.close()
        active_account.reset_override(pin)


def test_account_lock_is_held_through_commit_and_pins_database(client, monkeypatch, tmp_path):
    entered, release, switching = Event(), Event(), Event()
    original = store.put_notes
    first_path = db.get_db_path()
    observed = []
    def held(*args, **kwargs):
        observed.append((active_account.account_key() or '', db.get_db_path()))
        entered.set()
        assert release.wait(5)
        return original(*args, **kwargs)
    def switch():
        with active_account.transition_lock:
            switching.set()
    monkeypatch.setattr(store, 'put_notes', held)
    with ThreadPoolExecutor(2) as pool:
        save = pool.submit(put, client)
        assert entered.wait(5)
        change = pool.submit(switch)
        try:
            assert not switching.wait(.1)
        finally:
            release.set()
        assert save.result(5).status_code == 200
        change.result(5)
    assert observed == [('', first_path)]


@pytest.mark.parametrize('auth_enabled', [False, True])
def test_actual_app_local_route_no_proxy_and_server_404(client, monkeypatch, auth_enabled):
    from app import main
    from app.routers import _proxy
    monkeypatch.setattr(main, 'AUTH_ENABLED', auth_enabled)
    monkeypatch.setattr(config, 'AUTH_ENABLED', auth_enabled)
    monkeypatch.setattr(_proxy, 'AUTH_ENABLED', auth_enabled)
    monkeypatch.setattr(_proxy, 'proxying', lambda: True)
    async def forbidden(*args, **kwargs):
        pytest.fail('graph notes forwarded to server')
    monkeypatch.setattr(_proxy, '_forward', forbidden)
    app_client = TestClient(main.app, client=('127.0.0.1', 1234), base_url='http://127.0.0.1', headers={'X-MVHub-Expect-Account': 'local'})
    try:
        assert app_client.get(PATH, params=PLACE).status_code == (404 if auth_enabled else 200)
        assert put(app_client).status_code == (404 if auth_enabled else 200)
        if not auth_enabled:
            assert app_client.get('/api/assets/graph-notes-missing').status_code == 404
    finally:
        app_client.close()


def test_first_learned_uid_takes_over_notes_written_before_sync(notebook_db, monkeypatch):
    # 새 계정(로컬 account 행 없음) — 첫 동기화 전 노트는 acct: 주인, 첫 동기화가 내 uid 를 배우면 그 uid 주인으로 합쳐진다(배포판 이후 검토 12-05)
    from app.routers import ingest
    monkeypatch.setattr(ingest, 'AUTH_ENABLED', False)
    monkeypatch.setattr(ingest, 'MANAGE_ENABLED', False)
    monkeypatch.setattr(active_account, 'active_uid', lambda: 'acct:new@example.test')
    repo.ensure_default_worker()  # 실제 적재가 돼야 한다 — 적재된 동기화본(id<>job_id)만으로도 get_my_uid 가 새 uid 를 낸다
    before = owner_for('')
    assert before == 'acct:new@example.test'
    insert_raw(store.encode(board(memo(text='before sync'))), owner=before)
    job = {'id': 'job_1', 'status': 'completed', 'result_url': 'https://cdn.example.com/user_new/result.mp4', 'created_at': 1, 'params': {'prompt': 'a'}}
    out = ingest._ingest_core({'email': 'local', 'creator_uid': None}, [job], None, None)
    assert (out.inserted, out.errors) == (1, 0)
    assert owner_for('') == 'user_new'
    assert [row[0] for row in stored()] == ['user_new']
    assert store.get_notes('user_new', **PLACE)['data'] == board(memo(text='before sync'))
    # 이미 배운 DB 는 그대로 — 다음 동기화가 다른 주인 노트를 끌어오지 않는다
    insert_raw(store.encode(board(memo(text='other'))), owner='acct:new@example.test', dir='other')
    ingest._ingest_core({'email': 'local', 'creator_uid': 'user_new'}, [job], None, None)
    assert sorted(row[0] for row in stored()) == ['acct:new@example.test', 'user_new']


def test_new_schema_and_migration_only(notebook_db, tmp_path):
    from app.db_migrations import _migrate
    with closing(sqlite3.connect(tmp_path / 'schema.db')) as conn:
        conn.executescript(db.SCHEMA_PATH.read_text(encoding='utf-8'))
        assert conn.execute('SELECT * FROM asset_graph_note').fetchall() == []
    with db.get_connection() as conn:
        conn.execute('DROP TABLE asset_graph_note')
        _migrate(conn)
        _migrate(conn)
        assert conn.execute('SELECT * FROM asset_graph_note').fetchall() == []
