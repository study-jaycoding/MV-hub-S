"""폴더 열기는 로컬·프로젝트·Render 경계 안의 기존 디렉터리에만 실행한다."""
from unittest.mock import Mock

import pytest
from fastapi import HTTPException, Request
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import active_account
from app.mutation_notify import notification_domains
from app.routers import manage
from app.routers._proxy import is_local_path
from app.services import project_folders


@pytest.fixture
def folder(tmp_path, monkeypatch):
    render = tmp_path / "My Project" / "Render"
    target = render / "제이" / "shot 01"
    target.mkdir(parents=True)
    monkeypatch.setattr(project_folders, "effective_root_path", lambda pid: str(render.parent))
    opener = Mock()
    monkeypatch.setattr(project_folders.subprocess, "Popen", opener)
    return render, target, opener


@pytest.mark.parametrize("platform,command", [("win32", "explorer.exe"), ("darwin", "open"), ("linux", "xdg-open")])
def test_opens_exact_folder_without_select_or_shell(folder, monkeypatch, platform, command):
    _, target, opener = folder
    monkeypatch.setattr(project_folders.sys, "platform", platform)
    project_folders.open_project_folder("p", "제이/shot 01")
    opener.assert_called_once_with([command, str(target.resolve())], shell=False)


def test_backslash_relative_path_is_supported(folder):
    _, target, opener = folder
    project_folders.open_project_folder("p", "제이\\shot 01")
    assert opener.call_args.args[0][1] == str(target.resolve())


def test_missing_opener_is_not_misreported_as_missing_folder(folder):
    _, _, opener = folder
    opener.side_effect = FileNotFoundError(2, "private executable detail")
    with pytest.raises(OSError, match="탐색기를 실행할 수 없습니다") as error:
        project_folders.open_project_folder("p", "제이/shot 01")
    assert type(error.value) is OSError
    assert "private executable" not in str(error.value)


@pytest.mark.parametrize("path", ["", "/제이", "../outside", "a/../../b", "a/./b", "a//b",
    "C:/a", "C:a", "\\\\server\\share", "\\\\?\\C:\\a", "a\x00b", 'a"b', "a:b", "a?b", "a*/b", "a./b", "a /b"])
def test_rejects_unsafe_path_before_file_access(folder, monkeypatch, path):
    _, _, opener = folder
    lookup = Mock(side_effect=AssertionError("must reject before root access"))
    monkeypatch.setattr(project_folders, "render_root_state", lookup)
    with pytest.raises(ValueError):
        project_folders.open_project_folder("p", path)
    opener.assert_not_called()


def test_missing_directory_is_not_created_and_does_not_fallback(folder):
    render, _, opener = folder
    with pytest.raises(FileNotFoundError):
        project_folders.open_project_folder("p", "missing")
    assert not (render / "missing").exists()
    opener.assert_not_called()


def test_file_is_not_opened(folder):
    render, _, opener = folder
    (render / "file.txt").write_text("fixture", encoding="utf-8")
    with pytest.raises(FileNotFoundError):
        project_folders.open_project_folder("p", "file.txt")
    opener.assert_not_called()


def test_resolved_link_escape_is_rejected(folder, monkeypatch):
    _, _, opener = folder
    join = Mock(return_value=None)
    monkeypatch.setattr(project_folders, "safe_join", join)
    with pytest.raises(ValueError, match="밖"):
        project_folders.open_project_folder("p", "link")
    join.assert_called_once()
    opener.assert_not_called()


def test_unconfigured_root_is_not_opened(folder, monkeypatch):
    _, _, opener = folder
    monkeypatch.setattr(project_folders, "effective_root_path", lambda pid: "")
    with pytest.raises(ValueError, match="연결되지"):
        project_folders.open_project_folder("p", "folder")
    opener.assert_not_called()


