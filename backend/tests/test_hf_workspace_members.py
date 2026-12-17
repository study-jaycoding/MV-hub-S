"""실제 CLI·MCP·공유 서버를 쓰지 않는 명단 읽기 및 로컬 권한 시험."""
import asyncio
from copy import deepcopy

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import active_account
from app.routers import _proxy, generation
from app.services import cli_bridge, hf_workspace_members as hf, higgsfield_history, shared_connection

URL = "/api/workspaces/hf-members"
TOOLS = ["list_workspaces", "workspace_members", "list_workspaces"]
SECRET = "fake-cli-sensitive"
RAW = "fake-upstream-sensitive"


def card():
    people = []
    for i in range(21):
        role = "Owner" if not i else "Admin" if i <= 2 else "Member"
        group = None if not i else "Practice" if i <= 5 else "Art"
        people.append({
            "id": f"user_{i}" if i < 19 else f"00000000-0000-0000-0000-{i:012d}",
            "email": f" Artist{i}@Example.test ", "you": i == 0,
            "meta": f"{role} · “{group}” user group" if group else role,
            "tag": {"label": "Active" if i < 19 else "Pending"},
        })
    return {"tag": "19 members · 2 pending", "blocks": [{"type": "people", "people": people}]}


def rpc(content):
    return {"result": {"structuredContent": content}}


@pytest.fixture(autouse=True)
def fake(monkeypatch):
    ws = rpc({"workspaces": [{"id": "other", "name": "Other", "is_selected": False},
                             {"id": "sub", "name": "Studio", "is_selected": True, "user_role": "owner"}]})
    calls = []
    replies = [ws, rpc({"workspace_card": card()}), deepcopy(ws)]

    async def token():
        return SECRET

    def post(value, payload, timeout):
        assert value == SECRET and timeout > 0 and payload["method"] == "tools/call"
        assert payload["params"]["arguments"] == {}
        calls.append(payload["params"]["name"])
        return replies[len(calls) - 1]

    monkeypatch.setattr(cli_bridge, "get_auth_token", token)
    monkeypatch.setattr(higgsfield_history, "_post", post)
    monkeypatch.setattr(_proxy, "raw_request", lambda *a, **kw: pytest.fail("실제 서버 요청"))
    monkeypatch.setattr(_proxy, "_forward", lambda *a: pytest.fail("명단 GET 중계"))
    return calls, replies


def test_read_21_and_only_read_tools(fake):
    out = asyncio.run(hf.read_members())
    assert fake[0] == TOOLS
    assert out["workspace_id"] == "sub" and out["selected_workspace"] == {"id": "sub", "name": "Studio"}
    assert out["caller_ok"] and out["complete"] and out["caller_role"] == "Owner"
    people = out["members"]
    assert len(people) == 21 and people[0] == {
        "email": "artist0@example.test", "hf_role": "Owner", "hf_status": "active", "group_name": None, "you": True,
    }
    assert [p["hf_role"] for p in people] == ["Owner"] + ["Admin"] * 2 + ["Member"] * 18
    assert [p["group_name"] for p in people] == [None] + ["Practice"] * 5 + ["Art"] * 15
    assert [p["hf_status"] for p in people] == ["active"] * 19 + ["pending"] * 2
    assert sum(p["you"] for p in people) == 1


@pytest.mark.parametrize("index,ok", [(None, False), (8, False), (1, True)])
def test_caller_and_counts_are_independent(index, ok):
    data = card()
    for i, person in enumerate(data["blocks"][0]["people"]):
        person["you"] = i == index
        if not ok:
            person.pop("tag")
    out = hf.parse_card(data)
    assert out["complete"] and out["caller_ok"] is ok
    for tag in ("19 members · 1 pending", None, "unknown"):
        assert not hf.parse_card({**data, "tag": tag})["complete"]


def test_real_shape_no_group_and_no_pending():
    # 12-18 실제 MCP: 소유자 줄 'Owner · No group', 대기가 없으면 머리는 '21 members' 뿐
    data = card()
    people = data["blocks"][0]["people"]
    people[0]["meta"] = "Owner · No group"
    people[3]["meta"] = "Member · No group"
    for person in people:
        person["tag"] = {"label": "Active"}
    data["tag"] = "21 members"
    out = hf.parse_card(data)
    assert out["complete"] and out["caller_ok"] and out["caller_role"] == "Owner"
    assert [m["group_name"] for m in out["members"][:4]] == [None, "Practice", "Practice", None]
    assert not hf.parse_card({**data, "tag": "20 members"})["complete"]
    assert not hf.parse_card({**data, "tag": "21 member"})["complete"]  # 단수는 1명일 때만
    # 머리 '21 members' 인데 줄 하나가 Pending — 관리자 응답은 상태별 수가 맞아야 전체 명단
    people[20]["tag"] = {"label": "Pending"}
    assert not hf.parse_card(data)["complete"]
    assert hf.parse_card({**data, "tag": "20 members · 1 pending"})["complete"]
    one = {"tag": "1 member", "blocks": [{"type": "people", "people": [people[0]]}]}
    assert hf.parse_card(one)["complete"]


@pytest.mark.parametrize("bad", [{}, {"blocks": []}, {"blocks": [{"type": "people", "people": []}]}])
def test_people_required(bad):
    with pytest.raises(hf.MembersError):
        hf.parse_card(bad)


