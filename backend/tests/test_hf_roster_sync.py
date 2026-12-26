"""힉스필드 명단 맞춤 — 격리 DB·가짜 명단·메모리 중계만 사용한다."""
import sqlite3

import pytest
from fastapi import FastAPI
from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient

from app import db, deps, manage_db
from app.repo import event_journal, hf_roster_sync as sync, identity, manage_credit_plan as credit
from app.repo import manage_member_table, manage_quota, workspace_console as console
from app.routers import _proxy, manage, workspace_console as routes
from app.services import shared_connection
from test_workspace_console import client, isolated  # noqa: F401 — 같은 격리 DB와 인증 미들웨어

WS = "sub"
URL = "/api/manage/console/workspaces/sub/hf-sync"
A, B, C = "a" * 32, "b" * 32, "c" * 32
ACTOR = "acct:editor@example.test"


def mail(i):
    return f"artist{i}@example.test"


def member(i, group=None, role="Member", status="active"):
    return {"email": mail(i), "group_name": group, "hf_role": role, "hf_status": status}


def snapshot(rows, **extra):
    return {"workspace_id": WS, "members": rows, "caller_role": "Owner", "complete": True, **extra}


def apply(rows, revision=0, *, complete=True, **options):
    return sync.sync_roster(WS, revision=revision, snapshot=snapshot(rows, complete=complete),
                            actor_uid=ACTOR, **options)


def report(*indices):
    with db.get_connection() as conn:
        conn.executemany("INSERT INTO workspace_member(workspace_id, account_email, is_available) VALUES(?,?,1)",
                         [(WS, mail(i)) for i in indices])


@pytest.fixture(autouse=True)
def sub(isolated):
    with db.get_connection() as conn:
        conn.execute("INSERT INTO workspace_registry(id, name) VALUES('sub', 'Studio')")
        conn.execute("INSERT INTO workspace_console(workspace_id, tier) VALUES('sub','sub')")


def state():
    with db.get_connection() as conn:
        return {table: [tuple(r) for r in conn.execute(f"SELECT * FROM {table} ORDER BY rowid")]
                for table in ("workspace_hf_member", "workspace_credit_group", "workspace_credit_group_member",
                              "workspace_credit_plan", "workspace_credit_topup", "audit_event")}


def roster():
    return {m["email"]: m for m in credit.get_settings(WS)["members"]}


def assignments():
    return {m["email"]: (m["group_id"], m["quota"]) for m in roster().values()}


def group(gid=A, name="Practice", **extra):
    return {"id": gid, "name": name, "monthly_limit": 900, "limit_period": "week",
            "allowed_models": ["video_model"], "color": "#123456", **extra}


def save(groups, members):
    return credit.save_settings(
        WS, revision=0, groups=groups, members=members, note="계획 메모", recurring_topup=777,
        recurring_auto=False, recurring_period="week", recurring_anchor="2026-09-01", topup_day=13,
        topups=[{"day": "2026-09-17", "credits": 400, "note": "긴급"}],
    )


def test_schema_columns_and_key():
    with db.get_connection() as conn:
        info = conn.execute("PRAGMA table_info(workspace_hf_member)").fetchall()
    assert [r["name"] for r in info] == [
        "workspace_id", "account_email", "hf_role", "hf_status", "hf_group", "seen_at", "hidden_at", "synced_by",
    ]
    assert all(r["type"] == "TEXT" for r in info)
    assert [(r["name"], r["pk"]) for r in info if r["notnull"] or r["pk"]] == [
        ("workspace_id", 1), ("account_email", 2)]


