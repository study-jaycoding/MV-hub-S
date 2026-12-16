"""PM 텔레메트리 outbox를 원격 서버 또는 격리 로컬 통계 DB로 반영한다.

운영 로컬 허브는 인증된 공유 서버로 push한다. ``CONTENT_HUB_NO_PROXY=1``인 test_dev와
서버 유사 테스트는 운영 서버에 절대 접속하지 않고 같은 테스트 데이터 폴더의
``manage_hub.db``에만 반영한다.
"""

from __future__ import annotations

import json
import os
import threading
from collections import defaultdict
from typing import Any, Callable

from .. import active_account, repo
from ..config import MANAGE_ENABLED
from ..emailnorm import norm_email
from ..manage_db import init_manage_db, upsert_facts
from ..repo import manage as repo_manage
from ..repo.manage_telemetry import register_duration_backfill
from ..repo import result_fingerprint as repo_fp

_BATCH_SIZE = 500
_MAX_BATCHES = 20
_LOCAL_DRAIN_LOCK = threading.Lock()
_NO_PROXY_TRUE = {"1", "true", "yes", "on"}


def isolated_local_telemetry_enabled() -> bool:
    """운영 서버 전송이 금지된 격리 데이터 폴더인지 동적으로 판정한다."""
    return MANAGE_ENABLED and os.environ.get("CONTENT_HUB_NO_PROXY", "").lower() in _NO_PROXY_TRUE


def _prepare_batch(*, filter_uid: str | None, include_all_creators: bool) -> dict[str, Any]:
    dirty = repo_manage.list_dirty_telemetry(_BATCH_SIZE)
    if not dirty:
        return {"dirty": [], "facts": [], "sent": [], "non_sent": []}

    tomb_rows = [row for row in dirty if row.get("is_tombstone")]
    normal_rows = [row for row in dirty if not row.get("is_tombstone")]
    normal_ids = [row["local_gen_id"] for row in normal_rows]
    facts = repo_manage.build_telemetry_facts(
        gen_ids=normal_ids,
        my_uid=None if include_all_creators else filter_uid,
    ) if normal_ids else []
    built_ids = {fact["local_gen_id"] for fact in facts}

    tomb_facts: list[dict[str, Any]] = []
    sendable_tomb_rows: list[dict[str, Any]] = []
    foreign_tomb_rows: list[dict[str, Any]] = []
    for row in tomb_rows:
        snapshot: dict[str, Any] = {}
        if row.get("tomb_snapshot"):
            try:
                snapshot = json.loads(row["tomb_snapshot"]) or {}
            except (TypeError, ValueError):
                snapshot = {}
        creator_uid = str(
            row.get("tomb_creator_uid") or snapshot.get("creator_uid") or ""
        ).strip()
        # 로컬 DB에는 과거 다른 작업자의 삭제 흔적도 남을 수 있다. 현재 로그인 작업자의
        # 원격 전송에서는 그 항목을 성공 처리해 재시도만 끝내고, 서버 데이터는 건드리지 않는다.
        # 작성자 정보가 없는 옛 항목은 기존 계약대로 현재 작업자 항목으로 전송한다.
        if not include_all_creators and filter_uid and creator_uid and creator_uid != filter_uid:
            foreign_tomb_rows.append(row)
            continue
        sendable_tomb_rows.append(row)
        tomb_facts.append(
            {
                **snapshot,
                "local_gen_id": row["local_gen_id"],
                "job_id": snapshot.get("job_id") or row.get("tomb_job_id"),
                "creator_uid": creator_uid or filter_uid,
                "is_deleted": True,
            }
        )

    sent = [row for row in normal_rows if row["local_gen_id"] in built_ids] + sendable_tomb_rows
    non_sent = (
        [row for row in normal_rows if row["local_gen_id"] not in built_ids]
        + foreign_tomb_rows
    )
    return {
        "dirty": dirty,
        "facts": facts + tomb_facts,
        "sent": sent,
        "non_sent": non_sent,
    }


def _settle(batch: dict[str, Any], skipped_ids: set[str], error: str) -> tuple[int, int]:
    sent = batch["sent"]
    pushed = [row for row in sent if row["local_gen_id"] not in skipped_ids]
    # 실패도 행 그대로 넘긴다(dirty_rev CAS) — 전송 중 재dirty 된 항목엔 백오프를 걸지 않는다.
    failed = [row for row in sent if row["local_gen_id"] in skipped_ids]
    if pushed:
        repo_manage.mark_telemetry_pushed(pushed)
    if failed:
        repo_manage.mark_telemetry_failed(failed, error)
    return len(pushed), len(failed)


