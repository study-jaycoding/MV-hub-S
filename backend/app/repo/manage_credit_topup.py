"""추가 충전 원금과 확인 당시 수령자. 호출자가 content DB 트랜잭션·revision·감사를 맡는다."""
from __future__ import annotations

import os
from collections import defaultdict
from dataclasses import dataclass, field

from ..emailnorm import norm_email

# 관리 표의 부트스트랩 계정과 계정 정리의 설정값을 함께 제외한다.
SYSTEM_EMAILS = frozenset({"admin@millionvolt.com"})
Window = tuple[str, str, str, str]  # group_id, period, start_day, end_day


@dataclass
class Windows:
    people: dict[str, Window] = field(default_factory=dict)
    shared: dict[str, Window] = field(default_factory=dict)


@dataclass
class Recipients:
    people: set[str] = field(default_factory=set)
    groups: dict[str, set[str]] = field(default_factory=dict)
    record_people: dict[str, str] = field(default_factory=dict)  # 이메일 → 당시 그룹(무그룹은 빈 값)
    record_groups: set[str] = field(default_factory=set)


@dataclass
class Boosts:
    people: dict[str, int] = field(default_factory=lambda: defaultdict(int))
    shared: dict[str, int] = field(default_factory=lambda: defaultdict(int))


def system_emails() -> set[str]:
    configured = norm_email(os.environ.get("CONTENT_HUB_ADMIN_EMAIL") or "")
    return set(SYSTEM_EMAILS) | ({configured} if configured else set())


class TopupConflict(Exception):
    """전체 저장으로 병합하면 안 되는 충돌."""


def _matches(row, windows: Windows) -> bool:
    email = row["account_email"]
    window = windows.people.get(email) if email else windows.shared.get(row["group_id"])
    return window == (
        row["group_id"], row["period"], row["start_day"], row["end_day"]
    )


def read_shares(conn, workspace_id, windows: Windows, today):
    """공간당 한 번 읽어 개인·공유 유효 합(0.01 단위)과 편집용 요약을 만든다."""
    boosts = Boosts()
    uses = {}
    for row in conn.execute(
        "SELECT s.* FROM workspace_credit_topup_share s JOIN workspace_credit_topup t "
        "ON t.id=s.topup_id AND t.workspace_id=s.workspace_id WHERE s.workspace_id=?", (workspace_id,),
    ):
        email, amount = row["account_email"], row["credits_c"]
        use = uses.setdefault(row["topup_id"], {
            "kind": row["use_kind"], "group_id": row["group_id"],
            "shared": not email and not row["record_only"], "recipient_count": 0, "active_count": 0,
        })
        if row["use_kind"] == "member":
            use["email"] = email
        if email:
            use["recipient_count"] += 1
        if row["record_only"]:
            use["record_only"] = True
            continue
        use.update(start_day=row["start_day"], end_day=row["end_day"])
        if row["ended_at"] is None and row["start_day"] <= today <= row["end_day"] and _matches(row, windows):
            if email:
                boosts.people[email] += amount
            else:
                boosts.shared[row["group_id"]] += amount
            use["active_count"] += 1
    return boosts, uses


def end_changed(conn, workspace_id, windows: Windows, today, changed_groups):
    rows = conn.execute(
        "SELECT * FROM workspace_credit_topup_share WHERE workspace_id=? AND ended_at IS NULL "
        "AND start_day<=? AND end_day>=?", (workspace_id, today, today),
    )
    ended = [(r["topup_id"], r["account_email"]) for r in rows
             if r["group_id"] in changed_groups or not _matches(r, windows)]
    conn.executemany(
        "UPDATE workspace_credit_topup_share SET ended_at=datetime('now') WHERE topup_id=? AND account_email=?",
        ended,
    )


def check_new_id(conn, tid):
    if conn.execute("SELECT 1 FROM workspace_credit_topup WHERE id=? UNION ALL "
                    "SELECT 1 FROM workspace_credit_topup_share WHERE topup_id=? UNION ALL "
                    "SELECT 1 FROM workspace_credit_receipt WHERE id=? LIMIT 1", (tid, tid, tid)).fetchone():
        raise TopupConflict("이미 사용 중인 충전 ID입니다. 새로고침해 주세요.")


def _write_row(conn, workspace_id, tid, day, credits, note, *, new):
    if new:
        check_new_id(conn, tid)
        conn.execute("INSERT INTO workspace_credit_topup(id,workspace_id,day,credits,note) VALUES(?,?,?,?,?)",
                     (tid, workspace_id, day, credits, note))
    else:
        conn.execute("UPDATE workspace_credit_topup SET day=?,credits=?,note=? WHERE workspace_id=? AND id=?",
                     (day, credits, note, workspace_id, tid))


