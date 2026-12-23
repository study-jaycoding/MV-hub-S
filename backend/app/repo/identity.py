"""작업자 / 앱 설정 / 생성자(creator) / 제공자(provider) 신원."""

from __future__ import annotations

import logging
import math
import os
import re
import sqlite3
import sys
from contextlib import contextmanager
from typing import Any, Literal, Optional

from ..config import DEFAULT_WORKER_ID, DEFAULT_WORKER_NAME
from ..db import get_connection, _native_setting_trace, _native_setting_span, _flush_native_setting_trace
from ..emailnorm import norm_email
from ._common import _UID_RE, _email_localpart
from ._visibility import team_generation_visibility_clause
from .console_guard import STATUSES
from .last_admin import last_admin_guard


# ── 작업자 ───────────────────────────────────────────────────────────────
def ensure_worker(
    conn: sqlite3.Connection,
    worker_id: str,
    name: str,
    account_type: str = "personal",
) -> None:
    conn.execute(
        "INSERT INTO worker(id, name, account_type) VALUES(?,?,?) "
        "ON CONFLICT(id) DO NOTHING",
        (worker_id, name, account_type),
    )


def ensure_default_worker() -> None:
    with get_connection() as conn:
        ensure_worker(conn, DEFAULT_WORKER_ID, DEFAULT_WORKER_NAME, "personal")


# ── 생성자(팀 워크스페이스 작성자) ────────────────────────────────────────
# [(DB 경로, uid)] 한 칸 — 경로와 값을 따로 적으면 계정 전환 경합에서 B 경로에 A 의 uid 가 짝지어졌다(F-A-03).
# None=미확정·무효화(매번 재조회). 무효화 계약은 그대로 `_MY_UID_CACHE[0] = None`.
_MY_UID_CACHE: list[Any] = [None]


def get_my_uid() -> Optional[str]:
    """내 생성자 uid(순수 읽기). 우선순위: ① 지정/학습된 my_creator_uid 설정 ② 로컬 생성본
    (id<>job_id)의 결과 URL user_<id>. 확정값(non-None)만 캐시 — 아직 못 정했으면 매번 재조회해
    로컬 생성본이 완료되는 즉시 is_mine 이 반영되게 한다.
    ※ 영속화(setting 쓰기)는 여기서 하지 않는다 — 학습은 생성 완료 시점에 learn_my_creator_uid()
      가 명시적으로 수행(읽기 경로에 쓰기 부작용을 두지 않기 위함)."""
    # ★경로 키잉: 계정 전환·DB 이관으로 활성 DB 가 바뀌면 캐시를 자동 무효화한다 — 예전엔 전환마다
    # _MY_UID_CACHE[0]=None 수동 리셋에만 의존해, 새 전환 경로가 리셋을 빠뜨리면 옛 계정 uid 로
    # is_mine 을 오판할 위험이 있었다(기존 수동 리셋들은 방어적 중복으로 그대로 둠).
    from ..db import get_db_path

    db_path = get_db_path()
    path = str(db_path)
    cached = _MY_UID_CACHE[0]  # 한 번만 읽는다 — 다른 스레드가 사이에 바꿔도 경로·값이 함께 온다
    if isinstance(cached, tuple) and cached[0] == path:
        return cached[1]
    # 미스의 두 조회도 처음 잡은 경로로 — 중간에 활성 계정이 바뀌어도 다른 DB 의 값을 이 경로에 붙이지 않는다.
    with get_connection(db_path) as conn:
        row = conn.execute("SELECT value FROM app_setting WHERE key='my_creator_uid'").fetchone()
        uid = row["value"] if row else None
        if not uid:
            row = conn.execute(
                "SELECT creator_uid FROM generation "
                "WHERE id<>job_id AND job_id IS NOT NULL AND creator_uid IS NOT NULL "
                "ORDER BY sort_ts DESC, created_at DESC, id DESC LIMIT 1"
            ).fetchone()
            uid = row["creator_uid"] if row else None
    if uid is not None:  # None 이면 캐시 안 함(매번 재시도)
        _MY_UID_CACHE[0] = (path, uid)
    return uid


def adopt_kt_results(conn, uid):
    """내 번호를 알기 전에 만든 KT 결과와 그 파일의 주인을 채운다 — 비어 있으면 프로젝트 전송과 폴더 공유에서 빠진다.
    AUTH off 전용. Caller owns the transaction."""
    ids = [row[0] for row in conn.execute(
        "SELECT g.id FROM generation g WHERE g.generator='kt' AND g.creator_uid IS NULL "
        "AND NOT EXISTS (SELECT 1 FROM share s WHERE s.generation_id=g.id)")]
    for gid in ids:
        conn.execute("UPDATE generation SET creator_uid=? WHERE id=?", (uid, gid))
        files = "SELECT asset_content_id FROM asset WHERE generation_id=? AND asset_content_id IS NOT NULL"
        for table in ("asset_sync_outbox", "asset_location"):  # 같은 내용이 이미 내 이름으로 있으면 그것을 쓴다
            conn.execute(f"UPDATE OR IGNORE {table} SET owner_uid=? WHERE owner_uid=? AND asset_content_id IN ({files})",
                         (uid, DEFAULT_WORKER_ID, gid))


def learn_my_creator_uid(uid: Optional[str]) -> None:
    """내 user_<id> 를 영속화(이미 정해져 있으면 무시).
    읽기 경로(get_my_uid)가 아니라 push 적재(ingest._ingest_core)에서 학습된 uid 로 명시 호출한다
    (옛 서버측 생성 jobs._process 경로는 push 모델 전환으로 제거됨)."""
    uid = (uid or "").strip()
    if not uid or get_setting("my_creator_uid"):
        return
    set_setting("my_creator_uid", uid)
    _MY_UID_CACHE[0] = None  # 다음 get_my_uid 가 새 값 반영
    with get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        adopt_kt_results(conn, uid)


def backfill_creator_uids() -> int:
    """creator_uid 없는 gen 을 asset URL(source_url/file_path)의 user_<id> 로 채움. 멱등."""
    with get_connection() as conn:
        rows = conn.execute(
            "SELECT g.id, COALESCE(a.source_url, a.file_path) url "
            "FROM generation g JOIN asset a ON a.generation_id=g.id "
            "WHERE g.creator_uid IS NULL"
        ).fetchall()
        n = 0
        for r in rows:
            m = _UID_RE.search(r["url"] or "")
            if m:
                conn.execute(
                    "UPDATE generation SET creator_uid=? WHERE id=?", (m.group(1), r["id"])
                )
                n += 1
    _MY_UID_CACHE[0] = None  # 재계산 트리거(다음 get_my_uid 에서 재조회)
    return n


