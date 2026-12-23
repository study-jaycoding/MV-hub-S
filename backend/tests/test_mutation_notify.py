from app.mutation_notify import (
    DOMAIN_ASSETS,
    DOMAIN_LIBRARY,
    DOMAIN_MANAGE,
    notification_domains,
    parse_mutation_origin,
    without_unchanged_library,
)


def _notifies_library(method: str, path: str, status: int) -> bool:
    """라이브러리 synced 방송 여부 — 현행 판정 함수 notification_domains 로 본다."""
    return DOMAIN_LIBRARY in notification_domains(method, path, status)


def test_polling_and_estimate_posts_do_not_broadcast_synced():
    paths = (
        "/api/cost",
        "/api/download/names",
        "/api/generations/batch",
        "/api/generations/comment-counts",
        "/api/ingest/known-jobs",
        "/api/projects/folder-counts/batch",
    )
    for path in paths:
        assert not _notifies_library("POST", path, 200)
    assert notification_domains("POST", "/api/generations/resolve-used", 200) == ()


def test_non_library_side_effect_posts_do_not_force_library_reload():
    paths = (
        "/api/comfy/parse",
        "/api/comfy/run",
        "/api/assets/reveal",
        "/api/assets/clipboard-copy",
        "/api/agent/sync",
        "/api/agent/reinspect",
        "/api/manage/telemetry/push",
    )
    for path in paths:
        assert not _notifies_library("POST", path, 200)


def test_canvas_recovery_polls_and_ack_do_not_reload_library():
    # 2.5초마다 도는 조회 — 신호를 내면 그때마다 목록 전체를 다시 읽는다
    assert notification_domains("POST", "/api/comfy/canvas-runs/resolve", 200) == ()
    assert notification_domains("POST", "/api/gen-requests/canvas-links/resolve", 200) == ()
    # 실행마다 한 번 — 뒤쪽 저장이 스스로 신호를 내므로(2-15) ack 의 신호는 두 번째 다시 받기였다
    assert notification_domains("POST", "/api/comfy/canvas-runs/ack", 200) == ()
    assert _notifies_library("POST", "/api/gen-requests/canvas-links/repair", 200)


def test_scene_backup_asset_metadata_and_comfy_settings_use_their_own_refresh_channels():
    assert not _notifies_library("PUT", "/api/scenes/backup", 200)
    assert notification_domains("POST", "/api/scenes/notebook/close", 200) == ()
    assert notification_domains("PUT", "/api/edit-docs/backup", 200) == ()
    assert notification_domains("POST", "/api/edit-docs/backup/restore", 200) == ()
    assert not _notifies_library("PUT", "/api/comfy/settings", 200)
    assert not _notifies_library("PUT", "/api/assets/files/meta", 200)
    assert not _notifies_library("POST", "/api/assets/upload", 200)


def test_shared_server_login_and_settings_do_not_reload_library():
    assert notification_domains("POST", "/api/shared-server/login", 200) == ()
    assert notification_domains("POST", "/api/shared-server/logout", 200) == ()
    assert notification_domains("POST", "/api/shared-server/url", 200) == ()


def test_asset_writes_use_only_the_asset_refresh_channel():
    assert notification_domains("PUT", "/api/assets/files/meta", 200) == (DOMAIN_ASSETS,)
    assert notification_domains("POST", "/api/assets/upload", 200) == (DOMAIN_ASSETS,)
    assert notification_domains("POST", "/api/assets/comments/read", 200) == (DOMAIN_ASSETS,)
    assert notification_domains("POST", "/api/assets/reveal", 200) == ()
    assert notification_domains("POST", "/api/assets/clipboard-copy", 200) == ()
    assert notification_domains("POST", "/api/assets/locate", 200) == ()  # 자동 복구 찾기는 읽기뿐


def test_native_drag_does_not_broadcast_asset_changes():
    # Both a completed drag and an expired gesture return 200 without a mutation.
    assert notification_domains("POST", "/api/assets/native-drag", 200) == ()
    assert notification_domains("POST", "/api/assets/native-drag-extra", 200) == (DOMAIN_ASSETS,)


def test_manage_writes_use_manage_channel_and_hf_cleanup_also_changes_library():
    assert notification_domains("POST", "/api/manage/telemetry/push", 200) == (DOMAIN_MANAGE,)
    assert notification_domains("PATCH", "/api/manage/tasks/t1", 200) == (DOMAIN_MANAGE,)
    assert notification_domains("POST", "/api/manage/hf-missing-apply", 200) == (
        DOMAIN_LIBRARY,
        DOMAIN_MANAGE,
    )


