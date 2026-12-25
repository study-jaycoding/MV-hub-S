"""로컬 PM 텔레메트리 outbox 저장·조회·전송 정산."""

from __future__ import annotations

import json
from typing import Any, Callable, Optional

from ..db import get_connection
from ..emailnorm import norm_email
from .manage_schema import _ensure_schema


def mark_telemetry_dirty_in_connection(conn, gen_ids: list[str]) -> None:
    """호출자가 연 트랜잭션에서 생성물을 일반 dirty로 표시한다.

    스키마는 호출자가 BEGIN 전에 보장해야 하며 이 함수는 COMMIT/ROLLBACK을 소유하지 않는다.
    """
    ids = [gen_id for gen_id in (gen_ids or []) if gen_id]
    if not ids:
        return
    for gen_id in ids:
        conn.execute(
            "INSERT INTO telemetry_outbox(local_gen_id, dirty_at, dirty_rev) "
            "VALUES(?, strftime('%Y-%m-%dT%H:%M:%fZ','now'), 1) "
            "ON CONFLICT(local_gen_id) DO UPDATE SET "
            "dirty_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'), "
            "dirty_rev=telemetry_outbox.dirty_rev+1, "
            "pushed_at=NULL, is_tombstone=0, fail_streak=0, next_retry_at=NULL",
            (gen_id,),
        )


def mark_telemetry_dirty(gen_ids: list[str]) -> None:
    """변경된 내 생성물을 outbox에 다시 전송할 항목으로 표시한다."""
    ids = [gen_id for gen_id in (gen_ids or []) if gen_id]
    if not ids:
        return
    with get_connection() as conn:
        _ensure_schema(conn)
        mark_telemetry_dirty_in_connection(conn, ids)


def mark_telemetry_tombstone_in_connection(
    conn, gen_id: str, snapshot: dict[str, Any]
) -> None:
    """호출자가 연 트랜잭션에서 삭제 직전 팩트를 tombstone으로 표시한다.

    스키마는 호출자가 BEGIN 전에 보장해야 하며 이 함수는 COMMIT/ROLLBACK을 소유하지 않는다.
    """
    if not gen_id:
        return
    conn.execute(
        "INSERT INTO telemetry_outbox"
        "(local_gen_id, dirty_at, dirty_rev, is_tombstone, tomb_job_id, "
        "tomb_creator_uid, tomb_snapshot) "
        "VALUES(?, strftime('%Y-%m-%dT%H:%M:%fZ','now'), 1, 1, ?, ?, ?) "
        "ON CONFLICT(local_gen_id) DO UPDATE SET "
        "dirty_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'), "
        "dirty_rev=telemetry_outbox.dirty_rev+1, pushed_at=NULL, is_tombstone=1, "
        "tomb_job_id=excluded.tomb_job_id, tomb_creator_uid=excluded.tomb_creator_uid, "
        "tomb_snapshot=excluded.tomb_snapshot, fail_streak=0, next_retry_at=NULL",
        (
            gen_id,
            snapshot.get("job_id"),
            snapshot.get("creator_uid"),
            json.dumps(snapshot, ensure_ascii=False),
        ),
    )


def mark_telemetry_tombstone(gen_id: str, snapshot: dict[str, Any]) -> None:
    """삭제된 생성물의 마지막 팩트를 보존해 서버에 삭제 상태를 전달한다."""
    if not gen_id:
        return
    with get_connection() as conn:
        _ensure_schema(conn)
        mark_telemetry_tombstone_in_connection(conn, gen_id, snapshot)


