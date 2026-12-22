"""Resolve 사용 클립의 계정별 식별과 완전한 읽기 반영."""
from __future__ import annotations

import os
from collections import Counter, defaultdict
from pathlib import Path
from time import monotonic

from .. import active_account, db
from ..repo import resolve_usage as records
from . import export_names, project_folders, shared_connection
from .path_safety import safe_join, unc_for_drive


def _path(raw):
    return Path(os.path.normpath(unc_for_drive(raw) or raw))


def _ledger_paths(paths, projects, current):
    found = defaultdict(set)
    paths = {raw: path for raw, path in paths.items() if "render" in (part.lower() for part in path.parts)}
    if not paths:
        return found
    for pid in projects:
        if not current():
            raise RuntimeError
        configured = project_folders.effective_root_path(pid)
        if not configured:
            continue
        base = _path(configured)
        expected = base if base.name.lower() == "render" else base / "Render"
        related = [(raw, path.relative_to(expected)) for raw, path in paths.items() if path.is_relative_to(expected)]
        if not related:
            continue
        state = project_folders.render_root_state(pid)
        if state.get("error") or not state.get("render_path"):
            raise OSError("렌더 폴더를 읽을 수 없습니다")
        root = Path(state["render_path"])
        groups = defaultdict(list)
        for raw, relative in related:
            if not current():
                raise RuntimeError
            if not relative.name or safe_join(root, relative) is None:
                raise OSError("원본 위치를 확인할 수 없습니다")
            folder = relative.parent
            if folder.name.lower() == project_folders.SHARED_SUBFOLDER:
                folder = folder.parent
            groups["" if folder == Path(".") else folder.as_posix()].append((raw, relative.name))
        for directory in (export_names.NAMES_DIR, export_names.NAMES2_DIR):
            if safe_join(root, Path(export_names.SYNC_DIR) / directory) is None:
                raise OSError("장부 위치를 확인할 수 없습니다")
        for folder, entries in groups.items():
            if not current():
                raise RuntimeError
            names = export_names.NameBook2(root, folder).confirmed_keys(pid)
            legacy = {}
            for raw, name in entries:
                keys = names.get(name.casefold())
                if not keys and (parsed := export_names.parse_numbered(name)):
                    kind = parsed[1]
                    if kind not in legacy:
                        legacy[kind] = export_names.NameBook(root, folder, kind).confirmed_keys()
                    keys = legacy[kind].get(name.casefold())
                if keys:
                    found[raw].add((pid, keys))
        root.stat()
    return found


def _lookup(items, paths, connection, request, current, remote, *, details=None):
    groups = [(item.get("job_id"), item.get("generation_id")) for item in items]
    groups.extend(aliases for matches in paths.values() for _, aliases in matches)
    ids = {key for group in groups for key in group if key}
    rows = defaultdict(set)

    def add(row, target):
        key = row.get("job_id") or row["id"]
        for alias in (row["id"], row.get("job_id")):
            if alias:
                target[alias].add((row["project_id"], key))

    local = records.local_rows(sorted(ids))
    for row in local:
        add(row, rows)
    origin, token = connection
    if request:
        missing = sorted({key for group in groups if not any(k in rows or k in remote for k in group)
                          for key in group if key})
        if missing and not token:
            raise RuntimeError("공유 항목을 확인하려면 로그인이 필요합니다")
        for start in range(0, len(missing), 500):
            batch = missing[start:start + 500]
            if not current():
                return None
            status, reply = request("POST", origin + "/api/generations/batch", token=token,
                                    body={"gen_ids": batch, "authority": "team"}, timeout=15)
            if (status != 200 or not isinstance(reply, dict) or reply.get("authority") != "team"
                    or not isinstance(reply.get("items"), dict) or reply.get("unavailable")
                    or not isinstance(reply.get("missing", []), list)):
                raise RuntimeError
            found = defaultdict(set)
            for key in batch:
                row = reply["items"].get(key)
                if row is None and key in reply.get("missing", []):
                    continue
                if (not isinstance(row, dict) or not row.get("id") or not row.get("shared") or row.get("deleted")
                        or key not in (row["id"], row.get("job_id"))):
                    raise RuntimeError
                add(row, found)
                if details is not None:
                    details[row.get("job_id") or row["id"]] = row
            if not current():
                return None
            remote.update(found)
        for key in ids:
            if key in remote and key not in rows:
                rows[key] = remote[key]
    return rows, {row["id"] for row in local}


def _identify(item, paths, rows, projects, local_ids, team):
    gen = item.get("generation_id")
    job = None if gen in local_ids else item.get("job_id")
    candidates = set()
    for alias in (job, gen):
        matches = rows.get(alias)
        if matches:
            candidates.update(matches)
            break
    for project, aliases in paths.get(item["file_path"], ()):
        mapped = {pair for alias in aliases for pair in rows.get(alias, ())}
        if not mapped and gen in local_ids and item.get("job_id") in aliases:
            continue
        if not mapped and team:
            return None
        candidates.update(mapped or {(project, aliases[0])})
    if len(candidates) != 1:
        return None
    pair = candidates.pop()
    if job and job != pair[1]:
        return None
    if pair[0] in projects:
        return pair
    return None


def identify_clips(items, projects, connection, request, current):
    paths = _ledger_paths({item["file_path"]: _path(item["file_path"]) for item in items if item["file_path"]},
                          projects, current)
    details = {}
    rows, local_ids = _lookup(items, paths, connection, request, current, {}, details=details)
    pairs = [_identify(item, paths, rows, projects, local_ids, request is not None) for item in items]
    return pairs, details