def _fingerprint_rows(facts: list[dict[str, Any]]) -> list[tuple[str, str, int, str]]:
    """보낼 팩트 중 결과 파일 지문 쌍을 실은 것 — (local_gen_id, asset_id, 크기, 지문).
    전송 payload 와 **같은 조회 결과**에서 잡는다(docs/RESULT_FINGERPRINT.md)."""
    return [
        (fact["local_gen_id"], fact["_fp_asset_id"], fact["result_bytes"], fact["result_head_sha"])
        for fact in facts
        if fact.get("_fp_asset_id") and fact.get("result_bytes") and fact.get("result_head_sha")
    ]


def _settle_fingerprints(
    fp_rows: list[tuple[str, str, int, str]],
    skipped_ids: set[str],
    response: dict[str, Any],
    target_origin: str | None,
    current_origin: Callable[[], str] | None,
) -> None:
    """push 응답으로 '이 서버가 지문을 받았다'를 정산한다.

    표식(result_fingerprint=1)이 있는 응답에서 전송 성공한 항목만 확인 서버를 적고, 표식이 없으면
    (옛 서버 — 지문 칸을 버렸을 수 있다) 확인을 지운다. 보내는 사이 서버 주소가 바뀌었으면 아무것도 안 한다.
    """
    if not fp_rows or not target_origin or current_origin is None:
        return
    if current_origin() != target_origin:
        return
    confirmed = target_origin if response.get("result_fingerprint") == 1 else None
    repo_fp.mark_fp_delivery(
        [(asset_id, size, head) for gen_id, asset_id, size, head in fp_rows if gen_id not in skipped_ids],
        confirmed,
    )


def _drain_remote_telemetry(
    push: Callable[[list[dict[str, Any]]], Any],
    *,
    account_key: str | None,
    my_uid: str | None,
    target_origin: str | None = None,
    current_origin: Callable[[], str] | None = None,
) -> dict[str, Any]:
    """명시된 계정 범위 안에서 prepare·push·settle을 모두 끝낸다."""
    token = active_account.set_override(account_key or "")
    try:
        total = failed = 0
        backfill_checked = False
        for index in range(_MAX_BATCHES):
            if index and current_origin and current_origin() != target_origin:
                break
            batch = _prepare_batch(filter_uid=my_uid, include_all_creators=False)
            # 현재 계정 소유가 아니거나 로컬 원본이 없어 큐에서만 치우는 행이다. 서버 반영 성공으로
            # 기록하면 마지막 성공 시각이 거짓으로 갱신되므로 관측값에서는 제외한다.
            repo_manage.mark_telemetry_pushed(batch["non_sent"], record_success=False)
            facts = batch["facts"]
            if not facts:
                if len(batch["dirty"]) < _BATCH_SIZE:
                    break
                continue
            fp_rows = _fingerprint_rows(facts)
            # '_' 로 시작하는 키는 로컬 정산용(확인용 asset id 등) — 서버로 보내지 않는다.
            payload = [{k: v for k, v in fact.items() if not k.startswith("_")} for fact in facts]
            try:
                response = push(payload)
                response = response if isinstance(response, dict) else {}
                if "skipped" in response:
                    skipped_ids = set(response.get("skipped") or [])
                else:
                    upserted = int(response.get("upserted") or 0)
                    skipped_ids = (
                        set() if upserted >= len(facts)
                        else {row["local_gen_id"] for row in batch["sent"]}
                    )
                pushed, failed = _settle(
                    batch,
                    skipped_ids,
                    "server skipped (unlinked/foreign)"
                    if "skipped" in response
                    else f"server upserted {response.get('upserted', 0)}/{len(facts)}",
                )
                _settle_fingerprints(fp_rows, skipped_ids, response, target_origin, current_origin)
            except Exception as exc:  # noqa: BLE001 - 오프라인 큐로 남겨 다음 동기화 때 재시도
                repo_manage.mark_telemetry_failed(batch["sent"], str(exc))
                return {
                    "target": "remote", "upserted": total,
                    "failed": len(batch["sent"]), "error": str(exc),
                }

            total += pushed
            if current_origin and current_origin() != target_origin:
                break
            just_registered = False
            if (not backfill_checked and response.get("fact_duration") == 1 and pushed and my_uid
                    and target_origin and current_origin):
                just_registered = register_duration_backfill(target_origin, my_uid, current_origin)
                backfill_checked = True
            if failed or (not just_registered and len(batch["dirty"]) < _BATCH_SIZE):
                break
        return {"target": "remote", "upserted": total, "failed": failed}
    finally:
        active_account.reset_override(token)


