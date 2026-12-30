# 백그라운드 작업 목록

> 이 파일은 `python tools/gen_inventory.py` 가 코드에서 뽑아 만든다. **손으로 고치지 않는다** — 다음 생성 때 사라진다.
> 코드와 어긋나면 `backend/tests/test_docs_inventory_fresh.py` 가 실패한다. 그때는 위 명령을 다시 돌리고 문서 커밋으로 올린다.

뽑는 규칙과 한계:

- **① 기동 때** = `backend/app/main.py` 의 lifespan(`@asynccontextmanager`) 안에서 부르는 `X.start()`·`threading.Thread`·`asyncio.create_task`·`start_*`/`schedule_*` 호출. **조건** 은 그 호출을 둘러싼 `if` 를 소스 그대로 옮긴 것이다 — 실행 모드(공유 서버 본체 / 작업자 허브 / test_dev)별 차이가 여기서 갈린다.
- **② 응답 뒤** = FastAPI `BackgroundTasks.add_task(…)`. **③ 그 밖의 동시성 시작점** = `Thread`·`Timer`·`asyncio.create_task`·`ensure_future`·`run_coroutine_threadsafe` 자리 전부다(`backend/app`·`backend/*.py`·루트 `*.py`). **오래 도는 루프**(①의 `X.start()` 가 안에서 띄우는 `self._run()` 류)와 **짧게 끝나는 내부 태스크**(소켓 송신기·단일 비행 등)가 섞여 있으니 대상 칸으로 구분한다. 요청 하나 동안만 도는 `asyncio.to_thread` 는 뺐다.
- **④ 작업자 에이전트** = `agent_push.py` 를 인자와 함께 실행하는 스크립트(`--watch` 가 상주 모드)와, 그 파일에서 `while True:` 를 가진 함수. 뒤쪽은 **상주 루프 후보일 뿐**이다 — 파일을 끝까지 읽는 짧은 반복도 같은 꼴이라 섞여 있다(상주 루프의 본체는 `main`).
- 주기·간격·중지 방법은 기계로 안 나온다 — 정의 모듈의 머리말과 [환경변수 목록](env_vars.md)의 `*_INTERVAL` 을 본다.

## ① 기동 때 시작되는 것 (lifespan)

| 대상 | 방식 | 조건 | 정의 모듈 |
| --- | --- | --- | --- |
| `cli_bridge.start_model_refreshes` | 호출 | 항상 | `backend/app/services/cli_bridge.py` |
| `_prewarm (name=thumb-prewarm)` | Thread | not _proxy.is_shared_team_server() | `backend/app/main.py` |
| `server_relocation.refresh (name=server-relocation-boot)` | Thread | 항상 | `backend/app/services/server_relocation.py` |
| `periodic_sync` | start() | AUTH_ENABLED and not READ_ONLY | `backend/app/services/syncer.py` |
| `_start_worker_backup_bootstrap` | 호출 | _proxy.is_worker_hub() | `backend/app/main.py` |
| `registry_helper.schedule_loop() (name=asset-registry-schedule-claim)` | create_task | _proxy.is_worker_hub() and not READ_ONLY | `backend/app/routers/registry_helper.py` |
| `registry_helper.schedule_loop` | 호출 | _proxy.is_worker_hub() and not READ_ONLY | `backend/app/routers/registry_helper.py` |
| `periodic_result_probe` | start() | _proxy.is_worker_hub() and MANAGE_ENABLED and not READ_ONLY | `backend/app/services/result_probe.py` |
| `periodic_backup` | start() | 항상 | `backend/app/services/backup.py` |
| `periodic_sweeper` | start() | not READ_ONLY | `backend/app/services/temp_sweeper.py` |
| `periodic_media_preservation` | start() | MEDIA_PRESERVATION_ENABLED and not READ_ONLY | `backend/app/services/media_preservation.py` |
| `asset_registry_controller` | start() | ASSET_REGISTRY_ENABLED and not READ_ONLY | `backend/app/services/asset_registry.py` |
| `periodic_share_state_reconciler` | start() | 항상 | `backend/app/services/share_state_reconciler.py` |
| `slack_notifier` | start() | not READ_ONLY | `backend/app/services/slack_notify.py` |
| `hf_org_collector` | start() | 항상 | `backend/app/services/hf_org_usage_collector.py` |
| `asset_sync_worker` | start() | not READ_ONLY | `backend/app/services/asset_sync.py` |
| `asset_watcher` | start() | 항상 | `backend/app/services/asset_watcher.py` |
| `startup_history_audit() (name=history-startup-audit)` | create_task | 항상 | `backend/app/services/history_autofill.py` |
| `startup_thumbnail_repair() (name=thumbnail-repair)` | create_task | 항상 | `backend/app/services/thumbnail_repair.py` |
| `remote_realtime_bridge` | start() | _proxy.is_worker_hub() | `backend/app/main.py` |
| `resolve_selection_monitor` | start() | not _proxy.is_shared_team_server() | `backend/app/services/resolve_selection_monitor.py` |
| `schedule_telemetry_drain` | 호출 | _proxy.is_worker_hub() | `backend/app/routers/_telemetry.py` |
| `balance_retry_loop() (name=balance-retry)` | create_task | _proxy.is_worker_hub() and balance_delivery_enabled() | `backend/app/routers/_telemetry.py` |
| `_runtime_report_loop(_METRICS_LOG_INTERVAL) (name=runtime-metrics-log)` | create_task | _METRICS_LOG_INTERVAL > 0 | `backend/app/main.py` |
| `agent_chat.service.start_image_cleanup` | 호출 | agent_chat_enabled() and not READ_ONLY | `backend/app/routers/agent_chat.py` |
| `start_queued_logging` | 호출 | 항상 | `backend/app/services/operational_logging.py` |
| `_start_native_drag_heartbeat` | 호출 | 항상 | `backend/app/main.py` |
| `windows_drag.start_background` | 호출 | 항상 | `backend/app/services/windows_drag.py` |

