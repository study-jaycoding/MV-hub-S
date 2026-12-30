"""KT 원격 결과는 이 PC의 가짜 서버에서만 읽는다."""
import hashlib
import json
import threading
from urllib.parse import quote
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace

import pytest

from app import active_account, config, db, repo
from app.services import kt_submit, kt_window
from test_kt_fill import api, _png  # noqa: F401

ATTEMPT = "a" * 64 + "-1"
ROOT = "/api/app-windows/"
PRIVATE = "/secret/only on KT.png"


@pytest.fixture
def result(monkeypatch, tmp_path, api):
    from app.services import thumbs
    from app.repo import manage_schema
    monkeypatch.setattr(thumbs, "THUMB_DIR", tmp_path / "thumbs")
    monkeypatch.setattr(db, "get_db_path", lambda: tmp_path / "test.db")
    monkeypatch.setattr(manage_schema, "get_db_path", db.get_db_path)
    monkeypatch.setattr(config, "MEDIA_DIR", tmp_path / "media")
    monkeypatch.setattr(kt_submit, "folder", lambda account: tmp_path / account)
    db.init_db()
    repo.ensure_default_worker()
    items = [dict(id=i, generation_params={"generation_job_id": 7}, file_type="image", file_path=PRIVATE) for i in (3, 4)]
    state = SimpleNamespace(body=_png(), status=200, kind="image/png", reads=[], before=lambda: None,
                            job=dict(id=7, status="succeeded", result_version_ids=[3, 4], result_json=items))

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            key = self.path.split("/")[-2]
            state.prepared.append(key)
            raw = state.library[key]
            if raw is None:
                self.send_error(404)
                return
            step = dict(phase="ready", download_id=key, size_bytes=len(raw))
            self.send_response(200)
            self.end_headers()
            self.wfile.write(json.dumps(step).encode() + b"\n")

        def do_GET(self):
            if "/prepared-downloads/" in self.path:
                body, status, kind = state.library[self.path.split("/")[-1]], 200, "application/octet-stream"
            elif self.path == "/api/generation-jobs/7":
                body, status, kind = json.dumps({"job": state.job}).encode(), 200, "application/json"
            else:
                state.reads.append(self.path)
                state.before()
                body, status, kind = state.body, state.status, state.kind
            self.send_response(status)
            self.send_header("Content-Type", kind)
            if status != 200 or self.path == "/api/generation-jobs/7" or not getattr(state, "no_length", False):
                self.send_header("Content-Length", str(len(body)))
            if status == 206:
                self.send_header("Content-Range", "bytes 0-3/12")
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        monkeypatch.setattr(kt_window, "KT_ORIGIN", f"http://127.0.0.1:{server.server_port}")
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": .02})
        thread.start()
        try:
            state.file = kt_submit.folder("local") / (ATTEMPT + ".json")
            state.file.parent.mkdir()
            with db.get_connection() as conn:
                database = conn.execute("SELECT database_id FROM schema_meta").fetchone()[0]
            state.record = dict(state="accepted", job_id=7, context=dict(
                database=database, workspace={"scope": "personal"}, scene_id="scene", card_id="card",
                model="dola-seedream-5-5-261028", prompt="sun", params={"ratio": "1:1"}, shot_id=1, kind="image"))
            state.file.write_text(json.dumps(state.record), "utf-8")
            state.look = lambda: api.get(ROOT + "kt-attempts/" + ATTEMPT).json()
            state.save = lambda key: api.post(path=ROOT + "kt-results/" + key + "/save")
            yield state
        finally:
            server.shutdown()
            thread.join()


def count(table):
    with db.get_connection() as conn:
        return conn.execute("SELECT COUNT(*) FROM " + table).fetchone()[0]


def test_register_resume_preview_and_delete(result, api):
    with ThreadPoolExecutor(2) as pool:
        a, b = list(pool.map(lambda _: result.look(), range(2)))
    assert a == b and PRIVATE not in json.dumps(a)
    first, second = a["gen_ids"]
    assert first != second and count("generation") == 2 and not result.reads
    gen = repo.get_generation(first)
    assert gen["generator"] == "kt" and not gen["job_id"]
    path = gen["assets"][0]["file_path"]
    assert path.startswith(ROOT + "kt-results/") and PRIVATE not in json.dumps(gen)
    assert api.get(path, headers={}).content == result.body
    assert api.get(path + "?w=256", headers={}).headers["content-type"] == "image/jpeg"
    assert not config.MEDIA_DIR.exists() or not list(config.MEDIA_DIR.glob("kt-*"))
    assert api.get(path, client="192.0.2.1").status_code == 403
    assert api.get(path + "?path=other").status_code >= 400
    assert not count("asset_sync_outbox")
    with db.get_connection() as conn:
        conn.execute("DELETE FROM asset WHERE generation_id=?", (first,))
        conn.execute("DELETE FROM generation WHERE id=?", (first,))
    assert result.look()["gen_ids"] == [second]
    assert count("generation") == 1 and api.get(path).status_code >= 400


def test_concurrent_save_and_old_preview(result, api):
    gid = result.look()["gen_ids"][0]
    path = repo.get_generation(gid)["assets"][0]["file_path"]
    with ThreadPoolExecutor(2) as pool:
        replies = list(pool.map(lambda _: result.save(path.split("/")[-1]), range(2)))
    assert all(r.status_code == 200 for r in replies)
    asset = repo.get_generation(gid)["assets"][0]
    assert asset["file_path"].startswith("/media/") and not asset.get("source_url")
    assert api.get(path).content == result.body and len(result.reads) == 1
    assert count("asset_sync_outbox") == 1
    with db.get_connection() as conn:
        assert hashlib.sha256(result.body).hexdigest() in str(tuple(conn.execute("SELECT * FROM asset_blob").fetchone()))
        assert PRIVATE not in " ".join(conn.iterdump())


@pytest.mark.parametrize("case", ["html", "empty", "truncated", "404", "500", "redirect", "partial", "account", "db"])
def test_bad_save_changes_nothing(result, case):
    gid = result.look()["gen_ids"][0]
    path = repo.get_generation(gid)["assets"][0]["file_path"]
    if case == "account":
        result.before = active_account.bump_account_epoch
    elif case == "db":
        result.before = db.flush_pool
    elif case in ("html", "empty", "truncated"):
        result.body = {"html": b"<html>", "empty": b"", "truncated": result.body[:20]}[case]
    else:
        result.status = {"404": 404, "500": 500, "redirect": 302, "partial": 206}[case]
    reply = result.save(path.split("/")[-1])
    assert reply.status_code >= 400 and PRIVATE not in reply.text
    assert repo.get_generation(gid)["assets"][0]["file_path"] == path
    assert not count("asset_sync_outbox")


@pytest.mark.parametrize("bad", [{"file_type": "video"}, {"id": 4}, {"file_path": ""}, {"generation_params": {"generation_job_id": 8}}])
def test_wrong_result_not_registered(result, bad):
    result.job["result_json"][0].update(bad)
    assert result.look()["state"] == "accepted" and not count("generation")


@pytest.mark.parametrize("door", ["bundle", "publish", "final", "queue", "zip", "generation"])
def test_reject_unsaved(result, door):
    import asyncio
    from app.repo import asset_sync
    from app.services import asset_bundle
    from app.usecases.gen_requests import GenRequestCommand, submit_gen_request

    gid = result.look()["gen_ids"][0]
    gen = repo.get_generation(gid)
    with pytest.raises(ValueError, match="KT에만"):
        if door == "bundle":
            repo.export_bundle(gen_ids=[gid])
        if door == "publish":
            repo.publish(gid, "me")
        if door == "final":
            repo.finalize_generation_with_share(gid, "me")
        if door == "queue":
            with db.get_connection() as conn:
                asset_sync.queue_moved_outputs(conn, [gid], "project")
        if door == "zip":
            asset_bundle.build_bundle(gen, None, allow_incomplete=True)
        if door == "generation":
            cmd = GenRequestCommand("create", "local", None, "me", None,
                                    data={"params": {"input_images": [gen["assets"][0]["file_path"]]}})
            asyncio.run(submit_gen_request(cmd))
    assert not result.reads


