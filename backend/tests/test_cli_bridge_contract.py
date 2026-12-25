"""고정 Higgsfield CLI 출력·프로세스 수명주기 계약의 작은 회귀 테스트."""

import asyncio
import ctypes
import gc
import json
import os
import subprocess
import sys
import tempfile
import weakref
from pathlib import Path
from unittest import IsolatedAsyncioTestCase, skipUnless
from unittest.mock import AsyncMock, Mock, patch


class CliBridgeContractTests(IsolatedAsyncioTestCase):
    async def test_cost_errors_redact_prompt_and_dialogue(self):
        from app.services import cli_bridge

        args = ("generate", "cost", "--prompt", "private text", "--dialogue", "private dialogue", "--json")
        for timeout in (True, False):
            proc = Mock(returncode=3)
            proc.communicate = AsyncMock(side_effect=asyncio.TimeoutError if timeout else None,
                                         return_value=(b"", b"cost failed: private text / private dialogue"))
            with patch.object(cli_bridge, "cli_argv", return_value=["fake"]), \
                 patch.object(cli_bridge.win_job, "new_process_job", return_value=None), \
                 patch.object(cli_bridge, "_terminate_cli_process", new=AsyncMock()), \
                 patch.object(asyncio, "create_subprocess_exec", return_value=proc) as spawn:
                with self.assertRaises(cli_bridge.CLIError) as error:
                    await cli_bridge._run(*args)
            self.assertEqual(spawn.await_args.args, ("fake", *args))
            message = str(error.exception)
            self.assertIn("higgsfield generate cost --prompt", message)
            self.assertIn("--dialogue", message)
            self.assertIn("CLI 타임아웃:" if timeout else "실패(rc=3): cost failed", message)
            if not timeout:
                self.assertTrue(message.endswith("cost failed: *** / ***"))
            with self.subTest(timeout=timeout):
                self.assertNotIn("private", message)

    async def test_kling_cost_preserves_draft_identity_with_stale_schema(self):
        from app.services import cli_bridge

        model = "kling_4_5_preview"
        with patch.object(cli_bridge, "_allowed_param_names", return_value={"duration", "resolution"}), \
             patch.object(cli_bridge, "_COST_CACHE", {}), patch.object(cli_bridge, "_cost_loaded", True), \
             patch.object(cli_bridge, "_write_cost_cache"), \
             patch.object(cli_bridge, "_run_json", return_value={"credits_exact": 5}) as run:
            await cli_bridge.estimate_cost(model, {"resolution": "480p", "duration": 5})
            await cli_bridge.estimate_cost(model, {"resolution": "1080p"})
            await cli_bridge.estimate_cost(model, {"resolution": "1080p", "duration": 5,
                                                   "draft_job_id": "remote", "draft": False})
        draft, normal, finish = [call.args for call in run.await_args_list]
        self.assertEqual(draft[draft.index("--draft") + 1], "true")
        self.assertNotIn("--draft", normal)
        self.assertNotIn("--duration", finish)
        self.assertEqual(finish[finish.index("--draft") + 1], "false")
        self.assertEqual(finish[finish.index("--draft_job_id") + 1], "remote")

    async def test_waiting_status_is_treated_as_pending(self):
        from app.services import cli_bridge

        self.assertEqual(cli_bridge.normalize_status("waiting"), "pending")

    async def test_error_text_normalizes_non_string_values(self):
        """★사유 값이 문자열이 아니면 문자열로 바꾼다.

        dict/list 를 그대로 흘려보내면 SQLite 바인딩에서 터져 그 잡 한 건이 SAVEPOINT 로
        롤백된다(적재 누락). 단건 경로는 예외가 호출자까지 올라간다.
        """
        from app.services import cli_bridge

        self.assertEqual(cli_bridge._error_text({"error": "NSFW 차단"}), "NSFW 차단")
        self.assertEqual(cli_bridge._error_text({"error": {"code": 42}}), '{"code": 42}')
        self.assertEqual(cli_bridge._error_text({"reason": ["a", "b"]}), '["a", "b"]')
        self.assertEqual(cli_bridge._error_text({"detail": 7}), "7")
        # 빈 값은 건너뛰고 다음 키를 본다
        self.assertEqual(cli_bridge._error_text({"error": "   ", "detail": "진짜 사유"}), "진짜 사유")
        self.assertIsNone(cli_bridge._error_text({"error": {}, "reason": [], "detail": None}))
        self.assertIsNone(cli_bridge._error_text({"id": "x", "status": "failed"}))

    async def test_parse_job_keeps_error_a_string(self):
        """parse_job 을 통과한 사유는 항상 문자열이거나 None 이다(저장 경로 계약)."""
        from app.services import cli_bridge

        parsed = cli_bridge.parse_job(
            {"id": "j1", "status": "failed", "created_at": 1780000000,
             "params": {"prompt": "p"}, "error": {"message": "bad"}}
        )
        self.assertIsInstance(parsed["generation"]["error"], str)

    async def test_model_get_accepts_cli_1_1_20_job_type(self):
        from app.services import cli_bridge

        cli_bridge._CALL_CACHE.clear()
        response = {
            "display_name": "Nano Banana Flash",
            "job_type": "nano_banana_flash",
            "type": "image",
            "params": [{"name": "prompt"}],
        }
        with patch.object(cli_bridge, "_run_json", new=AsyncMock(return_value=response)):
            result = await cli_bridge.get_model_params("nano_banana_flash")

        self.assertEqual(result["job_set_type"], "nano_banana_flash")
        self.assertEqual(result["params"], [{"name": "prompt"}])

    async def test_param_schema_failure_is_not_cached_forever(self):
        """RL-24 — CLI 일시 장애가 프로세스 수명 캐시로 굳으면 그 모델은 영영 필터 없이
        전송된다. 실패는 짧은 TTL 백오프 후 재조회돼야 한다."""
        from app.services import cli_bridge

        cli_bridge._PARAM_NAMES_CACHE.clear()
        cli_bridge._PARAM_NAMES_RETRY_AT.clear()
        ok = {"params": [{"name": "prompt"}, {"name": "seed"}]}
        calls = AsyncMock(side_effect=[cli_bridge.CLIError("cli 죽음"), ok])
        with patch.object(cli_bridge, "get_model_params", new=calls):
            # 1) 실패 → 빈 집합(필터 없음) + 백오프 기록, 캐시엔 안 들어감
            self.assertEqual(await cli_bridge._allowed_param_names("m1"), set())
            self.assertNotIn("m1", cli_bridge._PARAM_NAMES_CACHE)
            # 2) 백오프 중 재호출 — CLI 재기동 없이 빈 집합
            self.assertEqual(await cli_bridge._allowed_param_names("m1"), set())
            self.assertEqual(calls.await_count, 1)
            # 3) TTL 경과(백오프 만료 시뮬레이션) → 재조회 성공이 정상 캐시됨
            cli_bridge._PARAM_NAMES_RETRY_AT.clear()
            self.assertEqual(
                await cli_bridge._allowed_param_names("m1"), {"prompt", "seed"}
            )
            self.assertEqual(cli_bridge._PARAM_NAMES_CACHE["m1"], {"prompt", "seed"})
            # 4) 같은 TTL 안에서는 추가 CLI 호출 없음
            await cli_bridge._allowed_param_names("m1")
            self.assertEqual(calls.await_count, 2)
        cli_bridge._PARAM_NAMES_CACHE.clear()
        cli_bridge._PARAM_NAMES_RETRY_AT.clear()

    async def test_empty_fallback_schema_is_not_pinned_forever(self):
        """R5 2-C1(코덱스 적발) — 비-dict 응답의 빈 폴백 스키마가 _PARAM_NAMES_CACHE 에
        set() 으로 영구 박제되면 그 모델은 영영 '필터 없음'으로 굳는다. 실패와 같은
        백오프 TTL 후 재조회돼야 한다."""
        from app.services import cli_bridge

        cli_bridge._PARAM_NAMES_CACHE.clear()
        cli_bridge._PARAM_NAMES_RETRY_AT.clear()
        empty = {"job_set_type": "m2", "type": "image", "params": []}
        ok = {"params": [{"name": "seed"}]}
        calls = AsyncMock(side_effect=[empty, ok])
        with patch.object(cli_bridge, "get_model_params", new=calls):
            self.assertEqual(await cli_bridge._allowed_param_names("m2"), set())
            self.assertNotIn("m2", cli_bridge._PARAM_NAMES_CACHE)  # 박제 금지
            self.assertIn("m2", cli_bridge._PARAM_NAMES_RETRY_AT)  # 백오프로만 관리
            cli_bridge._PARAM_NAMES_RETRY_AT.clear()  # TTL 경과 시뮬레이션
            self.assertEqual(await cli_bridge._allowed_param_names("m2"), {"seed"})
        cli_bridge._PARAM_NAMES_CACHE.clear()
        cli_bridge._PARAM_NAMES_RETRY_AT.clear()

    async def test_concurrent_model_list_misses_join_single_cli_run(self):
        """R5 2-C1 — 동시 같은 miss M개는 CLI 1회에 합류하고, 실패는 그 대기자에게만
        전파(비캐시)돼 다음 호출이 새로 시도한다."""
        from app.services import cli_bridge

        cli_bridge._CALL_CACHE.clear()
        payload = json.dumps([{"display_name": "M", "job_type": "m", "type": "image"}])

        async def slow_run(*args, timeout=60.0):
            await asyncio.sleep(0.02)  # 합류 창 확보
            return payload

        with patch.object(cli_bridge, "_run", new=AsyncMock(side_effect=slow_run)) as run:
            results = await asyncio.gather(*(cli_bridge.list_models() for _ in range(5)))
            self.assertEqual(run.await_count, 1)  # CLI 실행 정확히 1회
            self.assertTrue(all(r == results[0] for r in results))
            self.assertEqual(results[0][0]["job_set_type"], "m")

        cli_bridge._CALL_CACHE.clear()
        failing = AsyncMock(side_effect=cli_bridge.CLIError("cli 죽음"))
        with patch.object(cli_bridge, "_run", new=failing):
            outcomes = await asyncio.gather(
                *(cli_bridge.list_models() for _ in range(3)), return_exceptions=True
            )
            self.assertTrue(all(isinstance(o, cli_bridge.CLIError) for o in outcomes))
            self.assertEqual(failing.await_count, 1)  # 실패도 합류는 1회
            with self.assertRaises(cli_bridge.CLIError):
                await cli_bridge.list_models()  # 실패 비캐시 — 다음 호출은 새로 시도
            self.assertEqual(failing.await_count, 2)
        cli_bridge._CALL_CACHE.clear()

    async def test_parse_job_null_workspace_key_keeps_batch_fallback(self):
        """`workspace: null` 처럼 값 없는 키만 실린 잡은 '잡 자체 명시'가 아니다 —
        검증된 배치 컨텍스트 폴백을 잃고 전부 unknown 이 되면 안 된다(RL-01 보강).
        빈 문자열 등 깨진 명시값은 종전대로 unknown(fail-closed)."""
        from app.services import cli_bridge

        base = {"id": "job-x", "status": "completed"}
        # null 키 → workspace 필드 자체가 없어야 배치 폴백이 산다
        parsed = cli_bridge.parse_job({**base, "workspace": None, "workspace_id": None})
        self.assertNotIn("workspace_scope", parsed["generation"])
        # 깨진 명시값(빈 문자열 아이디) → 명시로 취급하고 unknown 으로 좁힘
        parsed_broken = cli_bridge.parse_job({**base, "workspace_id": ""})
        self.assertEqual(parsed_broken["generation"].get("workspace_scope"), "unknown")

    async def test_estimate_cost_limits_concurrent_cli_processes(self):
        from app.services import cli_bridge

        active = 0
        peak = 0
        cache_snapshots = []

        async def fake_param_args(model, _params):
            return ["--variant", model]

        async def fake_run_json(*_args, **_kwargs):
            nonlocal active, peak
            active += 1
            peak = max(peak, active)
            await asyncio.sleep(0.03)
            active -= 1
            return {"credits_exact": 7}

        def capture_cost_cache(payload):
            cache_snapshots.append(json.loads(payload))

        cli_bridge._COST_CACHE.clear()
        cli_bridge._cost_loaded = True
        cli_bridge._estimate_gates.clear()
        cli_bridge._cost_write_locks.clear()
        with patch.object(
            cli_bridge, "_param_args", new=AsyncMock(side_effect=fake_param_args)
        ), patch.object(
            cli_bridge, "_run_json", new=AsyncMock(side_effect=fake_run_json)
        ), patch.object(
            cli_bridge, "_write_cost_cache", side_effect=capture_cost_cache
        ):
            results = await asyncio.gather(
                *(
                    cli_bridge.estimate_cost(f"model-{index}")
                    for index in range(100)
                )
            )

            # R5 2-D: 저장은 debounce 백그라운드로 미뤄진다 — 종료 flush 가 잔여를 담는다.
            await cli_bridge.flush_cost_cache()

        self.assertEqual(results, [{"credits": 7}] * 100)
        self.assertLessEqual(peak, cli_bridge._ESTIMATE_CONCURRENCY)
        self.assertEqual(peak, min(100, cli_bridge._ESTIMATE_CONCURRENCY))
        self.assertEqual(len(cache_snapshots[-1]), 100)  # 모든 키가 결국 저장된다
        # 쓰기 증폭 제거 — 종전엔 신규 키마다 전체 저장(100회), 이제 burst 당 소수.
        self.assertLess(len(cache_snapshots), 10)

    async def test_estimate_cache_hit_returns_without_waiting_for_gate(self):
        """R5 2-C2 — '스키마가 CLI 없이 확정된' fresh 캐시 히트는 세마포어에 줄서지
        않는다. 종전엔 캐시 응답도 느린 CLI 견적 2건 뒤에서 대기했다."""
        import time as time_module

        from app.services import cli_bridge

        cli_bridge._COST_CACHE.clear()
        cli_bridge._cost_loaded = True
        cli_bridge._estimate_gates.clear()
        cli_bridge._PARAM_NAMES_CACHE["fast-model"] = {"variant"}
        key = cli_bridge._cost_key("fast-model", ["--variant", "x"])
        cli_bridge._COST_CACHE[key] = (11, time_module.time())

        gate = cli_bridge._estimate_gate()
        for _ in range(cli_bridge._ESTIMATE_CONCURRENCY):
            await gate.acquire()  # 게이트 만석 — 줄서면 아래 wait_for 가 시간초과
        try:
            result = await asyncio.wait_for(
                cli_bridge.estimate_cost("fast-model", {"variant": "x"}), timeout=0.5
            )
        finally:
            for _ in range(cli_bridge._ESTIMATE_CONCURRENCY):
                gate.release()
        self.assertEqual(result, {"credits": 11})
        cli_bridge._COST_CACHE.clear()
        cli_bridge._PARAM_NAMES_CACHE.pop("fast-model", None)

    async def test_same_cost_key_concurrent_misses_join_one_cli_run(self):
        """R5 2-C2 — 같은 (모델·옵션) 동시 miss 는 프롬프트가 달라도 CLI 1회에 합류
        (비용은 프롬프트 무관 계약)."""
        from app.services import cli_bridge

        cli_bridge._COST_CACHE.clear()
        cli_bridge._cost_loaded = True
        cli_bridge._estimate_gates.clear()
        cli_bridge._cost_write_locks.clear()
        cli_bridge._PARAM_NAMES_CACHE["join-model"] = {"variant"}

        async def slow_run_json(*_args, **_kwargs):
            await asyncio.sleep(0.03)
            return {"credits_exact": 5}

        with patch.object(
            cli_bridge, "_run_json", new=AsyncMock(side_effect=slow_run_json)
        ) as run, patch.object(cli_bridge, "_write_cost_cache", new=lambda payload: None):
            results = await asyncio.gather(
                *(
                    cli_bridge.estimate_cost(
                        "join-model", {"variant": "x"}, prompt=f"p{index}"
                    )
                    for index in range(6)
                )
            )
        self.assertEqual(results, [{"credits": 5}] * 6)
        self.assertEqual(run.await_count, 1)
        cli_bridge._COST_CACHE.clear()
        cli_bridge._PARAM_NAMES_CACHE.pop("join-model", None)

    async def test_estimate_cost_adds_dummy_reference_for_reference_required_modes(self):
        """씨댄스 2.5 는 omni_reference/video_extension 의 '참조 ≥1' 규칙을 견적에도 적용해
        참조 없는 cost 호출이 거부된다 — 견적 CLI 호출에만 껍데기 참조를 실어 통과시킨다
        (가격은 모드·참조와 무관 실측). video_edit 는 입력 영상 길이가 가격을 정해 대상 아님."""
        from app.services import cli_bridge

        calls = []

        async def capture_run_json(*args, **_kwargs):
            calls.append(list(args))
            return {"credits_exact": 26}

        cli_bridge._COST_CACHE.clear()
        cli_bridge._cost_loaded = True
        cli_bridge._estimate_gates.clear()
        cli_bridge._cost_write_locks.clear()
        cli_bridge._PARAM_NAMES_CACHE["seedance_2_5"] = {"mode", "duration"}
        try:
            with patch.object(
                cli_bridge, "_run_json", new=AsyncMock(side_effect=capture_run_json)
            ), patch.object(cli_bridge, "_write_cost_cache", new=lambda payload: None):
                for mode in ("omni_reference", "video_extension", "video_edit", "t2v"):
                    await cli_bridge.estimate_cost(
                        "seedance_2_5", {"mode": mode, "duration": 4}
                    )
                # 캐시 키는 더미 없이 param_args 기준 그대로 — 모드별 4키가 각각 저장된다.
                self.assertEqual(len(cli_bridge._COST_CACHE), 4)
                for cache_key in cli_bridge._COST_CACHE:
                    self.assertNotIn(cli_bridge._COST_DUMMY_REF, cache_key)
        finally:
            cli_bridge._COST_CACHE.clear()
            cli_bridge._PARAM_NAMES_CACHE.pop("seedance_2_5", None)

        self.assertEqual(len(calls), 4)
        omni, extension, edit, t2v = calls
        self.assertIn("--image-references", omni)
        self.assertIn(cli_bridge._COST_DUMMY_REF, omni)
        self.assertIn("--video-references", extension)
        self.assertIn(cli_bridge._COST_DUMMY_REF, extension)
        self.assertNotIn("--image-references", extension)
        for no_dummy in (edit, t2v):
            self.assertNotIn("--image-references", no_dummy)
            self.assertNotIn("--video-references", no_dummy)
            self.assertNotIn(cli_bridge._COST_DUMMY_REF, no_dummy)

    def test_reference_to_video_cost_gets_a_dummy_image_reference(self):
        """Kling 4.0·Flash·Gemini Omni 의 reference-to-video 견적은 참조가 있어야 통과한다(2026-11-19 실측) —
        더미 참조를 끼운다. 다른 모드·모드 없음은 그대로."""
        from app.services import cli_bridge

        self.assertEqual(
            cli_bridge._cost_dummy_ref_args(["--mode", "reference-to-video", "--duration", "3"]),
            ["--image-references", cli_bridge._COST_DUMMY_REF],
        )
        for param_args in (["--mode", "text-to-video"], ["--mode", "video-edit"], ["--duration", "3"], []):
            self.assertEqual(cli_bridge._cost_dummy_ref_args(param_args), [])

    async def test_cost_cache_write_failure_keeps_dirty_until_next_success(self):
        """R5 2-D — 쓰기 실패는 saved revision 을 올리지 않아 dirty 가 유지되고,
        다음 성공 저장(flush 포함)이 담아낸다."""
        from app.services import cli_bridge

        cli_bridge._cost_loaded = True
        cli_bridge._cost_write_locks.clear()
        baseline = cli_bridge._cost_saved_revision
        cli_bridge._mark_cost_cache_dirty()
        with patch.object(cli_bridge, "_COST_DEBOUNCE_SECONDS", 0.0), patch.object(
            cli_bridge, "_write_cost_cache", new=lambda payload: False
        ):
            cli_bridge._ensure_cost_writer()
            task = cli_bridge._cost_writer_tasks.get(asyncio.get_running_loop())
            await asyncio.gather(task, return_exceptions=True)
        self.assertEqual(cli_bridge._cost_saved_revision, baseline)  # dirty 유지
        writes: list[str] = []
        with patch.object(
            cli_bridge, "_write_cost_cache", new=lambda payload: writes.append(payload) or True
        ):
            await cli_bridge.flush_cost_cache()
        self.assertEqual(len(writes), 1)
        self.assertEqual(
            cli_bridge._cost_saved_revision, cli_bridge._cost_dirty_revision
        )

    async def test_flush_serializes_with_inflight_writer_no_stale_overwrite(self):
        """코덱스 P1 — 진행 중 writer 의 과거 스냅샷이 종료 flush 의 최신 저장을 되덮는
        역전이 없어야 한다(flush 는 같은 write lock 으로 직렬화)."""
        import time as time_module

        from app.services import cli_bridge

        cli_bridge._cost_loaded = True
        cli_bridge._cost_write_locks.clear()
        writes: list[str] = []

        def slow_write(payload):
            time_module.sleep(0.05)  # rev1 쓰기를 느리게 — 그 사이 flush 진입 시도
            writes.append(payload)
            return True

        with patch.object(cli_bridge, "_COST_DEBOUNCE_SECONDS", 0.01), patch.object(
            cli_bridge, "_write_cost_cache", new=slow_write
        ):
            cli_bridge._COST_CACHE["k1"] = (1, 111.0)
            cli_bridge._mark_cost_cache_dirty()
            cli_bridge._ensure_cost_writer()
            await asyncio.sleep(0.03)  # writer 가 debounce 를 지나 쓰기에 들어가도록
            cli_bridge._COST_CACHE["k2"] = (2, 222.0)
            cli_bridge._mark_cost_cache_dirty()
            await cli_bridge.flush_cost_cache()
            task = cli_bridge._cost_writer_tasks.get(asyncio.get_running_loop())
            if task is not None:
                await asyncio.gather(task, return_exceptions=True)
        self.assertTrue(writes)
        self.assertIn("k2", writes[-1])  # 마지막 기록이 최신 스냅샷(역전 없음)
        self.assertEqual(
            cli_bridge._cost_saved_revision, cli_bridge._cost_dirty_revision
        )
        cli_bridge._COST_CACHE.clear()

    async def test_cost_cache_burst_writes_collapse_to_last_snapshot(self):
        """R5 2-D — 같은 burst 의 writer K명은 마지막 스냅샷 1회만 기록한다."""
        from app.services import cli_bridge

        cli_bridge._cost_loaded = True
        cli_bridge._cost_write_locks.clear()
        writes: list[str] = []
        with patch.object(cli_bridge, "_COST_DEBOUNCE_SECONDS", 0.02), patch.object(
            cli_bridge, "_write_cost_cache", new=lambda payload: writes.append(payload) or True
        ):
            for _ in range(8):
                cli_bridge._mark_cost_cache_dirty()
                cli_bridge._ensure_cost_writer()  # 루프당 writer 1개만 유지된다
            task = cli_bridge._cost_writer_tasks.get(asyncio.get_running_loop())
            await asyncio.gather(task, return_exceptions=True)
        self.assertEqual(len(writes), 1)  # burst 합류 — 전체 재직렬화 8회→1회

    async def test_estimate_cost_uses_stale_cache_when_cli_refresh_fails(self):
        from app.services import cli_bridge

        cli_bridge._COST_CACHE.clear()
        cli_bridge._COST_CACHE["model-a|--size=large"] = (9, 0.0)
        cli_bridge._cost_loaded = True
        cli_bridge._estimate_gates.clear()

        with patch.object(
            cli_bridge,
            "_param_args",
            new=AsyncMock(return_value=["--size", "large"]),
        ), patch.object(
            cli_bridge,
            "_run_json",
            new=AsyncMock(side_effect=cli_bridge.CLIError("temporary failure")),
        ):
            result = await cli_bridge.estimate_cost("model-a")

        self.assertEqual(result, {"credits": 9})

    async def test_timed_out_cli_call_terminates_and_reaps_process(self):
        from app.services import cli_bridge

        class HangingProcess:
            pid = 123
            returncode = None

            async def communicate(self):
                await asyncio.Event().wait()

        process = HangingProcess()
        terminate = AsyncMock()
        with patch.object(cli_bridge, "cli_path", return_value="higgsfield"), patch.object(
            cli_bridge.asyncio,
            "create_subprocess_exec",
            new=AsyncMock(return_value=process),
        ), patch.object(cli_bridge, "_terminate_cli_process", new=terminate), patch.object(
            cli_bridge.win_job, "new_process_job", return_value=None
        ):
            with self.assertRaisesRegex(cli_bridge.CLIError, "CLI 타임아웃"):
                await cli_bridge._run("model", "list", timeout=0.01)

        terminate.assert_awaited_once_with(process, None)

    @skipUnless(os.name == "nt", "Windows Job process-tree contract")
    async def test_cancelled_cli_call_kills_the_child_process_tree(self):
        from app.services import cli_bridge

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.OpenProcess.argtypes = [ctypes.c_ulong, ctypes.c_int, ctypes.c_ulong]
        kernel32.OpenProcess.restype = ctypes.c_void_p
        kernel32.WaitForSingleObject.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
        kernel32.WaitForSingleObject.restype = ctypes.c_ulong
        kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
        kernel32.CloseHandle.restype = ctypes.c_int
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as temp_dir:
            pids_path = Path(temp_dir) / "pids.json"
            parent_code = (
                "import json, os, subprocess, sys, time; "
                "child=subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(600)']); "
                f"open({str(pids_path)!r}, 'w', encoding='utf-8').write("
                "json.dumps({'parent': os.getpid(), 'child': child.pid})); "
                "time.sleep(600)"
            )
            task = None
            pids: dict[str, int] = {}
            handles = []
            try:
                with patch.object(cli_bridge, "_CLI_PATH", sys.executable):
                    task = asyncio.create_task(
                        cli_bridge._run("-c", parent_code, timeout=600)
                    )
                    for _ in range(1500):
                        if pids_path.exists():
                            try:
                                pids = json.loads(pids_path.read_text(encoding="utf-8"))
                                break
                            except json.JSONDecodeError:
                                pass
                        await asyncio.sleep(0.02)
                    self.assertTrue(pids, "test CLI process did not start")
                    # 취소 전에 쥔다 — 끝난 뒤에 열면 다시 쓰인 번호를 못 가린다
                    for pid in pids.values():
                        handle = kernel32.OpenProcess(0x00100000, False, pid)
                        self.assertTrue(handle, "could not observe test process")
                        handles.append(handle)
                        self.assertEqual(kernel32.WaitForSingleObject(handle, 0), 0x102)
                    task.cancel()
                    with self.assertRaises(asyncio.CancelledError):
                        await task
                for handle in handles:
                    # Job 종료 요청 뒤 실제 종료는 취소 전에 쥔 각 프로세스 핸들로 확인한다.
                    self.assertEqual(
                        kernel32.WaitForSingleObject(handle, 90_000),
                        0,
                        "cancelled CLI left a process of its tree running",
                    )
            finally:
                if task and not task.done():
                    task.cancel()
                for pid in pids.values():
                    subprocess.run(
                        ["taskkill.exe", "/PID", str(pid), "/T", "/F"],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        check=False,
                    )
                for handle in handles:
                    kernel32.CloseHandle(handle)

    @skipUnless(os.name == "nt", "Windows taskkill process-tree contract")
    async def test_tree_kill_failure_leaves_a_warning_and_still_ends_the_parent(self):
        from app.services import cli_bridge

        class Killer:
            def __init__(self, rc):
                self.returncode = rc

            async def wait(self):
                return self.returncode

        class Parent:
            pid = 4321

            def __init__(self):
                self.returncode = None

            async def wait(self):
                return self.returncode

            def kill(self):
                self.returncode = 1

        for name, spawn, expected in (
            ("rc 0", AsyncMock(return_value=Killer(0)), "none"),
            ("rc 1", AsyncMock(return_value=Killer(1)), 1),
            ("rc 128", AsyncMock(return_value=Killer(128)), 128),
            ("no taskkill", AsyncMock(side_effect=OSError("no")), None),
        ):
            with self.subTest(name), patch.object(
                cli_bridge.asyncio, "create_subprocess_exec", spawn,
            ), patch.object(cli_bridge, "log_event") as log:
                parent = Parent()
                await cli_bridge._terminate_cli_process(parent)
                self.assertEqual(parent.returncode, 1)
                if expected == "none":
                    log.assert_not_called()
                else:
                    log.assert_called_once()
                    self.assertEqual(log.call_args.args[1], "cli_tree_kill_failed")
                    self.assertEqual(log.call_args.kwargs["pid"], 4321)
                    self.assertEqual(log.call_args.kwargs["taskkill_rc"], expected)

    @skipUnless(os.name == "nt", "Windows taskkill process-tree contract")
    async def test_slow_tree_kill_is_left_running_with_the_parent_handle_held(self):
        from app.services import cli_bridge

        class Killer:
            def __init__(self):
                self.returncode = None
                self.finished = asyncio.Event()
                self.kill = Mock()

            async def wait(self):
                await self.finished.wait()
                return self.returncode

        class Parent:
            pid = 4321
            returncode = None

            def __init__(self):
                self.kill = Mock()

            async def wait(self):
                return 0

        real_wait_for = asyncio.wait_for
        limits = []

        async def short(waiting, timeout):
            limits.append(timeout)
            return await real_wait_for(waiting, 0.01)

        state = cli_bridge._model_refresh_state()
        for stopping, limit in ((False, 5.0), (True, 60.0)):
            with self.subTest(stopping=stopping):
                state.stopping = stopping
                limits.clear()
                killer, parent = Killer(), Parent()
                parent_kill = parent.kill
                held = weakref.ref(parent)
                with patch.object(
                    cli_bridge.asyncio, "create_subprocess_exec", AsyncMock(return_value=killer),
                ), patch.object(cli_bridge, "log_event") as log, patch.object(
                    cli_bridge.asyncio, "wait_for", short,
                ):
                    await cli_bridge._terminate_cli_process(parent)
                self.assertEqual(limits, [limit])
                killer.kill.assert_not_called()
                parent_kill.assert_not_called()  # 끊거나 부모를 먼저 끝내면 hf.exe 를 못 찾는다
                self.assertIsNone(log.call_args.kwargs["taskkill_rc"])
                self.assertEqual(len(state.slow_kills), 1)
                del parent
                gc.collect()
                self.assertIsNotNone(held())  # 늦은 /F 가 재사용된 번호를 치지 않게 쥔다
                killer.returncode = 0
                killer.finished.set()
                await asyncio.wait(set(state.slow_kills), timeout=1)
                await asyncio.sleep(0)
                self.assertEqual(state.slow_kills, set())
                gc.collect()
                self.assertIsNone(held())

    @skipUnless(os.name == "nt", "Windows taskkill process-tree contract")
    async def test_slow_tree_kill_that_fails_late_warns_and_ends_the_parent(self):
        from app.services import cli_bridge

        class Killer:
            returncode = None

            def __init__(self):
                self.finished = asyncio.Event()

            async def wait(self):
                await self.finished.wait()
                return self.returncode

        class Parent:
            pid = 4321

            def __init__(self):
                self.returncode = None

            async def wait(self):
                return self.returncode

            def kill(self):
                self.returncode = 1

        real_wait_for = asyncio.wait_for

        async def short(waiting, timeout):
            return await real_wait_for(waiting, 0.01)

        killer, parent = Killer(), Parent()
        state = cli_bridge._model_refresh_state()
        with patch.object(
            cli_bridge.asyncio, "create_subprocess_exec", AsyncMock(return_value=killer),
        ), patch.object(cli_bridge, "log_event") as log:
            with patch.object(cli_bridge.asyncio, "wait_for", short):
                await cli_bridge._terminate_cli_process(parent)
            self.assertIsNone(parent.returncode)
            killer.returncode = 1
            killer.finished.set()
            await asyncio.gather(*state.slow_kills)
        self.assertEqual(parent.returncode, 1)
        self.assertEqual([call.kwargs["taskkill_rc"] for call in log.call_args_list], [None, 1])

    async def test_shutdown_waits_for_a_left_tree_kill_even_when_cancelled(self):
        from app.services import cli_bridge

        state = cli_bridge._model_refresh_state()
        finished = asyncio.Event()
        late = asyncio.ensure_future(finished.wait())
        state.slow_kills.add(late)
        late.add_done_callback(state.slow_kills.discard)
        stopping = asyncio.create_task(cli_bridge.shutdown_model_refreshes())
        await asyncio.sleep(0.02)
        self.assertFalse(stopping.done())
        stopping.cancel()
        await asyncio.sleep(0.02)
        self.assertFalse(stopping.done())  # 취소돼도 맡겨 둔 정리를 기다린다
        finished.set()
        with self.assertRaises(asyncio.CancelledError):
            await stopping
        self.assertEqual(state.slow_kills, set())

    async def test_shutdown_returns_when_there_is_nothing_to_wait_for(self):
        from app.services import cli_bridge

        await asyncio.wait_for(cli_bridge.shutdown_model_refreshes(), 1)
        await asyncio.wait_for(cli_bridge.shutdown_cli_calls(), 1)

    async def test_slow_tree_kill_that_succeeds_still_collects_the_parent(self):
        from app.services import cli_bridge

        class Killer:
            returncode = 0

            async def wait(self):
                return 0

        class Parent:
            pid = 4321
            returncode = 1
            waited = False

            async def wait(self):
                self.waited = True
                return 1

        parent = Parent()
        with patch.object(cli_bridge, "log_event") as log:
            await cli_bridge._finish_slow_tree_kill(Killer(), parent)
        self.assertTrue(parent.waited)
        log.assert_not_called()

    async def test_wait_slow_kills_warns_when_the_limit_passes(self):
        from app.services import cli_bridge

        state = cli_bridge._model_refresh_state()
        finished = asyncio.Event()
        late = asyncio.ensure_future(finished.wait())
        state.slow_kills.add(late)
        late.add_done_callback(state.slow_kills.discard)
        with patch.object(cli_bridge, "log_event") as log:
            await cli_bridge.wait_slow_kills(timeout=0.01)
        self.assertEqual(log.call_args.args[1], "cli_tree_kill_unfinished")
        self.assertEqual(log.call_args.kwargs["count"], 1)
        self.assertFalse(late.done())
        finished.set()
        await late

    async def test_shutdown_cli_calls_stops_the_calls_the_model_shutdown_leaves(self):
        from app.services import cli_bridge

        ended = []

        def call(name):
            async def run():
                try:
                    await asyncio.sleep(60)
                except asyncio.CancelledError:
                    await asyncio.sleep(0.01)  # 실제 회수처럼 취소 뒤에도 잠시 돈다
                    ended.append(name)
                    raise

            return run

        account = cli_bridge._single_flight_task("account_status", call("account"))
        workspaces = cli_bridge._single_flight_task("workspaces", call("workspaces"))
        await asyncio.sleep(0)
        await asyncio.wait_for(cli_bridge.shutdown_model_refreshes(), 1)
        self.assertFalse(account.done() or workspaces.done())  # 모델 정리는 이 키를 안 건드린다
        await asyncio.wait_for(cli_bridge.shutdown_cli_calls(), 1)
        self.assertEqual(sorted(ended), ["account", "workspaces"])

    async def test_shutdown_cli_calls_keeps_collecting_when_cancelled(self):
        from app.services import cli_bridge

        finished = asyncio.Event()

        async def run():
            try:
                await asyncio.sleep(60)
            except asyncio.CancelledError:
                await finished.wait()
                raise

        cli_bridge._single_flight_task("account_status", run)
        await asyncio.sleep(0)
        stopping = asyncio.create_task(cli_bridge.shutdown_cli_calls())
        await asyncio.sleep(0.02)
        for _ in range(2):  # 두 번째 취소도 회수를 끊지 않는다
            stopping.cancel()
            await asyncio.sleep(0.02)
            self.assertFalse(stopping.done())
        finished.set()
        with self.assertRaises(asyncio.CancelledError):
            await stopping

    def test_app_shutdown_collects_cli_calls_after_every_cli_user_stopped(self):
        from app import main

        source = Path(main.__file__).read_text(encoding="utf-8")
        collect = source.index("cli_bridge.shutdown_cli_calls")
        for stopped in ("periodic_sync.stop", "_stop_history_imports)", "_cancel_background_task(thumbnail_repair_task)", "asset_watcher.stop"):
            self.assertLess(source.index(stopped), collect, stopped)
        self.assertLess(collect, source.index('"shutdown_complete"'))


