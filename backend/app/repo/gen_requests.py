"""로컬 실행 생성요청(gen-request) 데이터 접근.

모델(project_content_hub_push_model): 허브의 생성/재생성 버튼은 서버에 '요청'만 남기고
placeholder 카드를 즉시 만든다. 요청자의 PC 에이전트가 대기 요청을 가져가 **자기 로컬 CLI**로
실행하고, 완료되면 결과를 그 placeholder 에 채운다. 서버는 실행하지 않는다(=DB·중계만).
"""

from __future__ import annotations

import json
import re
import sqlite3
import unicodedata
import uuid
from typing import Any, Callable, Optional

from ._common import new_id
from ..db import get_connection
from ..emailnorm import norm_email
from ..models import MAX_SUBMITTED_REFS, reference_submit_path
from ..workspace_context import normalize_workspace_context
from . import tags
from .generations import (
    RECOVERY_REQUIRED_NOTE, _AMBIGUOUS_ACTIVE_PHASES, _original_draft_options,
    _override_prompt_model, _probe_candidate_outcome, _probe_fingerprint,
)
from ..services.seedance_draft import DRAFT_MODELS, DraftSourceUnavailable

# protocol=1 remains on no-reference requests; only actual/uncertain references need preservation.
_ASSET_CONTENT_REFERENCE_GATE = (
    " AND CASE WHEN json_valid(payload) THEN "
    "CASE WHEN coalesce(json_extract(payload, '$.asset_content_protocol'), 0) <> 1 THEN 1 "
    "WHEN json_type(payload, '$.references') IS NULL THEN 1 "
    "WHEN json_type(payload, '$.references') = 'array' THEN json_array_length(payload, '$.references') = 0 "
    "ELSE 0 END ELSE 1 END"
)


# 복구 안내 뒤에 붙는 상세 진단의 머리말. 프론트 lib/generationIssue.ts 의 diagnosticBody 가 같은
# 문자열로 이 뒤의 상세만 떼어 원인을 분류한다 — 바꾸면 그쪽도 함께 바꾼다. 원문 전체는 정보 팝업의
# '오류 원문' 접힘 칸에 그대로 보인다.
SUBMIT_DIAGNOSTIC_PREFIX = "제출 진단: "


def _reference_delivery_check(submitted_refs: list, raw_job: dict) -> dict[str, Any]:
    """ID/파일 지문으로만 대조한다. 반환 순서는 관측값이며 모델 적용 순서의 증명이 아니다."""
    def identifier(value):
        return value if isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_.:-]{1,200}", value) else None

    def digest(value):
        return value.lower() if isinstance(value, str) and re.fullmatch(r"[a-fA-F0-9]{64}", value) else None

    params = raw_job.get("params") if isinstance(raw_job, dict) else None
    raw = params.get("medias") if isinstance(params, dict) else None
    if not isinstance(raw, list) and isinstance(params, dict):
        entries = []
        found = False
        roles = {"input_images": "image", "image_references": "image_references",
                 "video_references": "video", "audio_references": "audio", "video": "video",
                 "input_video": "input_video",
                 "start_image": "start_image", "end_image": "end_image", "ref_image": "image"}
        for key, value in params.items():
            if key not in roles or value is None:
                continue
            found = True
            for item in value if isinstance(value, list) else [value]:
                data = item.get("data", item) if isinstance(item, dict) else {"id": item}
                role = item.get("role", roles[key]) if isinstance(item, dict) else roles[key]
                entries.append({"data": data, "role": role})
        if found:
            raw = entries
    observed = []
    if not isinstance(raw, list):
        return {"status": "unverifiable", "observed_refs": observed}
    for position, media in enumerate(raw):
        if not isinstance(media, dict) or not isinstance(media.get("data"), dict):
            return {"status": "unverifiable", "observed_refs": observed}
        data = media["data"]
        role = identifier(media.get("role"))
        typ = data.get("type") or media.get("type")
        if typ not in {"image", "video", "audio"}:
            typ = role if role in {"image", "video", "audio"} else None
        item = {"position": position, "type": typ, "role": role,
                "upload_id": identifier(data.get("id"))}
        sha = digest(data.get("sha256") or data.get("content_sha"))
        if sha:
            item["sha256"] = sha
        observed.append(item)
    result = {"status": "unverifiable", "observed_refs": observed}
    if not isinstance(submitted_refs, list):
        return result
    submitted = []
    for item in submitted_refs:
        if not isinstance(item, dict):
            return result
        submitted.append({"upload_id": identifier(item.get("upload_id")),
                          "sha256": digest(item.get("sha256")), "role": item.get("role"),
                          "type": item.get("type")})
    if any(not (item["upload_id"] or item["sha256"]) for item in submitted):
        return result
    if not submitted:
        result["status"] = "matched" if not observed else "different_file"
        return result
    if not observed:
        result["status"] = "missing"
        return result
    matches = []
    used = set()
    for item in observed:
        if any(item.get("upload_id") and item["upload_id"] == expected["upload_id"] and
               item.get("sha256") and expected["sha256"] and item["sha256"] != expected["sha256"]
               for expected in submitted):
            result["status"] = "different_file"
            return result
        choices = [index for index, expected in enumerate(submitted)
                   if ((item.get("upload_id") and item["upload_id"] == expected["upload_id"])
                       or (item.get("sha256") and item["sha256"] == expected["sha256"]))]
        if not choices:
            comparable = any((item.get("upload_id") and expected["upload_id"]) or
                             (item.get("sha256") and expected["sha256"]) for expected in submitted)
            result["status"] = "different_file" if comparable else "unverifiable"
            return result
        available = [index for index in choices if index not in used]
        if not available:
            result["status"] = "duplicate"
            return result
        index = next((i for i in available if submitted[i]["role"] == item["role"]), available[0])
        used.add(index)
        matches.append(index)
    if len(used) < len(submitted):
        result["status"] = "missing"
    elif any(item["role"] is None or submitted[index]["role"] is None for item, index in zip(observed, matches)):
        result["status"] = "unverifiable"
    elif any(item["role"] != submitted[index]["role"] or
             (item["type"] and submitted[index]["type"] and item["type"] != submitted[index]["type"])
             for item, index in zip(observed, matches)):
        result["status"] = "role_difference"
    else:
        result["status"] = "matched" if matches == list(range(len(submitted))) else "returned_order_difference"
    return result


def _safe_submitted_refs(values: Any) -> list[dict]:
    """새 제출 정보는 식별자/지문만 저장하고 URL·파일 경로 등 임의 키는 버린다."""
    clean = []
    for item in values[:MAX_SUBMITTED_REFS] if isinstance(values, list) else []:
        if not isinstance(item, dict):
            continue
        row = {}
        for key in ("position", "bytes"):
            value = item.get(key)
            if isinstance(value, int) and not isinstance(value, bool) and value >= 0:
                row[key] = value
        for key in ("type", "input_role", "role", "reference_id", "upload_id"):
            value = item.get(key)
            if isinstance(value, str) and re.fullmatch(r"[@\w.:-]{1,200}", value):
                row[key] = value
        sha = item.get("sha256")
        if isinstance(sha, str) and re.fullmatch(r"[a-f0-9]{64}", sha):
            row["sha256"] = sha
        clean.append(row)
    return clean


def record_reference_observation(rid: str, job: dict, *, account_email: str | None = None) -> dict:
    """검증된 요청/원격 잡에 관측만 추가한다. 제출 자료와 다른 잡의 기록은 보존한다."""
    from .. import active_account
    email = norm_email(account_email or active_account.account_key() or "")
    unchanged = {"changed": False, "status": "unverifiable"}
    job_id = job.get("id") if isinstance(job, dict) else None
    if not email or not isinstance(job_id, str) or not job_id:
        return unchanged
    with get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute("SELECT r.submission_fingerprint, g.job_id FROM gen_request r "
                           "JOIN generation g ON g.id=r.gen_id WHERE r.id=? AND r.account_email=?",
                           (rid, email)).fetchone()
        if not row or row["job_id"] != job_id:
            return unchanged
        try:
            fingerprint = json.loads(row["submission_fingerprint"] or "{}")
        except (ValueError, TypeError):
            return unchanged
        if not isinstance(fingerprint, dict) or "submitted_refs" not in fingerprint:
            return unchanged
        previous = fingerprint.get("delivery_check")
        if isinstance(previous, dict) and previous.get("job_id") != job_id:
            return unchanged
        submitted = fingerprint["submitted_refs"]
        if submitted == [] and fingerprint.get("reference_roles"):
            return unchanged  # 구 에이전트의 기본 []는 무참조 제출의 증거가 아니다.
        check = {"job_id": job_id, **_reference_delivery_check(submitted, job)}
        if previous == check:
            return {"changed": False, "status": check["status"]}
        fingerprint["delivery_check"] = check
        conn.execute("UPDATE gen_request SET submission_fingerprint=? WHERE id=? AND account_email=?",
                     (json.dumps(fingerprint, ensure_ascii=False, sort_keys=True), rid, email))
    return {"changed": True, "status": check["status"]}


def _submission_ref_digests(fingerprint: Optional[dict[str, Any]]) -> list[tuple[str, str, int, Optional[str]]]:
    """에이전트 보고에서 형식이 맞는 실제 제출판 지문만 고른다."""
    raw = fingerprint.get("ref_digests") if isinstance(fingerprint, dict) else None
    if not isinstance(raw, dict):
        return []
    digests: list[tuple[str, str, int, Optional[str]]] = []
    for file_path, value in raw.items():
        sha256 = value.get("sha256") if isinstance(value, dict) else None
        size = value.get("bytes") if isinstance(value, dict) else None
        if (
            isinstance(file_path, str)
            and isinstance(sha256, str)
            and len(sha256) == 64
            and all(ch in "0123456789abcdef" for ch in sha256)
            and isinstance(size, int)
            and not isinstance(size, bool)
            and size > 0
        ):
            reference_id = value.get("reference_id")
            if "reference_id" in value and (not isinstance(reference_id, str) or not reference_id):
                continue
            digests.append((file_path, sha256, size, reference_id))
    return digests


def _attach_submission_ref_digests(
    conn: sqlite3.Connection, gen_id: str, fingerprint: Optional[dict[str, Any]]
) -> None:
    """실제 CLI 제출 직전의 지문을 같은 generation의 정확한 레퍼런스에만 고정한다."""
    from . import asset_registry, asset_sync

    for file_path, sha256, size, reference_id in _submission_ref_digests(fingerprint):
        content_id = asset_sync.register_verified_blob(conn, sha256, size, "application/octet-stream")
        rows = conn.execute(
            "SELECT r.id FROM reference r JOIN gen_reference gr ON gr.reference_id=r.id "
            "WHERE gr.generation_id=? AND " + ("r.id=?" if reference_id is not None else "r.file_path=?"),
            (gen_id, reference_id if reference_id is not None else file_path),
        ).fetchall()
        for row in rows:
            conn.execute(
                "UPDATE reference SET content_sha=COALESCE(content_sha, ?), "
                "content_bytes=COALESCE(content_bytes, ?), "
                "asset_content_id=COALESCE(asset_content_id, ?) WHERE id=? "
                "AND (content_sha IS NULL OR content_sha=?) AND (content_bytes IS NULL OR content_bytes=?) "
                "AND (asset_content_id IS NULL OR asset_content_id=?)",
                (sha256, size, content_id, row["id"], sha256, size, content_id),
            )
            asset_registry.attach_reference_registry(conn, row["id"])


