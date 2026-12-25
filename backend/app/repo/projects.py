"""프로젝트(작업 묶음) 데이터 접근 — 로드맵 §0-4/§4-4.

프로젝트는 **공유·이동의 단위**다(개인필터인 태그·컬러와 다름). 선택하면 그 안의
결과물만 보인다. generation.project_id 로 귀속하고, NULL = 미분류.

로그인·등급은 아직 없으므로 가시성 enforcement(멤버만 보기)는 하지 않는다 —
project_member 는 전방 호환용으로 기록만 한다(로드맵: 식별 먼저, 차단은 나중).
"""

from __future__ import annotations

import sqlite3
import ntpath
import json
from typing import Any, Optional

from ..db import get_connection
from ..task_activity import task_activity_now, task_location_key
from ..workspace_context import workspace_columns
from ._common import clean_folder_path as _clean_folder_path, new_id
from ._visibility import team_generation_visibility_clause
from .asset_sync import UndeliverableMove, queue_moved_outputs, undeliverable_generations
from .console_guard import guard_project_change
from .final_moves import FinalMoveActor, check_final_moves

_SELECT = (
    "SELECT p.id, p.name, p.kind, p.created_by, p.created_at, p.archived, p.render_root_path, p.asset_root_path, "
    "p.workspace_scope, p.workspace_id, p.workspace_name, "
    # 그리드와 동일 기준(삭제분 제외) — 안 그러면 옛 소프트삭제 잔존이 카운트만 부풀린다.
    "(SELECT COUNT(*) FROM generation g WHERE g.project_id = p.id AND g.deleted_at IS NULL) AS count "
    "FROM project p"
)


class ProjectNameConflictError(ValueError):
    """활성 프로젝트 이름이 다른 프로젝트와 겹친다."""


class ProjectRolesChanged(Exception):
    """화면이 본 역할과 지금 역할이 다르다 — 라우터가 409 로 바꾼다."""


ROLES_NOT_SENT: Any = object()  # 옛 앱 — 본 역할을 보내지 않았다(대조하지 않는다). None 은 '참여 안 함으로 보였다'


def _validate_name(name: str) -> str:
    name = (name or "").strip()
    if not name or "|" in name or "\x00" in name or name.lower() in {"imports", "captures", "imp/cap"}:
        raise ValueError("프로젝트 이름이 비었거나 사용할 수 없는 이름입니다 (|, NUL, 내장 폴더 이름)")
    return name


def _reserved_name_owner(conn: sqlite3.Connection, name: str) -> Optional[str]:
    row = conn.execute(
        "SELECT project_id FROM project_name_alias WHERE LOWER(TRIM(name))=LOWER(TRIM(?))", (name,)
    ).fetchone()
    return row["project_id"] if row else None


def project_name_owner(conn: sqlite3.Connection, name: str) -> Optional[str]:
    """자동 프로젝트 생성도 활성 이름과 영구 예약을 함께 확인한다."""
    return _reserved_name_owner(conn, name) or _active_name_owner(conn, name)


def resolve_project_name(conn: sqlite3.Connection, name: str) -> Optional[dict[str, Any]]:
    """활성 정의/별칭을 같은 ID로 해석하되 중복·보관·삭제는 거절한다."""
    rows = conn.execute(
        "SELECT id, name, archived FROM project WHERE LOWER(TRIM(name))=LOWER(TRIM(?)) AND archived=0",
        (name,),
    ).fetchall()
    reserved = _reserved_name_owner(conn, name)
    if len(rows) > 1 or (rows and reserved and rows[0]["id"] != reserved):
        return None
    if rows:
        return dict(rows[0])
    if not reserved:
        return None
    row = conn.execute("SELECT id, name, archived FROM project WHERE id=? AND archived=0", (reserved,)).fetchone()
    if row is None:
        return None
    owners = conn.execute(
        "SELECT id FROM project WHERE archived=0 AND LOWER(TRIM(name))=LOWER(TRIM(?))", (row["name"],)
    ).fetchall()
    if len(owners) != 1 or _reserved_name_owner(conn, row["name"]) not in (None, reserved):
        return None
    return dict(row)


def known_project_name(conn: sqlite3.Connection, name: str) -> bool:
    return bool(_reserved_name_owner(conn, name) or conn.execute(
        "SELECT 1 FROM project WHERE LOWER(TRIM(name))=LOWER(TRIM(?)) LIMIT 1", (name,)
    ).fetchone())


def asset_project_name(conn: sqlite3.Connection, name: str, *, preserve_name: bool = False) -> str:
    """쓰기 잠금 안에서도 다시 호출한다. 수동 마운트는 이름을 그대로 유지한다."""
    if preserve_name or name in {"imports", "captures", "imp/cap"}:
        return name
    project = resolve_project_name(conn, name)
    if project:
        return project["name"]
    if known_project_name(conn, name):
        raise ProjectNameConflictError("보관·삭제되었거나 이름 소유가 모호한 프로젝트입니다")
    return name


def _add_former_names(conn: sqlite3.Connection, projects: list[dict[str, Any]]) -> None:
    by_id = {p["id"]: p for p in projects}
    for p in projects:
        p["former_names"] = []
    for row in conn.execute("SELECT name, project_id FROM project_name_alias ORDER BY created_at, name"):
        p = by_id.get(row["project_id"])
        if p is not None and row["name"] != p["name"]:
            p["former_names"].append(row["name"])


def other_project_reserved_names(project_id: str) -> list[str]:
    """보관·삭제된 프로젝트의 예약도 포함한 다른 프로젝트의 이름·별칭."""
    with get_connection() as conn:
        return [row["name"] for row in conn.execute(
            "SELECT name FROM project WHERE id<>? UNION ALL "
            "SELECT name FROM project_name_alias WHERE project_id<>?", (project_id, project_id))]


def _reserve_name(conn: sqlite3.Connection, name: str, pid: str) -> None:
    owner = _reserved_name_owner(conn, name)
    if owner and owner != pid:
        raise ProjectNameConflictError("예전에 다른 프로젝트가 쓰던 이름입니다")
    conn.execute("INSERT OR IGNORE INTO project_name_alias(name,project_id) VALUES(?,?)", (name, pid))


def _asset_name_scopes(owner_uid: Optional[str], notes_owner_uid: Optional[str] = None) -> dict:
    # 그래프 노트는 로컬 계정 신원으로 저장된다(요청자 'me' 가 아님) — 주면 노트만 그 주인으로 고른다
    notes_owner = notes_owner_uid if notes_owner_uid is not None else owner_uid
    return {
        "asset_meta": (" AND owner_uid=?", [owner_uid]) if owner_uid is not None else ("", []),
        "asset_graph_note": (" AND owner_uid=?", [notes_owner]) if notes_owner is not None else ("", []),
        "asset_comment": (" AND is_private=1 AND author=?", [owner_uid]) if owner_uid is not None else ("", []),
        "asset_comment_read": (" AND worker_id=?", [owner_uid]) if owner_uid is not None else ("", []),
    }


