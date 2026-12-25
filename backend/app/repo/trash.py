"""휴지통 — 지운 generation 을 **별도 DB**(content_hub_trash.db)로 옮겨 보관.

설계(사용자 합의, 2026-06-16):
  · 물리 삭제하지 않는다. 삭제 = 메인 DB 에서 빼고 휴지통 DB 로 즉시 이동(원자적).
  · 휴지통 DB 는 메인과 분리된 파일 → 메인의 인덱스·쿼리·규모에 전혀 영향 없음.
  · 자기완결 저장: generation 행 + 모든 자식(asset·reference·태그·자동태그·히스토리·코멘트·공유)을
    **JSON 페이로드 1건 + 검색용 컬럼**으로 보관. 메인 스키마가 바뀌어도 휴지통이 안 깨진다.
  · 검색·복원·영구삭제는 휴지통 창에서. 복원 = 페이로드를 메인 DB 에 그대로 재생성.

기본 경로는 기존 ATTACH 트랜잭션을 유지한다(서로 다른 WAL 파일의 전원손실 원자성은 없음).
명시적으로 활성화한 B1은 durable payload/작은 main 표식으로 이동·복원의 중단 단계를 재조정한다.
저장장치 flush와 지원 구 writer 검증 전에는 사용자 DB에서 자동 활성화하지 않는다.

미디어 파일(/media/<sha>)은 건드리지 않는다 — 내용주소·중복공유라 지우면 위험하고,
  그대로 두면 복원 즉시 다시 보인다(Phase 1 ③ 미디어 샤딩이 미디어 용량을 따로 관리).
"""

from __future__ import annotations

import json
import logging
import sqlite3
from contextlib import closing, contextmanager
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Iterator, Optional

from ..db import get_connection, get_db_path, open_transfer_connections, maintenance_gate, flush_pool
from .. import config, schema_compat
from ..services.schema_backup import backup_before_baseline
from ..emailnorm import norm_email
from ..services import media_cache
from ..services import trash_transfer
from . import manage_telemetry as _manage_telemetry
from . import comment_drawings
from . import tags
from ._common import VERIFYING_NOTE, new_id
from .event_journal import has_anchored_job_event
from .generation_delete import delete_generation_rows as _delete_generation
# 텔레메트리 표식은 전체 manage facade 가 아니라 leaf 에 직접 의존한다 — 지연 import 로
# 순환을 피하던 시절의 잔재를 없애 import 순서 변화가 기능 누락으로 이어질 여지를 줄인다.
from .manage_schema import ensure_manage_schema
from .manage_telemetry import (  # noqa: F401 — leaf 직접 의존 계약(test_repo_import_order)
    mark_telemetry_dirty,
    mark_telemetry_tombstone,
)

_log = logging.getLogger("mvhub.trash")
_DELETED_REQUEST_NOTE = "생성 전에 삭제되어 요청이 취소되었습니다"
_RETIRED_REQUEST_NOTE = "삭제된 생성물의 원격 작업이 종료되어 요청이 취소되었습니다"
_RETIRED_FAILURE_NOTE = "휴지통에 있는 동안 원격 생성에 실패했습니다"
_NONTERMINAL_REQUEST_PHASES = (
    "preparing",
    "pending",
    "claimed",
    "submitting",
    "running",
    "tracking",
    "verifying",
    "blocked",
    "recovery_required",
)
_PRESUBMIT_REQUEST_PHASES = ("preparing", "pending", "claimed")

# 휴지통은 별도 DB 파일(content_hub_trash.db)을 ATTACH 해서 `trash.trashed` 로 참조한다.
_TRASHED_DDL = (
    "CREATE TABLE IF NOT EXISTS trash.trashed("
    "id TEXT PRIMARY KEY, trashed_at TEXT NOT NULL, project_id TEXT, "
    "creator_uid TEXT, status TEXT, prompt TEXT, source_name TEXT, job_id TEXT, payload TEXT NOT NULL)"
)


def _trash_path() -> Path:
    """휴지통 DB 파일(SQLite) — 메인 DB 와 같은 폴더의 content_hub_trash.db."""
    return get_db_path().parent / "content_hub_trash.db"


def _ensure_trash_schema(conn) -> None:
    """trash.trashed 보장(IF NOT EXISTS, 멱등). 검색용 컬럼 + JSON 페이로드."""
    compatibility = schema_compat.inspect_schema(conn, "trash", schema="trash")
    if compatibility.status == 'unversioned':
        path = next(row[2] for row in conn.execute('PRAGMA database_list') if row[1] == 'trash')
        if path:
            backup_before_baseline(Path(path), 'trash')
    # 메인 DB 는 schema.sql 의 PRAGMA 로 WAL 인데, ATTACH 로 처음 만들어지는 휴지통은
    # 기본 rollback journal 로 생성돼 쓰기마다 DB 전체 EXCLUSIVE 락을 잡았다(대량 삭제 중
    # /api/ready 의 휴지통 검사가 2초 타임아웃 → 워치독 오탐 재시작까지 연쇄). WAL 은 파일
    # 헤더에 남는 영속 설정이라 매번 실행해도 이미 WAL 이면 사실상 무비용. 트랜잭션 밖에서만
    # 유효하므로 attach 직후(BEGIN 전)에 호출되는 이 위치가 맞다.
    conn.execute("PRAGMA trash.journal_mode=WAL")
    if "trash_transfer" in compatibility.components:
        conn.execute("PRAGMA trash.synchronous=FULL")
    conn.execute(_TRASHED_DDL)
    _ensure_trash_job_id_col(conn)
    conn.execute(
        "CREATE INDEX IF NOT EXISTS trash.idx_trashed_at ON trashed(trashed_at DESC, id DESC)"
    )
    # job_id 인덱스 — tombstoned_among 의 IN 조회와 백필 가드의 IS NULL 스캔을 전체스캔 없이(휴지통 커도 빠르게).
    conn.execute("CREATE INDEX IF NOT EXISTS trash.idx_trashed_job ON trashed(job_id)")
    if "trash" not in compatibility.components:
        record = (schema_compat.record_baseline_in_transaction if conn.in_transaction
                  else schema_compat.record_baseline)
        record(conn, "trash", schema="trash")


def _ensure_trash_job_id_col(conn) -> None:
    """구버전 휴지통 DB 에 job_id 컬럼 보강 + payload 에서 1회 백필(멱등).
    job_id 는 동기화(apply_synced_jobs)가 '삭제된 잡'을 되살리지 않도록 거르는 키다 — 없으면
    지운 생성물이 CLI 100-window 에 남아 있는 한 다음 동기화에 그대로 재등장한다."""
    cols = {r[1] for r in conn.execute("PRAGMA trash.table_info(trashed)")}
    if "job_id" not in cols:
        conn.execute("ALTER TABLE trash.trashed ADD COLUMN job_id TEXT")
    # 백필: 'payload 에서 job_id 를 뽑을 수 있는데 컬럼은 NULL' 인 행이 있을 때만 UPDATE(값싼 read 선확인).
    # ★조건에 json_extract IS NOT NULL 을 넣는 이유 — local-only 삭제물은 job_id 가 원래 NULL(payload 도
    #   NULL)이라, 단순 'job_id IS NULL' 가드면 매 호출 UPDATE 가 반복돼(수렴 안 함) 쓰기락 경합을 만든다.
    #   추출 가능한 legacy 행만 대상으로 하면 그 행을 다 채운 뒤엔 대상 0건이 되어 수렴한다. 재시도 안전.
    _NULL_BACKFILL = (
        "job_id IS NULL AND json_extract(payload, '$.generation.job_id') IS NOT NULL"
    )
    if conn.execute(f"SELECT 1 FROM trash.trashed WHERE {_NULL_BACKFILL} LIMIT 1").fetchone():
        conn.execute(
            f"UPDATE trash.trashed SET job_id = json_extract(payload, '$.generation.job_id') "
            f"WHERE {_NULL_BACKFILL}"
        )


