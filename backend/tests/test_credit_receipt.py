"""자동 장부 — 격리 DB와 합성 관측. 실제 계정·서버·장부를 읽지 않는다."""
import sqlite3
import uuid
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from types import SimpleNamespace

import pytest

from app import db
from app.repo import event_journal, hf_balance, manage_credit_plan as credit, manage_credit_receipt as receipt
from app.repo import workspace_console as console
from app.repo.manage_member_table import member_table
from app.repo.manage_quota import my_quota
from app.routers import _proxy
from hf_balance_fixtures import COLLECTOR, EMAIL, observation
from test_credit_topup_use import (
    A, B, GROUP, PERSON, PM, POOL, POST, T, URL, WS, add, assign, body, group, people, push, save,
    setup_group, shares, state, update, workspace,
)
from test_hf_roster_sync import mail, report
from test_workspace_console import TODAY, client, isolated  # noqa: F401

API = URL + "/receipts"
TABLE = "/api/manage/member-table?workspace_id=sub"
DAY = 86_400_000
START = credit.day_ms(TODAY)
END = START + 600_000
NOW = START + DAY // 2
PC2 = "22222222-2222-4222-8222-222222222222"


@pytest.fixture(autouse=True)
def ledger(workspace, monkeypatch):
    monkeypatch.setattr(receipt, "time", SimpleNamespace(time=lambda: NOW / 1000))
    with db.get_connection() as conn:
        conn.execute("INSERT INTO workspace_registry(id,name) VALUES('main','Main')")
        conn.execute("INSERT INTO workspace_console(workspace_id,tier) VALUES('main','main'),('b','sub'),('c','sub')")


def store(items, reporter=EMAIL, received=NOW):
    with db.get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        result = hf_balance.store(conn, reporter, None, 1, items, received_at_ms=received)
        assert len(result["stored"]) == len(items)
    return items


def collect(seq, when, main, sub, *, pc=COLLECTOR, reporter=EMAIL, received=NOW, **others):
    cid = str(uuid.uuid4())
    return store([observation(round(value * 100), when, seq, ws, collection_id=cid, collector_id=pc)
                  for ws, value in dict(main=main, sub=sub, **others).items() if value is not None],
                 reporter, received)


def transfer(fall=2000, gain=2000, *, start=START, end=END, pc=COLLECTOR, **others):
    collect(1, start, fall, 0, pc=pc, **dict.fromkeys(others, 0))
    collect(2, end, 0, gain, pc=pc, **others)


def settings(ws=WS):
    return credit.get_settings(ws, include_receipts=True)


def pending(ws=WS):
    return settings(ws)["receipts"]["pending"]


def confirm(revision=0, **changes):
    return dict(body(revision, POOL), action="confirm", kind="topup", start_ms=START, end_ms=END,
                found_credits=2000) | changes


def dismiss(revision=0, **changes):
    return dict(action="dismiss", revision=revision, id=T, start_ms=START, end_ms=END, found_credits=2000) | changes


def decide(data):
    return credit.save_receipt(WS, data, "editor")


def decisions():
    with db.get_connection() as conn:
        return [dict(r) for r in conn.execute("SELECT * FROM workspace_credit_receipt")]


def test_individual_and_simultaneous_receipts():
    main, sub = 100000, 0
    collect(1, START, main, sub, b=0)
    for seq, amount in enumerate([2000, 5000, 1500, 5000], 2):
        main -= amount
        sub += amount
        collect(seq, START + seq, main, sub, b=0)
    collect(6, START + 6, main - 71000, sub + 20000, b=51000)
    assert [p["credits"] for p in pending()] == [20000, 5000, 1500, 5000, 2000]
    assert [p["credits"] for p in pending("b")] == [51000]
    assert not any(p["approx"] for p in pending())
    decide(dismiss(start_ms=START + 5, end_ms=START + 6, found_credits=20000))
    assert len(pending("b")) == 1


@pytest.mark.parametrize("fall,gain,amount,approx", [
    (40000, 39744, 40000, False), (2000, 1900, 2000, False), (2000, 1899.99, 1900, True),
    (2000, 1550.5, 1551, True), (100, 100, 100, False), (100, 99.99, None, None),
    (1999.99, 2000, None, None),
])
def test_h4_usage_during_transfer(fall, gain, amount, approx):
    transfer(fall, gain)
    assert [(p["credits"], p["approx"]) for p in pending()] == ([] if not amount else [(amount, approx)])


@pytest.mark.parametrize("other,approx", [(99, False), (98.99, True), (101, False), (101.01, True)])
def test_other_increases_even_under_100_and_one_credit_tolerance(other, approx):
    transfer(2000, 1900, b=other)
    assert [(p["credits"], p["approx"]) for p in pending()] == [(1900, approx)]


