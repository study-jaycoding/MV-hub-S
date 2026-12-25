"""DB 스키마 마이그레이션 — schema.sql 적용 전후로 도는 멱등 구조 보강.

db.py 에서 분리(순수 재조직 — 동작 변경 없음). conn 만 받아 스키마를 mutate 하는 자족 모듈(sqlite3 만 의존).
init_db(db.py) 가 _pre_migrate → executescript(schema) → _migrate 순으로 호출한다.
"""
from __future__ import annotations

import json
import logging
import sqlite3
from pathlib import Path


_PROJECT_ACTIVE_NAME_INDEX = "idx_project_active_name"


def _migrate_comfy_canvas_runs(conn: sqlite3.Connection) -> None:
    conn.execute("""CREATE TABLE IF NOT EXISTS comfy_canvas_run (
        attempt_id TEXT PRIMARY KEY, owner TEXT NOT NULL, hub_id TEXT NOT NULL,
        device_id TEXT NOT NULL, job_id TEXT NOT NULL UNIQUE, request_fp TEXT NOT NULL,
        run_group_id TEXT NOT NULL, group_seq INTEGER NOT NULL, copy_index INTEGER NOT NULL,
        scene_id TEXT NOT NULL, card_id TEXT NOT NULL, config_fp TEXT NOT NULL, input_fp TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'accepted', result_revision INTEGER NOT NULL DEFAULT 0,
        disposition TEXT, outputs_enumerated INTEGER NOT NULL DEFAULT 0,
        context_json TEXT NOT NULL DEFAULT '{}', created_at REAL NOT NULL, updated_at REAL NOT NULL
    )""")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_comfy_canvas_owner_state ON comfy_canvas_run(owner,state)")
    # No generation FK: moving a generation to trash must not erase its receipt.
    conn.execute("""CREATE TABLE IF NOT EXISTS comfy_canvas_output (
        attempt_id TEXT NOT NULL REFERENCES comfy_canvas_run(attempt_id), output_key TEXT NOT NULL,
        kind TEXT NOT NULL, text TEXT, generation_id TEXT, state TEXT NOT NULL,
        metadata_json TEXT NOT NULL DEFAULT '{}', PRIMARY KEY (attempt_id,output_key)
    )""")


def _migrate_share_state_intent(conn: sqlite3.Connection) -> None:
    """공유 서버 권위 상태를 로컬 미러로 수렴시키는 write-ahead 원장을 보장한다."""
    conn.execute(
        "CREATE TABLE IF NOT EXISTS share_state_intent ("
        "intent_id TEXT PRIMARY KEY,"
        "server_origin TEXT NOT NULL,"
        "server_generation_id TEXT,"
        "job_anchor TEXT,"
        "local_id TEXT,"
        "operation_kind TEXT NOT NULL,"
        "desired_shared INTEGER NOT NULL CHECK(desired_shared IN (0,1)),"
        "desired_final INTEGER NOT NULL CHECK(desired_final IN (0,1)),"
        "desired_held INTEGER CHECK(desired_held IN (0,1)),"
        "base_shared INTEGER NOT NULL CHECK(base_shared IN (0,1)),"
        "base_final INTEGER NOT NULL CHECK(base_final IN (0,1)),"
        "base_held INTEGER CHECK(base_held IN (0,1)),"
        "expected_final_by TEXT,"
        "intent_seq INTEGER NOT NULL,"
        "status TEXT NOT NULL CHECK(status IN ("
        "'prepared','pending','waiting_local','auth_required',"
        "'converged','superseded','blocked','rejected'"
        ")),"
        "claim_token TEXT,"
        "lease_until TEXT,"
        "fail_streak INTEGER NOT NULL DEFAULT 0,"
        "next_retry_at TEXT,"
        "last_error_code TEXT,"
        "observed_state_json TEXT,"
        "observed_at TEXT,"
        "created_at TEXT NOT NULL,"
        "updated_at TEXT NOT NULL,"
        "last_attempt_at TEXT,"
        "CHECK (desired_final=0 OR desired_shared=1),"
        "CHECK (server_generation_id IS NOT NULL OR job_anchor IS NOT NULL)"
        ")"
    )
    intent_cols = {row[1] for row in conn.execute("PRAGMA table_info(share_state_intent)")}
    for column in ("desired_held", "base_held"):
        if column not in intent_cols:
            # NULL은 보류축을 주장하지 않은 과거 의도다. False로 채우지 않는다.
            conn.execute(
                f"ALTER TABLE share_state_intent ADD COLUMN {column} INTEGER "
                f"CHECK({column} IN (0,1))"
            )
    conn.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_ssi_origin_uuid "
        "ON share_state_intent(server_origin, server_generation_id) "
        "WHERE server_generation_id IS NOT NULL"
    )
    conn.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_ssi_origin_anchor "
        "ON share_state_intent(server_origin, job_anchor) "
        "WHERE job_anchor IS NOT NULL AND server_generation_id IS NULL"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_ssi_due "
        "ON share_state_intent(status, next_retry_at)"
    )
    # prepared 직후 claim_token 재조회가 전수 스캔이던 것(R6 1-L) — claim 중 행만
    # 부분 인덱스. 열은 (claim_token, server_origin) — R5 2-A 의 최종 SELECT
    # (claim_token+origin 조건)까지 커버한다(코덱스 확정).
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_ssi_claim_token "
        "ON share_state_intent(claim_token, server_origin) WHERE claim_token IS NOT NULL"
    )


def _backfill_workspace_registry(conn: sqlite3.Connection) -> None:
    """기존 ``hf_status:<email>`` JSON에서 확인 가능한 팀 워크스페이스 접근관계를 1회성 보강한다.

    INSERT OR IGNORE만 사용해 재부팅이 오래된 JSON의 last_seen_at을 현재 시각으로 갱신하지 않게 한다.
    """
    rows = conn.execute(
        "SELECT key, value FROM app_setting WHERE key LIKE 'hf_status:%'"
    ).fetchall()
    for row in rows:
        email = str(row["key"]).split("hf_status:", 1)[-1].strip().lower()
        if not email:
            continue
        try:
            status = json.loads(row["value"]) if row["value"] else None
        except (TypeError, ValueError):
            continue
        if not isinstance(status, dict) or not isinstance(status.get("workspaces"), list):
            continue
        account = conn.execute(
            "SELECT creator_uid FROM account WHERE email=?", (email,)
        ).fetchone()
        creator_uid = account["creator_uid"] if account else None
        for workspace in status["workspaces"]:
            if not isinstance(workspace, dict):
                continue
            workspace_id = str(workspace.get("id") or "").strip()
            workspace_name = str(workspace.get("name") or "").strip()
            if not workspace_id or not workspace_name:
                continue
            credits = workspace.get("credits")
            try:
                credits = float(credits) if credits is not None else None
            except (TypeError, ValueError):
                credits = None
            conn.execute(
                "INSERT OR IGNORE INTO workspace_registry(id,name,plan_type,credits) VALUES(?,?,?,?)",
                (workspace_id, workspace_name, workspace.get("plan_type"), credits),
            )
            conn.execute(
                "INSERT OR IGNORE INTO workspace_member"
                "(workspace_id,account_email,creator_uid,user_role,is_selected,is_available) "
                "VALUES(?,?,?,?,?,1)",
                (
                    workspace_id,
                    email,
                    creator_uid,
                    workspace.get("user_role"),
                    1 if workspace.get("is_selected") else 0,
                ),
            )


def _backfill_member_removal_tombstones(conn: sqlite3.Connection) -> int:
    """과거 수동 제거(✕ 감사 이벤트)를 수동 제외 tombstone 으로 이관(멱등).

    tombstone 도입 이전의 remove_project_member 는 멤버 행만 지웠다 — 그대로 두면 워크스페이스
    자동 편입이 첫 계정 보고 때 그 사람을 되살린다. 감사 이벤트 중 '그 제거보다 더 최신의
    재추가(역할 지정)가 없는' 제거만 이관하고, 지금 멤버로 있는 사람은 건드리지 않는다.
    acct: 시절 target 은 감사에 지문화(account:…)돼 복구 불가 — user_ 원문 uid 만 대상.
    매 부팅 실행해도 안전: 업그레이드 후의 수동 재추가는 더 최신 감사 이벤트가 남아 제외된다."""
    try:
        return _insert_member_removal_tombstones(conn)
    except sqlite3.OperationalError as e:
        # 극구버전 재구성 잔재(project 가 PK 없는 CREATE AS 테이블) 위에서 _migrate 만 단독
        # 실행되면 FK 자식 테이블 쓰기가 mismatch 로 컴파일 실패한다. 실제 부팅 경로는
        # executescript(schema.sql)가 먼저 project 정형을 보장하므로 도달하지 않고,
        # 다음 정상 부팅에서 멱등 재시도된다. 다른 오류는 그대로 올린다.
        if "foreign key mismatch" not in str(e):
            raise
        return 0


