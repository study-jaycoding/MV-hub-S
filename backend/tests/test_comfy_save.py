"""Comfy 출력 → '내 작업' 저장 검증 (Phase A).

 · create_comfy_generation 이 generation(generator='comfy', origin='local', job_id NULL, status='done')
   + asset 을 한 트랜잭션으로 물질화하는지
 · HF 삭제검증 대상(gens_with_job_id)에서 자동 제외(job_id 없음)
 · POST /api/comfy/save-to-library: 텍스트 출력 제외 + 재저장 멱등 + 응답 형태
"""

import os
import tempfile
import unittest
import pytest

from test_comfy_run_journal import h  # noqa: F401


@pytest.mark.parametrize("state", ["saved", "linked", "dismissed"])
@pytest.mark.parametrize("destination", ["set", "asset"])
@pytest.mark.parametrize("ownership", ["current", "hub", "device"])
def test_mixed_save_reuses_completed_canvas_without_destination_check(h, monkeypatch, state, destination, ownership):
    from dataclasses import replace
    from unittest.mock import Mock
    from fastapi import HTTPException
    from app import db, repo
    from app.repo import comfy_canvas_runs as runs
    from app.routers import comfy
    from test_comfy_canvas_runs import descriptor, start

    project = repo.create_project("Later unavailable")["id"]
    h.successful()
    attempt = descriptor()
    start(h, attempt, project_id=project, folder_path="frozen" if destination == "set" else "")
    h.drain()
    run = runs.get(attempt["attempt_id"])
    assert run["state"] == "saved"
    job = h.start()
    h.drain()
    new_output = next(row for row in h.rows() if row["job_id"] == job)["outputs"][0]
    context = dict(run["context"])
    if destination == "asset":
        context["set_destination"] = None
    else:
        assert isinstance(context["set_destination"], dict)
    runs.record_context(attempt["attempt_id"], context)
    with db.get_connection() as conn:
        conn.execute("UPDATE comfy_canvas_run SET state=? WHERE attempt_id=?", (state, attempt["attempt_id"]))
        if ownership != "current":
            conn.execute(f"UPDATE comfy_canvas_run SET {ownership}_id=? WHERE attempt_id=?", ("other", attempt["attempt_id"]))
    lookup = repo.get_project
    monkeypatch.setattr(repo, "get_project", lambda pid: None if pid == project else lookup(pid))
    role = Mock(side_effect=AssertionError("completed destination must not be checked"))
    monkeypatch.setattr(comfy, "require_project_role", role)
    archive = Mock(wraps=comfy._archive_output)
    monkeypatch.setattr(comfy, "_archive_output", archive)
    req = comfy.SaveToLibraryReq(outputs=[comfy.ComfyOutputItem(url="/media/" + new_output["rel"], kind="image"),
        comfy.ComfyOutputItem(url="/media/" + run["outputs"][0]["output_key"], kind="image")])
    with comfy._comfy_request_scope(h.request()) as identity:
        identity = replace(identity, auth_enabled=True)
        if ownership != "current":
            before_journal = h.rows()
            with pytest.raises(HTTPException) as error:
                comfy._save_to_library_pinned(req, h.request(), identity)
            assert error.value.status_code == 403
            archive.assert_not_called()
            assert h.rows() == before_journal
            with db.get_connection() as conn:
                assert conn.execute("SELECT count(*) FROM generation").fetchone()[0] == 1
            return
        saved = comfy._save_to_library_pinned(req, h.request(), identity)["saved"]
    assert len(saved) == 2 and saved[1]["generation_id"] == run["outputs"][0]["generation_id"]
    assert saved[1]["existed"]
    assert archive.call_count == 1
    role.assert_not_called()