def _move_asset_names(conn: sqlite3.Connection, pid: str, old_names: list[str], new_name: str,
                      *, owner_uid: Optional[str] = None, notes_owner_uid: Optional[str] = None) -> None:
    """이름 소유권을 입증한 행만 옮긴다. 값 충돌은 병합하지 않고 전체 롤백한다."""
    scopes = _asset_name_scopes(owner_uid, notes_owner_uid)
    names = set(old_names)
    for table, (scope, args) in scopes.items():
        for name in old_names:
            names.update(r["project"] for r in conn.execute(
                f"SELECT DISTINCT project FROM {table} WHERE LOWER(TRIM(project))=LOWER(TRIM(?)){scope}",
                [name, *args],
            ))
    names.discard(new_name)
    if not names:
        return
    current = conn.execute("SELECT name FROM project WHERE id=?", (pid,)).fetchone()
    same_current = current and conn.execute("SELECT LOWER(TRIM(?))=LOWER(TRIM(?))", (current["name"], new_name)).fetchone()[0]
    target_owned = same_current or _reserved_name_owner(conn, new_name) == pid
    if not target_owned:
        for table, (scope, args) in scopes.items():
            if conn.execute(f"SELECT 1 FROM {table} WHERE LOWER(TRIM(project))=LOWER(TRIM(?)){scope} LIMIT 1", [new_name, *args]).fetchone():
                raise ProjectNameConflictError("그 이름 아래 남은 자료가 있어 바꿀 수 없습니다")
    for old_name in names:
        scope, args = scopes["asset_meta"]
        rows = conn.execute(f"SELECT * FROM asset_meta WHERE project=?{scope}", [old_name, *args]).fetchall()
        for row in rows:
            existing = conn.execute("SELECT * FROM asset_meta WHERE project=? AND path=? AND owner_uid=?",
                                    (new_name, row["path"], row["owner_uid"])).fetchone()
            if existing:
                if any(row[k] != existing[k] for k in row.keys() if k != "project"):
                    raise ProjectNameConflictError("그 이름 아래 서로 다른 메타데이터가 있어 바꿀 수 없습니다")
                conn.execute("DELETE FROM asset_meta WHERE project=? AND path=? AND owner_uid=?",
                             (old_name, row["path"], row["owner_uid"]))
            else:
                conn.execute("UPDATE asset_meta SET project=? WHERE project=? AND path=? AND owner_uid=?",
                             (new_name, old_name, row["path"], row["owner_uid"]))
        scope, args = scopes["asset_graph_note"]
        for row in conn.execute(f"SELECT * FROM asset_graph_note WHERE project=?{scope}", [old_name, *args]).fetchall():
            key = tuple(row[k] for k in ("owner_uid", "workspace_id", "dir", "view"))
            where = "owner_uid=? AND workspace_id=? AND dir=? AND view=? AND project=?"
            existing = conn.execute(f"SELECT * FROM asset_graph_note WHERE {where}", (*key, new_name)).fetchone()
            if existing:
                if row["data"] != existing["data"]:
                    raise ProjectNameConflictError("그 이름 아래 서로 다른 그래프 노트가 있어 바꿀 수 없습니다")
                conn.execute(f"UPDATE asset_graph_note SET revision=?,updated_at=datetime('now') WHERE {where}",
                             (max(row["revision"], existing["revision"]) + 1, *key, new_name))
                conn.execute(f"DELETE FROM asset_graph_note WHERE {where}", (*key, old_name))
            else:
                conn.execute(f"UPDATE asset_graph_note SET project=? WHERE {where}", (new_name, *key, old_name))
        scope, args = scopes["asset_comment"]
        conn.execute(f"UPDATE asset_comment SET project=? WHERE project=?{scope}", [new_name, old_name, *args])
        scope, args = scopes["asset_comment_read"]
        conn.execute(
            "INSERT INTO asset_comment_read(worker_id,project,path,read_at) "
            f"SELECT worker_id,?,path,read_at FROM asset_comment_read WHERE project=?{scope} "
            "ON CONFLICT(worker_id,project,path) DO UPDATE SET read_at=MAX(asset_comment_read.read_at,excluded.read_at)",
            [new_name, old_name, *args],
        )
        conn.execute(f"DELETE FROM asset_comment_read WHERE project=?{scope}", [old_name, *args])


def _active_name_owner(
    conn: sqlite3.Connection, name: str, *, exclude_id: Optional[str] = None
) -> Optional[str]:
    sql = "SELECT id FROM project WHERE archived=0 AND LOWER(TRIM(name))=LOWER(?)"
    args: list[Any] = [name]
    if exclude_id is not None:
        sql += " AND id<>?"
        args.append(exclude_id)
    row = conn.execute(f"{sql} ORDER BY created_at, id LIMIT 1", args).fetchone()
    return row["id"] if row else None


def _provider_uid() -> Optional[str]:
    """프로젝트 created_by 기본값 — 로그인 전엔 제공자 신원(없으면 None)."""
    from .identity import get_provider

    try:
        return get_provider().get("uid")
    except Exception:  # noqa: BLE001 — 신원 미설정이어도 프로젝트 생성은 가능해야
        return None


def _row(conn: sqlite3.Connection, pid: str) -> Optional[dict[str, Any]]:
    row = conn.execute(f"{_SELECT} WHERE p.id = ?", (pid,)).fetchone()
    if row is None:
        return None
    project = dict(row)
    _add_former_names(conn, [project])
    return project


def _add_workspace_members_to_project(
    conn: sqlite3.Connection, pid: str, workspace_id: str
) -> int:
    """워크스페이스의 현재 사용 가능 멤버를 프로젝트에 누락분만 추가한다.

    이미 프로젝트에 있는 멤버와 수동으로 조정한 역할은 건드리지 않고, PM 이 ✕ 로 뺀
    수동 제외(project_member_removed)도 되살리지 않는다. 규칙 본체는 계정 상태 보고의
    자동 편입(identity.record_account_status)과 공용 — project_membership leaf 에 있다.
    """
    from .project_membership import enroll_workspace_members_into_project

    return enroll_workspace_members_into_project(conn, pid, workspace_id)


def create_project(
    name: str,
    kind: str = "team",
    created_by: Optional[str] = None,
    workspace: Optional[dict[str, Any]] = None,
    asset_root_path: Optional[str] = None,
) -> dict[str, Any]:
    """새 프로젝트 생성. 같은 이름(미보관)이 이미 있으면 그것을 반환(멱등적 생성)."""
    name = _validate_name(name)
    kind = kind if kind in ("team", "personal") else "team"
    # ★_provider_uid() 는 내부에서 별도 get_connection() 을 연다 — 아래 BEGIN IMMEDIATE '안'에서
    # 부르면 같은 풀 커넥션이 그 컨텍스트 종료 시 내 트랜잭션을 조기 COMMIT 해 직렬화가 깨진다.
    # 트랜잭션 밖에서 미리 계산한다.
    creator = created_by or _provider_uid()
    workspace_scope, workspace_id, workspace_name = workspace_columns(workspace)
    asset_root = _clean_asset_root(asset_root_path)
    with get_connection() as conn:
        # SELECT→INSERT 를 즉시 쓰기락으로 직렬화 — 동시 생성이 같은 이름 프로젝트 2개를 만들지 않게.
        conn.execute("BEGIN IMMEDIATE")
        existing_id = _active_name_owner(conn, name)
        reserved = _reserved_name_owner(conn, name)
        if reserved and reserved != existing_id:
            raise ProjectNameConflictError("예전에 다른 프로젝트가 쓰던 이름입니다")
        if existing_id:
            if resolve_project_name(conn, name) is None:
                raise ProjectNameConflictError("이름 소유가 모호한 프로젝트입니다")
            return _row(conn, existing_id)  # type: ignore[return-value]
        pid = new_id()
        conn.execute(
            "INSERT INTO project(id, name, kind, created_by, workspace_scope, workspace_id, workspace_name, asset_root_path) "
            "VALUES(?,?,?,?,?,?,?,?)",
            (pid, name, kind, creator, workspace_scope, workspace_id, workspace_name, asset_root),
        )
        if workspace_scope == "team" and workspace_id:
            _add_workspace_members_to_project(conn, pid, workspace_id)
        return _row(conn, pid)  # type: ignore[return-value]


def get_project(pid: str) -> Optional[dict[str, Any]]:
    with get_connection() as conn:
        return _row(conn, pid)


def get_project_by_name(name: str) -> Optional[dict[str, Any]]:
    """활성 프로젝트 이름으로 한 건 조회.

    Assets 공유 코멘트는 디스크 마운트 이름(project 문자열)을 사용하므로, 서버 RBAC의
    project.id 로 되돌릴 때 쓴다. 보관 프로젝트는 새 코멘트 대상에서 제외한다.
    """
    name = (name or "").strip()
    if not name:
        return None
    with get_connection() as conn:
        project = resolve_project_name(conn, name)
        return _row(conn, project["id"]) if project else None


