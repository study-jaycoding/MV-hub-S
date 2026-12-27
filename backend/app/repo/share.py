"""공유 / 가져오기 (Phase 5, 로컬) — publish·번들 export/import·share 파일."""

from __future__ import annotations

import json
import sqlite3
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any, Iterable, Iterator, Optional

from .. import config
from ..config import DEFAULT_WORKER_ID
from ..db import get_connection
from ..services.comment_strokes import StrokeError
from ..services.comfy_public_params import public_comfy_copy
from ..task_activity import merge_task_activity_location
from . import comment_drawings, generation_sync, identity, tags
from .asset_locations import project_generation_locations
from .asset_sync import undeliverable_generations
from .generation_references import _reference_copy_positions
from .lineage import EditSourceDenied, _descendants, _edit_parent
from .final_moves import FinalMoveActor, FinalMoveDenied, FinalProjectChanged, check_final_moves
from ._common import (
    BUNDLE_FORMAT,
    BUNDLE_VERSION,
    _remote_url,
    clean_folder_path,
    local_only_url,
    new_id,
    require_saved_media,
    require_saved_outputs,
)

SHARE_PROJECT_REQUIRED = "프로젝트가 없는 로컬 결과는 공유할 수 없습니다. 프로젝트를 정한 뒤 다시 공유해 주세요."


class ShareProjectRequired(Exception):
    def __init__(self):
        super().__init__(SHARE_PROJECT_REQUIRED)


def project_less_anchors(bundle: dict[str, Any], unshared: set[str]) -> set[str]:
    """실제로 나갈 번들에서 프로젝트 없는 로컬 결과의 앵커 — 허브가 옛 서버에도 보내지 않게 한다. 이미 공유된 행의 재공유는 막지 않는다."""
    return {
        str(item["generation"]["id"])
        for item in bundle.get("generations") or []
        if str(item["generation"]["id"]) in unshared and not item["generation"].get("project_id")
        and local_only_url((item.get("asset") or {}).get("file_path"), None)
    }


def _require_share_project(conn, gen_id: str) -> None:
    """공유 서버에서 새로 공유되는 순간의 판정 — 프로젝트가 없으면 파일을 올릴 곳이 없어 받는 쪽이 못 연다.
    이미 공유된 행의 갱신은 막지 않는다. 단독 모드는 파일이 같은 PC 라 막지 않는다. Caller owns the transaction."""
    require_saved_outputs(conn, [gen_id])
    if not config.AUTH_ENABLED or conn.execute("SELECT 1 FROM share WHERE generation_id=?", (gen_id,)).fetchone():
        return
    row = conn.execute(
        "SELECT g.project_id, a.file_path, a.source_url FROM generation g JOIN asset a ON a.generation_id=g.id WHERE g.id=?",
        (gen_id,),
    ).fetchone()
    if row and not row["project_id"] and local_only_url(row["file_path"], row["source_url"]):
        raise ShareProjectRequired()


# ── 공유 / 가져오기 (Phase 5, 로컬) ──────────────────────────────────────
def publish(gen_id: str, shared_by: str, visibility: str = "team", *, changes=None) -> str:
    # UNIQUE(generation_id) + ON CONFLICT 로 동시 publish 중복을 막는다(예전 SELECT-후-INSERT 는
    # 두 요청이 같은 gen 을 동시에 보고 share 를 2개 만들 수 있었다). 삽입 후 실제 행 id 를 되읽어,
    # 내가 넣었든 남이 먼저 넣었든 항상 하나의 share id 를 돌려준다.
    with get_connection() as conn:
        _require_share_project(conn, gen_id)
        sid = new_id()
        inserted = conn.execute(
            "INSERT INTO share(id, generation_id, shared_by, visibility) VALUES(?,?,?,?) "
            "ON CONFLICT(generation_id) DO NOTHING",
            (sid, gen_id, shared_by, visibility),
        )
        row = conn.execute(
            "SELECT id FROM share WHERE generation_id=?", (gen_id,)
        ).fetchone()
    if changes is not None and inserted.rowcount:
        changes.add("team_changed")
    return row["id"] if row else sid


def folder_share_candidates(project_id: str, folder_path: str, my_uid: Optional[str]) -> list[str]:
    """폴더 우클릭 '팀에 공유' 후보(2026-09-09) — 그 프로젝트의 folder_path(하위 포함) 안에서 완료(done)·휴지통 아님·
    미공유·'내 것'. '내 것'은 조회 응답의 is_mine(generation_rows)과 같은 규칙: creator_uid 가 있으면 my_uid 와 일치,
    없으면 my_uid 도 None 일 때만(단독 사용자·신원 확정 전). 계정 모드뿐 아니라 모든 모드에서 소유자를 거른다(코덱스 설계
    검토 P1 — 항목별 권한 검사는 비프록시에서만 돌고 AUTH off 면 통과한다). 화면 필터(검색·페이지·숨김)와 무관하게 폴더
    전체가 대상이고 0건은 정상. 접두 규칙은 generations_query 와 같다(ESCAPE)."""
    project_id = (project_id or "").strip()
    folder_path = (folder_path or "").strip().strip("/")
    if not project_id or not folder_path:
        return []
    esc = folder_path.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    where = [
        "g.project_id = ?",
        "(g.folder_path = ? OR g.folder_path LIKE ? ESCAPE '\\')",
        "g.status = 'done'",
        "g.deleted_at IS NULL",
        "NOT EXISTS (SELECT 1 FROM share s WHERE s.generation_id = g.id)",
    ]
    args: list[Any] = [project_id, folder_path, esc + "/%"]
    if my_uid is None:
        where.append("(g.creator_uid IS NULL OR g.creator_uid = '')")
    else:
        where.append("g.creator_uid = ?")
        args.append(my_uid)
    with get_connection() as conn:
        rows = conn.execute(
            "SELECT g.id FROM generation g WHERE " + " AND ".join(where) + " ORDER BY g.sort_ts, g.rowid",
            args,
        ).fetchall()
    return [r["id"] for r in rows]


def unpublish(gen_id: str) -> int:
    """팀 공유 해제 — 해당 generation 의 share 행 제거. 제거된 행 수 반환."""
    with get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        try:
            cur = conn.execute("DELETE FROM share WHERE generation_id=?", (gen_id,))
            conn.execute("UPDATE generation SET is_held=0 WHERE id=?", (gen_id,))
            conn.execute("COMMIT")
            return cur.rowcount
        except BaseException:
            try:
                if conn.in_transaction:
                    conn.execute("ROLLBACK")
            except sqlite3.Error:
                pass
            raise


class FinalGenerationUnpublishError(RuntimeError):
    """최종(골드) generation 의 공유 해제 시도를 나타낸다."""


class GenerationHoldStateError(RuntimeError):
    """보류/최종 검토 전이에 필요한 상태가 잠금 안에서 충족되지 않았다."""

    def __init__(self, reason: str):
        self.reason = reason
        super().__init__(reason)


_ANY_PROJECT = object()  # 귀속 프로젝트를 확인하지 않는다(옛 호출)


