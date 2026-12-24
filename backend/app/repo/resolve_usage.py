"""계정 DB의 Resolve 프로젝트별 완전한 사용 기록."""
import json
from collections import Counter
from datetime import datetime, timezone

from .. import rbac
from ..db import get_connection


def local_rows(ids):
    rows = []
    with get_connection() as conn:
        for start in range(0, len(ids), 500):
            batch = ids[start:start + 500]
            marks = ",".join("(?)" for _ in batch)
            rows.extend(dict(row) for row in conn.execute(
                f"WITH wanted(value) AS (VALUES {marks}) "
                "SELECT id, job_id, project_id FROM generation WHERE "
                "id IN (SELECT value FROM wanted) OR job_id IN (SELECT value FROM wanted)", batch))
    return rows


def snapshot(quick=None):
    """quick = (프로젝트, 쓰는 결과물, 뺀 결과물): 아직 기록하지 않고 화면에만 먼저 얹는 표시."""
    quick_rid, on, off = quick or (None, (), ())
    with get_connection() as conn:
        conn.execute("BEGIN")
        keys = {(pid, key) for rid, pid, key in conn.execute(
                    "SELECT resolve_project_id, project_id, generation_key FROM resolve_usage")
                if rid != quick_rid or (pid, key) not in off}.union(on)
        reports = conn.execute("SELECT * FROM resolve_usage_report ORDER BY resolve_project_id")
        return {"keys": [list(row) for row in sorted(keys)], "removed": [list(row) for row in sorted(set(off) - keys)], "reports": [dict(row) for row in reports]}


def replace(rid, name, keys, unknown, confirmed, current, removed=frozenset):
    """removed() = 뺀 것이 확인된 결과물(쓰기 잠금을 얻은 뒤 다시 묻는다). None = 기다리는 새 읽기에 다시 놓은 것이 있다(지우지 않는다). 사라지는 것이 모두 여기 있고 못 알아본 항목이 늘지 않았으면 다시 읽지 않고 지운다."""
    with get_connection() as conn:
        for begin in ("BEGIN", "BEGIN IMMEDIATE"):
            conn.execute(begin)
            old = {tuple(row) for row in conn.execute(
                "SELECT project_id, generation_key FROM resolve_usage WHERE resolve_project_id=?", (rid,))}
            report = conn.execute("SELECT name,unknown_count FROM resolve_usage_report WHERE resolve_project_id=?", (rid,)).fetchone()
            if report and tuple(report) == (name, unknown) and keys == old:
                return "same"
            lost = Counter(key for _, key in old) - Counter(key for _, key in keys)
            gone = removed()
            if lost and (gone is None or not confirmed and (lost.keys() - gone or unknown > (report[1] if report else 0))):
                return "confirm"
            if begin == "BEGIN":
                conn.execute("COMMIT")
        conn.execute("DELETE FROM resolve_usage WHERE resolve_project_id=?", (rid,))
        conn.executemany("INSERT INTO resolve_usage(resolve_project_id,project_id,generation_key) VALUES(?,?,?)",
                         [(rid, project, key) for project, key in keys])
        conn.execute(
            "INSERT INTO resolve_usage_report(resolve_project_id,name,seq,read_at,unknown_count) VALUES(?,?,1,?,?) "
            "ON CONFLICT(resolve_project_id) DO UPDATE SET name=excluded.name,seq=seq+1,"
            "read_at=excluded.read_at,unknown_count=excluded.unknown_count",
            (rid, name, datetime.now(timezone.utc).isoformat(timespec="seconds"), unknown))
        if not current():
            raise RuntimeError("사용 기록을 읽는 동안 연결이 바뀌었습니다")
    return "changed"


def team_projects(conn, uid, read_all):
    if read_all:
        return {row[0] for row in conn.execute("SELECT id FROM project")}
    return {pid for pid, roles in conn.execute(
        "SELECT m.project_id,m.project_role FROM project_member m JOIN project p ON p.id=m.project_id "
        "WHERE m.creator_uid=?", (uid,)) if rbac.parse_project_roles(roles)}


def committed_usage():
    result = {}
    with get_connection() as conn:
        for rid, pid, key in conn.execute(
                "SELECT r.resolve_project_id,u.project_id,u.generation_key FROM resolve_usage_report r "
                "LEFT JOIN resolve_usage u USING(resolve_project_id)"):
            keys = result.setdefault(rid, set())
            if pid is not None:
                keys.add((pid, key))
    return result


def used_for_edit(conn, gen):
    # 마지막 보고는 내용이 같으면 갱신되지 않는다. 시각에 관계없이 사용 중인 항목만 지킨다.
    return conn.execute(
        "SELECT 1 FROM resolve_usage_team WHERE project_id=? AND generation_id=? "
        "UNION ALL SELECT 1 FROM resolve_usage WHERE project_id=? AND generation_key IN (?,?) LIMIT 1",
        (gen["project_id"], gen["id"], gen["project_id"], gen["id"], gen["job_id"])).fetchone() is not None