def _ingested_local_rows(
    conn, job_ids: list[str], my_uid: Optional[str], *, author_uids: Optional[set[str]] = None
) -> list[tuple[str, Optional[str]]]:
    """외부 job id를 현재 살아 있는 로컬 (generation id, job_id)로 해석한다."""
    ids = [job_id for job_id in (job_ids or []) if job_id]
    if not ids:
        return []
    placeholders = ",".join("?" for _ in ids)
    where = f"(id IN ({placeholders}) OR job_id IN ({placeholders}))"
    args: list[Any] = ids + ids
    if my_uid:
        where += " AND creator_uid = ?"
        args.append(my_uid)
    if author_uids is not None:
        if not author_uids:
            return []
        where += " AND creator_uid IN (" + ",".join("?" * len(author_uids)) + ")"
        args.extend(author_uids)
    rows = conn.execute(
        f"SELECT id, job_id FROM generation WHERE {where} AND deleted_at IS NULL", args
    ).fetchall()
    return [(str(row["id"]), row["job_id"]) for row in rows]


def _ingested_local_ids(
    conn, job_ids: list[str], my_uid: Optional[str], *, author_uids: Optional[set[str]] = None
) -> list[str]:
    """외부 job id를 현재 살아 있는 로컬 generation id로 해석한다."""
    return list(
        dict.fromkeys(gid for gid, _job in _ingested_local_rows(conn, job_ids, my_uid, author_uids=author_uids))
    )


def track_ingested_in_connection(
    conn,
    job_ids: list[str],
    changed_job_ids: list[str] | set[str],
    my_uid: Optional[str],
    *,
    author_uids: Optional[set[str]] = None,
) -> tuple[int, int]:
    """호출자가 연 트랜잭션 안에서 동기화 결과를 outbox와 원자적으로 맞춘다.

    반환값은 ``(dirty_count, backfilled_count)``다. 실제 변경분은 기존 pushed 행도 다시 dirty로
    만들고, 변경 없는 과거 행은 outbox 자체가 없을 때만 1회 넣는다. 이 함수는 스키마가 이미
    보장됐다는 전제로 동작해 호출자의 COMMIT/ROLLBACK 경계를 그대로 따른다.
    """
    # generation 해석 1회로 전체·변경분을 함께 파생(R6 1-F) — 종전엔 같은 테이블을 두 번
    # 탐색했다. 앵커 합집합으로 1회 조회한 뒤 종전과 동일한 (id 또는 job_id) 소속 판정으로
    # 두 집합을 나눈다(changed 가 job_ids 의 부분집합이 아니어도 동등).
    all_anchors = [anchor for anchor in (job_ids or []) if anchor]
    changed_anchors = {anchor for anchor in (changed_job_ids or []) if anchor}
    rows = _ingested_local_rows(
        conn, list(dict.fromkeys([*all_anchors, *changed_anchors])), my_uid, author_uids=author_uids
    )
    all_anchor_set = set(all_anchors)
    all_local_ids = list(
        dict.fromkeys(
            gid
            for gid, job in rows
            if gid in all_anchor_set or (job and job in all_anchor_set)
        )
    )
    changed_local_ids = {
        gid
        for gid, job in rows
        if gid in changed_anchors or (job and job in changed_anchors)
    }
    dirty_count = 0
    backfilled_count = 0
    for gen_id in all_local_ids:
        if gen_id in changed_local_ids:
            conn.execute(
                "INSERT INTO telemetry_outbox(local_gen_id, dirty_at, dirty_rev) "
                "VALUES(?, strftime('%Y-%m-%dT%H:%M:%fZ','now'), 1) "
                "ON CONFLICT(local_gen_id) DO UPDATE SET "
                "dirty_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'), "
                "dirty_rev=telemetry_outbox.dirty_rev+1, "
                "pushed_at=NULL, is_tombstone=0, fail_streak=0, next_retry_at=NULL",
                (gen_id,),
            )
            dirty_count += 1
            continue
        cur = conn.execute(
            "INSERT INTO telemetry_outbox(local_gen_id, dirty_at) "
            "VALUES(?, strftime('%Y-%m-%dT%H:%M:%fZ','now')) "
            "ON CONFLICT(local_gen_id) DO NOTHING",
            (gen_id,),
        )
        backfilled_count += max(0, int(cur.rowcount or 0))
    return dirty_count, backfilled_count