def sweep_expired_generation_claims(
    account_email: Optional[str] = None,
) -> list[dict[str, Any]]:
    """만료 claim을 안전하게 정리한다.

    claimed는 새 에이전트가 아직 CLI 생성 호출을 시작하지 않았다고 서버가 증명할 수 있으므로
    pending으로 되돌린다. submitting 이후 job_id가 없는 요청은 외부 과금 여부를 알 수 없어
    recovery_required로 격리하며 절대 자동 재큐잉하지 않는다. 흔한 빈 폴에서는 읽기만 한다.
    """
    email = norm_email(account_email) if account_email is not None else None
    account_sql = " AND r.account_email=?" if email is not None else ""
    params: tuple[Any, ...] = (email,) if email is not None else ()
    expiry_sql = (
        "((r.lease_expires_at IS NOT NULL AND r.lease_expires_at < datetime('now')) "
        "OR (r.lease_expires_at IS NULL AND r.updated_at < datetime('now','-30 minutes')))"
    )
    phases = ("claimed", *_AMBIGUOUS_ACTIVE_PHASES)
    placeholders = ",".join("?" for _ in phases)
    select_sql = (
        "SELECT r.id, r.gen_id, r.status FROM gen_request r "
        "JOIN generation g ON g.id=r.gen_id "
        f"WHERE r.status IN ({placeholders}) "
        "AND (g.job_id IS NULL OR g.job_id='') AND "
        f"{expiry_sql}{account_sql} ORDER BY r.updated_at, r.id"
    )
    query_params = (*phases, *params)
    transitions: list[dict[str, Any]] = []
    with get_connection() as conn:
        if not conn.execute(select_sql + " LIMIT 1", query_params).fetchone():
            return []
        conn.execute("BEGIN IMMEDIATE")
        rows = conn.execute(select_sql, query_params).fetchall()
        for row in rows:
            if row["status"] == "claimed":
                cur = conn.execute(
                    "UPDATE gen_request SET status='pending', error=NULL, lease_owner=NULL, "
                    "lease_expires_at=NULL, next_check_at=NULL, updated_at=datetime('now') "
                    "WHERE id=? AND status='claimed'",
                    (row["id"],),
                )
                if cur.rowcount:
                    conn.execute(
                        "UPDATE generation SET status='pending', error=NULL "
                        "WHERE id=? AND status IN ('pending','running') "
                        "AND (job_id IS NULL OR job_id='')",
                        (row["gen_id"],),
                    )
                    transitions.append(
                        {
                            "id": row["id"],
                            "gen_id": row["gen_id"],
                            "from_phase": "claimed",
                            "to_phase": "pending",
                            "action": "requeued",
                        }
                    )
                continue
            cur = conn.execute(
                "UPDATE gen_request SET status='recovery_required', error=?, lease_owner=NULL, "
                "lease_expires_at=NULL, next_check_at=NULL, updated_at=datetime('now') "
                f"WHERE id=? AND status IN ({','.join('?' for _ in _AMBIGUOUS_ACTIVE_PHASES)})",
                (RECOVERY_REQUIRED_NOTE, row["id"], *_AMBIGUOUS_ACTIVE_PHASES),
            )
            if cur.rowcount:
                conn.execute(
                    "UPDATE generation SET status='running', error=? "
                    "WHERE id=? AND status IN ('pending','running') "
                    "AND (job_id IS NULL OR job_id='')",
                    (RECOVERY_REQUIRED_NOTE, row["gen_id"]),
                )
                transitions.append(
                    {
                        "id": row["id"],
                        "gen_id": row["gen_id"],
                        "from_phase": row["status"],
                        "to_phase": "recovery_required",
                        "action": "quarantined",
                    }
                )
    return transitions


def begin_request_submission(
    rid: str,
    account_email: str,
    lease_owner: str,
    submission_fingerprint: Optional[dict[str, Any]] = None,
) -> Optional[dict[str, Any]]:
    """claimed 요청을 CLI 호출 직전 submitting으로 전환한다.

    같은 owner의 응답 유실 재시도는 멱등 성공한다. lease가 만료됐거나 다른 에이전트가 다시
    claim한 요청은 거부해 두 프로세스가 같은 유료 생성을 실행하지 못하게 한다.
    """
    email = norm_email(account_email)
    with get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            "SELECT r.gen_id, r.status, r.lease_owner, r.lease_expires_at, r.payload, g.job_id "
            "FROM gen_request r JOIN generation g ON g.id=r.gen_id "
            "WHERE r.id=? AND r.account_email=?",
            (rid, email),
        ).fetchone()
        if (
            not row
            or row["status"] not in ("claimed", "submitting")
            or not lease_owner
            or row["lease_owner"] != lease_owner
            or not row["lease_expires_at"]
            or conn.execute(
                "SELECT ? <= datetime('now')", (row["lease_expires_at"],)
            ).fetchone()[0]
            or row["job_id"] not in (None, "")
        ):
            conn.execute("ROLLBACK")
            return None
        payload = json.loads(row["payload"] or "{}")
        expected = payload.get("params") or {}
        if payload.get("model") in DRAFT_MODELS and (expected.get("draft") is True or expected.get("draft_job_id")):
            actual = (submission_fingerprint or {}).get("params") or {}
            if (
                not isinstance(actual, dict)
                or actual.get("draft") is not expected.get("draft")
                or actual.get("draft_job_id") != expected.get("draft_job_id")
                or actual.get("resolution") != expected.get("resolution")
            ):
                # 구 에이전트가 스키마 필터로 Draft 플래그를 버리면 과금 전에 중단한다.
                conn.execute("ROLLBACK")
                return None
        transitioned = row["status"] == "claimed"
        if isinstance(submission_fingerprint, dict) and "submitted_refs" in submission_fingerprint:
            submission_fingerprint = {**submission_fingerprint,
                                      "submitted_refs": _safe_submitted_refs(submission_fingerprint["submitted_refs"])}
            order = submission_fingerprint.get("arg_order")
            submission_fingerprint["arg_order"] = [value for value in order[:MAX_SUBMITTED_REFS] if isinstance(value, int) and not isinstance(value, bool) and value >= 0] if isinstance(order, list) else []
        if transitioned:
            _attach_submission_ref_digests(conn, str(row["gen_id"]), submission_fingerprint)
            if submission_fingerprint:
                encoded_fingerprint = json.dumps(
                    {**submission_fingerprint, "submission_token": uuid.uuid4().hex},
                    ensure_ascii=False, sort_keys=True,
                )
                # 재큐 뒤 새 제출은 과거 제출의 시각/지문을 물려받으면 안 된다. 실제 create 직전
                # claimed→submitting 전이에서 이번 제출 ledger를 한 번만 새 값으로 확정한다.
                conn.execute(
                    "UPDATE gen_request SET submission_fingerprint=?, "
                    "submission_started_at=datetime('now'), recovery_probe_status=NULL, "
                    "recovery_probe_at=NULL, recovery_probe_matches=0, "
                    "recovery_probe_job_id=NULL WHERE id=?",
                    (encoded_fingerprint, rid),
                )
            conn.execute(
                "UPDATE gen_request SET status='submitting', error=NULL, "
                "submission_started_at=COALESCE(submission_started_at,datetime('now')), "
                "lease_expires_at=datetime('now','+30 minutes'), updated_at=datetime('now') "
                "WHERE id=? AND status='claimed' AND lease_owner=?",
                (rid, lease_owner),
            )
            conn.execute(
                "UPDATE generation SET status='running', error=NULL "
                "WHERE id=? AND status IN ('pending','running')",
                (row["gen_id"],),
            )
        return {"gen_id": row["gen_id"], "transitioned": transitioned}


def release_claimed_request(
    rid: str,
    account_email: str,
    lease_owner: str,
) -> Optional[str]:
    """CLI를 호출하지 않은 staged claim을 같은 owner가 즉시 pending으로 반환한다.

    begin-submission 전이가 서버에 적용됐지만 응답만 모두 유실된 경우에는 상태가 submitting일 수
    있다. 에이전트는 ACK 없이는 CLI를 호출하지 않으므로 같은 owner의 명시 반환은 두 상태 모두
    안전하다.
    """
    email = norm_email(account_email)
    with get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            "SELECT gen_id FROM gen_request r WHERE id=? AND account_email=? "
            "AND status IN ('claimed','submitting') AND lease_owner=? "
            "AND NOT EXISTS (SELECT 1 FROM generation g WHERE g.id=r.gen_id "
            "AND g.job_id IS NOT NULL AND g.job_id<>'')",
            (rid, email, lease_owner),
        ).fetchone()
        if not row:
            conn.execute("ROLLBACK")
            return None
        conn.execute(
            "UPDATE gen_request SET status='pending', error=NULL, lease_owner=NULL, "
            "lease_expires_at=NULL, updated_at=datetime('now') WHERE id=?",
            (rid,),
        )
        conn.execute(
            "UPDATE generation SET status='pending', error=NULL "
            "WHERE id=? AND status IN ('pending','running') AND (job_id IS NULL OR job_id='')",
            (row["gen_id"],),
        )
        return str(row["gen_id"])


