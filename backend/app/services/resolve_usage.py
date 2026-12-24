"""Resolve 사용 클립의 계정별 식별과 완전한 읽기 반영."""
from __future__ import annotations

import os
import re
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


def unidentified_edit_cuts(item, folders):
    """허브 단서가 없으면 빈 집합, 컷도 특정할 수 없는 허브 클립이면 None."""
    path = Path(item["file_path"])
    names = {path.name.casefold(), str(item.get("clip_name") or "").casefold()}
    named = set()
    marked = item.get("marked") or item.get("generation_id") or item.get("job_id")
    for name in names:
        # 번호 이름 v1·v2, 다운로드 임시 이름, 옛 저장(UUID 앞 12자)·다빈치 보내기(해시 앞 12자).
        numbered = export_names.parse_numbered(name)
        stem = Path(name).stem
        legacy = re.fullmatch(r"(.+)_(?:[0-9a-f]{8}-[0-9a-f]{3}|[0-9a-f]{12})", stem)
        v2 = re.fullmatch(r"(?:(.+)_)?(?:work|share|fin|davinci)_.+_(?:\d{3,}|x[0-9a-f]{8})", stem)
        if not (numbered or legacy or v2):
            continue
        marked = True
        for folder in folders:
            base = export_names.name_base(folder).casefold()
            if (numbered and numbered[0] == base
                    or legacy and legacy[1] == Path(folder).name.casefold()
                    or v2 and export_names.parse_v2(re.sub(r"_x[0-9a-f]{8}$", "_001", stem), folder)):
                named.add(folder)
    if not marked:
        return set()
    parent = path.parent
    if parent.name.casefold() == project_folders.SHARED_SUBFOLDER:
        parent = parent.parent
    # Render 아래의 경로는 이번에 교체할 컷 밖이라도 그 컷으로 한정한다.
    # 이름과 경로가 서로 다른 컷을 가리키면 양쪽을 보호한다.
    parts = [part.casefold() for part in parent.parts]
    if "render" in parts and ".." not in parts:
        relative = parts[parts.index("render") + 1:]
        if relative:
            named.add("/".join(relative))
    for folder in folders:
        tail = Path(folder)
        if any(Path(*root.parts[-len(tail.parts):]) == tail for root in (parent, path.parent)):
            named.add(folder)
    return named or None


def identify_clips(items, projects, connection, request, current):
    paths = _ledger_paths({item["file_path"]: _path(item["file_path"]) for item in items if item["file_path"]},
                          projects, current)
    details = {}
    rows, local_ids = _lookup(items, paths, connection, request, current, {}, details=details)
    pairs = [_identify(item, paths, rows, projects, local_ids, request is not None) for item in items]
    unresolved = [dict(item, marked=True) if paths.get(item["file_path"]) else item
                  for item, pair in zip(items, pairs) if not pair]
    return pairs, details, unresolved


def identify_quick(items, epoch, monitor):
    """먼저 알린 클립의 (결과물 목록, 알릴 계정). 그사이 계정·연결이 바뀌었으면 None."""
    def current():
        return not monitor._stopping and epoch == monitor._usage_epoch()

    identity = monitor._active_account_identity()
    if not identity[0] or not current():
        return None
    with db.pinned_share_operation(db.capture_share_operation()):
        connection = shared_connection.stored_connection()
        account, uid, projects, scope = monitor._active_account_projects()
        if (account, uid) != identity:
            return None
        pairs, _, _ = identify_clips(items, frozenset(projects), connection, monitor._usage_request, current)
    if not current() or monitor._active_account_identity() != identity or connection != shared_connection.stored_connection():
        return None
    return pairs, scope