def set_generation_hold(gen_id: str, held: bool, *, expect_project: Any = _ANY_PROJECT) -> bool:
    """일반 공유와 보류 사이를 전환한다. transaction-root 전용이다. expect_project = 권한을 본 귀속 프로젝트(다르면 FinalProjectChanged)."""
    with get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        _assert_project_unchanged(conn, gen_id, expect_project)
        return _set_generation_hold(conn, gen_id, held)


def _set_generation_hold(conn, gen_id: str, held: bool) -> bool:
    state = conn.execute(
        "SELECT g.status, g.deleted_at, g.is_final, g.is_held, "
        "EXISTS(SELECT 1 FROM share s WHERE s.generation_id=g.id) AS shared "
        "FROM generation g WHERE g.id=?", (gen_id,),
    ).fetchone()
    if state is None:
        raise GenerationHoldStateError("not_found")
    if state["deleted_at"]:
        raise GenerationHoldStateError("deleted")
    if state["status"] != "done":
        raise GenerationHoldStateError("not_done")
    if state["is_final"]:
        raise GenerationHoldStateError("final")
    if not state["shared"]:
        raise GenerationHoldStateError("not_shared")
    conn.execute(
        "UPDATE generation SET is_held=? WHERE id=?", (int(held), gen_id),
    )
    return bool(state["is_held"]) != held


def _assert_project_unchanged(conn, gen_id: str, expect_project: Any) -> None:
    """권한은 라우터가 그때의 귀속 프로젝트로 봤다 — 쓰기 트랜잭션 안에서 그 프로젝트 그대로인지 다시 본다. 그사이 옮겨졌으면
    새 프로젝트 기준의 권한을 본 적이 없으니 쓰지 않는다(Jay 결정 3A·C10: 확인 → 그사이 이동 → 새 프로젝트에서 최종 확정 방지)."""
    if expect_project is _ANY_PROJECT:
        return
    row = conn.execute("SELECT project_id FROM generation WHERE id=?", (gen_id,)).fetchone()
    if row is not None and (row["project_id"] or None) != (expect_project or None):
        raise FinalProjectChanged()


def _assert_visible(conn, gen_id: str, may_share: bool) -> None:
    if not may_share and not conn.execute("SELECT 1 FROM share WHERE generation_id=?", (gen_id,)).fetchone():
        raise LookupError(gen_id)


def finalize_generation_with_share(
    gen_id: str,
    shared_by: str,
    final_by: Optional[str] = None,
    visibility: str = "team",
    expect_project: Any = _ANY_PROJECT,
    *, may_share: bool = True, changes=None,
) -> bool:
    """공유를 보장하고 최종 지정까지 한 트랜잭션으로 반영한다.

    반환값은 잠금 안에서 확인한 기존 공유 여부다. ★transaction-root 전용(바깥
    트랜잭션 안 호출 금지): 공유 SELECT 전에 ``BEGIN IMMEDIATE``를 열어
    unpublish의 검사·삭제 루트와 직렬화한다. expect_project = 권한을 본 귀속 프로젝트(다르면 FinalProjectChanged).
    may_share = 공유 전인 것을 이 사람이 볼 수 있나(아니면 LookupError — 남의 비공개를 최종 지정으로 내보내지 않는다).
    """
    with get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        _assert_visible(conn, gen_id, may_share)
        return _finalize_generation_with_share(
            conn, gen_id, shared_by, final_by, visibility, expect_project, changes=changes,
        )


def _finalize_generation_with_share(
    conn,
    gen_id: str,
    shared_by: str,
    final_by: Optional[str] = None,
    visibility: str = "team",
    expect_project: Any = _ANY_PROJECT,
    *, changes=None,
) -> bool:
    sid = new_id()
    _assert_project_unchanged(conn, gen_id, expect_project)
    was_shared = bool(
        conn.execute(
            "SELECT 1 FROM share WHERE generation_id=?", (gen_id,)
        ).fetchone()
    )
    if was_shared:
        require_saved_outputs(conn, [gen_id])
    changed = not was_shared
    if was_shared and changes is not None:
        prior = conn.execute("SELECT is_final, final_by FROM generation WHERE id=?", (gen_id,)).fetchone()
        changed = not prior["is_final"] or prior["final_by"] != final_by
    if not was_shared:
        _require_share_project(conn, gen_id)
        conn.execute(
            "INSERT INTO share(id, generation_id, shared_by, visibility) "
            "VALUES(?,?,?,?) ON CONFLICT(generation_id) DO NOTHING",
            (sid, gen_id, shared_by, visibility),
        )
    conn.execute(
        "UPDATE generation "
        "SET is_final=1, is_held=0, final_by=?, final_at=datetime('now'), "
        "held_before_final=CASE WHEN is_final=1 THEN held_before_final ELSE is_held END WHERE id=?",
        (final_by, gen_id),
    )
    if changes is not None and changed:
        changes.add("team_changed")
    return was_shared


def transition_final_review(
    gen_id: str, target: str, shared_by: str, expect_project: Any = _ANY_PROJECT, *, may_share: bool = True,
) -> dict[str, bool]:
    """최종을 공유 해제/일반 공유/보류로 전환하고 잠금 안의 이전 상태를 반환한다.

    transaction-root 전용. 기존 unpublish/hold의 최종 보호를 완화하지 않는다.
    이미 최종이 아니면 낡은 메뉴 또는 경합이므로 같은 목적 상태여도 거절한다.
    expect_project = 권한을 본 귀속 프로젝트(다르면 FinalProjectChanged).
    """
    if target not in ("unshared", "shared", "held"):
        raise ValueError("target must be unshared, shared or held")
    with get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        _assert_visible(conn, gen_id, may_share)
        return _transition_final_review(conn, gen_id, target, shared_by, expect_project)


def _transition_final_review(
    conn,
    gen_id: str, target: str, shared_by: str, expect_project: Any = _ANY_PROJECT,
) -> dict[str, bool]:
    _assert_project_unchanged(conn, gen_id, expect_project)
    state = conn.execute(
        "SELECT g.status, g.deleted_at, g.is_final, g.is_held, "
        "EXISTS(SELECT 1 FROM share s WHERE s.generation_id=g.id) AS shared "
        "FROM generation g WHERE g.id=?", (gen_id,),
    ).fetchone()
    if state is None:
        raise GenerationHoldStateError("not_found")
    if state["deleted_at"]:
        raise GenerationHoldStateError("deleted")
    if state["status"] != "done":
        raise GenerationHoldStateError("not_done")
    if not state["is_final"]:
        raise GenerationHoldStateError("not_final")
    previous = {key: bool(state[key]) for key in ("shared", "is_final", "is_held")}
    if target == "unshared":
        conn.execute("DELETE FROM share WHERE generation_id=?", (gen_id,))
    else:
        # 레거시 드리프트(is_final=1, share 없음)도 검수 권한 안에서 보강한다.
        _require_share_project(conn, gen_id)
        conn.execute(
            "INSERT INTO share(id, generation_id, shared_by, visibility) "
            "VALUES(?,?,?, 'team') ON CONFLICT(generation_id) DO NOTHING",
            (new_id(), gen_id, shared_by),
        )
    conn.execute(
        "UPDATE generation SET is_final=0, final_by=NULL, final_at=NULL, held_before_final=0, is_held=? "
        "WHERE id=?", (int(target == "held"), gen_id),
    )
    return previous


