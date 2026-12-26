"""Save explicitly dropped files to the selected folder after local admission."""
from __future__ import annotations

import hashlib
import json
import os
import threading
import time
import uuid
from functools import cache
from pathlib import Path

from .. import active_account, config, db, rbac
from ..repo import asset_sync as ledger
from ..repo.projects import resolve_project_name
from . import asset_io, asset_mounts, asset_paths, asset_tree, shared_connection
from .path_safety import safe_join


from .asset_destination_admission import validate_relative


_ROOT_CHECK_TIMEOUT = 3.0
_root_clock = time.monotonic
_root_isdir = os.path.isdir
_root_lock = threading.Lock()
_root_checks = {}
_root_unreachable = {}
_root_late_success = {}


def root_reachable(root):
    """True: reachable, False: unavailable, None: all four probe slots occupied."""
    key = asset_mounts.normalized_path(root)
    with _root_lock:
        now = _root_clock()
        for cache in (_root_unreachable, _root_late_success):
            for expired in [key for key, until in cache.items() if until <= now]:
                del cache[expired]
        if key in _root_late_success:
            return True
        if key in _root_unreachable or key in _root_checks:
            return False
        if len(_root_checks) >= 4:
            return None
        deadline = now + _ROOT_CHECK_TIMEOUT
        done = threading.Event()
        result = [False, None]

        def probe():
            reachable = False
            try:
                reachable = bool(_root_isdir(root))
            except OSError:
                pass
            finally:
                with _root_lock:
                    finished = _root_clock()
                    result[:] = [reachable, finished]
                    if reachable and finished > deadline:
                        _root_late_success[key] = finished + 600
                        if len(_root_late_success) > 64:
                            del _root_late_success[min(_root_late_success, key=_root_late_success.get)]
                    _root_checks.pop(key, None)
                    done.set()

        thread = threading.Thread(target=probe, daemon=True, name='asset-root-check')
        _root_checks[key] = thread
    try:
        thread.start()
    except RuntimeError:
        with _root_lock:
            _root_checks.pop(key, None)
            _root_unreachable[key] = _root_clock() + 30
        return False
    done.wait(max(0, deadline - _root_clock()))
    with _root_lock:
        if result[0] and result[1] is not None and result[1] <= deadline:
            return True
        _root_unreachable[key] = _root_clock() + 30
        return False


def register(conn, *, path, file_path, digest, size, media_type, owner, destination, name):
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
            "project_name,project_id,destination_kind,root_path,relative_dir,original_name,updated_at,state) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'held')",
            (uuid.uuid4().hex, cid, location, owner, key[0], key[2], key[3],
             key[4], key[5], key[6], key[7], name, time.time()))
        row = conn.execute(query, lookup).fetchone()
    if row["state"] == "ready":
        conn.execute("UPDATE asset_destination_outbox SET state='held',next_retry_at=0 WHERE sync_id=?", (row["sync_id"],))
    current = conn.execute('SELECT * FROM asset_destination_outbox WHERE sync_id=?', (row['sync_id'],)).fetchone()
    return {"sync_id": row["sync_id"], "sync_state": current['state'], "revision": revision(current), "asset_content_id": cid,
            "file_path": file_path, "name": name, "destination_project": destination["project_name"],
            "destination_dir": destination["relative_dir"]}


def _mount_snapshot(conn):
    @cache
    def manual_mounts():
        return asset_mounts.load(asset_mounts.mounts_file())
    return asset_mounts.restore_state(conn), manual_mounts