class QuickMarks:
    """전체 읽기가 확정하기 전까지 화면에만 얹는 표시. 이벤트 루프에서만 고치고, 다른 스레드는 view 만 읽는다."""

    def __init__(self):
        self.turn, self.view = 0, None
        self.reset()

    def reset(self, rid=None, context=None):
        self.turn += 1  # 다른 프로젝트에 다녀온 사이 늦게 끝난 찾기를 버리게
        self.rid, self.context = rid, context
        self.clips = {}  # 클립 ID → (결과물, 항목, 쓰는지, 읽은 시각)
        self.full = None  # 마지막으로 처리한 전체 읽기 (시작, 확정했는지, 결과물 → 항목 수)
        self.view = None

    def add(self, items, pairs, at):
        for item, pair in zip(items, pairs):
            if pair:
                row = {key: value for key, value in item.items() if key not in ("clip", "used")}
                self.clips[item["clip"]] = pair, repr(sorted(row.items())), item["used"], at
        return self._refresh()

    def settle(self, rid, started, settled, rows):
        """rows = 전체 읽기의 [(항목, 결과물)]. settled = 이 읽기가 기록과 같아졌는지(아니면 줄어든 것을 확인하는 중)."""
        if rid != self.rid:
            return False
        full = defaultdict(Counter)
        for item, pair in rows:
            if pair:
                full[pair][repr(sorted(item.items()))] += 1
        self.full = started, settled, full
        return self._refresh()

    def _refresh(self):
        started, settled, full = self.full or (float("-inf"), True, None)
        # 전체 읽기보다 먼저 본 것은 버린다. 아직 기록하지 않은 읽기면 그것과 같은 표시는 남긴다.
        self.clips = {clip: row for clip, row in self.clips.items()
                      if row[3] >= started or not settled and row[2] == (row[0] in full)}
        on = {row[0] for row in self.clips.values() if row[2]}
        gone = defaultdict(Counter)
        for pair, item, used, _ in self.clips.values():
            if not used and pair not in on:
                gone[pair][item] += 1
        # 이름표나 경로가 같은 다른 클립은 작업자가 거른다. 여기서는 이름표가 달라도 같은 결과물인 것이 전체 읽기에 남는지 본다.
        off = {pair for pair, items in gone.items() if full is not None and not full.get(pair, Counter()) - items}
        before, self.view = self.view, (self.context, self.rid, frozenset(on), frozenset(off)) if on or off else None
        return self.view != before


# 줄어든 결과를 지우려면 같은 결과를 이만큼 떨어져 두 번 읽어야 한다. 작업자의 정기 간격 3초보다 시계 눈금 차이만큼 짧다.
_REPEAT_SECONDS = 2.9


def _returned(later, data):
    """기다리는 새 읽기에 이번 결과에 없는 항목이 있거나, 확인을 처음부터 다시 세라는 표시가 있는가(그사이 덮인 다른 결과도 이 표시를 남긴다).
    그냥 같은 감소면 미루지 않는다 — 기록이 늘 늦으면 끝내 못 지운다."""
    count = lambda result: Counter(repr(item) for item in result["items"] if not item.get("removed"))
    return later[2] or bool(count(later[0]) - count(data))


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
        self.outcome = None  # 방금 처리한 읽기 (확정했는지, [(항목, 결과물)], 알릴 계정). 처리하지 못했으면 None
        self.refresh_at = 0.0
        self.retry_at = 0.0

    def record(self, data, epoch, monitor, read):
        """read = (읽기 시작, 읽기 끝)."""
        interrupted = False
        outcome, self.outcome = self.outcome, None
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
                # 성공한 읽기를 되풀이할 때는 그 결과(outcome)도 있어야 한다 — 앞 호출이 도중에 끝나 잃었으면 다시 처리한다.
                if (data == self.last and now < self.retry_at and (outcome or not self.last_succeeded)
                        and not (self.last_succeeded and self.publisher
                                 and self.publisher.needs_handoff(data["resolve_project_id"]))):
                    if self.publisher:
                        self.publisher.tick(monitor, context)
                    if self.last_succeeded:
                        self.outcome = outcome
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

                def removed():
                    later = monitor._usage_waiting.get(rid)
                    return gone if not later else None if _returned(later, data) else set()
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
        self.outcome = status != "confirm", [(item, pair) for item, pair in zip(items, pairs) if not item.get("removed")], scope
        if status == "confirm":
            self.pending[rid] = candidate, first
            self.last = None
            return None
        self.last_succeeded = True
        self.retry_at = self.refresh_at
        if self.publisher and connection[1]:
            self.publisher.tick(monitor, context, rid, keys, changed=status == "changed")
        return {"account_uid": scope} if status == "changed" else None
