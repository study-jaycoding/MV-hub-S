"""Organization snapshots, fenced publication and the shared persisted request budget."""
from __future__ import annotations

import hashlib
import json
import logging
import time
from contextlib import contextmanager
from datetime import datetime, timezone

from .. import manage_db
from ..hf_org_usage_error import UsageError

DAY_MS = 86_400_000
LEASE_MS = 90_000
IO_MS = 90_000  # Longer than the HTTP hard deadline, also survives process death.
NO_AUTO_DUE = 2**63 - 1
logger = logging.getLogger(__name__)
ROW_FIELDS = (
    "row_id", "type", "created_at", "workspace_id", "workspace_name", "actor_user_id",
    "actor_email", "model", "model_name", "credits_c", "charged_c", "refunded_c",
    "status", "state", "error_code", "generation_id", "original_generation_id", "output_type", "surface",
)


def now_ms() -> int:
    return time.time_ns() // 1_000_000


def today_start(at: int) -> int:
    return (at + 9 * 3_600_000) // DAY_MS * DAY_MS - 9 * 3_600_000


def base_priority(start: int, at: int) -> int:
    today = today_start(at)
    return 20 if start >= today else 15 if start >= today - 7 * DAY_MS else 0


def today_success(org_id: str | None, at: int) -> int | None:
    with manage_db.get_connection() as conn:
        row = conn.execute("SELECT succeeded_at_ms FROM hf_org_usage_window "
                           "WHERE org_id=? AND kind='day' AND start_ms=?", (org_id, today_start(at))).fetchone()
        return row[0] if row else None


@contextmanager
def transaction():
    with manage_db.get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        yield conn


def read_config(conn=None) -> dict:
    if conn is None:
        with manage_db.get_connection() as db:
            return read_config(db)
    row = conn.execute("SELECT * FROM hf_org_usage_config WHERE singleton=1").fetchone()
    if row is None:
        raise UsageError("not_initialized")
    return dict(row)


def read_collector(conn=None) -> dict:
    if conn is None:
        with manage_db.get_connection() as db:
            return read_collector(db)
    return dict(conn.execute("SELECT * FROM hf_org_usage_collector WHERE singleton=1").fetchone())


def latest_attempt(org_id: str | None) -> dict:
    with manage_db.get_connection() as conn:
        row = conn.execute("SELECT last_attempt_at_ms,last_attempt_code FROM hf_org_usage_window "
                           "WHERE org_id=? AND last_attempt_at_ms IS NOT NULL ORDER BY last_attempt_at_ms DESC LIMIT 1",
                           (org_id,)).fetchone()
        return dict(row) if row else {}


def update_config(expected_revision: int, changes: dict, *, verified=False) -> dict:
    allowed = {"org_id", "encrypted_key", "enabled", "restore_paused", "registered_at_ms",
               "registered_by", "expires_on", "last_check_at_ms", "last_check_code"}
    if not set(changes) <= allowed:
        raise ValueError("Unsupported config field")
    with transaction() as conn:
        old = read_config(conn)
        if old["revision"] != expected_revision:
            raise UsageError("revision_conflict")
        if changes.get("org_id") and old["org_id"] and changes["org_id"] != old["org_id"]:
            raise UsageError("organization_conflict")
        new_revision = old["revision"] + 1
        changes = dict(changes, revision=new_revision)
        # A confirmed key stays confirmed across explicit on/off, but restore invalidates it.
        changes["key_verified_revision"] = (new_revision if verified or (
            old["key_verified_revision"] == old["revision"]
            and "encrypted_key" not in changes and not changes.get("restore_paused")) else None)
        columns = ",".join(f"{key}=?" for key in changes)
        conn.execute(f"UPDATE hf_org_usage_config SET {columns} WHERE singleton=1", tuple(changes.values()))
        conn.execute("UPDATE hf_org_usage_collector SET lease_owner=NULL, lease_fence=lease_fence+1, "
                     "lease_until_ms=0, pause_code=NULL WHERE singleton=1")
        return read_config(conn)


def mark_key_check(revision: int, code: str, *, verified=False) -> None:
    with transaction() as conn:
        conn.execute("UPDATE hf_org_usage_config SET last_check_at_ms=?,last_check_code=?,"
                     "key_verified_revision=CASE WHEN ? THEN revision ELSE key_verified_revision END "
                     "WHERE singleton=1 AND revision=?", (now_ms(), code, int(verified), revision))


def acquire_lease(owner: str, at: int | None = None) -> int | None:
    at = now_ms() if at is None else at
    with transaction() as conn:
        current = read_collector(conn)
        if current["lease_owner"] != owner and current["lease_until_ms"] > at:
            return None
        fence = current["lease_fence"] + (current["lease_owner"] != owner or current["lease_until_ms"] <= at)
        conn.execute("UPDATE hf_org_usage_collector SET lease_owner=?,lease_fence=?,lease_until_ms=? "
                     "WHERE singleton=1", (owner, fence, at + LEASE_MS))
        return fence


def assert_current(conn, context: dict, at: int, *, collecting=True) -> None:
    config = read_config(conn)
    if config["revision"] != context["revision"] or config["org_id"] != context["org_id"]:
        raise UsageError("stale_work")
    if collecting:
        state = read_collector(conn)
        if (not config["enabled"] or config["restore_paused"] or state["pause_code"]
                or config["key_verified_revision"] != config["revision"]
                or state["lease_owner"] != context["owner"] or state["lease_fence"] != context["fence"]
                or state["lease_until_ms"] <= at):
            raise UsageError("stale_work")


def reserve_request(ticket: str, context: dict, *, collecting: bool, at=None) -> None:
    at = now_ms() if at is None else at
    with transaction() as conn:
        assert_current(conn, context, at, collecting=collecting)
        state = read_collector(conn)
        if state["io_until_ms"] > at or state["retry_after_ms"] > at:
            raise UsageError("request_wait", retry_after=max(state["io_until_ms"], state["retry_after_ms"]) - at)
        history = [ts for ts in json.loads(state["rate_state_json"]) if ts > at - 60_000]
        if len(history) >= 30:
            raise UsageError("rate_wait", retry_after=history[0] + 60_000 - at)
        history.append(at)
        conn.execute("UPDATE hf_org_usage_collector SET rate_state_json=?,io_owner=?,io_until_ms=? "
                     "WHERE singleton=1", (json.dumps(history), ticket, at + IO_MS))
        if collecting:
            conn.execute("UPDATE hf_org_usage_collector SET lease_until_ms=? WHERE singleton=1", (at + LEASE_MS,))


def finish_request(ticket: str, *, retry_after=0) -> None:
    with transaction() as conn:
        conn.execute("UPDATE hf_org_usage_collector SET io_owner=NULL,io_until_ms=0,"
                     "retry_after_ms=MAX(retry_after_ms,?) WHERE singleton=1 AND io_owner=?",
                     (now_ms() + retry_after if retry_after else 0, ticket))


def pause_auth(context: dict, code: str) -> None:
    with transaction() as conn:
        if read_config(conn)["revision"] == context["revision"]:
            conn.execute("UPDATE hf_org_usage_collector SET pause_code='auth',lease_fence=lease_fence+1,"
                         "lease_until_ms=0 WHERE singleton=1")
            conn.execute("UPDATE hf_org_usage_config SET enabled=0,key_verified_revision=NULL,"
                         "revision=revision+1,last_check_code=? WHERE singleton=1", (code,))


def reserve_windows(org_id: str, windows: list[tuple], *, at=None) -> None:
    at = now_ms() if at is None else at
    with transaction() as conn:
        for start, end, kind, priority in windows:
            conn.execute("INSERT INTO hf_org_usage_window(org_id,start_ms,end_ms,kind,priority,next_due_ms) "
                         "VALUES(?,?,?,?,?,?) ON CONFLICT(org_id,start_ms,end_ms,kind) DO UPDATE SET "
                         "priority=MAX(priority,excluded.priority),next_due_ms=MIN(next_due_ms,excluded.next_due_ms)",
                         (org_id, start, end, kind, priority, at))