def test_video_resume_and_range(result, api, monkeypatch, tmp_path):
    result.record["context"]["kind"] = "video"
    result.file.write_text(json.dumps(result.record), "utf-8")
    result.job.update(result_json=dict(result.job["result_json"][0], file_type="video"), result_version_ids=[3])
    item, = api.get(ROOT + "kt-attempts").json()
    assert item["card_id"] == "card" and item["gen_ids"] == result.look()["gen_ids"]
    path = repo.get_generation(item["gen_ids"][0])["assets"][0]["file_path"]
    result.kind, result.status, result.body = "video/mp4", 206, b"abcd"
    reply = api.get(path, headers={"Range": "bytes=0-3"})
    assert reply.status_code == 206 and reply.headers["content-range"] == "bytes 0-3/12"
    result.status = 200
    assert result.save(path.split("/")[-1]).status_code == 502
    assert not count("asset_sync_outbox")
    from app.services import kt_result
    poster = tmp_path / "poster.jpg"
    poster.write_bytes(b"preview")
    whole = b"".join((8 + len(body)).to_bytes(4, "big") + kind + body
                     for kind, body in ((b"ftyp", b"isom"), (b"moov", bytes(40)), (b"mdat", bytes(100))))
    monkeypatch.setattr(kt_result.thumbs, "ensure_video_poster", lambda file, width: poster)
    for broken in (whole[:-1], whole[:12], whole[12:], whole[:60], b"<html>"):  # 잘림 · 머리만 · ftyp 없음 · mdat 없음 · 다른 파일
        result.body = broken
        assert result.save(path.split("/")[-1]).status_code == 502
    assert not count("asset_sync_outbox")
    result.body = whole
    with monkeypatch.context() as small:
        small.setattr(kt_result.media_cache, "THUMB_SOURCE_FILE_MAX_BYTES", len(whole) - 1)
        assert api.get(path + "?w=256").status_code == 413
        assert api.get(path + "?check=1").status_code == 200
    assert api.get(path + "?w=256").content == b"preview"
    assert result.save(path.split("/")[-1]).json()["file_path"].endswith(".mp4")


def test_result_model_name_without_suffix(result):
    """실제 KT(2026-12-23): 작업은 gemini-nano-banana-3:i2i, 결과는 gemini-nano-banana-3 으로 온다."""
    result.record["context"]["model"] = "nano:i2i"
    result.file.write_text(json.dumps(result.record), "utf-8")
    for item in result.job["result_json"]:
        item["model_id"] = "nano"
    result.job["model_id"] = "other"
    waiting = result.look()
    assert waiting["state"] == "accepted" and waiting["unasked"] and not count("generation")  # 끝났지만 못 받은 것을 도는 중으로 보이지 않는다
    result.job["model_id"] = "nano:i2i"
    assert len(result.look()["gen_ids"]) == 2


def test_failed_registration_reuses_original_response(result, monkeypatch):
    from app.repo import generations
    with monkeypatch.context() as patch:
        def fail(*_):
            raise RuntimeError("commit")
        patch.setattr(generations, "register_kt_results", fail)
        with pytest.raises(RuntimeError, match="commit"):
            result.look()
    assert json.loads(result.file.read_text("utf-8"))["files"]
    result.job.clear()
    assert len(result.look()["gen_ids"]) == 2 and not result.reads


def test_owner_and_deleted_during_save(result, api):
    gid = result.look()["gen_ids"][0]
    path = repo.get_generation(gid)["assets"][0]["file_path"]
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET creator_uid='other' WHERE id=?", (gid,))
    assert api.get(path).status_code == 403 and not result.reads
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET creator_uid=NULL WHERE id=?", (gid,))

    def disappear():
        with db.get_connection() as conn:
            conn.execute("UPDATE generation SET deleted_at=datetime('now') WHERE id=?", (gid,))

    result.before = disappear
    assert result.save(path.split("/")[-1]).status_code >= 400
    assert not count("asset_sync_outbox")


def test_kt_is_not_an_hf_job(result):
    gid = result.look()["gen_ids"][0]
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET job_id='synthetic' WHERE id=?", (gid,))
    assert (gid, "synthetic") not in repo.gens_with_job_id()
    repo.set_hf_missing_batch([(gid, True)])
    with db.get_connection() as conn:
        assert not conn.execute("SELECT hf_missing FROM generation WHERE id=?", (gid,)).fetchone()[0]


def test_non_kt_generation_with_kt_in_params_is_refused(result):
    gid = result.look()["gen_ids"][0]
    path = repo.get_generation(gid)["assets"][0]["file_path"]
    assert result.save(path.split("/")[-1]).status_code == 200
    bundle = json.dumps(repo.export_bundle(gen_ids=[gid]))
    assert PRIVATE not in bundle and path not in bundle and kt_window.KT_ORIGIN not in bundle
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET generator=NULL, params=? WHERE id=?",
                     (json.dumps({"medias": [{"url": path}]}), gid))
    with pytest.raises(ValueError, match="KT에만"):
        repo.export_bundle(gen_ids=[gid])


@pytest.mark.parametrize("door", ["publish", "publish_rev", "batch", "folder", "final", "final_rev", "project", "resolve", "zip", "assets"])
@pytest.mark.parametrize("fails", [False, True])
def test_save_before_action(result, monkeypatch, door, fails):
    import asyncio
    import zipfile
    from fastapi import BackgroundTasks, HTTPException, Request
    from app.routers import asset_sync, assets, library, projects, publish, resolve_integration, share

    request = Request({"type": "http", "method": "POST", "path": "/", "scheme": "http",
                       "client": ("127.0.0.1", 1000), "headers": [(b"host", b"127.0.0.1")]})
    request.state.account_epoch = active_account.account_epoch()
    gid = result.look()["gen_ids"][0]
    revision = repo.get_generation(gid)["share_revision"]
    result.status = 404 if fails else 200
    monkeypatch.setattr(share, "_touch_telemetry", lambda *_: None)
    monkeypatch.setattr(publish, "_touch_telemetry", lambda *_: None)
    monkeypatch.setattr(share, "journal_audit_event", lambda *args, **kwargs: None)
    monkeypatch.setattr(publish._proxy, "proxying", lambda: False)
    monkeypatch.setattr(repo, "folder_share_candidates", lambda *_: [gid])
    monkeypatch.setattr(projects, "_require_assign_target", lambda *_: None)
    monkeypatch.setattr(projects, "require_hub_delivery", lambda *_: True)
    if door == "resolve":
        with db.get_connection() as conn:
            conn.execute("UPDATE generation SET project_id='p' WHERE id=?", (gid,))

    def action():
        if door in ("publish", "publish_rev"):
            share.publish(gid, SimpleNamespace(visibility="team"), request, expected_revision=revision if door == "publish_rev" else None)
        elif door == "batch":
            return publish.publish_to_shared(SimpleNamespace(gen_ids=[gid]), request)["published"]
        elif door == "folder":
            return publish._publish_folder_pinned("p", "f", request)["published"]
        elif door in ("final", "final_rev"):
            share.finalize(gid, request, BackgroundTasks(), expected_revision=revision if door == "final_rev" else None)
        elif door == "project":
            projects._prepare_assignment(SimpleNamespace(project_id="p", generation_ids=[gid]), request, "mine")
        elif door == "resolve":
            _, gens = asyncio.run(resolve_integration._authorized_generations([gid], request))
            assert gens[0]["assets"][0]["file_path"].startswith("/media/")
        elif door == "zip":
            monkeypatch.setattr(asset_sync, "capture_local_operation", lambda _: db.capture_share_operation())
            monkeypatch.setattr(asset_sync, "_local_owner", lambda _: "me")
            monkeypatch.setattr(library, "get_generation", lambda gid, _: repo.get_generation(gid))
            reply = asset_sync.generation_bundle(gid, request)
            with zipfile.ZipFile(reply.path) as archive:
                assert PRIVATE.encode() not in archive.read("manifest.json")
            asyncio.run(reply.background())
        else:
            body = assets.NativeGenerationDragIn(generation_ids=[gid], started_at_ms=0, prepare=True)
            files, *_ = asyncio.run(assets._generation_drag_files(body, request, lambda: None))
            assert files
        return 1

    if fails and door not in ("batch", "folder"):
        with pytest.raises(HTTPException, match="KT에 결과 없음"):
            action()
    else:
        assert action() == int(not fails)
    gen = repo.get_generation(gid)
    assert gen["assets"][0]["file_path"].startswith(ROOT if fails else "/media/")
    assert len(result.reads) == 1
    assert bool(gen["shared"]) == (not fails and door in ("publish", "publish_rev", "batch", "folder", "final", "final_rev"))
    assert bool(gen["is_final"]) == (not fails and door in ("final", "final_rev"))


