"""추가 충전 원금과 확인 당시 수령자. 호출자가 content DB 트랜잭션·revision·감사를 맡는다."""
from __future__ import annotations

import os
from collections import defaultdict

from ..emailnorm import norm_email

# 관리 표의 부트스트랩 계정과 계정 정리의 설정값을 함께 제외한다.
SYSTEM_EMAILS = frozenset({"admin@millionvolt.com"})
Windows = dict[str, tuple[str, str, str, str]]  # email → group_id, period, start_day, end_day


def system_emails() -> set[str]:
    configured = norm_email(os.environ.get("CONTENT_HUB_ADMIN_EMAIL") or "")
    return set(SYSTEM_EMAILS) | ({configured} if configured else set())


class TopupConflict(Exception):
    """전체 저장으로 병합하면 안 되는 충돌."""


def _matches(row, windows: Windows) -> bool:
    return windows.get(row["account_email"]) == (
        row["group_id"], row["period"], row["start_day"], row["end_day"]
    )


def read_shares(conn, workspace_id, windows: Windows, today):
    """공간당 한 번 읽어 이메일별 유효 합(0.01 단위)과 편집용 요약을 함께 만든다."""
    boosts = defaultdict(int)
    uses = {}
    for row in conn.execute(
        "SELECT s.* FROM workspace_credit_topup_share s JOIN workspace_credit_topup t "
        "ON t.id=s.topup_id AND t.workspace_id=s.workspace_id WHERE s.workspace_id=?", (workspace_id,),
    ):
        email, amount = row["account_email"], row["credits_c"]
        use = uses.setdefault(row["topup_id"], {
            "kind": row["use_kind"], "group_id": row["group_id"],
            "start_day": row["start_day"], "end_day": row["end_day"],
            "recipient_count": 0, "active_count": 0, "min_credits": amount, "max_credits": amount,
        })
        if row["use_kind"] == "member":
            use["email"] = email
        use["recipient_count"] += 1
        use["min_credits"] = min(use["min_credits"], amount)
        use["max_credits"] = max(use["max_credits"], amount)
        if row["ended_at"] is None and row["start_day"] <= today <= row["end_day"] and _matches(row, windows):
            boosts[email] += amount
            use["active_count"] += 1
    for use in uses.values():
        use["min_credits"] /= 100
        use["max_credits"] /= 100
    return boosts, uses


def end_changed(conn, workspace_id, windows: Windows, today):
    rows = conn.execute(
        "SELECT * FROM workspace_credit_topup_share WHERE workspace_id=? AND ended_at IS NULL "
        "AND start_day<=? AND end_day>=?", (workspace_id, today, today),
    )
    ended = [(r["topup_id"], r["account_email"]) for r in rows if not _matches(r, windows)]
    conn.executemany(
        "UPDATE workspace_credit_topup_share SET ended_at=datetime('now') WHERE topup_id=? AND account_email=?",
        ended,
    )


def _write_row(conn, workspace_id, tid, day, credits, note, *, new):
    if new:
        if conn.execute("SELECT 1 FROM workspace_credit_topup WHERE id=?", (tid,)).fetchone():
            raise TopupConflict("이미 사용 중인 충전 ID입니다. 새로고침해 주세요.")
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
        if tid not in amounts or tid not in previous or amounts[tid] != previous[tid]["credits"]:
            raise TopupConflict("배분된 충전의 금액 변경·삭제는 단건 편집을 이용해 주세요.")
    for tid, day, credits, note in prepared:
        row = previous.get(tid)
        if not row or (day, credits, note) != (row["day"], row["credits"], row["note"]):
            _write_row(conn, workspace_id, tid, day, credits, note, new=row is None)
    conn.executemany("DELETE FROM workspace_credit_topup WHERE workspace_id=? AND id=?",
                     [(workspace_id, tid) for tid in previous.keys() - amounts.keys()])


def _split(credits, recipients):
    if not recipients:
        raise ValueError("추가 크레딧을 받을 수 있는 대상이 없습니다")
    base, remainder = divmod(credits * 100, len(recipients))
    if not base:
        raise ValueError(f"최소 {(len(recipients) + 99) // 100} 크레딧을 입력해 주세요")
    return [(base + (i < remainder), email) for i, email in enumerate(sorted(recipients))]


def write_one(conn, workspace_id, body, old, windows: Windows, groups, cycle_start, today):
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
    original = [r[0] for r in conn.execute(
        "SELECT account_email FROM workspace_credit_topup_share WHERE workspace_id=? AND topup_id=?",
        (workspace_id, tid),
    )]
    if original and use:
        raise TopupConflict("이미 배분된 충전의 용도는 변경할 수 없습니다.")
    values = {**(row or {}), **body}
    day, credits = values["day"], values["credits"]
    note = (values.get("note") or "").strip() or None
    _write_row(conn, workspace_id, tid, day, credits, note, new=row is None)
    if original and credits != row["credits"]:
        # 중간에 종료한 사람도 처음 분모에 남긴다. 기간·종료 상태는 변경하지 않는다.
        conn.executemany(
            "UPDATE workspace_credit_topup_share SET credits_c=? WHERE topup_id=? AND account_email=?",
            [(amount, tid, email) for amount, email in _split(credits, original)],
        )
    if not use or use["kind"] == "workspace":
        return
    if not cycle_start <= day <= today or (row and not cycle_start <= row["day"] <= today):
        raise ValueError("이번 충전 주기 안에서 오늘까지 받은 크레딧만 배분할 수 있습니다")
    if use["kind"] == "member":
        email = norm_email(use["email"])
        recipients = [email] if email in windows else []
    else:
        gid = use["group_id"]
        if not any(g["id"] == gid and g["monthly_limit"] is not None for g in groups):
            raise ValueError("한도가 설정된 그룹을 선택해 주세요")
        recipients = [email for email, window in windows.items() if window[0] == gid]
    shares = _split(credits, recipients)
    gid, period, start, end = windows[recipients[0]]
    conn.executemany(
        "INSERT INTO workspace_credit_topup_share(topup_id,workspace_id,account_email,use_kind,group_id,"
        "credits_c,period,start_day,end_day) VALUES(?,?,?,?,?,?,?,?,?)",
        [(tid, workspace_id, email, use["kind"], gid, amount, period, start, end) for amount, email in shares],
    )
