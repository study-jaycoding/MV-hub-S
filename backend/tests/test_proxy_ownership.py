"""프록시 ownership 불변식 — 로컬 허브가 어떤 API 를 서버로 위임하는지 고정.

_proxy.is_local_path() 는 '로컬 기본, 목록만 예외'가 아니라 '로컬 목록(_LOCAL_PREFIXES/_LOCAL_EXACT)만
로컬, 나머지 /api/* 는 전부 서버 위임'이다. 그래서 새 로컬-전용 라우트를 목록에 안 넣으면 조용히 서버로
오프록시되어(비공개 로컬 메타·seen·byte-cache 유실) '유령' 버그가 난다.

이 테스트는 '서버로 위임되는 라우트 집합'을 골든 스냅샷으로 고정한다:
  · 새 라우트가 서버로 분류되면(=로컬이어야 할 신규 라우트 오프록시 위험) → 집합 불일치로 실패.
  · 기존 서버 라우트가 사라지거나 분류가 로컬로 바뀌면 → 실패.
로컬로 분류되는 신규 라우트는 안전한 기본값이라 강제 등록하지 않는다(핸들러가 돌아 재분기·미러 처리).
"""

import os
import tempfile
import unittest

# 서버(공유 팀 서버)로 위임되는 /api/* 라우트 — 팀 계정·매니징·크레딧·발행 등 '서버가 진실원천'인 것만.
# ★비공개 로컬 메타/seen/byte-cache 는 여기 없어야 한다(있으면 오프록시 버그).
EXPECTED_SERVER_ROUTES = frozenset(
    {
        "/api/account/hf",
        "/api/admin/audit-events",
        "/api/admin/generation-events",
        # 지금 접속 중(서버 관리 창 설계 C) — 서버 메모리가 원천. 관리자 작업자 허브도 중계로 본다(관리자 확인은 서버).
        "/api/admin/presence",
        "/api/admin/runtime",
        # 에셋 대장(2026-09-30) — 공유 서버가 NAS 를 훑어 가진 대장이 원천. 로컬 locate 는 lookup_for_request 로 서버에 묻는다.
        # 도우미 PC 훑기 — 관리자 PC 의 로컬 허브가 서버 자리를 받아 결과를 올린다(서버만 번호를 만든다).
        "/api/asset-registry/helper/lease",
        "/api/asset-registry/helper/projects",
        "/api/asset-registry/helper/release",
        "/api/asset-registry/helper/renew",
        "/api/asset-registry/helper/result",
        "/api/asset-registry/helper/results",  # 결과물 스냅샷(docs/NAS_RESULTS.md) — 도우미가 서버로 직접
        "/api/asset-registry/lookup",
        "/api/asset-registry/mode",
        "/api/asset-registry/scan",
        "/api/asset-registry/schedule",
        "/api/asset-registry/schedule/claim",
        "/api/asset-registry/status",
        "/api/asset-registry/usage/{registry_asset_id}",
        "/api/asset-sync/link-output",
        "/api/asset-sync/prepare",
        "/api/asset-sync/resolve",
        "/api/asset-sync/verify",
        "/api/asset-sync/locations/{location_id}",
        "/api/auth/access",
        "/api/auth/accounts",
        "/api/auth/accounts/{email}/global-roles",
        "/api/auth/accounts/{email}/hidden",
        "/api/auth/accounts/{email}/reset-password",
        "/api/auth/accounts/{email}/status",
        "/api/auth/login",
        "/api/auth/logout",
        "/api/auth/me",
        "/api/auth/me/name",
        "/api/auth/me/password",
        "/api/auth/register",
        # 일반 로그인과 분리된 10분 workspace 전용 권한 — 발급·상태·해제의 진실원천은 팀 서버.
        "/api/auth/super-admin/elevate",
        "/api/auth/super-admin/revoke",
        "/api/auth/super-admin/status",
        "/api/credits",
        "/api/db-backup",
        "/api/db-backup/latest",
        "/api/db-backup/latest-set",
        "/api/db-backup/sets",
        "/api/db-backup/sets/{backup_set_id}",
        "/api/db-backup/sets/{backup_set_id}/activate",
        "/api/manage/breakdown",
        "/api/manage/balances",
        "/api/manage/console/balance-ledger",
        "/api/manage/hf-missing-apply",
        "/api/manage/hf-missing-candidates",
        "/api/manage/matrix",
        # save-finals 위임 분리(코덱스 합의): 판정(targets)·바이트(content)는 서버 권위 —
        # 본체 GET/POST(save-finals)는 _LOCAL_EXACT(디스크 저장은 이 PC)로 남는다.
        "/api/manage/save-finals/content/{gen_id}",
        "/api/manage/save-finals/targets",
        "/api/manage/planning/{pid}",
        "/api/manage/project-summary",
        "/api/manage/summary",
        "/api/manage/task-projects",
        "/api/manage/tasks",
        "/api/manage/tasks-batch",
        "/api/manage/tasks-batch/delete",
        "/api/manage/tasks-batch/order",
        "/api/manage/tasks/assignees/bulk",
        "/api/manage/tasks/{tid}",
        "/api/manage/tasks/{tid}/assignees/{uid}",
        "/api/manage/tasks/{tid}/generations",
        "/api/manage/tasks/{tid}/generations/{gen_id}",
        "/api/manage/team-overview",
        "/api/manage/team-timeseries",
        "/api/manage/telemetry/push",
        "/api/manage/timeseries",
        "/api/manage/usage-detail-export",
        "/api/manage/usage-export",
        "/api/manage/workspaces",
        # 크레딧 풀·그룹 한도(2026-09-10) — 워크스페이스 단위 팀 설정이라 서버 manage DB 가 진실원천.
        "/api/manage/credit-plan",
        "/api/manage/credit-plan/my-usage",
        # 본인 그룹이 쓸 수 있는 모델 — 그룹·배정의 진실원천이 팀 서버이므로 로컬 허브는 위임한다.
        "/api/manage/credit-plan/my-models",
        # Personal allowance and usage must come from the shared server, not a local copy.
        "/api/manage/credit-plan/my-quota",
        "/api/manage/credit-plan/{workspace_id}",
        "/api/manage/credit-plan/{workspace_id}/settings",
        "/api/manage/credit-plan/{workspace_id}/topups",
        "/api/manage/credit-plan/{workspace_id}/receipts",
        # 관리 표(2026-09-21) — 계정·그룹·프로젝트 참여의 진실원천이 팀 서버라 위임한다(쓰기는 칸마다 기존 API).
        "/api/manage/member-table",
        # 워크스페이스 콘솔(2026-09-29) — 메인·서브 표식과 조율 개요의 진실원천은 팀 서버.
        "/api/manage/console/allocation-base",
        "/api/manage/console/main",
        "/api/manage/console/overview",
        "/api/manage/console/workspaces",
        "/api/manage/console/workspaces/{workspace_id}",
        "/api/manage/console/workspaces/{workspace_id}/hf-sync",
        "/api/members",
        "/api/members/{uid}/global-roles",
        "/api/notifications/comments",
        "/api/notifications/comments/seen-all",
        "/api/provider",
        # /api/ready 는 2026-10-03 부터 로컬 — 업데이터가 설치 확인에 쓰는 '이 허브'의 준비 상태다.
        "/api/share/publish-bundle",
        # 코멘트 그림이 실린 발행 묶음의 새 판 입구 — 받는 곳은 팀 서버(옛 서버엔 없어 허브가 '업데이트 필요'를 안다).
        "/api/share/publish-bundle-v2",
        # Shared command authority and its replay receipts belong to the team server.
        "/api/share/capabilities",
        "/api/share/resolve-usage",
        "/api/share/resolve-usage/state",
        "/api/share/command-state/{gen_id}",
        "/api/share/commands",
        "/api/share/edit-finals",  # 내릴 수 있는 이전 최종은 팀 서버의 기록으로 가린다
        # 업데이트 공지 목록·고정·읽음은 팀 공용 상태라 공유 서버 DB가 진실원천이다.
        "/api/update-notices",
        "/api/update-notices/admin/item",
        "/api/update-notices/admin/list",
        "/api/update-notices/admin/register",
        "/api/update-notices/admin/{notice_id}",
        "/api/update-notices/admin/{notice_id}/announce",
        "/api/update-notices/admin/{notice_id}/pin",
        "/api/update-notices/seen-all",
        "/api/update-notices/{notice_id}/seen",
    }
)