def test_submit_context_stays_in_hub(result, api, monkeypatch):
    from app.services import kt_catalog

    calls = []
    monkeypatch.setenv("CONTENT_HUB_KT_SUBMIT", "1")
    monkeypatch.setattr(kt_catalog, "check", lambda values: None)

    def accept(values, account, recheck, again, *, context):
        calls.append((values, context))
        return {"state": "accepted", "job_id": 8}

    monkeypatch.setattr(kt_submit, "submit", accept)
    link = dict(scene_id="scene", card_id="card", workspace={"scope": "personal"}, shot_name="my shot")
    reply = api.post(path=ROOT + "kt-submit", image=("a.png", _png(), "image/png"), context=json.dumps(link))
    assert reply.status_code == 200 and "my shot" not in reply.text
    (values, context), = calls
    assert values.url not in json.dumps(context) and not hasattr(values, "scene_id")
    assert context["params"]["shot_name"] == "my shot" and context["card_id"] == "card"
    assert context["model"] == values.model and context["kind"] == "video"
    assert context["database"] == result.record["context"]["database"]
    assert "destination" not in context
    assert "references" not in context
    ref = dict(type="image", file_path="/media/original.png", thumbnail="/media/thumb.png")
    for refs in ([ref], [], [dict(ref, type="video")], [ref, ref], "broken"):
        reply = api.post(path=ROOT + "kt-submit", image=("a.png", _png(), "image/png"),
                         context=json.dumps(dict(link, references=refs)))
        assert reply.status_code == 200
        spec, metadata = calls[-1]
        assert kt_submit._fingerprint(spec) == kt_submit._fingerprint(values)
        if refs == [ref]:
            assert metadata["references"] == [dict(ref, role="@Image1", name=None, source_url=None,
                                                  content_sha=hashlib.sha256(_png()).hexdigest(), content_bytes=len(_png()))]
        else:
            assert "references" not in metadata
    link["shot_name"] = kt_window.KT_ORIGIN + "/projects/1"
    reply = api.post(path=ROOT + "kt-submit", image=("a.png", _png(), "image/png"), context=json.dumps(link))
    assert reply.status_code == 200 and calls[-1][1]["params"]["shot_name"] == link["shot_name"]


def test_resume_ignores_broken_metadata_and_does_not_signal_twice(result, api, monkeypatch):
    from app.routers import kt
    changes = []
    monkeypatch.setattr(kt.manager, "notify_mutation_threadsafe", changes.append)
    other = result.file.with_name("b" * 64 + "-1.json")
    other.write_text(json.dumps(dict(result.record, context="bad")), "utf-8")
    first = api.get(ROOT + "kt-attempts").json()
    assert len(first) == 1 and first[0]["state"] == "done"
    assert api.get(ROOT + "kt-attempts").json() == first
    assert len(changes) == 1


def test_automatic_prepare_and_inventory_do_not_save(result):
    import asyncio
    from fastapi import Request
    from app.routers import assets, resolve_integration
    request = Request({"type": "http", "method": "POST", "path": "/", "scheme": "http",
                       "client": ("127.0.0.1", 1000), "headers": [(b"host", b"127.0.0.1")]})
    request.state.account_epoch = active_account.account_epoch()
    gid = result.look()["gen_ids"][0]
    body = assets.NativeGenerationDragIn(generation_ids=[gid], started_at_ms=0, prepare=True, cache_only=True)
    files, *_ = asyncio.run(assets._generation_drag_files(body, request, lambda: None))
    assert not files
    asyncio.run(resolve_integration._authorized_generations([gid], request, visible_only=True))
    assert not result.reads and not count("asset_sync_outbox")


@pytest.mark.parametrize("field", ["file_path", "source_url", "share_url", "thumbnail_path", "source"])
def test_reference_and_frozen_command_refuse_kt_paths(result, field):
    from app.services.comfy_public_params import require_public_command

    gid = result.look()["gen_ids"][0]
    path = repo.get_generation(gid)["assets"][0]["file_path"]
    assert result.save(path.split("/")[-1]).status_code == 200
    unsafe = path if field == "file_path" else kt_window.KT_ORIGIN + "/api/files/by-path?path=private"
    with db.get_connection() as conn:
        conn.execute("INSERT INTO reference(id,type,file_path) VALUES('r','image','/media/input.png')")
        conn.execute(f"UPDATE reference SET {field}=? WHERE id='r'", (unsafe,))
        conn.execute("INSERT INTO gen_reference(generation_id,reference_id,role) VALUES(?,'r','@Image1')", (gid,))
    with pytest.raises(ValueError, match="KT에만"):
        repo.export_bundle(gen_ids=[gid])
    with pytest.raises(ValueError, match="KT에만"):
        require_public_command({"command_kind": "publish_bundle", "parameters": {"item": {"references": [{field: unsafe}]}}})


def test_email_case_is_the_same_account(monkeypatch, tmp_path):
    from app.services import clean_feed_window
    monkeypatch.setattr(clean_feed_window, "profile_dir", lambda _: tmp_path / "a" / "b")
    assert kt_submit.folder("Me@Example.com ") == kt_submit.folder("me@example.com") != kt_submit.folder("you@example.com")


def test_partial_edit_words_may_mention_kt():
    """부분 편집의 글(프롬프트·영역 글·그림 위 글자)에 KT 주소를 적어도 막지 않는다. 미디어는 params 로 따로 검사한다."""
    import asyncio
    from app.repo._common import UnsavedKtResult
    from app.usecases.gen_requests import GenRequestCommand, submit_gen_request
    words = json.dumps({"prompt": kt_window.KT_ORIGIN + "/projects/1 샷처럼", "items": [{"kind": "text", "text": kt_window.KT_ORIGIN}]})
    try:  # 모델이 없어 뒤에서 멈춘다 — 여기서 보는 것은 KT 검사가 막지 않는지다
        asyncio.run(submit_gen_request(GenRequestCommand("create", "local", None, "me", None, data={"params": {}}, edit_state_json=words)))
    except UnsavedKtResult:
        pytest.fail("사람이 쓴 글을 막음")
    except Exception:
        pass


def test_review_text_is_not_media(result):
    from app.repo._common import require_saved_media
    url = kt_window.KT_ORIGIN + "/projects/1"
    path = ROOT + "kt-results/" + "c" * 64
    require_saved_media(dict(prompt=url, display_prompt=path, comments=[{"text": url}], tags=[path],
                             params={"shot_name": url, "caption": path, "medias": [{"url": "/media/a b.png"}]}))
    for value in (url, path, "see " + path, kt_window.KT_ORIGIN + "/api/files/by-path?path=" + PRIVATE, path + "?w=256", "HTTP://127.0.0.1:8010" + path, "/api/media-thumb?src=" + path, url.upper(),
                  "/api/media-thumb?src=" + url, quote(path, safe=""), "/x?src=" + quote(quote(url, safe=""), safe="")):
        with pytest.raises(ValueError, match="KT에만"):
            require_saved_media({"params": {"input_images": [value]}})
        with pytest.raises(ValueError, match="KT에만"):
            require_saved_media({"references": [{"thumbnail": value}]})
    gid = result.look()["gen_ids"][0]
    asset = repo.get_generation(gid)["assets"][0]
    assert result.save(asset["file_path"].split("/")[-1]).status_code == 200
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET prompt=?, display_prompt=? WHERE id=?", (url, url, gid))
    assert url in json.dumps(repo.export_bundle(gen_ids=[gid]))


@pytest.mark.parametrize("door", ["batch", "folder", "assets", "commit"])
def test_review_mixed_batch(result, monkeypatch, door):
    import asyncio
    from fastapi import Request
    from app.routers import assets, publish

    request = Request({"type": "http", "method": "POST", "path": "/", "scheme": "http",
                       "client": ("127.0.0.1", 1000), "headers": [(b"host", b"127.0.0.1")]})
    request.state.account_epoch = active_account.account_epoch()
    bad, good = result.look()["gen_ids"]
    good_path = repo.get_generation(good)["assets"][0]["file_path"]
    assert result.save(good_path.split("/")[-1]).status_code == 200
    result.status = 404
    reason = "KT에 결과 없음"
    if door == "commit":
        import sqlite3
        from app.repo import asset_sync

        result.status = 200

        def fail_register(*args, **kwargs):
            raise sqlite3.OperationalError("write failed")

        monkeypatch.setattr(asset_sync, "register_local", fail_register)
        reason = "DB"
    if door == "assets":
        body = assets.NativeGenerationDragIn(generation_ids=[bad, good], started_at_ms=0, prepare=True)
        files, _, states, _ = asyncio.run(assets._generation_drag_files(body, request, lambda: None))
        assert len(files) == 1 and sum(not state["files"] for state in states) == 1
        return
    sent = []

    def send(ids):
        assert ids
        sent.extend(ids)
        return publish.PublishBundleResult({"published": len(ids)}, {}, len(ids))

    monkeypatch.setattr(publish._proxy, "proxying", lambda: True)
    monkeypatch.setattr(publish, "publish_bundle_to_server", send)
    monkeypatch.setattr(publish.selection_monitor, "share_changed", lambda: None)
    monkeypatch.setattr(repo, "folder_share_candidates", lambda *_: [bad, good])
    monkeypatch.setattr(publish, "_FOLDER_SHARE_CHUNK", 1)
    if door == "folder":
        reply = publish._publish_folder_pinned("p", "f", request)
        assert reply["accepted"] == 1 and not reply["unprocessed"]
    else:
        reply = publish.publish_to_shared(SimpleNamespace(gen_ids=[bad, good]), request)
    assert sent == [good] and reply["blocked"] == 1 and reason in reply["message"]


