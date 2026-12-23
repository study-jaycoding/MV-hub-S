"""MV Agent 화면 동작(docs/status/MVAgent_화면동작_2026-11-12.md) — 허브가 차례 시작 때 고정한 실행 창 번호·공간·씬으로 검사하고
실행 표를 발급, 그 번호의 칸만 한 번 claim·결과, 기한·종료 상태. 격리 DB·가짜 CLI(claude_slow 로 차례를 살려 둔다)·실제 생성 없음."""
import threading
import time
from uuid import uuid4

from fastapi import HTTPException

from app import db, repo

from app.routers import mcp_v2 as mcp_api
from app.services import agent_chat as chat
from test_agent_chat_api import adapter_action, hub, panel_headers, start_turn, wait_status, windows  # noqa: F401 - hub 는 fixture

assert hub

SCENE = "scene-1"
CONTEXT = {"tab": "compose", "workspace": {"scope": "personal", "id": None, "name": "내 공간"}, "scene": {"id": SCENE, "name": "씬"}}


def _turn(client, headers, tab=None, context=CONTEXT, **body):
    turn = start_turn(client, headers, context=context, **({"screen_tab": tab} if tab else {}), **body)
    assert turn.status_code == 200, turn.text
    return turn.json()


def _events(client, headers, turn_id, kind):
    events = client.get(f"/api/agent-chat/turns/{turn_id}/events?after=0", headers=headers).json()["events"]
    return [e for e in events if e["kind"] == kind]


def _act_async(client, secret, name, args):
    box = {}

    def run():
        box["response"] = adapter_action(client, secret, "screen_action", {"name": name, "args": args})

    thread = threading.Thread(target=run, daemon=True)
    thread.start()
    return thread, box


def _wait_action(client, headers, turn_id, count=1, timeout=10):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        found = _events(client, headers, turn_id, "ui_action")
        if len(found) >= count:
            return found[count - 1]
        time.sleep(0.05)
    raise AssertionError("ui_action 사건이 오지 않았다")


def _claim(client, headers, turn_id, action_id, tab):
    return client.post(f"/api/agent-chat/turns/{turn_id}/actions/{action_id}/claim", headers=headers, json={"screen_tab": tab})


def _result(client, headers, turn_id, action_id, token, ok=True, summary="새 노드 1개 만듦", data=None):
    return client.post(f"/api/agent-chat/turns/{turn_id}/actions/{action_id}/result", headers=headers,
                       json={"token": token, "ok": ok, "summary": summary, "data": data or {}})


def _stop(client, headers, turn_id):
    client.post(f"/api/agent-chat/turns/{turn_id}/cancel", headers=headers)
    wait_status(client, headers, turn_id, {"cancelled", "failed", "interrupted"})


@windows
def test_screen_action_refusals(hub):  # noqa: F811
    client, profiles, _ = hub
    headers = panel_headers(client)
    plain = _turn(client, headers)  # 새 창·화면 정보를 뺀 차례 = 실행 창 번호 없음
    secret = profiles[-1]["secret"]
    no_tab = adapter_action(client, secret, "screen_action", {"name": "canvas.read_selection", "args": {"scene_id": SCENE}})
    assert no_tab.status_code == 409 and "옆 칸" in no_tab.json()["detail"]
    _stop(client, headers, plain["turn_id"])
    tab = str(uuid4())
    away = _turn(client, headers, tab, context={**CONTEXT, "scene": None, "scene_unavailable": "away"}, conversation_id=plain["conversation_id"])
    refused = adapter_action(client, secret, "screen_action", {"name": "canvas.create_nodes", "args": {"scene_id": SCENE, "nodes": [{"kind": "text"}]}})
    assert refused.status_code == 409 and "별도 창" in refused.json()["detail"]
    _stop(client, headers, away["turn_id"])
    live = _turn(client, headers, tab, conversation_id=plain["conversation_id"])
    other = adapter_action(client, secret, "screen_action", {"name": "canvas.connect", "args": {"scene_id": "other", "pairs": [["a", "b"]]}})
    assert other.status_code == 409  # 그 차례에 사람이 보던 씬만
    for bad in ({"name": "library.delete", "args": {}},
                {"name": "canvas.create_nodes", "args": {"scene_id": SCENE, "nodes": [{"kind": "list"}]}},
                {"name": "canvas.create_nodes", "args": {"scene_id": SCENE, "nodes": [{"kind": "text"}] * 6}},
                {"name": "canvas.connect", "args": {"scene_id": SCENE, "pairs": [["a"]]}},
                {"name": "library.set_hidden", "args": {"generation_ids": [], "hidden": True}}):
        assert adapter_action(client, secret, "screen_action", bad).status_code == 422, bad
    _stop(client, headers, live["turn_id"])
    gone = adapter_action(client, secret, "screen_action", {"name": "canvas.read_selection", "args": {"scene_id": SCENE}})
    assert gone.status_code == 409  # 진행 중인 차례 없음


