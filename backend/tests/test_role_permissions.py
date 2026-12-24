"""역할 × 동작 표 전체(Jay 2026-12-22) — docs/status/역할권한_PM_Creator_2026-12-23.md. 임시 DB 만 쓴다."""
from uuid import uuid4

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from app import db, deps, manage_db, rbac, repo
from app.repo import manage as repo_manage, manage_schema
from app.routers import library, manage, projects, publish, share
from app.services import share_commands

# (전역 역할, 이 프로젝트의 역할) → 참가자·역할 정하기, 작업 정보, 검수, 편집 저장, 최종 파일 저장
TABLE = {
    ("member", "project_manager"): (0, 0, 1, 1, 1),
    ("member", "supervisor"): (0, 0, 1, 1, 1),
    ("member", "creator"): (0, 0, 0, 0, 1),
    ("admin", None): (0, 1, 1, 1, 1),
    ("product_manager", None): (1, 1, 0, 1, 1),
    ("production_director", None): (0, 0, 0, 1, 1),
    ("member", None): (0, 0, 0, 0, 0),
    # 여러 역할은 합친다
    ("member", "supervisor,creator"): (0, 0, 1, 1, 1),
    ("member", "project_manager,creator"): (0, 0, 1, 1, 1),
    ("product_manager", "creator"): (1, 1, 0, 1, 1),
    ("admin,product_manager", None): (1, 1, 1, 1, 1),
    # 전역 Manager 가 참가자가 되면 PM 이 자동으로 붙는다(아래 시험이 그 규칙 자체를 확인한다)
    ("product_manager", "project_manager"): (1, 1, 1, 1, 1),
    # 이 프로젝트가 아니라 다른 프로젝트의 PM — 아무 권한도 넘어오지 않는다
    ("member", "other:project_manager"): (0, 0, 0, 0, 0),
}
ROLES = pytest.mark.parametrize("who", TABLE, ids=lambda who: f"{who[0]}+{who[1]}")
REVIEW = {  # 동작 → (시작 상태: 공유, 최종, 보류), 개별 API 본문, 명령 매개변수
    "finalize": ((1, 0, 0), None, {}),
    "unfinalize": ((1, 1, 0), None, {}),
    "final-review": ((1, 1, 0), {"state": "held"}, {"state": "held"}),
    "hold": ((1, 0, 0), None, {}),
    "unhold": ((1, 0, 1), None, {}),
    "unpublish": ((1, 0, 0), None, {}),
}


def test_manager_becomes_pm_automatically():
    assert rbac.default_project_roles(["product_manager"]) == ["project_manager"]
    assert rbac.REVIEW_ROLES == ("project_manager", "supervisor")


@pytest.fixture
def hub(monkeypatch, tmp_path):
    monkeypatch.setenv("CONTENT_HUB_DB", str(tmp_path / "content.db"))
    monkeypatch.setattr(manage_db, "MANAGE_DB_PATH", tmp_path / "usage.db")
    db.flush_pool()
    db.init_db()
    manage_db.init_manage_db()
    repo.ensure_default_worker()
    with db.get_connection() as conn:
        manage_schema._ensure_schema(conn)
        conn.executemany("INSERT INTO creator(uid,name) VALUES(?,?)", [("u_x", "X"), ("u_y", "Y"), ("u_owner", "Owner")])
        conn.execute("INSERT INTO worker(id,name) VALUES('u_x','X')")
        conn.execute("INSERT INTO workspace_registry(id,name) VALUES('ws','WS')")
        conn.executemany("INSERT INTO project(id,name,kind,workspace_scope,workspace_id) VALUES(?,?,'team','team','ws')",
                         [("p1", "P1"), ("p2", "P2")])
        conn.execute("INSERT INTO project_member VALUES('p1','u_y','creator')")
        conn.execute("INSERT INTO generation(id,worker_id,creator_uid,prompt,status,created_at,project_id,folder_path,job_id,"
                     "workspace_scope,workspace_id) "
                     "VALUES('g1','me','u_owner','t','done','2026-01-01','p1','A/01','job1','team','ws')")
        conn.execute("INSERT INTO share(id,generation_id,shared_by) VALUES('s1','g1','me')")
        conn.execute("INSERT INTO account(email,creator_uid,global_role,password_hash,status) "
                     "VALUES('x@example.invalid','u_x','member','t','approved')")
    task = repo_manage.create_task("p1", "수동 작업")["id"]
    for module in (deps, manage, projects):
        monkeypatch.setattr(module, "AUTH_ENABLED", True)
    monkeypatch.setattr(share._proxy, "proxying", lambda: False)
    monkeypatch.setattr(share, "MEDIA_PRESERVATION_ENABLED", False)
    for name in ("_touch_telemetry", "journal_audit_event", "kick_share_state_reconciler"):
        monkeypatch.setattr(share, name, lambda *args, **kwargs: None)
    account = {"email": "x@example.invalid", "creator_uid": "u_x", "status": "approved", "global_role": "member"}
    app = FastAPI()

    @app.middleware("http")
    async def signed_in(request, call_next):
        request.state.account = dict(account)
        return await call_next(request)

    for router in (projects.router, manage.router, share.router, library.router, publish.router):
        app.include_router(router)

    def become(who):
        global_role, project_role = who
        account["global_role"] = global_role
        pid, _, role = (project_role or "").rpartition(":")
        with db.get_connection() as conn:
            conn.execute("UPDATE account SET global_role=? WHERE creator_uid='u_x'", (global_role,))
            conn.execute("DELETE FROM project_member WHERE creator_uid='u_x'")
            if role:
                conn.execute("INSERT INTO project_member VALUES(?,'u_x',?)", ("p2" if pid else "p1", role))

    with TestClient(app) as client:
        client.task, client.become = task, become
        yield client
    db.flush_pool()