def due_window(org_id: str, at: int) -> dict | None:
    with manage_db.get_connection() as conn:
        row = conn.execute("SELECT * FROM hf_org_usage_window WHERE org_id=? AND next_due_ms<=? "
                           "AND (kind='day' OR end_ms<=?) "
                           "ORDER BY priority DESC,next_due_ms,id LIMIT 1", (org_id, at, today_start(at))).fetchone()
        return dict(row) if row else None


def attempt_failed(window_id: int, code: str, retry_ms: int = 60_000) -> None:
    with transaction() as conn:
        at = now_ms()
        window = conn.execute("SELECT * FROM hf_org_usage_window WHERE id=?", (window_id,)).fetchone()
        if window is None:
            return
        failures = window["fail_count"] + 1
        deterministic = code.startswith("invalid_") or code in {
            "report_limit_exceeded", "row_outside_window", "response_range_mismatch",
            "page_limit", "repeated_cursor", "duplicate_row", "integrity_error"}
        delay = DAY_MS if deterministic else min(DAY_MS, max(retry_ms, 60_000 * 2**min(failures - 1, 11)))
        conn.execute("UPDATE hf_org_usage_window SET last_attempt_at_ms=?,last_attempt_code=?,next_due_ms=?,"
                     "fail_count=?,priority=? WHERE id=?",
                     (at, code, at + delay, failures, base_priority(window["start_ms"], at), window_id))


def publish_window(conn, window: dict, context: dict, *, actual_end: int, started: int,
                   pages: int, next_due: int, complete=True, actual_start: int | None = None) -> None:
    """Caller owns a TEMP stage on this connection; no persistent writes during HTTP."""
    conn.execute("BEGIN IMMEDIATE")
    assert_current(conn, context, now_ms())
    actual_start = window["start_ms"] if actual_start is None else actual_start
    if not window["start_ms"] <= actual_start < actual_end <= window["end_ms"]:
        raise UsageError("invalid_range")
    window_id = window["id"]
    fields = ",".join(ROW_FIELDS)
    count = conn.execute("SELECT COUNT(*) FROM temp.hf_usage_stage").fetchone()[0]
    conn.execute("DELETE FROM hf_org_usage_row WHERE window_id=?", (window_id,))
    conn.execute(f"INSERT INTO hf_org_usage_row(window_id,{fields}) SELECT ?,{fields} FROM temp.hf_usage_stage", (window_id,))
    at = now_ms()
    conn.execute("UPDATE hf_org_usage_window SET snapshot_version=snapshot_version+1,success_complete=?,"
                 "actual_start_ms=?,actual_end_ms=?,request_started_at_ms=?,succeeded_at_ms=?,"
                 "row_count=?,page_count=?,last_attempt_at_ms=?,last_attempt_code='ok',next_due_ms=?,"
                 "priority=?,fail_count=0 WHERE id=?",
                 (int(complete), actual_start, actual_end, started, at, count, pages, at, next_due,
                  base_priority(window["start_ms"], at), window_id))
    conn.execute("UPDATE hf_org_usage_collector SET last_progress_at_ms=? WHERE singleton=1", (at,))
    conn.commit()
    try:
        with manage_db.get_connection() as checks:
            update_checks(checks, window["org_id"], window)
    except Exception:
        # Publication is already committed; comparison failure must not turn it into a failed fetch.
        logger.warning("hf_org_usage: comparison_failed")


def create_stage(conn) -> None:
    # AS SELECT keeps the allowlisted row shape identical to the persisted table.
    conn.execute("CREATE TEMP TABLE hf_usage_stage AS SELECT * FROM hf_org_usage_row WHERE 0")
    conn.execute("CREATE UNIQUE INDEX temp.hf_usage_stage_id ON hf_usage_stage(row_id)")


def stage_rows(conn, rows: list[dict]) -> None:
    fields = ",".join(ROW_FIELDS)
    conn.executemany(f"INSERT INTO temp.hf_usage_stage({fields}) VALUES({','.join('?' for _ in ROW_FIELDS)})",
                     [tuple(row.get(key) for key in ROW_FIELDS) for row in rows])
    conn.commit()  # TEMP only; persistent publication is a later, fenced transaction.


def reconcile_identity_links(conn, org_id: str, actors: set[str], accounts: list[dict], at: int) -> dict:
    """Read-only account evidence; never writes account/creator or guesses UID prefixes."""
    result = {}
    for actor in actors:
        matches = [a for a in accounts if a.get("creator_uid") == actor]
        old = conn.execute("SELECT * FROM hf_org_identity_link WHERE org_id=? AND actor_user_id=?", (org_id, actor)).fetchone()
        valid = (actor not in ("", "local") and not actor.startswith("acct:")
                 and len(matches) == 1 and matches[0].get("status") == "approved")
        conflict = bool(old and old["state"] == "conflict") or len(matches) > 1 or (valid and old and old["account_email"]
                                      and old["account_email"] != matches[0]["email"])
        state = "conflict" if conflict else "verified" if valid else "stale"
        email = matches[0]["email"] if state == "verified" else old["account_email"] if old else None
        fingerprint = hashlib.sha256(json.dumps(matches, sort_keys=True).encode()).hexdigest()
        conn.execute("INSERT INTO hf_org_identity_link VALUES(?,?,?,?,?,?,?) ON CONFLICT(org_id,actor_user_id) "
                     "DO UPDATE SET account_email=excluded.account_email,creator_uid=excluded.creator_uid,"
                     "state=excluded.state,evidence_fingerprint=excluded.evidence_fingerprint,verified_at_ms=excluded.verified_at_ms",
                     (org_id, actor, email, actor, state, fingerprint, at))
        result[actor] = email if state == "verified" else None
    return result


def save_check(conn, org_id: str, start: int, end: int, state: str, exact: dict | None,
               versions: dict, reason: str | None) -> None:
    conn.execute("INSERT INTO hf_org_usage_check VALUES(?,?,?,?,?,?,?,?,?) "
                 "ON CONFLICT(org_id,start_ms,end_ms) DO UPDATE SET state=excluded.state,"
                 "exact_window_id=excluded.exact_window_id,exact_snapshot_version=excluded.exact_snapshot_version,"
                 "daily_versions_json=excluded.daily_versions_json,checked_at_ms=excluded.checked_at_ms,reason_code=excluded.reason_code",
                 (org_id, start, end, state, exact["id"] if exact else None,
                  exact["snapshot_version"] if exact else None, json.dumps(versions, sort_keys=True), now_ms(), reason))


def rows_for(conn, ids: list[int]) -> list[dict]:
    rows = []
    for window_id in ids:
        rows.extend(dict(row) for row in conn.execute("SELECT * FROM hf_org_usage_row WHERE window_id=?", (window_id,)))
    return rows


def daily_selection(windows: list[dict], start: int, end: int, at: int) -> tuple[list[dict], str | None]:
    days = {w["start_ms"]: w for w in windows if w["kind"] == "day" and w["end_ms"] == w["start_ms"] + DAY_MS}
    selected = []
    for day in range(start, min(end, at), DAY_MS):
        window = days.get(day)
        if not window or not window["snapshot_version"]:
            return selected, "missing_day"
        if not window["success_complete"] or window["actual_start_ms"] != day:
            return selected, "incomplete_day"
        if window["end_ms"] <= at and window["actual_end_ms"] != window["end_ms"]:
            return selected, "unfinished_day"
        selected.append(window)
    return selected, None if selected else "future_period"


def row_signature(rows: list[dict]) -> dict | None:
    result = {}
    for row in rows:
        if row["row_id"] in result:
            return None
        result[row["row_id"]] = tuple(row[key] for key in (
            "charged_c", "refunded_c", "credits_c", "actor_user_id", "workspace_id"))
    return result


