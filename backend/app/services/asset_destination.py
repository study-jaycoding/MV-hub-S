"""Save explicitly dropped files to the selected folder after local admission."""
from __future__ import annotations

import hashlib
import os
import time
import uuid
from pathlib import Path
from contextlib import nullcontext

from .. import active_account, config, db, rbac
from ..repo import asset_sync as ledger
from ..repo.projects import resolve_project_name
from . import asset_io, asset_mounts, asset_paths, asset_tree, shared_connection
from .path_safety import safe_join


from .asset_destination_admission import validate_relative


def register(conn, *, path, file_path, digest, size, media_type, owner, destination, name, source='upload'):
    if source not in ('upload', 'generation'):
        raise ValueError('unknown_asset_destination_source')
    validate_relative(name)
    cid = ledger.register_verified_blob(conn, digest, size, media_type)
    sid = ledger.storage_id(conn)
    conn.execute(
        "INSERT OR IGNORE INTO asset_location(location_id,asset_content_id,owner_uid,storage_id,kind,path,original_file_path,original_name) "
        "VALUES(?,?,?,?,'local',?,?,?)",
        (uuid.uuid4().hex, cid, owner, sid, str(path), file_path, name))
    location = conn.execute(
        "SELECT location_id FROM asset_location WHERE storage_id=? AND owner_uid=? AND asset_content_id=? AND kind='local'",
        (sid, owner, cid)).fetchone()[0]
    conn.execute("UPDATE asset_location SET path=?,original_file_path=?,state='ready' WHERE location_id=?",
                 (str(path), file_path, location))
    key = (active_account.account_key() or "", owner, shared_connection.base_url(),
           destination["project_name"], destination.get("project_id", ""), destination["kind"],
           destination["root_path"], destination["relative_dir"], cid, name)
    # 프로젝트 목적지는 이름이 바뀌어도 같은 ID·경로의 대기 작업을 재사용한다.
    match = "AND project_name=? " if destination["kind"] != "project" else ""
    lookup = key if match else (*key[:3], *key[4:])
    query = ("SELECT sync_id,state FROM asset_destination_outbox WHERE account_key=? AND owner_uid=? AND server_origin=? "
             + match + "AND project_id=? AND destination_kind=? AND root_path=? AND relative_dir=? AND asset_content_id=? AND original_name=?")
    row = conn.execute(query, lookup).fetchone()
    if row is None:
        conn.execute(
            "INSERT INTO asset_destination_outbox(sync_id,asset_content_id,local_location_id,owner_uid,account_key,server_origin,"
            "project_name,project_id,destination_kind,root_path,relative_dir,original_name,updated_at,upload_requested) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (uuid.uuid4().hex, cid, location, owner, key[0], key[2], key[3],
             key[4], key[5], key[6], key[7], name, time.time(), int(source == 'upload')))
        row = conn.execute(query, lookup).fetchone()
    if row["state"] in ('ready', 'failed'):
        conn.execute("UPDATE asset_destination_outbox SET state='queued',attempts=0,last_error_code=NULL,next_retry_at=0,"
                     "lease_token=NULL,lease_until=NULL,upload_requested=?,updated_at=? WHERE sync_id=?",
                     (int(source == 'upload'), time.time(), row['sync_id']))
    elif source == 'upload':
        conn.execute('UPDATE asset_destination_outbox SET upload_requested=1 WHERE sync_id=?', (row['sync_id'],))
    return {"sync_id": row["sync_id"], "sync_state": "queued" if row["state"] in ('ready', 'failed') else row["state"], "asset_content_id": cid,
            "file_path": file_path, "name": name, "destination_project": destination["project_name"],
            "destination_dir": destination["relative_dir"]}