def snapshot():
    """권한 없는 쓰기 뒤에 달라지면 안 되는 표 전부."""
    with db.get_connection() as conn:
        return {table: [tuple(row) for row in conn.execute(f"SELECT * FROM {table}")]
                for table in ("project", "project_member", "project_task", "task_assignment", "task_generation",
                              "project_planning", "project_folder_link", "generation", "share", "share_command_receipt")}


def check(hub, allowed, method, path, **kwargs):
    before = snapshot()
    response = hub.request(method, path, **kwargs)
    if allowed:
        assert response.status_code in (200, 201), (method, path, response.text)
    else:
        assert response.status_code == 403, (method, path, response.text)
        assert snapshot() == before, (method, path)
    return response


@ROLES
def test_member_roles(hub, who):
    hub.become(who)
    allowed = TABLE[who][0]
    check(hub, allowed, "PATCH", "/api/projects/p1/members", json={"creator_uid": "u_y", "project_roles": ["supervisor"]})
    check(hub, allowed, "PATCH", "/api/projects/p1/members", json={"creator_uid": "u_x", "project_roles": ["supervisor"]})
    check(hub, allowed, "DELETE", "/api/projects/p1/members/u_y")


MEMBERS = "/api/projects/p1/members"


def test_stale_role_save_changes_nothing(hub, monkeypatch):
    """화면이 본 역할이 지금과 다르면 409 — 역할·제외 기록·감사 어느 것도 바뀌지 않고, 뺀 사람이 되살아나지 않는다."""
    hub.become(("product_manager", None))
    audits = []
    monkeypatch.setattr(projects, "journal_audit_event", lambda action, **kwargs: audits.append(action))

    def dump():
        with db.get_connection() as conn:
            return list(conn.iterdump())

    def patch(shown, roles):
        return hub.patch(MEMBERS, json={"creator_uid": "u_y", "project_roles": roles, "expected_roles": shown})

    def remove(shown):
        return hub.delete(f"{MEMBERS}/u_y", params={"expected_roles": shown})

    def refused(*responses_of):
        before = dump()
        audits.clear()
        for call, *args in responses_of:
            response = call(*args)
            assert (response.status_code, response.json()["detail"]["code"]) == (409, "member_roles_changed"), args
        assert dump() == before and not audits

    # 지금 = creator
    refused((patch, ["supervisor"], ["creator", "supervisor"]), (patch, None, ["supervisor"]), (patch, [], ["supervisor"]),
            (remove, "supervisor"), (remove, ""))
    assert remove("creator").status_code == 200
    refused((patch, ["creator"], ["supervisor"]), (patch, ["creator"], []))  # 다른 관리자가 방금 뺐다
    assert remove("creator").status_code == 200  # 답을 잃고 다시 보낸 빼기
    for _ in range(2):  # 답을 잃고 다시 보낸 추가
        assert patch(None, ["creator", "supervisor"]).status_code == 200
    assert patch(["supervisor", "creator"], []).status_code == 200  # 순서는 보지 않는다
    refused((patch, None, ["creator"]))  # 역할 없는 참가자는 '참여 안 함'이 아니다
    assert patch([], ["creator"]).status_code == 200


def test_old_app_without_shown_roles_saves_as_before(hub):
    hub.become(("product_manager", None))
    for roles in (["supervisor"], [], ["creator"]):
        response = hub.patch(MEMBERS, json={"creator_uid": "u_y", "project_roles": roles})
        assert response.status_code == 200 and response.json()[0]["roles"] == roles
    assert hub.delete(f"{MEMBERS}/u_y").json() == []