def mark_ingested_dirty(
    job_ids: list[str], my_uid: Optional[str], *, author_uids: Optional[set[str]] = None
) -> int:
    """적재된 외부 job id를 로컬 generation id로 바꿔 outbox에 표시한다."""
    if not any(job_ids or []):
        return 0
    with get_connection() as conn:
        _ensure_schema(conn)
        local_ids = _ingested_local_ids(conn, job_ids, my_uid, author_uids=author_uids)
        for gen_id in local_ids:
            conn.execute(
                "INSERT INTO telemetry_outbox(local_gen_id, dirty_at, dirty_rev) "
                "VALUES(?, strftime('%Y-%m-%dT%H:%M:%fZ','now'), 1) "
                "ON CONFLICT(local_gen_id) DO UPDATE SET "
                "dirty_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'), "
                "dirty_rev=telemetry_outbox.dirty_rev+1, "
                "pushed_at=NULL, is_tombstone=0, fail_streak=0, next_retry_at=NULL",
                (gen_id,),
            )
    return len(local_ids)


def telemetry_outbox_status() -> dict[str, Any]:
    """스키마를 만들지 않는 읽기 전용 outbox 상태를 반환한다."""
    empty = {
        "pending": 0,
        "failed": 0,
        "last_error": None,
        "oldest_dirty": None,
        "last_success_at": None,
    }
    with get_connection() as conn:
        if not conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='telemetry_outbox'"
        ).fetchone():
            return empty
        row = conn.execute(
            "SELECT "
            "SUM(CASE WHEN pushed_at IS NULL THEN 1 ELSE 0 END) AS pending, "
            "SUM(CASE WHEN pushed_at IS NULL AND last_error IS NOT NULL THEN 1 ELSE 0 END) "
            "AS failed, "
            "MIN(CASE WHEN pushed_at IS NULL THEN dirty_at END) AS oldest_dirty "
            "FROM telemetry_outbox"
        ).fetchone()
        error_row = conn.execute(
            "SELECT last_error FROM telemetry_outbox "
            "WHERE pushed_at IS NULL AND last_error IS NOT NULL "
            "ORDER BY dirty_at DESC LIMIT 1"
        ).fetchone()
        state_exists = conn.execute(
            "SELECT 1 FROM sqlite_master "
            "WHERE type='table' AND name='telemetry_delivery_state'"
        ).fetchone()
        success_row = None
        if state_exists:
            success_row = conn.execute(
                "SELECT last_success_at FROM telemetry_delivery_state WHERE id=1"
            ).fetchone()
        # sync-status는 읽기 전용이라 여기서 새 상태 테이블을 만들지 않는다. RL-12 이전 DB를
        # 읽는 경우에만 기존 pushed_at을 임시 호환값으로 사용한다.
        if success_row is None:
            success_row = conn.execute(
                "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', MAX(pushed_at)) AS last_success_at "
                "FROM telemetry_outbox"
            ).fetchone()
    return {
        "pending": (row["pending"] if row else 0) or 0,
        "failed": (row["failed"] if row else 0) or 0,
        "last_error": error_row["last_error"] if error_row else None,
        "oldest_dirty": row["oldest_dirty"] if row else None,
        "last_success_at": success_row["last_success_at"] if success_row else None,
    }


