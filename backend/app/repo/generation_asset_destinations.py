"""Generation copy intents; creation participates in the placeholder transaction."""
from __future__ import annotations

import json
import time
import uuid

from .. import config

TABLE = "generation_asset_destination"
_COLUMNS = frozenset("id generation_id ordinal destination_key destination_kind project_id project_name root_path relative_dir account_key owner_uid server_origin workspace_json state attempts next_attempt_at lease_token lease_until results_json last_error created_at updated_at".split())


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
            "root_path,relative_dir,account_key,owner_uid,server_origin,workspace_json,created_at,updated_at) "
            "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (uuid.uuid4().hex, generation_id, ordinal, destination_key(item), item["kind"], item.get("project_id", ""),
             item["project_name"], item["root_path"], item["relative_dir"], context["account_key"], context["owner_uid"],
             context["server_origin"], json.dumps(context["workspace"], sort_keys=True), now, now))


def matches(conn, generation_id: str, destinations: list[dict], context: dict | None) -> bool:
    validate_schema(conn)
    rows = conn.execute(f"SELECT * FROM {TABLE} WHERE generation_id=? ORDER BY ordinal", (generation_id,)).fetchall()
    if len(rows) != len(destinations):
        return False
    return all(row["destination_key"] == destination_key(item)
               and row["root_path"] == item["root_path"]
               and all(row[key] == context[key] for key in ("account_key", "owner_uid", "server_origin"))
               and json.loads(row["workspace_json"]) == context["workspace"]
               for row, item in zip(rows, destinations))


def copy_guard(conn, sync_id: str) -> tuple[bool, bool]:
    outbox = conn.execute('SELECT upload_requested FROM asset_destination_outbox WHERE sync_id=?', (sync_id,)).fetchone()
    if outbox and outbox['upload_requested']:
        return False, True
    rows = conn.execute(
        f"SELECT d.*,g.id AS source_id,g.status AS source_status,g.creator_uid,g.workspace_scope,g.workspace_id,"
        "p.workspace_scope AS target_scope,p.workspace_id AS target_workspace,a.status AS account_status "
        f"FROM {TABLE} d LEFT JOIN generation g ON g.id=d.generation_id "
        "LEFT JOIN project p ON p.id=d.project_id LEFT JOIN account a ON a.email=d.account_key "
        "WHERE d.state='copying' AND EXISTS(SELECT 1 FROM json_each(d.results_json) r WHERE json_extract(r.value,'$.sync_id')=?)",
        (sync_id,)).fetchall()
    return True, bool(outbox) and any(row['source_id'] and row['source_status'] == 'done'
        and row['state'] == 'copying' and row['creator_uid'] == row['owner_uid']
        and (not config.AUTH_ENABLED or row['account_status'] == 'approved')
        and (row['target_scope'] != 'team' or (row['workspace_scope'], row['workspace_id']) == ('team', row['target_workspace']))
        and (row['workspace_scope'], row['workspace_id']) ==
            (json.loads(row['workspace_json']).get('scope'), json.loads(row['workspace_json']).get('id'))
        for row in rows)