def test_h4_refund_or_cancellation_without_main_decrease():
    transfer(0, 23.5, b=979.42, c=200)
    assert not pending() and not pending("b") and not pending("c")


@pytest.mark.parametrize("main,sub", [(None, 0), (2000, None)])
def test_h4_missing_balance_breaks_interval(main, sub):
    transfer()
    collect(3, END + 1, main, sub)
    collect(4, END + 2, -2000, 4000)
    assert [p["end_ms"] for p in pending()] == [END]


def test_h4_long_offline_gap_keeps_range_and_approximation():
    transfer(85000, 15394.5, start=START - 2 * DAY, b=50307, c=4340)
    for ws, amount in ((WS, 15395), ("b", 50307), ("c", 4340)):
        assert pending(ws) == [dict(start_ms=START - 2 * DAY, end_ms=END, day=TODAY, credits=amount, approx=True)]


def test_r1_r2_separate_reporters_allow_sequence_gap_delayed_and_replayed():
    last = collect(12, END, 0, 2000)
    collect(11, END - 1, 2000, 0, reporter="other@example.test")
    assert pending() == []
    collect(10, START, 2000, 0)
    store(last)
    assert len(pending()) == 1


def test_r3_two_adjacent_transfers_win_over_short_combined_interval():
    collect(1, START, 10000, 0)
    collect(2, START + 10, 8000, 2000)
    collect(3, START + 20, 5000, 5000)
    collect(1, START + 8, 10000, 0, pc=PC2)
    collect(2, START + 12, 5000, 5000, pc=PC2)
    assert [p["credits"] for p in pending()] == [3000, 2000]


def test_r4_decision_blocks_overlap_before_selection_but_not_touching():
    transfer(end=START + 8)
    decide(dismiss(end_ms=START + 8))
    transfer(start=START + 7, end=START + 9, pc=PC2)
    collect(3, START + 18, -1000, 3000)
    assert [(p["start_ms"], p["credits"]) for p in pending()] == [(START + 8, 1000)]


def test_r5_incomplete_collection_and_other_space_conflict():
    collect(1, START, 2000, 0, b=0)
    last = collect(2, END, 0, 1900)
    assert [(p["credits"], p["approx"]) for p in pending()] == [(1900, True)]
    store([observation(10000, END, 2, "b", collection_id=last[0]["collection_id"])])
    assert not pending()[0]["approx"]
    collect(1, END, None, None, pc=PC2, b=120)
    assert pending()[0]["approx"] and not pending("b")


def test_r6_h4_already_entered_manual_share_consumed_only_once():
    setup_group()
    transfer()
    collect(3, END + 1, -2000, 4000)
    add(credits=2000)
    assert [p["start_ms"] for p in pending()] == [END]
    add(2, POOL, credits=2000, id=B)
    assert pending() == []


@pytest.mark.parametrize("action,remaining", [
    ("deleted_topup", 1), ("dismissed", 1), ("deleted_regular", 1),
    ("live_topup", 0), ("live_regular", 0),
])
def test_f1_manual_replacement_before_second_transfer(action, remaining):
    transfer()
    if action == "dismissed":
        decide(dismiss())
    elif action.endswith("regular"):
        regular = confirm(kind="regular", credits=2000)
        del regular["use"]
        decide(regular)
        if action == "deleted_regular":
            decide(dict(action="delete", revision=1, id=T))
    else:
        decide(confirm(credits=2000))
        if action == "deleted_topup":
            credit.save_topup(WS, dict(action="delete", revision=1, id=T), "editor")
    add(2 if action.startswith("deleted") else 1, POOL, id=B, credits=2000)
    collect(3, END + 1, -2000, 4000)
    assert [p["start_ms"] for p in pending()] == [END] * remaining


def test_f1_earlier_manual_entry_stays_matched_after_dismissing_second():
    transfer()
    collect(3, END + 1, -2000, 4000)
    add(0, POOL, id=B, credits=2000)
    with db.get_connection() as conn:
        conn.execute("UPDATE workspace_credit_topup SET created_at='2026-01-01 00:00:00' WHERE id=?", (B,))
    assert [p["start_ms"] for p in pending()] == [END]
    assert not decide(dismiss(1, start_ms=END, end_ms=END + 1))["receipts"]["pending"]


def test_r7_same_timestamp_conflict_invalidates_both_intervals():
    transfer()
    collect(3, END + 1, -2000, 4000)
    collect(1, END, 100, None, pc=PC2)
    assert pending() == []


