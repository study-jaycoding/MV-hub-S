"""Local graph boards: optimistic revisions and lossless identity remapping."""

import json
import math
import re
import uuid

from ..db import get_connection
from .restore_generation import database_generation, require_restore_generation

MAX_BYTES = 512 * 1024
MAX_ITEMS = 500
MAX_GROUPS = 50
_WHERE = 'owner_uid=? AND workspace_id=? AND project=? AND dir=? AND view=?'


def _finite(value):
    try:
        return type(value) in (int, float) and math.isfinite(value)
    except OverflowError:
        return False


def validate_shape(data):
    """SceneCard essentials only; optional/future fields survive unchanged."""
    if not isinstance(data, dict) or type(data.get('v')) is not int or data['v'] != 1 or not isinstance(data.get('items'), list):
        raise ValueError('invalid_graph_notes')
    groups = data.get('groups', [])
    members = data.get('members', {})
    if not isinstance(groups, list) or not isinstance(members, dict):
        raise ValueError('invalid_graph_note_group')
    group_ids = set()
    for group in groups:
        if not isinstance(group, dict):
            raise ValueError('invalid_graph_note_group')
        gid, name, color = (group.get(k) for k in ('id', 'name', 'color'))
        if (not isinstance(gid, str) or not 1 <= len(gid) <= 200 or gid in group_ids
                or not isinstance(name, str) or not 1 <= len(name.strip()) <= 40
                or not isinstance(color, str) or not re.fullmatch(r'#[0-9a-fA-F]{6}', color)):
            raise ValueError('invalid_graph_note_group')
        group_ids.add(gid)
    if any(not isinstance(key, str) or not 1 <= len(key) <= 1000
           or not isinstance(gid, str) or gid not in group_ids for key, gid in members.items()):
        raise ValueError('invalid_graph_note_group')
    ids = set()
    for item in data['items']:
        if not isinstance(item, dict):
            raise ValueError('invalid_graph_note')
        sid = item.get('id')
        if not isinstance(sid, str) or len(sid) > 200 or sid in ids:
            raise ValueError('invalid_graph_note_id')
        ids.add(sid)
        kind = item.get('kind')
        if kind not in ('memo', 'head', 'table', 'stroke'):
            raise ValueError('invalid_graph_note_kind')
        if not all(_finite(item.get(k)) for k in ('x', 'y')) or any(k in item and not _finite(item[k]) for k in ('w', 'h')):
            raise ValueError('invalid_graph_note_geometry')
        if kind in ('memo', 'head') and not isinstance(item.get('text'), str):
            raise ValueError('invalid_graph_note_text')
        if kind == 'stroke':
            stroke = item.get('stroke')
            if not isinstance(stroke, dict) or not _finite(stroke.get('width')):
                raise ValueError('invalid_graph_note_stroke')
            points = stroke.get('points')
            if not isinstance(points, list) or len(points) < 4 or len(points) % 2 or not all(_finite(p) for p in points):
                raise ValueError('invalid_graph_note_stroke')
        if kind == 'table':
            table = item.get('table')
            if not isinstance(table, dict) or any(not isinstance(table.get(k), list) or not table[k] or not all(_finite(n) for n in table[k]) for k in ('cols', 'rows')):
                raise ValueError('invalid_graph_note_table')
            cells = table.get('cells')
            if not isinstance(cells, list) or len(cells) != len(table['rows']) or any(not isinstance(row, list) or len(row) != len(table['cols']) or not all(isinstance(cell, str) for cell in row) for row in cells):
                raise ValueError('invalid_graph_note_table')


def encode(data):
    return json.dumps(data, ensure_ascii=False, allow_nan=False, separators=(',', ':'))


def decode(raw):
    data = json.loads(raw)
    validate_shape(data)
    # Reject non-JSON numbers and invalid Unicode, including unknown optional fields.
    encode(data).encode('utf-8')
    return data


def exceeds_limits(data, raw):
    return len(data['items']) > MAX_ITEMS or len(data.get('groups', [])) > MAX_GROUPS or len(raw.encode('utf-8')) > MAX_BYTES


def _snapshot(row):
    if row is None:
        return {'data': {'v': 1, 'items': []}, 'revision': None}
    result = {'revision': row['revision']}
    try:
        data = decode(row['data'])
        result.update(data=data, over_limit=exceeds_limits(data, row['data']))
    except (ValueError, TypeError, OverflowError, RecursionError):
        result['corrupt'] = True
    return result


class RevisionConflict(Exception):
    def __init__(self, current):
        self.detail = {'code': 'revision_conflict', **current}
        super().__init__('revision_conflict')


def get_notes(owner, workspace_id, project, dir, view):
    with get_connection() as conn:
        conn.execute('BEGIN')
        row = conn.execute(f'SELECT * FROM asset_graph_note WHERE {_WHERE}', (owner, workspace_id, project, dir, view)).fetchone()
        return {**_snapshot(row), 'restore_generation': database_generation(conn)}