def unused_finals(conn, pid):
    return conn.execute(
        "SELECT g.id,g.job_id,g.project_id,g.creator_uid,g.folder_path,g.share_revision,1 AS shared,"
        "(SELECT file_path FROM asset a WHERE a.generation_id=g.id ORDER BY a.id LIMIT 1) AS file_path "
        "FROM generation g JOIN share s ON s.generation_id=g.id "
        "WHERE g.project_id=? AND g.deleted_at IS NULL AND g.status='done' AND g.is_final=1 AND g.is_held=0 "
        "AND g.id NOT IN (SELECT generation_id FROM resolve_usage_team WHERE project_id=?) "
        "AND g.id NOT IN (SELECT generation_key FROM resolve_usage WHERE project_id=?) "
        "AND (g.job_id IS NULL OR g.job_id NOT IN (SELECT generation_key FROM resolve_usage WHERE project_id=?)) "
        "ORDER BY g.folder_path,g.id", (pid, pid, pid, pid))


def team_keys(conn, projects, email):
    """mine = 요청한 계정만 쓴다고 보고한 것 — 그 PC 에서 뺀 직후 자기 옛 보고를 가리는 데 쓴다."""
    keys, others = set(), set()
    for pid, key, reporter, roles, membership in conn.execute(
            "SELECT u.project_id,COALESCE(NULLIF(g.job_id,''),g.id),a.email,a.global_role,m.project_role "
            "FROM resolve_usage_team u JOIN resolve_usage_team_report r USING(reporter,resolve_project_id,project_id) "
            "JOIN account a ON a.email=r.account_email AND a.status='approved' "
            "LEFT JOIN project_member m ON m.project_id=u.project_id "
            "AND m.creator_uid=COALESCE(NULLIF(TRIM(a.creator_uid),''),'acct:'||a.email) "
            "JOIN generation g ON g.id=u.generation_id AND g.project_id=u.project_id "
            "JOIN share s ON s.generation_id=g.id WHERE g.deleted_at IS NULL "
            "AND u.project_id IN (SELECT value FROM json_each(?))", (json.dumps(list(projects)),)):
        if rbac.has_global_cap(roles, "read_all") or rbac.parse_project_roles(membership):
            keys.add((pid, key))
            if reporter != email:
                others.add((pid, key))
    return {"keys": sorted(keys), "mine": sorted(keys - others)}


def team_state(conn, projects, reporter, email, rids):
    allowed = json.dumps(list(projects))
    shared = {}
    for pid, key, gid in conn.execute(
            "SELECT g.project_id,COALESCE(NULLIF(g.job_id,''),g.id),g.id FROM share s "
            "JOIN generation g ON s.generation_id=g.id WHERE g.deleted_at IS NULL "
            "AND g.project_id IN (SELECT value FROM json_each(?))", (allowed,)):
        shared.setdefault(pid, []).append((key, gid))
    reports = {rid: {} for rid in rids}
    for rid, pid, seq, same_account, gid, visible in conn.execute(
            "SELECT r.resolve_project_id,r.project_id,r.seq,r.account_email=?,u.generation_id,s.generation_id "
            "FROM resolve_usage_team_report r LEFT JOIN resolve_usage_team u USING(reporter,resolve_project_id,project_id) "
            "LEFT JOIN generation g ON g.id=u.generation_id AND g.project_id=r.project_id AND g.deleted_at IS NULL "
            "LEFT JOIN share s ON s.generation_id=g.id WHERE r.reporter=? "
            "AND r.resolve_project_id IN (SELECT value FROM json_each(?)) "
            "AND r.project_id IN (SELECT value FROM json_each(?))", (email, reporter, json.dumps(rids), allowed)):
        report = reports[rid].setdefault(pid, {"seq": seq, "ids": [], "stale": False, "other_account": not same_account})
        if not same_account:
            continue
        if visible:
            report["ids"].append(visible)
        elif gid:
            report["stale"] = True
    return {"shared": shared, "reports": reports}


def replace_team(conn, reporter, email, rid, pid, seq, ids):
    scope = (reporter, rid, pid)
    where = " WHERE reporter=? AND resolve_project_id=? AND project_id=?"
    report = conn.execute("SELECT seq,account_email FROM resolve_usage_team_report" + where, scope).fetchone()
    previous = {row[0] for row in conn.execute("SELECT generation_id FROM resolve_usage_team" + where, scope)}
    handoff = report is not None and report[1] != email
    if report and (seq < report[0] or (seq == report[0] and (handoff or ids != previous))):
        raise ValueError("사용 기록 순번이 맞지 않습니다")
    ordered = list(ids)
    for start in range(0, len(ordered), 500):
        batch = ordered[start:start + 500]
        marks = ",".join("?" for _ in batch)
        actual = conn.execute(
            "SELECT DISTINCT g.id FROM generation g JOIN share s ON s.generation_id=g.id "
            f"WHERE g.project_id=? AND g.deleted_at IS NULL AND g.id IN ({marks})", [pid, *batch])
        if {row[0] for row in actual} != set(batch):
            raise ValueError("공유 상태가 바뀌었습니다")
    if report and seq == report[0]:
        return False
    conn.execute(
        "INSERT INTO resolve_usage_team_report(reporter,resolve_project_id,project_id,account_email,seq,read_at) "
        "VALUES(?,?,?,?,?,?) ON CONFLICT(reporter,resolve_project_id,project_id) DO UPDATE SET "
        "account_email=excluded.account_email,seq=excluded.seq,read_at=excluded.read_at",
        (*scope, email, seq, datetime.now(timezone.utc).isoformat(timespec="seconds")))
    if ids == previous:
        return handoff and bool(ids)
    conn.execute("DELETE FROM resolve_usage_team" + where, scope)
    conn.executemany("INSERT INTO resolve_usage_team(reporter,resolve_project_id,project_id,generation_id) "
                     "VALUES(?,?,?,?)", [(*scope, gid) for gid in ids])
    return True