class ProxyOwnershipTests(unittest.TestCase):
    def setUp(self):
        # 라우트 열거만 하지만, app import 가 config/DB 를 건드려도 안전하게 임시 DB 로.
        self.tmp = tempfile.TemporaryDirectory()
        self.old_db = os.environ.get("CONTENT_HUB_DB")
        os.environ["CONTENT_HUB_DB"] = os.path.join(self.tmp.name, "content_hub.db")

    def tearDown(self):
        if self.old_db is None:
            os.environ.pop("CONTENT_HUB_DB", None)
        else:
            os.environ["CONTENT_HUB_DB"] = self.old_db
        self.tmp.cleanup()

    def _server_routes(self) -> set[str]:
        from app.main import app
        from app.routers._proxy import is_local_path

        seen: set[str] = set()
        server: set[str] = set()
        for r in app.routes:
            p = getattr(r, "path", None)
            if not p or not p.startswith("/api") or p in seen:
                continue
            seen.add(p)
            if not is_local_path(p):
                server.add(p)
        return server

    def test_server_delegated_routes_frozen(self):
        server = self._server_routes()
        extra = sorted(server - EXPECTED_SERVER_ROUTES)
        missing = sorted(EXPECTED_SERVER_ROUTES - server)
        self.assertEqual(
            (extra, missing),
            ([], []),
            "프록시 분류 변경 감지 — extra=새로 서버로 감(로컬이어야 할 신규 라우트 오프록시 위험?), "
            f"missing=서버 목록에서 사라짐. extra={extra} missing={missing}. "
            "의도된 변경이면 EXPECTED_SERVER_ROUTES 를 갱신하라(오프록시 버그가 아닌지 확인 후).",
        )

    def test_local_dispatch_routes_are_local(self):
        # ★회귀 방지: 핸들러가 로컬/서버로 재분기하는 by-id 코멘트·seen·byte-cache 는 반드시 로컬로 들어와야 한다.
        from app.routers._proxy import is_local_path

        for p in (
            "/api/slack/link",
            "/api/slack/link/start",
            "/api/slack/link/verify",
            "/api/admin/slack",
            "/api/open/generation/g1",
            "/api/open/claim",
            "/api/open/ack",
            "/api/open/native",
            "/api/generation-comments/c1",
            "/api/generation-comments/c1/seen",
            "/api/manage/save-finals/reveal",
            "/api/cache-all",
            "/api/generations/g1/comments/read",
            # 어셋 그림 코멘트 — 핸들러가 기대값 대조·로컬 장부를 본 뒤 비공개=로컬·공유=서버로 나눈다(미들웨어가 먼저 보내면 대조가 빠진다)
            "/api/assets/comments-v2",
            "/api/assets/comments/c1/drawings/d1",
            "/api/assets/comments/c1/drawings/d1/thumb",
            "/api/sync-status",  # 로컬 허브 자기 상태 — 서버 위임 금지
            "/api/scenes/backup",  # 개인 캔버스 — 팀 서버 전송 금지
            "/api/scenes/cards",   # 개인 캔버스 카드 소속 — 위와 같은 이유
            "/api/scene-keeps",  # 계정 대조·묶음 후 핸들러가 직접 중계
            "/api/scene-keeps/restore",  # 복원 쓰기는 이 PC의 계정 DB
            "/api/scene-keeps/0123456789abcdef0123456789abcdef",
            "/api/scene-keeps/0123456789abcdef0123456789abcdef/envelope",
            "/api/registry-helper/scan",  # 에셋 대장 도우미 — 이 PC 가 NAS 를 읽는다(서버로 보내면 서버가 훑으려 든다)
            "/api/registry-helper/status",
            "/api/app-windows/kt-generations/g1/references",
            "/api/app-windows/kt-generations/g1/info",  # 이 PC의 접수 기록만 사용
            "/api/share/intents/i1",  # 늦은 공유·최종 요청의 원장 — 이 허브에만 있다(Jay 결정 10A)
            "/api/share/intents/outcomes",  # 같은 원장을 한 번에(Codex 63회차)
        ):
            self.assertTrue(is_local_path(p), f"{p} 는 로컬로 들어와 핸들러가 재분기해야 한다(서버 오프록시 금지)")

    def test_sample_real_paths_match_templates(self):
        # 파라미터 실경로가 템플릿과 같은 분류인지(스냅샷이 템플릿경로 기준이라 안전성 확인).
        from app.routers._proxy import is_local_path

        self.assertFalse(is_local_path("/api/manage/tasks/t1/assignees/u1"))  # server
        self.assertFalse(is_local_path("/api/auth/accounts/a%40x.com/status"))  # server
        self.assertTrue(is_local_path("/api/generations/abc/history"))  # local
        self.assertTrue(is_local_path("/api/generations/resolve-used"))
        self.assertTrue(is_local_path("/api/trash/xyz"))  # local


if __name__ == "__main__":
    unittest.main()