def release_final(gen_id: str, *, restore_held: bool = False, expect_project: Any = _ANY_PROJECT, may_share: bool = True, changes=None) -> Optional[bool]:
    """최종을 해제한다(공유는 그대로). 반환: None = 바꾼 것이 없다 · True = 보류가 되살아났다 · False = 공유로 갔다.

    ``restore_held``(Jay 2026-10-14): 최종이 되던 순간에 보류였던 것(``held_before_final``)은 보류로 돌아온다. 이 길은
    **최종인 행만** 바꾼다 — 같은 요청이 다시 와도(재시도 · 두 번 누름) 그사이에 정해진 보류 상태를 건드리지 않는다.
    표식이 없으면 전과 같다: 최종이 아닌 행의 보류도 지운다(옛 앱의 원장이 해제 뒤의 보류를 False 로 기대한다).
    transaction-root 전용 — 읽고 쓰는 사이에 다른 전이(보류 · 최종 지정)가 끼지 못한다.
    """
    with get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        _assert_visible(conn, gen_id, may_share)
        return _release_final(conn, gen_id, restore_held=restore_held, expect_project=expect_project, changes=changes)


def _release_final(conn, gen_id: str, *, restore_held: bool = False, expect_project: Any = _ANY_PROJECT, changes=None) -> Optional[bool]:
    _assert_project_unchanged(conn, gen_id, expect_project)
    state = conn.execute(
        "SELECT g.is_final, g.is_held, g.held_before_final, "
        "EXISTS(SELECT 1 FROM share s WHERE s.generation_id=g.id) AS shared "
        "FROM generation g WHERE g.id=?", (gen_id,),
    ).fetchone()
    if restore_held and not (state and state["is_final"]):
        return None
    restored = bool(restore_held and state["held_before_final"] and state["shared"])
    conn.execute(
        "UPDATE generation SET is_final=0, final_by=NULL, final_at=NULL, held_before_final=0, is_held=? "
        "WHERE id=?", (int(restored), gen_id),
    )
    if changes is not None and state and state["shared"] and (state["is_final"] or state["is_held"] != restored):
        changes.add("team_changed")
    return restored


def unpublish_generation_if_not_final(gen_id: str, *, expect_project: Any = _ANY_PROJECT) -> bool:
    """최종이 아닐 때만 공유를 해제하고, 잠금 안의 기존 공유 여부를 반환한다.

    최종이면 ``FinalGenerationUnpublishError``를 발생시킨다. ★transaction-root
    전용(바깥 트랜잭션 안 호출 금지): final SELECT 전에 ``BEGIN IMMEDIATE``를
    열어 finalize의 공유 확인·최종 지정 루트와 직렬화한다. expect_project = 권한을 본 귀속 프로젝트.
    """
    with get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        _assert_project_unchanged(conn, gen_id, expect_project)
        return _unpublish_generation_if_not_final(conn, gen_id)


def _unpublish_generation_if_not_final(conn, gen_id: str) -> bool:
    state = conn.execute(
        "SELECT g.is_final, "
        "EXISTS(SELECT 1 FROM share s WHERE s.generation_id=g.id) AS shared "
        "FROM generation g WHERE g.id=?",
        (gen_id,),
    ).fetchone()
    if state and state["is_final"]:
        raise FinalGenerationUnpublishError(gen_id)
    was_shared = bool(state and state["shared"])
    conn.execute("DELETE FROM share WHERE generation_id=?", (gen_id,))
    conn.execute("UPDATE generation SET is_held=0 WHERE id=?", (gen_id,))
    return was_shared


def _bridge_derived_edges(
    conn: sqlite3.Connection, shared_ids: list[str], shared_set: set[str], limit: int = 60
) -> list[tuple[str, str]]:
    """공유물 사이에 '비공유' 파생(derived) 단계가 끼어 있으면, 그 비공유를 건너뛰어 공유 child 를
    가장 가까운 '공유' derived 조상과 직접 잇는 (parent_id, child_id) 목록을 만든다(브리지=간접).
    수신측엔 양끝이 모두 공유(존재)라 import 때 엣지가 드롭되지 않아 계보가 끊기지 않는다.
    비공유 중간노드의 내용(프롬프트·이미지)은 전송하지 않으므로 프라이버시는 유지된다."""
    bridges: list[tuple[str, str]] = []

    def _dparents(node: str) -> list[str]:
        return [
            r["p"]
            for r in conn.execute(
                "SELECT parent_gen_id p FROM history WHERE child_gen_id=? AND relation='derived'",
                (node,),
            ).fetchall()
        ]

    for child in shared_ids:
        seen: set[str] = set()
        stack = [(p, False) for p in _dparents(child)]  # (노드, 비공유를 거쳤나)
        while stack and len(seen) < limit:
            node, crossed = stack.pop()
            if node in seen:
                continue
            seen.add(node)
            if node in shared_set:
                if crossed:  # 비공유를 거쳐 도달한 공유 조상 → 간접 직접엣지로 잇는다
                    bridges.append((node, child))
                continue  # 공유 조상에서 멈춤(직접 부모면 일반 export 가 이미 처리)
            for p in _dparents(node):  # 비공유 → 위로 계속(이 노드를 거치므로 crossed=True)
                stack.append((p, True))
    return bridges