def mark_request_recovery_required(
    rid: str,
    account_email: str,
    reason: str | None = None,
) -> Optional[dict[str, Any]]:
    """CLI 호출 뒤 job_id를 확보하지 못한 요청을 즉시 수동 복구 상태로 격리한다."""
    email = norm_email(account_email)
    with get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            "SELECT r.gen_id, r.status FROM gen_request r JOIN generation g ON g.id=r.gen_id "
            "WHERE r.id=? AND r.account_email=? "
            "AND r.status IN ('submitting','running','recovery_required') "
            "AND (g.job_id IS NULL OR g.job_id='')",
            (rid, email),
        ).fetchone()
        if not row:
            conn.execute("ROLLBACK")
            return None
        transitioned = row["status"] != "recovery_required"
        # lease 만료 등이 먼저 격리했다면 뒤늦은 상세는 버린다. 복구 조사 기준인
        # updated_at도 사유 보강 때문에 갱신하지 않는다.
        if transitioned:
            # 표시용 문구일 뿐 실패 판정·재생성 허가에는 쓰지 않는다.
            # 민감정보 정제는 배포 에이전트가 담당하고 서버는 최소 위생만 적용한다.
            detail = "" if not isinstance(reason, str) else "".join(
                ch for ch in reason if unicodedata.category(ch) not in ("Cc", "Cf", "Cs")
            ).strip()[:700]
            display_error = RECOVERY_REQUIRED_NOTE
            if detail:
                display_error += f"\n{SUBMIT_DIAGNOSTIC_PREFIX}{detail}"
            conn.execute(
                "UPDATE gen_request SET status='recovery_required', error=?, lease_owner=NULL, "
                "lease_expires_at=NULL, next_check_at=NULL, recovery_probe_status=NULL, "
                "recovery_probe_at=NULL, recovery_probe_matches=0, recovery_probe_job_id=NULL, "
                "updated_at=datetime('now') "
                "WHERE id=?",
                (display_error, rid),
            )
            conn.execute(
                "UPDATE generation SET status='running', error=? "
                "WHERE id=? AND status IN ('pending','running')",
                (display_error, row["gen_id"]),
            )
        return {"gen_id": str(row["gen_id"]), "transitioned": transitioned}


def get_recovery_request_id_for_generation(
    gen_id: str,
    account_email: str,
) -> Optional[str]:
    """화면의 generation id를 같은 계정의 복구 보류 요청 id로 안전하게 해석한다."""
    with get_connection() as conn:
        row = conn.execute(
            "SELECT id FROM gen_request WHERE gen_id=? AND account_email=? "
            "AND status='recovery_required' ORDER BY created_at DESC, id DESC LIMIT 1",
            (gen_id, norm_email(account_email)),
        ).fetchone()
    return str(row["id"]) if row else None


def list_recovery_probe_requests(
    account_email: str, limit: int = 16, *, kling_45_v2_capable: bool = True
) -> list[dict[str, Any]]:
    """같은 계정 에이전트가 읽기 전용으로 조사할 지문 보유 복구 요청 목록."""
    with get_connection() as conn:
        rows = conn.execute(
            "SELECT r.id, r.gen_id, r.submission_fingerprint, r.submission_started_at, "
            "r.recovery_probe_status, r.recovery_probe_job_id, "
            "r.updated_at recovery_required_at FROM gen_request r "
            "JOIN generation g ON g.id=r.gen_id "
            "WHERE r.account_email=? AND r.status='recovery_required' "
            "AND r.submission_fingerprint IS NOT NULL "
            # multiple 은 영구 보류, unreachable 은 지금 조회 범위로 자동 확인 불가 — 둘 다 다시 묻지 않는다.
            "AND COALESCE(r.recovery_probe_status,'') NOT IN ('multiple','unreachable') "
            "AND (g.job_id IS NULL OR g.job_id='') "
            # 새 Kling 4.5 완성 대조를 모르는 에이전트에는 그 복구를 맡기지 않는다(배포 1218d 리뷰 B-01)
            "AND (? OR coalesce(g.model,'')<>'kling_4_5_preview') "
            "ORDER BY r.updated_at, r.id LIMIT ?",
            (norm_email(account_email), int(kling_45_v2_capable), max(1, min(limit, 100))),
        ).fetchall()
    out: list[dict[str, Any]] = []
    for row in rows:
        try:
            fingerprint = json.loads(row["submission_fingerprint"])
        except (TypeError, ValueError):
            continue
        if not isinstance(fingerprint, dict):
            continue
        out.append(
            {
                "id": str(row["id"]),
                "gen_id": str(row["gen_id"]),
                "submission_token": fingerprint.pop("submission_token", None),
                "fingerprint": fingerprint,
                "submission_started_at": row["submission_started_at"],
                "recovery_required_at": row["recovery_required_at"],
                "recovery_probe_status": row["recovery_probe_status"],
                "recovery_probe_job_id": row["recovery_probe_job_id"],
            }
        )
    return out


def record_recovery_probe_result(
    rid: str,
    account_email: str,
    outcome: str,
    candidate_count: int,
    job_id: str | None = None,
    *,
    submission_token: str | None = None,
    kling_45_v2_capable: bool = True,
) -> Optional[dict[str, Any]]:
    """읽기 전용 조사 결론만 ledger에 기록한다. job 앵커는 기존 CAS API가 따로 맡는다."""
    if outcome not in {"unique", "multiple", "no_match", "unreachable"}:
        return None
    count = max(0, min(int(candidate_count), 100))
    if (outcome == "unique" and (count != 1 or not job_id)) or (
        outcome == "multiple" and count < 2
    ) or (outcome in ("no_match", "unreachable") and count != 0):
        return None
    from . import trash

    with (trash._with_trash() if outcome == "unique" else get_connection()) as conn:
        conn.execute("BEGIN IMMEDIATE")
        current = conn.execute(
            "SELECT r.id, r.gen_id, r.status, r.account_email, r.submission_started_at, r.updated_at, "
            "r.submission_fingerprint, r.recovery_probe_status, COALESCE(r.recovery_probe_matches,0) matches, "
            "r.recovery_probe_job_id, g.creator_uid, g.job_id "
            "FROM gen_request r JOIN generation g ON g.id=r.gen_id WHERE r.id=? AND r.account_email=? "
            "AND (? OR coalesce(g.model,'')<>'kling_4_5_preview')",
            (rid, norm_email(account_email), int(kling_45_v2_capable)),
        ).fetchone()
        if not current:
            conn.execute("ROLLBACK")
            return None
        fingerprint = _probe_fingerprint(current["submission_fingerprint"])
        if submission_token and fingerprint.get("submission_token") not in (None, submission_token):
            conn.execute("ROLLBACK")
            return {"applied": False, "outcome": "stale", "candidate_count": 0, "job_id": None}
        if current["status"] != "recovery_required" or current["job_id"]:
            conn.execute("ROLLBACK")
            return None
        # 한 번 찾은 후보 증거를 뒤의 짧은 최신 목록이 지우게 두면 이중 과금 문이 다시 열린다.
        # multiple은 영구 보류, unique는 최초에 저장한 정확한 job_id만 앵커 재시도한다.
        if current["recovery_probe_status"] in {"unique", "multiple"}:
            return {
                "outcome": str(current["recovery_probe_status"]),
                "candidate_count": int(current["matches"]),
                "job_id": current["recovery_probe_job_id"],
            }
        # unreachable 은 늦게 도착한 no_match(그전에 받아 둔 목록의 관측)로 덮지 않는다 — 덮으면 수신 시각으로
        # fresh 가 되어 재큐 근거가 된다. 후보 증거(unique·multiple)는 받는다(2026-11-26 합의).
        if current["recovery_probe_status"] == "unreachable" and outcome == "no_match":
            return {"outcome": "unreachable", "candidate_count": 0, "job_id": None}
        if outcome == "unique":
            outcome = _probe_candidate_outcome(conn, current, fingerprint, job_id)
            if outcome == "unreachable":
                count = 0
        cursor = conn.execute(
            "UPDATE gen_request SET recovery_probe_status=?, recovery_probe_matches=?, "
            "recovery_probe_at=datetime('now'), recovery_probe_job_id=? "
            "WHERE id=? AND account_email=? AND status='recovery_required' "
            "AND EXISTS (SELECT 1 FROM generation g WHERE g.id=gen_request.gen_id "
            "AND (g.job_id IS NULL OR g.job_id=''))",
            (
                "unique" if outcome == "deferred" else outcome,
                count,
                job_id if outcome in ("unique", "deferred") else None,
                rid,
                norm_email(account_email),
            ),
        )
        if cursor.rowcount <= 0:
            conn.execute("ROLLBACK")
            return None
        conn.execute("COMMIT")
        return {
            "outcome": outcome,
            "candidate_count": count,
            "job_id": job_id if outcome == "unique" else None,
        }


def prepare_recovery_requeue(rid: str, account_email: str) -> dict[str, Any]:
    """최신 자동 조사 결론과 재큐를 한 트랜잭션에서 판정해 후보 발견 레이스를 막는다."""
    email = norm_email(account_email)
    with get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            "SELECT r.gen_id, r.status, r.submission_fingerprint, r.recovery_probe_status, "
            "COALESCE(r.recovery_probe_matches,0) recovery_probe_matches, "
            "CASE WHEN r.recovery_probe_at >= datetime('now','-2 minutes') THEN 1 ELSE 0 END probe_fresh, "
            "g.job_id FROM gen_request r JOIN generation g ON g.id=r.gen_id "
            "WHERE r.id=? AND r.account_email=?",
            (rid, email),
        ).fetchone()
        if not row:
            conn.execute("ROLLBACK")
            return {"status": "invalid"}
        if row["job_id"]:
            conn.execute("ROLLBACK")
            return {"status": "candidate_found", "gen_id": str(row["gen_id"])}
        if row["status"] != "recovery_required":
            conn.execute("ROLLBACK")
            return {"status": "invalid", "gen_id": str(row["gen_id"])}
        # 새 ledger는 후보가 1개 이상이면 절대 재큐하지 않는다. unique 앵커가 잠시 실패해도
        # 다음 조사에서 이어 붙일 수 있게 보류한다.
        if row["recovery_probe_status"] in {"unique", "multiple"} or row["recovery_probe_matches"] > 0:
            conn.execute("ROLLBACK")
            return {
                "status": "candidate_found",
                "gen_id": str(row["gen_id"]),
                "candidate_count": int(row["recovery_probe_matches"]),
            }
        # 지금 조회 범위로 자동 확인할 수 없는 요청은 재큐하지 않는다 — 정리는 카드 삭제(휴지통)로.
        if row["recovery_probe_status"] == "unreachable":
            conn.execute("ROLLBACK")
            return {"status": "probe_unreachable", "gen_id": str(row["gen_id"])}
        # 지문 없는 구버전 요청은 조사할 수 없으므로 종전의 명시 확인 동작을 보존한다.
        if row["submission_fingerprint"] and not (
            row["recovery_probe_status"] == "no_match" and row["probe_fresh"]
        ):
            conn.execute("ROLLBACK")
            return {"status": "probe_required", "gen_id": str(row["gen_id"])}
        conn.execute(
            "UPDATE gen_request SET status='pending', error=NULL, provider_status=NULL, "
            "last_checked_at=NULL, next_check_at=NULL, check_failures=0, lease_owner=NULL, "
            "lease_expires_at=NULL, terminal_at=NULL, recovery_probe_status=NULL, "
            "recovery_probe_at=NULL, recovery_probe_matches=0, submission_fingerprint=NULL, "
            "submission_started_at=NULL, recovery_probe_job_id=NULL, updated_at=datetime('now') "
            "WHERE id=?",
            (rid,),
        )
        conn.execute(
            "UPDATE generation SET status='pending', error=NULL "
            "WHERE id=? AND status IN ('pending','running','failed')",
            (row["gen_id"],),
        )
        return {"status": "requeued", "gen_id": str(row["gen_id"])}