def _current_root(conn, row, *, snapshot=None):
    state, manual_mounts = snapshot or _mount_snapshot(conn)
    internal = row["project_name"] in (*asset_paths.INTERNAL_FOLDERS, asset_paths.COMBINED_INTERNAL_PROJECT)
    if row["destination_kind"] != "project" and not internal and not asset_mounts.allowed(state, row["project_name"], row["root_path"]):
        return None
    if row["destination_kind"] == "manual":
        for mount in manual_mounts():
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
                manual = {m["name"] for m in manual_mounts()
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
        snapshot = _mount_snapshot(conn)
        current = _current_root(conn, row, snapshot=snapshot)
        restored = snapshot[0] is not None
    if current is None:
        return False
    if restored:
        # Resolve physical path proofs after releasing content admission (NAS can be slow).
        current = asset_mounts.canonical_path(current)
    return asset_mounts.normalized_path(current) == asset_mounts.normalized_path(row["root_path"])


class _MissingDestination(ValueError):
    """Keep the shared copy error stable while distinguishing a missing upload folder."""


def copy_one(*, root, relative_dir, source, expected_size, expected_digest, original_name, target_name, recheck, remember_name):
    root = Path(root)
    destination = safe_join(root, relative_dir)
    if destination is None or not destination.is_dir():
        raise _MissingDestination("asset_destination_unavailable")
    source = Path(source)
    stage = destination / (".asset-destination-" + uuid.uuid4().hex + ".part")
    try:
        digest, size = hashlib.sha256(), 0
        with source.open("rb") as incoming, stage.open("xb") as outgoing:
            for chunk in iter(lambda: incoming.read(1024 * 1024), b""):
                size += len(chunk)
                if size > expected_size:
                    raise ValueError("asset_content_changed")
                digest.update(chunk)
                outgoing.write(chunk)
            outgoing.flush()
            os.fsync(outgoing.fileno())
        if size != expected_size or digest.hexdigest() != expected_digest:
            raise ValueError("asset_content_changed")
        index = 1
        while True:
            name = target_name or (original_name if index == 1 else
                f"{Path(original_name).stem}_{index}{Path(original_name).suffix}")
            target = safe_join(root, relative_dir + "/" + name if relative_dir else name)
            if target is None:
                raise ValueError("unsafe_asset_destination")
            recheck()
            remember_name(name)
            try:
                with db.share_operation_write():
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
                if target.stat().st_size == size and asset_io.sha256_file(target) == expected_digest:
                    break
                target_name = None
                index += 1
    finally:
        stage.unlink(missing_ok=True)
    asset_tree.invalidate_project_tree(root)
    return name


def process_one():
    with db.pinned_share_operation():
        owner = active_account.active_uid() or config.DEFAULT_WORKER_ID
        account = active_account.account_key() or ""
        origin = shared_connection.base_url()
        now = time.time()
        with db.get_connection() as conn:
            due = (
                " FROM asset_destination_outbox o "
                "JOIN asset_location l ON l.location_id=o.local_location_id JOIN asset_blob b ON b.asset_content_id=o.asset_content_id "
                "WHERE (? OR o.owner_uid=?) AND o.account_key=? AND o.server_origin=? AND o.state IN ('queued','copying','retrying') "
                "AND o.next_retry_at<=? AND (o.lease_until IS NULL OR o.lease_until<?)")
            params = (config.AUTH_ENABLED, owner, account, origin, now, now)
            if conn.execute("SELECT 1" + due + " LIMIT 1", params).fetchone() is None:
                return False
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT o.*,l.path,b.sha256,b.bytes" + due + " ORDER BY o.updated_at LIMIT 1",
                               params).fetchone()
            if row is None:
                return False
            row = dict(row)
            token = uuid.uuid4().hex
            conn.execute("UPDATE asset_destination_outbox SET state='copying',lease_token=?,lease_until=?,attempts=attempts+1 WHERE sync_id=?",
                         (token, now + 600, row["sync_id"]))
        error = None
        try:
            reachable = root_reachable(row['root_path'])
            if reachable is not True:
                raise ValueError('asset_root_check_busy' if reachable is None else 'asset_root_unreachable')
            if not _root_matches(row):
                raise ValueError("asset_destination_changed")
            def recheck():
                if not _root_matches(row):
                    raise ValueError("asset_destination_changed")

            def remember_name(name):
                with db.get_connection() as conn:
                    changed = conn.execute("UPDATE asset_destination_outbox SET target_name=? WHERE sync_id=? AND lease_token=?",
                                           (name, row["sync_id"], token)).rowcount
                if not changed or shared_connection.base_url() != origin:
                    raise ValueError("asset_destination_changed")

            copy_one(root=row['root_path'], relative_dir=row['relative_dir'], source=row['path'],
                     expected_size=row['bytes'], expected_digest=row['sha256'], original_name=row['original_name'],
                     target_name=row['target_name'], recheck=recheck, remember_name=remember_name)
        except _MissingDestination:
            error = "asset_destination_not_found"
        except Exception as exc:
            error = str(exc) if isinstance(exc, ValueError) else "asset_destination_unavailable"
        state = "held" if error == "asset_content_changed" else "retrying" if error else "ready"
        with db.get_connection() as conn:
            conn.execute("UPDATE asset_destination_outbox SET state=?,last_error_code=?,lease_token=NULL,lease_until=NULL,"
                         "next_retry_at=?,updated_at=? WHERE sync_id=? AND lease_token=?",
                         (state, error, time.time() + min(300, 2 ** min(row["attempts"] + 1, 8)),
                          time.time(), row["sync_id"], token))
        return True