def init_trash_db(path: Path) -> None:
    """비활성 계정의 기존 휴지통을 활성 계정 전환 없이 준비한다."""
    from ..db import _recover_hot_database

    _recover_hot_database(path, "trash")
    schema_compat.inspect_database(path, "trash")
    with closing(sqlite3.connect(":memory:", isolation_level=None)) as conn:
        conn.execute("ATTACH DATABASE ? AS trash", (str(path),))
        _ensure_trash_schema(conn)


def attach_trash(conn) -> None:
    """주어진 커넥션에 휴지통 DB 를 ATTACH + 스키마 보장. 반드시 트랜잭션 '밖'에서 호출(sqlite ATTACH 제약).
    호출측이 BEGIN IMMEDIATE 를 열고 그 안에서 tombstoned_among 으로 최신 삭제상태를 조회한 뒤,
    끝나면 detach_trash 로 뗀다. (동기화가 삭제-경합에서도 방금 삭제된 잡을 보게 하는 경로)."""
    if Path(str(_trash_path()) + "-journal").is_file():
        schema_compat.inspect_database(_trash_path(), "trash")
        raise schema_compat.SchemaCompatibilityError("trash_startup_recovery_required")
    conn.execute("ATTACH DATABASE ? AS trash", (str(_trash_path()),))
    _ensure_trash_schema(conn)


def detach_trash(conn) -> None:
    """attach_trash 로 붙인 휴지통 DB 를 뗀다(트랜잭션 종료 후, best-effort).
    안 붙었거나 이미 닫힌 커넥션이면 무해하므로 예외를 삼킨다(상위에서 풀 커넥션을 폐기)."""
    try:
        conn.execute("DETACH DATABASE trash")
    except Exception:  # noqa: BLE001 — 미부착/닫힘 등
        pass


def tombstoned_among(conn, job_ids) -> set[str]:
    """job_ids 중 휴지통에 있는(=삭제된) job_id 만. conn 은 attach_trash 로 휴지통이 붙어 있어야 한다.
    ★쓰기 트랜잭션(BEGIN IMMEDIATE) '안'에서 호출하면 쓰기락 획득 이후의 최신 커밋된 삭제까지 본다
    → 삭제↔동기화 경합에서 방금 삭제된 잡을 놓치지 않는다(재등장 차단). 들어온 잡만 IN 조회라
    휴지통이 커져도 스캔 비용이 늘지 않는다."""
    ids = [j for j in (job_ids or []) if j]
    if not ids:
        return set()
    ph = ",".join("?" * len(ids))
    rows = conn.execute(
        f"SELECT job_id FROM trash.trashed WHERE job_id IN ({ph})", ids
    ).fetchall()
    found = {r["job_id"] for r in rows}
    if trash_transfer.enabled(conn):
        found.update(r[0] for r in conn.execute(
            f"SELECT job_id FROM generation_transfer WHERE direction='delete' AND job_id IN ({ph})", ids
        ))
    return found


@contextmanager
def _with_trash() -> Iterator[Any]:
    """trash.trashed 를 쓸 수 있는 커넥션 컨텍스트(스키마 보장).

    본문에서 BEGIN/COMMIT 으로 원자 이동/복원을 제어한다. 예외 시 ROLLBACK.
    별도 DB 파일을 ATTACH 하고 끝에 DETACH 한다.
    """
    with get_connection() as conn:
        attach_trash(conn)
        try:
            yield conn
        finally:
            if conn.in_transaction:  # 본문이 COMMIT 안 했으면(예외) 되돌림
                conn.execute("ROLLBACK")
            conn.execute("DETACH DATABASE trash")


def _row(r: sqlite3.Row) -> dict[str, Any]:
    return {k: r[k] for k in r.keys()}


def _payload_has_usable_asset(payload: dict[str, Any]) -> bool:
    """이미 보유한 행만 본다. 원격 경로는 유지하고 /media 누락 파일은 완료로 치지 않는다."""
    for asset in payload.get("assets") or []:
        path = asset.get("file_path") if isinstance(asset, dict) else None
        if isinstance(path, str) and path.strip():
            if not path.startswith("/media/") or media_cache.local_media_exists(path):
                return True
    return False


def resolve_missing_target(
    gen_id: str, request_id: str, job_id: str, account_email: str,
    *, provider_kind: str,
) -> dict[str, Any]:
    """휴지통의 현재 job 종결과 영구삭제 뒤 과거 tracker 해제를 분리한다.

    owner/rid/gen/job 은 하나의 쓰기락 안에서 재검증한다. 역사 이벤트는 현재 요청을
    바꿀 권한이 아니며, retired 외 분기는 ROLLBACK 으로 끝난다. ATTACH WAL의 전원
    손실 원자성까지 보장하는 것은 아니므로 기존 부팅 정리 계약은 유지한다.
    """
    if not isinstance(job_id, str) or not job_id.strip() or provider_kind not in ("success", "failure"):
        return {"decision": "unverified"}
    owner = norm_email(account_email)
    with _with_trash() as conn:
        conn.execute("BEGIN IMMEDIATE")
        trash_transfer.assert_no_pending(conn)
        req = conn.execute(
            "SELECT * FROM gen_request WHERE id=? AND gen_id=? AND account_email=?",
            (request_id, gen_id, owner),
        ).fetchone()
        if req is None:
            return {"decision": "unverified"}
        current = conn.execute(
            "SELECT job_id, status, EXISTS(SELECT 1 FROM asset WHERE generation_id=g.id) AS assets "
            "FROM generation g WHERE g.id=?", (gen_id,),
        ).fetchone()
        if current is not None:
            return {"decision": "target_present", "current": _row(current)}
        trashed = conn.execute(
            "SELECT job_id, payload FROM trash.trashed WHERE id=?", (gen_id,),
        ).fetchone()
        if trashed is None:
            anchored = has_anchored_job_event(
                conn, generation_id=gen_id, request_id=request_id, job_id=job_id,
            )
            return {
                "decision": "tracker_released" if anchored else "unverified",
                "request_status": req["status"], "request_changed": False,
            }
        if trashed["job_id"] != job_id:
            return {"decision": "unverified"}  # 휴지통 불일치에는 history fallback 금지.

        payload = json.loads(trashed["payload"])
        marker = payload.get("provider_terminal")
        marker_recorded = isinstance(marker, dict) and (
            marker.get("request_id"), marker.get("job_id"), marker.get("kind")
        ) == (request_id, job_id, provider_kind)
        changed = conn.execute(
            "UPDATE gen_request SET status='canceled', error=?, lease_owner=NULL, "
            "lease_expires_at=NULL, next_check_at=NULL, terminal_at=datetime('now'), "
            "updated_at=datetime('now') WHERE id=? AND gen_id=? AND account_email=? "
            f"AND status IN ({','.join('?' for _ in _NONTERMINAL_REQUEST_PHASES)})",
            (_RETIRED_REQUEST_NOTE, request_id, gen_id, owner, *_NONTERMINAL_REQUEST_PHASES),
        ).rowcount > 0
        # 첫 기록만 복원 권한을 소유한다. 다른 rid/kind 또는 손상된 기존 마커도 덮지 않는다.
        if changed and "provider_terminal" not in payload:
            payload["provider_terminal"] = {
                "request_id": request_id, "job_id": job_id, "kind": provider_kind,
                "asset_saved": provider_kind == "success" and _payload_has_usable_asset(payload),
                "recorded_at": conn.execute("SELECT datetime('now')").fetchone()[0],
            }
            conn.execute(
                "UPDATE trash.trashed SET payload=? WHERE id=?",
                (json.dumps(payload, ensure_ascii=False), gen_id),
            )
            marker_recorded = True
        request_status = conn.execute(
            "SELECT status FROM gen_request WHERE id=?", (request_id,),
        ).fetchone()[0]
        conn.execute("COMMIT")
        return {
            "decision": "retired", "request_status": request_status,
            "request_changed": changed, "marker_recorded": marker_recorded,
        }