def _insert_member_removal_tombstones(conn: sqlite3.Connection) -> int:
    return conn.execute(
        "INSERT OR IGNORE INTO project_member_removed(project_id, creator_uid, removed_at) "
        "SELECT e.project_id, e.target_id, e.created_at FROM audit_event e "
        "WHERE e.action='project.member_removed' "
        "AND e.project_id IS NOT NULL AND e.target_id IS NOT NULL "
        "AND e.target_id NOT LIKE 'account:%' "
        "AND EXISTS(SELECT 1 FROM project p WHERE p.id=e.project_id) "
        "AND NOT EXISTS(SELECT 1 FROM project_member m "
        "WHERE m.project_id=e.project_id AND m.creator_uid=e.target_id) "
        "AND NOT EXISTS(SELECT 1 FROM audit_event r "
        "WHERE r.action='project.member_roles_changed' "
        "AND r.project_id=e.project_id AND r.target_id=e.target_id "
        "AND (r.created_at > e.created_at OR (r.created_at=e.created_at AND r.id>e.id)))"
    ).rowcount


def _backfill_generation_workspace_names(conn: sqlite3.Connection) -> int:
    """등록부 ID와 정확히 일치하는 옛 팀 생성물의 비어 있는 이름만 보강한다.

    ID가 없거나 등록부에 없는 행은 추측해서 바꾸지 않는다. 이미 이름이 있는 행도 보존한다.
    """
    generation_columns = {
        row[1] for row in conn.execute("PRAGMA table_info(generation)")
    }
    registry_exists = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_registry'"
    ).fetchone()
    required = {"workspace_scope", "workspace_id", "workspace_name"}
    if not registry_exists or not required.issubset(generation_columns):
        return 0
    cursor = conn.execute(
        "UPDATE generation AS g SET workspace_name=("
        "SELECT w.name FROM workspace_registry w WHERE w.id=g.workspace_id"
        ") WHERE g.workspace_scope='team' "
        "AND TRIM(COALESCE(g.workspace_name,''))='' "
        "AND EXISTS(SELECT 1 FROM workspace_registry w "
        "WHERE w.id=g.workspace_id AND TRIM(COALESCE(w.name,''))<>'')"
    )
    return max(cursor.rowcount, 0)


def _ensure_project_active_name_index(conn: sqlite3.Connection) -> bool:
    """활성 프로젝트 이름 고유 인덱스를 데이터 손실 없이 보장한다.

    오래된 DB 에 이미 중복이 있으면 임의 삭제·이름 변경을 하지 않고 인덱스 생성을 보류한다.
    이때 Assets 권한 조회는 모호한 이름을 거부하고, API 쓰기는 추가 중복을 막는다. 운영자가
    중복을 정리한 뒤 다음 부팅에서 인덱스가 자동 생성된다.
    """
    table_exists = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='project'"
    ).fetchone()
    if not table_exists:
        return False
    duplicate = conn.execute(
        "SELECT LOWER(TRIM(name)) AS name_key, COUNT(*) AS count "
        "FROM project WHERE archived=0 "
        "GROUP BY LOWER(TRIM(name)) HAVING COUNT(*) > 1 LIMIT 1"
    ).fetchone()
    if duplicate:
        print(
            "[db] 경고: 활성 프로젝트 이름 중복이 있어 고유 인덱스 생성을 보류했습니다. "
            "관리자 화면에서 중복 이름을 변경하거나 하나를 보관하세요."
        )
        return False
    conn.execute(
        f"CREATE UNIQUE INDEX IF NOT EXISTS {_PROJECT_ACTIVE_NAME_INDEX} "
        "ON project(LOWER(TRIM(name))) WHERE archived=0"
    )
    return True


def _pre_migrate(conn: sqlite3.Connection) -> None:
    """schema.sql executescript **이전**에 도는 구조 마이그레이션(멱등).

    테이블 리네임은 여기서 해야 한다. schema.sql 의 `CREATE TABLE IF NOT EXISTS history` 가
    먼저 돌면(executescript), 기존 lineage 데이터와 분리된 '빈 history' 테이블이 생겨
    _migrate 의 RENAME 이 충돌한다(AI_CONTEXT §8 마이그레이션 순서 함정).
    """
    def _has(name: str) -> bool:
        return (
            conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)
            ).fetchone()
            is not None
        )

    # 계보(lineage) → 히스토리(history) 테이블 리네임. lineage 만 있고 history 없을 때 1회.
    if _has("lineage") and not _has("history"):
        # 옛 인덱스는 RENAME 후에도 idx_lineage_* 이름으로 남는다 → 제거(schema.sql/_migrate 가
        # idx_history_* 로 재생성). 그래야 인덱스 네임스페이스도 깔끔히 이전된다.
        for idx in ("idx_lineage_parent", "idx_lineage_child", "idx_lineage_edge"):
            conn.execute(f"DROP INDEX IF EXISTS {idx}")
        conn.execute("ALTER TABLE lineage RENAME TO history")


