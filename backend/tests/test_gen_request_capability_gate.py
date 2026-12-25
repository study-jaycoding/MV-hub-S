"""혼합 배포에서 도장 능력 없는 에이전트에 유료 생성 claim을 주지 않는 계약."""

from __future__ import annotations

import asyncio
import json
import os
import tempfile
from pathlib import Path
from unittest.mock import AsyncMock, patch

import pytest
from fastapi import HTTPException, Request, Response

from app import db, repo
from app.models import CanvasManualClaimIn
from app.routers import gen_requests as gen_requests_router, ingest
from app.services.agent_signals import AgentSignals


_MISSING_REFERENCES = object()


def test_hf_telemetry_task_does_not_inherit_claim_pin(monkeypatch):
    from app.routers import _telemetry

    router = gen_requests_router
    active = router.active_account
    email = "worker@example.com"
    monkeypatch.setattr(router, "AUTH_ENABLED", False)
    monkeypatch.setattr(active.config, "AUTH_ENABLED", False)
    monkeypatch.setattr(active, "capture_account_pin", lambda: (email, "worker"))
    monkeypatch.setattr(active, "_read_pointer", lambda: None)
    monkeypatch.setattr(router, "_require_account", lambda _: {"email": email})
    monkeypatch.setattr(router, "update_in_progress", lambda: False)
    monkeypatch.setattr(router, "_require_generation_deployment_open", AsyncMock())
    monkeypatch.setattr(router, "claim_gen_requests", AsyncMock(return_value=[{"id": "rid"}]))
    monkeypatch.setattr(_telemetry, "MANAGE_ENABLED", True)
    monkeypatch.setattr(_telemetry, "_scheduler_loop", None)
    monkeypatch.setattr(_telemetry, "_drain_task", None)
    monkeypatch.setattr(_telemetry, "_drain_version", 0)
    monkeypatch.setattr(_telemetry, "_DEBOUNCE_SECONDS", 0)
    observed = []
    monkeypatch.setattr(_telemetry, "drain_telemetry", lambda: observed.append(active.account_key()))

    async def run():
        request = Request({"type": "http", "headers": [(b"x-mvhub-hf-email", email.encode())]})
        assert await router.pending_gen_requests(request, capability="submission-stage", agent_id="agent")
        await _telemetry._drain_task

    asyncio.run(run())
    assert observed == [None]