def _prepare_telemetry_outbox(conn: sqlite3.Connection) -> bool:
    """MANAGE on일 때만, 트랜잭션 시작 전에 outbox 스키마를 보장한다."""
    from ..config import MANAGE_ENABLED

    if not MANAGE_ENABLED:
        return False
    ensure_manage_schema(conn)
    return True


# ── 이동(삭제) ───────────────────────────────────────────────────────────
def _gather(conn: sqlite3.Connection, gen_id: str, gen: sqlite3.Row) -> dict[str, Any]:
    """generation + 모든 자식 행을 복원 가능한 페이로드로 수집(태그·자동태그는 이름으로)."""
    gen_refs = [_row(r) for r in conn.execute(
        "SELECT * FROM gen_reference WHERE generation_id=?", (gen_id,)
    ).fetchall()]
    ref_ids = [gr["reference_id"] for gr in gen_refs]
    refs: list[dict[str, Any]] = []
    if ref_ids:
        ph = ",".join("?" * len(ref_ids))
        refs = [_row(r) for r in conn.execute(
            f"SELECT * FROM reference WHERE id IN ({ph})", ref_ids
        ).fetchall()]
    comments = [_row(r) for r in conn.execute(
        "SELECT * FROM generation_comment WHERE gen_id=?", (gen_id,)).fetchall()]
    return {
        "generation": _row(gen),
        "edit_state": [_row(r) for r in conn.execute(
            "SELECT * FROM edit_state WHERE gen_id=?", (gen_id,))],
        "assets": [_row(r) for r in conn.execute(
            "SELECT * FROM asset WHERE generation_id=?", (gen_id,)).fetchall()],
        "gen_references": gen_refs,
        "references": refs,
        "tags": [r["name"] for r in conn.execute(
            "SELECT t.name FROM gen_tag gt JOIN tag t ON t.id=gt.tag_id "
            "WHERE gt.generation_id=? ORDER BY t.name", (gen_id,)).fetchall()],
        "auto_tags": [r["name"] for r in conn.execute(
            "SELECT a.name FROM gen_auto_tag gat JOIN auto_tag a ON a.id=gat.auto_tag_id "
            "WHERE gat.generation_id=?", (gen_id,)).fetchall()],
        "history": [_row(r) for r in conn.execute(
            "SELECT * FROM history WHERE parent_gen_id=? OR child_gen_id=?",
            (gen_id, gen_id)).fetchall()],
        "comments": comments,
        # 코멘트 그림(설계 §3.5) — 코멘트를 지우면 외래키 연쇄로 사라지므로 같이 담는다.
        "comment_drawings": comment_drawings.trash_rows(conn, [c["id"] for c in comments]),
        "comment_reads": [_row(r) for r in conn.execute(
            "SELECT * FROM generation_comment_read WHERE gen_id=?", (gen_id,)).fetchall()],
        # 코멘트단위 seen(comment_id 기준) — 빠뜨리면 복원 시 모든 코멘트가 다시 NEW 로 떠 재알림 폭주.
        "comment_seen": _gather_comment_seen(conn, gen_id),
        "shares": [_row(r) for r in conn.execute(
            "SELECT * FROM share WHERE generation_id=?", (gen_id,)).fetchall()],
    }


def _gather_comment_seen(conn: sqlite3.Connection, gen_id: str) -> list[dict[str, Any]]:
    """이 gen 의 코멘트들에 대한 seen 행. 구버전 DB 에 테이블이 없을 수 있어 가드."""
    try:
        return [_row(r) for r in conn.execute(
            "SELECT s.* FROM generation_comment_seen s "
            "JOIN generation_comment c ON c.id = s.comment_id WHERE c.gen_id=?",
            (gen_id,),
        ).fetchall()]
    except Exception:  # noqa: BLE001 — 테이블 미존재(레거시)
        return []


def move_to_trash(gen_id: str) -> bool:
    """generation 1건을 휴지통 DB 로 원자 이동(메인에서 제거). 없으면 False."""
    return _move_to_trash_guarded(gen_id, excluded_statuses=None, account_uid=None)


class GenerationSharedError(Exception):
    """단건 삭제 직전에도 팀에 공유 중인 카드."""


def move_to_trash_if_unshared(gen_id: str, creator_uid: Optional[str]) -> bool:
    return _move_to_trash_guarded(
        gen_id, excluded_statuses=None, account_uid=creator_uid, require_unshared=True,
    )


def move_to_trash_if_failed(gen_id: str, account_uid: Optional[str] = None) -> bool:
    """실패 정리 전용 이동(R6 2-0, 코덱스 승격) — BEGIN 안에서 '여전히 성공/진행중이
    아님'과 소유자를 재검증한 뒤에만 이동한다. 종전 delete_failed_orphans 는 실패 ID
    목록을 읽고 재검증 없이 이동해, 그 사이 failed→done 으로 수렴한 완료본이 휴지통에
    들어갈 수 있었다(TOCTOU)."""
    return _move_to_trash_guarded(
        gen_id,
        excluded_statuses=("done", "pending", "running"),
        account_uid=account_uid,
    )


def move_to_trash_if_stuck_synced(
    gen_id: str,
    expected_job_id: str,
    cutoff: float,
    creator_uid: Optional[str] = None,
) -> bool:
    """유령 synced 카드 정리 전용 이동(SY-1).

    원격 ``job_exists=False`` 확인 중 카드가 정상 상태로 수렴하거나 요청에 다시 연결될 수
    있으므로, BEGIN IMMEDIATE 뒤 후보 선별 조건 전부(지정 시 creator_uid 포함)를 같은 연결에서
    다시 확인한다.
    조건이 하나라도 달라졌으면 이동하지 않는다.
    """
    with get_connection() as probe:
        if trash_transfer.enabled(probe):
            def selector(conn):
                scope = " AND g.creator_uid=?" if creator_uid is not None else ""
                args = [gen_id, expected_job_id, cutoff] + ([creator_uid] if creator_uid is not None else [])
                return conn.execute("SELECT * FROM generation g WHERE g.id=? AND g.origin='synced' AND g.status IN ('pending','running') AND g.job_id=? AND g.deleted_at IS NULL AND COALESCE(g.sort_ts,g.created_at)<? AND NOT EXISTS(SELECT 1 FROM gen_request r WHERE r.gen_id=g.id)" + scope, args).fetchone()
            return trash_transfer.move(gen_id, selector, open_connections=open_transfer_connections, payload_port=_transfer_payload_port())
    with _with_trash() as conn:
        telemetry_enabled = _prepare_telemetry_outbox(conn)
        conn.execute("BEGIN IMMEDIATE")
        creator_scope = " AND g.creator_uid=?" if creator_uid is not None else ""
        args: list[Any] = [gen_id, expected_job_id, cutoff]
        if creator_uid is not None:
            args.append(creator_uid)
        gen = conn.execute(
            "SELECT * FROM generation g WHERE g.id=? "
            "AND g.origin='synced' AND g.status IN ('pending','running') "
            "AND g.job_id=? AND g.deleted_at IS NULL "
            "AND COALESCE(g.sort_ts, g.created_at) < ? "
            "AND NOT EXISTS (SELECT 1 FROM gen_request r WHERE r.gen_id=g.id)"
            + creator_scope,
            args,
        ).fetchone()
        if not gen:
            return False
        _move_to_trash_on_conn(conn, gen_id, gen, telemetry_enabled=telemetry_enabled)
        conn.execute("COMMIT")
    return True


