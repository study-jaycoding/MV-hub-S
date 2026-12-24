"""계정 크레딧 거래 적재와 생성물 근접 매칭."""

from __future__ import annotations

import bisect
import hashlib
import math
from collections import deque
from datetime import datetime
from typing import Any, Optional

from ..db import get_connection
from .manage_schema import _ensure_schema
from .manage_telemetry import mark_telemetry_dirty_in_connection

_MATCH_WINDOW = 60.0
_MAX_COMPONENT_VERTICES = 512
_MAX_COMPONENT_EDGES = 65536
_PENDING_SOURCES = (
    "transaction_pending_ambiguous",
    "transaction_pending_incomplete",
    "transaction_pending_limit",
)
# 로그인 전(AUTH off) 에이전트 계정 이메일(deps.resolve_agent_account). 같은 거래가 로그인 뒤 실제 이메일로
# 다시 들어오면 이메일이 신원에 있어 두 행이 됐다(2026-10-02 실측: 7/3~8/24 지출 290쌍).
_LOCAL_ACCOUNT = "local"
# 9/12 이전 에이전트가 표시명 'Nano Banana Pro' 거래에 마지막 키(shots)를 박았다(agent_push
# `_unique_model_by_display_name` 주석). 장부 값은 고쳐 쓰지 않고, 이 오염 태그만 같은 표시명 묶음과 잇게 한다.
# 묶음 = CLI 모델 목록의 'Nano Banana Pro' 5종 + 7~8월 힉스필드 작업의 옛 키 nano_banana_2(2026-10-02 실측).
_LEGACY_SHOTS_TAG = ("nano_banana_2_shots", "Nano Banana Pro")
_NANO_BANANA_PRO_FAMILY = frozenset({
    "nano_banana_pro",
    "nano_banana_2",
    "nano_banana_2_ai_stylist",
    "nano_banana_2_relight",
    "nano_banana_2_skin_enhancer",
    "nano_banana_2_shots",
})


def _spend_amount(credits: Any) -> Optional[float]:
    """거래의 지출 금액 — **소수를 그대로 살린다**. 부호만 뗀다(spend 는 음수로 들어온다).

    ★2026-09-11 실측: 힉스필드 거래 금액은 소수다. `Nano Banana 2` = −1.5, `Higgsfield Soul V2`
     = −0.12, `Seedance 2.5` 기본 = −32.5. MILLION VOLT 최근 100건 중 **58건**이 소수였다.
     종전 `round(abs(credits))` 는 −1.5 를 2 로 적어 **건당 33% 과대**, −0.12 는 0 으로 적어
     **전액 소실**시켰다. `credit_txn.credits` 도 `team_generation_fact.real_credits` 도 이미
     REAL 이라 스키마는 그대로 두고 코드만 고치면 된다.
    금액을 읽을 수 없는 거래(bool·NaN·무한대·비수치)는 None 을 돌려 **매칭에서 제외**한다 —
    0 으로 확정하면 유료 생성이 장부에 무료로 남는다."""
    if isinstance(credits, bool) or not isinstance(credits, (int, float)):
        return None
    number = float(credits)
    if not math.isfinite(number):
        return None
    return abs(number)


def _epoch(iso: Optional[str]) -> Optional[float]:
    if not iso:
        return None
    try:
        return datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp()
    except (ValueError, TypeError):
        return None


def _stable_transaction_id(
    account_email: str,
    created_at,
    credits,
    action,
    display_name,
) -> str:
    """owner_uid remap과 무관한 서버 계정 키로 새 거래 ID를 만든다."""
    raw = f"account:{account_email}|{created_at}|{credits}|{action}|{display_name}"
    return hashlib.sha1(raw.encode("utf-8")).hexdigest()


def _transaction_rejection_reason(transaction: Any) -> Optional[str]:
    """원문·개인정보 없이 적재와 큐가 동일한 무효 입력을 명시적으로 반려한다."""
    if not isinstance(transaction, dict):
        return "not_an_object"
    # SQLite REAL affinity는 bool/숫자문자열도 숫자로 바꾼다. 타입을 잃기 전에 검사해야
    # 잘못된 입력이 다음 빈 사이클에서 유효 금액으로 되살아나지 않는다.
    # ★spend 뿐 아니라 **refund 도** 본다(2026-09-12) — 환불이 원장 합계에 직접 들어가게 되면서
    #  `True` 가 1.0 으로, 무한대가 `real` 로 저장돼 집계에 섞인다(무한대는 JSON 직렬화까지 깨뜨린다).
    if transaction.get("action") in ("spend", "refund") and _spend_amount(
        transaction.get("credits")
    ) is None:
        return "invalid_amount"
    return None