def test_mud_21_partial_moves_pending_preserve_plan_and_idempotence():
    report(*range(20))
    before = save([group(), group(B, "Studio"), group(C, "MV only")],
                  [{"email": mail(i), "group_id": B, "quota": 17 + i} for i in range(6, 20)])
    rows = [member(0, role="Owner")] + [member(i, " Practice ") for i in range(1, 6)]
    rows += [member(i, "studio", status="pending" if i == 19 else "active") for i in range(6, 20)]
    rows += [member(20, status="pending")]
    result = apply(rows, 1)
    assert (result["group_changed"], result["added"], result["hidden"]) == (5, 1, 0)
    assert result["changed"] and result["revision"] == 2
    assert not result["needs_mapping"] and not result["needs_confirm"]
    assert {(c["email"], c["before"], c["after"]) for c in result["changes"]} == {
        (mail(i), None, "Practice") for i in range(1, 6)}
    after = credit.get_settings(WS)
    assert after["hf_synced_at"] and after["topups"] == before["topups"]
    for key in ("note", "recurring_topup", "recurring_auto", "recurring_period", "recurring_anchor", "topup_day"):
        assert after["plan"][key] == before["plan"][key]
    for index, old in enumerate(before["groups"]):
        for key in ("id", "name", "monthly_limit", "limit_period", "allowed_models", "color"):
            assert after["groups"][index][key] == old[key]
    people = roster()
    assert len(people) == 21 and people[mail(20)]["hf_status"] == "pending"
    assert all(people[mail(i)]["quota"] == 17 + i for i in range(6, 20))
    first = state()
    again = apply(rows[::-1], 2)
    assert not again["changed"] and again["revision"] == 2 and not again["changes"]
    assert again["added"] == again["hidden"] == again["group_changed"] == 0
    assert state() == first
    rows[-1]["hf_status"] = "active"
    assert apply(rows, 2)["revision"] == 3
    assert roster()[mail(20)]["hf_status"] == "active"


def test_hf_only_owner_invitation_and_group_count_once():
    report(1)
    result = apply([member(0, role="Owner"), member(1, "G"), member(2, status="pending"), member(3, "G")])
    assert result["new_groups"] == ["G"] and result["added"] == 3
    settings = credit.get_settings(WS)
    assert settings["groups"][0]["monthly_limit"] is None
    assert len(settings["members"]) == 4
    assert roster()[mail(0)]["hf_role"] == "Owner"
    assert roster()[mail(2)]["hf_status"] == "pending"
    assert console.overview()["subs"][0]["participants"] == {"reported": 1, "unconfirmed": 3}
    report(0, 2)
    assert len(credit.get_settings(WS)["members"]) == 4
    assert console.overview()["subs"][0]["participants"] == {"reported": 3, "unconfirmed": 1}


def test_rollback_even_after_revision_and_audit(monkeypatch):
    report(0, 1, 2, 3)
    save([group(allowed_models=[])], [{"email": mail(3), "group_id": A}])
    before = state()

    def fail(conn, *args):
        assert conn.execute("SELECT COUNT(*) FROM workspace_credit_group").fetchone()[0] == 2
        assert conn.execute("SELECT revision FROM workspace_credit_plan").fetchone()[0] == 2
        assert conn.execute("SELECT COUNT(*) FROM workspace_hf_member WHERE hidden_at IS NOT NULL").fetchone()[0] == 1
        raise sqlite3.OperationalError("forced")

    monkeypatch.setattr(sync, "_audit", fail)
    with pytest.raises(sqlite3.OperationalError, match="forced"):
        apply([member(0, "New"), member(1, "Practice"), member(2)], 1)
    assert state() == before


@pytest.mark.parametrize("total,missing,ask", [(20, 5, False), (24, 6, True), (10, 3, False), (9, 3, True)])
def test_bulk_threshold_and_post_apply_revision(total, missing, ask):
    report(*range(total))
    rows = [member(i, "Safe") for i in range(missing, total)]
    result = apply(rows)
    assert result["revision"] == 1 and result["group_changed"] == total - missing
    assert bool(result["needs_confirm"]) == ask
    if ask:
        assert result["hidden"] == 0
        bulk = result["needs_confirm"]["bulk_hide"]
        assert {r["email"] for r in bulk["targets"]} == {mail(i) for i in range(missing)}
        result = apply(rows, 1, confirm={"bulk_hide": bulk["fingerprint"]})
        assert not result["needs_confirm"]
    assert result["hidden"] == missing and len(roster()) == total - missing


def test_confirm_bound_to_targets_and_revision():
    report(*range(10))
    rows = [member(i) for i in range(4, 10)]
    token = apply(rows)["needs_confirm"]["bulk_hide"]["fingerprint"]
    confirm = {"bulk_hide": token}
    with pytest.raises(credit.CreditPlanConflict):
        apply(rows, 0, confirm=confirm)
    changed = apply([member(0), *rows[1:]], 1, confirm=confirm)
    assert changed["hidden"] == 0 and changed["needs_confirm"]["bulk_hide"]["fingerprint"] != token
    assert changed["revision"] == 2  # 새로 관측한 0번의 HF 상태도 저장됐다.
    credit.save_settings(WS, revision=2, groups=None, note="changed")
    stale = apply(rows, 3, confirm=confirm)
    assert stale["hidden"] == 0 and stale["needs_confirm"]["bulk_hide"]["fingerprint"] != token


