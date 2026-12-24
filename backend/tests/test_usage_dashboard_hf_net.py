"""격리 DB의 동일한 성공본으로 카드와 사용량 세 조회를 비교한다."""
import json
import os
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from statistics import median
from time import perf_counter

import pytest

from app import db, manage_db
from app.repo import hf_org_usage as repo
from app.repo import manage_credit_plan as plan
from app.repo.manage_member_table import member_table
from app.repo.manage_quota import my_quota
from app.routers import manage
from hf_org_usage_fake import ORG, world
from test_hf_org_usage_quota import AT, START, api_row, fact, read, store_day, usage_world
from test_manage_my_usage import _account, auth_on

TODAY = START + repo.DAY_MS
ADMIN = _account('admin@x', 'admin', 'admin')
ME = _account('a@x', 'uid-a')
SCOPE = dict(workspace_id='ws', date_from='2026-11-17', date_to='2026-11-17')


def reports(request=ADMIN, **filters):
    with auth_on():
        return (manage.team_overview(request, **filters), manage.team_timeseries(request, **filters),
                manage.usage_export(request, **filters))


def check_totals(results, expected):
    overview, trend, export = results
    assert overview['totals']['credits'] == pytest.approx(expected)
    for key in ('by_worker', 'by_project', 'matrix', 'by_model', 'by_output_type', 'worker_models',
                'project_models', 'output_models', 'folder_efficiency', 'worker_folders'):
        assert sum(r['credits'] for r in overview[key]) == pytest.approx(expected), key
    for worker in overview['by_worker']:  # 멤버 표의 나눈 막대 — 조각의 합 = 그 사람
        own = [r['credits'] for r in overview['worker_folders'] if r['creator_uid'] == worker['creator_uid']]
        assert sum(own) == pytest.approx(worker['credits'])
    for row in overview['folder_efficiency']:
        for key in ('shared_count', 'final_count'):
            assert sum(m[key] for m in row['models']) == row[key]
    assert sum(r['credits'] for r in trend['buckets']) == pytest.approx(expected)
    assert sum(r['credits_used'] for r in export['rows']) == pytest.approx(expected)
    for bucket in trend['buckets']:  # 칸마다 모델별 몫의 합 = 그 칸
        assert sum(m['credits'] for m in bucket['models']) == pytest.approx(bucket['credits'])
        assert sum(m['count'] for m in bucket['models']) == bucket['count']
    shares = {}
    for m in (m for bucket in trend['buckets'] for m in bucket['models']):
        shares[m['model']] = shares.get(m['model'], 0) + m['credits']
    totals = {}
    for m in overview['by_model']:
        totals[m['model']] = totals.get(m['model'], 0) + m['credits']
    assert shares == pytest.approx(totals)


def test_dashboard_matches_card(usage_world):
    for day in range(16):
        store_day(TODAY - (day + 1) * repo.DAY_MS)
    store_day(TODAY, [
        api_row('refund', generation_id='job-f', credits_c=15),
        api_row('extra', type='charge', generation_id=None, model='raw', credits_c=125),
        api_row('other', actor_user_id='uid-b', credits_c=-10),
    ])
    fact(real_credits=9, project_id='p', folder_path='e/s', output_type='video')
    fact('pending', job='pending', age=3, real_credits=2)
    card = plan.plan_view('ws')
    pool = card['pool']['used_month']
    assert pool == 3.3
    results = reports(workspace_id='ws', date_from=card['cycle_start'], date_to=card['cycle_end'])
    assert results[0]['totals']['credits'] == pool
    check_totals(results, pool)
    week = dict(workspace_id='ws', date_from='2026-11-16', date_to='2026-11-22')
    check_totals(reports(**week, group_id='g'), card['groups'][0]['used_period'])
    person = next(m for m in card['members'] if m['creator_uid'] == 'uid-a')
    check_totals(reports(**week, creator_uid='uid-a'), person['used_period'])
    check_totals(reports(**SCOPE, model='raw'), 1.25)
    check_totals(reports(**SCOPE, project_id='p'), .15)
    assert manage_db.team_overview(**SCOPE)['totals']['credits'] == 11