def test_r8_lookback_inclusive_previous_collection_and_kst_midnight():
    boundary = NOW - 31 * DAY
    collect(1, boundary - 2, 6000, 0)
    collect(2, boundary - 1, 4000, 2000)
    collect(3, boundary, 2000, 4000)
    collect(4, START - 1, 2000, 4000)
    collect(5, START, 0, 6000)
    assert [(p["start_ms"], p["day"]) for p in pending()] == [(START - 1, TODAY), (boundary - 1, "2026-08-29")]
    add(0, POOL, day="2026-09-28", credits=2000)
    assert [p["end_ms"] for p in pending()] == [boundary]


@pytest.mark.parametrize("offset", [0, 1])
def test_h4_multiple_pcs_one_transfer_shortest_interval(offset):
    transfer()
    transfer(start=START + offset, end=END - offset, pc=PC2)
    assert [(p["start_ms"], p["end_ms"]) for p in pending()] == [(START + offset, END - offset)]


@pytest.mark.parametrize("change", [
    "started_at_ms=started_at_ms-1", "collection_id='mixed'", "observed_at_ms=observed_at_ms-1",
    "time_quality='reversed'", "time_quality='future'", f"received_at_ms={NOW+1}",
])
def test_bad_collection_or_time_is_not_evidence(change):
    transfer()
    with db.get_connection() as conn:
        conn.execute(f"UPDATE hf_balance_obs SET {change} WHERE collection_seq=2 AND workspace_id='main'")
    assert not pending()


def test_reported_clock_ahead_is_not_yet_visible():
    transfer(end=NOW + 1)
    assert not pending()


@pytest.mark.parametrize("fall,expected", [
    (2000, [(2000, False)]), (1999.98, [(2000, False)]), (1999.90, []), (0, []),
])
def test_f3_main_precision_tolerance(fall, expected):
    transfer(fall, 2000)
    with db.get_connection() as conn:
        conn.execute("UPDATE hf_balance_obs SET precision_error_c=2 WHERE workspace_id='main'")
    assert [(p["credits"], p["approx"]) for p in pending()] == expected


@pytest.mark.parametrize("other", ["missing", "conflict"])
def test_f3_main_precision_with_uncertain_other_space(other):
    collect(1, START, 1999.98, 0, b=0)
    collect(2, END, 0, 2000, b=0 if other == "conflict" else None)
    if other == "conflict":
        collect(1, END, None, None, pc=PC2, b=100)
    with db.get_connection() as conn:
        conn.execute("UPDATE hf_balance_obs SET precision_error_c=1 WHERE workspace_id='main'")
    assert [(p["credits"], p["approx"]) for p in pending()] == [(2000, True)]


def test_f3_multi_space_one_credit_gap_with_main_error():
    transfer(2000, 1900, b=99)
    with db.get_connection() as conn:
        conn.execute("UPDATE hf_balance_obs SET precision_error_c=2 WHERE workspace_id='main'")
    assert [(p["credits"], p["approx"]) for p in pending()] == [(1900, False)]


@pytest.mark.parametrize("error,approx,fall,gain", [
    (None, True, 2000, 2000), (1, False, 2000, 2000), (0, False, 2000, 2000),
    (1, True, 100, 100), (1, True, 2000, 1900), (1, True, 2000.50, 2000),
])
def test_precision_can_change_strict_threshold(error, approx, fall, gain):
    transfer(fall, gain)
    with db.get_connection() as conn:
        conn.execute("UPDATE hf_balance_obs SET precision_error_c=?", (error,))
    assert pending()[0]["approx"] is approx


def test_no_main_archived_inactive_and_missing_observations(client):
    transfer()
    with db.get_connection() as conn:
        conn.execute("UPDATE workspace_console SET status='done' WHERE workspace_id='sub'")
    assert pending()
    with db.get_connection() as conn:
        conn.execute("UPDATE workspace_console SET archived=1 WHERE workspace_id='sub'")
    assert "receipts" not in settings()
    assert client.post(API, headers=PM, json=confirm()).status_code == 409
    with db.get_connection() as conn:
        conn.execute("UPDATE workspace_console SET archived=0,status='inactive' WHERE workspace_id='sub'")
        conn.execute("DELETE FROM workspace_console WHERE tier='main'")
    assert not pending()
    with db.get_connection() as conn:
        conn.execute("INSERT INTO workspace_console(workspace_id,tier) VALUES('main','main')")
        conn.execute("DROP TABLE hf_balance_obs")
    assert not pending()


def test_damaged_schema_disables_only_receipt_queries(client):
    transfer()
    with db.get_connection() as conn:
        conn.execute("DROP INDEX idx_hf_balance_obs_latest")
    assert client.get(URL + "/settings", headers=PM).status_code == 200
    for response in (client.get(URL + "/settings?receipts=1", headers=PM),
                     client.post(API, headers=PM, json=confirm())):
        assert response.status_code == 503 and response.json()["detail"]["code"] == "balance_schema_mismatch"
    assert not decisions()