class TestGenRequestCapabilityGate:
    @pytest.mark.parametrize("model", ["seed_audio", "elevenlabs_v4", "elevenlabs_v4_turbo", "qwen_audio_tts"])
    @pytest.mark.parametrize("marked", [False, True])
    def test_audio_models_gate_list_claim_and_begin(self, model, marked):
        payload = {"model": model, "prompt": "test", "params": {}}
        if marked:
            payload["media_protocol"] = "audio-models-v1"
        gen_id = repo.create_local_generation(payload, "me", creator_uid="creator-1")
        rid = repo.create_gen_request("worker@example.com", "creator-1", gen_id, "create", payload)
        old_caps = "workspace,submission-stage,asset-content,media-v2"
        with patch.object(gen_requests_router, "_require_account", return_value=self.account), patch.object(
            gen_requests_router, "realtime_scope", return_value="acct:worker@example.com"
        ), patch.object(gen_requests_router, "schedule_telemetry_drain"), patch.object(
            gen_requests_router.manager, "broadcast", new_callable=AsyncMock
        ):
            assert asyncio.run(gen_requests_router.pending_gen_requests_exist(object(), capability=old_caps, agent_id="old")) == {"pending": False}
            assert asyncio.run(gen_requests_router.pending_gen_requests(self.agent_request, capability=old_caps, agent_id="old")) == []
            with pytest.raises(HTTPException) as error:
                asyncio.run(gen_requests_router.begin_gen_request_submission(rid, self.agent_request, agent_id="old", capability=old_caps))
            assert error.value.status_code == 409
            assert repo.get_gen_request(rid)["status"] == "pending"
            new_caps = old_caps + ",audio-models-v1"
            assert asyncio.run(gen_requests_router.pending_gen_requests_exist(object(), capability=new_caps, agent_id="new")) == {"pending": True}
            claimed = asyncio.run(gen_requests_router.pending_gen_requests(self.agent_request, capability=new_caps, agent_id="new"))
            assert [item["id"] for item in claimed] == [rid]
            assert asyncio.run(gen_requests_router.begin_gen_request_submission(rid, self.agent_request, agent_id="new", capability=new_caps))["applied"] is True

    @pytest.mark.parametrize("model", ["voice_change", "dubbing"])
    @pytest.mark.parametrize("marked", [False, True])
    def test_video_voice_gate_list_claim_and_begin(self, model, marked):
        # 2-A 오디오 표시는 있어도 2-B 표시가 없는 에이전트는 못 받는다 — 기존 선언은 유지하고 새 표시를 더한다.
        payload = {"model": model, "prompt": "", "params": {}}
        if marked:
            payload["media_protocol"] = "video-voice-v1"
        gen_id = repo.create_local_generation(payload, "me", creator_uid="creator-1")
        rid = repo.create_gen_request("worker@example.com", "creator-1", gen_id, "create", payload)
        old_caps = "workspace,submission-stage,asset-content,media-v2,audio-models-v1"
        with patch.object(gen_requests_router, "_require_account", return_value=self.account), patch.object(
            gen_requests_router, "realtime_scope", return_value="acct:worker@example.com"
        ), patch.object(gen_requests_router, "schedule_telemetry_drain"), patch.object(
            gen_requests_router.manager, "broadcast", new_callable=AsyncMock
        ):
            assert asyncio.run(gen_requests_router.pending_gen_requests_exist(object(), capability=old_caps, agent_id="old")) == {"pending": False}
            assert asyncio.run(gen_requests_router.pending_gen_requests(self.agent_request, capability=old_caps, agent_id="old")) == []
            with pytest.raises(HTTPException) as error:
                asyncio.run(gen_requests_router.begin_gen_request_submission(rid, self.agent_request, agent_id="old", capability=old_caps))
            assert error.value.status_code == 409
            assert repo.get_gen_request(rid)["status"] == "pending"
            new_caps = old_caps + ",video-voice-v1"
            assert asyncio.run(gen_requests_router.pending_gen_requests_exist(object(), capability=new_caps, agent_id="new")) == {"pending": True}
            claimed = asyncio.run(gen_requests_router.pending_gen_requests(self.agent_request, capability=new_caps, agent_id="new"))
            assert [item["id"] for item in claimed] == [rid]
            assert asyncio.run(gen_requests_router.begin_gen_request_submission(rid, self.agent_request, agent_id="new", capability=new_caps))["applied"] is True

    def setup_method(self):
        self.temp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.old_db = os.environ.get("CONTENT_HUB_DB")
        os.environ["CONTENT_HUB_DB"] = str(Path(self.temp.name) / "content_hub.db")
        db.flush_pool()
        db.init_db()
        repo.ensure_default_worker()
        gen_requests_router._agent_update_notice_at.clear()
        self.account = {
            "email": "worker@example.com",
            "creator_uid": "creator-1",
        }
        self.agent_request = Request({"type": "http", "headers": [(b"x-mvhub-hf-email", self.account["email"].encode())]})

    def teardown_method(self):
        gen_requests_router._agent_update_notice_at.clear()
        db.flush_pool()
        if self.old_db is None:
            os.environ.pop("CONTENT_HUB_DB", None)
        else:
            os.environ["CONTENT_HUB_DB"] = self.old_db
        db.flush_pool()
        self.temp.cleanup()

    @staticmethod
    def _request(workspace: dict | None = None, *, asset_content_protocol: int | None = None,
                 references=_MISSING_REFERENCES) -> tuple[str, str]:
        payload = {"model": "model", "prompt": "gate test", "params": {}}
        if references is not _MISSING_REFERENCES:
            payload["references"] = references
        if workspace is not None:
            payload["workspace"] = workspace
        if asset_content_protocol is not None:
            payload["asset_content_protocol"] = asset_content_protocol
        gen_id = repo.create_local_generation(
            payload,
            "me",
            creator_uid="creator-1",
            workspace=workspace,
        )
        rid = repo.create_gen_request(
            "worker@example.com",
            "creator-1",
            gen_id,
            "create",
            payload,
        )
        return rid, gen_id

    @pytest.mark.parametrize("auth", [True, False])
    @pytest.mark.parametrize("email,reason", [(b"other@example.com", "mismatch"), (b"", "unknown"), (None, "unknown")])
    def test_hf_mismatch_or_unknown_keeps_pending(self, auth, email, reason, monkeypatch):
        rid, gid = self._request()
        router = gen_requests_router
        signals = AgentSignals()
        for module in (router, ingest):
            monkeypatch.setattr(module, "agent_signals", signals)
        monkeypatch.setattr(router, "AUTH_ENABLED", auth)
        monkeypatch.setattr(router, "_require_account", lambda _: self.account)
        monkeypatch.setattr(ingest, "_agent_acc", lambda _: self.account)
        monkeypatch.setattr(router, "realtime_scope", lambda _: None)
        monkeypatch.setattr(router, "schedule_telemetry_drain", lambda: None)
        monkeypatch.setattr(router.manager, "broadcast", AsyncMock())
        # 로컬은 포인터가 아니라 접수 시 캡처한 계정으로만 판정해야 한다.
        monkeypatch.setattr(router.active_account.config, "AUTH_ENABLED", auth)
        monkeypatch.setattr(router.active_account, "_read_pointer", lambda: None)
        monkeypatch.setattr(router.active_account, "capture_account_pin", lambda: (self.account["email"], None))

        def request(value):
            headers = [] if value is None else [(b"x-mvhub-hf-email", value)]
            return Request({"type": "http", "headers": headers})

        async def run():
            bad = request(email)
            good = request(b"WORKER@example.com")
            response = Response()
            options = dict(capability="submission-stage", agent_id="agent")
            assert await router.pending_gen_requests(bad, response=response, **options) == []
            assert response.headers["X-MVHub-HF-Check"] == reason
            assert repo.get_gen_request(rid)["status"] == "pending"
            assert ingest.agent_status(bad) == {"connected": True, "hf_hold": reason}
            assert [row["id"] for row in await router.pending_gen_requests(good, response=response, **options)] == [rid]
            assert response.headers["X-MVHub-HF-Check"] == "ok"
            assert ingest.agent_status(good) == {"connected": True}
            with pytest.raises(HTTPException) as error:
                await router.begin_gen_request_submission(rid, bad, **options)
            assert error.value.status_code == 409
            assert (error.value.headers or {}).get("X-MVHub-HF-Check") == reason
            assert repo.get_gen_request(rid)["status"] == repo.get_generation(gid)["status"] == "pending"
            assert ingest.agent_status(bad)["hf_hold"] == reason
            assert len(await router.pending_gen_requests(good, response=response, **options)) == 1
            assert (await router.begin_gen_request_submission(rid, good, **options))["applied"]
            assert await router.pending_gen_requests(good, response=response, **options) == []

        asyncio.run(run())

    def test_hf_standalone_allows_empty_and_missing_header(self, monkeypatch):
        router = gen_requests_router
        monkeypatch.setattr(router, "AUTH_ENABLED", False)
        monkeypatch.setattr(router.active_account, "account_key", lambda: None)
        monkeypatch.setattr(router, "_require_account", lambda _: {"email": "local"})
        claim = AsyncMock(return_value=[])
        monkeypatch.setattr(router, "claim_gen_requests", claim)
        monkeypatch.setattr(router.repo, "get_gen_request", lambda _: None)
        monkeypatch.setattr(router, "begin_submission", AsyncMock(return_value=True))
        for headers in ([], [(b"x-mvhub-hf-email", b"")]):
            response = Response()
            request = Request({"type": "http", "headers": headers})
            asyncio.run(router.pending_gen_requests(request,
                        response=response, capability="submission-stage", agent_id="agent"))
            assert response.headers.get("X-MVHub-HF-Check") == "standalone"
            assert asyncio.run(router.begin_gen_request_submission("rid", request, "agent"))["applied"]
        assert claim.await_count == 2

    def test_hf_switch_during_begin_returns_original_claim(self, monkeypatch):
        router = gen_requests_router
        rid, _ = self._request()
        monkeypatch.setattr(router, "AUTH_ENABLED", False)
        monkeypatch.setattr(router, "_require_account", lambda _: self.account)
        monkeypatch.setattr(router, "realtime_scope", lambda _: None)
        monkeypatch.setattr(router, "schedule_telemetry_drain", lambda: None)
        monkeypatch.setattr(router.manager, "broadcast", AsyncMock())
        monkeypatch.setattr(router.active_account, "account_key", lambda: self.account["email"])
        epoch = [1]
        monkeypatch.setattr(router.active_account, "account_epoch", lambda: epoch[0])
        request = Request({"type": "http", "headers": [(b"x-mvhub-hf-email", b"worker@example.com")]})
        options = dict(capability="submission-stage", agent_id="agent")
        asyncio.run(router.pending_gen_requests(request, **options))
        def switch():
            epoch[0] += 1
            return False
        monkeypatch.setattr(router, "update_in_progress", switch)
        with pytest.raises(HTTPException) as error:
            asyncio.run(router.begin_gen_request_submission(rid, request, **options))
        assert error.value.status_code == 409
        assert (error.value.headers or {}).get("X-MVHub-HF-Check") == "unknown"
        assert repo.get_gen_request(rid)["status"] == "pending"

    def test_legacy_agent_cannot_claim_and_request_stays_pending(self):
        rid, gen_id = self._request()
        with patch.object(
            gen_requests_router, "_require_account", return_value=self.account
        ), patch.object(
            gen_requests_router, "realtime_scope", return_value="acct:worker@example.com"
        ), patch.object(
            gen_requests_router.manager, "broadcast", new_callable=AsyncMock
        ) as broadcast, patch.object(
            gen_requests_router, "log_event"
        ) as log_event:
            claimed = asyncio.run(
                gen_requests_router.pending_gen_requests(
                    self.agent_request, capability="", agent_id=None
                )
            )

        assert claimed == []
        assert repo.get_gen_request(rid)["status"] == "pending"
        assert repo.get_generation(gen_id)["status"] == "pending"
        broadcast.assert_awaited_once_with(
            {
                "type": "flash",
                "message": gen_requests_router._AGENT_UPDATE_REQUIRED_MESSAGE,
            },
            account_uid="acct:worker@example.com",
        )
        log_event.assert_called_once()

    def test_submission_stage_agent_with_id_claims_normally(self):
        rid, gen_id = self._request()
        with patch.object(
            gen_requests_router, "_require_account", return_value=self.account
        ), patch.object(
            gen_requests_router, "realtime_scope", return_value="acct:worker@example.com"
        ), patch.object(
            gen_requests_router.manager, "broadcast", new_callable=AsyncMock
        ), patch.object(gen_requests_router, "schedule_telemetry_drain"):
            claimed = asyncio.run(
                gen_requests_router.pending_gen_requests(
                    self.agent_request,
                    capability="workspace,submission-stage",
                    agent_id="agent-1",
                )
            )

        assert [item["id"] for item in claimed] == [rid]
        assert claimed[0]["claim_phase"] == "claimed"
        request = repo.get_gen_request(rid)
        assert request["status"] == "claimed"
        assert request["lease_owner"] == "agent-1"
        # begin-submission 전에는 placeholder를 running으로 올리지 않는다.
        assert repo.get_generation(gen_id)["status"] == "pending"

    def test_begin_submission_keeps_the_full_reference_cap(self):
        """레퍼런스 합계 상한 70(Happy Wan 이미지 50+영상 10+오디오 10, 12-08 실제 생성)까지 제출 허가를 통과하고
        자르지 않고 저장한다. 예전 상한 32 에선 33개부터 422 로 거절돼 작업이 대기로 돌아갔다. 71 은 입력 검증이 거절한다."""
        from pydantic import ValidationError
        from app.models import MAX_SUBMITTED_REFS, SubmissionFingerprintIn

        from app.repo.gen_requests import record_reference_observation

        def fingerprint(n):
            return {"model": "happy_wan", "prompt_sha256": "a" * 64, "reference_roles": ["image"] * n,
                    "submitted_refs": [{"position": i, "type": "image", "role": "image", "upload_id": f"upload-{i}"}
                                       for i in range(n)],
                    "arg_order": list(range(n)),
                    "ref_digests": {f"https://cdn.example/r{i}.png": {"sha256": f"{i + 1:064x}", "bytes": 10} for i in range(n)}}

        assert MAX_SUBMITTED_REFS == 70
        SubmissionFingerprintIn(**fingerprint(33))  # 예전 상한 32 를 넘는 첫 경계
        SubmissionFingerprintIn(**fingerprint(70))
        for field in ("reference_roles", "ref_digests", "submitted_refs", "arg_order"):
            with pytest.raises(ValidationError):
                SubmissionFingerprintIn(**{**fingerprint(70), field: fingerprint(71)[field]})
        rid, gen_id = self._request()
        caps = "workspace,submission-stage"
        with patch.object(gen_requests_router, "_require_account", return_value=self.account), patch.object(
            gen_requests_router, "realtime_scope", return_value="acct:worker@example.com"
        ), patch.object(gen_requests_router, "schedule_telemetry_drain"), patch.object(
            gen_requests_router.manager, "broadcast", new_callable=AsyncMock
        ):
            claimed = asyncio.run(gen_requests_router.pending_gen_requests(self.agent_request, capability=caps, agent_id="agent-1"))
            assert [item["id"] for item in claimed] == [rid]
            result = asyncio.run(gen_requests_router.begin_gen_request_submission(
                rid, self.agent_request, agent_id="agent-1", body=SubmissionFingerprintIn(**fingerprint(70)), capability=caps))
        assert result["applied"] is True
        stored = json.loads(repo.get_gen_request(rid)["submission_fingerprint"])
        assert len(stored["reference_roles"]) == 70 and len(stored["ref_digests"]) == 70
        assert [ref["upload_id"] for ref in stored["submitted_refs"]] == [f"upload-{i}" for i in range(70)]
        assert stored["arg_order"] == list(range(70))
        # 결과가 오면 70개 모두 대조된다(관측도 자르지 않는다)
        with db.get_connection() as conn:
            conn.execute("UPDATE generation SET job_id='job-70' WHERE id=?", (gen_id,))
        job = {"id": "job-70", "params": {"medias": [{"role": "image", "data": {"id": f"upload-{i}"}} for i in range(70)]}}
        assert record_reference_observation(rid, job, account_email="worker@example.com") == {"changed": True, "status": "matched"}

    def test_submission_stage_without_agent_id_is_rejected(self):
        rid, _ = self._request()
        with patch.object(
            gen_requests_router, "_require_account", return_value=self.account
        ), patch.object(
            gen_requests_router, "realtime_scope", return_value="acct:worker@example.com"
        ), patch.object(
            gen_requests_router.manager, "broadcast", new_callable=AsyncMock
        ):
            claimed = asyncio.run(
                gen_requests_router.pending_gen_requests(
                    self.agent_request,
                    capability="workspace,submission-stage",
                    agent_id=None,
                )
            )

        assert claimed == []
        assert repo.get_gen_request(rid)["status"] == "pending"

    def test_old_asset_agent_sees_only_legacy_work_and_new_protocol_stays_pending(self):
        new_id, new_gen = self._request(asset_content_protocol=1, references=[{"file_path": "input.png", "type": "image", "role": "@Image1"}])
        with patch.object(gen_requests_router, "_require_account", return_value=self.account), patch.object(
            gen_requests_router, "realtime_scope", return_value="acct:worker@example.com"
        ), patch.object(gen_requests_router.manager, "broadcast", new_callable=AsyncMock) as broadcast, patch.object(
            gen_requests_router, "schedule_telemetry_drain"
        ):
            before = asyncio.run(gen_requests_router.pending_gen_requests_exist(
                object(), capability="workspace,submission-stage", agent_id="old-agent"))
            assert before == {"pending": False}
            assert asyncio.run(gen_requests_router.pending_gen_requests(
                self.agent_request, capability="workspace,submission-stage", agent_id="old-agent")) == []
            legacy_id, _ = self._request()
            assert asyncio.run(gen_requests_router.pending_gen_requests_exist(
                object(), capability="workspace,submission-stage", agent_id="old-agent")) == {"pending": True}
            claimed = asyncio.run(gen_requests_router.pending_gen_requests(
                self.agent_request, limit=1, capability="workspace,submission-stage", agent_id="old-agent"))
        assert [item["id"] for item in claimed] == [legacy_id]
        assert repo.get_gen_request(new_id)["status"] == "pending"
        assert repo.get_generation(new_gen)["status"] == "pending"
        # 선택적 새 프로토콜 필터는 기존 global paid-cap 안내 정책을 바꾸지 않는다.
        assert all(call.args[0]["type"] != "flash" for call in broadcast.await_args_list)

    def test_asset_content_agent_can_wake_and_claim_new_protocol(self):
        request_id, _ = self._request(asset_content_protocol=1)
        with patch.object(gen_requests_router, "_require_account", return_value=self.account), patch.object(
            gen_requests_router, "realtime_scope", return_value="acct:worker@example.com"
        ), patch.object(gen_requests_router.manager, "broadcast", new_callable=AsyncMock), patch.object(
            gen_requests_router, "schedule_telemetry_drain"
        ):
            assert asyncio.run(gen_requests_router.pending_gen_requests_exist(
                object(), capability="workspace,submission-stage,asset-content", agent_id="new-agent")) == {"pending": True}
            claimed = asyncio.run(gen_requests_router.pending_gen_requests(
                self.agent_request, capability="workspace,submission-stage,asset-content", agent_id="new-agent"))
        assert [item["id"] for item in claimed] == [request_id]
        assert claimed[0]["asset_content_protocol"] == 1
        assert repo.get_gen_request(request_id)["status"] == "claimed"

    def test_asset_content_sql_filter_does_not_starve_legacy_after_many_new_requests(self):
        new_ids = [self._request(asset_content_protocol=1, references=[{"file_path": "input.png", "type": "image", "role": "@Image1"}])[0] for _ in range(20)]
        legacy_id, _ = self._request()
        claimed = repo.claim_pending_requests(self.account["email"], limit=1, workspace_capable=True,
                                              asset_content_capable=False, lease_owner="old-agent", submission_stage_capable=True)
        assert [item["id"] for item in claimed] == [legacy_id]
        assert all(repo.get_gen_request(request_id)["status"] == "pending" for request_id in new_ids)
        # 직접 DB 호출은 현행 호환 기본값(True)을 유지한다. HTTP는 항상 별도 광고값을 넘긴다.
        assert len(repo.claim_pending_requests(self.account["email"], limit=1, workspace_capable=True)) == 1

    @pytest.mark.parametrize("references", [_MISSING_REFERENCES, []], ids=["missing", "empty-array"])
    def test_old_asset_agent_claims_stored_reference_free_protocol_without_rewriting_payload(self, references):
        rid, gen_id = self._request({"scope": "personal"}, asset_content_protocol=1, references=references)
        before = repo.get_gen_request(rid)["payload"]
        with patch.object(gen_requests_router, "_require_account", return_value=self.account), patch.object(
            gen_requests_router, "realtime_scope", return_value="acct:worker@example.com"
        ), patch.object(gen_requests_router.manager, "broadcast", new_callable=AsyncMock), patch.object(
            gen_requests_router, "schedule_telemetry_drain"
        ):
            assert asyncio.run(gen_requests_router.pending_gen_requests_exist(
                object(), capability="workspace,submission-stage", agent_id="old-agent")) == {"pending": True}
            claimed = asyncio.run(gen_requests_router.pending_gen_requests(
                self.agent_request, capability="workspace,submission-stage", agent_id="old-agent"))
        assert [item["id"] for item in claimed] == [rid]
        assert claimed[0]["references"] == [] and claimed[0]["asset_content_protocol"] == 1
        saved = repo.get_gen_request(rid)
        assert saved["status"] == "claimed" and saved["lease_owner"] == "old-agent"
        assert saved["payload"] == before
        assert repo.get_generation(gen_id)["status"] == "pending"

    @pytest.mark.parametrize("references", [None, {}, "[]", 0, False, [None], [{}], ["input.png"]])
    def test_old_asset_agent_does_not_claim_uncertain_reference_payload(self, references):
        # Corrupt only the stored queue payload, after creating a valid placeholder.
        rid, gen_id = self._request(asset_content_protocol=1)
        payload = json.loads(repo.get_gen_request(rid)["payload"])
        payload["references"] = references
        with db.get_connection() as conn:
            conn.execute("UPDATE gen_request SET payload=? WHERE id=?", (json.dumps(payload), rid))
        before = repo.get_gen_request(rid)
        with patch.object(gen_requests_router, "_require_account", return_value=self.account), patch.object(
            gen_requests_router, "realtime_scope", return_value="acct:worker@example.com"
        ), patch.object(gen_requests_router.manager, "broadcast", new_callable=AsyncMock):
            assert asyncio.run(gen_requests_router.pending_gen_requests_exist(
                object(), capability="workspace,submission-stage", agent_id="old-agent")) == {"pending": False}
            assert asyncio.run(gen_requests_router.pending_gen_requests(
                self.agent_request, capability="workspace,submission-stage", agent_id="old-agent")) == []
        assert repo.get_gen_request(rid) == before
        assert repo.get_generation(gen_id)["status"] == "pending"

    @pytest.mark.parametrize("references", [_MISSING_REFERENCES, []], ids=["missing", "empty-array"])
    def test_old_asset_agent_does_not_starve_reference_free_protocol_after_reference_queue(self, references):
        blocked = [self._request(asset_content_protocol=1, references=[{"file_path": "input.png"}])[0]
                   for _ in range(20)]
        rid, _ = self._request(asset_content_protocol=1, references=references)
        assert repo.has_pending_requests(self.account["email"], workspace_capable=True, asset_content_capable=False)
        claimed = repo.claim_pending_requests(self.account["email"], limit=1, workspace_capable=True,
            asset_content_capable=False, lease_owner="old-agent", submission_stage_capable=True)
        assert [item["id"] for item in claimed] == [rid]
        assert all(repo.get_gen_request(item)["status"] == "pending" for item in blocked)
        assert not repo.has_pending_requests(self.account["email"], workspace_capable=True, asset_content_capable=False)

    @pytest.mark.parametrize("creation", ["new", "orphan-repair"])
    def test_reference_free_new_and_repaired_requests_remain_protocol_and_old_agent_eligible(self, creation):
        from app.usecases.gen_requests import GenRequestCommand, repair_canvas_generation_links, submit_gen_request

        if creation == "new":
            command = GenRequestCommand(kind="create", email=self.account["email"], creator_uid="creator-1",
                worker_id="me", source_gen_id=None, workspace={"scope": "personal"},
                data={"model": "model", "prompt": "gate test", "references": []})
            with patch("app.usecases.gen_requests.MANAGE_ENABLED", False), patch(
                "app.usecases.gen_requests.journal_generation_event"
            ):
                generation = asyncio.run(submit_gen_request(command))
            gen_id = generation["id"]
        else:
            link = {"attempt_id": "attempt_empty_refs_1", "generation_id": "generation_empty_refs_1",
                    "scene_id": "scene-empty", "card_id": "card-empty"}
            gen_id = link["generation_id"]
            repo.create_local_generation({"model": "model", "prompt": "gate test"}, "me",
                creator_uid="creator-1", workspace={"scope": "personal"}, generation_id=gen_id)
            repair_canvas_generation_links(self.account["email"], "creator-1", [link])
        assert repo.has_pending_requests(self.account["email"], workspace_capable=True, asset_content_capable=False)
        claimed = repo.claim_pending_requests(self.account["email"], workspace_capable=True,
            asset_content_capable=False, lease_owner="old-agent", submission_stage_capable=True)
        assert len(claimed) == 1 and claimed[0]["gen_id"] == gen_id
        assert claimed[0]["references"] == [] and claimed[0]["asset_content_protocol"] == 1
        saved = repo.get_gen_request(claimed[0]["id"])
        assert json.loads(saved["payload"])["asset_content_protocol"] == 1
        assert saved["status"] == "claimed" and repo.get_generation(gen_id)["status"] == "pending"

    @pytest.mark.parametrize("model,protocol,capable", [
        ("dubbing", "video-voice-v1", "video_voice_v1_capable"),
        ("seed_audio", "audio-models-v1", "audio_models_v1_capable"),
        ("text2speech_v2", "media-v2", "media_v2_capable"),
    ])
    def test_orphan_repair_requeues_with_model_capability_marker(self, model, protocol, capable):
        # placeholder 저장 뒤 큐 활성화 전에 죽은 요청을 되살릴 때도 모델의 작업자 기능 표식을 싣는다 — 빠지면 그 기능을 가진
        #  최신 작업자가 가져가서도 '계약을 확인할 수 없습니다'로 실패시킨다(agent_push, Codex B-3). 옛 작업자는 종전대로 못 받는다.
        from app.usecases.gen_requests import repair_canvas_generation_links

        link = {"attempt_id": f"attempt_{model}", "generation_id": f"generation_{model}",
                "scene_id": "scene-protocol", "card_id": "card-protocol"}
        repo.create_local_generation({"model": model, "prompt": "gate test"}, "me",
            creator_uid="creator-1", workspace={"scope": "personal"}, generation_id=link["generation_id"])
        repair_canvas_generation_links(self.account["email"], "creator-1", [link])
        assert not repo.has_pending_requests(self.account["email"], workspace_capable=True)
        claimed = repo.claim_pending_requests(self.account["email"], workspace_capable=True, lease_owner="new-agent",
            submission_stage_capable=True, **{capable: True})
        assert len(claimed) == 1 and claimed[0]["gen_id"] == link["generation_id"]
        assert claimed[0]["media_protocol"] == protocol

    @pytest.mark.parametrize("old,new,protocol", [
        ("nano_banana_flash", "seed_audio", "audio-models-v1"),
        ("nano_banana_flash", "dubbing", "video-voice-v1"),
        ("seed_audio", "nano_banana_flash", None),
    ])
    def test_orphan_repair_marker_follows_reserved_model_change(self, old, new, protocol):
        # 재생성 중 모델을 바꾸는 복구 — 예약된 모델 변경은 복구 트랜잭션 안에서 적용되므로 표식도 그 최종 모델로 다시 정한다.
        #  대상 모델이 아니면 표식을 지운다(남으면 그 기능이 없는 작업자가 쓸데없이 못 받는다, Codex B-3 재검수).
        from app.models import RegenerateIn
        from app.usecases.gen_requests import repair_canvas_generation_links

        email = self.account["email"]
        source_id = repo.create_local_generation({"prompt": "source", "model": old, "params": {}}, "me", creator_uid="creator-1")
        link = {"attempt_id": f"attempt_swap_{new}", "generation_id": f"generation_swap_{new}",
                "scene_id": "scene-swap", "card_id": "card-swap"}
        contract = {"kind": "regenerate", "worker_id": "me", "source_gen_id": source_id,
                    "workspace": {"scope": "personal", "id": None, "name": None}, "create": None,
                    "regenerate": RegenerateIn(model=new).model_dump()}
        repo.reserve_canvas_gen_request(email, "creator-1", link["generation_id"], "regenerate", link, contract)
        # 자식 생성까지만 저장하고 모델 덮어쓰기·요청 활성화 전에 끝난 상태
        repo.import_generation(source_id, "me", creator_uid="creator-1", generation_id=link["generation_id"],
                               workspace={"scope": "personal", "id": None, "name": None})
        repair_canvas_generation_links(email, "creator-1", [link])
        # 옛 작업자(오디오·보이스 표시 없음)는 표식·모델이 대상이 아닐 때만 받는다
        assert repo.has_pending_requests(email, workspace_capable=True, media_v2_capable=True) is (protocol is None)
        claimed = repo.claim_pending_requests(email, workspace_capable=True, lease_owner="new-agent", submission_stage_capable=True,
            media_v2_capable=True, audio_models_v1_capable=True, video_voice_v1_capable=True)
        assert len(claimed) == 1 and claimed[0]["model"] == new
        assert claimed[0].get("media_protocol") == protocol

    def test_asset_content_filter_preserves_previous_malformed_payload_behavior(self):
        request_id, _ = self._request()
        with db.get_connection() as conn:
            conn.execute("UPDATE gen_request SET payload='not-json' WHERE id=?", (request_id,))
        assert repo.has_pending_requests(self.account["email"], workspace_capable=True, asset_content_capable=False)
        claimed = repo.claim_pending_requests(self.account["email"], workspace_capable=True, asset_content_capable=False)
        assert [item["id"] for item in claimed] == [request_id]

    def test_submission_gate_does_not_bypass_existing_workspace_gate(self):
        rid, _ = self._request(
            {"scope": "team", "id": "workspace-1", "name": "Team"}
        )
        with patch.object(
            gen_requests_router, "_require_account", return_value=self.account
        ), patch.object(
            gen_requests_router, "realtime_scope", return_value="acct:worker@example.com"
        ), patch.object(
            gen_requests_router.manager, "broadcast", new_callable=AsyncMock
        ) as broadcast:
            claimed = asyncio.run(
                gen_requests_router.pending_gen_requests(
                    self.agent_request,
                    capability="submission-stage",
                    agent_id="agent-1",
                )
            )

        assert claimed == []
        assert repo.get_gen_request(rid)["status"] == "pending"
        broadcast.assert_not_awaited()

    def test_pending_exists_notifies_once_within_throttle_window(self):
        rid, _ = self._request()
        with patch.object(
            gen_requests_router, "_require_account", return_value=self.account
        ), patch.object(
            gen_requests_router, "realtime_scope", return_value="acct:worker@example.com"
        ), patch.object(
            gen_requests_router.manager, "broadcast", new_callable=AsyncMock
        ) as broadcast, patch.object(
            gen_requests_router, "log_event"
        ) as log_event:
            first = asyncio.run(
                gen_requests_router.pending_gen_requests_exist(
                    object(), capability="", agent_id=None
                )
            )
            second = asyncio.run(
                gen_requests_router.pending_gen_requests_exist(
                    object(), capability="", agent_id=None
                )
            )

        assert first == {"pending": False}
        assert second == {"pending": False}
        assert repo.get_gen_request(rid)["status"] == "pending"
        assert broadcast.await_count == 1
        log_event.assert_called_once()
        assert log_event.call_args.args[1] == "generation_claim_capability_blocked"
        fields = log_event.call_args.kwargs
        assert fields["route"] == "pending-exists"
        assert fields["submission_stage_declared"] is False
        assert fields["agent_id_present"] is False
        assert "email" not in fields

    def test_update_checking_hides_pending_work_without_claiming_it(self):
        rid, _ = self._request()
        with patch.object(
            gen_requests_router, "_require_account", return_value=self.account
        ), patch.object(
            gen_requests_router, "update_in_progress", return_value=True
        ), patch.object(
            gen_requests_router, "_require_generation_deployment_open", new_callable=AsyncMock
        ) as deployment_gate:
            exists = asyncio.run(
                gen_requests_router.pending_gen_requests_exist(
                    object(), capability="workspace,submission-stage", agent_id="agent-1"
                )
            )
            claimed = asyncio.run(
                gen_requests_router.pending_gen_requests(
                    self.agent_request, capability="workspace,submission-stage", agent_id="agent-1"
                )
            )

        assert exists == {"pending": False}
        assert claimed == []
        assert repo.get_gen_request(rid)["status"] == "pending"
        deployment_gate.assert_not_awaited()

    def test_begin_submission_records_phase_before_update_gate_then_releases_claim(self):
        rid, gen_id = self._request()
        claimed = repo.claim_pending_requests(
            self.account["email"],
            workspace_capable=True,
            lease_owner="agent-1",
            submission_stage_capable=True,
        )
        assert [item["id"] for item in claimed] == [rid]

        def update_gate() -> bool:
            assert repo.get_gen_request(rid)["status"] == "submitting"
            assert repo.get_generation(gen_id)["status"] == "running"
            return True

        with patch.object(
            gen_requests_router, "_require_account", return_value=self.account
        ), patch.object(
            gen_requests_router, "realtime_scope", return_value="acct:worker@example.com"
        ), patch.object(
            gen_requests_router, "update_in_progress", side_effect=update_gate
        ), patch.object(
            gen_requests_router.manager, "broadcast", new_callable=AsyncMock
        ):
            with pytest.raises(HTTPException) as exc:
                asyncio.run(
                    gen_requests_router.begin_gen_request_submission(
                        rid, self.agent_request, agent_id="agent-1"
                    )
                )

        assert exc.value.status_code == 409
        assert "X-MVHub-HF-Check" not in (exc.value.headers or {})
        assert "업데이트" in str(exc.value.detail)
        assert repo.get_gen_request(rid)["status"] == "pending"
        assert repo.get_generation(gen_id)["status"] == "pending"

    def test_orphan_pending_request_is_never_claimed(self):
        rid, gen_id = self._request()
        with db.get_connection() as conn:
            conn.execute("DELETE FROM generation WHERE id=?", (gen_id,))

        assert repo.has_pending_requests(self.account["email"], workspace_capable=True) is False
        assert repo.claim_pending_requests(
            self.account["email"],
            workspace_capable=True,
            lease_owner="agent-1",
            submission_stage_capable=True,
        ) == []
        assert repo.get_gen_request(rid)["status"] == "pending"

    def test_canvas_candidate_claim_only_links_existing_generation(self):
        body = CanvasManualClaimIn(
            generation_id="generation-1",
            scene_id="scene-1",
            card_id="card-1",
        )
        with patch.object(
            gen_requests_router, "AUTH_ENABLED", False
        ), patch.object(
            gen_requests_router, "_require_account", return_value=self.account
        ), patch.object(
            gen_requests_router, "actor_id", return_value="creator-1"
        ), patch.object(
            gen_requests_router.repo,
            "claim_canvas_generation_candidate",
            return_value=True,
        ) as link_existing, patch.object(
            gen_requests_router, "_paid_claim_blocked", new_callable=AsyncMock
        ) as paid_gate:
            result = gen_requests_router.claim_canvas_generation_candidate(body, object())

        assert result == {"ok": True}
        link_existing.assert_called_once_with(
            "worker@example.com",
            "generation-1",
            "scene-1",
            "card-1",
            owner_uid="creator-1",
            creator_uid="creator-1",
        )
        # 이 API는 완료된 생성물의 카드 소속만 기록하며 외부 생성 claim 경로가 아니다.
        paid_gate.assert_not_awaited()


