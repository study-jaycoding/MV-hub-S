"""공유 번들 작성자 권위 테스트.

기존 생성물 id를 아는 다른 사용자가 재공유 번들로 원 작성자의 fact·개인 오버레이·
공유 상태를 바꾸지 못해야 한다.
"""

import os
import tempfile
import unittest

from app import db, repo


class ShareAuthorityTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.old_db = os.environ.get("CONTENT_HUB_DB")
        os.environ["CONTENT_HUB_DB"] = os.path.join(self.tmp.name, "content_hub.db")
        db.flush_pool()
        db.init_db()
        repo.ensure_default_worker()
        with db.get_connection() as conn:
            for uid in ("user_owner", "user_attacker"):
                conn.execute(
                    "INSERT INTO worker(id, name, account_type) VALUES(?,?, 'team')",
                    (uid, uid),
                )
            conn.execute(
                "INSERT INTO generation("
                "id, job_id, worker_id, creator_uid, prompt, status, created_at, "
                "project_id, folder_path, display_prompt"
                ") VALUES("
                "'local-owner', 'job-1', 'me', 'user_owner', 'owner prompt', 'done', "
                "'2026-07-31', NULL, 'owner/folder', 'owner display'"
                ")"
            )
            conn.execute("INSERT INTO tag(id, name) VALUES('tag-owner','owner-tag')")
            conn.execute(
                "INSERT INTO gen_tag(generation_id, tag_id) VALUES('local-owner','tag-owner')"
            )
            conn.execute("INSERT INTO auto_tag(id, name) VALUES('auto-owner','owner-auto')")
            conn.execute(
                "INSERT INTO gen_auto_tag(generation_id, auto_tag_id) "
                "VALUES('local-owner','auto-owner')"
            )

    def tearDown(self):
        db.flush_pool()
        if self.old_db is None:
            os.environ.pop("CONTENT_HUB_DB", None)
        else:
            os.environ["CONTENT_HUB_DB"] = self.old_db
        db.flush_pool()
        self.tmp.cleanup()

    def test_non_owner_reshare_cannot_mutate_or_publish_existing_generation(self):
        item = {
            "generation": {
                "id": "job-1",
                "creator_uid": "user_owner",
                "prompt": "attacker prompt",
                "status": "failed",
                "display_prompt": "attacker display",
                "project_id": "attacker-project",
                "folder_path": "attacker/folder",
            },
            "tags": ["attacker-tag"],
            "auto_tags": [],
            "comments": [
                {
                    "id": "attacker-comment",
                    "author": "user_attacker",
                    "text": "injected",
                }
            ],
        }

        result = repo.import_bundle_item(item, "me", shared_by="user_attacker")

        # 'unchanged' 가 아니라 'blocked' — 발신 측이 이 값으로 로컬 share 표식을 건너뛰어
        # "내 화면엔 공유됨 / 팀엔 안 보임" 무음 유실을 막는다.
        self.assertEqual(result, "blocked")
        with db.get_connection() as conn:
            gen = conn.execute(
                "SELECT prompt, status, display_prompt, project_id, folder_path "
                "FROM generation WHERE id='local-owner'"
            ).fetchone()
            self.assertEqual(gen["prompt"], "owner prompt")
            self.assertEqual(gen["status"], "done")
            self.assertEqual(gen["display_prompt"], "owner display")
            self.assertIsNone(gen["project_id"])
            self.assertEqual(gen["folder_path"], "owner/folder")
            tags = [
                r["name"]
                for r in conn.execute(
                    "SELECT t.name FROM gen_tag gt JOIN tag t ON t.id=gt.tag_id "
                    "WHERE gt.generation_id='local-owner'"
                )
            ]
            auto_tags = [
                r["name"]
                for r in conn.execute(
                    "SELECT a.name FROM gen_auto_tag gat "
                    "JOIN auto_tag a ON a.id=gat.auto_tag_id "
                    "WHERE gat.generation_id='local-owner'"
                )
            ]
            self.assertEqual(tags, ["owner-tag"])
            self.assertEqual(auto_tags, ["owner-auto"])
            self.assertEqual(
                conn.execute(
                    "SELECT COUNT(*) FROM generation_comment WHERE gen_id='local-owner'"
                ).fetchone()[0],
                0,
            )
            self.assertEqual(
                conn.execute(
                    "SELECT COUNT(*) FROM share WHERE generation_id='local-owner'"
                ).fetchone()[0],
                0,
            )

    def test_bundle_payload_reports_blocked_anchor_to_sender(self):
        # 발신 측(publish_bundle_to_server)이 blocked 항목을 식별해 로컬 share 표식을
        # 건너뛸 수 있도록, payload 집계가 blocked 수와 앵커(job id)를 돌려준다.
        bundle = {
            "provider": {"uid": "user_attacker", "name": "Attacker"},
            "generations": [
                {"generation": {"id": "job-1", "creator_uid": "user_owner", "prompt": "x"}},
            ],
        }
        counts = repo.import_bundle_payload(bundle, "me")
        self.assertEqual(counts["blocked"], 1)
        self.assertEqual(counts["blocked_ids"], ["job-1"])

    def test_authenticated_share_and_reshare_isolate_same_file_id(self):
        url = "https://cdn.example/same.png"
        for uid in ("user_owner", "user_attacker"):
            item = {"generation": {"id": uid, "creator_uid": uid, "created_at": "2026-07-31"},
                    "asset": {"type": "image", "file_path": f"https://cdn.example/{uid}.png"},
                    "references": [{"id": "hf-file", "file_path": url, "type": "image", "source": uid}]}
            for expected in ("inserted", "unchanged"):
                result = repo.import_bundle_item(item, "me", shared_by=uid, author_uids={uid})
                self.assertEqual(result, expected)
        with db.get_connection() as conn:
            rows = conn.execute(
                "SELECT g.creator_uid,r.id,r.source,r.file_path FROM generation g "
                "JOIN gen_reference gr ON gr.generation_id=g.id JOIN reference r ON r.id=gr.reference_id"
            ).fetchall()
            self.assertEqual({r["creator_uid"]: r["source"] for r in rows},
                             {"user_owner": "user_owner", "user_attacker": "user_attacker"})
            self.assertEqual(len({r["id"] for r in rows}), 2)
            self.assertEqual({r["file_path"] for r in rows}, {url})
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM reference").fetchone()[0], 2)

    def test_reshare_backfills_only_the_publishers_reference(self):
        url = "https://cdn.example/same.png"
        with db.get_connection() as conn:
            conn.execute("INSERT INTO generation(id,job_id,worker_id,creator_uid,prompt,status,created_at) "
                         "VALUES('mine','my-job','me','user_attacker','p','done','2026-07-31')")
            conn.execute("INSERT INTO reference(id,type,file_path,source) VALUES('shared','image',?,'ref')", (url,))
            conn.execute("INSERT INTO gen_reference(generation_id,reference_id,role) VALUES "
                         "('local-owner','shared','@Image1'),('mine','shared','@Image1'),('mine','shared','@Image2')")
        item = {"generation": {"id": "my-job", "creator_uid": "user_attacker"},
                "asset": {"type": "image", "file_path": "https://cdn.example/result.png"},
                "references": [{"id": "shared", "type": "image", "file_path": url}]}
        for _ in range(2):
            result = repo.import_bundle_item(item, "me", shared_by="user_attacker", author_uids={"user_attacker"})
            self.assertIn(result, ("updated", "unchanged"))
        with db.get_connection() as conn:
            self.assertIsNone(conn.execute("SELECT share_url FROM reference WHERE id='shared'").fetchone()[0])
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM reference").fetchone()[0], 2)
            self.assertEqual([r[0] for r in conn.execute(
                "SELECT share_url FROM reference JOIN gen_reference ON reference_id=id WHERE generation_id='mine'")],
                [url, url])

    def test_authenticated_reshare_redacts_only_own_legacy_link(self):
        from unittest.mock import patch

        item = {"generation": {"id": "my-job", "creator_uid": "user_attacker", "created_at": "2026-07-31"},
                "asset": {"type": "image", "file_path": "https://cdn.example/result.png"},
                "references": [{"id": "shared", "type": "image", "file_path": "asset:private"}]}
        with db.get_connection() as conn:
            conn.execute("INSERT INTO reference(id,type,file_path,source) VALUES('shared','image','old','ref')")
            conn.execute("INSERT INTO gen_reference(generation_id,reference_id,role) VALUES('local-owner','shared','@Image1')")
        # AUTH off는 기존처럼 같은 ID를 재사용한다.
        self.assertEqual(repo.import_bundle_item(item, "me"), "inserted")
        with db.get_connection() as conn:
            self.assertEqual(conn.execute("SELECT file_path FROM reference").fetchone()[0], "asset:private")
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM reference").fetchone()[0], 1)
        item["generation"]["params"] = {"comfy_workflow": {}}
        with patch("app.services.comfy_public_params.shared_server_metadata", return_value=True):
            for _ in range(2):
                result = repo.import_bundle_item(item, "me", shared_by="user_attacker", author_uids={"user_attacker"})
                self.assertIn(result, ("updated", "unchanged"))
        with db.get_connection() as conn:
            self.assertEqual(dict(conn.execute(
                "SELECT g.creator_uid,r.file_path FROM generation g JOIN gen_reference gr ON gr.generation_id=g.id "
                "JOIN reference r ON r.id=gr.reference_id")), {"user_owner": "asset:private", "user_attacker": ""})
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM reference").fetchone()[0], 2)

    def test_bundle_exports_and_imports_reference_digest(self):
        source_id = repo.create_local_generation(
            {
                "prompt": "digest", "model": "model", "params": {},
                "references": [{"file_path": "https://cdn.example/ref.png", "type": "image"}],
            },
            "me", creator_uid="user_owner",
        )
        # 판은 요청 데이터가 아니라 에이전트의 실제 제출 지문으로만 붙는다(begin-submission) — 여기서는 그 결과를 직접 넣는다.
        with db.get_connection() as conn:
            conn.execute(
                "UPDATE reference SET content_sha=?, content_bytes=3, registry_asset_id='client-registry', "
                "version_verified=1 WHERE id IN (SELECT reference_id FROM gen_reference WHERE generation_id=?)",
                ("a" * 64, source_id),
            )
        bundle = repo.export_bundle(gen_ids=[source_id])
        reference = bundle["generations"][0]["references"][0]
        self.assertEqual(
            (reference["content_sha"], reference["content_bytes"], reference["registry_asset_id"], reference["version_verified"]),
            ("a" * 64, 3, "client-registry", 1),
        )

        with db.get_connection() as conn:
            ref_id = conn.execute(
                "SELECT reference_id FROM gen_reference WHERE generation_id=?", (source_id,)
            ).fetchone()["reference_id"]
            conn.execute("DELETE FROM generation WHERE id=?", (source_id,))
            conn.execute("DELETE FROM reference WHERE id=?", (ref_id,))
        self.assertEqual(repo.import_bundle_payload(bundle, "me")["inserted"], 1)
        with db.get_connection() as conn:
            restored = conn.execute(
                "SELECT content_sha, content_bytes, registry_asset_id, version_verified FROM reference"
            ).fetchone()
        self.assertEqual(tuple(restored), ("a" * 64, 3, None, None))


if __name__ == "__main__":
    unittest.main()