@pytest.mark.parametrize("path,failure", [
    (path, failure) for path in ("ordinary", "journal_set", "journal_asset", "canvas_set", "canvas_asset")
    for failure in ("missing", "permission")
] + [(path, "workspace") for path in ("journal_set", "canvas_set")]
  + [(path, "allowed") for path in ("ordinary", "journal_set", "journal_asset", "canvas_set", "canvas_asset")]
  + [("canvas_set", failure) for failure in ("hub", "device", "unknown", "fallback")]
  + [("ordinary", "revoked")])
def test_mixed_save_preflights_all_projects_before_any_write(h, monkeypatch, path, failure):
    import copy
    import json
    from dataclasses import replace
    from unittest.mock import Mock
    from fastapi import HTTPException
    from app import db, repo
    from app.repo import comfy_canvas_runs as runs
    from app.routers import comfy
    from app.services import comfy_run_journal as journal
    from test_comfy_canvas_runs import descriptor, start

    workspace = {"scope": "team", "id": "a", "name": "A"}
    good = repo.create_project("Allowed", workspace=workspace)["id"]
    bad = repo.create_project("Late destination", workspace=workspace)["id"]
    h.successful()
    job = comfy.run(request=h.request(), content='{"1":{"class_type":"SaveImage","inputs":{}}}',
                    param_values="{}", media_meta="[]", media=[], project_id=good, workspace=json.dumps(workspace),
                    folder_path="shots", tags='["frozen"]')["job_id"]
    attempt = descriptor()
    start(h, attempt, project_id=good, workspace=json.dumps(workspace), folder_path="shots", tags='["frozen"]')
    with monkeypatch.context() as patch:
        patch.setattr(comfy, "_save_canvas_run", lambda run, *args: run)
        h.drain()
    run = runs.get(attempt["attempt_id"])
    urls = {"ordinary": "/media/legacy.png",
            "journal": "/media/" + next(row for row in h.rows() if row["job_id"] == job)["outputs"][0]["rel"],
            "canvas": "/media/" + run["outputs"][0]["output_key"]}
    target = path.split("_")[0]
    if target == "journal":
        with journal.edit(run["owner"], False) as rows:
            record = next(row for row in rows if row["job_id"] == job)
            record["asset_project_id"] = bad
            if path.endswith("_set"):
                record["set_destination"]["project_id"] = bad
            else:
                record.pop("set_destination", None)
    elif target == "canvas":
        context = copy.deepcopy(run["context"])
        context["asset_project_id"] = bad
        context["set_destination"] = {**context["set_destination"], "project_id": bad} if path.endswith("_set") else None
        if failure == "unknown":
            context["workspace"] = {"scope": "unknown"}
        elif failure == "fallback":
            context["set_destination"]["project_from_set"] = False
        runs.record_context(attempt["attempt_id"], context)
    if failure in ("hub", "device"):
        column = "hub_id" if failure == "hub" else "device_id"
        with db.get_connection() as conn:
            conn.execute(f"UPDATE comfy_canvas_run SET {column}=? WHERE attempt_id=?", ("other", attempt["attempt_id"]))
    lookup = repo.get_project
    def project(pid):
        if pid == bad:
            if failure == "missing":
                return None
            if failure in ("workspace", "unknown", "fallback"):
                return {**lookup(pid), "workspace_id": "b"}
        return lookup(pid)
    monkeypatch.setattr(repo, "get_project", project)
    good_checks = 0
    def role(request, pid, *args, **kwargs):
        nonlocal good_checks
        if pid == good:
            good_checks += 1
        if pid == bad and failure == "permission":
            raise HTTPException(403, "synthetic denied")
        if failure == "revoked" and good_checks > 2:
            raise HTTPException(403, "synthetic revoked after preflight")
    monkeypatch.setattr(comfy, "require_project_role", role)
    monkeypatch.setattr(comfy, "AUTH_ENABLED", True)
    order = [key for key in urls if key != target] + [target]
    req = comfy.SaveToLibraryReq(project_id=bad if target == "ordinary" else good,
                                outputs=[comfy.ComfyOutputItem(url=urls[key], kind="image") for key in order])
    archive = Mock(wraps=comfy._archive_output)
    monkeypatch.setattr(comfy, "_archive_output", archive)
    destinations = []
    resolve_destination = comfy._save_destination
    def resolve_and_record(*args, **kwargs):
        result = resolve_destination(*args, **kwargs)
        destinations.append(result)
        return result
    monkeypatch.setattr(comfy, "_save_destination", resolve_and_record)
    with comfy._comfy_request_scope(h.request()) as identity:
        identity = replace(identity, auth_enabled=True)
        before_journal = h.rows()
        before_canvas = runs.get(attempt["attempt_id"])
        before_files = {str(file.relative_to(comfy.MEDIA_DIR)) for file in comfy.MEDIA_DIR.rglob("*") if file.is_file()}
        if failure in ("allowed", "unknown", "fallback"):
            first = comfy._save_to_library_pinned(req, h.request(), identity)["saved"]
            again = comfy._save_to_library_pinned(req, h.request(), identity)["saved"]
            assert len(first) == len(again) == 3
            assert destinations[:3] == [repo.get_generation(item["generation_id"])["project_id"] for item in first]
            # 사전 검사 세 번 뒤, 같은 목적지를 저장 직전에 다시 검사한다.
            assert destinations[3:6] == destinations[:3]
            assert [item["generation_id"] for item in first] == [item["generation_id"] for item in again]
            assert all(item["existed"] for item in again)
            assert repo.get_generation(first[-1]["generation_id"])["project_id"] == bad
            return
        with pytest.raises(HTTPException) as error:
            comfy._save_to_library_pinned(req, h.request(), identity)
    expected = 409 if failure == "workspace" else 404 if failure == "missing" and path.endswith("_set") else 400 if failure == "missing" else 403
    assert error.value.status_code == expected
    with db.get_connection() as conn:
        assert conn.execute("SELECT count(*) FROM generation").fetchone()[0] == 0
        assert conn.execute("SELECT count(*) FROM asset").fetchone()[0] == 0
    archive.assert_not_called()
    assert h.rows() == before_journal
    assert runs.get(attempt["attempt_id"]) == before_canvas
    assert {str(file.relative_to(comfy.MEDIA_DIR)) for file in comfy.MEDIA_DIR.rglob("*") if file.is_file()} == before_files