def list_projects(
    include_archived: bool = False,
    member_uid: Optional[str] = None,
    viewer_uid: Optional[str] = None,
    *,
    shared_only: bool = False,
    own_shared_uid: Optional[str] = None,
    workspace_id: Optional[str] = None,
) -> dict[str, Any]:
    """프로젝트 목록 + 미분류 수 + 보관 개수. 결과물 많은 순 → 이름 순.
    반환: {"projects": [...], "unassigned": N, "archived_count": M}.

    역할이 다른 세 필터:
      · member_uid — 가시성: 주어지면(전역 read_all 없는 일반 멤버) 그 계정이 멤버인 프로젝트만.
        read_all(admin·PM·PD) 보유자는 호출측에서 member_uid=None(전체)로 부른다(§5-3).
      · viewer_uid — 카운트: 주어지면 프로젝트 count·미분류 수를 '내 생성물'만 센다(My Work 사이드바).
        없으면(AUTH off/단독) 전체를 센다. → 다른 계정에 내 미분류/카운트가 새지 않게 한다.
      · shared_only — 모집단: True(팀 공유 탭)면 카운트를 '공유물(EXISTS share)'만으로 한정한다.
        팀 그리드는 공유물만 보여주므로, 그리드와 같은 모집단으로 세야 사이드바 수가 화면과 맞는다
        (예전엔 viewer 본인 전체를 세 미분류가 화면의 공유물 수와 달랐다).
      · own_shared_uid — 팀 공유 탭에서 일반 멤버도 '본인이 만든 공유물'은 프로젝트 멤버십과 무관하게
        볼 수 있게 하는 예외. 관리자(read_all)는 member_uid=None 이므로 이 값이 있어도 제한하지 않는다."""
    conds: list[str] = []
    args: list[Any] = []
    own_uid = own_shared_uid if own_shared_uid and own_shared_uid != "\x00" else None
    if not include_archived:
        conds.append("p.archived = 0")
    if workspace_id:
        conds.append("p.workspace_scope = 'team' AND p.workspace_id = ?")
        args.append(workspace_id)
    if member_uid is not None:
        if shared_only and own_uid:
            conds.append(
                "(p.id IN (SELECT project_id FROM project_member WHERE creator_uid = ?) "
                "OR p.id IN (SELECT g.project_id FROM generation g "
                "WHERE g.creator_uid = ? AND g.project_id IS NOT NULL AND g.deleted_at IS NULL "
                "AND EXISTS (SELECT 1 FROM share s WHERE s.generation_id = g.id)))"
            )
            args += [member_uid, own_uid]
        else:
            conds.append("p.id IN (SELECT project_id FROM project_member WHERE creator_uid = ?)")
            args.append(member_uid)
    clause = (" WHERE " + " AND ".join(conds)) if conds else ""
    # 프로젝트 count — viewer_uid 가 있으면 그 계정 생성물만(내 작업 기준).
    gen_cond = "g.project_id = p.id AND g.deleted_at IS NULL"
    if shared_only:  # 팀 공유 탭: 공유물만(그리드와 동일 모집단)
        gen_cond += " AND EXISTS (SELECT 1 FROM share s WHERE s.generation_id = g.id)"
    # workspace_id 는 '프로젝트 행 선별'에만 쓴다(위 conds). 생성물 카운트에는 적용하지 않는다 —
    # 그리드 가시성이 워크스페이스와 분리(전부 보임)됐으므로, 도장 없는 기존 생성물(unknown)도
    # 프로젝트/미분류 수에 그대로 잡혀야 화면과 숫자가 일치한다.
    count_args: list[Any] = []
    if shared_only and member_uid is not None and own_uid:
        gen_cond += (
            " AND (g.creator_uid = ? OR p.id IN "
            "(SELECT project_id FROM project_member WHERE creator_uid = ?))"
        )
        count_args += [own_uid, member_uid]
    elif viewer_uid:
        gen_cond += " AND g.creator_uid = ?"
        count_args.append(viewer_uid)
    # count = viewer 의 것(사이드바 My Work), total = 프로젝트 전체(관리자 탭에서 표시).
    select = (
        "SELECT p.id, p.name, p.kind, p.created_by, p.created_at, p.archived, p.render_root_path, p.asset_root_path, "
        "p.workspace_scope, p.workspace_id, p.workspace_name, "
        f"(SELECT COUNT(*) FROM generation g WHERE {gen_cond}) AS count, "
        "(SELECT COUNT(*) FROM generation gt WHERE gt.project_id=p.id AND gt.deleted_at IS NULL"
        ") AS total "
        "FROM project p"
    )
    # 정렬: 관리자가 수동 지정한 순서(sort_order) 우선, 미지정은 뒤로 가서 생성물 많은 순 → 이름.
    sql = (
        f"{select}{clause} ORDER BY COALESCE(p.sort_order, 1000000), "
        "count DESC, p.name COLLATE NOCASE"
    )
    # 미분류 수 — 동일하게 viewer 의 것만(+팀 탭이면 공유물만).
    un_cond = "project_id IS NULL AND deleted_at IS NULL"
    if shared_only:
        un_cond += " AND EXISTS (SELECT 1 FROM share s WHERE s.generation_id = generation.id)"
    un_args: list[Any] = []
    if shared_only and member_uid is not None and own_uid:
        un_cond += " AND creator_uid = ?"
        un_args.append(own_uid)
    elif viewer_uid:
        un_cond += " AND creator_uid = ?"
        un_args.append(viewer_uid)
    with get_connection() as conn:
        projects = [dict(r) for r in conn.execute(sql, count_args + args).fetchall()]
        _add_former_names(conn, projects)
        unassigned = conn.execute(
            f"SELECT COUNT(*) AS c FROM generation WHERE {un_cond}", un_args
        ).fetchone()["c"]
        archived_count = conn.execute(
            "SELECT COUNT(*) AS c FROM project WHERE archived = 1"
            + (" AND workspace_scope='team' AND workspace_id=?" if workspace_id else ""),
            ([workspace_id] if workspace_id else []),
        ).fetchone()["c"]
    return {"projects": projects, "unassigned": unassigned, "archived_count": archived_count}


def update_project_identity(
    pid: str,
    *,
    name: Optional[str] = None,
    archived: Optional[bool] = None,
    manual_names: tuple[str, ...] = (),
    changes=None,
) -> bool:
    """이름·보관 상태를 한 트랜잭션에서 갱신하고 최종 활성 이름의 유일성을 보장한다."""
    clean_name = _validate_name(name) if name is not None else None
    with get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        updated, changed = _update_project_identity(conn, pid, clean_name, archived, manual_names)
    if changed and changes is not None:
        changes.add("team_changed")
    return updated


def _update_project_identity(conn, pid, clean_name, archived, manual_names) -> tuple[bool, bool]:
    current = conn.execute(
        "SELECT name, archived FROM project WHERE id=?", (pid,)
    ).fetchone()
    if not current:
        return False, False
    final_name = clean_name if clean_name is not None else current["name"]
    final_archived = (
        bool(archived) if archived is not None else bool(current["archived"])
    )
    if final_archived != bool(current["archived"]):
        guard_project_change(conn, pid, archived=final_archived)
    if not final_archived and _active_name_owner(conn, final_name, exclude_id=pid):
        raise ProjectNameConflictError("같은 이름의 활성 프로젝트가 이미 있습니다")
    if _reserved_name_owner(conn, final_name) not in (None, pid):
        raise ProjectNameConflictError("예전에 다른 프로젝트가 쓰던 이름입니다")
    if final_name != current["name"]:
        if (_active_name_owner(conn, current["name"], exclude_id=pid)
                or _active_name_owner(conn, final_name, exclude_id=pid)):
            raise ProjectNameConflictError("이름 소유가 모호하거나 같은 이름의 활성 프로젝트가 있습니다")
        if _reserved_name_owner(conn, current["name"]) not in (None, pid):
            raise ProjectNameConflictError("예전에 다른 프로젝트가 쓰던 이름입니다")
        old_names = [current["name"], *[r["name"] for r in conn.execute(
            "SELECT name FROM project_name_alias WHERE project_id=?", (pid,))]]
        if any(conn.execute("SELECT LOWER(TRIM(?))=LOWER(TRIM(?))", (candidate, manual)).fetchone()[0]
               for candidate in [*old_names, final_name] for manual in manual_names):
            raise ProjectNameConflictError("수동 등록 폴더와 이름이 겹쳐 이름을 바꿀 수 없습니다")
        _move_asset_names(conn, pid, old_names, final_name)
        _reserve_name(conn, current["name"], pid)
        _reserve_name(conn, final_name, pid)
    try:
        cur = conn.execute(
            "UPDATE project SET name=?, archived=? WHERE id=?",
            (final_name, 1 if final_archived else 0, pid),
        )
    except sqlite3.IntegrityError as exc:
        raise ProjectNameConflictError(
            "같은 이름의 활성 프로젝트가 이미 있습니다"
        ) from exc
    changed = current["name"] != final_name or bool(current["archived"]) != final_archived
    return cur.rowcount > 0, changed


