"""추가 크레딧 v2 — 격리된 content·usage DB와 메모리 HTTP 요청만 사용한다."""
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from threading import Barrier

import pytest

from app import db, manage_db
from app.repo import account_cleanup, console_guard, event_journal, manage_schema
from app.repo import manage_credit_plan as credit
from app.repo.manage_member_table import member_table
from app.repo.manage_quota import my_quota
from app.repo import trash
from app.routers import _proxy
from app.services import trash_transfer
from test_hf_roster_sync import apply, mail, member
from test_manage_my_quota import _fact
from test_workspace_console import TODAY, client, isolated  # noqa: F401 — 임시 DB와 인증 미들웨어

WS = "sub"
URL = "/api/manage/credit-plan/sub"
POST = URL + "/topups"
PM = {"x-actor": "pm"}
A, B, T = "a" * 32, "b" * 32, "c" * 32
GROUP = {"kind": "group", "group_id": A}
PERSON = {"kind": "member", "email": mail(1)}
POOL = {"kind": "workspace"}


@pytest.fixture(autouse=True)
def workspace(isolated):
    with db.get_connection() as conn:
        conn.execute("INSERT INTO workspace_registry(id,name,credits) VALUES('sub','Studio',123)")
        conn.execute("INSERT INTO workspace_console(workspace_id,tier) VALUES('sub','sub')")


def group(gid=A, mode="person", limit=10000, **extra):
    return dict(id=gid, name=gid[0], monthly_limit=limit, limit_mode=mode, **extra)


def assign(i, gid=A, **extra):
    return dict(email=mail(i), group_id=gid, **extra)


def save(revision=0, groups=None, members=None, **extra):
    return credit.save_settings(WS, revision=revision, note="keep", groups=groups, members=members, **extra)


def setup_group(mode="person", limit=10000, **extra):
    return save(groups=[group(mode=mode, limit=limit)], members=[assign(1), assign(2)], **extra)


def body(revision=1, use=GROUP, **extra):
    return {"action": "add", "revision": revision, "id": T, "day": TODAY, "credits": 1000,
            "note": None, "use": use, **extra}


def add(*args, **kwargs):
    return credit.save_topup(WS, body(*args, **kwargs), "editor")


def people(data):
    return {m["email"]: m for m in data["members"]}


def push(i, amount, uid=None):
    count, skipped = manage_db.upsert_facts(mail(i), uid or f"user{i}", [
        _fact(str(i), real=amount, workspace_id=WS, created_at=TODAY + "T00:00:00Z")])
    assert count == 1 and not skipped


def state():
    with db.get_connection() as conn:
        return {table: [tuple(r) for r in conn.execute(f"SELECT * FROM {table} ORDER BY rowid")]
                for table in ("workspace_credit_group", "workspace_credit_group_member", "workspace_credit_plan",
                              "workspace_credit_topup", "workspace_credit_topup_share", "audit_event")}


def shares():
    with db.get_connection() as conn:
        return [dict(r) for r in conn.execute("SELECT * FROM workspace_credit_topup_share ORDER BY account_email")]


def test_legacy_schema_defaults_to_person_and_reopens_twice():
    before = setup_group()
    add(credits=500)
    with db.get_connection() as conn:
        conn.execute("ALTER TABLE workspace_credit_group DROP COLUMN limit_mode")
        # v1에 저장된 개별 금액은 현행 인당 전액으로 바꾸지 않는다.
        conn.execute("UPDATE workspace_credit_topup_share SET credits_c=25000")
    for _ in range(2):
        db.flush_pool()
        db.init_db()
        settings = credit.get_settings(WS)
        assert settings["topup_use_version"] == 2
        g = settings["groups"][0]
        assert (g["limit_mode"], g["quota_total"]) == ("person", before["groups"][0]["quota_total"] + 500)
        assert [p["quota_boost"] for p in settings["members"]] == [250, 250]


def test_share_primary_key_and_shared_email_sentinel():
    setup_group("group")
    add()
    assert [(r["account_email"], r["use_kind"], r["credits_c"]) for r in shares()] == [("", "group", 100000)]
    with db.get_connection() as conn:
        with pytest.raises(sqlite3.IntegrityError):
            conn.execute("INSERT INTO workspace_credit_topup_share SELECT * FROM workspace_credit_topup_share")
        with pytest.raises(sqlite3.IntegrityError):
            conn.execute("UPDATE workspace_credit_topup_share SET use_kind='member'")