def test_new_arrivals_do_not_bypass_bulk_confirmation_on_retry():
    report(*range(9))
    rows = [member(i) for i in range(3, 10)]
    first = apply(rows)
    assert first["added"] == 1 and first["hidden"] == 0  # 3/9에서 3/10이 된다.
    token = first["needs_confirm"]["bulk_hide"]["fingerprint"]
    retry = apply(rows, 1)
    assert not retry["changed"] and retry["needs_confirm"] == first["needs_confirm"]
    assert apply(rows, 1, confirm={"bulk_hide": token})["hidden"] == 3


def test_changed_bulk_targets_must_be_reconfirmed_even_if_now_smaller():
    report(*range(9))
    rows = [member(i) for i in range(3, 9)]
    token = apply(rows)["needs_confirm"]["bulk_hide"]["fingerprint"]
    changed = apply([member(2), *rows], 1, confirm={"bulk_hide": token})
    assert changed["hidden"] == 0 and changed["needs_confirm"]["bulk_hide"]["fingerprint"] != token


def test_plan_and_group_raw_values_survive_sync():
    save([group()], [{"email": mail(0), "group_id": A}])
    with db.get_connection() as conn:
        conn.execute("UPDATE workspace_credit_plan SET note='  옛 메모  '")
        conn.execute("""UPDATE workspace_credit_group SET allowed_models='[ "video_model" ]'""")
    before = state()
    apply([member(0, "Practice"), member(1, "Practice")], 1)
    assert state()["workspace_credit_group"] == before["workspace_credit_group"]
    assert credit.get_settings(WS)["plan"]["note"] == "  옛 메모  "


@pytest.mark.parametrize("old,new,risky", [
    (["a"], ["a", "b"], True), (["a"], [], True), (["a", "b"], ["b", "c"], True),
    (["a", "b"], ["b"], False), (["a", "b"], ["b", "a"], False), ([], ["a"], False),
])
def test_model_release_on_group_change(old, new, risky):
    report(0)
    save([group(allowed_models=old), group(B, "Next", allowed_models=new)],
         [{"email": mail(0), "group_id": A}])
    rows = [member(0, "Next")]
    result = apply(rows, 1)
    assert bool(result["needs_confirm"]) == risky
    if risky:
        confirm = {"model_release": result["needs_confirm"]["model_release"]["fingerprint"]}
        partial = apply(rows, 2, complete=False, confirm=confirm)
        assert not partial["needs_confirm"] and not partial["changed"]
        assert not apply(rows, 2, confirm={"model_release": "stale"})["changed"]
        assert assignments()[mail(0)][0] == A
        assert apply(rows, 2, confirm=confirm)["changed"]
    assert assignments()[mail(0)][0] == B


def test_sync_revision_without_usage_read(monkeypatch):
    monkeypatch.setattr(credit, "_get_settings", lambda *args: pytest.fail("full usage read"))
    for revision, name, expected in [(0, "One", 1), (1, "One", 1), (1, "Two", 2)]:
        result = apply([member(0, name)], revision)
        with db.get_connection() as conn:
            stored = conn.execute("SELECT revision FROM workspace_credit_plan WHERE workspace_id=?", (WS,)).fetchone()
        assert result["revision"] == stored[0] == expected


def test_incomplete_and_sensitive_moves():
    report(*range(6))
    save([group(), group(B, "Open", allowed_models=[])], [
        {"email": mail(0), "group_id": A, "quota": 10},
        {"email": mail(1), "group_id": B, "quota": 0},
        {"email": mail(2), "group_id": A},
        {"email": mail(3), "group_id": B, "quota": 20},
        {"email": mail(4), "group_id": B},
    ])
    rows = [member(0, "Open"), member(1), member(2), member(4), member(5, "Practice")]
    before = assignments()
    partial = apply(rows, 1, complete=False)
    assert not partial["needs_confirm"] and partial["hidden"] == 0
    assert assignments() == {**before, mail(5): (A, None)}
    result = apply(rows, 2)
    assert result["hidden"] == 0 and result["group_changed"] == 1
    assert assignments() == {**before, mail(5): (A, None), mail(4): (None, None)}
    pending = result["needs_confirm"]
    assert {t["email"] for t in pending["model_release"]["targets"]} == {mail(0), mail(2)}
    assert {t["email"] for t in pending["quota_loss"]["targets"]} == {mail(1), mail(3)}
    confirm = {kind: risk["fingerprint"] for kind, risk in pending.items()}
    assert not apply(rows, 3, complete=False, confirm=confirm)["changed"]
    done = apply(rows, 3, confirm=confirm)
    assert done["hidden"] == 1 and not done["needs_confirm"]
    assert assignments() == {mail(0): (B, 10), mail(1): (None, None), mail(2): (None, None),
                             mail(4): (None, None), mail(5): (A, None)}


