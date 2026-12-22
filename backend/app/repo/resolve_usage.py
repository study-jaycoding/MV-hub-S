"""계정 DB의 Resolve 프로젝트별 완전한 사용 기록."""
from collections import Counter
from datetime import datetime, timezone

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


def snapshot():
    with get_connection() as conn:
        conn.execute("BEGIN")
        keys = conn.execute("SELECT DISTINCT project_id, generation_key FROM resolve_usage ORDER BY 1,2")
        reports = conn.execute("SELECT * FROM resolve_usage_report ORDER BY resolve_project_id")
        return {"keys": [list(row) for row in keys], "reports": [dict(row) for row in reports]}


def replace(rid, name, keys, unknown, confirmed, current):
    with get_connection() as conn:
        for begin in ("BEGIN", "BEGIN IMMEDIATE"):
            conn.execute(begin)
            old = {tuple(row) for row in conn.execute(
                "SELECT project_id, generation_key FROM resolve_usage WHERE resolve_project_id=?", (rid,))}
            report = conn.execute("SELECT name,unknown_count FROM resolve_usage_report WHERE resolve_project_id=?", (rid,)).fetchone()
            if report and tuple(report) == (name, unknown) and keys == old:
                return "same"
            if not confirmed and Counter(key for _, key in old) - Counter(key for _, key in keys):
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
