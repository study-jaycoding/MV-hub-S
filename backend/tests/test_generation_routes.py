"""읽기 라우트 id 해석(ResolvedGen dependency) 특성화 — 로컬 id·서버 job_id 둘 다 같은 행으로 해석.

③ GenerationRef 정규화(routers/generation.py) 안전망: 히스토리/트리/메트릭 GET 이 gen_id 든 서버 job_id 든
같은 로컬 행을 찾고, 없는 id 는 (프록시 off 에서) 404 인지 고정. 팀 탭 카드(서버 job_id)로 열어도 빈 화면
안 나게 하는 resolve_and_get 계약을 라우트 레벨에서 검증.
"""

import os
import tempfile
import unittest
from unittest.mock import patch


class GenerationReadRouteTests(unittest.TestCase):
    def setUp(self):
        # ignore_cleanup_errors: Windows 에서 DB 풀 커넥션이 tmp 파일을 잠깐 잡고 있어도 tearDown 이 안 깨지게.
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.old_db = os.environ.get("CONTENT_HUB_DB")
        self.old_np = os.environ.get("CONTENT_HUB_NO_PROXY")
        os.environ["CONTENT_HUB_DB"] = os.path.join(self.tmp.name, "content_hub.db")
        os.environ["CONTENT_HUB_NO_PROXY"] = "1"  # 격리 — 운영 공유서버에 안 닿게
        from app import db, repo

        db.flush_pool()
        db.init_db()
        repo.ensure_default_worker()
        # 팀 탭 카드처럼 id != job_id 인 동기화 생성물 시드(로컬 id=loc1, 서버 앵커=srv1).
        with db.get_connection() as conn:
            for gid, jid, ts in (("loc1", "srv1", 3), ("par1", "par1", 2), ("mat1", "mat1", 1)):
                conn.execute(
                    "INSERT INTO generation(id, job_id, worker_id, creator_uid, prompt, model, status, created_at, sort_ts) "
                    "VALUES(?,?,'me','me','p','m','done','2026-01-01', ?)",
                    (gid, jid, ts),
                )
            conn.execute(
                "INSERT INTO history(parent_gen_id, child_gen_id, relation) VALUES('mat1','loc1','reference')"
            )
            conn.execute(
                "INSERT INTO workspace_registry(id,name) VALUES('ws-teatime','티타임')"
            )
        from fastapi.testclient import TestClient
        from app.main import app

        # AUTH off 모드는 main.py 미들웨어가 loopback(로컬) 요청만 허용 → TestClient client host 를 127.0.0.1 로.
        self.client = TestClient(app, client=("127.0.0.1", 50000))

    def tearDown(self):
        from app import db

        self.client.close()  # TestClient 의 app 커넥션 해제
        db.flush_pool()
        for k, v in (("CONTENT_HUB_DB", self.old_db), ("CONTENT_HUB_NO_PROXY", self.old_np)):
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        db.flush_pool()
        self.tmp.cleanup()

    def test_delete_keeps_missing_and_shared_responses(self):
        from fastapi import HTTPException
        from app import db
        from app.routers import generation

        self.assertEqual(self.client.delete("/api/generations/missing").json(), {"deleted": False})
        with patch.object(generation._proxy, "proxying", return_value=True):
            with self.assertRaises(HTTPException) as denied:
                generation.delete_generation("missing", None)
            self.assertEqual(denied.exception.status_code, 403)
        with db.get_connection() as conn:
            conn.execute("INSERT INTO share(id,generation_id,shared_by,visibility) VALUES('s','loc1','me','team')")
        with patch.object(generation, "require_edit_generation", side_effect=HTTPException(403)):
            self.assertEqual(self.client.delete("/api/generations/srv1").status_code, 403)
        response = self.client.delete("/api/generations/srv1")
        self.assertEqual(response.status_code, 409)
        self.assertIn("공유 해제(S)", response.json()["detail"])

    def test_history_tree_by_local_id(self):
        r = self.client.get("/api/generations/loc1/history-tree")
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json()["focus_id"], "loc1")

    def test_history_tree_by_server_job_id_resolves_same_row(self):
        # ★서버 job_id(srv1)로 열어도 로컬 행(loc1)으로 해석돼 같은 그래프(빈 화면 방지).
        r = self.client.get("/api/generations/srv1/history-tree")
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json()["focus_id"], "loc1")

    def test_history_by_local_and_server_id_same(self):
        a = self.client.get("/api/generations/loc1/history")
        b = self.client.get("/api/generations/srv1/history")
        self.assertEqual(a.status_code, 200)
        self.assertEqual(b.status_code, 200)
        self.assertEqual(a.json()["target"]["id"], b.json()["target"]["id"])

    def test_metrics_by_local_id(self):
        r = self.client.get("/api/generations/loc1/metrics")
        self.assertEqual(r.status_code, 200)  # 메트릭 없으면 {} 라도 200

    def test_metrics_by_server_job_id_same(self):
        # ★metrics 도 server job_id(srv1)로 열면 local(loc1)과 같은 결과 — ref.local_id 사용 회귀 방지.
        a = self.client.get("/api/generations/loc1/metrics")
        b = self.client.get("/api/generations/srv1/metrics")
        self.assertEqual(b.status_code, 200)
        self.assertEqual(a.json(), b.json())

    def test_missing_id_404_when_not_proxying(self):
        # 프록시 off(NO_PROXY) + 로컬에 없음 → 404(기존 동작 고정).
        r = self.client.get("/api/generations/nope/history-tree")
        self.assertEqual(r.status_code, 404)

    def test_generation_batch_returns_items_materials_and_missing(self):
        r = self.client.post(
            "/api/generations/batch",
            json={"gen_ids": ["loc1", "mat1", "nope", "loc1"]},
        )
        self.assertEqual(r.status_code, 200)
        data = r.json()
        self.assertEqual(set(data["items"]), {"loc1", "mat1"})
        self.assertEqual(data["materials"]["loc1"], ["mat1"])
        self.assertEqual(data["materials"]["mat1"], [])
        self.assertEqual(data["missing"], ["nope"])

    def test_generation_batch_resolves_server_job_id_and_keeps_request_key(self):
        r = self.client.post("/api/generations/batch", json={"gen_ids": ["srv1"]})

        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json()["items"]["srv1"]["id"], "loc1")
        self.assertEqual(r.json()["materials"]["srv1"], ["mat1"])

    def _batch_when_server_fails(self, error, allow_partial: bool):
        from app.routers import _proxy

        body = {"gen_ids": ["loc1", "team9"], **({"allow_partial": True} if allow_partial else {})}
        with patch.object(_proxy, "proxying", return_value=True), patch.object(_proxy, "proxy_json", side_effect=error):
            return self.client.post("/api/generations/batch", json=body)

    def test_generation_batch_partial_keeps_local_cards_when_server_is_down(self):
        # 2026-10-03: 팀 카드 하나 때문에 서버가 안 되면 내 로컬 카드 결과까지 502 로 버렸다(격리 재현 15초 뒤 502).
        from fastapi import HTTPException

        for code in (502, 503, 504):
            with self.subTest(code=code):
                r = self._batch_when_server_fails(HTTPException(code, "공유 서버 연결 실패"), allow_partial=True)
                self.assertEqual(r.status_code, 200)
                data = r.json()
                self.assertEqual(set(data["items"]), {"loc1"})
                self.assertEqual(data["unavailable"], ["team9"])
                self.assertEqual(data["missing"], [])  # 확인 못 한 것은 삭제가 아니다

    def test_generation_batch_without_opt_in_keeps_whole_failure(self):
        # 옛 화면·다른 소비자는 지금처럼 실패를 받아 자기 재시도·미확인 경로로 간다.
        from fastapi import HTTPException

        r = self._batch_when_server_fails(HTTPException(502, "x"), allow_partial=False)
        self.assertEqual(r.status_code, 502)

    def test_generation_batch_partial_does_not_hide_auth_or_server_errors(self):
        from fastapi import HTTPException

        for code in (401, 403, 500):
            with self.subTest(code=code):
                r = self._batch_when_server_fails(HTTPException(code, "x"), allow_partial=True)
                self.assertEqual(r.status_code, code)

    def test_generation_batch_rejects_unbounded_request(self):
        r = self.client.post(
            "/api/generations/batch",
            json={"gen_ids": [f"g{i}" for i in range(501)]},
        )
        self.assertEqual(r.status_code, 413)

    def test_color_write_batch_resolves_ids_and_reports_missing(self):
        from app import repo

        r = self.client.put(
            "/api/generations/colors/batch",
            json={
                "items": [
                    {"id": "srv1", "color": "red"},
                    {"id": "par1", "color": "blue"},
                    {"id": "missing", "color": "green"},
                ]
            },
        )

        self.assertEqual(r.status_code, 200)
        self.assertEqual(
            r.json(),
            {"succeeded": ["srv1", "par1"], "failed": ["missing"]},
        )
        self.assertEqual(repo.get_generation("loc1")["color"], "red")
        self.assertEqual(repo.get_generation("par1")["color"], "blue")

    def test_tag_write_batch_commits_all_local_rows(self):
        from app import repo

        r = self.client.put(
            "/api/generations/tags/batch",
            json={
                "items": [
                    {"id": "srv1", "tags": ["hero"]},
                    {"id": "par1", "tags": ["parent"]},
                ],
                "auto": False,
            },
        )

        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json()["failed"], [])
        self.assertEqual(repo.get_generation("loc1")["tags"], ["hero"])
        self.assertEqual(repo.get_generation("par1")["tags"], ["parent"])

    def test_workspace_command_assigns_and_removes_without_creating_tags(self):
        from app import db, repo

        repo.set_tags("loc1", ["keep-tag"])
        assigned = self.client.put(
            "/api/generations/workspace/batch",
            json={
                "generation_ids": ["srv1", "par1"],
                "operation": "assign",
                "workspace_name": "티타임",
            },
        )
        self.assertEqual(assigned.status_code, 200, assigned.text)
        self.assertEqual(assigned.json()["changed"], ["srv1", "par1"])
        for gen_id in ("loc1", "par1"):
            generation = repo.get_generation(gen_id)
            self.assertEqual(generation["workspace_id"], "ws-teatime")
        self.assertEqual(repo.get_generation("loc1")["tags"], ["keep-tag"])
        with db.get_connection() as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM auto_tag").fetchone()[0], 0)
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM tag WHERE name='티타임'").fetchone()[0], 0)

        removed = self.client.put(
            "/api/generations/workspace/batch",
            json={
                "generation_ids": ["loc1", "par1"],
                "operation": "remove",
                "workspace_name": "티타임",
            },
        )
        self.assertEqual(removed.status_code, 200, removed.text)
        for gen_id in ("loc1", "par1"):
            generation = repo.get_generation(gen_id)
            self.assertEqual(generation["workspace_scope"], "personal")
            self.assertIsNone(generation["workspace_id"])

    def test_workspace_command_uses_exact_id_when_names_are_duplicated(self):
        from app import db, repo

        with db.get_connection() as conn:
            conn.execute(
                "INSERT INTO workspace_registry(id,name) VALUES('ws-teatime-other','티타임')"
            )
        response = self.client.put(
            "/api/generations/workspace/batch",
            json={
                "generation_ids": ["loc1"],
                "operation": "assign",
                "workspace_id": "ws-teatime-other",
                "workspace_name": "티타임",
            },
        )

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["workspace"]["id"], "ws-teatime-other")
        self.assertEqual(repo.get_generation("loc1")["workspace_id"], "ws-teatime-other")

    def test_workspace_command_rejects_unavailable_id_without_falling_back_to_name(self):
        from app import repo

        response = self.client.put(
            "/api/generations/workspace/batch",
            json={
                "generation_ids": ["loc1"],
                "operation": "assign",
                "workspace_id": "ws-not-available",
                "workspace_name": "티타임",
            },
        )

        self.assertEqual(response.status_code, 404, response.text)
        self.assertIn("접근 가능한", response.json()["detail"])
        self.assertIsNone(repo.get_generation("loc1")["workspace_id"])

    def test_workspace_command_keeps_legacy_name_ambiguity_safe(self):
        from app import db, repo

        with db.get_connection() as conn:
            conn.execute(
                "INSERT INTO workspace_registry(id,name) VALUES('ws-teatime-other','티타임')"
            )
        response = self.client.put(
            "/api/generations/workspace/batch",
            json={
                "generation_ids": ["loc1"],
                "operation": "assign",
                "workspace_name": "티타임",
            },
        )

        self.assertEqual(response.status_code, 409, response.text)
        self.assertIn("여러 개", response.json()["detail"])
        self.assertIsNone(repo.get_generation("loc1")["workspace_id"])

    def test_workspace_resolve_proxy_rejects_different_id_from_legacy_server(self):
        from app.routers import generation

        with (
            patch.object(generation._proxy, "proxying", return_value=True),
            patch.object(
                generation._proxy,
                "proxy_json",
                return_value={"id": "ws-name-match-but-different", "name": "티타임"},
            ),
        ):
            response = self.client.get(
                "/api/workspaces/resolve",
                params={"workspace_id": "ws-teatime", "name": "티타임"},
            )

        self.assertEqual(response.status_code, 409, response.text)
        self.assertIn("서버를 먼저 업데이트", response.json()["detail"])

    def test_workspace_resolve_requires_id_or_name(self):
        response = self.client.get("/api/workspaces/resolve")

        self.assertEqual(response.status_code, 422, response.text)
        self.assertIn("워크스페이스를 선택", response.json()["detail"])

    def test_available_workspaces_lists_registered_names_for_picker(self):
        response = self.client.get("/api/workspaces/available")

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(
            response.json(),
            {"workspaces": [{"id": "ws-teatime", "name": "티타임"}]},
        )

    def test_workspace_command_rejects_unknown_name_and_keeps_all_rows(self):
        from app import repo

        response = self.client.put(
            "/api/generations/workspace/batch",
            json={
                "generation_ids": ["loc1", "par1"],
                "operation": "assign",
                "workspace_name": "없는곳",
            },
        )
        self.assertEqual(response.status_code, 404)
        self.assertIn("존재하지 않습니다", response.json()["detail"])
        self.assertIsNone(repo.get_generation("loc1")["workspace_id"])
        self.assertIsNone(repo.get_generation("par1")["workspace_id"])

    def test_workspace_command_is_atomic_when_one_generation_is_missing(self):
        from app import repo

        response = self.client.put(
            "/api/generations/workspace/batch",
            json={
                "generation_ids": ["loc1", "missing"],
                "operation": "assign",
                "workspace_name": "티타임",
            },
        )
        self.assertEqual(response.status_code, 404)
        self.assertIsNone(repo.get_generation("loc1")["workspace_id"])

    def test_workspace_command_rehomes_project_on_conflict(self):
        # 새 계약(Jay): #+ 는 프로젝트도 함께 옮긴다. 대상 워크스페이스에 프로젝트가 없으면
        # 다른 워크스페이스 프로젝트 소속만 해제(미분류)하고 도장을 적용한다 — 예전 409 거부 폐기.
        from app import db, repo

        with db.get_connection() as conn:
            conn.execute(
                "INSERT INTO project(id,name,kind,workspace_scope,workspace_id,workspace_name) "
                "VALUES('p-other','Other','team','team','ws-other','OTHER')"
            )
            conn.execute("UPDATE generation SET project_id='p-other' WHERE id='loc1'")
        response = self.client.put(
            "/api/generations/workspace/batch",
            json={
                "generation_ids": ["loc1"],
                "operation": "assign",
                "workspace_name": "티타임",
            },
        )
        self.assertEqual(response.status_code, 200, response.text)
        self.assertIsNone(response.json()["project"])  # 티타임엔 프로젝트가 없어 자동 배정 없음
        after = repo.get_generation("loc1")
        self.assertEqual(after["workspace_id"], "ws-teatime")
        self.assertIsNone(after["project_id"])

    def test_shared_workspace_command_does_not_change_local_when_server_fails(self):
        from fastapi import HTTPException
        from app import db, repo
        from app.routers import generation

        with db.get_connection() as conn:
            conn.execute(
                "INSERT INTO share(id,generation_id,shared_by,visibility) "
                "VALUES('share-loc1','loc1','me','team')"
            )
        with (
            patch.object(generation._proxy, "proxying", return_value=True),
            patch.object(
                generation,
                "_resolve_workspace_target",
                return_value={"id": "ws-teatime", "name": "티타임"},
            ),
            patch.object(generation, "_my_uid", return_value="me"),
            patch.object(
                generation._proxy,
                "proxy_json",
                side_effect=HTTPException(status_code=502, detail="server down"),
            ),
        ):
            response = self.client.put(
                "/api/generations/workspace/batch",
                json={
                    "generation_ids": ["loc1"],
                    "operation": "assign",
                    "workspace_name": "티타임",
                },
            )
        self.assertEqual(response.status_code, 502)
        self.assertIsNone(repo.get_generation("loc1")["workspace_id"])

    def test_super_admin_can_move_foreign_generation_without_changing_creator(self):
        """팀 서버의 권한 라우트만 소유권 제한을 풀고 작성자는 그대로 보존한다."""
        from app import db, repo
        from app.routers import generation

        with db.get_connection() as conn:
            conn.execute(
                "INSERT INTO generation"
                "(id,job_id,worker_id,creator_uid,prompt,model,status,created_at,sort_ts) "
                "VALUES('foreign1','foreign-job','me','other','p','m','done','2026-01-01',4)"
            )
            conn.execute(
                "INSERT INTO share(id,generation_id,shared_by,visibility) "
                "VALUES('share-foreign1','foreign1','me','team')"
            )

        with patch.object(generation, "_my_uid", return_value="admin-uid"):
            denied = self.client.put(
                "/api/generations/workspace/team-batch",
                json={
                    "generation_ids": ["foreign-job"],
                    "operation": "assign",
                    "workspace_name": "티타임",
                },
            )
        self.assertEqual(denied.status_code, 403, denied.text)

        with (
            patch.object(generation, "_my_uid", return_value="admin-uid"),
            patch.object(
                generation,
                "require_super_admin_workspace",
                return_value={"j": "super-session-1"},
            ),
        ):
            changed = self.client.put(
                "/api/generations/workspace/team-batch",
                json={
                    "generation_ids": ["foreign-job"],
                    "operation": "assign",
                    "workspace_name": "티타임",
                },
            )

        self.assertEqual(changed.status_code, 200, changed.text)
        self.assertEqual(changed.json()["changed"], ["foreign-job"])
        after = repo.get_generation("foreign1")
        self.assertEqual(after["creator_uid"], "other")
        self.assertEqual(after["workspace_id"], "ws-teatime")

        # 슈퍼 관리자가 옮긴 뒤에도 원 작성자는 별도 권한 없이 자기 카드를 다시 옮길 수 있다.
        with patch.object(generation, "_my_uid", return_value="other"):
            owner_change = self.client.put(
                "/api/generations/workspace/batch",
                json={
                    "generation_ids": ["foreign-job"],
                    "operation": "remove",
                    "workspace_name": "티타임",
                },
            )
        self.assertEqual(owner_change.status_code, 200, owner_change.text)
        self.assertEqual(repo.get_generation("foreign1")["creator_uid"], "other")
        self.assertEqual(repo.get_generation("foreign1")["workspace_scope"], "personal")

        audit = repo.list_audit_events(limit=1)[0]
        self.assertEqual(audit["action"], "generation.workspace_super_admin_changed")
        self.assertTrue(audit["details"]["creator_unchanged"])

    def test_team_workspace_command_forwards_scoped_token_without_local_mutation(self):
        from app.routers import generation

        remote_result = {
            "workspace": {"id": "ws-teatime", "name": "티타임"},
            "operation": "assign",
            "changed": ["foreign-job"],
            "unchanged": [],
            "project": None,
            "updates": [],
        }
        with (
            patch.object(generation._proxy, "proxying", return_value=True),
            patch.object(
                generation,
                "_resolve_workspace_target",
                return_value={"id": "ws-teatime", "name": "티타임"},
            ),
            patch.object(
                generation._proxy,
                "proxy_json",
                return_value=remote_result,
            ) as forwarded,
        ):
            response = self.client.put(
                "/api/generations/workspace/team-batch",
                json={
                    "generation_ids": ["foreign-job"],
                    "operation": "assign",
                    "workspace_name": "티타임",
                },
            )

        self.assertEqual(response.status_code, 200, response.text)
        self.assertTrue(forwarded.call_args.kwargs["use_super_admin"])
        self.assertEqual(
            forwarded.call_args.kwargs["body"]["generation_ids"], ["foreign-job"]
        )

    # ── write 라우트(add/remove/derive)도 서버 job_id → 로컬 행 해석(ref.local_id) ──
    def test_add_history_via_server_job_id_targets_local_row(self):
        r = self.client.post(
            "/api/generations/srv1/history", json={"parent_gen_id": "par1", "relation": "derived"}
        )
        self.assertEqual(r.status_code, 201)
        # 서버 job_id 로 연결했지만 엣지는 로컬 행(loc1)에 달려야 — loc1 조상에 par1.
        h = self.client.get("/api/generations/loc1/history")
        self.assertIn("par1", [a["id"] for a in h.json()["ancestors"]])

    def test_remove_history_via_server_job_id(self):
        self.client.post(
            "/api/generations/srv1/history", json={"parent_gen_id": "par1", "relation": "derived"}
        )
        r = self.client.delete("/api/generations/srv1/history/par1")
        self.assertEqual(r.status_code, 200)
        h = self.client.get("/api/generations/loc1/history")
        self.assertEqual([a["id"] for a in h.json()["ancestors"]], [])

    def test_derive_from_via_server_job_id(self):
        r = self.client.post("/api/generations/srv1/derive-from", json={"parent_ids": ["par1"]})
        self.assertEqual(r.status_code, 200)
        self.assertIn("par1", [a["id"] for a in r.json()["ancestors"]])