def _current_root(conn, row):
    state = asset_mounts.restore_state(conn)
    internal = row["project_name"] in (*asset_paths.INTERNAL_FOLDERS, asset_paths.COMBINED_INTERNAL_PROJECT)
    if row["destination_kind"] != "project" and not internal and not asset_mounts.allowed(state, row["project_name"], row["root_path"]):
        return None
    if row["destination_kind"] == "manual":
        for mount in asset_mounts.load(asset_mounts.mounts_file()):
            if (mount["name"] == row["project_name"]
                    and (state is not None or mount.get("owner", "") in (row["owner_uid"], config.DEFAULT_WORKER_ID, ""))
                    and asset_mounts.allowed(state, mount["name"], mount["path"])):
                return os.path.normpath(str(Path(mount["path"]).expanduser()))
    elif row["destination_kind"] == "project":
        if config.AUTH_ENABLED:
            member = conn.execute("SELECT project_role FROM project_member WHERE project_id=? AND creator_uid=?",
                                  (row["project_id"], row["owner_uid"])).fetchone()
            if not member or not rbac.has_any_project_role(member[0], *rbac.PROJECT_ROLES):
                return None
        project = conn.execute("SELECT * FROM project WHERE id=? AND archived=0", (row["project_id"],)).fetchone()
        if project:
            root = project["asset_root_path"] or project["render_root_path"]
            if not root:
                link = conn.execute("SELECT root_path FROM project_folder_link WHERE project_id=?", (row["project_id"],)).fetchone()
                root = link[0] if link else None
            if not root:
                return None
            current = os.path.normpath(str(Path(root).expanduser()))
            # 현재 루트의 물리 경로 대조는 연결을 놓은 뒤 _root_matches에서 한다.
            if not asset_mounts.allowed(state, project["name"], row["root_path"]):
                manual = {m["name"] for m in asset_mounts.load(asset_mounts.mounts_file())
                          if state is not None or m.get("owner", "") in (row["owner_uid"], config.DEFAULT_WORKER_ID, "")}
                if not state or state.get("invalid") or project["name"] in manual:
                    return None
                for pair in state["confirmed"]:
                    identity = resolve_project_name(conn, pair["name"])
                    if (pair["name"] not in manual and identity and identity["id"] == row["project_id"]
                            and asset_mounts.normalized_path(pair["path"]) == asset_mounts.normalized_path(row["root_path"])):
                        break
                else:
                    return None
            return current
    elif row["destination_kind"] == "internal":
        return os.path.normpath(str(config.ASSETS_ROOT / row["project_name"]))
    return None


def _root_matches(row):
    with db.get_connection() as conn:
        current = _current_root(conn, row)
        restored = asset_mounts.restore_state(conn) is not None
        if row.get('sync_id'):
            from ..repo.generation_asset_destinations import copy_guard
            _, allowed = copy_guard(conn, row['sync_id'])
            if not allowed:
                return False
    if current is None:
        return False
    if restored:
        # Resolve physical path proofs after releasing content admission (NAS can be slow).
        current = asset_mounts.canonical_path(current)
    return asset_mounts.normalized_path(current) == asset_mounts.normalized_path(row["root_path"])