def list_dirty_telemetry(limit: int = 200) -> list[dict[str, Any]]:
    """아직 전송되지 않은 항목을 오래된 순서로 반환한다.

    ★백오프 게이트: 실패한 항목은 next_retry_at 전까지 제외한다. 이게 없으면
    ①영구 실패 항목(서버 미링크 계정 등)이 드레인 주기(≈30초)마다 그대로 재전송돼
    폭주하고 ②오래된 실패 500행이 LIMIT 창을 선점해 그 뒤의 새 변경이 영원히
    선택되지 않았다(head-of-line blocking).
    """
    with get_connection() as conn:
        _ensure_schema(conn)
        rows = conn.execute(
            "SELECT local_gen_id, dirty_at, dirty_rev, is_tombstone, tomb_job_id, "
            "tomb_creator_uid, tomb_snapshot FROM telemetry_outbox "
            "WHERE pushed_at IS NULL "
            "AND (next_retry_at IS NULL OR next_retry_at <= strftime('%Y-%m-%dT%H:%M:%fZ','now')) "
            "ORDER BY dirty_at ASC LIMIT ?",
            (limit,),
        ).fetchall()
        return [dict(row) for row in rows]


def account_emails_by_creator_uids(creator_uids: list[str]) -> dict[str, str]:
    """생성자 uid별 승인 계정 이메일을 반환한다.

    격리 개발 모드는 서버 인증 세션 하나에 의존하지 않고, 스냅샷 안의 여러 작성자 팩트를
    로컬 manage_hub.db로 복원해야 한다. 같은 uid에 서로 다른 이메일이 둘 이상 연결된 비정상
    상태는 임의 선택하지 않고 결과에서 제외해 오귀속을 막는다.
    """
    uids = sorted({uid.strip() for uid in (creator_uids or []) if uid and uid.strip()})
    if not uids:
        return {}
    placeholders = ",".join("?" for _ in uids)
    with get_connection() as conn:
        _ensure_schema(conn)
        rows = conn.execute(
            f"SELECT creator_uid, email FROM account "
            f"WHERE creator_uid IN ({placeholders}) AND status='approved'",
            uids,
        ).fetchall()
    grouped: dict[str, set[str]] = {}
    for row in rows:
        uid = (row["creator_uid"] or "").strip()
        email = norm_email(row["email"])
        if uid and email:
            grouped.setdefault(uid, set()).add(email)
    return {uid: next(iter(emails)) for uid, emails in grouped.items() if len(emails) == 1}


def register_duration_backfill(
    origin: str, my_uid: Optional[str], current_origin: Callable[[], str] | None = None,
) -> bool:
    """계정 DB마다 마지막 등록 주소만 기억한다. 미전송·삭제·재시도 대기는 보존한다."""
    isolated = origin == "isolated" and my_uid is None
    if not origin or (not isolated and not (my_uid or "").strip()):
        return False
    key = "telemetry_duration_backfill_origin"
    with get_connection() as conn:
        _ensure_schema(conn)

        def registered() -> bool:
            saved = conn.execute("SELECT value FROM app_setting WHERE key=?", (key,)).fetchone()
            return bool(saved and saved["value"] == origin)

        # 대시보드 조회 때마다 쓰기 잠금을 잡지 않는다. 등록할 때만 잠근 뒤 재확인한다.
        if registered():
            return False
        conn.execute("BEGIN IMMEDIATE")
        if registered():
            return False
        conn.execute(
            "INSERT INTO telemetry_outbox(local_gen_id, dirty_at, dirty_rev) "
            "SELECT g.id, strftime('%Y-%m-%dT%H:%M:%fZ','now'), 1 FROM generation g "
            "WHERE g.deleted_at IS NULL AND (? OR g.creator_uid=?) "
            "ON CONFLICT(local_gen_id) DO UPDATE SET dirty_at=excluded.dirty_at, "
            "dirty_rev=telemetry_outbox.dirty_rev+1, pushed_at=NULL "
            "WHERE telemetry_outbox.pushed_at IS NOT NULL AND telemetry_outbox.is_tombstone=0",
            (isolated, my_uid),
        )
        if current_origin is not None and current_origin() != origin:
            conn.rollback()
            return False
        conn.execute(
            "INSERT INTO app_setting(key,value) VALUES(?,?) "
            "ON CONFLICT(key) DO UPDATE SET value=excluded.value", (key, origin),
        )
    return True