def test_bucket_total_has_no_float_tail(usage_world):
    store_day(TODAY, [api_row('a', model='m1', credits_c=10), api_row('b', model='m2', credits_c=20)])
    with auth_on():
        bucket, = manage.team_timeseries(ADMIN, **SCOPE)['buckets']
    assert bucket['credits'] == .3
    assert [(m['model'], m['credits']) for m in bucket['models']] == [('m2', .2), ('m1', .1)]


def test_bucket_total_keeps_small_decimals(usage_world):
    fact(real_credits=1.2345678, model='m1')
    fact('b', job='b', real_credits=.0000001, model='m2')
    with auth_on():
        bucket, = manage.team_timeseries(ADMIN, **SCOPE)['buckets']
    assert bucket['credits'] == 1.2345679


@pytest.mark.parametrize('reason', ['missing', 'stale', 'duplicate', 'mismatch', 'paused', 'disabled', 'unset'])
def test_fallback_for_whole_period(usage_world, reason):
    if reason != 'missing':
        store_day(START, [api_row('same', workspace_id='other')] if reason == 'duplicate' else [])
    store_day(TODAY, [api_row('same')], end=AT-3600001 if reason == 'stale' else AT)
    fact(real_credits=9)
    with manage_db.get_connection() as conn:
        if reason == 'mismatch':
            repo.save_check(conn, ORG, START, START+1, 'mismatch', None, {}, None)
        elif reason in ('paused', 'disabled', 'unset'):
            conn.execute('UPDATE hf_org_usage_config SET enabled=?,restore_paused=?,org_id=?',
                         (reason != 'disabled', reason == 'paused', None if reason == 'unset' else ORG))
    card = read(None, START, TODAY+repo.DAY_MS)
    assert card['basis'] == 'facts'
    results = reports(**dict(SCOPE, date_from='2026-11-16'))
    check_totals(results, card['used'])
    assert all(r['credit_basis'] == 'facts' for r in results)


def test_pending_and_time_filter(usage_world):
    store_day(TODAY, [api_row(start=AT-1, credits_c=20)], end=AT-3600000)
    for age in (60, 61, 59):
        fact(str(age), job=str(age), age=age, real_credits=0 if age == 59 else 3)
    fact('failed', job='failed', status='failed')
    fact('future', job='future', age=-1)
    card = read(None, TODAY)
    assert card['used'] == 3.2
    check_totals(reports(**SCOPE), card['used'])
    check_totals(reports(**SCOPE, time_from='2026-11-17T11:59:59', time_to='2026-11-17T11:59:59'), .2)


def test_empty_success_and_duplicate_pending(usage_world):
    store_day(TODAY)
    fact(real_credits=3, age=30)
    fact('duplicate', job='duplicate', real_credits=9, age=10)
    fact('old', job='old', age=61)
    with manage_db.get_connection() as conn:
        conn.execute("UPDATE team_generation_fact SET job_id='job-f' WHERE job_id='duplicate'")
    card = read(None, TODAY, TODAY + repo.DAY_MS)
    assert card['pending_count'] == 1
    check_totals(reports(**SCOPE), card['used'])


def test_api_only_actor_in_unassigned_and_missing_identity(usage_world):
    with db.get_connection() as conn:
        conn.execute("INSERT INTO creator(uid,name) VALUES('uid-c','c')")
        conn.execute("INSERT INTO account(email,password_hash,status,creator_uid) VALUES('c@x','h','approved','uid-c')")
    store_day(TODAY, [api_row(actor_user_id='uid-c', start=1, type='new', model='raw', credits_c=-50)])
    results = reports(**SCOPE, group_id='__none__', model='raw')
    check_totals(results, -.5)
    assert results[0]['totals']['count'] == results[0]['totals']['workers'] == 0
    assert results[2]['rows'][0]['jobs'] == 0
    check_totals(reports(**SCOPE, creator_uid='uid-c'), -.5)
    check_totals(reports(**SCOPE, time_from='2026-11-17T00:00:00'), 0)
    check_totals(reports(_account('a@x', None), **SCOPE), 0)