def test_two_managers_saving_at_once_only_one_wins(hub):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier
    gate = Barrier(2)

    def save(role):
        gate.wait(10)
        try:
            return repo.set_project_roles("p1", "u_y", [role], expected=["creator"])
        except repo.ProjectRolesChanged:
            return role

    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(save, ["supervisor", "project_manager"]))
    assert results.count(True) == 1
    loser = next(result for result in results if result is not True)
    assert repo.list_project_members("p1")[0]["roles"] == [{"supervisor": "project_manager", "project_manager": "supervisor"}[loser]]


def test_local_hub_forwards_shown_roles_untouched(hub, monkeypatch):
    """허브는 생략을 null('참여 안 함')로 만들지 않고 빈 값도 지우지 않는다."""
    sent = []
    monkeypatch.setattr(projects._proxy, "proxying", lambda: True)
    monkeypatch.setattr(projects._proxy, "proxy_json", lambda method, path, body=None, params=None: sent.append(
        body if method == "PATCH" else projects._proxy._qs(params)) or [])
    base = {"creator_uid": "u_y", "project_roles": ["creator"]}
    for extra in ({}, {"expected_roles": None}, {"expected_roles": []}, {"expected_roles": ["creator"]}):
        hub.patch(MEMBERS, json={**base, **extra})
        assert sent.pop() == {**base, **extra}
    for query in ("", "?expected_roles=", "?expected_roles=creator%2Csupervisor"):
        hub.delete(f"{MEMBERS}/u_y{query}")
        assert sent.pop() == query


@ROLES
def test_task_information(hub, who):
    hub.become(who)
    allowed, task = TABLE[who][1], hub.task
    for method, path, body in [
        ("POST", "/tasks", {"project_id": "p1", "name": "새 작업"}),
        ("PATCH", f"/tasks/{task}", {"due_date": "2026-12-31"}),
        ("PATCH", f"/tasks/{task}", {"description": "설명"}),
        ("PATCH", f"/tasks/{task}", {"status": "hold"}),
        ("PATCH", "/tasks-batch/order", {"ordered_task_ids": [task]}),
        ("POST", f"/tasks/{task}/assignees/u_y", None),
        ("DELETE", f"/tasks/{task}/assignees/u_y", None),
        ("PATCH", "/tasks/assignees/bulk", {"items": [{"task_id": task, "assignee_uids": ["u_y"]}]}),
        ("POST", f"/tasks/{task}/generations", {"gen_ids": ["g1"]}),
        ("DELETE", f"/tasks/{task}/generations/g1", None),
        ("PUT", "/planning/p1", {"revision": 0, "note": "기획"}),
        ("POST", "/tasks-batch/delete", {"task_ids": [task]}),
    ]:
        check(hub, allowed, method, "/api/manage" + path, json=body)
    if not allowed:
        check(hub, False, "DELETE", f"/api/manage/tasks/{task}")
        check(hub, False, "PUT", "/api/manage/project-folders/p1", json={"root_path": "R:/none"})


@pytest.mark.parametrize("roles", ["project_manager", "supervisor", "creator"])
def test_assignee_keeps_progress_fields(hub, roles):
    hub.become(("member", roles))
    path = f"/api/manage/tasks/{hub.task}"
    repo_manage.add_assignment(hub.task, "u_x", "u_owner")
    before = snapshot()["project_task"]
    changes = {"description": "설명", "status": "in_progress", "note": "메모"}
    for key, value in changes.items():
        check(hub, True, "PATCH", path, json={key: value})
    with db.get_connection() as conn:
        columns = [row[1] for row in conn.execute("PRAGMA table_info(project_task)")]
    old, new = (dict(zip(columns, rows[0])) for rows in (before, snapshot()["project_task"]))
    assert {key: new[key] for key in changes} == changes
    assert {key for key in columns if old[key] != new[key]} <= {*changes, "updated_at"}
    for body in ({"due_date": "2026-12-31"}, {"name": "이름"}, {"sequence": "s"}, {"description": "설명2", "due_date": "2026-12-31"}):
        check(hub, False, "PATCH", path, json=body)


@ROLES
@pytest.mark.parametrize("command", [False, True], ids=["api", "command"])
@pytest.mark.parametrize("action", REVIEW)
def test_review(hub, who, action, command):
    hub.become(who)
    (shared, final, held), body, parameters = REVIEW[action]
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET is_final=?, is_held=? WHERE id='g1'", (final, held))
    if command:
        kind = action.replace("-", "_")
        path = "/api/share/commands"
        body = share_commands.build_command(uuid4().hex, "job1", kind, repo.get_generation("g1"), parameters)
    else:
        path = f"/api/generations/g1/{action}"
    check(hub, TABLE[who][2], "POST", path, json=body)
    if TABLE[who][2]:
        after = repo.get_generation("g1")
        want = {"finalize": (1, 1, 0), "unfinalize": (1, 0, 0), "final-review": (1, 0, 1),
                "hold": (1, 0, 1), "unhold": (1, 0, 0), "unpublish": (0, 0, 0)}[action]
        assert tuple(int(bool(after[key])) for key in ("shared", "is_final", "is_held")) == want