def test_f2_member_table_survives_balance_schema_error(client):
    setup_group()
    transfer()
    with db.get_connection() as conn:
        conn.execute("DROP INDEX idx_hf_balance_obs_latest")
    response = client.get(TABLE + "&receipts=1", headers=PM)
    assert response.status_code == 200
    data = response.json()
    assert data["receipts_unavailable"] is True and data["caps"]["credit"]
    assert data["credit"]["groups"][0]["id"] == A
    assert "receipt_version" not in data["credit"] and "receipts" not in data["credit"]
    assert "receipts_unavailable" not in client.get(TABLE, headers=PM).json()
    assert "receipts_unavailable" not in client.get(TABLE + "&receipts=1").json()


def test_confirm_edited_topup_does_not_consume_next_or_revive_after_delete(client):
    transfer()
    collect(3, END + 1, -1000, 3000)
    result = client.post(API, headers=PM, json=confirm(note="  수정  ", day="2026-09-27"))
    assert result.status_code == 200
    data = result.json()
    assert data["plan"]["revision"] == 1 and data["receipt_version"] == 1
    assert [(t["day"], t["credits"], t["note"]) for t in data["topups"]] == [("2026-09-27", 1000, "수정")]
    assert decisions()[0]["found_credits"] == 2000 and decisions()[0]["credits"] is None
    assert data["receipts"]["pending"] == pending()
    assert client.post(POST, headers=PM, json=update(1, credits=1000)).status_code == 200
    assert [p["credits"] for p in pending()] == [1000]
    assert client.post(POST, headers=PM, json=dict(action="delete", revision=2, id=T)).status_code == 200
    assert [p["start_ms"] for p in pending()] == [END]
    assert decisions()[0]["decision"] == "topup"
    assert client.post(POST, headers=PM, json=body(3, POOL)).status_code == 409
    assert client.post(API, headers=PM, json=dismiss(3, start_ms=END, end_ms=END+1, found_credits=1000)).status_code == 409


def quota_values(data):
    return [(row["quota_boost"], row.get("quota_effective"), row.get("quota_total"),
             row["remaining"], row["used_period"]) for row in data["groups"] + data["members"]]


def test_h4_recurring_confirmation_has_no_quota_or_schedule_effect(client):
    setup_group(recurring_auto=False, recurring_topup=500)
    transfer()
    before = settings()
    regular = confirm(1, kind="regular", day="2026-09-01", note="  정기  ")
    del regular["use"]
    result = client.post(API, headers=PM, json=regular).json()
    assert result["receipts"] == dict(pending=[], regular=[dict(id=T, day="2026-09-01", note="정기", credits=1000)])
    assert not result["topups"] and not shares()
    assert quota_values(result) == quota_values(before)
    for field in ("cycle_start", "cycle_end"):
        assert result[field] == before[field]
    assert result["plan"]["recurring_auto"] is False and result["plan"]["recurring_topup"] == 500
    assert credit.plan_view(WS)["pool"]["topups_month"] == dict(credits=0, count=0)
    with db.get_connection() as conn:
        conn.execute("DELETE FROM hf_balance_obs")
    assert settings()["receipts"] == result["receipts"]
    delete = dict(action="delete", revision=2, id=T)
    deleted = client.post(API, headers=PM, json=delete).json()
    assert deleted["plan"]["revision"] == 3 and deleted["receipts"] == dict(pending=[], regular=[])
    row = decisions()[0]
    assert row["decision"] == "dismissed" and all(row[k] is None for k in ("day", "credits", "note"))
    transfer()
    assert not pending()
    assert client.post(API, headers=PM, json=dict(delete, revision=3)).status_code == 409
    events = {e["details"]["revision"]: e["fields"] for e in event_journal.list_audit_events()}
    assert events[2] == [f"receipts.{T}.regular"] and events[3] == [f"receipts.{T}.deleted"]


@pytest.mark.parametrize("decision", ["dismiss", "confirm"])
@pytest.mark.parametrize("offset", [-1, 1])
def test_decisions_cover_short_and_long_reobservations(decision, offset):
    transfer()
    decide(dismiss() if decision == "dismiss" else confirm(note="  "))
    transfer(start=START + offset, end=END - offset, pc=PC2)
    assert not pending()
    result = settings()
    assert len(result["topups"]) == int(decision == "confirm")
    if result["topups"]:
        assert result["topups"][0]["note"] is None
    event, = event_journal.list_audit_events()
    assert f"receipts.{T}.{decisions()[0]['decision']}" in event["fields"]
    assert event["details"]["expected_revision"] == 0 and event["details"]["fields_complete"]