@pytest.mark.parametrize("raw_body, reason", [
    (b'', None), (b'null', None), (b'{}', None), (b'""', None),
    (b'{"reason": ""}', ""), (b'{"reason": null}', None),
    (b'{"reason":', None), (b'\xff', None), (b'[]', None),
    (b'{"reason": "Invalid media UUID"}', "Invalid media UUID"),
])
@pytest.mark.parametrize("applied", [True, False])
def test_recovery_route_optional_body_preserves_response_and_conflict(raw_body, reason, applied):
    from starlette.requests import Request

    async def receive():
        return {"type": "http.request", "body": raw_body, "more_body": False}

    request = Request({"type": "http", "method": "POST", "path": "/"}, receive)
    with patch.object(gen_requests_router, "_require_account", return_value={"email": "worker@example.com"}), patch.object(
        gen_requests_router, "realtime_scope", return_value="acct:worker@example.com"
    ), patch.object(gen_requests_router.agent_signals, "touch"), patch.object(
        gen_requests_router, "require_submission_recovery", new_callable=AsyncMock, return_value=applied
    ) as recover:
        if applied:
            assert asyncio.run(gen_requests_router.mark_gen_request_recovery_required("r1", request)) == {
                "ok": True, "applied": True,
            }
        else:
            with pytest.raises(HTTPException) as exc:
                asyncio.run(gen_requests_router.mark_gen_request_recovery_required("r1", request))
            assert exc.value.status_code == 409
            assert exc.value.detail == "복구 보류로 전환할 수 없는 요청 상태입니다"
    recover.assert_awaited_once_with("worker@example.com", "acct:worker@example.com", "r1", reason=reason)