@pytest.mark.parametrize("mode,verdict", [("group", "deletable"), ("person", "blocked")])
def test_shared_share_does_not_block_account_cleanup(mode, verdict):
    setup_group(mode)
    add(use=GROUP if mode == "group" else PERSON)
    save(2, [], [])
    with db.get_connection() as conn:
        row = dict(email=mail(1), creator_uid=None, status="rejected", approved_at=None, hidden=0)
        result = account_cleanup._judge(conn, row, "other@example.test", {})
        assert result["verdict"] == verdict
        if mode == "person":
            assert result["reasons"] == [{"kind": "크레딧", "count": 1}]


def test_topup_share_transfer_write_guards():
    setup_group("group")
    add()
    path = db.get_db_path()
    trash.activate_transfer(path, storage_evidence="fixture-only-full-commit", writer_evidence="fixture-only-trigger-matrix")
    with db.get_connection() as conn:
        manage_schema._ensure_schema(conn)
        trash_transfer.verify_guards(conn, "content")
        conn.create_function("mvhub_write_protocol", 0, lambda: 0)
        with pytest.raises(sqlite3.IntegrityError, match="transfer_writer_or_pending_guard"):
            conn.execute("UPDATE workspace_credit_topup_share SET credits_c=1")


def test_workspace_topup_changes_pool_only():
    setup_group(recurring_topup=300)
    data = add(use=POOL)
    assert not shares() and data["groups"][0]["quota_total"] == 20000
    assert data["plan"]["note"] == "keep" and data["plan"]["recurring_topup"] == 300
    assert my_quota(WS, mail(3))["pool_total"] == 1300
    assert my_quota(WS, mail(3))["limit_mode"] is None


@pytest.mark.parametrize("mode,use,expected", [("person", PERSON, [10100, 9700]), ("group", GROUP, [9800, 9800])])
def test_member_topup_matches_all_quota_views(mode, use, expected):
    setup_group(mode)
    push(1, 900)
    push(2, 300)
    settings = add(use=use)
    table = member_table(WS, with_credit=True)
    view = credit.plan_view(WS)
    assert table["credit"]["topup_use_version"] == 2 and settings["today"] == TODAY
    for data in (settings, table["credit"], table, view):
        g = data["groups"][0]
        assert (g["limit_mode"], g["used_period"], g["remaining"]) == (mode, 1200, sum(expected) if mode == "person" else 9800)
    for i, remaining in enumerate(expected, 1):
        quota = 11000 if i == 1 or mode == "group" else 10000
        used = 900 if i == 1 else 300
        for data in (settings, table["credit"]):
            p = people(data)[mail(i)]
            assert (p["quota_effective"], p["used_period"], p["remaining"], p["limit_mode"]) == (quota, used, remaining, mode)
        row = next(m for m in view["members"] if m["creator_uid"] == f"user{i}")
        assert (row["quota"], row["remaining"], row["limit_mode"]) == (quota, remaining, mode)
        mine = credit.plan_view(WS, ("viewer", mail(i)))["my_group"]
        assert (mine["my_quota"], mine["my_used_period"], mine["my_remaining"], mine["limit_mode"]) == (quota, used, remaining, mode)
        q = my_quota(WS, mail(i))
        assert (q["quota"], q["used"], q["remaining"], q["limit_mode"]) == (quota, used, remaining, mode)
        assert q["quota_boost"] == quota - 10000 and q["group_used"] == (1200 if mode == "group" else None)
    if mode == "group":
        assert (g["quota_auto"], g["quota_fixed"], g["quota_over"]) == (10000, 0, False)
        assert all(not p["topup_eligible"] for p in settings["members"])


def test_person_group_topup_grants_full_amount_per_recipient():
    save(groups=[group()], members=[assign(i) for i in range(4)])
    data = add(credits=500)
    assert data["groups"][0]["quota_total"] == 42000
    assert [p["quota_boost"] for p in data["members"]] == [500] * 4
    assert [r["credits_c"] for r in shares()] == [50000] * 4
    assert credit.plan_view(WS)["pool"]["topups_month"] == {"count": 1, "credits": 500}
    assert my_quota(WS, mail(5))["pool_total"] == 500
    use = data["topups"][0]["use"]
    assert (use["shared"], use["recipient_count"], use["active_count"]) == (False, 4, 4)
    assert "min_credits" not in use and "max_credits" not in use
    assert people(save(2, [group()], [assign(5)]))[mail(5)]["quota_boost"] == 0


def test_person_group_topup_excludes_ineligible_accounts(monkeypatch):
    monkeypatch.setenv("CONTENT_HUB_ADMIN_EMAIL", mail(3))
    with db.get_connection() as conn:
        conn.execute("INSERT INTO account(email,name,password_hash,hidden) VALUES(?,'Hidden','x',1)", (mail(2),))
    data = save(groups=[group()], members=[assign(1, quota=0), assign(2), assign(3), {"email": "bad", "group_id": A}])
    assert data["groups"][0]["topup_recipients"] == 1
    assert [p["email"] for p in data["members"] if p["topup_eligible"]] == [mail(1)]
    assert people(add())[mail(1)]["quota_effective"] == 1000
    assert [r["account_email"] for r in shares()] == [mail(1)]