def put_notes(owner, workspace_id, project, dir, view, data, base_revision, restore_generation):
    validate_shape(data)
    try:
        raw = encode(data)
        too_large = exceeds_limits(data, raw)
    except (ValueError, TypeError, OverflowError, RecursionError) as exc:
        raise ValueError('invalid_graph_notes') from exc
    if too_large:
        raise ValueError('graph_notes_limit_exceeded')
    key = (owner, workspace_id, project, dir, view)
    with get_connection() as conn:
        conn.execute('BEGIN IMMEDIATE')
        generation = require_restore_generation(conn, restore_generation)
        row = conn.execute(f'SELECT * FROM asset_graph_note WHERE {_WHERE}', key).fetchone()
        revision = row['revision'] if row else None
        if base_revision != revision:
            raise RevisionConflict({**_snapshot(row), 'restore_generation': generation})
        revision = (revision or 0) + 1
        conn.execute('INSERT INTO asset_graph_note(owner_uid,workspace_id,project,dir,view,data,revision) VALUES(?,?,?,?,?,?,?) '
                     'ON CONFLICT(owner_uid,workspace_id,project,dir,view) DO UPDATE SET '
                     "data=excluded.data,revision=excluded.revision,updated_at=datetime('now')", (*key, raw, revision))
        return {'revision': revision}


def owner_for(key):
    """노트 주인 — 노트 읽기·쓰기, 서버 이름 바꾸기 반영, 첫 uid 학습이 같은 규칙을 쓴다(따로 재면 어긋난다)."""
    from .. import active_account, config, repo  # 지연 import — repo 패키지가 이 모듈을 싣는다(시험의 repo.get_my_uid 바꿔치기도 먹는다)
    return repo.get_my_uid() or active_account.active_uid() or (f'acct:{key}' if key else config.DEFAULT_WORKER_ID)


def adopt(old, new):
    """주인 신원이 바뀌면(첫 uid 학습) 옛 주인의 노트를 새 주인에게 합친다 — 같으면 아무것도 안 한다."""
    if old == new:
        return 0
    with get_connection() as conn:
        conn.execute('BEGIN IMMEDIATE')
        return remap(conn, old, new)


def remap(conn, old, new):
    """Caller owns the transaction. Unreadable collisions stay recoverable in place."""
    moved = 0
    for row in conn.execute('SELECT * FROM asset_graph_note WHERE owner_uid=?', (old,)).fetchall():
        key = tuple(row[k] for k in ('workspace_id', 'project', 'dir', 'view'))
        current = conn.execute(f'SELECT * FROM asset_graph_note WHERE {_WHERE}', (new, *key)).fetchone()
        if current is None:
            conn.execute(f'UPDATE asset_graph_note SET owner_uid=? WHERE {_WHERE}', (new, old, *key))
        else:
            try:
                source, target = decode(row['data']), decode(current['data'])
                by_id = {item['id']: item for item in target['items']}
                reserved = set(by_id) | {item['id'] for item in source['items']}
                for item in source['items']:
                    existing = by_id.get(item['id'])
                    if existing == item:
                        continue
                    if existing is not None:
                        sid = uuid.uuid4().hex
                        while sid in reserved:
                            sid = uuid.uuid4().hex
                        reserved.add(sid)
                        item = {**item, 'id': sid}
                    target['items'].append(item)
                if 'groups' in source or 'groups' in target:
                    groups = target.setdefault('groups', [])
                    by_group = {group['id']: group for group in groups}
                    reserved_groups = set(by_group) | {group['id'] for group in source.get('groups', [])}
                    remapped = {}
                    for group in source.get('groups', []):
                        gid = group['id']
                        existing = by_group.get(gid)
                        if existing == group:
                            continue
                        if existing is not None:
                            new_id = uuid.uuid4().hex
                            while new_id in reserved_groups:
                                new_id = uuid.uuid4().hex
                            reserved_groups.add(new_id)
                            remapped[gid] = new_id
                            group = {**group, 'id': new_id}
                        groups.append(group)
                    if 'members' in source or 'members' in target:
                        target['members'] = {**{key: remapped.get(gid, gid) for key, gid in source.get('members', {}).items()},
                                             **target.get('members', {})}
                elif 'members' in source:
                    target.setdefault('members', source['members'])
                validate_shape(target)
                raw = encode(target)
            except (ValueError, TypeError, OverflowError, RecursionError):
                continue
            conn.execute(f"UPDATE asset_graph_note SET data=?,revision=?,updated_at=datetime('now') WHERE {_WHERE}",
                         (raw, max(row['revision'], current['revision']) + 1, new, *key))
            conn.execute(f'DELETE FROM asset_graph_note WHERE {_WHERE}', (old, *key))
        moved += 1
    return moved