def list_creators(
    account_uid: Optional[str] = None,
    tab: str = "my",
    project_id: Optional[str] = None,
    team_member_projects: Optional[list[str]] = None,
    workspace_ids: Optional[list[str]] = None,
    workspace_scope: Optional[str] = None,
    folder_path: Optional[str] = None,
    facet_scope: Optional[str] = None,
) -> list[dict[str, Any]]:
    """생성자 목록 [{uid, name, count, is_mine}] — 사이드바 필터 + 이름붙이기.

    facet_scope='library' + tab='my'는 본인/공간/프로젝트/폴더의 실제 콘텐츠만 집계한다.
    아래 멤버 합집합 설명은 opt-in 없는 구 클라이언트의 호환 동작이다.

    그리드 목록과 같은 범위를 세도록 탭·계정으로 한정한다(예전엔 전체를 세서 '내 작업' 탭에도
    남의 카운트가 떴다):
      · project_id → 그 프로젝트에 **참여한 인원(멤버) 전부**. 클릭 시 팀공유 탭에서 그 사람으로 필터.
        count 는 그 프로젝트에서 그 멤버의 생성물(tab='team'이면 공유된 것)만 센다.
      · tab='my' + account_uid → 로그인 계정 본인 것만(보통 1명 → 사이드바가 자동 숨김).
      · tab='team' → 현재 사용자가 볼 수 있는 공유 결과물의 작성자들.
      · account_uid 없음(비로그인/단독) → 전체(기존 동작 유지)."""
    my = account_uid or get_my_uid()
    if tab == "my" and facet_scope == "library":
        # 새 사이드바는 멤버 명단이 아닌 실제 내 라이브러리의 기본 범위를 집계한다.
        # 구 클라이언트의 프로젝트 멤버/배열 계약은 아래 기존 분기로 유지한다.
        if not my or my == "\x00":
            return []
        where = ["g.creator_uid = ?", "g.deleted_at IS NULL"]
        args: list[Any] = [my]
        if project_id == "none":
            where.append("g.project_id IS NULL")
        elif project_id:
            where.append("g.project_id = ?")
            args.append(project_id)
        else:
            where.append(
                "(g.project_id IS NULL OR g.project_id NOT IN "
                "(SELECT id FROM project WHERE archived = 1))"
            )
        picked = list(dict.fromkeys(
            w.strip() for w in (workspace_ids or []) if isinstance(w, str) and w.strip()
        ))
        if picked:
            where.append(f"(g.workspace_scope = 'team' AND g.workspace_id IN ({','.join('?' for _ in picked)}))")
            args.extend(picked)
        if workspace_scope is not None:
            where.append("g.workspace_scope = ?")
            args.append(workspace_scope)
        if folder_path:
            # 카드 목록과 동일: 자신+하위 폴더만, LIKE 메타문자는 폴더 이름으로 취급한다.
            escaped = folder_path.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
            where.append("(g.folder_path = ? OR g.folder_path LIKE ? ESCAPE '\\')")
            args += [folder_path, escaped + "/%"]
        with get_connection() as conn:
            count = conn.execute(
                f"SELECT COUNT(*) FROM generation g WHERE {' AND '.join(where)}", args
            ).fetchone()[0]
            name = resolve_display_names(conn, [my]).get(my)
            # 확인된 본인은 0건이어도 유지한다. 타인/배정 멤버를 합치지 않는다.
            return [{"uid": my, "name": name, "count": count, "is_mine": True}]
    if tab == "team":
        # 카드 목록과 같은 공유/권한/워크스페이스/프로젝트 범위로 서버에서 전체를 센다.
        # 목록 페이지를 수집하지 않으므로 카드 로드 수나 프록시 스캔 상한에 좌우되지 않는다.
        where = [
            "g.creator_uid IS NOT NULL",
            "g.deleted_at IS NULL",
            "EXISTS (SELECT 1 FROM share s WHERE s.generation_id = g.id)",
        ]
        args: list[Any] = []
        visibility, visibility_args = team_generation_visibility_clause(
            team_member_projects, account_uid
        )
        if visibility:
            where.append(visibility)
            args += visibility_args
        if project_id == "none":
            where.append("g.project_id IS NULL")
        elif project_id:
            where.append("g.project_id = ?")
            args.append(project_id)
        else:
            where.append(
                "(g.project_id IS NULL OR g.project_id NOT IN "
                "(SELECT id FROM project WHERE archived = 1))"
            )
        picked = list(dict.fromkeys(
            w.strip() for w in (workspace_ids or []) if isinstance(w, str) and w.strip()
        ))
        if picked:
            where.append(f"(g.workspace_scope = 'team' AND g.workspace_id IN ({','.join('?' for _ in picked)}))")
            args.extend(picked)
        if workspace_scope is not None:
            where.append("g.workspace_scope = ?")
            args.append(workspace_scope)
        with get_connection() as conn:
            rows = conn.execute(
                "SELECT g.creator_uid uid, COUNT(*) cnt FROM generation g "
                f"WHERE {' AND '.join(where)} GROUP BY g.creator_uid ORDER BY cnt DESC",
                args,
            ).fetchall()
            names = resolve_display_names(conn, [r["uid"] for r in rows])
            return [
                {"uid": r["uid"], "name": names.get(r["uid"]), "count": r["cnt"], "is_mine": r["uid"] == my}
                for r in rows
            ]
    if project_id:
        # 프로젝트 생성자 = 배정 멤버 ∪ 그 프로젝트에 실제로 생성물을 만든 작성자.
        # (예전엔 project_member 만 봐서, 멤버 미배정 프로젝트는 생성자 섹션이 통째로 사라졌다.)
        # 이름은 creator→account→로컬파트 폴백(uid 노출 금지).
        share_cond = (
            " AND EXISTS (SELECT 1 FROM share s WHERE s.generation_id = g.id)"
            if tab == "team"
            else ""
        )
        gen_share = (
            " AND EXISTS (SELECT 1 FROM share s WHERE s.generation_id = g2.id)"
            if tab == "team"
            else ""
        )
        with get_connection() as conn:
            # 생성자(배정 멤버 ∪ 실제 작성자) 한 명마다 COUNT 서브쿼리를 돌리던 N+1 을 LEFT JOIN +
            # GROUP BY 1쿼리로(팀 규모만큼 generation 풀스캔하던 비용 제거). LEFT JOIN 이라 기여 0인
            # 배정 멤버도 cnt=0 으로 남고(아래 team 필터가 걸러냄), 매칭 생성물 수가 cnt 가 된다.
            rows = conn.execute(
                "SELECT u.uid uid, COUNT(g.id) cnt "
                "FROM ("
                "  SELECT creator_uid uid FROM project_member "
                "  WHERE project_id=? AND creator_uid IS NOT NULL "
                "  UNION "
                "  SELECT DISTINCT g2.creator_uid uid FROM generation g2 "
                f"  WHERE g2.project_id=? AND g2.creator_uid IS NOT NULL AND g2.deleted_at IS NULL{gen_share}"
                ") u "
                "LEFT JOIN generation g "
                f"  ON g.creator_uid = u.uid AND g.project_id=? AND g.deleted_at IS NULL{share_cond} "
                "GROUP BY u.uid ORDER BY cnt DESC",
                (project_id, project_id, project_id),
            ).fetchall()
            names = resolve_display_names(conn, [r["uid"] for r in rows])
            result = [
                {
                    "uid": r["uid"],
                    "name": names.get(r["uid"]),
                    "count": r["cnt"],
                    "is_mine": r["uid"] == my,
                }
                for r in rows
            ]
            # ★공유(team) 탭에서 프로젝트를 보면 '그 프로젝트에 실제로 공유한 사람'만 보여야 한다.
            # project_member UNION 때문에, 그 프로젝트엔 공유한 적 없고 배정만 됐거나 다른 곳(미분류)에만
            # 작업이 있는 멤버가 count 0 으로 섞여 보이던 버그 → team 탭은 기여자(cnt>0)만 남긴다.
            # ('내 작업' 탭은 배정 멤버 표시가 의미 있어 그대로 둔다.)
            if tab == "team":
                result = [r for r in result if r["count"] > 0]
            # 라이브러리와 일관: '내 작업' 경로에선 멤버·생성물이 없어도 '나'는 항상 보인다.
            if account_uid and tab != "team" and not any(r["uid"] == account_uid for r in result):
                sname = resolve_display_names(conn, [account_uid]).get(account_uid)
                result.insert(
                    0, {"uid": account_uid, "name": sname, "count": 0, "is_mine": account_uid == my}
                )
            return result
    where = ["g.creator_uid IS NOT NULL", "g.deleted_at IS NULL"]
    args: list[Any] = []
    if account_uid:
        where.append("g.creator_uid = ?")
        args.append(account_uid)
    with get_connection() as conn:
        rows = conn.execute(
            "SELECT g.creator_uid uid, COUNT(*) cnt "
            "FROM generation g "
            f"WHERE {' AND '.join(where)} "
            "GROUP BY g.creator_uid ORDER BY cnt DESC",
            args,
        ).fetchall()
        # 표시이름은 creator.name 만이 아니라 account.name·이메일까지 폴백(해석기 통일) →
        # 이름 미러 전인 계정도 사이드바에서 '팀원' 대신 제 이름으로 뜬다.
        names = resolve_display_names(conn, [r["uid"] for r in rows])
        result = [
            {"uid": r["uid"], "name": names.get(r["uid"]), "count": r["cnt"], "is_mine": r["uid"] == my}
            for r in rows
        ]
        # My Work 탭: 본인 생성물이 0개여도 '나'는 항상 보인다 — 다른 컴퓨터·새 계정에서도
        # CREATOR 섹션이 사라지지 않게(프로젝트 경로가 멤버 전원을 늘 보여주는 것과 일관).
        if account_uid and tab != "team" and not any(r["uid"] == account_uid for r in result):
            sname = resolve_display_names(conn, [account_uid]).get(account_uid)
            result.insert(
                0, {"uid": account_uid, "name": sname, "count": 0, "is_mine": account_uid == my}
            )
        return result


_PRESENCE_ID = re.compile(r"(?i)(?:user_[0-9a-z]+|acct:\S+|account:[0-9a-f]+)")
_CONTROL = re.compile(r"[\x00-\x1f\x7f]")


def presence_safe_name(value: Optional[str]) -> Optional[str]:
    """관리자 '지금 접속 중' 화면용 이름 — 응답을 만들기 전에 가린다(이름 칸에 적힌 이메일·uid 까지, 설계 C 2판).
    이메일 꼴 낱말은 앞부분만, uid·임시 행위자 키는 '(식별자)', 제어 문자 제거, 40자."""
    text = _CONTROL.sub("", str(value or "")).strip()
    text = " ".join(_email_localpart(word) or "" if "@" in word else word for word in text.split())
    return _PRESENCE_ID.sub("(식별자)", text)[:40].strip() or None


def presence_names(conn: sqlite3.Connection, emails) -> dict[str, str]:
    """정규화된 이메일 → 가린 표시 이름(생성자 이름 → 계정 이름 → 이메일 앞부분, 없으면 '팀원'). 계정마다 따로 —
    이름이 같아도 합치지 않는다(합치는 것은 부르는 쪽도 하지 않는다)."""
    wanted = sorted({e for e in emails if e})
    if not wanted:
        return {}
    ph = ",".join("?" * len(wanted))
    accounts = {r["email"]: r for r in conn.execute(
        f"SELECT email, creator_uid, name FROM account WHERE email IN ({ph})", wanted).fetchall()}
    creators = resolve_display_names(conn, {r["creator_uid"] for r in accounts.values() if r["creator_uid"]})
    out = {}
    for email in wanted:
        row = accounts.get(email)
        name = ((creators.get(row["creator_uid"]) if row is not None and row["creator_uid"] else None)
                or (row["name"] if row is not None else None) or _email_localpart(email))
        out[email] = presence_safe_name(name) or "팀원"
    return out


def resolve_display_names(
    conn: sqlite3.Connection, uids
) -> dict[str, Optional[str]]:
    """creator_uid → 표시이름. 폴백: creator.name → account.name → 이메일 로컬파트.

    이 프로젝트의 **유일한** 작성자/멤버 이름 해석기 — 카드·사이드바·멤버·코멘트가 전부 이걸
    쓴다(같은 규칙). 읽기 시점에 매번 해석하므로 표시이름을 바꾸면(set_account_name 이
    creator.name·account.name 둘 다 갱신) 다른 사람 화면에도 즉시 전파된다.
    UI 에는 절대 uid/이메일을 노출하지 않는다 — 이름이 없으면 None 을 돌려주고 호출측이 '팀원'으로 표기."""
    ids = {u for u in uids if u}
    if not ids:
        return {}
    ph = ",".join("?" * len(ids))
    crow = {
        r["uid"]: r["name"]
        for r in conn.execute(
            f"SELECT uid, name FROM creator WHERE uid IN ({ph})", list(ids)
        ).fetchall()
    }
    arow = {
        r["creator_uid"]: (r["name"], r["email"])
        for r in conn.execute(
            f"SELECT creator_uid, name, email FROM account WHERE creator_uid IN ({ph})",
            list(ids),
        ).fetchall()
    }
    out: dict[str, Optional[str]] = {}
    for u in ids:
        an, ae = arow.get(u, (None, None))
        out[u] = (
            (crow.get(u) or "").strip()
            or (an or "").strip()
            or _email_localpart(ae)
            or None
        )
    return out


# ── 멤버 전역 역할(복수) — v02 RBAC PART 1 ───────────────────────────────
# 전역 4역할 admin/product_manager/production_director/member 를 CSV 로 복수 보유 가능.
# ⚠️ enforcement off 면 '식별·표시'까지만 — 실제 차단은 CONTENT_HUB_AUTH=1 일 때.


def _effective_globals(stored: Optional[str], is_mine: bool) -> list[str]:
    """전역 역할 리스트 — 저장값(CSV) 우선, 비어 있으면 나(제공자)=admin, 그 외 member."""
    from .. import rbac

    roles = rbac.parse_roles(stored)
    if roles:
        return roles
    return [rbac.ADMIN] if is_mine else [rbac.MEMBER]


def account_creator_uid(email: str, owner_email: Optional[str], my_uid: Optional[str]) -> str:
    """한 계정(로그인 사용자)의 생성자 uid 를 결정 — 소유자(provider)면 힉스필드 my_creator_uid,
    그 외는 이메일 앵커 합성 uid('acct:<email>'). 멱등·안정(이메일 불변)."""
    email = norm_email(email)
    if owner_email and email == norm_email(owner_email) and my_uid:
        return my_uid
    return "acct:" + email