def process_one():
    if config.READ_ONLY:
        return False
    with db.pinned_share_operation():
        owner = active_account.active_uid() or config.DEFAULT_WORKER_ID
        account = active_account.account_key() or ""
        origin = shared_connection.base_url()
        now = time.time()
        token = uuid.uuid4().hex
        with db.get_connection() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute(
                "SELECT o.*,l.path,b.sha256,b.bytes FROM asset_destination_outbox o "
                "JOIN asset_location l ON l.location_id=o.local_location_id JOIN asset_blob b ON b.asset_content_id=o.asset_content_id "
                "WHERE (? OR o.owner_uid=?) AND o.account_key=? AND o.server_origin=? AND o.state IN ('queued','copying','retrying') "
                "AND o.next_retry_at<=? AND (o.lease_until IS NULL OR o.lease_until<?) "
                "AND (o.upload_requested=1 OR EXISTS(SELECT 1 FROM generation_asset_destination d,json_each(d.results_json) r "
                "WHERE json_extract(r.value,'$.sync_id')=o.sync_id AND d.state='copying') "
                "OR NOT EXISTS(SELECT 1 FROM generation_asset_destination d,json_each(d.results_json) r "
                "WHERE json_extract(r.value,'$.sync_id')=o.sync_id AND d.state IN ('waiting_result','preparing','retrying'))) "
                "ORDER BY o.updated_at LIMIT 1",
                (config.AUTH_ENABLED, owner, account, origin, now, now)).fetchone()
            if row is None:
                return False
            row = dict(row)
            from ..repo.generation_asset_destinations import copy_guard
            generation_copy, _ = copy_guard(conn, row['sync_id'])
            conn.execute("UPDATE asset_destination_outbox SET state='copying',lease_token=?,lease_until=?,attempts=attempts+1 WHERE sync_id=?",
                         (token, now + 600, row["sync_id"]))
        error = None
        try:
            if not _root_matches(row):
                raise ValueError("asset_destination_changed")
            root = Path(row["root_path"])
            destination = safe_join(root, row["relative_dir"])
            if destination is None or not destination.is_dir():
                raise ValueError("asset_destination_unavailable")
            source = Path(row["path"])
            stage = destination / (".asset-destination-" + uuid.uuid4().hex + ".part")
            try:
                digest, size = hashlib.sha256(), 0
                with source.open("rb") as incoming, stage.open("xb") as outgoing:
                    for chunk in iter(lambda: incoming.read(1024 * 1024), b""):
                        size += len(chunk)
                        if size > row["bytes"]:
                            raise ValueError("asset_content_changed")
                        digest.update(chunk)
                        outgoing.write(chunk)
                    outgoing.flush()
                    os.fsync(outgoing.fileno())
                if size != row["bytes"] or digest.hexdigest() != row["sha256"]:
                    raise ValueError("asset_content_changed")
                index = 1
                while True:
                    name = row["target_name"] or (row["original_name"] if index == 1 else
                        f"{Path(row['original_name']).stem}_{index}{Path(row['original_name']).suffix}")
                    target = safe_join(root, row["relative_dir"] + "/" + name if row["relative_dir"] else name)
                    if target is None:
                        raise ValueError("unsafe_asset_destination")
                    if not _root_matches(row):
                        raise ValueError("asset_destination_changed")
                    with db.get_connection() as conn:
                        changed = conn.execute("UPDATE asset_destination_outbox SET target_name=? WHERE sync_id=? AND lease_token=?",
                                               (name, row["sync_id"], token)).rowcount
                    if not changed or shared_connection.base_url() != origin:
                        raise ValueError("asset_destination_changed")
                    try:
                        with db.share_operation_write(), (db.get_connection() if generation_copy else nullcontext()) as guard_conn:
                            if generation_copy:
                                guard_conn.execute("BEGIN IMMEDIATE")
                                _, allowed = copy_guard(guard_conn, row['sync_id'])
                                current_root = _current_root(guard_conn, row)
                                if current_root and asset_mounts.restore_state(guard_conn) is not None:
                                    current_root = asset_mounts.canonical_path(current_root)
                                if (not allowed or not current_root or asset_mounts.normalized_path(current_root)
                                        != asset_mounts.normalized_path(row['root_path'])):
                                    raise ValueError('asset_destination_changed')
                            try:
                                os.link(stage, target)
                            except FileExistsError:
                                raise
                            except OSError:
                                if os.name != "nt":
                                    raise
                                os.rename(stage, target)
                        break
                    except FileExistsError:
                        if target.stat().st_size == size and asset_io.sha256_file(target) == row["sha256"]:
                            break
                        row["target_name"] = None
                        index += 1
            finally:
                stage.unlink(missing_ok=True)
            asset_tree.invalidate_project_tree(root)
        except Exception as exc:
            error = str(exc) if isinstance(exc, ValueError) else "asset_destination_unavailable"
        with db.get_connection() as conn:
            conn.execute('BEGIN IMMEDIATE')
            current = conn.execute('SELECT upload_requested FROM asset_destination_outbox WHERE sync_id=? AND lease_token=?',
                                   (row['sync_id'], token)).fetchone()
            generation_copy = bool(current and not current['upload_requested'])
            state = 'retrying' if error else 'ready'
            if generation_copy and error and (row['attempts'] + 1 >= 5 or error in (
                    'asset_destination_changed', 'unsafe_asset_destination', 'asset_content_changed')):
                state = 'failed'
            conn.execute("UPDATE asset_destination_outbox SET state=?,last_error_code=?,lease_token=NULL,lease_until=NULL,"
                         "next_retry_at=?,updated_at=? WHERE sync_id=? AND lease_token=?",
                         (state, error, time.time() + min(300, 2 ** min(row["attempts"] + 1, 9 if generation_copy else 8)),
                          time.time(), row["sync_id"], token))
        return True


def status(conn, owner):
    rows = conn.execute("SELECT sync_id,asset_content_id,project_name,relative_dir,original_name,target_name,state,last_error_code "
                        "FROM asset_destination_outbox WHERE owner_uid=? AND account_key=? AND server_origin=? "
                        "ORDER BY updated_at DESC LIMIT 500",
                        (owner, active_account.account_key() or "", shared_connection.base_url())).fetchall()
    return [dict(row) for row in rows]