def export_bundle(
    creator_uid: Optional[str] = None,
    gen_ids: Optional[list[str]] = None,
) -> dict[str, Any]:
    """로컬 DB 의 생성본을 '사실 + 오버레이' 번들(JSON)로 내보낸다(팀 공유 입구).

    creator_uid 를 주면 그 생성자 것만. gen_ids 를 주면 그 생성본만(선택 공유 = share-set).
    둘 다 없으면 전체. uuid 가 절대 앵커. provider 블록으로 누가 만든 덤프인지 실어 보낸다.
    """
    provider = identity.get_provider()
    with get_connection() as conn:
        where: list[str] = []
        args: list[Any] = []
        if creator_uid:
            where.append("g.creator_uid = ?")
            args.append(creator_uid)
        if gen_ids is not None:
            if not gen_ids:  # 빈 share-set → 빈 번들(전체 export 로 새지 않게)
                return {
                    "format": BUNDLE_FORMAT,
                    "version": BUNDLE_VERSION,
                    "provider": provider,
                    "generations": [],
                }
            where.append(
                "(g.id IN (%s) OR g.job_id IN (%s))"
                % (",".join("?" * len(gen_ids)), ",".join("?" * len(gen_ids)))
            )
            args.extend(gen_ids)
            args.extend(gen_ids)
        clause = (" WHERE " + " AND ".join(where)) if where else ""
        grows = conn.execute(
            "SELECT g.id, g.job_id, g.prompt, g.display_prompt, g.model, g.params, g.generator, "
            "g.status, g.created_at, g.task_activity_at, g.sort_ts, g.creator_uid, "
            "g.workspace_scope, g.workspace_id, g.workspace_name, g.project_id, g.folder_path "
            f"FROM generation g{clause} ORDER BY g.sort_ts DESC, g.created_at DESC",
            args,
        ).fetchall()
        gens = [dict(r) for r in grows]
        if not gens:
            return {
                "format": BUNDLE_FORMAT,
                "version": BUNDLE_VERSION,
                "provider": provider,
                "generations": [],
            }

        ids = [g["id"] for g in gens]
        ph = ",".join("?" * len(ids))
        by_id = {g["id"]: g for g in gens}
        for g in gens:
            g["_asset"] = None
            g["_references"] = []
            g["_tags"] = []
            g["_auto_tags"] = []
            g["_comments"] = []

        # 결과물(asset) — generation 당 1개. 원격 URL 보존.
        for r in conn.execute(
            f"SELECT generation_id, type, file_path, thumbnail_path, source_url, asset_content_id FROM asset "
            f"WHERE generation_id IN ({ph})",
            ids,
        ).fetchall():
            require_saved_media(dict(r))
            url = _remote_url(r["file_path"], r["source_url"])
            if url and by_id[r["generation_id"]]["_asset"] is None:
                a = {"type": r["type"], "file_path": url, "asset_content_id": r["asset_content_id"]}
                # 영상 포스터(CLI thumbnail_url) 등 원격 URL 썸네일만 공유 — 받는 쪽 _upsert_synced 가
                # thumbnail_url 을 asset.thumbnail_path 로 복원(로컬 썸네일 경로는 남이 못 여니 제외).
                thumb = r["thumbnail_path"]
                if thumb and thumb.startswith("http"):
                    a["thumbnail_url"] = thumb
                by_id[r["generation_id"]]["_asset"] = a

        # 레퍼런스 위치(role = @Image1/@Video 슬롯) — 프롬프트 내 레퍼런스 위치 필터정보의 핵심.
        for r in conn.execute(
            f"SELECT gr.generation_id, gr.role, r.id, r.type, r.file_path, r.source, r.thumbnail_path, "
            f"r.source_url, r.share_url, r.content_sha, r.content_bytes, r.registry_asset_id, r.version_verified, r.asset_content_id, "
            f"gr.position, gr.rowid AS source_rowid "
            f"FROM gen_reference gr JOIN reference r ON r.id = gr.reference_id "
            f"WHERE gr.generation_id IN ({ph}) ORDER BY COALESCE(gr.position, gr.rowid), gr.rowid",
            ids,
        ).fetchall():
            require_saved_media(dict(r))
            by_id[r["generation_id"]]["_references"].append(r)
        for g in gens:
            refs = g["_references"]
            g["_references"] = []
            for r, position in zip(refs, _reference_copy_positions(refs)):
                g["_references"].append(
                    {
                        "id": r["id"],
                        "type": r["type"],
                        # ★공유 전용 힉스필드 공개 URL(share_url) 우선 — 로컬 캡쳐 토큰(asset:...)도 받는 쪽이
                        # 원본을 받을 수 있게. 없으면 기존 규칙(source_url 우선, 그다음 http file_path).
                        "file_path": (_remote_url(r["file_path"], r["source_url"])
                                      if str(r["file_path"] or "").startswith("asset-sync:")
                                      else r["share_url"] or _remote_url(r["file_path"], r["source_url"])),
                        "role": r["role"],
                        # @소스명(칩 이름) — 받는 쪽 buildPromptParts 가 display_prompt 토큰과
                        # 매칭해 인라인 소스 위치를 복원하는 키. 누락 시 'uploaded' 로 떨어져 위치 손실.
                        "source": r["source"],
                        "content_sha": r["content_sha"],
                        "content_bytes": r["content_bytes"],
                        "registry_asset_id": r["registry_asset_id"],
                        "version_verified": r["version_verified"],
                        "asset_content_id": r["asset_content_id"],
                        "position": position,
                    }
                )

        project_generation_locations(conn, gens, references_key="_references", assets_key="_asset")

        for r in conn.execute(
            f"SELECT gt.generation_id, t.name FROM gen_tag gt JOIN tag t ON t.id=gt.tag_id "
            f"WHERE gt.generation_id IN ({ph}) ORDER BY t.name",
            ids,
        ).fetchall():
            by_id[r["generation_id"]]["_tags"].append(r["name"])

        for r in conn.execute(
            f"SELECT gat.generation_id, a.name FROM gen_auto_tag gat "
            f"JOIN auto_tag a ON a.id=gat.auto_tag_id WHERE gat.generation_id IN ({ph})",
            ids,
        ).fetchall():
            by_id[r["generation_id"]]["_auto_tags"].append(r["name"])

        # 코멘트(작성자 표기 포함) — 작성자 이름까지 실어 받는 쪽에서 표시되게.
        # ★비공개(is_private)는 절대 번들에 싣지 않는다 — 발행이 비공개 메모를 팀에 유출하는 경로가 된다.
        crows = conn.execute(
            f"SELECT c.gen_id, c.id, c.author, w.name AS worker_name, c.text, "
            f"c.created_at, c.parent_id, c.muted FROM generation_comment c "
            f"LEFT JOIN worker w ON w.id=c.author WHERE c.gen_id IN ({ph}) "
            f"AND c.is_private=0 "
            f"ORDER BY c.created_at ASC, c.id ASC",
            ids,
        ).fetchall()
        # 작성자명은 단일 해석기(creator.name→account.name→이메일)로 — 받는 쪽이 보내는 사람의
        # 표시이름 그대로 보게 한다. 옛 worker(author='me')는 worker.name 으로 폴백.
        cmt_names = identity.resolve_display_names(conn, [r["author"] for r in crows])
        for r in crows:
            by_id[r["gen_id"]]["_comments"].append(
                {
                    "id": r["id"],
                    "author": r["author"],
                    "author_name": cmt_names.get(r["author"]) or r["worker_name"],
                    "text": r["text"],
                    "created_at": r["created_at"],
                    "parent_id": r["parent_id"],
                    "muted": bool(r["muted"]),
                }
            )
        # 코멘트 그림(C3) — 그림 있는 코멘트에만 칸을 붙인다(그림 없는 묶음은 옛 서버가 받던 모양 그대로).
        if crows and comment_drawings.has_public_drawings(conn, ids):
            drawn = comment_drawings.export_drawings(conn, [r["id"] for r in crows])
            for g in gens:
                for c in g["_comments"]:
                    if drawn.get(c["id"]):
                        c["drawings"] = drawn[c["id"]]

        # 작성자 이름 맵(user_<id> → 이름) — 같은 커넥션에서 한 번에 조회(두 번째 연결 제거).
        creator_names: dict[str, str] = {}
        present = {g["creator_uid"] for g in gens if g.get("creator_uid")}
        if present:
            cph = ",".join("?" * len(present))
            for r in conn.execute(
                f"SELECT uid, name FROM creator WHERE uid IN ({cph}) AND name IS NOT NULL",
                list(present),
            ).fetchall():
                creator_names[r["uid"]] = r["name"]

        # 계보(history) 엣지 — 받는 쪽(서버)이 공유물 사이 계보를 보이게. 엣지 양끝을 서버 앵커(job_id)로
        # 변환한다(번들 밖 부모/자식도 그 job_id 로). 서버는 양끝이 다 있을 때만 넣는다(import 쪽 FK 보호).
        history_edges: list[dict[str, Any]] = []
        job_map = {g["id"]: (g["job_id"] or g["id"]) for g in gens}
        erows = conn.execute(
            f"SELECT parent_gen_id, child_gen_id, relation, is_edit FROM history "
            f"WHERE child_gen_id IN ({ph}) OR parent_gen_id IN ({ph})",
            [*ids, *ids],
        ).fetchall()
        need = {
            x
            for e in erows
            for x in (e["parent_gen_id"], e["child_gen_id"])
            if x not in job_map
        }
        if need:
            nph = ",".join("?" * len(need))
            for r in conn.execute(
                f"SELECT id, job_id FROM generation WHERE id IN ({nph})", list(need)
            ).fetchall():
                job_map[r["id"]] = r["job_id"] or r["id"]
        for e in erows:
            history_edges.append(
                {
                    "parent": job_map.get(e["parent_gen_id"], e["parent_gen_id"]),
                    "child": job_map.get(e["child_gen_id"], e["child_gen_id"]),
                    "relation": e["relation"],
                    "is_edit": e["is_edit"],
                }
            )
        # ★브리지(간접) 엣지 — 공유물 사이에 '비공유' 파생 단계가 끼어 직접 엣지가 import 때 드롭되면
        # 계보가 끊긴다(공유본 히스토리가 비어 보이던 문제). 비공유를 건너뛰어 가장 가까운 '공유' derived
        # 조상과 직접 잇는다. 양끝 모두 공유(job_map 에 있음)라 수신측에 살아남는다.
        # 단 그 쌍을 잇는 실엣지가 이미 있으면(예: reference) 브리지 derived 를 더하지 않는다 —
        # 같은 (parent,child)에 relation 만 다른 두 엣지가 공존해 '이중 표기'되던 모순을 막는다.
        existing_pairs = {(e["parent"], e["child"]) for e in history_edges}
        for parent_id, child_id in _bridge_derived_edges(conn, ids, set(ids)):
            p = job_map.get(parent_id, parent_id)
            c = job_map.get(child_id, child_id)
            if (p, c) in existing_pairs:
                continue
            existing_pairs.add((p, c))
            history_edges.append({"parent": p, "child": c, "relation": "derived", "is_edit": 0})

    # 재전송은 동결된 자식 항목만 보낸다. 부모도 명령 해시 안에 두고 브리지에는 싣지 않는다.
    edits = {e["child"]: e["parent"] for e in history_edges if e["is_edit"]}
    items: list[dict[str, Any]] = []
    for g in gens:
        parent = edits.get(g["job_id"] or g["id"])
        params, references = public_comfy_copy(
            json.loads(g["params"]) if g["params"] else {}, g["_references"],
            is_comfy=g["generator"] == "comfy")
        items.append(
            {
                "generation": {
                    "id": g["job_id"] or g["id"],  # uuid 앵커: 힉스필드 잡 id 우선
                    "prompt": g["prompt"],
                    "display_prompt": g["display_prompt"],
                    "model": g["model"],
                    "params": params,
                    "status": g["status"],
                    "created_at": g["created_at"],
                    "task_activity_at": g["task_activity_at"],
                    "sort_ts": g["sort_ts"],
                    "creator_uid": g["creator_uid"],
                    "workspace_scope": g["workspace_scope"],
                    "workspace_id": g["workspace_id"],
                    "workspace_name": g["workspace_name"],
                    # 프로젝트 귀속 — 서버 finalize 가 require_project_role(검수 게이트)를 적용하려면
                    # 서버 사본도 project_id 를 알아야 한다(누락 시 소유자 체크로 떨어져 게이트 우회).
                    "project_id": g["project_id"],
                    # 폴더 경로 — 받는 쪽 관리탭 자동 작업/시퀀스 파생·완료본 저장 경로에 필요.
                    "folder_path": g["folder_path"],
                },
                **({"edit_source_gen_id": parent} if parent else {}),
                "asset": g["_asset"],
                "references": references,
                "tags": g["_tags"],
                "auto_tags": g["_auto_tags"],
                "comments": g["_comments"],
            }
        )

    # 내 작업은 내 표시이름으로(이름 라벨을 따로 안 붙였어도 제공자 이름으로 채움).
    require_saved_media(items)
    my_uid = identity.get_my_uid()
    if my_uid and my_uid in present and provider.get("name"):
        creator_names.setdefault(my_uid, provider["name"])

    return {
        "format": BUNDLE_FORMAT,
        "version": BUNDLE_VERSION,
        "provider": provider,
        "creators": creator_names,
        "generations": items,
        "history": history_edges,  # 공유물 사이 계보 엣지(job_id 앵커) — 받는 쪽이 계보 표시
    }