def requeue_recovery_request(
    rid: str,
    account_email: str,
) -> Optional[str]:
    """외부 작업이 없음을 사람이 확인한 recovery_required 요청만 명시적으로 재큐잉한다."""
    email = norm_email(account_email)
    with get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            "SELECT r.gen_id FROM gen_request r JOIN generation g ON g.id=r.gen_id "
            "WHERE r.id=? AND r.account_email=? AND r.status='recovery_required' "
            "AND (g.job_id IS NULL OR g.job_id='')",
            (rid, email),
        ).fetchone()
        if not row:
            conn.execute("ROLLBACK")
            return None
        conn.execute(
            "UPDATE gen_request SET status='pending', error=NULL, provider_status=NULL, "
            "last_checked_at=NULL, next_check_at=NULL, check_failures=0, lease_owner=NULL, "
            "lease_expires_at=NULL, terminal_at=NULL, recovery_probe_status=NULL, "
            "recovery_probe_at=NULL, recovery_probe_matches=0, submission_fingerprint=NULL, "
            "submission_started_at=NULL, recovery_probe_job_id=NULL, updated_at=datetime('now') "
            "WHERE id=?",
            (rid,),
        )
        conn.execute(
            "UPDATE generation SET status='pending', error=NULL "
            "WHERE id=? AND status IN ('pending','running','failed')",
            (row["gen_id"],),
        )
        return str(row["gen_id"])


def gen_recipe(gen_id: str) -> dict[str, Any]:
    """placeholder generation 에서 로컬 CLI 실행에 필요한 레시피를 뽑는다.
    references 의 file_path 는 결과/소스의 원격 URL(공개) — 에이전트가 upload 로 재업로드."""
    with get_connection() as conn:
        g = conn.execute(
            "SELECT model, prompt, params, workspace_scope, workspace_id, workspace_name, creator_uid, project_id "
            "FROM generation WHERE id=?",
            (gen_id,),
        ).fetchone()
        if not g:
            return {}
        refs = [dict(row) for row in conn.execute(
            "SELECT r.id reference_id, r.type type, r.file_path, r.source_url, gr.role role, "
            "COALESCE(r.asset_content_id, CASE WHEN length(r.content_sha)=64 "
            "AND r.content_sha NOT GLOB '*[^0-9a-f]*' AND r.content_bytes>0 "
            "THEN 'sha256:' || r.content_sha END) asset_content_id, r.content_sha, r.content_bytes "
            "FROM gen_reference gr JOIN reference r ON r.id=gr.reference_id "
            "WHERE gr.generation_id=? "
            "ORDER BY COALESCE(gr.position, gr.rowid), gr.rowid",
            (gen_id,),
        ).fetchall()]
        from .asset_locations import project_generation_locations
        project_generation_locations(conn, [{**dict(g), "references": refs}])
    try:
        params = json.loads(g["params"]) if g["params"] else {}
    except (ValueError, TypeError):
        params = {}
    return {
        "model": g["model"],
        "prompt": g["prompt"],
        "params": params,
        "references": [
            {"reference_id": r["reference_id"], "file_path": reference_submit_path(r), "type": r["type"], "role": r["role"],
             **({"asset_content_id": r["asset_content_id"]} if r["asset_content_id"] else {}),
             **({"server_location": r["server_location"], "target_project_id": r["target_project_id"]}
                if r.get("server_location") else {})} for r in refs
        ],
        "workspace": {
            "scope": g["workspace_scope"] or "unknown",
            "id": g["workspace_id"],
            "name": g["workspace_name"],
        },
    }


def reserve_idempotent_gen_request(
    account_email: str,
    creator_uid: Optional[str],
    kind: str,
    idempotency_key: str,
    contract: dict[str, Any],
) -> dict[str, Any]:
    """일반 생성 의도를 placeholder보다 먼저 예약한다.

    유니크 INSERT 충돌은 같은 계정·키의 기존 예약을 읽어 반환한다. 미리 배정한 gen_id를
    모든 동시 요청이 공유하므로, 요청행뿐 아니라 placeholder도 한 건으로 수렴한다.
    """
    email = norm_email(account_email)
    rid = new_id()
    gen_id = new_id()
    preparing_payload = json.dumps(
        {"_idempotency_contract": contract}, ensure_ascii=False, sort_keys=True
    )
    with get_connection() as conn:
        try:
            conn.execute(
                "INSERT INTO gen_request("
                "id, account_email, creator_uid, gen_id, kind, payload, status, "
                "idempotency_key) VALUES(?,?,?,?,?,?,'preparing',?)",
                (
                    rid,
                    email,
                    creator_uid,
                    gen_id,
                    kind,
                    preparing_payload,
                    idempotency_key,
                ),
            )
        except sqlite3.IntegrityError:
            existing = conn.execute(
                "SELECT id, creator_uid, gen_id, kind, payload, status, idempotency_key "
                "FROM gen_request WHERE account_email=? AND idempotency_key=? LIMIT 1",
                (email, idempotency_key),
            ).fetchone()
            if not existing:
                raise
            result = dict(existing)
            result["created"] = False
            return result
    return {
        "id": rid,
        "creator_uid": creator_uid,
        "gen_id": gen_id,
        "kind": kind,
        "payload": preparing_payload,
        "status": "preparing",
        "idempotency_key": idempotency_key,
        "created": True,
    }


def _restore_regeneration_options(conn, gen_id, payload):
    """구버전이 일반 재생성 자식만 저장하고 중단한 경우에도 원본 옵션을 확인한다."""
    if (payload.get("params") or {}).get("draft_job_id"):
        return  # 완성 자체의 제출은 세 칸을 그대로 유지한다.
    source_id = payload.get("source_gen_id")
    sources = conn.execute(
        "SELECT p.model, p.creator_uid, p.params, p.status, c.creator_uid AS child_owner "
        "FROM history h JOIN generation p ON p.id=h.parent_gen_id "
        "JOIN generation c ON c.id=h.child_gen_id "
        "WHERE h.child_gen_id=? AND h.relation='derived' AND h.is_edit=0 "
        "AND (? IS NULL OR h.parent_gen_id=?) "
        "AND json_valid(p.params) AND json_extract(p.params,'$.draft_job_id') IS NOT NULL",
        (gen_id, source_id, source_id),
    ).fetchall()
    sources = [row for row in sources if (rule := DRAFT_MODELS.get(row["model"])) and rule.remote_options]
    if not sources:
        return
    if len(sources) != 1:
        if all(row["status"] == "done" for row in sources):
            return
        raise DraftSourceUnavailable()
    source = sources[0]
    defaults = _original_draft_options(conn, source, json.loads(source["params"]), source["child_owner"])
    params = payload.get("params") or {}
    # None·"" 은 없는 값으로 본다 — 원본 옵션으로 채운다(False·0 은 값이라 그대로, 배포 1218d 리뷰 B-07)
    missing = {key: value for key, value in defaults.items() if params.get(key) in (None, "")}
    if missing:
        payload["params"] = {**params, **missing}
        conn.execute("UPDATE generation SET params=? WHERE id=?",
                     (json.dumps(payload["params"], ensure_ascii=False), gen_id))


def activate_idempotent_gen_request(
    account_email: str,
    idempotency_key: str,
    gen_id: str,
    payload: dict[str, Any],
    contract: dict[str, Any],
) -> dict[str, Any] | None:
    """placeholder 준비가 끝난 일반 요청 예약을 한 번만 pending으로 활성화한다."""
    encoded_payload = dict(payload)
    encoded_payload["_idempotency_contract"] = contract
    with get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        try:
            row = conn.execute(
                "SELECT id, gen_id, status FROM gen_request "
                "WHERE account_email=? AND idempotency_key=? LIMIT 1",
                (norm_email(account_email), idempotency_key),
            ).fetchone()
            if not row or row["gen_id"] != gen_id:
                conn.execute("ROLLBACK")
                return None
            activated = False
            if row["status"] == "preparing":
                if payload.get("source_gen_id"):
                    _restore_regeneration_options(conn, gen_id, encoded_payload)
                encoded = json.dumps(encoded_payload, ensure_ascii=False, sort_keys=True)
                cur = conn.execute(
                    "UPDATE gen_request SET payload=?, status='pending', "
                    "updated_at=datetime('now') WHERE id=? AND status='preparing'",
                    (encoded, row["id"]),
                )
                activated = cur.rowcount > 0
            conn.execute("COMMIT")
            return {
                "id": row["id"],
                "gen_id": row["gen_id"],
                "status": "pending" if activated else row["status"],
                "activated": activated,
            }
        except Exception:
            conn.execute("ROLLBACK")
            raise


def _idempotent_placeholder_is_resumable(
    conn: sqlite3.Connection,
    account_email: str,
    creator_uid: Optional[str],
    idempotency_key: str,
    gen_id: str,
    kind: str,
    source_gen_id: Optional[str] = None,
) -> bool:
    sql = (
        "SELECT 1 FROM gen_request r JOIN generation g ON g.id = r.gen_id "
        "WHERE r.account_email=? AND r.idempotency_key=? AND r.gen_id=? AND r.kind=? "
        "AND r.status='preparing' "
        "AND (? IS NULL OR g.creator_uid=?) "
        "AND g.origin='local' AND g.status='pending' "
        "AND (g.job_id IS NULL OR g.job_id='') "
        "AND NOT EXISTS(SELECT 1 FROM gen_request o WHERE o.gen_id=r.gen_id AND o.id<>r.id) "
    )
    params: list[Any] = [
        norm_email(account_email), idempotency_key, gen_id, kind,
        creator_uid, creator_uid,
    ]
    if kind == "regenerate":
        sql += (
            "AND EXISTS(SELECT 1 FROM history h WHERE h.parent_gen_id=? "
            "AND h.child_gen_id=? AND h.relation='derived') "
        )
        params += [source_gen_id, gen_id]
    return conn.execute(sql + "LIMIT 1", params).fetchone() is not None


def create_gen_request(
    account_email: str,
    creator_uid: Optional[str],
    gen_id: str,
    kind: str,
    payload: dict[str, Any],
    canvas_link: Optional[dict[str, str]] = None,
) -> str:
    """생성요청 1건 등록(placeholder gen 은 호출측에서 이미 만든 상태). 요청 id 반환."""
    rid = new_id()
    with get_connection() as conn:
        link = canvas_link or {}
        conn.execute(
            "INSERT INTO gen_request("
            "id, account_email, creator_uid, gen_id, kind, payload, status, "
            "canvas_attempt_id, canvas_scene_id, canvas_card_id) "
            "VALUES(?,?,?,?,?,?, 'pending',?,?,?)",
            (
                rid,
                norm_email(account_email),
                creator_uid,
                gen_id,
                kind,
                json.dumps(payload, ensure_ascii=False),
                link.get("attempt_id"),
                link.get("scene_id"),
                link.get("card_id"),
            ),
        )
    return rid