def test_shared_groups_do_not_mix_boosts():
    groups = [group(A, "group"), group(B, "group")]
    save(groups=groups, members=[assign(1), assign(2, B)])
    add()
    data = add(2, dict(GROUP, group_id=B), id="d" * 32, credits=200)
    assert [g["quota_boost"] for g in data["groups"]] == [1000, 200]
    data = save(3, [group(), groups[1]])
    assert [g["quota_boost"] for g in data["groups"]] == [0, 200]
    assert {t["credits"]: t["use"]["active_count"] for t in data["topups"]} == {1000: 0, 200: 1}


@pytest.mark.parametrize("second", [A, B])
def test_shared_group_multiple_emails_same_uid_count_limit_once(second):
    save(groups=[group(A, "group"), group(B, "group")], members=[assign(1), assign(2, second)])
    push(1, 900, "same")
    push(2, 300, "same")
    add()
    rows = credit.plan_view(WS)["members"]
    if second == A:
        assert len(rows) == 1
        assert {"quota": 11000, "remaining": 9800, "used_period": 1200, "quota_source": "auto"}.items() <= rows[0].items()
    else:
        assert rows == []


def test_shared_group_zero_members_and_late_joiner():
    setup_group("group")
    add()
    groups = [group(mode="group")]
    empty = save(2, groups, [assign(1, None), assign(2, None)])
    assert empty["groups"][0]["remaining"] == 11000
    assert empty["topups"][0]["use"] == dict(GROUP, shared=True, recipient_count=0, active_count=1,
                                             start_day="2026-09-01", end_day="2026-09-30")
    with pytest.raises(ValueError):
        add(3, id="d" * 32)
    joined = save(3, groups, [assign(3)])
    assert people(joined)[mail(3)]["remaining"] == 11000


@pytest.mark.parametrize("limit,amount,remaining,exhausted", [(0, 0, 0, True), (0, 2.25, -2.25, True),
                                                               (1, 0.999, 0, False), (1, None, 1, False)])
def test_shared_group_zero_limit_negative_remaining_and_exhaustion(limit, amount, remaining, exhausted):
    setup_group("group", limit)
    push(2, amount)
    q = my_quota(WS, mail(1))
    assert (q["remaining"], q["exhausted"], q["used"]) == (remaining, exhausted, 0)
    g = credit.get_settings(WS)["groups"][0]
    assert (g["remaining"], g["unknown_period"]) == (remaining, int(amount is None))


def test_shared_quota_rounds_only_after_aggregation():
    setup_group("group", 1)
    push(1, 0.004)
    push(2, 0.004)
    assert my_quota(WS, mail(1))["remaining"] == 0.99


@pytest.mark.parametrize("other,basis", [("api", "api"), ("facts", "mixed")])
def test_shared_usage_preserves_api_and_facts_basis(monkeypatch, other, basis):
    from app.repo.hf_org_usage import CreditUsageSnapshot
    original = CreditUsageSnapshot.total

    def total(self, workspace_id, email, *args):
        result = original(self, workspace_id, email, *args)
        return dict(result, basis="api" if email == mail(1) else other, refunded=0)

    setup_group("group", 100)
    push(1, 12)
    push(2, 8)
    monkeypatch.setattr(CreditUsageSnapshot, "total", total)
    g = credit.get_settings(WS)["groups"][0]
    assert g["period_usage"]["basis"] == basis and g["remaining"] == 80
    q = my_quota(WS, mail(1))
    assert (q["basis"], q["used"], q["group_used"]) == ("api", 12, 20)


def test_pool_console_and_calendar_count_principal_once():
    with db.get_connection() as conn:
        conn.execute("INSERT INTO manage_schema_state(key,value) VALUES(?,'complete')", (console_guard._RECURRING_COPY_KEY,))
    save(groups=[group(), group(B, "group")], members=[assign(1), assign(2), assign(3, B)], recurring_period="day")
    for i, use in enumerate((POOL, PERSON, GROUP, dict(GROUP, group_id=B)), 1):
        add(i, use, id=str(i) * 32, credits=i * 100)
    add(5, POOL, id="5" * 32, credits=50, day="2026-09-28")
    table = member_table(WS, with_credit=True)
    detail = table["console_limit"]
    rows = table["credit"]["topups"]
    cycle = [r for r in rows if detail["cycle_start"] <= r["day"] <= detail["cycle_end"]]
    assert (detail["topups_cycle"], detail["topups_count"]) == (sum(r["credits"] for r in cycle), len(cycle)) == (1000, 4)
    assert len(rows) == 5 and detail["balance"] == 123
    view = credit.plan_view(WS)
    assert view["pool"]["topups_month"] == {"credits": 1050, "count": 5}
    assert sum(t["credits"] for t in view["topups"]) == 1050
    assert my_quota(WS, mail(4))["pool_total"] is None