def _find_id_by_job(conn: sqlite3.Connection, job_id: str) -> Optional[str]:
    row = conn.execute(
        "SELECT id FROM generation WHERE id=? OR job_id=? LIMIT 1", (job_id, job_id)
    ).fetchone()
    return row["id"] if row else None


_skipped_deleted: ContextVar[Optional[list[str]]] = ContextVar("share_skipped_deleted", default=None)


@contextmanager
def collect_skipped_deleted() -> Iterator[list[str]]:
    """이 안에서 받은 묶음이 삭제 기록 때문에 건너뛴 코멘트 id 를 모은다(영수증의 '삭제로 건너뜀', C2)."""
    bucket: list[str] = []
    token = _skipped_deleted.set(bucket)
    try:
        yield bucket
    finally:
        _skipped_deleted.reset(token)


def _merge_comments(
    conn: sqlite3.Connection, gen_id: str, comments: Iterable[dict[str, Any]], *, changes=None,
    me_uid: Optional[str] = None,
) -> list[str]:
    """코멘트 id 로 dedup append(작성자 표기 보존). 같은 id 는 무시(중복 방지).
    작성자 이름이 함께 오면 worker 행을 보장해 목록 join 에서 이름이 뜨게 한다.
    삭제 기록이 우선(C2) — 사람이 지운 코멘트와 그 답글은 되살리지 않고 건너뛴 id 를 돌려준다.
    그림은 같은 생성물·작성자·공개 코멘트에만 붙는다(어긋나면 CommentMergeError → 그 항목만 막힘).
    me_uid(인증된 발행자가 자기 생성물을 올릴 때만): 로컬 허브가 'me' 로 저장한 글을 그 사람의 글로 저장한다."""
    comments = [c for c in comments if isinstance(c, dict)]
    if not comments:
        return []
    comment_drawings.require(conn, comment_drawings.TOMBSTONE)
    dead = comment_drawings.tombstoned(
        conn, [c.get("id") for c in comments] + [c.get("parent_id") for c in comments])
    skipped: list[str] = []
    for c in comments:
        cid = c.get("id")
        text = (c.get("text") or "").strip()
        if not cid or not text:
            continue
        if cid in dead or c.get("parent_id") in dead:
            skipped.append(cid)
            continue
        author = c.get("author") or DEFAULT_WORKER_ID
        aname = c.get("author_name")
        if me_uid and author == DEFAULT_WORKER_ID:
            aname = None  # 허브의 'me' 이름("나")으로 발행자 이름을 덮지 않는다
            # 이미 'me' 로 남은 글은 그대로 둔다 — id 는 목록에 보여 누구 글인지 증명하지 못한다
            if not conn.execute("SELECT 1 FROM generation_comment WHERE id=? AND author=?", (cid, author)).fetchone():
                author = me_uid
        if aname:
            identity.ensure_worker(conn, author, aname, "team")
        before = conn.total_changes  # worker 이름 보강은 코멘트 변경이 아니다
        conn.execute(
            "INSERT OR IGNORE INTO generation_comment"
            "(id, gen_id, author, text, created_at, parent_id, muted) "
            "VALUES(?,?,?,?, COALESCE(?, datetime('now')), ?, ?)",
            (cid, gen_id, author, text, c.get("created_at"),
             c.get("parent_id"), 1 if c.get("muted") else 0),
        )
        if c.get("drawings"):
            comment_drawings.merge_drawings(conn, comment_id=cid, gen_id=gen_id, author=author,
                                            raw_drawings=c["drawings"])
        if changes is not None and conn.total_changes != before:
            changes.add("team_comments_changed")
    return skipped