@windows
def test_screen_action_claim_once_by_the_starting_tab_and_result(hub):  # noqa: F811
    client, profiles, _ = hub
    headers = panel_headers(client)
    tab = str(uuid4())
    turn = _turn(client, headers, tab)
    secret = profiles[-1]["secret"]
    thread, box = _act_async(client, secret, "canvas.create_nodes", {"scene_id": SCENE, "nodes": [{"kind": "text", "text": "제목"}]})
    action = _wait_action(client, headers, turn["turn_id"])
    assert action["name"] == "canvas.create_nodes" and action["args"]["nodes"] == [{"kind": "text", "text": "제목"}]
    assert tab not in str(action)  # 번호는 허브 메모리에만
    aid = action["action_id"]
    assert _claim(client, headers, turn["turn_id"], aid, str(uuid4())).status_code == 403  # 다른 탭·새 창·다시 연 마운트
    claimed = _claim(client, headers, turn["turn_id"], aid, tab)
    assert claimed.status_code == 200
    token = claimed.json()["token"]
    assert _claim(client, headers, turn["turn_id"], aid, tab).status_code == 409  # 한 번만
    assert _result(client, headers, turn["turn_id"], aid, "x" * 32).json() == {"accepted": False}
    assert _result(client, headers, turn["turn_id"], aid, token).json() == {"accepted": True}
    assert _result(client, headers, turn["turn_id"], aid, token).json() == {"accepted": False}  # 두 번째 결과는 받지 않는다
    thread.join(10)
    reply = box["response"]
    assert reply.status_code == 200, reply.text
    assert reply.json()["status"] == "done" and reply.json()["ok"] is True and reply.json()["summary"] == "새 노드 1개 만듦"
    results = _events(client, headers, turn["turn_id"], "ui_action_result")
    assert [(r["action_id"], r["status"]) for r in results] == [(aid, "done")]
    detail = client.get(f"/api/agent-chat/conversations/{turn['conversation_id']}", headers=headers).text
    assert tab not in detail  # 복원 응답·차례 기록에도 번호가 없다
    _stop(client, headers, turn["turn_id"])


@windows
def test_screen_action_expiry_states_and_late_results(hub, monkeypatch):  # noqa: F811
    client, profiles, _ = hub
    monkeypatch.setattr(chat, "SCREEN_ACTION_SECONDS", 1.0)
    headers = panel_headers(client)
    tab = str(uuid4())
    turn = _turn(client, headers, tab)
    secret = profiles[-1]["secret"]
    # 아무도 claim 하지 않음 = 실행 안 됨
    unclaimed = adapter_action(client, secret, "screen_action", {"name": "canvas.read_selection", "args": {"scene_id": SCENE}})
    assert unclaimed.status_code == 200 and unclaimed.json()["status"] == "expired_unclaimed" and unclaimed.json()["ok"] is False
    # claim 뒤 답 없음 = 결과 불명, 기한 뒤 결과는 받지 않는다(사건도 없음)
    thread, box = _act_async(client, secret, "canvas.read_selection", {"scene_id": SCENE})
    action = _wait_action(client, headers, turn["turn_id"], count=2)
    token = _claim(client, headers, turn["turn_id"], action["action_id"], tab).json()["token"]
    thread.join(10)
    assert box["response"].json()["status"] == "unknown"
    assert _result(client, headers, turn["turn_id"], action["action_id"], token).json() == {"accepted": False}
    statuses = [r["status"] for r in _events(client, headers, turn["turn_id"], "ui_action_result")]
    assert statuses == ["expired_unclaimed", "unknown"]
    first = _events(client, headers, turn["turn_id"], "ui_action")[0]["action_id"]
    assert _claim(client, headers, turn["turn_id"], first, tab).status_code == 409  # 기한이 지난 동작은 claim 도 안 된다
    _stop(client, headers, turn["turn_id"])


@windows
def test_screen_action_turn_limits_and_turn_end(hub, monkeypatch):  # noqa: F811
    client, profiles, _ = hub
    monkeypatch.setattr(chat, "SCREEN_ACTION_SECONDS", 0.3)
    headers = panel_headers(client)
    tab = str(uuid4())
    turn = _turn(client, headers, tab)
    secret = profiles[-1]["secret"]
    five = {"name": "canvas.create_nodes", "args": {"scene_id": SCENE, "nodes": [{"kind": "generation"}] * 5}}
    assert adapter_action(client, secret, "screen_action", five).status_code == 200
    assert adapter_action(client, secret, "screen_action", five).status_code == 200
    over = adapter_action(client, secret, "screen_action", {**five, "args": {**five["args"], "nodes": [{"kind": "text"}]}})
    assert over.status_code == 409 and "10" in over.json()["detail"]  # 쪼개 보내도 한 차례 누적 10
    # 차례가 끝나면 기다리던 동작은 닫히고, 그 뒤에는 사건을 내지 않는다
    monkeypatch.setattr(chat, "SCREEN_ACTION_SECONDS", 30.0)
    thread, box = _act_async(client, secret, "canvas.read_selection", {"scene_id": SCENE})
    _wait_action(client, headers, turn["turn_id"], count=3)
    before = len(_events(client, headers, turn["turn_id"], "ui_action_result"))
    _stop(client, headers, turn["turn_id"])
    thread.join(10)
    assert box["response"].json()["status"] == "closed"
    assert len(_events(client, headers, turn["turn_id"], "ui_action_result")) == before


