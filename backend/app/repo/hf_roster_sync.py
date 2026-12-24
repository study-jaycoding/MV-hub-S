"""서브 워크스페이스의 힉스필드 명단 맞춤. 외부 조회 없이 한 DB 스냅샷에서 결정한다."""
from __future__ import annotations

import hashlib
import json
import re
import uuid
from datetime import datetime, timezone

from ..db import get_connection
from ..emailnorm import norm_email
from . import manage_credit_plan as credit
from .event_journal import _record_audit_event, account_target, safe_identity
from .manage_schema import _ensure_schema
from .workspace_console import _require_registered

_LABEL = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
_EMAIL = re.compile(rf"[a-z0-9!#$%&'*+/=?^_\x60{{|}}~.-]+@{_LABEL}(?:\.{_LABEL})+")
_NO_GROUP = {"-", "—", "–", "?", "none", "null", "undefined", "unknown", "n/a", "no group",
             "no user group", "ungrouped", "unassigned", "그룹 없음", "미배정", "없음"}


def valid_member_email(email: str) -> bool:
    """로컬 해석과 서버 저장에서 정규화한 이메일에 같은 기준을 적용한다."""
    local = email.partition("@")[0]
    return (len(email) <= 254 and len(local) <= 64 and not local.startswith(".") and not local.endswith(".")
            and ".." not in local and _EMAIL.fullmatch(email) is not None)


def _validate_members(rows) -> dict[str, dict]:
    if not isinstance(rows, list) or not 1 <= len(rows) <= 500:
        raise ValueError("힉스필드 명단은 1~500명이어야 합니다")
    people = {}
    names = {}
    for row in rows:
        if not isinstance(row, dict) or not isinstance(row.get("email"), str):
            raise ValueError("참가자 이메일이 필요합니다")
        email = norm_email(row["email"])
        if not valid_member_email(email):
            raise ValueError("참가자 이메일 형식이 올바르지 않습니다")
        if email in people:
            raise ValueError("참가자 이메일이 겹칩니다")
        role, status = row.get("hf_role"), row.get("hf_status")
        if role not in ("Owner", "Admin", "Member") or status not in ("active", "pending"):
            raise ValueError("힉스필드 역할 또는 초대 상태를 확인해 주세요")
        if "group_name" not in row:
            raise ValueError("그룹이 없으면 group_name에 null을 보내 주세요")
        name = row["group_name"]
        if name is not None:
            if not isinstance(name, str) or not 1 <= len(name.strip()) <= 64 or not name.isprintable():
                raise ValueError("그룹 이름은 1~64자로 적어 주세요")
            name = name.strip()
            key = name.casefold()
            if key in _NO_GROUP:
                raise ValueError("그룹이 없으면 group_name에 null을 보내 주세요")
            if names.setdefault(key, name) != name:
                raise ValueError("대소문자만 다른 그룹 이름이 겹칩니다")
        people[email] = {"hf_role": role, "hf_status": status, "hf_group": name}
    return people