def import_bundle_item(
    item: dict[str, Any], worker_id: str, shared_by: Optional[str] = None,
    final_actor: Optional[FinalMoveActor] = None,
    author_uids: Optional[set[str]] = None,
    *, changes=None,
) -> str:
    """번들 항목 1건을 병합. 사실은 upsert(uuid 멱등), 오버레이는 union/append.
    shared_by(제공자 worker id)가 오면 '받은 공유' 표식으로 share 행을 1개 기록한다 —
    received 필터(shared_by <> 'me')가 가져온 작업물을 사이드바에 띄울 수 있게.
    final_actor(공유 서버 수신 길만 — 로컬 반영 길은 넘기지 않는다): 이 번들이 최종본의 프로젝트를 바꾸려는데 양쪽 Supervisor(또는 관리자)가 아니면
    항목 전체를 되돌리고 'blocked'(Jay 결정 3A — URL 로 채택한 기존 행도 같다).
    author_uids(공유 서버 인증 발행만 — 인증 계정의 uid·자기 acct: 별칭): 주어지면 작성자 판정을
    id·job_id·URL 로 실제 고른 행에 하고 DEFAULT_WORKER 예외를 두지 않는다(F-A-01).
    반환: 'inserted'|'updated'|'unchanged'|'skipped'|'blocked'(작성자 불일치·최종본 이동 권한 없음으로 미반영)."""
    with get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        return _import_bundle_item(conn, item, worker_id, shared_by, final_actor, author_uids, changes=changes)