def test_both_risks_for_one_person_require_both_confirmations():
    save([group()], [{"email": mail(0), "group_id": A, "quota": 30}])
    rows = [member(0)]
    pending = apply(rows, 1)["needs_confirm"]
    confirm = {kind: risk["fingerprint"] for kind, risk in pending.items()}
    assert not apply(rows, 2, confirm={"quota_loss": confirm["quota_loss"]})["changed"]
    assert assignments()[mail(0)] == (A, 30)
    assert apply(rows, 2, confirm=confirm)["changed"]
    assert assignments()[mail(0)] == (None, None)


def test_mapping_partial_apply_stale_rename_and_new():
    report(0, 1, 2)
    save([group(), group(B, "Same")], [{"email": mail(0), "group_id": A, "quota": 42}])
    with db.get_connection() as conn:
        conn.execute("UPDATE workspace_credit_group SET sort_order=sort_order+5")
    before = state()["workspace_credit_group"]
    rows = [member(0, "Lab"), member(1, "Fresh"), member(2, "same")]
    first = apply(rows, 1)
    assert first["revision"] == 2 and first["group_changed"] == 1
    assert assignments() == {mail(0): (A, 42), mail(1): (None, None), mail(2): (B, None)}
    pending = first["needs_mapping"]
    assert pending["groups"] == {"Lab": [mail(0)], "Fresh": [mail(1)]}
    assert pending["candidates"] == [{"name": "Practice", "id": A}]
    choice = {"group_map": {"Lab": A, "Fresh": None}, "mapping_fingerprint": pending["fingerprint"]}
    assert not apply(rows, 2, complete=False, **choice)["changed"]
    with pytest.raises(credit.CreditPlanConflict):
        apply(rows, 1, **choice)
    stale = apply([*rows, member(3, "Lab")], 2, **choice)
    assert stale["needs_mapping"] and stale["needs_mapping"]["fingerprint"] != pending["fingerprint"]
    assert state()["workspace_credit_group"] == before
    rows.append(member(3, "Lab"))
    retry = apply(rows, 3, **choice)
    assert not retry["changed"] and retry["needs_mapping"]
    choice["mapping_fingerprint"] = retry["needs_mapping"]["fingerprint"]
    done = apply(rows, 3, **choice)
    assert not done["needs_mapping"] and done["new_groups"] == ["Fresh"]
    assert done["renamed_groups"] == {A: "Lab"}
    after = state()["workspace_credit_group"]
    assert after[0] == tuple("Lab" if v == "Practice" else v for v in before[0])
    assert after[1] == before[1] and credit.get_settings(WS)["groups"][-1]["monthly_limit"] is None
    assert assignments()[mail(0)] == (A, 42) and assignments()[mail(3)] == (A, None)
    assert assignments()[mail(1)][0] not in (None, A, B)
    again = apply(rows, 4)
    assert not again["needs_mapping"] and not again["changed"]
    audit = str(state()["audit_event"])
    assert "workspace.hf_renamed" in audit and "@" not in audit


@pytest.mark.parametrize("bad", [
    {"Lab": C, "Fresh": None}, {"Lab": A, "Fresh": A}, {"Lab": B, "Fresh": None},
    {"Lab": A, "same": None}, {"Lab": A}, {"Lab": A, "lab": None},
])
def test_invalid_mapping_is_atomic(bad):
    save([group(), group(B, "Same")], [])
    credit.save_settings("other", revision=0, groups=[group(C, "Other")], note=None)
    rows = [member(0, "Lab"), member(1, "Fresh"), member(2, "Same")]
    pending = apply(rows, 1)["needs_mapping"]
    before = state()
    with pytest.raises(ValueError):
        apply(rows, 2, mapping_fingerprint=pending["fingerprint"], group_map=bad)
    assert state() == before


