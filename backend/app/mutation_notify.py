"""데이터 영역별 변경 알림의 HTTP 계약.

본 서버 미들웨어와 로컬 데이터 프록시가 같은 판정·요청 출처 규칙을 써야 한다. 이 규칙이
갈라지면 조회형 POST가 프록시에서만 ``synced``를 방송하거나 독립 창 갱신이 누락된다.
"""

from __future__ import annotations

import re
from typing import Optional

MutationOrigin = tuple[str, str]

CLIENT_ID_HEADER = "X-MVHub-Client-Id"
MUTATION_ID_HEADER = "X-MVHub-Mutation-Id"
MUTATION_DOMAINS_HEADER = "X-MVHub-Mutation-Domains"

DOMAIN_LIBRARY = "library"
DOMAIN_ASSETS = "assets"
DOMAIN_MANAGE = "manage"

_NOTIFY_EXCLUDE = (
    "/api/auth/",
    "/api/shared-server/",  # 로컬 로그인·주소·임시권한 설정이지 라이브러리 데이터 변경이 아님
    "/api/health",
    "/api/backup",
    # 실제 백업 업로드 라우터 prefix. "/api/backup" 은 main 의 수동 백업 라우트만 가려서, 작업자
    # 백업이 올라올 때마다 그 계정에 불필요한 synced(전체 reload) 알림이 나갔다.
    "/api/db-backup",
    "/api/merge",
)
_NOTIFY_METHODS = ("POST", "PUT", "PATCH", "DELETE")
# HTTP 쓰기 메서드를 쓰지만 라이브러리 DB를 바꾸지 않는 계약. 주기 조회·씬 백업 경로를 빠뜨리면
# 조회/백업→synced→전체 reload의 순환이 생기므로 본 서버와 프록시가 이 집합을 공유한다.
_NOTIFY_NO_LIBRARY_CHANGE_PATHS = frozenset(
    {
        "/api/board/original",
        "/api/mvboard/install",
        "/api/mvboard/rollback",
        "/api/mvboard/launch",
        "/api/local-asset-sync/resolve",
        "/api/asset-sync/resolve",
        "/api/agent/reinspect",
        "/api/agent/sync",
        "/api/cost",
        "/api/comfy/settings",
        "/api/download/names",  # 다운로드 파일 이름 — 번호는 렌더 폴더의 장부에 생긴다(라이브러리는 그대로다)
        "/api/generations/batch",
        "/api/resolve/edit-final/preview",
        "/api/generations/resolve-used",
        "/api/generations/locate",
        "/api/generations/comment-counts",
        "/api/ingest/known-jobs",
        "/api/ingest/balance-observations",
        "/api/projects/folder-counts/batch",
        "/api/scenes/backup",
        "/api/scenes/writer",
        "/api/scenes/notebook/start",
        "/api/scenes/notebook/close",
        "/api/edit-docs/backup",
        "/api/edit-docs/backup/restore",
        "/api/edit-shares/save",  # 편집 공유 저장은 라이브러리를 바꾸지 않는다(다른 사람은 목록 주기 조회로 안다)
        "/api/comfy/parse",
        "/api/comfy/run",
        # 캔버스의 2.5초 복구 조회 — 읽기뿐인데 빠져 있어, Comfy 실행·생성 연결이 남은 동안(다른 PC 실행이면 계속)
        # 2.5초마다 목록 전체를 다시 읽었다.
        "/api/comfy/canvas-runs/resolve",
        "/api/gen-requests/canvas-links/resolve",
        # 실행마다 한 번 오는 확인 — Comfy 결과의 뒤쪽 저장이 스스로 라이브러리 신호를 내므로(comfy._save_canvas_run,
        # 2026-11-07 2-15) 이 신호는 같은 창의 두 번째 전체 다시 받기였다.
        "/api/comfy/canvas-runs/ack",
        # 내가 마지막으로 본 표시 — 생성물 자체는 안 바뀐다. 라이브러리 변경으로 치면
        # 미리보기를 넘길 때마다 다른 창이 목록을 통째로 다시 읽는다.
        "/api/generation-views",
    }
)
_NOTIFY_NO_LIBRARY_CHANGE_PREFIXES = (
    "/api/mcp/v2/app/screen-presence",
    "/api/mcp/v2/app/screen-actions/",
    "/api/assets/",  # Assets는 별도 assets_changed/BroadcastChannel 갱신 영역
    "/api/manage/",  # PM 집계·작업 DB는 manage_changed로 분리
    "/api/asset-registry/",  # 에셋 대장 조회·훑기 요청 — 생성물 목록을 바꾸지 않는다(찾기마다 팀 전체가 다시 읽지 않게)
    "/api/registry-helper/",  # 에셋 대장 도우미 훑기 시작(이 PC) — 같은 이유
    "/api/clean-feed/",  # 편집 탭 클린 피드 창 열기·닫기(이 PC 의 창) — 열고 닫을 때마다 모든 창이 목록을 다시 읽지 않게
    "/api/app-windows/",  # 별도 창 올리기(이 PC 의 창 앞뒤) — 앱 창으로 돌아올 때마다 모든 창이 목록을 다시 읽지 않게
)
_ASSET_NO_CHANGE_PATHS = frozenset(
    {
        "/api/assets/graph-notes",
        "/api/assets/reveal",
        "/api/assets/clipboard-copy",
        "/api/assets/native-drag",
        "/api/assets/native-drag-generations",
        # 자동 복구의 '찾기'는 읽기뿐이다 — 끌어다 놓을 때마다 돌아 다른 창이 에셋 목록을 매번 다시 읽었다(2026-09-29).
        "/api/assets/locate",
    }
)
_MANAGE_ALSO_LIBRARY_PATHS = frozenset(
    {
        "/api/manage/hf-missing-apply",  # 서버 generation을 휴지통 이동/복구 표시
    }
)