def reserve_canvas_gen_request(
    account_email: str,
    creator_uid: Optional[str],
    gen_id: str,
    kind: str,
    canvas_link: dict[str, str],
    contract: dict[str, Any],
) -> dict[str, Any]:
    """캔버스 생성 시도 1건을 placeholder 생성 전에 예약한다.

    gen_request의 (계정, attempt) 유니크 인덱스를 실제 멱등 키로 사용한다. 예약행은
    ``preparing``이라 에이전트가 claim하지 않으며, placeholder와 최종 payload가 모두
    준비된 뒤 :func:`activate_canvas_gen_request`가 ``pending``으로 바꾼다.
    """
    email = norm_email(account_email)
    rid = new_id()
    preparing_payload = json.dumps(
        {"_canvas_contract": contract}, ensure_ascii=False, sort_keys=True
    )
    with get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        try:
            existing = conn.execute(
                "SELECT id, creator_uid, gen_id, kind, payload, status, "
                "canvas_attempt_id attempt_id, canvas_scene_id scene_id, "
                "canvas_card_id card_id FROM gen_request "
                "WHERE account_email=? AND canvas_attempt_id=? LIMIT 1",
                (email, canvas_link["attempt_id"]),
            ).fetchone()
            if existing:
                conn.execute("COMMIT")
                result = dict(existing)
                result["created"] = False
                return result
            conn.execute(
                "INSERT INTO gen_request("
                "id, account_email, creator_uid, gen_id, kind, payload, status, "
                "canvas_attempt_id, canvas_scene_id, canvas_card_id) "
                "VALUES(?,?,?,?,?,?,'preparing',?,?,?)",
                (
                    rid,
                    email,
                    creator_uid,
                    gen_id,
                    kind,
                    preparing_payload,
                    canvas_link["attempt_id"],
                    canvas_link["scene_id"],
                    canvas_link["card_id"],
                ),
            )
            conn.execute("COMMIT")
            return {
                "id": rid,
                "creator_uid": creator_uid,
                "gen_id": gen_id,
                "kind": kind,
                "payload": preparing_payload,
                "status": "preparing",
                "attempt_id": canvas_link["attempt_id"],
                "scene_id": canvas_link["scene_id"],
                "card_id": canvas_link["card_id"],
                "created": True,
            }
        except Exception:
            conn.execute("ROLLBACK")
            raise


def activate_canvas_gen_request(
    account_email: str,
    attempt_id: str,
    gen_id: str,
    payload: dict[str, Any],
    contract: dict[str, Any],
) -> dict[str, Any] | None:
    """준비가 끝난 예약을 claim 가능한 pending 요청으로 한 번만 활성화한다."""
    email = norm_email(account_email)
    final_payload = dict(payload)
    # 활성화 뒤 재시도도 처음 요청과 같은 명령인지 확인할 수 있게 내부 계약을 보존한다.
    # 에이전트 claim 응답은 필요한 키만 골라 내보내므로 이 내부 키는 외부 실행에 전달되지 않는다.
    final_payload["_canvas_contract"] = contract
    with get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        try:
            row = conn.execute(
                "SELECT id, gen_id, status FROM gen_request "
                "WHERE account_email=? AND canvas_attempt_id=? LIMIT 1",
                (email, attempt_id),
            ).fetchone()
            if not row or row["gen_id"] != gen_id:
                conn.execute("ROLLBACK")
                return None
            activated = False
            if row["status"] == "preparing":
                if payload.get("source_gen_id"):
                    _restore_regeneration_options(conn, gen_id, final_payload)
                encoded = json.dumps(final_payload, ensure_ascii=False, sort_keys=True)
                cur = conn.execute(
                    "UPDATE gen_request SET payload=?, status='pending', "
                    "updated_at=datetime('now') WHERE id=? AND status='preparing'",
                    (encoded, row["id"]),
                )
                activated = cur.rowcount > 0
            conn.execute("COMMIT")
            return {
                "id": row["id"],
                "gen_id": row["gen_id"],
                "status": "pending" if activated else row["status"],
                "activated": activated,
            }
        except Exception:
            conn.execute("ROLLBACK")
            raise


def _canvas_placeholder_is_resumable(
    conn: sqlite3.Connection,
    account_email: str,
    creator_uid: Optional[str],
    canvas_link: dict[str, str],
    kind: str,
    source_gen_id: Optional[str] = None,
) -> bool:
    email = norm_email(account_email)
    sql = (
        "SELECT 1 FROM gen_request r JOIN generation g ON g.id = r.gen_id "
        "WHERE r.account_email=? AND r.canvas_attempt_id=? AND r.gen_id=? AND r.kind=? "
        "AND r.status='preparing' "
        "AND (? IS NULL OR g.creator_uid=?) "
        "AND g.origin='local' AND g.status='pending' "
        "AND (g.job_id IS NULL OR g.job_id='') "
        # ★NULL-safe(IS ?) — 같은 이메일의 일반 요청(canvas_attempt_id=NULL)은 = 비교에서
        # NULL 이 돼 '타요청'으로 안 잡혔다(코덱스 P1, 원 코드부터의 구멍 승계). IS 비교로
        # NULL 행도 정확히 타요청으로 집계한다.
        "AND NOT EXISTS(SELECT 1 FROM gen_request o WHERE o.gen_id=r.gen_id "
        "AND NOT (o.account_email=? AND o.canvas_attempt_id IS ?)) "
    )
    params: list[Any] = [
        email, canvas_link["attempt_id"], canvas_link["generation_id"], kind,
        creator_uid, creator_uid,
        email, canvas_link["attempt_id"],
    ]
    if kind == "regenerate":
        sql += (
            "AND EXISTS(SELECT 1 FROM history h WHERE h.parent_gen_id=? "
            "AND h.child_gen_id=? AND h.relation='derived') "
        )
        params += [source_gen_id, canvas_link["generation_id"]]
    return conn.execute(sql + "LIMIT 1", params).fetchone() is not None


def classify_placeholder_collision(
    account_email: str,
    creator_uid: Optional[str],
    kind: str,
    contract: dict[str, Any],
    source_gen_id: Optional[str] = None,
    *,
    idempotency_key: Optional[str] = None,
    canvas_link: Optional[dict[str, str]] = None,
) -> dict[str, Any]:
    """동시 placeholder 충돌을 한 쓰기 잠금 안에서 최종 판정한다.

    ``completed``는 동일 계약의 예약이 이미 활성화됐고 generation이 존재하는 경우,
    ``resumable``은 예약이 preparing이며 기존 R6 placeholder 재개 진리표를 만족하는 경우다.
    나머지는 모두 ``conflict``로 fail-closed 한다. BEGIN 뒤에만 예약과 placeholder를 읽어
    활성화가 두 읽기 사이에 끼어드는 TOCTOU를 막는다.
    """
    if (idempotency_key is None) == (canvas_link is None):
        raise ValueError("일반 idempotency key 또는 canvas link 중 하나만 필요합니다")

    email = norm_email(account_email)
    with get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        try:
            if canvas_link is not None:
                row = conn.execute(
                    "SELECT id, creator_uid, gen_id, kind, payload, status, "
                    "canvas_attempt_id attempt_id, canvas_scene_id scene_id, "
                    "canvas_card_id card_id, idempotency_key FROM gen_request "
                    "WHERE account_email=? AND canvas_attempt_id=? LIMIT 1",
                    (email, canvas_link["attempt_id"]),
                ).fetchone()
            else:
                row = conn.execute(
                    "SELECT id, creator_uid, gen_id, kind, payload, status, "
                    "NULL attempt_id, NULL scene_id, NULL card_id, idempotency_key "
                    "FROM gen_request WHERE account_email=? AND idempotency_key=? LIMIT 1",
                    (email, idempotency_key),
                ).fetchone()

            reason = "reservation_missing"
            state = "conflict"
            gen_id = row["gen_id"] if row else None
            matches = False
            if row:
                try:
                    stored = json.loads(row["payload"] or "{}")
                except (TypeError, ValueError):
                    stored = {}
                if canvas_link is not None:
                    stored_contract = (
                        stored.get("_canvas_contract") if isinstance(stored, dict) else False
                    )
                    matches = (
                        row["gen_id"] == canvas_link["generation_id"]
                        and row["kind"] == kind
                        and row["scene_id"] == canvas_link["scene_id"]
                        and row["card_id"] == canvas_link["card_id"]
                        # RL-06 이전 예약은 계약 필드가 없으며 링크 4종 정확 일치로 재사용한다.
                        and (stored_contract is None or stored_contract == contract)
                    )
                else:
                    matches = (
                        row["kind"] == kind
                        and row["idempotency_key"] == idempotency_key
                        and isinstance(stored, dict)
                        and stored.get("_idempotency_contract") == contract
                    )

            if not row:
                pass
            elif not matches:
                reason = "contract_mismatch"
            elif row["status"] != "preparing":
                generation_exists = conn.execute(
                    "SELECT 1 FROM generation WHERE id=? LIMIT 1", (gen_id,)
                ).fetchone()
                if generation_exists:
                    state = "completed"
                    reason = ""
                else:
                    reason = "placeholder_missing"
            else:
                if canvas_link is not None:
                    resumable = _canvas_placeholder_is_resumable(
                        conn,
                        email,
                        creator_uid,
                        canvas_link,
                        kind,
                        source_gen_id,
                    )
                else:
                    resumable = _idempotent_placeholder_is_resumable(
                        conn,
                        email,
                        creator_uid,
                        idempotency_key,
                        gen_id,
                        kind,
                        source_gen_id,
                    )
                if resumable:
                    state = "resumable"
                    reason = ""
                else:
                    reason = "placeholder_not_resumable"

            conn.execute("COMMIT")
            return {"state": state, "gen_id": gen_id, "reason": reason}
        except BaseException:
            if conn.in_transaction:
                conn.execute("ROLLBACK")
            raise


def delete_canvas_gen_request_reservation(
    account_email: str,
    attempt_id: str,
    gen_id: str,
) -> bool:
    """준비 실패 시 아직 활성화되지 않은 예약행만 안전하게 제거한다."""
    with get_connection() as conn:
        cur = conn.execute(
            "DELETE FROM gen_request WHERE account_email=? AND canvas_attempt_id=? "
            "AND gen_id=? AND status='preparing'",
            (norm_email(account_email), attempt_id, gen_id),
        )
    return cur.rowcount > 0