def _real_owner(owner_uid: Optional[str]) -> Optional[str]:
    owner = str(owner_uid or "").strip()
    return owner if owner and not owner.startswith("acct:") else None


def _find_account_transaction(
    conn, account_email: Optional[str], transaction: dict, owner_uid: Optional[str] = None
):
    """보강값·소유자 remap과 무관한 장부 신원으로 조회한다. 호출자가 쓰기 잠금을 소유한다.

    정확한 이메일 행이 없고 실제 owner_uid 를 알면, 같은 owner 의 'local'↔실제 이메일 짝을 **정확히 하나일 때만**
    같은 거래로 본다. 적재 전 조회·저장 확인·전송 큐가 이 함수 하나를 써야 승계 뒤 재입력도 같은 행을 찾는다."""
    account_key = str(account_email or "").strip().lower()
    if not account_key:
        return None
    identity = (transaction.get("created_at"), transaction.get("credits"),
                transaction.get("action"), transaction.get("display_name"))
    # 앞의 두 조건은 부분 UNIQUE 색인(idx_credit_txn_stable_identity)의 WHERE 와 같아야 SQLite 가 그 색인(이메일 선두 열)을 쓴다 —
    # 없으면 거래 1건마다 표 전체를 훑었다(2026-10-03 L2-2, 쓰기 잠금 안). 빈 키는 위에서 이미 걸렀으니 뜻은 같다.
    row = conn.execute(
        "SELECT id, workspace_id, model, account_email FROM credit_txn WHERE account_email IS NOT NULL "
        "AND TRIM(account_email)<>'' AND LOWER(TRIM(account_email))=? "
        "AND created_at IS ? AND credits IS ? AND action IS ? "
        "AND display_name IS ? LIMIT 1",
        (account_key, *identity),
    ).fetchone()
    owner = _real_owner(owner_uid)
    if row is not None or owner is None:
        return row
    alias = "= ?" if account_key != _LOCAL_ACCOUNT else "<> ?"
    rows = conn.execute(
        "SELECT id, workspace_id, model, account_email FROM credit_txn WHERE owner_uid=? "
        f"AND TRIM(COALESCE(account_email,''))<>'' AND LOWER(TRIM(account_email)) {alias} "
        "AND created_at IS ? AND credits IS ? AND action IS ? AND display_name IS ? LIMIT 2",
        (owner, _LOCAL_ACCOUNT, *identity),
    ).fetchall()
    return rows[0] if len(rows) == 1 else None