@windows
def test_screen_action_hidden_only_my_generations_in_the_fixed_workspace(hub, monkeypatch):  # noqa: F811
    client, profiles, _ = hub
    monkeypatch.setattr(chat, "SCREEN_ACTION_SECONDS", 0.3)
    rows = {"mine": {"id": "mine", "creator_uid": "u1", "ws": "here"}, "theirs": {"id": "theirs", "creator_uid": "u2", "ws": "here"},
            "elsewhere": {"id": "elsewhere", "creator_uid": "u1", "ws": "there"}}
    seen_ws = []

    def row(ctx, generation_id):
        if generation_id not in rows:
            raise HTTPException(404, "없음")
        return rows[generation_id]

    def workspace(ctx, scope, wid):
        seen_ws.append((scope, wid))
        return {"scope": scope, "id": wid}

    monkeypatch.setattr(mcp_api, "_generation_row", row)
    monkeypatch.setattr(mcp_api, "_request_workspace", workspace)
    monkeypatch.setattr(mcp_api, "_matches", lambda item, ws: item["ws"] == "here")
    monkeypatch.setattr(mcp_api, "_owner_uid", lambda ctx: "u1")
    headers = panel_headers(client)
    turn = _turn(client, headers, str(uuid4()))
    secret = profiles[-1]["secret"]
    thread, box = _act_async(client, secret, "library.set_hidden", {"generation_ids": ["mine", "theirs", "elsewhere", "nope", "mine"], "hidden": True})
    action = _wait_action(client, headers, turn["turn_id"])
    assert action["args"] == {"generation_ids": ["mine"], "hidden": True}  # 소유자·공간 대조로 남긴 것만 화면에 보낸다
    thread.join(10)
    assert sorted(box["response"].json()["skipped"]) == ["elsewhere", "nope", "theirs"]
    assert seen_ws == [("personal", None)]  # 차례 시작 때 고정한 공간
    none_left = adapter_action(client, secret, "screen_action", {"name": "library.set_hidden", "args": {"generation_ids": ["theirs"], "hidden": False}})
    assert none_left.status_code == 200 and none_left.json()["ok"] is False and none_left.json()["status"] == "skipped"
    _stop(client, headers, turn["turn_id"])


@windows
def test_cancel_first_means_the_result_is_not_taken_and_no_events(hub, monkeypatch):  # noqa: F811
    """취소가 잠금에서 먼저 정해지면 claim 한 동작의 결과도 받지 않고 상태 사건도 내지 않는다(독립 리뷰 P1)."""
    client, profiles, service = hub
    headers = panel_headers(client)
    tab = str(uuid4())
    turn = _turn(client, headers, tab)
    secret = profiles[-1]["secret"]
    thread, box = _act_async(client, secret, "canvas.read_selection", {"scene_id": SCENE})
    action = _wait_action(client, headers, turn["turn_id"])
    token = _claim(client, headers, turn["turn_id"], action["action_id"], tab).json()["token"]
    runtime = service._runtimes[turn["turn_id"]]
    chat._stop(runtime, "cancelled")  # 차례가 끝나기(done) 전, 멈춤만 정해진 순간
    assert _result(client, headers, turn["turn_id"], action["action_id"], token).json() == {"accepted": False}
    _stop(client, headers, turn["turn_id"])
    thread.join(40)
    assert box["response"].json()["status"] == "closed"
    assert _events(client, headers, turn["turn_id"], "ui_action_result") == []


@windows
def test_turn_without_screen_info_gets_no_screen_tab(hub):  # noqa: F811
    client, profiles, _ = hub
    headers = panel_headers(client)
    turn = _turn(client, headers, str(uuid4()), context={})  # '지금 화면' 칩을 뺀 차례
    refused = adapter_action(client, profiles[-1]["secret"], "screen_action", {"name": "canvas.read_selection", "args": {"scene_id": SCENE}})
    assert refused.status_code == 409 and "옆 칸" in refused.json()["detail"]
    _stop(client, headers, turn["turn_id"])