def _migrate(conn: sqlite3.Connection, *, schema_path: Path | None = None) -> None:
    """기존 DB 에 누락된 컬럼을 추가(멱등). schema.sql 의 CREATE IF NOT EXISTS 는
    기존 테이블에 컬럼을 더하지 않으므로 여기서 보강한다."""
    _migrate_scene_notebook(conn, schema_path=schema_path)
    conn.execute("""CREATE TABLE IF NOT EXISTS resolve_usage_report (
    resolve_project_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    seq INTEGER NOT NULL,
    read_at TEXT NOT NULL,
    unknown_count INTEGER NOT NULL
)""")
    conn.execute("""CREATE TABLE IF NOT EXISTS resolve_usage (
    resolve_project_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    generation_key TEXT NOT NULL,
    PRIMARY KEY(resolve_project_id, project_id, generation_key)
)""")
    conn.execute("""CREATE TABLE IF NOT EXISTS resolve_usage_team_report (
    reporter TEXT NOT NULL,
    resolve_project_id TEXT NOT NULL,
    project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
    account_email TEXT NOT NULL REFERENCES account(email) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    read_at TEXT NOT NULL,
    PRIMARY KEY(reporter, resolve_project_id, project_id)
)""")
    conn.execute("""CREATE TABLE IF NOT EXISTS resolve_usage_team (
    reporter TEXT NOT NULL,
    resolve_project_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    generation_id TEXT NOT NULL,
    PRIMARY KEY(reporter, resolve_project_id, project_id, generation_id),
    FOREIGN KEY(reporter, resolve_project_id, project_id)
        REFERENCES resolve_usage_team_report(reporter, resolve_project_id, project_id) ON DELETE CASCADE
)""")
    from .db_slack import migrate as migrate_slack
    migrate_slack(conn)
    conn.execute("""CREATE TABLE IF NOT EXISTS asset_graph_note (
    owner_uid TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    project TEXT NOT NULL,
    dir TEXT NOT NULL,
    view TEXT NOT NULL CHECK(view IN ('folders', 'files')),
    data TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision > 0),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY(owner_uid, workspace_id, project, dir, view)
)""")
    _migrate_share_state_intent(conn)
    # RL-22: 공유·최종 생성물 원본 보존 상태. 옛 DB도 멱등 보강한다. URL·프롬프트는
    # 저장하지 않고 상태와 안전한 집계만 기록한다.
    conn.execute(
        "CREATE TABLE IF NOT EXISTS media_preservation ("
        "generation_id TEXT PRIMARY KEY REFERENCES generation(id) ON DELETE CASCADE,"
        "reason TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',"
        "attempts INTEGER NOT NULL DEFAULT 0, cached_count INTEGER NOT NULL DEFAULT 0,"
        "failed_count INTEGER NOT NULL DEFAULT 0, skipped_count INTEGER NOT NULL DEFAULT 0,"
        "bytes_cached INTEGER NOT NULL DEFAULT 0, error_code TEXT, next_retry_at TEXT,"
        "requested_at TEXT NOT NULL DEFAULT (datetime('now')),"
        "updated_at TEXT NOT NULL DEFAULT (datetime('now'))"
        ")"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_media_preservation_due "
        "ON media_preservation(status, next_retry_at, updated_at)"
    )
    for table in ("asset", "reference"):
        cols = {row[1] for row in conn.execute(f"PRAGMA table_info({table})")}
        if "source_url" not in cols:
            conn.execute(f"ALTER TABLE {table} ADD COLUMN source_url TEXT")
    # 결과 파일 부분 지문(2026-10-03, docs/RESULT_FINGERPRINT.md) — 크기·앞 64KiB 지문·실패 수·전달 확인 서버.
    asset_cols = {row[1] for row in conn.execute("PRAGMA table_info(asset)")}
    for col, decl in (
        ("result_bytes", "INTEGER"),
        ("result_head_sha", "TEXT"),
        ("result_probe_fail", "INTEGER NOT NULL DEFAULT 0"),
        ("result_fp_sent_to", "TEXT"),
    ):
        if col not in asset_cols:
            conn.execute(f"ALTER TABLE asset ADD COLUMN {col} {decl}")
    # 결과물 스냅샷의 번호 충돌 칸(2026-10-03 리뷰 반영) — 먼저 만든 표에도 붙인다.
    nr_cols = {row[1] for row in conn.execute("PRAGMA table_info(nas_result_file)")}
    if nr_cols and "id_conflict" not in nr_cols:
        conn.execute("ALTER TABLE nas_result_file ADD COLUMN id_conflict INTEGER NOT NULL DEFAULT 0")
    # 공유 전용 힉스필드 공개 URL(로컬 동작엔 미사용) — 캡쳐 등 로컬 토큰 레퍼런스를 팀에 공유해도
    # 받는 쪽이 원본을 받을 수 있게.
    ref_cols = {row[1] for row in conn.execute("PRAGMA table_info(reference)")}
    if "share_url" not in ref_cols:
        conn.execute("ALTER TABLE reference ADD COLUMN share_url TEXT")
    # 에셋 대장(2026-09-30): 레퍼런스에 '그때 쓴 판'(내용 지문)과 대장 번호를 붙인다.
    # 색인은 여기서 만든다 — 옛 DB 는 schema.sql 이 도는 시점에 아직 이 칼럼이 없다.
    for col, decl in (
        ("content_sha", "TEXT"),
        ("content_bytes", "INTEGER"),
        ("registry_asset_id", "TEXT"),
        ("version_verified", "INTEGER"),
    ):
        if col not in ref_cols:
            conn.execute(f"ALTER TABLE reference ADD COLUMN {col} {decl}")
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_reference_registry_asset "
        "ON reference(registry_asset_id) WHERE registry_asset_id IS NOT NULL"
    )

    gen_cols = {row[1] for row in conn.execute("PRAGMA table_info(generation)")}
    if "job_id" not in gen_cols:
        conn.execute("ALTER TABLE generation ADD COLUMN job_id TEXT")
    # 소스 라이브러리: 생성본을 @이름 + 태그로 재사용(별도 테이블 없이 generation 플래그)
    if "is_source" not in gen_cols:
        conn.execute("ALTER TABLE generation ADD COLUMN is_source INTEGER NOT NULL DEFAULT 0")
    if "source_name" not in gen_cols:
        conn.execute("ALTER TABLE generation ADD COLUMN source_name TEXT")
    if "comment" not in gen_cols:
        conn.execute("ALTER TABLE generation ADD COLUMN comment TEXT")
    # UI 표시용 프롬프트(칩 자리에 @소스명 보존) — CLI 본문(prompt)과 분리
    if "display_prompt" not in gen_cols:
        conn.execute("ALTER TABLE generation ADD COLUMN display_prompt TEXT")
    # 실패 사유(CLI stderr 등) — status=failed 일 때 정보팝업에 표시
    if "error" not in gen_cols:
        conn.execute("ALTER TABLE generation ADD COLUMN error TEXT")
    # 힉스필드에서 삭제됨 플래그(로컬-only 판정) — generate get 검증으로 설정
    if "hf_missing" not in gen_cols:
        conn.execute("ALTER TABLE generation ADD COLUMN hf_missing INTEGER NOT NULL DEFAULT 0")
    # 생성자 식별자(result_url 의 user_<id>) — 팀 워크스페이스에서 작성자 구분
    if "creator_uid" not in gen_cols:
        conn.execute("ALTER TABLE generation ADD COLUMN creator_uid TEXT")
    # 프로젝트(작업 묶음) 귀속 — NULL = 미분류. 로드맵 §0-4/§4-4.
    if "project_id" not in gen_cols:
        conn.execute("ALTER TABLE generation ADD COLUMN project_id TEXT")
    # 폴더 경로(렌더 루트 기준 상대, 예 'ep001/c0010') — 관리탭 작업/시퀀스 자동 파생·완료본 저장 경로.
    # NULL = 미지정. 무장 폴더(armedFolder)로 생성 시 라벨링.
    if "folder_path" not in gen_cols:
        conn.execute("ALTER TABLE generation ADD COLUMN folder_path TEXT")
    # 실제 폴더 배치/명시 재개만 기록한다. 구기록을 now로 채우면 과거 작업 전체가 재활성된다.
    if "task_activity_at" not in gen_cols:
        conn.execute("ALTER TABLE generation ADD COLUMN task_activity_at TEXT")
    # 휴지통(soft delete) — 우리 카탈로그에서만 숨김. NULL=정상, 시각=지운 때.
    # 힉스필드 원본엔 영향 없음(우리 DB 기록만). '지운 생성물 보기' 토글로 흐리게 재표시.
    if "deleted_at" not in gen_cols:
        conn.execute("ALTER TABLE generation ADD COLUMN deleted_at TEXT")
    # v02 CMS — Supervisor 최종(골드) 마킹. is_final + 누가/언제.
    if "is_final" not in gen_cols:
        conn.execute("ALTER TABLE generation ADD COLUMN is_final INTEGER NOT NULL DEFAULT 0")
    if "is_held" not in gen_cols:
        conn.execute("ALTER TABLE generation ADD COLUMN is_held INTEGER NOT NULL DEFAULT 0")
    # 최종이 되던 순간에 보류였나 — 최종 해제(restore_held)가 그 보류로 돌려놓는다(2026-10-14). 옛 행은 0 = 전처럼 공유로.
    if "held_before_final" not in gen_cols:
        conn.execute("ALTER TABLE generation ADD COLUMN held_before_final INTEGER NOT NULL DEFAULT 0")
    if "final_by" not in gen_cols:
        conn.execute("ALTER TABLE generation ADD COLUMN final_by TEXT")
    if "final_at" not in gen_cols:
        conn.execute("ALTER TABLE generation ADD COLUMN final_at TEXT")
    # 행 출생 마커 — '동기화본 vs 로컬'을 id==job_id 좌표가 아니라 명시 컬럼으로 판별(id 통일 리팩터 0a).
    if "origin" not in gen_cols:
        conn.execute("ALTER TABLE generation ADD COLUMN origin TEXT")
    # 만든 도구 마커 — NULL=힉스필드(기본), 'comfy'=캔버스 Comfy 노드 출력 저장본.
    # HF 삭제검증 제외(job_id 없어도 자동 제외되지만 명시)·필터·팀 공유 시 앵커 오인 방지용.
    if "generator" not in gen_cols:
        conn.execute("ALTER TABLE generation ADD COLUMN generator TEXT")
    # 생성 당시 워크스페이스 스냅샷. 기존 행은 추측하지 않고 unknown으로 보존한다.
    if "workspace_scope" not in gen_cols:
        conn.execute(
            "ALTER TABLE generation ADD COLUMN workspace_scope TEXT NOT NULL DEFAULT 'unknown' "
            "CHECK(workspace_scope IN ('team','personal','unknown'))"
        )
    if "workspace_id" not in gen_cols:
        conn.execute("ALTER TABLE generation ADD COLUMN workspace_id TEXT")
    if "workspace_name" not in gen_cols:
        conn.execute("ALTER TABLE generation ADD COLUMN workspace_name TEXT")
    # 부분 배포/수동 DB에서 생긴 불완전 값을 멱등 정규화. team은 id가 없으면 unknown으로 강등하고,
    # personal/unknown에는 팀 id를 남기지 않는다(필터 오분류 방지).
    # 대소문자·바깥 공백만 다른 유효값은 먼저 보존 가능한 정규형으로 고친다. 이를 생략하면
    # ` TEAM ` 같은 중간 배포 값도 아래 invalid 분기에 걸려 실제 워크스페이스 ID를 잃는다.
    conn.execute(
        "UPDATE generation SET workspace_scope=LOWER(TRIM(workspace_scope)) "
        "WHERE workspace_scope IS NOT NULL "
        "AND LOWER(TRIM(workspace_scope)) IN ('team','personal','unknown') "
        "AND workspace_scope<>LOWER(TRIM(workspace_scope))"
    )
    conn.execute(
        "UPDATE generation SET workspace_id=TRIM(workspace_id) "
        "WHERE workspace_scope='team' AND workspace_id IS NOT NULL "
        "AND workspace_id<>TRIM(workspace_id)"
    )
    conn.execute(
        "UPDATE generation SET workspace_scope='unknown', workspace_id=NULL, workspace_name=NULL "
        "WHERE workspace_scope IS NULL OR workspace_scope NOT IN ('team','personal','unknown') "
        "OR (workspace_scope='team' AND (workspace_id IS NULL OR TRIM(workspace_id)=''))"
    )
    conn.execute(
        "UPDATE generation SET workspace_id=NULL "
        "WHERE workspace_scope IN ('personal','unknown') AND workspace_id IS NOT NULL"
    )
    conn.execute(
        "UPDATE generation SET workspace_name=NULL "
        "WHERE workspace_scope='unknown' AND workspace_name IS NOT NULL"
    )
    # 백필은 컬럼 추가와 별개로 **매 부팅 멱등 보강**(WHERE origin IS NULL) — ALTER 후 백필 전 중단돼도
    # 다음 부팅이 채운다(sort_ts 와 동일 패턴). if 안에 두면 컬럼 생성 후 재실행이 안 돼 NULL 영구 잔존,
    # 그러면 모든 동기화본이 'local' 폴백으로 dedup 에서 빠지던 비대칭 결함이었다(P1-A).
    conn.execute(
        "UPDATE generation SET origin = "
        "CASE WHEN job_id IS NOT NULL AND job_id=id THEN 'synced' ELSE 'local' END "
        "WHERE origin IS NULL"
    )
    # 정렬용 정밀 epoch — 힉스필드 created_at(sub-second) 순서를 그대로 재현
    if "sort_ts" not in gen_cols:
        conn.execute("ALTER TABLE generation ADD COLUMN sort_ts REAL")
        # 기존 행: created_at(UTC 문자열) → epoch(초 정밀) backfill. 신규 동기화는 sub-second.
        conn.execute(
            "UPDATE generation SET sort_ts = strftime('%s', created_at) "
            "WHERE sort_ts IS NULL AND created_at IS NOT NULL"
        )
    # 코멘트 답글(parent_id) — 기존 asset_comment 에 보강
    ac_cols = {row[1] for row in conn.execute("PRAGMA table_info(asset_comment)")}
    if ac_cols and "parent_id" not in ac_cols:
        conn.execute("ALTER TABLE asset_comment ADD COLUMN parent_id TEXT")
    # 코멘트별 '내 알림 끄기' 캡처(muted) — asset/generation 코멘트 양쪽 보강
    if ac_cols and "muted" not in ac_cols:
        conn.execute("ALTER TABLE asset_comment ADD COLUMN muted INTEGER NOT NULL DEFAULT 0")
    gc_cols = {row[1] for row in conn.execute("PRAGMA table_info(generation_comment)")}
    if gc_cols and "muted" not in gc_cols:
        conn.execute("ALTER TABLE generation_comment ADD COLUMN muted INTEGER NOT NULL DEFAULT 0")
    # 비공개 코멘트(is_private) — 작성자 로컬 DB 에만 존재, 서버·공유 번들로 나가지 않는다
    if ac_cols and "is_private" not in ac_cols:
        conn.execute("ALTER TABLE asset_comment ADD COLUMN is_private INTEGER NOT NULL DEFAULT 0")
    if gc_cols and "is_private" not in gc_cols:
        conn.execute("ALTER TABLE generation_comment ADD COLUMN is_private INTEGER NOT NULL DEFAULT 0")
    # 프로젝트 수동 정렬 순서(관리자 탭 ↑/↓) — NULL=미지정(생성물 순 폴백).
    proj_cols = {row[1] for row in conn.execute("PRAGMA table_info(project)")}
    if proj_cols and "sort_order" not in proj_cols:
        conn.execute("ALTER TABLE project ADD COLUMN sort_order INTEGER")
    # 팀 공유 렌더 폴더 경로 — 서버가 프로젝트 정의로 보관, 각 PC 가 자기 디스크에서 그 경로를 읽는다.
    if proj_cols and "render_root_path" not in proj_cols:
        conn.execute("ALTER TABLE project ADD COLUMN render_root_path TEXT")
    if proj_cols and "workspace_scope" not in proj_cols:
        conn.execute(
            "ALTER TABLE project ADD COLUMN workspace_scope TEXT NOT NULL DEFAULT 'unknown' "
            "CHECK(workspace_scope IN ('team','personal','unknown'))"
        )
    if proj_cols and "workspace_id" not in proj_cols:
        conn.execute("ALTER TABLE project ADD COLUMN workspace_id TEXT")
    if proj_cols and "workspace_name" not in proj_cols:
        conn.execute("ALTER TABLE project ADD COLUMN workspace_name TEXT")
    if proj_cols:
        conn.execute(
            "UPDATE project SET workspace_scope=LOWER(TRIM(workspace_scope)) "
            "WHERE workspace_scope IS NOT NULL "
            "AND LOWER(TRIM(workspace_scope)) IN ('team','personal','unknown') "
            "AND workspace_scope<>LOWER(TRIM(workspace_scope))"
        )
        conn.execute(
            "UPDATE project SET workspace_id=TRIM(workspace_id) "
            "WHERE workspace_scope='team' AND workspace_id IS NOT NULL "
            "AND workspace_id<>TRIM(workspace_id)"
        )
        conn.execute(
            "UPDATE project SET workspace_scope='unknown', workspace_id=NULL, workspace_name=NULL "
            "WHERE workspace_scope IS NULL OR workspace_scope NOT IN ('team','personal','unknown') "
            "OR (workspace_scope='team' AND (workspace_id IS NULL OR TRIM(workspace_id)=''))"
        )
        conn.execute(
            "UPDATE project SET workspace_id=NULL "
            "WHERE workspace_scope IN ('personal','unknown') AND workspace_id IS NOT NULL"
        )
        conn.execute(
            "UPDATE project SET workspace_name=NULL "
            "WHERE workspace_scope='unknown' AND workspace_name IS NOT NULL"
        )
    # Assets 코멘트 권한은 mount 의 프로젝트 이름을 서버 project.id 로 되돌린다. 활성 이름이
    # 모호해지지 않도록 DB에서도 차단하되, 레거시 중복 데이터는 임의 변경하지 않는다.
    _ensure_project_active_name_index(conn)
    # ── 전역 태그(auto_tag) 계정별 소유화 — 옛 전역 UNIQUE(name) → UNIQUE(owner_uid, name) ──
    # 이름이 전역 유일이라 다른 계정이 같은 태그를 못 만들던 충돌(409)을 없앤다. 컬럼 추가만으론
    # UNIQUE 제약을 못 바꾸므로 테이블을 재구성(id 보존 → gen_auto_tag FK 유지). 레거시 행은
    # 단독 사용 시절 것이라 제공자(my_creator_uid) 소유로 이관(없으면 NULL).
    at_cols = {row[1] for row in conn.execute("PRAGMA table_info(auto_tag)")}
    if at_cols and "owner_uid" not in at_cols:
        # 제공자(서버 주인) creator_uid — identity.get_my_uid 와 같은 폴백: 설정값 우선,
        # 없으면 동기화된 내 생성물의 creator_uid(하우스 계정)로 추정. 둘 다 없으면 NULL.
        srow = conn.execute(
            "SELECT value FROM app_setting WHERE key='my_creator_uid'"
        ).fetchone()
        my_uid = (srow[0] if srow else None) or None
        if not my_uid:
            grow = conn.execute(
                "SELECT creator_uid FROM generation "
                "WHERE id<>job_id AND job_id IS NOT NULL AND creator_uid IS NOT NULL LIMIT 1"
            ).fetchone()
            my_uid = grow[0] if grow else None
        # 원자성: CREATE→INSERT→DROP→RENAME 를 한 트랜잭션으로 — 중간에 죽으면 auto_tag 가
        # 사라진 채(또는 RENAME 전) 남아 복구불가가 되던 위험 차단. autocommit 연결이라 명시 BEGIN.
        conn.execute("BEGIN")
        try:
            conn.execute(
                "CREATE TABLE auto_tag_new (id TEXT PRIMARY KEY, name TEXT NOT NULL, "
                "owner_uid TEXT, UNIQUE(owner_uid, name))"
            )
            conn.execute(
                "INSERT INTO auto_tag_new(id, name, owner_uid) SELECT id, name, ? FROM auto_tag",
                (my_uid,),
            )
            conn.execute("DROP TABLE auto_tag")
            conn.execute("ALTER TABLE auto_tag_new RENAME TO auto_tag")
            conn.execute("COMMIT")
        except Exception:
            conn.execute("ROLLBACK")
            raise
    # ── 에셋 파일 메타(asset_meta) 계정별 개인화 — PK (project,path) → (project,path,owner_uid) ──
    # 같은 파일에 각자 자기 소스/태그/컬러를 가져 남의 설정과 안 섞이게. 컬럼만으론 PK 를 못 바꾸므로
    # 재구성. 레거시 행(소유자 없음)은 단독 시절 것이라 제공자(my_creator_uid) 소유로 이관.
    am_cols = {row[1] for row in conn.execute("PRAGMA table_info(asset_meta)")}
    if am_cols and "owner_uid" not in am_cols:
        srow = conn.execute(
            "SELECT value FROM app_setting WHERE key='my_creator_uid'"
        ).fetchone()
        my_uid = (srow[0] if srow else None) or None
        if not my_uid:
            grow = conn.execute(
                "SELECT creator_uid FROM generation "
                "WHERE id<>job_id AND job_id IS NOT NULL AND creator_uid IS NOT NULL LIMIT 1"
            ).fetchone()
            my_uid = grow[0] if grow else None
        # 원자성: 위 auto_tag 와 동일 이유로 한 트랜잭션으로 묶는다.
        conn.execute("BEGIN")
        try:
            conn.execute(
                "CREATE TABLE asset_meta_new (project TEXT NOT NULL, path TEXT NOT NULL, "
                "owner_uid TEXT NOT NULL DEFAULT '', is_source INTEGER NOT NULL DEFAULT 0, "
                "source_name TEXT, tags TEXT, comment TEXT, color TEXT, "
                "PRIMARY KEY(project, path, owner_uid))"
            )
            conn.execute(
                "INSERT INTO asset_meta_new(project, path, owner_uid, is_source, source_name, "
                "tags, comment, color) SELECT project, path, COALESCE(?, ''), is_source, "
                "source_name, tags, comment, color FROM asset_meta",
                (my_uid,),
            )
            conn.execute("DROP TABLE asset_meta")
            conn.execute("ALTER TABLE asset_meta_new RENAME TO asset_meta")
            conn.execute("COMMIT")
        except Exception:
            conn.execute("ROLLBACK")
            raise
    # content_sha: 파일 내용 지문. 소스 파일이 폴더 이동/개명으로 원경로에서 사라져도 같은 내용을
    # 다시 찾아 잇기 위한 컬럼(위 재구성 후일 수 있으니 현재 컬럼을 다시 조회해 판단).
    am_cols2 = {row[1] for row in conn.execute("PRAGMA table_info(asset_meta)")}
    if "content_sha" not in am_cols2:
        conn.execute("ALTER TABLE asset_meta ADD COLUMN content_sha TEXT")
    # share: generation 당 공유 1개 — 기존 non-unique 인덱스를 중복 정리 후 UNIQUE 로 전환한다
    # (동시 publish 가 같은 gen 의 share 를 2개 만들던 것을 스키마 차원에서 차단).
    srow = conn.execute(
        "SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_share_gen'"
    ).fetchone()
    if not (srow and srow[0] and "UNIQUE" in str(srow[0]).upper()):
        # 삽입순(rowid) 최소 = 가장 먼저 만든 share 를 남긴다 — 그 행의 shared_by(첫 발행자)가
        # '내가 공유/받은' 분류에 쓰이므로, uuid MIN(id)로 임의 행을 남기지 않는다.
        conn.execute(
            "DELETE FROM share WHERE rowid NOT IN "
            "(SELECT MIN(rowid) FROM share GROUP BY generation_id)"
        )
        conn.execute("DROP INDEX IF EXISTS idx_share_gen")
        conn.execute("CREATE UNIQUE INDEX idx_share_gen ON share(generation_id)")
    # v02 히스토리 타입드 엣지 — 'derived'(재생성/가져오기·강한 1-부모) / 'reference'(@소스 생성·약한 다-부모)
    # (테이블명 lineage→history 리네임은 _pre_migrate 가 executescript 이전에 처리 → 여기선 history 보장)
    hist_cols = {row[1] for row in conn.execute("PRAGMA table_info(history)")}
    if hist_cols and "relation" not in hist_cols:
        conn.execute("ALTER TABLE history ADD COLUMN relation TEXT NOT NULL DEFAULT 'derived'")
    if "is_edit" not in hist_cols:
        conn.execute("ALTER TABLE history ADD COLUMN is_edit INTEGER NOT NULL DEFAULT 0")
    conn.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_history_edit_parent "
        "ON history(child_gen_id) WHERE is_edit=1"
    )
    # (parent,child,relation) 중복 방지 — INSERT OR IGNORE 멱등성의 근거
    conn.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_history_edge "
        "ON history(parent_gen_id, child_gen_id, relation)"
    )
    # ── 생성 요청 상태 엔진 v2 ─────────────────────────────────────────────
    # job_id 확보(앵커)를 완료(done)로 오해하지 않도록 제출/추적/검증 상태를 분리한다.
    # 모두 추가형 컬럼이라 구버전 DB·에이전트와 한 릴리즈 동안 함께 동작할 수 있다.
    gr_cols = {row[1] for row in conn.execute("PRAGMA table_info(gen_request)")}
    if gr_cols:
        for name, ddl in (
            ("provider_status", "TEXT"),
            ("last_checked_at", "TEXT"),
            ("next_check_at", "TEXT"),
            ("check_failures", "INTEGER NOT NULL DEFAULT 0"),
            ("lease_owner", "TEXT"),
            ("lease_expires_at", "TEXT"),
            ("terminal_at", "TEXT"),
            ("canvas_attempt_id", "TEXT"),
            ("canvas_scene_id", "TEXT"),
            ("canvas_card_id", "TEXT"),
            ("idempotency_key", "TEXT"),
            ("submission_fingerprint", "TEXT"),
            ("submission_started_at", "TEXT"),
            ("recovery_probe_status", "TEXT"),
            ("recovery_probe_at", "TEXT"),
            ("recovery_probe_matches", "INTEGER NOT NULL DEFAULT 0"),
            ("recovery_probe_job_id", "TEXT"),
        ):
            if name not in gr_cols:
                conn.execute(f"ALTER TABLE gen_request ADD COLUMN {name} {ddl}")

        # 옛 앵커는 요청만 done이고 generation은 job_id를 가진 running이었다. 실제 완료가 아니므로
        # tracking으로 되돌린다. 완료/실패 generation은 그대로 terminal로 맞춘다(멱등).
        conn.execute(
            "UPDATE gen_request SET status='tracking', error=NULL "
            "WHERE status='done' AND gen_id IN ("
            "SELECT id FROM generation WHERE status IN ('pending','running') "
            "AND job_id IS NOT NULL AND job_id<>'')"
        )
        conn.execute(
            "UPDATE gen_request SET status='done', terminal_at=COALESCE(terminal_at, updated_at) "
            "WHERE gen_id IN (SELECT id FROM generation WHERE status='done')"
        )
        conn.execute(
            "UPDATE gen_request SET status='failed', terminal_at=COALESCE(terminal_at, updated_at) "
            "WHERE gen_id IN (SELECT id FROM generation WHERE status NOT IN ('pending','running','done'))"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_genrequest_check "
            "ON gen_request(account_email, status, next_check_at)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_genrequest_gen_latest "
            "ON gen_request(gen_id, created_at DESC, id DESC)"
        )
        conn.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_genrequest_canvas_attempt "
            "ON gen_request(account_email, canvas_attempt_id) "
            "WHERE canvas_attempt_id IS NOT NULL"
        )
        conn.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_genrequest_idempotency "
            "ON gen_request(account_email, idempotency_key) "
            "WHERE idempotency_key IS NOT NULL"
        )
        # 붙이기 창의 '이 캔버스에서 떨어진 것' — 이 인덱스가 없으면 그 계정의 요청을 전부
        # 훑는다. 부분 인덱스라 캔버스에서 안 만든 요청은 담지 않는다(실측: 이 범위 3ms).
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_genrequest_canvas_scene "
            "ON gen_request(account_email, canvas_scene_id) "
            "WHERE canvas_scene_id IS NOT NULL"
        )

    conn.execute(
        "CREATE TABLE IF NOT EXISTS edit_state ("
        "gen_id TEXT PRIMARY KEY NOT NULL REFERENCES generation(id) ON DELETE CASCADE, "
        "state TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')))"
    )
    # 검증 실패 결과 표식은 개인 로컬 메타라 generation 본체에 넣지 않는다. 그래야 선택 공유
    # 번들이 이 내부 표식을 팀 서버 데이터로 직렬화할 여지가 없다.
    conn.execute(
        "CREATE TABLE IF NOT EXISTS generation_local_flag ("
        "generation_id TEXT PRIMARY KEY REFERENCES generation(id) ON DELETE CASCADE, "
        "invalid_input_result INTEGER NOT NULL DEFAULT 0)"
    )
    # 마지막으로 크게 열어본 생성물(개인 표시). 신규 DB 는 schema.sql 이 만들고, 기존 DB 는 여기서.
    # FK 없음 — 휴지통이 메인 generation 행을 실제로 지웠다 복원 때 재삽입하므로 CASCADE 면 표시가 죽는다.
    conn.execute(
        "CREATE TABLE IF NOT EXISTS generation_view ("
        "owner_uid TEXT NOT NULL, scene_id TEXT NOT NULL, card_id TEXT NOT NULL, "
        "generation_id TEXT NOT NULL, viewed_seq INTEGER NOT NULL, "
        "viewed_at TEXT NOT NULL DEFAULT (datetime('now')), "
        "PRIMARY KEY (owner_uid, scene_id, card_id))"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_generation_view_scene "
        "ON generation_view(owner_uid, scene_id, viewed_seq DESC)"
    )
    # 폴더(컷)의 대표 생성물 — 팀이 같이 보는 값(공유 서버 DB 가 권위). 신규 DB 는 schema.sql, 기존 DB 는 여기서.
    conn.execute(
        "CREATE TABLE IF NOT EXISTS folder_cover ("
        "project_id TEXT NOT NULL, folder_path TEXT NOT NULL, generation_id TEXT NOT NULL, "
        "set_by TEXT, set_at TEXT NOT NULL DEFAULT (datetime('now')), "
        "PRIMARY KEY (project_id, folder_path))"
    )
    # 편집 공유(사람 × 시퀀스마다 한 벌 — 공유 서버 DB 가 권위). 신규 DB 는 schema.sql, 기존 DB 는 여기서.
    conn.execute(
        "CREATE TABLE IF NOT EXISTS edit_share ("
        "project_id TEXT NOT NULL, seq TEXT NOT NULL, owner TEXT NOT NULL, owner_key TEXT NOT NULL, owner_name TEXT, "
        "revision INTEGER NOT NULL CHECK(revision > 0), data TEXT NOT NULL, data_hash TEXT NOT NULL, "
        "updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), "
        "PRIMARY KEY (project_id, seq, owner))"
    )
    conn.execute("CREATE INDEX IF NOT EXISTS idx_edit_share_key ON edit_share(project_id, seq, owner_key)")
    conn.execute(
        "CREATE TABLE IF NOT EXISTS scene_keep ("
        "id TEXT PRIMARY KEY, owner TEXT NOT NULL, project_id TEXT NOT NULL DEFAULT '', project_name TEXT, "
        "name TEXT NOT NULL, workspace_id TEXT, workspace_name TEXT, node_count INTEGER NOT NULL, "
        "preview TEXT NOT NULL, missing_count INTEGER NOT NULL DEFAULT 0, "
        "data_hash TEXT NOT NULL, data_bytes INTEGER NOT NULL, revision INTEGER NOT NULL CHECK(revision > 0), "
        "created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), "
        "updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), "
        "description TEXT NOT NULL DEFAULT '', data TEXT NOT NULL, UNIQUE(owner, project_id, name))"
    )
    keep_cols = {row[1] for row in conn.execute("PRAGMA table_info(scene_keep)")}
    if "description" not in keep_cols:
        conn.execute("ALTER TABLE scene_keep ADD COLUMN description TEXT NOT NULL DEFAULT ''")
    scene_cols = {
        row[1] for row in conn.execute("PRAGMA table_info(scene_card_generation)")
    }
    if scene_cols and "canvas_attempt_id" not in scene_cols:
        conn.execute("ALTER TABLE scene_card_generation ADD COLUMN canvas_attempt_id TEXT")
        scene_cols.add("canvas_attempt_id")
    if "canvas_attempt_id" in scene_cols:
        conn.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_scene_card_gen_attempt "
            "ON scene_card_generation(owner_uid, canvas_attempt_id) "
            "WHERE canvas_attempt_id IS NOT NULL"
        )
    # 캔버스 후보·claim 의 (owner_uid, generation_id, removed_at IS NULL) 소속 조회가
    # owner 전체를 훑던 것(R6 1-K) — 활성 행만 부분 인덱스(removed_at 은 base 스키마 컬럼).
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_scene_card_gen_owner_generation_active "
        "ON scene_card_generation(owner_uid, generation_id) WHERE removed_at IS NULL"
    )

    # ── v02 RBAC — 전역 4역할(복수 가능) + 프로젝트 3역할 (로드맵 PART 1) ──────
    # 레거시 C0~C5 는 제거됨. global_role(CSV, 복수) + project_role 만 사용.
    cr_cols = {row[1] for row in conn.execute("PRAGMA table_info(creator)")}
    _migrate_rbac(conn, cr_cols)
    # 컬럼이 존재함을 보장한 뒤 인덱스 생성(신규/기존 DB 공통, 멱등)
    conn.execute("CREATE INDEX IF NOT EXISTS idx_generation_job ON generation(job_id)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_generation_source ON generation(is_source)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_generation_project ON generation(project_id)")
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_generation_workspace_sort "
        "ON generation(workspace_scope, workspace_id, sort_ts DESC, id DESC)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_project_workspace "
        "ON project(workspace_scope, workspace_id, archived)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_workspace_member_account "
        "ON workspace_member(account_email, is_available, workspace_id)"
    )
    # 표시이름 해석·멤버 조회의 account WHERE creator_uid IN (...) 이 SCAN 이던 것(R6 1-G).
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_account_creator_uid ON account(creator_uid)"
    )
    _backfill_workspace_registry(conn)
    _backfill_generation_workspace_names(conn)
    _backfill_member_removal_tombstones(conn)
    # 폴더 자동 파생(관리탭)·완료본 저장이 project_id+folder_path 로 조회 → 그 순서 인덱스.
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_generation_folder ON generation(project_id, folder_path)"
    )
    # 목록 정렬 키(sort_ts DESC, created_at DESC) — 모든 list 조회의 ORDER BY 와 일치 →
    # 매 조회 전체 정렬(filesort) 제거. 인덱스를 그 순서로 읽어 LIMIT 만큼만 본다.
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_generation_sort "
        "ON generation(sort_ts DESC, created_at DESC)"
    )
    # 팀 탭/공유 필터의 EXISTS·DISTINCT(share.generation_id) 가속 — 행마다 스캔 방지.
    conn.execute("CREATE INDEX IF NOT EXISTS idx_share_gen ON share(generation_id)")

    # ── Phase 0: 규모 독립 성능(수만~수십만 건) ─────────────────────────────
    # 과거 동기화 경로가 sort_ts 를 NULL 로 남겼을 수 있다(컬럼 추가 시 backfill 은 그때만 1회).
    # 키셋 페이지네이션은 sort_ts 가 NULL 이면 그 행을 영영 못 보므로, 매 부팅마다 NULL 만 보강(멱등).
    conn.execute(
        "UPDATE generation SET sort_ts = strftime('%s', created_at) "
        "WHERE sort_ts IS NULL AND created_at IS NOT NULL"
    )
    # 키셋(seek) 페이지네이션 인덱스 — ORDER BY sort_ts DESC, id DESC 와 정확히 일치.
    # OFFSET(건너뛴 N행 스캔)을 대체해, 몇만 번째 페이지든 일정 속도로 다음 묶음만 읽는다.
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_generation_keyset "
        "ON generation(sort_ts DESC, id DESC)"
    )
    # ★계정별 '내 작업' 핫패스 — tab='my'·facets·projects 가 creator_uid 로 스코프하면서 sort_ts/id 로
    # 정렬·키셋한다. 이 복합 인덱스가 범위(creator_uid)+정렬(sort_ts,id)을 한 인덱스로 만족시켜
    # 전체 스캔+filesort 를 없앤다(단일 idx_generation_keyset 는 creator_uid 필터를 못 살림).
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_generation_creator_sort "
        "ON generation(creator_uid, sort_ts DESC, id DESC)"
    )
    # facets 의 SELECT DISTINCT color 가 전체 generation 스캔이 되지 않게(캐싱 대신 인덱스 — staleness 0).
    conn.execute("CREATE INDEX IF NOT EXISTS idx_generation_color ON generation(color)")
    # 실패 정리·media 필터 등 status 조건 가속.
    conn.execute("CREATE INDEX IF NOT EXISTS idx_generation_status ON generation(status)")
    # 태그·자동태그 역방향(이름 IN (...) → generation) — 사이드바 필터가 행마다 스캔하지 않게.
    conn.execute("CREATE INDEX IF NOT EXISTS idx_gentag_tag ON gen_tag(tag_id, generation_id)")
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_genautotag_tag "
        "ON gen_auto_tag(auto_tag_id, generation_id)"
    )
    # ── 2차 최적화(배포 전 점검): 필터+정렬 복합·역조회 인덱스 ─────────────────
    # 프로젝트 진입 목록 — project_id 범위 + (sort_ts,id) 키셋을 한 인덱스로(filesort 제거).
    # 단독 idx_generation_project 는 정렬을 못 살리고, keyset 인덱스는 project 필터를 못 살린다.
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_generation_project_sort "
        "ON generation(project_id, sort_ts DESC, id DESC)"
    )
    # '내가 공유한 것' 조회(share_dir=mine·identity 통계)가 shared_by 로 스코프 — 역방향 인덱스.
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_share_shared_by ON share(shared_by, generation_id)"
    )
    # team-fresh(+N 배지) — 기준선 이후 공유분 범위 스캔·최신순 정렬(schema.sql 과 동일 정의).
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_share_shared_at ON share(shared_at DESC, generation_id)"
    )
    # 동기화 URL 매칭(adoption)·에셋 역조회 — file_path/source_url 로 asset 을 찾는 경로.
    conn.execute("CREATE INDEX IF NOT EXISTS idx_asset_file_path ON asset(file_path)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_asset_source_url ON asset(source_url)")
    # 약한 형제(같은 입력 소스) 역조회 — 쿼리의 COALESCE(source_url, file_path) 식과 동일한 표현식 인덱스
    # + reference→generation 역방향(gen_reference PK 는 generation_id 선행이라 역조회를 못 탄다).
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_reference_key "
        "ON reference(COALESCE(source_url, file_path))"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_genref_ref "
        "ON gen_reference(reference_id, generation_id)"
    )
    # 답글(parent_id) 역조회 — 수정·삭제 잠금/비공개 자식 확인/부모·자식 동시 삭제가 parent_id=?
    # 를 쓰지만 인덱스가 없었다. ★schema.sql 이 아니라 여기(_migrate)에 두는 이유: 구 DB 의
    # asset_comment.parent_id 는 위 ALTER 로 나중에 생기므로 스키마 시점엔 컬럼이 없을 수 있다.
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_asset_comment_parent "
        "ON asset_comment(parent_id) WHERE parent_id IS NOT NULL"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_generation_comment_parent "
        "ON generation_comment(parent_id) WHERE parent_id IS NOT NULL"
    )
    # 스레드 조회 복합 인덱스(schema.sql 과 동일 정의) — 필터와 정렬을 한 인덱스로.
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_asset_comment_thread "
        "ON asset_comment(project, path, created_at, id)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_generation_comment_thread "
        "ON generation_comment(gen_id, created_at, id)"
    )
    # ── 생성본 코멘트 '개별 확인(seen)' 시드(1회) ─────────────────────────────
    # 기존 gen 단위 read_at 을 코멘트 단위 seen 으로 승격: 과거에 패널을 열어 read_at 이 박힌
    # 코멘트(created_at <= read_at)는 이미 본 것이므로 seen 으로 채운다. seen 이 비고 read 가
    # 있을 때만(=첫 업그레이드 부팅) 1회 — 멱등 가드로 매 부팅 재스캔 방지.
    seen_empty = conn.execute(
        "SELECT NOT EXISTS(SELECT 1 FROM generation_comment_seen)"
    ).fetchone()[0]
    read_any = conn.execute(
        "SELECT EXISTS(SELECT 1 FROM generation_comment_read)"
    ).fetchone()[0]
    if seen_empty and read_any:
        conn.execute(
            "INSERT OR IGNORE INTO generation_comment_seen(worker_id, comment_id, seen_at) "
            "SELECT rd.worker_id, c.id, rd.read_at "
            "FROM generation_comment c "
            "JOIN generation_comment_read rd ON rd.gen_id = c.gen_id "
            "WHERE c.created_at <= rd.read_at"
        )
    _migrate_fts(conn)
    _migrate_comfy_canvas_runs(conn)


