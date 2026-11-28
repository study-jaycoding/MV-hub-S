"""Per-run usage refresh: durable rounds, single flight, no DB lock during HTTP."""
from __future__ import annotations

import copy
import hashlib
import threading
import time
from datetime import datetime, timezone

from .. import active_account, db
from ..repo import comfy_run_records as records
from ..services import comfy_usage as protocol

ROUNDS = (2, 10, 30, 120, 600)
now = time.time
_guard = threading.Lock()
_inflight: set[tuple] = set()


def _identity_reason(origin, current, database_id):
    if not origin:
        return "origin_missing"
    if origin.get("database_id") != database_id:
        return "database_changed"
    if (origin.get("account_key"), origin.get("account_uid")) != tuple(current["pin"]):
        return "account_mismatch"
    if origin.get("hub_id") != current["hub_id"] or origin.get("device_id") != current["device_id"]:
        return "other_device"
    key = current.get("key")
    flags = origin.get("api_nodes")
    keyless_local = (protocol.USAGE_LOOKUP_LIVE and not key and not origin.get("credential_fp")
                     and (origin.get("comfy_run") or {}).get("target") == "local"
                     and bool(flags) and all(item.get("api_node") is False for item in flags.values()))
    if (not key or not origin.get("credential_fp")) and not keyless_local:
        return "no_credential"
    if origin.get("key_source") != current["key_source"]:
        return "key_source_changed"
    if keyless_local:
        return None
    fp = hashlib.sha256(("mvhub-comfy-credential-v1\0" + key).encode()).hexdigest()
    if origin["credential_fp"] != fp:
        return "credential_changed"
    return None


def _reply(summary, state=None):
    next_at = (state or {}).get("next_at")
    return {"comfy_run": summary, "next_refresh_in": max(0, next_at - now()) if next_at is not None else None}


def _reason(summary, reason):
    result = copy.deepcopy(summary)
    if result:
        result["credit"]["reason"] = reason
    return _reply(result)


def _timestamp(value):
    if isinstance(value, (float, int)):
        return value
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    return (parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)).timestamp()


def _start(origin, first, job_timeout):
    if origin.get("submitted_at") is not None:
        return _timestamp(origin["submitted_at"]) - 600
    start = origin["comfy_run"].get("timing", {}).get("start")
    if start is not None:
        return _timestamp(start) - 600
    return _timestamp(first) - job_timeout - 600


def refresh(summary: dict | None, current_context, *, job_timeout: float, initial=False) -> dict:
    try:
        with db.pinned_share_operation():
            return _refresh(summary, current_context, job_timeout=job_timeout, initial=initial)
    except db.DatabaseEpochChanged:
        return _reason(summary, "database_changed")


def _refresh(summary: dict | None, current_context, *, job_timeout: float, initial=False) -> dict:
    if not summary or not isinstance(summary.get("run_id"), str):
        return _reason(summary, "origin_missing")
    current = current_context()
    with _guard:
        # Read the rounds while claiming the flight, so a finished leader cannot leave a stale follower.
        origin, database_id, first = records.usage_snapshot(summary["run_id"])
        reason = _identity_reason(origin, current, database_id)
        if origin and (origin.get("run_id") != summary["run_id"] or
                       (origin.get("comfy_run") or {}).get("run_id") != summary["run_id"]):
            reason = "origin_missing"
        if reason:
            return _reason(summary, reason if protocol.USAGE_LOOKUP_LIVE else "usage_lookup_disabled")
        summary = origin["comfy_run"]
        flight = (database_id, summary["run_id"], tuple(current["pin"]), origin["key_source"], origin["credential_fp"])
        if flight in _inflight:
            response = _reply(summary, origin.get("usage"))
            response["next_refresh_in"] = 2
            return response
        _inflight.add(flight)
    try:
        state = copy.deepcopy(origin.get("usage") or {})
        attempts = state.get("attempts", 0)
        if not protocol.USAGE_LOOKUP_LIVE:
            if summary["credit"].get("reason") == "usage_lookup_disabled":
                return _reply(summary)
            credit = {**summary["credit"], "reason": "usage_lookup_disabled", "revision": summary["credit"].get("revision", 0) + 1}
            return _reply(records.apply_usage(origin, credit, None) or summary)
        if attempts and (initial or state.get("next_at") is None or now() < state["next_at"]):
            return _reply(summary, state)
        round_index = max((index for index, seconds in enumerate(ROUNDS) if now() >= state.get("t0", now()) + seconds), default=-1) if attempts else -1
        epoch = db.pool_epoch()
        flags = origin.get("api_nodes")
        local_zero = summary["target"] == "local" and bool(flags) and all(item.get("api_node") is False for item in flags.values())
        reason, result = None, None
        try:
            if local_zero:
                result = {"amount": 0, "by_model": []}
            else:
                result = protocol.lookup(current["key"], summary["prompt_id"], _start(origin, first, job_timeout), origin)
        except protocol.UsageError as error:
            reason = str(error)
        except (ValueError, TypeError, OverflowError):
            reason = "malformed"
        finished = now()
        if not attempts:
            state = {"attempts": 1, "t0": finished, "next_at": finished + ROUNDS[0]}
        else:
            state.update(attempts=round_index + 2,
                         next_at=state["t0"] + ROUNDS[round_index + 1] if round_index + 1 < len(ROUNDS) else None)
        if reason in ("auth_rejected", "malformed", "too_many_pages", "redirect_blocked") or local_zero:
            state["next_at"] = None
        latest = current_context()
        fresh_origin, fresh_database, _ = records.usage_snapshot(summary["run_id"])
        if epoch != db.pool_epoch() or not records.same_usage_revision(origin, fresh_origin) or _identity_reason(fresh_origin, latest, fresh_database):
            return _reason((fresh_origin or {}).get("comfy_run", summary), "database_changed" if epoch != db.pool_epoch() else _identity_reason(fresh_origin, latest, fresh_database) or "usage_lookup_not_available")
        credit = {**summary["credit"], "reason": reason or ("local_no_api_nodes" if local_zero else "partial" if result["amount"] is not None else "no_events"),
                  "checked_at": finished, "revision": summary["credit"].get("revision", 0) + 1}
        # Empty or failed lookup cannot erase an amount already observed.
        if result is not None and result["amount"] is not None:
            credit.update(amount=result["amount"], by_model=result["by_model"], state="zero" if local_zero else "partial")
        applied = records.apply_usage(origin, credit, state)
        return _reply(applied or summary, state if applied else origin.get("usage"))
    finally:
        with _guard:
            _inflight.discard(flight)


def _initial_worker(run_id, pin, current_context, job_timeout):
    try:
        with active_account.pinned_account_scope(pin):
            origin = records.get_comfy_run_origin(run_id)
            if origin:
                refresh(origin["comfy_run"], current_context, job_timeout=job_timeout, initial=True)
    except Exception:
        # Usage is best effort and must never enter generation failure/cancel paths.
        pass


def schedule_initial(run_id, pin, current_context, job_timeout):
    threading.Thread(target=_initial_worker, args=(run_id, pin, current_context, job_timeout), daemon=True).start()