@windows
def test_concurrent_claims_give_one_token_and_other_limits(hub, monkeypatch):  # noqa: F811
    client, profiles, _ = hub
    headers = panel_headers(client)
    tab = str(uuid4())
    turn = _turn(client, headers, tab)
    secret = profiles[-1]["secret"]
    thread, _box = _act_async(client, secret, "canvas.read_selection", {"scene_id": SCENE})
    action = _wait_action(client, headers, turn["turn_id"])
    codes = []
    racers = [threading.Thread(target=lambda: codes.append(_claim(client, headers, turn["turn_id"], action["action_id"], tab).status_code))
              for _ in range(4)]
    for racer in racers:
        racer.start()
    for racer in racers:
        racer.join(10)
    assert sorted(codes) == [200, 409, 409, 409]  # 동시에 청해도 실행 표는 하나
    monkeypatch.setattr(chat, "SCREEN_ACTION_SECONDS", 0.2)
    ten = {"name": "canvas.connect", "args": {"scene_id": SCENE, "pairs": [["a", "b"]] * 10}}
    assert adapter_action(client, secret, "screen_action", ten).status_code == 200
    assert adapter_action(client, secret, "screen_action", ten).status_code == 200
    over = adapter_action(client, secret, "screen_action", {**ten, "args": {**ten["args"], "pairs": [["a", "b"]]}})
    assert over.status_code == 409 and "20" in over.json()["detail"]  # 잇기 한 차례 누적 20
    _stop(client, headers, turn["turn_id"])
    thread.join(40)


@windows
def test_deadline_is_checked_by_claim_and_result_themselves(hub):  # noqa: F811
    """만료 처리가 아직 안 돌았어도 실제 기한을 넘긴 claim·결과는 받지 않는다(독립 리뷰 2차 P2)."""
    client, profiles, service = hub
    headers = panel_headers(client)
    tab = str(uuid4())
    turn = _turn(client, headers, tab)
    secret = profiles[-1]["secret"]
    runtime = service._runtimes[turn["turn_id"]]
    first, _ = _act_async(client, secret, "canvas.read_selection", {"scene_id": SCENE})
    late_claim = _wait_action(client, headers, turn["turn_id"])
    runtime.actions[late_claim["action_id"]].deadline = time.monotonic() - 1  # 기한만 지남(만료 처리 전)
    assert _claim(client, headers, turn["turn_id"], late_claim["action_id"], tab).status_code == 409
    second, _ = _act_async(client, secret, "canvas.read_selection", {"scene_id": SCENE})
    late_result = _wait_action(client, headers, turn["turn_id"], count=2)
    token = _claim(client, headers, turn["turn_id"], late_result["action_id"], tab).json()["token"]
    runtime.actions[late_result["action_id"]].deadline = time.monotonic() - 1
    assert _result(client, headers, turn["turn_id"], late_result["action_id"], token).json() == {"accepted": False}
    assert runtime.actions[late_result["action_id"]].state == "claimed"  # 결과로 확정하지 않았다(만료가 정한다)
    _stop(client, headers, turn["turn_id"])
    first.join(40)
    second.join(40)


@windows
def test_result_and_expiry_race_settles_once_and_cancel_blocks_new_actions(hub):  # noqa: F811
    client, _, service = hub
    headers = panel_headers(client)
    tab = str(uuid4())
    turn = _turn(client, headers, tab)
    runtime = service._runtimes[turn["turn_id"]]
    identity = runtime.identity
    for _ in range(15):
        action = service.issue_action(runtime, runtime.client_id, "canvas.read_selection", {"scene_id": SCENE}, 0)
        token = service.claim_action(identity, turn["turn_id"], action.action_id, tab)
        results = []
        racers = [threading.Thread(target=lambda: results.append(service.finish_action(identity, turn["turn_id"], action.action_id, token,
                                                                                       True, "ok", {}))),
                  threading.Thread(target=lambda: service.expire_action(runtime, action))]
        for racer in racers:
            racer.start()
        for racer in racers:
            racer.join(10)
        assert action.settled.is_set() and action.state in ("done", "unknown")
        assert results == [action.state == "done"]  # 결과가 받아들여졌다 = 결과가 먼저 확정
    events = _events(client, headers, turn["turn_id"], "ui_action_result")
    assert len(events) == 15 and len({e["action_id"] for e in events}) == 15  # 동작마다 정확히 하나
    chat._stop(runtime, "cancelled")
    try:
        service.issue_action(runtime, runtime.client_id, "canvas.read_selection", {"scene_id": SCENE}, 0)
        raise AssertionError("멈춘 차례에 동작을 발급했다")
    except chat.TurnGone:
        pass
    _stop(client, headers, turn["turn_id"])


@windows
def test_same_idempotency_key_keeps_the_first_screen_tab(hub):  # noqa: F811
    client, profiles, _ = hub
    headers = panel_headers(client)
    first, second = str(uuid4()), str(uuid4())
    key = uuid4().hex
    turn = _turn(client, headers, first, idempotency_key=key)
    again = start_turn(client, headers, context=CONTEXT, screen_tab=second, idempotency_key=key, conversation_id=turn["conversation_id"])
    assert again.json()["turn_id"] == turn["turn_id"]
    secret = profiles[-1]["secret"]
    thread, _box = _act_async(client, secret, "canvas.read_selection", {"scene_id": SCENE})
    action = _wait_action(client, headers, turn["turn_id"])
    assert _claim(client, headers, turn["turn_id"], action["action_id"], second).status_code == 403
    assert _claim(client, headers, turn["turn_id"], action["action_id"], first).status_code == 200
    _stop(client, headers, turn["turn_id"])
    thread.join(40)