def status(conn, owner):
    # One snapshot prevents a completion between reads from dropping or duplicating a row.
    rows = conn.execute("""
        WITH recent AS (
            SELECT sync_id FROM asset_destination_outbox
            WHERE owner_uid=:owner AND account_key=:account AND server_origin=:origin AND state='ready'
            ORDER BY updated_at DESC, sync_id LIMIT 200
        ), visible AS (
            SELECT sync_id FROM asset_destination_outbox
            WHERE owner_uid=:owner AND account_key=:account AND server_origin=:origin AND state!='ready'
            UNION ALL SELECT sync_id FROM recent
        )
        SELECT o.*,l.original_file_path AS file_path,b.media_type FROM visible
        JOIN asset_destination_outbox o USING(sync_id)
        JOIN asset_location l ON l.location_id=o.local_location_id JOIN asset_blob b ON b.asset_content_id=o.asset_content_id
        ORDER BY o.updated_at DESC, o.sync_id
        """, {'owner': owner, 'account': active_account.account_key() or '', 'origin': shared_connection.base_url()})
    snapshot = None
    roots = {}
    result = []
    for row in rows:
        valid = True
        if row['state'] != 'ready':
            snapshot = snapshot or _mount_snapshot(conn)
            key = (row['destination_kind'], row['project_id'], row['project_name'], row['root_path'])
            if key not in roots:
                current = _current_root(conn, row, snapshot=snapshot)
                roots[key] = current is not None and (snapshot[0] is not None or
                    asset_mounts.normalized_path(current) == asset_mounts.normalized_path(row['root_path']))
            valid = roots[key] and row['last_error_code'] not in ('asset_destination_changed','asset_destination_not_found')
        result.append({**{key: row[key] for key in ('sync_id','asset_content_id','project_name','project_id','relative_dir',
                'original_name','target_name','state','last_error_code','file_path','media_type')},
             'revision': revision(row), 'destination_valid': valid})
    return result


def revision(row):
    fields = ('owner_uid','state','updated_at','attempts','lease_token','lease_until','project_name','project_id',
              'destination_kind','root_path','relative_dir','target_name','last_error_code')
    return hashlib.sha256(json.dumps([row[key] for key in fields], ensure_ascii=False).encode()).hexdigest()


def context(owner):
    # Only an opaque digest leaves this PC; credentials and account identifiers stay local.
    values = (db.capture_share_operation(), active_account.account_epoch(), owner,
              shared_connection.base_url(), shared_connection.token())
    return hashlib.sha256(json.dumps(values).encode()).hexdigest()