def test_midnight_and_period_split(usage_world, monkeypatch):
    monkeypatch.setattr(repo, 'now_ms', lambda: TODAY+300000)
    store_day(START, [api_row(start=TODAY-360000, generation_id='job-f')], end=TODAY-300000)
    fact(real_credits=9, created_at='2026-11-17T00:01:00+09:00')
    span = dict(SCOPE, date_from='2026-11-16')
    assert read(None, START)['used'] == 1.25
    assert read(None, TODAY)['used'] == 9
    check_totals(reports(**span), 1.25)
    check_totals(reports(**SCOPE), 9)
    with auth_on():
        for period in ('day', 'week', 'month'):
            graph = manage.team_timeseries(ADMIN, **span, credit_period=period)
            assert [r['credits'] for r in graph['buckets']] == [1.25, 0]
    with db.get_connection() as conn:
        conn.execute('UPDATE workspace_credit_plan SET topup_day=17')
    overview, trend, export = reports(**span)
    check_totals((overview, trend, export), 1.25)
    assert overview['credit_basis'] == 'mixed'


def test_old_gap_and_new_cycle(usage_world):
    with db.get_connection() as conn:
        conn.execute('UPDATE workspace_credit_plan SET topup_day=17')
    fact('old', job='old', created_at='2026-01-01T12:00:00Z', real_credits=7)
    fact(real_credits=9, created_at='2026-11-16T23:59:00+09:00', project_id='p')
    store_day(TODAY, [api_row(generation_id='job-f', start=TODAY+5000)])
    results = reports(workspace_id='ws')
    check_totals(results, 8.25)
    assert [r['credits'] for r in results[1]['buckets']] == [7, 0, 1.25]
    check_totals(reports(workspace_id='ws', project_id='p'), 1.25)
    check_totals(reports(), 16)


def test_member_and_unlinked_are_isolated(usage_world, monkeypatch):
    store_day(TODAY, [
        api_row('mine', model='raw'), api_row('other', workspace_id='other', credits_c=777),
        api_row('theirs', actor_user_id='uid-b', model='hidden', credits_c=111),
        api_row('private', actor_user_id='private', actor_email='private@x', generation_id='job-f', credits_c=250),
    ])
    fact(project_id='p', real_credits=9)
    with db.get_connection() as conn:
        conn.execute("UPDATE workspace_member SET is_available=0 WHERE workspace_id='other'")
    all_rows = reports(**SCOPE)
    check_totals(all_rows, 4.86)
    assert 'private' not in json.dumps(all_rows)
    assert any(r['user_email'] is None and r['user_id'] is None for r in all_rows[2]['rows'])
    check_totals(reports(**SCOPE, project_id='p'), 0)
    mine = reports(ME, date_from='2026-11-17', creator_uid='uid-b', group_id='no')
    check_totals(mine, 1.25)
    assert all(s not in json.dumps(mine) for s in ('uid-b', 'b@x', 'hidden', '7.77', 'private'))
    check_totals(reports(ME, **dict(SCOPE, workspace_id='other')), 0)
    check_totals(reports(_account('a@x', 'uid-b'), **SCOPE), 0)
    check_totals(reports(**SCOPE, account_email='a@x', creator_uid='uid-b'), 0)
    monkeypatch.setattr(manage, 'AUTH_ENABLED', False)
    monkeypatch.setattr(repo, 'read_config', lambda *_: pytest.fail('unexpected org read'))
    check_totals([fn(ADMIN, **SCOPE) for fn in (manage.team_overview, manage.team_timeseries, manage.usage_export)], 9)