## ② 응답 뒤에 도는 것 (BackgroundTasks)

| 파일 | 함수 | 대상 |
| --- | --- | --- |
| `backend/app/routers/assets.py` | `project_tree` | `lambda: thumbs.prewarm_asset_thumbs(asset_tree.collect_media(children,…` |
| `backend/app/routers/hf_balance.py` | `receive_observations` | `manager.broadcast` |
| `backend/app/routers/ingest.py` | `_ingest_in_scope` | `manager.broadcast` |
| `backend/app/routers/ingest.py` | `ingest_account_report` | `manager.broadcast` |
| `backend/app/routers/library.py` | `_schedule_remote_thumb_prewarm` | `thumbs.prewarm_remote_thumbs` |
| `backend/app/routers/library.py` | `_stamped_download` | `lambda: tmp.unlink(missing_ok=True)` |
| `backend/app/routers/library.py` | `download_media` | `lambda: tmp.unlink(missing_ok=True)` |
| `backend/app/routers/share.py` | `_finish_proxy_final` | `_preserve_final_media` |
| `backend/app/routers/share.py` | `finalize` | `_preserve_final_media` |

## ③ 그 밖의 동시성 시작점

| 파일 | 함수 | 방식 | 대상 |
| --- | --- | --- | --- |
| `agent_push.py` | `_run_with_tree_kill` | Thread | `_read_pipe` |
| `backend/app/main.py` | `_start_native_drag_heartbeat` | create_task | `heartbeat (name=native-drag-loop-heartbeat)` |
| `backend/app/main.py` | `_start_worker_backup_bootstrap` | create_task | `_worker_backup_bootstrap() (name=worker-backup-bootstrap)` |
| `backend/app/repo/share_state_intents.py` | `async_share_state_action_locks` | create_task | `asyncio.to_thread(_hold_sync_gate) (name=share-state-identity-gate)` |
| `backend/app/routers/_telemetry.py` | `_schedule_on_loop` | create_task | `_drain_soon() (name=telemetry-drain)` |
| `backend/app/routers/assets.py` | `_generation_drag_files` | create_task | `resolve(asset, own)` |
| `backend/app/routers/assets.py` | `_generation_drag_files` | create_task | `resolve({"file_path": url}, False)` |
| `backend/app/routers/assets.py` | `_generation_request` | create_task | `watch_connection()` ×2 |
| `backend/app/routers/assets.py` | `_generation_request` | create_task | `watch_context()` ×2 |
| `backend/app/routers/assets.py` | `_native_drag_pinned` | create_task | `watch_disconnect()` |
| `backend/app/routers/board_original.py` | `OriginalResponse.__call__` | create_task | `monitor()` |
| `backend/app/routers/board_original.py` | `OriginalResponse.__call__` | create_task | `response(response_scope, receive, guarded_send)` |
| `backend/app/routers/comfy.py` | `_start_run` | Thread | `_run_comfy_job_worker` |
| `backend/app/routers/comfy.py` | `collect_unresolved_run` | Thread | `_collect_run_worker` |
| `backend/app/routers/gen_requests.py` | `_release_claim_on_abort` | create_task | `release_claim(acc["email"], realtime_scope(acc), rid, agent_id)` |
| `backend/app/routers/mcp_v2.py` | `submit_plan` | ensure_future | `asyncio.to_thread(_claim, gate, ctx.client, plan_id, plan["workspace"]…` |
| `backend/app/services/agent_chat.py` | `AgentChat._run` | Thread | `copy_context().run` |
| `backend/app/services/agent_chat.py` | `AgentChat._run` | Timer | `self._timeout` |
| `backend/app/services/agent_chat.py` | `AgentChat.start_turn` | Thread | `copy_context().run` |
| `backend/app/services/agent_chat_codex.py` | `_run_job` | Thread | `watch` |
| `backend/app/services/agent_chat_codex.py` | `plan_name` | Timer | `job.terminate` |
| `backend/app/services/agent_chat_codex_probe.py` | `capture` | Thread | `server.serve_forever` |
| `backend/app/services/agent_chat_process.py` | `JobProcess.feed` | Thread | `write` |
| `backend/app/services/agent_chat_process.py` | `JobProcess.start` | Thread | `self._drain_stderr` |
| `backend/app/services/asset_destination.py` | `root_reachable` | Thread | `probe (name=asset-root-check)` |
| `backend/app/services/asset_destination_admission.py` | `check_filesystem` | Thread | `run (name=asset-admission-check)` |
| `backend/app/services/asset_registry.py` | `AssetRegistryController.request_scan` | create_task | `self._run(project_ids, mode)` |
| `backend/app/services/asset_registry.py` | `AssetRegistryController.start` | create_task | `self._loop() (name=asset-registry-loop)` |
| `backend/app/services/asset_registry_helper.py` | `HelperController._project_run` | create_task | `self._renew_loop(lease_id)` |
| `backend/app/services/asset_sync.py` | `start` | create_task | `run_backfill() (name=asset-sync-backfill)` |
| `backend/app/services/asset_sync.py` | `start` | create_task | `run_generation_worker() (name=generation-asset-destinations)` |
| `backend/app/services/asset_sync.py` | `start` | create_task | `run_worker() (name=asset-sync-worker)` |
| `backend/app/services/asset_watcher.py` | `_Watcher._ensure_health_timer_locked` | Timer | `self._health_check` |
| `backend/app/services/asset_watcher.py` | `_Watcher._flush` | run_coroutine_threadsafe | `manager.broadcast_all( {"type": "assets_changed", "projects": projects…` |
| `backend/app/services/asset_watcher.py` | `_Watcher._start_timer_locked` | Timer | `self._flush` |
| `backend/app/services/async_tools.py` | `to_thread_non_abandon` | create_task | `asyncio.to_thread(func, *args, **kwargs)` |
| `backend/app/services/backup.py` | `PeriodicBackup.start` | create_task | `self._run() (name=periodic-backup)` |
| `backend/app/services/clean_feed_session.py` | `Hub._close_conn` | ensure_future | `self._safe_close(conn.ws, code)` |
| `backend/app/services/clean_feed_session.py` | `Hub._ensure_watcher` | create_task | `self._watcher()` |
| `backend/app/services/clean_feed_session.py` | `Hub._send_assign` | ensure_future | `send()` |
| `backend/app/services/clean_feed_session.py` | `Hub.serve_ws` | create_task | `self._sender(sess, conn)` |
| `backend/app/services/clean_feed_session.py` | `_SessionBound.__call__` | create_task | `watch()` |
| `backend/app/services/clean_feed_window.py` | `FeedWindows.start` | Thread | `self._run (name=clean-feed-window)` |
| `backend/app/services/cli_bridge.py` | `_ensure_cost_writer` | create_task | `_cost_writer()` |
| `backend/app/services/cli_bridge.py` | `_single_flight_task` | create_task | `factory()` |
| `backend/app/services/cli_bridge.py` | `_stop_cli_tasks` | ensure_future | `drain()` |
| `backend/app/services/cli_bridge.py` | `_terminate_cli_process` | ensure_future | `_finish_slow_tree_kill(killer, proc)` |
| `backend/app/services/hf_org_usage_collector.py` | `Collector.start` | Thread | `self.run (name=hf-org-usage)` |
| `backend/app/services/history_autofill.py` | `_start_history_task` | create_task | `_run_history_import(key, dict(acc), account_scope=captured_scope)` |
| `backend/app/services/history_autofill.py` | `schedule_history_auto_start._spawn` | create_task | `auto_start_history_import(account_email, reason="gap") (name=history-gap-auto-start)` |
| `backend/app/services/kt_window.py` | `clear` | Timer | `_cut` |
| `backend/app/services/kt_window.py` | `fill` | Timer | `_cut` |
| `backend/app/services/media_preservation.py` | `PeriodicMediaPreservation.start` | create_task | `self._run() (name=media-preservation)` |
| `backend/app/services/media_preservation.py` | `_claim_and_process_non_abandon` | create_task | `process()` |
| `backend/app/services/mvboard_install.py` | `bring_board_forward` | Thread | `run (name=mvboard-front)` |
| `backend/app/services/mvboard_watch.py` | `BoardWatch.subscribe` | Thread | `self._run (name=mvboard-watch)` |
| `backend/app/services/operational_logging.py` | `_QueuedLogOutput.__init__` | Thread | `self._consume (name=native-drag-log-output)` |
| `backend/app/services/remote_realtime.py` | `RemoteRealtimeBridge._consume` | create_task | `websocket.recv()` |
| `backend/app/services/remote_realtime.py` | `RemoteRealtimeBridge.start` | create_task | `self._run() (name=remote-realtime-bridge)` |
| `backend/app/services/resolve_panel.py` | `cache` | create_task | `worker()` |
| `backend/app/services/resolve_panel_installer.py` | `start_background_install` | Thread | `run_startup_install (name=resolve-panel-install)` |
| `backend/app/services/resolve_queue.py` | `run_non_abandon` | create_task | `coro` |
| `backend/app/services/resolve_selection_monitor.py` | `ResolveSelectionMonitor._queue_quick` | create_task | `self._drain_quick() (name=resolve-usage-quick)` |
| `backend/app/services/resolve_selection_monitor.py` | `ResolveSelectionMonitor._read_selections` | create_task | `self._drain_usage() (name=resolve-usage)` |
| `backend/app/services/resolve_selection_monitor.py` | `ResolveSelectionMonitor._start_process` | create_task | `self._read_selections(self._process) (name=resolve-selection-reader)` |
| `backend/app/services/resolve_selection_monitor.py` | `ResolveSelectionMonitor._start_process` | create_task | `self._watch_silence(self._process) (name=resolve-selection-silence)` |
| `backend/app/services/resolve_selection_monitor.py` | `ResolveSelectionMonitor.start` | create_task | `self._run() (name=resolve-selection-monitor)` |
| `backend/app/services/resolve_selection_worker.py` | `_exit_when_stdin_closes` | Thread | `watch (name=parent-stdin-watch)` |
| `backend/app/services/resolve_usage_team.py` | `UsagePublisher.tick` | Thread | `self._drain (name=resolve-usage-send)` |
| `backend/app/services/result_probe.py` | `PeriodicResultProbe.start` | create_task | `self._run() (name=result-probe)` |
| `backend/app/services/scan_ahead.py` | `ScanAhead.read` | Thread | `self._work (name=scan-ahead)` |
| `backend/app/services/share_state_reconciler.py` | `PeriodicShareStateReconciler.start` | create_task | `self._run() (name=share-state-reconciler)` |
| `backend/app/services/slack_notify.py` | `SlackNotifier.start` | create_task | `self._run() (name=slack-notifier)` |
| `backend/app/services/syncer.py` | `PeriodicSync.start` | create_task | `self._run() (name=periodic-sync)` |
| `backend/app/services/temp_sweeper.py` | `PeriodicSweeper.start` | create_task | `self._run() (name=temp-sweeper)` |
| `backend/app/services/win_job.py` | `_Pump.__init__` | Thread | `self._read (name=resolve-child-stderr)` |
| `backend/app/services/win_job.py` | `_Pump.__init__` | Thread | `self._read (name=resolve-child-stdout)` |
| `backend/app/services/win_job.py` | `_Pump.__init__` | Thread | `self._write (name=resolve-child-stdin)` |
| `backend/app/services/win_job.py` | `_adopt` | Thread | `work (name=resolve-child-adopt)` |
| `backend/app/services/windows_drag.py` | `Resident.start` | Thread | `self._supervise` |
| `backend/app/services/windows_drag.py` | `_Helper.__init__` | Thread | `self._read` |
| `backend/app/services/windows_drag.py` | `_Helper.__init__` | Thread | `self._write` |
| `backend/app/services/windows_drag.py` | `_run_worker` | Thread | `read_commands` |
| `backend/app/services/windows_drag.py` | `_run_worker` | Thread | `watch_parent` |
| `backend/app/services/windows_drag.py` | `_run_worker` | Thread | `watch_tracking` |
| `backend/app/services/worker_backup.py` | `PeriodicWorkerBackupUpload.start` | create_task | `self._run() (name=periodic-worker-backup)` |
| `backend/app/usecases/comfy_usage.py` | `schedule_initial` | Thread | `_initial_worker` |
| `backend/app/usecases/gen_requests.py` | `_schedule_request_estimate` | create_task | `_record_request_estimate(gen_id, account_email, payload)` |
| `backend/app/usecases/hf_missing.py` | `trash_missing_generations.existence` | create_task | `_ask(key)` |
| `backend/app/ws.py` | `ConnectionManager._debounced_notify` | create_task | `self._debounced_notify()` |
| `backend/app/ws.py` | `ConnectionManager._deliver` | create_task | `self._collect(client, "overflow")` |
| `backend/app/ws.py` | `ConnectionManager._schedule_notify` | create_task | `self._debounced_notify()` |
| `backend/app/ws.py` | `ConnectionManager.broadcast_threadsafe` | create_task | `self.broadcast(message, account_uid)` |
| `backend/app/ws.py` | `ConnectionManager.connect` | create_task | `self._sender_loop(client)` |
| `backend/app/ws.py` | `ConnectionManager.watch_board.deliver` | create_task | `self._collect(client, "overflow")` |
| `open_link.py` | `run` | Thread | `request` |
| `run_agent_session.py` | `_claude_version` | Thread | `lambda: out.append(proc.stdout.read(cap + 1))` |
| `run_agent_session.py` | `_start_claude_install` | Thread | `_claude_install_after_commit (name=claude-install-after-commit)` |
| `run_agent_session.py` | `_start_claude_install` | Thread | `_claude_install_quietly (name=claude-install)` |
| `run_agent_session.py` | `_start_install_requests.watch` | Thread | `_run_requested_install` |
| `run_agent_session.py` | `_start_install_requests` | Thread | `watch (name=agent-install-requests)` |
| `run_agent_session.py` | `_start_open_link_registration` | Thread | `_register_after_update_commit (name=open-link-after-commit)` |

## ④ 작업자 에이전트 (`agent_push.py`)

실행하는 스크립트: `MV_agent.bat`

| `while True` 를 가진 함수(상주 루프 후보) |
| --- |
| `_end_cli_job` |
| `_file_fingerprint` |
| `_masked_password_input` |
| `_upload_for_media` |
| `execute_pending` |
| `main` |
| `wait_for_local_pair` |