def _import_bundle_item(conn,
    item: dict[str, Any], worker_id: str, shared_by: Optional[str] = None,
    final_actor: Optional[FinalMoveActor] = None,
    author_uids: Optional[set[str]] = None,
    validate_target=None, changes=None,
) -> str:
    g = item.get("generation") or {}
    job_id = g.get("id")
    if not job_id:
        return "skipped"
    creator_uid = g.get("creator_uid")
    if author_uids is not None and creator_uid == DEFAULT_WORKER_ID:
        creator_uid = None  # 옛 'me' 는 인증 입구에서만 빈 작성자처럼 발행자로 본다(서버의 'me' 행을 URL 로 줍지 않게)
    # 공유 import 도 로컬 생성과 같은 정규화 적용 — 안 하면 ep001\c0010·ep001//c0010/ 같은
    # 값이 그대로 저장돼 자동작업/카운트/필터가 갈라진다(생성은 이미 clean_folder_path 적용).
    folder_path = clean_folder_path(g.get("folder_path"))
    parsed = {
        "generation": {
            "id": job_id,
            "prompt": g.get("prompt") or "",
            "model": g.get("model"),
            "params": g.get("params") or {},
            "status": g.get("status") or "done",
            "created_at": g.get("created_at") or "",
            "sort_ts": g.get("sort_ts"),
            # ★생성자 없으면 공유자(shared_by)로 귀속 — 공유에선 '누가 만들었나'가 핵심이라,
            # creator_uid 가 비면(예: user_<id> 없는 영상) 받는 쪽 화면에 '나'로 오표시되지 않게
            # 발신자(공유한 사람)를 생성자로 넣는다. resolve_display_names 가 그 사람 이름으로 표시.
            "creator_uid": creator_uid or shared_by,
            "workspace_scope": g.get("workspace_scope") or "unknown",
            "workspace_id": g.get("workspace_id"),
            "workspace_name": g.get("workspace_name"),
            "project_id": g.get("project_id"),
            "folder_path": folder_path,
        },
        "asset": item.get("asset"),
        "references": item.get("references") or [],
    }
    # item 전체(fact upsert + overlay 병합)를 한 트랜잭션으로 — upsert 성공 후 overlay 중 실패해도
    # 반쪽(fact 만 있고 overlay 빠짐)이 남지 않게. 내부 함수라 wrapper 가 아닌 _upsert_synced(conn)
    # 를 직접 호출해 중첩 BEGIN 을 피한다(오버레이 헬퍼는 모두 conn 참여형).
    conn.execute("SAVEPOINT share_bundle_item")
    existing = conn.execute(
        "SELECT id, creator_uid, project_id, folder_path, workspace_scope, workspace_id, "
        "workspace_name, task_activity_at, display_prompt, params, sort_ts, job_id, "
        "EXISTS(SELECT 1 FROM share WHERE generation_id=generation.id) AS shared, "
        "EXISTS(SELECT 1 FROM gen_reference WHERE generation_id=generation.id) AS has_refs "
        "FROM generation WHERE id=? OR job_id=? LIMIT 1",
        (job_id, job_id),
    ).fetchone()
    if author_uids is not None:
        # 인증 발행(F-A-01): 이 앵커의 기존 행 전부(아래 사실·오버레이가 고를 수 있는 행)가 발행자 것이어야 한다.
        # URL 로 고르는 행은 _upsert_synced 가 같은 규칙으로 본다 — id·job_id 만 보면 새 앵커 + 남의 결과
        # URL 번들이 남의 행을 바꿨다. 판정은 쓰기 전 행으로 한다(번들이 주장한 작성자로 덮인 뒤가 아니라).
        fact_blocked = any(
            row["creator_uid"] and row["creator_uid"] not in author_uids
            for row in conn.execute(
                "SELECT creator_uid FROM generation WHERE id=? OR job_id=?", (job_id, job_id)
            )
        )
    else:
        fact_blocked = bool(
            existing
            and existing["creator_uid"]
            and shared_by
            and shared_by != DEFAULT_WORKER_ID
            and existing["creator_uid"] != shared_by
        )
    if fact_blocked:
        # ★'unchanged' 가 아니라 'blocked' — 예전엔 발행자 화면에서 구분이 안 돼,
        #  서버가 조용히 무시한 발행(작성자 불일치 재공유)이 로컬에선 "공유됨"으로
        #  확정되는 무음 유실이 났다. 발신 측이 이 값으로 share 표식을 건너뛴다.
        result = "blocked"
    else:
        result = generation_sync._upsert_synced(conn, parsed, worker_id, author_uids=author_uids, validate_target=validate_target, share_import=True)
        fact_blocked = result == "blocked"
    # 오버레이 병합 — display_prompt(레퍼런스 위치)·태그(union)·코멘트(append).
    # ★기존 행의 작성자가 아닌 재공유자는 오버레이도 건드리지 않는다.
    # fact 만 막고 아래를 허용하면 빈 auto_tags 번들로 원 작성자의 자동태그를 지우거나,
    # share 행을 강제로 만들어 비공개 작업을 팀 공개로 바꿀 수 있다. 100명 운영에서는
    # "id 를 아는 팀원"을 쓰기 권한으로 간주하지 않고 작성자 발행만 권위로 인정한다.
    gid = _find_id_by_job(conn, job_id)
    if gid and not fact_blocked:
        dp = g.get("display_prompt")
        if dp:
            conn.execute(
                "UPDATE generation SET display_prompt=COALESCE(display_prompt, ?) WHERE id=?",
                (dp, gid),
            )
        # 위치(project_id·folder_path) 권위 = 작성자의 로컬. 소유자(=발행자)가 올린 것이면
        # 로컬 값으로 덮어쓴다(미분류=NULL 반영 포함) → 한쪽에서 옮기면 발행 때 팀에도 반영.
        # 남의 것을 재공유(creator≠shared_by)면 기존 서버값 보존(COALESCE, 침범 금지).
        # 인증 발행은 발행자 신원(계정 uid + 자기 acct: 별칭)이 소유자다 — 자기 별칭 행의 이동도 반영한다.
        creator = creator_uid
        is_owner = (not creator) or (
            creator in author_uids if author_uids is not None else creator == shared_by
        )
        current = dict(conn.execute(
            "SELECT project_id, folder_path, workspace_scope, workspace_id, workspace_name, "
            "task_activity_at, is_final FROM generation WHERE id=?", (gid,),
        ).fetchone())
        is_final = bool(current.pop("is_final"))
        incoming = dict(current)
        if is_owner:
            incoming.update(project_id=g.get("project_id"), folder_path=folder_path,
                            task_activity_at=g.get("task_activity_at"))
        else:
            # 비소유 발행은 기존 빈 위치 보강만 허용하고 활동 시각을 주장하지 못한다.
            incoming.update(
                project_id=current["project_id"] or g.get("project_id"),
                folder_path=current["folder_path"] or folder_path,
                task_activity_at=None,
            )
        merged = merge_task_activity_location(dict(existing) if existing else None, incoming)
        target_project = merged.get("project_id")
        refused = False
        if author_uids is not None:
            # 파일을 못 받을 공유·이동은 입구에서 되돌린다 — 판정 신원은 번들의 작성자 주장이 아니라 인증 계정이다
            new_share = not conn.execute("SELECT 1 FROM share WHERE generation_id=?", (gid,)).fetchone()
            asset = item.get("asset") or {}
            refused = (
                (new_share and not target_project and local_only_url(asset.get("file_path"), None))
                or bool(target_project and target_project != (existing["project_id"] if existing else None)
                        and undeliverable_generations(conn, [gid], target_project, uploader_uids=author_uids if is_owner else ()))
            )
        try:
            check_final_moves(conn, final_actor, [(is_final, current["project_id"], merged.get("project_id"))])
        except FinalMoveDenied:
            refused = True
        if refused:
            conn.execute("ROLLBACK TO share_bundle_item")
            conn.execute("RELEASE share_bundle_item")  # 사실·오버레이까지 이 항목 전체를 되돌린다(다른 항목은 계속 받는다)
            return "blocked"
        fields = ("project_id", "folder_path", "workspace_scope", "workspace_id",
                  "workspace_name", "task_activity_at")
        conn.execute(
            "UPDATE generation SET project_id=?, folder_path=?, workspace_scope=?, "
            "workspace_id=?, workspace_name=?, task_activity_at=? WHERE id=?",
            (*[merged.get(field) for field in fields], gid),
        )
        tags._add_tags(conn, gid, item.get("tags") or [])
        tags._set_auto_tags(conn, gid, item.get("auto_tags") or [])
        try:
            item_changes: set[str] = set()
            skipped = _merge_comments(conn, gid, item.get("comments") or [], changes=item_changes,
                                      me_uid=shared_by if author_uids is not None and is_owner else None)
        except (comment_drawings.CommentMergeError, StrokeError):
            conn.execute("ROLLBACK TO share_bundle_item")
            conn.execute("RELEASE share_bundle_item")  # 그림을 붙일 수 없는 항목은 통째로 되돌린다(다른 항목은 계속)
            return "blocked"
        bucket = _skipped_deleted.get()
        if bucket is not None:
            bucket.extend(skipped)
        # 받은 공유 표식 — 제공자를 발신자로 한 share 행 1개(멱등·race-safe: UNIQUE(generation_id)
        # + ON CONFLICT DO NOTHING. 동시 import 두 개가 같은 gid 를 처리해도 IntegrityError 없이 통과).
        if shared_by and shared_by != DEFAULT_WORKER_ID:
            conn.execute(
                "INSERT INTO share(id, generation_id, shared_by, visibility) "
                "VALUES(?,?,?,?) ON CONFLICT(generation_id) DO NOTHING",
                (new_id(), gid, shared_by, "team"),
            )
        if changes is not None:
            # 같은 거래 안에서 공유·오버레이도 따로 확인한다. 항목 롤백은 여기 도달하지 않는다.
            after = conn.execute(
                "SELECT g.display_prompt, g.params, g.sort_ts, g.job_id, "
                "EXISTS(SELECT 1 FROM gen_reference WHERE generation_id=g.id) AS has_refs "
                "FROM generation g JOIN share s ON s.generation_id=g.id WHERE g.id=?", (gid,),
            ).fetchone()
            if after:
                if (result in {"inserted", "updated"} or not existing or not existing["shared"]
                        or any(existing[k] != merged.get(k) for k in fields)
                        or any(existing[k] != after[k] for k in after.keys())):
                    changes.add("team_changed")
                changes.update(item_changes)
    conn.execute("RELEASE share_bundle_item")
    return result