def _single_shared_creator_uid(conn, account_uid: str) -> Optional[str]:
    """acct:<email> 공유 표식이 가리키는 실제 generation.creator_uid 가 하나뿐이면 반환.
    과거 발행 경로는 share.shared_by=acct:<email> 인데 generation.creator_uid=user_... 로 저장해,
    계정이 실제 uid 로 전환되지 못하면 작성자 본인도 팀 공유탭에서 자기 공유물을 못 봤다."""
    if not account_uid:
        return None
    try:
        rows = conn.execute(
            "SELECT DISTINCT g.creator_uid uid "
            "FROM share s JOIN generation g ON g.id = s.generation_id "
            "WHERE s.shared_by = ? AND g.creator_uid IS NOT NULL AND g.creator_uid <> '' "
            "AND g.creator_uid NOT LIKE 'acct:%'",
            (account_uid,),
        ).fetchall()
    except sqlite3.OperationalError:
        return None
    uids = {r["uid"] for r in rows if r["uid"]}
    return next(iter(uids), None) if len(uids) == 1 else None


def _hf_creator_link_rejection(conn, email: str, uid: str) -> Literal["conflict", "reserved"] | None:
    """연결 쓰기와 같은 BEGIN IMMEDIATE 안에서 검사해야 동시 선점도 막는다."""
    if uid.startswith("acct:"):
        return "reserved"
    if conn.execute(
        "SELECT 1 FROM account WHERE creator_uid=? AND email<>? LIMIT 1", (uid, email)
    ).fetchone():
        return "conflict"
    return None


def link_accounts_to_creators() -> int:
    """각 account 에 creator_uid 를 보장하고 creator 행 이름·역할을 account 기준으로 맞춘다(멱등).
    이래야 신규 로그인 계정이 멤버 목록·프로젝트 배정 후보에 뜨고(생성물 0이어도),
    카드 작성자 표기도 계정 이름을 따른다. 시작 시 + 계정 생성·승인 직후 호출."""
    # get_setting은 별도 connection을 연다. BEGIN IMMEDIATE 뒤에 부르면 중첩 context가
    # 바깥 transaction을 조기 commit할 수 있으므로 잠금 전에 읽는다.
    owner_email = get_setting("provider_email")
    my_uid = get_setting("my_creator_uid")
    n = 0
    with get_connection() as conn:
        # account uid 전환·creator 미러·과거 acct: remap을 한 transaction으로 묶는다.
        # 이전에는 context manager의 autocommit에만 의존해 중간 예외 때 부분 연결이 남을 수 있었다.
        conn.execute("BEGIN IMMEDIATE")
        try:
            duplicate_rows = conn.execute(
                "SELECT COALESCE(SUM(n), 0) FROM ("
                "SELECT COUNT(*) n FROM account WHERE creator_uid IS NOT NULL AND creator_uid<>'' "
                "GROUP BY creator_uid HAVING COUNT(*)>1)"
            ).fetchone()[0]
            if duplicate_rows:
                logging.getLogger(__name__).warning(
                    "Duplicate account creator_uid links: rows=%d", duplicate_rows
                )
            rows = conn.execute(
                "SELECT email, name, global_role, creator_uid FROM account"
            ).fetchall()
            for r in rows:
                uid = r["creator_uid"] or account_creator_uid(r["email"], owner_email, my_uid)
                if not r["creator_uid"] and _hf_creator_link_rejection(conn, r["email"], uid):
                    uid = account_creator_uid(r["email"], None, None)
                updated_account = False
                if uid and str(uid).startswith("acct:"):
                    inferred = _single_shared_creator_uid(conn, uid)
                    if inferred and inferred != uid and not _hf_creator_link_rejection(conn, r["email"], inferred):
                        ensure_worker(conn, inferred, (r["name"] or "").strip() or inferred, "team")
                        conn.execute(
                            "UPDATE account SET creator_uid=? WHERE email=?", (inferred, r["email"])
                        )
                        remap_creator_uid(conn, uid, inferred)
                        _remap_legacy_account_email(conn, r["email"], inferred)
                        uid = inferred
                        updated_account = True
                        n += 1
                if not r["creator_uid"] and not updated_account:
                    conn.execute(
                        "UPDATE account SET creator_uid=? WHERE email=?", (uid, r["email"])
                    )
                    n += 1
                display_name = (r["name"] or "").strip() or r["email"] or uid
                ensure_worker(conn, uid, display_name, "team")
                # creator 행 보장 + 전역역할 미러. 계정에 연결된 creator 의 표시이름은 **계정 이름이
                # 우선**(authoritative) — 계정은 허브 신원이고 사용자가 정한 이름이라, 과거 잘못 박힌
                # 라벨(relink 사고로 남의 이름이 stick)을 시작 시 자동 교정한다. 계정명이 비면 기존 보존.
                # (계정에 연결 안 된 동기화 카드 creator 는 이 루프 밖이라 자기 이름 그대로 유지.)
                conn.execute(
                    "INSERT INTO creator(uid, name, global_role) VALUES(?,?,?) "
                    "ON CONFLICT(uid) DO UPDATE SET "
                    "name=COALESCE(excluded.name, creator.name), "
                    "global_role=COALESCE(excluded.global_role, creator.global_role)",
                    (uid, (r["name"] or "").strip() or None, r["global_role"] or None),
                )
            conn.execute("COMMIT")
        except Exception:
            conn.execute("ROLLBACK")
            raise
    return n


def uid_owner_email(uid: str) -> Optional[str]:
    """이 실제 uid(user_*)에 이미 연결된 계정 이메일(없으면 None) — 신원 바인딩 가드용.
    발행 번들의 creator_uid 로 계정을 연결하기 전에, 그 uid 가 남의 계정에 묶여 있지 않은지 확인한다."""
    uid = (uid or "").strip()
    if not uid:
        return None
    with get_connection() as conn:
        r = conn.execute(
            "SELECT email FROM account WHERE creator_uid=? LIMIT 1", (uid,)
        ).fetchone()
    return r["email"] if r else None


def set_account_hf_creator(email: str, uid: str) -> bool | Literal["conflict", "reserved"]:
    """push 시 계정을 '실제 힉스필드 생성자 uid'에 연결(합성 acct: uid 를 대체).
    이래야 그 계정 '내 작업'이 자기 힉스필드 생성물(creator_uid=uid)로 채워진다.
    이미 같은 실제 uid 면 그대로. creator 행 표시이름은 계정 이름 우선(authoritative).
    타 계정 소유는 conflict, 합성 acct: 별칭은 reserved를 반환하며 아무것도 쓰지 않는다."""
    email = norm_email(email)
    uid = (uid or "").strip()
    if not email or not uid:
        return False
    with get_connection() as conn:
        # 계정 uid 전환(account/creator)과 과거 데이터 리맵을 한 트랜잭션으로 — 중간 실패 시
        # account 만 user_ 로 바뀌고 데이터는 acct: 로 남는 부분 전환을 막는다(주석의 '같은
        # 트랜잭션' 계약을 실제 BEGIN 으로 보장). IMMEDIATE=즉시 쓰기락(동시 전환 경쟁 차단).
        conn.execute("BEGIN IMMEDIATE")
        try:
            row = conn.execute(
                "SELECT name, creator_uid FROM account WHERE email=?", (email,)
            ).fetchone()
            if not row:
                conn.execute("ROLLBACK")
                return False
            old_uid = row["creator_uid"]
            rejection = _hf_creator_link_rejection(conn, email, uid)
            if rejection == "reserved" or (old_uid != uid and rejection):
                conn.execute("ROLLBACK")
                return rejection
            ensure_worker(conn, uid, (row["name"] or "").strip() or email or uid, "team")
            if old_uid != uid:
                conn.execute(
                    "UPDATE account SET creator_uid=? WHERE email=?", (uid, email)
                )
            conn.execute(
                "INSERT INTO creator(uid, name) VALUES(?,?) "
                "ON CONFLICT(uid) DO UPDATE SET name=COALESCE(excluded.name, creator.name)",
                (uid, (row["name"] or "").strip() or None),
            )
            # ★재발 차단: 그 계정이 acct: 시절 박아둔 과거 데이터를 전 테이블(_REMAP_PLAN) user_ 로
            #   정합한다(account 만 user_ 였던 부분 전환도 복구). acct: 가 아니면 remap 은 멱등 0.
            if old_uid and str(old_uid).startswith("acct:"):
                remap_creator_uid(conn, old_uid, uid)
            if old_uid != "acct:" + email:
                remap_creator_uid(conn, "acct:" + email, uid)
            _remap_legacy_account_email(conn, email, uid)
            conn.execute("COMMIT")
        except Exception:
            conn.execute("ROLLBACK")
            raise
    _MY_UID_CACHE[0] = None
    return True