def get_canvas_generation_link(account_email: str, attempt_id: str) -> Optional[dict[str, Any]]:
    with get_connection() as conn:
        row = conn.execute(
            "SELECT canvas_attempt_id attempt_id, canvas_scene_id scene_id, "
            "canvas_card_id card_id, gen_id generation_id, status request_status, created_at "
            "FROM gen_request WHERE account_email=? AND canvas_attempt_id=? "
            "AND status<>'preparing' "
            "ORDER BY created_at DESC, id DESC LIMIT 1",
            (norm_email(account_email), attempt_id),
        ).fetchone()
    return dict(row) if row else None


def resolve_canvas_generation_links(
    account_email: str, attempt_ids: list[str]
) -> list[dict[str, Any]]:
    ids = list(dict.fromkeys(attempt_ids))[:200]
    if not ids:
        return []
    placeholders = ",".join("?" for _ in ids)
    with get_connection() as conn:
        # 예약만 남고 placeholder가 만들어지지 않은 장기 중단 흔적은 확정 연결이 아니다.
        # 클라이언트의 2분 복구 유예보다 넉넉히 둔 뒤 정리해 영구 찌꺼기를 막는다.
        conn.execute(
            "DELETE FROM gen_request WHERE account_email=? AND status='preparing' "
            "AND created_at < datetime('now','-10 minutes') "
            "AND NOT EXISTS(SELECT 1 FROM generation g WHERE g.id=gen_request.gen_id)",
            (norm_email(account_email),),
        )
        rows = conn.execute(
            "SELECT canvas_attempt_id attempt_id, canvas_scene_id scene_id, "
            "canvas_card_id card_id, gen_id generation_id, status request_status, created_at "
            f"FROM gen_request WHERE account_email=? AND canvas_attempt_id IN ({placeholders}) "
            "AND status<>'preparing' "
            "ORDER BY created_at, id",
            [norm_email(account_email), *ids],
        ).fetchall()
    return [dict(row) for row in rows]


def list_canvas_generation_candidates(
    account_email: str,
    limit: int = 30,
    owner_uid: str = "",
    creator_uid: str = "",
) -> list[str]:
    """수동 복구 후보 = 어느 카드에도 안 담긴 내 생성물(진짜 고아).

    owner_uid 를 주면 카드 소속표(scene_card_generation)에 이미 담긴 것도 뺀다. 씬을 열 때
    소속이 자동으로 합쳐지므로(sceneCardLinks), 그렇게 채워진 것까지 목록에 남으면 이미
    카드에 잘 있는 생성물이 '빠진 것'처럼 보여 사용자가 중복으로 또 붙이게 된다.
    """
    request_sql = (
        "SELECT r.gen_id, g.sort_ts sort_at, g.id sort_id "
        "FROM gen_request r JOIN generation g ON g.id=r.gen_id "
        "WHERE r.account_email=? AND r.kind='create' AND r.canvas_attempt_id IS NULL "
        "AND g.deleted_at IS NULL"
    )
    args: list[Any] = [norm_email(account_email)]
    if owner_uid:
        request_sql += (
            " AND NOT EXISTS (SELECT 1 FROM scene_card_generation s "
            "WHERE s.owner_uid=? AND s.generation_id=r.gen_id AND s.removed_at IS NULL)"
        )
        args.append(owner_uid)
    parts = [request_sql]
    synced_owner = creator_uid or owner_uid
    if owner_uid and synced_owner:
        # history/list에서 들어온 순수 synced 행은 요청표가 없다. creator_uid로 본인 소유를
        # 증명하고, 개인 카드 소속표에 아직 없는 행만 같은 수동 복구 목록에 합친다.
        parts.append(
            "SELECT g.id gen_id, g.sort_ts sort_at, g.id sort_id FROM generation g "
            "WHERE g.origin='synced' AND g.creator_uid=? AND g.deleted_at IS NULL "
            "AND NOT EXISTS (SELECT 1 FROM gen_request r WHERE r.gen_id=g.id) "
            "AND NOT EXISTS (SELECT 1 FROM scene_card_generation s "
            "WHERE s.owner_uid=? AND s.generation_id=g.id AND s.removed_at IS NULL)"
        )
        args.extend((synced_owner, owner_uid))
    # ★정렬은 생성물의 sort_ts(정밀 epoch) — 라이브러리 목록과 같은 기준이다.
    #  옛 코드는 요청표 created_at(초 단위) + 요청 id(uuid)로 정렬해, 같은 초에 만든 것들이
    #  uuid 순으로 뒤섞였다(배치로 여러 장 뽑으면 매번 순서가 달랐다).
    #  UNION(ALL 아님) — 같은 생성물이 두 줄기·재시도 요청으로 여러 번 나와도 한 줄로 접혀
    #  LIMIT 자리를 먹지 않는다.
    sql = "SELECT gen_id FROM (" + " UNION ".join(parts) + ") "
    sql += "ORDER BY sort_at DESC, sort_id DESC LIMIT ?"
    args.append(max(1, min(limit, 100)))
    with get_connection() as conn:
        rows = conn.execute(sql, args).fetchall()
    return list(dict.fromkeys(str(row["gen_id"]) for row in rows if row["gen_id"]))


# 한 번에 읽을 지난 소속 크기. 상한이 아니라 **한 쪽(page)** 이다 — 클라가 '지금 붙어 있나'를
# 거른 뒤 모자라면 커서로 이어 읽는다. 상한으로 끊으면 최신 소속이 전부 붙어 있는 사람에게는
# 오래된 복구 대상이 영영 안 보인다(코덱스 리뷰 P1).
CARD_HISTORY_PAGE = 300


def list_card_generation_history(
    account_email: str,
    owner_uid: str,
    scene_id: str,
    scope: str = "scene",
    limit: int = 0,
    cursor_ts: Optional[float] = None,
    cursor_id: str = "",
    cursor_scene: str = "",
    cursor_card: str = "",
) -> dict[str, Any]:
    """'이 생성물이 어느 카드에 있었나'의 원천 — 가벼운 (생성물, 씬, 카드) 메타데이터 한 쪽.

    **서버는 '지금 붙어 있는지'를 모른다.** 카드 소속표는 더하기 전용이라 카드나 씬을 지워도
    행이 removed_at=NULL 로 남는다(sceneCardLinks 계약). 그래서 여기서 거르지 않고 지난 소속을
    돌려주고, '지금 어디에 붙어 있나'는 로컬 씬 목록을 가진 클라이언트가 판정한다.
    거른 뒤 모자라면 `next` 커서로 다음 쪽을 청한다.

    두 줄기를 합친다 — 어느 한쪽만 보면 빠지는 자리가 있다.
      · 소속표: 수동으로 담은 synced 생성물은 요청행을 만들지 않아 여기에만 있다.
      · 요청표: 캔버스 생성 직후 백필(2초 디바운스) 전에 브라우저가 닫히면 소속표에 못 남는다.
        `kind` 로 좁히지 않는다 — 캔버스 재생성(kind='regenerate')도 카드에서 나온 것이다.
        placeholder 조차 없는 'preparing' 만 뺀다(확정 연결이 아니다 — resolve 질의와 같은 기준).

    ★scope 로 범위를 가른다(성능 — 코덱스 배포 전 점검 P1).
      · "scene"(기본): 이 캔버스만. 두 표 모두 (owner_uid, scene_id)·(account_email,
        canvas_scene_id) 인덱스를 타 **생성물 5만 건에서 3ms**. 창을 열 때 이것만 읽는다.
      · "other": 다른 캔버스. 인덱스가 없어 훑고 정렬해야 해 같은 규모에서 126ms 다. 그래서
        사용자가 '다른 캔버스에서도 찾기'를 눌렀을 때만 읽는다.
    범위를 안 가르고 한 번에 합치면 116ms — 창이 뜨는 데 그만큼 걸린다.

    ★정렬·커서 키는 `(sort_ts, generation id, scene_id, card_id)` **네 개 전부** 다.
    한 생성물이 여러 카드에 있었으면 같은 (sort_ts, id) 로 줄이 여럿 나오므로, 앞 둘만으로
    자르면 쪽 경계에 걸친 나머지 소속이 **영구 누락**된다(코덱스 재리뷰 P1 — 그 줄이 바로
    '이 카드에 있었음' 이었을 수 있다). sort_ts 는 NULL 이 없도록 보강되지만 COALESCE 로 한 번
    더 막는다 — 커서 비교에서 NULL 이 나오면 그 줄이 조용히 사라진다.

    생성물 행이 이 DB 에 없는 소속은 뺀다(JOIN) — 화면에 보여줄 내용이 없다. 다른 설치본에만
    있는 것은 동기화된 뒤에 나온다. 휴지통에 간 것도 뺀다.
    한 생성물이 여러 카드에 있었으면 줄이 여러 개 나온다 — 가까운 것 고르기는 클라 몫이다.
    """
    if not scene_id:
        return {"links": [], "next": None}
    other = scope == "other"
    scene_where = "s.scene_id<>?" if other else "s.scene_id=?"
    request_where = (
        "r.canvas_scene_id IS NOT NULL AND r.canvas_scene_id<>?"
        if other
        else "r.canvas_scene_id=?"
    )
    page = max(1, min(int(limit or CARD_HISTORY_PAGE), CARD_HISTORY_PAGE))
    cursor_sql = ""
    cursor_args: list[Any] = []
    if cursor_ts is not None:
        ts = float(cursor_ts)
        cursor_sql = (
            " WHERE (sort_at < ?"
            " OR (sort_at = ? AND sort_id < ?)"
            " OR (sort_at = ? AND sort_id = ? AND scene_id < ?)"
            " OR (sort_at = ? AND sort_id = ? AND scene_id = ? AND card_id < ?))"
        )
        cursor_args = [
            ts,
            ts, cursor_id,
            ts, cursor_id, cursor_scene,
            ts, cursor_id, cursor_scene, cursor_card,
        ]
    sql = (
        "SELECT generation_id, scene_id, card_id, sort_at, sort_id FROM ("
        "SELECT s.generation_id generation_id, s.scene_id scene_id, s.card_id card_id, "
        "COALESCE(g.sort_ts, 0) sort_at, g.id sort_id "
        "FROM scene_card_generation s JOIN generation g ON g.id=s.generation_id "
        f"WHERE s.owner_uid=? AND {scene_where} AND g.deleted_at IS NULL "
        "UNION "
        "SELECT r.gen_id, r.canvas_scene_id, r.canvas_card_id, COALESCE(g.sort_ts, 0), g.id "
        "FROM gen_request r JOIN generation g ON g.id=r.gen_id "
        f"WHERE r.account_email=? AND {request_where} "
        "AND r.canvas_card_id IS NOT NULL AND r.status<>'preparing' AND g.deleted_at IS NULL"
        ")" + cursor_sql + " ORDER BY sort_at DESC, sort_id DESC, scene_id DESC, card_id DESC LIMIT ?"
    )
    args: list[Any] = [
        owner_uid,
        scene_id,
        norm_email(account_email),
        scene_id,
        *cursor_args,
        page,
    ]
    with get_connection() as conn:
        rows = conn.execute(sql, args).fetchall()
    links = [
        {
            "generation_id": str(row["generation_id"]),
            "scene_id": str(row["scene_id"]),
            "card_id": str(row["card_id"]),
        }
        for row in rows
        if row["generation_id"] and row["scene_id"] and row["card_id"]
    ]
    # 한 쪽을 꽉 채웠으면 더 있을 수 있다. 마지막 줄이 다음 쪽의 기준이다.
    nxt = (
        {
            "ts": float(rows[-1]["sort_at"]),
            "id": str(rows[-1]["sort_id"]),
            "scene": str(rows[-1]["scene_id"]),
            "card": str(rows[-1]["card_id"]),
        }
        if len(rows) == page
        else None
    )
    return {"links": links, "next": nxt}