# 줄어든 결과를 지우려면 같은 결과를 이만큼 떨어져 두 번 읽어야 한다. 작업자의 정기 간격 3초보다 시계 눈금 차이만큼 짧다.
_REPEAT_SECONDS = 2.9


def _returned(monitor, data):
    """이번 기록이 도는 사이 온 새 읽기에 이번 결과에 없는 항목이 있거나, 확인을 처음부터 다시 세라는 표시가 있는가.
    그냥 같은 감소면 미루지 않는다 — 기록이 늘 늦으면 끝내 못 지운다."""
    waiting = monitor._usage_next  # _usage_lost 보다 먼저 읽는다(감시기는 덮기 전에 _usage_lost 에 넣는다)
    count = lambda result: Counter(repr(item) for item in result["items"] if not item.get("removed"))
    return any(skipped or count(later) - count(data) for later, _, skipped, _ in [*monitor._usage_lost, *([waiting] if waiting else [])]
               if later["resolve_project_id"] == data["resolve_project_id"])


class UsageRecorder:
    def __init__(self):
        self.context = None
        self.publisher = None
        self.projects = None
        self.paths = {}
        self.pending = {}
        self.remote = {}
        self.last = None
        self.last_succeeded = False
        self.refresh_at = 0.0
        self.retry_at = 0.0

    def record(self, data, epoch, monitor, read):
        """read = (읽기 시작, 읽기 끝)."""
        interrupted = False
        # 끝까지 기록하지 못한 읽기가 끼면 처음부터 다시 센다 — 먼저 꺼내고, 다시 확인할 것만 넣는다.
        pending = self.pending.pop(data["resolve_project_id"], None)

        def current():
            nonlocal interrupted
            interrupted = monitor._stopping or epoch != monitor._usage_epoch()
            return not interrupted

        operation = db.capture_share_operation()
        key, uid = monitor._active_account_identity()
        if not key or not current():
            return None
        try:
            with db.pinned_share_operation(operation):
                connection = shared_connection.stored_connection()
                request = monitor._usage_request
                context = (epoch[1:], key, uid, connection, request is not None)
                if context != self.context:
                    self.projects = None
                    self.refresh_at = 0.0
                    self.last = None
                    self.context = context
                now = monotonic()
                if (data == self.last and now < self.retry_at
                        and not (self.last_succeeded and self.publisher
                                 and self.publisher.needs_handoff(data["resolve_project_id"]))):
                    if self.publisher:
                        self.publisher.tick(monitor, context)
                    return None
                if now >= self.refresh_at:
                    self.remote.clear()
                    self.refresh_at = now + 60
                # 실패도 같은 읽기만 미루고, 성공하면 편집이 계속돼도 정기 재확인을 늦추지 않는다.
                self.last = data
                self.last_succeeded = False
                self.retry_at = now + 60
                account, account_uid, projects, scope = monitor._active_account_projects()
                if (account, account_uid) != (key, uid) or not current():
                    self.last = None
                    return None
                projects = frozenset(projects)
                if projects != self.projects:
                    self.paths.clear()
                    self.pending.clear()
                    pending = None
                    self.remote.clear()
                    self.projects = projects
                rid, items = data["resolve_project_id"], data["items"]
                raw_paths = {item["file_path"] for item in items if item["file_path"]}
                missing = {raw: _path(raw) for raw in raw_paths if raw not in self.paths}
                if missing:
                    found = _ledger_paths(missing, projects, current)
                    if not current():
                        self.last = None
                        return None
                    self.paths.update(found)
                paths = {raw: self.paths[raw] for raw in raw_paths if raw in self.paths}
                result = _lookup(items, paths, connection, request, current, self.remote)
                if result is None:
                    self.last = None
                    return None
                rows, local_ids = result
                pairs = [_identify(item, paths, rows, projects, local_ids, request is not None) for item in items]
                keys = {pair for item, pair in zip(items, pairs) if pair and not item.get("removed")}
                unknown = [item for item, pair in zip(items, pairs) if pair is None and not item.get("removed")]
                # 작업자가 뺀 것을 확인한 결과물. 다른 감소를 확인하는 중이거나 새 읽기가 기다리면 천천히 지우고, 그 새 읽기에 다시 놓은 것이 있으면(None) 지우지 않는다.
                gone = {pair[1] for item, pair in zip(items, pairs) if pair and item.get("removed") and not pending}
                removed = lambda: None if _returned(monitor, data) else set() if monitor._usage_next else gone
                candidate = (data["name"], keys, unknown)  # 못 알아본 항목은 수가 같아도 다른 것이면 다시 센다 — 되돌린 것일 수 있다
                started, finished = read
                # 앞당긴 읽기가 잇달아 와도 처음 본 시각부터 잰다.
                first = pending[1] if pending and pending[0] == candidate else finished
            with active_account.transition_lock:
                if (not current() or monitor._active_account_identity() != (key, uid)
                        or connection != shared_connection.stored_connection()):
                    self.last = None
                    return None
                with db.pinned_share_operation(operation):
                    status = records.replace(rid, data["name"], keys, len(unknown), started - first >= _REPEAT_SECONDS, current, removed)
        except Exception:
            if interrupted or not current():
                self.last = None
            raise
        if status == "confirm":
            self.pending[rid] = candidate, first
            self.last = None
            return None
        self.last_succeeded = True
        self.retry_at = self.refresh_at
        if self.publisher and connection[1]:
            self.publisher.tick(monitor, context, rid, keys, changed=status == "changed")
        return {"account_uid": scope} if status == "changed" else None