@pytest.mark.parametrize("period,day,in_cycle,after_base", [
    ("month", TODAY, True, True), ("week", "2026-09-28", True, True),
    ("day", "2026-09-28", False, True), ("month", "2026-08-30", False, False),
])
@pytest.mark.parametrize("baseline", [True, False])
def test_pool_quota_usage_and_allocation_lifecycle(period, day, in_cycle, after_base, baseline):
    save(groups=[group(allowed_models=["image"])], members=[assign(i) for i in range(1, 4)],
         recurring_topup=0, recurring_auto=True, recurring_period=period, recurring_anchor="2026-09-28")
    transfer()
    push(1, 10)
    if baseline:
        with db.get_connection() as conn:
            conn.execute("UPDATE workspace_console SET alloc_base=3000,alloc_base_day='2026-08-30' WHERE tier='main'")

    def check(amount):
        current = amount if in_cycle else 0
        data = settings()
        assert sum(t["credits"] for t in data["topups"]) == amount
        assert len(data["topups"]) == int(amount > 0)
        assert credit.my_models(WS, mail(1))["allowed_models"] == ["image"]
        for person in data["members"]:
            assert person["quota_boost"] == current and person["quota_effective"] == 10000 + current
            assert person["remaining"] == 10000 + current - (10 if person["email"] == mail(1) else 0)
        assert my_quota(WS, mail(1))["quota_boost"] == current
        overview = console.overview()
        sub, = overview["subs"]
        assert sub["topups_cycle"] == dict(credits=current, count=int(current > 0))
        assert sub["balance"] == 2000 and sub["used_all"] == 10
        allocation = overview["allocation"]
        assert allocation["allocated"] == (3000 + (amount if after_base else 0) if baseline else 2010)
        assert credit.plan_view(WS)["pool"]["topups_month"]["credits"] == (amount if after_base else 0)

    check(0)
    decide(confirm(1, day=day, use=GROUP, expect_record_only=not in_cycle))
    check(1000)
    credit.save_topup(WS, update(2, day=day, credits=500), "editor")
    check(500)
    credit.save_topup(WS, dict(action="delete", revision=3, id=T), "editor")
    check(0)
    assert not shares() and not pending()


@pytest.mark.parametrize("use,mode,limit", [(GROUP, "person", None), (PERSON, "person", None),
                                             (PERSON, "group", 100), (PERSON, "none", None)])
def test_record_only_confirmation_and_edit(use, mode, limit, client):
    if mode == "none":
        report(1)
        save()
    else:
        setup_group(mode, limit)
    transfer()
    data = settings()
    if use == GROUP:
        assert data["groups"][0]["topup_record_only"] and data["groups"][0]["topup_recipients"] == 0
    else:
        assert people(data)[mail(1)]["topup_record_only"] and not people(data)[mail(1)]["topup_eligible"]
    request = confirm(1, use=use, expect_record_only=True)
    assert client.post(API, headers=PM, json=dict(request, expect_record_only=False)).status_code == 409
    result = client.post(API, headers=PM, json=request).json()
    saved = result["topups"][0]["use"]
    assert saved["record_only"] and not saved["shared"] and not saved["active_count"] and "end_day" not in saved
    row, = shares()
    assert row["record_only"] == 1 and row["ended_at"] and row["credits_c"] == 100000
    assert row["account_email"] == (mail(1) if use == PERSON else "")
    assert row["group_id"] == ("" if mode == "none" else A)
    assert row["period"] == "day" and row["start_day"] == row["end_day"] == TODAY
    assert quota_values(result) == quota_values(data)
    assert client.post(POST, headers=PM, json=update(2, use=GROUP)).status_code == 409
    assert client.post(POST, headers=PM, json=update(2, day="2026-08-01", credits=12)).status_code == 200
    assert shares() == [dict(row, credits_c=1200)]
    assert client.post(POST, headers=PM, json=dict(action="delete", revision=3, id=T)).status_code == 200
    assert not shares() and not pending()


@pytest.mark.parametrize("period", ["week", "day"])
def test_previous_cycle_auto_only_and_preview_mismatch(client, period):
    setup_group(limit=0, recurring_auto=True, recurring_period=period, recurring_anchor=TODAY)
    transfer()
    request = confirm(1, use=PERSON, day="2026-09-28", expect_record_only=True)
    assert client.post(POST, headers=PM, json=body(use=PERSON, day=request["day"], expect_record_only=True)).status_code == 400
    assert client.post(API, headers=PM, json=dict(request, expect_record_only=False)).status_code == 409
    assert client.post(API, headers=PM, json=dict(request, day=TODAY)).status_code == 409
    assert client.post(API, headers=PM, json=request).status_code == 200
    assert shares()[0]["record_only"] == 1