def trash_owned_generation(gen_id, account_uid, workspace, *, check, expected_location=None, expected_status=None):
    if workspace is None:
        return False
    return _move_to_trash_guarded(gen_id, excluded_statuses=("pending", "running"),
                                  account_uid=account_uid, workspace=workspace, check=check,
                                  expected_location=expected_location, expected_status=expected_status)


def _move_to_trash_guarded(
    gen_id: str,
    *,
    excluded_statuses: Optional[tuple[str, ...]],
    account_uid: Optional[str],
    require_unshared: bool = False,
    workspace=None,
    check=None,
    expected_location=None,
    expected_status=None,
) -> bool:
    def selector(conn):
        if check:
            check()
        gen = conn.execute("SELECT * FROM generation WHERE id=?", (gen_id,)).fetchone()
        if not gen or (excluded_statuses and gen["status"] in excluded_statuses):
            return None
        # 단건 삭제에서는 소유자 미지정(None)도 권한 검사 당시와 같아야 한다.
        if (require_unshared or account_uid is not None) and gen["creator_uid"] != account_uid:
            return None
        if require_unshared and conn.execute("SELECT 1 FROM share WHERE generation_id=?", (gen_id,)).fetchone():
            raise GenerationSharedError
        if workspace is not None:
            if (expected_location != (gen["project_id"], gen["folder_path"])
                    or not expected_status or expected_status != gen["status"]):
                return None
            if not account_uid or gen["deleted_at"] or (gen["workspace_scope"], gen["workspace_id"] or None) != (
                    workspace["scope"], workspace["id"]):
                return None
            if conn.execute("SELECT 1 FROM share WHERE generation_id=?", (gen_id,)).fetchone():
                return None
            if conn.execute(
                "SELECT 1 FROM gen_request WHERE gen_id=? "
                f"AND status IN ({','.join('?' for _ in _NONTERMINAL_REQUEST_PHASES)})",
                (gen_id, *_NONTERMINAL_REQUEST_PHASES),
            ).fetchone():
                return None
        return gen

    with get_connection() as probe:
        if trash_transfer.enabled(probe):
            return trash_transfer.move(gen_id, selector, open_connections=open_transfer_connections, payload_port=_transfer_payload_port())
    with _with_trash() as conn:
        telemetry_enabled = _prepare_telemetry_outbox(conn)
        # ★스냅샷(_gather)과 삭제를 같은 트랜잭션으로 — BEGIN 을 스냅샷 뒤에 열면
        # 그 사이 끼어든 변경(태그·코멘트 등)이 스냅샷에 빠진 채 삭제돼 복구 시 유실된다.
        conn.execute("BEGIN IMMEDIATE")
        gen = selector(conn)
        if not gen:
            return False
        _move_to_trash_on_conn(conn, gen_id, gen, telemetry_enabled=telemetry_enabled)
        conn.execute("COMMIT")
    return True


def _move_to_trash_on_conn(
    conn: sqlite3.Connection,
    gen_id: str,
    gen: sqlite3.Row,
    *,
    telemetry_enabled: bool,
) -> None:
    """열린 쓰기 트랜잭션에서 스냅샷·휴지통 INSERT·본체 삭제·outbox를 갱신한다."""
    payload = _gather(conn, gen_id, gen)
    tomb = _telemetry_snapshot(conn, gen_id, gen) if telemetry_enabled else None
    conn.execute(
        "INSERT OR REPLACE INTO trash.trashed"
        "(id, trashed_at, project_id, creator_uid, status, prompt, source_name, job_id, payload) "
        "VALUES(?, datetime('now'), ?, ?, ?, ?, ?, ?, ?)",
        (
            gen_id,
            gen["project_id"],
            gen["creator_uid"],
            gen["status"],
            gen["prompt"],
            gen["source_name"],
            gen["job_id"],  # 동기화가 이 잡을 되살리지 않도록 거르는 키(삭제 표식)
            json.dumps(payload, ensure_ascii=False),
        ),
    )
    _remove_main_for_transfer(conn, gen_id, tomb)


def _remove_main_for_transfer(conn, gen_id, tomb):
    from .asset_sync import generation_output_intent
    generation_output_intent(conn, gen_id, deleted=True)
    _delete_generation(conn, gen_id)  # 메인에서 본체+자식 제거
    # 아직 유료 CLI 제출 전인 요청은 삭제 시점에 함께 종결한다. gen_request는 휴지통 payload에
    # 포함되지 않으므로 여기서 취소하지 않으면 복원 뒤 pending/claimed가 되살아 자동 과금될 수 있다.
    conn.execute(
        "UPDATE gen_request SET payload=CASE WHEN status IN ('preparing','pending','claimed') AND json_valid(payload) "
        "THEN CASE WHEN json_extract(payload,'$.params.draft_job_id') IS NOT NULL "
        "OR json_extract(payload,'$._draft_finish_job_id') IS NOT NULL "
        "THEN json_set(payload,'$._draft_finish_release_reason','not_submitted') "
        "ELSE payload END ELSE payload END, "
        "status='canceled', error=?, lease_owner=NULL, "
        "lease_expires_at=NULL, next_check_at=NULL, terminal_at=datetime('now'), "
        "updated_at=datetime('now') WHERE gen_id=? "
        f"AND status IN ({','.join('?' for _ in _PRESUBMIT_REQUEST_PHASES)})",
        (_DELETED_REQUEST_NOTE, gen_id, *_PRESUBMIT_REQUEST_PHASES),
    )
    _record_telemetry_tombstone(conn, gen_id, tomb)


def _record_telemetry_tombstone(
    conn: sqlite3.Connection,
    gen_id: str,
    tomb: Optional[dict[str, Any]],
) -> None:
    """같은 transaction-root에 삭제 tombstone을 기록한다(MANAGE off면 tomb=None)."""
    if tomb is not None:
        _manage_telemetry.mark_telemetry_tombstone_in_connection(conn, gen_id, tomb)