@pytest.mark.parametrize("mode", [{}, {"limit_mode": None}])
def test_mode_omitted_or_null_preserves_existing_mode(client, mode):
    setup_group("group")
    add()
    result = client.put(URL, headers=PM, json={"revision": 2, "groups": [
        {"id": A, "name": "Other", "monthly_limit": 10000, **mode}]})
    assert result.status_code == 200
    data = save(3, topups=[dict(id=T, day=TODAY, credits=1000)])
    assert (data["groups"][0]["limit_mode"], data["groups"][0]["quota_boost"]) == ("group", 1000)


def test_new_group_defaults_to_person(client):
    g = {"id": A, "name": "Legacy", "monthly_limit": 10}
    assert save(groups=[g])["groups"][0]["limit_mode"] == "person"
    assert client.put(URL, headers=PM, json={"revision": 1, "groups": [g, dict(g, name="Other")]}).status_code == 400


def test_shared_override_validation_uses_final_assignment(client):
    groups = [group(), group(B, "group")]
    save(groups=groups, members=[assign(1, quota=50)])
    for changes in ([assign(1, B, quota=51)], [{"email": mail(1), "quota": 51}, assign(1, B)]):
        assert client.put(URL, headers=PM, json=dict(revision=1, groups=groups, members=changes)).status_code == 400
    p = people(save(1, groups, [assign(1, B, quota=50)]))[mail(1)]
    assert (p["quota"], p["quota_effective"], p["quota_source"]) == (50, 10000, "auto")
    assert people(save(2, [group(), group(B)]))[mail(1)]["quota_effective"] == 50
    assert people(save(3, groups, [assign(1, B, quota=None)]))[mail(1)]["quota"] is None


def test_shared_member_topup_is_rejected(client):
    setup_group("group")
    before = state()
    assert client.post(POST, headers=PM, json=body(use=PERSON)).status_code == 400
    assert before == state()


@pytest.mark.parametrize("mode,change", [("person", "group"), ("group", "person"), ("group", None), ("person", None)])
def test_mode_switch_ends_shares_without_revival(mode, change):
    setup_group(mode)
    add()
    save(2, [group(mode=change or mode, limit=10000 if change else None)])
    data = save(3, [group(mode=mode)])
    assert data["groups"][0]["quota_boost"] == 0
    assert all(r["ended_at"] for r in shares())


def test_removing_limit_ends_boost_even_with_override():
    save(groups=[group()], members=[assign(1, quota=70)])
    add(use=PERSON)
    data = save(2, [group(limit=None)])
    assert people(data)[mail(1)]["quota_effective"] == 70 and shares()[0]["ended_at"]
    assert people(save(3, [group()]))[mail(1)]["quota_effective"] == 70


def test_unlimited_group_override_accepts_member_topup():
    save(groups=[group(mode="group", limit=None)], members=[assign(1, quota=0), assign(2)])
    data = add(use=PERSON)
    assert data["groups"][0]["quota_total"] is None and data["groups"][0]["limit_mode"] == "group"
    assert people(data)[mail(1)]["limit_mode"] is None
    q = my_quota(WS, mail(1))
    assert q["quota"] == 1000 and q["limit_mode"] is None and q["group_used"] is None
    with pytest.raises(ValueError):
        add(2, id="d" * 32)
    assert people(save(2, [group(mode="group", limit=None)], [assign(1, quota=None)]))[mail(1)]["quota_effective"] is None
    assert shares()[0]["ended_at"]


@pytest.mark.parametrize("destination", [None, B])
def test_member_move_and_return_do_not_revive_boost(destination):
    setup_group()
    add()
    save(2, [group(), group(B)], [assign(1, destination)])
    data = save(3, [group()], [assign(1)])
    assert [people(data)[mail(i)]["quota_boost"] for i in (1, 2)] == [0, 1000]
    assert data["topups"][0]["use"]["active_count"] == 1


def test_group_delete_and_recreate_do_not_revive_boost():
    setup_group("group")
    add()
    save(2, [])
    data = save(3, [group(mode="group")], [assign(1)])
    assert data["topups"][0]["use"]["active_count"] == 0 and data["groups"][0]["quota_boost"] == 0


@pytest.mark.parametrize("period", ["day", "week", "month"])
def test_period_and_anchor_changes_end_only_affected_shares(period):
    groups = [group(limit_period=period)]
    save(groups=groups, members=[assign(1)])
    add()
    save(2, topup_day=15)
    data = save(3, topup_day=1)
    assert data["groups"][0]["quota_boost"] == (0 if period == "month" else 1000)
    save(4, [group(limit_period="week" if period == "day" else "day")])
    assert save(5, groups)["groups"][0]["quota_boost"] == 0
    assert shares()[0]["ended_at"]