def request(host="127.0.0.1", client="127.0.0.1", extra=()):
    return Request({"type": "http", "client": (client, 123),
                    "headers": [(b"host", host.encode()), *extra]})


@pytest.fixture
def route(monkeypatch):
    monkeypatch.setattr(manage._proxy, "is_shared_team_server", lambda: False)
    read = Mock()
    opener = Mock()
    monkeypatch.setattr(manage, "_require_project_read", read)
    monkeypatch.setattr(project_folders, "open_project_folder", opener)
    monkeypatch.setattr(active_account, "account_key", lambda: "")
    monkeypatch.setattr(active_account, "active_uid", lambda: "fixture-owner")
    body = manage.ProjectFolderRevealIn(project_id="p", folder_path="제이/shot 01")
    return body, read, opener


def test_route_checks_project_and_calls_local_service(route):
    body, read, opener = route
    req = request()
    assert manage.reveal_project_folder(body, req) == {"ok": True}
    read.assert_called_once_with(req, "p")
    opener.assert_called_once_with("p", "제이/shot 01")


@pytest.mark.parametrize("req", [request(client="192.0.2.10"), request(host="evil.invalid"),
    request(extra=[(b"origin", b"https://evil.invalid")]),
    request(extra=[(b"sec-fetch-site", b"cross-site")]),
    request(extra=[(b"x-forwarded-for", b"192.0.2.10")])])
def test_remote_browser_cannot_open_explorer(route, req):
    body, read, opener = route
    with pytest.raises(HTTPException) as error:
        manage.reveal_project_folder(body, req)
    assert error.value.status_code == 403
    read.assert_not_called()
    opener.assert_not_called()


def test_team_server_rejects_even_loopback(route, monkeypatch):
    body, read, opener = route
    monkeypatch.setattr(manage._proxy, "is_shared_team_server", lambda: True)
    with pytest.raises(HTTPException) as error:
        manage.reveal_project_folder(body, request())
    assert error.value.status_code == 403
    read.assert_not_called()
    opener.assert_not_called()


def test_no_project_access_never_opens_folder(route):
    body, read, opener = route
    read.side_effect = HTTPException(403, "no access")
    with pytest.raises(HTTPException) as error:
        manage.reveal_project_folder(body, request())
    assert error.value.status_code == 403
    opener.assert_not_called()


@pytest.mark.parametrize("failure,status", [(ValueError("invalid"), 400),
    (FileNotFoundError("missing"), 404), (PermissionError("private-path"), 500)])
def test_failure_is_not_reported_as_success(route, failure, status):
    body, _, opener = route
    opener.side_effect = failure
    with pytest.raises(HTTPException) as error:
        manage.reveal_project_folder(body, request())
    assert error.value.status_code == status
    assert "private-path" not in error.value.detail


def test_local_only_and_no_change_notification():
    path = "/api/manage/project-folders/reveal"
    assert is_local_path(path)
    assert notification_domains("POST", path, 200) == ()
    assert notification_domains("PUT", "/api/manage/project-folders/p", 200) == ("manage",)


def test_http_route_and_empty_path_validation(route):
    _, _, opener = route
    app = FastAPI()
    app.include_router(manage.router)
    with TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 123)) as client:
        response = client.post("/api/manage/project-folders/reveal",
                               json={"project_id": "p", "folder_path": "제이/shot 01"})
        assert response.status_code == 200
        assert response.json() == {"ok": True}
        invalid = client.post("/api/manage/project-folders/reveal",
                              json={"project_id": "p", "folder_path": ""})
        assert invalid.status_code == 422
    opener.assert_called_once()


def test_account_pair_is_restored_after_failure(route, monkeypatch):
    body, read, opener = route
    before_key, before_uid = active_account._override.get(), active_account._uid_override.get()
    def check_scope(*args):
        assert active_account._override.get() == ""
        assert active_account._uid_override.get() == ("fixture-owner",)
    read.side_effect = check_scope
    opener.side_effect = OSError("failed")
    with pytest.raises(HTTPException):
        manage.reveal_project_folder(body, request())
    assert active_account._override.get() == before_key
    assert active_account._uid_override.get() == before_uid