def update_checks(conn, org_id: str, changed: dict) -> None:
    # Compare in a read snapshot, then fence the short writes against every observed version.
    at = now_ms()
    results = []
    conn.execute("BEGIN")
    try:
        exacts = [dict(r) for r in conn.execute(
            "SELECT * FROM hf_org_usage_window WHERE org_id=? AND kind='exact' AND success_complete=1 "
            "AND start_ms<? AND end_ms>? AND end_ms<=? AND end_ms-start_ms<=?",
            (org_id, changed["end_ms"], changed["start_ms"], today_start(at), 31 * DAY_MS))]
        for exact in exacts:
            windows = [dict(r) for r in conn.execute(
                "SELECT * FROM hf_org_usage_window WHERE org_id=? AND kind='day' AND start_ms>=? AND end_ms<=?",
                (org_id, exact["start_ms"], exact["end_ms"]))]
            days, reason = daily_selection(windows, exact["start_ms"], exact["end_ms"], at)
            if reason or not days or days[-1]["actual_end_ms"] != exact["actual_end_ms"]:
                continue
            daily = row_signature(rows_for(conn, [d["id"] for d in days]))
            state = ("duplicate" if daily is None else "matched" if daily ==
                     row_signature(rows_for(conn, [exact["id"]])) else "mismatch")
            results.append((exact, days, state))
    finally:
        conn.commit()
    for exact, days, state in results:
        conn.execute("BEGIN IMMEDIATE")
        try:
            observed = {w["id"]: w["snapshot_version"] for w in [exact, *days]}
            current = {r["id"]: r["snapshot_version"] for r in conn.execute(
                f"SELECT id,snapshot_version FROM hf_org_usage_window WHERE id IN ({','.join('?' for _ in observed)})",
                tuple(observed))}
            if current != observed:
                continue
            save_check(conn, org_id, exact["start_ms"], exact["end_ms"], state, exact,
                       {str(d["id"]): d["snapshot_version"] for d in days},
                       None if state == "matched" else "duplicate_row" if state == "duplicate" else "row_mismatch")
            if state in ("matched", "duplicate"):
                # An explicit refresh (priority 25) still gets its requested exact snapshot.
                conn.execute("UPDATE hf_org_usage_window SET next_due_ms=? WHERE id=? AND priority<25",
                             (NO_AUTO_DUE, exact["id"]))
            # Include the confirmation's version so it cannot start another confirmation.
            elif conn.execute("UPDATE hf_org_usage_window SET recheck_snapshot_version=? WHERE id=? "
                              "AND recheck_snapshot_version<?",
                              (exact["snapshot_version"] + 1, exact["id"], exact["snapshot_version"])).rowcount:
                conn.execute(f"UPDATE hf_org_usage_window SET next_due_ms=MIN(next_due_ms,?) "
                             f"WHERE id IN ({','.join('?' for _ in observed)}) AND fail_count=0",
                             (at + 600_000, *observed))
        except Exception:
            conn.rollback()
            raise
        finally:
            if conn.in_transaction:
                conn.commit()


def read_comparison_snapshot(org_id: str, start: int, end: int) -> dict:
    from ..db import get_connection as content_connection

    # Separate physical DB snapshots; expose their observation times instead of claiming atomic cross-DB time.
    with content_connection() as conn:
        conn.execute("BEGIN")
        accounts = [dict(r) for r in conn.execute("SELECT email,creator_uid,status FROM account")]
        transactions = [dict(r) for r in conn.execute(
            "SELECT workspace_id,credits,action,created_at FROM credit_txn "
            "WHERE julianday(created_at)>=julianday(?/1000.0,'unixepoch') "
            "AND julianday(created_at)<julianday(?/1000.0,'unixepoch')", (start, end))]
        content_at = now_ms()
    with manage_db.get_connection() as conn:
        conn.execute("BEGIN")
        windows = [dict(r) for r in conn.execute("SELECT * FROM hf_org_usage_window WHERE org_id=? "
                   "AND start_ms>=? AND end_ms<=?", (org_id, start, end))]
        rows = rows_for(conn, [w["id"] for w in windows])
        facts = [dict(r) for r in conn.execute(
            "SELECT workspace_id,workspace_name,real_credits,est_credits,created_at FROM team_generation_fact "
            "WHERE julianday(created_at)>=julianday(?/1000.0,'unixepoch') "
            "AND julianday(created_at)<julianday(?/1000.0,'unixepoch')", (start, end))]
        # EXISTS semantics: duplicate telemetry reports never multiply organization usage.
        job_ids = {r[0] for r in conn.execute("SELECT DISTINCT f.job_id FROM team_generation_fact f "
                   "WHERE EXISTS(SELECT 1 FROM hf_org_usage_row r JOIN hf_org_usage_window w ON w.id=r.window_id "
                   "WHERE w.org_id=? AND w.start_ms>=? AND w.end_ms<=? AND r.generation_id=f.job_id)", (org_id, start, end))}
        links = [dict(r) for r in conn.execute("SELECT * FROM hf_org_identity_link WHERE org_id=?", (org_id,))]
        check = conn.execute("SELECT * FROM hf_org_usage_check WHERE org_id=? AND start_ms=? AND end_ms=?", (org_id, start, end)).fetchone()
        manage_at = now_ms()
    return dict(windows=windows, rows=rows, facts=facts, job_ids=job_ids, links=links,
                accounts=accounts, transactions=transactions, check=dict(check) if check else None,
                content_read_at_ms=content_at, manage_read_at_ms=manage_at)


def refresh_identity_links(org_id: str) -> None:
    from ..db import get_connection as content_connection
    with content_connection() as conn:
        accounts = [dict(r) for r in conn.execute("SELECT email,creator_uid,status FROM account")]
    with transaction() as conn:
        actors = {r[0] for r in conn.execute("SELECT DISTINCT actor_user_id FROM hf_org_usage_row r "
                  "JOIN hf_org_usage_window w ON w.id=r.window_id WHERE w.org_id=?", (org_id,)) if r[0]}
        reconcile_identity_links(conn, org_id, actors, accounts, now_ms())


def actor_identity(actor: str | None, accounts: list[dict], links: list[dict]) -> tuple[str | None, str | None]:
    """Pure identity evidence shared by the administrator and personal read models."""
    return _actor_identity(actor, [a for a in accounts if a.get('creator_uid') == actor],
                           next((link for link in links if link['actor_user_id'] == actor), None))


def _actor_identity(actor, matches, link):
    if not actor or actor == 'local' or actor.startswith('acct:'):
        return None, 'identity_unlinked'
    if len(matches) > 1 or link and link['state'] == 'conflict':
        return None, 'identity_conflict'
    if len(matches) != 1 or matches[0]['status'] != 'approved':
        return None, 'identity_unlinked'
    email = matches[0]['email']
    if link and link['account_email'] and link['account_email'] != email:
        return None, 'identity_conflict'
    return email, None


def usage_days(windows: list[dict], start: int, end: int, at: int) -> tuple[list[dict], str | None]:
    """Only a short, contiguous tail may be missing; an empty success is evidence."""
    if start < 1769958000000:  # 2026-02-02 KST: February 1 is an incomplete API day.
        return [], 'before_api_start'
    days = {w['start_ms']: w for w in windows if w['kind'] == 'day' and w['end_ms'] == w['start_ms'] + DAY_MS}
    selected = []
    effective_end = min(end, at)
    coverage = start
    gap = False
    for day in range(start, effective_end, DAY_MS):
        w = days.get(day)
        if not w or not w['snapshot_version']:
            if day == start or day < today_start(at) - DAY_MS:
                return selected, 'missing_day'
            gap = True
            continue
        if gap:
            return selected, 'tail_gap'
        if w.get('contract_version', 1) != 1:
            return selected, 'contract_mismatch'
        if not w['success_complete'] or w['actual_start_ms'] != day:
            return selected, 'incomplete_day'
        if coverage != day:
            return selected, 'tail_gap'
        selected.append(w)
        coverage = w['actual_end_ms'] or day
        if coverage < min(w['end_ms'], effective_end):
            if day < today_start(at) - DAY_MS:
                return selected, 'unfinished_day'
            gap = True
    if not selected:
        return [], 'missing_day' if start < at else 'future_period'
    if coverage < effective_end and at - coverage > 3_600_000:
        return selected, 'collection_stale'
    return selected, None