def record_transactions(
    owner_uid: Optional[str],
    account_email: Optional[str],
    transactions: list[dict],
) -> dict[str, Any]:
    """거래를 멱등 적재하고 소유자·모델·시각이 맞는 생성물에 실제값을 기록한다.

    stored는 중복을 포함한 입력별 DB 존재 확인 건수, rejected는 명시적 반려 건수다.
    둘의 합이 입력 수보다 작으면 설명되지 않은 누락이므로 ACK해서는 안 된다.
    """
    inserted = 0
    stored = 0
    rejection_reasons: dict[str, int] = {}
    with get_connection() as conn:
        _ensure_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        try:
            for transaction in transactions:
                reason = _transaction_rejection_reason(transaction)
                if reason:
                    rejection_reasons[reason] = rejection_reasons.get(reason, 0) + 1
                    continue
                created_at = transaction.get("created_at")
                credits = transaction.get("credits")
                action = transaction.get("action")
                display_name = transaction.get("display_name")
                model = transaction.get("model")
                # 어느 공간에서 빠진 돈인지 — 거래 응답에는 없고 에이전트가 붙여 보낸다.
                # 거래 신원에는 넣지 않는다(manage_schema 의 ALTER 주석 참조).
                workspace_id = str(transaction.get("workspace_id") or "").strip() or None
                account_key = str(account_email or "").strip().lower()
                existing = None
                if account_key:
                    # 배포 전 owner 기반 ID 행도 안정 필드로 찾아 그 PK를 그대로 재사용한다.
                    # 따라서 remap 사이 재전송과 새 ID 산식 전환 모두 별도 행을 만들지 않는다.
                    existing = _find_account_transaction(conn, account_key, transaction, owner_uid)
                if existing is not None:
                    transaction_id = existing["id"]
                    stored_key = str(existing["account_email"] or "").strip().lower()
                    if stored_key == _LOCAL_ACCOUNT and account_key != _LOCAL_ACCOUNT:
                        # 로그인 전 'local' 로 들어온 같은 거래를 실제 이메일로 이어받는다(행 id 유지).
                        # 반대(실제 행에 'local' 입력)는 그대로 재사용만 — 이메일을 바꾸지 않는다.
                        conn.execute(
                            "UPDATE credit_txn SET account_email=? WHERE id=?",
                            (account_key, transaction_id),
                        )
                elif account_key:
                    transaction_id = _stable_transaction_id(
                        account_key, created_at, credits, action, display_name
                    )
                else:
                    # 이메일이 없는 레거시 내부 호출은 서로 다른 계정을 합치지 않도록 옛 산식을 유지한다.
                    raw = f"{owner_uid}|{created_at}|{credits}|{action}|{display_name}"
                    transaction_id = hashlib.sha1(raw.encode("utf-8")).hexdigest()
                cursor = conn.execute(
                    "INSERT OR IGNORE INTO credit_txn"
                    "(id, owner_uid, account_email, display_name, credits, action, created_at, "
                    "model, workspace_id) VALUES(?,?,?,?,?,?,?,?,?)",
                    (
                        transaction_id,
                        owner_uid,
                        account_key or account_email,
                        display_name,
                        credits,
                        action,
                        created_at,
                        model,
                        workspace_id,
                    ),
                )
                inserted += cursor.rowcount
                # 해석기가 못 찾은 행과 id 만 부딪힌 경우(남의 owner 의 승계된 local 행 등)는 그 행을 고치지 않는다
                # — 아래 보강이 남의 거래 칸을 채우게 된다. 저장 확인이 실패로 정직하게 센다.
                collided = bool(account_key) and existing is None and cursor.rowcount == 0
                # CLI 모델 목록 조회가 늦게 성공하면 같은 거래에 model 정보가 뒤늦게 붙을 수 있다.
                # 거래 자체는 중복 삽입하지 않고, 비어 있던 모델 키만 안전하게 보강한다.
                if model and not collided:
                    conn.execute(
                        "UPDATE credit_txn SET model=? WHERE id=? "
                        "AND (model IS NULL OR TRIM(model)='')",
                        (model, transaction_id),
                    )
                # 공간도 같은 규칙으로 보강한다 — 옛 에이전트가 올린 행(NULL)이 뒤늦게 채워지고,
                # 이미 채워진 값은 덮지 않는다(다른 공간 값으로 조용히 바뀌면 진단이 어긋난다).
                if workspace_id and not collided:
                    conn.execute(
                        "UPDATE credit_txn SET workspace_id=? WHERE id=? "
                        "AND (workspace_id IS NULL OR TRIM(workspace_id)='')",
                        (workspace_id, transaction_id),
                    )
                # INSERT OR IGNORE의 0건은 중복일 수도, 설명되지 않은 누락일 수도 있다.
                # 실제 존재를 확인해 신규·중복 모두 입력 건별로 성공을 센다.
                if account_key:
                    saved = _find_account_transaction(conn, account_key, transaction, owner_uid)
                else:
                    saved = conn.execute(
                        "SELECT id FROM credit_txn WHERE id=?", (transaction_id,)
                    ).fetchone()
                stored += int(saved is not None)
            matched_ids = _match_transactions(conn, owner_uid)
            conn.execute("COMMIT")
        except Exception:
            conn.execute("ROLLBACK")
            raise
    return {
        "inserted": inserted,
        "matched": len(matched_ids),
        "matched_ids": matched_ids,
        "stored": stored,
        "rejected": sum(rejection_reasons.values()),
        "rejection_reasons": rejection_reasons,
    }