_ORIGIN_PART = re.compile(r"^[A-Za-z0-9_-]{8,80}$")


def _is_successful_write(method: str, path: str, status_code: int) -> bool:
    return (
        method in _NOTIFY_METHODS
        and path.startswith("/api/")
        and not path.startswith(_NOTIFY_EXCLUDE)
        # 리다이렉트(307 등)는 실제 변경 완료가 아니므로 최종 2xx 응답만 알린다.
        and 200 <= status_code < 300
    )


def notification_domains(method: str, path: str, status_code: int) -> tuple[str, ...]:
    # 모든 HTTP 응답이 이 판정을 지나므로, 공통 성공 게이트(_is_successful_write)는 한 번만
    # 평가하고 경로 분류만 이어간다(종전엔 helper 3개가 각각 재평가 — R4 B-3). 종전 공개
    # helper should_notify_* 3종은 호출자가 없어 2026-08-27 제거했다.
    if not _is_successful_write(method, path, status_code):
        return ()
    if re.fullmatch(r"/api/comfy/generations/[^/]+/usage-refresh", path):
        return ()
    if path == "/api/scene-keeps" or path.startswith("/api/scene-keeps/"):
        return (DOMAIN_LIBRARY,) if method == "POST" and path == "/api/scene-keeps/restore" else ()
    domains: list[str] = []
    if path in _MANAGE_ALSO_LIBRARY_PATHS or (
        path not in _NOTIFY_NO_LIBRARY_CHANGE_PATHS
        and not path.startswith(_NOTIFY_NO_LIBRARY_CHANGE_PREFIXES)
    ):
        domains.append(DOMAIN_LIBRARY)
    if path.startswith("/api/assets/") and path not in _ASSET_NO_CHANGE_PATHS:
        domains.append(DOMAIN_ASSETS)
    if path.startswith("/api/manage/") and path not in {
        "/api/manage/local-task-previews", "/api/manage/project-folders/reveal", "/api/manage/save-finals/reveal",
    }:
        domains.append(DOMAIN_MANAGE)
    return tuple(domains)


def without_unchanged_library(domains: tuple[str, ...], library_unchanged: bool) -> tuple[str, ...]:
    """처리 코드가 '보이는 라이브러리 값이 그대로'(``request.state.library_unchanged``)라고 표시한 쓰기 — synced 만 뺀다.

    경로로는 같은 경로의 바뀜/안 바뀜을 못 가른다(에이전트의 처리 중 반복 보고·MCP 읽기 동작). 다른 영역은 그대로 둔다.
    """
    return tuple(domain for domain in domains if domain != DOMAIN_LIBRARY) if library_unchanged else domains


def parse_mutation_origin(
    client_id: Optional[str], mutation_id: Optional[str]
) -> Optional[MutationOrigin]:
    """신뢰할 수 없는 요청 헤더를 알림 병합에 써도 되는 짧은 식별자로 제한한다."""
    if not client_id or not mutation_id:
        return None
    if not _ORIGIN_PART.fullmatch(client_id) or not _ORIGIN_PART.fullmatch(mutation_id):
        return None
    return client_id, mutation_id
