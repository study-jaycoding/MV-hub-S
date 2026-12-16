"""Project detail export: isolated databases and stored organization snapshots only."""
import json
import sqlite3
import time
from datetime import datetime, timezone
from email.message import Message
from io import BytesIO
from urllib.error import URLError

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from app import db, manage_db
from app.repo import hf_org_usage as repo
from app.routers import _proxy, manage
from app.services.hf_org_usage_key import hashed
from hf_org_usage_fake import ORG, world
from test_hf_org_usage_quota import AT, START, api_row, fact, store_day, usage_world
from test_manage_my_usage import _account, auth_on

TODAY = START + repo.DAY_MS
HOUR = 3_600_000
PATH = '/api/manage/usage-detail-export'
HF = {'duration_seconds', 'result_count', 'hf_source', 'hf_charged', 'hf_refunded', 'hf_net', 'hf_basis'}
LEGACY = ('date created_local user_email user_id user_name workspace_name project_id project_name '
          'folder_path model output_type status credits credit_basis elapsed_seconds started_local '
          'completed_local is_final is_shared is_deleted job_id').split()


def iso(stamp):
    return datetime.fromtimestamp(stamp / 1000, timezone.utc).isoformat()


def export(*, member=False, **filters):
    request = _account('a@x', 'uid-a') if member else _account('admin@x', 'admin', 'admin')
    with auth_on():
        return manage.usage_detail_export(request, include_hf=True, **filters)['rows']


def amounts(row):
    return row['hf_charged'], row['hf_refunded'], row['hf_net']


def by_job(**filters):
    return {r['job_id']: r['hf_basis'] for r in export(**filters)}


def test_applied_sums_distinct_api_rows(usage_world):
    store_day(TODAY, [
        api_row('first', generation_id='job-f', charged_c=10, refunded_c=1, credits_c=10),
        api_row('second', generation_id='job-f', charged_c=20, refunded_c=0, credits_c=20),
        api_row('extra', type='unknown', generation_id='job-f', credits_c=999),
    ])
    fact(real_credits=12.345, project_id='p')
    row, = export(project_id='p', model='model')
    assert (row['hf_source'], row['hf_basis'], row['credits']) == ('mv', 'applied', 12.345)
    assert amounts(row) == (.3, .01, .3)  # net comes from credits_c, not subtraction


def test_refund_zero_and_signed_net(usage_world):
    store_day(TODAY, [
        api_row('refund', generation_id='refund', charged_c=125, refunded_c=125, credits_c=0),
        api_row('free', generation_id='free', charged_c=0, refunded_c=0, credits_c=0),
        api_row('signed', generation_id='signed', charged_c=0, refunded_c=-5, credits_c=-5),
    ])
    for job in ('refund', 'free', 'signed', 'absent'):
        fact(job, job=job)
    assert {r['job_id']: amounts(r) for r in export()} == {
        'refund': (1.25, 1.25, 0), 'free': (0, 0, 0), 'signed': (0, -.05, -.05),
        'absent': (None, None, None),
    }


def test_fact_columns_and_dashboard_totals_unchanged(usage_world):
    fact(real_credits=0, elapsed_seconds=2.345, duration_seconds=6, result_count=2, project_id='p')
    fact('b', job='j', email='b@x', est_credits=.005, status='failed', is_deleted=True)
    fact('c', job=None, est_credits=None, created_at=None, is_deleted=True)
    store_day(TODAY, [api_row(), api_row('match', generation_id='job-f')])
    before = manage_db.team_overview()['totals']
    rows = export()
    assert [(r['duration_seconds'], r['result_count']) for r in rows if r['project_id'] == 'p'] == [(6, 2)]
    mv = [{k: v for k, v in row.items() if k not in HF} for row in rows if row['hf_source'] == 'mv']
    assert mv == manage_db.team_usage_detail_export()
    assert len(mv) == before['count'] == 3
    assert sum(r['credits'] for r in mv) == before['credits'] == .005
    assert manage_db.team_overview()['totals'] == before
    assert rows[-1]['date'] is None and rows[-1]['hf_basis'] == 'unavailable'