class CliJobLifecycleTests(IsolatedAsyncioTestCase):
    def setUp(self):
        from app.services import cli_bridge
        self.bridge = cli_bridge
        self.job = Mock()
        self.proc = Mock(pid=123, returncode=None)

        async def finish():
            self.proc.returncode = 0
            return "결과".encode(), b""

        async def reap():
            self.proc.returncode = -1
            return -1

        self.proc.communicate = AsyncMock(side_effect=finish)
        self.proc.wait = AsyncMock(side_effect=reap)
        self.spawn = AsyncMock(return_value=self.proc)
        for target, name, replacement in (
            (cli_bridge, "cli_argv", Mock(return_value=["fake-cli"])),
            (cli_bridge.asyncio, "create_subprocess_exec", self.spawn),
            (cli_bridge.win_job, "new_process_job", Mock(return_value=self.job)),
        ):
            patcher = patch.object(target, name, replacement)
            patcher.start()
            self.addCleanup(patcher.stop)

    async def test_job_normal_output_and_spawn_failure_close_handle(self):
        self.assertEqual(await self.bridge._run("model", "list"), "결과")
        self.assertEqual(self.spawn.call_args.kwargs["creationflags"], self.bridge.win_job.CREATE_SUSPENDED)
        self.job.adopt_suspended.assert_called_once_with(self.proc.pid)
        self.job.terminate.assert_not_called()
        self.job.close.assert_called_once()
        self.job.reset_mock()
        self.spawn.side_effect = OSError("spawn failed")
        with self.assertRaisesRegex(OSError, "spawn failed"):
            await self.bridge._run("model", "list")
        self.job.close.assert_called_once()
        self.job.adopt_suspended.assert_not_called()

    async def test_job_creation_error_or_none_preserves_jobless_output(self):
        for platform, failure in (("nt", None), ("nt", OSError("job unavailable")), ("posix", None)):
            with self.subTest(platform=platform, failure=failure), patch.object(
                self.bridge.win_job, "new_process_job", return_value=None, side_effect=failure
            ), patch.object(self.bridge, "os") as platform_os, patch.object(self.bridge, "log_event") as log:
                platform_os.name = platform
                self.assertEqual(await self.bridge._run("model", "list"), "결과")
                self.assertNotIn("creationflags", self.spawn.call_args.kwargs)
                if platform == "nt":
                    log.assert_called_once()
                    self.assertEqual(log.call_args.args[1], "cli_job_unavailable")
                else:
                    log.assert_not_called()
        self.job.adopt_suspended.assert_not_called()

    async def test_adoption_failure_retries_only_after_reaping_even_if_terminate_fails(self):
        self.job.adopt_suspended.side_effect = OSError("adopt failed")
        self.job.terminate.side_effect = OSError("terminate failed")
        calls = []
        self.proc.kill.side_effect = lambda: calls.append("kill")

        async def reap():
            calls.append("reap")
            self.proc.returncode = -1

        async def spawn(*args, **kwargs):
            calls.append("spawn")
            return self.proc

        self.proc.wait.side_effect = reap
        self.spawn.side_effect = spawn
        self.assertEqual(await self.bridge._run("model", "list"), "결과")
        self.assertEqual(calls, ["spawn", "kill", "reap", "spawn"])
        self.assertEqual(self.spawn.await_count, 2)
        self.assertEqual(self.spawn.call_args_list[0].args, self.spawn.call_args_list[1].args)
        self.assertNotIn("creationflags", self.spawn.call_args_list[1].kwargs)
        self.job.close.assert_called_once()

    async def test_unconfirmed_or_cancelled_reap_never_retries(self):
        for failure in (asyncio.TimeoutError(), OSError("wait failed"), asyncio.CancelledError()):
            with self.subTest(failure=type(failure).__name__):
                self.proc.returncode = None
                self.spawn.reset_mock()
                self.job.reset_mock()
                self.job.adopt_suspended.side_effect = OSError("adopt failed")
                self.proc.wait.side_effect = failure
                expected = asyncio.CancelledError if isinstance(failure, asyncio.CancelledError) else self.bridge.CLIError
                with self.assertRaises(expected):
                    await self.bridge._run("model", "list")
                self.spawn.assert_awaited_once()
                self.job.close.assert_called_once()

    async def test_cancelled_adoption_does_not_restart(self):
        self.job.adopt_suspended.side_effect = asyncio.CancelledError()
        with self.assertRaises(asyncio.CancelledError):
            await self.bridge._run("model", "list")
        self.spawn.assert_awaited_once()
        self.proc.wait.assert_awaited_once()
        self.job.close.assert_called_once()

    async def test_terminate_error_preserves_result_but_recancellation_propagates(self):
        for timeout in (False, True):
            for recancel in (False, True):
                with self.subTest(timeout=timeout, recancel=recancel):
                    self.proc.returncode = None
                    self.spawn.reset_mock()
                    self.job.reset_mock()
                    self.proc.wait.reset_mock()
                    self.job.terminate.side_effect = OSError("terminate failed")
                    self.proc.communicate.side_effect = asyncio.TimeoutError() if timeout else asyncio.CancelledError()
                    self.proc.wait.side_effect = asyncio.CancelledError() if recancel else None
                    expected = self.bridge.CLIError if timeout and not recancel else asyncio.CancelledError
                    with self.assertRaises(expected) as raised:
                        await self.bridge._run("model", "list")
                    if timeout and not recancel:
                        self.assertIn("CLI 타임아웃", str(raised.exception))
                    self.proc.wait.assert_awaited_once()
                    self.job.close.assert_called()
                    self.spawn.assert_awaited_once()
                    self.assertFalse(self.bridge._model_refresh_state().slow_kills)

    async def test_jobless_cancellation_uses_existing_tree_termination(self):
        with patch.object(self.bridge.win_job, "new_process_job", side_effect=OSError()), patch.object(
            self.bridge, "_terminate_cli_process", new_callable=AsyncMock
        ) as terminate:
            self.proc.communicate.side_effect = asyncio.CancelledError()
            with self.assertRaises(asyncio.CancelledError):
                await self.bridge._run("model", "list")
            terminate.assert_awaited_once_with(self.proc, None)
            self.assertNotIn("creationflags", self.spawn.call_args.kwargs)