def test_review_late_uid(result, api, monkeypatch):
    ids = result.look()["gen_ids"]
    path, other = (repo.get_generation(gid)["assets"][0]["file_path"] for gid in ids)
    assert result.save(other.split("/")[-1]).status_code == 200
    repo.publish(ids[1], "me")  # 번호를 알기 전에 공유한 것은 누구 것인지 모른다
    monkeypatch.setattr(repo, "get_my_uid", lambda: "known")
    assert result.look()["gen_ids"] == ids[:1]
    assert api.get(path).status_code == 200
    assert result.save(path.split("/")[-1]).status_code == 200
    assert api.get(other).status_code == 403 and result.look()["gen_ids"] == ids[:1]


@pytest.mark.parametrize("order", ["learn_then_save", "save_then_learn", "inferred"])
def test_late_uid_file_reaches_the_project(result, monkeypatch, order):
    """내 번호를 알기 전에 등록한 결과도 프로젝트에 담으면 파일 전송 줄이 생긴다."""
    from app.repo import asset_sync, identity
    gid = result.look()["gen_ids"][0]
    key = repo.get_generation(gid)["assets"][0]["file_path"].split("/")[-1]
    if order == "save_then_learn":
        assert result.save(key).status_code == 200
    if order == "inferred":  # 설정으로 배우지 않고 다른 결과에서 알아낸 번호
        monkeypatch.setattr(repo, "get_my_uid", lambda: "known")
    else:
        identity.learn_my_creator_uid("known")
    if order != "save_then_learn":
        assert result.save(key).status_code == 200
    assert repo.get_generation(gid)["creator_uid"] == "known"
    with db.get_connection() as conn:
        asset_sync.queue_moved_outputs(conn, [gid], "project")
        rows = conn.execute("SELECT owner_uid,state FROM asset_sync_outbox WHERE project_id='project'").fetchall()
    assert [tuple(row) for row in rows] == [("known", "queued")]


def test_review_thumbnail_cache_and_probe(result, api):
    path = repo.get_generation(result.look()["gen_ids"][0])["assets"][0]["file_path"]
    with ThreadPoolExecutor(2) as pool:
        replies = list(pool.map(lambda _: api.get(path + "?w=256"), range(2)))
    assert all(reply.status_code == 200 for reply in replies) and len(result.reads) == 1
    result.status = 404
    assert api.get(path + "?w=256").status_code == 200
    assert api.get(path + "?check=1").status_code == 404
    assert not count("asset_sync_outbox")


def test_review_busy_epoch(result, api, monkeypatch):
    from app.services import release_update
    monkeypatch.setattr(release_update, "update_in_progress", lambda: True)
    response = api.get(ROOT + "kt-attempts/" + ATTEMPT)
    assert response.status_code == 503 and "업데이트" in response.text


def test_review_commit_cleanup(result, monkeypatch):
    from contextlib import contextmanager
    import sqlite3
    import os

    gid = result.look()["gen_ids"][0]
    path = repo.get_generation(gid)["assets"][0]["file_path"]
    old = config.MEDIA_DIR.parent / "kt-result-old12345"
    old.mkdir()
    (old / "result.mp4").write_bytes(b"stale")
    os.utime(old, (1, 1))
    get = db.get_connection

    @contextmanager
    def fail_commit(*args, **kwargs):
        with get(*args, **kwargs) as conn:
            yield conn
            if conn.in_transaction and list(config.MEDIA_DIR.glob("kt-*")):
                raise sqlite3.OperationalError("commit")
    monkeypatch.setattr(db, "get_connection", fail_commit)
    assert result.save(path.split("/")[-1]).status_code >= 400
    assert not list(config.MEDIA_DIR.glob("kt-*")) and not old.exists()
    assert not count("asset_sync_outbox")


def test_review_resume_read_only_and_offline(result, api, monkeypatch):
    from app.services import kt_catalog, kt_result
    ids = result.look()["gen_ids"]
    calls = []

    def offline(path):
        calls.append(path)
        raise kt_catalog.Offline("offline")
    for i in range(3):
        result.file.with_name("c" * 64 + f"-{i+1}.json").write_text(json.dumps(dict(result.record, job_id=10+i)), "utf-8")
    monkeypatch.setattr(kt_catalog, "get", offline)
    monkeypatch.setattr(kt_result, "register", lambda *_: pytest.fail("already registered"))
    rows = api.get(ROOT + "kt-attempts").json()
    assert len(calls) == 1 and any(row.get("gen_ids") == ids for row in rows)


def test_slow_kt_does_not_hold_the_deferred_list(result, api, monkeypatch):
    """접수가 여럿이고 KT 가 느려도 새 화면이 끊기 전에 완료된 결과와 남은 접수를 준다."""
    from app.routers import kt
    from app.services import kt_catalog
    ids = result.look()["gen_ids"]
    clock, calls = [0.0], []

    def slow(path):
        calls.append(path)
        clock[0] += 4.2
        return {"job": {"id": int(path.rsplit("/", 1)[1]), "status": "running"}}
    for i in range(6):
        result.file.with_name("c" * 64 + f"-{i+1}.json").write_text(json.dumps(dict(result.record, job_id=10+i)), "utf-8")
    monkeypatch.setattr(kt_catalog, "get", slow)
    monkeypatch.setattr(kt, "monotonic", lambda: clock[0])
    response = api.get(ROOT + "kt-attempts?defer=1")
    rows = response.json()
    assert len(calls) == 3 and "X-KT-Retry" not in response.headers
    assert [row["gen_ids"] for row in rows if row["state"] == "done"] == [ids]
    assert sum(row["state"] == "accepted" for row in rows) == 6
    assert sum(row.get("unasked", False) for row in rows) == 3  # 화면은 못 물은 것만 첫 답을 복원으로 본다
    calls.clear()
    rows = api.get(ROOT + "kt-attempts").json()
    assert len(rows) == 7 and len(calls) == 6 and not any("unasked" in row for row in rows)  # 옛 화면은 전처럼 모두 묻는다

    one = ROOT + "kt-attempts/" + "c" * 64 + "-1"
    assert "unasked" not in api.get(one).json()

    def offline(path):
        raise kt_catalog.Offline("down")
    monkeypatch.setattr(kt_catalog, "get", offline)
    row = api.get(one).json()
    assert row["state"] == "accepted" and row["unasked"]  # 못 물은 답을 도는 중으로 보이지 않는다


def test_review_resume_isolates_one_record(result, api, monkeypatch):
    from app.services import kt_result

    ids = result.look()["gen_ids"]
    good = json.loads(result.file.read_text("utf-8"))
    bad = result.file.with_name("b" * 64 + "-1.json")
    bad.write_text(json.dumps(dict(good, job_id=42)), "utf-8")

    def fail(*args):
        raise RuntimeError("one record")

    monkeypatch.setattr(kt_result, "register", fail)
    response = api.get(ROOT + "kt-attempts")
    assert response.headers["X-KT-Retry"] == "1"
    assert [row["gen_ids"] for row in response.json()] == [ids]
    bad.write_text(json.dumps(dict(result.record, job_id=42, files=[None])), "utf-8")
    assert ids in [row.get("gen_ids") for row in api.get(ROOT + "kt-attempts").json()]


def _with_set(result, pid=None):
    result.record["context"]["destination"] = dict(project_id=pid, folder_path="cut/01" if pid else None,
                                                    tags=[" Red ", "red", "sun"])
    result.file.write_text(json.dumps(result.record), "utf-8")


def _states(item):
    return set(item.get("assignments", {}).values())