def _seed_library():
    from test_agent_chat_api import EMAIL
    repo.ensure_default_worker()
    owner = repo.get_account(EMAIL)["creator_uid"] or "acct:" + EMAIL
    with db.get_connection() as conn:
        conn.executemany(
            "INSERT INTO generation(id,worker_id,prompt,status,created_at,creator_uid,workspace_scope) "
            "VALUES(?,'me','test','done','2026-12-17',?,?)",
            [("mine", owner, "personal"), ("theirs", "u2", "personal"), ("unknown", None, "personal"),
             ("away", owner, "team"), ("also", owner, "personal")])
    return owner


def _library_claim(hub, headers, turn, tab, name, args, count=1):
    client, profiles, _ = hub
    thread, box = _act_async(client, profiles[-1]["secret"], "library." + name, args)
    event = _wait_action(client, headers, turn, count)
    aid = event["action_id"]
    response = _claim(client, headers, turn, aid, tab).json()
    assert response["workspace"] == {"scope": "personal", "id": None} and response["remaining_ms"] > 0
    return thread, box, event, response["token"], f"/api/agent-chat/turns/{turn}/actions/{aid}/apply"


@windows
def test_library_validation_and_owned_batch(hub):
    client, profiles, _ = hub
    headers, tab = panel_headers(client), str(uuid4())
    turn = _turn(client, headers, tab)["turn_id"]
    _seed_library()

    def send(name, **args):
        return adapter_action(client, profiles[-1]["secret"], "screen_action",
                              {"name": "library." + name, "args": {"generation_ids": ["mine"], **args}})

    assert len(mcp_api._PANEL_METHODS) == 9
    for ids in ([], ["x"] * 51, ["x" * 81], ["a/b"], [""]):
        assert send("trash", generation_ids=ids).status_code == 422
    for tags in ([], [""], [" "], ["a,b"], ["x" * 41], ["a\n"], ["a"] * 11):
        assert send("set_tags", add=tags).status_code == 422
    assert send("set_tags", add=[" a "], remove=["a"]).status_code == 422
    for path in ("/abs", "C:/root", "a//b", "a/../b", ".", "", None, "a" * 501):
        assert send("move", project_id="p", folder_path=path).status_code == 422
    assert send("move", project_id="p" * 201).status_code == 422
    assert send("download", format="raw").status_code == 422
    assert send("set_color", color="red").status_code == 422
    assert send("set_color").status_code == 422
    assert send("trash", purge=True).status_code == 422
    assert send("restore", generation_ids=["absent"]).json()["status"] == "skipped"
    assert send("trash", generation_ids=["theirs", "away", "unknown", "absent"]).json()["status"] == "skipped"
    assert not _events(client, headers, turn, "ui_action")
    _stop(client, headers, turn)


@windows
def test_library_apply_once_and_metadata(hub):
    client, _, _ = hub
    headers, tab = panel_headers(client), str(uuid4())
    turn = _turn(client, headers, tab)["turn_id"]
    _seed_library()
    ids = ["mine", "mine", "away", "theirs", "also"]
    thread, box, ev, token, path = _library_claim(hub, headers, turn, tab, "set_tags",
                                                {"generation_ids": ids, "add": [" x "], "remove": ["y"]})
    assert ev["args"]["generation_ids"] == ["mine", "also"]
    repo.set_tags("mine", ["keep", "y"])
    repo.set_tags("also", ["x"])
    assert client.post(path, headers=headers, json={"token": token, "args": {}}).status_code == 422
    assert client.post(path, headers=headers, json={"token": "x" * 32}).status_code == 409
    assert not _result(client, headers, turn, ev["action_id"], token).json()["accepted"]
    from concurrent.futures import ThreadPoolExecutor
    with ThreadPoolExecutor(2) as pool:
        codes = list(pool.map(lambda _: client.post(path, headers=headers, json={"token": token}).status_code, range(2)))
    assert sorted(codes) == [200, 409]
    thread.join(10)
    assert box["response"].json()["data"] == {"done": ["mine"], "unchanged": ["also"], "skipped": ["away", "theirs"]}
    assert _events(client, headers, turn, "ui_action_result")[-1]["done_indexes"] == [0]
    assert set(repo.get_generation("mine")["tags"]) == {"keep", "x"}
    for n, color in enumerate(("g", None, None), 2):
        thread, box, ev, token, path = _library_claim(hub, headers, turn, tab, "set_color",
                                                    {"generation_ids": ["mine"], "color": color}, n)
        assert ev["args"]["color"] == color
        key = "unchanged" if n == 4 else "done"
        assert client.post(path, headers=headers, json={"token": token}).json()["data"] == {key: [0]}
        thread.join(10)
        assert _events(client, headers, turn, "ui_action_result")[-1]["done_indexes"] == ([] if n == 4 else [0])
        assert repo.get_generation("mine")["color"] == color
    _stop(client, headers, turn)