def test_identity_fallback_and_old_account(usage_world):
    store_day(TODAY, [api_row('a'), api_row('b', actor_user_id='uid-b', credits_c=777)])
    fact(real_credits=9)
    fact('b', email='b@x', job='b', real_credits=5)
    with manage_db.get_connection() as conn:
        conn.execute("UPDATE team_generation_fact SET creator_uid='acct:a@x' WHERE account_email='a@x'")
        conn.execute("INSERT INTO hf_org_identity_link(org_id,actor_user_id,state) VALUES(?,'uid-b','conflict')", (ORG,))
    check_totals(reports(**SCOPE), 9.02)
    group = reports(**SCOPE, group_id='g')
    check_totals(group, read('a@x', TODAY)['used'] + read('b@x', TODAY)['used'])
    assert group[0]['credit_basis'] == 'mixed'
    assert {r['creator_uid'] for r in group[0]['by_worker']} == {'uid-a', 'uid-b'}
    assert reports(**SCOPE, creator_uid='uid-a')[0]['totals']['count'] == 1
    assert reports(ME, **SCOPE)[0]['totals']['count'] == 0


def test_representative_and_outside(usage_world):
    store_day(TODAY, [
        api_row('r1', generation_id='job-f', credits_c=0),
        api_row('r2', generation_id='job-f', credits_c=45),
        api_row('other', type='future', generation_id='job-f', model='raw', credits_c=-50),
    ])
    fact('second', job='second', age=1, project_id='b', model='later')
    fact('first', age=5, project_id='a', model='earlier')
    with manage_db.get_connection() as conn:
        conn.execute("UPDATE team_generation_fact SET job_id='job-f' WHERE job_id='second'")
    results = reports(**SCOPE)
    check_totals(results, -.05)
    overview = results[0]
    assert overview['totals']['outside_credits'] == results[1]['buckets'][0]['outside_credits'] == -.5
    assert [overview['totals'][k] for k in ('count', 'workers', 'projects', 'models')] == [2, 1, 2, 2]
    check_totals(reports(**SCOPE, project_id='b'), 0)
    check_totals(reports(**SCOPE, model='earlier'), .45)
    check_totals(reports(**SCOPE, project_id='__none__'), -.5)


def test_duplicate_row_across_cycles(usage_world):
    with db.get_connection() as conn:
        conn.execute("UPDATE workspace_credit_plan SET topup_day=17")
    store_day(START, [api_row('same', start=TODAY-1)])
    store_day(TODAY, [api_row('same', start=TODAY)])
    assert read(None, START, TODAY)['used'] == read(None, TODAY)['used'] == 1.25
    span = dict(SCOPE, date_from='2026-11-16')
    results = reports(**span)
    check_totals(results, 1.25)
    assert [b['credits'] for b in results[1]['buckets']] == [1.25]
    check_totals(reports(**SCOPE), 1.25)
    # 앞 기간이 자기 안의 중복으로 이미 팩트여도, 뒤 기간의 행과 다른 팩트는 그대로 센다.
    store_day(START - repo.DAY_MS, [api_row('same', start=START-1)])
    fact(real_credits=9, created_at='2026-11-16T23:59:00+09:00')
    check_totals(reports(**dict(SCOPE, date_from='2026-11-15')), 10.25)


def twin_job(patch, keep='job-f'):
    # upsert 는 같은 계정·job 을 한 줄로 모은다 — 그 전 자료나 직접 고친 자료만 이렇게 된다.
    fact('twin', job='twin', **patch)
    with manage_db.get_connection() as conn:
        conn.execute("UPDATE team_generation_fact SET job_id=? WHERE job_id='twin'", (keep,))