def _select_days(windows, config, duplicates, checks, start, end, at):
    selected, reason = usage_days(windows, start, end, at)
    if not config['org_id']:
        reason = 'not_configured'
    elif config['restore_paused']:
        reason = 'restore_paused'
    elif not config['enabled']:
        reason = 'collection_disabled'
    elif any(sum(start <= day < min(end, at) for day in days) > 1 for days in duplicates):
        reason = 'duplicate_row'
    elif any(c['state'] in ('mismatch', 'duplicate') and c['start_ms'] < end and c['end_ms'] > start for c in checks):
        reason = 'daily_mismatch'
    return selected, reason


def _job_evidence(conn, jobs, org, at):
    api_jobs = {}
    fact_jobs = set()
    job_owners = {}
    # The lookup is bounded by candidate jobs, including cross-space/period observations.
    ordered = sorted(jobs)
    for offset in range(0, len(ordered), 800):
        chunk = ordered[offset:offset + 800]
        marks = ','.join('?' for _ in chunk)
        for r in conn.execute(
            f'SELECT DISTINCT job_id,account_email,creator_uid FROM team_generation_fact WHERE job_id IN ({marks})', chunk):
            fact_jobs.add(r['job_id'])
            job_owners.setdefault(r['job_id'], set()).add((r['account_email'], r['creator_uid']))
        for r in conn.execute(
            'SELECT r.generation_id,r.actor_user_id FROM hf_org_usage_row r INDEXED BY idx_hf_org_generation '
            'CROSS JOIN hf_org_usage_window w ON w.id=r.window_id '
            f'WHERE r.generation_id IN ({marks}) AND w.org_id=? '
            "AND w.kind='day' AND w.contract_version=1 AND w.success_complete=1 AND w.snapshot_version>0 "
            'AND w.end_ms=w.start_ms+? AND w.start_ms<? '
            'AND w.actual_start_ms=w.start_ms AND w.actual_end_ms>=MIN(w.end_ms,?) '
            'AND w.start_ms>=1769958000000 '
            'AND NOT EXISTS(SELECT 1 FROM hf_org_usage_check c WHERE c.org_id=w.org_id '
            "AND c.start_ms<w.end_ms AND c.end_ms>w.start_ms AND c.state IN ('mismatch','duplicate'))",
            (*chunk, org, DAY_MS, at, at - 3_600_000)):
            api_jobs.setdefault(r['generation_id'], set()).add(r['actor_user_id'])
    return api_jobs, fact_jobs, job_owners


def _pending_facts(facts, email, identity, api_jobs, job_owners, at):
    unknown = overdue = 0
    pending = []
    seen = set()
    for f in facts:
        if f['status'] in ('failed', 'nsfw'):
            continue
        job = f['job_id']
        if job and job in seen:
            continue
        if job:
            seen.add(job)
        observed = api_jobs.get(job, set())
        if email is None and observed:
            continue
        owner, owner_reason = identity(f['account_email'])
        if (owner_reason or not job or f['creator_uid'] != owner or observed and observed != {owner}
                or len(job_owners.get(job, set())) != 1 or round(f['time_ms']) > at):
            unknown += 1
            continue
        if observed:
            continue
        amount = f['real_credits'] if f['real_credits'] is not None else f['est_credits']
        if at - round(f['time_ms']) > 3_600_000:
            overdue += 1
            unknown += 1
            continue
        if amount is None:
            unknown += 1
            continue
        pending.append((f, float(amount)))
    return pending, unknown, overdue