# 계정이 자기 creator_uid 로 기록하는 모든 (테이블, 컬럼, 충돌전략) — acct:<email> 잔재 지점.
# set_account_hf_creator(acct:→user_ 대체)가 account/creator 만 바꾸므로, push 전 활동이 여기 acct: 로
# 남는다. remap_creator_uid 가 전환 시·부팅 시 이 표 전체를 user_ 로 정합한다.
# 전략: plain=단순 UPDATE(PK/UNIQUE 에 uid 없음) / member=역할 합집합 병합(PK project_id,creator_uid)
#       autotag=UNIQUE(owner,name) 충돌 시 태그연결 이관 / assetmeta=PK(project,path,owner) 충돌 시 old 우선
#       ignore_del=읽음·seen(PK 에 uid) 충돌 시 무시 후 잔여 삭제(상태라 손실 무방).
# (read/seen 의 worker_id 는 컬럼명만 worker_id 이고 값은 actor=creator_uid 라 리맵 대상이 맞다.
#  반면 generation.worker_id 는 워크스테이션('me') 축이라 제외. — 신원완전성 검토 반영.)
# share.shared_by·project.created_by·credit_txn.owner_uid·project_task.assignee_uid 4개는
# 검토에서 새로 발견된 누락분(credit_txn·project_task 는 manage 동적 테이블이라 미존재 시 자동 skip).
_REMAP_PLAN: tuple[tuple[str, str, str], ...] = (
    ("generation", "creator_uid", "plain"),
    ("generation", "final_by", "plain"),
    ("project_member", "creator_uid", "member"),
    # 수동 제외 tombstone(PK project_id,creator_uid) — 양 신원에 있으면 한쪽만 남기면 된다(상태).
    # remap 후 멤버 행과 공존하게 되면 remap_creator_uid 말미의 정합이 tombstone 을 이기게 한다.
    ("project_member_removed", "creator_uid", "ignore_del"),
    ("auto_tag", "owner_uid", "autotag"),
    ("asset_meta", "owner_uid", "assetmeta"),
    ("asset_graph_note", "owner_uid", "graphnotes"),
    ("asset_location", "owner_uid", "assetsync"),
    ("asset_sync_outbox", "owner_uid", "assetsync"),
    ("asset_destination_outbox", "owner_uid", "assetsync"),
    ("generation_asset_destination", "owner_uid", "plain"),
    ("asset_owner_folder", "owner_uid", "assetsync"),
    ("asset_upload_token", "owner_uid", "assetsync"),
    ("asset_comment", "author", "plain"),
    ("generation_comment", "author", "plain"),
    ("gen_request", "creator_uid", "plain"),
    ("workspace_member", "creator_uid", "plain"),
    ("asset_comment_read", "worker_id", "ignore_del"),
    ("generation_comment_read", "worker_id", "ignore_del"),
    ("generation_comment_seen", "worker_id", "ignore_del"),
    ("share", "shared_by", "plain"),
    ("project", "created_by", "plain"),
    ("credit_txn", "owner_uid", "plain"),
    ("project_task", "assignee_uid", "plain"),
    # 텔레메트리 삭제 스냅샷 신원(동적 사이드카 — _col_exists 가드로 없으면 스킵). drain 이 이 컬럼을
    # snapshot JSON보다 우선하므로(공용 telemetry drain), 컬럼만 remap하면 삭제 반영이 정합된다.
    ("telemetry_outbox", "tomb_creator_uid", "plain"),
    # [DEPRECATED] 옛 예정 생성자(self-assign) — 담당 모델로 대체됐지만, 잔존 데이터 신원 정합 위해 유지.
    ("task_planned_creator", "creator_uid", "ignore_del"),
    ("task_planned_creator", "added_by", "plain"),  # 배정 기록 actor — audit 컬럼(PK 아님)이라 plain
    # 작업 담당(배정) 신원 — acct:→user_ 전환 시 함께 정합(안 하면 내 배분 작업이 끊김).
    ("task_assignment", "assignee_uid", "ignore_del"),
    ("task_assignment", "added_by", "plain"),  # 배정한 PM actor(routers add_assignment 가 actor_id 저장 → acct: 가능) — plain
    # 공책은 충돌 본문을 사본으로 보존하고 history를 교체한다. 미전환 미러만 옛 병합 정책 유지.
    ("scene_backup", "owner_uid", "notebook"),
    ("scene_notebook", "owner_uid", "notebook_aux"),
    ("scene_start_attempt", "owner_uid", "notebook_aux"),
    ("scene_start_item", "owner_uid", "notebook_aux"),
    ("scene_archive", "owner_uid", "notebook_aux"),
    ("scene_tab_order", "owner_uid", "notebook_aux"),
    ("scene_request_receipt", "owner_uid", "notebook_aux"),
    ("ai_generation_batch", "owner_uid", "plain"),
    ("mcp_client", "owner_uid", "plain"),
    ("mcp_generation_plan", "owner_uid", "plain"),
    ("mcp_canvas_task", "owner_uid", "plain"),
    # 마지막으로 본 생성물 표시(PK 에 owner_uid) — 캔버스 개인 상태라 scene_backup 과 같은 취급.
    ("generation_view", "owner_uid", "ignore_del"),
    # 캔버스 카드 소속 owner(PK 선두) — 충돌 시 '제거 표시(removed_at)' 를 보존하며 병합.
    # ignore_del 로 acct: 행을 그냥 버리면 acct: 쪽에만 있던 tombstone 이 사라져, add-only 병합
    # 규칙상 지웠던 생성물이 카드에 되살아난다(적대 리뷰 P1 — 제거 의도가 항상 이긴다).
    ("scene_card_generation", "owner_uid", "scenecard"),
    # 공유 원장의 예정 최종 지정자 — 대기 중 intent 를 3b 가 final_by 로 적용하므로
    # 전환 시 함께 정합해야 골드 지정자 신원이 안 끊긴다(키 아님 → plain).
    ("share_state_intent", "expected_final_by", "plain"),
    # 업데이트 공지 작성자·읽음도 로그인 직후 acct: 신원으로 먼저 기록될 수 있다.
    # 작성자는 감사 표시용 단일 값, 읽음은 복합 PK 상태이므로 각각 기존 전략을 재사용한다.
    ("release_update_notice", "announced_by", "plain"),
    ("release_update_notice_seen", "actor_uid", "ignore_del"),
    # 폴더 대표를 마지막으로 정한 계정 — 키가 아닌 기록용 단일 값이라 plain.
    ("folder_cover", "set_by", "plain"),
)

# 신원-의심 컬럼 중 remap 대상이 '아닌' 것 — registry 테스트(test_identity_registry)가 PLAN∪EXEMPT 로
# 전수 커버를 강제한다. 스키마에 새 신원 컬럼을 추가하면 둘 중 하나에 등록해야 테스트가 통과(remap 누락 방지).
# ※ 별도 DB(휴지통 trash.trashed·매니징 manage_hub.db team_generation_fact)는 content DB 스코프 밖이라
#   이 registry 대상이 아니다(각자 alias 인식·restore rewrite / 별도 관리로 정합).
_REMAP_EXEMPT: dict[tuple[str, str], str] = {
    ("workspace_hf_member", "account_email"): "힉스필드 명단의 정규 이메일 키 — creator uid가 아님",
    ("workspace_hf_member", "synced_by"): "맞춤 당시 감사 신원 — 이메일은 지문으로 보존",
    ("hf_balance_obs", "reporter_uid"): "불변 관측 당시 신원 스냅샷 — 접근 권한에 사용하지 않음",
    ("generation", "worker_id"): "PC/워크스테이션 축(사용자 actor 아님) — remap 제외",
    ("account", "creator_uid"): "remap authority/소스 — 이 값 기준으로 acct:<email>→user_ 매핑을 만든다",
    ("generation_event", "actor_uid"): "append-only 장애 이력 actor — 이메일 기반 임시 신원은 저장 전에 비가역 지문화",
    ("audit_event", "actor_uid"): "append-only 감사 actor — 당시 기록을 수정하지 않고 이메일 기반 신원은 비가역 지문화",
    ("project_planning", "updated_by"): "저장 당시 감사 actor 스냅샷 — 이메일 기반 임시 신원은 비가역 지문화",
    ("workspace_credit_plan", "updated_by"): "저장 당시 감사 actor 스냅샷 — 이메일 기반 임시 신원은 비가역 지문화",
    ("workspace_console", "created_by"): "서브 연결 당시 actor 스냅샷('seed' 포함) — 표시·감사용이며 권한 판정에 쓰지 않는다",
    ("credit_txn_alias_merged", "l_owner_uid"): (
        "local 별칭 병합 때 지운 거래의 되돌리기 보관 스냅샷 — 병합은 실제 uid(acct: 제외)만 대상이라 "
        "acct:→user_ 전환과 무관하고, 되돌리기는 당시 값 그대로 다시 넣는다"
    ),
    ("super_admin_session", "subject_uid"): (
        "10분 권한 발급 당시의 서명 토큰 sub 스냅샷 — 신원 remap 시 토큰과 DB를 서로 다르게 "
        "고치지 않고 즉시 fail-closed 무효화"
    ),
}


def _col_exists(conn, table: str, col: str) -> bool:
    """동적 테이블(credit_txn·project_task)·구버전 DB 안전 가드 — 컬럼 있을 때만 리맵."""
    try:
        return col in {r[1] for r in conn.execute(f"PRAGMA table_info({table})")}
    except sqlite3.OperationalError:
        return False


def _remap_member(conn, old: str, new: str) -> int:
    """project_member: PK(project_id,creator_uid). 새 uid 행이 있으면 역할 합집합 병합 후 옛 행 삭제."""
    from .. import rbac

    c = 0
    for r in conn.execute(
        "SELECT project_id pid, project_role role FROM project_member WHERE creator_uid=?", (old,)
    ).fetchall():
        pid = r["pid"]
        ex = conn.execute(
            "SELECT project_role FROM project_member WHERE project_id=? AND creator_uid=?", (pid, new)
        ).fetchone()
        if ex is not None:
            roles = set(rbac.parse_project_roles(ex["project_role"])) | set(
                rbac.parse_project_roles(r["role"])
            )
            conn.execute(
                "UPDATE project_member SET project_role=? WHERE project_id=? AND creator_uid=?",
                (rbac.project_roles_to_str(sorted(roles)) or None, pid, new),
            )
            conn.execute(
                "DELETE FROM project_member WHERE project_id=? AND creator_uid=?", (pid, old)
            )
        else:
            conn.execute(
                "UPDATE project_member SET creator_uid=? WHERE project_id=? AND creator_uid=?",
                (new, pid, old),
            )
        c += 1
    return c


def _remap_autotag(conn, old: str, new: str) -> int:
    """auto_tag: UNIQUE(owner_uid,name). 같은 이름이 새 uid 로도 있으면 그 태그의 gen 연결을 이관 후 옛 태그 삭제."""
    c = 0
    for r in conn.execute(
        "SELECT id, name FROM auto_tag WHERE owner_uid=?", (old,)
    ).fetchall():
        ex = conn.execute(
            "SELECT id FROM auto_tag WHERE owner_uid=? AND name=?", (new, r["name"])
        ).fetchone()
        if ex is not None:
            conn.execute(
                "UPDATE OR IGNORE gen_auto_tag SET auto_tag_id=? WHERE auto_tag_id=?",
                (ex["id"], r["id"]),
            )
            conn.execute("DELETE FROM gen_auto_tag WHERE auto_tag_id=?", (r["id"],))
            conn.execute("DELETE FROM auto_tag WHERE id=?", (r["id"],))
        else:
            conn.execute("UPDATE auto_tag SET owner_uid=? WHERE id=?", (new, r["id"]))
        c += 1
    return c


def _remap_assetmeta(conn, old: str, new: str) -> int:
    """asset_meta: PK(project,path,owner_uid). 충돌 시 old(acct: 시절 실제 설정) 우선 — new 삭제 후 이관."""
    c = 0
    for r in conn.execute(
        "SELECT project, path FROM asset_meta WHERE owner_uid=?", (old,)
    ).fetchall():
        ex = conn.execute(
            "SELECT 1 FROM asset_meta WHERE project=? AND path=? AND owner_uid=?",
            (r["project"], r["path"], new),
        ).fetchone()
        if ex is not None:
            conn.execute(
                "DELETE FROM asset_meta WHERE project=? AND path=? AND owner_uid=?",
                (r["project"], r["path"], new),
            )
        conn.execute(
            "UPDATE asset_meta SET owner_uid=? WHERE project=? AND path=? AND owner_uid=?",
            (new, r["project"], r["path"], old),
        )
        c += 1
    return c