def test_real_successful_mutation_still_broadcasts_synced():
    assert _notifies_library("PUT", "/api/generations/g1/tags", 200)
    assert _notifies_library("POST", "/api/gen-requests", 201)
    assert _notifies_library("POST", "/api/comfy/save-to-library", 200)
    assert _notifies_library("POST", "/api/projects/assign", 200)
    assert notification_domains("POST", "/api/projects/assign", 200) == (DOMAIN_LIBRARY,)

def test_generation_comment_confirmation_uses_the_existing_library_sync():
    assert notification_domains("POST", "/api/generation-comments/c1/seen", 200) == (DOMAIN_LIBRARY,)
    assert notification_domains("POST", "/api/generations/g1/comments/read", 200) == (DOMAIN_LIBRARY,)


def test_get_and_failed_mutation_do_not_broadcast_synced():
    assert not _notifies_library("GET", "/api/generations", 200)
    assert not _notifies_library("POST", "/api/gen-requests", 400)
    assert not _notifies_library("POST", "/api/gen-requests", 307)


def test_marked_unchanged_write_drops_only_the_library_domain():
    both = (DOMAIN_LIBRARY, DOMAIN_MANAGE)
    assert without_unchanged_library(both, True) == (DOMAIN_MANAGE,)
    assert without_unchanged_library(both, False) == both
    assert without_unchanged_library((DOMAIN_LIBRARY,), True) == ()
    assert without_unchanged_library((), True) == ()


def test_mutation_origin_accepts_only_bounded_safe_identifiers():
    assert parse_mutation_origin("client_a-123", "mutation_b-456") == (
        "client_a-123",
        "mutation_b-456",
    )
    assert parse_mutation_origin(None, "mutation_b-456") is None
    assert parse_mutation_origin("short", "mutation_b-456") is None
    assert parse_mutation_origin("client_a-123", "../invalid") is None


def _balance_report_domains(monkeypatch, matched):
    from types import SimpleNamespace
    from app.models import IngestIn, IngestOut
    from app.routers import ingest
    from app.repo import manage
    account=dict(email='artist@example.test',creator_uid='user_artist')
    request=SimpleNamespace(state=SimpleNamespace())
    monkeypatch.setattr(ingest,'MANAGE_ENABLED',True)
    monkeypatch.setattr(ingest,'_agent_write_acc',lambda _:account)
    monkeypatch.setattr(ingest._proxy,'proxying',lambda:False)
    def core(*args,notes,**kwargs):
        notes.update(status_changed=False,identity_changed=False)
        return IngestOut(inserted=0,updated=0,unchanged=0,skipped=0,errors=0,linked_uid=account['creator_uid'])
    monkeypatch.setattr(ingest,'_ingest_core',core)
    calls=[]
    def transactions(*args):
        calls.append(True)
        if matched is None:
            raise RuntimeError('result not known')
        return dict(stored=0,rejected=0,inserted=0,matched=matched)
    monkeypatch.setattr(manage,'record_transactions',transactions)
    ingest.ingest(IngestIn(jobs=[],account_status=dict(email=account['email'])),request)
    assert calls
    return without_unchanged_library(notification_domains('POST','/api/ingest',200),getattr(request.state,'library_unchanged',False))


def test_balance_metadata_only_report_does_not_signal_library_change(monkeypatch):
    assert DOMAIN_LIBRARY not in _balance_report_domains(monkeypatch,0)


def test_transaction_match_keeps_library_change_signal(monkeypatch):
    assert DOMAIN_LIBRARY in _balance_report_domains(monkeypatch,1)


def test_unknown_transaction_result_keeps_library_change_signal(monkeypatch):
    assert DOMAIN_LIBRARY in _balance_report_domains(monkeypatch,None)


def test_graph_notes_save_does_not_notify_library_or_assets():
    from app.mutation_notify import notification_domains
    assert notification_domains('PUT', '/api/assets/graph-notes', 200) == ()
    assert notification_domains('PUT', '/api/assets/graph-notes', 409) == ()


def test_asset_resolve_only_skips_library_notification():
    for path in ("local-asset-sync/resolve", "asset-sync/resolve"):
        assert not notification_domains("POST", "/api/" + path, 200)
    for path in ("local-asset-sync/register", "local-asset-sync/retry", "asset-sync/upload",
                 "local-asset-sync/destinations/approve"):
        assert _notifies_library("POST", "/api/" + path, 200)