@pytest.mark.parametrize("path", ["browser", "auto", "restart"])
@pytest.mark.parametrize("empty", [False, True])
def test_set_destination_survives_all_save_paths_fallback_project(h, monkeypatch, path, empty):
    from app import repo
    from app.routers import comfy
    from test_comfy_canvas_runs import descriptor, start, restart, resolve
    project = repo.create_project("Current project", workspace={"scope": "team", "id": "other", "name": "Other"})
    h.successful()
    args = dict(project_id=project["id"], project_from_set="false", folder_path="",
                tags="[]" if empty else '["start"]', workspace='{"scope":"personal"}')
    attempt = descriptor()
    create = repo.create_comfy_generation
    if path == "restart":
        def fail(**kwargs):
            raise RuntimeError("synthetic save failure")
        monkeypatch.setattr(repo, "create_comfy_generation", fail)
    if path == "browser":
        comfy.run(request=h.request(), content='{"1":{"class_type":"SaveImage","inputs":{}}}',
                  param_values="{}", media_meta="[]", media=[], **args)
    else:
        start(h, attempt, **args)
    h.drain()
    if path == "auto":
        gid = resolve(h, attempt)["outputs"][0]["generation_id"]
    else:
        if path == "restart":
            restart(h)
            resolve(h, attempt)
            monkeypatch.setattr(repo, "create_comfy_generation", create)
        output = h.rows()[0]["outputs"][0]
        req = comfy.SaveToLibraryReq(outputs=[comfy.ComfyOutputItem(url="/media/" + output["rel"], kind="image")],
                                    project_id="changed", tags=["changed"])
        gid = comfy.save_to_library(req, h.request())["saved"][0]["generation_id"]
    row = repo.get_generation(gid)
    assert row["project_id"] == project["id"]
    assert row["tags"] == ([] if empty else ["start"])
    assert h.mocks["submit"].call_count == 1