def test_zero_limit_and_unlimited_direct_quota_are_real_allocations():
    save(groups=[group(limit=0), group(B, limit=None)], members=[assign(1), assign(2, B, quota=0)])
    transfer()
    assert all(m["topup_eligible"] and not m["topup_record_only"] for m in settings()["members"])
    decide(confirm(1, use=PERSON, expect_record_only=False))
    result = add(2, dict(PERSON, email=mail(2)), id=B, expect_record_only=False)
    assert [m["quota_boost"] for m in result["members"]] == [1000, 1000]
    assert all(not r["record_only"] for r in shares())


def test_invalid_record_targets_never_allowed(client):
    save(groups=[group(limit=0)])
    report(1)
    with db.get_connection() as conn:
        conn.execute("INSERT INTO account(email,name,password_hash,hidden) VALUES(?,'Hidden','x',1)", (mail(1),))
        conn.executemany("INSERT INTO workspace_member(workspace_id,account_email) VALUES(?,?)",
                         [("main", mail(2)), (WS, "admin@millionvolt.com"), (WS, "bad")])
    transfer()
    assert not any(m["topup_record_only"] for m in settings()["members"])
    for use in [GROUP, dict(GROUP, group_id=B)] + [dict(PERSON, email=e) for e in
                                                    (mail(1), mail(2), mail(3), "bad", "admin@millionvolt.com")]:
        assert client.post(API, headers=PM, json=confirm(1, use=use, expect_record_only=True)).status_code == 400
    assert not shares() and not decisions()


def test_strict_receipt_contract_and_permission(client):
    transfer()
    assert client.post(API, json=confirm()).status_code == 403
    assert client.post(API.replace("/sub/", "/missing/"), headers=PM, json=confirm()).status_code == 404
    assert client.post(API, headers=PM, json=confirm(day="2026-09-30")).status_code == 400
    for changes in [
        dict(use=None), dict(use={}), dict(use=dict(GROUP, record_only=True)), dict(record_only=True),
        dict(kind="regular"), dict(kind="other"), dict(action="delete"), dict(action="dismiss"),
        dict(id="A" * 32), dict(id="abc"), dict(day="2026-02-29"), dict(day="20260929"),
        dict(revision=True), dict(revision=-1), dict(revision=2**63), dict(start_ms=-1),
        dict(end_ms=START), dict(end_ms=2**53), dict(start_ms="0"), dict(found_credits=0),
        dict(found_credits=True), dict(credits=1.1), dict(credits=10**9), dict(credits="1"),
        dict(note=123), dict(expect_record_only=None), dict(expect_record_only=1),
    ]:
        assert client.post(API, headers=PM, json=confirm(**changes)).status_code == 422, changes
    data = confirm()
    del data["use"]
    assert client.post(API, headers=PM, json=data).status_code == 422
    assert not decisions() and not state()["workspace_credit_plan"]


@pytest.mark.parametrize("late", ["amount", "interval", "manual"])
def test_recheck_under_lock_rejects_changed_candidate(client, late):
    transfer(2000, 1900)
    assert pending()[0]["credits"] == 2000
    if late == "interval":
        transfer(2000, 1900, start=START + 1, pc=PC2)
    elif late == "amount":
        with db.get_connection() as conn:
            cid = conn.execute("SELECT collection_id FROM hf_balance_obs WHERE collection_seq=2").fetchone()[0]
        store([observation(10000, END, 2, "b", collection_id=cid)])
        assert pending()[0]["credits"] == 1900
    else:
        add(0, POOL, id=B, credits=2000)
    for action in (confirm, dismiss):
        assert client.post(API, headers=PM, json=action(int(late == "manual"))).status_code == 409
    assert not decisions()


@pytest.mark.parametrize("race", ["repeat", "different_id", "dismiss", "group_change"])
def test_only_one_writer_commits(race):
    setup_group()
    transfer()
    ready = Barrier(2)

    def submit(operation):
        ready.wait(timeout=10)
        try:
            return operation()["plan"]["revision"]
        except credit.CreditPlanConflict:
            return "conflict"

    def accept():
        return decide(confirm(1, use=GROUP))

    other = {"repeat": accept, "different_id": lambda: decide(confirm(1, id=B, use=GROUP)),
             "dismiss": lambda: decide(dismiss(1, id=B)), "group_change": lambda: save(1, [group(mode="group")])}
    with ThreadPoolExecutor(max_workers=2) as pool:
        assert set(pool.map(submit, (accept, other[race]))) == {2, "conflict"}
    assert settings()["plan"]["revision"] == 2 and len(state()["audit_event"]) == 2
    assert len(decisions()) == (0 if settings()["groups"][0]["limit_mode"] == "group" else 1)
    assert len(shares()) == 2 * len(settings()["topups"])


