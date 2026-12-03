"""Generation copy intents; creation participates in the placeholder transaction."""
from __future__ import annotations

import json
import time
import uuid


TABLE = "generation_asset_destination"
_COLUMNS = frozenset("id generation_id ordinal destination_key destination_kind project_id project_name root_fingerprint relative_dir request_account_email account_key owner_uid server_origin workspace_json state attempts next_attempt_at lease_token lease_until results_json last_error created_at updated_at".split())


def validate_schema(conn) -> None:
    columns = {row[1] for row in conn.execute(f"PRAGMA table_info({TABLE})")}
    indexes = []
    for row in conn.execute(f"PRAGMA index_list({TABLE})"):
        name = row[1].replace('"', '""')
        indexes.append((bool(row[2]), tuple(part[2] for part in conn.execute(f'PRAGMA index_info("{name}")'))))
    if (not _COLUMNS.issubset(columns)
            or (True, ("generation_id", "destination_key")) not in indexes
            or (False, ("state", "next_attempt_at")) not in indexes):
        raise RuntimeError("generation_asset_destination_schema_mismatch")


def destination_key(item: dict) -> str:
    return json.dumps([item["kind"], item.get("project_id") or item["project_name"], item["relative_dir"]], ensure_ascii=False)


def store(conn, generation_id: str, destinations: list[dict], context: dict) -> None:
    validate_schema(conn)
    if not conn.in_transaction:
        raise RuntimeError("generation_asset_destination_transaction_required")
    now = time.time()
    for ordinal, item in enumerate(destinations):
        conn.execute(
            f"INSERT INTO {TABLE}(id,generation_id,ordinal,destination_key,destination_kind,project_id,project_name,"
            "root_fingerprint,relative_dir,request_account_email,account_key,owner_uid,server_origin,workspace_json,created_at,updated_at) "
            "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (uuid.uuid4().hex, generation_id, ordinal, destination_key(item), item["kind"], item.get("project_id", ""),
             item["project_name"], item["root_fingerprint"], item["relative_dir"], context["request_account_email"], context["account_key"], context["owner_uid"],
             context["server_origin"], json.dumps(context["workspace"], sort_keys=True), now, now))


def matches(conn, generation_id: str, destinations: list[dict], context: dict | None) -> bool:
    validate_schema(conn)
    rows = conn.execute(f"SELECT * FROM {TABLE} WHERE generation_id=? ORDER BY ordinal", (generation_id,)).fetchall()
    if len(rows) != len(destinations):
        return False
    return all(row["destination_key"] == destination_key(item)
               and row["root_fingerprint"] == item["root_fingerprint"]
               and all(row[key] == context[key] for key in ("request_account_email", "account_key", "owner_uid", "server_origin"))
               and json.loads(row["workspace_json"]) == context["workspace"]
               for row, item in zip(rows, destinations))