@pytest.mark.parametrize('collected', [True, False])
@pytest.mark.parametrize('period', ['day', 'week', 'month'])
def test_waiting_job_across_periods_counts_once(usage_world, monkeypatch, collected, period):
    monkeypatch.setattr(repo, 'now_ms', lambda: TODAY+300000)
    with db.get_connection() as conn:
        conn.execute('UPDATE workspace_credit_plan SET topup_day=17')
    if collected:
        store_day(START)
    store_day(TODAY, end=TODAY+300000)
    fact(real_credits=3, created_at='2026-11-16T23:59:00+09:00')
    twin_job(dict(real_credits=3, created_at='2026-11-17T00:01:00+09:00'))
    assert read(None, TODAY)['used'] == 3
    span = dict(SCOPE, date_from='2026-11-16')
    check_totals(reports(**span), 3)
    check_totals(reports(**span, group_id='g'), 3)
    with auth_on():
        trend = manage.team_timeseries(ADMIN, **span, credit_period=period)
    if period != 'week' or collected:
        assert sum(b['credits'] for b in trend['buckets']) == 3


@pytest.mark.parametrize('reverse', [True, False])
def test_waiting_job_uses_earliest_period(usage_world, monkeypatch, reverse):
    monkeypatch.setattr(repo, 'now_ms', lambda: TODAY+300000)
    with db.get_connection() as conn:
        conn.execute('UPDATE workspace_credit_plan SET topup_day=17')
    store_day(START)
    store_day(TODAY, end=TODAY+300000)
    # 색인은 저장된 시각 글자·모델 순으로 읽히므로 둘 다 실제 시각과 거꾸로 둔다.
    early = dict(real_credits=3, model='z', created_at='2026-11-16T23:59:00+09:00')
    late = dict(real_credits=5, model='a', created_at='2026-11-16T15:01:00+00:00')
    first, second = (late, early) if reverse else (early, late)
    fact(**first)
    twin_job(second)
    span = dict(SCOPE, date_from='2026-11-16')
    check_totals(reports(**span), 3)
    with auth_on():
        trend = manage.team_timeseries(ADMIN, **span)
    assert [b['credits'] for b in trend['buckets']] == [3, 0]


@pytest.mark.parametrize('gap', [True, False])
@pytest.mark.parametrize('patch', [dict(created_at=None), dict(workspace_scope='unknown', workspace_id=None),
                                   dict(workspace_scope='personal', workspace_id=None)])
def test_paid_job_is_not_added_from_undated_or_unassigned_fact(usage_world, patch, gap):
    if gap:
        fact('old', job='old', created_at='2026-10-01T12:00:00Z', real_credits=7)
        for i in range(16):
            store_day(START - i*repo.DAY_MS)
    store_day(TODAY, [api_row(generation_id='job-f')])
    fact(real_credits=9, **patch)
    expected = 8.25 if gap else 1.25
    assert reports()[0]['totals']['credits'] == expected
    if patch.get('created_at', 1) is None:
        assert reports(workspace_id='ws')[0]['totals']['credits'] == expected
    else:
        check_totals(reports(), expected)


@pytest.mark.parametrize('uid', ['uid-a', 'acct:a@x', 'a@x'])
def test_old_account_keeps_project_and_api_type(usage_world, uid):
    store_day(TODAY, [api_row(generation_id='job-f'), api_row('web', generation_id='web', model='raw', output_type='video')])
    fact(real_credits=9, project_id='p')
    with manage_db.get_connection() as conn:
        conn.execute('UPDATE team_generation_fact SET creator_uid=?', (uid,))
    overview = reports(**SCOPE)[0]
    assert {r['project_id']: (r['count'], r['credits']) for r in overview['by_project']} == {'p': (1, 1.25), None: (0, 1.25)}
    assert overview['totals']['outside_credits'] == 1.25
    assert {r['output_type']: r['credits'] for r in overview['by_output_type']}['video'] == 1.25
    if uid != 'uid-a':  # 일반 멤버에게는 옛 기록을 잇지 않는다
        mine = reports(ME, **SCOPE)[0]
        assert [(r['project_id'], r['count'], r['credits']) for r in mine['by_project']] == [(None, 0, 2.5)]
        assert mine['totals']['outside_credits'] == 2.5