@pytest.mark.parametrize("table", ["workspace_credit_topup", "workspace_credit_topup_share",
                                   "workspace_credit_receipt", "workspace_credit_plan", "audit_event"])
def test_each_write_failure_rolls_back_everything(table):
    setup_group()
    transfer()
    before = state()
    with db.get_connection() as conn:
        event = "UPDATE" if table == "workspace_credit_plan" else "INSERT"
        conn.execute(f"CREATE TRIGGER fail_entry AFTER {event} ON {table} BEGIN SELECT RAISE(ABORT,'injected'); END")
    with pytest.raises(sqlite3.IntegrityError, match="injected"):
        decide(confirm(1, use=GROUP))
    assert state() == before and not decisions() and pending()


def test_id_collision_across_workspaces_and_orphan_shares(client):
    transfer()
    credit.save_topup("main", body(0, POOL), "editor")
    assert client.post(API, headers=PM, json=dismiss()).status_code == 409
    assert client.post(API, headers=PM, json=confirm()).status_code == 409
    with db.get_connection() as conn:
        conn.execute("INSERT INTO workspace_credit_topup_share(topup_id,workspace_id,account_email,use_kind,group_id,"
                     "credits_c,period,start_day,end_day) VALUES(?,'main','','group',?,1,'day',?,?)", (B, A, TODAY, TODAY))
    assert client.post(API, headers=PM, json=dismiss(id=B)).status_code == 409
    assert client.post(POST, headers=PM, json=body(0, POOL, id=B)).status_code == 409
    assert not decisions()


def test_opt_in_only_and_no_recipient_or_reporter_leak(client, monkeypatch):
    setup_group()
    transfer()
    data = client.get(TABLE + "&receipts=1", headers=PM).json()["credit"]
    assert data["receipt_version"] == 1 and data["topup_use_version"] == 2
    assert data["receipts"] == client.get(URL + "/settings?receipts=1", headers=PM).json()["receipts"]
    assert data["receipts"]["pending"] == [dict(start_ms=START, end_ms=END, credits=2000, day=TODAY, approx=False)]
    assert EMAIL not in str(data) and COLLECTOR not in str(data)
    monkeypatch.setattr(receipt, "observations", lambda *_: pytest.fail("후보 조회 불필요"))
    viewer = client.get(TABLE + "&receipts=1").json()
    assert viewer["credit"] is None
    assert all(k not in str(viewer) for k in ("receipts", "topup_record_only", "recipient_count", "found_credits"))
    assert client.get(URL + "/settings?receipts=1").status_code == 403
    assert "receipts" not in client.get(URL + "/settings", headers=PM).json()
    assert "receipts" not in member_table(WS, with_credit=True)["credit"]
    assert "receipts" not in settings("main")
    conflict = client.post(API, headers=PM, json=confirm())
    assert conflict.status_code == 409 and "receipts" not in conflict.json()["detail"]["latest"]
    for data in [credit.plan_view(WS), my_quota(WS, mail(1)), credit.my_models(WS, mail(1))]:
        assert "receipts" not in data


def test_h5_new_screen_old_server_passthrough_and_proxy_conflict(client, monkeypatch):
    old = {"topup_use_version": 2, "topups": [], "members": [], "groups": []}
    calls = []

    def remote(method, url, **kwargs):
        calls.append((method, url, kwargs["body"]))
        return (200, old) if method == "GET" else (409, {"detail": "충돌"})

    monkeypatch.setattr(_proxy, "proxying", lambda: True)
    monkeypatch.setattr(_proxy, "base_url", lambda: "http://fixture.invalid")
    monkeypatch.setattr(_proxy, "token", lambda: "fixture")
    monkeypatch.setattr(_proxy, "raw_request", remote)
    query = URL + "/settings?receipts=1"
    data = client.get(query).json()
    assert data == old and "receipt_version" not in data
    assert calls == [("GET", "http://fixture.invalid" + query, None)]
    result = client.post(API, json=confirm())
    assert result.status_code == 409 and result.json()["detail"] == "충돌"
    assert calls[-1] == ("POST", "http://fixture.invalid" + API, confirm())
    assert not decisions()