@pytest.mark.parametrize('variant', [
    'no_config', 'no_org', 'disabled', 'paused', 'before_api', 'missing', 'version', 'contract',
    'incomplete', 'actual_start', 'end', 'stale', 'exact', 'other_org', 'mismatch', 'duplicate',
])
def test_unavailable_day_variants(usage_world, variant):
    day = 1769958000000 - repo.DAY_MS if variant == 'before_api' else TODAY
    fact(created_at=iso(day + 1))
    if variant != 'missing':
        store_day(day, [api_row(start=day + 1)], kind='exact' if variant == 'exact' else 'day',
                  version=int(variant != 'version'), complete=int(variant != 'incomplete'),
                  actual_start=day + 1 if variant == 'actual_start' else day,
                  end=AT - HOUR - 1 if variant == 'stale' else None)
    with manage_db.get_connection() as conn:
        if variant == 'no_config':
            conn.execute("DELETE FROM hf_org_usage_config")
        elif variant in ('disabled', 'paused', 'no_org'):
            conn.execute("UPDATE hf_org_usage_config SET enabled=?,restore_paused=?,org_id=?",
                         (int(variant != 'disabled'), int(variant == 'paused'), None if variant == 'no_org' else ORG))
        elif variant == 'other_org':
            conn.execute("UPDATE hf_org_usage_window SET org_id='other'")
        elif variant == 'contract':
            conn.execute("UPDATE hf_org_usage_window SET contract_version=2")
        elif variant == 'end':
            conn.execute("UPDATE hf_org_usage_window SET end_ms=end_ms-1")
        elif variant in ('duplicate', 'mismatch'):
            repo.save_check(conn, ORG, day - 1, day + 1, variant, None, {}, None)
    row, = export()
    assert row['hf_basis'] == 'unavailable' and amounts(row) == (None, None, None)


def test_daily_coverage_is_independent_and_duplicates_precede_filters(usage_world):
    store_day(START - repo.DAY_MS, [api_row('ok', generation_id='ok', start=START - 1)])
    store_day(START, [api_row('dup', start=START, workspace_id='other', actor_user_id='uid-b')])
    store_day(TODAY, [api_row('dup', generation_id='today')])
    for job, stamp in [('ok', START - 1), ('yesterday', START), ('today', TODAY)]:
        fact(job, job=job, created_at=iso(stamp))
    assert by_job(workspace_id='ws', creator_uid='uid-a') == {
        'ok': 'applied', 'yesterday': 'unavailable', 'today': 'unavailable'}
    assert by_job(date_from='2026-11-17') == {'today': 'applied'}


def test_pending_coverage_and_hour_boundary(usage_world):
    store_day(TODAY, end=AT - HOUR)
    for job, delta in [('before', -1), ('equal', 0), ('after', 1), ('now', HOUR), ('future', HOUR + 1)]:
        fact(job, job=job, created_at=iso(AT - HOUR + delta))
    for status in ('failed', 'nsfw'):
        fact(status, job=status, status=status)
    assert by_job() == {'before': 'not_found', 'equal': 'pending', 'after': 'pending',
                        'now': 'pending', 'future': 'unavailable', 'failed': 'not_found', 'nsfw': 'not_found'}
    with manage_db.get_connection() as conn:
        conn.execute("UPDATE hf_org_usage_window SET actual_end_ms=actual_end_ms+1")
    assert by_job()['equal'] == 'not_found' and by_job()['after'] == 'pending'