def _migrate_rbac(conn: sqlite3.Connection, cr_cols: set) -> None:
    """v02 RBAC 마이그레이션 — global_role(account·creator, CSV 복수) + project_role(project_member).

    global_role 은 CSV 문자열로 복수 역할을 담는다(예: 'product_director,production_director').
    레거시 C0~C5 는 제거됨. 컬럼만 보강하고, 승인된 계정 중 전역 역할 미지정이면 기본 member 로 채운다."""
    # account.global_role — 로그인 계정(enforcement 가 읽는 축)
    ac_cols = {row[1] for row in conn.execute("PRAGMA table_info(account)")}
    if ac_cols and "global_role" not in ac_cols:
        conn.execute("ALTER TABLE account ADD COLUMN global_role TEXT")
    # 계정 숨김(관리자가 옛/테스트 계정을 목록에서 가림) — NULL/0=보임, 1=숨김. '숨긴 계정 보기'로 재표시.
    if ac_cols and "hidden" not in ac_cols:
        conn.execute("ALTER TABLE account ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0")
    # 비번 변경/리셋 시점 — 토큰에 박힌 스탬프와 다르면 그 토큰 거부(탈취 대응). NULL=한 번도 안 바꿈
    # → 검사 생략(배포 시 기존 세션 일괄 로그아웃 방지).
    if ac_cols and "password_changed_at" not in ac_cols:
        conn.execute("ALTER TABLE account ADD COLUMN password_changed_at TEXT")
    # creator.global_role — 멤버 목록(관리자 창이 보여주고 고치는 축)
    if cr_cols and "global_role" not in cr_cols:
        conn.execute("ALTER TABLE creator ADD COLUMN global_role TEXT")
    # project_member.project_role — 그 프로젝트 안에서의 역할(단일)
    pm_cols = {row[1] for row in conn.execute("PRAGMA table_info(project_member)")}
    if pm_cols and "project_role" not in pm_cols:
        conn.execute("ALTER TABLE project_member ADD COLUMN project_role TEXT")

    # 전역 역할 미지정(빈/NULL) 계정은 기본 member 로(enforcement 일관). 멱등.
    if ac_cols:
        conn.execute(
            "UPDATE account SET global_role='member' "
            "WHERE global_role IS NULL OR global_role=''"
        )
        # 락아웃 최종 방어: admin 이 하나도 없으면 가장 먼저 만든 계정을 admin 으로 승격
        # (업그레이드·데이터 이행 등으로 관리자가 사라져 승인·역할부여가 막히는 상황 방지).
        if not conn.execute(
            "SELECT 1 FROM account WHERE global_role LIKE '%admin%' LIMIT 1"
        ).fetchone():
            first = conn.execute(
                "SELECT email FROM account ORDER BY created_at, email LIMIT 1"
            ).fetchone()
            if first:
                conn.execute(
                    "UPDATE account SET global_role='admin' WHERE email=?", (first["email"],)
                )
    # 역할명 변경: product_director → product_manager (CSV 안에서 치환, 멱등).
    # 'production_director' 는 부분문자열이 아니라 영향 없음.
    for tbl in ("account", "creator"):
        if {"global_role"} <= {r[1] for r in conn.execute(f"PRAGMA table_info({tbl})")}:
            conn.execute(
                f"UPDATE {tbl} SET global_role=REPLACE(global_role,'product_director','product_manager') "
                f"WHERE global_role LIKE '%product_director%'"
            )
    # 데드락 방지: 프로젝트를 만들 수 있는 사람(product_manager)이 한 명도 없으면
    # admin 계정에게 product_manager 를 함께 부여한다(소유자가 프로젝트를 못 만드는 상황 해소).
    if ac_cols:
        has_pm = conn.execute(
            "SELECT 1 FROM account WHERE global_role LIKE '%product_manager%' LIMIT 1"
        ).fetchone()
        if not has_pm:
            conn.execute(
                "UPDATE account SET global_role=global_role || ',product_manager' "
                "WHERE status='approved' AND global_role LIKE '%admin%' "
                "AND global_role NOT LIKE '%product_manager%'"
            )
    # 인덱스 — 프로젝트 역할 조회(특정 uid 의 그 프로젝트 역할) 가속
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_project_member_uid "
        "ON project_member(creator_uid, project_id)"
    )