@pytest.mark.parametrize("patch", [
    {"email": None}, {"email": "broken"}, {"email": "a..b@example.test"}, {"email": "artist1@example.test"},
    {"meta": "Owner · ???"}, {"meta": "Owner · “ ” user group"}, {"meta": "Owner · No group user group"},
    {"meta": RAW}, {"tag": None},
])
def test_bad_member_rejected(patch):
    data = card()
    data["blocks"][0]["people"][0].update(patch)
    with pytest.raises(hf.MembersError) as err:
        hf.parse_card(data)
    assert RAW not in str(err.value)


@pytest.fixture
def local(monkeypatch):
    monkeypatch.setattr(generation, "AUTH_ENABLED", True)
    monkeypatch.setattr(shared_connection, "AUTH_ENABLED", True)
    monkeypatch.setattr(_proxy, "AUTH_ENABLED", True)
    app = FastAPI()

    @app.middleware("http")
    async def login(request, call_next):
        role = request.headers.get("x-role", "product_manager")
        if role and generation.AUTH_ENABLED:
            request.state.account = {"email": "pm@example.test", "global_role": role, "status": "approved"}
        return await call_next(request)

    app.middleware("http")(_proxy.data_proxy_middleware)
    app.include_router(generation.router)
    with TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 4000)) as http:
        yield http


def test_local_direct_dev_and_blocked_requests(fake, local, monkeypatch):
    assert _proxy.is_local_path(URL)
    monkeypatch.setenv("CONTENT_HUB_NO_PROXY", "0")
    assert local.get(URL).status_code == 404
    monkeypatch.setenv("CONTENT_HUB_NO_PROXY", "1")
    for headers, status in [({"x-role": ""}, 401), ({"x-role": "member"}, 403),
                            ({"x-forwarded-for": "192.0.2.1"}, 403), ({"host": "other.invalid"}, 403),
                            ({"origin": "https://other.invalid"}, 403)]:
        assert local.get(URL, headers=headers).status_code == status
    assert fake[0] == []
    response = local.get(URL, headers={"x-role": "admin,product_manager"})
    assert response.status_code == 200 and response.headers["cache-control"] == "no-store"
    assert response.json()["caller_ok"] and fake[0] == TOOLS


def test_logged_in_worker_only_checks_session_upstream(local, fake, monkeypatch):
    for module in (generation, shared_connection, _proxy):
        monkeypatch.setattr(module, "AUTH_ENABLED", False)
    monkeypatch.setenv("CONTENT_HUB_NO_PROXY", "0")
    monkeypatch.setattr(active_account, "account_key", lambda: "pm@example.test")
    monkeypatch.setattr(_proxy, "token", lambda: None)
    assert local.get(URL).status_code == 401
    monkeypatch.setattr(_proxy, "token", lambda: "fake")
    me = {"email": "pm@example.test", "status": "approved", "global_role": "member"}
    checks = []

    def session(method, path, **kwargs):
        checks.append((method, path))
        return me

    monkeypatch.setattr(_proxy, "proxy_json", session)
    assert local.get(URL).status_code == 403
    me.update(global_role="product_manager", email="other@example.test")
    assert local.get(URL).status_code == 403 and fake[0] == []
    me.update(email="pm@example.test")
    assert local.get(URL).status_code == 200 and fake[0] == TOOLS
    assert checks == [("GET", "/api/auth/me")] * 3


def test_selection_changed(local, fake):
    fake[1][2]["result"]["structuredContent"]["workspaces"][1]["id"] = "new"
    response = local.get(URL)
    assert response.status_code == 409 and response.json()["detail"]["code"] == "changed"
    assert fake[0] == TOOLS and "members" not in response.text


def test_login_changed_during_read(local, fake, monkeypatch):
    epoch = iter([1, 1, 2])
    monkeypatch.setattr(active_account, "account_epoch", lambda: next(epoch))
    response = local.get(URL)
    assert response.status_code == 409 and "members" not in response.text
    assert fake[0] == TOOLS


@pytest.mark.parametrize("rows", [[], [{"is_selected": True}], [
    {"is_selected": True, "id": "a", "name": "A"}, {"is_selected": True, "id": "b", "name": "B"},
]])
def test_ambiguous_selection_stops_before_members(local, fake, rows):
    fake[1][0] = rpc({"workspaces": rows})
    assert local.get(URL).status_code == 502
    assert fake[0] == ["list_workspaces"]


@pytest.mark.parametrize("failure", ["rpc", "tool", "structured", "network", "cli"])
def test_safe_errors(failure, local, fake, monkeypatch, caplog):
    if failure == "rpc":
        fake[1][1] = {"error": {"message": RAW}}
    elif failure == "tool":
        fake[1][1] = {"result": {"isError": True, "content": [{"text": RAW}]}}
    elif failure == "structured":
        fake[1][1] = rpc({"error": RAW})
    else:
        def fail(*args):
            raise RuntimeError(SECRET + RAW)
        if failure == "network":
            monkeypatch.setattr(higgsfield_history, "_post", fail)
        else:
            monkeypatch.setattr(cli_bridge, "get_auth_token", fail)
    response = local.get(URL)
    assert response.status_code == 502
    assert "\n" not in response.json()["detail"]["message"]
    assert all(value not in response.text + caplog.text for value in (SECRET, RAW))