def test_kt_set_submit_checks_before_kt_and_keeps_destination_in_context(result, api, monkeypatch):
    from fastapi import HTTPException
    from app.routers import kt
    from app.services import kt_catalog

    monkeypatch.setenv("CONTENT_HUB_KT_SUBMIT", "1")
    seen = []
    monkeypatch.setattr(kt_catalog, "check", lambda _: seen.append("catalog"))
    monkeypatch.setattr(kt_submit, "submit", lambda *a, context: seen.append(context) or {"state": "accepted"})
    pid = repo.create_project("One")["id"]
    other = repo.create_project("Two", workspace={"scope": "team", "id": "other"})["id"]

    def submit(**destination):
        link = dict(scene_id="scene", card_id="card", workspace={"scope": "personal"}, shot_name="test",
                    destination=dict({"project_id": pid, "folder_path": "cut/01", "tags": [" Red ", "red"]}, **destination))
        return api.post(path=ROOT + "kt-submit", image=("a.png", _png(), "image/png"), context=json.dumps(link))

    for bad in (dict(project_id="gone"), dict(project_id=other), dict(folder_path="../secret"),
                dict(project_id=None), dict(tags=["bad\nvalue"]), dict(asset=True)):
        assert 400 <= submit(**bad).status_code < 500
    with monkeypatch.context() as patch:
        patch.setattr(kt._proxy, "proxying", lambda: True)
        def deny(*a, **kw):
            raise HTTPException(403)
        patch.setattr(kt._proxy, "proxy_json", deny)
        assert submit().status_code == 403
    assert seen == []
    assert submit().status_code == 200
    assert seen[1]["destination"] == dict(project_id=pid, folder_path="cut/01", tags=["Red"])
    assert "destination" not in seen[1]["params"]

    def revoked_before_press(values, account, check, again, *, context):
        monkeypatch.setattr(repo, "get_project", lambda *_: None)
        check()
        pytest.fail("must not press")

    monkeypatch.setattr(kt_submit, "submit", revoked_before_press)
    assert submit().status_code == 404


def test_kt_set_multiple_concurrent_and_manual_moves(result, api):
    from app.repo import identity
    identity.learn_my_creator_uid("known")
    pid = repo.create_project("One")["id"]
    _with_set(result, pid)
    with ThreadPoolExecutor(2) as pool:
        a, b = list(pool.map(lambda _: result.look(), range(2)))
    first, second = a["gen_ids"]
    assert a["gen_ids"] == b["gen_ids"] and all(not _states(item) - {"pending"} for item in (a, b))
    a = result.look()  # 받는 중의 조회는 대기를 바로 돌려준다.
    assert a["gen_ids"] == [first, second] and not _states(a)
    assert count("gen_tag") == 4 and len(result.reads) == 2 and count("asset_sync_outbox") == 2
    for gid in (first, second):
        gen = repo.get_generation(gid)
        assert gen["project_id"] == pid and gen["folder_path"] == "cut/01"
        assert gen["assets"][0]["file_path"].startswith("/media/")
    repo.assign_to_project([first], None)
    repo.assign_to_project([second], pid, folder_path="mine")
    assert result.look() == a
    assert api.get(ROOT + "kt-attempts").json()[0]["gen_ids"] == [first, second]
    assert repo.get_generation(first)["project_id"] is None
    assert repo.get_generation(second)["folder_path"] == "mine"
    assert len(result.reads) == 2 and count("gen_tag") == 4


def test_record_denied_for_a_moment_is_not_unknown(result, monkeypatch):
    """Windows 는 다른 조회가 기록을 바꾸는 순간의 읽기를 거절한다 — '접수 모름'이 되면 화면이 더 묻지 않는다."""
    real, denied = type(result.file).read_text, []

    def busy_twice(path, *args, **kwargs):
        if path == result.file and len(denied) < 2:
            denied.append(path)
            raise PermissionError(13, "Permission denied")
        return real(path, *args, **kwargs)

    monkeypatch.setattr(type(result.file), "read_text", busy_twice)
    assert result.look()["state"] == "done" and len(denied) == 2


@pytest.mark.skipif(kt_submit.os.name != "nt", reason="Windows 만 열려 있는 파일의 교체를 거절한다")
def test_look_waits_while_another_reader_holds_the_record(result, monkeypatch):
    real, denied = kt_submit.atomic_write_text, []

    def write(*args):
        try:
            real(*args)
        except PermissionError:  # Windows 가 정말 거절한 것을 본 뒤에 놓는다
            denied.append(args)
            reader.close()
            raise

    monkeypatch.setattr(kt_submit, "atomic_write_text", write)
    with result.file.open() as reader:
        assert result.look()["state"] == "done" and len(denied) == 1
    assert json.loads(result.file.read_text("utf-8"))["state"] == "done"


def test_denied_write_does_not_cover_what_another_look_settled(result, monkeypatch):
    real, writes = kt_submit.atomic_write_text, []

    def write(path, text):
        writes.append(text)
        if len(writes) == 1:  # 거절된 사이 다른 조회가 먼저 끝냈다
            real(path, json.dumps({**json.loads(text), "state": "failed"}))
            raise PermissionError(13, "Permission denied")
        real(path, text)

    monkeypatch.setattr(kt_submit, "atomic_write_text", write)
    assert result.look()["state"] == "failed" and len(writes) == 1
    assert json.loads(result.file.read_text("utf-8"))["state"] == "failed" and not count("generation")


def test_record_that_stays_denied_is_an_error_not_unknown(result, api, monkeypatch):
    real, before = type(result.file).read_text, result.file.read_bytes()

    def closed(path, *args, **kwargs):
        if path == result.file:
            raise PermissionError(13, "Permission denied")
        return real(path, *args, **kwargs)

    monkeypatch.setattr(type(result.file), "read_text", closed)
    with pytest.raises(PermissionError):  # 밖에는 500 — 화면은 다음 차례에 다시 묻는다
        result.look()
    listed = api.get(ROOT + "kt-attempts")
    assert listed.json() == [] and listed.headers["X-KT-Retry"] == "1"
    assert result.file.read_bytes() == before and not count("generation")


def test_kt_set_tags_only_stays_remote(result):
    _with_set(result)
    ids = result.look()["gen_ids"]
    assert result.look()["gen_ids"] == ids and count("gen_tag") == 4 and not result.reads
    assert all(repo.get_generation(gid)["project_id"] is None for gid in ids)


def test_kt_set_retry_on_resume_skips_deleted(result, api, clock):
    pid = repo.create_project("One")["id"]
    _with_set(result, pid)
    result.status = 503
    reply = result.look()
    first, second = reply["gen_ids"]
    assert "pending" in _states(reply)
    assert repo.get_generation(first)["assets"][0]["file_path"].startswith(ROOT)
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET deleted_at=CURRENT_TIMESTAMP WHERE id=?", (second,))
    result.status = 200
    clock.value += 30
    resumed, = api.get(ROOT + "kt-attempts").json()
    assert "pending" not in _states(resumed) and resumed["gen_ids"] == [first]
    assert repo.get_generation(first)["project_id"] == pid and len(result.reads) == 3


def test_kt_set_missing_project_is_terminal(result, api, monkeypatch):
    _with_set(result, "gone")
    reply = result.look()
    assert _states(reply) == {"missing"}
    assert len(reply["gen_ids"]) == 2 and not result.reads
    monkeypatch.setattr(repo, "get_project", lambda *_: pytest.fail("terminal state was retried"))
    assert _states(api.get(ROOT + "kt-attempts").json()[0]) == {"missing"}
    assert result.look() == reply and not result.reads


def test_kt_set_one_failure_does_not_repeat_success(result, api, monkeypatch, clock):
    from fastapi import HTTPException
    from app.routers import projects

    pid = repo.create_project("One")["id"]
    _with_set(result, pid)
    prepare = projects._prepare_assignment
    calls = []

    def first_offline(body, request, tab):
        calls.extend(body.generation_ids)
        if len(calls) == 1:
            raise HTTPException(502)
        return prepare(body, request, tab)

    monkeypatch.setattr(projects, "_prepare_assignment", first_offline)
    reply = result.look()
    first, second = reply["gen_ids"]
    assert "pending" in _states(reply) and calls == [first, second]
    assert repo.get_generation(first)["project_id"] is None
    assert repo.get_generation(second)["project_id"] == pid
    repo.assign_to_project([second], None)
    clock.value += 30
    resumed, = api.get(ROOT + "kt-attempts").json()
    assert "pending" not in _states(resumed) and calls == [first, second, first]
    assert repo.get_generation(first)["project_id"] == pid
    assert repo.get_generation(second)["project_id"] is None


def test_kt_set_revoked_role_after_registration_stays_remote(result, monkeypatch):
    from fastapi import HTTPException
    from app.routers import projects

    _with_set(result, repo.create_project("One")["id"])
    with monkeypatch.context() as patch:
        def denied(*args):
            raise HTTPException(403)
        patch.setattr(projects, "_require_assign_target", denied)
        reply = result.look()
    assert _states(reply) == {"denied"} and not result.reads
    assert result.look() == reply and not result.reads
    assert all(repo.get_generation(gid)["project_id"] is None for gid in reply["gen_ids"])