def cache_projects(projects: list[dict[str, Any]], *, owner_uid: Optional[str] = None,
                   notes_owner_uid: Optional[str] = None,
                   manual_names: tuple[str, ...] = ()) -> dict[str, str]:
    """서버 프로젝트 정의(id·이름·보관)를 로컬 project 테이블에 미러 — 로컬 우선에서 (1) assign 검증,
    (2) 생성 카드의 project_name 해석이 로컬에서 되게 한다. 멱등 upsert(없으면 추가, 있으면 갱신).
    owner_uid 생략·None은 정의만 미러하며 이름 기반 자료와 별칭은 건드리지 않는다.
    notes_owner_uid 는 그래프 노트만 고를 주인(생략 = owner_uid)."""
    if owner_uid is not None and not isinstance(owner_uid, str):
        raise TypeError("cache_projects owner_uid must be a string or None")
    warnings: dict[str, str] = {}
    team_targets: dict[str, tuple[str, Optional[str]]] = {}
    if not projects:
        return warnings
    backfilled_ids: list[str] = []
    with get_connection() as conn:
        # UPSERT·unknown SELECT·backfill UPDATE 를 한 트랜잭션으로(코덱스 P2) — 사이에
        # 다른 쓰기가 끼면 backfilled_ids 가 실제 변경 행과 어긋났다. 종료는 컨텍스트 COMMIT.
        conn.execute("BEGIN IMMEDIATE")
        for p in projects:
            if not isinstance(p, dict) or not p.get("id"):
                continue
            pid, name = p["id"], p.get("name") or ""
            workspace_scope, workspace_id, workspace_name = workspace_columns(p)
            # 충돌한 프로젝트의 옛 정의도 보존해야 구서버 응답으로 재시도할 수 있다.
            conn.execute("SAVEPOINT project_cache")
            try:
                if owner_uid is not None:
                    current = conn.execute("SELECT name FROM project WHERE id=?", (pid,)).fetchone()
                    pending_key = f"project_name_pending:{pid}:{owner_uid}"
                    pending = conn.execute("SELECT value FROM app_setting WHERE key=?", (pending_key,)).fetchone()
                    old_names = list(dict.fromkeys([
                        *([current["name"]] if current else []),
                        *(json.loads(pending["value"]) if pending else []),
                        *(p.get("former_names") or []),
                        *[r["name"] for r in conn.execute("SELECT name FROM project_name_alias WHERE project_id=?", (pid,))],
                    ]))
                    renamed = any(old != name for old in old_names)
                    pending_alias = renamed and any(_reserved_name_owner(conn, n) != pid for n in [*old_names, name])
                    pending_rows = renamed and any(conn.execute(
                        f"SELECT 1 FROM {table} WHERE project<>? AND LOWER(TRIM(project))=LOWER(TRIM(?)){scope} LIMIT 1",
                        [name, old, *args],
                    ).fetchone() for table, (scope, args) in _asset_name_scopes(owner_uid, notes_owner_uid).items() for old in old_names)
                    if pending_alias or pending_rows:
                        for candidate in [*old_names, name]:
                            if any(conn.execute("SELECT LOWER(TRIM(?))=LOWER(TRIM(?))", (candidate, manual)).fetchone()[0]
                                   for manual in manual_names):
                                raise ProjectNameConflictError("수동 등록 폴더와 이름이 겹쳐 이 PC 반영을 보류했습니다")
                            if (_reserved_name_owner(conn, candidate) not in (None, pid)
                                    or _active_name_owner(conn, candidate, exclude_id=pid)):
                                raise ProjectNameConflictError("프로젝트 이름 소유가 모호해 이 PC 반영을 보류했습니다")
                        _move_asset_names(conn, pid, old_names, name, owner_uid=owner_uid, notes_owner_uid=notes_owner_uid)
                        for candidate in [*old_names, name]:
                            _reserve_name(conn, candidate, pid)
                conn.execute(
                    "INSERT INTO project(id, name, kind, created_by, archived, render_root_path, "
                    "workspace_scope, workspace_id, workspace_name) VALUES(?,?,?,?,?,?,?,?,?) "
                    "ON CONFLICT(id) DO UPDATE SET name=excluded.name, archived=excluded.archived, "
                    "render_root_path=excluded.render_root_path, "
                    "workspace_scope=CASE WHEN excluded.workspace_scope='unknown' "
                    "THEN project.workspace_scope ELSE excluded.workspace_scope END, "
                    "workspace_id=CASE WHEN excluded.workspace_scope='unknown' "
                    "THEN project.workspace_id ELSE excluded.workspace_id END, "
                    "workspace_name=CASE WHEN excluded.workspace_scope='unknown' "
                    "THEN project.workspace_name ELSE excluded.workspace_name END",
                    (pid, name, p.get("kind") or "team", p.get("created_by"), 1 if p.get("archived") else 0,
                     p.get("render_root_path") or None, workspace_scope, workspace_id, workspace_name),
                )
                # 구서버의 누락 필드는 기존 명시 연결을 지우지 않는다.
                if "asset_root_path" in p:
                    _set_asset_root(conn, pid, p.get("asset_root_path") or None)
                if owner_uid is not None:
                    conn.execute("DELETE FROM app_setting WHERE key=?", (pending_key,))
            except ProjectNameConflictError as exc:
                conn.execute("ROLLBACK TO project_cache")
                conn.execute("INSERT INTO app_setting(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                             (pending_key, json.dumps(old_names)))
                warnings[pid] = str(exc)
            else:
                warnings.pop(pid, None)
                if workspace_scope == "team" and workspace_id:
                    team_targets.setdefault(pid, (workspace_id, workspace_name))
            finally:
                conn.execute("RELEASE project_cache")
        if team_targets:
            # 실제 unknown→team 으로 바뀌는 행만 수집(telemetry 대상 계약) 후 배치 UPDATE.
            pids = list(team_targets)
            unknown_by_pid: dict[str, list[str]] = {}
            for offset in range(0, len(pids), 900):
                batch = pids[offset:offset + 900]
                ph = ",".join("?" * len(batch))
                for row in conn.execute(
                    f"SELECT id, project_id FROM generation "
                    f"WHERE project_id IN ({ph}) AND workspace_scope='unknown'",
                    batch,
                ).fetchall():
                    unknown_by_pid.setdefault(row["project_id"], []).append(row["id"])
            update_args = [
                (ws_id, ws_name, pid)
                for pid, (ws_id, ws_name) in team_targets.items()
                if pid in unknown_by_pid
            ]
            if update_args:
                conn.executemany(
                    "UPDATE generation SET workspace_scope='team', workspace_id=?, "
                    "workspace_name=? WHERE project_id=? AND workspace_scope='unknown'",
                    update_args,
                )
                backfilled_ids = [
                    gen_id
                    for pid, gen_ids in unknown_by_pid.items()
                    if pid in team_targets
                    for gen_id in gen_ids
                ]
    if backfilled_ids:
        try:
            from .manage_telemetry import mark_telemetry_dirty

            mark_telemetry_dirty(backfilled_ids)
        except Exception:  # noqa: BLE001 — 프로젝트 캐시는 텔레메트리 실패와 무관하게 유효
            pass
    return warnings


def set_project_workspace(pid: str, workspace: Optional[dict[str, Any]], *, changes=None) -> bool:
    """프로젝트의 워크스페이스 컨텍스트를 저장한다. 변경 정책은 라우터/유스케이스가 담당한다.
    ★transaction-root 전용(바깥 트랜잭션 안 호출 금지 — 중첩은 sqlite 오류로 fail-fast)."""
    # 단독 호출의 None은 미지정(unknown)으로 저장한다. PATCH의 None은 변경하지 않는다.
    return patch_project(pid, workspace=workspace if workspace is not None else {"scope": "unknown"}, changes=changes)


def _set_project_workspace(conn, pid, workspace) -> tuple[bool, bool, list[str]]:
    workspace_scope, workspace_id, workspace_name = workspace_columns(workspace)
    backfilled_ids: list[str] = []
    before = conn.execute(
        "SELECT workspace_scope, workspace_id, workspace_name FROM project WHERE id=?", (pid,),
    ).fetchone()
    added = 0
    cur = conn.execute(
        "UPDATE project SET workspace_scope=?, workspace_id=?, workspace_name=? WHERE id=?",
        (workspace_scope, workspace_id, workspace_name, pid),
    )
    if cur.rowcount and workspace_scope == "team" and workspace_id:
        added = _add_workspace_members_to_project(conn, pid, workspace_id)
        rows = conn.execute(
            "SELECT id FROM generation WHERE project_id=? AND workspace_scope='unknown'",
            (pid,),
        ).fetchall()
        if rows:
            conn.execute(
                "UPDATE generation SET workspace_scope='team', workspace_id=?, workspace_name=? "
                "WHERE project_id=? AND workspace_scope='unknown'",
                (workspace_id, workspace_name, pid),
            )
            backfilled_ids = [row["id"] for row in rows]
    changed = bool(before and (tuple(before) != (workspace_scope, workspace_id, workspace_name) or added or backfilled_ids))
    return cur.rowcount > 0, changed, backfilled_ids


def patch_project(
    pid: str,
    *,
    name: Optional[str] = None,
    archived: Optional[bool] = None,
    manual_names: tuple[str, ...] = (),
    render_root_path: Optional[str] = None,
    asset_root_path: Optional[str] = None,
    workspace: Optional[dict[str, Any]] = None,
    changes=None,
) -> bool:
    """프로젝트 PATCH를 한 번에 저장한다. 변경 알림과 전송 표시는 커밋 뒤에만 남긴다."""
    clean_name = _validate_name(name) if name is not None else None
    asset_root = _clean_asset_root(asset_root_path) if asset_root_path is not None else None
    changed = False
    backfilled_ids: list[str] = []
    with get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        if name is not None or archived is not None:
            updated, changed = _update_project_identity(conn, pid, clean_name, archived, manual_names)
            if not updated:
                conn.rollback()
                return False
        if render_root_path is not None:
            _set_render_root(conn, pid, render_root_path)
        if asset_root_path is not None:
            _set_asset_root(conn, pid, asset_root)
        if workspace is not None:
            updated, workspace_changed, backfilled_ids = _set_project_workspace(conn, pid, workspace)
            if not updated:
                conn.rollback()
                return False
            changed = changed or workspace_changed
    if changed and changes is not None:
        changes.add("team_changed")
    if backfilled_ids:
        try:
            from .manage_telemetry import mark_telemetry_dirty

            mark_telemetry_dirty(backfilled_ids)
        except Exception:  # noqa: BLE001
            pass
    return True


def _clean_asset_root(path: Optional[str]) -> Optional[str]:
    value = (path or "").strip()
    if value and (not ntpath.isabs(value) or "\x00" in value
                  or ".." in value.replace("\\", "/").split("/")):
        raise ValueError("Assets 보관 폴더는 절대 경로로 지정하세요")
    return value or None


def set_asset_root(pid: str, path: Optional[str]) -> None:
    value = _clean_asset_root(path)
    with get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        _set_asset_root(conn, pid, value)


def _set_asset_root(conn, pid: str, value: Optional[str]) -> None:
    changed = conn.execute("UPDATE project SET asset_root_path=? WHERE id=? AND asset_root_path IS NOT ?",
                           (value, pid, value)).rowcount
    if changed:
        # 서버 정의의 루트 변경만 이전 전송 pin을 해제한다. 옛 receipt는 CAS 이관 증거로 보존한다.
        conn.execute("UPDATE asset_sync_outbox SET state=CASE WHEN state='deleted' THEN state ELSE 'queued' END,"
                     "storage_id='',root_revision='',next_retry_at=0,lease_token=NULL,lease_until=NULL WHERE project_id=?", (pid,))
        conn.execute("UPDATE asset_registry SET state='missing',miss_count=0 WHERE project_id=?", (pid,))


def get_render_root(pid: str) -> str:
    """프로젝트의 팀 공유 렌더 폴더 경로(로컬 미러 기준). 없으면 빈 문자열."""
    with get_connection() as conn:
        row = conn.execute("SELECT render_root_path FROM project WHERE id=?", (pid,)).fetchone()
        return (row["render_root_path"] if row and row["render_root_path"] else "") or ""


def list_id_names() -> list[tuple[str, str]]:
    """모든 프로젝트의 (id, 이름) — 보관된 것 포함(렌더 폴더의 파일은 보관해도 남는다)."""
    with get_connection() as conn:
        return [(r["id"], r["name"]) for r in conn.execute("SELECT id, name FROM project")]


def set_render_root(pid: str, path: Optional[str]) -> None:
    """프로젝트의 팀 공유 렌더 폴더 경로 저장(서버 본체·비프록시). 빈 값=연결 해제(NULL)."""
    with get_connection() as conn:
        _set_render_root(conn, pid, path)


def _set_render_root(conn, pid: str, path: Optional[str]) -> None:
    conn.execute("UPDATE project SET render_root_path=? WHERE id=?", ((path or "").strip() or None, pid))


def local_project_counts() -> dict[str, int]:
    """로컬 DB 의 프로젝트별 생성물 수(휴지통 제외). 로컬 우선에서 사이드바 카운트는 '내 로컬 작업'
    기준이어야 하므로(서버 발행분이 아니라) — 로컬은 전부 내 작업이라 creator 필터 없이 센다.
    워크스페이스 필터는 걸지 않는다 — 그리드 가시성이 워크스페이스와 분리돼 숫자도 전체 기준."""
    with get_connection() as conn:
        return {
            r["pid"]: r["c"]
            for r in conn.execute(
                "SELECT project_id pid, COUNT(*) c FROM generation "
                "WHERE project_id IS NOT NULL AND deleted_at IS NULL GROUP BY project_id",
            ).fetchall()
        }


def local_unassigned_count() -> int:
    """로컬 미분류(프로젝트 없음) 생성물 수 — 사이드바 '미분류' 카운트(로컬 기준)."""
    with get_connection() as conn:
        return conn.execute(
            "SELECT COUNT(*) FROM generation WHERE project_id IS NULL AND deleted_at IS NULL"
        ).fetchone()[0]


def reorder_projects(ordered_ids: list[str]) -> None:
    """관리자 탭에서 정한 프로젝트 표시 순서를 sort_order(0,1,2,…)로 저장.
    목록에 없는(보관 등) 프로젝트는 건드리지 않는다(NULL 유지 → 뒤로 폴백).
    ★transaction-root 전용(바깥 트랜잭션 안 호출 금지 — 중첩은 sqlite 오류로 fail-fast)."""
    with get_connection() as conn:
        # 한 트랜잭션+executemany(R6 1-J) — 중간 실패 시 반쪽 순서가 남지 않는다.
        conn.execute("BEGIN IMMEDIATE")
        try:
            conn.executemany(
                "UPDATE project SET sort_order = ? WHERE id = ?",
                list(enumerate(ordered_ids)),
            )
            conn.execute("COMMIT")
        except Exception:
            conn.execute("ROLLBACK")
            raise


def delete_project(pid: str) -> bool:
    """프로젝트 삭제 — 귀속 결과물은 지우지 않고 미분류(NULL)로 되돌린다.
    project_member 는 FK ON DELETE CASCADE 로 함께 정리.
    ★transaction-root 전용(바깥 트랜잭션 안 호출 금지 — 중첩은 sqlite 오류로 fail-fast)."""
    unassigned_ids: list[str] = []
    from .manage_schema import ensure_manage_schema
    from .manage_telemetry import mark_telemetry_dirty_in_connection

    with get_connection() as conn:
        ensure_manage_schema(conn)
        # 미분류 되돌림+삭제를 한 트랜잭션으로(R6 1-J) — 중간 실패 시 생성물만 미분류가
        # 되고 프로젝트는 남는 반쪽 상태 방지. member cascade 는 DELETE 와 같은 트랜잭션.
        conn.execute("BEGIN IMMEDIATE")
        try:
            unassigned_ids = [
                row["id"]
                for row in conn.execute(
                    "SELECT id FROM generation WHERE project_id = ?", (pid,)
                ).fetchall()
            ]
            conn.execute(
                "UPDATE generation SET project_id=NULL, task_activity_at=? WHERE project_id=?",
                (task_activity_now(), pid),
            )
            cur = conn.execute("DELETE FROM project WHERE id = ?", (pid,))
            deleted = cur.rowcount > 0
            mark_telemetry_dirty_in_connection(conn, unassigned_ids)
            conn.execute("COMMIT")
        except Exception:
            conn.execute("ROLLBACK")
            raise
    return deleted


def shared_generation_anchors(generation_ids: list[str]) -> list[str]:
    """주어진 로컬 생성물 중 '공유된'(share 행 존재) 것의 **서버 앵커**(job_id or id)를 반환.
    서버는 발행 때 앵커를 job_id 로 저장하고 id 는 새 uuid 를 부여하므로, 서버 /assign 매칭엔
    로컬 id 가 아니라 이 앵커를 보내야 한다(안 그러면 서버에서 0건 매칭)."""
    if not generation_ids:
        return []
    with get_connection() as conn:
        ph = ",".join("?" for _ in generation_ids)
        rows = conn.execute(
            f"SELECT DISTINCT COALESCE(g.job_id, g.id) AS anchor FROM generation g "
            f"JOIN share s ON s.generation_id = g.id "
            f"WHERE g.id IN ({ph}) OR g.job_id IN ({ph})",
            [*generation_ids, *generation_ids],
        ).fetchall()
        return [r["anchor"] for r in rows]


def kt_assignment_state(conn, marker: str) -> Optional[str]:
    row = conn.execute("SELECT json_extract(value,'$.assignment') FROM app_setting WHERE key=?", (marker,)).fetchone()
    return row[0] if row else None


def finish_kt_assignment(conn, marker: str, gid: str, state: str) -> bool:
    """담기 또는 확정 실패를 한 번만 기록한다. 호출자의 쓰기 거래 안에서만 사용한다."""
    return bool(conn.execute(
        "UPDATE app_setting SET value=json_set(value,'$.assignment',?) WHERE key=? "
        "AND json_extract(value,'$.id')=? AND json_extract(value,'$.assignment')='pending'",
        (state, marker, gid),
    ).rowcount)


def assign_to_project(
    generation_ids: list[str],
    project_id: Optional[str],
    account_uid: Optional[str] = None,
    *,
    shared_only: bool = False,
    folder_path: Optional[str] = None,
    resume_work: bool = False,
    final_actor: Optional[FinalMoveActor] = None,
    check_only: bool = False,
    check_delivery: bool = False,
    changes=None,
    panel_workspace=None,
    panel_results=None,
    check_current=None,
    expected_locations=None,
    kt_marker=None,
) -> int:
    """결과물들을 프로젝트에 귀속(또는 project_id=None 으로 미분류 해제). 변경 행수 반환.
    final_actor(공유 서버의 요청자) — 최종본의 프로젝트가 바뀌면 양쪽 검수자만(하나라도 걸리면 아무것도 안 바꾸고 FinalMoveDenied, Jay 결정 3A).
    check_delivery(공유 서버) — 파일을 보낼 사람이 없는 이동이 하나라도 있으면 아무것도 안 바꾸고 UndeliverableMove.
    check_only — 같은 검증만 하고 바꾸지 않는다(로컬 허브가 서버에 먼저 보내기 전에 '로컬에서는 막힐 선택'을 가려낸다, Codex 3A 리뷰).
    project_id 가 실재하는지 검증(없으면 ValueError).
    account_uid 지정(AUTH on)이면 내 생성물만 이동 — 공유 DB 에서 추측한 남의 id 로 남의 작업물을
    다른 프로젝트로 옮기거나 미분류화하는 사고를 막는다. None(단독)이면 제약 없음(기존 동작).
    shared_only(팀 공유 탭) 면 '공유물'만 이동 대상으로 한정한다 — 팀 조직(read_all)이 account_uid
    스코프 없이 남의 공유물을 프로젝트로 묶더라도, 공유 안 된 남의 사적 작업물은 절대 못 건드리게."""
    if not generation_ids:
        return 0
    from ..config import MANAGE_ENABLED
    from .manage_schema import ensure_manage_schema
    from .manage_telemetry import mark_telemetry_dirty_in_connection

    with get_connection() as conn:
        if MANAGE_ENABLED:
            ensure_manage_schema(conn)
        # 검증(프로젝트 존재·워크스페이스 불일치)→UPDATE 를 한 쓰기락으로(R6 2-F) —
        # 사이에 프로젝트 이동·삭제가 끼면 낡은 판정으로 귀속했다. BEGIN 은 프로젝트
        # 조회 전에 연다(코덱스 계약). ★transaction-root 전용(중첩 호출 금지).
        # 검증 실패(ValueError)·오류 시 컨텍스트가 ROLLBACK, 정상 종료 시 COMMIT 한다.
        conn.execute("BEGIN IMMEDIATE")
        if check_current:
            check_current()
        if kt_marker:
            # 이동·전송 줄과 한 거래다. 먼저 처리한 조회가 있으면 아무것도 하지 않는다.
            gid, = generation_ids
            if not finish_kt_assignment(conn, kt_marker, gid, "done"):
                return 0
        project = None
        if project_id is not None:
            project = conn.execute(
                "SELECT workspace_scope, workspace_id, workspace_name FROM project WHERE id = ?",
                (project_id,),
            ).fetchone()
            if not project:
                raise ValueError(f"없는 프로젝트: {project_id}")
            if panel_workspace and (project["workspace_scope"], project["workspace_id"] or None) != (
                    panel_workspace["scope"], panel_workspace["id"]):
                raise ValueError("다른 공간의 프로젝트입니다")
        # id 또는 job_id 로 매칭 — 팀 공유 탭의 카드 id 는 서버 앵커(=로컬 job_id)라 로컬 primary id
        # 와 다르다. 둘 다 받아야 어느 탭에서 골랐든 같은 로컬 행에 귀속된다.
        placeholders = ",".join("?" for _ in generation_ids)
        scope = " AND creator_uid = ?" if account_uid is not None else ""
        if shared_only:
            scope += " AND EXISTS (SELECT 1 FROM share s WHERE s.generation_id = generation.id)"
        # 폴더 처리(안전한 tri-state):
        #  · 미분류로 빼기(project_id=None) → 폴더도 함께 해제(NULL).
        #  · 폴더를 명시 선택(folder_path 있음) → 그 폴더로 갱신.
        #  · 프로젝트명만 담기(folder_path 없음) → 기존 폴더 보존(건드리지 않음).
        fpath = _clean_folder_path(folder_path)
        match = f"id IN ({placeholders})"
        params: list[Any] = list(generation_ids)
        if kt_marker:
            # 기다리는 사이 다른 곳으로 옮겼다가 다시 빼거나 공유한 결과도 건드리지 않는다.
            scope += (" AND generator='kt' AND deleted_at IS NULL AND project_id IS NULL AND folder_path IS NULL"
                      " AND task_activity_at IS NULL AND NOT EXISTS (SELECT 1 FROM share WHERE generation_id=generation.id)")
        elif panel_workspace is None:
            match = f"({match} OR job_id IN ({placeholders}))"
            params.extend(generation_ids)
        else:
            if not account_uid or panel_results is None:
                raise ValueError("칸의 소유자를 확인할 수 없습니다")
            scope += " AND workspace_scope=? AND NULLIF(workspace_id,'') IS ? AND deleted_at IS NULL"
        if account_uid is not None:
            params.append(account_uid)
        if panel_workspace is not None:
            params.extend([panel_workspace["scope"], panel_workspace["id"]])
            panel_results.update(dict.fromkeys(generation_ids, "skipped"))
        if project and project["workspace_scope"] == "team" and project["workspace_id"]:
            mismatch = conn.execute(
                f"SELECT 1 FROM generation WHERE {match}{scope} "
                "AND workspace_scope <> 'unknown' "
                "AND NOT (workspace_scope='team' AND workspace_id=?) LIMIT 1",
                [*params, project["workspace_id"]],
            ).fetchone()
            if mismatch:
                raise ValueError("다른 워크스페이스의 생성물은 이 프로젝트에 담을 수 없습니다")
        rows = conn.execute(
            "SELECT id, project_id, folder_path, workspace_scope, workspace_id, workspace_name, "
            "task_activity_at, is_final, EXISTS(SELECT 1 FROM share WHERE generation_id=generation.id) AS shared "
            "FROM generation "
            f"WHERE {match}{scope}",
            params,
        ).fetchall()
        if panel_workspace is not None:
            panel_results.update({r["id"]: "shared" for r in rows if r["shared"]})
            # 전달 확인을 기다리는 사이 다른 창에서 옮긴 행은 전송 줄에도 넣지 않는다.
            rows = [r for r in rows if not r["shared"] and
                    (expected_locations or {}).get(r["id"]) == (r["project_id"], r["folder_path"])]
        check_final_moves(conn, final_actor, ((bool(r["is_final"]), r["project_id"], project_id) for r in rows))
        if check_delivery and project_id is not None and undeliverable_generations(
                conn, [r["id"] for r in rows if r["project_id"] != project_id], project_id):
            raise UndeliverableMove()
        if check_only:
            conn.execute("ROLLBACK")  # 검증만 — 아무것도 쓰지 않았다
            return 0
        dirty_ids: list[str] = []
        stamp = task_activity_now()
        fields = ("project_id", "folder_path", "workspace_scope", "workspace_id", "workspace_name")
        for row in rows:
            previous = dict(row)
            updated = {**previous, "project_id": project_id}
            if project_id is None:
                updated["folder_path"] = None
            elif fpath is not None:
                updated["folder_path"] = fpath
            if project and project["workspace_scope"] == "team" and project["workspace_id"]:
                if previous["workspace_scope"] == "unknown":
                    updated.update(
                        workspace_scope="team", workspace_id=project["workspace_id"],
                        workspace_name=project["workspace_name"],
                    )
            # 이 함수의 unknown→team은 프로젝트에서 빠진 정보를 보강하는 부수 작업이다.
            # 같은 프로젝트/폴더의 단순 보강은 활동이 아니며 명시 resume만 예외다.
            changed_location = task_location_key(previous)[2:] != task_location_key(updated)[2:]
            if not resume_work and all(previous[key] == updated[key] for key in fields):
                continue
            activity = stamp if changed_location or resume_work else previous["task_activity_at"]
            conn.execute(
                "UPDATE generation SET project_id=?, folder_path=?, workspace_scope=?, "
                "workspace_id=?, workspace_name=?, task_activity_at=? WHERE id=?",
                (*[updated[key] for key in fields], activity, row["id"]),
            )
            dirty_ids.append(row["id"])
            if changes is not None and row["shared"] and (
                previous["task_activity_at"] != activity or any(previous[k] != updated[k] for k in fields)
            ):
                changes.add("team_changed")
        if project_id is not None and rows:
            queue_moved_outputs(conn, [row["id"] for row in rows], project_id)
        if MANAGE_ENABLED:
            # 요청이 job_id 앵커여도 outbox에는 반드시 정식 로컬 id를 넣는다.
            mark_telemetry_dirty_in_connection(conn, dirty_ids)
        if panel_workspace is not None:
            panel_results.update({r["id"]: "unchanged" for r in rows})
            panel_results.update(dict.fromkeys(dirty_ids, "done"))
        return len(rows)


def _folder_counts_where(
    project_ids: list[str],
    account_uid: Optional[str] = None,
    shared_only: bool = False,
    team_member_projects: Optional[list[str]] = None,
    actor_uid: Optional[str] = None,
    *,
    creator_uid: Optional[str] = None,
    include_roots: bool = False,
    include_unassigned: bool = False,
) -> tuple[str, list[Any]]:
    """숫자·검토 상태 집계가 같은 프로젝트·폴더·가시성 범위를 보도록 한다."""
    placeholders = ",".join("?" for _ in project_ids)
    project_scope = f"g.project_id IN ({placeholders})" if project_ids else "1=0"
    if include_unassigned:
        project_scope = f"({project_scope} OR g.project_id IS NULL)"
    where = f"{project_scope} AND g.deleted_at IS NULL"
    if not include_roots:
        where += " AND g.folder_path IS NOT NULL AND g.folder_path <> ''"
    args: list[Any] = [*project_ids]
    if account_uid:
        where += " AND g.creator_uid = ?"
        args.append(account_uid)
    if creator_uid:
        # 선택한 생성자는 권한 신원이 아니다. 기존 본인 범위/팀 가시성과 교집합만 허용한다.
        where += " AND g.creator_uid = ?"
        args.append(creator_uid)
    if shared_only:
        where += " AND EXISTS (SELECT 1 FROM share s WHERE s.generation_id = g.id)"
        visibility, visibility_args = team_generation_visibility_clause(
            team_member_projects, actor_uid
        )
        if visibility:
            where += f" AND {visibility}"
            args += visibility_args
    return where, args


def folder_counts(
    project_id: str,
    account_uid: Optional[str] = None,
    shared_only: bool = False,
    team_member_projects: Optional[list[str]] = None,
    actor_uid: Optional[str] = None,
) -> dict[str, int]:
    """프로젝트의 폴더별(정확 경로) 생성물 개수 — {folder_path: n}. deleted 제외.
    account_uid 지정(내 작업 탭)이면 내 생성물만 센다. 프론트가 하위 누적은 클라이언트에서 합산.
    shared_only(팀 탭)면 공유된 것만 센다 — 팀 목록(EXISTS share)과 일치시켜, 공유해제 시 카운트가
    함께 내려가게 한다(share 만 지워지고 generation 은 남아 카운트가 안 빠지던 문제 해소).
    team_member_projects/actor_uid: 팀 목록과 동일한 가시성(내 공유물 or 내가 멤버인 프로젝트)을 카운트에도
    적용해, 볼 수 없는 카드가 카운트에 새지 않게 한다. None=read_all·단독(전체 공유물). list_generations
    의 tab='team' 클로즈와 동일 규약(generations.py)."""
    where, args = _folder_counts_where(
        [project_id], account_uid, shared_only, team_member_projects, actor_uid
    )
    with get_connection() as conn:
        rows = conn.execute(
            f"SELECT g.folder_path, COUNT(*) AS c FROM generation g WHERE {where} GROUP BY g.folder_path",
            args,
        ).fetchall()
        return {r["folder_path"]: r["c"] for r in rows}


def folder_counts_batch(
    project_ids: list[str],
    account_uid: Optional[str] = None,
    shared_only: bool = False,
    team_member_projects: Optional[list[str]] = None,
    actor_uid: Optional[str] = None,
) -> dict[str, dict[str, int]]:
    """여러 프로젝트의 폴더 개수를 한 SQL로 집계한다."""
    ids = list(dict.fromkeys(pid for pid in project_ids if pid))
    out: dict[str, dict[str, int]] = {pid: {} for pid in ids}
    if not ids:
        return out
    where, args = _folder_counts_where(
        ids, account_uid, shared_only, team_member_projects, actor_uid
    )
    with get_connection() as conn:
        rows = conn.execute(
            f"SELECT g.project_id, g.folder_path, COUNT(*) AS c FROM generation g "
            f"WHERE {where} GROUP BY g.project_id, g.folder_path",
            args,
        ).fetchall()
    for row in rows:
        out[row["project_id"]][row["folder_path"]] = row["c"]
    return out


def folder_review_counts_batch(
    project_ids: list[str],
    team_member_projects: Optional[list[str]] = None,
    actor_uid: Optional[str] = None,
) -> dict[str, dict[str, dict[str, int]]]:
    """팀 공유 폴더의 전체·최종·보류·일반 공유 수를 한 SQL 스냅샷에서 얻는다."""
    ids = list(dict.fromkeys(pid for pid in project_ids if pid))
    out: dict[str, dict[str, dict[str, int]]] = {pid: {} for pid in ids}
    if not ids:
        return out
    where, args = _folder_counts_where(
        ids, shared_only=True, team_member_projects=team_member_projects, actor_uid=actor_uid
    )
    with get_connection() as conn:
        rows = conn.execute(
            "SELECT g.project_id, g.folder_path, COUNT(*) AS total, "
            "SUM(CASE WHEN COALESCE(g.is_final, 0) <> 0 THEN 1 ELSE 0 END) AS final, "
            "SUM(CASE WHEN COALESCE(g.is_final, 0) = 0 "
            "AND COALESCE(g.is_held, 0) <> 0 THEN 1 ELSE 0 END) AS held "
            f"FROM generation g WHERE {where} GROUP BY g.project_id, g.folder_path",
            args,
        ).fetchall()
    for row in rows:
        # 최종을 우선해 레거시 양쪽 플래그가 켜진 행도 중복해서 세지 않는다.
        total, final, held = row["total"], row["final"], row["held"]
        out[row["project_id"]][row["folder_path"]] = {
            "total": total, "final": final, "held": held, "shared": total - final - held,
        }
    return out


def creator_folder_counts_batch(
    project_ids: list[str],
    *,
    creator_uid: str,
    account_uid: Optional[str] = None,
    shared_only: bool = False,
    team_member_projects: Optional[list[str]] = None,
    actor_uid: Optional[str] = None,
    include_unassigned: bool = True,
) -> dict[str, Any]:
    """선택한 생성자의 폴더·프로젝트·미분류 합계를 같은 SQL 스냅샷으로 얻는다."""
    ids = list(dict.fromkeys(pid for pid in project_ids if pid))
    counts: dict[str, dict[str, int]] = {pid: {} for pid in ids}
    review_counts: dict[str, dict[str, dict[str, int]]] = {pid: {} for pid in ids}
    project_counts = {pid: 0 for pid in ids}
    result: dict[str, Any] = {
        "counts": counts, "project_counts": project_counts, "unassigned_count": 0,
    }
    if shared_only:
        result["review_counts"] = review_counts
    if not ids and not include_unassigned:
        return result
    where, args = _folder_counts_where(
        ids, account_uid, shared_only, team_member_projects, actor_uid,
        creator_uid=creator_uid, include_roots=True, include_unassigned=include_unassigned,
    )
    review_columns = (
        ", SUM(CASE WHEN COALESCE(g.is_final, 0) <> 0 THEN 1 ELSE 0 END) AS final"
        ", SUM(CASE WHEN COALESCE(g.is_final, 0) = 0 "
        "AND COALESCE(g.is_held, 0) <> 0 THEN 1 ELSE 0 END) AS held"
        if shared_only else ""
    )
    with get_connection() as conn:
        rows = conn.execute(
            f"SELECT g.project_id, g.folder_path, COUNT(*) AS total{review_columns} "
            f"FROM generation g WHERE {where} GROUP BY g.project_id, g.folder_path",
            args,
        ).fetchall()
    for row in rows:
        pid, path, total = row["project_id"], row["folder_path"], row["total"]
        if pid is None:
            result["unassigned_count"] += total
            continue
        # 프로젝트 루트(NULL/빈 폴더)의 작업도 프로젝트 합계에는 포함한다.
        project_counts[pid] += total
        if not path:
            continue
        counts[pid][path] = total
        if shared_only:
            final, held = row["final"], row["held"]
            review_counts[pid][path] = {
                "final": final, "held": held, "shared": total - final - held,
            }
    return result


def team_fresh_items(
    since: str,
    team_member_projects: Optional[list[str]] = None,
    actor_uid: Optional[str] = None,
    limit: int = 500,
    cursor_shared_at: Optional[str] = None,
    cursor_id: Optional[str] = None,
) -> list[dict[str, Any]]:
    """기준선 이후 공유 항목(id/project_id/folder_path/creator_uid/shared_at/ack_key) — +N 배지용.
    id 목록을 주는 이유: 클라가 '확인(클릭)한 항목'을 제외하고 세야 하는데, 개수 빼기 방식은
    확인 항목이 공유해제·삭제되면 차감이 남아 다른 신규의 배지를 잡아먹는다(정확 집합 필요).
    가시성은 팀 목록(tab='team')과 동형: None=read_all(전체 공유물), 아니면 내 공유물+내 멤버 프로젝트.
    미분류(project_id NULL)·폴더 미지정도 포함 — 클라가 미분류/프로젝트/폴더 행에 각각 배지를 단다.
    cursor는 (shared_at,id) 복합 키셋 — 500건을 넘어도 다음 페이지로 전부 확인할 수 있다."""
    # share 쪽에서 시작 — generation 전체가 아니라 '공유된 것'만 스캔(코덱스 P2, idx_share_shared_at).
    # share:generation 은 UNIQUE(idx_share_gen)라 1:1 — MAX 서브쿼리 불필요.
    where = "s.shared_at > ? AND g.deleted_at IS NULL"
    args: list[Any] = [since]
    if cursor_shared_at is not None and cursor_id is not None:
        where += " AND (s.shared_at < ? OR (s.shared_at = ? AND g.id < ?))"
        args += [cursor_shared_at, cursor_shared_at, cursor_id]
    visibility, visibility_args = team_generation_visibility_clause(
        team_member_projects, actor_uid
    )
    if visibility:
        where += f" AND {visibility}"
        args += visibility_args
    with get_connection() as conn:
        # shared_at 포함·정렬 — 클라가 '그 공유 시점에 대한 확인'(재공유=다시 새것)을 판정하고,
        # sort_ts(생성 시각)로 자르면 옛 항목의 '재공유'가 상한 밖으로 밀린다.
        # ack_key = 확인(클릭) 대조용 앵커(job_id 우선, 없으면 id). 서버 행 id 는 자체 UUID 라
        # 로컬 카드 id 와 다르다 — 클라 확인 기록도 같은 앵커 키라 양쪽이 맞는다(코덱스 P1).
        rows = conn.execute(
            f"SELECT g.id, g.project_id, g.folder_path, g.creator_uid, s.shared_at, "
            f"COALESCE(NULLIF(g.job_id, ''), g.id) AS ack_key "
            f"FROM share s JOIN generation g ON g.id = s.generation_id "
            f"WHERE {where} ORDER BY s.shared_at DESC, g.id DESC LIMIT ?",
            args + [limit],
        ).fetchall()
        return [dict(r) for r in rows]


def _require_shown_roles(conn: sqlite3.Connection, pid: str, creator_uid: str, expected, requested) -> None:
    """쓰기 트랜잭션 안에서 부른다. 다른 관리자가 그사이 바꾼 것을 덮거나 뺀 사람을 되살리지 않게 —
    단 이미 요청한 결과와 같으면(참가 여부까지) 통과한다: 답을 잃고 다시 보낸 저장이다. None = 참여 안 함."""
    from .. import rbac

    if expected is ROLES_NOT_SENT:
        return
    row = conn.execute(
        "SELECT project_role FROM project_member WHERE project_id=? AND creator_uid=?", (pid, creator_uid)
    ).fetchone()
    now = None if row is None else set(rbac.parse_project_roles(row["project_role"]))
    if now not in [None if roles is None else set(rbac.parse_project_roles(roles)) for roles in (expected, requested)]:
        raise ProjectRolesChanged("그사이 역할이 바뀌어 저장하지 않았습니다. 새로 읽은 값에서 다시 골라 주세요.")


def set_project_roles(pid: str, creator_uid: str, project_roles, *, changes=None, expected=ROLES_NOT_SENT) -> bool:
    """그 프로젝트에서 멤버의 역할(복수)을 지정 — 리스트/CSV → CSV 저장. 빈값이면 역할만 비움.
    멤버 행이 없으면 만든다(부여가 곧 멤버 추가). 수동 추가는 자동 편입 제외(tombstone)도 해제한다."""
    from .. import rbac
    from .project_membership import clear_manual_removal

    csv = rbac.project_roles_to_str(project_roles)
    with get_connection() as conn:
        # 커넥션이 autocommit(isolation_level=None)이라, 존재 확인~멤버 upsert~제외 해제 사이에
        # 계정 보고의 자동 편입/프로젝트 삭제가 끼어들지 못하게 명시적 트랜잭션으로 묶는다
        # (종료는 컨텍스트가 COMMIT/ROLLBACK).
        conn.execute("BEGIN IMMEDIATE")
        if not conn.execute("SELECT 1 FROM project WHERE id = ?", (pid,)).fetchone():
            raise ValueError(f"없는 프로젝트: {pid}")
        _require_shown_roles(conn, pid, creator_uid, expected, csv)
        cur = conn.execute(
            "INSERT INTO project_member(project_id, creator_uid, project_role) VALUES(?,?,?) "
            "ON CONFLICT(project_id, creator_uid) DO UPDATE SET project_role=excluded.project_role "
            "WHERE project_role IS NOT excluded.project_role",
            (pid, creator_uid, csv or None),
        )
        if changes is not None and cur.rowcount:
            changes.add("team_changed")
        clear_manual_removal(conn, pid, creator_uid)
        return True


def remove_project_member(pid: str, creator_uid: str, *, expected=ROLES_NOT_SENT) -> bool:
    """프로젝트에서 멤버를 제거(project_member 행 삭제)하고 수동 제외(tombstone)를 기록한다.
    기록 덕에 워크스페이스 자동 편입이 이 멤버를 되살리지 않는다(해제=수동 재추가). 멱등."""
    from .project_membership import record_manual_removal

    with get_connection() as conn:
        # 삭제와 제외 기록 사이에 자동 편입이 끼어들지 못하게 한 트랜잭션으로 묶는다.
        conn.execute("BEGIN IMMEDIATE")
        # 없는 프로젝트는 기존 계약대로 False(예외 없음) — tombstone FK 오류도 방지.
        if not conn.execute("SELECT 1 FROM project WHERE id=?", (pid,)).fetchone():
            return False
        _require_shown_roles(conn, pid, creator_uid, expected, None)
        cur = conn.execute(
            "DELETE FROM project_member WHERE project_id=? AND creator_uid=?",
            (pid, creator_uid),
        )
        # 멤버 행이 없어도 기록한다 — ✕ 의도(이 프로젝트에 이 사람 제외)는 행 유무와 무관.
        record_manual_removal(conn, pid, creator_uid)
        return cur.rowcount > 0


def my_member_projects(creator_uid: str) -> list[str]:
    """이 계정이 멤버(역할 무관)인 모든 project_id — Team 탭 공유물을 내 프로젝트로 한정하는 데 쓴다."""
    with get_connection() as conn:
        return [
            r["project_id"]
            for r in conn.execute(
                "SELECT project_id FROM project_member WHERE creator_uid=?", (creator_uid,)
            ).fetchall()
        ]


def projects_where_role(creator_uid: str, roles: list[str]) -> list[str]:
    """이 계정이 주어진 프로젝트 역할(예: supervisor/project_manager) 중 하나라도 가진 project_id 목록.
    프론트가 '최종(골드) 지정 가능 여부'를 카드별로 판단하는 데 쓴다."""
    from .. import rbac

    with get_connection() as conn:
        rows = conn.execute(
            "SELECT project_id, project_role FROM project_member WHERE creator_uid=?",
            (creator_uid,),
        ).fetchall()
    out: list[str] = []
    for r in rows:
        rs = rbac.parse_project_roles(r["project_role"])
        if any(role in rs for role in roles):
            out.append(r["project_id"])
    return out


def _project_members_with_names(
    conn: sqlite3.Connection, rows: list[sqlite3.Row]
) -> dict[str, list[dict[str, Any]]]:
    """멤버 행을 조립한다. 프로젝트 수와 무관하게 공용 이름 해석기는 1회만 호출한다."""
    from .. import rbac
    from .identity import resolve_display_names

    names = resolve_display_names(conn, [row["uid"] for row in rows])
    out: dict[str, list[dict[str, Any]]] = {}
    for row in rows:
        out.setdefault(row["pid"], []).append(
            {
                "uid": row["uid"],
                "roles": rbac.parse_project_roles(row["role"]),
                "name": names.get(row["uid"]),
            }
        )
    for members in out.values():
        # 최종 표시이름 순, 이름 없는 팀원은 끝. 동명이인만 uid로 순서를 고정한다.
        members.sort(key=lambda member: (member["name"] is None, member["name"] or "", member["uid"]))
    return out


def list_project_members(pid: str) -> list[dict[str, Any]]:
    """프로젝트 멤버 [{uid, roles[], name}] — 공용 이름 정책·정렬을 적용한다."""
    with get_connection() as conn:
        rows = conn.execute(
            "SELECT project_id pid, creator_uid uid, project_role role "
            "FROM project_member WHERE project_id = ?",
            (pid,),
        ).fetchall()
        return _project_members_with_names(conn, rows).get(pid, [])


def list_all_project_members() -> dict[str, list[dict[str, Any]]]:
    """모든 프로젝트의 멤버를 {pid: [{uid, roles, name}]} 반환.
    멤버 조회 1회 + 공용 이름 조회 2회로 고정하며 프로젝트별 재조회는 하지 않는다."""
    with get_connection() as conn:
        rows = conn.execute(
            "SELECT project_id pid, creator_uid uid, project_role role "
            "FROM project_member ORDER BY project_id"
        ).fetchall()
        return _project_members_with_names(conn, rows)


def list_project_members_for_projects(
    project_ids: list[str],
) -> dict[str, list[dict[str, Any]]]:
    """지정된 프로젝트들만 공용 표시이름과 함께 {pid: [멤버]} 반환한다."""
    ids = list(dict.fromkeys(pid for pid in project_ids if pid))
    if not ids:
        return {}
    marks = ",".join("?" for _ in ids)
    out: dict[str, list[dict[str, Any]]] = {pid: [] for pid in ids}
    with get_connection() as conn:
        rows = conn.execute(
            "SELECT project_id pid, creator_uid uid, project_role role "
            f"FROM project_member WHERE project_id IN ({marks}) ORDER BY project_id",
            ids,
        ).fetchall()
        out.update(_project_members_with_names(conn, rows))
    return out
