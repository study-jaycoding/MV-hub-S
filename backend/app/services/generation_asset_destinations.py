"""Await result bytes on the existing event loop, then use the folder copy outbox."""
from __future__ import annotations

import hashlib
import json
import time
import uuid
from pathlib import Path

from .. import active_account, config, db
from ..repo import generation_asset_destinations as ledger
from . import asset_destination, asset_io, media_cache, shared_connection
from .asset_destination_admission import DestinationError, admit
from .async_tools import to_thread_non_abandon
from .path_safety import safe_join


def _check(row):
    if config.READ_ONLY:
        raise DestinationError('read_only', 403)
    db.require_share_operation_epoch()
    if ((active_account.account_key() or '') != row['account_key']
            or shared_connection.base_url() != row['server_origin']
            or (not config.AUTH_ENABLED and (active_account.active_uid() or config.DEFAULT_WORKER_ID) != row['owner_uid'])):
        raise DestinationError('asset_context_changed', 409)
    with db.get_connection() as conn:
        current = conn.execute('SELECT state,lease_token FROM generation_asset_destination WHERE id=?', (row['id'],)).fetchone()
        source = conn.execute('SELECT creator_uid,status,workspace_scope,workspace_id FROM generation WHERE id=?', (row['generation_id'],)).fetchone()
        project = conn.execute('SELECT workspace_scope,workspace_id FROM project WHERE id=?', (row['project_id'],)).fetchone() if row['project_id'] else None
        account = conn.execute('SELECT status FROM account WHERE email=?', (row['account_key'],)).fetchone()
    if config.AUTH_ENABLED and (not account or account['status'] != 'approved'):
        raise DestinationError('asset_account_unavailable', 403)
    if not current or current['state'] == 'skipped' or current['lease_token'] != row['lease_token']:
        raise DestinationError('generation_destination_changed', 409)
    workspace = json.loads(row['workspace_json'])
    if not source or source['creator_uid'] != row['owner_uid'] or source['status'] != 'done':
        raise DestinationError('generation_unavailable', 404)
    if (source['workspace_scope'], source['workspace_id']) != (workspace.get('scope'), workspace.get('id')):
        raise DestinationError('asset_workspace_changed', 409)
    if project and project['workspace_scope'] == 'team' and (workspace.get('scope'), workspace.get('id')) != ('team', project['workspace_id']):
        raise DestinationError('asset_workspace_changed', 409)
    if not asset_destination._root_matches(row):
        raise DestinationError('asset_destination_changed', 409)
    admit({'kind': row['destination_kind'], 'root_path': row['root_path'], 'relative_dir': row['relative_dir']}, require_directory=True)


def _claim():
    if config.READ_ONLY:
        return None
    now = time.time()
    with db.get_connection() as conn:
        ledger.validate_schema(conn)
        conn.execute('BEGIN IMMEDIATE')
        row = conn.execute(
            "SELECT d.* FROM generation_asset_destination d LEFT JOIN generation g ON g.id=d.generation_id "
            "WHERE d.account_key=? AND d.server_origin=? AND (? OR d.owner_uid=?) "
            "AND d.state IN ('waiting_result','preparing','copying','retrying') AND d.next_attempt_at<=? "
            "AND (d.lease_until IS NULL OR d.lease_until<?) "
            "AND (g.id IS NULL OR g.status NOT IN ('pending','running','verifying')) ORDER BY d.next_attempt_at,d.updated_at,d.ordinal LIMIT 1",
            (active_account.account_key() or '', shared_connection.base_url(), config.AUTH_ENABLED,
             active_account.active_uid() or config.DEFAULT_WORKER_ID, now, now)).fetchone()
        if row is None:
            return None
        row = dict(row)
        row['lease_token'] = uuid.uuid4().hex
        conn.execute('UPDATE generation_asset_destination SET lease_token=?,lease_until=?,state=?,updated_at=? WHERE id=?',
            (row['lease_token'], now + 600, 'copying' if row['state'] == 'copying' else 'preparing', now, row['id']))
    return row


def _settle(row, state, *, error=None, results=None):
    if config.READ_ONLY:
        return
    with db.get_connection() as conn:
        conn.execute("UPDATE generation_asset_destination SET state=?,last_error=?,results_json=COALESCE(?,results_json),"
            "attempts=attempts+?,next_attempt_at=?,lease_token=NULL,lease_until=NULL,updated_at=? WHERE id=? AND lease_token=?",
            (state, error, json.dumps(results) if results is not None else None, int(bool(error)),
             time.time() + (min(300, 2 ** min(row['attempts'] + 1, 9)) if error else 5),
             time.time(), row['id'], row['lease_token']))


