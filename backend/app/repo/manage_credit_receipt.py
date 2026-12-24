"""같은 수집기의 연속 잔액을 비교한다. 연결과 트랜잭션은 크레딧 설정에서 관리한다."""
from __future__ import annotations

import time
from bisect import bisect_right
from collections import defaultdict, deque
from datetime import datetime, timedelta, timezone
from itertools import groupby
from operator import itemgetter

from .. import db_hf_balance
from .manage_credit_topup import TopupConflict, check_new_id

_KST = timezone(timedelta(hours=9))
_DAY_MS = 86_400_000


class BalanceSchemaError(RuntimeError):
    pass


def active_sub(conn, workspace_id):
    return conn.execute(
        "SELECT 1 FROM workspace_console WHERE workspace_id=? AND tier='sub' AND archived=0",
        (workspace_id,),
    ).fetchone() is not None


# 직전 순번은 모든 공간에서 찾는다. 서브가 빠진 수집을 건너뛰지 않고 31일 밖의 시작도 잡는다.
# 증가한 쌍만 전체 공간으로 펼치고, 충돌은 그 쌍 밖의 다른 보고자까지 확인한다.
_PAIRS = """
WITH pairs AS (
    SELECT e.reporter_key, e.collector_id, e.collection_seq AS last_seq, b.collection_seq AS first_seq
    FROM hf_balance_obs e CROSS JOIN hf_balance_obs b
    WHERE e.workspace_id=:ws AND e.time_quality='reported'
      AND e.observed_at_ms BETWEEN :since AND :at AND e.received_at_ms<=:at
      AND b.reporter_key=e.reporter_key AND b.collector_id=e.collector_id
      AND b.collection_seq=(
          SELECT p.collection_seq FROM hf_balance_obs p
          WHERE p.reporter_key=e.reporter_key AND p.collector_id=e.collector_id
            AND p.collection_seq<e.collection_seq AND p.received_at_ms<=:at
          ORDER BY p.collection_seq DESC LIMIT 1)
      AND b.workspace_id=:ws AND b.source=e.source AND b.time_quality='reported' AND b.received_at_ms<=:at
      AND b.observed_at_ms<e.observed_at_ms AND e.credits_c-b.credits_c>=10000
)
SELECT p.*, o.collection_seq, o.collection_id, o.started_at_ms, o.observed_at_ms,
       o.workspace_id, o.credits_c, o.precision_error_c,
       EXISTS(SELECT 1 FROM hf_balance_obs x
              WHERE x.workspace_id=o.workspace_id AND x.observed_at_ms=o.observed_at_ms
                AND x.time_quality='reported' AND x.received_at_ms<=:at
                AND x.credits_c<>o.credits_c) AS conflict
FROM pairs p CROSS JOIN hf_balance_obs o
WHERE o.reporter_key=p.reporter_key AND o.collector_id=p.collector_id
  AND o.collection_seq IN (p.first_seq,p.last_seq)
  AND o.time_quality='reported' AND o.received_at_ms<=:at AND o.observed_at_ms<=:at
ORDER BY p.reporter_key,p.collector_id,p.last_seq
"""


