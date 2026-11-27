"""Public execution summaries and private per-run origins; no schema changes."""
from __future__ import annotations

import json

from ..db import get_connection
from .asset_sync import storage_id

ORIGIN_PREFIX = "comfy_run_origin:"


def public_comfy_run(value: dict) -> dict:
    """Copy only the public contract, including nested allowlists (never arbitrary metadata)."""
    timing = value.get("timing") or {}
    cache = value.get("cache") or {}
    return {
        "v": 1, "run_id": value["run_id"], "target": value["target"],
        "prompt_id": value.get("prompt_id"), "key_source": value["key_source"],
        "timing": {key: timing.get(key) for key in ("start", "end", "source", "checked_at", "reason")},
        "cache": {"state": cache.get("state", "unknown"), "nodes": cache.get("nodes")},
        "edited_keys": [key for key in value.get("edited_keys", []) if isinstance(key, str)],
        "credit": {"state": "unknown", "reason": "usage_lookup_not_available", "amount": None,
                   "complete": False, "checked_at": None, "revision": 0},
    }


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