@pytest.mark.parametrize("global_role", ["admin", "product_manager", "production_director", "member"])
@pytest.mark.parametrize("role", [None, "creator", "supervisor", "project_manager", "other:project_manager"])
def test_export_matrix_matches_command(hub, global_role, role, monkeypatch, tmp_path):
    hub.become((global_role, role))
    manages = global_role in ("admin", "product_manager")
    reviews = global_role == "admin" or role in ("supervisor", "project_manager")
    edits = reviews or global_role in ("product_manager", "production_director")
    finals = edits or role == "creator"
    answer = hub.get("/api/manage/save-finals/targets", params={"project_id": "p1"})
    assert answer.status_code == (200 if finals else 403)
    if finals:
        assert answer.json()["permissions"] == {"manage": manages, "edit": edits, "final": finals}
    command = share_commands.build_command(uuid4().hex, "job1", "edit_finalize", repo.get_generation("g1"),
                                           {"project_id": "p1", "folder_path": "A/01"})
    check(hub, edits, "POST", "/api/share/commands", json=command)
    assert bool(repo.get_generation("g1")["is_final"]) == edits
    with db.get_connection() as conn:
        conn.execute("INSERT INTO generation(id,worker_id,creator_uid,prompt,status,created_at,project_id,folder_path,"
                     "job_id,workspace_scope,workspace_id,is_final) "
                     "VALUES('old','me','u_owner','t','done','2026-01-01','p1','A/01','old-job','team','ws',1)")
        conn.execute("INSERT INTO share(id,generation_id,shared_by) VALUES('old-share','old','me')")
        conn.execute("UPDATE generation SET is_final=1 WHERE id='g1'")
    check(hub, edits, "GET", "/api/share/edit-finals", params={"project_id": "p1"})
    release = share_commands.build_command(uuid4().hex, "old-job", "edit_release", repo.get_generation("old"),
        {"project_id": "p1", "folder_path": "A/01", "generation_id": "old", "replacement_id": "g1"})
    release["db_generation"] = hub.get("/api/share/capabilities").json()["db_generation"]
    check(hub, edits, "POST", "/api/share/commands", json=release)
    assert bool(repo.get_generation("old")["is_final"]) != edits
    monkeypatch.setattr(manage, "_render_for_sync", lambda pid: tmp_path)
    path = "/api/manage/save-finals"
    check(hub, edits or manages, "GET", path + "/compare", params={"project_id": "p1"})
    for kind in ("update", "all"):
        check(hub, edits or manages, "POST", path, params={"project_id": "p1", "kind": kind})
    check(hub, manages, "POST", path + "/mirror", params={"project_id": "p1"}, json={"confirm": []})


@ROLES
def test_edit_save_file_save_and_screen_answers(hub, who):
    hub.become(who)
    _, manages, reviews, edits, finals = TABLE[who]
    command = share_commands.build_command(uuid4().hex, "job1", "edit_finalize", repo.get_generation("g1"),
                                           {"project_id": "p1", "folder_path": "A/01"})
    check(hub, edits, "POST", "/api/share/commands", json=command)
    # 화면의 단추가 따르는 두 답이 실제 권한과 같다
    answer = hub.get("/api/manage/save-finals/targets", params={"project_id": "p1", "permissions_only": True})
    if answer.status_code == 403:
        assert not (manages or edits or finals)
    else:
        assert answer.json()["permissions"] == {"manage": bool(manages), "final": bool(finals), "edit": bool(edits)}
    ids = hub.get("/api/projects/my-finalize-roles").json()["project_ids"]
    assert bool({"*", "p1"} & set(ids)) == bool(reviews)
    if not (manages or edits):
        check(hub, False, "GET", "/api/manage/save-finals/compare", params={"project_id": "p1"})
    if not manages:
        check(hub, False, "POST", "/api/manage/save-finals/mirror", params={"project_id": "p1"}, json={"confirm": []})
        check(hub, False, "POST", "/api/manage/save-finals", params={"project_id": "p1", "kind": "shared"})
    if not finals:
        check(hub, False, "POST", "/api/manage/save-finals", params={"project_id": "p1"})


def test_creator_still_takes_down_own_share(hub):
    hub.become(("member", "creator"))
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET creator_uid='u_x' WHERE id='g1'")
    check(hub, True, "POST", "/api/generations/g1/unpublish")


@pytest.mark.parametrize("action", ["hold", "unpublish"])
def test_project_moved_after_permission_check_is_refused(hub, monkeypatch, action):
    """권한은 p1 로 봤는데 그사이 p2 로 옮겨졌다 — p2 에서는 권한을 본 적이 없으니 쓰지 않는다."""
    hub.become(("member", "project_manager"))
    check_role = share.require_project_role

    def moved(*args, **kwargs):
        check_role(*args, **kwargs)
        with db.get_connection() as conn:
            conn.execute("UPDATE generation SET project_id='p2' WHERE id='g1'")

    monkeypatch.setattr(share, "require_project_role", moved)
    assert hub.post(f"/api/generations/g1/{action}").status_code == 409
    after = repo.get_generation("g1")
    assert after["shared"] and not after["is_held"]