def test_browser_save_tags_use_set_destination_validation(h, monkeypatch):
    from fastapi import HTTPException
    from unittest.mock import Mock
    from app.routers import comfy
    h.successful()
    job = h.start()
    h.drain()
    url = comfy.run_status(job, h.request())["outputs"][0]["url"]
    for tag in ("bad\nname", "bad\x00name", "bad\x7fname"):
        with pytest.raises(HTTPException) as error:
            comfy.save_to_library(comfy.SaveToLibraryReq(
                outputs=[comfy.ComfyOutputItem(url=url, kind="image")], tags=[tag]), h.request())
        assert error.value.status_code == 400
    save = Mock(wraps=comfy.comfy_save.save_output)
    monkeypatch.setattr(comfy.comfy_save, "save_output", save)
    comfy.save_to_library(comfy.SaveToLibraryReq(
        outputs=[comfy.ComfyOutputItem(url=url, kind="image")], tags=[" A ", "a", "", " B "]), h.request())
    assert save.call_args.kwargs["tags"] == ["A", "B"]


@pytest.mark.parametrize("failure", ["deleted", "permission", "workspace"])
def test_set_destination_survives_all_save_paths_rechecks_project(h, monkeypatch, failure):
    import json
    from dataclasses import replace
    from fastapi import HTTPException
    from app import db, repo
    from app.routers import comfy
    project = repo.create_project("SET destination", workspace={"scope": "team", "id": "a", "name": "A"})
    h.successful()
    comfy.run(request=h.request(), content='{"1":{"class_type":"SaveImage","inputs":{}}}',
              param_values="{}", media_meta="[]", media=[], project_id=project["id"], folder_path="shots/frozen", tags='["frozen"]',
              workspace=json.dumps({"scope": "team", "id": "a", "name": "A"}))
    h.drain()
    output = h.rows()[0]["outputs"][0]
    req = comfy.SaveToLibraryReq(outputs=[comfy.ComfyOutputItem(url="/media/" + output["rel"], kind="image")],
                                project_id="forged", folder_path="forged", tags=["forged"])
    lookup = repo.get_project
    def denied(*args, **kwargs):
        raise HTTPException(403, "synthetic revoked permission")
    monkeypatch.setattr(comfy, "require_project_role", denied if failure == "permission" else lambda *a, **kw: None)
    if failure == "deleted":
        monkeypatch.setattr(repo, "get_project", lambda pid: None)
    elif failure == "workspace":
        monkeypatch.setattr(repo, "get_project", lambda pid: {**lookup(pid), "workspace_id": "b"})
    with comfy._comfy_request_scope(h.request()) as identity:
        identity = replace(identity, auth_enabled=True)
        with pytest.raises(HTTPException) as error:
            comfy._save_to_library_pinned(req, h.request(), identity)
        assert error.value.status_code == {"deleted": 404, "permission": 403, "workspace": 409}[failure]
        assert h.rows()[0]["outputs"][0]["acked"] is False
        with db.get_connection() as conn:
            assert conn.execute("SELECT count(*) FROM generation WHERE generator='comfy'").fetchone()[0] == 0
        monkeypatch.setattr(repo, "get_project", lookup)
        monkeypatch.setattr(comfy, "require_project_role", lambda *a, **kw: None)
        saved = comfy._save_to_library_pinned(req, h.request(), identity)["saved"][0]
    row = repo.get_generation(saved["generation_id"])
    assert row["project_id"] == project["id"] and row["folder_path"] == "shots/frozen" and row["tags"] == ["frozen"]