def control(*, owner, expected_context, items, action, destination=None):
    """Probe outside the transaction; re-read both source and canonical rows under the write lock."""
    from fastapi import HTTPException
    from . import asset_destination_admission as admission
    account, origin = active_account.account_key() or '', shared_connection.base_url()

    def check_context():
        db.require_share_operation_epoch()
        if context(owner) != expected_context:
            raise HTTPException(409, 'asset_destination_context_changed')

    check_context()
    failures = {}
    target_registry_root = None
    if action == 'retarget':
        if destination['kind'] == 'internal':
            return [{'sync_id': item['sync_id'], 'result': 'rejected', 'code': 'asset_destination_internal'} for item in items]
        candidate = {**destination, 'destination_kind': destination['kind'], 'owner_uid': owner}
        with db.get_connection() as conn:
            target_registry_root = _current_root(conn, candidate)
        if target_registry_root is not None and not admission.check_filesystem(lambda: _root_matches(candidate)):
            target_registry_root = None
    if action == 'approve':
        with db.get_connection() as conn:
            rows = {item['sync_id']: conn.execute(
                'SELECT * FROM asset_destination_outbox WHERE sync_id=? AND owner_uid=? AND account_key=? AND server_origin=?',
                (item['sync_id'], owner, account, origin)).fetchone() for item in items}
            roots = {sid: _current_root(conn, row) for sid, row in rows.items() if row is not None}
        probes = {}
        for sid, row in rows.items():
            if row is None or row['state'] not in ('held', 'retrying'):
                continue
            current = roots[sid]
            key = (current, row['root_path'], row['relative_dir'], row['destination_kind'],
                   row['project_id'], row['project_name'], row['owner_uid'])
            if key in probes:
                if probes[key] is not None:
                    failures[sid] = probes[key]
                continue
            try:
                if current is None:
                    raise admission.DestinationError('asset_destination_changed', 409)
                def probe(row=row):
                    if not Path(row['root_path']).is_dir():
                        raise admission.DestinationError('asset_root_unreachable', 503)
                    if not _root_matches(row):
                        raise admission.DestinationError('asset_destination_changed', 409)
                    admission.admit({'root_path': row['root_path'], 'relative_dir': row['relative_dir']}, require_directory=True)
                admission.check_filesystem(probe)
            except admission.DestinationError as exc:
                failures[sid] = str(exc)
            probes[key] = failures.get(sid)
    results = []
    with active_account.transition_lock, db.get_connection() as conn:
        conn.execute('BEGIN IMMEDIATE')
        check_context()
        for item in items:
            sid = item['sync_id']
            row = conn.execute('SELECT * FROM asset_destination_outbox WHERE sync_id=? AND owner_uid=? AND account_key=? AND server_origin=?',
                               (sid, owner, account, origin)).fetchone()
            result = {'sync_id': sid, 'result': 'rejected'}
            if row is None:
                result['code'] = 'asset_destination_not_found'
            elif action == 'approve' and sid not in roots:
                result['code'] = 'asset_destination_revision_changed'
            elif revision(row) != item['revision']:
                result.update(code='asset_destination_revision_changed', state=row['state'], revision=revision(row))
            elif row['state'] == 'copying' or (row['lease_until'] or 0) > time.time():
                result['code'] = 'asset_destination_busy'
            elif action == 'approve' and row['state'] in ('queued', 'ready'):
                result.update(result='unchanged', state=row['state'], revision=revision(row))
            elif row['state'] not in (('held','queued','retrying') if action == 'remove' else ('held','retrying')):
                result['code'] = 'asset_destination_state_changed'
            elif sid in failures:
                result['code'] = failures[sid]
                conn.execute('UPDATE asset_destination_outbox SET last_error_code=?,updated_at=? WHERE sync_id=?',
                             (failures[sid], time.time(), sid))
            elif action == 'remove':
                conn.execute('DELETE FROM asset_destination_outbox WHERE sync_id=?', (sid,))
                result['result'] = 'removed'
            elif action == 'approve':
                # Registry changes cannot approve a destination probed against another root.
                current = _current_root(conn, row)
                if current is None or current != roots[sid]:
                    result['code'] = 'asset_destination_changed'
                else:
                    conn.execute("UPDATE asset_destination_outbox SET state='queued',next_retry_at=0,last_error_code=NULL,updated_at=? WHERE sync_id=?", (time.time(),sid))
                    result['result'] = 'approved'
            else:
                candidate = {**dict(row), **destination, 'destination_kind': destination['kind']}
                current = _current_root(conn, candidate)
                if current is None or current != target_registry_root:
                    result['code'] = 'asset_destination_changed'
                    results.append(result)
                    continue
                candidates = conn.execute('SELECT * FROM asset_destination_outbox WHERE owner_uid=? AND account_key=? AND server_origin=? AND asset_content_id=? AND sync_id<>?',
                                          (owner, account, origin, row['asset_content_id'], sid)).fetchall()
                matches = [other for other in candidates if other['destination_kind'] == destination['kind']
                           and other['project_id'] == destination.get('project_id','')
                           and asset_mounts.normalized_path(other['root_path']) == asset_mounts.normalized_path(destination['root_path'])
                           and other['relative_dir'].replace('\\','/').casefold() == destination['relative_dir'].casefold()]
                if any(other['state'] in ('queued','copying') or (other['lease_until'] or 0) > time.time() for other in matches):
                    result['code'] = 'asset_destination_busy'
                else:
                    canonical = next((other for other in matches if other['project_name'] == destination['project_name']
                                      and other['root_path'] == destination['root_path']
                                      and other['relative_dir'] == destination['relative_dir']), matches[0] if matches else row)
                    canonical_id = canonical['sync_id']
                    # Free the source's unique key before moving the canonical row into it.
                    if canonical_id != sid:
                        conn.execute('DELETE FROM asset_destination_outbox WHERE sync_id=?', (sid,))
                    conn.execute("UPDATE asset_destination_outbox SET project_name=?,project_id=?,destination_kind=?,root_path=?,relative_dir=?,"
                                 "state='held',target_name=NULL,last_error_code=NULL,next_retry_at=0,attempts=0,lease_token=NULL,lease_until=NULL,updated_at=? WHERE sync_id=?",
                                 (destination['project_name'],destination.get('project_id',''),destination['kind'],destination['root_path'],destination['relative_dir'],time.time(),canonical_id))
                    if canonical_id != sid:
                        result['canonical_sync_id'] = canonical_id
                        if canonical['original_name'] != row['original_name']:
                            result['code'] = 'asset_destination_name_kept'
                    result['result'] = 'retargeted'
            if result['result'] in ('approved','retargeted'):
                updated = conn.execute('SELECT * FROM asset_destination_outbox WHERE sync_id=?', (result.get('canonical_sync_id',sid),)).fetchone()
                result.update(state=updated['state'], revision=revision(updated))
            results.append(result)
        check_context()
    return results
