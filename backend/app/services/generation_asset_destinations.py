"""Await result bytes on the existing event loop, then copy with independent per-result receipts."""
from __future__ import annotations

import hashlib
import json
import time
import uuid

from .. import active_account, config, db
from ..repo import generation_asset_destinations as ledger
from . import asset_destination, asset_io, asset_mounts, media_cache, shared_connection
from .asset_destination_admission import DestinationError, admit, root_fingerprint
from .async_tools import to_thread_non_abandon
from .path_safety import safe_join


_FOLDER_UNAVAILABLE_ERRORS = frozenset({'asset_destination_not_found', 'asset_destination_unavailable'})
_ROOT_WAIT_DELAYS = {'asset_root_unreachable': 300, 'asset_root_check_busy': 30}


def _check(row):
    if config.READ_ONLY:
        raise DestinationError('read_only', 403)
    db.require_share_operation_epoch()
    if ((active_account.account_key() or '') != row['account_key']
            or shared_connection.base_url() != row['server_origin']
            or active_account.account_epoch() != row['_account_epoch']
            or (not config.AUTH_ENABLED and (active_account.active_uid() or config.DEFAULT_WORKER_ID) != row['owner_uid'])):
        raise DestinationError('asset_context_changed', 409)
    with db.get_connection() as conn:
        current = conn.execute('SELECT state,lease_token FROM generation_asset_destination WHERE id=?', (row['id'],)).fetchone()
        source = conn.execute('SELECT creator_uid,status,workspace_scope,workspace_id FROM generation WHERE id=?', (row['generation_id'],)).fetchone()
        request = conn.execute("SELECT r.creator_uid,a.creator_uid AS account_uid,a.status FROM gen_request r "
            "LEFT JOIN account a ON a.email=r.account_email WHERE r.gen_id=? AND r.account_email=? ORDER BY r.created_at DESC LIMIT 1",
            (row['generation_id'], row['request_account_email'])).fetchone()
        learned = conn.execute("SELECT value FROM app_setting WHERE key='my_creator_uid'").fetchone()
        project = conn.execute('SELECT * FROM project WHERE id=?', (row['project_id'],)).fetchone() if row['project_id'] else None
        restore = asset_mounts.restore_state(conn)
        restored = restore is not None
        if project:
            root = project['asset_root_path'] or project['render_root_path']
            if not root:
                link = conn.execute('SELECT root_path FROM project_folder_link WHERE project_id=?', (row['project_id'],)).fetchone()
                root = link[0] if link else None
        elif row['destination_kind'] == 'internal':
            root = str(config.ASSETS_ROOT / row['project_name'])
        elif row['destination_kind'] == 'manual':
            root = next((m['path'] for m in asset_mounts.load(asset_mounts.mounts_file()) if m['name'] == row['project_name']
                and (restored or m.get('owner', '') in (row['owner_uid'], config.DEFAULT_WORKER_ID, ''))), None)
        else:
            root = None
    if config.AUTH_ENABLED and (not request or request['status'] != 'approved'):
        raise DestinationError('asset_account_unavailable', 403)
    if not current or current['state'] == 'skipped' or current['lease_token'] != row['lease_token']:
        raise DestinationError('generation_destination_changed', 409)
    expected_uid = (request['creator_uid'] or request['account_uid'] or (learned[0] if learned else None)) if request else None
    if (not request or not source
            or source['status'] != 'done'
            or (row['account_key'] and row['account_key'] != row['request_account_email'])):
        raise DestinationError('generation_unavailable', 404)
    workspace = json.loads(row['workspace_json'])
    if (source['workspace_scope'], source['workspace_id']) != (workspace.get('scope'), workspace.get('id')):
        raise DestinationError('asset_workspace_changed', 409)
    if project and project['workspace_scope'] == 'team' and (workspace.get('scope'), workspace.get('id')) != ('team', project['workspace_id']):
        raise DestinationError('asset_workspace_changed', 409)
    if not expected_uid and source['creator_uid']:
        raise DestinationError('generation_identity_pending', 409)
    if (source['creator_uid'] or None) != (expected_uid or None):
        raise DestinationError('generation_unavailable', 404)
    proof_root = next((pair['path'] for pair in restore.get('confirmed', [])
        if root_fingerprint(pair['path']) == row['root_fingerprint']), root) if restored else root
    with db.get_connection() as conn:
        if not root or asset_destination._current_root(conn, {**row, 'root_path': proof_root}) is None:
            raise DestinationError('asset_destination_changed', 409)
    if not restored and (root_fingerprint(root) != row['root_fingerprint']
            or not asset_destination._root_matches({**row, 'root_path': root})):
        raise DestinationError('asset_destination_changed', 409)
    reachable = asset_destination.root_reachable(root)
    if reachable is not True:
        raise DestinationError('asset_root_check_busy' if reachable is None else 'asset_root_unreachable', 503)
    if restored:
        root = asset_mounts.canonical_path(root)
        if (root_fingerprint(root) != row['root_fingerprint']
                or not asset_destination._root_matches({**row, 'root_path': root})):
            raise DestinationError('asset_destination_changed', 409)
    admit({'kind': row['destination_kind'], 'root_path': root, 'relative_dir': row['relative_dir']}, require_directory=True)
    return root