class CreditUsageSnapshot:
    """One bounded read snapshot per request; no collection, link writes or persistent cache."""

    def __init__(self, content_conn, workspace_ids: list[str], start: int, end: int, *, at=None, ranges=None):
        self.at = now_ms() if at is None else at
        self.accounts = [dict(r) for r in content_conn.execute('SELECT email,creator_uid,status FROM account')]
        self.content_at = now_ms()
        self.workspace_ids = workspace_ids
        self.ranges = set(ranges or [(start, end)])
        self.cache = {}
        with manage_db.get_connection() as conn:
            conn.execute('BEGIN')
            self.config = read_config(conn)
            org = self.config['org_id']
            self.links = [dict(r) for r in conn.execute('SELECT * FROM hf_org_identity_link WHERE org_id=?', (org,))]
            self.windows = [dict(r) for r in conn.execute(
                "SELECT * FROM hf_org_usage_window WHERE org_id=? AND kind='day' AND start_ms>=? AND start_ms<?",
                (org, start, min(end, self.at)))]
            self.checks = [dict(r) for r in conn.execute(
                'SELECT * FROM hf_org_usage_check WHERE org_id=? AND start_ms<? AND end_ms>?', (org, end, start))]
            self.rows = []
            self.duplicates = []
            if workspace_ids:
                spaces = ','.join('?' for _ in workspace_ids)
                self.rows = [dict(r) for r in conn.execute(
                    'SELECT r.* FROM hf_org_usage_window w JOIN hf_org_usage_row r ON r.window_id=w.id '
                    "WHERE w.org_id=? AND w.kind='day' AND w.start_ms>=? AND w.start_ms<? "
                    f'AND r.workspace_id IN ({spaces})', (org, start, min(end, self.at), *workspace_ids))]
                self.duplicates = [json.loads(r[0]) for r in conn.execute(
                    'SELECT json_group_array(w.start_ms) FROM hf_org_usage_row r '
                    'JOIN hf_org_usage_window w ON w.id=r.window_id '
                    "WHERE w.org_id=? AND w.kind='day' AND w.start_ms>=? AND w.start_ms<? "
                    'GROUP BY r.row_id HAVING COUNT(*)>1', (org, start, min(end, self.at)))]
            self.facts = manage_db.credit_facts(conn, workspace_ids, start, end)
            self.fact_totals = {(r['workspace_id'], r['account_email'], r['start_ms'], r['end_ms']): r
                                for r in manage_db.facts_totals(conn, workspace_ids, sorted(self.ranges))}
            jobs = {f['job_id'] for f in self.facts if f['job_id']} | {r['generation_id'] for r in self.rows if r['generation_id']}
            self.api_jobs, self.fact_jobs, self.job_owners = _job_evidence(conn, jobs, org, self.at)
            self.manage_at = now_ms()
        self.by_actor = {}
        self.by_email = {}
        accounts_by_actor = {}
        for account in self.accounts:
            accounts_by_actor.setdefault(account['creator_uid'], []).append(account)
        links_by_actor = {link['actor_user_id']: link for link in self.links}
        actors = set(accounts_by_actor) | set(links_by_actor) | {r['actor_user_id'] for r in self.rows}
        self.actor_identities = {actor: _actor_identity(actor, accounts_by_actor.get(actor, []), links_by_actor.get(actor))
                                 for actor in actors}
        self.identities = {}
        for account in self.accounts:
            actor = account['creator_uid']
            resolved, reason = self.actor_identities[actor]
            self.identities[account['email']] = (actor, reason if resolved == account['email'] else reason or 'identity_conflict')
        for row in self.rows:
            self.by_actor.setdefault((row['workspace_id'], row['actor_user_id']), []).append(row)
        self.observed_emails = set()
        for _, actor in self.by_actor:
            email, _ = self.actor_identities[actor]
            if email:
                self.observed_emails.add(email)
        for fact in self.facts:
            self.by_email.setdefault((fact['workspace_id'], fact['account_email']), []).append(fact)

    def identity(self, email):
        return self.identities.get(email, (None, 'identity_unlinked'))

    def total(self, workspace_id, email, start, end):
        if (start, end) not in self.ranges or workspace_id not in self.workspace_ids:
            raise ValueError('usage range was not loaded')
        key = (workspace_id, email, start, end)
        if key in self.cache:
            return self.cache[key]
        selected, reason = _select_days(self.windows, self.config, self.duplicates, self.checks, start, end, self.at)
        actor, identity_reason = self.identity(email) if email is not None else (None, None)
        reason = reason or identity_reason
        facts = [f for f in (self.by_email.get((workspace_id, email), []) if email is not None else self.facts)
                 if f['workspace_id'] == workspace_id and start <= round(f['time_ms']) < end]
        metadata = dict(basis='facts' if reason else 'api', basis_reason=reason, as_of_ms=self.at,
                        content_read_at_ms=self.content_at, manage_read_at_ms=self.manage_at,
                        coverage_end_ms=None if reason else min(selected[-1]['actual_end_ms'], end, self.at),
                        collected_at_ms=None if reason else selected[-1]['succeeded_at_ms'],
                        period_start_ms=start, period_end_ms=end)
        if reason:
            sums = ([self.fact_totals[key]] if key in self.fact_totals else []) if email is not None else [
                r for (wid, _, first, last), r in self.fact_totals.items()
                if wid == workspace_id and (first, last) == (start, end)]
            totals = {k: sum(r[k] for r in sums) for k in
                      ('used_real','used_estimated','estimated_count','unknown_count','generation_count')}
            totals['used'] = totals['used_real'] + totals['used_estimated']
            result = dict(totals, **metadata, refunded=None, failed_count=None,
                          fully_refunded_count=None, failed_refunded_count=None, overdue_pending_count=0,
                          pending_count=0, rows=[], sources=[])
        else:
            ids = {w['id'] for w in selected}
            rows = [r for r in (self.by_actor.get((workspace_id, actor), []) if email is not None else self.rows)
                    if r['workspace_id'] == workspace_id and r['window_id'] in ids]
            cents = sum(r['credits_c'] for r in rows)
            sources = {}
            output = []
            for r in rows:
                source = ('charge' if r['type'] == 'charge' else
                          'mv' if r['type'] == 'generation' and r['generation_id'] in self.fact_jobs else
                          'web' if r['type'] == 'generation' and not r['surface'] else
                          r['surface'] if r['type'] == 'generation' and r['surface'] in ('mcp','claude_code') else 'other')
                sources[source] = sources.get(source, 0) + r['credits_c']
                output.append(dict(row_id=r['row_id'], created_at=r['created_at'], source=source, type=r['type'],
                                   model=r['model_name'] or r['model'], workspace_id=workspace_id,
                                   workspace_name=r['workspace_name'], status=r['status'], state=r['state'],
                                   error_code=r['error_code'], charged=r['charged_c']/100,
                                   refunded=r['refunded_c']/100, net=r['credits_c']/100, pending=False))
            pending, unknown, overdue = _pending_facts(
                facts, email, self.identity, self.api_jobs, self.job_owners, self.at)
            estimated = 0.0
            for f, amount in pending:
                estimated += amount
                output.append(dict(row_id='pending:'+f['id'], created_at=round(f['time_ms']), source='mv',
                                   type='generation', model=f['model'], workspace_id=workspace_id,
                                   workspace_name=f['workspace_name'], status=f['status'], state=None, error_code=None,
                                   charged=None, refunded=None, net=amount, pending=True))
            fully = lambda r: r['charged_c'] > 0 and r['charged_c'] == r['refunded_c'] and r['credits_c'] == 0
            result = dict(**metadata, used_real=cents/100, used_estimated=estimated, used=cents/100+estimated,
                          estimated_count=sum(r['pending'] for r in output), unknown_count=unknown,
                          generation_count=sum(r['type'] == 'generation' for r in rows),
                          refunded=sum(r['refunded_c'] for r in rows)/100,
                          failed_count=sum(r['type'] == 'generation' and bool(r['error_code']) for r in rows),
                          fully_refunded_count=sum(fully(r) for r in rows),
                          failed_refunded_count=sum(r['type'] == 'generation' and bool(r['error_code']) and fully(r) for r in rows),
                          overdue_pending_count=overdue, pending_count=sum(r['pending'] for r in output), rows=output,
                          sources=[dict(source=k, net=v/100) for k,v in sorted(sources.items())],
                          unlinked_api=sum(r['credits_c'] for r in rows
                                           if self.actor_identities[r['actor_user_id']][1])/100)
        self.cache[key] = result
        return result


_API_START = 1769958000000  # 2026-02-02 KST
_HOUR_MS = 3_600_000


def _detail_bounds(conn, at, date_from, date_to, time_from, time_to):
    """Mirror _agg_where's local date and inclusive final second, including invalid input."""
    bounds = conn.execute(
        "SELECT unixepoch(?, 'utc'), unixepoch(?, '+1 day', 'utc'), "
        "unixepoch(datetime(?), 'utc'), unixepoch(datetime(?), '+1 second', 'utc')",
        (date_from, date_to, time_from, time_to),
    ).fetchone()
    start, end = _API_START, at + 1
    for i, value in enumerate((date_from, date_to, time_from, time_to)):
        if value:
            if bounds[i] is None:
                return 0, 0
            if i % 2:
                end = min(end, bounds[i] * 1000)
            else:
                start = max(start, bounds[i] * 1000)
    return start, end


def _detail_day_coverage(conn, org, start, end, at):
    """KST day -> (window id, coverage end). Check duplicates before any person/space filter."""
    if start >= end:
        return {}
    windows = conn.execute(
        "SELECT w.* FROM hf_org_usage_window w WHERE org_id=? AND kind='day' "
        "AND start_ms>=? AND start_ms<? AND snapshot_version>0 "
        "AND actual_end_ms>=MIN(end_ms,?) "
        "AND NOT EXISTS(SELECT 1 FROM hf_org_usage_check c WHERE c.org_id=w.org_id "
        "AND c.start_ms<w.end_ms AND c.end_ms>w.start_ms AND c.state IN ('mismatch','duplicate'))",
        (org, today_start(start), end, at - _HOUR_MS),
    )
    days = {}
    for window in windows:
        day = window['start_ms']
        if day != today_start(day):
            continue
        selected, reason = usage_days([dict(window)], day, day + DAY_MS, at)
        if selected and not reason:
            days[day] = (window['id'], min(window['actual_end_ms'], day + DAY_MS, at))
    if len(days) > 1:
        by_id = {wid: day for day, (wid, _) in days.items()}
        for row in conn.execute(
            "SELECT json_group_array(window_id) FROM hf_org_usage_row "
            "WHERE window_id IN (SELECT value FROM json_each(?)) GROUP BY row_id HAVING COUNT(*)>1",
            (json.dumps(list(by_id)),),
        ):
            for wid in json.loads(row[0]):
                days.pop(by_id[wid], None)
    return days


def _detail_accounts(conn, org, accounts=None):
    from ..db import get_connection as content_connection

    by_actor = {}
    if accounts is None:
        with content_connection() as content:
            accounts = content.execute("SELECT email,creator_uid,status,name FROM account").fetchall()
    for account in accounts:
        by_actor.setdefault(account['creator_uid'], []).append(account)
    links = {r['actor_user_id']: r for r in conn.execute(
        "SELECT actor_user_id,state,account_email FROM hf_org_identity_link WHERE org_id=?", (org,))}
    return {actor: matches[0] for actor, matches in by_actor.items()
            if _actor_identity(actor, matches, links.get(actor))[0]}