def _remap_scene_card(conn, old: str, new: str) -> int:
    """scene_card_generation: PK(owner_uid,scene_id,card_id,generation_id).

    충돌(양 신원에 같은 소속 행) 시 removed_at 을 보존하며 병합 — 어느 한쪽이라도 '뺐음' 표시가
    있으면 남는 행에 그 표시를 남긴다. add-only 병합 규칙에서 tombstone 이 사라지면 지웠던
    생성물이 카드에 되살아나므로, 제거 의도가 항상 이겨야 한다."""
    c = 0
    for r in conn.execute(
        "SELECT scene_id, card_id, generation_id, removed_at "
        "FROM scene_card_generation WHERE owner_uid=?",
        (old,),
    ).fetchall():
        key = (r["scene_id"], r["card_id"], r["generation_id"])
        ex = conn.execute(
            "SELECT removed_at FROM scene_card_generation "
            "WHERE owner_uid=? AND scene_id=? AND card_id=? AND generation_id=?",
            (new, *key),
        ).fetchone()
        if ex is None:
            conn.execute(
                "UPDATE scene_card_generation SET owner_uid=? "
                "WHERE owner_uid=? AND scene_id=? AND card_id=? AND generation_id=?",
                (new, old, *key),
            )
        else:
            if r["removed_at"] and not ex["removed_at"]:
                conn.execute(
                    "UPDATE scene_card_generation SET removed_at=? "
                    "WHERE owner_uid=? AND scene_id=? AND card_id=? AND generation_id=?",
                    (r["removed_at"], new, *key),
                )
            conn.execute(
                "DELETE FROM scene_card_generation "
                "WHERE owner_uid=? AND scene_id=? AND card_id=? AND generation_id=?",
                (old, *key),
            )
        c += 1
    return c


def _remap_asset_sync(conn, table: str, old: str, new: str) -> int:
    """내용 ID는 보존하고 충돌 위치는 별칭으로 잇는다. 실행 중 lease는 재승인한다."""
    if table == "asset_upload_token":
        return conn.execute("DELETE FROM asset_upload_token WHERE owner_uid=?", (old,)).rowcount
    rows = conn.execute(f"SELECT * FROM {table} WHERE owner_uid=?", (old,)).fetchall()
    keys = {
        "asset_location": ("storage_id", "root_revision", "project_id", "asset_content_id", "kind"),
        "asset_sync_outbox": ("asset_content_id", "project_id", "server_origin"),
        "asset_destination_outbox": ("account_key", "server_origin", "project_name", "project_id", "destination_kind", "root_path", "relative_dir", "asset_content_id", "original_name"),
        "asset_owner_folder": ("project_id", "root_revision"),
    }[table]
    for row in rows:
        where = " AND ".join(f"{key}=?" for key in keys)
        args = tuple(row[key] for key in keys)
        existing = conn.execute(f"SELECT * FROM {table} WHERE owner_uid=? AND {where}", (new, *args)).fetchone()
        if existing is not None:
            if table == "asset_sync_outbox" and "deleted" in (row["state"], existing["state"]):
                live = conn.execute(
                    "SELECT 1 FROM generation g WHERE g.creator_uid=? AND g.deleted_at IS NULL "
                    "AND COALESCE(g.project_id,'')=? AND (EXISTS "
                    "(SELECT 1 FROM asset a WHERE a.generation_id=g.id AND a.asset_content_id=?) OR EXISTS "
                    "(SELECT 1 FROM gen_reference gr JOIN reference r ON r.id=gr.reference_id "
                    "WHERE gr.generation_id=g.id AND r.asset_content_id=?)) LIMIT 1",
                    (new, row["project_id"], row["asset_content_id"], row["asset_content_id"]),
                ).fetchone()
                conn.execute(
                    "UPDATE asset_sync_outbox SET state=?,last_error_code=?,lease_token=NULL,lease_until=NULL WHERE sync_id=?",
                    ("queued" if live else "deleted", None if live else "asset_deleted_in_app", existing["sync_id"]),
                )
            if table == "asset_destination_outbox" and {existing["state"], row["state"]} == {"held", "ready"}:
                # A fresh drop still needs approval even when the other identity completed an earlier copy.
                target_name = row["target_name"] if row["state"] == "ready" else existing["target_name"]
                conn.execute("UPDATE asset_destination_outbox SET state='held',target_name=? WHERE sync_id=?",
                             (target_name, existing["sync_id"]))
            elif table == "asset_destination_outbox" and existing["state"] != "ready" and row["state"] == "ready":
                conn.execute("UPDATE asset_destination_outbox SET target_name=?,state='ready',last_error_code=NULL WHERE sync_id=?",
                             (row["target_name"], existing["sync_id"]))
            elif table == "asset_destination_outbox" and existing["state"] == "held" and row["state"] in ("queued", "retrying", "copying"):
                conn.execute("UPDATE asset_destination_outbox SET state='queued' WHERE sync_id=?", (existing['sync_id'],))
            if table == "asset_location":
                # 기존 location 토큰은 별칭으로 보존하고 NAS 원본은 이동하지 않는다.
                conn.execute("UPDATE asset_sync_outbox SET local_location_id=? WHERE local_location_id=?",
                             (existing["location_id"], row["location_id"]))
                if _col_exists(conn, "asset_destination_outbox", "local_location_id"):
                    conn.execute("UPDATE asset_destination_outbox SET local_location_id=? WHERE local_location_id=?",
                                 (existing["location_id"], row["location_id"]))
                conn.execute("UPDATE asset_location_alias SET location_id=? WHERE location_id=?",
                             (existing["location_id"], row["location_id"]))
                conn.execute("INSERT OR REPLACE INTO asset_location_alias(alias_id,location_id) VALUES(?,?)",
                             (row["location_id"], existing["location_id"]))
            conn.execute(f"DELETE FROM {table} WHERE owner_uid=? AND {where}", (old, *args))
        else:
            conn.execute(f"UPDATE {table} SET owner_uid=? WHERE owner_uid=? AND {where}", (new, old, *args))
    if table == "asset_sync_outbox" and rows:
        conn.execute("UPDATE asset_sync_outbox SET state=CASE WHEN state='deleted' THEN state "
                     "WHEN project_id='' THEN 'project_required' ELSE 'queued' END, "
                     "storage_id='',root_revision='',lease_token=NULL,lease_until=NULL,next_retry_at=0 WHERE owner_uid=?", (new,))
    if table == "asset_destination_outbox" and rows:
        conn.execute("UPDATE asset_destination_outbox SET state=CASE WHEN state IN ('ready','held') THEN state ELSE 'queued' END, "
                     "lease_token=NULL,lease_until=NULL,next_retry_at=0 WHERE owner_uid=?", (new,))
    return len(rows)


def remap_creator_uid(conn, old_uid: Optional[str], new_uid: Optional[str]) -> int:
    """한 계정의 옛 신원(old=acct:<email>)을 새 신원(new=user_<id>)으로 _REMAP_PLAN 전 테이블 리맵.

    ★set_account_hf_creator 와 '같은 conn'(= 같은 트랜잭션)에서 호출해야 원자적이다 — 중간 실패 시
    account 만 user_, 데이터는 acct: 로 남는 부분 전환을 막는다. 멱등(old 행 없으면 무변화)이라
    재호출·부팅 배치 안전. PK/UNIQUE 충돌은 컬럼별 전략으로 손실 없이 병합/정리. 변경 행 수 반환."""
    if not old_uid or not new_uid or old_uid == new_uid:
        return 0
    n = 0
    for table, col, strat in _REMAP_PLAN:
        if not _col_exists(conn, table, col):
            continue
        if strat == 'notebook':
            from . import scene_notebook
            from ..services.scene_writer import enabled
            if enabled() or scene_notebook.started(conn, old_uid) or scene_notebook.started(conn, new_uid):
                n += scene_notebook.remap(conn, old_uid, new_uid)
            else:
                conn.execute('UPDATE OR IGNORE scene_backup SET owner_uid=? WHERE owner_uid=?', (new_uid, old_uid))
                n += conn.execute('DELETE FROM scene_backup WHERE owner_uid=?', (old_uid,)).rowcount
        elif strat == 'graphnotes':
            from . import asset_graph_notes
            n += asset_graph_notes.remap(conn, old_uid, new_uid)
        elif strat == 'notebook_aux':
            pass  # scene_backup branch moves the notebook as one unit.
        elif strat == "plain":
            n += conn.execute(
                f"UPDATE {table} SET {col}=? WHERE {col}=?",  # noqa: S608 — 상수 화이트리스트
                (new_uid, old_uid),
            ).rowcount
        elif strat == "ignore_del":
            conn.execute(
                f"UPDATE OR IGNORE {table} SET {col}=? WHERE {col}=?",  # noqa: S608
                (new_uid, old_uid),
            )
            n += conn.execute(
                f"DELETE FROM {table} WHERE {col}=?", (old_uid,)  # noqa: S608
            ).rowcount
        elif strat == "member":
            n += _remap_member(conn, old_uid, new_uid)
        elif strat == "autotag":
            n += _remap_autotag(conn, old_uid, new_uid)
        elif strat == "assetmeta":
            n += _remap_assetmeta(conn, old_uid, new_uid)
        elif strat == "scenecard":
            n += _remap_scene_card(conn, old_uid, new_uid)
        elif strat == "assetsync":
            n += _remap_asset_sync(conn, table, old_uid, new_uid)
        else:
            # 전략 문자열 오타(예: "plian")가 조용히 no-op 되어 신원이 안 옮겨지는 걸 막는다(런타임 방어).
            raise ValueError(f"_REMAP_PLAN 알 수 없는 전략: {table}.{col} = {strat!r}")
    # tombstone 우선 정합 — 병합으로 같은 (project, uid)에 멤버 행과 수동 제외가 공존하게 되면
    # 제외가 이긴다(acct: 시절 PM 이 ✕ 로 뺀 사람이 user_ 자동 편입 행 때문에 되살아나는 것 방지).
    if _col_exists(conn, "project_member_removed", "creator_uid"):
        n += conn.execute(
            "DELETE FROM project_member WHERE creator_uid=? AND EXISTS("
            "SELECT 1 FROM project_member_removed r "
            "WHERE r.project_id=project_member.project_id AND r.creator_uid=?)",
            (new_uid, new_uid),
        ).rowcount
    return n


def _remap_legacy_account_email(conn, email: str, uid: str) -> int:
    email = norm_email(email)
    # 예약 접두사의 기존 계정은 타인의 내부 uid와 구별할 수 없어 이메일 리맵에서 제외한다.
    if not email or email.startswith(("acct:", "user_")):
        return 0
    return remap_creator_uid(conn, email, uid)