@pytest.mark.parametrize("rows", [
    [], [member(i) for i in range(501)], [{}], [dict(member(0), email="")],
    [dict(member(0), email="bad")], [dict(member(0), email="a@@example.test")],
    [dict(member(0), email="a..b@example.test")], [member(0), dict(member(1), email=" ARTIST0@EXAMPLE.TEST ")],
    [{k: v for k, v in member(0).items() if k != "group_name"}],
    [member(0, "")], [member(0, "   ")], [member(0, "—")], [member(0, "unknown")], [member(0, "그룹 없음")],
    [member(0, False)], [member(0, "x" * 65)], [member(0, "Alpha"), member(1, "alpha")],
    [member(0, role="Bad")], [member(0, status="Bad")],
])
def test_bad_members_fail_before_writing(rows):
    before = state()
    with pytest.raises(ValueError):
        apply(rows)
    assert state() == before


def test_500_members_and_64_character_name_are_valid():
    assert apply([member(i, "a" * 64) for i in range(500)])["added"] == 500


def test_case_colliding_mv_names_fail_before_writing():
    save([group(), group(B, "PRACTICE")], [])
    before = state()
    with pytest.raises(ValueError):
        apply([member(0, "Practice")], 1)
    assert state() == before


def test_hidden_scope_re_report_manual_assignment_return_and_audit(client):
    report(*range(4))
    with db.get_connection() as conn:
        conn.execute("INSERT INTO creator(uid,name) VALUES('u3','작업자')")
        conn.execute("INSERT INTO account(email,name,password_hash,status,global_role,creator_uid) "
                     "VALUES(?,'A','h','approved','member','u3')", (mail(3),))
        conn.execute("INSERT INTO project(id,name,kind,workspace_scope,workspace_id) VALUES('p','P','team','team',?)", (WS,))
        conn.execute("INSERT INTO project_member(project_id,creator_uid,project_role) VALUES('p','u3','creator')")
    manage_db.upsert_facts(mail(3), "u3", [{
        "local_gen_id": "f", "job_id": "j", "workspace_scope": "team", "workspace_id": WS,
        "model": "m", "status": "done", "real_credits": 17, "created_at": "2026-09-20T00:00:00Z",
    }])
    rows = [member(0), member(1), member(2), member(3, "G")]
    apply(rows)
    gid = roster()[mail(3)]["group_id"]
    assert credit.plan_view(WS)["pool"]["used_month"] == 17
    exported = manage_db.team_usage_export(workspace_id=WS)
    assert exported and exported[0]["user_email"] == mail(3)
    result = apply(rows[:3], 1)
    assert result["hidden"] == 1 and credit.group_emails(WS, gid) == []
    identity.record_account_status(mail(3), {"workspaces": [{"id": WS, "name": "Studio", "user_role": "member"}]})
    assert mail(3) not in roster()
    settings = credit.get_settings(WS)
    hidden, = settings["hidden_members"]
    assert hidden["email"] == mail(3) and hidden["name"] == "작업자" and hidden["last_group"] == "G"
    assert hidden["hidden_at"] and settings["hf_synced_at"] == max(r[5] for r in state()["workspace_hf_member"])
    assert console.overview()["subs"][0]["participants"] == {"reported": 3, "unconfirmed": 0}
    assert mail(3) not in {m["email"] for m in manage_member_table.member_table(WS, with_credit=True)["rows"]}
    assert identity.list_workspace_options(mail(3))[0]["member_count"] == 3
    assert identity.list_workspace_registry(account_email=mail(3), available_only=True)[0]["id"] == WS
    with db.get_connection() as conn:
        assert conn.execute("SELECT project_role FROM project_member WHERE creator_uid='u3' AND project_id='p'").fetchone()[0] == "creator"
    view = credit.plan_view(WS)
    assert view["unassigned"]["member_count"] == 3 and view["unassigned"]["used_month"] == 17
    assert view["pool"]["used_month"] == 17 and manage_db.team_usage_export(workspace_id=WS) == exported
    assert manage_quota.my_quota(WS, mail(3))["source"] == "unassigned"
    before = state()
    rejected = client.put("/api/manage/credit-plan/sub", headers={"x-actor": "pm"}, json={
        "revision": 2, "groups": [{"id": gid, "name": "G"}],
        "members": [{"email": mail(3).upper(), "group_id": gid}],
    })
    assert rejected.status_code == 400 and "숨긴" in rejected.json()["detail"] and state() == before
    assert apply(rows, 2)["restored"] == 1
    assert not credit.get_settings(WS)["hidden_members"] and roster()[mail(3)]["group_id"] == gid
    audit = str(state()["audit_event"])
    assert "workspace.hf_hidden" in audit and "workspace.hf_restored" in audit
    assert event_journal.account_target(mail(3)) in audit and "@" not in audit