@pytest.mark.parametrize('extra,expected', [(0, 'pending'), (1, 'unavailable')])
def test_midnight_first_day_and_closed_tail(usage_world, monkeypatch, extra, expected):
    monkeypatch.setattr(repo, 'now_ms', lambda: TODAY + HOUR // 2 + extra)
    store_day(START, end=TODAY - HOUR // 2)
    fact('last', job='last', created_at=iso(TODAY - 1))
    fact('first', job='first', created_at=iso(TODAY))
    assert by_job() == {'last': expected, 'first': 'unavailable'}


def test_empty_success_and_missing_job(usage_world):
    first = 1769958000000
    store_day(first)
    store_day(TODAY, end=AT - HOUR)
    fact('first', job='first', created_at=iso(first))
    fact('empty', job='empty', age=90)
    fact('no-job', job=None)
    fact('deleted', job='deleted', created_at=None, is_deleted=True)
    assert by_job() == {'first': 'not_found', 'empty': 'not_found', None: 'not_found', 'deleted': 'unavailable'}


def test_same_owner_duplicate_has_one_canonical_amount(usage_world):
    store_day(TODAY, [api_row(generation_id='same')])
    # Ingest normally coalesces these, but the DB does not enforce job uniqueness.
    fact('a', job='same', project_name='alpha', project_id='p1')
    fact('b', job='other', project_name='Beta', project_id='p2')
    with manage_db.get_connection() as conn:
        conn.execute("UPDATE team_generation_fact SET job_id='same'")
    first, second = export()
    assert (first['project_id'], first['hf_basis'], amounts(first)) == ('p1', 'applied', (1.5, .25, 1.25))
    assert second['hf_basis'] == 'duplicate' and amounts(second) == (None, None, None)
    assert export(project_id='p2') == [second]


def test_same_owner_same_job_never_pays_two_spaces(usage_world):
    store_day(TODAY, [api_row('a', generation_id='same'),
                      api_row('b', generation_id='same', workspace_id='other', credits_c=9900)])
    fact('a', job='same', age=30)
    fact('b', job='copy', age=10, workspace_id='other')
    with manage_db.get_connection() as conn:
        conn.execute("UPDATE team_generation_fact SET job_id='same'")
    first, second = export()
    assert (first['hf_basis'], first['hf_net']) == ('applied', 1.25)
    assert (second['hf_basis'], second['hf_net']) == ('duplicate', None)
    assert export(workspace_id='other') == [second]


def test_cross_account_job_never_copies_amount(usage_world):
    store_day(TODAY, [api_row(generation_id='same', actor_user_id='uid-b')], end=AT - HOUR)
    for email in ('a@x', 'b@x'):
        fact('a', job='same', email=email)
        fact('b', job='ambiguous', email=email)
    rows = export()
    assert [(r['user_email'], r['job_id'], r['hf_net']) for r in rows if r['hf_basis'] == 'applied'] == [
        ('b@x', 'same', 1.25)]
    assert len(rows) == 4 and sum(r['hf_basis'] == 'not_found' for r in rows) == 3
    assert all(amounts(r) == (None, None, None) for r in export(member=True))


@pytest.mark.parametrize('variant', ['other', 'mixed', 'conflict', 'duplicate', 'rejected', 'synthetic', 'email'])
def test_actor_mismatch_and_conflict_do_not_disclose(usage_world, variant):
    actor = {'other': 'uid-b', 'synthetic': 'acct:a@x'}.get(variant, 'uid-a')
    api = [api_row(generation_id='job-f', actor_user_id=actor, actor_email='private@x')]
    if variant == 'mixed':
        api.append(api_row('second', generation_id='job-f', actor_user_id='uid-b'))
    store_day(TODAY, api, end=AT - HOUR)
    fact()
    with db.get_connection() as conn:
        if variant == 'duplicate':
            conn.execute("UPDATE account SET creator_uid='uid-a' WHERE email='b@x'")
        elif variant == 'rejected':
            conn.execute("UPDATE account SET status='rejected' WHERE email='a@x'")
        elif variant == 'synthetic':
            conn.execute("UPDATE account SET creator_uid=? WHERE email='a@x'", (actor,))
    with manage_db.get_connection() as conn:
        if variant == 'conflict':
            conn.execute("INSERT INTO hf_org_identity_link(org_id,actor_user_id,state) VALUES(?,?,'conflict')",
                         (ORG, actor))
        elif variant == 'synthetic':
            conn.execute("UPDATE team_generation_fact SET creator_uid=?", (actor,))
        elif variant == 'email':
            conn.execute("UPDATE team_generation_fact SET account_email='wrong@x'")
    row, = export()
    assert row['hf_basis'] == 'not_found' and amounts(row) == (None, None, None)
    assert all(secret not in json.dumps(row) for secret in ('private@x', 'uid-b', 'b@x'))
    assert export(member=True) == ([] if variant in ('synthetic', 'email') else [row])


def test_cross_space_and_period_do_not_move_amount(usage_world):
    store_day(START, [api_row('old', start=TODAY - 1, generation_id='old')])
    store_day(TODAY, [api_row('elsewhere', generation_id='space', workspace_id='other'),
                      api_row('later', generation_id='later', start=AT - 1)], end=AT - HOUR)
    store_day(TODAY, [api_row('ignored', generation_id='exact')], kind='exact')
    for name in ('space', 'old', 'later', 'exact'):
        fact(name, job=name)
    assert by_job(date_from='2026-11-17', workspace_id='ws', time_to='2026-11-17T11:59:58') == {
        'space': 'not_found', 'old': 'not_found', 'later': 'not_found', 'exact': 'pending'}
    assert by_job() == {'space': 'not_found', 'old': 'applied', 'later': 'applied', 'exact': 'pending'}
    assert export(workspace_id='other') == []
    assert export(date_to='2026-11-16') == []


def test_api_only_generation_and_charge_sources(usage_world):
    store_day(TODAY, [
        api_row('b', surface='claude_code', model='raw', model_name='Display', generation_id='cc'),
        api_row('a', surface=None, model='raw', generation_id='web', output_type='image', status='done'),
        api_row('c', surface='mcp', generation_id='mcp'),
        api_row('d', surface='other_surface', generation_id=None),
        api_row('e', type='charge', generation_id='job-f'),
        api_row('f', type='future'),
    ])
    fact(created_at=iso(AT - 1000))
    rows = export()
    assert [r['hf_source'] for r in rows] == ['mv', 'web', 'claude_code', 'mcp', 'other', 'charge']
    assert [r['job_id'] for r in rows] == ['job-f', 'web', 'cc', 'mcp', None, None]
    assert [r['model'] for r in rows[1:3]] == ['raw', 'Display']
    assert (rows[1]['output_type'], rows[1]['status'], rows[1]['workspace_name']) == ('image', 'done', 'Space')
    for r in rows[1:]:
        assert (r['user_name'], r['user_email'], r['user_id']) == ('a', 'a@x', 'uid-a')
        assert r['hf_basis'] == 'applied' and amounts(r) == (1.5, .25, 1.25)
        assert all(r[key] is None for key in (
            'project_name', 'project_id', 'folder_path', 'credits', 'credit_basis', 'elapsed_seconds',
            'duration_seconds', 'result_count', 'started_local', 'completed_local', 'is_final', 'is_shared', 'is_deleted'))


def test_filtered_fact_is_not_api_only(usage_world):
    store_day(TODAY, [api_row(generation_id='job-f')])
    fact(email='b@x', created_at=iso(START), workspace_id='other')
    for filters in [dict(member=True), dict(creator_uid='uid-a'), dict(account_email='a@x'),
                    dict(date_from='2026-11-17'), dict(workspace_id='ws')]:
        assert export(**filters) == []


def test_api_only_has_no_screen_limit(usage_world):
    store_day(TODAY, [api_row(str(i), generation_id=str(i)) for i in range(1001)])
    rows = export(member=True)
    assert len(rows) == 1001
    assert [r['job_id'] for r in rows] == sorted(str(i) for i in range(1001))


@pytest.mark.parametrize('filters', [
    dict(project_id='p'), dict(project_id='__none__'), dict(model='model'), dict(creator_uid='__none__'),
])
def test_api_only_project_model_and_none_filters(usage_world, filters):
    store_day(TODAY, [api_row(model='model'), api_row('charge', type='charge')])
    assert not export(**filters)


def test_api_only_kst_date_and_second_filters(usage_world):
    store_day(START, [api_row('y', start=TODAY - 1, generation_id='y')])
    store_day(TODAY, [api_row(str(i), start=TODAY + i, generation_id=str(i)) for i in (0, 999, 1000)])
    rows = export(date_from='2026-11-17', time_from='2026-11-17T00:00:00', time_to='2026-11-17T00:00:00')
    assert [r['job_id'] for r in rows] == ['0', '999']
    assert rows[0]['date'] == '2026-11-17' and rows[1]['created_local'] == '2026-11-17 00:00:00'
    assert list(by_job(date_to='2026-11-16')) == ['y']
    assert list(by_job(time_from='2026-11-17T00:00:01')) == ['1000']
    assert not export(date_from='2026-11-17', time_to='2026-11-16T23:59:59')
    assert not export(date_to='invalid')


def test_api_only_group_account_and_creator_filters(usage_world):
    store_day(TODAY, [api_row('a', generation_id='a'), api_row('b', actor_user_id='uid-b', generation_id='b'),
                      api_row('orphan', actor_user_id='unknown')])
    fact()
    group = dict(workspace_id='ws', group_id='g')
    assert set(by_job(**group)) == {'a', 'b', 'job-f'}
    assert list(by_job(**group, creator_uid='uid-b')) == ['b']
    assert list(by_job(**group, account_email='B@x')) == ['b']
    assert not export(**group, account_email='missing@x')
    assert not export(**group, creator_uid='uid-b', account_email='a@x')
    for space, code in [(None, 400), ('other', 404)]:
        with pytest.raises(HTTPException) as error:
            export(workspace_id=space, group_id='g')
        assert error.value.status_code == code


def test_member_scope_and_workspace_membership(usage_world):
    store_day(TODAY, [
        api_row('mine', generation_id='mine'), api_row('my-api', generation_id='my-api'),
        api_row('other', generation_id='past', workspace_id='other', credits_c=777),
        api_row('hidden', generation_id='hidden', workspace_id='other'),
        api_row('b', generation_id='job-b', actor_user_id='uid-b'),
        api_row('orphan', actor_user_id='unlinked'), api_row('charge', type='charge', actor_user_id='uid-b'),
    ])
    fact('mine', job='mine')
    fact('past', job='past', workspace_id='other')
    fact('b', job='job-b', email='b@x')
    with db.get_connection() as conn:
        conn.execute("UPDATE workspace_member SET is_available=0 WHERE workspace_id='other' AND account_email='a@x'")
    rows = export(member=True, account_email='b@x', creator_uid='uid-b', group_id='foreign')
    assert {r['job_id']: r['hf_basis'] for r in rows} == {
        'mine': 'applied', 'my-api': 'applied', 'past': 'unavailable'}
    assert all(r['user_id'] == 'uid-a' and r['user_email'] == 'a@x' for r in rows)
    assert all(v not in json.dumps(rows) for v in ('7.77', 'b@x', 'uid-b', 'hidden', 'unlinked'))
    past, = export(member=True, workspace_id='other')
    assert amounts(past) == (None, None, None)
    with auth_on():
        assert manage.usage_detail_export(_account('a@x', 'uid-b'), include_hf=True)['rows'] == []


def test_unlinked_actor_is_redacted(usage_world):
    store_day(TODAY, [api_row(actor_user_id='private-id', actor_email='private@x')])
    row, = export()
    assert row['user_name'] == '미연결 #' + hashed(ORG + ':private-id')
    assert row['user_email'] is None and row['user_id'] is None
    assert 'private' not in json.dumps(row)
    assert not export(creator_uid='private-id') and not export(account_email='private@x')
    assert not export(member=True)


def test_auth_off_direct_has_no_org_usage(usage_world, monkeypatch):
    fact()
    store_day(TODAY, [api_row(), api_row('mine', generation_id='job-f')])
    monkeypatch.setattr(manage, 'AUTH_ENABLED', False)
    monkeypatch.setattr(repo, 'read_config', lambda *_: pytest.fail('unexpected org read'))
    row, = manage.usage_detail_export(_account('a@x', 'uid-a', 'admin'), include_hf=True)['rows']
    assert row['hf_basis'] == 'unavailable' and amounts(row) == (None, None, None)
    assert {k: v for k, v in row.items() if k not in HF} == manage_db.team_usage_detail_export()[0]


@pytest.mark.parametrize('middleware', [True, False])
def test_proxy_relays_filters_and_never_enriches_locally(monkeypatch, middleware):
    app = FastAPI()
    if middleware:
        app.middleware('http')(_proxy.data_proxy_middleware)
    app.include_router(manage.router)
    monkeypatch.setattr(_proxy, 'proxying', lambda: True)
    monkeypatch.setattr(_proxy, 'base_url', lambda: 'https://fixture.invalid')
    monkeypatch.setattr(_proxy, 'token', lambda: 'test-user')
    monkeypatch.setattr(manage, '_usage_viewer', lambda *_: pytest.fail('local lookup'))
    monkeypatch.setattr(repo, 'usage_detail_export_with_hf', lambda **kw: pytest.fail('local assembly'))
    path = PATH + '?include_hf=1&workspace_id=ws&account_email=a%40x'
    calls = []

    def respond(req, timeout):
        calls.append((req.full_url, req.get_header('Authorization')))
        if len(calls) == 2:
            raise URLError('offline')
        response = BytesIO(b'{"rows":[{"project_id":"old-server"}]}')
        response.status, response.headers = 200, Message()
        response.headers['Content-Type'] = 'application/json'
        return response

    monkeypatch.setattr(_proxy, '_open', respond)
    with TestClient(app) as client:
        assert client.get(path).json() == {'rows': [{'project_id': 'old-server'}]}
        assert client.get(path).status_code == 502
    assert calls == [('https://fixture.invalid' + path, 'Bearer test-user')] * 2


def test_legacy_request_returns_original_rows(usage_world):
    fact('z', job='z', project_name='Z')
    fact('a', job='a', project_name='a')
    fact('last', job='last', created_at=None, is_deleted=True)
    store_day(TODAY, [api_row()])
    app = FastAPI()
    app.include_router(manage.router)
    expected = []
    for job, project in [('a', 'a'), ('z', 'Z'), ('last', None)]:
        deleted = job == 'last'
        expected.append(dict.fromkeys(LEGACY))
        expected[-1].update(date=None if deleted else '2026-11-17',
                            created_local=None if deleted else '2026-11-17 11:50:00',
                            user_email='a@x', user_id='uid-a', project_name=project, model='model',
                            status='done', credits=2.0, credit_basis='est', is_final=0, is_shared=0,
                            is_deleted=int(deleted), job_id=job)
    assert manage_db.team_usage_detail_export() == expected
    raw = json.dumps({'rows': expected}, separators=(',', ':'), ensure_ascii=False).encode()
    with TestClient(app) as client:
        assert client.get(PATH).content == client.get(PATH + '?include_hf=false').content == raw


def test_export_allowlist_and_no_usage_writes(usage_world, monkeypatch):
    fact()
    store_day(TODAY, [api_row(error_code='private-error'), api_row('mv', generation_id='job-f')])
    connections = []
    original = sqlite3.connect

    def trace(*args, **kwargs):
        conn = original(*args, **kwargs)
        queries = []
        connections.append(queries)
        conn.set_trace_callback(queries.append)
        return conn

    monkeypatch.setattr(sqlite3, 'connect', trace)
    rows = export()
    assert len(rows) == 2 and all(set(r) == set(LEGACY) | HF for r in rows)
    assert all(value not in json.dumps(rows) for value in ('private-error', 'unlinked@example.test', ORG))
    snapshots = [q for q in connections if any('FROM team_generation_fact' in sql for sql in q)]
    assert len(snapshots) == 1
    queries, = snapshots
    assert queries.count('BEGIN') == 1
    assert all(any(table in sql for sql in queries[queries.index('BEGIN') + 1:]) for table in (
        'team_generation_fact', 'hf_org_usage_config', 'hf_org_usage_window', 'hf_org_usage_check',
        'hf_org_usage_row', 'hf_org_identity_link'))
    assert not any(sql.lstrip().upper().startswith(('INSERT', 'UPDATE', 'DELETE', 'REPLACE'))
                   for q in connections for sql in q)


def test_export_13000_rows_query_scaling(usage_world, monkeypatch, record_property):
    count = 13_000
    people = 100
    with db.get_connection() as conn:
        conn.executemany("INSERT INTO account(email,password_hash,creator_uid,status) VALUES(?,'h',?,'approved')",
                         [(f'{i}@x', f'u{i}') for i in range(people)])
    with manage_db.get_connection() as conn:
        conn.executemany(
            "INSERT INTO team_generation_fact(id,local_gen_id,account_email,creator_uid,job_id,workspace_scope,"
            "workspace_id,created_at) VALUES(?,?,?,?,?,'team','ws',?)",
            [(str(i), str(i), f'{i % people}@x', f'u{i % people}', f'j{i}', iso(TODAY + i)) for i in range(count)])
    store_day(TODAY, [api_row(str(i), generation_id=f'j{i}', actor_user_id=f'u{i % people}', credits_c=1)
                      for i in range(count)])
    statements = []
    original = sqlite3.connect

    def trace(*args, **kwargs):
        conn = original(*args, **kwargs)
        conn.set_trace_callback(statements.append)
        return conn

    monkeypatch.setattr(sqlite3, 'connect', trace)
    started = time.perf_counter()
    rows = export(workspace_id='ws')
    elapsed = time.perf_counter() - started
    size = len(json.dumps(rows).encode())
    selects = [q for q in statements if q.lstrip().upper().startswith(('SELECT', 'WITH'))]
    record_property('seconds', elapsed)
    record_property('selects', len(selects))
    record_property('bytes', size)
    print(f'13000 facts, {people} people: {len(selects)} SELECTs, {elapsed:.3f}s, {size} bytes')
    assert len(rows) == count and [r['job_id'] for r in rows] == [f'j{i}' for i in range(count)]
    assert all(r['hf_net'] == .01 and r['hf_basis'] == 'applied' for r in rows)
    assert 0 < size < 12_000_000 and elapsed < 10
    assert len(selects) <= 60  # 2 x 17 candidate batches plus fixed reads across both DBs
    for index, expected in [('idx_tgf_job', 17), ('idx_hf_org_generation', 17), ('idx_hf_org_workspace_actor', 1)]:
        assert sum(index in q for q in selects) == expected