def video_duration_seconds(params: str | None, videos: int) -> float | None:
    """요청 길이는 영상 결과에만 적용한다. 파일을 열거나 params 원문을 보내지 않는다."""
    if not videos:
        return None
    try:
        data = json.loads(params) if params else None
        value = data.get("duration") if isinstance(data, dict) else None
        if isinstance(value, bool) or not isinstance(value, (int, float, str)):
            return None
        seconds = float(value)
    except (ValueError, TypeError, OverflowError, RecursionError):
        return None
    if not 0 < seconds <= 3600 or seconds * videos > 86_400:
        return None
    return seconds * videos


def build_telemetry_facts(
    gen_ids: Optional[list[str]] = None,
    my_uid: Optional[str] = None,
) -> list[dict[str, Any]]:
    """프롬프트·미디어를 제외한 관리용 생성 팩트를 만든다."""
    where = ["g.deleted_at IS NULL"]
    args: list[Any] = []
    if my_uid:
        where.append("g.creator_uid = ?")
        args.append(my_uid)
    if gen_ids is not None:
        ids = [gen_id for gen_id in gen_ids if gen_id]
        if not ids:
            return []
        where.append(f"g.id IN ({','.join('?' for _ in ids)})")
        args.extend(ids)
    sql = (
        "SELECT g.id AS local_gen_id, g.job_id, g.creator_uid, c.name AS creator_name, "
        "g.workspace_scope, g.workspace_id, g.workspace_name, "
        "g.project_id, p.name AS project_name, g.folder_path, g.model, "
        "(SELECT a.type FROM asset a WHERE a.generation_id=g.id LIMIT 1) AS output_type, "
        "g.status, g.created_at, g.task_activity_at, g.sort_ts, g.is_final, "
        "(CASE WHEN EXISTS(SELECT 1 FROM share s WHERE s.generation_id=g.id) "
        "THEN 1 ELSE 0 END) AS is_shared, "
        "m.real_credits, m.est_credits, m.credit_source, m.elapsed_seconds, "
        "m.started_at, m.completed_at, "
        # 결과 파일 부분 지문(docs/RESULT_FINGERPRINT.md) — 결과가 정확히 1개일 때만. 확인용 asset id 는
        # 같은 조회에서 잡되 서버로는 보내지 않는다(드레이너가 '_' 키를 떼고 보낸다).
        # (결과가 1개면 LIMIT 1 세 조회가 같은 행을 본다 — idx_asset_generation 으로 행마다 찾는다.)
        "g.params, (SELECT COUNT(*) FROM asset a WHERE a.generation_id=g.id) AS result_count, "
        "(SELECT COUNT(*) FROM asset a WHERE a.generation_id=g.id AND a.type='video') AS _videos, "
        "(SELECT a.id FROM asset a WHERE a.generation_id=g.id LIMIT 1) AS _fp_asset_id, "
        "(SELECT a.result_bytes FROM asset a WHERE a.generation_id=g.id LIMIT 1) AS result_bytes, "
        "(SELECT a.result_head_sha FROM asset a WHERE a.generation_id=g.id LIMIT 1) AS result_head_sha "
        "FROM generation g "
        "LEFT JOIN generation_metrics m ON m.gen_id=g.id "
        "LEFT JOIN creator c ON c.uid=g.creator_uid "
        "LEFT JOIN project p ON p.id=g.project_id "
        f"WHERE {' AND '.join(where)}"
    )
    with get_connection() as conn:
        _ensure_schema(conn)
        rows = conn.execute(sql, args).fetchall()
    facts: list[dict[str, Any]] = []
    for row in rows:
        fact = dict(row)
        fact["is_final"] = bool(fact.get("is_final"))
        fact["is_shared"] = bool(fact.get("is_shared"))
        fact["is_deleted"] = False
        fact["deleted_at"] = None
        fact["duration_seconds"] = video_duration_seconds(fact.pop("params"), fact.pop("_videos"))
        if fact["result_count"] != 1 or not (
            fact.get("result_bytes") and fact.get("result_head_sha")
        ):
            fact["result_bytes"] = fact["result_head_sha"] = fact["_fp_asset_id"] = None
        facts.append(fact)
    return facts


