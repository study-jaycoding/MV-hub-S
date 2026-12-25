"""캔버스 생성 연결의 재시작 복구·계정 격리·멱등 계약."""

from __future__ import annotations
from test_scene_notebook import restore_generation

import asyncio
import concurrent.futures
import os
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

from app import db, repo
from app.models import RegenerateIn
from app.usecases.gen_requests import (
    CanvasGenerationConflict,
    GenRequestCommand,
    repair_canvas_generation_links,
    submit_gen_request,
)


class CanvasGenerationRecoveryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.old_db = os.environ.get("CONTENT_HUB_DB")
        os.environ["CONTENT_HUB_DB"] = str(Path(self.tmp.name) / "content_hub.db")
        db.flush_pool()
        db.init_db()
        repo.ensure_default_worker()

    def tearDown(self):
        db.flush_pool()
        if self.old_db is None:
            os.environ.pop("CONTENT_HUB_DB", None)
        else:
            os.environ["CONTENT_HUB_DB"] = self.old_db
        db.flush_pool()
        self.tmp.cleanup()

    @staticmethod
    def _link(suffix: str = "a") -> dict[str, str]:
        return {
            "attempt_id": f"attempt_1234567890_{suffix}",
            "generation_id": f"generation_1234567890_{suffix}",
            "scene_id": "scene-a",
            "card_id": "card-a",
        }

    def _submit(self, link: dict[str, str]):
        command = GenRequestCommand(
            kind="create",
            email="artist@example.com",
            creator_uid="artist",
            worker_id="me",
            source_gen_id=None,
            # 실운영 제출은 라우터의 RL-04 가드를 지나 항상 워크스페이스가 확정돼 있다 —
            # repair 재큐잉도 그 전제를 검사하므로 픽스처도 확정 워크스페이스로 만든다.
            workspace={"scope": "team", "id": "ws-1", "name": "팀"},
            data={"prompt": "canvas", "model": "model", "params": {}},
            canvas_link=link,
        )
        with mock.patch("app.usecases.gen_requests.MANAGE_ENABLED", False), mock.patch(
            "app.usecases.gen_requests.agent_signals.signal"
        ), mock.patch(
            "app.usecases.gen_requests.journal_generation_event"
        ):
            return asyncio.run(submit_gen_request(command))

    def test_same_attempt_is_idempotent_and_uses_preallocated_generation_id(self):
        link = self._link()
        first = self._submit(link)
        second = self._submit(link)

        self.assertEqual(first["id"], link["generation_id"])
        self.assertEqual(second["id"], link["generation_id"])
        with db.get_connection() as conn:
            generation_count = conn.execute(
                "SELECT count(*) n FROM generation WHERE id=?", (link["generation_id"],)
            ).fetchone()["n"]
            request_count = conn.execute(
                "SELECT count(*) n FROM gen_request WHERE canvas_attempt_id=?",
                (link["attempt_id"],),
            ).fetchone()["n"]
        self.assertEqual((generation_count, request_count), (1, 1))

    def test_concurrent_same_attempt_creates_and_queues_exactly_once(self):
        link = self._link("concurrent")
        command = GenRequestCommand(
            kind="create",
            email="artist@example.com",
            creator_uid="artist",
            worker_id="me",
            source_gen_id=None,
            data={"prompt": "canvas", "model": "model", "params": {}},
            canvas_link=link,
        )
        original_create = repo.create_local_generation
        both_at_create = threading.Barrier(2)

        def synchronized_create(*args, **kwargs):
            both_at_create.wait(timeout=5)
            return original_create(*args, **kwargs)

        def submit():
            return asyncio.run(submit_gen_request(command))

        with mock.patch(
            "app.usecases.gen_requests.repo.create_local_generation",
            side_effect=synchronized_create,
        ), mock.patch(
            "app.usecases.gen_requests.MANAGE_ENABLED", False
        ), mock.patch(
            "app.usecases.gen_requests.agent_signals.signal"
        ) as signal, mock.patch(
            "app.usecases.gen_requests.journal_generation_event"
        ) as journal, concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda _index: submit(), range(2)))

        self.assertEqual([result["id"] for result in results], [link["generation_id"]] * 2)
        signal.assert_called_once_with("artist@example.com", "gen-request")
        journal.assert_called_once()
        with db.get_connection() as conn:
            counts = (
                conn.execute(
                    "SELECT count(*) n FROM generation WHERE id=?",
                    (link["generation_id"],),
                ).fetchone()["n"],
                conn.execute(
                    "SELECT count(*) n FROM gen_request WHERE canvas_attempt_id=?",
                    (link["attempt_id"],),
                ).fetchone()["n"],
            )
        self.assertEqual(counts, (1, 1))

    def test_direct_retry_finishes_preparing_reservation_after_crash_window(self):
        link = self._link("direct-retry")
        with mock.patch(
            "app.usecases.gen_requests.repo.activate_canvas_gen_request",
            side_effect=RuntimeError("simulated stop before activation"),
        ), self.assertRaisesRegex(RuntimeError, "simulated stop"):
            self._submit(link)

        with db.get_connection() as conn:
            before = conn.execute(
                "SELECT status FROM gen_request WHERE canvas_attempt_id=?",
                (link["attempt_id"],),
            ).fetchone()
        self.assertEqual(before["status"], "preparing")
        self.assertEqual(
            repo.claim_pending_requests("artist@example.com", 1, workspace_capable=True),
            [],
        )

        retried = self._submit(link)

        self.assertEqual(retried["id"], link["generation_id"])
        claimed = repo.claim_pending_requests(
            "artist@example.com", 1, workspace_capable=True
        )
        self.assertEqual([item["gen_id"] for item in claimed], [link["generation_id"]])

    def test_restart_repair_activates_preparing_request_only_when_placeholder_exists(self):
        link = self._link("restart-preparing")
        with mock.patch(
            "app.usecases.gen_requests.repo.activate_canvas_gen_request",
            side_effect=RuntimeError("simulated stop before activation"),
        ), self.assertRaises(RuntimeError):
            self._submit(link)

        self.assertEqual(
            repo.resolve_canvas_generation_links(
                "artist@example.com", [link["attempt_id"]]
            ),
            [],
        )
        self.assertEqual(repo.fail_orphaned_jobs(), 0)
        self.assertEqual(repo.get_generation(link["generation_id"])["status"], "pending")
        with mock.patch("app.usecases.gen_requests.agent_signals.signal") as signal:
            repaired = repair_canvas_generation_links(
                "artist@example.com", "artist", [link]
            )

        self.assertEqual(repaired[0]["generation_id"], link["generation_id"])
        self.assertEqual(repaired[0]["request_status"], "pending")
        signal.assert_called_once_with("artist@example.com", "gen-request")

    def test_repair_refuses_unknown_workspace_and_fails_placeholder(self):
        """RL-04 는 repair 재큐잉에도 적용 — unknown 워크스페이스 payload 를 pending 에
        넣으면 구 에이전트(claim 게이트가 team/personal 제외)가 이것만 골라 현재 CLI
        공간으로 실행해 오귀속 과금이 재현된다. 유령 placeholder 대신 명확한 실패로 종결."""
        link = self._link("unknown-ws")
        repo.create_local_generation(
            {"prompt": "legacy", "model": "model", "params": {}},
            "me",
            creator_uid="artist",
            generation_id=link["generation_id"],  # 워크스페이스 미기록(레거시 placeholder)
        )

        with mock.patch("app.usecases.gen_requests.agent_signals.signal") as signal:
            repaired = repair_canvas_generation_links(
                "artist@example.com", "artist", [link]
            )

        self.assertEqual(repaired, [])  # 요청행이 만들어지지 않음
        signal.assert_not_called()
        self.assertEqual(repo.claim_pending_requests("artist@example.com", 5), [])
        generation = repo.get_generation(link["generation_id"])
        self.assertEqual(generation["status"], "failed")
        self.assertIn("워크스페이스", generation["error"])
        # 같은 번호로 직접 재확인해도 실패한 placeholder는 재실행하지 않는다(라우터의 미표식 409).
        with self.assertRaises(CanvasGenerationConflict):
            self._submit(link)
        self.assertEqual(repo.claim_pending_requests("artist@example.com", 5), [])

    def test_regenerate_without_lineage_refuses_repair_and_retry(self):
        from app.usecases.gen_requests import _canvas_command_contract

        link = self._link("missing-parent")
        workspace = {"scope": "team", "id": "ws-1", "name": "팀"}
        data = {"prompt": "source", "model": "model", "params": {}}
        source = repo.create_local_generation(data, "me", creator_uid="artist", workspace=workspace)
        cmd = GenRequestCommand(
            kind="regenerate", email="artist@example.com", creator_uid="artist", worker_id="me",
            source_gen_id=source, workspace=workspace, regenerate=RegenerateIn(), canvas_link=link,
        )
        repo.reserve_canvas_gen_request(cmd.email, "artist", link["generation_id"], cmd.kind,
                                        link, _canvas_command_contract(cmd))
        # 같은 번호의 생성물은 있지만 원본에서 파생된 결과가 아니다.
        repo.create_local_generation(data, "me", creator_uid="artist", workspace=workspace,
                                     generation_id=link["generation_id"])
        with mock.patch("app.usecases.gen_requests.agent_signals.signal") as signal, mock.patch(
            "app.usecases.gen_requests.MANAGE_ENABLED", False
        ):
            self.assertEqual(repair_canvas_generation_links(cmd.email, "artist", [link]), [])
            with self.assertRaises(CanvasGenerationConflict):
                asyncio.run(submit_gen_request(cmd))
            signal.assert_not_called()

    def test_reservation_without_placeholder_is_not_exposed_and_expires(self):
        link = self._link("reservation-only")
        repo.reserve_canvas_gen_request(
            "artist@example.com",
            "artist",
            link["generation_id"],
            "create",
            link,
            {"kind": "create"},
        )

        self.assertEqual(
            repo.resolve_canvas_generation_links(
                "artist@example.com", [link["attempt_id"]]
            ),
            [],
        )
        with db.get_connection() as conn:
            conn.execute(
                "UPDATE gen_request SET created_at=datetime('now','-11 minutes') "
                "WHERE canvas_attempt_id=?",
                (link["attempt_id"],),
            )
        repo.resolve_canvas_generation_links(
            "artist@example.com", [link["attempt_id"]]
        )
        with db.get_connection() as conn:
            count = conn.execute(
                "SELECT count(*) n FROM gen_request WHERE canvas_attempt_id=?",
                (link["attempt_id"],),
            ).fetchone()["n"]
        self.assertEqual(count, 0)

    def test_same_attempt_with_changed_contract_is_rejected_without_new_generation(self):
        link = self._link("changed")
        self._submit(link)
        changed = GenRequestCommand(
            kind="create",
            email="artist@example.com",
            creator_uid="artist",
            worker_id="me",
            source_gen_id=None,
            data={"prompt": "different", "model": "model", "params": {}},
            canvas_link=link,
        )
        with mock.patch(
            "app.usecases.gen_requests.MANAGE_ENABLED", False
        ), self.assertRaises(CanvasGenerationConflict):
            asyncio.run(submit_gen_request(changed))

        with db.get_connection() as conn:
            self.assertEqual(
                conn.execute(
                    "SELECT count(*) n FROM generation WHERE id=?",
                    (link["generation_id"],),
                ).fetchone()["n"],
                1,
            )

    def test_restart_repair_rejects_completed_attempt_pointing_to_another_card(self):
        link = self._link("completed-mismatch")
        self._submit(link)
        mismatched = {
            **link,
            "generation_id": "generation_1234567890_other",
            "card_id": "card-other",
        }

        repaired = repo.repair_orphaned_canvas_generation(
            "artist@example.com",
            "artist",
            mismatched,
            {"prompt": "other", "model": "model", "params": {}},
        )

        self.assertFalse(repaired)
        self.assertIsNone(repo.get_generation(mismatched["generation_id"]))

    def test_late_regenerate_after_retry_activates_only_one_request(self):
        source_id = repo.create_local_generation(
            {"prompt": "source", "model": "model", "params": {}}, "me", creator_uid="artist"
        )
        link = self._link("late-regenerate")

        def submit():
            return asyncio.run(submit_gen_request(GenRequestCommand(
                kind="regenerate", email="artist@example.com", creator_uid="artist",
                worker_id="me", source_gen_id=source_id, regenerate=RegenerateIn(prompt="same"),
                canvas_link=dict(link),
            )))

        with mock.patch("app.usecases.gen_requests.MANAGE_ENABLED", False), mock.patch(
            "app.usecases.gen_requests.agent_signals.signal"
        ) as signal, mock.patch("app.usecases.gen_requests.journal_generation_event"):
            retried = submit()
            late_original = submit()
        self.assertEqual(retried["id"], link["generation_id"])
        self.assertEqual(late_original["id"], retried["id"])
        signal.assert_called_once()
        with db.get_connection() as conn:
            rows = conn.execute("SELECT gen_id, status FROM gen_request WHERE canvas_attempt_id=?",
                                (link["attempt_id"],)).fetchall()
            self.assertEqual([tuple(row) for row in rows], [(retried["id"], "pending")])
            self.assertEqual(conn.execute("SELECT count(*) FROM history WHERE parent_gen_id=?",
                                          (source_id,)).fetchone()[0], 1)

    def test_regenerate_retry_resumes_same_child_and_preserves_override(self):
        source_id = repo.create_local_generation(
            {"prompt": "source", "model": "model", "params": {}},
            "me",
            creator_uid="artist",
        )
        link = self._link("regenerate")
        command = GenRequestCommand(
            kind="regenerate",
            email="artist@example.com",
            creator_uid="artist",
            worker_id="me",
            source_gen_id=source_id,
            regenerate=RegenerateIn(prompt="changed"),
            canvas_link=link,
        )
        common = (
            mock.patch("app.usecases.gen_requests.MANAGE_ENABLED", False),
            mock.patch("app.usecases.gen_requests.agent_signals.signal"),
            mock.patch("app.usecases.gen_requests.journal_generation_event"),
        )
        with common[0], common[1], common[2], mock.patch(
            "app.usecases.gen_requests.repo.activate_canvas_gen_request",
            side_effect=RuntimeError("simulated stop"),
        ), self.assertRaises(RuntimeError):
            asyncio.run(submit_gen_request(command))
        with mock.patch(
            "app.usecases.gen_requests.MANAGE_ENABLED", False
        ), mock.patch(
            "app.usecases.gen_requests.agent_signals.signal"
        ), mock.patch(
            "app.usecases.gen_requests.journal_generation_event"
        ):
            retried = asyncio.run(submit_gen_request(command))

        self.assertEqual(retried["id"], link["generation_id"])
        self.assertEqual(retried["prompt"], "changed")
        with db.get_connection() as conn:
            self.assertEqual(
                conn.execute(
                    "SELECT count(*) n FROM history WHERE parent_gen_id=? AND child_gen_id=?",
                    (source_id, link["generation_id"]),
                ).fetchone()["n"],
                1,
            )

    def test_restart_repair_normalizes_kling_draft(self):
        source = repo.create_local_generation(
            {"prompt": "source", "model": "old-model", "params": {"resolution": "480p"}},
            "me", creator_uid="artist")
        link = self._link("kling-repair")
        contract = {
            "kind": "regenerate", "worker_id": "me", "source_gen_id": source,
            "workspace": {"scope": "unknown", "id": None, "name": None}, "create": None,
            "regenerate": RegenerateIn(model="kling_4_5_preview").model_dump(),
        }
        email = "artist@example.com"
        repo.reserve_canvas_gen_request(email, "artist", link["generation_id"], "regenerate", link, contract)
        repo.import_generation(source, "me", creator_uid="artist", generation_id=link["generation_id"],
                               workspace={"scope": "personal", "id": None, "name": None})
        with mock.patch("app.usecases.gen_requests.agent_signals.signal"):
            repair_canvas_generation_links(email, "artist", [link])
        claimed = repo.claim_pending_requests(email, 1, workspace_capable=True)[0]
        for data in (claimed, repo.get_generation(link["generation_id"])):
            self.assertEqual(data["model"], "kling_4_5_preview")
            self.assertEqual(data["params"], {"resolution": "480p", "draft": True})

    def test_restart_repair_applies_regenerate_options_missed_before_crash(self):
        source_id = repo.create_local_generation(
            {"prompt": "source", "model": "old-model", "params": {}},
            "me",
            creator_uid="artist",
        )
        link = self._link("regenerate-repair")
        contract = {
            "kind": "regenerate",
            "worker_id": "me",
            "source_gen_id": source_id,
            "workspace": {"scope": "unknown", "id": None, "name": None},
            "create": None,
            "regenerate": RegenerateIn(
                prompt="recovered prompt",
                model="new-model",
                color="#abcdef",
                auto_tags=["recovered"],
            ).model_dump(),
        }
        repo.reserve_canvas_gen_request(
            "artist@example.com",
            "artist",
            link["generation_id"],
            "regenerate",
            link,
            contract,
        )
        # import까지만 끝나고 override 직전에 프로세스가 종료된 상태를 재현한다.
        repo.import_generation(
            source_id,
            "me",
            creator_uid="artist",
            generation_id=link["generation_id"],
            workspace={"scope": "team", "id": "ws-1", "name": "팀"},
        )

        with mock.patch("app.usecases.gen_requests.agent_signals.signal"):
            repaired = repair_canvas_generation_links(
                "artist@example.com", "artist", [link]
            )

        self.assertEqual(repaired[0]["request_status"], "pending")
        generation = repo.get_generation(link["generation_id"])
        self.assertEqual(generation["prompt"], "recovered prompt")
        self.assertEqual(generation["model"], "new-model")
        self.assertEqual(generation["color"], "#abcdef")
        self.assertIn("recovered", generation["auto_tags"])
        claimed = repo.claim_pending_requests(
            "artist@example.com", 1, workspace_capable=True
        )[0]
        self.assertEqual(claimed["prompt"], "recovered prompt")
        self.assertEqual(claimed["model"], "new-model")

    def test_resolve_and_manual_candidates_are_account_scoped(self):
        linked = self._link("linked")
        self._submit(linked)
        old_id = repo.create_local_generation(
            {"prompt": "old", "model": "model", "params": {}},
            "me",
            creator_uid="artist",
        )
        repo.create_gen_request(
            "artist@example.com", "artist", old_id, "create", repo.gen_recipe(old_id)
        )

        self.assertEqual(
            repo.resolve_canvas_generation_links(
                "artist@example.com", [linked["attempt_id"]]
            )[0]["generation_id"],
            linked["generation_id"],
        )
        self.assertEqual(
            repo.resolve_canvas_generation_links(
                "other@example.com", [linked["attempt_id"]]
            ),
            [],
        )
        self.assertIn(old_id, repo.list_canvas_generation_candidates("artist@example.com"))
        self.assertNotIn(old_id, repo.list_canvas_generation_candidates("other@example.com"))
        # 카드 소속표에 이미 담긴 것은 후보에서 빠진다 — 씬 열 때 자동으로 합쳐지므로
        # 목록에 남으면 이미 잘 있는 생성물을 또 붙이게 된다.
        repo.sync_scene_card_links(
            "u-artist",
            [{"scene_id": "scene-a", "card_id": "card-a", "generation_id": old_id}],
            [],
         restore_generation=restore_generation())
        self.assertNotIn(
            old_id,
            repo.list_canvas_generation_candidates("artist@example.com", owner_uid="u-artist"),
        )
        # 다른 사람 소속표는 내 후보에 영향을 주지 않는다
        self.assertIn(
            old_id,
            repo.list_canvas_generation_candidates("artist@example.com", owner_uid="u-other"),
        )
        self.assertFalse(
            repo.claim_canvas_generation_candidate(
                "other@example.com", old_id, "scene-other", "card-other"
            )
        )
        self.assertTrue(
            repo.claim_canvas_generation_candidate(
                "artist@example.com", old_id, "scene-a", "card-a"
            )
        )
        self.assertFalse(
            repo.claim_canvas_generation_candidate(
                "artist@example.com", old_id, "scene-a", "card-a"
            )
        )

    def test_synced_candidate_without_request_is_owner_scoped_and_claimable(self):
        parsed = {
            "generation": {
                "id": "job-synced-claim",
                "prompt": "history result",
                "model": "model",
                "params": {"prompt": "history result"},
                "status": "done",
                "created_at": "2026-08-20T00:00:00Z",
                "sort_ts": 1_755_648_000.0,
                "creator_uid": "u-artist",
            },
            "asset": {
                "type": "image",
                "file_path": "https://cdn.example/job-synced-claim.png",
            },
            "references": [],
        }
        self.assertEqual(repo.upsert_synced_generation(parsed, "me"), "inserted")
        with db.get_connection() as conn:
            synced_id = conn.execute(
                "SELECT id FROM generation WHERE job_id='job-synced-claim'"
            ).fetchone()["id"]

        mine = repo.list_canvas_generation_candidates(
            "artist@example.com", owner_uid="u-artist", creator_uid="u-artist"
        )
        others = repo.list_canvas_generation_candidates(
            "other@example.com", owner_uid="u-other", creator_uid="u-other"
        )
        self.assertIn(synced_id, mine)
        self.assertNotIn(synced_id, others)
        self.assertFalse(
            repo.claim_canvas_generation_candidate(
                "other@example.com",
                synced_id,
                "scene-other",
                "card-other",
                owner_uid="u-other",
                creator_uid="u-other",
            )
        )
        self.assertTrue(
            repo.claim_canvas_generation_candidate(
                "artist@example.com",
                synced_id,
                "scene-a",
                "card-a",
                owner_uid="u-artist",
                creator_uid="u-artist",
            )
        )
        with db.get_connection() as conn:
            self.assertIsNone(
                conn.execute(
                    "SELECT id FROM gen_request WHERE gen_id=?", (synced_id,)
                ).fetchone()
            )
            link = conn.execute(
                "SELECT canvas_attempt_id FROM scene_card_generation "
                "WHERE owner_uid='u-artist' AND generation_id=?",
                (synced_id,),
            ).fetchone()
        self.assertTrue(link["canvas_attempt_id"].startswith("manual_"))
        self.assertNotIn(
            synced_id,
            repo.list_canvas_generation_candidates(
                "artist@example.com", owner_uid="u-artist", creator_uid="u-artist"
            ),
        )

    def test_card_history_merges_both_sources_and_keeps_removed_links(self):
        """지난 카드 소속 = 요청표 ∪ 소속표. 뺀 표시도 남긴다(서버는 '지금 붙었나'를 모른다).

        어느 한 줄기만 보면 빠지는 자리가 있다 — 수동으로 담은 synced 는 요청행이 없고,
        백필 전에 브라우저가 닫힌 캔버스 생성은 소속표에 없다.
        """
        linked = self._link("history")
        self._submit(linked)  # 요청표 줄기 — scene-a/card-a 가 요청에 박힌다

        parsed = {
            "generation": {
                "id": "job-history-synced",
                "prompt": "history only",
                "model": "model",
                "params": {"prompt": "history only"},
                "status": "done",
                "created_at": "2026-08-21T00:00:00Z",
                "sort_ts": 1_755_734_400.0,
                "creator_uid": "u-artist",
            },
            "asset": {
                "type": "image",
                "file_path": "https://cdn.example/job-history-synced.png",
            },
            "references": [],
        }
        self.assertEqual(repo.upsert_synced_generation(parsed, "me"), "inserted")
        with db.get_connection() as conn:
            synced_id = conn.execute(
                "SELECT id FROM generation WHERE job_id='job-history-synced'"
            ).fetchone()["id"]
        # 소속표 줄기 — 요청행을 만들지 않는 경로다(claim 이 scene_card_generation 에만 쓴다)
        self.assertTrue(
            repo.claim_canvas_generation_candidate(
                "artist@example.com",
                synced_id,
                "scene-b",
                "card-b",
                owner_uid="u-artist",
                creator_uid="u-artist",
            )
        )
        # comfy 교체로 뺀 소속 — removed_at 이 찍혀도 '있었다'는 사실은 남아야 한다
        repo.sync_scene_card_links(
            "u-artist",
            [],
            [
                {
                    "scene_id": "scene-c",
                    "card_id": "card-c",
                    "generation_id": linked["generation_id"],
                }
            ],
         restore_generation=restore_generation())

        def history(scene_id, scope="scene", email="artist@example.com", owner="u-artist"):
            page = repo.list_card_generation_history(email, owner, scene_id, scope=scope)
            return {
                (r["generation_id"], r["scene_id"], r["card_id"]) for r in page["links"]
            }

        # ★기본(scope="scene")은 이 캔버스만 — 인덱스를 타는 범위라 창이 즉시 뜬다.
        self.assertIn((linked["generation_id"], "scene-a", "card-a"), history("scene-a"))
        self.assertIn((synced_id, "scene-b", "card-b"), history("scene-b"))
        self.assertIn((linked["generation_id"], "scene-c", "card-c"), history("scene-c"))
        # 자기 캔버스 범위엔 다른 캔버스 것이 안 섞인다
        self.assertNotIn((synced_id, "scene-b", "card-b"), history("scene-a"))

        # scope="other" 는 그 캔버스를 뺀 나머지 — 눌렀을 때만 읽는 범위다
        other = history("scene-a", "other")
        self.assertIn((synced_id, "scene-b", "card-b"), other)
        self.assertIn((linked["generation_id"], "scene-c", "card-c"), other)
        self.assertNotIn((linked["generation_id"], "scene-a", "card-a"), other)

        # 씬을 안 주면 아무것도 돌려주지 않는다(라우터가 400 으로 막지만 여기서도 막는다)
        self.assertEqual(
            repo.list_card_generation_history("artist@example.com", "u-artist", ""),
            {"links": [], "next": None},
        )

        # 다른 계정·다른 소유자에게는 한 줄도 새지 않는다
        for scope in ("scene", "other"):
            self.assertEqual(
                history("scene-a", scope, "other@example.com", "u-other"), set()
            )

        # 휴지통에 간 생성물은 화면에 보여줄 게 없으므로 빠진다
        with db.get_connection() as conn:
            conn.execute(
                "UPDATE generation SET deleted_at=datetime('now') WHERE id=?",
                (synced_id,),
            )
        self.assertNotIn(
            synced_id, {row[0] for row in history("scene-b")}
        )

    def test_card_history_pages_with_cursor_so_old_rows_stay_reachable(self):
        """상한으로 끊지 않는다 — 최신 소속이 전부 붙어 있어도 오래된 것에 닿아야 한다.

        서버는 '지금 붙어 있나'를 모르므로 거르기는 클라 몫이다. 그래서 한 쪽을 꽉 채우면
        next 커서를 주고, 클라가 그걸로 이어 읽는다(코덱스 리뷰 P1).
        """
        made = []
        for index in range(7):
            gen_id = repo.create_local_generation(
                {"prompt": f"p{index}", "model": "m", "params": {}},
                "me",
                creator_uid="u-artist",
            )
            with db.get_connection() as conn:
                conn.execute(
                    "UPDATE generation SET sort_ts=? WHERE id=?",
                    (1_788_000_000.0 + index, gen_id),
                )
            made.append(gen_id)
        repo.sync_scene_card_links(
            "u-artist",
            [
                {"scene_id": "scene-p", "card_id": "card-p", "generation_id": gen_id}
                for gen_id in made
            ],
            [],
         restore_generation=restore_generation())

        seen = []
        cursor = None
        for _ in range(5):  # 쪽 크기 3 → 7건이면 3쪽이면 끝난다
            page = repo.list_card_generation_history(
                "artist@example.com", "u-artist", "scene-p", limit=3,
                cursor_ts=(cursor or {}).get("ts"),
                cursor_id=(cursor or {}).get("id", ""),
                cursor_scene=(cursor or {}).get("scene", ""),
                cursor_card=(cursor or {}).get("card", ""),
            )
            seen.extend(row["generation_id"] for row in page["links"])
            cursor = page["next"]
            if not cursor:
                break

        # 빠짐도 겹침도 없이 최신순 전부
        self.assertEqual(seen, list(reversed(made)))
        self.assertIsNone(cursor)

    def test_card_history_paging_keeps_every_membership_of_one_generation(self):
        """한 생성물이 여러 카드에 있으면 줄이 여럿이다 — 쪽 경계가 그중 하나를 삼키면 안 된다.

        커서를 (sort_ts, 생성물 id) 로만 잡으면 같은 키를 가진 나머지 소속이 **영구 누락**된다.
        하필 그 줄이 '이 카드에 있었음'이면 복구 목록에서 가장 중요한 항목이 사라진다
        (코덱스 재리뷰 P1). 커서는 (sort_ts, id, scene, card) 네 개여야 한다.
        """
        gen_id = repo.create_local_generation(
            {"prompt": "여러 카드", "model": "m", "params": {}},
            "me",
            creator_uid="u-artist",
        )
        with db.get_connection() as conn:
            conn.execute(
                "UPDATE generation SET sort_ts=? WHERE id=?", (1_788_000_500.0, gen_id)
            )
        cards = ["card-a", "card-b", "card-c", "card-d"]
        repo.sync_scene_card_links(
            "u-artist",
            [
                {"scene_id": "scene-m", "card_id": card, "generation_id": gen_id}
                for card in cards
            ],
            [],
         restore_generation=restore_generation())

        seen = []
        cursor = None
        for _ in range(6):  # 쪽 크기 2 → 4줄이면 2쪽 + 끝 확인
            page = repo.list_card_generation_history(
                "artist@example.com", "u-artist", "scene-m", limit=2,
                cursor_ts=(cursor or {}).get("ts"),
                cursor_id=(cursor or {}).get("id", ""),
                cursor_scene=(cursor or {}).get("scene", ""),
                cursor_card=(cursor or {}).get("card", ""),
            )
            seen.extend(row["card_id"] for row in page["links"])
            cursor = page["next"]
            if not cursor:
                break

        # 네 소속 전부 — 빠짐도 겹침도 없다
        self.assertEqual(sorted(seen), cards)

    def test_slow_cost_estimate_does_not_delay_generation_response(self):
        link = self._link("slow")

        # ★결정적 판정(플레이크 3회 관측 후 재작성): 벽시계(elapsed<0.10)는 전체 스위트
        # 부하에서 요청 경로 자체가 밀려 오탐했다 — '견적이 끝나기 전에 제출 응답이
        # 돌아왔다'를 이벤트로 직접 판정한다(계약 동일: 견적은 응답을 지연시키지 않는다).
        release_estimate = asyncio.Event()
        estimate_done = False

        async def scenario():
            command = GenRequestCommand(
                kind="create",
                email="artist@example.com",
                creator_uid="artist",
                worker_id="me",
                source_gen_id=None,
                data={"prompt": "canvas", "model": "model", "params": {}},
                canvas_link=link,
            )
            result = await submit_gen_request(command)
            returned_before_estimate = not estimate_done  # 응답 시점에 견적 미완료
            release_estimate.set()
            for _ in range(100):  # 백그라운드 견적·기록 완료 대기(결정적 드레인)
                if pm.call_count >= 2:
                    break
                await asyncio.sleep(0.01)
            return result, returned_before_estimate

        async def slow_estimate(*_args, **_kwargs):
            nonlocal estimate_done
            await release_estimate.wait()
            estimate_done = True
            return {"credits": 5}

        with mock.patch("app.usecases.gen_requests.MANAGE_ENABLED", True), mock.patch(
            "app.usecases.gen_requests.cli_bridge.cli_available", return_value=True
        ), mock.patch(
            "app.usecases.gen_requests.cli_bridge.estimate_cost", side_effect=slow_estimate
        ), mock.patch(
            "app.usecases.gen_requests.pm_best_effort"
        ) as pm, mock.patch(
            "app.usecases.gen_requests.agent_signals.signal"
        ), mock.patch(
            "app.usecases.gen_requests.journal_generation_event"
        ):
            result, returned_before_estimate = asyncio.run(scenario())

        self.assertEqual(result["id"], link["generation_id"])
        self.assertTrue(returned_before_estimate)  # 견적 완료 '전'에 응답 반환
        self.assertEqual(pm.call_count, 2)
        self.assertEqual(
            [call.kwargs["operation"] for call in pm.call_args_list],
            ["record_request", "record_request_estimate"],
        )

    def test_placeholder_only_crash_window_is_requeued_for_same_owner(self):
        link = self._link("orphan")
        repo.create_local_generation(
            {"prompt": "orphan", "model": "model", "params": {}},
            "me",
            creator_uid="artist",
            generation_id=link["generation_id"],
            workspace={"scope": "team", "id": "ws-1", "name": "팀"},
        )
        with mock.patch("app.usecases.gen_requests.agent_signals.signal") as signal:
            repaired = repair_canvas_generation_links(
                "artist@example.com", "artist", [link]
            )

        self.assertEqual(repaired[0]["generation_id"], link["generation_id"])
        signal.assert_called_once_with("artist@example.com", "gen-request")
        self.assertEqual(
            repo.claim_pending_requests(
                "artist@example.com", 1, workspace_capable=True
            )[0]["gen_id"],
            link["generation_id"],
        )

    def test_single_user_orphan_without_uid(self):
        email = "local"
        for known in (True, False):
            with self.subTest(known=known), mock.patch("app.usecases.gen_requests.agent_signals.signal") as signal:
                link = self._link(f"single-{known}")
                gid = link["generation_id"]
                if not known:
                    reservation = repo.reserve_canvas_gen_request(email, "", gid, "create", link, {})
                repo.create_local_generation({"prompt": "single", "model": "model"}, "me",
                                             creator_uid=None, generation_id=gid,
                                             workspace={"scope": "personal"} if known else None)
                self.assertIsNone(repo.get_generation(gid)["creator_uid"])
                repair_canvas_generation_links(email, None, [link])
                if known:
                    signal.assert_called_once_with(email, "gen-request")
                    self.assertEqual(repo.claim_pending_requests(email, 1, workspace_capable=True)[0]["gen_id"], gid)
                else:
                    signal.assert_not_called()
                    self.assertEqual(repo.get_generation(gid)["status"], "failed")
                    self.assertEqual(repo.get_gen_request(reservation["id"])["status"], "failed")

    def test_placeholder_only_repair_rejects_other_owner(self):
        link = self._link("foreign-orphan")
        repo.create_local_generation(
            {"prompt": "orphan", "model": "model", "params": {}},
            "me",
            creator_uid="artist",
            generation_id=link["generation_id"],
        )
        with mock.patch("app.usecases.gen_requests.agent_signals.signal") as signal:
            repaired = repair_canvas_generation_links(
                "other@example.com", "other-user", [link]
            )

        self.assertEqual(repaired, [])
        signal.assert_not_called()
        self.assertIsNone(repo.get_canvas_generation_link("other@example.com", link["attempt_id"]))
        self.assertEqual(repo.get_generation(link["generation_id"])["status"], "pending")

    def test_unknown_workspace_repair_preserves_non_orphans(self):
        email = "artist@example.com"
        for case in ("running", "job", "ordinary", "mismatch", "reserved", "deleted", "synced"):
            with self.subTest(case=case), mock.patch("app.usecases.gen_requests.agent_signals.signal") as signal:
                link = self._link(case)
                gid = link["generation_id"]
                if case in ("reserved", "mismatch"):
                    reservation = repo.reserve_canvas_gen_request(email, "artist", gid, "create", link, {})
                    if case == "mismatch":
                        link["card_id"] = "another"
                repo.create_local_generation({"prompt": "test"}, "me", creator_uid="artist", generation_id=gid)
                if case == "ordinary":
                    repo.create_gen_request(email, "artist", gid, "create", repo.gen_recipe(gid))
                status = "running" if case == "running" else "pending"
                with db.get_connection() as conn:
                    conn.execute("UPDATE generation SET status=?, job_id=?, deleted_at=?, origin=? WHERE id=?",
                                 (status, "paid" if case == "job" else None, "2026-01-01" if case == "deleted" else None,
                                  "synced" if case == "synced" else "local", gid))
                repair_canvas_generation_links(email, "artist", [link])
                signal.assert_not_called()
                with db.get_connection() as conn:
                    actual = conn.execute("SELECT status FROM generation WHERE id=?", (gid,)).fetchone()[0]
                self.assertEqual(actual, "failed" if case == "reserved" else status)
                if case in ("reserved", "mismatch"):
                    self.assertEqual(repo.get_gen_request(reservation["id"])["status"],
                                     "failed" if case == "reserved" else "preparing")


if __name__ == "__main__":
    unittest.main()