def _results(row):
    _check(row)
    with db.get_connection() as conn:
        return [dict(item) for item in conn.execute(
            'SELECT type,file_path,source_url FROM asset WHERE generation_id=? ORDER BY rowid', (row['generation_id'],))]


def _register(row, cached_path, source_key):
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
            if existing:
                return existing
            receipt = asset_destination.register(conn, path=path, file_path=f'asset:imports|{path.name}',
                digest=digest.hexdigest(), size=size, media_type=kind, owner=row['owner_uid'], name=name, source='generation',
                destination={'kind': row['destination_kind'], 'project_name': row['project_name'],
                    'project_id': row['project_id'], 'root_path': row['root_path'], 'relative_dir': row['relative_dir']})
            saved = {'source_key': source_key, 'sha256': digest.hexdigest(), 'sync_id': receipt['sync_id']}
            results.append(saved)
            conn.execute('UPDATE generation_asset_destination SET results_json=? WHERE id=? AND lease_token=?',
                         (json.dumps(results), row['id'], row['lease_token']))
            return saved
    finally:
        temporary.unlink(missing_ok=True)


def _copy_status(row):
    _check(row)
    with db.get_connection() as conn:
        results = json.loads(conn.execute('SELECT results_json FROM generation_asset_destination WHERE id=?', (row['id'],)).fetchone()[0])
        states = [conn.execute('SELECT state FROM asset_destination_outbox WHERE sync_id=?', (item['sync_id'],)).fetchone() for item in results]
    if results and all(state and state[0] == 'ready' for state in states):
        return 'ready'
    if any(not state or state[0] in ('failed', 'skipped') for state in states):
        return 'failed'
    return 'copying'


async def process_one():
    if config.READ_ONLY:
        return False
    with db.pinned_share_operation():
        row = await to_thread_non_abandon(_claim)
        if row is None:
            return False
        try:
            if row['state'] == 'copying':
                state = await to_thread_non_abandon(_copy_status, row)
                await to_thread_non_abandon(_settle, row, state, error='asset_copy_failed' if state == 'failed' else None)
                return True
            if row['attempts'] >= 5:
                await to_thread_non_abandon(_settle, row, 'failed', error='asset_retry_limit')
                return True
            results = await to_thread_non_abandon(_results, row)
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
                if any(item['source_key'] == source_key for item in saved):
                    continue
                await to_thread_non_abandon(_check, row)
                cached = await media_cache.cache_url_result(result['file_path'])
                if not cached.path:
                    if cached.status in ('permanent', 'skipped'):
                        raise DestinationError('generation_media_unavailable', 404)
                    raise RuntimeError('generation_media_capacity' if cached.status == 'capacity' else 'generation_media_retry')
                saved.append(await to_thread_non_abandon(_register, row, cached.path, source_key))
            await to_thread_non_abandon(_settle, row, 'copying', results=saved)
        except DestinationError as exc:
            await to_thread_non_abandon(_settle, row, 'skipped' if str(exc) == 'generation_unavailable' else 'failed', error=str(exc))
        except (OSError, RuntimeError) as exc:
            code = 'generation_media_capacity' if str(exc) == 'generation_media_capacity' else 'generation_copy_retry'
            await to_thread_non_abandon(_settle, row, 'failed' if row['attempts'] + 1 >= 5 else 'retrying', error=code)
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
        item['ready'] = sum(bool(conn.execute("SELECT 1 FROM asset_destination_outbox WHERE sync_id=? AND state='ready'", (r['sync_id'],)).fetchone()) for r in results)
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
        for result in json.loads(stored[0]):
            conn.execute("UPDATE asset_destination_outbox SET state='queued',attempts=0,next_retry_at=0,lease_token=NULL,lease_until=NULL "
                         "WHERE sync_id=? AND state IN ('failed','retrying')", (result['sync_id'],))
        conn.execute("UPDATE generation_asset_destination SET state='waiting_result',attempts=0,next_attempt_at=0,last_error=NULL "
                     "WHERE id=? AND (lease_until IS NULL OR lease_until<?)", (row['id'], time.time()))