def write_list(conn, workspace_id, old, prepared):
    previous = {t["id"]: t for t in old}
    amounts = {tid: credits for tid, _, credits, _ in prepared}
    for (tid,) in conn.execute(
        "SELECT DISTINCT topup_id FROM workspace_credit_topup_share WHERE workspace_id=?", (workspace_id,),
    ):
        # 원금이 사라진 배분(옛 서버의 전량 교체)은 지킬 것이 없다 — 막으면 이 공간의 저장이 계속 거절된다
        if tid in previous and amounts.get(tid) != previous[tid]["credits"]:
            raise TopupConflict("그룹·사람에게 더한 추가 크레딧은 관리 표의 크레딧 관리에서 고쳐 주세요.")
    for tid, day, credits, note in prepared:
        row = previous.get(tid)
        if not row or (day, credits, note) != (row["day"], row["credits"], row["note"]):
            _write_row(conn, workspace_id, tid, day, credits, note, new=row is None)
    conn.executemany("DELETE FROM workspace_credit_topup WHERE workspace_id=? AND id=?",
                     [(workspace_id, tid) for tid in previous.keys() - amounts.keys()])


def write_one(conn, workspace_id, body, old, windows: Windows, recipients: Recipients, cycle_start, today,
              *, from_receipt=False):
    tid, action = body["id"], body["action"]
    row = next((t for t in old if t["id"] == tid), None)
    if action == "add" and row:
        raise TopupConflict("이미 등록한 충전입니다. 새로고침해 주세요.")
    if action != "add" and not row:
        raise LookupError("충전 기록을 찾을 수 없습니다")
    if action == "delete":
        conn.execute("DELETE FROM workspace_credit_topup_share WHERE workspace_id=? AND topup_id=?", (workspace_id, tid))
        conn.execute("DELETE FROM workspace_credit_topup WHERE workspace_id=? AND id=?", (workspace_id, tid))
        return

    use = body.get("use")
    original = conn.execute(
        "SELECT 1 FROM workspace_credit_topup_share WHERE workspace_id=? AND topup_id=?",
        (workspace_id, tid),
    ).fetchone()
    if original and use:
        raise TopupConflict("이미 배분된 충전의 용도는 변경할 수 없습니다.")
    values = {**(row or {}), **body}
    day, credits = values["day"], values["credits"]
    note = (values.get("note") or "").strip() or None
    _write_row(conn, workspace_id, tid, day, credits, note, new=row is None)
    if original:  # 같은 금액이어도 맞춘다 — 옛 서버가 원금만 바꿔 어긋났을 수 있다
        conn.execute(
            "UPDATE workspace_credit_topup_share SET credits_c=? WHERE workspace_id=? AND topup_id=?",
            (credits * 100, workspace_id, tid),
        )
    if not use or use["kind"] == "workspace":
        if body.get("expect_record_only"):
            raise TopupConflict("워크스페이스에는 기록 전용 배분을 할 수 없습니다.")
        return
    past = day < cycle_start
    if day > today or (past and not from_receipt) or (row and not cycle_start <= row["day"] <= today):
        raise ValueError("이번 충전 주기 안에서 오늘까지 받은 크레딧만 배분할 수 있습니다")
    expected = body.get("expect_record_only")
    if use["kind"] == "member":
        email = norm_email(use["email"])
        actual = email in recipients.people
        if not actual and (expected is None or email not in recipients.record_people):
            raise ValueError("이 사람에게 추가 크레딧을 줄 수 없습니다")
        gid = windows.people[email][0] if actual else recipients.record_people[email]
    else:
        gid, email = use["group_id"], ""
        actual = bool(recipients.groups.get(gid))
        if not actual and (expected is None or gid not in recipients.record_groups):
            raise ValueError("추가 크레딧을 받을 수 있는 그룹을 선택해 주세요")
    record_only = past or not actual
    if record_only != (expected is True):
        raise TopupConflict("한도 적용 여부가 달라졌습니다. 다시 확인해 주세요.")
    if record_only:
        conn.execute(
            "INSERT INTO workspace_credit_topup_share(topup_id,workspace_id,account_email,use_kind,group_id,"
            "credits_c,period,start_day,end_day,record_only,ended_at) VALUES(?,?,?,?,?,?,'day',?,?,1,datetime('now'))",
            (tid, workspace_id, email, use["kind"], gid, credits * 100, day, day),
        )
        return
    if email:
        window, targets = windows.people[email], [email]
    elif gid in windows.shared:
        window, targets = windows.shared[gid], [""]
    else:
        targets = sorted(recipients.groups[gid])
        window = windows.people[targets[0]]
    gid, period, start, end = window
    conn.executemany(
        "INSERT INTO workspace_credit_topup_share(topup_id,workspace_id,account_email,use_kind,group_id,"
        "credits_c,period,start_day,end_day) VALUES(?,?,?,?,?,?,?,?,?)",
        [(tid, workspace_id, email, use["kind"], gid, credits * 100, period, start, end) for email in targets],
    )
