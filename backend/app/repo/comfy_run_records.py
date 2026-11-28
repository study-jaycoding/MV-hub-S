"""Public execution summaries and private per-run origins; no schema changes."""
from __future__ import annotations

import json

from ..services.comfy_usage import finite_amount, public_model

from ..db import get_connection
from .asset_sync import storage_id

ORIGIN_PREFIX = "comfy_run_origin:"


def public_comfy_run(value: dict) -> dict:
    """Copy only the public contract, including nested allowlists (never arbitrary metadata)."""
    timing = value.get("timing") or {}
    cache = value.get("cache") or {}
    return {
        "v": 2, "run_id": value["run_id"], "target": value["target"],
        "prompt_id": value.get("prompt_id"), "key_source": value["key_source"],
        "timing": {key: timing.get(key) for key in ("start", "end", "source", "checked_at", "reason")},
        "cache": {"state": cache.get("state", "unknown"), "nodes": cache.get("nodes")},
        "edited_keys": [key for key in value.get("edited_keys", []) if isinstance(key, str)],
        "credit": public_credit(value.get("credit") or {}),
    }


def public_credit(value: dict) -> dict:
    amount = value.get("amount")
    return {
        "state": value.get("state") if value.get("state") in ("unknown", "partial", "zero") else "unknown",
        "reason": value.get("reason") if value.get("reason") in {
            "usage_lookup_disabled", "usage_lookup_not_available", "origin_missing", "database_changed",
            "account_mismatch", "other_device", "key_source_changed", "credential_changed", "no_credential",
            "auth_rejected", "http_error", "timeout", "malformed", "too_many_pages", "redirect_blocked",
            "connection_error", "changed", "no_events", "partial", "local_no_api_nodes",
        } else "usage_lookup_not_available",
        "amount": amount if finite_amount(amount) else None,
        "by_model": [{"model": public_model(row.get("model"), {}) if row.get("model") != "모름" else "모름",
                      "credits": row["credits"],
                      **({"node_id": row["node_id"]} if isinstance(row.get("node_id"), str) else {})}
                     for row in value.get("by_model", []) if isinstance(row, dict) and finite_amount(row.get("credits"))],
        "complete": False, "checked_at": value.get("checked_at"), "revision": value.get("revision", 0),
    }


def usage_snapshot(run_id: str) -> tuple[dict | None, str, str | None]:
    with get_connection() as conn:
        row = conn.execute("SELECT value FROM app_setting WHERE key=?", (ORIGIN_PREFIX + run_id,)).fetchone()
        origin = json.loads(row[0]) if row else None
        first = None
        if origin and origin.get("submitted_at") is None and (origin.get("comfy_run") or {}).get("timing", {}).get("start") is None:
            ids = origin.get("generation_ids") or []
            if ids:
                # Soft-deleting the earliest output must not shift a legacy run's search window.
                first = conn.execute(f"SELECT MIN(created_at) FROM generation WHERE id IN ({','.join('?' for _ in ids)})", ids).fetchone()[0]
        return origin, storage_id(conn), first


def same_usage_revision(expected: dict, current: dict | None) -> bool:
    # A new output link is allowed during HTTP; identity, credit and rounds must stay unchanged.
    return current is not None and {key: value for key, value in expected.items() if key != "generation_ids"} == {
        key: value for key, value in current.items() if key != "generation_ids"}


def apply_usage(expected: dict, credit: dict, state: dict | None) -> dict | None:
    """Compare-and-apply origin and all surviving outputs in one short transaction."""
    with get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        key = ORIGIN_PREFIX + expected["run_id"]
        row = conn.execute("SELECT value FROM app_setting WHERE key=?", (key,)).fetchone()
        if storage_id(conn) != expected["database_id"] or not row or not same_usage_revision(expected, json.loads(row[0])):
            return None
        saved = json.loads(row[0])
        public = public_comfy_run({**saved["comfy_run"], "credit": credit})
        saved["comfy_run"] = public
        if state is not None:
            saved["usage"] = state
        for generation_id in saved["generation_ids"]:
            gen = conn.execute("SELECT params FROM generation WHERE id=? AND deleted_at IS NULL", (generation_id,)).fetchone()
            if not gen:
                continue
            params = json.loads(gen[0] or "{}")
            if (params.get("comfy_run") or {}).get("run_id") != expected["run_id"]:
                continue
            params["comfy_run"] = public
            conn.execute("UPDATE generation SET params=? WHERE id=? AND deleted_at IS NULL", (json.dumps(params, ensure_ascii=False), generation_id))
        conn.execute("UPDATE app_setting SET value=? WHERE key=?", (json.dumps(saved, ensure_ascii=False), key))
        return public


def stored_comfy_run(conn, origin: dict | None) -> dict | None:
    if not origin or origin.get("database_id") != storage_id(conn):
        return None
    row = conn.execute("SELECT value FROM app_setting WHERE key=?", (ORIGIN_PREFIX + origin["run_id"],)).fetchone()
    saved = json.loads(row[0]) if row else {}
    return saved.get("comfy_run") if saved.get("database_id") == origin["database_id"] else None


def link_comfy_run_origin(conn, origin: dict | None, generation_id: str, summary: dict | None) -> None:
    """Generation and origin commit together, on the caller's existing transaction."""
    if not origin or origin.get("database_id") != storage_id(conn):
        return
    key = ORIGIN_PREFIX + origin["run_id"]
    row = conn.execute("SELECT value FROM app_setting WHERE key=?", (key,)).fetchone()
    saved = json.loads(row[0]) if row else {**origin, "generation_ids": [], "comfy_run": summary}
    if saved.get("database_id") != origin["database_id"]:
        return
    if generation_id not in saved["generation_ids"]:
        saved["generation_ids"].append(generation_id)
    conn.execute("INSERT INTO app_setting(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                 (key, json.dumps(saved, ensure_ascii=False)))


def get_comfy_run_origin(run_id: str) -> dict | None:
    with get_connection() as conn:
        row = conn.execute("SELECT value FROM app_setting WHERE key=?", (ORIGIN_PREFIX + run_id,)).fetchone()
        if not row:
            return None
        origin = json.loads(row[0])
        if origin.get("database_id") != storage_id(conn):
            return None
        origin["generation_ids"] = [gid for gid in origin["generation_ids"] if conn.execute(
            "SELECT 1 FROM generation WHERE id=? AND deleted_at IS NULL", (gid,)).fetchone()]
        return origin