def test_roster_sync_preserves_mode_and_ends_removed_member_shares():
    save(groups=[group(), group(B, "group")], members=[assign(1), assign(2, B)])
    add(use=PERSON)
    add(2, dict(GROUP, group_id=B), id="d" * 32)
    assert apply([member(1), member(2, "b")], 3)["changed"]
    assert apply([member(1, "a"), member(2, "b")], 4)["changed"]
    data = credit.get_settings(WS)
    assert [(g["limit_mode"], g["quota_boost"]) for g in data["groups"]] == [("person", 0), ("group", 1000)]
    assert people(data)[mail(1)]["group_id"] == A
    assert people(data)[mail(1)]["quota_boost"] == 0


def test_account_visibility_does_not_reallocate_existing_shares():
    setup_group()
    add()
    with db.get_connection() as conn:
        conn.execute("INSERT INTO account(email,name,password_hash,hidden) VALUES(?,'Hidden','x',1)", (mail(1),))
    data = save(2, [group()])
    assert not people(data)[mail(1)]["topup_eligible"]
    assert data["topups"][0]["use"]["active_count"] == 2
    assert my_quota(WS, mail(1))["quota_boost"] == 1000
    with db.get_connection() as conn:
        conn.execute("UPDATE account SET hidden=0 WHERE email=?", (mail(1),))
    assert my_quota(WS, mail(1))["quota_boost"] == 1000


def update(revision, **changes):
    values = body(revision, action="update")
    del values["use"]
    return {**values, **changes}


def test_amount_update_preserves_original_recipients_and_ended_at(client):
    setup_group()
    add()
    save(2, [group()], [assign(1, None), assign(3)])
    before = shares()
    response = client.post(POST, headers=PM, json=update(3, credits=250))
    assert response.status_code == 200
    assert shares() == [dict(r, credits_c=25000) for r in before]
    assert before[0]["ended_at"] and not before[1]["ended_at"]
    p = people(save(4, [group()], [assign(1)]))
    assert [p[mail(i)]["quota_boost"] for i in (1, 2, 3)] == [0, 250, 0]
    assert client.post(POST, headers=PM, json=update(5, use=PERSON)).status_code == 409


def test_date_and_note_update_preserve_allocation_window(client):
    setup_group("group")
    add(use=POOL, day="2026-09-01")
    assert client.post(POST, headers=PM, json=update(2, use=GROUP)).status_code == 200
    before = shares()
    data = client.post(POST, headers=PM, json=update(3, day="2026-08-28", note="fix")).json()
    assert data["topups"][0]["note"] == "fix" and before == shares()
    assert data["groups"][0]["quota_boost"] == 1000


@pytest.mark.parametrize("period,today,end", [("month", "2024-01-31", "2024-02-28"),
                                              ("month", "2024-02-29", "2024-03-30"),
                                              ("week", "2024-02-29", "2024-03-03"),
                                              ("day", "2024-02-29", "2024-02-29")])
def test_period_expiry_kst_midnight_leap_year_and_month_end(monkeypatch, period, today, end):
    monkeypatch.setattr(credit, "today_local", lambda: today)
    save(groups=[group(limit_period=period)], members=[assign(1)], topup_day=31)
    add(day=today)
    midnight = datetime.fromisoformat(end).replace(tzinfo=timezone(timedelta(hours=9))) + timedelta(days=1)
    assert my_quota(WS, mail(1))["period_end"] == midnight.isoformat()
    monkeypatch.setattr(credit, "today_local", lambda: end)
    assert my_quota(WS, mail(1))["quota_boost"] == 1000
    monkeypatch.setattr(credit, "today_local", lambda: midnight.date().isoformat())
    assert my_quota(WS, mail(1))["quota_boost"] == 0 and shares()[0]["ended_at"] is None


@pytest.mark.parametrize("changes", [
    {"action": "confirm"}, {"action": "delete"}, {"action": "update", "use": None},
    {"id": "bad"}, {"revision": False}, {"revision": -1}, {"revision": "0"},
    {"day": "2026-02-29"}, {"day": "20260929"}, {"day": "2026-9-2"},
    {"credits": True}, {"credits": 0}, {"credits": 1.5}, {"credits": "1"}, {"credits": 1000000000},
    {"use": None}, {"use": {"kind": "group"}}, {"use": dict(PERSON, group_id=A)},
    {"use": dict(POOL, email=mail(1))}, {"use": dict(GROUP, shared=True)}, {"start_day": TODAY},
    {"note": 12}, {"omit": "use"}, {"omit": "revision"}, {"omit": "credits"},
])
def test_topup_post_strict_action_and_use_validation(client, changes):
    data = {**body(0), **changes}
    if "omit" in data:
        del data[data.pop("omit")]
    assert client.post(POST, headers=PM, json=data).status_code == 422
    assert not state()["workspace_credit_plan"]