def test_cross_period_exclusion_cannot_change_past_inaccessible_space(usage_world):
    with db.get_connection() as conn:
        conn.execute("UPDATE workspace_member SET is_available=0 WHERE workspace_id='other'")
    fact(workspace_id='other', created_at='2026-10-31T23:59:00+09:00', real_credits=9)
    for i in range(16):
        store_day(START - i*repo.DAY_MS)
    store_day(TODAY, [api_row(generation_id='job-f')])
    check_totals(reports(ME), 10.25)
    with db.get_connection() as conn:
        conn.execute("UPDATE workspace_member SET is_available=0")
    check_totals(reports(ME), 9)


@pytest.mark.parametrize('mode,group_quota,person_quota', [('person', 300, 150), ('group', 150, 150)])
def test_topup_changes_only_limits_not_ledger_usage(usage_world, mode, group_quota, person_quota):
    for day in range(16):
        store_day(TODAY - (day + 1) * repo.DAY_MS)
    store_day(TODAY, [api_row('mine', generation_id='job-f', credits_c=1000),
                      api_row('other', actor_user_id='uid-b', credits_c=400)])
    fact(real_credits=99)  # 장부(10)가 아니라 MV 기록을 쓰면 드러나는 값
    with db.get_connection() as conn:
        conn.execute("UPDATE workspace_credit_group SET limit_mode=? WHERE id='g'", (mode,))
    before = plan.plan_view('ws')
    plan.save_topup('ws', dict(action='add', revision=before['revision'], id='t' * 32, day='2026-11-17', credits=50,
                               note=None, use=dict(kind='group', group_id='g')), 'editor')
    card = plan.plan_view('ws')
    group, = card['groups']
    assert (group['used_period'], group['quota_total'], group['remaining']) == (14, group_quota, group_quota - 14)
    assert group['period_usage']['basis'] == 'api'
    week = dict(workspace_id='ws', date_from='2026-11-16', date_to='2026-11-22')
    check_totals(reports(**week, group_id='g'), group['used_period'])
    table = {m['email']: m for m in member_table('ws', with_credit=True)['credit']['members']}
    for uid, used in (('uid-a', 10), ('uid-b', 4)):
        person = next(m for m in card['members'] if m['creator_uid'] == uid)
        left = group['remaining'] if mode == 'group' else person_quota - used
        assert (person['used_period'], person['quota'], person['remaining']) == (used, person_quota, left)
        check_totals(reports(**week, creator_uid=uid), used)
        mine = my_quota('ws', email=uid[-1] + '@x')
        assert (mine['used'], mine['quota'], mine['remaining']) == (used, person_quota, left)
        cell = table[uid[-1] + '@x']
        assert (cell['used_period'], cell['quota_effective'], cell['remaining']) == (used, person_quota, left)


@pytest.fixture
def sql_trace(monkeypatch):
    original = sqlite3.connect
    statements = []

    def trace(*args, **kwargs):
        conn = original(*args, **kwargs)
        conn.set_trace_callback(statements.append)
        return conn

    def collect(call):
        statements.clear()
        with monkeypatch.context() as patch:
            patch.setattr(sqlite3, 'connect', trace)
            return call(), statements

    return collect