def claim_canvas_generation_candidate(
    account_email: str,
    generation_id: str,
    scene_id: str,
    card_id: str,
    owner_uid: str = "",
    creator_uid: str = "",
) -> bool:
    attempt_id = "manual_" + uuid.uuid4().hex
    with get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        cursor = conn.execute(
            "UPDATE gen_request SET canvas_attempt_id=?, canvas_scene_id=?, canvas_card_id=?, "
            "updated_at=datetime('now') WHERE id=("
            "SELECT id FROM gen_request WHERE account_email=? AND gen_id=? "
            "AND canvas_attempt_id IS NULL ORDER BY created_at DESC, id DESC LIMIT 1)",
            (attempt_id, scene_id, card_id, norm_email(account_email), generation_id),
        )
        if cursor.rowcount > 0:
            return True

        synced_owner = creator_uid or owner_uid
        if not owner_uid or not synced_owner:
            conn.execute("ROLLBACK")
            return False
        owned = conn.execute(
            "SELECT 1 FROM generation g WHERE g.id=? AND g.origin='synced' "
            "AND g.creator_uid=? AND g.deleted_at IS NULL "
            "AND NOT EXISTS (SELECT 1 FROM gen_request r WHERE r.gen_id=g.id) "
            "AND NOT EXISTS (SELECT 1 FROM scene_card_generation s WHERE s.owner_uid=? "
            "AND s.generation_id=g.id AND s.removed_at IS NULL)",
            (generation_id, synced_owner, owner_uid),
        ).fetchone()
        if not owned:
            conn.execute("ROLLBACK")
            return False
        # gen_request가 없는 행에 가짜 요청을 만들지 않는다. generation 기반 개인 소속표에
        # attempt 앵커를 함께 심어 재조회·다른 브라우저에서도 claim 완료를 알 수 있게 한다.
        cursor = conn.execute(
            "INSERT INTO scene_card_generation"
            "(owner_uid,scene_id,card_id,generation_id,canvas_attempt_id,removed_at) "
            "VALUES(?,?,?,?,?,NULL) ON CONFLICT(owner_uid,scene_id,card_id,generation_id) "
            "DO UPDATE SET canvas_attempt_id=excluded.canvas_attempt_id, removed_at=NULL",
            (owner_uid, scene_id, card_id, generation_id, attempt_id),
        )
        return cursor.rowcount > 0


def _fail_canvas_orphan(conn, gen_id, existing, error):
    conn.execute("UPDATE generation SET status='failed', error=? WHERE id=?", (error, gen_id))
    if existing:
        conn.execute("UPDATE gen_request SET status='failed', error=?, terminal_at=datetime('now'), "
                     "updated_at=datetime('now') WHERE id=?", (error, existing["id"]))
    conn.execute("COMMIT")
    return False


def repair_orphaned_canvas_generation(
    account_email: str,
    creator_uid: Optional[str],
    canvas_link: dict[str, str],
    payload: dict[str, Any],
    finalize_payload: Optional[Callable[[dict[str, Any]], None]] = None,
) -> bool:
    """placeholder 저장 뒤 요청행 저장 전에 프로세스가 끝난 극소 구간을 복구한다.

    generation 소유자·상태·origin을 한 쓰기 트랜잭션 안에서 재확인하고, 요청행이 전혀 없는
    진짜 orphan만 큐에 넣는다. 다른 계정의 id를 안다고 가져갈 수 없다.
    finalize_payload: 예약된 모델 변경까지 적용한 최종 payload 에 저장 직전 한 번 부른다 — 작업자 기능 표식처럼
    최종 모델로 정해야 하는 값(usecase 가 규칙을 가진다, Codex B-3 재검수).
    """
    rid = new_id()
    email = norm_email(account_email)
    with get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        try:
            existing = conn.execute(
                "SELECT id, gen_id, creator_uid, kind, payload, status, canvas_scene_id scene_id, "
                "canvas_card_id card_id FROM gen_request "
                "WHERE account_email=? AND canvas_attempt_id=?",
                (email, canvas_link["attempt_id"]),
            ).fetchone()
            if existing and existing["status"] != "preparing":
                exact_existing = bool(
                    existing["gen_id"] == canvas_link["generation_id"]
                    and existing["scene_id"] == canvas_link["scene_id"]
                    and existing["card_id"] == canvas_link["card_id"]
                )
                if exact_existing:
                    conn.execute("COMMIT")
                    return True
                conn.execute("ROLLBACK")
                return False
            generation = conn.execute(
                "SELECT creator_uid, origin, status, job_id, workspace_scope, workspace_id "
                "FROM generation WHERE id=? AND deleted_at IS NULL",
                (canvas_link["generation_id"],),
            ).fetchone()
            owned_orphan = bool(
                generation
                and creator_uid and creator_uid.strip()
                and generation["creator_uid"] == creator_uid
                and generation["origin"] == "local"
                and generation["status"] == "pending"
                and not generation["job_id"]
                and not conn.execute(
                    "SELECT 1 FROM gen_request WHERE gen_id=? "
                    "AND NOT (account_email=? AND canvas_attempt_id IS ?) LIMIT 1",
                    (
                        canvas_link["generation_id"],
                        email,
                        canvas_link["attempt_id"],
                    ),
                ).fetchone()
            )
            if not owned_orphan:
                conn.execute("ROLLBACK")
                return False
            if existing:
                exact_reservation = bool(
                    existing["gen_id"] == canvas_link["generation_id"]
                    and existing["creator_uid"] == creator_uid
                    and existing["scene_id"] == canvas_link["scene_id"]
                    and existing["card_id"] == canvas_link["card_id"]
                )
                if not exact_reservation:
                    conn.execute("ROLLBACK")
                    return False
            workspace = payload.get("workspace") or {}
            if (workspace.get("scope"), workspace.get("id")) != (
                generation["workspace_scope"] or "unknown", generation["workspace_id"]
            ):
                conn.execute("ROLLBACK")
                return False
            if workspace.get("scope") not in ("team", "personal"):
                # 공간이 불명확한 요청은 구 작업자가 현재 CLI 공간에서 실행할 수 있다.
                return _fail_canvas_orphan(
                    conn, canvas_link["generation_id"], existing,
                    "워크스페이스를 확정할 수 없어 자동 복구를 중단했습니다 — 다시 생성해 주세요",
                )
            if existing:
                try:
                    preparing = json.loads(existing["payload"] or "{}")
                except (TypeError, ValueError):
                    preparing = {}
                contract = preparing.get("_canvas_contract")
                final_payload = dict(payload)
                if contract:
                    final_payload["_canvas_contract"] = contract
                    final_payload["source_gen_id"] = contract.get("source_gen_id")
                else:
                    final_payload.setdefault("source_gen_id", None)
                if existing["kind"] == "regenerate":
                    source_gen_id = final_payload.get("source_gen_id")
                    lineage = conn.execute(
                        "SELECT 1 FROM history WHERE parent_gen_id=? AND child_gen_id=? "
                        "AND relation='derived' LIMIT 1",
                        (source_gen_id, canvas_link["generation_id"]),
                    ).fetchone()
                    if not lineage:
                        conn.execute("ROLLBACK")
                        return False
                    _restore_regeneration_options(conn, canvas_link["generation_id"], final_payload)
                    # import_generation 직후, 옵션 덮어쓰기 전에 종료된 경우도 최초 명령대로
                    # 복구한다. 이 보정과 pending 활성화를 같은 쓰기 트랜잭션에 둔다.
                    regenerate = (contract or {}).get("regenerate") or {}
                    color = regenerate.get("color")
                    prompt = regenerate.get("prompt")
                    model = regenerate.get("model")
                    if color is not None:
                        conn.execute(
                            "UPDATE generation SET color=? WHERE id=?",
                            (color, canvas_link["generation_id"]),
                        )
                    if prompt or model:
                        params = _override_prompt_model(conn, canvas_link["generation_id"], prompt, model)
                        if prompt:
                            final_payload["prompt"] = prompt
                        if model:
                            final_payload["model"] = model
                            final_payload["params"] = params
                    if regenerate.get("auto_tags"):
                        tags._set_auto_tags(
                            conn,
                            canvas_link["generation_id"],
                            regenerate["auto_tags"],
                        )
                if finalize_payload:
                    finalize_payload(final_payload)
                conn.execute(
                    "UPDATE gen_request SET payload=?, status='pending', "
                    "updated_at=datetime('now') WHERE id=? AND status='preparing'",
                    (
                        json.dumps(final_payload, ensure_ascii=False, sort_keys=True),
                        existing["id"],
                    ),
                )
                conn.execute("COMMIT")
                return True
            _restore_regeneration_options(conn, canvas_link["generation_id"], payload)
            if finalize_payload:
                finalize_payload(payload)
            conn.execute(
                "INSERT INTO gen_request("
                "id, account_email, creator_uid, gen_id, kind, payload, status, "
                "canvas_attempt_id, canvas_scene_id, canvas_card_id) "
                "VALUES(?,?,?,?,?,?, 'pending',?,?,?)",
                (
                    rid,
                    email,
                    creator_uid,
                    canvas_link["generation_id"],
                    "create",
                    json.dumps(payload, ensure_ascii=False),
                    canvas_link["attempt_id"],
                    canvas_link["scene_id"],
                    canvas_link["card_id"],
                ),
            )
            conn.execute("COMMIT")
            return True
        except DraftSourceUnavailable as exc:
            # 같은 준비 요청이 다음 복구에서 기본 옵션으로 활성화되지 않게 둘을 함께 종결한다.
            return _fail_canvas_orphan(conn, canvas_link["generation_id"], existing, str(exc))
        except Exception:
            conn.execute("ROLLBACK")
            raise