def _creator_uid_account_map(conn) -> dict[str, str]:
    """acct:<email> → 실제 creator_uid(user_) 매핑 — plan(dry-run)과 migrate 가 공유하는
    단일 소스. account.creator_uid 가 이미 user_ 인 계정만(acct: 인 계정은 매핑 소스가 못 됨)."""
    amap: dict[str, str] = {}
    for r in conn.execute(
        "SELECT email, creator_uid FROM account "
        "WHERE creator_uid IS NOT NULL AND creator_uid <> ''"
    ).fetchall():
        cuid = str(r["creator_uid"])
        if not cuid.startswith("acct:"):
            amap["acct:" + norm_email(r["email"])] = cuid
    return amap


def creator_uid_remap_plan() -> dict[str, Any]:
    """DRY-RUN(읽기 전용·변경 없음): acct:<email> 식별자가 남아있는 전 테이블/컬럼을 스캔해
    '무엇을 어디로 바꿀지' 계획만 만든다. 실제 리맵 전, 서버에서 한번 돌려 오염 규모와
    account 매핑 정확성을 실측하기 위함.

    - account_map: acct:<email> → 그 계정의 실제 creator_uid(user_). account.creator_uid 가
      이미 user_ 인 계정만(acct: 인 계정은 매핑 소스가 못 됨).
    - changes: (table, col, old=acct:, count, new=user_ 또는 None). new=None 이면 매핑 불가(고아).
    - unmapped: account 에 대응 없는 acct: — ★자동 리맵 대상에서 제외(손대면 안 됨)."""
    with get_connection() as conn:
        amap = _creator_uid_account_map(conn)
        changes: list[dict[str, Any]] = []
        unmapped: dict[str, int] = {}
        total = 0
        for table, col, _strat in _REMAP_PLAN:
            try:
                rows = conn.execute(
                    f"SELECT {col} AS v, COUNT(*) AS n FROM {table} "  # noqa: S608 — 상수 화이트리스트
                    f"WHERE {col} LIKE 'acct:%' GROUP BY {col}"
                ).fetchall()
            except sqlite3.OperationalError:
                continue  # 구버전 DB·동적 테이블 미존재 → 건너뜀
            for r in rows:
                v, n = r["v"], r["n"]
                total += n
                tgt = amap.get(v)
                changes.append(
                    {"table": table, "col": col, "old": v, "count": n, "new": tgt}
                )
                if tgt is None:
                    unmapped[v] = unmapped.get(v, 0) + n
    return {
        "account_map": amap,
        "changes": changes,
        "total_acct_rows": total,
        "unmapped": unmapped,
    }


def migrate_all_acct_to_creator_uid() -> int:
    """부팅 1회·멱등: account_map 기준 연결된 계정의 과거 acct:·이메일 잔재를 일괄 정합.

    앞으로의 전환은 set_account_hf_creator 가 push 시점에 자동 정합하므로, 이 배치는 '과거에 쌓인'
    잔재(전환 자동화 이전 데이터)를 청소하는 용도다. account 에 대응 없는 고아 acct: 는 account_map 에
    없어 자동 제외(plan 의 unmapped) — 손대지 않는다. 통합한 행 수 반환.
    ★account_map 만 필요하므로 전 테이블 스캔(plan)은 다시 돌리지 않는다 — 기동 로그용
    dry-run 이 이미 한 번 수행한다(이중 스캔 제거)."""
    total = 0
    with get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        amap = _creator_uid_account_map(conn)
        if not amap:
            return 0
        for old, new in amap.items():
            total += remap_creator_uid(conn, old, new)
            total += _remap_legacy_account_email(conn, old.removeprefix("acct:"), new)
    return total


def record_account_status(email: str, status: dict[str, Any], *, notes=None) -> bool:
    """push 에이전트가 함께 보고한 그 계정의 힉스필드 상태(크레딧·워크스페이스)를 보관.
    원본 JSON은 계정 메뉴 하위호환용으로 보존하고, 팀 워크스페이스는 registry/member 테이블에
    정규화해 프로젝트 멤버 후보와 마지막 접근 확인 시각의 근거로 사용한다.

    보이는 변화가 있었으면 참 — 원문, 보고 워크스페이스의 등록부 행(여러 계정이 같이 쓰는 값), 이 계정의
    멤버 행, 자동 편입 추가 중 하나라도(2026-11-07 2-4: 똑같은 보고마다 목록 전체 다시 받기를 없앤다).
    처리 자체는 매번 그대로 한다(편입 자가치유·그날 잔액)."""
    import json as _json

    email = norm_email(email)
    if not email or not isinstance(status, dict):
        return False
    status = {key: value for key, value in status.items() if key != "balance_report"}
    raw_payload = _json.dumps(status, ensure_ascii=False)

    workspaces = status.get("workspaces")
    if not isinstance(workspaces, list):
        # 옛/불완전 보고 — raw 만 저장(기존 멤버십을 전부 unavailable로 만들지 않는다).
        # 비교와 저장을 한 쓰기 잠금 안에서 — 따로 하면 그 사이 끼어든 다른 저장을 '바뀜 없음'으로 오판한다.
        with get_connection() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT value FROM app_setting WHERE key=?", (f"hf_status:{email}",)).fetchone()
            conn.execute(
                "INSERT INTO app_setting(key, value) VALUES(?,?) "
                "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                (f"hf_status:{email}", raw_payload),
            )
            return (row["value"] if row else None) != raw_payload
    from .project_membership import enroll_uid_into_workspace_projects

    reported = sorted({
        str(w.get("id") or "").strip() for w in workspaces
        if isinstance(w, dict) and str(w.get("id") or "").strip() and str(w.get("name") or "").strip()
    })

    def _visible(conn) -> tuple:
        ph = ",".join("?" * len(reported))
        registry = conn.execute(
            f"SELECT id, name, plan_type, credits FROM workspace_registry WHERE id IN ({ph}) ORDER BY id",
            reported,
        ).fetchall() if reported else []
        members = conn.execute(
            "SELECT workspace_id, creator_uid, user_role, is_selected, is_available FROM workspace_member "
            "WHERE account_email=? ORDER BY workspace_id",
            (email,),
        ).fetchall()
        row = conn.execute("SELECT value FROM app_setting WHERE key=?", (f"hf_status:{email}",)).fetchone()
        return (row["value"] if row else None, [tuple(r) for r in registry], [tuple(r) for r in members])

    added = 0

    with get_connection() as conn:
        # autocommit 커넥션이라, 가용성 리셋~멤버 upsert~프로젝트 자동 편입을 한 트랜잭션으로 묶어
        # 중간 상태(전부 unavailable)가 다른 요청에 보이지 않게 한다(종료는 컨텍스트가 COMMIT/ROLLBACK).
        # ★정상 보고(workspaces=list, 빈 list 포함)는 raw JSON 저장도 같은 트랜잭션 안(R6 2-E,
        # 코덱스 계약) — 종전엔 raw 가 autocommit 으로 먼저 저장돼 후반 실패 시 두 표현이
        # 어긋났다. set_setting() 호출 금지(내부 get_connection 중첩) — 같은 conn 직접 UPSERT.
        conn.execute("BEGIN IMMEDIATE")
        before = _visible(conn)
        conn.execute(
            "INSERT INTO app_setting(key, value) VALUES(?,?) "
            "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (f"hf_status:{email}", raw_payload),
        )
        account = conn.execute(
            "SELECT creator_uid FROM account WHERE email=?", (email,)
        ).fetchone()
        creator_uid = account["creator_uid"] if account else None
        conn.execute(
            "UPDATE workspace_member SET is_available=0, is_selected=0 WHERE account_email=?",
            (email,),
        )
        for workspace in workspaces:
            if not isinstance(workspace, dict):
                continue
            workspace_id = str(workspace.get("id") or "").strip()
            workspace_name = str(workspace.get("name") or "").strip()
            # name 없는 항목은 CLI의 개인 컨텍스트다. 프로젝트에 지정할 팀 워크스페이스만 등록한다.
            if not workspace_id or not workspace_name:
                continue
            credits = workspace.get("credits")
            try:
                from ..hf_balance_contract import amount
                credits = amount(credits)[0] / 100 if credits is not None else None
            except (TypeError, ValueError):
                credits = None
            from . import hf_balance
            selected = hf_balance.latest(conn, workspace_id)
            if selected:
                credits = selected['credits_c'] / 100 if selected.get('credits_c') is not None else None
            conn.execute(
                "INSERT INTO workspace_registry(id, name, plan_type, credits) VALUES(?,?,?,?) "
                "ON CONFLICT(id) DO UPDATE SET name=excluded.name, plan_type=excluded.plan_type, "
                "credits=COALESCE(excluded.credits,workspace_registry.credits), last_seen_at=datetime('now')",
                (
                    workspace_id,
                    workspace_name,
                    workspace.get("plan_type"),
                    credits,
                ),
            )
            if credits is not None and not selected:
                # 잔액 일별 관측(대시보드 추이) — 같은 트랜잭션·같은 커넥션. 보고엔 관측 시각이 없어
                # 서버 수신 시각 기준으로 그날의 마지막 값을 남긴다(에이전트는 매 push 에 현재 상태를 보낸다).
                conn.execute(
                    "INSERT INTO workspace_balance_daily(workspace_id, day, credits, first_credits, seen_at) "
                    "VALUES(?, date('now','localtime'), ?, ?, datetime('now')) "
                    "ON CONFLICT(workspace_id, day) DO UPDATE SET "
                    "credits=excluded.credits, seen_at=excluded.seen_at",  # first_credits 는 그날 첫 값 유지
                    (workspace_id, credits, credits),
                )
            if selected:
                hf_balance.mirror(conn, workspace_id)
            conn.execute(
                "INSERT INTO workspace_member"
                "(workspace_id, account_email, creator_uid, user_role, is_selected, is_available) "
                "VALUES(?,?,?,?,?,1) "
                "ON CONFLICT(workspace_id, account_email) DO UPDATE SET "
                "creator_uid=excluded.creator_uid, user_role=excluded.user_role, "
                "is_selected=excluded.is_selected, is_available=1, last_seen_at=datetime('now')",
                (
                    workspace_id,
                    email,
                    creator_uid,
                    workspace.get("user_role"),
                    1 if workspace.get("is_selected") else 0,
                ),
            )
            # 확인된 멤버를 이 워크스페이스의 기존 활성 프로젝트에 자동 편입 — 매 보고 멱등이라
            # 놓친 편입을 다음 보고가 자가치유한다. PM 의 수동 제외(✕)는 leaf 규칙이 존중한다.
            if creator_uid:
                added += enroll_uid_into_workspace_projects(conn, workspace_id, creator_uid) or 0
        if notes is not None and added:
            notes["member_added"] = True
        return added > 0 or _visible(conn) != before