def _kst_date(stamp):
    return datetime.fromtimestamp((stamp + 9 * _HOUR_MS) / 1000, timezone.utc).date().isoformat()


def _dashboard_days(conn, config, plan, period, anchor, at, spaces, date_from, date_to):
    org = config['org_id']
    end = today_start(at) + DAY_MS
    if date_to:
        last = conn.execute("SELECT unixepoch(?, '+1 day', 'utc')", (date_to,)).fetchone()[0]
        if last is None:
            return {}, [], True, []
        end = last * 1000
    windows = [dict(r) for r in conn.execute(
        "SELECT * FROM hf_org_usage_window WHERE org_id=? AND kind='day' AND start_ms<? "
        "AND start_ms>=COALESCE(unixepoch(?, 'utc')*1000,0)", (org, min(end, at), date_from))]
    if not windows:
        return {}, [], True, []
    if date_from:
        first = conn.execute("SELECT unixepoch(?, 'utc')", (date_from,)).fetchone()[0]
        if first is None:
            return {}, [], True, []
        start = first * 1000
    else:
        scope = "" if spaces is None else " AND workspace_id IN (SELECT value FROM json_each(?))"
        first = conn.execute(
            "SELECT MIN(julianday(created_at)) FROM team_generation_fact WHERE workspace_scope='team'" + scope,
            [] if spaces is None else [json.dumps(sorted(spaces))]).fetchone()[0]
        start = min((w['start_ms'] for w in windows if w['snapshot_version']), default=end)
        if first is not None:
            start = min(start, today_start(round((first - 2440587.5) * DAY_MS)))

    checks = conn.execute(
        "SELECT * FROM hf_org_usage_check WHERE org_id=? AND start_ms<? AND end_ms>? "
        "AND state IN ('mismatch','duplicate')", (org, end, start)).fetchall()
    found = [(row_id, json.loads(copies)) for row_id, copies in conn.execute(
        "SELECT r.row_id,json_group_array(json_array(w.start_ms,w.id)) FROM hf_org_usage_row r "
        "JOIN hf_org_usage_window w ON w.id=r.window_id "
        "WHERE w.org_id=? AND w.kind='day' AND w.start_ms>=? AND w.start_ms<? "
        "GROUP BY r.row_id HAVING COUNT(*)>1", (org, start, min(end, at)))]
    duplicates = [[day for day, _ in copies] for _, copies in found]
    # 창이 없는 과거와 먼 미래까지 날짜별로 돌지 않는다.
    by_period = {}
    for window in windows:
        day = _kst_date(window['start_ms'])
        key = plan.period_start(day, period, anchor)
        by_period.setdefault(key, []).append(window)
    days, ids = {}, []
    for key, part in by_period.items():
        lower = max(start, plan.day_ms(key))
        upper = min(end, plan.day_ms(plan.after_day(plan.period_end(key, period, anchor))))
        selected, reason = _select_days(part, config, duplicates, checks, lower, upper, at)
        if not reason:
            ids.extend(w['id'] for w in selected)
            for day in range(lower, upper, DAY_MS):
                days[day] = lower
    # 한 기간 안의 중복은 위에서 걸렀다. 두 기간에 걸친 같은 원장 행은 늦은 날 것 하나만 센다.
    used = set(ids)
    repeats = [[window_id, row_id] for row_id, copies in found
               for _, window_id in sorted(c for c in copies if c[1] in used)[:-1]]
    return days, ids, len(days) * DAY_MS < end - start, repeats


def _dashboard_pending(conn, org, at, days, spaces, emails, accounts):
    # 60분 안의 job만 후보로 좁히되 먼저 들어온 중복 팩트도 같은 순서로 판정한다.
    recent = conn.execute(
        "SELECT DISTINCT workspace_id FROM team_generation_fact WHERE workspace_scope='team' "
        "AND julianday(created_at) BETWEEN julianday(?/1000.0,'unixepoch') AND julianday(?/1000.0,'unixepoch')",
        (at - _HOUR_MS, at))
    targets = [r[0] for r in recent if r[0] and (spaces is None or r[0] in spaces)]
    periods = {days[d] for d in (today_start(at), today_start(at - _HOUR_MS)) if d in days}
    if not targets or not periods:
        return {}
    facts = manage_db.credit_facts(conn, targets, min(periods), today_start(at) + DAY_MS, recent_at=at)
    grouped = {}
    for f in facts:
        part = days.get(today_start(round(f['time_ms'])))
        email = f['account_email'] if emails is not None else None
        if part in periods and (emails is None or email in emails):
            grouped.setdefault((part, f['workspace_id'], email), []).append(f)
    observed, _, owners = _job_evidence(conn, {f['job_id'] for f in facts if f['job_id']}, org, at)
    by_email = {a['email']: (uid, None) for uid, a in accounts.items()}

    def identity(email):
        return by_email.get(email, (None, 'identity_unlinked'))

    chosen = []
    for (_, _, email), rows in grouped.items():
        chosen.extend(f for f, _ in _pending_facts(rows, email, identity, observed, owners, at)[0])
    # 기간이 여럿이어도 job 하나는 가장 이른 기록으로 한 번만 센다. 기간 안의 선택은 카드와 같은 순서로 둔다.
    pending = {}
    for f in sorted(chosen, key=lambda f: (f['time_ms'], f['id'])):
        pending.setdefault(f['job_id'], f['id'])
    return pending