@windows
def test_library_trash_search_restore_and_download(hub, monkeypatch):
    client, profiles, _ = hub
    headers, tab = panel_headers(client), str(uuid4())
    turn = _turn(client, headers, tab)["turn_id"]
    _seed_library()
    kicks = []
    monkeypatch.setattr("app.routers.agent_chat.notifier.kick", lambda: kicks.append(True))
    for n, name in enumerate(("trash", "restore", "download"), 1):
        args = {"generation_ids": ["mine"]}
        if name == "download":
            args["format"] = "zip"
        thread, box, ev, token, path = _library_claim(hub, headers, turn, tab, name, args, n)
        reply = client.post(path, headers=headers, json={"token": token})
        assert reply.status_code == 200
        if name == "download":
            assert reply.json()["indexes"] == [0]
            for data in ({"saved": [-1]}, {"saved": [True]}, {"requested": [0], "saved": [0]}, {"done": [0]}):
                assert not _result(client, headers, turn, ev["action_id"], token, data=data).json()["accepted"]
            assert _result(client, headers, turn, ev["action_id"], token, data={"requested": [0]}).json()["accepted"]
        thread.join(10)
        assert box["response"].json()["data"] == {("requested" if name == "download" else "done"): ["mine"]}
        result = _events(client, headers, turn, "ui_action_result")[-1]
        if name == "download":
            assert "done_indexes" not in result
        else:
            assert result["done_indexes"] == [0]
        if name == "trash":
            result = adapter_action(client, profiles[-1]["secret"], "read_context", {"kind": "trash", "search": "test"})
            assert [r["id"] for r in result.json()["trash"]] == ["mine"]
    assert kicks == [True]
    _stop(client, headers, turn)


@windows
def test_library_switch_before_write_and_expiry(hub, monkeypatch):
    client, _, service = hub
    headers, tab = panel_headers(client), str(uuid4())
    turn = _turn(client, headers, tab)["turn_id"]
    # 아래에서 잠깐 바꾼 계정을 감시 스레드가 보면 차례가 끊겨 만료 사건이 안 남는다
    monkeypatch.setattr(service._runtimes[turn], "still_current", lambda: None)
    _seed_library()
    thread, box, ev, token, path = _library_claim(hub, headers, turn, tab, "set_color",
                                                {"generation_ids": ["mine"], "color": "b"})
    original = repo.patch_owned_metadata
    def switched(*args, **kwargs):
        with monkeypatch.context() as patch:
            patch.setattr(mcp_api.active_account, "account_epoch", lambda: -1)
            return original(*args, **kwargs)
    monkeypatch.setattr(repo, "patch_owned_metadata", switched)
    assert client.post(path, headers=headers, json={"token": token}).status_code == 409
    assert repo.get_generation("mine")["color"] is None
    runtime = service._runtimes[turn]
    action = runtime.actions[ev["action_id"]]
    service.expire_action(runtime, action)
    thread.join(10)
    assert box["response"].json()["status"] == "unknown"
    assert "done_indexes" not in _events(client, headers, turn, "ui_action_result")[-1]
    _stop(client, headers, turn)


def test_library_limits_and_maximum_receipt():
    for name, limit in (("move", 200), ("set_tags", 200), ("set_color", 200), ("trash", 50), ("restore", 50), ("download", 50)):
        assert chat.SCREEN_LIMITS["library." + name] == limit
    ids = [str(i).zfill(80) for i in range(50)]
    action = chat._Action("a", "library.download", {"generation_ids": ids}, 1, downloadable=set(range(50)))
    from app.routers.agent_chat import ActionResultIn
    report = ActionResultIn(token="t" * 32, ok=True, summary="a" * 300, data={"requested": list(range(50))})
    assert chat.AgentChat._valid_download(action, report.data, True)
    assert chat.AgentChat._library_result(action, report.data)["requested"] == ids

def test_library_trash_alias_exact_page_and_pending(hub):
    from test_agent_chat_api import EMAIL
    owner = _seed_library()
    ws = {"scope": "personal", "id": None}
    with db.get_connection() as conn:
        conn.execute("INSERT INTO gen_request(id,account_email,gen_id,status) VALUES('req',?,'mine','claimed')", (EMAIL,))
    options = dict(check=lambda: None, expected_location=(None, None), expected_status="done")
    assert not repo.trash_owned_generation("mine", owner, ws, **options)
    with db.get_connection() as conn:
        assert conn.execute("SELECT status FROM gen_request WHERE id='req'").fetchone()[0] == "claimed"
        conn.execute("UPDATE gen_request SET status='done' WHERE id='req'")
    for gid in ("mine", "also"):
        assert repo.trash_owned_generation(gid, owner, ws, **options)
    with db.get_connection() as conn:
        conn.execute("UPDATE account SET creator_uid='user_panel' WHERE email=?", (EMAIL,))
    top = repo.panel_trash_rows("user_panel", ws, limit=1)[0]["id"]
    other = "also" if top == "mine" else "mine"
    assert repo.panel_trash_rows("user_panel", ws, ids=[other], limit=1)[0]["id"] == other
    assert not repo.restore_from_trash(other, "user_panel", workspace={"scope": "team", "id": "w"})
    assert repo.restore_from_trash(other, "user_panel", workspace=ws)
    assert repo.get_generation(other)["creator_uid"] == "user_panel"
    assert not repo.restore_from_trash(other, "user_panel", workspace=ws)