def _augment(
    start: int,
    edges: dict[int, list[int]],
    by_generation: dict[int, int],
    by_transaction: dict[int, int],
    forbidden_edge: Optional[tuple[int, int]] = None,
) -> bool:
    """반복형 BFS 증가경로. 성공한 경로만 배정을 옮긴다."""
    queue = deque([start])
    parents: dict[int, int] = {}  # 거래를 처음 방문한 생성물
    while queue:
        generation_index = queue.popleft()
        for transaction_index in edges[generation_index]:
            if transaction_index in parents:
                continue
            if forbidden_edge == (generation_index, transaction_index):
                continue
            parents[transaction_index] = generation_index
            assigned = by_transaction.get(transaction_index)
            if assigned is not None:
                queue.append(assigned)
                continue
            # 빈 거래에서 시작점까지 거꾸로 이동하며 경로를 뒤집는다.
            while True:
                generation_index = parents[transaction_index]
                previous = by_generation.get(generation_index)
                by_generation[generation_index] = transaction_index
                by_transaction[transaction_index] = generation_index
                if previous is None:
                    return True
                transaction_index = previous
    return False


def _component_matching(
    generation_indices: list[int],
    transaction_indices: set[int],
    edges: dict[int, list[int]],
    spend_amounts: list[Optional[float]],
) -> tuple[Optional[str], dict[int, int]]:
    """모든 완전 매칭에서 거래 ID까지 같을 때만 연결한다."""
    if (
        len(generation_indices) + len(transaction_indices) > _MAX_COMPONENT_VERTICES
        or sum(len(edges[g]) for g in generation_indices) > _MAX_COMPONENT_EDGES
    ):
        return "limit", {}
    by_generation: dict[int, int] = {}
    by_transaction: dict[int, int] = {}
    for generation_index in generation_indices:
        _augment(generation_index, edges, by_generation, by_transaction)
    if len(by_generation) < len(generation_indices):
        return "incomplete", {}
    for generation_index in generation_indices:
        # 각 검사는 같은 기준 매칭에서 독립적으로 수행한다.
        alternate_generations = by_generation.copy()
        alternate_transactions = by_transaction.copy()
        transaction_index = alternate_generations.pop(generation_index)
        del alternate_transactions[transaction_index]
        if _augment(
            generation_index, edges, alternate_generations, alternate_transactions,
            forbidden_edge=(generation_index, transaction_index),
        ):
            return "ambiguous", {}
    return None, by_generation


def _set_credit_source(conn, generation, source: str) -> bool:
    """보류/해제 상태가 실제 바뀔 때만 저장한다. 견적은 보존한다."""
    if generation["credit_source"] == source and generation["matched"] == 0:
        return False
    cursor = conn.execute(
        "INSERT INTO generation_metrics(gen_id, credit_source, matched) VALUES(?,?,0) "
        "ON CONFLICT(gen_id) DO UPDATE SET credit_source=excluded.credit_source, matched=0 "
        "WHERE generation_metrics.real_credits IS NULL",
        (generation["id"], source),
    )
    if cursor.rowcount != 1:
        raise RuntimeError("Credit component state changed during matching")
    return True


def _model_accepts(transaction, generation_model: Optional[str]) -> bool:
    """검증된 표시명·별칭으로 모델 미상 거래의 후보가 다른 계열로 새지 않게 한다."""
    transaction_model = transaction["model"]
    # 모델을 모르는 생성물은 경쟁 후보로 남긴다. 빼면 알려진 다른 생성물의
    # 거래가 거짓으로 유일해져 금액이 잘못 확정될 수 있다.
    if not generation_model:
        return True
    display_name = str(transaction["display_name"] or "").strip().casefold()
    if not transaction_model and display_name == "nano banana pro":
        return generation_model in _NANO_BANANA_PRO_FAMILY
    if not transaction_model and display_name == "seedream 5.0 pro":
        return generation_model == "seedream_v5_pro"
    if transaction_model in _NANO_BANANA_PRO_FAMILY and generation_model in _NANO_BANANA_PRO_FAMILY:
        return True
    if not transaction_model or not generation_model or transaction_model == generation_model:
        return True
    return (
        (transaction_model, transaction["display_name"]) == _LEGACY_SHOTS_TAG
        and generation_model in _NANO_BANANA_PRO_FAMILY
    )