def test_set_destination_survives_all_save_paths(h, monkeypatch):
    from app import db, repo
    from app.repo import tags
    from app.routers import comfy
    from test_comfy_canvas_runs import descriptor, start, resolve

    h.successful()
    args = dict(request=h.request(), content='{"1":{"class_type":"SaveImage","inputs":{}}}',
                param_values="{}", media_meta="[]", media=[], folder_path="shots/one", tags='["A","a","B"]')
    job = comfy.run(**args)["job_id"]
    h.drain()
    url = comfy.run_status(job, h.request())["outputs"][0]["url"]
    req = comfy.SaveToLibraryReq(outputs=[comfy.ComfyOutputItem(url=url, kind="image")], folder_path="forged", tags=["forged"])
    original = tags._set_tags
    def fail(conn, gid, names):
        original(conn, gid, names)
        raise RuntimeError("synthetic tags failure")
    monkeypatch.setattr(tags, "_set_tags", fail)
    with pytest.raises(RuntimeError, match="synthetic tags failure"):
        comfy.save_to_library(req, h.request())
    with db.get_connection() as conn:
        assert conn.execute("SELECT count(*) FROM generation WHERE generator='comfy'").fetchone()[0] == 0
        assert conn.execute("SELECT count(*) FROM gen_tag").fetchone()[0] == 0
    assert h.rows()[0]["outputs"][0]["acked"] is False
    monkeypatch.setattr(tags, "_set_tags", original)
    gid = comfy.save_to_library(req, h.request())["saved"][0]["generation_id"]
    assert repo.get_generation(gid)["folder_path"] == "shots/one"
    assert set(repo.get_generation(gid)["tags"]) == {"A", "B"}
    repo.set_generation_tags_batch([(gid, ["edited"])])
    comfy.save_to_library(req, h.request())
    assert repo.get_generation(gid)["tags"] == ["edited"]

    attempt = descriptor()
    start(h, attempt, folder_path="shots/auto", tags='["auto"]')
    h.drain()
    saved = resolve(h, attempt)
    assert saved["state"] == "saved"
    row = repo.get_generation(saved["outputs"][0]["generation_id"])
    assert row["folder_path"] == "shots/auto" and row["tags"] == ["auto"]

    from app.repo import comfy_canvas_runs as runs
    failed_attempt = descriptor()
    monkeypatch.setattr(tags, "_set_tags", fail)
    start(h, failed_attempt, folder_path="shots/retry", tags='["retry"]')
    h.drain()
    failed = runs.get(failed_attempt["attempt_id"])
    assert failed["state"] == "needs_collect"
    assert all(not item.get("generation_id") for item in failed["outputs"])
    with db.get_connection() as conn:
        assert conn.execute("SELECT count(*) FROM generation WHERE folder_path='shots/retry'").fetchone()[0] == 0
        assert conn.execute("SELECT count(*) FROM tag WHERE name='retry'").fetchone()[0] == 0
    monkeypatch.setattr(tags, "_set_tags", original)
    output = failed["outputs"][0]
    url = "/media/" + output["output_key"]
    gid = comfy.save_to_library(comfy.SaveToLibraryReq(outputs=[comfy.ComfyOutputItem(url=url, kind="image")]), h.request())["saved"][0]["generation_id"]
    row = repo.get_generation(gid)
    assert row["folder_path"] == "shots/retry" and row["tags"] == ["retry"]


def test_nested_autogrow_save_keeps_destination_and_execution_snapshot(h, monkeypatch):
    from app import repo
    from app.routers import comfy
    from test_comfy_asset_provenance import start_dynamic_media
    job_id = start_dynamic_media(h, monkeypatch)
    h.drain()
    output = comfy.run_status(job_id, h.request())["outputs"][0]
    saved = comfy.save_to_library(comfy.SaveToLibraryReq(outputs=[comfy.ComfyOutputItem(**output)]), h.request())["saved"][0]
    params = repo.get_generation(saved["generation_id"])["params"]
    assert params["comfy_input_provenance"][0]["destination"] == {"node_id": "7", "field": "model.reference_images.image_1"}
    assert params["comfy_workflow"]["7"]["inputs"]["model"] == "Seedance 2.5"
    assert params["comfy_workflow"]["7"]["inputs"]["model.reference_images.image_1"] == ["1", 0]


class ComfySaveRepoTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.old_db = os.environ.get("CONTENT_HUB_DB")
        os.environ["CONTENT_HUB_DB"] = os.path.join(self.tmp.name, "content_hub.db")
        from app import db, repo

        db.flush_pool()
        db.init_db()
        repo.ensure_default_worker()
        self.db = db
        self.repo = repo

    def tearDown(self):
        self.db.flush_pool()
        if self.old_db is None:
            os.environ.pop("CONTENT_HUB_DB", None)
        else:
            os.environ["CONTENT_HUB_DB"] = self.old_db
        self.db.flush_pool()
        self.tmp.cleanup()

    def test_materializes_generation_and_asset(self):
        gid, _existed = self.repo.create_comfy_generation(
            worker_id="me", creator_uid="me", prompt="얼음 새우", display_prompt=None,
            params={"workflow_name": "nano_image"}, kind="image",
            file_path="/media/comfy/abc123.png", thumbnail_path=None,
        )
        with self.db.get_connection() as c:
            g = c.execute("SELECT * FROM generation WHERE id=?", (gid,)).fetchone()
            a = c.execute("SELECT * FROM asset WHERE generation_id=?", (gid,)).fetchone()
        self.assertEqual(g["generator"], "comfy")
        self.assertEqual(g["origin"], "local")
        self.assertEqual(g["status"], "done")
        self.assertEqual(g["model"], "comfy")
        self.assertIsNone(g["job_id"])            # HF 삭제검증 대상 아님
        self.assertEqual(g["creator_uid"], "me")
        self.assertEqual(a["type"], "image")
        self.assertEqual(a["file_path"], "/media/comfy/abc123.png")
        self.assertEqual(a["thumbnail_path"], "/media/comfy/abc123.png")  # 없으면 file_path 폴백


    def test_dedup_by_asset_path_scoped_to_creator(self):
        """같은 file_path 는 같은 계정 안에서만 재사용(existed=True)되고 다른 계정은 별도 저장본이다."""
        path = "/media/comfy/dup.png"
        common = dict(worker_id="me", prompt="p", display_prompt=None, params={}, kind="image",
                      file_path=path, thumbnail_path=None)
        gid, existed = self.repo.create_comfy_generation(creator_uid="me", **common)
        self.assertFalse(existed)
        again, existed_again = self.repo.create_comfy_generation(creator_uid="me", **common)
        self.assertTrue(existed_again)
        self.assertEqual(again, gid)
        # 다른 계정 스코프에서는 안 잡힘(계정별 '내 작업' 분리)
        other, existed_other = self.repo.create_comfy_generation(creator_uid="someone_else", **common)
        self.assertFalse(existed_other)
        self.assertNotEqual(other, gid)

    def test_excluded_from_hf_deletion_candidates(self):
        self.repo.create_comfy_generation(
            worker_id="me", creator_uid="me", prompt="p", display_prompt=None,
            params={}, kind="video", file_path="/media/comfy/v.mp4", thumbnail_path=None,
        )
        # gens_with_job_id 는 job_id 있는 것만 → comfy(job_id NULL) 는 안 잡힘
        self.assertEqual(self.repo.gens_with_job_id(), [])

    def test_record_elapsed_seconds(self):
        # '실행 누른→결과' 소요시간을 generation_metrics 에 기록(측정값 직접).
        from app.repo import manage
        gid, _existed = self.repo.create_comfy_generation(
            worker_id="me", creator_uid="me", prompt="p", display_prompt=None,
            params={}, kind="image", file_path="/media/comfy/t.png", thumbnail_path=None,
        )
        manage.record_elapsed(gid, 12.5)
        m = self.repo.get_generation_metrics(gid)
        self.assertIsNotNone(m)
        self.assertAlmostEqual(m["elapsed_seconds"], 12.5, places=2)

    def test_records_lineage_from_source_gen(self):
        with self.db.get_connection() as c:
            c.execute(
                "INSERT INTO generation(id, worker_id, prompt, status, created_at, sort_ts) "
                "VALUES('src', 'me', 'p', 'done', '2026-01-01', 1)"
            )
        gid, _existed = self.repo.create_comfy_generation(
            worker_id="me", creator_uid="me", prompt="p", display_prompt=None,
            params={}, kind="image", file_path="/media/comfy/x.png", thumbnail_path=None,
            references=[{"file_path": "/media/ref.png", "type": "image", "source_gen_id": "src"}],
        )
        with self.db.get_connection() as c:
            edge = c.execute(
                "SELECT relation FROM history WHERE parent_gen_id='src' AND child_gen_id=?", (gid,)
            ).fetchone()
        self.assertEqual(edge["relation"], "reference")


class ComfySaveRouteTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.old_db = os.environ.get("CONTENT_HUB_DB")
        self.old_np = os.environ.get("CONTENT_HUB_NO_PROXY")
        os.environ["CONTENT_HUB_DB"] = os.path.join(self.tmp.name, "content_hub.db")
        os.environ["CONTENT_HUB_NO_PROXY"] = "1"
        from app import db, repo

        db.flush_pool()
        db.init_db()
        repo.ensure_default_worker()
        self.db = db
        from fastapi.testclient import TestClient
        from app.main import app

        self.client = TestClient(app, client=("127.0.0.1", 50000))

    def tearDown(self):
        self.client.close()
        self.db.flush_pool()
        for k, v in (("CONTENT_HUB_DB", self.old_db), ("CONTENT_HUB_NO_PROXY", self.old_np)):
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self.db.flush_pool()
        self.tmp.cleanup()

    def test_save_excludes_text_and_is_idempotent(self):
        body = {
            "name": "nano_image",
            "prompt": "얼음 새우",
            "params": {"seed": 5},
            "outputs": [
                {"url": "/media/comfy/img1.png", "kind": "image"},
                {"url": "/media/comfy/vid1.mp4", "kind": "video"},
                {"url": "", "kind": "text"},  # 텍스트 → 저장 제외
            ],
        }
        r = self.client.post("/api/comfy/save-to-library", json=body)
        self.assertEqual(r.status_code, 200, r.text)
        saved = r.json()["saved"]
        self.assertEqual(len(saved), 2)  # 텍스트 제외, 이미지+영상만
        self.assertTrue(all(not s["existed"] for s in saved))
        # 재저장 → 중복 없이 기존 gen 재사용
        r2 = self.client.post("/api/comfy/save-to-library", json=body)
        saved2 = r2.json()["saved"]
        self.assertTrue(all(s["existed"] for s in saved2))
        self.assertEqual({s["generation_id"] for s in saved},
                         {s["generation_id"] for s in saved2})

    def test_rejects_non_media_url(self):
        # 외부/임의 URL 은 거부(HF 동기화 URL 과 겹쳐 job_id 붙는 불변식 붕괴 방지).
        body = {"outputs": [{"url": "https://evil.example/x.png", "kind": "image"}]}
        r = self.client.post("/api/comfy/save-to-library", json=body)
        self.assertEqual(r.status_code, 400, r.text)

    def test_saved_shows_in_my_library(self):
        body = {"prompt": "새우", "outputs": [{"url": "/media/comfy/lib.png", "kind": "image"}]}
        r = self.client.post("/api/comfy/save-to-library", json=body)
        self.assertEqual(r.status_code, 200, r.text)
        # '내 작업' 목록에 뜨는지(asset 포함)
        lib = self.client.get("/api/generations?tab=my").json()
        items = lib if isinstance(lib, list) else lib.get("items", [])
        hit = [g for g in items if g.get("model") == "comfy"]
        self.assertTrue(hit, "comfy 저장본이 내 작업 목록에 없음")
        self.assertTrue(hit[0]["assets"], "asset 이 비어 그리드에 안 뜸")