def _fingerprint(ws, revision, kind, targets):
    data = json.dumps([ws, revision, kind, targets], sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(data.encode()).hexdigest()


def _match_groups(ws, revision, groups, people, complete, group_map, mapping_fingerprint):
    """같은 이름은 자동 대조한다. 이름이 양쪽에 남으면 선택 전에는 그 대상만 건너뛴다."""
    mv = {g["name"].strip().casefold(): g for g in groups}
    if len(mv) != len(groups):
        raise ValueError("워크스페이스 그룹 이름이 겹칩니다")
    by_name = {}
    for email, row in sorted(people.items()):
        if row["hf_group"]:
            by_name.setdefault(row["hf_group"], []).append(email)
    hf_keys = {name.casefold() for name in by_name}
    missing = {name: by_name[name] for name in sorted(by_name) if name.casefold() not in mv}
    candidates = [{"id": g["id"], "name": g["name"]} for key, g in mv.items() if key not in hf_keys]
    mapping = {"groups": missing, "candidates": candidates} if missing and candidates else None
    choices = {}
    if group_map:
        ids = [gid for gid in group_map.values() if gid is not None]
        if len(ids) != len(set(ids)) or not set(ids) <= {c["id"] for c in candidates}:
            raise ValueError("이 공간의 짝이 없는 그룹을 한 번씩만 선택해 주세요")
        keys = {name.strip().casefold() for name in group_map}
        if len(keys) != len(group_map) or keys & mv.keys():
            raise ValueError("짝을 정할 그룹 이름이 겹칩니다")
        if mapping and complete and mapping_fingerprint == _fingerprint(ws, revision, "mapping", mapping):
            if group_map.keys() != missing.keys():
                raise ValueError("힉스필드 그룹마다 기존 그룹 또는 새 그룹을 선택해 주세요")
            choices = group_map
            mapping = None
    renamed = {gid: name for name, gid in choices.items() if gid is not None}
    new_names = [] if mapping else [name for name in missing if choices.get(name) is None]
    return mapping, renamed, new_names


def _bulk_hide(absent_count, visible_count):
    return absent_count > 5 or 10 * absent_count > 3 * visible_count


def calculate_diff(*, ws, revision, groups, assigned, quotas, visible, hf, people, complete,
                   confirm, group_map, mapping_fingerprint, pending_bulk=None):
    """순수 계산. 생성할 그룹은 이름으로만 가리키고 실제 id와 시각은 저장할 때 정한다."""
    mapping, renamed, new_names = _match_groups(
        ws, revision, groups, people, complete, group_map, mapping_fingerprint,
    )
    by_id = {g["id"]: dict(g, name=renamed.get(g["id"], g["name"])) for g in groups}
    by_name = {g["name"].strip().casefold(): g for g in by_id.values()}
    by_name.update({name.casefold(): {"name": name} for name in new_names})
    hidden = {e for e, row in hf.items() if row["hidden_at"] is not None}
    absent = visible - people.keys() if complete else set()
    # 부분 적용으로 새 사람이 들어오면 다음 요청의 분모가 커진다. 같은 보류 건을 자동 승인하지 않는다.
    bulk = (_bulk_hide(len(absent), len(visible)) or "bulk_hide" in confirm
            or pending_bulk == _fingerprint(ws, revision, "absent", sorted(absent)))
    restored = sorted(hidden & people.keys())
    added = people.keys() - visible - hidden
    actions = []
    risks = {}
    for email in sorted(people.keys() | absent):
        hide = email in absent
        name = None if hide else people[email]["hf_group"]
        if name and mapping and name in mapping["groups"]:
            continue
        old = by_id.get(assigned.get(email), {})
        new = by_name[name.casefold()] if name else {}
        if not hide and old.get("name") == new.get("name"):
            continue
        kinds = []
        if hide and bulk:
            kinds.append("bulk_hide")
        old_allowed = set(old.get("allowed_models") or [])
        new_allowed = set(new.get("allowed_models") or [])
        if old_allowed and (not new_allowed or not new_allowed.issubset(old_allowed)):
            kinds.append("model_release")
        if not new and email in quotas:
            kinds.append("quota_loss")
        if not complete and (not new or kinds):
            continue
        action = {"email": email, "before": old.get("name"), "after": new.get("name"), "hide": hide}
        if "quota_loss" in kinds:
            action["quota"] = quotas[email]
        actions.append((action, kinds))
        for kind in kinds:
            risks.setdefault(kind, []).append(action)

    approved = {kind for kind, targets in risks.items()
                if confirm.get(kind) == _fingerprint(ws, revision, kind, targets)}
    changes, hides, pending = [], [], {}
    for action, kinds in actions:
        if any(kind not in approved for kind in kinds):
            # 한 사람이 여러 조건에 걸리면 같은 요청에서 모두 승인해야 한다.
            for kind in kinds:
                pending.setdefault(kind, []).append(action)
            continue
        if action["hide"]:
            hides.append(action["email"])
        if action["before"] != action["after"]:
            changes.append(action)

    metadata = any(email not in hf or any(hf[email][k] != v for k, v in row.items())
                   for email, row in people.items())
    changed = bool(metadata or changes or hides or restored or renamed or new_names)
    after = revision + int(changed)
    if mapping:
        mapping["fingerprint"] = _fingerprint(ws, after, "mapping", mapping)
    return {
        "changed": changed, "revision": after, "new_groups": new_names, "renamed_groups": renamed,
        "group_changed": sum(c["email"] in visible for c in changes), "added": len(added),
        "hidden": len(hides), "restored": len(restored), "changes": changes,
        "added_emails": sorted(added), "hidden_emails": hides, "restored_emails": restored,
        "needs_confirm": {kind: {"targets": targets, "fingerprint": _fingerprint(ws, after, kind, targets)}
                          for kind, targets in pending.items()},
        "needs_mapping": mapping,
    }


def _write_roster(conn, ws, people, hidden, previous_groups, actor_uid):
    now = datetime.now(timezone.utc).isoformat()
    actor = safe_identity(actor_uid)
    conn.executemany(
        "INSERT INTO workspace_hf_member(workspace_id, account_email, hf_role, hf_status, hf_group, seen_at, synced_by) "
        "VALUES(?,?,?,?,?,?,?) ON CONFLICT(workspace_id, account_email) DO UPDATE SET "
        "hf_role=excluded.hf_role, hf_status=excluded.hf_status, hf_group=excluded.hf_group, "
        "seen_at=excluded.seen_at, hidden_at=NULL, synced_by=excluded.synced_by",
        [(ws, e, r["hf_role"], r["hf_status"], r["hf_group"], now, actor) for e, r in people.items()],
    )
    conn.executemany(
        "INSERT INTO workspace_hf_member(workspace_id, account_email, hf_group, hidden_at, synced_by) "
        "VALUES(?,?,?,?,?) ON CONFLICT(workspace_id, account_email) DO UPDATE SET "
        "hidden_at=excluded.hidden_at, synced_by=excluded.synced_by, "
        "hf_group=COALESCE(workspace_hf_member.hf_group, excluded.hf_group)",
        [(ws, e, previous_groups.get(e), now, actor) for e in hidden],
    )


def _audit(conn, ws, result, actor_uid):
    bulk = result["needs_confirm"].get("bulk_hide")
    if bulk:
        emails = sorted(t["email"] for t in bulk["targets"])
        _record_audit_event(
            conn, "workspace.hf_bulk_pending", actor_uid=actor_uid, target_type="workspace_console", target_id=ws,
            details={"revision": result["revision"],
                     "targets": _fingerprint(ws, result["revision"], "absent", emails)},
        )
    # 그룹 이름은 자유 입력이므로 기존 감사와 같이 id만 기록한다.
    for kind, items in (("hidden", result["hidden_emails"]), ("restored", result["restored_emails"]),
                        ("renamed", result["renamed_groups"])):
        for item in items:
            target = ({"group_id": item if credit._CLIENT_ID_RE.fullmatch(item) else "legacy"}
                      if kind == "renamed" else {"account": account_target(item)})
            _record_audit_event(
                conn, "workspace.hf_" + kind, actor_uid=actor_uid, target_type="workspace_console",
                target_id=ws, details={"revision": result["revision"], **target},
            )


def sync_roster(workspace_id: str, *, revision: int, snapshot: dict, actor_uid: str,
                confirm=None, group_map=None, mapping_fingerprint=None) -> dict:
    if not workspace_id or snapshot.get("workspace_id") != workspace_id:
        raise ValueError("힉스필드에서 선택한 워크스페이스가 다릅니다")
    if snapshot.get("caller_role") not in ("Owner", "Admin"):
        raise ValueError("힉스필드 Owner 또는 Admin만 명단을 맞출 수 있습니다")
    if type(snapshot.get("complete")) is not bool:
        raise ValueError("명단의 완전성을 확인해 주세요")
    people = _validate_members(snapshot.get("members"))
    with get_connection() as conn:
        _ensure_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        _require_registered(conn, workspace_id)
        if not conn.execute(
            "SELECT 1 FROM workspace_console WHERE workspace_id=? AND tier='sub' AND archived=0", (workspace_id,),
        ).fetchone():
            raise ValueError("콘솔에 연결된 서브 워크스페이스만 맞출 수 있습니다")
        plan, groups, members, _, quotas = credit._load(conn, workspace_id)
        if revision != (plan["revision"] if plan else 0):
            raise credit.CreditPlanConflict(revision)
        assigned = {email: gid for gid, emails in members.items() for email in emails}
        reported = {r[0] for r in conn.execute(
            "SELECT account_email FROM workspace_member WHERE workspace_id=?", (workspace_id,),
        )}
        hf = credit._hf_members(conn, workspace_id)
        visible = (reported | assigned.keys() | hf.keys()) - {e for e, r in hf.items() if r["hidden_at"] is not None}
        pending = None
        absent_count = len(visible - people.keys())
        if snapshot["complete"] and hf and absent_count and not _bulk_hide(absent_count, len(visible)):
            pending = conn.execute(
                "SELECT json_extract(details,'$.targets') FROM audit_event WHERE action='workspace.hf_bulk_pending' "
                "AND target_id=? AND json_valid(details) AND json_extract(details,'$.revision')=? LIMIT 1",
                (safe_identity(workspace_id), revision),
            ).fetchone()
        result = calculate_diff(
            ws=workspace_id, revision=revision, groups=groups, assigned=assigned, quotas=quotas,
            visible=visible, hf=hf, people=people, pending_bulk=pending[0] if pending else None,
            complete=snapshot["complete"], confirm=confirm or {}, group_map=group_map or {},
            mapping_fingerprint=mapping_fingerprint,
        )
        if not result["changed"]:
            return result

        renamed = result["renamed_groups"]
        saved_groups = [
            {"id": g["id"], "name": renamed.get(g["id"], g["name"]),
             "monthly_limit": g["monthly_limit"], "limit_mode": g["limit_mode"], "limit_period": g["limit_period"]}
            for g in groups
        ]
        saved_groups.extend({"id": uuid.uuid4().hex, "name": name, "monthly_limit": None}
                            for name in result["new_groups"])
        ids = {g["name"]: g["id"] for g in saved_groups}
        moves = [{"email": c["email"], "group_id": ids[c["after"]] if c["after"] else None}
                 for c in result["changes"]]
        previous = {c["email"]: c["before"] for c in result["changes"] if c["hide"]}
        credit._save_settings(
            conn, workspace_id, revision=revision, actor_uid=actor_uid, note=plan["note"] if plan else None,
            groups=saved_groups if moves or renamed or result["new_groups"] else None, members=moves,
            sync_roster=lambda: _write_roster(conn, workspace_id, people, result["hidden_emails"], previous, actor_uid),
        )
        _audit(conn, workspace_id, result, actor_uid)
        return result