def test_kt_set_move_rollback_and_user_choice(result, monkeypatch, clock):
    import sqlite3
    from app.repo import projects

    pid = repo.create_project("One")["id"]
    _with_set(result, pid)
    with monkeypatch.context() as patch:
        def offline(*args):
            raise sqlite3.OperationalError("busy")
        patch.setattr(projects, "queue_moved_outputs", offline)
        reply = result.look()
    first, second = reply["gen_ids"]
    assert "pending" in _states(reply) and repo.get_generation(first)["project_id"] is None
    repo.assign_to_project([first], pid, folder_path="mine")
    repo.assign_to_project([first], None)
    clock.value += 30
    assert "pending" not in _states(result.look())
    assert repo.get_generation(first)["project_id"] is None
    assert repo.get_generation(second)["project_id"] == pid
    assert len(result.reads) == 2 and count("gen_tag") == 4


@pytest.fixture
def receipt(result, api, tmp_path, monkeypatch):
    """브라우저만 대역으로 바꾸고 접수 파일 → 재시작 조회 → 파일·폴더 등록까지 잇는다."""
    from app.services import kt_catalog
    from test_kt_image import SPEC

    monkeypatch.setenv("CONTENT_HUB_KT_SUBMIT", "1")
    monkeypatch.setattr(kt_submit, "folder", lambda _: tmp_path / "receipts")
    monkeypatch.setattr(kt_catalog, "check", lambda _: None)
    monkeypatch.setattr(kt_submit, "_jobs", lambda: [])
    monkeypatch.setattr(kt_submit, "_asked", lambda _: {})
    monkeypatch.setattr(kt_submit, "_accepted", lambda *_: 7)
    presses = []
    tab = SimpleNamespace(send=lambda *args, **kw: None, left=lambda: 60, page="",
                          run=lambda code: presses.append(code) or "pressed 1")
    monkeypatch.setattr(kt_window, "fill", lambda *args, then, **kw: then(tab, {}))
    pid = repo.create_project("Original")["id"]

    def submit(path):
        link = dict(scene_id="scene", card_id="card", workspace={"scope": "personal"}, shot_name="shot",
                    destination=dict(project_id=pid, folder_path=path, tags=["orange"]))
        return api.post(spec=SPEC, path=ROOT + "kt-submit", image=("a.png", _png(), "image/png"),
                        context=json.dumps(link)).json()

    return SimpleNamespace(submit=submit, tab=tab, presses=presses, pid=pid, folder=tmp_path / "receipts")


def test_kt_set_receipt_reopens_with_original_folder_and_single_press(receipt, api):
    submit, pid, presses = receipt.submit, receipt.pid, receipt.presses
    first = submit("cut/01")
    assert first["state"] == "accepted" and not first["existing"]
    repeated = submit("cut/02")
    assert repeated["existing"] and repeated["id"] == first["id"]
    assert len(presses) == 1 and pid not in presses[0]
    resumed, = api.get(ROOT + "kt-attempts").json()
    assert resumed["state"] == "done" and len(resumed["gen_ids"]) == 2
    for gid in resumed["gen_ids"]:
        gen = repo.get_generation(gid)
        assert gen["project_id"] == pid and gen["folder_path"] == "cut/01"
        assert gen["assets"][0]["file_path"].startswith("/media/")
    assert count("gen_tag") == 2


@pytest.mark.parametrize("case", ["short", "expired", "db", "before_send", "after_send"])
def test_kt_set_press_boundary(receipt, monkeypatch, case):
    import sqlite3
    from app.routers import kt

    storage = kt.asset_sync.storage_id

    def check(conn):
        if list(receipt.folder.glob("*.json")):  # 두 번째 확인
            if case == "db":
                raise sqlite3.OperationalError("busy")
            if case == "short":
                receipt.tab.left = lambda: 15
            if case == "expired":
                receipt.tab.left = kt_window._Tab(None, 0).left
        return storage(conn)

    monkeypatch.setattr(kt.asset_sync, "storage_id", check)
    if case in ("before_send", "after_send"):
        ws = SimpleNamespace(send=receipt.presses.append, recv=lambda **kw: pytest.fail("deadline expired"))
        tab = kt_window._Tab(ws, 0)
        if case == "after_send":
            tab.left = lambda: kt_window._Tab(None, 0).left() if receipt.presses else 30
        receipt.tab.run = tab.run
    answer = receipt.submit("cut/01")
    if case == "after_send":
        assert answer["state"] == "unknown" and len(receipt.presses) == 1
        assert list(receipt.folder.glob("*.json"))
    else:
        assert answer["state"] == "failed" and not receipt.presses
        if case == "db":
            assert "KT 생성 요청 안 함" in answer["note"]
        assert not list(receipt.folder.glob("*.json"))


@pytest.fixture
def single(result):
    result.job["result_json"].pop()
    result.job["result_version_ids"].pop()
    _with_set(result, repo.create_project("One")["id"])
    return result


@pytest.mark.parametrize("case", ["broken", "mp4", "unsupported", "large", "large_stream"])
def test_kt_set_bad_file_is_terminal(single, monkeypatch, case):
    from app.services import kt_result
    if case in ("large", "large_stream"):
        single.no_length = case == "large_stream"
        monkeypatch.setattr(kt_result.media_cache, "_MAX_BYTES", 1)
    elif case == "mp4":
        single.record["context"]["kind"] = "video"
        single.file.write_text(json.dumps(single.record), "utf-8")
        single.job["result_json"][0]["file_type"] = "video"
        single.kind, single.body = "video/mp4", b"\x00\x00\x00\x0cftypisom"
    elif case == "unsupported":
        single.kind = "text/html"
    else:
        single.body = b"broken"
    item = single.look()
    assert _states(item) == {"file"}
    assert single.look() == item and len(single.reads) == 1
    gen = repo.get_generation(item["gen_ids"][0])
    assert gen["project_id"] is None and gen["assets"][0]["file_path"].startswith(ROOT)


def test_kt_set_late_reader_keeps_final_failure(single, monkeypatch):
    from app.services import kt_result
    single.body = b"broken"
    item = single.look()
    register = kt_result.register

    def stale(*args):  # 확정되기 직전에 등록표를 읽은 조회
        ids, changed, rows = register(*args)
        return ids, changed, [(marker, gid, "pending") for marker, gid, _ in rows]

    monkeypatch.setattr(kt_result, "register", stale)
    assert single.look() == item and _states(item) == {"file"} and len(single.reads) == 1


def test_kt_set_reports_each_result(result, api, monkeypatch):
    from fastapi import HTTPException
    from app.routers import projects
    from app.services import kt_result

    _with_set(result, repo.create_project("One")["id"])
    prepare, calls = projects._prepare_assignment, []

    def first_broken(body, request, tab):
        calls.extend(body.generation_ids)
        if len(calls) == 1:
            raise HTTPException(502, kt_result.INVALID)
        return prepare(body, request, tab)

    monkeypatch.setattr(projects, "_prepare_assignment", first_broken)
    reply = result.look()
    assert reply["assignments"] == {reply["gen_ids"][0]: "file"}
    assert api.get(ROOT + "kt-attempts").json()[0]["assignments"] == reply["assignments"]


@pytest.fixture
def clock(monkeypatch):
    from app.routers import kt
    now = SimpleNamespace(value=0)
    monkeypatch.setattr(kt, "monotonic", lambda: now.value)
    return now


@pytest.mark.parametrize("case", ["offline", "disk"])
def test_kt_set_retry_delay(single, clock, case, monkeypatch):
    from app.services import kt_result
    with monkeypatch.context() as patch:
        if case == "disk":
            def full(*args):
                raise OSError("full")
            patch.setattr(kt_result.media_cache, "_ensure_disk_space", full)
        else:
            single.status = 503
        for n, delay in enumerate([30, 60, 120, 240, 300, 300], 1):
            assert "pending" in _states(single.look())
            clock.value += delay - 1
            assert "pending" in _states(single.look()) and len(single.reads) == n
            clock.value += 1
    single.status = 200
    assert "pending" not in _states(single.look()) and len(single.reads) == 7


def test_kt_set_db_error_keeps_retry_delay(single, clock, monkeypatch):
    import sqlite3
    from app.routers import kt
    single.status = 503
    single.look()
    clock.value += 30
    with monkeypatch.context() as patch:
        def busy(*args):
            raise sqlite3.OperationalError("locked")
        patch.setattr(kt, "kt_assignment_state", busy)
        assert "pending" in _states(single.look())
    single.status = 200
    clock.value += 59
    assert "pending" in _states(single.look()) and len(single.reads) == 1
    clock.value += 1
    assert not _states(single.look()) and len(single.reads) == 2