def _day(ms):
    return datetime.fromtimestamp(ms // 1000, _KST).date().isoformat()


def _amount(before, after, main, ws):
    common = before.keys() & after.keys()
    conflicts = {w for w in common if before[w]["conflict"] or after[w]["conflict"]}
    if main not in common or main in conflicts or ws in conflicts:
        return None
    delta = {w: after[w]["credits_c"] - before[w]["credits_c"] for w in common}
    fall, gain = -delta.pop(main), delta[ws]
    errors = {}
    approx = False
    for w in common:
        a, b = before[w]["precision_error_c"], after[w]["precision_error_c"]
        if a is None or b is None:
            approx = True
        errors[w] = (a or 0) + (b or 0)
    if fall <= 0 or gain - fall > errors[main] + errors[ws]:
        return None
    if conflicts or before.keys() != after.keys():
        return (gain + 50) // 100, True

    # 오차 범위 안에서 문턱·증가 장소 수·표시 금액이 달라지는 경우만 대략으로 표시한다.
    low = gain - errors[ws]
    approx |= low < 10000
    approx |= any(d - errors[w] <= 0 < d + errors[w] for w, d in delta.items())
    rising = [w for w, d in delta.items() if d > 0]
    amount, error = gain, errors[ws]
    if len(rising) == 1:
        if 20 * (fall - gain) <= fall:
            amount, error = fall, errors[main]
            approx |= 20 * low < 19 * (fall + error)
        else:
            approx = True
    else:
        gap = abs(sum(delta[w] for w in rising) - fall)
        approx |= gap > 100
    approx |= (amount - error + 50) // 100 != (amount + error + 50) // 100
    return (amount + 50) // 100, approx


def observations(conn, workspace_id):
    main = conn.execute("SELECT workspace_id FROM workspace_console WHERE tier='main'").fetchone()
    if not main or not conn.execute("SELECT 1 FROM sqlite_master WHERE name='hf_balance_obs'").fetchone():
        return []
    if error := db_hf_balance.schema_error(conn):
        raise BalanceSchemaError(error)
    at = int(time.time() * 1000)
    rows = conn.execute(_PAIRS, dict(ws=workspace_id, since=at - 31 * _DAY_MS, at=at))
    found = []
    stamp = itemgetter("collection_id", "started_at_ms", "observed_at_ms")
    for _, pair in groupby(rows, itemgetter("reporter_key", "collector_id", "last_seq")):
        before, after = {}, {}
        for row in pair:
            collection = after if row["collection_seq"] == row["last_seq"] else before
            collection[row["workspace_id"]] = row
        if any(len({stamp(r) for r in c.values()}) != 1 for c in (before, after)):
            continue
        result = _amount(before, after, main[0], workspace_id)
        if result:
            start, end = before[workspace_id]["observed_at_ms"], after[workspace_id]["observed_at_ms"]
            source = (after[workspace_id]["collection_id"], before[workspace_id]["collection_id"])
            credits, approx = result
            # 기존 잔액 장부와 같은 수집 공백 기준(10분 수집 두 번).
            found.append((end, start, source, credits, approx or end - start > 1_200_000))
    return found


def _select(found, decisions):
    """끝 시각 순으로 최대 건수, 다음으로 최소 길이를 선택하고 역추적한다."""
    # 시작이 현재 끝보다 이른 결정 중 가장 늦게 끝나는 것만 비교하면 된다.
    blocked = iter(sorted((r["start_ms"], r["end_ms"]) for r in decisions))
    decision = next(blocked, None)
    blocked_until = 0
    ends, scores, choices = [], [(0, 0)], []
    for end, start, _, credits, approx in sorted(found):
        while decision and decision[0] < end:
            blocked_until = max(blocked_until, decision[1])
            decision = next(blocked, None)
        if start < blocked_until:
            continue
        prev = bisect_right(ends, start)
        count, length = scores[prev]
        take = (count + 1, length - (end - start))
        choices.append((prev, start, end, credits, approx) if take > scores[-1] else None)
        scores.append(max(take, scores[-1]))
        ends.append(end)
    selected = []
    i = len(choices)
    while i:
        choice = choices[i - 1]
        if choice is None:
            i -= 1
        else:
            i, start, end, credits, approx = choice
            selected.append(dict(start_ms=start, end_ms=end, day=_day(end), credits=credits, approx=approx))
    return selected


def read(conn, workspace_id, topups, found):
    decisions = conn.execute(
        "SELECT * FROM workspace_credit_receipt WHERE workspace_id=? ORDER BY day DESC,created_at DESC,id",
        (workspace_id,),
    ).fetchall()
    regular = [{k: r[k] for k in ("id", "day", "credits", "note")}
               for r in decisions if r["decision"] == "regular"]
    linked = {r["id"] for r in decisions if r["decision"] == "topup"}
    live = {row["id"] for row in topups}
    manual = defaultdict(deque)
    for row in sorted(topups, key=itemgetter("day", "created_at", "id")):
        if row["id"] not in linked:
            manual[row["credits"]].append((row["day"], row["created_at"]))
    # 제외·삭제 뒤 다시 적은 한 건을 먼저 짝지어 다음 충전을 가리지 않게 한다.
    for decision in sorted(decisions, key=itemgetter("end_ms")):
        if decision["decision"] == "regular" or decision["id"] in live:
            continue
        entries = manual.get(decision["found_credits"])
        if not entries:
            continue
        start, end = _day(decision["start_ms"]), _day(decision["end_ms"])
        for i, (day, created) in enumerate(entries):
            if day > end:
                break
            if day >= start and created >= decision["created_at"]:
                del entries[i]
                break
    pending = []
    for item in reversed(_select(found, decisions)):
        entries = manual[item["credits"]]
        start = _day(item["start_ms"])
        while entries and entries[0][0] < start:
            entries.popleft()
        if entries and entries[0][0] <= item["day"]:
            entries.popleft()
        else:
            pending.append(item)
    return dict(pending=pending[::-1], regular=regular)


def write(conn, workspace_id, body):
    tid = body["id"]
    if body["action"] == "delete":
        changed = conn.execute(
            "UPDATE workspace_credit_receipt SET decision='dismissed',day=NULL,credits=NULL,note=NULL "
            "WHERE workspace_id=? AND id=? AND decision='regular'", (workspace_id, tid),
        )
        if not changed.rowcount:
            raise TopupConflict("정기 기록이 변경되었습니다. 새로고침해 주세요.")
        return "deleted"

    decision = body.get("kind", "dismissed")
    if decision != "topup":  # 추가 확인은 앞서 원금을 만들 때 같은 ID를 검사했다.
        check_new_id(conn, tid)
    values = (None, None, None)
    if decision == "regular":
        values = (body["day"], body["credits"], (body["note"] or "").strip() or None)
    conn.execute(
        "INSERT INTO workspace_credit_receipt(id,workspace_id,start_ms,end_ms,found_credits,decision,day,credits,note) "
        "VALUES(?,?,?,?,?,?,?,?,?)",
        (tid, workspace_id, body["start_ms"], body["end_ms"], body["found_credits"], decision, *values),
    )
    return decision