# 같은 경로에서 재시도해도 조회 측이 이전 성공·실패 판정을 재사용하지 않게 한다.
fts_revision = 0


def fts_index_state(conn: sqlite3.Connection) -> tuple[set[str], bool]:
    """마이그레이션과 검색에서 같은 기준으로 구성 요소와 누락 행을 확인한다."""
    present = {row[0] for row in conn.execute(
        "SELECT name FROM sqlite_master WHERE "
        "(type='table' AND name='generation_fts' AND sql LIKE 'CREATE VIRTUAL TABLE %') OR "
        "(type='table' AND name='generation_fts_docsize') OR "
        "(type='trigger' AND tbl_name='generation' AND name IN "
        "('generation_fts_ai','generation_fts_ad','generation_fts_au'))"
    )}
    if len(present) != 5:  # 가상 표 + docsize + generation 트리거 3개
        return present, False
    # 외부 콘텐츠 표의 일반 SELECT는 색인이 빠진 행도 원본에서 읽어 온다.
    missing = conn.execute(
        "SELECT EXISTS(SELECT 1 FROM generation g LEFT JOIN generation_fts_docsize d "
        "ON d.id=g.rowid WHERE d.id IS NULL)"
    ).fetchone()[0]
    return present, not missing


def _migrate_fts(conn: sqlite3.Connection) -> None:
    """검색 가속용 FTS5(trigram) 인덱스 — prompt LIKE '%...%' 전체 스캔 제거.

    trigram 토크나이저는 부분일치(substring)를 그대로 보존하므로 기존 검색 의미가 안 바뀐다
    (3자 이상일 때. 3자 미만은 repo 가 LIKE 로 폴백). external content + 트리거로 generation 과
    자동 동기 — 어느 코드 경로로 INSERT/UPDATE/DELETE 하든 색인이 따라온다.
    색인 작업의 OperationalError는 경고 후 LIKE로 폴백하고 다음 초기화 때 재시도한다."""
    global fts_revision
    nested = conn.in_transaction
    started = False
    try:
        conn.execute("SAVEPOINT migrate_fts" if nested else "BEGIN IMMEDIATE")
        started = True
        present, ready = fts_index_state(conn)
        if "generation_fts" not in present:
            conn.execute(
                "CREATE VIRTUAL TABLE generation_fts USING fts5("
                "prompt, source_name, content='generation', content_rowid='rowid', "
                "tokenize='trigram')"
            )
        # executescript 는 호출자의 트랜잭션까지 확정하므로 각 트리거를 따로 실행한다.
        if "generation_fts_ai" not in present:
            conn.execute(
                """
                CREATE TRIGGER generation_fts_ai AFTER INSERT ON generation BEGIN
                  INSERT INTO generation_fts(rowid, prompt, source_name)
                  VALUES (new.rowid, new.prompt, new.source_name);
                END;
                """
            )
        if "generation_fts_ad" not in present:
            conn.execute(
                """
                CREATE TRIGGER generation_fts_ad AFTER DELETE ON generation BEGIN
                  INSERT INTO generation_fts(generation_fts, rowid, prompt, source_name)
                  VALUES ('delete', old.rowid, old.prompt, old.source_name);
                END;
                """
            )
        if "generation_fts_au" not in present:
            conn.execute(
                """
                CREATE TRIGGER generation_fts_au AFTER UPDATE ON generation
                WHEN new.prompt IS NOT old.prompt OR new.source_name IS NOT old.source_name
                BEGIN
                  INSERT INTO generation_fts(generation_fts, rowid, prompt, source_name)
                  VALUES ('delete', old.rowid, old.prompt, old.source_name);
                  INSERT INTO generation_fts(rowid, prompt, source_name)
                  VALUES (new.rowid, new.prompt, new.source_name);
                END;
                """
            )
        if not ready:
            conn.execute("INSERT INTO generation_fts(generation_fts) VALUES('rebuild')")
        conn.execute("RELEASE migrate_fts" if nested else "COMMIT")
    except BaseException as exc:
        if started and conn.in_transaction:
            if nested:
                conn.execute("ROLLBACK TO migrate_fts")
                conn.execute("RELEASE migrate_fts")
            else:
                conn.rollback()
        if not isinstance(exc, sqlite3.OperationalError):
            raise
        logging.getLogger(__name__).warning("FTS5 초기화 실패 — 검색은 LIKE로 대체합니다: %s", exc)
    finally:
        fts_revision += 1