def list_workspace_registry(
    account_email: Optional[str] = None, *, available_only: bool = True
) -> list[dict[str, Any]]:
    """MV-Hub 에이전트 보고로 확인된 팀 워크스페이스와 계정별 접근 상태를 반환한다."""
    where: list[str] = []
    args: list[Any] = []
    if account_email:
        where.append("m.account_email=?")
        args.append(norm_email(account_email))
    if available_only:
        where.append("m.is_available=1")
    clause = (" WHERE " + " AND ".join(where)) if where else ""
    with get_connection() as conn:
        rows = conn.execute(
            "SELECT w.id, w.name, w.plan_type, w.credits, w.last_seen_at, "
            "m.account_email, m.creator_uid, m.user_role, m.is_selected, m.is_available, "
            "m.last_seen_at AS member_last_seen_at "
            "FROM workspace_registry w JOIN workspace_member m ON m.workspace_id=w.id"
            f"{clause} ORDER BY w.name COLLATE NOCASE, m.account_email",
            args,
        ).fetchall()
    return [dict(row) for row in rows]


def list_workspace_options(member_email: Optional[str] = None) -> list[dict[str, Any]]:
    """프로젝트/대시보드 선택용 팀 워크스페이스 목록(워크스페이스당 한 행).
    member_email 을 주면 그 계정이 (에이전트 보고로) 현재 접근 가능한 워크스페이스만 — 일반 멤버의
    '내 사용 현황' 드롭다운용. 이메일은 저장값과 같은 정규형(norm_email)으로 비교한다."""
    member_filter = ""
    params: list[Any] = []
    if member_email is not None:
        member_filter = (
            " WHERE EXISTS (SELECT 1 FROM workspace_member me WHERE me.workspace_id=w.id "
            "AND me.account_email=? AND me.is_available=1)"
        )
        params.append(norm_email(member_email))
    with get_connection() as conn:
        # 관리 스키마가 없는 DB도 지원한다. 숨김은 표시 인원만 바꾸고 접근 필터는 유지한다.
        visible = ""
        if _col_exists(conn, "workspace_hf_member", "hidden_at"):
            visible = (" AND NOT EXISTS (SELECT 1 FROM workspace_hf_member h WHERE h.workspace_id=m.workspace_id "
                       "AND h.account_email=m.account_email AND h.hidden_at IS NOT NULL)")
        rows = conn.execute(
            "SELECT w.id, w.name, w.plan_type, w.credits, w.last_seen_at, "
            f"COUNT(DISTINCT CASE WHEN m.is_available=1{visible} THEN m.account_email END) AS member_count "
            "FROM workspace_registry w "
            "LEFT JOIN workspace_member m ON m.workspace_id=w.id"
            f"{member_filter} "
            "GROUP BY w.id, w.name, w.plan_type, w.credits, w.last_seen_at "
            "ORDER BY w.name COLLATE NOCASE",
            params,
        ).fetchall()
        # 서브스페이스의 메인·서브 구분 — 대시보드 선택기의 칩·묶음용. 내린 서브·미연결은 None.
        # 콘솔 표가 아직 없는 DB(관리 스키마 전)면 전부 None.
        # console_order = 서브스페이스 왼쪽 목록과 같은 순서(상태 활성→비활성→완료, 그 안에서 서브 프로젝트 중 가장 앞 sort_order, 이름) — 메인은 0.
        tiers: dict[str, str] = {}
        order: dict[str, int] = {}
        if conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_console'").fetchone():
            names = {row["id"]: str(row["name"] or "") for row in rows}
            first = {
                r["workspace_id"]: r["s"]
                for r in conn.execute(
                    "SELECT workspace_id, MIN(sort_order) AS s FROM project WHERE workspace_id IS NOT NULL GROUP BY workspace_id"
                )
            }
            consoles = conn.execute(
                "SELECT workspace_id, tier, COALESCE(status, 'active') AS status FROM workspace_console WHERE tier='main' OR archived=0"
            ).fetchall()
            tiers = {r["workspace_id"]: r["tier"] for r in consoles}
            rank = lambda r: (  # noqa: E731
                r["tier"] != "main",
                STATUSES.index(r["status"]) if r["status"] in STATUSES else len(STATUSES),
                first.get(r["workspace_id"]) if first.get(r["workspace_id"]) is not None else 1 << 30,
                names.get(r["workspace_id"], "").casefold(),
            )
            order = {r["workspace_id"]: i for i, r in enumerate(sorted(consoles, key=rank))}
        from .hf_balance import balance_snapshot
        balances = balance_snapshot(conn, [r['id'] for r in rows])
    return [{**dict(row), "credits": balances[row['id']]['credits'], "balance_meta": balances[row['id']],
             "console_tier": tiers.get(row["id"]), "console_order": order.get(row["id"])} for row in rows]


def get_registry_workspace(workspace_id: str) -> Optional[dict[str, Any]]:
    """등록부에서 워크스페이스 1건 조회 — 프로젝트 API 가 team 지정 시 존재 검증·정식 이름 교체에 쓴다."""
    with get_connection() as conn:
        row = conn.execute(
            "SELECT id, name, plan_type FROM workspace_registry WHERE id=?", (workspace_id,)
        ).fetchone()
    return dict(row) if row else None


def list_workspace_members(workspace_id: str) -> list[dict[str, Any]]:
    """해당 팀 워크스페이스에 최근 접근 가능한 MV-Hub 계정 멤버 목록."""
    from .. import rbac

    with get_connection() as conn:
        rows = conn.execute(
            "SELECT COALESCE(m.creator_uid, a.creator_uid) uid, m.account_email email, "
            "m.user_role workspace_role, "
            "COALESCE(NULLIF(c.name,''), NULLIF(a.name,'')) name, a.global_role global_role "
            "FROM workspace_member m "
            "LEFT JOIN account a ON a.email=m.account_email "
            "LEFT JOIN creator c ON c.uid=COALESCE(m.creator_uid, a.creator_uid) "
            "WHERE m.workspace_id=? AND m.is_available=1 "
            "AND COALESCE(m.creator_uid, a.creator_uid) IS NOT NULL "
            "ORDER BY name COLLATE NOCASE, m.account_email",
            (workspace_id,),
        ).fetchall()
    # 같은 creator_uid가 여러 계정 행에 나타나도 프로젝트 후보는 한 번만 노출한다.
    out: dict[str, dict[str, Any]] = {}
    for row in rows:
        uid = row["uid"]
        if not uid or uid in out:
            continue
        email = row["email"]
        out[uid] = {
            "uid": uid,
            "name": row["name"] or _email_localpart(email),
            "email": email,
            "global_roles": rbac.parse_roles(row["global_role"]) or [rbac.MEMBER],
            "workspace_role": row["workspace_role"],
        }
    return list(out.values())


def get_reported_status(email: str) -> Optional[dict[str, Any]]:
    """한 계정이 에이전트로 보고한 마지막 힉스필드 상태(크레딧·플랜·워크스페이스) — 계정 메뉴가
    '내 것'을 표시할 때 쓴다. 보고 이력 없으면 None. (브라우저는 그 계정 CLI에 직접 접근 못 함)"""
    import json as _json

    email = norm_email(email)
    raw = get_setting(f"hf_status:{email}")
    if not raw:
        return None
    try:
        d = _json.loads(raw)
        return d if isinstance(d, dict) else None
    except (ValueError, TypeError):
        return None


def list_account_statuses() -> dict[str, Any]:
    """보관된 계정별 힉스필드 상태 {email: {credits,...}} — 크레딧 집계 뷰용."""
    import json as _json

    out: dict[str, Any] = {}
    with get_connection() as conn:
        rows = conn.execute(
            "SELECT key, value FROM app_setting WHERE key LIKE 'hf_status:%'"
        ).fetchall()
    for r in rows:
        email = r["key"].split("hf_status:", 1)[-1]
        try:
            out[email] = _json.loads(r["value"]) if r["value"] else None
        except (ValueError, TypeError):
            out[email] = None
    return out


def credit_summary() -> dict[str, Any]:
    """팀 풀은 공통 관측을 한 번씩 합산하고 개인 raw 보고 합계와 구별한다."""
    statuses = list_account_statuses()  # {email: {credits, plan, ...}}
    reported_ids = {str(w['id']) for st in statuses.values() if isinstance(st, dict)
                    for w in st.get('workspaces') or [] if isinstance(w, dict) and w.get('id')}
    with get_connection() as conn:
        conn.execute('BEGIN')
        names = {
            r["email"]: r["name"]
            for r in conn.execute("SELECT email, name FROM account").fetchall()
        }
        from .hf_balance import balance_snapshot, partial_totals
        registry = balance_snapshot(conn, sorted(reported_ids))
    rows: list[dict[str, Any]] = []
    # ★합계는 **워크스페이스 풀 단위**로 센다(2026-09-23). 팀 워크스페이스의 잔액은 한 사람 몫이 아니라
    #  모두가 함께 쓰는 풀이라, 같은 공간을 쓰는 사람 수만큼 더하면 팀 합계가 그 배로 부풀어난다.
    #  계정을 순회한 순서로 오래된 잔액이 이기지 않도록 공간별 공통 관측을 쓴다.
    #  공간 목록을 보고하지 않은 계정(개인 컨텍스트·옛 에이전트)만 그 계정 잔액을 따로 더한다.
    pools: dict[str, dict[str, Any]] = {}
    solo_total = 0.0
    solo_unknown = 0
    solo_count = 0
    for email, st in statuses.items():
        if not isinstance(st, dict):
            continue
        cr = st.get("credits")
        try:
            crv = float(cr) if cr is not None else None
            if crv is not None and not math.isfinite(crv):
                crv = None
        except (TypeError, ValueError):
            crv = None
        reported = [w for w in (st.get("workspaces") or []) if isinstance(w, dict) and w.get("id")]
        if reported:
            for ws in reported:
                ws_id = str(ws.get("id") or "")
                if ws_id:
                    pools[ws_id] = registry[ws_id]
        else:
            solo_count += 1
            if crv is None:
                solo_unknown += 1
            else:
                solo_total += crv
        rows.append(
            {
                "email": email,
                "name": (names.get(email) or "").strip() or _email_localpart(email),
                "credits": crv,
                "plan": st.get("plan"),
            }
        )
    rows.sort(key=lambda r: -(r["credits"] or 0))
    totals = partial_totals(pools.values())
    return {"total": round(totals['known_subtotal_c'] / 100 + solo_total, 2), "accounts": rows,
            "balance_meta": totals, **totals, "total_complete": totals['complete'] and solo_unknown == 0,
            "total_fresh": totals['fresh'] and solo_count == 0, "solo_unknown_count": solo_unknown,
            "solo_total": round(solo_total, 2), "solo_basis": "account_report"}