def _telemetry_snapshot(conn, gen_id: str, gen) -> dict[str, Any]:
    """삭제 직전 매니징 팩트 스냅샷(비용·프로젝트·모델 등). 자식 삭제 전에 호출해야 asset·metrics 조회 가능.
    서버에 아직 팩트가 없던(미전송) 생성물의 tombstone 도 이 값으로 비용이 집계되게 한다."""
    snap: dict[str, Any] = {
        "job_id": gen["job_id"],
        "creator_uid": gen["creator_uid"],
        "project_id": gen["project_id"],
        "folder_path": gen["folder_path"],
        "model": gen["model"],
        "status": gen["status"],
        "created_at": gen["created_at"],
        "sort_ts": gen["sort_ts"],
        "is_final": gen["is_final"],
    }
    try:
        if gen["project_id"]:
            pr = conn.execute("SELECT name FROM project WHERE id=?", (gen["project_id"],)).fetchone()
            snap["project_name"] = pr["name"] if pr else None
        if gen["creator_uid"]:
            cr = conn.execute("SELECT name FROM creator WHERE uid=?", (gen["creator_uid"],)).fetchone()
            snap["creator_name"] = cr["name"] if cr else None
        fp_rows = conn.execute(
            "SELECT type, result_bytes, result_head_sha FROM asset WHERE generation_id=?", (gen_id,)
        ).fetchall()
        snap["output_type"] = fp_rows[0]["type"] if fp_rows else None
        snap["result_count"] = len(fp_rows)
        snap["duration_seconds"] = _manage_telemetry.video_duration_seconds(
            gen["params"], sum(row["type"] == "video" for row in fp_rows),
        )
        if len(fp_rows) == 1 and fp_rows[0]["result_bytes"] and fp_rows[0]["result_head_sha"]:
            snap["result_bytes"] = fp_rows[0]["result_bytes"]
            snap["result_head_sha"] = fp_rows[0]["result_head_sha"]
        m = conn.execute(
            "SELECT real_credits, est_credits, credit_source, elapsed_seconds, started_at, completed_at "
            "FROM generation_metrics WHERE gen_id=?", (gen_id,)
        ).fetchone()
        if m:
            snap.update(
                real_credits=m["real_credits"], est_credits=m["est_credits"],
                credit_source=m["credit_source"], elapsed_seconds=m["elapsed_seconds"],
                started_at=m["started_at"], completed_at=m["completed_at"],
            )
    except Exception:  # noqa: BLE001 — 사이드카 테이블 미존재 등은 무시(최소 스냅샷이라도 남긴다)
        pass
    return snap


# ── 복원 ─────────────────────────────────────────────────────────────────
def _insert_row(
    conn: sqlite3.Connection, table: str, d: dict[str, Any], *, or_ignore: bool = False
) -> None:
    cols = list(d.keys())
    ph = ",".join("?" * len(cols))
    verb = "INSERT OR IGNORE" if or_ignore else "INSERT OR REPLACE"
    conn.execute(
        f"{verb} INTO {table}({','.join(cols)}) VALUES({ph})", [d[c] for c in cols]
    )


def _account_alias_uids(conn, account_uid: str) -> set[str]:
    """account_uid 로 소유 판정할 때 함께 인정할 신원 표현 — 자신 + (user_ 계정이면) 그 계정의
    acct:<email> 옛 별칭. acct:→user_ 전환 후에도 옛 신원으로 삭제한 항목을 목록/복원/영구삭제에서
    놓치지 않게 한다(휴지통 DB의 creator_uid 는 remap 대상 밖이라 stale acct: 로 남을 수 있음)."""
    aliases = {account_uid}
    for r in conn.execute(
        "SELECT email FROM account WHERE creator_uid=?", (account_uid,)
    ).fetchall():
        email = norm_email(r["email"])
        if email:
            aliases.add("acct:" + email)
    return aliases


def _acct_remap(conn) -> dict[str, str]:
    """payload 안 stale acct:<email> → 실제 user_ 매핑(user_ 확보된 계정만). 복원 시 payload 신원을
    치환해 메인 DB 로 옛 acct: 가 재유입되는 것을 막는다(admin·단독 복원 포함 항상 적용)."""
    m: dict[str, str] = {}
    for r in conn.execute(
        "SELECT email, creator_uid FROM account WHERE creator_uid IS NOT NULL"
    ).fetchall():
        cuid = r["creator_uid"]
        email = norm_email(r["email"])
        if email and cuid and str(cuid).startswith("user_"):
            m["acct:" + email] = cuid
    return m


def _rewrite_payload_identities(p: dict[str, Any], remap: dict[str, str]) -> None:
    """payload 안 작성자 축 신원(acct:→user_)을 치환. generation.worker_id 는 워크스테이션 축이라 제외."""
    if not remap:
        return
    def sub(v):
        return remap.get(v, v)
    g = p.get("generation") or {}
    if g.get("creator_uid"):
        g["creator_uid"] = sub(g["creator_uid"])
    if g.get("final_by"):
        g["final_by"] = sub(g["final_by"])
    for c in p.get("comments") or []:
        if c.get("author"):
            c["author"] = sub(c["author"])
    for rd in p.get("comment_reads") or []:
        if rd.get("worker_id"):  # 컬럼명은 worker_id 지만 값은 actor(creator_uid) — 치환 대상
            rd["worker_id"] = sub(rd["worker_id"])
    for sn in p.get("comment_seen") or []:
        if sn.get("worker_id"):
            sn["worker_id"] = sub(sn["worker_id"])
    for s in p.get("shares") or []:
        if s.get("shared_by"):
            s["shared_by"] = sub(s["shared_by"])


def _restore_retired_request(conn: sqlite3.Connection, gen_id: str, payload: dict[str, Any]) -> bool:
    """이 마커가 직접 취소한 요청 하나만 복원한다. 가드 실패면 generation도 건드리지 않는다."""
    marker = payload.get("provider_terminal")
    if not isinstance(marker, dict):
        return False
    rid, job_id, kind = marker.get("request_id"), marker.get("job_id"), marker.get("kind")
    if (
        not isinstance(rid, str) or not rid
        or not isinstance(job_id, str) or not job_id
        or job_id != payload["generation"].get("job_id")
        or kind not in ("success", "failure")
    ):
        return False
    eligible = conn.execute(
        "SELECT 1 FROM gen_request r WHERE r.id=? AND r.gen_id=? AND r.status='canceled' "
        "AND r.error=? AND NOT EXISTS (SELECT 1 FROM gen_request active WHERE active.gen_id=r.gen_id "
        f"AND active.status IN ({','.join('?' for _ in _NONTERMINAL_REQUEST_PHASES)}))",
        (rid, gen_id, _RETIRED_REQUEST_NOTE, *_NONTERMINAL_REQUEST_PHASES),
    ).fetchone()
    if not eligible:
        return False
    if kind == "failure":
        generation_status, request_status, note = "failed", "failed", _RETIRED_FAILURE_NOTE
    elif _payload_has_usable_asset(payload):
        generation_status, request_status, note = "done", "done", None
    else:
        generation_status, request_status, note = "running", "verifying", VERIFYING_NOTE
    conn.execute(
        "UPDATE gen_request SET status=?, error=?, lease_owner=NULL, lease_expires_at=NULL, "
        "next_check_at=NULL, terminal_at=CASE WHEN ?='verifying' THEN NULL ELSE datetime('now') END, "
        "updated_at=datetime('now') WHERE id=? AND gen_id=?",
        (request_status, note, request_status, rid, gen_id),
    )
    conn.execute(
        "UPDATE generation SET status=?, error=? WHERE id=?", (generation_status, note, gen_id),
    )
    return True


def _reference_changed(saved, current):
    # 지문·대장 정보의 정상 보강은 허용하되, 이미 보관한 파일의 식별값은 지킨다.
    if any(saved.get(key) is not None and saved[key] != current[key]
           for key in ("type", "content_sha", "content_bytes", "asset_content_id", "source_url")):
        return True
    path = saved["file_path"]
    if path == current["file_path"]:
        return False
    # 팀 서버도 원본을 보존하거나 누락된 캐시를 다시 채운다. source_url은 갱신 후에도
    # 남을 수 있으므로 실제 경로까지 원본 URL의 캐시(기존 평면 경로 포함)와 맞아야 한다.
    url = saved.get("source_url") if path.startswith("/media/") else path
    if not url or not url.startswith(("https://", "http://")) or current["source_url"] != url:
        return True
    local = media_cache.local_rel_for(url)
    return current["file_path"] not in (local, f"/media/{local.rsplit('/', 1)[-1]}")