def _match_transactions(
    conn, owner_uid: Optional[str], *, generation_ids: Optional[set[str]] = None,
) -> list[str]:
    """BEGIN IMMEDIATE 안에서 요소 전체를 확정하거나 보류하고 dirty도 함께 저장한다."""
    # 빈 계정 사이클이 전체 사용자 재평가로 확대되면 안 된다. 신원 없는 기존 호출도
    # 거래 적재는 보존하되, 생성물 배정은 소유자를 확인한 호출에서만 수행한다.
    if not owner_uid or not owner_uid.strip():
        return []
    # 같은 신원(owner·시각·금액·종류·표시명)의 행이 둘 이상인 묶음은 'local'↔실제 별칭이 합쳐지지 못한
    # 것이다 — 그 묶음의 미연결 행은 전부 뺀다(한 거래가 두 생성물에 붙지 않게, 2026-10-02 Codex P1).
    transactions = conn.execute(
        "SELECT t.id, t.credits, t.created_at, t.owner_uid, t.model, t.display_name FROM credit_txn t "
        "WHERE t.action='spend' AND t.matched_gen_id IS NULL AND t.owner_uid=? "
        "AND NOT EXISTS (SELECT 1 FROM credit_txn d WHERE d.owner_uid=t.owner_uid AND d.id<>t.id "
        "AND d.created_at IS t.created_at AND d.credits IS t.credits AND d.action IS t.action "
        "AND d.display_name IS t.display_name) ORDER BY t.id",
        (owner_uid,),
    ).fetchall()
    # 모델/시각/생성기 변경으로 후보가 사라진 생성물도 읽어 오래된 보류를 해제한다.
    # 삭제된 생성물은 기존처럼 제외한다. 일반 dirty로 삭제 전송 표시를 덮으면 안 된다.
    generations = conn.execute(
        "SELECT g.id, g.sort_ts, g.creator_uid, g.model, g.generator, "
        "m.est_credits, m.credit_source, m.matched FROM generation g "
        "LEFT JOIN generation_metrics m ON m.gen_id = g.id "
        "WHERE g.creator_uid=? AND g.deleted_at IS NULL AND m.real_credits IS NULL ORDER BY g.id",
        (owner_uid,),
    ).fetchall()
    order = sorted(
        (i for i, g in enumerate(generations)
         if g["sort_ts"] is not None and g["generator"] not in ("comfy", "kt")),
        key=lambda i: (generations[i]["sort_ts"], generations[i]["id"]),
    )
    generation_timestamps = [generations[i]["sort_ts"] for i in order]
    edges: dict[int, list[int]] = {}
    reverse_edges: dict[int, list[int]] = {}
    transaction_timestamps = [_epoch(row["created_at"]) for row in transactions]
    spend_amounts = [_spend_amount(row["credits"]) for row in transactions]
    for transaction_index, transaction_epoch in enumerate(transaction_timestamps):
        if transaction_epoch is None or spend_amounts[transaction_index] is None:
            continue
        transaction = transactions[transaction_index]
        lower = bisect.bisect_left(generation_timestamps, transaction_epoch - _MATCH_WINDOW)
        upper = bisect.bisect_right(generation_timestamps, transaction_epoch + _MATCH_WINDOW)
        for ordered_index in range(lower, upper):
            generation_index = order[ordered_index]
            generation = generations[generation_index]
            if (
                transaction["owner_uid"] and generation["creator_uid"]
                and transaction["owner_uid"] != generation["creator_uid"]
            ):
                continue
            if not _model_accepts(transaction, generation["model"]):
                continue
            edges.setdefault(generation_index, []).append(transaction_index)
            reverse_edges.setdefault(transaction_index, []).append(generation_index)

    matched_ids: list[str] = []
    dirty_ids: list[str] = []
    visited: set[int] = set()
    for start in sorted(edges):
        if start in visited:
            continue
        visited.add(start)
        queue = deque([start])
        component_generations: list[int] = []
        component_transactions: set[int] = set()
        while queue:
            generation_index = queue.popleft()
            component_generations.append(generation_index)
            for transaction_index in edges[generation_index]:
                if transaction_index in component_transactions:
                    continue
                component_transactions.add(transaction_index)
                for neighbor in reverse_edges[transaction_index]:
                    if neighbor not in visited:
                        visited.add(neighbor)
                        queue.append(neighbor)
        # 대상 제한도 전체 후보 그래프를 읽은 뒤 적용한다. 먼저 잘라내면 다른 생성물과
        # 공유하던 거래가 유일한 것처럼 보여 실제 장부를 잘못 확정할 수 있다.
        if generation_ids is not None and any(
            generations[index]["id"] not in generation_ids for index in component_generations
        ):
            continue
        reason, matching = _component_matching(
            component_generations, component_transactions, edges, spend_amounts,
        )
        if reason is not None:
            for generation_index in component_generations:
                generation = generations[generation_index]
                if _set_credit_source(conn, generation, f"transaction_pending_{reason}"):
                    dirty_ids.append(generation["id"])
            continue
        for generation_index, transaction_index in matching.items():
            generation = generations[generation_index]
            transaction_cursor = conn.execute(
                "UPDATE credit_txn SET matched_gen_id=? WHERE id=? AND matched_gen_id IS NULL",
                (generation["id"], transactions[transaction_index]["id"]),
            )
            if transaction_cursor.rowcount != 1:
                raise RuntimeError("Credit component transaction changed during matching")
            metrics_cursor = conn.execute(
                "INSERT INTO generation_metrics(gen_id, real_credits, credit_source, matched) "
                "VALUES(?,?, 'transaction', 1) "
                "ON CONFLICT(gen_id) DO UPDATE SET "
                "real_credits=excluded.real_credits, credit_source='transaction', matched=1 "
                "WHERE generation_metrics.real_credits IS NULL",
                (generation["id"], spend_amounts[transaction_index]),
            )
            if metrics_cursor.rowcount != 1:
                raise RuntimeError("Credit component generation changed during matching")
            matched_ids.append(generation["id"])
            dirty_ids.append(generation["id"])
    for generation_index, generation in enumerate(generations):
        if generation_ids is not None and generation["id"] not in generation_ids:
            continue
        if generation_index not in edges and generation["credit_source"] in _PENDING_SOURCES:
            source = "estimate" if generation["est_credits"] is not None else "unknown"
            if _set_credit_source(conn, generation, source):
                dirty_ids.append(generation["id"])
    # 오류를 삼키거나 COMMIT 뒤 별도 연결을 열면 장부와 전송 revision이 갈라진다.
    mark_telemetry_dirty_in_connection(conn, dirty_ids)
    return matched_ids