@pytest.fixture
def saved(route, folder, monkeypatch, tmp_path):
    from app import db

    monkeypatch.setenv("CONTENT_HUB_DB", str(tmp_path / "ledger.db"))
    db.init_db()
    monkeypatch.setattr(manage, "_require_project_manage", Mock())
    _, cut, opener = folder
    target = cut / "a b.png"
    target.write_bytes(b"fixture")
    monkeypatch.setattr(project_folders.sys, "platform", "win32")
    manage.repo_manage.record_export("g", str(target), "p")
    return manage.SaveFinalsRevealIn(project_id="p", gen_id="g"), target, opener


def test_saved_reveal_selects_file_or_opens_existing_parent(saved):
    body, target, opener = saved
    assert manage.reveal_saved_final(body, request()) == {"ok": True}
    opener.assert_called_once_with(f'explorer /select,"{target}"')
    target.rename(target.with_suffix(".old"))
    manage.reveal_saved_final(body, request())
    opener.assert_called_with(["explorer", str(target.parent)])
    target.parent.rename(target.parent.with_name("moved"))
    with pytest.raises(HTTPException) as error:
        manage.reveal_saved_final(body, request())
    assert (error.value.status_code, error.value.detail) == (404, "저장했던 폴더가 없습니다")
    assert opener.call_count == 2


def test_saved_reveal_rejects_client_paths_and_does_not_notify(saved):
    body, _, opener = saved
    path = "/api/manage/save-finals/reveal"
    assert is_local_path(path)
    assert notification_domains("POST", path, 200) == ()
    app = FastAPI()
    app.include_router(manage.router)
    with TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 123)) as client:
        assert client.post(path, json={**body.model_dump(), "path": "fake.png"}).status_code == 422
        assert client.post(path, json=body.model_dump()).status_code == 200
    opener.assert_called_once()


def test_saved_reveal_rejects_other_project_and_render_escape(saved, monkeypatch):
    body, target, opener = saved
    with pytest.raises(HTTPException) as error:
        manage.reveal_saved_final(body.model_copy(update={"project_id": "other"}), request())
    assert error.value.status_code == 404
    monkeypatch.setattr(manage, "safe_join", lambda *args: None)
    with pytest.raises(HTTPException) as error:
        manage.reveal_saved_final(body, request())
    assert error.value.status_code == 400
    manage.repo_manage.record_export("g", str(target.parents[3] / "outside.png"), "p")
    with pytest.raises(HTTPException) as error:
        manage.reveal_saved_final(body, request())
    assert error.value.status_code == 400
    opener.assert_not_called()


@pytest.mark.parametrize("legacy_server", [False, True])
def test_saved_reveal_allows_nonmember_manager(saved, monkeypatch, legacy_server):
    body, target, opener = saved
    monkeypatch.setattr(manage, "AUTH_ENABLED", True)
    monkeypatch.setattr(manage, "account_global_roles", lambda req: ["product_manager"])
    monkeypatch.setattr(manage, "project_roles_of", lambda *args: [])
    monkeypatch.setattr(manage._proxy, "proxying", lambda: legacy_server)

    def old_server(method, path, **kwargs):
        if path == "/api/auth/me":
            return {"global_roles": ["product_manager"]}
        assert path == "/api/manage/save-finals/targets"
        return {"targets": []}

    monkeypatch.setattr(manage._proxy, "proxy_json", old_server)
    # 옛 서버는 편집 권한을 알려 주지 않는다
    assert manage.export_permissions(request(), "p") == {"manage": True, "final": True, "edit": not legacy_server}
    assert manage.reveal_saved_final(body, request()) == {"ok": True}
    opener.assert_called_once_with(f'explorer /select,"{target}"')