def drain_remote_telemetry(
    push: Callable[[list[dict[str, Any]]], Any],
    *,
    my_uid: str | None,
    target_origin: str | None = None,
    current_origin: Callable[[], str] | None = None,
) -> dict[str, Any]:
    """기존 운영 계약대로 현재 로컬 사용자의 팩트를 공유 서버로 전송한다."""
    with active_account.transition_lock:
        # account_key()는 호출자가 이미 건 ContextVar override를 우선하므로 바깥에서
        # 고정한 계정 범위를 다시 머신 포인터로 덮어쓰지 않는다.
        account_key = active_account.account_key()
        captured_uid = my_uid
    return _drain_remote_telemetry(
        push,
        account_key=account_key,
        my_uid=captured_uid,
        target_origin=target_origin,
        current_origin=current_origin,
    )


def _drain_isolated_telemetry(
    *,
    account_key: str | None,
    my_uid: str | None,
) -> dict[str, Any]:
    """캡처한 격리 계정 범위에서 로컬 관리 DB 반영을 끝낸다.

    스냅샷에는 여러 작성자가 함께 있을 수 있으므로 account 테이블의 검증된 uid↔email 연결로
    팩트를 나눠 저장한다. 연결이 없거나 중복된 작성자는 임의 귀속하지 않고 대기열에 남긴다.
    """
    token = active_account.set_override(account_key or "")
    try:
        if not isolated_local_telemetry_enabled():
            return {"target": "disabled", "upserted": 0, "failed": 0}

        with _LOCAL_DRAIN_LOCK:
            epoch = active_account.account_epoch()
            register_duration_backfill("isolated", None)
            total = failed = 0
            initialized = False
            for _ in range(_MAX_BATCHES):
                if active_account.account_epoch() != epoch:
                    break
                batch = _prepare_batch(filter_uid=None, include_all_creators=True)
                repo_manage.mark_telemetry_pushed(batch["non_sent"], record_success=False)
                if batch["facts"]:
                    if not initialized:
                        init_manage_db()
                        initialized = True
                    pushed, failed = _store_isolated_batch(batch, my_uid)
                    total += pushed
                if failed or len(batch["dirty"]) < _BATCH_SIZE:
                    break
            return {"target": "local", "upserted": total, "failed": failed}
    finally:
        active_account.reset_override(token)


def _store_isolated_batch(batch: dict[str, Any], my_uid: str | None) -> tuple[int, int]:
    facts = batch["facts"]
    uids = sorted({str(fact.get("creator_uid") or "").strip() for fact in facts} - {""})
    email_by_uid = repo_manage.account_emails_by_creator_uids(uids)
    provider = repo.get_provider()
    provider_uid = (
        repo.get_my_uid() or my_uid or provider.get("uid") or ""
    ).strip()
    provider_email = norm_email(provider.get("email"))
    if provider_uid and provider_email and provider_uid not in email_by_uid:
        email_by_uid[provider_uid] = provider_email

    groups: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
    unresolved: set[str] = set()
    for fact in facts:
        uid = str(fact.get("creator_uid") or "").strip()
        email = email_by_uid.get(uid)
        local_id = str(fact.get("local_gen_id") or "")
        if not uid or not email:
            if local_id:
                unresolved.add(local_id)
            continue
        groups[(email, uid)].append(fact)

    success_ids: set[str] = set()
    failed_ids = set(unresolved)
    errors: list[str] = []
    for (email, uid), items in groups.items():
        try:
            _count, skipped = upsert_facts(email, uid, items)
            skipped_set = set(skipped)
            failed_ids.update(skipped_set)
            success_ids.update(
                str(item["local_gen_id"])
                for item in items
                if item.get("local_gen_id") and item["local_gen_id"] not in skipped_set
            )
        except Exception as exc:  # noqa: BLE001 - 성공 그룹은 보존하고 실패 그룹만 재시도
            errors.append(str(exc))
            failed_ids.update(
                str(item["local_gen_id"])
                for item in items
                if item.get("local_gen_id")
            )

    sent_by_id = {row["local_gen_id"]: row for row in batch["sent"]}
    pushed_rows = [sent_by_id[gid] for gid in success_ids if gid in sent_by_id]
    if pushed_rows:
        repo_manage.mark_telemetry_pushed(pushed_rows)
    if failed_ids:
        error = "; ".join(errors) or "local telemetry identity unavailable"
        failed_rows = [sent_by_id.get(gid) or gid for gid in sorted(failed_ids)]
        repo_manage.mark_telemetry_failed(failed_rows, error)
    return len(pushed_rows), len(failed_ids)


def drain_isolated_telemetry() -> dict[str, Any]:
    """격리 test_dev의 텔레메트리를 최초 계정 범위에 고정해 로컬 반영한다."""
    with active_account.transition_lock:
        account_key = active_account.account_key()
        token = active_account.set_override(account_key or "")
        try:
            captured_uid = repo.get_my_uid()
        finally:
            active_account.reset_override(token)
    return _drain_isolated_telemetry(
        account_key=account_key,
        my_uid=captured_uid,
    )