def test_sql_does_not_scale_by_person_or_date(usage_world, sql_trace):
    def measure():
        with auth_on():
            result, statements = sql_trace(lambda: manage.team_timeseries(ADMIN, workspace_id='ws', credit_period='day'))
        return len(result['buckets']), sum(s.startswith(('SELECT', 'WITH')) for s in statements)

    store_day(TODAY, [api_row()])
    measure()
    before, small = measure()
    with db.get_connection() as conn:
        for i in range(30):
            uid = f'user-{i}'
            conn.execute('INSERT INTO creator(uid,name) VALUES(?,?)', (uid, uid))
            conn.execute("INSERT INTO account(email,password_hash,status,creator_uid) VALUES(?,'h','approved',?)",
                         (uid+'@x', uid))
            day = START - i * repo.DAY_MS
            store_day(day, [api_row(str(i), start=day+1, actor_user_id=uid)])
    after, large = measure()
    assert (before, after) == (1, 31)
    assert small == large
    print('SQL SELECT/WITH', small, large)


@pytest.mark.skipif(not os.environ.get('USAGE_BENCH'), reason='별도 반복 측정')
def test_performance(usage_world, sql_trace):
    days = 100
    for d in range(days):
        day = TODAY - d * repo.DAY_MS
        store_day(day, [
            api_row(str(i), generation_id=str(i) if i % 10 else None, start=day + 1000,
                    actor_user_id='uid-b' if i % 3 else 'uid-a', model='raw')
            for i in range(d * 250, (d + 1) * 250)
        ])
    with manage_db.get_connection() as conn:
        conn.executemany(
            "INSERT INTO team_generation_fact(id,local_gen_id,job_id,workspace_scope,workspace_id,"
            "account_email,creator_uid,created_at,project_id,model,folder_path,real_credits,status) "
            "VALUES(?,?,?,'team','ws',?,?,datetime(?/1000,'unixepoch'),?,?,?,9,'done')",
            [(str(i), str(i), str(i-1 if i % 100 == 0 else i), 'b@x' if i % 3 else 'a@x',
              'uid-b' if i % 3 else 'uid-a', TODAY - i//250 * repo.DAY_MS + 1000,
              'p'+str(i % 11), 'm'+str(i % 17), 'f'+str(i % 79)) for i in range(25000)])

    def overview(request=ADMIN, **filters):
        return manage.team_overview(request, workspace_id='ws', **filters)

    def cycle():
        return overview(date_from='2026-11-01', date_to='2026-11-30')

    def trend():
        return manage.team_timeseries(ADMIN, workspace_id='ws', date_from='2026-09-19', date_to='2026-11-17')

    def person():
        return overview(creator_uid='uid-a')

    def measure(name, *calls):
        def run():
            if len(calls) == 1:
                return calls[0]()
            return list(pool.map(lambda call: call(), calls))[0]
        result, statements = sql_trace(run)
        if name in ('all', 'unconfigured'):
            sql = next(s for s in statements if ' AS model_label' in s)
            with manage_db.get_connection() as conn:
                print(name, [r[3] for r in conn.execute('EXPLAIN QUERY PLAN ' + sql) if 'INDEX' in r[3]])
        samples = []
        for _ in range(20):
            start = perf_counter()
            run()
            samples.append((perf_counter() - start) * 1000)
        if name == 'all':
            assert median(samples) <= 500
            assert result['totals']['count'] == 25000
            assert result['totals']['credits'] == 31250
        print(name, 'median %.2f p95 %.2f SQL %s credits %s' % (
            median(samples), sorted(samples)[18], len(statements), result['totals']['credits']), flush=True)

    with auth_on(), ThreadPoolExecutor(4) as pool:
        measure('all', overview)
        measure('three', overview, cycle, trend)
        measure('cycle', cycle)
        measure('mine', lambda: overview(ME))
        measure('group', lambda: overview(group_id='g'))
        measure('person', person)
        measure('model', lambda: overview(model='m2'))
        measure('project', lambda: overview(project_id='p1'))
        measure('four', overview, cycle, trend, person)
        with manage_db.get_connection() as conn:
            conn.execute("UPDATE team_generation_fact SET folder_path=id")
        measure('folders', overview)
        with manage_db.get_connection() as conn:
            conn.execute("UPDATE hf_org_usage_config SET org_id=NULL")
        measure('unconfigured', overview)
