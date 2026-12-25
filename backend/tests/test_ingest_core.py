import unittest
from types import SimpleNamespace
from unittest import mock

from app.models import AccountReportIn, IngestIn, IngestMcpIn, IngestOut
from app.routers import ingest


class IngestCoreTests(unittest.TestCase):
    def test_duplicate_job_ids_in_one_payload_are_skipped(self):
        acc = {"email": "artist@example.com", "creator_uid": "user_artist"}
        jobs = [
            {
                "id": "job_1",
                "status": "completed",
                "result_url": "https://cdn.example.com/user_artist/result.mp4",
                "created_at": 1,
                "params": {"prompt": "a"},
            },
            {
                "id": "job_1",
                "status": "completed",
                "result_url": "https://cdn.example.com/user_artist/result.mp4",
                "created_at": 1,
                "params": {"prompt": "a"},
            },
        ]

        with (
            mock.patch.object(ingest, "AUTH_ENABLED", True),
            mock.patch.object(ingest.repo, "get_account", return_value=acc),
            # 배치 업서트(apply_synced_jobs) 경로 — 받은 잡 수만큼 inserted 로 응답하는 가짜.
            # dedup 이 제대로면 스테이징 1건만 넘어와 inserted=1 이어야 한다.
            mock.patch.object(
                ingest.repo,
                "apply_synced_jobs",
                side_effect=lambda staged, wid, **kwargs: {
                    "inserted": len(staged), "updated": 0, "unchanged": 0, "errors": 0,
                },
            ) as upsert,
            mock.patch.object(ingest.repo, "record_account_status") as record_status,
        ):
            out = ingest._ingest_core(acc, jobs, None, {"email": "artist@example.com"})

        self.assertEqual(out.inserted, 1)
        self.assertEqual(out.skipped, 1)
        self.assertEqual(upsert.call_count, 1)
        self.assertEqual(len(upsert.call_args[0][0]), 1)  # 중복 제거 후 1건만 배치로 전달
        record_status.assert_called_once()

    def test_authenticated_ingest_requires_account_and_keeps_unlinked_report_unlinked(self):
        acc = {"email": "artist@x.test", "creator_uid": "acct:artist@x.test"}
        with (
            mock.patch.object(ingest, "AUTH_ENABLED", True),
            mock.patch.object(ingest.repo, "get_account", side_effect=[None, acc]),
            mock.patch.object(ingest.repo, "apply_synced_jobs") as save,
            mock.patch.object(ingest.repo, "record_account_status"),
        ):
            with self.assertRaises(ingest.HTTPException) as denied:
                ingest._ingest_core(acc, [{"id": "job"}], None, {"email": acc["email"]})
            self.assertEqual(denied.exception.status_code, 401)
            save.assert_not_called()
            out = ingest._ingest_core(acc, [], None, {"email": acc["email"]})
            self.assertIsNone(out.linked_uid)

    def test_local_ingest_keeps_original_arguments(self):
        from app.repo import manage

        with (
            mock.patch.object(ingest, "AUTH_ENABLED", False),
            mock.patch.object(ingest, "MANAGE_ENABLED", True),
            mock.patch.object(ingest.active_account, "account_key", return_value=None),
            mock.patch.object(ingest, "graph_notes_owner", return_value="me"),
            mock.patch.object(ingest.repo, "apply_synced_jobs", return_value={"errors": 1}) as save,
            mock.patch.object(manage, "mark_ingested_dirty") as dirty,
        ):
            out = ingest._ingest_core({"email": "local"}, [{"id": "job"}], None, None)
        save.assert_called_once_with(mock.ANY, ingest.DEFAULT_WORKER_ID)
        dirty.assert_called_once_with(["job"], None)
        self.assertEqual((out.skipped, out.errors), (0, 1))

    def test_ingest_schedules_telemetry_without_synchronous_network_drain(self):
        expected = IngestOut(
            inserted=0, updated=0, unchanged=0, skipped=0, errors=0, linked_uid="u_me"
        )
        with (
            mock.patch.object(ingest, "MANAGE_ENABLED", True),
            mock.patch.object(ingest, "_agent_acc", return_value={"email": "me@example.com"}),
            mock.patch.object(ingest, "_ingest_core", return_value=expected),
            mock.patch.object(ingest, "schedule_telemetry_drain", return_value=True) as schedule,
        ):
            result = ingest.ingest(IngestIn(), SimpleNamespace())

        self.assertIs(result, expected)
        schedule.assert_called_once_with()

    def test_ingest_queues_account_reports_without_synchronous_proxy(self):
        from app.repo import manage

        expected = IngestOut(linked_uid="u_me")
        body = IngestIn(
            account_status={"email": "me@example.com", "credits": 10},
            account_transactions=[
                {
                    "created_at": "2026-08-16T01:00:00Z",
                    "credits": -2,
                    "action": "spend",
                    "display_name": "Model A",
                }
            ],
        )
        with (
            mock.patch.object(ingest, "MANAGE_ENABLED", True),
            mock.patch.object(ingest, "_agent_acc", return_value={"email": "me@example.com"}),
            mock.patch.object(ingest, "_ingest_core", return_value=expected),
            mock.patch.object(ingest._proxy, "proxying", return_value=True),
            mock.patch.object(ingest._proxy, "proxy_json") as proxy_json,
            mock.patch.object(manage, "record_transactions", return_value={"stored": 1, "rejected": 0}),
            mock.patch.object(
                manage,
                "queue_account_reports",
                return_value={"status": 1, "transactions": 1, "transactions_queued": True},
            ) as queue,
            mock.patch.object(ingest, "schedule_telemetry_drain", return_value=True) as schedule,
        ):
            result = ingest.ingest(body, SimpleNamespace())

        self.assertIs(result, expected)
        # 큐도 적재와 같은 신원 해석(owner 로 local↔실제 별칭)을 쓰도록 linked uid 를 함께 받는다
        queue.assert_called_once_with(
            body.account_status, body.account_transactions, "me@example.com", expected.linked_uid
        )
        proxy_json.assert_not_called()
        schedule.assert_called_once_with()

    def test_account_report_endpoint_acknowledges_only_after_both_writes(self):
        from app.repo import manage

        body = AccountReportIn(
            account_status={"email": "me@example.com", "credits": 10},
            account_transactions=[
                {
                    "created_at": "2026-08-16T01:00:00Z",
                    "credits": -2,
                    "action": "spend",
                    "display_name": "Model A",
                }
            ],
            creator_uid="u_me",
        )
        with (
            mock.patch.object(ingest, "MANAGE_ENABLED", True),
            mock.patch.object(ingest, "_agent_acc", return_value={"email": "me@example.com"}),
            mock.patch.object(ingest, "_ingest_core", return_value=IngestOut(linked_uid="u_me")) as core,
            mock.patch.object(
                manage,
                "record_transactions",
                return_value={"inserted": 1, "matched": 1, "stored": 1, "rejected": 0},
            ) as record,
        ):
            result = ingest.ingest_account_report(body, SimpleNamespace())

        self.assertTrue(result.accepted)
        self.assertEqual(result.transactions_inserted, 1)
        self.assertEqual(result.transactions_matched, 1)
        core.assert_called_once_with(
            {"email": "me@example.com"}, [], "u_me", body.account_status, notes=mock.ANY
        )
        record.assert_called_once_with("u_me", "me@example.com", body.account_transactions)

    def test_mcp_backfill_schedules_telemetry_without_synchronous_network_drain(self):
        expected = IngestOut(
            inserted=0, updated=0, unchanged=0, skipped=0, errors=0, linked_uid="u_me"
        )
        with (
            mock.patch.object(ingest, "MANAGE_ENABLED", True),
            mock.patch.object(ingest, "_agent_acc", return_value={"email": "me@example.com"}),
            mock.patch.object(ingest, "_ingest_core", return_value=expected),
            mock.patch.object(ingest, "schedule_telemetry_drain", return_value=True) as schedule,
        ):
            result = ingest.ingest_mcp(IngestMcpIn(), SimpleNamespace())

        self.assertIs(result, expected)
        schedule.assert_called_once_with()

    def test_ingest_keeps_entry_account_while_account_switches(self):
        # 적재 도중 다른 창이 계정을 바꿔도 신원 확인부터 노트 합치기까지 들어올 때의 계정 DB·uid 로(배포판 이후 검토 12-05 Codex)
        from app import active_account

        pointer = {"email": "a@example.com", "uid": "user_a"}
        seen = []

        def core(*args, **kwargs):
            pointer.update(email="b@example.com", uid="user_b")
            seen.append((active_account.account_key(), active_account.active_uid()))
            return IngestOut()

        for call in (
            lambda: ingest.ingest(IngestIn(), SimpleNamespace()),
            lambda: ingest.ingest_mcp(IngestMcpIn(), SimpleNamespace()),
        ):
            pointer.update(email="a@example.com", uid="user_a")
            with (
                mock.patch.object(active_account, "_read_pointer", lambda: pointer),
                mock.patch.object(ingest, "MANAGE_ENABLED", False),
                mock.patch.object(ingest, "_agent_acc", return_value={"email": "a@example.com"}),
                mock.patch.object(ingest, "_ingest_core", side_effect=core),
            ):
                call()

        self.assertEqual(seen, [("a@example.com", "user_a")] * 2)

    def test_mcp_backfill_preserves_job_workspace_and_falls_back_only_when_missing(self):
        items = [
            {
                "id": "job-own",
                "workspace": {"scope": "team", "id": "ws-old", "name": "OLD"},
            },
            {"id": "job-missing"},
            {
                "id": "job-broken",
                "workspace": {"scope": "team", "id": "", "name": "BROKEN"},
            },
        ]
        body = IngestMcpIn(
            items=items,
            workspace={"scope": "team", "id": "ws-current", "name": "CURRENT"},
        )
        expected = IngestOut(linked_uid="u_me")
        with (
            mock.patch.object(ingest, "MANAGE_ENABLED", False),
            mock.patch.object(
                ingest, "_agent_acc", return_value={"email": "me@example.com"}
            ),
            mock.patch.object(ingest, "_ingest_core", return_value=expected) as core,
        ):
            result = ingest.ingest_mcp(body, SimpleNamespace())

        self.assertIs(result, expected)
        jobs = core.call_args.args[1]
        workspaces = [ingest.cli_bridge.parse_job(job)["generation"] for job in jobs]
        self.assertEqual(
            (
                workspaces[0]["workspace_scope"],
                workspaces[0]["workspace_id"],
                workspaces[0]["workspace_name"],
            ),
            ("team", "ws-old", "OLD"),
        )
        self.assertEqual(
            (
                workspaces[1]["workspace_scope"],
                workspaces[1]["workspace_id"],
                workspaces[1]["workspace_name"],
            ),
            ("team", "ws-current", "CURRENT"),
        )
        self.assertEqual(
            (
                workspaces[2]["workspace_scope"],
                workspaces[2]["workspace_id"],
                workspaces[2]["workspace_name"],
            ),
            ("unknown", None, None),
        )


if __name__ == "__main__":
    unittest.main()