@pytest.mark.parametrize("day", ["2026-09-30", "2026-08-31"])
def test_topup_post_rejects_future_and_out_of_cycle_allocation(client, day):
    setup_group()
    assert client.post(POST, headers=PM, json=body(day=day)).status_code == 400
    add(use=POOL, day=day)
    assert client.post(POST, headers=PM, json=update(2, use=PERSON)).status_code == 400
    assert not shares()


def test_topup_post_requires_create_project_and_known_workspace(client):
    data = body(0, POOL)
    assert client.post(POST, headers={"x-actor": "member"}, json=data).status_code == 403
    assert client.post(POST.replace("/sub/", "/unknown/"), headers=PM, json=data).status_code == 404
    assert not state()["workspace_credit_topup"]
    assert client.post(POST, headers=PM, json=data).status_code == 200


def test_topup_post_proxy_preserves_request_and_response(client, monkeypatch):
    calls = []

    def relay(method, path, *, body):
        calls.append((method, path, body))
        return {"revision": 5}

    monkeypatch.setattr(_proxy, "proxying", lambda: True)
    monkeypatch.setattr(_proxy, "proxy_json", relay)
    data = update(4)
    assert client.post(POST, json=data).json() == {"revision": 5}
    assert calls == [("POST", POST, data)] and not state()["workspace_credit_plan"]


@pytest.mark.parametrize("mutation", ["omit", "rekey", "amount"])
def test_protected_topup_put_rejects_removal_rekey_and_amount_change(client, mutation):
    setup_group()
    add()
    before = state()
    row = dict(id="e" * 32 if mutation == "rekey" else T, day=TODAY,
               credits=10 if mutation == "amount" else 1000)
    result = client.put(URL, headers=PM, json=dict(revision=2, groups=[group(mode="group")],
                        members=[assign(1, None)], topups=[] if mutation == "omit" else [row]))
    assert result.status_code == 409
    assert result.json()["detail"].startswith("그룹·사람에게 더한 추가 크레딧은 관리 표의 크레딧 관리에서 고쳐 주세요")
    assert state() == before


def test_legacy_put_rejects_use_and_preserves_created_at(client):
    setup_group()
    add()
    with db.get_connection() as conn:
        conn.execute("UPDATE workspace_credit_topup SET created_at='old'")
    before = shares()
    row = dict(id=T, day="2026-09-20", credits=1000, note="changed")
    for change in ({"use": None}, {"use": GROUP}, {"day": "2026-04-31"}):
        assert client.put(URL, headers=PM, json=dict(revision=2, topups=[dict(row, **change)])).status_code in (400, 422)
    assert client.put(URL, headers=PM, json=dict(revision=2, topups=[row])).status_code == 200
    assert state()["workspace_credit_topup"][0][-1] == "old" and shares() == before
    assert save(3, topups=None)["topups"][0]["note"] == "changed"


def test_topup_retry_same_id_never_duplicates(client):
    setup_group()
    data = body()
    assert client.post(POST, headers=PM, json=data).status_code == 200
    for revision in (1, 2):
        result = client.post(POST, headers=PM, json=dict(data, revision=revision))
        assert result.status_code == 409
    assert len(state()["workspace_credit_topup"]) == 1 and len(shares()) == 2


def test_topup_update_missing_id_never_creates(client):
    setup_group()
    add()
    assert client.post(POST, headers=PM, json=dict(revision=2, action="delete", id=T)).status_code == 200
    assert client.post(POST, headers=PM, json=update(3)).status_code == 404
    assert not state()["workspace_credit_topup"] and not shares()


def test_topup_id_collision_across_workspaces_is_rejected(client):
    credit.save_topup("other", body(0, POOL), "editor")
    before = state()
    assert client.post(POST, headers=PM, json=body(0, POOL)).status_code == 409
    assert client.put(URL, headers=PM, json=dict(revision=0, topups=[dict(id=T, credits=1, day=TODAY)])).status_code == 409
    assert before == state()


@pytest.mark.parametrize("first", ["mode", "topup"])
def test_mode_change_and_topup_same_revision_only_one_commits(client, first):
    setup_group()
    operations = {"mode": lambda: client.put(URL, headers=PM, json=dict(revision=1, groups=[group(mode="group")])),
                  "topup": lambda: client.post(POST, headers=PM, json=body())}
    assert operations.pop(first)().status_code == 200
    before = state()
    result = next(iter(operations.values()))()
    assert result.status_code == 409 and result.json()["detail"]["kind"] == "manage_edit_conflict"
    assert result.json()["detail"]["latest_revision"] == 2 and state() == before
    assert len(shares()) == (0 if first == "mode" else 2)