def test_kt_set_slow_download_does_not_queue_another(single):
    started, release = threading.Event(), threading.Event()
    single.before = lambda: (started.set(), release.wait(10))
    with ThreadPoolExecutor(2) as pool:
        first = pool.submit(single.look)
        try:
            assert started.wait(5)
            assert "pending" in _states(pool.submit(single.look).result(timeout=3))
        finally:
            release.set()
        assert "pending" not in _states(first.result())
    assert len(single.reads) == 1


def test_kt_set_resume_distinguishes_team_and_local_401(single, api, monkeypatch, clock):
    from fastapi import HTTPException
    from app.routers import kt

    def expired(*args, **kwargs):
        raise HTTPException(401)

    with monkeypatch.context() as patch:
        patch.setattr(kt._proxy, "proxy_json", expired)
        patch.setattr(kt._proxy, "proxying", lambda: True)
        response = api.get(ROOT + "kt-attempts")
        assert response.status_code == 200 and "pending" in _states(response.json()[0])
    clock.value += 300
    monkeypatch.setattr(kt.projects, "_prepare_assignment", expired)
    assert api.get(ROOT + "kt-attempts").status_code == 401


def test_kt_set_trashed_during_download_retries_after_restore(single, clock):
    def trash():
        with db.get_connection() as conn:
            conn.execute("UPDATE generation SET deleted_at=CURRENT_TIMESTAMP WHERE generator='kt'")
    single.before = trash
    item = single.look()
    assert not _states(item) - {"pending"} and single.look()["gen_ids"] == []
    single.before = lambda: None
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET deleted_at=NULL WHERE generator='kt'")
    clock.value += 300
    assert "pending" not in _states(single.look())
    assert repo.get_generation(item["gen_ids"][0])["folder_path"] == "cut/01"


def test_resume_defers_assignment_without_hiding_ready_results(result, api):
    ready = result.look()["gen_ids"]
    record = json.loads(result.file.read_text("utf-8"))
    record["job_id"] = 8
    pid = repo.create_project("Another")["id"]
    record["context"].update(card_id="waiting", destination=dict(project_id=pid, folder_path="cut", tags=[]))
    other = "b" * 64 + "-1"
    result.file.with_name(other + ".json").write_text(json.dumps(record), "utf-8")
    for _ in range(2):
        rows = {item["card_id"]: item for item in api.get(ROOT + "kt-attempts?defer=1").json()}
        assert rows["card"]["gen_ids"] == ready
        assert not result.reads
        assert _states(rows["waiting"]) == {"pending"}
    assert count("generation") == 4
    done = api.get(ROOT + "kt-attempts/" + other).json()
    assert done["gen_ids"] == rows["waiting"]["gen_ids"] and not _states(done)
    assert len(result.reads) == 2
    assert api.get(ROOT + "kt-attempts?defer=1").status_code == 200 and len(result.reads) == 2


def test_a_stuck_assignment_neither_blocks_others_nor_piles_up(monkeypatch):
    from app.routers import kt
    started, release = threading.Semaphore(0), threading.Event()

    def assign(*args):
        if args[-1].startswith("stuck"):
            started.release()
            assert release.wait(5)
        return "done", True

    def run(gid):
        return kt._assign_result(None, None, None, None, gid)

    monkeypatch.setattr(kt, "_try_assignment", assign)
    with ThreadPoolExecutor(3) as pool:
        stuck = [pool.submit(run, "stuck1")]
        try:
            assert started.acquire(timeout=3)
            assert run("stuck1") == ("pending", False)  # 같은 결과는 두 번 담지 않는다
            assert run("next") == ("done", True)
            stuck += [pool.submit(run, gid) for gid in ("stuck2", "stuck3")]
            assert started.acquire(timeout=3) and started.acquire(timeout=3)
            assert run("later") == ("pending", False)  # 세 건이 멈췄으면 내려받기를 더 쌓지 않는다
        finally:
            release.set()
        assert [job.result() for job in stuck] == [("done", True)] * 3
    assert run("later") == ("done", True)


def _source_path(gid):
    return ROOT + "kt-generations/" + gid + "/references"


def _inputs(result, paths):
    for item in result.job["result_json"]:
        item["generation_params"].update(reference_image_paths=paths, reference_roles=["reference_image"] * len(paths),
                                         reference_images_count=len(paths))


@pytest.mark.parametrize("refs", [[], None, ["@Start", "@End"]])
def test_kt_sources_register_each_version(result, api, monkeypatch, refs):
    from app.services import kt_catalog
    if refs is not None:
        result.record["context"]["references"] = [
            dict(type="image", file_path=f"/media/{i}.png", thumbnail=f"/media/thumb{i}.png", role=role,
                 content_sha="a"*64, content_bytes=5) for i, role in enumerate(refs)]
        result.file.write_text(json.dumps(result.record), "utf-8")
    ids = result.look()["gen_ids"]
    assert len(ids) == 2
    if refs is not None:
        monkeypatch.setattr(kt_catalog, "get", lambda url: pytest.fail("already known"))
    for gid in ids:
        rows = repo.get_generation(gid)["references"]
        assert [row["role"] for row in rows] == (refs or [])
        for i, row in enumerate(rows):
            assert row["file_path"] == f"/media/{i}.png" and row["thumbnail_path"] == f"/media/thumb{i}.png"
            assert row["asset_content_id"] == "sha256:" + "a"*64
        assert api.post(path=_source_path(gid)).json()["state"] == ("unknown" if refs is None else "ok" if refs else "none")


def test_kt_sources_failed_link_isolated(result, monkeypatch):
    from app.repo import generations
    result.record["context"]["references"] = [dict(type="image", file_path="/media/foo.png", role="@Image1",
                                                   content_sha="f"*64, content_bytes=6)]
    result.file.write_text(json.dumps(result.record), "utf-8")
    def fail(*args):
        raise ValueError("broken metadata")
    monkeypatch.setattr(generations, "link_kt_references", fail)
    result.job.update(started_at="2026-12-30T01:02:03", finished_at="2026-12-30T01:02:09")
    ids = result.look()["gen_ids"]
    assert len(ids) == 2 and not count("gen_reference")
    assert all(repo.get_generation_metrics(gid)["elapsed_seconds"] == 6 for gid in ids)


def test_kt_sources_concurrent_cache(result, api, monkeypatch):
    from app.services import kt_catalog
    gid = result.look()["gen_ids"][0]
    _inputs(result, ["/first.png", "/next.png"])
    def read():
        return api.post(path=_source_path(gid)).json()
    with ThreadPoolExecutor(2) as pool:
        first, second = pool.map(lambda _: read(), range(2))
    assert first == second and first["state"] == "ok"
    assert [r["role"] for r in first["references"]] == ["@Image1", "@Image2"]
    assert len(result.reads) == 2 and len(list(config.MEDIA_DIR.glob("kt-ref-*"))) == 1
    assert count("gen_reference") == 2
    monkeypatch.setattr(kt_catalog, "get", lambda url: pytest.fail("already known"))
    assert read() == first


@pytest.mark.parametrize("status", [404, 503, 200])
def test_kt_sources_partial(result, api, monkeypatch, status):
    from app.services import kt_catalog
    gid = result.look()["gen_ids"][0]
    _inputs(result, ["/first.png", "/second.png"])
    def fail_second():
        if len(result.reads) == 2:
            result.status = status
            result.body = b"broken"
    result.before = fail_second
    path = _source_path(gid)
    reply = api.post(path=path).json()
    if status == 404:
        assert reply["missing_roles"] == ["@Image2"] and len(reply["references"]) == 1
        assert api.post(path=path.replace("/references", "/info")).json()["missing_roles"] == ["@Image2"]
        monkeypatch.setattr(kt_catalog, "get", lambda url: pytest.fail("already known"))
        assert api.post(path=path).json() == reply
    else:
        assert reply["state"] == "unknown" and not count("gen_reference")
        assert not list(config.MEDIA_DIR.iterdir())
        result.status, result.body = 200, _png()
        assert len(api.post(path=path).json()["references"]) == 2