def ledger_totals(
    *,
    workspace_id: Optional[str] = None,
    date_from: Optional[str] = None,
    date_to: Optional[str] = None,
    account_email: Optional[str] = None,
    time_from: Optional[str] = None,
    time_to: Optional[str] = None,
) -> dict[str, Any]:
    """거래 원장 합계 — 사용 · 환불 · 순사용.

    ★생성물 팩트와 **더하지 않는다**. 둘은 대상·시각·견적 포함 여부가 달라 합계가 같을 이유가
     없다(팩트 = 생성물별 실제 또는 견적, 원장 = 실제로 오간 거래). 화면에서도 따로 보여 준다.

    · **환불**: 2026-09-12 에 걷은 970건 중 28건(480크레딧)이 refund 였는데 어디에도 반영되지
      않고 있었다. 환불을 개별 생성물에 잇는 것은 포기했다 — **거래 후보 분석**에서 같은
      (공간·모델·금액) 지출이 창 안에 수십~수백 건이라, 후보가 하나뿐인 환불이 480 중 97(20%)
      이었다(후보가 하나라고 진짜 짝이라는 뜻은 아니다). 총액에서만 빼는 것이 정직하다.
    · **공간**: `workspace_id` 를 주면 그 공간 거래만 센다. 공간이 안 붙은 옛 행은 **섞지 않고**
      `unknown_workspace` 로 따로 보고한다 — 그 돈이 선택한 공간 것이라는 근거가 없다.
    · **기간**: 거래가 일어난 날 기준이고, 팩트와 **같은 경계 규칙**을 쓴다(로컬 자정 이상 ~ 다음날 자정 미만).
      ⚠실서버 시간대가 UTC 라 이 경계는 KST 가 아니다(기존 보류 사항 — 팩트와 함께 옮겨야 한다).
    · **권한**: `account_email` 을 주면 그 계정 거래만. 일반 멤버 범위는 서버가 강제한다.
    · 금액은 **소수 그대로**. 지출 없이 환불만 있는 달이 실재하므로 **순사용이 음수일 수 있다**.
    · `typeof` 로 숫자인 행만 센다 — 손상된 값이 `ABS()` 를 거쳐 0 으로 조용히 섞이지 않게.
    """
    # 조건과 인자를 **쌍으로** 들고 다닌다 — 문자열을 다시 걸러 인자를 맞추면 같은 조건이 둘일 때 깨진다.
    base: list[tuple[str, list[Any]]] = [("typeof(credits) IN ('integer','real')", [])]
    # ★날짜 **범위**는 열을 함수로 감싸지 않는다(2026-09-12). `date(created_at,'localtime')` 은
    #  인덱스를 무력화한다 — 팩트 쪽 실측으로 8.62ms(SCAN) vs 0.04ms(SEARCH), 244배였다.
    #  ★이 패턴을 어제(커밋 35730165) 내가 여기에 새로 넣었다. 팩트와 **같은 경계 규칙**으로 고친다 —
    #  둘이 갈리면 장부와 사용량의 '같은 날' 이 달라진다.
    if date_from:
        base.append(("julianday(created_at) >= julianday(?, 'utc')", [date_from]))
    if date_to:
        base.append(("julianday(created_at) < julianday(?, '+1 day', 'utc')", [date_to]))
    # 시각 경계 — 팩트(`manage_db._agg_where`)와 같은 식. 시간 단위 차트의 '전체 적용'에서 장부만 하루 전체가 되던 것(2026-10-03 L2-1).
    if time_from:
        base.append(("julianday(created_at) >= julianday(datetime(?), 'utc')", [time_from]))
    if time_to:
        base.append(("julianday(created_at) < julianday(datetime(?), '+1 second', 'utc')", [time_to]))
    # ★`None` 만 전체다. 빈 문자열도 제한 조회로 본다 — `if account_email:` 이면 호출자가
    #  빈 이메일을 넘겼을 때 조용히 전체가 열린다(권한이 뚫리는 자리).
    if account_email is not None:
        base.append(("LOWER(TRIM(account_email)) = ?", [str(account_email).strip().lower()]))

    def _collect(conn, extra: Optional[tuple[str, list[Any]]]) -> dict[str, dict[str, float]]:
        parts = base + ([extra] if extra else [])
        rows = conn.execute(
            "SELECT action, COALESCE(SUM(ABS(credits)), 0) AS amount, COUNT(*) AS n "
            "FROM credit_txn WHERE " + " AND ".join(c for c, _ in parts) + " GROUP BY action",
            [v for _, values in parts for v in values],
        ).fetchall()
        return {
            r["action"]: {"amount": float(r["amount"] or 0), "count": int(r["n"] or 0)}
            for r in rows
        }

    with get_connection() as conn:
        _ensure_schema(conn)
        # ★두 집계를 **같은 스냅샷**에서 읽는다. 안 묶으면 그 사이에 다른 적재가 거래의 공간을
        #  NULL→A 로 보강했을 때 'A 도 0, 미상도 0' 이 나온다 — 변경 전후 어느 시점도 아닌 값이다.
        conn.execute("BEGIN")
        try:
            by_action = _collect(conn, ("workspace_id = ?", [workspace_id]) if workspace_id else None)
            unknown = (
                _collect(conn, ("(workspace_id IS NULL OR TRIM(workspace_id) = '')", []))
                if workspace_id
                else None
            )
        finally:
            conn.execute("COMMIT")  # 읽기만 했다 — 쓰기 잠금을 잡지 않는다

    spend = by_action.get("spend", {}).get("amount", 0.0)
    refund = by_action.get("refund", {}).get("amount", 0.0)
    out: dict[str, Any] = {
        "spend": spend,
        "refund": refund,
        "net": spend - refund,
        "spend_count": int(by_action.get("spend", {}).get("count", 0)),
        "refund_count": int(by_action.get("refund", {}).get("count", 0)),
        # grant 는 2026-09-12 실측 970건에 0건이었다. 관측되면 따로 분류한다 — 충전으로 추정하지 않는다.
        "other": {k: v["amount"] for k, v in by_action.items() if k not in ("spend", "refund")},
    }
    if unknown is not None:
        u_spend = unknown.get("spend", {}).get("amount", 0.0)
        u_refund = unknown.get("refund", {}).get("amount", 0.0)
        # ★이 금액이 선택한 공간 것이라는 뜻이 아니다 — '공간을 몰라 위 합계에 못 넣은 거래'다.
        out["unknown_workspace"] = {
            "spend": u_spend,
            "refund": u_refund,
            "count": int(unknown.get("spend", {}).get("count", 0))
            + int(unknown.get("refund", {}).get("count", 0)),
        }
    return out