def test_h5_old_screen_new_server_keeps_old_contract_and_protects_record_only(client):
    setup_group("group")
    transfer()
    old = client.get(TABLE, headers=PM).json()["credit"]
    assert old["topup_use_version"] == 2 and "receipt_version" not in old and "receipts" not in old
    assert not people(old)[mail(1)]["topup_eligible"] and "topup_record_only" not in str(old)
    assert client.post(POST, headers=PM, json=body(use=PERSON)).status_code == 400
    assert client.post(POST, headers=PM, json=body(use=GROUP, id=B)).status_code == 200
    assert client.post(POST, headers=PM, json=body(2, PERSON, expect_record_only=True)).status_code == 200
    before = state()
    row = dict(id=T, day=TODAY, credits=1000)
    for change in ([], [dict(row, id=A)], [dict(row, credits=1)]):
        payload = dict(revision=3, topups=[dict(row, id=B), *change])
        assert client.put(URL, headers=PM, json=payload).status_code == 409
        assert state() == before
    payload = dict(revision=3, topups=[dict(row, id=B), dict(row, day="2026-09-03", note="기록")])
    assert client.put(URL, headers=PM, json=payload).status_code == 200
    assert state()["workspace_credit_topup_share"] == before["workspace_credit_topup_share"]


def test_decisions_older_than_lookback_still_block_spanning_intervals():
    start = NOW - 34 * DAY
    with db.get_connection() as conn:
        conn.execute("INSERT INTO workspace_credit_receipt(id,workspace_id,start_ms,end_ms,found_credits,decision) "
                     "VALUES(?,'sub',?,?,100,'dismissed')", (T, start + DAY, start + 2 * DAY))
    transfer(start=start)
    assert not pending()


def test_shared_group_confirmation_replay_and_audit(client):
    setup_group(mode="group", limit=0)
    transfer()
    request = confirm(1, use=GROUP, note="  비공개  ", expect_record_only=False)
    result = client.post(API, headers=PM, json=request).json()
    assert result["groups"][0]["quota_boost"] == 1000 and len(shares()) == 1
    assert result["topups"][0]["note"] == "비공개" and result["receipts"]["pending"] == []
    for retry in (request, dict(request, id=B, revision=2), dismiss(2, id=B)):
        assert client.post(API, headers=PM, json=retry).status_code == 409
    events = [e for e in event_journal.list_audit_events() if e["details"]["revision"] == 2]
    event, = events
    assert event["action"] == "workspace.credit_plan_changed"
    assert {f"receipts.{T}.topup", f"topups.{T}.use", f"topups.{T}.credits"} <= set(event["fields"])
    assert not any(value in str(event) for value in ("비공개", mail(1), COLLECTOR, str(START)))
    assert len(decisions()) == 1 and settings()["plan"]["revision"] == 2


def test_failed_response_rolls_back_confirmation(monkeypatch):
    setup_group()
    transfer()
    before = state()

    def fail(*args, **kwargs):
        raise RuntimeError("injected")

    monkeypatch.setattr(credit, "_get_settings", fail)
    with pytest.raises(RuntimeError, match="injected"):
        decide(confirm(1, use=GROUP))
    assert state() == before and not decisions()


def test_h5_new_screen_old_member_table_via_central_proxy(monkeypatch):
    import io
    import json
    from email.message import Message
    from urllib.error import HTTPError
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    old = {"credit": {"topup_use_version": 1, "topups": []}}
    calls = []

    def upstream(request, timeout):
        calls.append((request.method, request.full_url, request.data))
        if request.method == "POST":
            raise HTTPError(request.full_url, 409, "conflict", Message(), io.BytesIO(b'{"detail":"conflict"}'))
        response = io.BytesIO(json.dumps(old).encode())
        response.status, response.headers = 200, Message()
        response.headers["Content-Type"] = "application/json"
        return response

    monkeypatch.setattr(_proxy, "proxying", lambda: True)
    monkeypatch.setattr(_proxy, "is_worker_hub", lambda: True)
    for reader in ("_connection_pair", "_stored_connection"):  # 쓰기는 저장된 연결을 먼저 읽고 같은지 견준다
        monkeypatch.setattr(_proxy, reader, lambda: ("http://fixture.invalid", "fake"))
    monkeypatch.setattr(_proxy, "_open", upstream)
    app = FastAPI()
    app.middleware("http")(_proxy.data_proxy_middleware)
    with TestClient(app, base_url="http://127.0.0.1") as http:
        query = TABLE + "&receipts=1"
        assert http.get(query).json() == old
        assert calls == [("GET", "http://fixture.invalid" + query, None)]
        conflict = http.post(API, json=dismiss())
        assert conflict.status_code == 409 and conflict.json() == {"detail": "conflict"}
        assert calls[-1][:2] == ("POST", "http://fixture.invalid" + API) and json.loads(calls[-1][2]) == dismiss()
    assert not decisions()