def _restore_payload(conn, gen_id, p, telemetry_enabled):
    # payload 안 stale acct: 신원을 user_ 로 치환(재유입 차단) — admin·단독 복원 포함 항상.
    _rewrite_payload_identities(p, _acct_remap(conn))
    _insert_row(conn, "generation", p["generation"])
    for state in p.get("edit_state", []):
        _insert_row(conn, "edit_state", state)
    request_marker_applied = _restore_retired_request(conn, gen_id, p)
    # 삭제할 때 미제출 요청이 취소된 카드는 복원해도 대기열로 되살리지 않는다. 카드가
    # 무한 pending처럼 보이지 않도록 실패 상태와 고정 안내를 함께 복원한다.
    if not request_marker_applied and conn.execute(
        "SELECT 1 FROM gen_request r WHERE r.gen_id=? AND r.status='canceled' "
        "AND r.error=? AND NOT EXISTS ("
        "SELECT 1 FROM gen_request active WHERE active.gen_id=r.gen_id "
        f"AND active.status IN ({','.join('?' for _ in _NONTERMINAL_REQUEST_PHASES)})) "
        "LIMIT 1",
        (gen_id, _DELETED_REQUEST_NOTE, *_NONTERMINAL_REQUEST_PHASES),
    ).fetchone():
        conn.execute(
            "UPDATE generation SET status='failed', error=? WHERE id=? "
            "AND status IN ('pending','running')",
            (_DELETED_REQUEST_NOTE, gen_id),
        )
    for a in p.get("assets", []):
        _insert_row(conn, "asset", a)
    # 가져온 카드가 휴지통에 있는 원본과 같은 입력을 쓰다가 바꿨으면 복원할 카드만 분리한다.
    restored_ids = {}
    for r in p.get("references", []):
        if config.AUTH_ENABLED:
            rid = r["id"]
            current = conn.execute("SELECT * FROM reference WHERE id=?", (rid,)).fetchone()
            if current is not None and _reference_changed(r, current):
                restored_ids[rid] = new_id()
                r = {**r, "id": restored_ids[rid]}
        _insert_row(conn, "reference", r, or_ignore=True)
    for gr in p.get("gen_references", []):
        if gr["reference_id"] in restored_ids:
            gr = {**gr, "reference_id": restored_ids[gr["reference_id"]]}
        _insert_row(conn, "gen_reference", gr, or_ignore=True)
    # 태그·자동태그는 이름으로 재연결(전역 tag/auto_tag 가 그새 바뀌어도 안전)
    tags._set_tags(conn, gen_id, p.get("tags", []))
    tags._set_auto_tags(conn, gen_id, p.get("auto_tags", []))
    # 옛 휴지통 payload 는 "lineage" 키였다 → 둘 다 읽어 하위호환(테이블은 history 로 통일).
    # ⚠️ history.parent/child_gen_id 는 NOT NULL FK(generation). 상대 끝이 아직 휴지통/영구삭제면
    # INSERT OR IGNORE 도 FK 위반은 못 무시해 복원 트랜잭션 전체가 롤백된다(복원 자체가 실패).
    # → 양 끝이 메인에 실재하는 엣지만 복원(나머지는 드롭하되 본체 복원은 진행). 상대를 나중에
    # 복원하면 그쪽 payload 에서 엣지가 재생성된다.
    # endpoint 실재 확인은 엣지당 2 SELECT → 전체 endpoint chunked IN 1회(R6 2-J).
    # generation 본체 삽입 뒤 같은 트랜잭션에서 조회(history 우선/lineage 폴백 유지).
    edges = [
        l
        for l in (p.get("history") or p.get("lineage") or [])
        if l.get("parent_gen_id") and l.get("child_gen_id")
    ]
    if edges:
        endpoints = list(
            dict.fromkeys(
                x
                for l in edges
                for x in (l["parent_gen_id"], l["child_gen_id"])
            )
        )
        existing: set[str] = set()
        for offset in range(0, len(endpoints), 900):
            batch = endpoints[offset:offset + 900]
            ph = ",".join("?" * len(batch))
            existing.update(
                r["id"]
                for r in conn.execute(
                    f"SELECT id FROM generation WHERE id IN ({ph})", batch
                ).fetchall()
            )
        for l in edges:
            # 양 끝이 메인에 실재하는 엣지만(FK 보호 — 상대를 나중에 복원하면 그쪽
            # payload 가 엣지를 재생성한다).
            if l["parent_gen_id"] in existing and l["child_gen_id"] in existing:
                _insert_row(conn, "history", l, or_ignore=True)
    comments = p.get("comments", [])
    drawing_rows = p.get("comment_drawings") or []  # 그림 기능 전의 옛 기록엔 없다
    dead: set[str] = set()
    if comments:
        # 삭제 기록 우선(C2): 사람이 지운 코멘트와 그 답글은 되살리지 않는다(복원이 기록을 지우지도 않는다).
        # 그림 표가 어긋나면 그림 달린 항목은 통째로 거절해 휴지통에 남긴다(빼고 복원하면 그림을 영영 잃는다).
        comment_drawings.require(conn, comment_drawings.TOMBSTONE,
                                 *((comment_drawings.DRAWING,) if drawing_rows else ()))
        dead = comment_drawings.tombstoned(
            conn, [c.get("id") for c in comments] + [c.get("parent_id") for c in comments])
        comments = [c for c in comments if c.get("id") not in dead and c.get("parent_id") not in dead]
    for c in comments:
        _insert_row(conn, "generation_comment", c, or_ignore=True)
    comment_drawings.restore_trash_rows(conn, drawing_rows, {c.get("id") for c in comments})
    for rd in p.get("comment_reads", []):
        _insert_row(conn, "generation_comment_read", rd, or_ignore=True)
    for sn in p.get("comment_seen", []):  # 코멘트 seen 복원(없으면 전부 NEW 로 재등장)
        if sn.get("comment_id") not in dead:
            _insert_row(conn, "generation_comment_seen", sn, or_ignore=True)
    for s in p.get("shares", []):
        _insert_row(conn, "share", s, or_ignore=True)
    if telemetry_enabled:
        _manage_telemetry.mark_telemetry_dirty_in_connection(conn, [gen_id])
    from .asset_sync import generation_output_intent
    generation_output_intent(conn, gen_id, deleted=False)
    return request_marker_applied


def _panel_trash_match(payload, gen_id, aliases, workspace):
    gen = payload["generation"]
    return (gen["id"] == gen_id and gen.get("creator_uid") in aliases and not payload.get("shares")
            and gen.get("workspace_scope") == workspace["scope"]
            and (gen.get("workspace_id") or None) == workspace["id"])


