"""CLI 생성 결과 동기화 저장소의 트랜잭션·멱등·삭제 불변식."""

from __future__ import annotations

import json
import os
import tempfile
import unittest
from unittest.mock import patch

from app import config, db, repo
from app.repo import asset_registry
from app.repo import manage
from app.repo.generation_sync import NO_REVIVE_ERROR
from app.routers import ingest
from app.services import media_cache


class GenerationSyncTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.old_db = os.environ.get("CONTENT_HUB_DB")
        os.environ["CONTENT_HUB_DB"] = os.path.join(self.tmp.name, "content_hub.db")
        db.flush_pool()
        db.init_db()
        repo.ensure_default_worker()

    def tearDown(self) -> None:
        db.flush_pool()
        if self.old_db is None:
            os.environ.pop("CONTENT_HUB_DB", None)
        else:
            os.environ["CONTENT_HUB_DB"] = self.old_db
        db.flush_pool()
        self.tmp.cleanup()

    @staticmethod
    def parsed(job_id: str, *, status: str = "done", creator_uid: str = "u_one") -> dict:
        return {
            "generation": {
                "id": job_id,
                "prompt": "prompt",
                "model": "image-model",
                "params": {"prompt": "prompt"},
                "status": status,
                "created_at": "2026-08-05T00:00:00Z",
                "sort_ts": 1_754_352_000.0,
                "creator_uid": creator_uid,
            },
            "asset": None
            if status != "done"
            else {"type": "image", "file_path": f"https://cdn.example/{job_id}.png"},
            "references": [],
        }

    def authenticated_account(self, *, link=True):
        email = "artist@x.test"
        repo.register(email, "example")
        if link:
            repo.set_account_hf_creator(email, "user_me")
        for guard in (patch.object(ingest, "AUTH_ENABLED", True),
                      patch.object(ingest, "MANAGE_ENABLED", True),
                      patch.object(repo, "record_account_status"),
                      patch.object(ingest, "schedule_telemetry_drain")):
            guard.start()
            self.addCleanup(guard.stop)
        return repo.get_account(email)

    def test_authenticated_ingest_skips_foreign_job_and_url(self):
        acc = self.authenticated_account()
        foreign = self.parsed("foreign", creator_uid="user_other")
        url = "https://cdn.example/user_other/result.png"
        foreign["asset"]["file_path"] = url
        repo.apply_synced_jobs([foreign, self.parsed("mine", status="running", creator_uid="user_me"),
                                self.parsed("empty", status="running", creator_uid=None)], "me")
        with db.get_connection() as conn:
            def snapshot():
                return [tuple(row) for row in conn.execute(
                    "SELECT g.*, a.* FROM generation g JOIN asset a ON a.generation_id=g.id "
                    "WHERE g.job_id='foreign'")]
            before = snapshot()
        jobs = [{"id": "new-anchor", "result_url": url, "status": "completed"},
                {"id": "foreign", "status": "failed"},
                {"id": "mine", "result_url": url + "?mine", "status": "completed"},
                {"id": "empty", "result_url": url + "?empty", "status": "completed"},
                {"id": "team", "result_url": url + "?team", "status": "completed"}]
        out = ingest._ingest_core(acc, jobs, None, {"email": acc["email"]})
        self.assertEqual((out.skipped, out.errors, out.updated, out.inserted), (2, 0, 2, 1))
        with db.get_connection() as conn:
            self.assertTrue(before)
            self.assertEqual(snapshot(), before)
            self.assertEqual(dict(conn.execute("SELECT job_id, creator_uid FROM generation")),
                             {"foreign": "user_other", "mine": "user_me", "empty": "user_me", "team": "user_other"})
            self.assertEqual({r[0] for r in conn.execute(
                "SELECT job_id FROM generation JOIN telemetry_outbox ON local_gen_id=id")}, {"mine", "empty"})

    def test_authenticated_ingest_isolates_foreign_reference_and_updates_own(self):
        acc = self.authenticated_account()
        old, new = "https://cdn.example/old.png", "https://cdn.example/new.mp4"
        for rid, uid in (("other", "user_other"), ("mine", "user_me")):
            item = self.parsed(rid, creator_uid=uid)
            item["references"] = [{"id": rid, "file_path": old, "type": "image",
                                   "content_sha": "a" * 64, "content_bytes": 7}]
            repo.upsert_synced_generation(item, "me")
        with db.get_connection() as conn:
            before = dict(conn.execute("SELECT * FROM reference WHERE id='other'").fetchone())
        job = {"id": "fresh", "status": "completed", "params": {"medias": [
            {"role": role, "data": {"id": rid, "url": new}}
            for role, rid in (("@Video1", "other"), ("@Video2", "mine"), ("@Video3", "other"))
        ]}}
        for attempt in range(2):
            out = ingest._ingest_core(acc, [job], None, {"email": acc["email"]})
            self.assertEqual((out.inserted, out.skipped, out.errors), (1 - attempt, 0, 0))
            with db.get_connection() as conn:
                self.assertEqual(dict(conn.execute("SELECT * FROM reference WHERE id='other'").fetchone()), before)
                rows = conn.execute(
                    "SELECT r.id,r.file_path,r.type,r.content_sha FROM generation g "
                    "JOIN gen_reference gr ON gr.generation_id=g.id JOIN reference r ON r.id=gr.reference_id "
                    "WHERE g.job_id='fresh' ORDER BY gr.position").fetchall()
                self.assertNotEqual(rows[0]["id"], "other")
                self.assertEqual(tuple(rows[0])[1:], (new, "video", None))
                self.assertEqual(tuple(rows[1])[:3], ("mine", new, "video"))
                self.assertEqual(rows[2]["id"], rows[0]["id"])
                self.assertEqual(conn.execute("SELECT COUNT(*) FROM reference").fetchone()[0], 3)

    def test_authenticated_ingest_preserves_trashed_reference_on_restore(self):
        from app.repo import trash

        acc = self.authenticated_account()
        old, new = "https://cdn.example/old.png", "https://cdn.example/new.mp4"
        original = self.parsed("original", creator_uid="user_other")
        original["references"] = [{"id": "ref", "type": "image", "file_path": old}]
        repo.upsert_synced_generation(original, "me")
        with db.get_connection() as conn:
            gid = conn.execute("SELECT id FROM generation WHERE job_id='original'").fetchone()[0]
        self.assertTrue(repo.delete_generation(gid))
        job = {"id": "fresh", "status": "completed", "params": {"medias": [
            {"role": role, "data": {"id": "ref", "url": new}} for role in ("@Video1", "@Video2")
        ]}}
        out = ingest._ingest_core(acc, [job], None, {"email": acc["email"]})
        self.assertEqual((out.inserted, out.errors), (1, 0))
        self.assertTrue(trash.restore_from_trash(gid, account_uid="user_other"))
        with db.get_connection() as conn:
            refs = {row["job_id"]: tuple(row)[1:] for row in conn.execute(
                "SELECT g.job_id,r.id,r.file_path,r.type,COUNT(*) FROM generation g "
                "JOIN gen_reference gr ON gr.generation_id=g.id JOIN reference r ON r.id=gr.reference_id "
                "GROUP BY g.job_id,r.id")}
        self.assertEqual(refs["original"], ("ref", old, "image", 1))
        self.assertNotEqual(refs["fresh"][0], "ref")
        self.assertEqual(refs["fresh"][1:], (new, "video", 2))

    def _trash_imported_original(self):
        acc = self.authenticated_account()
        original = self.parsed("original", creator_uid="user_other")
        url = "https://cdn.example/old.png"
        original["references"] = [
            {"id": "ref", "type": "image", "file_path": url, "role": role, "position": pos,
             "content_sha": "a" * 64, "content_bytes": 7}
            for role, pos in (("@Image1", 2), ("@Image2", 5))
        ]
        repo.upsert_synced_generation(original, "me")
        with db.get_connection() as conn:
            gid = conn.execute("SELECT id FROM generation WHERE job_id='original'").fetchone()[0]
        repo.publish(gid, "me")
        child = repo.import_generation(gid, "me", creator_uid=acc["creator_uid"])
        self.assertEqual([r[0] for r in self._reference_rows(child)], ["ref", "ref"])
        self.assertEqual(repo.unpublish(gid), 1)
        self.assertTrue(repo.delete_generation(gid))
        return acc, gid, child, url

    @staticmethod
    def _reference_rows(gid):
        with db.get_connection() as conn:
            return [tuple(r) for r in conn.execute(
                "SELECT r.id,r.file_path,r.type,gr.role,gr.position FROM gen_reference gr "
                "JOIN reference r ON r.id=gr.reference_id WHERE gr.generation_id=? ORDER BY gr.position",
                (gid,))]

    @patch.object(config, "AUTH_ENABLED", True)
    def test_restore_isolates_changed_imported_reference(self):
        acc, gid, child, old = self._trash_imported_original()
        new = "https://cdn.example/new.mp4"
        job = {"id": "fresh", "status": "completed", "params": {"medias": [
            {"role": "@Video1", "data": {"id": "ref", "url": new}}
        ]}}
        out = ingest._ingest_core(acc, [job], None, {"email": acc["email"]})
        self.assertEqual((out.inserted, out.errors), (1, 0))
        before = self._reference_rows(child)
        self.assertEqual(before[0][:3], ("ref", new, "video"))
        self.assertTrue(repo.restore_from_trash(gid, account_uid="user_other"))
        restored = self._reference_rows(gid)
        self.assertEqual([r[1:] for r in restored],
                         [(old, "image", "@Image1", 2), (old, "image", "@Image2", 5)])
        self.assertNotEqual(restored[0][0], "ref")
        self.assertEqual(restored[0][0], restored[1][0])
        self.assertEqual(self._reference_rows(child), before)

    @patch.object(config, "AUTH_ENABLED", True)
    def test_restore_reuses_unchanged_imported_reference(self):
        _, gid, child, _ = self._trash_imported_original()
        self.assertTrue(repo.restore_from_trash(gid, account_uid="user_other"))
        self.assertEqual(self._reference_rows(gid), self._reference_rows(child))
        with db.get_connection() as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM reference").fetchone()[0], 1)

    @patch.object(config, "AUTH_ENABLED", True)
    def test_restore_rejects_unrelated_cache_with_stale_source_url(self):
        _, gid, child, old = self._trash_imported_original()
        local = media_cache.local_rel_for(old)
        repo.update_reference_cache("ref", local, local, old)
        other = media_cache.local_rel_for("https://cdn.example/other.png")
        repo.update_reference_cache("ref", other, other, "https://cdn.example/other.png")
        self.assertTrue(repo.restore_from_trash(gid, account_uid="user_other"))
        self.assertEqual(self._reference_rows(gid)[0][1:3], (old, "image"))
        self.assertEqual(self._reference_rows(child)[0][:3], ("ref", other, "image"))

    @patch.object(config, "AUTH_ENABLED", True)
    def test_restore_keeps_preserved_imported_reference(self):
        _, gid, child, old = self._trash_imported_original()
        local = media_cache.local_rel_for(old)
        repo.update_reference_cache("ref", local, local, old)
        self.assertTrue(repo.restore_from_trash(gid, account_uid="user_other"))
        self.assertEqual(self._reference_rows(gid), self._reference_rows(child))
        self.assertEqual(self._reference_rows(gid)[0][:3], ("ref", local, "image"))

    @patch.object(config, "AUTH_ENABLED", False)
    def test_local_restore_keeps_changed_imported_reference(self):
        _, gid, child, _ = self._trash_imported_original()
        item = self.parsed("fresh")
        item["references"] = [{"id": "ref", "type": "video", "file_path": "https://cdn.example/new.mp4"}]
        repo.upsert_synced_generation(item, "me")
        self.assertTrue(repo.restore_from_trash(gid, account_uid="user_other"))
        self.assertEqual(self._reference_rows(gid), self._reference_rows(child))
        self.assertEqual(self._reference_rows(gid)[0][:3], ("ref", "https://cdn.example/new.mp4", "video"))

    def test_authenticated_ingest_reuses_first_reference_id_for_team_roles(self):
        acc = self.authenticated_account()
        job = {"id": "team", "status": "completed", "result_url": "https://cdn.example/user_other/out.png",
               "params": {"medias": [{"role": role, "data": {"id": "new-ref", "url": "https://cdn.example/in.png"}}
                                     for role in ("@Image1", "@Image2")]}}
        out = ingest._ingest_core(acc, [job], None, {"email": acc["email"]})
        self.assertEqual((out.inserted, out.errors), (1, 0))
        with db.get_connection() as conn:
            self.assertEqual([tuple(row) for row in conn.execute(
                "SELECT g.creator_uid,gr.role,gr.reference_id FROM generation g "
                "JOIN gen_reference gr ON gr.generation_id=g.id ORDER BY gr.position")],
                [("user_other", "@Image1", "new-ref"), ("user_other", "@Image2", "new-ref")])

    def test_local_sync_keeps_unlinked_reference_id(self):
        with db.get_connection() as conn:
            conn.execute("INSERT INTO reference(id,type,file_path,source) VALUES('ref','image','old.png','uploaded')")
        item = self.parsed("local")
        item["references"] = [{"id": "ref", "type": "video", "file_path": "https://cdn.example/new.mp4"}]
        self.assertEqual(repo.apply_synced_jobs([item], "me")["inserted"], 1)
        with db.get_connection() as conn:
            self.assertEqual([tuple(row) for row in conn.execute("SELECT id,type FROM reference")], [("ref", "video")])

    def test_blocked_ingest_preserves_missing_and_outbox(self):
        acc = self.authenticated_account()
        repo.apply_synced_jobs([self.parsed("shared", status="running", creator_uid="user_me"),
                                self.parsed("ok", status="running", creator_uid="user_me")], "me")
        with db.get_connection() as conn:
            conn.execute("INSERT INTO generation(id,job_id,worker_id,prompt,status,created_at,creator_uid) "
                         "VALUES('other','shared','me','p','running','2026-01-01','user_other')")
            conn.execute("UPDATE generation SET hf_missing=1")
        jobs = [{"id": job, "status": "failed"} for job in ("shared", "ok")]
        out = ingest._ingest_core(acc, jobs, None, {"email": acc["email"]})
        with db.get_connection() as conn:
            self.assertEqual([tuple(r) for r in conn.execute(
                "SELECT status,hf_missing FROM generation WHERE job_id='shared'")], [("running", 1)] * 2)
            self.assertEqual([tuple(r) for r in conn.execute(
                "SELECT job_id,hf_missing FROM generation JOIN telemetry_outbox ON id=local_gen_id")], [("ok", 0)])
        self.assertEqual((out.skipped, out.errors, out.updated), (1, 0, 1))

    def test_ingest_uses_linked_identity_not_reported_uid(self):
        acc = self.authenticated_account(link=False)
        alias = "acct:" + acc["email"]
        repo.apply_synced_jobs([self.parsed("first", status="running", creator_uid=alias)], "me")
        status = {"email": acc["email"]}
        first = ingest._ingest_core(acc, [{"id": "first", "status": "failed"}], "user_me", status)
        self.assertEqual((first.linked_uid, first.updated), ("user_me", 1))
        repo.apply_synced_jobs([self.parsed("legacy", status="running", creator_uid=alias),
                                self.parsed("other", status="running", creator_uid="user_other")], "me")
        jobs = [{"id": job, "status": "failed"} for job in ("legacy", "other", "new")]
        out = ingest._ingest_core(repo.get_account(acc["email"]), jobs, "user_other", status)
        self.assertEqual((out.linked_uid, out.skipped, out.inserted), ("user_me", 1, 1))
        with db.get_connection() as conn:
            self.assertEqual(dict(conn.execute(
                "SELECT job_id,creator_uid FROM generation JOIN telemetry_outbox ON local_gen_id=id")),
                {"first": "user_me", "legacy": alias, "new": "user_me"})

    def test_mcp_ingest_skips_foreign_generation(self):
        acc = self.authenticated_account()
        repo.apply_synced_jobs([self.parsed("other", status="running", creator_uid="user_other")], "me")
        body = ingest.IngestMcpIn(items=[{"id": "other", "status": "failed"}],
                                  account_status={"email": acc["email"]})
        with patch.object(ingest, "_agent_write_acc", return_value=acc):
            out = ingest.ingest_mcp(body, None)
        self.assertEqual((out.skipped, out.errors, out.updated), (1, 0, 0))
        self.assertEqual(repo.known_job_ids("user_other"), ["other"])

    def test_authenticated_batch_reports_only_committed_jobs(self):
        repo.apply_synced_jobs([self.parsed("other")], "me")
        broken = self.parsed("broken")
        del broken["generation"]["prompt"]
        jobs = [self.parsed("other"), broken, self.parsed("ok", creator_uid="user_me")]
        accepted, blocked, changed = set(), set(), set()
        kwargs = dict(author_uids={"user_me"}, successful_job_ids=accepted, blocked_job_ids=blocked,
                      changed_job_ids=changed, track_telemetry=True)
        with patch("app.repo.manage_telemetry.track_ingested_in_connection", side_effect=RuntimeError):
            with self.assertRaises(RuntimeError):
                repo.apply_synced_jobs(jobs, "me", **kwargs)
        self.assertFalse(accepted or blocked or changed)
        result = repo.apply_synced_jobs(jobs, "me", **kwargs)
        self.assertEqual((result["errors"], result["blocked"], result["telemetry_dirty"]), (1, 1, 1))
        self.assertEqual((accepted, blocked, changed), ({"ok"}, {"other"}, {"ok"}))

    def test_batch_insert_update_and_known_job_scope(self) -> None:
        running = self.parsed("job-1", status="running")
        self.assertEqual(
            repo.apply_synced_jobs([running], "me"),
            {"inserted": 1, "updated": 0, "unchanged": 0, "errors": 0},
        )
        self.assertEqual(repo.known_job_ids("u_one"), ["job-1"])
        self.assertEqual(
            repo.job_id_sync_diff(["job-1", "job-2"], "u_one"),
            {"unknown": ["job-2"], "refresh": ["job-1"]},
        )
        self.assertEqual(repo.job_id_sync_diff(["job-1", "job-2"], "u_one")["unknown"], ["job-2"])
        self.assertEqual(repo.job_id_sync_diff(["job-1"], "u_other")["unknown"], ["job-1"])

        done = self.parsed("job-1")
        self.assertEqual(repo.upsert_synced_generation(done, "me"), "updated")
        self.assertEqual(repo.upsert_synced_generation(done, "me"), "unchanged")
        self.assertEqual(
            repo.job_id_sync_diff(["job-1"], "u_one"),
            {"unknown": [], "refresh": []},
        )
        with db.get_connection() as conn:
            row = conn.execute(
                "SELECT id, status FROM generation WHERE job_id='job-1'"
            ).fetchone()
            self.assertEqual(row["status"], "done")
            self.assertEqual(
                conn.execute(
                    "SELECT COUNT(*) AS c FROM asset WHERE generation_id=?", (row["id"],)
                ).fetchone()["c"],
                1,
            )

    def test_sync_reference_round_trip_attaches_server_registry_without_trusting_client_id(self) -> None:
        sha = "a" * 64
        with db.get_connection() as conn:
            asset_registry.apply_plan(
                conn, "p", {"inserts": [("server-registry", asset_registry.RegistryFile("a/ref.png", 3, 1, sha, "ok"))], "updates": [], "events": []},
                now="2026-09-30T00:00:00Z",
            )
        parsed = self.parsed("job-reference")
        parsed["references"] = [{
            "id": "client-ref", "type": "image", "file_path": "asset:P|a/ref.png", "role": "@Image1",
            "content_sha": sha, "content_bytes": 3,
            "registry_asset_id": "untrusted-client-id", "version_verified": 0,
        }]
        self.assertEqual(repo.upsert_synced_generation(parsed, "me"), "inserted")
        with db.get_connection() as conn:
            row = conn.execute(
                "SELECT content_sha, content_bytes, registry_asset_id, version_verified FROM reference WHERE id='client-ref'"
            ).fetchone()
        self.assertEqual(dict(row), {
            "content_sha": sha, "content_bytes": 3,
            "registry_asset_id": "server-registry", "version_verified": 1,
        })

    def test_equal_reference_count_does_not_assign_remote_urls_by_position(self) -> None:
        parsed = self.parsed("job-local-refs")
        parsed["references"] = [
            {"id": "local-a", "type": "image", "file_path": "asset:project|a.png", "role": "@Image1"},
            {"id": "local-b", "type": "image", "file_path": "asset:project|b.png", "role": "@Image2"},
        ]
        repo.upsert_synced_generation(parsed, "me")
        parsed["references"] = [
            {"id": "remote-b", "type": "image", "file_path": "https://cdn.example/b.png", "role": "image"},
            {"id": "remote-a", "type": "image", "file_path": "https://cdn.example/a.png", "role": "image"},
        ]
        repo.upsert_synced_generation(parsed, "me")
        repo.upsert_synced_generation(parsed, "me")
        with db.get_connection() as conn:
            rows = conn.execute(
                "SELECT id,file_path,share_url FROM reference ORDER BY id"
            ).fetchall()
        self.assertEqual([tuple(r) for r in rows], [
            ("local-a", "asset:project|a.png", None),
            ("local-b", "asset:project|b.png", None),
        ])

    def test_share_url_can_be_backfilled_from_existing_exact_file_identity(self) -> None:
        parsed = self.parsed("job-exact-ref")
        parsed["references"] = [{
            "id": "exact", "type": "image", "file_path": "https://cdn.example/a.png", "role": "image",
        }]
        repo.upsert_synced_generation(parsed, "me")
        with db.get_connection() as conn:
            row = conn.execute("SELECT share_url FROM reference WHERE id='exact'").fetchone()
        self.assertEqual(row[0], "https://cdn.example/a.png")

    def test_sync_update_prefers_new_error(self) -> None:
        for status in ("failed", "nsfw"):
            with self.subTest(status=status):
                job_id = f"job-new-error-{status}"
                parsed = self.parsed(job_id, status=status)
                self.assertEqual(repo.upsert_synced_generation(parsed, "me"), "inserted")
                with db.get_connection() as conn:
                    conn.execute(
                        "UPDATE generation SET error=? WHERE job_id=?",
                        ("기존 실패 사유", job_id),
                    )
                parsed["generation"]["error"] = "새 실패 사유"
                repo.upsert_synced_generation(parsed, "me")
                with db.get_connection() as conn:
                    row = conn.execute(
                        "SELECT error FROM generation WHERE job_id=?", (job_id,)
                    ).fetchone()
                self.assertEqual(row["error"], "새 실패 사유")

    def test_sync_update_preserves_existing_error_when_new_error_is_empty(self) -> None:
        for status in ("failed", "nsfw"):
            for incoming_error in (None, ""):
                with self.subTest(status=status, incoming_error=incoming_error):
                    job_id = f"job-empty-error-{status}-{incoming_error!r}"
                    parsed = self.parsed(job_id, status=status)
                    self.assertEqual(repo.upsert_synced_generation(parsed, "me"), "inserted")
                    with db.get_connection() as conn:
                        conn.execute(
                            "UPDATE generation SET error=? WHERE job_id=?",
                            ("복구 경로가 기록한 실패 사유", job_id),
                        )
                    parsed["generation"]["error"] = incoming_error
                    repo.upsert_synced_generation(parsed, "me")
                    with db.get_connection() as conn:
                        row = conn.execute(
                            "SELECT error FROM generation WHERE job_id=?", (job_id,)
                        ).fetchone()
                    self.assertEqual(row["error"], "복구 경로가 기록한 실패 사유")

    def test_sync_update_clears_error_when_failed_job_revives(self) -> None:
        for status in ("done", "pending", "running"):
            with self.subTest(status=status):
                job_id = f"job-revive-error-{status}"
                parsed = self.parsed(job_id, status="failed")
                self.assertEqual(repo.upsert_synced_generation(parsed, "me"), "inserted")
                with db.get_connection() as conn:
                    conn.execute(
                        "UPDATE generation SET error=? WHERE job_id=?",
                        ("기존 실패 사유", job_id),
                    )
                parsed = self.parsed(job_id, status=status)
                parsed["generation"]["error"] = "뒤늦게 도착한 실패 사유"
                self.assertEqual(repo.upsert_synced_generation(parsed, "me"), "updated")
                with db.get_connection() as conn:
                    row = conn.execute(
                        "SELECT status, error FROM generation WHERE job_id=?", (job_id,)
                    ).fetchone()
                self.assertEqual(row["status"], status)
                self.assertIsNone(row["error"])

    def test_sync_insert_stores_error_only_for_failure(self) -> None:
        for status in ("failed", "nsfw", "done", "pending", "running"):
            with self.subTest(status=status):
                job_id = f"job-insert-error-{status}"
                parsed = self.parsed(job_id, status=status)
                parsed["generation"]["error"] = "힉스필드 사유"
                self.assertEqual(repo.upsert_synced_generation(parsed, "me"), "inserted")
                with db.get_connection() as conn:
                    row = conn.execute(
                        "SELECT status, error FROM generation WHERE job_id=?", (job_id,)
                    ).fetchone()
                self.assertEqual(row["status"], status)
                self.assertEqual(
                    row["error"], "힉스필드 사유" if status in ("failed", "nsfw") else None,
                )

    def test_sync_reports_updated_when_only_the_error_changed(self) -> None:
        """★사유만 바뀌어도 '변경' 으로 세야 한다.

        unchanged 로 세면 syncer 가 synced 알림을 건너뛴다(inserted·updated 일 때만 broadcast)
        → DB 는 새 사유로 갱신됐는데 화면은 옛 사유를 그대로 들고 있는다.
        """
        job_id = "job-error-only-change"
        parsed = self.parsed(job_id, status="failed")
        parsed["generation"]["error"] = "첫 사유"
        self.assertEqual(repo.upsert_synced_generation(parsed, "me"), "inserted")

        parsed["generation"]["error"] = "새 사유"
        self.assertEqual(repo.upsert_synced_generation(parsed, "me"), "updated")
        with db.get_connection() as conn:
            row = conn.execute(
                "SELECT error FROM generation WHERE job_id=?", (job_id,)
            ).fetchone()
        self.assertEqual(row["error"], "새 사유")

        # 사유까지 같으면 변경이 아니다 — 매 동기화마다 알림이 나가면 안 된다.
        self.assertEqual(repo.upsert_synced_generation(parsed, "me"), "unchanged")

    def test_legacy_waiting_synced_job_is_selected_for_repair(self) -> None:
        waiting = self.parsed("job-waiting", status="waiting")
        self.assertEqual(repo.upsert_synced_generation(waiting, "me"), "inserted")
        self.assertEqual(
            repo.job_id_sync_diff(["job-waiting"], "u_one"),
            {"unknown": [], "refresh": ["job-waiting"]},
        )

        self.assertEqual(
            repo.upsert_synced_generation(
                self.parsed("job-waiting", status="done"), "me"
            ),
            "updated",
        )
        with db.get_connection() as conn:
            row = conn.execute(
                "SELECT id, status FROM generation WHERE job_id='job-waiting'"
            ).fetchone()
            self.assertEqual(row["status"], "done")
            self.assertEqual(
                conn.execute(
                    "SELECT COUNT(*) AS c FROM asset WHERE generation_id=?", (row["id"],)
                ).fetchone()["c"],
                1,
            )

    def test_url_adopt_requires_the_same_creator(self) -> None:
        owner_id = repo.create_local_generation(
            {"prompt": "owner prompt", "model": "image-model", "params": {}},
            "me",
            creator_uid="u_owner",
        )
        shared_url = "https://cdn.example/shared-result.png"
        with db.get_connection() as conn:
            conn.execute(
                "UPDATE generation SET status='done', job_id='owner-job' WHERE id=?",
                (owner_id,),
            )
            conn.execute(
                "INSERT INTO asset(id, generation_id, type, file_path, source_url) "
                "VALUES('owner-asset', ?, 'image', ?, ?)",
                (owner_id, shared_url, shared_url),
            )

        incoming = self.parsed("other-job", creator_uid="u_other")
        incoming["asset"]["file_path"] = shared_url
        self.assertEqual(repo.upsert_synced_generation(incoming, "me"), "inserted")

        with db.get_connection() as conn:
            owner = conn.execute(
                "SELECT status, job_id, creator_uid FROM generation WHERE id=?", (owner_id,)
            ).fetchone()
            other = conn.execute(
                "SELECT id, creator_uid FROM generation WHERE job_id='other-job'"
            ).fetchone()
        self.assertEqual(
            dict(owner),
            {
                "status": "done",
                "job_id": "owner-job",
                "creator_uid": "u_owner",
            },
        )
        self.assertIsNotNone(other)
        self.assertNotEqual(other["id"], owner_id)
        self.assertEqual(other["creator_uid"], "u_other")

    def test_sync_keeps_submit_only_params_like_mode(self) -> None:
        """힉스필드 잡 기록(generate list)에는 mode 가 없다(2026-09-09 실측: Seedance 2.5 레퍼런스 10장 잡도 없음).
        동기화가 params 를 통째로 덮어쓰면 재생성·레시피→씬이 mode 없는 params 를 복사해 CLI 기본 t2v 가
        레퍼런스를 거부한다 → 힉스필드 값을 위에 얹되 힉스필드가 안 주는 키는 남긴다."""
        local_id = repo.create_local_generation(
            {
                "prompt": "local prompt",
                "model": "seedance_2_5",
                "params": {"mode": "omni_reference", "duration": "12", "resolution": "720p"},
            },
            "me",
            creator_uid="u_one",
        )
        with db.get_connection() as conn:
            conn.execute("UPDATE generation SET job_id='job-mode' WHERE id=?", (local_id,))
        parsed = self.parsed("job-mode")
        parsed["generation"]["model"] = "seedance_2_5"
        parsed["generation"]["params"] = {
            "prompt": "prompt", "duration": 12, "resolution": "1080p", "medias": [],
        }
        self.assertEqual(repo.upsert_synced_generation(parsed, "me"), "updated")
        with db.get_connection() as conn:
            row = conn.execute("SELECT id, params FROM generation WHERE job_id='job-mode'").fetchone()
        self.assertEqual(row["id"], local_id)
        self.assertEqual(
            json.loads(row["params"]),
            {"mode": "omni_reference", "prompt": "prompt", "duration": 12, "resolution": "1080p", "medias": []},
        )

    def test_url_adopt_still_recovers_same_creator_local_row(self) -> None:
        local_id = repo.create_local_generation(
            {"prompt": "local prompt", "model": "image-model", "params": {}},
            "me",
            creator_uid="u_one",
        )
        result_url = "https://cdn.example/recovered-result.png"
        with db.get_connection() as conn:
            conn.execute(
                "INSERT INTO asset(id, generation_id, type, file_path, source_url) "
                "VALUES('local-asset', ?, 'image', ?, ?)",
                (local_id, result_url, result_url),
            )

        parsed = self.parsed("recovered-job")
        parsed["asset"]["file_path"] = result_url
        self.assertEqual(repo.upsert_synced_generation(parsed, "me"), "updated")

        with db.get_connection() as conn:
            rows = conn.execute(
                "SELECT id, job_id, creator_uid FROM generation"
            ).fetchall()
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["id"], local_id)
        self.assertEqual(rows[0]["job_id"], "recovered-job")
        self.assertEqual(rows[0]["creator_uid"], "u_one")

    def test_url_adopt_accepts_verified_account_transition_alias(self) -> None:
        local_id = repo.create_local_generation(
            {"prompt": "local prompt", "model": "image-model", "params": {}},
            "me",
            creator_uid="acct:artist@example.com",
        )
        result_url = "https://cdn.example/account-transition.png"
        with db.get_connection() as conn:
            conn.execute(
                "INSERT INTO asset(id, generation_id, type, file_path, source_url) "
                "VALUES('transition-asset', ?, 'image', ?, ?)",
                (local_id, result_url, result_url),
            )

        parsed = self.parsed("transition-job", creator_uid="user_artist")
        parsed["asset"]["file_path"] = result_url
        counts = repo.apply_synced_jobs(
            [parsed], "me", adopt_owner_uid="acct:artist@example.com"
        )

        self.assertEqual(counts["updated"], 1)
        with db.get_connection() as conn:
            rows = conn.execute(
                "SELECT id, job_id, creator_uid FROM generation"
            ).fetchall()
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["id"], local_id)
        self.assertEqual(rows[0]["job_id"], "transition-job")
        self.assertEqual(rows[0]["creator_uid"], "user_artist")

    def test_bad_item_rolls_back_only_its_savepoint(self) -> None:
        broken = self.parsed("job-bad")
        del broken["generation"]["prompt"]
        changed_job_ids: set[str] = set()
        result = repo.apply_synced_jobs(
            [self.parsed("job-good-1"), broken, self.parsed("job-good-2")],
            "me",
            changed_job_ids=changed_job_ids,
        )
        self.assertEqual(
            result,
            {"inserted": 2, "updated": 0, "unchanged": 0, "errors": 1},
        )
        self.assertEqual(
            set(repo.known_job_ids("u_one")), {"job-good-1", "job-good-2"}
        )
        self.assertEqual(changed_job_ids, {"job-good-1", "job-good-2"})

    def test_telemetry_tracking_is_atomic_and_backfills_only_once(self) -> None:
        first = repo.apply_synced_jobs(
            [self.parsed("job-atomic")], "me", track_telemetry=True
        )
        self.assertEqual(first["telemetry_dirty"], 1)
        self.assertEqual(first["telemetry_backfilled"], 0)
        self.assertEqual(manage.telemetry_outbox_status()["pending"], 1)

        item = manage.list_dirty_telemetry()[0]
        manage.mark_telemetry_pushed([item])
        same = repo.apply_synced_jobs(
            [self.parsed("job-atomic")], "me", track_telemetry=True
        )
        self.assertEqual(same["telemetry_dirty"], 0)
        self.assertEqual(same["telemetry_backfilled"], 0)
        self.assertEqual(manage.telemetry_outbox_status()["pending"], 0)

        repo.apply_synced_jobs([self.parsed("job-historical")], "me")
        backfill = repo.apply_synced_jobs(
            [self.parsed("job-historical")], "me", track_telemetry=True
        )
        self.assertEqual(backfill["telemetry_dirty"], 0)
        self.assertEqual(backfill["telemetry_backfilled"], 1)

    def test_telemetry_failure_rolls_back_generation_and_change_report(self) -> None:
        changed_job_ids: set[str] = set()
        with patch(
            "app.repo.manage_telemetry.track_ingested_in_connection",
            side_effect=RuntimeError("outbox unavailable"),
        ):
            with self.assertRaisesRegex(RuntimeError, "outbox unavailable"):
                repo.apply_synced_jobs(
                    [self.parsed("job-rollback")],
                    "me",
                    changed_job_ids=changed_job_ids,
                    track_telemetry=True,
                )

        self.assertEqual(repo.known_job_ids("u_one"), [])
        self.assertEqual(changed_job_ids, set())
        self.assertEqual(manage.telemetry_outbox_status()["pending"], 0)

    def test_trashed_job_is_not_revived_by_sync(self) -> None:
        parsed = self.parsed("job-trashed")
        self.assertEqual(repo.upsert_synced_generation(parsed, "me"), "inserted")
        with db.get_connection() as conn:
            gen_id = conn.execute(
                "SELECT id FROM generation WHERE job_id='job-trashed'"
            ).fetchone()["id"]
        self.assertTrue(repo.delete_generation(gen_id))

        self.assertEqual(repo.upsert_synced_generation(parsed, "me"), "unchanged")
        with db.get_connection() as conn:
            self.assertIsNone(
                conn.execute(
                    "SELECT id FROM generation WHERE job_id='job-trashed'"
                ).fetchone()
            )

    def test_invalid_input_result_is_visible_as_separate_local_quarantine(self) -> None:
        original_id = repo.create_local_generation(
            {"prompt": "prompt", "model": "image-model", "params": {}},
            "me",
            creator_uid="u_one",
        )
        repo.create_gen_request(
            "artist@example.com",
            "u_one",
            original_id,
            "create",
            repo.gen_recipe(original_id),
        )
        with db.get_connection() as conn:
            conn.execute(
                "UPDATE generation SET status='failed', error=?, job_id='job-invalid' WHERE id=?",
                (NO_REVIVE_ERROR, original_id),
            )
            conn.execute(
                "UPDATE gen_request SET status='failed', error=? WHERE gen_id=?",
                (NO_REVIVE_ERROR, original_id),
            )

        # 실패 placeholder만 있을 때는 agent가 실제 유료 결과를 한 번 더 보내도록 refresh한다.
        self.assertEqual(
            repo.job_id_sync_diff(["job-invalid"], "u_one"),
            {"unknown": [], "refresh": ["job-invalid"]},
        )
        self.assertEqual(
            repo.upsert_synced_generation(self.parsed("job-invalid"), "me"),
            "inserted",
        )
        with db.get_connection() as conn:
            rows = conn.execute(
                "SELECT id, origin, status FROM generation WHERE job_id='job-invalid' "
                "ORDER BY origin"
            ).fetchall()
            self.assertEqual(len(rows), 2)
            synced_id = next(row["id"] for row in rows if row["origin"] == "synced")
            self.assertFalse(
                conn.execute(
                    "SELECT 1 FROM gen_request WHERE gen_id=?", (synced_id,)
                ).fetchone()
            )
            self.assertFalse(
                conn.execute(
                    "SELECT 1 FROM scene_card_generation WHERE generation_id=?", (synced_id,)
                ).fetchone()
            )

        synced = repo.get_generation(synced_id)
        self.assertTrue(synced["invalid_input_result"])
        self.assertEqual(synced["status"], "done")
        self.assertEqual(len(synced["assets"]), 1)
        self.assertEqual(repo.get_generation(original_id)["status"], "failed")
        self.assertEqual(
            repo.job_id_sync_diff(["job-invalid"], "u_one"),
            {"unknown": [], "refresh": []},
        )

        # 로컬 격리 표식은 선택 공유 번들의 generation 데이터에 포함되지 않는다.
        bundle_item = repo.export_bundle(gen_ids=[synced_id])["generations"][0]
        self.assertNotIn("invalid_input_result", bundle_item)


if __name__ == "__main__":
    unittest.main()