def test_worker_hub_does_not_publish_when_server_would_refuse_final(hub, monkeypatch):
    """옛 화면에서 공유 전인 것을 최종 지정해도, 거절될 사람이면 서버에 아무것도 보내지 않는다."""
    with db.get_connection() as conn:
        conn.execute("DELETE FROM share")
    sent = []

    def server(method, path, **kwargs):
        sent.append((method, path))
        return {"project_ids": ["p2"]}

    monkeypatch.setattr(share._proxy, "proxying", lambda: True)
    monkeypatch.setattr(share._proxy, "base_url", lambda: "https://test.invalid")
    monkeypatch.setattr(share._proxy, "proxy_json", server)
    assert hub.post("/api/generations/g1/finalize").status_code == 403
    assert sent == [("GET", "/api/projects/my-finalize-roles")]
    assert not repo.get_generation("g1")["shared"]


@pytest.mark.parametrize("answer,status", [
    (None, 503), ({}, 503), ({"project_ids": "p1"}, 503), ({"project_ids": [None]}, 503),
    (HTTPException(404, "Not Found"), 409), (HTTPException(401, "로그인 필요"), 401),
])
def test_worker_hub_does_not_publish_without_a_confirmed_answer(hub, monkeypatch, answer, status):
    with db.get_connection() as conn:
        conn.execute("DELETE FROM share")

    def server(method, path, **kwargs):
        assert path == "/api/projects/my-finalize-roles"
        if isinstance(answer, HTTPException):
            raise answer
        return answer

    monkeypatch.setattr(share._proxy, "proxying", lambda: True)
    monkeypatch.setattr(share._proxy, "base_url", lambda: "https://test.invalid")
    monkeypatch.setattr(share._proxy, "proxy_json", server)
    assert hub.post("/api/generations/g1/finalize").status_code == status
    assert not repo.get_generation("g1")["shared"]


@pytest.mark.parametrize("command", [False, True], ids=["api", "command"])
@pytest.mark.parametrize("who,allowed", [
    (("member", "project_manager"), False), (("member", "supervisor"), False),
    (("product_manager", "project_manager"), True), (("admin", None), True),
])
def test_final_does_not_expose_a_private_item_the_reviewer_cannot_see(hub, who, allowed, command):
    """볼 수 없는 남의 비공개를 최종 지정으로 팀에 내보내지 않는다 — 열람 규칙과 같은 404."""
    hub.become(who)
    with db.get_connection() as conn:
        conn.execute("DELETE FROM share")
    before = snapshot()
    path, body = "/api/generations/g1/finalize", None
    if command:
        path = "/api/share/commands"
        body = share_commands.build_command(uuid4().hex, "job1", "finalize", repo.get_generation("g1"))
    response = hub.post(path, json=body)
    assert response.status_code == (200 if allowed else 404), response.text
    assert bool(repo.get_generation("g1")["is_final"]) is allowed
    if not allowed:
        assert snapshot() == before


@pytest.mark.parametrize("who", [who for who in TABLE if TABLE[who][2]], ids=lambda who: f"{who[0]}+{who[1]}")
@pytest.mark.parametrize("kind", ["unpublish", "final_review"])
def test_taking_down_others_share_succeeds_even_when_it_becomes_invisible(hub, who, kind):
    """내린 순간 그 카드는 검수자에게 안 보인다(404). 작업자 허브가 성공을 실패로 바꿔 말하지 않는다 — 실제 서버의 열람 검사까지 거친다."""
    hub.become(who)
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET is_final=? WHERE id='g1'", (kind == "final_review",))

    class Server:
        @staticmethod
        def proxy_json(method, path, body=None, **kwargs):
            response = hub.request(method, path, json=body)
            if response.status_code != 200:
                raise HTTPException(response.status_code, response.json().get("detail"))
            return response.json()

    stored = pytest.MonkeyPatch()
    stored.setattr(share_commands, "store_share_command", lambda *args: True)
    try:
        out = share_commands.send(Server, {"intent_id": uuid4().hex, "intent_seq": 1}, "job1", kind,
                                  {"state": "unshared"} if kind == "final_review" else None)
    finally:
        stored.undo()
    assert (out["shared"], out["is_final"], out["is_held"]) == (False, False, False)
    assert out["remote_share_revision"] == out["share_revision"]
    assert not repo.get_generation("g1")["shared"]