def test_kt_sources_library_and_video(result, api):
    from test_kt_models import _clip
    context = result.record["context"]
    context.update(kind="video", model="dreamina-seedance-2-5-260628")
    context["params"]["image_role"] = "reference_image"
    result.file.write_text(json.dumps(result.record), "utf-8")
    result.job.update(result_json=dict(result.job["result_json"][0], file_type="video"), result_version_ids=[3])
    gid = result.look()["gen_ids"][0]
    result.library = {"one": _png(), "two": _clip()}
    result.prepared = []
    snapshots = [dict(asset_id=key, project_name="test", group_id="",  # 실제 KT 의 이미지 기록은 비어 있다
                      asset_type=kind.title(),
                      name=key, role="reference_" + kind, content_index=i)
                 for i, (kind, key) in enumerate([("image", "one"), ("video", "two")])]
    params = result.job["result_json"]["generation_params"]
    params.update(extra_params=dict(seedance_asset_snapshots=snapshots), reference_video_paths=["/two.mp4"])
    path = _source_path(gid)
    reply = api.post(path=path).json()
    assert reply["state"] == "ok" and not result.reads and result.prepared == ["one", "two"]
    assert [(r["type"], r["role"]) for r in reply["references"]] == [("image", "@Image1"), ("video", "@Video1")]
    assert all(r["file_path"].startswith("/media/") for r in reply["references"])
    assert "project_name" not in json.dumps(reply)


def test_kt_sources_reuse_local_after_read_and_survive_full_disk(result, api, monkeypatch):
    import os
    from app.services import asset_io, kt_result, media_cache
    first, second = result.look()["gen_ids"]
    _inputs(result, ["/one.png"])

    def full(*args, **kwargs):
        raise media_cache.MediaCacheCapacityError("full")
    with monkeypatch.context() as patch:
        patch.setattr(kt_result, "_download", full)
        assert api.post(path=_source_path(first)).json()["state"] == "unknown"
    assert api.post(path=_source_path(first)).json()["state"] == "ok"
    real = asset_io.sha256_file

    def read(path):  # 읽으면 접근 시각이 바뀌는 디스크
        digest = real(path)
        os.utime(path, ns=(1, path.stat().st_mtime_ns))
        return digest
    monkeypatch.setattr(asset_io, "sha256_file", read)
    assert api.post(path=_source_path(second)).json()["state"] == "ok"
    assert len(list(config.MEDIA_DIR.glob("kt-ref-*"))) == 1


def test_kt_sources_preserve_assignment(single, api):
    gid = single.look()["gen_ids"][0]
    _inputs(single, ["/ref.png"])

    def state():
        with db.get_connection() as conn:
            return json.loads(conn.execute("SELECT value FROM app_setting WHERE key GLOB 'kt_result:*'").fetchone()[0])
    before = state()
    assert before.get("assignment")
    assert api.post(path=_source_path(gid)).json()["state"] == "ok"
    assert state() == dict(before, missing_roles=[])


def test_kt_sources_reject_frames_and_unknown_models(result, api):
    result.record["context"].update(kind="video", model="kling-v4")
    result.record["context"]["params"]["image_role"] = "first_frame"
    result.file.write_text(json.dumps(result.record), "utf-8")
    result.job.update(result_json=dict(result.job["result_json"][0], file_type="video"), result_version_ids=[3])
    gid = result.look()["gen_ids"][0]
    result.job["result_json"]["generation_params"].update(reference_image_paths=["/first.png"],
                                                         reference_images_count=1, reference_roles=["reference_image"])
    assert api.post(path=_source_path(gid)).json()["state"] == "unknown"
    assert not result.reads and not count("gen_reference")


def test_kt_sources_empty_and_invalid(result, api, monkeypatch):
    from app.services import kt_catalog
    gid = result.look()["gen_ids"][0]
    _inputs(result, [])
    path = _source_path(gid)
    params = result.job["result_json"][0]["generation_params"]
    params["reference_images_count"] = 1
    assert api.post(path=path).json()["state"] == "unknown"
    params["reference_images_count"] = 0
    assert api.post(path=path).json()["state"] == "none"
    monkeypatch.setattr(kt_catalog, "get", lambda url: pytest.fail("already known"))
    assert api.post(path=path).json()["state"] == "none"


def test_result_elapsed_on_completion(result):
    result.job.update(started_at="2026-12-30T01:02:03.250Z", finished_at="2026-12-30T10:02:06+09:00")
    ids = result.look()["gen_ids"]
    assert json.loads(result.file.read_text("utf-8"))["elapsed_seconds"] == 2.75
    assert [repo.get_generation_metrics(gid)["elapsed_seconds"] for gid in ids] == [2.75, 2.75]


def test_result_info_receipt_recovers_missing_metrics(result, api, monkeypatch):
    from app.services import kt_catalog, kt_result
    import sqlite3

    def busy(*args):
        raise sqlite3.OperationalError("busy")

    result.job.update(started_at="2026-12-30T01:02:03", finished_at="2026-12-30T01:02:09")
    with monkeypatch.context() as patch:
        patch.setattr(kt_result, "_store_elapsed", busy)
        gid = result.look()["gen_ids"][0]
    assert not repo.get_generation_metrics(gid)
    monkeypatch.setattr(kt_catalog, "get", lambda url: pytest.fail("already known"))
    assert api.post(path=ROOT + "kt-generations/" + gid + "/info").json() == {"elapsed_seconds": 6}
    assert repo.get_generation_metrics(gid)["elapsed_seconds"] == 6


def test_result_info_old_saved_and_cached(result, api, monkeypatch):
    from app.services import kt_catalog
    gid = result.look()["gen_ids"][0]
    path = ROOT + "kt-generations/" + gid + "/info"
    assert result.save(repo.get_generation(gid)["assets"][0]["file_path"].split("/")[-1]).status_code == 200
    before = result.file.read_bytes()

    def offline(url):
        raise kt_catalog.Offline("offline")

    monkeypatch.setattr(kt_catalog, "get", offline)
    assert api.post(path=path).json() == {"elapsed_seconds": None}
    assert not repo.get_generation_metrics(gid)
    result.job.update(started_at="2026-12-30T01:02:03", finished_at="2026-12-30T01:02:09")
    calls = []
    monkeypatch.setattr(kt_catalog, "get", lambda url: calls.append(url) or result.job)
    for _ in range(2):
        assert api.post(path=path).json() == {"elapsed_seconds": 6}
    assert calls == ["/api/generation-jobs/7"] and result.file.read_bytes() == before
    assert repo.get_generation_metrics(gid)["elapsed_seconds"] == 6


@pytest.mark.parametrize("part", ["info", "references"])
def test_result_info_denied(result, api, monkeypatch, part):
    from app.services import kt_catalog
    gid = result.look()["gen_ids"][0]
    path = ROOT + "kt-generations/" + gid + "/" + part
    monkeypatch.setattr(kt_catalog, "get", lambda url: pytest.fail("unexpected request"))
    assert api.post(path=path, client="192.0.2.1").status_code == 403
    assert api.post(path=path, headers={}).status_code == 409
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET creator_uid='someone' WHERE id=?", (gid,))
    assert api.post(path=path).status_code == 403
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET origin='shared',creator_uid=NULL WHERE id=?", (gid,))
    assert api.post(path=path).status_code == 403


@pytest.mark.parametrize("end", [None, "bad", "2026-01-01T00:00:00", 123])
def test_result_bad_clock(result, end):
    result.job.update(started_at="2026-12-30T01:02:03", finished_at=end)
    gid = result.look()["gen_ids"][0]
    assert "elapsed_seconds" not in json.loads(result.file.read_text("utf-8"))
    assert not repo.get_generation_metrics(gid)


@pytest.mark.parametrize("change", ["account", "deleted", "database", "wrong_job"])
@pytest.mark.parametrize("part", ["info", "references"])
def test_result_info_rechecks_after_lookup(result, api, monkeypatch, change, part):
    from app.services import kt_catalog
    gid = result.look()["gen_ids"][0]
    result.job.update(started_at="2026-12-30T01:02:03", finished_at="2026-12-30T01:02:09")

    _inputs(result, ["/one.png"])

    def changed(url):
        if change == "account":
            active_account.bump_account_epoch()
        elif change == "wrong_job":
            return {**result.job, "id": 8}
        else:
            with db.get_connection() as conn:
                if change == "deleted":
                    conn.execute("UPDATE generation SET deleted_at=datetime('now') WHERE id=?", (gid,))
                else:
                    conn.execute("UPDATE schema_meta SET database_id='3d354345-0083-4405-afa6-b9eb4f5d25a7'")
        return result.job

    monkeypatch.setattr(kt_catalog, "get", changed)
    response = api.post(path=ROOT + "kt-generations/" + gid + "/" + part)
    assert not count("gen_reference") and not list(config.MEDIA_DIR.glob("kt-ref-*"))
    if change == "wrong_job" and part == "references":
        assert response.json()["state"] == "unknown"
    elif change == "wrong_job":
        assert response.json() == {"elapsed_seconds": None}
    else:
        assert response.status_code in (403, 409)
    assert not repo.get_generation_metrics(gid)
