"""Private display schemas only; never used to validate or submit a workflow."""
import hashlib
import itertools
import json
import re
import threading
from urllib.parse import urlsplit

from ..db import get_connection

PREFIX = 'comfy_display_metadata:'
MAX_BYTES = 32 * 1024 * 1024
_lock = threading.Lock()
_sequence_lock = threading.Lock()
_sequence = itertools.count(1)
_applied: dict[tuple[str, str], tuple[float | None, int]] = {}
_SECRET = re.compile(r'(^|_)(api_key|token|password|secret|authorization|cookie|credentials?)(_|$)', re.I)


def scope_key(db_path, pin, settings, target, hub_key):
    url = urlsplit(target.get('base', ''))
    port = url.port
    if port == {'http': 80, 'https': 443}.get(url.scheme.lower()):
        port = None
    credential = hashlib.sha256(str(settings.get('comfy_api_key') or '').encode()).hexdigest()
    identity = [str(db_path.resolve()).casefold(), hub_key, pin, settings.get('comfy_target', 'local'),
                (url.scheme.lower(), url.hostname, port, url.path.rstrip('/'), url.query, target.get('prefix', '')),
                settings.get('comfy_key_source'), credential]
    return hashlib.sha256(json.dumps(identity, ensure_ascii=True).encode()).hexdigest()


def begin_request(scope):
    with _sequence_lock:
        return next(_sequence)


def _definitions(definitions):
    result = []
    for definition in definitions:
        if _SECRET.search(definition['field']):
            continue
        item = {key: definition[key] for key in ('field', 'type', 'required', 'forceInput', 'widget', 'upload', 'min', 'max', 'step', 'multiline') if key in definition}
        if not definition.get('upload'):
            if 'choices' in definition:
                item['choices'] = definition['choices']
            if 'options' in definition:
                item['options'] = [{'key': option['key'], 'inputs': _definitions(option['inputs'])} for option in definition['options']]
        if 'autogrow' in definition:
            item['autogrow'] = {key: definition['autogrow'][key] for key in ('names', 'min', 'type', 'template_required', 'injectable')}
        result.append(item)
    return result


def display_schema(meta):
    definitions = _definitions(meta['input_definitions'])
    return {'input_definitions': definitions,
            'input_types': {key: value for key, value in meta['input_types'].items() if not any(_SECRET.search(part) for part in key.split('.'))},
            'outputs': [{key: output[key] for key in ('index', 'name', 'type')} for output in meta['outputs']]}


def recall(db_path, scope):
    with get_connection(db_path) as conn:
        row = conn.execute('SELECT value FROM app_setting WHERE key=?', (PREFIX + scope,)).fetchone()
        return json.loads(row[0]) if row else {}


def remember(db_path, scope, sequence, metadata, checked_at):
    """Merge per-class observations; unchanged schemas still advance the in-process clock."""
    if not any(not meta.get('incomplete') and 'input_definitions' in meta for meta in metadata.values()):
        return recall(db_path, scope)
    with _lock, get_connection(db_path) as conn:
        conn.execute('BEGIN IMMEDIATE')
        row = conn.execute('SELECT value FROM app_setting WHERE key=?', (PREFIX + scope,)).fetchone()
        previous = json.loads(row[0]) if row else {}
        merged = dict(previous)
        for class_type, meta in metadata.items():
            if meta.get('incomplete') or 'input_definitions' not in meta:
                continue
            prior_time, prior_sequence = _applied.get((scope, class_type), (previous.get(class_type, {}).get('checked_at'), 0))
            if (checked_at is not None and prior_time is not None and checked_at < prior_time
                    or (checked_at is None or prior_time is None or checked_at == prior_time) and sequence < prior_sequence):
                continue
            schema = display_schema(meta)
            _applied[scope, class_type] = (checked_at if checked_at is not None else prior_time, sequence)
            if previous.get(class_type, {}).get('metadata') != schema:
                merged[class_type] = {'metadata': schema, 'checked_at': checked_at}
        if merged != previous:
            raw = json.dumps(merged, ensure_ascii=True, separators=(',', ':'))
            used = conn.execute("SELECT COALESCE(SUM(length(CAST(key AS BLOB))+length(CAST(value AS BLOB))),0) FROM app_setting WHERE key GLOB ? AND key<>?", (PREFIX + '*', PREFIX + scope)).fetchone()[0]
            if used + len(raw.encode()) + len(PREFIX + scope) <= MAX_BYTES:
                conn.execute('INSERT INTO app_setting(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', (PREFIX + scope, raw))
                return merged
        return previous