@windows
def test_library_move_reuses_screen_checks_and_skips_shared(hub, monkeypatch):
    client, profiles, _ = hub
    headers, tab = panel_headers(client), str(uuid4())
    turn = _turn(client, headers, tab)["turn_id"]
    owner = _seed_library()
    pid = repo.create_project("Panel", created_by=owner)["id"]
    with db.get_connection() as conn:
        conn.execute("UPDATE project SET workspace_scope='personal' WHERE id=?", (pid,))
        conn.execute("INSERT INTO share(id,generation_id,shared_by,visibility) VALUES('s','also','me','team')")
    calls = []
    monkeypatch.setattr(mcp_api, "_folder_tree", lambda *_: {"path": "cut"})
    monkeypatch.setattr(mcp_api.projects, "_require_assign_target", lambda request, pid: calls.append(pid))
    monkeypatch.setattr(mcp_api.projects, "require_hub_delivery", lambda ids, pid: calls.append(ids) or True)
    args = {"generation_ids": ["mine", "also"], "project_id": pid, "folder_path": "cut"}
    assert adapter_action(client, profiles[-1]["secret"], "screen_action",
                          {"name": "library.move", "args": {**args, "folder_path": "missing"}}).status_code == 422
    thread, box, ev, token, path = _library_claim(hub, headers, turn, tab, "move", args)
    assert ev["args"]["generation_ids"] == ["mine"]
    response = client.post(path, headers=headers, json={"token": token})
    assert response.json()["data"] == {"done": [0]}
    assert "공유 중 1개" in response.json()["summary"]
    thread.join(10)
    assert box["response"].json()["data"] == {"done": ["mine"], "shared": ["also"]}
    assert calls == [pid, ["mine"]]
    assert repo.get_generation("mine")["folder_path"] == "cut"
    assert not repo.get_generation("also")["project_id"]
    _stop(client, headers, turn)


@windows
def test_library_move_race_during_delivery(hub, monkeypatch):
    client, _, _ = hub
    headers, tab = panel_headers(client), str(uuid4())
    turn = _turn(client, headers, tab)["turn_id"]
    owner = _seed_library()
    pid = repo.create_project("Target", created_by=owner)["id"]
    other = repo.create_project("Other", created_by=owner)["id"]
    with db.get_connection() as conn:
        conn.execute("UPDATE project SET workspace_scope='personal' WHERE id IN (?,?)", (pid, other))

    def move_elsewhere(ids, destination):
        with db.get_connection() as conn:
            conn.execute("UPDATE generation SET project_id=?, folder_path='elsewhere' WHERE id='mine'", (other,))
        return True

    queued = []
    monkeypatch.setattr(mcp_api.projects, "require_hub_delivery", move_elsewhere)
    monkeypatch.setattr("app.repo.projects.queue_moved_outputs", lambda conn, ids, dest: queued.extend(ids))
    thread, _, _, token, path = _library_claim(hub, headers, turn, tab, "move",
                                              {"generation_ids": ["mine", "also"], "project_id": pid})
    receipt = client.post(path, headers=headers, json={"token": token}).json()
    thread.join(10)
    result = _events(client, headers, turn, "ui_action_result")[-1]
    _stop(client, headers, turn)
    assert receipt["data"] == {"skipped": [0], "done": [1]}
    assert queued == ["also"] and repo.get_generation("mine")["folder_path"] == "elsewhere"
    assert repo.get_generation("mine")["project_id"] == other
    assert result["done_indexes"] == [1]


@windows
def test_library_trash_race_skips_changed_status(hub, monkeypatch):
    client, _, _ = hub
    headers, tab = panel_headers(client), str(uuid4())
    turn = _turn(client, headers, tab)["turn_id"]
    _seed_library()
    original = repo.trash_owned_generation

    def concurrent_change(gid, *args, **kwargs):
        if gid == "mine":
            with db.get_connection() as conn:
                conn.execute("UPDATE generation SET status='failed' WHERE id='mine'")
        return original(gid, *args, **kwargs)

    monkeypatch.setattr(repo, "trash_owned_generation", concurrent_change)
    thread, _, _, token, path = _library_claim(hub, headers, turn, tab, "trash", {"generation_ids": ["mine", "also"]})
    receipt = client.post(path, headers=headers, json={"token": token}).json()
    thread.join(10)
    _stop(client, headers, turn)
    assert receipt["data"] == {"skipped": [0], "done": [1]}
    assert repo.get_generation("mine")["status"] == "failed"


def test_library_failed_apply_event_keeps_only_done_indexes(monkeypatch):
    service = chat.AgentChat()
    events = []
    monkeypatch.setattr(service, "_emit", lambda runtime, kind, event: events.append(event))
    monkeypatch.setattr(service, "require_live", lambda *args: None)
    from types import SimpleNamespace
    runtime = SimpleNamespace(emit_lock=threading.Lock())
    for done in ([1], []):
        action = chat._Action("a", "library.trash", {"generation_ids": ["mine", "also"]}, 1, state="applying")
        data = {"unknown": [0], "done": done} if done else {"failed": [0, 1]}
        service.finish_apply(runtime, action, False, "실패", data, {})
        assert events[-1]["done_indexes"] == done and not events[-1]["ok"]