def _claim():
    if config.READ_ONLY:
        return None
    now = time.time()
    with db.get_connection() as conn:
        ledger.validate_schema(conn)
        origin = shared_connection.base_url()
        params = (active_account.account_key() or '', origin, config.AUTH_ENABLED,
                  active_account.active_uid() or config.DEFAULT_WORKER_ID, now, now)
        due = (
            " FROM generation_asset_destination d LEFT JOIN generation g ON g.id=d.generation_id "
            "WHERE d.account_key=? AND d.server_origin=? AND (? OR d.owner_uid=?) "
            "AND d.state IN ('waiting_result','preparing','copying','retrying') AND d.next_attempt_at<=? "
            "AND (d.lease_until IS NULL OR d.lease_until<?) "
            "AND (g.id IS NULL OR g.status NOT IN ('pending','running','verifying'))")
        if conn.execute("SELECT 1" + due + " LIMIT 1", params).fetchone() is None:
            return None
        conn.execute('BEGIN IMMEDIATE')
        if shared_connection.base_url() != origin:
            return None
        row = conn.execute("SELECT d.*" + due + " ORDER BY d.next_attempt_at,d.updated_at,d.ordinal LIMIT 1",
                           params).fetchone()
        if row is None:
            return None
        row = dict(row)
        row['_account_epoch'] = active_account.account_epoch()
        row['lease_token'] = uuid.uuid4().hex
        conn.execute('UPDATE generation_asset_destination SET lease_token=?,lease_until=?,state=?,updated_at=? WHERE id=?',
            (row['lease_token'], now + 600, 'copying' if row['state'] == 'copying' else 'preparing', now, row['id']))
    return row


def _settle(row, state, *, error=None, results=None):
    if config.READ_ONLY:
        return
    base = 60 if error in _FOLDER_UNAVAILABLE_ERRORS else 2
    delay = _ROOT_WAIT_DELAYS.get(error, min(300, base * 2 ** row['attempts']) if error else 5)
    with db.get_connection() as conn:
        conn.execute("UPDATE generation_asset_destination SET state=?,last_error=?,results_json=COALESCE(?,results_json),"
            "attempts=attempts+?,next_attempt_at=?,lease_token=NULL,lease_until=NULL,updated_at=? WHERE id=? AND lease_token=?",
            (state, error, json.dumps(results) if results is not None else None, int(bool(error) and error not in _ROOT_WAIT_DELAYS),
             time.time() + delay,
             time.time(), row['id'], row['lease_token']))


def _results(row):
    _check(row)
    with db.get_connection() as conn:
        return [dict(item) for item in conn.execute(
            'SELECT type,file_path,source_url FROM asset WHERE generation_id=? ORDER BY rowid', (row['generation_id'],))]


def _copy_result(row, cached_path, source_key):
    _check(row)
    if not cached_path.startswith('/media/'):
        raise DestinationError('generation_media_unavailable', 404)
    source = safe_join(config.MEDIA_DIR, cached_path[len('/media/'):])
    if source is None or not source.is_file() or source.suffix == '.part':
        raise DestinationError('generation_media_unavailable', 404)
    kind = asset_io.media_type(source.name)
    if kind not in ('image', 'video', 'audio'):
        raise DestinationError('generation_media_unsupported', 400)
    folder = config.ASSETS_ROOT / 'imports'
    folder.mkdir(parents=True, exist_ok=True)
    temporary = folder / ('.generation-' + uuid.uuid4().hex + '.part')
    digest, size = hashlib.sha256(), 0
    name = source.name
    try:
        with source.open('rb') as incoming, temporary.open('xb') as outgoing:
            for chunk in iter(lambda: incoming.read(1024 * 1024), b''):
                size += len(chunk)
                if size > asset_io.UPLOAD_MAX_BYTES:
                    raise DestinationError('generation_media_too_large', 400)
                digest.update(chunk)
                outgoing.write(chunk)
        if not size:
            raise DestinationError('generation_media_empty', 400)
        _check(row)
        path, _ = asset_io.find_or_commit_media(temporary, folder, name, digest.hexdigest(), kind, size)
        with db.get_connection() as conn:
            conn.execute('BEGIN IMMEDIATE')
            current = conn.execute('SELECT state,lease_token,results_json FROM generation_asset_destination WHERE id=?', (row['id'],)).fetchone()
            if not current or current['state'] == 'skipped' or current['lease_token'] != row['lease_token']:
                raise DestinationError('generation_destination_changed', 409)
            results = json.loads(current['results_json'])
            existing = next((item for item in results if item['source_key'] == source_key), None)
            if existing and existing['sha256'] != digest.hexdigest():
                raise DestinationError('asset_content_changed', 409)
            saved = existing or {'source_key': source_key, 'sha256': digest.hexdigest(), 'target_name': None, 'ready': False}
            if not existing:
                results.append(saved)
            conn.execute("UPDATE generation_asset_destination SET state='copying',results_json=? WHERE id=? AND lease_token=?",
                         (json.dumps(results), row['id'], row['lease_token']))
        def remember_name(name):
            saved['target_name'] = name
            with db.get_connection() as conn:
                changed = conn.execute('UPDATE generation_asset_destination SET results_json=? WHERE id=? AND lease_token=?',
                    (json.dumps(results), row['id'], row['lease_token'])).rowcount
            if not changed:
                raise DestinationError('generation_destination_changed', 409)
        asset_destination.copy_one(root=_check(row), relative_dir=row['relative_dir'], source=path,
            expected_size=size, expected_digest=saved['sha256'], original_name=name, target_name=saved['target_name'],
            recheck=lambda: _check(row), remember_name=remember_name)
        saved['ready'] = True
        remember_name(saved['target_name'])
        return saved
    finally:
        temporary.unlink(missing_ok=True)