@pytest.mark.parametrize("shared", [True, False])
@pytest.mark.parametrize("kind,final", [("hold", False), ("unfinalize", True)])
def test_missing_card_after_other_actions_is_still_unconfirmed(hub, monkeypatch, kind, final, shared):
    """공유를 내린 명령이 아니면 '공유 아님 + 404'도 성공으로 치지 않는다."""
    if kind == "hold" and not shared:
        pytest.skip("공유 전에는 보류할 수 없다")
    hub.become(("member", "project_manager"))
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET is_final=? WHERE id='g1'", (final,))
        if not shared:
            conn.execute("DELETE FROM share")
    state = share_commands_state(shared)
    monkeypatch.setattr(share_commands, "store_share_command", lambda *args: True)

    class Server:
        @staticmethod
        def proxy_json(method, path, body=None, **kwargs):
            if path.startswith("/api/generations/"):
                raise HTTPException(404, "generation 없음")
            if path.startswith("/api/share/command-state/"):
                return state
            return hub.request(method, path, json=body).json()

    with pytest.raises(HTTPException) as error:
        share_commands.send(Server, {"intent_id": uuid4().hex, "intent_seq": 1}, "job1", kind)
    assert error.value.status_code == 503


def share_commands_state(shared):
    return {**repo.get_generation("g1"), "shared": shared}


@pytest.mark.parametrize("command", [False, True], ids=["api", "command"])
@pytest.mark.parametrize("target", ["shared", "held"])
def test_releasing_a_final_does_not_expose_an_invisible_item(hub, target, command):
    """공유 행 없이 최종만 남은 옛 자료 — 볼 수 없는 사람이 풀면서 팀에 내보내지 않는다."""
    hub.become(("member", "project_manager"))
    with db.get_connection() as conn:
        conn.execute("DELETE FROM share")
        conn.execute("UPDATE generation SET is_final=1 WHERE id='g1'")
    before = snapshot()
    path, body = "/api/generations/g1/final-review", {"state": target}
    if command:
        path = "/api/share/commands"
        body = share_commands.build_command(uuid4().hex, "job1", "final_review", repo.get_generation("g1"), body)
    assert hub.post(path, json=body).status_code == 404
    assert snapshot() == before


@pytest.mark.parametrize("command", [False, True], ids=["api", "command"])
@pytest.mark.parametrize("restore", [False, True], ids=["plain", "restore"])
@pytest.mark.parametrize("who,owner,allowed", [
    (("member", "project_manager"), "u_owner", False), (("member", "supervisor"), "u_owner", False),
    (("member", "project_manager"), "u_x", True),  # 본인 것
    (("product_manager", "project_manager"), "u_owner", True), (("admin", None), "u_owner", True),
])
def test_unfinalize_does_not_touch_or_return_an_invisible_item(hub, who, owner, allowed, restore, command):
    """공유 행 없이 최종만 남은 옛 자료 — 볼 수 없는 검수자는 최종을 풀 수도, 응답으로 내용을 받을 수도 없다."""
    hub.become(who)
    with db.get_connection() as conn:
        conn.execute("DELETE FROM share")
        conn.execute("UPDATE generation SET is_final=1, creator_uid=? WHERE id='g1'", (owner,))
    before = snapshot()
    path, body = f"/api/generations/g1/unfinalize?restore_held={int(restore)}", None
    if command:
        path = "/api/share/commands"
        body = share_commands.build_command(uuid4().hex, "job1", "unfinalize", repo.get_generation("g1"), {"restore_held": restore})
    response = hub.post(path, json=body)
    assert response.status_code == (200 if allowed else 404), response.text
    if allowed:
        assert not repo.get_generation("g1")["is_final"]
    else:
        assert snapshot() == before
        assert set(response.json()) == {"detail"}


def test_unfinalize_checks_visibility_inside_the_write(hub, monkeypatch):
    """권한을 볼 때는 공유 중이었는데 그사이 공유가 사라졌다 — 볼 수 없게 된 것은 풀지 않는다."""
    hub.become(("member", "project_manager"))
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET is_final=1 WHERE id='g1'")
    check_role = share.require_project_role

    def taken_down(*args, **kwargs):
        check_role(*args, **kwargs)
        with db.get_connection() as conn:
            conn.execute("DELETE FROM share")

    monkeypatch.setattr(share, "require_project_role", taken_down)
    assert hub.post("/api/generations/g1/unfinalize").status_code == 404
    assert repo.get_generation("g1")["is_final"]


@pytest.mark.parametrize("command", [False, True], ids=["api", "command"])
@pytest.mark.parametrize("action", ["hold", "unhold"])
def test_hold_already_refuses_an_unshared_item(hub, action, command):
    """보류는 공유된 것만 바꾼다 — 공유 전인 것은 볼 수 있든 없든 거절되고 내용도 나가지 않는다."""
    hub.become(("member", "project_manager"))
    with db.get_connection() as conn:
        conn.execute("DELETE FROM share")
    before = snapshot()
    path, body = f"/api/generations/g1/{action}", None
    if command:
        path = "/api/share/commands"
        body = share_commands.build_command(uuid4().hex, "job1", action, repo.get_generation("g1"))
    response = hub.post(path, json=body)
    assert response.status_code == 409, response.text
    assert set(response.json()) == {"detail"}
    assert snapshot() == before