def _dashboard_source(conn, filters, spaces, accounts, api_emails, days, ids, mixed, repeats, pending, aliases):
    where, args = manage_db._agg_where(**filters)
    actors = [[uid, a['email'], a['name']] for uid, a in accounts.items()
              if api_emails is None or a['email'] in api_emails]
    actor_join = 'LEFT JOIN' if api_emails is None else 'JOIN'
    api_scope = "r.workspace_id IS NOT NULL"
    replace = "workspace_scope='team' AND workspace_id IS NOT NULL"
    params = [json.dumps(actors), json.dumps(ids)]
    if spaces is not None:
        api_scope = "r.workspace_id IN (SELECT value FROM json_each(?))"
        params.append(json.dumps(sorted(spaces)))
    if repeats:
        api_scope += " AND (r.window_id,r.row_id) NOT IN (SELECT value->>0,value->>1 FROM json_each(?))"
        params.append(json.dumps(repeats))
    if filters['creator_uid'] == '__none__':
        api_scope += " AND a.uid IS NULL"
    params.append(json.dumps(list(pending)))

    uid = "creator_uid"
    if aliases:
        uid = "CASE WHEN creator_uid IN (account_email,'acct:'||account_email) THEN " \
              "COALESCE((SELECT value FROM json_each(?) WHERE key=account_email),creator_uid) ELSE creator_uid END"
        params.append(json.dumps(aliases))
    if spaces is not None and not filters['workspace_id']:
        replace += " AND workspace_id IN (SELECT value FROM json_each(?))"
        params.append(json.dumps(sorted(spaces)))
    if api_emails is not None:
        replace += " AND account_email IN (SELECT value FROM json_each(?))"
        params.append(json.dumps(sorted(api_emails)))
    # 연속 구간은 각 행을 현지 날짜 문자열로 변환할 필요가 없다.
    if mixed:
        covered = "date(created_at,'localtime') IN (SELECT value FROM json_each(?))"
        params.append(json.dumps([_kst_date(d) for d in days]))
    else:
        covered = ("julianday(created_at)>=julianday(?/1000.0,'unixepoch') "
                   "AND julianday(created_at)<julianday(?/1000.0,'unixepoch')")
        params.extend([min(days), max(days) + DAY_MS])
    keep_pending = "0"
    if pending:
        keep_pending = f"CASE WHEN id IN (SELECT value FROM json_each(?)) THEN {manage_db._CREDIT} ELSE 0 END"
        params.append(json.dumps(list(pending.values())))
    # API 구간 밖이거나 날짜·공간이 없는 팩트도 이미 센 job 이면 더하지 않는다.
    fallback = f"CASE WHEN job_id IN (SELECT job_id FROM counted) THEN 0 ELSE {manage_db._CREDIT} END"
    params.extend(args)
    owner = "creator_uid=r.uid"
    if aliases:
        owner = ("(creator_uid=r.uid OR creator_uid IN (r.email,'acct:'||r.email) "
                 "AND EXISTS(SELECT 1 FROM json_each(?) WHERE key=r.email AND value=r.uid))")
        params.append(json.dumps(aliases))
    api_where, api_args = manage_db._agg_where(
        None, None, filters['project_id'], None, model=filters['model'],
        time_from=filters['time_from'], time_to=filters['time_to'])
    params.extend(api_args)
    # 팩트의 건수·시간은 남기고 API 구간의 금액만 교체한다. 대표는 필터보다 먼저 고른다.
    sql = f"""
        WITH actors AS MATERIALIZED (
            SELECT value->>0 AS uid,value->>1 AS email,value->>2 AS name FROM json_each(?)
        ), paid AS (
            SELECT r.generation_id,r.type,r.workspace_id,r.created_at,r.model,r.output_type,r.credits_c,a.uid,a.email,a.name
            FROM hf_org_usage_row r {actor_join} actors a ON a.uid=r.actor_user_id
            WHERE r.window_id IN (SELECT value FROM json_each(?)) AND {api_scope}
        ), counted(job_id) AS (
            SELECT generation_id FROM paid WHERE generation_id!='' UNION ALL SELECT value FROM json_each(?)
        )
        SELECT {uid} AS creator_uid,creator_name,account_email,project_id,project_name,folder_path,
               model,output_type,created_at,elapsed_seconds,is_final,is_shared,real_credits,1 AS jobs,
               CASE WHEN {replace} THEN
                    CASE WHEN {covered}
                         THEN {keep_pending} ELSE {fallback} END
                    WHEN workspace_scope='team' AND workspace_id IS NOT NULL THEN {manage_db._CREDIT}
                    ELSE {fallback} END AS amount,0 AS net_c,0 AS outside_c
        FROM team_generation_fact {where}
        UNION ALL
        SELECT * FROM (
            SELECT r.uid,CASE WHEN r.uid IS NULL THEN '미연결' ELSE COALESCE(f.creator_name,r.name) END,
                   r.email,f.project_id,f.project_name,f.folder_path,
                   COALESCE(NULLIF(f.model,''),r.model) AS model,COALESCE(NULLIF(f.output_type,''),r.output_type) AS output_type,
                   datetime(r.created_at/1000,'unixepoch') AS created_at,0,0,0,NULL,0,0,r.credits_c,
                   CASE WHEN f.id IS NULL THEN r.credits_c ELSE 0 END
            FROM paid r LEFT JOIN team_generation_fact f ON f.rowid=(
                SELECT rowid FROM team_generation_fact INDEXED BY idx_tgf_job
                WHERE r.type='generation' AND job_id=r.generation_id AND job_id!=''
                  AND workspace_scope='team' AND workspace_id=r.workspace_id
                  AND {owner} AND account_email=r.email
                ORDER BY {manage_db._DETAIL_ORDER} LIMIT 1
            )
        ) {api_where}
    """
    return conn, sql, params


def dashboard_usage(query, plan, *, allowed_spaces, credit_period=None, bucket=None, **filters):
    from ..db import get_connection as content_connection

    at = now_ms()
    workspace = filters['workspace_id']
    spaces = allowed_spaces
    if workspace:
        spaces = {workspace} if spaces is None else spaces & {workspace}
    options = {'bucket': bucket} if bucket else {}

    if spaces == set() or filters['account_emails'] == []:
        return query(**filters, **options), 'facts'
    with manage_db.get_connection() as conn:
        conn.execute('BEGIN')

        def fallback():
            return query(_net=(conn, None, None), **filters, **options), 'facts'

        try:
            config = read_config(conn)
        except UsageError as exc:
            if exc.code != 'not_initialized':
                raise
            return fallback()
        org = config['org_id']
        if not org:
            return fallback()
        viewer, uid = filters['viewer'], filters['creator_uid']
        emails = filters['account_emails']
        with content_connection() as content:
            content.execute('BEGIN')
            topup = None
            if workspace and content.execute("SELECT 1 FROM pragma_table_info('workspace_credit_plan') "
                                             "WHERE name='topup_day'").fetchone():
                topup = content.execute('SELECT topup_day FROM workspace_credit_plan WHERE workspace_id=?',
                                        (workspace,)).fetchone()
            accounts = content.execute('SELECT email,creator_uid,status,name FROM account').fetchall()
            reported = dict(content.execute('SELECT account_email,creator_uid FROM workspace_member WHERE workspace_id=?',
                                            (workspace,)))
        aliases = {}
        if not viewer:
            owners = conn.execute(
                "SELECT DISTINCT account_email,creator_uid FROM team_generation_fact WHERE workspace_scope='team' "
                "AND (? IS NULL OR workspace_id=?)", (workspace, workspace)).fetchall()
            people = plan.usage_people(accounts, owners, reported, ([a['email'] for a in accounts],))
            legacy = {r['account_email'] for r in owners
                      if r['creator_uid'] in (r['account_email'], 'acct:' + r['account_email'])}
            aliases = {email: owner for owner, addresses in people.items() for email in addresses & legacy}
            if uid and uid != '__none__':
                if uid not in people:
                    return fallback()
                emails = sorted(people[uid] if emails is None else people[uid].intersection(emails))
                filters.update(creator_uid=None, account_emails=emails)
        if not config['enabled'] or config['restore_paused'] or emails == []:
            return fallback()
        days, ids, mixed, repeats = _dashboard_days(conn, config, plan, credit_period or 'month', topup[0] if topup else 1,
                                          at, spaces, filters['date_from'], filters['date_to'])
        if not ids:
            return fallback()
        linked = _detail_accounts(conn, org, accounts)
        if viewer:
            if viewer[0] not in linked or linked[viewer[0]]['email'] != viewer[1]:
                return fallback()
            emails = [viewer[1]]
        api_emails = None
        if emails is not None:
            api_emails = set(emails).intersection(a['email'] for a in linked.values())
            if not api_emails:
                return fallback()
        pending = _dashboard_pending(conn, org, at, days, spaces, api_emails, linked)
        source = _dashboard_source(conn, filters, spaces, linked, api_emails, days, ids, mixed, repeats, pending, aliases)
        basis = 'mixed' if mixed or (emails is not None and len(api_emails) < len(emails)) else 'api'
        return query(_net=source, **options), basis


