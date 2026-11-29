"""데이터 접근 계층 (Phase 2/3) — 패키지.

repo.py 가 비대해져 모듈로 분해(계층 규칙은 루트 ARCHITECTURE.md §1). 외부에서 쓰는 `repo.X` API 는
이 __init__ 의 re-export 로 동일하게 유지된다. 순수 재조직 — 동작 변경 없음.
"""

from __future__ import annotations

# ── 공용 헬퍼·상수 + 외부에서 쓰일 수 있는 재export ───────────────────────
from ..config import DEFAULT_WORKER_ID, DEFAULT_WORKER_NAME, SHARED_DIR
from ..db import get_connection
from ._common import (
    BUNDLE_FORMAT,
    BUNDLE_VERSION,
    _cached_or_remote,
    _remote_url,
    new_id,
)
from .personal_meta_transactions import *  # noqa: F401,F403

# ── 각 모듈 전량 re-export ────────────────────────────────────────────────
from .identity import *  # noqa: F401,F403
from .tags import *  # noqa: F401,F403
from .generation_rows import *  # noqa: F401,F403  (조회 응답 보강 _attach_children — generations 앞)
from .id_resolve import *  # noqa: F401,F403  (id 해석 — generation_rows 뒤: _fetch_generation/_fetch_gens 사용)
from .lineage import *  # noqa: F401,F403  (generations 앞 — generations 가 lineage private helper 를 import)
from .history import *  # noqa: F401,F403  (가계 조회 get_history/graph — lineage·generation_rows 헬퍼 사용)
from .generation_sync import *  # noqa: F401,F403  (CLI 결과 단건/배치 적재·known job 경계)
from .history_import_audit import *  # noqa: F401,F403  (과거 이력 gap·자동 보충 감사 상태)
from .generations import *  # noqa: F401,F403
from . import comfy_canvas_runs
from . import slack_notifications
from .generations_query import *  # noqa: F401,F403  (조회/직렬화 — generations 에서 분리, leaf)
from .facets import *  # noqa: F401,F403  (generations 에서 분리 — get_facets)
from .sources import *  # noqa: F401,F403  (generations 뒤 — search_sources 가 _attach_children import)
from .gen_requests import *  # noqa: F401,F403  (generations 뒤 — placeholder gen 을 다룸)
from .event_journal import *  # noqa: F401,F403  (장기 생성 이력·감사 기록 — leaf)
from .super_admin_sessions import *  # noqa: F401,F403  (10분 workspace 전용 권한 — leaf)
from .release_update_notices import *  # noqa: F401,F403  (관리자 릴리스 공지·읽음 — leaf)
from .media_preservation import *  # noqa: F401,F403  (공유·최종 원본 보존 작업 상태 — leaf)
from .share_state_intents import *  # noqa: F401,F403  (공유/골드 desired-state 원장 — leaf)
from .final_moves import *  # noqa: F401,F403  (최종본 귀속 이동의 양쪽 검수자 판정 — leaf, Jay 결정 3A)
from .trash import *  # noqa: F401,F403  (generations·tags 뒤 — trash 가 둘을 import)
from .assets import *  # noqa: F401,F403
from .share import *  # noqa: F401,F403
from .projects import *  # noqa: F401,F403
from .folder_cover import *  # noqa: F401,F403  (폴더 카드·대표 — projects·generations_query 뒤)
from .workspace_assignments import *  # noqa: F401,F403  (현재 워크스페이스 귀속 수동 보정)
from .scenes_backup import *  # noqa: F401,F403  (캔버스 씬 DB 백업 — leaf)
from .edit_docs import *  # noqa: F401,F403  (개인 타임라인 자동 백업·복구 — leaf)
from .edit_shares import *  # noqa: F401,F403  (편집 공유 — 사람 × 시퀀스마다 한 벌, 공유 서버 DB — leaf)
from .mcp_plans import *  # noqa: F401,F403
from .scene_cards import *  # noqa: F401,F403  (캔버스 카드 소속 — leaf)
from .generation_views import *  # noqa: F401,F403  (마지막으로 본 생성물 표시 — leaf)
from .manage_task_previews import local_task_previews
from .accounts import *  # noqa: F401,F403
from .last_admin import LastAdminError  # noqa: F401 (라우터가 409 로 바꾸는 예외 — 명시 re-export)

# ── cross-module/외부에서 쓰일 수 있는 private 명시 re-export ──────────────
from .identity import _MY_UID_CACHE, ensure_worker, get_setting, set_setting
from .comfy_run_records import get_comfy_run_origin
from .tags import _add_tags, _set_auto_tags, _set_tags
from .generation_rows import _attach_children
from .generation_delete import delete_generation_rows as _delete_generation
from .share import import_bundle_item
# 같은 이름 잎 모듈(restore_generation.py)을 위에서 처음 import 하면 패키지 속성이 모듈로 덮인다 → 함수로 되돌림(11-18 휴지통 복구 500)
from .generations import restore_generation  # noqa: E402,F811