def has_pending_requests(
    account_email: str,
    *,
    workspace_capable: bool = False,
    asset_content_capable: bool = True,
    media_v2_capable: bool = False,
    audio_models_v1_capable: bool = False,
    video_voice_v1_capable: bool = False,
    kling_45_v2_capable: bool = True,
) -> bool:
    """쓰기 상태를 바꾸지 않고 이 계정에서 실행 가능한 대기 요청 존재만 확인한다."""
    ws_gate = (
        "" if workspace_capable else
        " AND NOT (json_valid(payload) AND "
        "lower(coalesce(json_extract(payload, '$.workspace.scope'), '')) IN ('team','personal'))"
    )
    asset_gate = "" if asset_content_capable else _ASSET_CONTENT_REFERENCE_GATE
    media_gate = "" if media_v2_capable else _MEDIA_V2_GATE
    media_gate += "" if audio_models_v1_capable else _AUDIO_MODELS_V1_GATE
    media_gate += "" if video_voice_v1_capable else _VIDEO_VOICE_V1_GATE
    media_gate += "" if kling_45_v2_capable else _KLING_45_V2_GATE
    with get_connection() as conn:
        row = conn.execute(
            "SELECT 1 FROM gen_request "
            f"WHERE account_email=? AND status='pending'{ws_gate}{asset_gate}{media_gate} "
            "AND EXISTS (SELECT 1 FROM generation g WHERE g.id=gen_request.gen_id) LIMIT 1",
            (norm_email(account_email),),
        ).fetchone()
    return row is not None


_MEDIA_V2_GATE = (
    " AND NOT (json_valid(payload) AND ("
    "coalesce(json_extract(payload, '$.media_protocol'), '')='media-v2' OR "
    "coalesce(json_extract(payload, '$.model'), '') IN ('draw_to_video','text2speech_v2')))"
)

_AUDIO_MODELS_V1_GATE = (
    " AND NOT (json_valid(payload) AND ("
    "coalesce(json_extract(payload, '$.media_protocol'), '')='audio-models-v1' OR "
    "coalesce(json_extract(payload, '$.model'), '') IN ('seed_audio','elevenlabs_v4','elevenlabs_v4_turbo','qwen_audio_tts')))"
)

# 보이스 체인지·번역(2-B) — 이 표시를 알리지 않는 에이전트는 목록·claim 어디서도 받지 못한다.
_VIDEO_VOICE_V1_GATE = (
    " AND NOT (json_valid(payload) AND ("
    "coalesce(json_extract(payload, '$.media_protocol'), '')='video-voice-v1' OR "
    "coalesce(json_extract(payload, '$.model'), '') IN ('voice_change','dubbing')))"
)

# Kling 4.5 Preview(참고 10장·Draft 완성·새 복구 대조, 배포 1218d 리뷰 B-01·F-02) — 이 표시를 알리지 않는 에이전트는 목록·claim 에서 받지 못한다.
#  직접 DB 호출은 현행 호환을 위해 기본 True, HTTP 경계(라우터)는 미광고 시 False 를 명시한다.
_KLING_45_V2_GATE = (
    " AND NOT (json_valid(payload) AND coalesce(json_extract(payload, '$.model'), '')='kling_4_5_preview')"
)


def claim_pending_requests(
    account_email: str,
    limit: int = 16,
    *,
    workspace_capable: bool = False,
    lease_owner: Optional[str] = None,
    submission_stage_capable: bool = False,
    asset_content_capable: bool = True,
    media_v2_capable: bool = False,
    audio_models_v1_capable: bool = False,
    video_voice_v1_capable: bool = False,
    kling_45_v2_capable: bool = True,
    sweep_expired: bool = True,
) -> list[dict[str, Any]]:
    """이 계정의 대기 요청을 원자적으로 claim한다.

    신 에이전트(submission_stage_capable)는 CLI 호출 전임을 증명할 수 있는 claimed 상태로 받고,
    구 에이전트는 호환을 위해 기존 submitting 상태로 받는다. limit는 호출자가 현재 제출 가능한
    수만큼 전달한다.
    반환: [{id, gen_id, kind, model, prompt, params, references}].

    workspace_capable: 에이전트가 제출 전 워크스페이스 전환·검증을 할 수 있는지(?capability=workspace).
    False(구 에이전트)면 워크스페이스가 지정된(team/personal) 요청은 건너뛴다 — 구 에이전트는
    지정을 무시하고 현재 CLI 워크스페이스에서 실행해 다른 팀 크레딧으로 과금될 수 있다.
    건너뛴 요청은 pending 으로 남아 에이전트 업데이트 후 처리된다(SERVER.md 롤아웃 예외 참고).

    lease_owner: 요청을 선점한 에이전트 인스턴스. 제출 도중 에이전트가 끊긴 요청을 구분한다.
    sweep_expired: 직접 호출자의 안전망. usecase는 전이 알림을 위해 먼저 별도 sweep하고 False로 호출한다.
    asset_content_capable: 직접 DB 호출은 현행 호환을 위해 True. HTTP 경계는 미광고 시 False를 명시한다.
    """
    email = norm_email(account_email)
    out: list[dict[str, Any]] = []
    if sweep_expired:
        sweep_expired_generation_claims(email)
    # 비-capable(구) 에이전트는 워크스페이스 지정(team/personal) 요청을 SQL 에서 제외하고
    # 고른다 — Python 측 상한 스캔이면 지정 요청이 상한 이상 쌓였을 때 뒤의 일반 요청이
    # 영구히 굶는다. 손상된 payload(json_valid 실패)는 기존 파싱 실패와 동일하게 일반
    # 요청(unknown) 취급. capable 에이전트는 전부 claim 가능.
    ws_gate = (
        "" if workspace_capable else
        " AND NOT (json_valid(payload) AND "
        "lower(coalesce(json_extract(payload, '$.workspace.scope'), '')) IN ('team','personal'))"
    )
    asset_gate = "" if asset_content_capable else _ASSET_CONTENT_REFERENCE_GATE
    media_gate = "" if media_v2_capable else _MEDIA_V2_GATE
    media_gate += "" if audio_models_v1_capable else _AUDIO_MODELS_V1_GATE
    media_gate += "" if video_voice_v1_capable else _VIDEO_VOICE_V1_GATE
    media_gate += "" if kling_45_v2_capable else _KLING_45_V2_GATE
    with get_connection() as conn:
        # 빈 폴은 가장 흔한 경로다. 먼저 읽기로 claim 가능한 pending 존재만 확인해, 0건이면
        # BEGIN IMMEDIATE(전역 쓰기락)를 잡지 않고 끝낸다. 이 읽기와 실제 claim 사이의 레이스는
        # 무해하다 — 새 요청을 못 본 경우에도 다음 폴에서 claim한다.
        has_pending = conn.execute(
            "SELECT 1 FROM gen_request "
            f"WHERE account_email=? AND status='pending'{ws_gate}{asset_gate}{media_gate} "
            "AND EXISTS (SELECT 1 FROM generation g WHERE g.id=gen_request.gen_id) LIMIT 1",
            (email,),
        ).fetchone()
        if not has_pending:
            return []
        # ★원자 claim: 커넥션이 autocommit(isolation_level=None)이라 SELECT→UPDATE 사이에 트랜잭션
        # 경계가 없으면, 같은 계정의 에이전트/폴 둘이 동시에 같은 pending 행을 SELECT→둘 다 running 으로
        # 표시→로컬 CLI 가 두 번 실행돼 크레딧이 이중 소모된다. BEGIN IMMEDIATE 로 즉시 쓰기락을 잡아
        # SELECT+UPDATE 를 한 트랜잭션으로 직렬화한다(둘째 폴은 busy_timeout 대기 후 running 을 보고 건너뜀).
        conn.execute("BEGIN IMMEDIATE")
        rows = conn.execute(
            "SELECT id, gen_id, kind, payload FROM gen_request "
            f"WHERE account_email=? AND status='pending'{ws_gate}{asset_gate}{media_gate} "
            "AND EXISTS (SELECT 1 FROM generation g WHERE g.id=gen_request.gen_id) "
            "ORDER BY created_at, rowid LIMIT ?",
            (email, limit),
        ).fetchall()
        claim_phase = "claimed" if submission_stage_capable and lease_owner else "submitting"
        for r in rows:
            conn.execute(
                "UPDATE gen_request SET status=?, error=NULL, lease_owner=?, "
                "lease_expires_at=datetime('now','+30 minutes'), updated_at=datetime('now') WHERE id=?",
                (claim_phase, lease_owner, r["id"]),
            )
    # payload 파싱은 트랜잭션(쓰기락) 밖에서 — 락 보유 시간을 SELECT+UPDATE 만으로 최소화.
    for r in rows:
        try:
            p = json.loads(r["payload"]) if r["payload"] else {}
        except (ValueError, TypeError):
            p = {}
        out.append(
            {
                "id": r["id"],
                "gen_id": r["gen_id"],
                "kind": r["kind"],
                "model": p.get("model"),
                "prompt": p.get("prompt"),
                "params": p.get("params") or {},
                "references": p.get("references") or [],
                "workspace": normalize_workspace_context(p.get("workspace")),
                "claim_phase": claim_phase,
                "asset_content_protocol": p.get("asset_content_protocol"),
                "media_protocol": p.get("media_protocol"),
                "project_id": p.get("project_id"),
            }
        )
    return out


def get_gen_request(rid: str) -> Optional[dict[str, Any]]:
    with get_connection() as conn:
        r = conn.execute("SELECT * FROM gen_request WHERE id=?", (rid,)).fetchone()
    return dict(r) if r else None


def record_request_check(
    rid: str,
    provider_status: Optional[str],
    *,
    phase: str,
    error: Optional[str] = None,
    check_failed: bool = False,
    next_seconds: int = 30,
) -> str:
    """권위 조회 결과와 다음 확인 시각을 기록한다. terminal 요청은 절대 되돌리지 않는다.

    반환(같은 트랜잭션의 판정 — 속도 점검 2-A): ``changed`` 단계·공급자 상태·사유 중 하나가 바뀜 ·
    ``same`` 셋이 그대로(확인 시각만 갱신) · ``not_applied`` 행 없음 또는 종결 요청이라 쓰지 않음."""
    if phase not in {"tracking", "verifying", "blocked"}:
        phase = "verifying"
    with get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            "SELECT status, provider_status, error FROM gen_request WHERE id=?", (rid,)
        ).fetchone()
        if row is None or row["status"] in ("done", "failed", "canceled"):
            return "not_applied"
        conn.execute(
            "UPDATE gen_request SET status=?, provider_status=?, error=?, "
            "last_checked_at=datetime('now'), "
            "next_check_at=datetime('now', ?), "
            "check_failures=CASE WHEN ? THEN check_failures+1 ELSE 0 END, "
            "lease_expires_at=datetime('now','+5 minutes'), updated_at=datetime('now') "
            "WHERE id=?",
            (phase, provider_status, error, f"+{max(1, next_seconds)} seconds", int(check_failed), rid),
        )
        same = (row["status"], row["provider_status"], row["error"]) == (phase, provider_status, error)
    return "same" if same else "changed"