def test_server_permissions_path_and_revision(client, monkeypatch):
    with db.get_connection() as conn:
        conn.executemany("INSERT INTO workspace_registry(id,name) VALUES(?,?)",
                         [(x, x) for x in ("main", "archived", "unlinked")])
        conn.execute("INSERT INTO workspace_console(workspace_id,tier) VALUES('main','main')")
        conn.execute("INSERT INTO workspace_console(workspace_id,tier,archived) VALUES('archived','sub',1)")
    body = {"revision": 0, "snapshot": snapshot([member(0)])}
    before = state()
    assert client.post(URL, json=body, headers={"x-actor": "member"}).status_code == 403
    assert client.post(URL, json=body).status_code == 403  # admin 단독에는 create_project가 없다.
    client.headers["x-actor"] = "pm"
    assert client.post(URL, json={**body, "revision": 5}).status_code == 409
    assert client.post(URL.replace("/sub/", "/main/"), json=body).status_code == 400
    for ws, code in (("main", 400), ("archived", 400), ("unlinked", 400), ("unknown", 404)):
        request = {**body, "snapshot": snapshot([member(0)], workspace_id=ws)}
        assert client.post(URL.replace("/sub/", f"/{ws}/"), json=request).status_code == code
    for invalid in ({"caller_role": "Member"}, {"caller_role": None}, {"complete": "false"}, {"complete": 1}):
        assert client.post(URL, json={**body, "snapshot": snapshot([member(0)], **invalid)}).status_code == 400
    assert state() == before
    # test_dev: AUTH on + NO_PROXY. 공유 서버도 같은 권한으로 처리한다.
    assert client.post(URL, json=body).json()["revision"] == 1
    monkeypatch.setattr(routes, "is_shared_team_server", lambda: True)
    assert client.post(URL, json=body).status_code == 409
    assert not client.post(URL, json={**body, "revision": 1}).json()["changed"]


def test_worker_post_anonymous_rejected_logged_in_relay_only(monkeypatch):
    for module in (deps, routes, _proxy, shared_connection):
        monkeypatch.setattr(module, "AUTH_ENABLED", False)
    monkeypatch.setenv("CONTENT_HUB_NO_PROXY", "0")
    monkeypatch.setattr(_proxy, "token", lambda: None)
    monkeypatch.setattr(_proxy, "_stored_connection", lambda: (_proxy.base_url(), _proxy.token()))
    calls = []

    async def forward(request):
        calls.append((request.method, request.url.path, await request.json()))
        return JSONResponse({"relayed": True})

    monkeypatch.setattr(_proxy, "_forward", forward)
    app = FastAPI()
    app.middleware("http")(_proxy.data_proxy_middleware)
    app.include_router(manage.router)
    before = state()
    body = {"revision": 0, "snapshot": snapshot([member(0)])}
    with TestClient(app, base_url="http://127.0.0.1") as http:
        assert http.post(URL, json=body).status_code == 401 and not calls
        monkeypatch.setattr(_proxy, "token", lambda: "fake")
        assert http.post(URL, json=body).json() == {"relayed": True}
        monkeypatch.setenv("CONTENT_HUB_NO_PROXY", "1")
        assert http.post(URL, json=body).status_code == 401
    assert calls == [("POST", URL, body)] and state() == before


def test_post_mapping_then_confirm_with_same_snapshot(client):
    client.headers["x-actor"] = "pm"
    save([group()], [{"email": mail(0), "group_id": A, "quota": 22}])
    body = {"revision": 1, "snapshot": snapshot([member(0, "New")], caller_role="Admin")}
    first = client.post(URL, json=body).json()
    assert first["revision"] == 2 and first["needs_mapping"]
    body["revision"] = first["revision"]
    second = client.post(URL, json={
        **body, "group_map": {"New": None}, "mapping_fingerprint": first["needs_mapping"]["fingerprint"],
    }).json()
    assert second["revision"] == 3 and second["new_groups"] == ["New"] and not second["needs_mapping"]
    assert assignments()[mail(0)] == (A, 22)
    body["revision"] = second["revision"]
    body["confirm"] = {"model_release": second["needs_confirm"]["model_release"]["fingerprint"]}
    done = client.post(URL, json=body).json()
    assert done["revision"] == 4 and not done["needs_confirm"] and done["group_changed"] == 1
    assert assignments()[mail(0)] == (credit.get_settings(WS)["groups"][1]["id"], 22)