def list_members(viewer_uid: Optional[str] = None) -> list[dict[str, Any]]:
    """멤버 목록 [{uid, name, global_roles, is_mine, count, email, status}].
    관리자 창·프로젝트 배정 후보용. ① 모든 로그인 계정(생성물 0이어도 포함) +
    ② 계정 없는 외부 생성자(가져온 작업의 작성자)도 표기 유지.

    ★viewer_uid = '나' 판정 기준(요청 계정). None(단독/AUTH off·미지정)이면 provider 로 폴백.
    provider(get_my_uid) 는 역할 기본값(_effective_globals) 판단에만 쓴다 — 공유 서버에서 이 둘을
    섞으면(is_mine 을 provider 로) 모든 사용자가 서버 provider 를 '나'로 보게 된다(멤버탭 오표시 버그)."""
    provider = get_my_uid()
    my = viewer_uid if viewer_uid is not None else provider
    with get_connection() as conn:
        # generation 전수 집계는 1회만(R6 2-D) — 종전엔 계정 count 용과 외부 생성자
        # 목록용으로 같은 GROUP BY 를 두 번 돌렸다. 집계는 현행대로 deleted_at 필터 없이.
        agg_rows = conn.execute(
            "SELECT g.creator_uid uid, COUNT(*) cnt, c.name name, c.global_role grole "
            "FROM generation g LEFT JOIN creator c ON c.uid=g.creator_uid "
            "WHERE g.creator_uid IS NOT NULL "
            "GROUP BY g.creator_uid, c.name, c.global_role"
        ).fetchall()
        counts = {r["uid"]: r["cnt"] for r in agg_rows}
        # 계정은 hidden 포함 1회 조회 — hidden UID 집합(외부 경로 제외용)과 ① 목록을
        # 함께 파생. 같은 UID 복수 계정은 created_at 첫 계정이 이름·이메일 출처(현행).
        account_rows = conn.execute(
            "SELECT email, name, status, global_role, creator_uid, "
            "COALESCE(hidden,0) AS hidden FROM account ORDER BY created_at"
        ).fetchall()
        hidden_uids = {
            a["creator_uid"] for a in account_rows if a["hidden"] and a["creator_uid"]
        }
        members: list[dict[str, Any]] = []
        seen: set[str] = set()
        # ① 로그인 계정 = 멤버(권한·신원의 1차 출처). 숨긴 계정은 멤버·배정 후보에서 제외.
        for a in account_rows:
            if a["hidden"]:
                continue
            uid = a["creator_uid"]
            if not uid or uid in seen:
                continue
            seen.add(uid)
            members.append(
                {
                    "uid": uid,
                    "name": (a["name"] or "").strip() or _email_localpart(a["email"]),
                    "global_roles": _effective_globals(a["global_role"], uid == provider),
                    "is_mine": uid == my,
                    "count": counts.get(uid, 0),
                    "email": a["email"],
                    "status": a["status"],
                }
            )
        # ② 계정 없는 외부 생성자(가져온 번들 작성자 등)도 목록 유지. 단, '숨긴 계정'에 연결된 uid 는
        #    제외한다 — 생성물이 있는 계정은 ①에서 숨겨도 여기서 다시 들어와('숨기기'가 멤버·프로젝트
        #    후보에서 안 먹던 버그). 계정 없는 순수 외부 생성자(account 에 없음)는 그대로 유지된다.
        for r in agg_rows:  # 위 집계 재사용(R6 2-D) — 두 번째 전수 GROUP BY 제거
            if r["uid"] in seen or r["uid"] in hidden_uids:
                continue
            seen.add(r["uid"])
            members.append(
                {
                    "uid": r["uid"],
                    "name": r["name"],
                    "global_roles": _effective_globals(r["grole"], r["uid"] == provider),
                    "is_mine": r["uid"] == my,
                    "count": r["cnt"],
                    "email": None,
                    "status": None,
                }
            )
    # 생성물 많은 순 → 이름순(계정이 위로 오도록 count 동률이면 이름)
    members.sort(key=lambda m: (-m["count"], (m["name"] or "").lower()))
    return members


def set_member_global_roles(uid: str, global_roles) -> None:
    """멤버 전역 역할(복수) 부여 — 리스트/CSV → CSV 저장. 연결된 account 에도 미러.
    한 uid 에 account 가 여럿이면 한 번에 바뀐다 — 마지막 관리자가 사라지면 LastAdminError."""
    from .. import rbac

    csv = rbac.roles_to_str(global_roles)
    with get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")  # ★transaction-root 전용 — 검사~쓰기 직렬화
        try:
            with last_admin_guard(conn):
                conn.execute(
                    "INSERT INTO creator(uid, global_role) VALUES(?,?) "
                    "ON CONFLICT(uid) DO UPDATE SET global_role=excluded.global_role",
                    (uid, csv),
                )
                conn.execute(
                    "UPDATE account SET global_role=? WHERE creator_uid=?", (csv or rbac.MEMBER, uid)
                )
            conn.execute("COMMIT")
        except Exception:
            if conn.in_transaction:  # BEGIN 자체가 실패했으면 되돌릴 것이 없다(원래 오류를 가리지 않게)
                conn.execute("ROLLBACK")
            raise


def set_creator_name(uid: str, name: Optional[str], overwrite: bool = True) -> None:
    """생성자 uid 에 사용자 지정 이름 부여(CLI 가 uid→이름을 안 주므로).
    overwrite=False 면 이미 이름이 있는 경우 보존(받은 번들의 이름이 내 로컬 명명을 침범하지 않게)."""
    conflict = (
        "ON CONFLICT(uid) DO UPDATE SET name=excluded.name"
        if overwrite
        else "ON CONFLICT(uid) DO NOTHING"
    )
    with get_connection() as conn:
        conn.execute(
            f"INSERT INTO creator(uid, name) VALUES(?,?) {conflict}",
            (uid, (name or "").strip() or None),
        )


# ── 앱 설정 / 제공자 신원 ─────────────────────────────────────────────────
@contextmanager
def _traced_setting_connection():
    with _native_setting_span("setting_context_enter"):
        manager = get_connection()
        connection = manager.__enter__()
    try:
        yield connection
    except BaseException:
        with _native_setting_span("setting_context_exit"):
            suppressed = manager.__exit__(*sys.exc_info())
        if not suppressed:
            raise
    else:
        with _native_setting_span("setting_context_exit"):
            manager.__exit__(None, None, None)


@contextmanager
def _setting_read_connection(tracer):
    token = _native_setting_trace.set((tracer, []))
    try:
        with _native_setting_span("setting_read"):
            with _traced_setting_connection() as conn:
                with _native_setting_span("setting_sql"):
                    yield conn
    finally:
        try:
            _flush_native_setting_trace()
        finally:
            _native_setting_trace.reset(token)


def _get_setting_traced(key, default, tracer):
    with _setting_read_connection(tracer) as conn:
        row = conn.execute(
            "SELECT value FROM app_setting WHERE key=?", (key,)
        ).fetchone()
    return row["value"] if row and row["value"] is not None else default


def get_settings(keys: tuple[str, ...]) -> dict[str, Optional[str]]:
    """Read related stored settings in one statement and connection, without caching."""
    keys = tuple(dict.fromkeys(keys))
    if not keys:
        return {}
    tracer = None
    if os.environ.get("MVHUB_DRAG_TRACE") == "1":
        from ..services import windows_drag
        if windows_drag._trace_request.get() and _native_setting_trace.get() is None:
            tracer = windows_drag
    with (_setting_read_connection(tracer) if tracer is not None else get_connection()) as conn:
        marks = ",".join("?" for _ in keys)
        rows = conn.execute(
            f"SELECT key,value FROM app_setting WHERE key IN ({marks})", keys
        ).fetchall()
    values = {row["key"]: row["value"] for row in rows}
    return {key: values.get(key) for key in keys}


def get_setting(key: str, default: Optional[str] = None) -> Optional[str]:
    if os.environ.get("MVHUB_DRAG_TRACE") == "1":
        from ..services import windows_drag
        if windows_drag._trace_request.get() and _native_setting_trace.get() is None:
            return _get_setting_traced(key, default, windows_drag)
    with get_connection() as conn:
        row = conn.execute(
            "SELECT value FROM app_setting WHERE key=?", (key,)
        ).fetchone()
    return row["value"] if row and row["value"] is not None else default


def set_setting(key: str, value: Optional[str]) -> None:
    with get_connection() as conn:
        conn.execute(
            "INSERT INTO app_setting(key, value) VALUES(?,?) "
            "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (key, value),
        )


def capture_provider_identity(email: Optional[str]) -> None:
    """시작 시 CLI account status 이메일로 제공자 신원 기본값을 잡는다(멱등).
    uid 앵커는 이메일 우선(불변·안정), 없으면 로컬 생성본의 user_<id>. 표시이름은 미설정 시
    이메일 로컬파트. 이미 설정된 값(특히 사용자가 바꾼 이름)은 절대 덮어쓰지 않는다."""
    if email:
        set_setting("provider_email", email)
    if not get_setting("provider_uid"):
        uid = email or get_my_uid()
        if uid:
            set_setting("provider_uid", uid)
    if not get_setting("provider_name"):
        name = _email_localpart(email) or get_my_uid()
        if name:
            set_setting("provider_name", name)


def get_provider() -> dict[str, Optional[str]]:
    """내 제공자 신원 {uid, name, email}. 공유 파일명·작성자 표기의 기준(불변 uid + 가변 이름)."""
    email = get_setting("provider_email")
    # uid 는 권위 소스(my_creator_uid)에서 우선 — 과거 relink 사고로 provider_uid 에 이메일이
    # 잘못 박혀도 실제 힉스필드 uid 를 쓰게(계정 식별자 표기 정확).
    uid = get_my_uid() or get_setting("provider_uid") or email
    name = get_setting("provider_name") or _email_localpart(email) or uid or "me"
    return {"uid": uid, "name": name, "email": email}


def set_provider_name(name: str) -> dict[str, Optional[str]]:
    """제공자 표시이름 변경 → 이후 모든 공유 파일명·작성자 표기에 반영.
    uid 앵커는 그대로라 병합·dedup 이 깨지지 않는다. 내 uid 의 creator 행에도 미러(목록 표기)."""
    name = (name or "").strip()
    if not name:
        return get_provider()
    set_setting("provider_name", name)
    # 내 신원과 연결된 모든 uid(이메일 앵커 + 지정한 user_<id>)에 새 이름 미러 → 카드 표기 갱신.
    for uid in {get_setting("provider_uid"), get_setting("my_creator_uid")}:
        if uid:
            set_creator_name(uid, name)
    return get_provider()