def put(shared, final=0, held=0):
    with db.get_connection() as conn:
        conn.execute("DELETE FROM share")
        if shared:
            conn.execute("INSERT INTO share(id,generation_id,shared_by) VALUES('s1','g1','me')")
        conn.execute("UPDATE generation SET prompt='비공개 내용', is_final=?, is_held=? WHERE id='g1'", (final, held))


REVIEW_CALLS = [("finalize", {}), ("unfinalize", {}), ("unfinalize", {"restore_held": True}), ("hold", {}), ("unhold", {}), ("unpublish", {}),
                *[("final_review", {"state": state}) for state in ("unshared", "shared", "held")],
                ("edit_finalize", {"project_id": "p1", "folder_path": "A/01"})]


@pytest.mark.parametrize("role", ["project_manager", "supervisor"])
@pytest.mark.parametrize("kind,params", REVIEW_CALLS, ids=lambda value: value if isinstance(value, str) else "-".join(map(str, value.values())))
def test_no_review_answer_carries_a_card_the_reviewer_cannot_see(hub, kind, params, role):
    """검수 역할이 부르는 모든 길 × 시작 상태 — 답을 받은 뒤 볼 수 없는 카드라면 그 답에도 내용이 없다."""
    hub.become(("member", role))
    for start in [(0, 0, 0), (0, 1, 0), (1, 0, 0), (1, 0, 1), (1, 1, 0)]:
        for way in ["command"] if kind == "edit_finalize" else ["api", "revision", "command"]:
            put(*start)
            revision = repo.get_generation("g1")["share_revision"]
            path = "/api/share/commands"
            body = share_commands.build_command(uuid4().hex, "job1", kind, repo.get_generation("g1"), params)
            if way != "command":
                path = f"/api/generations/g1/{kind.replace('_', '-')}"
                body = params if kind == "final_review" else None
                query = ["restore_held=1"] if params.get("restore_held") else []
                query += [f"expected_revision={revision}"] if way == "revision" else []
                path += "?" + "&".join(query)
            response = hub.post(path, json=body)
            assert response.status_code in (200, 404, 409), (start, way, response.text)
            if hub.get("/api/generations/g1").status_code == 404:
                assert "비공개 내용" not in response.text, (start, way)


@pytest.mark.parametrize("role", ["project_manager", "supervisor"])
@pytest.mark.parametrize("revision", [False, True], ids=["plain", "revision"])
def test_taking_down_a_share_again_still_succeeds(hub, role, revision):
    """내린 뒤의 재시도도 성공이다 — 볼 수 없는 카드의 답은 상태만, 허브가 읽는 값(id·job_id·상태)은 모두 있다."""
    hub.become(("member", role))
    put(1)
    query = f"?expected_revision={repo.get_generation('g1')['share_revision']}" if revision else ""
    first = hub.post(f"/api/generations/g1/unpublish{query}")
    before = snapshot()
    again = hub.post("/api/generations/g1/unpublish")
    assert snapshot() == before
    for response in (first, again):
        assert response.status_code == 200, response.text
        body = response.json()
        assert (body["id"], body["job_id"], body["shared"], body["is_final"], body["is_held"]) == ("g1", "job1", False, False, False)
        assert type(body["share_revision"]) is int
        assert not {"prompt", "assets", "references", "params"} & set(body)


@pytest.mark.parametrize("who,owner", [(("member", "project_manager"), "u_x"), (("product_manager", "project_manager"), "u_owner"),
                                       (("admin", None), "u_owner")])
def test_who_can_still_see_it_gets_the_card_as_before(hub, who, owner):
    hub.become(who)
    put(1)
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET creator_uid=? WHERE id='g1'", (owner,))
    for _ in range(2):
        assert hub.post("/api/generations/g1/unpublish").json()["prompt"] == "비공개 내용"