def panel_trash_rows(account_uid, workspace, *, ids=None, search=None, limit=50, offset=0):
    """직접 조회는 페이지와 무관하다. 검색도 소유자·공간을 먼저 좁힌다."""
    if not account_uid or ids == []:
        return []
    with _with_trash() as conn:
        aliases = _account_alias_uids(conn, account_uid)
        marks = ",".join("?" for _ in aliases)
        where = [f"creator_uid IN ({marks})", f"json_extract(payload,'$.generation.creator_uid') IN ({marks})",
                 "json_extract(payload,'$.generation.id')=id", "json_extract(payload,'$.generation.workspace_scope')=?",
                 "NULLIF(json_extract(payload,'$.generation.workspace_id'),'') IS ?",
                 "COALESCE(json_array_length(payload,'$.shares'),0)=0"]
        args = [*aliases, *aliases, workspace["scope"], workspace["id"]]
        if ids:
            where.append(f"id IN ({','.join('?' for _ in ids)})")
            args.extend(ids)
            limit, offset = len(ids), 0
        if search:
            where.append("(prompt LIKE ? OR source_name LIKE ? OR id=?)")
            args.extend([f"%{search}%", f"%{search}%", search])
        rows = conn.execute(
            f"SELECT id,payload FROM trash.trashed WHERE {' AND '.join(where)} "
            "ORDER BY trashed_at DESC,id DESC LIMIT ? OFFSET ?", [*args, limit, offset],
        )
        result = []
        for row in rows:
            payload = json.loads(row["payload"])
            if _panel_trash_match(payload, row["id"], aliases, workspace):
                gen = payload["generation"]
                result.append({k: gen.get(k) for k in ("id", "prompt", "model", "status", "project_id", "folder_path")})
        return result


def restore_from_trash(gen_id: str, account_uid: Optional[str] = None, *, workspace=None, check=None) -> bool:
    """휴지통 항목을 메인 DB 에 그대로 재생성 + 휴지통에서 제거(원자). 없으면 False.
    account_uid 가 주어지면(AUTH on) 본인 것만 복구 — 남의 삭제물 복구·재노출 차단."""
    def allowed(conn, payload):
        if check:
            check()
        return workspace is None or (account_uid and _panel_trash_match(
            payload, gen_id, _account_alias_uids(conn, account_uid), workspace))

    with get_connection() as probe:
        if trash_transfer.enabled(probe):
            return trash_transfer.restore(gen_id, account_uid, open_connections=open_transfer_connections,
                                          payload_port=_transfer_payload_port(), allowed=allowed)
    with _with_trash() as conn:
        telemetry_enabled = _prepare_telemetry_outbox(conn)
        # ★잠금을 휴지통 SELECT '전'에 연다(코덱스 P1) — payload 를 읽은 뒤 purge 가
        # 행을 지우면 restore 는 뒤늦게 본체를 복원하고 purge 는 sidecar 를 지워, 둘 다
        # 성공하면서 metrics/task/export 가 유실됐다. IMMEDIATE 는 attach 된 휴지통 DB
        # 까지 잠가 purge 의 행 삭제와 직렬화된다(먼저 지워졌으면 여기서 False).
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            "SELECT payload, creator_uid FROM trash.trashed WHERE id=?", (gen_id,)
        ).fetchone()
        if not row:
            return False
        # 일반 계정(account_uid 지정)은 '본인 것(옛 acct: 별칭 포함)'만. 소유자 NULL 인 레거시(단독 시절)
        # 항목은 일반 계정이 복구 못 하게 막는다 — admin 은 호출부에서 account_uid=None 으로 들어와 전부
        # 통과, 단독 모드(AUTH off)도 account_uid=None 이라 통과하므로 레거시가 잠기지 않는다.
        # (PermissionError·이하 오류는 컨텍스트가 ROLLBACK 한다.)
        if account_uid is not None and row["creator_uid"] not in _account_alias_uids(
            conn, account_uid
        ):
            raise PermissionError("본인 휴지통 항목만 복구할 수 있습니다")
        p = json.loads(row["payload"])
        if not allowed(conn, p):
            return False
        request_marker_applied = _restore_payload(conn, gen_id, p, telemetry_enabled)
        trash_transfer.keep_history_for_peer(conn, p, attached=True)
        conn.execute("DELETE FROM trash.trashed WHERE id=?", (gen_id,))
        conn.execute("COMMIT")
    if "provider_terminal" in p:
        try:
            _log.info("generation_retired_restore gen_id=%s request_marker_applied=%s", gen_id, request_marker_applied)
        except Exception:  # 복원이 커밋된 뒤 관측 실패로 결과를 뒤집지 않는다.
            pass
    return True


# ── 목록 / 검색 / 영구삭제 ────────────────────────────────────────────────
def _parent_of(payload: dict[str, Any], gen_id: str) -> Optional[str]:
    # 옛 payload 는 "lineage" 키 → 둘 다 읽어 하위호환.
    for l in payload.get("history") or payload.get("lineage") or []:
        if l.get("child_gen_id") == gen_id:
            return l.get("parent_gen_id")
    return None


def _to_generation_out(payload: dict[str, Any]) -> dict[str, Any]:
    """페이로드를 그리드가 그대로 그릴 수 있는 Generation 모양으로 복원(deleted=True)."""
    g = payload["generation"]
    refs_by_id = {r["id"]: r for r in payload.get("references", [])}

    def _cached(fp: Optional[str]) -> bool:
        return bool(fp and str(fp).startswith("/media/"))

    def asset_out(a: dict[str, Any]) -> dict[str, Any]:
        return {
            "id": a["id"], "generation_id": a["generation_id"], "type": a["type"],
            "file_path": a.get("file_path", ""), "thumbnail_path": a.get("thumbnail_path"),
            "source_url": a.get("source_url"), "cached": _cached(a.get("file_path")),
        }

    def ref_out(gr: dict[str, Any]) -> dict[str, Any]:
        r = refs_by_id.get(gr.get("reference_id"), {})
        return {
            "id": gr.get("reference_id"), "type": r.get("type"),
            "file_path": r.get("file_path", ""), "thumbnail_path": r.get("thumbnail_path"),
            "source": r.get("source"), "role": gr.get("role"),
            "source_url": r.get("source_url"), "cached": _cached(r.get("file_path")),
            "content_sha": r.get("content_sha"), "content_bytes": r.get("content_bytes"),
            "registry_asset_id": r.get("registry_asset_id"), "version_verified": r.get("version_verified"),
        }

    return {
        "id": g["id"], "worker_id": g.get("worker_id", "me"), "worker_name": None,
        "prompt": g.get("prompt", ""), "display_prompt": g.get("display_prompt"),
        "model": g.get("model"),
        "params": json.loads(g["params"]) if g.get("params") else None,
        "color": g.get("color"), "status": g.get("status", "done"),
        "created_at": g.get("created_at", ""), "sort_ts": g.get("sort_ts"),
        "assets": [asset_out(a) for a in payload.get("assets", [])],
        "references": [ref_out(gr) for gr in payload.get("gen_references", [])],
        "tags": payload.get("tags", []), "auto_tags": payload.get("auto_tags", []),
        "shared": bool(payload.get("shares")), "parent_gen_id": _parent_of(payload, g["id"]),
        "is_source": bool(g.get("is_source")), "source_name": g.get("source_name"),
        "comment": g.get("comment"), "error": g.get("error"),
        "comment_count": len(payload.get("comments", [])), "has_unread": False,
        "local_only": bool((not g.get("job_id")) or g.get("hf_missing")),
        "creator_uid": g.get("creator_uid"), "creator_name": None, "is_mine": True,
        "workspace_scope": g.get("workspace_scope") or "unknown",
        "workspace_id": g.get("workspace_id"), "workspace_name": g.get("workspace_name"),
        "project_id": g.get("project_id"), "deleted": True,
    }


