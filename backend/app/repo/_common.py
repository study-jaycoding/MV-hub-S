"""데이터 접근 계층 (Phase 2/3) — 공용 헬퍼·상수.

라우터·잡 큐·동기화가 공유하는 SQLite 읽기/쓰기. 직렬화(Row → API dict)도 여기서.
새로 만드는 ID 는 UUID 문자열(모든 테이블이 그런 것은 아니다 — account.email 은 이메일 PK,
복합키도 있다). 단, 동기화로 들어온 generation 은
higgsfield job id 를 그대로 PK 로 써서 재동기 시 멱등하게 한다.
"""

from __future__ import annotations

import re
import uuid
from typing import Optional, Sequence
from urllib.parse import unquote

from ..config import DEFAULT_WORKER_ID, DEFAULT_WORKER_NAME, SHARED_DIR
from ..db import get_connection
from ..services import media_cache

# '확인중' 마커 — job_id 는 확보했지만 결과가 미확정이면 running 상태와 함께 쓴다.
# 재조정이 done/failed 로 확정하면 지우거나 실제 실패 사유로 바꾼다.
VERIFYING_NOTE = "확인중 — 실제 상태 재확인 대기"


def new_id() -> str:
    return str(uuid.uuid4())


def _workspace_filter_clause(
    workspace_ids: Optional[Sequence[str]], workspace_scope: Optional[str],
) -> tuple[list[str], list[str]]:
    where = []
    args = list(dict.fromkeys(
        w.strip() for w in (workspace_ids or []) if isinstance(w, str) and w.strip()
    ))
    if args:
        marks = ",".join("?" for _ in args)
        where.append(f"(g.workspace_scope = 'team' AND g.workspace_id IN ({marks}))")
    if workspace_scope is not None:
        where.append("g.workspace_scope = ?")
        args.append(workspace_scope)
    return where, args


def clean_folder_path(path: Optional[str]) -> Optional[str]:
    """폴더 경로를 저장용으로 정규화 — 백슬래시→슬래시, 앞뒤/중복 슬래시 제거, '.'/'..'·빈 조각 제거.
    빈 값이면 None(미지정). 저장 시점의 가벼운 정리이며, 물리 저장의 트래버설 검증은 별도."""
    if not path:
        return None
    parts = [seg.strip() for seg in str(path).replace("\\", "/").split("/")]
    parts = [seg for seg in parts if seg and seg not in (".", "..")]
    return "/".join(parts) or None


# ── 생성본 코멘트 '미확인 알림' 공통 SQL 조각 ─────────────────────────────
# 카드 C 뱃지(_attach_children)·전역 통계(generation_stats)·패널 NEW(list_generation_comments)가
# 똑같은 알림 규칙을 쓰도록 한곳에서 관리한다. 규칙을 바꾸면 세 경로가 자동으로 일치한다.
# 별칭 전제: c=generation_comment, g=generation, p=부모 코멘트, s=seen.
#   ALERT_COMMENT_JOINS     : c 뒤에 붙이는 JOIN 3종. ? 1개(s.worker_id=뷰어).
#   ALERT_COMMENT_TARGET_PREDICATE : 읽음과 무관한 알림 대상 판정. ? 3개.
#   ALERT_COMMENT_PREDICATE : 위 대상 중 아직 안 읽은 것 판정. ? 3개.
# 바인딩은 위치식(?)이라 최종 SQL 에서 ? 가 나타나는 텍스트 순서대로 인자를 넘겨야 한다
# (예: WHERE 경로는 JOIN ? → 예측부 3?, SELECT-CASE 경로는 예측부 3? → JOIN ?).
# 뷰어에게 안 보이는 코멘트는 알림도 못 울린다 — 휴지통 생성물(g.deleted_at)·남의 비공개
# (c.is_private, 이관 DB 등으로 로컬에 남의 행이 있어도)는 제외. 안 그러면 전역 C 뱃지만
# 켜지고 필터엔 아무 카드도 안 나오는 '유령 알림'이 된다.
ALERT_COMMENT_JOINS = (
    "JOIN generation g ON g.id = c.gen_id "
    "LEFT JOIN generation_comment p ON p.id = c.parent_id "
    "LEFT JOIN generation_comment_seen s ON s.worker_id=? AND s.comment_id=c.id"
)
ALERT_COMMENT_TARGET_PREDICATE = (
    "c.is_private=0 AND g.deleted_at IS NULL "
    "AND c.author <> ? AND (g.creator_uid = ? OR p.author = ?)"
)
ALERT_COMMENT_PREDICATE = (
    "s.comment_id IS NULL AND " + ALERT_COMMENT_TARGET_PREDICATE
)