class WorkspaceBatchResponseContractTests(GenerationReadRouteTests):
    """workspace/batch 응답(updates) 배치화 계약 — 단건 재조회(N+1) 없이 종전과 동일 payload."""

    def _put_batch(self, generation_ids):
        return self.client.put(
            "/api/generations/workspace/batch",
            json={
                "generation_ids": generation_ids,
                "operation": "assign",
                "workspace_name": "티타임",
            },
        )

    def test_updates_are_batch_fetched_without_per_item_get(self):
        from app import repo
        from app.routers import generation as generation_router

        with (
            patch.object(
                generation_router.repo, "get_generation", wraps=repo.get_generation
            ) as single,
            patch.object(
                generation_router.repo,
                "get_generations_batch",
                wraps=repo.get_generations_batch,
            ) as batched,
        ):
            r = self._put_batch(["srv1", "par1", "mat1"])

        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(single.call_count, 0)  # 항목별 단건 재조회 없음
        self.assertEqual(batched.call_count, 1)  # 응답 재조회는 한 번의 배치 호출

    def test_updates_keep_requested_ids_order_and_payload_equality(self):
        from app import repo

        # 같은 행을 서버 job_id(srv1)와 로컬 PK(loc1) 로 함께, 중복도 섞는다.
        r = self._put_batch(["srv1", "par1", "loc1", "par1"])
        self.assertEqual(r.status_code, 200, r.text)
        updates = r.json()["updates"]
        # requested_id 는 요청 표기 그대로, resolved 순서 보존. 완전 중복 표기("par1" 2회)는
        # resolve 단계가 dedupe 하는 기존 동작이고, 같은 행의 다른 표기(srv1·loc1)는 둘 다 남는다.
        self.assertEqual(
            [u["requested_id"] for u in updates], ["srv1", "par1", "loc1"]
        )
        for update in updates:
            local_id = update["generation"]["id"]
            oracle = repo.get_generation(local_id)
            self.assertEqual(update["generation"], oracle)  # 단건 직렬화와 완전 동등
        # 별칭 srv1 과 PK loc1 은 같은 로컬 행을 가리킨다.
        by_requested = {u["requested_id"]: u["generation"]["id"] for u in updates}
        self.assertEqual(by_requested["srv1"], "loc1")
        self.assertEqual(by_requested["loc1"], "loc1")

    def test_missing_id_still_rejects_whole_batch(self):
        r = self._put_batch(["loc1", "nope"])
        self.assertEqual(r.status_code, 404)

    def test_trashed_row_rejects_whole_batch_with_404(self):
        from app import repo

        repo.delete_generation("par1")
        r = self._put_batch(["loc1", "par1"])
        # 배치화 전후 동일 실측 계약: 휴지통 행이 섞이면 resolve 단계가 부재로 취급해
        # 전체 404("생성물을 찾을 수 없습니다"), 부분 적용 없음.
        self.assertEqual(r.status_code, 404)
        self.assertIn("par1", r.json()["detail"])
        self.assertIsNone(repo.get_generation("loc1").get("workspace_id"))

    def test_changed_and_unchanged_mix_reports_both_with_full_updates(self):
        # 같은 값 재적용(unchanged)과 실제 변경(changed)이 섞여도 updates 는 둘 다 담는다.
        first = self._put_batch(["loc1"])
        self.assertEqual(first.status_code, 200)
        second = self._put_batch(["loc1", "par1"])
        self.assertEqual(second.status_code, 200)
        data = second.json()
        self.assertEqual(data["unchanged"], ["loc1"])
        self.assertEqual(data["changed"], ["par1"])
        self.assertEqual([u["requested_id"] for u in data["updates"]], ["loc1", "par1"])


if __name__ == "__main__":
    unittest.main()