def list_trash(
    search: Optional[str] = None,
    limit: int = 200,
    offset: int = 0,
    account_uid: Optional[str] = None,
) -> list[dict[str, Any]]:
    """휴지통 항목 목록(prompt·source_name 부분일치 검색). 최근 삭제순.
    account_uid 가 있으면 그 계정 것만(내 휴지통) — 다른 사람의 삭제물 열람 방지."""
    with _with_trash() as conn:
        where, args = [], []
        if account_uid:
            # 옛 acct: 별칭까지 포함 — 전환 후에도 내가 지운 항목을 휴지통 목록에서 보게 한다.
            aliases = _account_alias_uids(conn, account_uid)
            where.append(f"creator_uid IN ({','.join('?' * len(aliases))})")
            args += list(aliases)
        if search:
            where.append("(prompt LIKE ? OR source_name LIKE ?)")
            args += [f"%{search}%", f"%{search}%"]
        clause = (" WHERE " + " AND ".join(where)) if where else ""
        rows = conn.execute(
            f"SELECT payload FROM trash.trashed{clause} "
            f"ORDER BY trashed_at DESC, id DESC LIMIT ? OFFSET ?",
            args + [limit, offset],
        ).fetchall()
        return [_to_generation_out(json.loads(r["payload"])) for r in rows]


def _cancel_orphan_requests(conn: sqlite3.Connection, gen_id: str | None = None) -> int:
    """복구할 generation/휴지통 본체가 없는 요청과 휴지통의 미제출 요청을 종결한다."""
    target = " AND gen_id=?" if gen_id is not None else ""
    params: list[Any] = [
        _DELETED_REQUEST_NOTE,
        *_NONTERMINAL_REQUEST_PHASES,
        *_PRESUBMIT_REQUEST_PHASES,
    ]
    if gen_id is not None:
        params.append(gen_id)
    cur = conn.execute(
        "UPDATE gen_request SET payload=CASE WHEN status IN ('preparing','pending','claimed') AND json_valid(payload) "
        "THEN CASE WHEN json_extract(payload,'$.params.draft_job_id') IS NOT NULL "
        "OR json_extract(payload,'$._draft_finish_job_id') IS NOT NULL "
        "THEN json_set(payload,'$._draft_finish_release_reason','not_submitted') "
        "ELSE payload END ELSE payload END, "
        "status='canceled', error=?, lease_owner=NULL, "
        "lease_expires_at=NULL, next_check_at=NULL, terminal_at=datetime('now'), "
        "updated_at=datetime('now') WHERE "
        f"status IN ({','.join('?' for _ in _NONTERMINAL_REQUEST_PHASES)}) "
        "AND NOT EXISTS (SELECT 1 FROM generation g WHERE g.id=gen_request.gen_id) "
        "AND ("
        f"status IN ({','.join('?' for _ in _PRESUBMIT_REQUEST_PHASES)}) "
        "OR NOT EXISTS (SELECT 1 FROM trash.trashed t WHERE t.id=gen_request.gen_id))"
        f"{target}",
        params,
    )
    return cur.rowcount


def reconcile_with_main() -> int:
    """크래시(전원/OS 손실)로 휴지통 이동/복원이 한쪽 DB 에만 반영돼 같은 id 가 메인과 휴지통에 '둘 다'
    남은 경우를 정리한다. 정상 운영에선 둘은 상호배타(이동=메인삭제, 복원=휴지통삭제)라, 겹치면 중단된
    작업의 흔적이다(WAL+ATTACH 는 두 파일을 원자적으로 커밋하지 못함 — 평소엔 단일 트랜잭션이라 무해하나
    전원 손실 + synchronous=NORMAL 의 드문 경우에 발생 가능).

    안전 규칙: 살아있는 메인 본을 정답으로 보고 휴지통 복사본만 제거한다 → 데이터 손실 없음(중단된
    이동이면 삭제가 되돌려져 사용자가 재삭제, 중단된 복원이면 복원이 완결된다). 본체가 이미 영구
    삭제된 옛 요청은 canceled로 종결하고, 휴지통 미제출 요청도 복원 시 자동 과금되지 않게 종결한다.
    부팅 시 1회 호출."""
    with get_connection() as probe:
        if trash_transfer.enabled(probe):
            repaired = trash_transfer.reconcile(open_transfer_connections)
            # Keep the existing orphan/presubmit request policy after B1 replay.
            with _with_trash() as conn:
                conn.execute("BEGIN IMMEDIATE")
                _cancel_orphan_requests(conn)
                conn.execute("COMMIT")
            return repaired
    with _with_trash() as conn:
        conn.execute("BEGIN IMMEDIATE")
        cur = conn.execute(
            "DELETE FROM trash.trashed WHERE id IN (SELECT id FROM generation)"
        )
        removed_duplicates = cur.rowcount
        canceled_requests = _cancel_orphan_requests(conn)
        conn.execute("COMMIT")
        if canceled_requests:
            _log.info("orphan_requests_canceled count=%d", canceled_requests)
        return removed_duplicates


def purge_trashed_item(gen_id: str, account_uid: Optional[str] = None) -> bool:
    """휴지통에서 영구 삭제(복원 불가). account_uid 가 있으면 본인 것만 — 남의 삭제물 영구삭제 방지.
    미디어 파일은 공유·내용주소라 건드리지 않음."""
    with _with_trash() as conn:
        conn.execute("BEGIN IMMEDIATE")
        trash_transfer.assert_no_pending(conn)
        if account_uid:
            aliases = _account_alias_uids(conn, account_uid)  # 옛 acct: 별칭 포함 — 전환 후에도 영구삭제 가능
            deleted = (
                conn.execute(
                    f"DELETE FROM trash.trashed WHERE id=? AND creator_uid IN "
                    f"({','.join('?' * len(aliases))})",
                    [gen_id, *aliases],
                ).rowcount
                > 0
            )
        else:
            deleted = conn.execute(
                "DELETE FROM trash.trashed WHERE id=?", (gen_id,)
            ).rowcount > 0
        conn.execute("COMMIT")
    if deleted:
        try:
            # 휴지통 행 삭제를 먼저 확정한 뒤, 복원으로 본체가 살아나지 않았음을 같은 쓰기락
            # 안에서 재확인하고 요청을 종결한다. 중간 크래시는 다음 부팅 reconcile이 수습한다.
            with _with_trash() as conn:
                conn.execute("BEGIN IMMEDIATE")
                _cancel_orphan_requests(conn, gen_id)
                conn.execute("COMMIT")
        except Exception:
            _log.warning("purge_request_cleanup_failed gen_id=%s", gen_id, exc_info=True)
        # ATTACH 된 별도 WAL DB끼리는 전원 손실 원자성이 없으므로 휴지통 삭제를 먼저 단독
        # 커밋한다. main 사이드카는 생존 재확인 가드가 있는 별도 transaction-root에서 정리한다.
        try:
            from . import manage as _m

            _m.purge_generation_sidecar(gen_id)
        except Exception:
            # 영구 삭제의 공개 반환값은 trash 행 삭제 기준이다. 정리 실패로 남은 고아는
            # 데이터 유실보다 안전하므로 보존하되 운영자가 알 수 있게 경고한다.
            _log.warning("purge_sidecar_cleanup_failed gen_id=%s", gen_id, exc_info=True)
    return deleted


def _transfer_payload_port():
    return SimpleNamespace(prepare_telemetry=_prepare_telemetry_outbox, gather=_gather,
                           telemetry_snapshot=_telemetry_snapshot, remove_main=_remove_main_for_transfer,
                           account_aliases=_account_alias_uids, restore_payload=_restore_payload)


def activate_transfer(main_path, *, storage_evidence, writer_evidence):
    """Explicit qualified activation; no ordinary startup calls this entry point."""
    return trash_transfer.activate(main_path, storage_evidence=storage_evidence, writer_evidence=writer_evidence,
                                   maintenance_gate=maintenance_gate, flush_pool=flush_pool,
                                   ensure_trash_schema=_ensure_trash_schema)