def _import_edit(conn, parent, child, authors, read_all):
    """승인된 자식만 실제 행에서 다시 확인. 다른 수정 부모·순환이면 기존 줄도 건드리지 않는다."""
    try:
        pid = _edit_parent(conn, parent, authors, read_all)
    except EditSourceDenied:
        return
    cid = _find_id_by_job(conn, child)
    if not pid or not cid or pid == cid:
        return
    owner = conn.execute("SELECT creator_uid FROM generation WHERE id=?", (cid,)).fetchone()
    if owner["creator_uid"] not in authors:
        return
    previous = conn.execute(
        "SELECT parent_gen_id FROM history WHERE child_gen_id=? AND is_edit=1", (cid,),
    ).fetchone()
    if previous or pid in _descendants(conn, cid):
        return
    conn.execute(
        "INSERT INTO history(id,parent_gen_id,child_gen_id,relation,is_edit) VALUES(?,?,?,'reference',1) "
        "ON CONFLICT(parent_gen_id,child_gen_id,relation) DO UPDATE SET is_edit=1",
        (new_id(), pid, cid),
    )


def import_bundle_payload(
    bundle: dict[str, Any], worker_id: str = DEFAULT_WORKER_ID,
    final_actor: Optional[FinalMoveActor] = None,
    author_uids: Optional[set[str]] = None,
    command_handler=None,
    edit_read_all: bool = False,
    changes=None,
) -> dict[str, Any]:
    """번들 1개(provider + generations)를 통째로 병합. 항목별 결과를 카운트로 집계.
    provider.name 이 있으면 그 uid 의 creator 이름을 보강해 받은 작업물의 작성자가 표시되게.
    final_actor = 공유 서버가 받은 발행의 요청자(최종본 이동 판정 — import_bundle_item).
    author_uids = 공유 서버 인증 발행자 신원(작성자 판정 — import_bundle_item)."""
    # 작성자 이름 맵 적용 — 각 작업의 creator_uid(user_<id>) 가 'user_xxx' 아닌 사람 이름으로 뜨게.
    # overwrite=False: 이미 이름이 있는 작성자(특히 내 신원·내가 라벨링한 팀원)는 보존 → 받은 이름이
    # 내 로컬 명명을 침범하지 않는다(get_my_uid 가 아직 None 이어도 안전. provider 블록은 이메일 키라
    # 어떤 작업과도 안 이어져 무의미 → 제거하고, user_<id> 키인 creators 맵만 사용).
    for uid, name in (bundle.get("creators") or {}).items():
        if uid and name:
            identity.set_creator_name(uid, name, overwrite=False)
    # 제공자를 발신자로 한 '받은 공유' 표식용 worker 보장. provider.uid(이메일) 를 worker id 로
    # 쓰고(없으면 표식 생략), share.shared_by FK 가 가리킬 수 있게 한다. 내 신원이면 표식 안 함.
    prov = bundle.get("provider") or {}
    shared_by = prov.get("uid") or None
    if shared_by and shared_by != worker_id:
        with get_connection() as conn:
            identity.ensure_worker(conn, shared_by, prov.get("name") or shared_by, "team")
        # creator_uid 가 shared_by 로 폴백된 항목(user_<id> 없는 영상 등)이 받는 쪽에서 '팀원' 대신
        # 공유자 이름으로 뜨도록 creator 이름도 보강한다 — resolve_display_names 는 worker 가 아니라
        # creator/account 테이블을 보므로 ensure_worker 만으론 부족했다(overwrite=False: 내 명명 보존).
        if prov.get("name"):
            identity.set_creator_name(shared_by, prov["name"], overwrite=False)
    else:
        shared_by = None
    counts: dict[str, Any] = {
        "inserted": 0, "updated": 0, "unchanged": 0, "skipped": 0, "blocked": 0,
    }
    blocked_ids: list[str] = []
    accepted = {}
    with collect_skipped_deleted() as skipped_deleted:
        for it in bundle.get("generations") or []:
            if not isinstance(it, dict):
                counts["skipped"] += 1
                continue
            result = (command_handler(it, worker_id, shared_by, final_actor, author_uids)
                      if command_handler else import_bundle_item(it, worker_id, shared_by, final_actor, author_uids, changes=changes))
            counts[result] += 1
            if result in {"inserted", "updated", "unchanged"}:
                anchor = (it.get("generation") or {}).get("id")
                if anchor:
                    accepted[anchor] = it.get("edit_source_gen_id")
            if result == "blocked":
                anchor = (it.get("generation") or {}).get("id")
                if anchor:
                    blocked_ids.append(str(anchor))
    counts["blocked_ids"] = blocked_ids
    if skipped_deleted:
        counts["skipped_deleted"] = skipped_deleted
    # 계보 엣지 — 생성물 import 후에 넣는다. 양끝(parent·child)이 모두 서버에 실재할 때만(FK 보호,
    # 멱등). 공유된 조상끼리만 연결돼 팀원이 공유물 사이 계보를 본다(미공유 조상은 자동 생략).
    # 명령 경로에서는 항목 해시 바깥의 history 로 수정 표식을 바꿀 수 없다.
    # shortcut: 자식을 먼저 공유하면 부모가 와도 일반 참조만 생기고, 자식을 다시 공유해야 표식이 붙는다.
    edits = {c: p for c, p in accepted.items() if isinstance(p, str) and p.strip()}
    blocked = set(blocked_ids)
    for e in bundle.get("history") or []:
        if not isinstance(e, dict):
            continue
        p, c, rel = e.get("parent"), e.get("child"), e.get("relation") or "derived"
        if not isinstance(p, str) or not isinstance(c, str) or not p or not c or p == c:
            continue
        if (e.get("is_edit") == 1 and rel == "reference" and not command_handler
                and c in accepted and not accepted[c]):
            edits.setdefault(c, p)
        # 일반 줄을 먼저 보존하고, 아래에서 승인된 수정만 같은 줄의 표식을 올린다.
        with get_connection() as conn:
            # 양끝을 실제 로컬 행 id 로 해석(id OR job_id) — sync 서버처럼 id≠job_id 인 행이어도
            # 엣지가 누락되지 않게. 둘 다 실재할 때만 넣는다(FK 보호, 멱등).
            pid = _find_id_by_job(conn, p)
            cid = _find_id_by_job(conn, c)
            if pid and cid and pid != cid:
                conn.execute(
                    "INSERT OR IGNORE INTO history(id, parent_gen_id, child_gen_id, relation) "
                    "VALUES(?,?,?,?)",
                    (new_id(), pid, cid, rel),
                )
    if edits and author_uids:
        # 부모가 같은 번들의 뒤에 있어도 양쪽 항목의 승인 결과가 나온 뒤 처리한다.
        with get_connection() as conn:
            conn.execute("BEGIN IMMEDIATE")
            for child, parent in edits.items():
                if child not in blocked and parent not in blocked:
                    _import_edit(conn, parent, child, author_uids, edit_read_all)
            conn.execute("COMMIT")
    return counts