if __name__ == "__main__":
    unittest.main()


def test_canvas_generation_and_output_link_are_one_transaction(h, monkeypatch):
    import pytest
    from app.repo import comfy_canvas_runs as runs
    from app import db, repo
    from test_comfy_canvas_runs import descriptor, start

    attempt = descriptor()
    start(h, attempt)
    runs.record_outputs(attempt["attempt_id"], [{"output_key": "output", "kind": "image", "state": "ready"}], enumerated=True)
    original = runs.link_output

    def fail_link(*args):
        original(*args)
        raise RuntimeError("synthetic crash after link before commit")

    values = dict(worker_id="me", creator_uid="me", prompt="actual", display_prompt=None,
                  params={}, kind="image", file_path="/media/comfy/atomic.png", thumbnail_path=None,
                  canvas_attempt_id=attempt["attempt_id"], canvas_output_key="output")
    monkeypatch.setattr(runs, "link_output", fail_link)
    with pytest.raises(RuntimeError):
        repo.create_comfy_generation(**values)
    with db.get_connection() as conn:
        assert conn.execute("SELECT COUNT(*) FROM generation").fetchone()[0] == 0
        assert conn.execute("SELECT COUNT(*) FROM asset").fetchone()[0] == 0
    assert runs.get(attempt["attempt_id"])["outputs"][0]["generation_id"] is None
    monkeypatch.setattr(runs, "link_output", original)
    first, existed = repo.create_comfy_generation(**values)
    assert not existed
    again, existed = repo.create_comfy_generation(**values)
    assert existed and first == again


def test_canvas_actual_transcoded_input_and_redacted_snapshot_are_saved(h, monkeypatch):
    import hashlib
    import io
    import json
    from unittest.mock import Mock
    from fastapi import UploadFile
    from app import repo
    from app.routers import comfy
    from app.repo import comfy_canvas_runs as runs
    from test_comfy_canvas_runs import descriptor, resolve, start

    h.successful()
    converted = h.tmp / "converted.mp4"
    converted.write_bytes(b"actual-converted-input")
    monkeypatch.setattr(comfy.video_convert, "to_cloud_mp4_path", lambda _: converted)
    monkeypatch.setattr(comfy.comfy_client, "upload_file", Mock(return_value="submitted.mp4"))
    workflow = {"1": {"class_type": "VHS_LoadVideo", "inputs": {"video": "old.mov"}},
                "2": {"class_type": "CLIPTextEncode", "inputs": {"text": "old", "api_key": "synthetic-private"}}}
    attempt = descriptor()
    start(h, attempt, content=json.dumps(workflow), param_values='{"2|text":"actually submitted"}',
          media_meta='[{"type":"video"}]', media=[UploadFile(io.BytesIO(b"original"), filename="original.mov")])
    h.drain()
    result = resolve(h, attempt)
    assert result["state"] == "saved"
    generation = repo.get_generation(result["outputs"][0]["generation_id"])
    assert generation["prompt"] == "actually submitted"
    assert generation["params"]["workflow_name"] == "test workflow"
    evidence = generation["params"]["comfy_input_provenance"][0]
    assert evidence["sha256"] == hashlib.sha256(b"actual-converted-input").hexdigest()
    assert "path" not in evidence and "server_location" not in evidence
    assert "synthetic-private" not in json.dumps(runs.get(attempt["attempt_id"])["context"])


from test_comfy_run_journal import h  # noqa: E402,F401 - existing isolated fake-provider fixture