def _migrate_scene_notebook(conn: sqlite3.Connection, *, schema_path: Path | None = None) -> None:
    """Keep public rollback readable; triggers run even when old Python writes."""
    for table, additions in (
        ('scene_backup', [('rev', 'INTEGER NOT NULL DEFAULT 0'), ('rev_hash', 'TEXT'), ('deleted_at', 'TEXT')]),
        ('mcp_canvas_task', [('cancel_reason', 'TEXT')]),
    ):
        cols = {r[1] for r in conn.execute(f'PRAGMA table_info({table})')}
        for column, declaration in additions:
            if column not in cols:
                conn.execute(f'ALTER TABLE {table} ADD COLUMN {column} {declaration}')
    # Tables are also in schema.sql. This entry point supports migration-only callers.
    schema_path = schema_path if schema_path is not None else Path(__file__).resolve().parent.parent / 'schema.sql'
    sql = schema_path.read_text(encoding='utf-8')
    marker = '-- Canvas notebook: additive schema, deliberately no new compatibility baseline.'
    if marker not in sql:
        raise RuntimeError(f'Canvas notebook schema marker missing: {schema_path}')
    block = sql.split(marker, 1)[1]
    for statement in block.split(';'):
        if statement.strip():
            conn.execute(statement)
    conn.execute("INSERT OR IGNORE INTO app_setting(key,value) VALUES('scene_history_id',lower(hex(randomblob(16))))")
    for reason, event, condition in (
        ('legacy_overwrite', 'UPDATE', 'NEW.rev = OLD.rev AND NEW.data_hash IS NOT OLD.data_hash AND OLD.data_hash = OLD.rev_hash'),
        ('legacy_delete', 'DELETE', '1'),
    ):
        conn.execute(f'''CREATE TRIGGER IF NOT EXISTS scene_notebook_{reason}
            BEFORE {event} ON scene_backup
            WHEN ({condition}) AND EXISTS(SELECT 1 FROM scene_notebook WHERE owner_uid=OLD.owner_uid)
            BEGIN
              INSERT OR IGNORE INTO scene_archive
                (owner_uid,project_id,scene_id,history_id,reason,data_hash,name,data,rev,deleted_at)
              VALUES(OLD.owner_uid,OLD.project_id,OLD.scene_id,
                (SELECT value FROM app_setting WHERE key='scene_history_id'),'{reason}',
                OLD.data_hash,OLD.name,OLD.data,OLD.rev,OLD.deleted_at);
            END''')