# ── 생성물 조회 공통 FROM/JOIN 조각 ────────────────────────────────────────
# 목록(generations_query)과 단건(generation_rows)이 같은 행 모양을 반환해야 한다 — 예전엔
# 이 문자열이 두 파일에 복붙돼 있어, 한쪽만 조인을 바꾸면 목록과 팝업의 필드가 조용히
# 어긋나는 종류의 버그가 가능했다. 별칭 전제: g=generation, w=worker, gr=그 생성물의
# 최신 gen_request(진행 문구·확인 시각 — idx_genrequest_gen_latest 인덱스가 서브쿼리 가속).
GEN_BASE_JOINS = (
    "FROM generation g LEFT JOIN worker w ON w.id = g.worker_id "
    "LEFT JOIN gen_request gr ON gr.id=(SELECT id FROM gen_request "
    "WHERE gen_id=g.id ORDER BY created_at DESC,id DESC LIMIT 1)"
)


# ── 생성자(팀 워크스페이스 작성자) ────────────────────────────────────────
_UID_RE = re.compile(r"(user_[A-Za-z0-9]+)")


def _email_localpart(email: Optional[str]) -> Optional[str]:
    if email and "@" in email:
        return email.split("@", 1)[0] or None
    return email or None


def _cached_or_remote(url: str, is_image: bool) -> tuple[str, Optional[str], Optional[str]]:
    """원격 URL 이 이미 로컬에 보관돼 있으면 (로컬경로, 썸네일, 원본URL) 을,
    아니면 (원격URL, 원격썸네일, None) 을 반환. 재동기 시 캐시 보존용."""
    local = media_cache.cached_rel_for(url)
    if local:
        return local, (local if is_image else None), url
    return url, (url if is_image else None), None


# ── 번들 export / import (팀 공유: 사실 + 오버레이) ───────────────────────
# 공유 단위 설계(사용자 합의):
#   · 사실(facts)        = 결과물 URL · params · 생성자(creator_uid) — uuid 로 누가 봐도 동일, 충돌 없음
#   · 오버레이(overlay)  = 프롬프트 내 레퍼런스 위치(display_prompt + 레퍼런스 role) · 태그 · 코멘트
# 병합 규칙: 사실은 uuid 일치 시 그대로(upsert), 태그는 union, 코멘트는 id 로 dedup append.
# 개인 분류(컬러·즐겨찾기)는 공유하지 않으므로 충돌 해소 로직이 필요 없다.
BUNDLE_FORMAT = "content-hub-bundle"
BUNDLE_VERSION = 1


def _remote_url(file_path: Optional[str], source_url: Optional[str]) -> Optional[str]:
    """공유용 URL — 원본 원격 URL(source_url) 우선. 없으면 http 경로인 file_path.
    로컬 캐시(/media/...)만 있고 원격이 없으면 받는 쪽이 못 여므로 그대로 둔다(한계)."""
    if (file_path and file_path.startswith("asset-sync:")
            and len(file_path[11:]) == 32
            and all(c in "0123456789abcdef" for c in file_path[11:])):
        return file_path
    if source_url and source_url.startswith("http"):
        return source_url
    if file_path and file_path.startswith("http"):
        return file_path
    return source_url or file_path


def local_only_url(file_path: Optional[str], source_url: Optional[str]) -> bool:
    """공유 주소가 원격도 서버 보관 위치도 아니다 — 파일이 올라가지 않으면 받는 쪽이 열 길이 없다."""
    url = _remote_url(file_path, source_url)
    return bool(url) and not url.startswith(("http://", "https://", "asset-sync:"))


KT_RESULT_PREFIX = "/api/app-windows/kt-results/"


class UnsavedKtResult(ValueError):
    def __init__(self):
        super().__init__("KT에만 있는 결과라 먼저 저장해야 함")


_MEDIA_FIELDS = {
    "file_path", "source_url", "share_url", "thumbnail_path", "original_file_path", "source",
    "url", "src", "thumb", "thumbnail", "path", "references", "media", "medias", "input_images", "images",
    "input_videos", "videos", "image", "video", "audio", "image_url", "video_url", "audio_url",
    "input_image", "input_video", "input_audio", "first_frame", "last_frame", "start_image", "end_image",
}


def require_saved_media(value, *, media=True):
    """직접 받은 경로와 중첩된 미디어 값만 본다. 프롬프트·댓글·태그는 사람이 쓴 글이다."""
    if isinstance(value, str) and media:
        from ..services import kt_window
        path = value
        while (plain := unquote(path)) != path:  # 다른 주소에 싸이거나 인코딩된 것도 같은 값이다
            path = plain
        if KT_RESULT_PREFIX in path.lower() or kt_window.KT_ORIGIN.lower() in path.lower():
            raise UnsavedKtResult()
    elif isinstance(value, dict):
        for field, item in value.items():
            require_saved_media(item, media=field in _MEDIA_FIELDS)
    elif isinstance(value, (list, tuple)):
        for item in value:
            require_saved_media(item, media=media)


def require_saved_outputs(conn, ids):
    if ids and conn.execute(
        "SELECT 1 FROM asset WHERE generation_id IN (" + ",".join("?" * len(ids)) + ") "
        "AND file_path LIKE ? LIMIT 1", (*ids, KT_RESULT_PREFIX + "%")).fetchone():
        raise UnsavedKtResult()