def _panel_move(hub):
    client, _, _ = hub
    headers, tab = panel_headers(client), str(uuid4())
    turn = _turn(client, headers, tab)["turn_id"]
    pid = repo.create_project("Delivery", created_by=_seed_library())["id"]
    with db.get_connection() as conn:
        conn.execute("UPDATE project SET workspace_scope='personal' WHERE id=?", (pid,))
    args = {"generation_ids": ["mine"], "project_id": pid}
    thread, box, _, token, path = _library_claim(hub, headers, turn, tab, "move", args)
    response = client.post(path, headers=headers, json={"token": token})
    thread.join(10)
    _stop(client, headers, turn)
    return pid, response.json(), box["response"].json()


@windows
def test_library_move_undeliverable_is_failed(hub, monkeypatch):
    from app.repo.asset_sync import UNDELIVERABLE_MESSAGE

    monkeypatch.setattr(mcp_api.projects, "AUTH_ENABLED", True)
    monkeypatch.setattr("app.repo.projects.undeliverable_generations", lambda conn, ids, pid: ids)
    _, receipt, result = _panel_move(hub)
    assert not repo.get_generation("mine")["project_id"]
    assert receipt["data"] == {"failed": [0]}
    assert result["status"] == "failed" and result["data"] == {"failed": ["mine"]}
    assert UNDELIVERABLE_MESSAGE in result["summary"] == receipt["summary"]


@windows
def test_library_move_keeps_delivery_notice(hub, monkeypatch):
    def notice(ids, pid, verified):
        assert ids == ["mine"] and not verified
        return {"delivery_unverified": True, "missing_files": 2}

    monkeypatch.setattr(mcp_api.projects, "_prepare_assignment",
                        lambda body, request, tab: ({body.project_id: "충돌", "other": "제외"}, False))
    monkeypatch.setattr(mcp_api.projects, "delivery_notice", notice)
    pid, receipt, result = _panel_move(hub)
    assert repo.get_generation("mine")["project_id"] == pid
    warnings = {"delivery_unverified": True, "missing_files": 2, "local_sync_warnings": {pid: "충돌"}}
    assert receipt["data"] == {"done": [0], **warnings}
    assert result["status"] == "done" and result["data"] == {"done": ["mine"], **warnings}
    assert "파일 전달을 확인하지 못했습니다" in result["summary"] == receipt["summary"]
    assert len(result["summary"]) <= 300


def test_library_auth_off_local_only_and_ownership_rechecked(hub, monkeypatch):
    from types import SimpleNamespace
    owner = _seed_library()
    monkeypatch.setattr(mcp_api.config, "AUTH_ENABLED", False)
    ctx = SimpleNamespace(account={"creator_uid": owner})
    monkeypatch.setattr(mcp_api, "_internal", lambda *_: None)
    ws = {"scope": "personal", "id": None}
    ids = ["mine", "alias", "unknown", "theirs", "away"]
    def batch(body, request):
        assert body.authority == "local" and body.gen_ids == ids
        rows = {gid: repo.get_generation(gid) for gid in ids}
        rows["alias"] = rows["mine"]
        return {"items": rows}
    monkeypatch.setattr(mcp_api.library, "get_generations_batch", batch)
    assert list(mcp_api._library_rows(ctx, "library.set_color", ids, mcp_api._owner_uid(ctx), ws)) == ["mine"]
    assert not mcp_api._library_rows(ctx, "library.set_color", ids, None, ws)
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET creator_uid='u2' WHERE id='mine'")
    assert repo.patch_owned_metadata(ids, owner, ws, {"color": "r"}, check=lambda: None) == dict.fromkeys(ids, "skipped")

@windows
def test_library_concurrent_budget_and_cancelled_claim(hub):
    from concurrent.futures import ThreadPoolExecutor
    client, _, service = hub
    headers, tab = panel_headers(client), str(uuid4())
    turn = _turn(client, headers, tab)["turn_id"]
    _seed_library()
    thread, box, _, token, path = _library_claim(hub, headers, turn, tab, "trash", {"generation_ids": ["mine"]})
    runtime = service._runtimes[turn]
    def reserve(_):
        try:
            service.issue_action(runtime, runtime.client_id, "library.trash", {"generation_ids": ["also"]}, 49)
            return True
        except chat.ScreenLimit:
            return False
    with ThreadPoolExecutor(3) as pool:
        assert sum(pool.map(reserve, range(3))) == 1
    assert runtime.action_used["library.trash"] == 50
    _stop(client, headers, turn)
    assert client.post(path, headers=headers, json={"token": token}).status_code == 409
    thread.join(10)
    assert box["response"].json()["status"] == "closed"
    assert repo.get_generation("mine") is not None