def test_saved_reveal_allows_nonmember_director(saved, monkeypatch):
    body, target, opener = saved
    monkeypatch.setattr(manage, "AUTH_ENABLED", True)
    monkeypatch.setattr(manage, "_require_project_manage", Mock(side_effect=HTTPException(403)))
    monkeypatch.setattr(manage, "account_global_roles", lambda req: ["production_director"])
    monkeypatch.setattr(manage, "project_roles_of", lambda *args: [])
    assert manage.export_permissions(request(), "p") == {"manage": False, "final": True, "edit": True}
    assert manage.reveal_saved_final(body, request()) == {"ok": True}
    opener.assert_called_once_with(f'explorer /select,"{target}"')


def test_saved_reveal_recovers_unattributed_current_target_only(saved, monkeypatch):
    body, target, opener = saved
    from app import db

    with db.get_connection() as conn:
        conn.execute("UPDATE final_export SET project_id=NULL WHERE gen_id='g'")
    monkeypatch.setattr(manage, "_save_finals_facts", lambda pid, kind: (
        [{"gen_id": "g"}] if pid == "p" and kind == "final" else [], False,
    ))
    assert manage.reveal_saved_final(body, request()) == {"ok": True}
    with pytest.raises(HTTPException) as error:
        manage.reveal_saved_final(body.model_copy(update={"project_id": "other"}), request())
    assert error.value.status_code == 404
    opener.assert_called_once_with(f'explorer /select,"{target}"')


@pytest.mark.parametrize("response,status", [
    (HTTPException(401, "로그인 필요"), 401),
    (HTTPException(502, "연결 실패"), 502),
    ([], 502),
    ({"unexpected": True}, 502),
    ({"targets": [{}]}, 502),
    ({"permissions": None}, 502),
    ({"permissions": {"final": True, "manage": "yes"}}, 502),
])
def test_saved_reveal_rejects_auth_transport_and_malformed_responses(saved, monkeypatch, response, status):
    body, _, opener = saved
    monkeypatch.setattr(manage._proxy, "proxying", lambda: True)
    upstream = Mock(side_effect=response) if isinstance(response, HTTPException) else Mock(return_value=response)
    monkeypatch.setattr(manage._proxy, "proxy_json", upstream)
    with pytest.raises(HTTPException) as error:
        manage.reveal_saved_final(body, request())
    assert error.value.status_code == status
    upstream.assert_called_once()
    opener.assert_not_called()


def test_saved_reveal_reports_unreachable_render_without_opening(saved, monkeypatch):
    body, _, opener = saved
    monkeypatch.setattr(project_folders, "render_root_state", Mock(side_effect=OSError("NAS offline")))
    with pytest.raises(HTTPException) as error:
        manage.reveal_saved_final(body, request())
    assert error.value.status_code == 500
    opener.assert_not_called()


@pytest.mark.parametrize("case", ["remote", "server", "nonmember", "worker"])
def test_saved_reveal_checks_access_before_ledger(route, monkeypatch, case):
    _, read, _ = route
    lookup = Mock()
    monkeypatch.setattr(manage.repo_manage, "export_records", lookup)
    monkeypatch.setattr(manage._proxy, "is_shared_team_server", lambda: case == "server")
    monkeypatch.setattr(manage._proxy, "proxying", lambda: case == "worker")
    monkeypatch.setattr(manage._proxy, "proxy_json", lambda *a, **kw: {"permissions": {"edit": False}})
    if case == "nonmember":
        read.side_effect = HTTPException(403, "denied")
    req = request(client="192.0.2.10") if case == "remote" else request()
    with pytest.raises(HTTPException) as error:
        manage.reveal_saved_final(manage.SaveFinalsRevealIn(project_id="p", gen_id="g"), req)
    assert error.value.status_code == 403
    lookup.assert_not_called()