def mark_telemetry_pushed(
    items: list[dict[str, Any]], *, record_success: bool = True
) -> int:
    """dirty_rev CAS로 전송 완료를 정산하고 실제 성공 시각을 보존한다.

    ``record_success=False``는 전송 대상이 아닌 로컬 잔여 행을 큐에서 정리할 때만 쓴다.
    오래된 ACK처럼 CAS에 실패한 항목도 실제 반영 성공으로 세지 않는다.
    """
    updated_count = 0
    with get_connection() as conn:
        _ensure_schema(conn)
        for item in items or []:
            gen_id = item.get("local_gen_id")
            dirty_rev = item.get("dirty_rev")
            if not gen_id or dirty_rev is None:
                continue
            cur = conn.execute(
                "UPDATE telemetry_outbox "
                "SET pushed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'), "
                "attempts=attempts+1, last_error=NULL, fail_streak=0, next_retry_at=NULL "
                "WHERE local_gen_id=? AND dirty_rev=? AND pushed_at IS NULL",
                (gen_id, dirty_rev),
            )
            updated_count += max(0, int(cur.rowcount or 0))
        if record_success and updated_count > 0:
            conn.execute(
                "INSERT INTO telemetry_delivery_state(id, last_success_at) "
                "VALUES(1, strftime('%Y-%m-%dT%H:%M:%fZ','now')) "
                "ON CONFLICT(id) DO UPDATE SET last_success_at=excluded.last_success_at"
            )
    return updated_count


def mark_telemetry_failed(items: list[dict[str, Any] | str], error: str) -> None:
    """전송 실패를 기록하고 다음 재시도 시각을 뒤로 민다(백오프).

    지연 = min(1시간, 60초 × 연속실패수²) — 1회 60s, 2회 4분, 3회 9분, … 8회부터 1시간.
    일시 장애는 금방 복귀하고, 영구 실패(서버 미링크 등)는 시간당 1회로 수렴해
    폭주하지 않는다. attempts 는 누적 전송수(성공 포함)라 백오프에 못 쓴다 — fail_streak 사용.
    ★성공 처리(mark_telemetry_pushed)와 같은 dirty_rev CAS — 전송 중 그 항목이 다시
    dirty 됐다면 옛 전송의 실패가 새 변경에 백오프를 걸면 안 된다(새 변경은 즉시 재시도).
    """
    with get_connection() as conn:
        _ensure_schema(conn)
        for item in items or []:
            gen_id = item.get("local_gen_id") if isinstance(item, dict) else item
            dirty_rev = item.get("dirty_rev") if isinstance(item, dict) else None
            if not gen_id:
                continue
            # pushed_at IS NULL — 다른 드레인이 이미 성공 처리한 행에 늦은 실패를 덮지 않게.
            where = "WHERE local_gen_id=? AND pushed_at IS NULL"
            args: list[Any] = [error[:500], gen_id]
            if isinstance(item, dict):
                # 스냅샷인데 revision이 없으면 현재 변경을 잘못 정산할 수 있으므로 fail-closed.
                if dirty_rev is None:
                    continue
                where += " AND dirty_rev=?"
                args.append(dirty_rev)
            conn.execute(
                "UPDATE telemetry_outbox SET attempts=attempts+1, last_error=?, "
                "fail_streak=fail_streak+1, "
                "next_retry_at=strftime('%Y-%m-%dT%H:%M:%fZ','now', "
                "  printf('+%d seconds', MIN(3600, 60*(fail_streak+1)*(fail_streak+1)))) "
                + where,
                args,
            )