def _detail_job_matches(conn, org, jobs, days, start, end, at):
    """Look beyond the filters for ownership and observations, never for report amounts."""
    owners, representatives, observed, amounts = {}, {}, {}, {}
    first_day = today_start(start)
    ordered = sorted(jobs)
    for offset in range(0, len(ordered), 800):
        chunk = ordered[offset:offset + 800]
        marks = ','.join('?' for _ in chunk)
        observed_spaces = set()
        for r in conn.execute(
            "SELECT r.generation_id,r.actor_user_id,r.workspace_id,r.created_at,"
            "r.charged_c,r.refunded_c,r.credits_c,w.start_ms "
            "FROM hf_org_usage_row r INDEXED BY idx_hf_org_generation "
            "CROSS JOIN hf_org_usage_window w ON w.id=r.window_id "
            f"WHERE r.generation_id IN ({marks}) AND r.type='generation' AND w.org_id=? "
            "AND w.kind='day' AND w.contract_version=1 AND w.success_complete=1 AND w.snapshot_version>0 "
            "AND w.end_ms=w.start_ms+? AND w.start_ms<? AND w.start_ms>=? "
            "AND w.actual_start_ms=w.start_ms AND w.actual_end_ms>=MIN(w.end_ms,?) "
            "AND NOT EXISTS(SELECT 1 FROM hf_org_usage_check c WHERE c.org_id=w.org_id "
            "AND c.start_ms<w.end_ms AND c.end_ms>w.start_ms AND c.state IN ('mismatch','duplicate'))",
            (*chunk, org, DAY_MS, at, _API_START, at - _HOUR_MS),
        ):
            day = r['start_ms']
            if day != today_start(day) or (first_day <= day < end and day not in days):
                continue
            job = r['generation_id']
            observed.setdefault(job, set()).add(r['actor_user_id'])
            key = (job, r['workspace_id'])
            observed_spaces.add(key)
            if day not in days or not start <= r['created_at'] < end:
                continue
            charged, refunded, net = amounts.get(key, (0, 0, 0))
            amounts[key] = charged + r['charged_c'], refunded + r['refunded_c'], net + r['credits_c']

        # Space qualifies the fact, but must not create another representative for the same owner/job.
        for f in conn.execute(
            "SELECT id,job_id,account_email,creator_uid,workspace_scope,workspace_id "
            f"FROM team_generation_fact INDEXED BY idx_tgf_job WHERE job_id IN ({marks}) "
            f"ORDER BY {manage_db._DETAIL_ORDER}", chunk,
        ):
            job = f['job_id']
            owner = (f['creator_uid'], f['account_email'])
            owners.setdefault(job, set()).add(owner)
            if f['workspace_scope'] == 'team' and (job, f['workspace_id']) in observed_spaces:
                representatives.setdefault((job, owner), f['id'])
    return owners, representatives, observed, amounts


def _detail_actor_hash(value: str) -> str:
    # Match services.hf_org_usage_key.hashed without importing it back into repo.
    return hashlib.sha256(value.encode("utf-8")).hexdigest()[:16]


def _detail_api_rows(conn, org, days, start, end, accounts, spaces, viewer, creator_uid, emails):
    args = [json.dumps([wid for wid, _ in days.values()]), start, end]
    filters = ""
    if spaces is not None:
        filters += " AND workspace_id IN (SELECT value FROM json_each(?))"
        args.append(json.dumps(sorted(spaces)))
    if viewer or creator_uid:
        filters += " AND actor_user_id=?"
        args.append(viewer[0] if viewer else creator_uid)

    # Anti-join against *all* facts, even when their creator, date or workspace was filtered out.
    rows = conn.execute(
        "SELECT row_id,type,created_at,workspace_name,actor_user_id,model,model_name,output_type,status,"
        "generation_id,surface,charged_c,refunded_c,credits_c,"
        "datetime(created_at/1000,'unixepoch','localtime') AS created_local "
        "FROM hf_org_usage_row r INDEXED BY idx_hf_org_workspace_actor "
        "WHERE window_id IN (SELECT value FROM json_each(?)) AND created_at>=? AND created_at<? "
        "AND (type='charge' OR (type='generation' AND (NULLIF(generation_id,'') IS NULL OR NOT EXISTS("
        "SELECT 1 FROM team_generation_fact f WHERE f.job_id=r.generation_id))))" + filters, args,
    )
    for r in rows:
        actor = r['actor_user_id']
        account = accounts.get(actor)
        if account:
            email, uid, name = account['email'], actor, account['name']
            if (viewer and viewer != (uid, email)) or (emails is not None and email not in emails):
                continue
        elif viewer or creator_uid or emails is not None:
            continue
        else:
            email, uid, name = None, None, '미연결 #' + _detail_actor_hash(org + ':' + (actor or ''))
        charge = r['type'] == 'charge'
        source = ('charge' if charge else 'web' if not r['surface'] else
                  r['surface'] if r['surface'] in ('claude_code', 'mcp') else 'other')
        local = r['created_local']
        yield r['created_at'], r['row_id'], dict(
            date=local[:10], created_local=local, workspace_name=r['workspace_name'],
            project_id=None, project_name=None, folder_path=None,
            user_email=email, user_id=uid, user_name=name, model=r['model_name'] or r['model'] or '',
            output_type=r['output_type'], status=r['status'], credits=None, credit_basis=None,
            elapsed_seconds=None, duration_seconds=None, result_count=None,
            started_local=None, completed_local=None,
            is_final=None, is_shared=None, is_deleted=None, job_id=None if charge else r['generation_id'],
            hf_source=source, hf_basis='applied', hf_charged=r['charged_c'] / 100,
            hf_refunded=r['refunded_c'] / 100, hf_net=r['credits_c'] / 100,
        )


def usage_detail_export_with_hf(
    *, allowed_spaces: set[str] | None, viewer=None, account_emails=None,
    date_from=None, date_to=None, time_from=None, time_to=None,
    project_id=None, creator_uid=None, workspace_id=None, model=None,
):
    """Read one manage DB snapshot. Only authenticated read_all passes unrestricted spaces."""
    at = now_ms()
    spaces = allowed_spaces
    if workspace_id:
        spaces = {workspace_id} if spaces is None else spaces & {workspace_id}
    with manage_db.get_connection() as conn:
        conn.execute("BEGIN")
        facts = manage_db._query_usage_detail_rows(
            conn, date_from, date_to, project_id, creator_uid, workspace_id, model,
            viewer, account_emails, time_from, time_to, include_match_fields=True,
        )
        if account_emails == []:
            return []
        days = {}
        if spaces is None or spaces:
            try:
                config = read_config(conn)
            except UsageError as exc:
                if exc.code != 'not_initialized':
                    raise
                config = {}
            org = config.get('org_id')
            if org and config['enabled'] and not config['restore_paused']:
                start, end = _detail_bounds(conn, at, date_from, date_to, time_from, time_to)
                days = _detail_day_coverage(conn, org, start, end, at)

        result = []
        candidates = []
        for row in facts:
            fid, scope = row.pop('id'), row.pop('workspace_scope')
            space, stamp = row.pop('workspace_id'), row.pop('time_ms')
            row.update(hf_source='mv', hf_basis='unavailable', hf_charged=None, hf_refunded=None, hf_net=None)
            result.append((stamp, '', row))
            if stamp is None or stamp > at or today_start(stamp) not in days:
                continue
            if spaces is not None and space not in spaces:
                continue
            row['hf_basis'] = 'not_found'
            if scope == 'team' and space and row['job_id']:
                candidates.append((row, fid, space, stamp))

        include_api = not project_id and not model and creator_uid != '__none__'
        if not days or not (candidates or include_api):
            return facts
        accounts = _detail_accounts(conn, org)
        jobs = {row['job_id'] for row, *_ in candidates}
        owners, representatives, observed, amounts = _detail_job_matches(conn, org, jobs, days, start, end, at)
        for row, fid, space, stamp in candidates:
            job, actor, email = row['job_id'], row['user_id'], row['user_email']
            owner = (actor, email)
            if actor not in accounts or accounts[actor]['email'] != email:
                continue
            if job in observed:
                if observed[job] != {actor} or (job, space) not in amounts:
                    continue
                if representatives.get((job, owner)) != fid:
                    row['hf_basis'] = 'duplicate'
                    continue
                charged, refunded, net = amounts[job, space]
                row.update(hf_basis='applied', hf_charged=charged / 100, hf_refunded=refunded / 100, hf_net=net / 100)
            elif (owners.get(job) == {owner} and row['status'] not in ('failed', 'nsfw')
                  and days[today_start(stamp)][1] <= stamp and at - stamp <= _HOUR_MS):
                row['hf_basis'] = 'pending'

        if include_api:
            emails = None if account_emails is None else set(account_emails)
            result.extend(_detail_api_rows(conn, org, days, start, end, accounts, spaces, viewer, creator_uid, emails))
    # Stable sort keeps the original MV order at a tie. Undated tombstones stay last.
    result.sort(key=lambda item: (item[0] is None, item[0], item[1]))
    return [row for _, _, row in result]