@pytest.mark.parametrize("role", ["project_manager", "supervisor"])
def test_old_worker_hub_takes_down_twice(hub, monkeypatch, role):
    """공유 명령을 모르는 옛 허브의 길 — 상태만 온 답으로도 두 번 모두 성공으로 끝난다."""
    hub.become(("member", role))
    put(1)
    real, proxying, answers = hub.post, {"on": True}, []

    def server(method, path, body=None, **kwargs):
        if path == "/api/share/capabilities":
            raise HTTPException(404, "Not Found")
        proxying["on"] = False
        try:
            response = real(path, json=body)
        finally:
            proxying["on"] = True
        answers.append(response.json())
        if response.status_code != 200:
            raise HTTPException(response.status_code, response.json()["detail"])
        return response.json()

    monkeypatch.setattr(share._proxy, "proxying", lambda: proxying["on"])
    monkeypatch.setattr(share._proxy, "base_url", lambda: "https://test.invalid")
    monkeypatch.setattr(share._proxy, "proxy_json", server)
    for _ in range(2):
        response = hub.post("/api/generations/g1/unpublish")
        assert response.status_code == 200, response.text
        assert response.json()["shared"] is False
    assert len(answers) == 2 and not any("prompt" in answer for answer in answers)


@pytest.mark.parametrize("local_project,server_project,role_there,published", [
    ("p1", "p1", "creator", True),  # 서버도 같은 프로젝트(PM)
    ("p1", "p2", "creator", False),  # 서버가 더 새로운 위치(p2, Creator)를 갖고 있다 — 최종이 거절될 자리에 공유만 남기지 않는다
    ("p1", "p2", "supervisor", False),  # 최종 권한이 있어도 화면에서 본 프로젝트와 다르면 다시 확인하게 한다
    ("p1", None, None, True),  # 서버에 아직 없다
    ("", "p2", "creator", False),  # 이 PC 에서는 미분류인데 서버는 더 새로운 위치를 갖고 있다
    ("", None, None, True),  # 미분류 — 본인 것이라 최종까지 된다
])
def test_publish_for_final_checks_the_merged_project_before_sharing(hub, local_project, server_project, role_there, published):
    hub.become(("member", "project_manager"))
    with db.get_connection() as conn:
        conn.execute("DELETE FROM share")
        conn.execute("UPDATE generation SET creator_uid='u_x', project_id=?, task_activity_at='2026-01-01T00:00:00Z' WHERE id='g1'", (local_project or None,))
        conn.execute("INSERT INTO asset(id,generation_id,type,file_path,source_url) VALUES('a1','g1','image','https://x.invalid/a.png','https://x.invalid/a.png')")
        if role_there:
            conn.execute("INSERT INTO project_member VALUES('p2','u_x',?)", (role_there,))
    bundle = repo.export_bundle(gen_ids=["g1"])
    with db.get_connection() as conn:
        if server_project is None:
            conn.execute("DELETE FROM asset")
            conn.execute("DELETE FROM generation")
        else:
            conn.execute("UPDATE generation SET project_id=?, task_activity_at='2026-02-01T00:00:00Z' WHERE id='g1'", (server_project,))
    before = snapshot()
    item = bundle["generations"][0]
    anchor = item["generation"]["id"]
    state = repo.get_generation("g1") or {**item["generation"], "share_revision": 0}
    command = share_commands.build_command(uuid4().hex, anchor, "publish_bundle", state,
                                           {"item": item, "provider": bundle.get("provider", {}), "final_project": local_project})
    response = hub.post("/api/share/publish-bundle", json={"bundle": bundle, "commands": [command]})
    assert response.status_code == 200, response.text
    result = response.json()["command_results"][anchor]
    assert ("error" not in result) is published, result
    if published:
        assert repo.get_generation(result["current"]["id"])["shared"]
    else:
        assert snapshot() == before


@pytest.mark.parametrize("supported", [True, False])
@pytest.mark.parametrize("project", ["p1", ""])
def test_final_project_is_sent_only_to_a_server_that_checks_it(monkeypatch, supported, project):
    monkeypatch.setattr(share_commands, "store_share_command", lambda *args: True)
    capability = {"share_command": 1, "receipt_replay": True, **({"final_publish_v1": 1} if supported else {})}
    commands = share_commands.prepare_bundle(
        lambda method, url, token=None: (200, capability) if url.endswith("capabilities") else (404, None),
        "https://test.invalid", "t", {"generations": [{"generation": {"id": "job1"}}]},
        {"job1": {"intent_id": "i", "intent_seq": 1}}, final_project=project)
    assert commands[0]["parameters"].get("final_project") == (project if supported else None)


@pytest.mark.parametrize("roles,final", [(["project_manager"], True), (["supervisor"], False), (["creator"], False), ([], False)])
def test_old_server_keeps_pm_file_save_but_not_management(monkeypatch, roles, final):
    """권한 칸이 없는 옛 서버는 PM 의 저장만 받아 준다."""
    monkeypatch.setattr(manage._proxy, "proxying", lambda: True)
    monkeypatch.setattr(manage._proxy, "proxy_json", lambda method, path, **kwargs: {
        "/api/auth/me": {"creator_uid": "u_x", "global_roles": ["member"]},
        "/api/projects/p1/members": [{"uid": "u_x", "roles": roles}],
    }.get(path, {"targets": []}))
    assert manage.export_permissions(None, "p1") == {"manage": False, "final": final, "edit": False}