def _run_pinned(operation, fn, *args, **kwargs):
    with db.pinned_share_operation(operation):
        return fn(*args, **kwargs)


async def process_one():
    if config.READ_ONLY:
        return False
    operation = await to_thread_non_abandon(db.capture_share_operation)
    row = await to_thread_non_abandon(_run_pinned, operation, _claim)
    if row is None:
        return False
    async def run(fn, *args, **kwargs):
        return await to_thread_non_abandon(_run_pinned, operation, fn, *args, **kwargs)
    try:
        if row['attempts'] >= 5:
            await run(_settle, row, 'failed', error='asset_retry_limit')
            return True
        results = await run(_results, row)
        if not results:
            raise RuntimeError('result_pending')
        seen = set()
        saved = json.loads(row['results_json'])
        for result in results:
            original = result['source_url'] or result['file_path']
            source_key = hashlib.sha256(json.dumps([result['type'], original]).encode()).hexdigest()
            if source_key in seen:
                continue
            seen.add(source_key)
            if any(item['source_key'] == source_key and item.get('ready') for item in saved):
                continue
            await run(_check, row)
            cached = await media_cache.cache_url_result(result['file_path'])
            if not cached.path:
                if cached.status in ('permanent', 'skipped'):
                    raise DestinationError('generation_media_unavailable', 404)
                raise RuntimeError('generation_media_capacity' if cached.status == 'capacity' else 'generation_media_retry')
            # Capture the live context before re-entering the saved account pin after download.
            if await to_thread_non_abandon(db.capture_share_operation) != operation:
                raise DestinationError('asset_context_changed', 409)
            await run(_copy_result, row, cached.path, source_key)
        await run(_check, row)
        await run(_settle, row, 'ready')
    except ValueError as exc:
        code = str(exc) if isinstance(exc, DestinationError) or str(exc) in _FOLDER_UNAVAILABLE_ERRORS or str(exc) in (
            'asset_destination_changed', 'unsafe_asset_destination', 'asset_content_changed') else 'generation_copy_failed'
        state = 'skipped' if code == 'generation_unavailable' else 'failed'
        if code in _FOLDER_UNAVAILABLE_ERRORS and row['attempts'] + 1 < 5:
            state = 'retrying'
        if code in _ROOT_WAIT_DELAYS:
            state = 'retrying'
        if code == 'generation_identity_pending':
            state = 'skipped' if row['attempts'] + 1 >= 5 else 'retrying'
        await run(_settle, row, state, error=code)
    except (OSError, RuntimeError) as exc:
        code = 'generation_media_capacity' if str(exc) == 'generation_media_capacity' else 'generation_copy_retry'
        await run(_settle, row, 'failed' if row['attempts'] + 1 >= 5 else 'retrying', error=code)
    return True


def status(conn, owner):
    rows = conn.execute('SELECT id,generation_id,project_name,relative_dir,state,attempts,last_error,results_json '
        'FROM generation_asset_destination WHERE owner_uid=? AND account_key=? AND server_origin=? ORDER BY created_at DESC LIMIT 500',
        (owner, active_account.account_key() or '', shared_connection.base_url())).fetchall()
    items = []
    for row in rows:
        item = dict(row)
        results = json.loads(item.pop('results_json'))
        item['total'] = len(results)
        item['ready'] = sum(bool(r.get('ready')) for r in results)
        items.append(item)
    return items


def retry(conn, owner):
    if config.READ_ONLY:
        return
    for row in status(conn, owner):
        if row['state'] not in ('failed', 'retrying'):
            continue
        stored = conn.execute('SELECT results_json FROM generation_asset_destination WHERE id=? AND (lease_until IS NULL OR lease_until<?)', (row['id'], time.time())).fetchone()
        if not stored:
            continue
        conn.execute("UPDATE generation_asset_destination SET state='waiting_result',attempts=0,next_attempt_at=0,last_error=NULL "
                     "WHERE id=? AND (lease_until IS NULL OR lease_until<?)", (row['id'], time.time()))