def test_mode_change_and_topup_concurrent_connections():
    setup_group()
    ready = Barrier(2)

    def submit(operation):
        ready.wait(timeout=10)
        try:
            return operation()["plan"]["revision"]
        except credit.CreditPlanConflict:
            return "conflict"

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(submit, [add, lambda: save(1, [group(mode="group")])]))
    assert set(results) == {2, "conflict"}
    data = credit.get_settings(WS)
    assert (data["groups"][0]["limit_mode"], len(shares())) in {("group", 0), ("person", 2)}
    assert len(state()["audit_event"]) == 2


@pytest.mark.parametrize("stage", ["second_share", "revision", "audit", "response"])
def test_topup_failure_rolls_back_all_writes(monkeypatch, stage):
    setup_group()
    before = state()
    if stage == "second_share":
        with db.get_connection() as conn:
            conn.execute("""CREATE TRIGGER fail_share BEFORE INSERT ON workspace_credit_topup_share
                            WHEN EXISTS(SELECT 1 FROM workspace_credit_topup_share)
                            BEGIN SELECT RAISE(ABORT,'injected'); END""")
    else:
        name = {"revision": "_write_plan", "audit": "_record_audit_event", "response": "_get_settings"}[stage]
        original = getattr(credit, name)

        def fail_after(*args, **kwargs):
            original(*args, **kwargs)
            raise RuntimeError("injected")

        monkeypatch.setattr(credit, name, fail_after)
    with pytest.raises((RuntimeError, sqlite3.IntegrityError), match="injected"):
        add()
    assert state() == before


def test_mode_and_topup_changes_are_audited_once():
    setup_group()
    save(1, [group(mode="group")])
    add(2)
    events = {e["details"]["revision"]: e["fields"] for e in event_journal.list_audit_events()}
    assert len(state()["audit_event"]) == 3
    assert events[2] == [f"groups.{A}.limit_mode"]
    assert f"topups.{T}.use" in events[3] and mail(1) not in str(events)


def test_read_only_views_hide_recipient_details():
    setup_group()
    add(use=PERSON)
    table = member_table(WS, with_credit=False)
    assert table["credit"] is None and "quota_boost" not in table["groups"][0]
    mine = credit.plan_view(WS, ("viewer", mail(2)))
    q = my_quota(WS, mail(2))
    assert mine["my_group"]["my_quota_boost"] == q["quota_boost"] == 0
    assert mail(1) not in str((mine, q))
    for data in (table, mine, q, credit.plan_view(WS)):
        assert all(key not in str(data) for key in ("topup_eligible", "topup_recipients", "recipient_count", "active_count"))


def test_topup_does_not_change_model_policy():
    save(groups=[group(mode="group", limit=0, allowed_models=["video"])], members=[assign(1)])
    before = credit.my_models(WS, mail(1))
    add()
    push(1, 1500)
    q = my_quota(WS, mail(1))
    assert q["exhausted"] and q["enforcement"] == "advisory"
    assert credit.my_models(WS, mail(1)) == dict(before, revision=2)


def test_legacy_full_replacement_can_orphan_or_desync_shares(client):
    setup_group()
    add()
    # 구서버의 전량 교체로 연결을 잃은 배분은 집계하지 않고 새 원금에 다시 붙이지 않는다.
    with db.get_connection() as conn:
        conn.execute("DELETE FROM workspace_credit_topup WHERE id=?", (T,))
    assert shares() and my_quota(WS, mail(1))["quota_boost"] == 0
    assert client.post(POST, headers=PM, json=body(2, POOL)).status_code == 409
    # 남은 배분 때문에 이 공간의 목록 저장이 막히지 않는다. 다만 그 id 는 다시 쓰지 못한다.
    fresh = {"id": "d" * 32, "day": TODAY, "credits": 300, "note": None}
    assert client.put(URL, headers=PM, json={"revision": 2, "note": None, "topups": [{**fresh, "id": T}]}).status_code == 409
    saved = client.put(URL, headers=PM, json={"revision": 2, "note": None, "topups": [fresh]})
    assert saved.status_code == 200 and [t["id"] for t in saved.json()["topups"]] == [fresh["id"]]


def test_same_amount_update_repairs_desynced_shares(client):
    setup_group()
    add()
    with db.get_connection() as conn:
        conn.execute("UPDATE workspace_credit_topup SET credits=500 WHERE id=?", (T,))
    assert my_quota(WS, mail(1))["quota_boost"] == 1000
    credit.save_topup(WS, {"action": "update", "revision": 2, "id": T, "day": TODAY, "credits": 500, "note": None}, "editor")
    assert my_quota(WS, mail(1))["quota_boost"] == 500


def test_impossible_day_is_named_in_korean(client):
    setup_group()
    res = client.put(URL, headers=PM, json={"revision": 1, "note": None, "topups": [{"id": T, "day": "2026-02-31", "credits": 1, "note": None}]})
    assert res.status_code == 400 and "충전 날짜가 올바르지 않습니다: 2026-02-31" in res.json()["detail"]


def test_receipt_upgrade_preserves_legacy_shares_plan_and_schema_ledger():
    setup_group()
    add()
    with db.get_connection() as conn:
        conn.execute("UPDATE workspace_credit_topup_share SET ended_at='2026-09-28' WHERE account_email=?", (mail(2),))
        conn.execute("ALTER TABLE workspace_credit_topup_share DROP COLUMN record_only")
        conn.execute("DROP TABLE workspace_credit_receipt")
        baseline = [tuple(r) for r in conn.execute("SELECT * FROM schema_migrations ORDER BY migration_id")]
    original = state()
    assert baseline
    for _ in range(2):
        db.flush_pool()
        db.init_db()
        data = credit.get_settings(WS, include_receipts=True)
        assert data["plan"]["revision"] == 2 and data["receipts"] == dict(pending=[], regular=[])
        with db.get_connection() as conn:
            assert [tuple(r) for r in conn.execute("SELECT * FROM schema_migrations ORDER BY migration_id")] == baseline
            with pytest.raises(sqlite3.IntegrityError):
                conn.execute("UPDATE workspace_credit_topup_share SET record_only=1 WHERE ended_at IS NULL")
        current = state()
        assert current.pop("workspace_credit_topup_share") == [(*r, 0) for r in original["workspace_credit_topup_share"]]
        assert current == {k: v for k, v in original.items() if k != "workspace_credit_topup_share"}


def test_receipt_new_table_transfer_guard():
    trash.activate_transfer(db.get_db_path(), storage_evidence="fixture-only-full-commit",
                            writer_evidence="fixture-only-trigger-matrix")
    with db.get_connection() as conn:
        manage_schema._ensure_schema(conn)
        trash_transfer.verify_guards(conn, "content")
        conn.create_function("mvhub_write_protocol", 0, lambda: 0)
        with pytest.raises(sqlite3.IntegrityError, match="transfer_writer_or_pending_guard"):
            conn.execute("INSERT INTO workspace_credit_receipt(id,workspace_id,start_ms,end_ms,found_credits,decision) "
                         "VALUES(?,'sub',1,2,100,'dismissed')", (T,))


@pytest.mark.parametrize("use,verdict", [(GROUP, "deletable"), (PERSON, "blocked")])
def test_record_only_history_and_account_cleanup(use, verdict):
    setup_group(limit=None)
    add(use=use, expect_record_only=True)
    save(2, [], [])
    with db.get_connection() as conn:
        row = dict(email=mail(1), creator_uid=None, status="rejected", approved_at=None, hidden=0)
        assert account_cleanup._judge(conn, row, "other@example.test", {})["verdict"] == verdict


def test_manual_record_only_never_activates_after_limit_move_or_roster_sync(client):
    setup_group(limit=None)
    assert client.post(POST, headers=PM, json=body(expect_record_only=False)).status_code == 409
    assert client.post(POST, headers=PM, json=body(expect_record_only=True)).status_code == 200
    add(2, PERSON, id=B, expect_record_only=True)
    original = shares()
    for revision, groups, members in [
        (3, [group(), group(B)], [assign(1, B)]), (4, [group(mode="group")], [assign(1)]),
        (5, [group(limit=None)], [assign(1, None)]), (6, [group()], [assign(1)]),
    ]:
        data = save(revision, groups, members)
        assert all(g["quota_boost"] == 0 for g in data["groups"])
        assert all(m["quota_boost"] == 0 for m in data["members"])
    assert apply([member(1), member(2, "a")], 7)["changed"]
    assert apply([member(1, "a"), member(2, "a")], 8)["changed"]
    assert shares() == original
    assert my_quota(WS, mail(1))["quota_boost"] == 0
    assert all(t["use"]["active_count"] == 0 for t in credit.get_settings(WS)["topups"])


def test_manual_empty_unlimited_group_only_with_explicit_expectation(client):
    save(groups=[group(limit=None)])
    assert client.post(POST, headers=PM, json=body()).status_code == 400
    result = client.post(POST, headers=PM, json=body(expect_record_only=True)).json()
    use = result["topups"][0]["use"]
    assert use["recipient_count"] == 0 and use["record_only"] and not use["shared"]
