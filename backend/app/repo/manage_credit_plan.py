"""크레딧 풀 · 그룹 한도 · 긴급 충전 — 워크스페이스 단위 설정과 대시보드 읽기 모델(Jay 결정 2026-09-10).

힉스필드가 서브 워크스페이스에 매달 충전하고(enterprise 는 이월) 작업자는 User Group 의 한도 안에서 쓴다.
**한도 강제는 힉스필드가 한다** — 여기서는 우리 대시보드가 그 구조를 알고 보여주기·경고만 한다.
힉스필드는 충전·그룹·배정을 알려주지 않으므로(status 에 칸 없음, CLI 명령 없음) 매니저가 손으로 적는다.

저장(모두 content DB 사이드카, `manage_schema._SCHEMA`):
  workspace_credit_plan          워크스페이스당 1행 — note·**topup_day**(매월 충전 기준일 1~31)·revision(낙관적 잠금).
                                 **월 충전액은 저장하지 않는다** — 프로젝트들의 '예산 한도(매월)' 합에서 파생(Jay: 같은 값).
  workspace_credit_group         그룹 — monthly_limit(한도, NULL=∞)·limit_mode(person/group)·limit_period(day/week/month)·
                                 base_start·base_balance(옛 이월 재기준점 — 2026-09-29 부터 동결, 읽지 않는다)
  workspace_credit_group_member  이메일 → 그룹(워크스페이스당 이메일 1개 = 힉스필드 Members 와 같은 키.
                                 팩트 account_email 과 직결되고 uid 위조와 무관)
  workspace_credit_topup         긴급 충전 기록 — day·credits·note (정기 충전 밖의 추가 충전, 손 입력)
  workspace_credit_topup_share   확인한 기간의 추가 몫(수령자와 기간 고정)
  workspace_balance_daily(코어)   에이전트 status 보고 때 하루 한 행(잔액 관측) — 추이 그래프용

달 경계 = 충전 기준일(topup_day): 기준일 15 이면 9/15~10/14 가 '이번 달'. 예산 '매월'(manage_db._period_conditions)·
그룹 기간·풀 카드의 이번 달 사용·긴급 충전 합·월초 잔액이 모두 이 경계를 쓴다. 주 = 월요일 시작, 일 = 그날.
1인당은 직접 할당 또는 그룹 한도에 개인 추가분을 더한다. 그룹 전체는 한도와 추가분, 잔여를 함께 쓴다.
기간 사용량은 CreditUsageSnapshot의 API/facts 판정을 공유한다. facts 대체는 삭제분(tombstone)·
실제 0·NULL일 때만 견적을 쓰는 기존 SQL을 보존한다. workspace_email_usage는 used_all의 기존 팩트 경로다.
"""
from __future__ import annotations

import json
import re
import uuid
from calendar import monthrange
from datetime import date, datetime, timedelta, timezone
from typing import Any, Optional

from ..db import get_connection
from ..emailnorm import norm_email
from . import manage_credit_receipt as receipt
from . import manage_credit_topup as topup
from ._common import _email_localpart
from .console_guard import managed_sub
from .event_journal import _edit_conflict_detail, _record_audit_event, account_target, safe_identity
from .manage_schema import _ensure_schema

_CLIENT_ID_RE = re.compile(r"[0-9a-f]{32}")  # 클라이언트가 새 그룹·충전 기록에 미리 붙이는 id(uuid hex) 형식
_DAY_RE = re.compile(r"\d{4}-\d{2}-\d{2}")
_PERIODS = ("day", "week", "month")
# 그룹이 쓸 수 있는 모델(**허용 목록** — 적힌 것만 쓴다). 값은 CLI job_type 문자열.
# ★**빈 목록 = 제한 없음(전부 사용)**. 그래야 그룹을 새로 만들거나 옛 그룹이 그대로 있을 때 아무도 못 만드는 일이 없다.
# 힉스필드 관리 화면은 반대로 'Restricted Models'(차단 목록)다 — Jay 2026-09-11: 화면에서 헷갈리니 우리는 허용 목록으로 간다.
# 힉스필드 CLI·개발자 API 는 워크스페이스별 모델 권한을 돌려주지 않아(2026-09-11 실측) 매니저가 손으로 적는다.
# 강제는 힉스필드가 하고 우리 앱은 목록에서 숨기고 제출을 막는다(안내용). 모르는 id 도 저장한다(미래 모델·구버전 앱).
_MODEL_ID_RE = re.compile(r"[a-z0-9_]{1,64}")
_MAX_ALLOWED_MODELS = 64
_GROUP_COLOR_RE = re.compile(r"#[0-9a-fA-F]{6}")


def normalize_allowed_models(values: Any) -> list[str]:
    """사용 모델 목록 정규화 — strip·소문자·빈 값 제거·중복 제거(첫 등장 순서) 뒤 형식·개수 검사. 위반은 ValueError(→400)."""
    if values is None:
        return []
    if not isinstance(values, (list, tuple)):
        raise ValueError("사용 모델 목록 형식이 올바르지 않습니다")
    out: list[str] = []
    seen: set[str] = set()
    for raw in values:
        if not isinstance(raw, str):
            raise ValueError("사용 모델 id 는 문자열이어야 합니다")
        model = raw.strip().lower()
        if not model or model in seen:
            continue
        if not _MODEL_ID_RE.fullmatch(model):
            raise ValueError(f"사용 모델 id 형식이 올바르지 않습니다: {raw.strip()[:80]}")
        seen.add(model)
        out.append(model)
    if len(out) > _MAX_ALLOWED_MODELS:
        raise ValueError(f"사용 모델은 {_MAX_ALLOWED_MODELS}개까지입니다")
    return out


def normalize_group_color(value: Any) -> Optional[str]:
    """그룹 표시색 정규화. 빈 문자열은 기본색(NULL), 형식 위반은 ValueError(→400)."""
    text = str(value or "").strip().lower()
    if not text:
        return None
    if not _GROUP_COLOR_RE.fullmatch(text):
        raise ValueError("그룹 색상은 #rrggbb 형식이어야 합니다")
    return text


def _parse_allowed(raw: Any) -> list[str]:
    """DB 의 JSON 문자열 → 목록. 깨진 값은 빈 목록(읽기는 관대하게, 쓰기는 normalize 로 엄격하게)."""
    if not raw:
        return []
    try:
        data = json.loads(raw) if isinstance(raw, str) else raw
    except ValueError:
        return []
    if not isinstance(data, list):
        return []
    return [m for m in data if isinstance(m, str) and m]

Usage = dict[tuple[str, str], dict[str, Any]]  # {(day 'YYYY-MM-DD', email): {credits, count, unknown}}


def day_ms(day: str) -> int:
    return int(datetime.fromisoformat(day).replace(tzinfo=timezone(timedelta(hours=9))).timestamp() * 1000)


def after_day(day: str) -> str:
    return (_d(day) + timedelta(days=1)).isoformat()


def usage_snapshot(conn, workspace_id, today, groups, anchor):
    from .hf_org_usage import CreditUsageSnapshot
    start = _day_from_for(groups, today, anchor)
    periods = {'month', *(_group_period(g) for g in groups)}
    end = max(period_end(today, p, anchor) for p in periods)
    ranges = [(day_ms(period_start(today, p, anchor)), day_ms(after_day(period_end(today, p, anchor))))
              for p in periods]
    return CreditUsageSnapshot(conn, [workspace_id], day_ms(start), day_ms(after_day(end)), ranges=list(set(ranges)))


def combine_usage(parts: list[dict]) -> dict[str, Any]:
    """Add before display rounding; expose each observation's own range and basis."""
    keys = ('used_real', 'used_estimated', 'used', 'estimated_count', 'unknown_count', 'generation_count',
            'refunded', 'failed_count', 'fully_refunded_count', 'failed_refunded_count',
            'overdue_pending_count', 'pending_count')
    bases = {p['basis'] for p in parts}
    result = {k: sum(p.get(k) or 0 for p in parts) for k in keys}
    result.update(basis=next(iter(bases)) if len(bases) == 1 else 'mixed' if bases else 'facts',
                  basis_reason=next((p['basis_reason'] for p in parts if p.get('basis_reason')), None),
                  fallback_count=sum(p['basis'] == 'facts' for p in parts),
                  components=[usage_metadata(p) for p in parts])
    if result['basis'] == 'api':
        result['used_real'] = sum(round(p['used_real'] * 100) for p in parts) / 100
        result['refunded'] = sum(round(p['refunded'] * 100) for p in parts) / 100
        result['used'] = result['used_real'] + result['used_estimated']
    for key in ('as_of_ms','content_read_at_ms','manage_read_at_ms','coverage_end_ms','collected_at_ms'):
        values = [p.get(key) for p in parts]
        result[key] = min(values) if values and all(v is not None for v in values) else None
    if result['basis'] != 'api':
        for key in ('refunded','failed_count','fully_refunded_count','failed_refunded_count'):
            result[key] = None
    result['rows'] = [r for p in parts for r in p.get('rows', [])] if result['basis'] == 'api' else []
    sources = {}
    for p in parts:
        for source in p.get('sources', []):
            sources[source['source']] = sources.get(source['source'], 0) + round(source['net']*100)
    result['sources'] = [dict(source=k, net=v/100) for k,v in sorted(sources.items())] if result['basis'] == 'api' else []
    return result


def usage_metadata(value):
    keys = ('basis','basis_reason','as_of_ms','coverage_end_ms','collected_at_ms','content_read_at_ms',
            'manage_read_at_ms','period_start_ms','period_end_ms','fallback_count')
    return {k: value[k] for k in keys if k in value}


def range_usage(snapshot, workspace_id, emails, start, end):
    first, last = day_ms(start), day_ms(after_day(end))
    if emails is None:
        return snapshot.total(workspace_id, None, first, last)
    parts = [snapshot.total(workspace_id, email, first, last) for email in sorted(emails)]
    result = combine_usage(parts)
    result.update(period_start_ms=first, period_end_ms=last)
    return result


class CreditPlanConflict(Exception):
    """다른 곳에서 먼저 저장됨(revision 불일치) — 라우터가 409 로 바꾼다."""

    def __init__(self, expected_revision: int):
        self.expected_revision = expected_revision
        super().__init__(f"credit plan revision {expected_revision} is stale")


# ── 달력 ──────────────────────────────────────────────────────────────────────
def today_local() -> str:
    """그룹 기간과 충전 확인일은 사용량 조회와 같은 KST 기준이다."""
    return datetime.now(timezone(timedelta(hours=9))).date().isoformat()


def current_month() -> str:
    return today_local()[:7]


def _d(day: str) -> date:
    return date.fromisoformat(day)


def _clamp_anchor(anchor: Any) -> int:
    try:
        value = int(anchor or 1)
    except (TypeError, ValueError):
        return 1
    return value if 1 <= value <= 31 else 1


def _month_anchor(year: int, month: int, anchor: int) -> date:
    """그 달의 충전일. 29~31일이 없으면 그 달 마지막 날을 쓴다."""
    return date(year, month, min(_clamp_anchor(anchor), monthrange(year, month)[1]))


def period_start(day: str, period: str, anchor: int = 1) -> str:
    """day 가 속한 기간의 시작일 — day 그날 / week 월요일 / month 이번 '충전 달'의 기준일
    (anchor=15 면 9/14 → 8/15, 9/15 → 9/15)."""
    d = _d(day)
    if period == "week":
        return (d - timedelta(days=d.weekday())).isoformat()
    if period == "month":
        a = _clamp_anchor(anchor)
        current = _month_anchor(d.year, d.month, a)
        if d >= current:
            return current.isoformat()
        prev = d.replace(day=1) - timedelta(days=1)
        return _month_anchor(prev.year, prev.month, a).isoformat()
    return d.isoformat()


def period_end(day: str, period: str, anchor: int = 1) -> str:
    """day 가 속한 기간의 마지막 날(포함)."""
    start = _d(period_start(day, period, anchor))
    if period == "day":
        return start.isoformat()
    if period == "week":
        return (start + timedelta(days=6)).isoformat()
    next_month = (start.replace(day=1) + timedelta(days=32)).replace(day=1)
    nxt = _month_anchor(next_month.year, next_month.month, anchor)
    return (nxt - timedelta(days=1)).isoformat()


# ── 팩트 사용량 ───────────────────────────────────────────────────────────────
def _usage_index(workspace_id: str, day_from: str) -> Usage:
    """{(day, email): {credits, count, unknown}} — 팩트 한 스냅샷(지연 import: manage_db 는 다른 DB)."""
    from .. import manage_db

    rows = manage_db.workspace_email_usage(workspace_id, day_from)
    return {(r["day"], r["email"]): r for r in rows}


def _shown(value: float) -> float:
    """화면·API 로 나가는 크레딧 — 소수 **둘째 자리**까지 보여 준다.

    ★정수 반올림을 쓰지 않는다(2026-09-11). 실측 최소 단위가 0.12 라 `round()` 로는
     0.12 짜리 5건(0.6)이 1 로 부풀고 한 건은 0 으로 사라진다. 둘째 자리까지 남기면
     정확하면서 부동소수 잡음(0.30000000000000004)도 화면에 안 나온다.
    **저장값에는 쓰지 않는다** — DB 로 가는 base_balance·carry 는 원래 정밀도 그대로 둔다."""
    return round(float(value), 2)


def _group_period(group: dict[str, Any]) -> str:
    period = str(group.get("limit_period") or "month")
    return period if period in _PERIODS else "month"


# ── 저장소 읽기 ───────────────────────────────────────────────────────────────
def _load(
    conn, workspace_id: str
) -> tuple[Optional[dict], list[dict], dict[str, set[str]], list[dict], dict[str, Optional[float]]]:
    """(plan 행, 그룹 행 목록(정렬), {group_id: 이메일 집합}, 긴급 충전 기록(최근순), {이메일: 사람별 몫}).

    ★사람별 몫(`quota`)도 함께 읽는다 — 저장할 때 **본문에 없는 몫을 그대로 되넣기 위해**서다.
     배정은 저장 때 통째로 지우고 다시 넣으므로(아래 `save_settings`), 읽어 두지 않으면 그룹 색 한 칸만
     바꿔도 모든 사람의 몫이 조용히 사라진다(Codex 적대적 검토 2026-09-23 치명 ②)."""
    plan_row = conn.execute(
        "SELECT * FROM workspace_credit_plan WHERE workspace_id=?", (workspace_id,)
    ).fetchone()
    groups = [
        dict(r)
        for r in conn.execute(
            "SELECT * FROM workspace_credit_group WHERE workspace_id=? ORDER BY sort_order, created_at, name",
            (workspace_id,),
        ).fetchall()
    ]
    for g in groups:  # 옛 행(달 단위 base_month 만 있음) 호환 — 그 달 1일을 기준일로
        if not g.get("base_start"):
            g["base_start"] = f"{g.get('base_month') or current_month()}-01"
        g["allowed_models"] = _parse_allowed(g.get("allowed_models"))
    members: dict[str, set[str]] = {g["id"]: set() for g in groups}
    quotas: dict[str, Optional[float]] = {}
    for r in conn.execute(
        "SELECT account_email, group_id, quota FROM workspace_credit_group_member WHERE workspace_id=?",
        (workspace_id,),
    ).fetchall():
        members.setdefault(r["group_id"], set()).add(r["account_email"])
        if r["quota"] is not None:
            quotas[r["account_email"]] = float(r["quota"])
    topups = [
        dict(r)
        for r in conn.execute(
            "SELECT id, day, credits, note, created_at FROM workspace_credit_topup WHERE workspace_id=? "
            "ORDER BY day DESC, created_at DESC",
            (workspace_id,),
        ).fetchall()
    ]
    return (dict(plan_row) if plan_row else None), groups, members, topups, quotas


def _plan_anchor(plan: Optional[dict]) -> int:
    return _clamp_anchor(plan.get("topup_day") if plan else 1)


def _plan_auto(plan: Optional[dict]) -> bool:
    """정기 충전 방식 — 자동(기본·옛 행)이면 True. 수동이면 매월 반복 충전이 없어 예정표에서 빠진다."""
    value = plan.get("recurring_auto") if plan else None
    return True if value is None else bool(value)


def _plan_period(plan: Optional[dict]) -> str:
    """자동 충전 주기 — month(기본·옛 행)/week/day. 깨진 값은 month."""
    value = str((plan or {}).get("recurring_period") or "month")
    return value if value in _PERIODS else "month"


def _plan_recurring(plan: Optional[dict]) -> Optional[float]:
    """정기 충전 손 입력(없으면 None = 프로젝트 '매월 예산' 합에서 파생). 깨진 값은 파생으로 폴백."""
    if not plan:
        return None
    try:
        value = plan.get("recurring_topup")
        return None if value is None else float(value)
    except (TypeError, ValueError):
        return None


def _alloc_window(today: str, period: str, anchor: Optional[str], topup_day: int) -> tuple[str, str]:
    """이번 할당 주기(시작, 끝) — month=충전일(topup_day) 달력 · week=기준 날짜의 요일부터 7일 · day=그날.
    주 단위인데 기준 날짜가 없으면(옛 행) 달 단위로 본다."""
    if period == "week" and anchor:
        t, a = _d(today), _d(anchor)
        start = a + timedelta(days=7 * ((t - a).days // 7))  # 기준 날짜가 미래여도 같은 요일 격자(내림 나눗셈)
        return start.isoformat(), (start + timedelta(days=6)).isoformat()
    if period == "day":
        return today, today
    return period_start(today, "month", topup_day), period_end(today, "month", topup_day)


def _monthly_budget(conn, workspace_id: str) -> Optional[int]:
    """월 충전액 = 이 워크스페이스 프로젝트들의 '예산 한도(주기=매월)' 합. 매월 예산이 하나도 없으면 None.
    (Jay: 예산 한도와 월 충전은 같은 값 — 칸 하나만 두고 파생한다. 하루·한 주 주기는 안 센다.)
    ★서브스페이스 전환 뒤 연결된 콘솔 서브는 파생하지 않는다 — 서브스페이스에 적힌 정기 크레딧만 쓴다(설계 §13 합의안)."""
    if managed_sub(conn, workspace_id):
        return None
    return project_budget_sum(conn, workspace_id)


def project_budget_sum(conn, workspace_id: str) -> Optional[int]:
    """프로젝트 '매월 예산' 합(파생 원천) — 서브스페이스 1회 옮기기도 이 값을 쓴다."""
    row = conn.execute(
        "SELECT SUM(pp.budget_credits) AS total, COUNT(pp.budget_credits) AS n FROM project_planning pp "
        "JOIN project p ON p.id=pp.project_id "
        "WHERE p.workspace_id=? AND p.archived=0 AND pp.budget_period='month' AND pp.budget_credits IS NOT NULL",
        (workspace_id,),
    ).fetchone()
    if not row or not row["n"]:
        return None
    return int(row["total"] or 0)


def _day_from_for(groups: list[dict], today: str, anchor: int) -> str:
    """팩트를 읽을 시작일 — 각 그룹의 이번 기간 시작과 이번 충전 달 시작 중 가장 이른 날
    (주 단위 그룹의 월요일이 충전 달 시작보다 앞설 수 있다. 미배정 '이번 달' 합에도 필요)."""
    return min([period_start(today, _group_period(g), anchor) for g in groups] + [period_start(today, "month", anchor)])


def _workspace_row(conn, workspace_id: str) -> Optional[dict]:
    row = conn.execute(
        "SELECT id, name, credits, last_seen_at FROM workspace_registry WHERE id=?", (workspace_id,)
    ).fetchone()
    return dict(row) if row else None


def _topup_summary(topups: list[dict], cycle_start: str, cycle_end: str) -> dict[str, Any]:
    mine = [t for t in topups if cycle_start <= str(t["day"]) <= cycle_end]
    return {"count": len(mine), "credits": int(sum(int(t["credits"] or 0) for t in mine))}


def _valid_quota(value: Any) -> Optional[float]:
    """사람별 몫 입력 검증 — 유한한 0 이상 숫자만. None 은 '자동'(그대로 통과). 위반은 ValueError(→400).
    크레딧은 소수라 정수로 깎지 않는다(bool 은 int 의 하위형이라 따로 막는다)."""
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError("개인 몫은 숫자여야 합니다")
    number = float(value)
    if not (number >= 0) or number in (float("inf"), float("-inf")):
        raise ValueError("개인 몫은 0 이상이어야 합니다")
    return number


def _limit_mode(group):
    return group["limit_mode"] if group and group["monthly_limit"] is not None else None


def _group_quota(group, emails, quotas, boosts: topup.Boosts):
    limit = group.get("monthly_limit")
    if _limit_mode(group) == "group":
        boost = boosts.shared.get(group["id"], 0) / 100
        return {"quota_fixed": 0, "quota_auto": limit, "quota_total": limit + boost,
                "quota_boost": boost, "quota_over": False}
    fixed = [q for e in emails if (q := quotas.get(e)) is not None]
    fixed_sum = float(sum(fixed))
    boost = sum(boosts.people.get(e, 0) for e in emails) / 100
    total = None if limit is None else fixed_sum + limit * (len(emails) - len(fixed)) + boost
    return {"quota_fixed": fixed_sum, "quota_auto": limit, "quota_total": total,
            "quota_boost": boost, "quota_over": False}


def _shown_group(summary):
    out = dict(summary)
    for key in ("quota_fixed", "quota_auto", "quota_total", "quota_boost", "used_month", "used_period", "remaining"):
        if out[key] is not None:
            out[key] = _shown(out[key])
    return out


def _member_quota(
    email: str, group: Optional[dict], emails: set[str], quotas: dict[str, Optional[float]]
) -> tuple[Optional[float], str]:
    """(내 몫, 근거) — 근거는 manual(덮어씀) · auto(그룹 인당 한도) · none(무제한이라 몫 없음).
    emails 는 호출 쪽 서명을 지키려고 받는다(인당 규칙에서는 인원이 몫에 영향을 주지 않는다)."""
    if group is None:
        return None, "none"
    own = quotas.get(email)
    if own is not None:
        return own, "manual"
    limit = group.get("monthly_limit")
    return (None, "none") if limit is None else (float(limit), "auto")


def _share_windows(groups, members, quotas, today, anchor) -> topup.Windows:
    """확정된 추가분은 표시 여부와 무관하다. 공유 기간은 빈 그룹에도 남는다."""
    windows = topup.Windows()
    for group in groups:
        gid, period = group["id"], _group_period(group)
        window = (gid, period, period_start(today, period, anchor), period_end(today, period, anchor))
        if _limit_mode(group) == "group":
            windows.shared[gid] = window
            continue
        emails = members.get(gid, set())
        for email in emails:
            base, _ = _member_quota(email, group, emails, quotas)
            if base is not None and 0 <= base < float("inf"):
                windows.people[email] = window
    return windows


def _recipients(conn, workspace_id, groups, members, windows, *, include_records=False) -> topup.Recipients:
    excluded = topup.system_emails() | _hidden_emails(conn, workspace_id)
    excluded.update(r[0] for r in conn.execute("SELECT email FROM account WHERE hidden=1"))

    def valid(email):
        return email not in excluded and email == norm_email(email) and re.fullmatch(r"[^@\s]+@[^@\s]+", email)

    recipients = topup.Recipients()
    for group in groups:
        gid = group["id"]
        eligible = {e for e in members.get(gid, set()) if valid(e)
                    and (gid in windows.shared or e in windows.people)}
        if group["monthly_limit"] is not None:
            recipients.groups[gid] = eligible
        elif include_records:
            recipients.record_groups.add(gid)
        if gid not in windows.shared:
            recipients.people.update(eligible)
    if include_records:
        # 설정의 편집 명단만 사용한다. 관리 표가 프로젝트에서 보강한 계정은 제외한다.
        assigned = {e: gid for gid, emails in members.items() for e in emails}
        for (email,) in conn.execute(
            "SELECT account_email FROM workspace_member WHERE workspace_id=? UNION "
            "SELECT account_email FROM workspace_hf_member WHERE workspace_id=?", (workspace_id, workspace_id),
        ):
            assigned.setdefault(email, "")
        recipients.record_people = {e: gid for e, gid in assigned.items() if valid(e) and e not in recipients.people}
    return recipients


def _personal_quota(email, group, emails, quotas, boosts):
    base, source = _member_quota(email, group, emails, quotas)
    boost = boosts.people.get(email, 0) / 100
    quota = None if base is None else base + boost
    return base, boost, quota, source


def _effective_quota(email, group, emails, quotas, boosts, summary, used):
    if _limit_mode(group) == "group":
        return summary["quota_auto"], summary["quota_boost"], summary["quota_total"], "auto", summary["remaining"]
    base, boost, quota, source = _personal_quota(email, group, emails, quotas, boosts)
    return base, boost, quota, source, None if quota is None else quota - used


def _group_summary(
    group: dict, emails: set[str], usage, today: str, anchor: int,
    quotas: dict[str, Optional[float]], boosts: topup.Boosts,
) -> dict[str, Any]:
    """그룹 한 줄 — 이번 기간 사용(used_period)·이번 충전 달 사용(used_month)·남은 양(몫 합계 − 이번 기간 사용,
    이월 없음)·미상·몫."""
    period = _group_period(group)
    cur_start = period_start(today, period, anchor)
    month_usage = range_usage(usage, usage.workspace_ids[0], emails, period_start(today, "month", anchor), period_end(today, "month", anchor))
    period_usage = month_usage if period == "month" else range_usage(
        usage, usage.workspace_ids[0], emails, cur_start, period_end(today, period, anchor))
    used_month, unknown_month = month_usage['used'], month_usage['unknown_count']
    used_period, unknown_period = period_usage['used'], period_usage['unknown_count']
    quota = _group_quota(group, emails, quotas, boosts)
    remaining = None if quota["quota_total"] is None else quota["quota_total"] - used_period
    unknown_since = unknown_period  # 옛 키 이름(unknown_since_base) 유지 — 이제 '이번 기간' 미상이다
    return {
        **quota,
        "limit_mode": group["limit_mode"],
        "id": group["id"],
        "name": group["name"],
        "monthly_limit": group.get("monthly_limit"),
        "limit_period": period,
        "base_start": group.get("base_start"),
        "base_balance": group.get("base_balance"),
        "member_count": len(emails),
        "used_month": used_month,
        "unknown_month": unknown_month,
        "month_usage": usage_metadata(month_usage),
        "period_usage": usage_metadata(period_usage),
        "used_period": used_period,
        "unknown_period": unknown_period,
        "remaining": remaining,
        "unknown_since_base": unknown_since,
        "estimated": unknown_since > 0,
        "allowed_models": list(group.get("allowed_models") or []),
        "color": group.get("color"),
    }


# ── 설정(매니저) ───────────────────────────────────────────────────────────────
def get_settings(workspace_id: str, *, extra_usage_emails=(), include_receipts=False) -> dict[str, Any]:
    """프로젝트 설정 창용 — 플랜·그룹(현재 남은 양 포함)·멤버(이메일 기준, 접근 불가·과거 배정도 포함)·긴급 충전 기록."""
    with get_connection() as conn:
        _ensure_schema(conn)
        conn.execute("BEGIN")
        return _get_settings(conn, workspace_id, extra_usage_emails=extra_usage_emails, include_receipts=include_receipts)


def settings_conflict_detail(workspace_id: str, expected_revision: int) -> dict[str, Any]:
    with get_connection() as conn:
        _ensure_schema(conn)
        conn.execute("BEGIN")
        latest = _get_settings(conn, workspace_id)
        return _edit_conflict_detail(
            conn, latest=latest, latest_revision=latest["plan"]["revision"], expected_revision=expected_revision,
            action="workspace.credit_plan_changed", target_type="workspace_credit_plan", target_id=workspace_id,
        )


def _hf_members(conn, workspace_id: str) -> dict[str, dict]:
    return {r["account_email"]: dict(r) for r in conn.execute(
        "SELECT h.*, COALESCE(NULLIF(c.name,''), NULLIF(a.name,'')) AS name "
        "FROM workspace_hf_member h LEFT JOIN account a ON a.email=h.account_email "
        "LEFT JOIN creator c ON c.uid=a.creator_uid WHERE h.workspace_id=? ORDER BY h.account_email",
        (workspace_id,),
    )}


def _get_settings(conn, workspace_id: str, *, extra_usage_emails=(), include_receipts=False, found=None) -> dict[str, Any]:
    """All editable fields share the caller's snapshot; usage lives in a separate DB."""
    today = today_local()
    plan, groups, members, topups, quotas = _load(conn, workspace_id)
    monthly_topup = _monthly_budget(conn, workspace_id)
    rows = conn.execute(
        "SELECT m.account_email AS email, m.is_available, m.user_role, "
        "COALESCE(NULLIF(c.name,''), NULLIF(a.name,'')) AS name "
        "FROM workspace_member m "
        "LEFT JOIN account a ON a.email=m.account_email "
        "LEFT JOIN creator c ON c.uid=COALESCE(m.creator_uid, a.creator_uid) "
        "WHERE m.workspace_id=? ORDER BY m.is_available DESC, name COLLATE NOCASE, m.account_email",
        (workspace_id,),
    ).fetchall()
    anchor = _plan_anchor(plan)
    recurring = _plan_recurring(plan)
    cycle_start = period_start(today, "month", anchor)
    windows = _share_windows(groups, members, quotas, today, anchor)
    include_receipts = include_receipts and receipt.active_sub(conn, workspace_id)
    recipients = _recipients(conn, workspace_id, groups, members, windows, include_records=include_receipts)
    boosts, uses = topup.read_shares(conn, workspace_id, windows, today)
    usage = usage_snapshot(conn, workspace_id, today, groups, anchor)
    summaries = {g["id"]: _group_summary(g, members[g["id"]], usage, today, anchor, quotas, boosts)
                 for g in groups}
    assigned: dict[str, str] = {}
    for gid, emails in members.items():
        for email in emails:
            assigned[email] = gid
    group_by_id = {g["id"]: g for g in groups}
    hf = _hf_members(conn, workspace_id)
    reported_names = {r["email"]: r["name"] for r in rows}
    hidden = {email for email, row in hf.items() if row["hidden_at"] is not None}

    def _member_row(email: str, name: Optional[str], role: Optional[str], available: bool) -> dict[str, Any]:
        gid = assigned.get(email)
        group = group_by_id.get(gid) if gid else None
        period = _group_period(group) if group else "month"
        personal = range_usage(usage, workspace_id, {email}, period_start(today, period, anchor), period_end(today, period, anchor))
        used, unknown = personal['used'], personal['unknown_count']
        month = personal if period == "month" else range_usage(
            usage, workspace_id, {email}, period_start(today, "month", anchor), period_end(today, "month", anchor))
        base, boost, effective, source, remaining = _effective_quota(
            email, group, members.get(gid, set()), quotas, boosts, summaries.get(gid), used)
        return {
            "email": email,
            "limit_mode": _limit_mode(group),
            "topup_eligible": email in recipients.people,
            "name": name or _email_localpart(email),
            "workspace_role": role,
            "hf_role": hf.get(email, {}).get("hf_role"),
            "hf_status": hf.get(email, {}).get("hf_status"),
            "is_available": available,
            "group_id": gid,
            "quota": quotas.get(email),  # 손으로 덮어쓴 값(없으면 null = 자동)
            "quota_base": None if base is None else _shown(base),
            "quota_boost": _shown(boost),
            "quota_effective": None if effective is None else _shown(effective),
            "quota_source": source,
            "used_period": _shown(used),
            "usage": {**usage_metadata(personal), "credits": _shown(used), "count": personal['generation_count'],
                      "unknown": unknown, "used_estimated": _shown(personal['used_estimated']),
                      "estimated_count": personal['estimated_count'],
                      "used_month": _shown(month['used'])},  # 그룹 기간과 상관없이 늘 이번 달 — 표 요약의 '이번 달 사용'
            "unknown_period": unknown,
            "remaining": None if remaining is None else _shown(remaining),
        }

    member_list: list[dict[str, Any]] = []
    for r in rows:
        email = r["email"]
        if email not in hidden:
            member_list.append(_member_row(email, r["name"], r["user_role"], bool(r["is_available"])))
    # 보고 전 배정·무그룹·초대 대기도 편집 명단에 한 번만 싣는다.
    for email in sorted((assigned.keys() | hf.keys()) - reported_names.keys() - hidden):
        member_list.append(_member_row(email, hf.get(email, {}).get("name"), None, False))
    account_usage = {}
    if extra_usage_emails:
        # Extra table rows share this snapshot without entering the editable member register.
        listed = {m['email'] for m in member_list}
        account_usage = {email: _member_row(email, None, None, False)['usage']
                         for email in extra_usage_emails if email not in listed}
    result = {
        **({'account_usage': account_usage} if extra_usage_emails else {}),
        "workspace_id": workspace_id,
        "month": today[:7],
        "today": today,
        "cycle_start": cycle_start,
        "cycle_end": period_end(today, "month", anchor),
        "plan": {
            # 정기 충전 = 손 입력이 있으면 그 값, 없으면 프로젝트 '예산 한도(매월)' 합에서 파생(Jay 2026-09-23).
            "monthly_topup": recurring if recurring is not None else monthly_topup,
            "monthly_topup_source": "manual" if recurring is not None else ("derived" if monthly_topup is not None else "none"),
            "recurring_topup": recurring,  # 손 입력 원본(null = 파생)
            "derived_topup": monthly_topup,  # 손 입력을 지웠을 때 돌아갈 값
            "recurring_auto": _plan_auto(plan),  # 충전 방식(True=자동 · False=수동)
            "recurring_period": _plan_period(plan),  # 자동 충전 주기 month/week/day
            "recurring_anchor": plan.get("recurring_anchor") if plan else None,  # 주=그 요일 · 일=그날부터
            "topup_day": anchor,
            "note": plan["note"] if plan else None,
            "revision": int(plan["revision"]) if plan else 0,
            "updated_at": plan["updated_at"] if plan else None,
            "updated_by": plan["updated_by"] if plan else None,
        },
        "groups": [{**_shown_group(s), "topup_recipients": len(recipients.groups.get(gid, ()))}
                   for gid, s in summaries.items()],
        "members": member_list,
        "hf_synced_at": max((r["seen_at"] for r in hf.values() if r["seen_at"]), default=None),
        "hidden_members": [
            {"email": email, "name": reported_names.get(email) or hf[email]["name"] or _email_localpart(email),
             "last_group": hf[email]["hf_group"], "hidden_at": hf[email]["hidden_at"]}
            for email in sorted(hidden)
        ],
        "topup_use_version": 2,
        "topups": [
            {"id": t["id"], "day": t["day"], "credits": int(t["credits"]), "note": t["note"],
             "use": uses.get(t["id"], {"kind": "workspace", "shared": False,
                                       "recipient_count": 0, "active_count": 0})}
            for t in topups
        ],
    }
    if include_receipts:
        for member in member_list:
            member["topup_record_only"] = member["email"] in recipients.record_people
        for group in result["groups"]:
            group["topup_record_only"] = group["id"] in recipients.record_groups
        if found is None:
            found = receipt.observations(conn, workspace_id)
        result.update(receipt_version=1, receipts=receipt.read(conn, workspace_id, topups, found))
    return result


def _prepare_topups(topups: list[dict[str, Any]], existing_ids: set[str]) -> list[tuple[str, str, int, Optional[str]]]:
    """긴급 충전 입력 검증 → (id, day, credits, note). day 는 YYYY-MM-DD, credits 는 양의 정수."""
    out: list[tuple[str, str, int, Optional[str]]] = []
    seen: set[str] = set()
    for t in topups:
        if "use" in t:
            raise ValueError("용도 지정은 단건 편집을 이용해 주세요")
        day = str(t.get("day") or "").strip()
        try:
            valid = bool(_DAY_RE.fullmatch(day)) and _d(day).isoformat() == day
        except ValueError:
            valid = False
        if not valid:
            raise ValueError(f"충전 날짜가 올바르지 않습니다: {day or '없음'} (YYYY-MM-DD)")
        try:
            credits = int(t.get("credits"))
        except (TypeError, ValueError):
            raise ValueError("충전 크레딧은 정수로 적어 주세요") from None
        if credits <= 0:
            raise ValueError("충전 크레딧은 0 보다 커야 합니다")
        tid = str(t.get("id") or "").strip()
        if tid and tid not in existing_ids and not _CLIENT_ID_RE.fullmatch(tid):
            raise ValueError("충전 기록 id 형식이 올바르지 않습니다")
        if not tid:
            tid = uuid.uuid4().hex
        if tid in seen:
            raise ValueError("충전 기록 id 가 겹칩니다")
        seen.add(tid)
        note = str(t.get("note") or "").strip() or None
        out.append((tid, day, credits, note))
    return out


KEEP: Any = object()
"""'키가 안 왔다' 를 뜻하는 표식 — `None`(명시적 지우기)과 구분해야 하는 자리에서만 쓴다.
Pydantic 은 생략과 `null` 을 둘 다 `None` 으로 주므로 라우터가 `model_fields_set` 으로 갈라
이 표식을 넘긴다(Codex 적대적 검토 2026-09-23 치명 ①)."""


def save_settings(
    workspace_id: str,
    *,
    revision: int,
    note: Optional[str],
    groups: Optional[list[dict[str, Any]]],
    members: Optional[list[dict[str, Any]]] = None,
    topups: Optional[list[dict[str, Any]]] = None,
    topup_day: Optional[int] = None,
    recurring_topup: Any = KEEP,
    actor_uid: Optional[str] = None,
    recurring_auto: Any = KEEP,
    recurring_period: Any = KEEP,
    recurring_anchor: Any = KEEP,
) -> dict[str, Any]:
    """전체 저장(한 트랜잭션). revision 이 현재와 다르면 CreditPlanConflict(409).

    topup_day: 매월 충전 기준일(1~31) · None 이면 그대로. 없는 날짜는 월말로 맞춘다(바뀌면 매월 그룹의 '이번 기간'도 옮겨진다).
    groups=None 이면 그룹·배정은 **그대로 두고** 긴급 충전 기록(topups)·note·topup_day 만 바꾼다(설정 창의 줄 단위 저장 —
    편집 중인 그룹 초안을 건드리지 않게). members 는 groups 와 함께일 때만 뜻이 있다.
    groups: [{id?, name, monthly_limit|None, limit_mode?, limit_period?, remaining_override?(무시), allowed_models?, color?}] — 목록에 없는 기존 그룹은 삭제(배정도 삭제).
    allowed_models: 그룹이 쓸 수 있는 모델(job_type 목록, **빈 목록=제한 없음**). **키가 없으면(None) 기존 그룹은 기존값 유지·
    새 그룹은 []**, 명시 [] 는 제한 해제 — 이 필드를 모르는 구버전 앱·대시보드 '추정' 맞추기(그룹 전체 재전송)가
    설정을 지우지 않게(코덱스 P0).
    color: 그룹 표시색(#rrggbb). **키가 없거나 None 이면 기존값 유지·새 그룹은 기본색(NULL)**, 빈 문자열은 기본색으로 해제.
    id 가 없거나 모르는 uuid hex 면 새 그룹(클라이언트가 미리 붙인 id 로 같은 저장에 멤버 배정 가능).
    members: [{email, group_id?, quota?}] — **적힌 이메일만** 바꾼다. 안 적힌 이메일은 그대로(코덱스 P2).
    group_id: 키 없음=소속 유지 · None=배정 해제 · 값=그 그룹으로. 이 워크스페이스 그룹이어야 한다(아니면 400).
    quota(사람별 몫): **키 없음=기존 몫 유지** · None=자동(그룹 인당 한도)으로 되돌림 · 숫자=덮어쓰기.
      배정은 저장 때 통째로 지우고 다시 넣으므로, 키가 없으면 읽어 둔 옛 몫을 그대로 되넣는다 —
      안 그러면 그룹 색 한 칸만 바꿔도 모두의 몫이 사라진다(Codex 2026-09-23 치명 ②).
    recurring_topup(정기 충전): KEEP(키 없음)=그대로 · None=파생으로 되돌림 · 숫자=손 입력.
    recurring_auto(충전 방식): KEEP=그대로 · True=자동(매월 충전일) · False=수동(반복 없음).
    recurring_period(자동 충전 주기): KEEP=그대로 · month/week/day. recurring_anchor: KEEP=그대로 · 'YYYY-MM-DD'(주=그 요일·
    일=그날부터 시작) · None=지움. month 의 충전일은 여전히 topup_day 다.
    topups: [{id?, day, credits, note?}] — 긴급 충전 기록 전체 교체(None 이면 그대로 둔다).
    그룹 이월 폐기(2026-09-29): base_start·base_balance 는 **동결** — 기존 그룹은 쓰지 않고, 새 그룹만 NOT NULL 을
    채우려고 이번 기간 시작·0 을 넣는다. remaining_override 는 받아서 무시한다(구버전 앱 저장 호환)."""
    with get_connection() as conn:
        _ensure_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        _save_settings(
            conn, workspace_id, revision=revision, note=(note or "").strip() or None,
            groups=groups, members=members, topups=topups,
            topup_day=topup_day, recurring_topup=recurring_topup, actor_uid=actor_uid, recurring_auto=recurring_auto,
            recurring_period=recurring_period, recurring_anchor=recurring_anchor,
        )
        return _get_settings(conn, workspace_id)


def _save_settings(
    conn,
    workspace_id: str,
    *,
    revision: int,
    note: Optional[str],
    groups: Optional[list[dict[str, Any]]],
    members: Optional[list[dict[str, Any]]] = None,
    topups: Optional[list[dict[str, Any]]] = None,
    topup_day: Optional[int] = None,
    recurring_topup: Any = KEEP,
    actor_uid: Optional[str] = None,
    recurring_auto: Any = KEEP,
    recurring_period: Any = KEEP,
    recurring_anchor: Any = KEEP,
    sync_roster=None,
) -> None:
    """호출자가 연 쓰기 트랜잭션 안에서 배정 → 선택적 HF 명단 → revision·감사 순서로 저장한다."""
    today = today_local()
    if recurring_period is not KEEP and recurring_period not in _PERIODS:
        raise ValueError("충전 주기는 month/week/day 중 하나여야 합니다")
    if recurring_anchor is not KEEP and recurring_anchor is not None:
        recurring_anchor = str(recurring_anchor).strip()
        try:
            if not _DAY_RE.fullmatch(recurring_anchor):
                raise ValueError
            _d(recurring_anchor)
        except ValueError:
            raise ValueError("충전 기준 날짜는 YYYY-MM-DD 로 적어 주세요") from None
    schedule = {"recurring_auto": recurring_auto, "recurring_period": recurring_period, "recurring_anchor": recurring_anchor}
    plan, old_groups, old_members, old_topups, old_quotas = _load(conn, workspace_id)
    before = (plan, old_groups, old_members, old_topups, old_quotas)
    cur_rev = int(plan["revision"]) if plan else 0
    if int(revision or 0) != cur_rev:
        raise CreditPlanConflict(revision)
    old_anchor = _plan_anchor(plan)
    new_anchor = old_anchor if topup_day is None else _clamp_anchor(topup_day)
    if topup_day is not None and not 1 <= int(topup_day) <= 31:
        raise ValueError("충전 기준일은 1~31 사이여야 합니다")
    old_by_id = {g["id"]: g for g in old_groups}
    prepared_topups = (
        None if topups is None else _prepare_topups(topups, {t["id"] for t in old_topups})
    )
    if groups is not None:
        # 1) 새 소속표 = 기존 배정에 요청의 변경만 덮는다.
        new_assign: dict[str, str] = {}
        for gid, emails in old_members.items():
            for email in emails:
                new_assign[email] = gid
        prepared: list[dict[str, Any]] = []
        next_order = max((g["sort_order"] for g in old_groups), default=-1) + 1
        for order, g in enumerate(groups):
            name = str(g.get("name") or "").strip()
            if not name:
                raise ValueError("그룹 이름이 비었습니다")
            gid = str(g.get("id") or "").strip()
            if gid and gid not in old_by_id:
                # 새 그룹에 클라이언트가 미리 붙인 id — 같은 저장에 멤버 배정을 싣기 위해(설정 창의 그룹 편집 모달).
                # 형식이 uuid hex 가 아니거나 이미 다른 워크스페이스가 쓰는 id 면 거부(코덱스 P1 — 소유 검증).
                if not _CLIENT_ID_RE.fullmatch(gid):
                    raise ValueError("그룹 id 형식이 올바르지 않습니다")
                if conn.execute("SELECT 1 FROM workspace_credit_group WHERE id=?", (gid,)).fetchone():
                    raise ValueError("이 워크스페이스의 그룹이 아닙니다")
            if not gid:
                gid = uuid.uuid4().hex
            limit = g.get("monthly_limit")
            limit = None if limit is None else max(0, int(limit))
            period = str(g.get("limit_period") or "month")
            if period not in _PERIODS:
                raise ValueError("한도 주기는 day·week·month 중 하나여야 합니다")
            old_row = old_by_id.get(gid)
            mode = g.get("limit_mode")
            if mode is None or sync_roster is not None:
                mode = old_row["limit_mode"] if old_row else "person"
            if mode not in ("person", "group"):
                raise ValueError("한도 방식은 person 또는 group이어야 합니다")
            if sync_roster is not None and not old_row:
                order = next_order
                next_order += 1
            if g.get("allowed_models") is None:  # 키 없음 = 기존값 유지(새 그룹은 빈 목록)
                allowed = list(old_row.get("allowed_models") or []) if old_row else []
            else:
                allowed = normalize_allowed_models(g.get("allowed_models"))
            color = old_row.get("color") if g.get("color") is None and old_row else normalize_group_color(g.get("color"))
            prepared.append(
                {"id": gid, "name": name, "monthly_limit": limit, "limit_period": period, "sort_order": order,
                 "limit_mode": mode,
                 "allowed_json": json.dumps(allowed, ensure_ascii=False), "color": color}
            )
        valid_ids = {p["id"] for p in prepared}
        if len(valid_ids) != len(prepared):
            raise ValueError("그룹 id가 겹칩니다")
        if sync_roster is not None and not old_by_id.keys() <= valid_ids:
            raise ValueError("명단 맞춤으로 기존 그룹을 삭제할 수 없습니다")
        if len({p["name"] for p in prepared}) != len(prepared):
            raise ValueError("그룹 이름이 겹칩니다")
        new_quota: dict[str, Optional[float]] = dict(old_quotas)  # 본문에 없는 몫은 그대로 되넣는다
        hidden = _hidden_emails(conn, workspace_id) if members and sync_roster is None else set()
        for m in members or []:
            email = norm_email(str(m.get("email") or ""))
            if not email:
                continue
            if "quota" in m:  # 키가 왔을 때만 바꾼다(없음=유지, None=자동으로 되돌림)
                quota = _valid_quota(m.get("quota"))
                if quota is None:
                    new_quota.pop(email, None)
                else:
                    new_quota[email] = quota
            if "group_id" not in m:  # 소속은 안 건드리는 저장(몫만 바꾸기)
                continue
            gid = m.get("group_id")
            if gid is None or gid == "":
                new_assign.pop(email, None)
                new_quota.pop(email, None)  # 배정이 풀리면 그 그룹 기준의 몫도 뜻을 잃는다
                continue
            if str(gid) not in valid_ids:
                raise ValueError("이 워크스페이스의 그룹이 아닙니다")
            if email in hidden:
                raise ValueError("힉스필드에서 숨긴 참가자에게는 그룹을 배정할 수 없습니다")
            new_assign[email] = str(gid)
        # 삭제되는 그룹의 배정은 함께 사라진다(그 사람의 몫도).
        for email in [e for e, gid in new_assign.items() if gid not in valid_ids]:
            new_assign.pop(email, None)
            new_quota.pop(email, None)
        for email in [e for e in new_quota if e not in new_assign]:  # 배정 없는 몫은 남기지 않는다
            new_quota.pop(email, None)
        shared_ids = {p["id"] for p in prepared if _limit_mode(p) == "group"}
        for email, quota in new_quota.items():
            if new_assign[email] in shared_ids and quota != old_quotas.get(email):
                raise ValueError("그룹 전체 한도에서는 개인 할당을 새로 정할 수 없습니다")

        # 2) 그룹 삭제를 먼저, 남는 그룹은 이름을 임시값으로 비워 UNIQUE(workspace_id, name) 충돌을 피한다 —
        #    삭제 뒤 같은 이름으로 다시 만들기·두 그룹 이름 맞바꾸기가 500 으로 죽지 않게(코덱스 P2).
        for gid in set(old_by_id) - valid_ids:
            conn.execute("DELETE FROM workspace_credit_group WHERE id=?", (gid,))
        if sync_roster is None:
            for gid in valid_ids & set(old_by_id):
                conn.execute("UPDATE workspace_credit_group SET name=? WHERE id=?", (f"\x00{gid}", gid))
        # 3) 그룹 upsert — base_start·base_balance 는 동결(2026-09-29 그룹 이월 폐기). 새 그룹만 NOT NULL 을 채운다.
        for p in prepared:
            gid = p["id"]
            if gid not in old_by_id:
                cur_start = period_start(today, p["limit_period"], new_anchor)
                conn.execute(
                    "INSERT INTO workspace_credit_group(id, workspace_id, name, monthly_limit, limit_period, "
                    "base_start, base_month, base_balance, sort_order, allowed_models, color, limit_mode) "
                    "VALUES(?,?,?,?,?,?,?,0,?,?,?,?)",
                    (gid, workspace_id, p["name"], p["monthly_limit"], p["limit_period"], cur_start, cur_start[:7],
                     p["sort_order"], p["allowed_json"], p["color"], p["limit_mode"]),
                )
            elif sync_roster is not None:
                # 짝 선택은 기존 이름과 겹치지 않는 새 이름으로만 바꾼다. 나머지 칸은 원문까지 보존한다.
                if old_by_id[gid]["name"] != p["name"]:
                    conn.execute("UPDATE workspace_credit_group SET name=? WHERE id=?", (p["name"], gid))
            else:
                conn.execute(
                    "UPDATE workspace_credit_group SET name=?, monthly_limit=?, limit_period=?, sort_order=?, "
                    "allowed_models=?, color=?, limit_mode=? WHERE id=?",
                    (p["name"], p["monthly_limit"], p["limit_period"], p["sort_order"], p["allowed_json"],
                     p["color"], p["limit_mode"], gid),
                )
        # 4) 배정 전체 재기록(이 워크스페이스만)
        conn.execute("DELETE FROM workspace_credit_group_member WHERE workspace_id=?", (workspace_id,))
        conn.executemany(
            "INSERT INTO workspace_credit_group_member(workspace_id, account_email, group_id, quota) VALUES(?,?,?,?)",
            [(workspace_id, email, gid, new_quota.get(email)) for email, gid in sorted(new_assign.items())],
        )
    if sync_roster is not None:
        sync_roster()
    if prepared_topups is not None:
        topup.write_list(conn, workspace_id, old_topups, prepared_topups)
    if groups is not None or sync_roster is not None or old_anchor != new_anchor:
        # 명단 맞춤까지 끝난 DB 기준. 직접 할당이 남아도 방식 변경·유한 한도 제거 때 종료한다.
        _, final_groups, current, _, final_quotas = _load(conn, workspace_id)
        changed = {g["id"] for g in final_groups if (old := old_by_id.get(g["id"])) and (
            old["limit_mode"] != g["limit_mode"] or
            (old["monthly_limit"] is not None and g["monthly_limit"] is None))}
        windows = _share_windows(final_groups, current, final_quotas, today, new_anchor)
        topup.end_changed(conn, workspace_id, windows, today, changed)
    _write_plan(conn, workspace_id, note, cur_rev, new_anchor, recurring_topup, actor_uid, schedule)
    _record_settings_edit(conn, workspace_id, before, revision, actor_uid)


def save_topup(workspace_id: str, body: dict, actor_uid: str) -> dict[str, Any]:
    return _save_entry(workspace_id, body, actor_uid, from_receipt=False)


def save_receipt(workspace_id: str, body: dict, actor_uid: str) -> dict[str, Any]:
    return _save_entry(workspace_id, body, actor_uid, from_receipt=True)


def _save_entry(workspace_id, body, actor_uid, *, from_receipt):
    with get_connection() as conn:
        _ensure_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        before = _load(conn, workspace_id)
        plan, groups, members, old, quotas = before
        revision = body["revision"]
        if revision != (plan or {}).get("revision", 0):
            raise CreditPlanConflict(revision)
        today, anchor = today_local(), _plan_anchor(plan)
        found = None
        if from_receipt:
            if not receipt.active_sub(conn, workspace_id):
                raise topup.TopupConflict("서브 워크스페이스 상태가 변경되었습니다. 새로고침해 주세요.")
            if body["action"] != "delete":
                if body.get("day", today) > today:
                    raise ValueError("오늘까지 받은 크레딧만 확인할 수 있습니다")
                found = receipt.observations(conn, workspace_id)
                pending = receipt.read(conn, workspace_id, old, found)["pending"]
                if not any((r["start_ms"], r["end_ms"], r["credits"]) ==
                           (body["start_ms"], body["end_ms"], body["found_credits"]) for r in pending):
                    raise topup.TopupConflict("충전 후보가 변경되었습니다. 새로고침해 주세요.")
        if not from_receipt or body.get("kind") == "topup":
            windows = topup.Windows()
            recipients = topup.Recipients()
            start = today
            if body.get("use", {}).get("kind") in ("member", "group"):
                period = _plan_period(plan) if _plan_auto(plan) else "month"
                start, _ = _alloc_window(today, period, (plan or {}).get("recurring_anchor"), anchor)
                windows = _share_windows(groups, members, quotas, today, anchor)
                recipients = _recipients(conn, workspace_id, groups, members, windows,
                                         include_records="expect_record_only" in body)
            entry = dict(body, action="add") if from_receipt else body
            topup.write_one(conn, workspace_id, entry, old, windows, recipients, start, today,
                            from_receipt=from_receipt)
        decision = receipt.write(conn, workspace_id, body) if from_receipt else None
        _write_plan(conn, workspace_id, (plan or {}).get("note"), revision, anchor, actor_uid=actor_uid)
        _record_settings_edit(conn, workspace_id, before, revision, actor_uid,
                              use_id=body["id"] if "use" in body else None,
                              receipt_field=f"receipts.{body['id']}.{decision}" if decision else None)
        return _get_settings(conn, workspace_id, include_receipts=from_receipt, found=found)


def _record_settings_edit(conn, workspace_id, before, expected_revision, actor_uid, *, use_id=None, receipt_field=None) -> None:
    after = _load(conn, workspace_id)
    fields: set[str] = set()
    if receipt_field:
        fields.add(receipt_field)
    if use_id:
        fields.add(f"topups.{use_id}.use" if _CLIENT_ID_RE.fullmatch(use_id) else "topups.use")
    old_plan, old_groups, old_members, old_topups, old_quotas = before
    plan, groups, members, topups, quotas = after
    for key, default in (("note", None), ("topup_day", 1), ("recurring_topup", None), ("recurring_auto", 1),
                         ("recurring_period", "month"), ("recurring_anchor", None)):
        if (old_plan or {}).get(key, default) != plan[key]:
            fields.add(f"plan.{key}")
    for prefix, old_rows, rows, keys in (
        ("groups", old_groups, groups, ("name", "monthly_limit", "limit_mode", "limit_period", "sort_order", "allowed_models", "color")),
        ("topups", old_topups, topups, ("day", "credits", "note")),
    ):
        old_by_id = {row["id"]: row for row in old_rows}
        by_id = {row["id"]: row for row in rows}
        for row_id in old_by_id.keys() | by_id.keys():
            old, new = old_by_id.get(row_id, {}), by_id.get(row_id, {})
            # Legacy IDs may contain user text. Only UUID hex is safe in a journal path.
            path = f"{prefix}.{row_id}" if _CLIENT_ID_RE.fullmatch(row_id) else prefix
            fields.update(f"{path}.{key}" for key in keys if old.get(key, KEEP) != new.get(key, KEEP))
    old_assign = {email: gid for gid, emails in old_members.items() for email in emails}
    assigned = {email: gid for gid, emails in members.items() for email in emails}
    for email in old_assign.keys() | assigned.keys():
        path = f"members.{account_target(email)}" if "@" in email else "members"
        if old_assign.get(email) != assigned.get(email):
            fields.add(f"{path}.group_id")
        if old_quotas.get(email) != quotas.get(email):
            fields.add(f"{path}.quota")
    # 그룹 이동 전·후(Jay 2026-11-06 "어느 그룹에서 어느 그룹으로") — 한 줄 = "지문: 전 그룹 id → 후 그룹 id"(없으면 '없음').
    #  감사 기록엔 사람이 쓴 글(그룹 이름·메모)·이메일을 남기지 않는다 — 이름은 볼 때 그룹 표에서 푼다(지운 그룹은 id 만).
    #  옛 형식 id 는 사용자 글이 들 수 있어 'legacy', 이메일 아닌 배정 키는 'account:?'.
    def _group_label(gid: Optional[str]) -> str:
        return "없음" if not gid else gid if _CLIENT_ID_RE.fullmatch(gid) else "legacy"

    moves = sorted(
        f"{account_target(email) if '@' in email else 'account:?'}: "
        f"{_group_label(old_assign.get(email))} → {_group_label(assigned.get(email))}"
        for email in old_assign.keys() | assigned.keys() if old_assign.get(email) != assigned.get(email)
    )
    _record_audit_event(
        conn, "workspace.credit_plan_changed", actor_uid=actor_uid, target_type="workspace_credit_plan",
        target_id=workspace_id, fields=sorted(fields),
        details={"revision": plan["revision"], "expected_revision": expected_revision, "fields_complete": len(fields) <= 100,
                 "group_moves": moves[:50], "group_moves_complete": len(moves) <= 50},
    )


def _write_plan(
    conn,
    workspace_id: str,
    note: Optional[str],
    cur_rev: int,
    topup_day: int,
    recurring_topup: Any = KEEP,
    actor_uid: Optional[str] = None,
    schedule: Optional[dict[str, Any]] = None,
) -> None:
    """플랜 note·topup_day·정기 충전·revision+1. 호출측 트랜잭션 안에서.
    recurring_topup: KEEP=그대로 · None=파생으로 되돌림 · 숫자=손 입력(0 이상 유한)."""
    recurring_sql = "" if recurring_topup is KEEP else ", recurring_topup=excluded.recurring_topup"
    recurring_value = None if recurring_topup is KEEP else _valid_quota(recurring_topup)
    # 자동 충전 방식·주기·기준 날짜 — KEEP 이면 새 행은 기본값, 있는 행은 그대로(키 없는 저장이 지우지 않게).
    schedule = schedule or {}
    auto = schedule.get("recurring_auto", KEEP)
    period = schedule.get("recurring_period", KEEP)
    anchor = schedule.get("recurring_anchor", KEEP)
    extra_sql = "".join(
        f", {col}=excluded.{col}" for col, value in
        (("recurring_auto", auto), ("recurring_period", period), ("recurring_anchor", anchor)) if value is not KEEP
    )
    conn.execute(
        "INSERT INTO workspace_credit_plan(workspace_id, note, topup_day, recurring_topup, recurring_auto, recurring_period, "
        "recurring_anchor, revision, updated_by, updated_at) "
        "VALUES(?,?,?,?,?,?,?,?,?,datetime('now')) "
        "ON CONFLICT(workspace_id) DO UPDATE SET note=excluded.note, topup_day=excluded.topup_day"
        f"{recurring_sql}{extra_sql}, revision=workspace_credit_plan.revision+1, updated_by=excluded.updated_by, updated_at=excluded.updated_at",
        (workspace_id, note, topup_day, recurring_value,
         1 if auto is KEEP else int(bool(auto)), "month" if period is KEEP else period,
         None if anchor is KEEP else anchor, cur_rev + 1, safe_identity(actor_uid)),
    )


# ── 대시보드 읽기 ─────────────────────────────────────────────────────────────
def usage_people(accounts, facts, reported, groups=()):
    owners: dict[str, set[str]] = {
        email: set() for email in {f["account_email"] for f in facts}.union(reported, *groups)}
    for email, uid in [*((a["email"], a["creator_uid"]) for a in accounts),
                       *((f["account_email"], f["creator_uid"]) for f in facts)]:
        if uid and email in owners:
            owners[email].add(uid)
    people_of: dict[str, set[str]] = {}
    for email, uids in owners.items():
        # 제 주소로 된 uid(acct:이메일)는 이 계정 자신이라 빼고, 남의 주소면 다른 사람이다(충돌로 센다)
        people = uids - {email, f"acct:{email}"}
        fallback = reported.get(email)
        if not uids and fallback:
            people = {fallback} - {email, f"acct:{email}"}
        people_of[email] = people
    by_uid: dict[str, set[str]] = {}
    # 섞인 주소가 이 공간에 없는 계정이어도 그 사람을 찾는다(줄은 만들지 않는다)
    registered = {a["email"]: {a["creator_uid"]} for a in accounts if a["creator_uid"]}
    unclear: set[str] = set()
    for email, people in people_of.items():
        if len(people) > 1 or any("@" in uid for uid in people):
            # 남의 주소로 된 uid 는 (제 주소와 섞였든 혼자든) 그 주소의 계정을 쓰는 사람도 가리킨다
            addresses = {uid.removeprefix("acct:") for uid in people}
            unclear |= people.union(*(source.get(address, set()) for address in addresses for source in (people_of, registered)))
        for uid in people:
            if "@" not in uid:  # 주소가 드러나는 uid 는 응답에 싣지 않는다
                by_uid.setdefault(uid, set()).add(email)
    return {uid: emails for uid, emails in by_uid.items() if uid not in unclear}


def _member_usage_rows(conn, workspace_id: str, groups, members, quotas, boosts, summaries,
                       usage, today: str, anchor: int) -> list[dict[str, Any]]:
    """대시보드에서 사람을 골랐을 때 보일 몫·사용(이번 기간). 사용량 표의 줄과 같은 creator_uid 로 잇고 **이메일은 싣지 않는다**.
    한 uid 에 계정(이메일)이 여럿이면 표처럼 사용을 더하고, 한도도 그룹 합계와 같은 규칙으로 더한다. 계정들의 그룹이 갈리면
    그 사람에게 맞는 한도·기간이 하나로 없으므로 줄을 싣지 않는다(화면은 '한도를 알 수 없음'). 이번 기간에 안 쓴 그룹 밖 계정은 무시한다.
    계정 하나는 한 사람에게만 센다 — 가입 계정과 생성 기록(사용량 표의 기준)의 uid 를 쓰고, 둘 다 없을 때만 워크스페이스 보고(낡을 수 있다)를 쓴다.
    그래도 uid 가 둘이면 누구 사용인지 정할 수 없으니 관련된 사람을 모두 뺀다."""
    reported = {r[0]: r[1] for r in conn.execute(
        "SELECT account_email, creator_uid FROM workspace_member WHERE workspace_id=?", (workspace_id,))}
    by_uid = usage_people(usage.accounts, usage.facts, reported, members.values())
    group_of = {email: group for group in groups for email in members.get(group["id"], set())}
    out = []
    for uid, emails in by_uid.items():
        grouped = {email for email in emails if email in group_of}
        if len({group_of[email]["id"] for email in grouped}) > 1:
            continue
        group = group_of[next(iter(grouped))] if grouped else None
        period = _group_period(group) if group else "month"
        start, end = period_start(today, period, anchor), period_end(today, period, anchor)
        if group and emails != grouped:
            # 그룹 밖 계정의 기간은 충전 달이다(그룹 없음 줄과 같다) — 하루·주 한도라도 이번 달에 썼으면 하나로 정할 수 없다
            month = (period_start(today, "month", anchor), period_end(today, "month", anchor))
            outside = [range_usage(usage, workspace_id, emails - grouped, *window) for window in ((start, end), month)]
            if any(item["used"] or item["unknown_count"] for item in outside):
                continue
        counted = grouped or emails
        spent = range_usage(usage, workspace_id, counted, start, end)
        mode = _limit_mode(group)
        if mode == "group":
            summary = summaries[group["id"]]
            quota, source, remaining = summary["quota_total"], "auto", summary["remaining"]
        else:
            shares = [_personal_quota(email, group, members[group["id"]] if group else set(),
                                      quotas, boosts)[2:] for email in counted]
            quota = None if any(share is None for share, _ in shares) else sum(share for share, _ in shares)
            source = shares[0][1] if len(shares) == 1 else "none"
            remaining = None if quota is None else quota - spent["used"]
        out.append({
            "creator_uid": uid,
            "group_id": group["id"] if group else None,
            "limit_mode": mode,
            "limit_period": period,
            "quota": None if quota is None else _shown(quota),
            "quota_source": source,
            "used_period": _shown(spent["used"]),
            "unknown_period": spent["unknown_count"],
            "remaining": None if remaining is None else _shown(remaining),
            "period_usage": usage_metadata(spent),
        })
    return out


def _hidden_emails(conn, workspace_id: str) -> set[str]:
    return {r[0] for r in conn.execute(
        "SELECT account_email FROM workspace_hf_member WHERE workspace_id=? AND hidden_at IS NOT NULL",
        (workspace_id,),
    )}


def plan_view(workspace_id: str, viewer: Optional[tuple[str, str]] = None) -> dict[str, Any]:
    """대시보드 카드. viewer=None(매니저): 풀·그룹 전체·미배정·긴급 충전·잔액 이력·revision(추정 맞추기 저장용).
    viewer=(uid, email)(일반 멤버): 자기 그룹 하나(합계·그중 내 사용)만 — 다른 그룹·이메일·풀 잔액·충전·이력은 주지 않는다."""
    today = today_local()
    month = today[:7]
    with get_connection() as conn:
        _ensure_schema(conn)
        conn.execute("BEGIN")
        plan, groups, members, topups, quotas = _load(conn, workspace_id)
        monthly_topup = _monthly_budget(conn, workspace_id) if viewer is None else None
        from .hf_balance import balance_snapshot, observed_iso
        balance = balance_snapshot(conn, [workspace_id])[workspace_id]
        hidden = _hidden_emails(conn, workspace_id) if viewer is None else set()
        available = {
            r["account_email"]
            for r in conn.execute(
                "SELECT account_email FROM workspace_member WHERE workspace_id=? AND is_available=1",
                (workspace_id,),
            ).fetchall()
        }
        history = [
            {"day": r["day"], "credits": r["credits"], "first_credits": r["first_credits"]}
            for r in conn.execute(
                "SELECT day, credits, first_credits FROM workspace_balance_daily WHERE workspace_id=? "
                "AND day >= date('now','localtime','-60 days') ORDER BY day",
                (workspace_id,),
            ).fetchall()
        ] if viewer is None else []
        anchor = _plan_anchor(plan)
        windows = _share_windows(groups, members, quotas, today, anchor)
        boosts, _ = topup.read_shares(conn, workspace_id, windows, today)
        usage = usage_snapshot(conn, workspace_id, today, groups, anchor)
        summaries = {g["id"]: _group_summary(g, members[g["id"]], usage, today, anchor, quotas, boosts)
                     for g in groups if viewer is None or viewer[1] in members[g["id"]]}
        member_rows = (
            _member_usage_rows(conn, workspace_id, groups, members, quotas, boosts, summaries, usage, today, anchor)
            if viewer is None else []
        )
    configured = plan is not None or bool(groups)
    recurring = _plan_recurring(plan)
    cycle_start = period_start(today, "month", anchor)
    cycle_end = period_end(today, "month", anchor)

    if viewer is not None:
        email = viewer[1]
        mine = next((g for g in groups if email in members.get(g["id"], set())), None)
        out: dict[str, Any] = {"month": month, "cycle_start": cycle_start, "cycle_end": cycle_end,
                               "configured": configured, "my_group": None}
        if mine is not None:
            emails = members[mine["id"]]
            raw = summaries[mine["id"]]
            summary = _shown_group(raw)
            summary.pop("quota_boost")
            summary.pop("base_balance", None)
            summary.pop("base_start", None)
            my_month = range_usage(usage, workspace_id, {email}, cycle_start, cycle_end)
            my_period = range_usage(usage, workspace_id, {email}, period_start(today, summary['limit_period'], anchor), period_end(today, summary['limit_period'], anchor))
            my_used, my_unknown = my_month['used'], my_month['unknown_count']
            my_p, my_p_unknown = my_period['used'], my_period['unknown_count']
            summary['my_month_usage'] = usage_metadata(my_month)
            summary['my_period_usage'] = usage_metadata(my_period)
            summary["my_used_month"] = _shown(my_used)
            summary["my_unknown_month"] = my_unknown
            summary["my_used_period"] = _shown(my_p)
            summary["my_unknown_period"] = my_p_unknown
            # ★내 몫은 **이번 기간만** 본다(Jay 2026-09-23). 그룹 이월도 2026-09-29 에 폐기했다.
            base, boost, my_quota, source, remaining = _effective_quota(email, mine, emails, quotas, boosts, raw, my_p)
            summary["my_quota_base"] = None if base is None else _shown(base)
            summary["my_quota_boost"] = _shown(boost)
            summary["my_quota"] = None if my_quota is None else _shown(my_quota)
            summary["my_quota_source"] = source
            summary["my_remaining"] = None if remaining is None else _shown(remaining)
            summary["group_carryover"] = 0.0  # 그룹 이월 폐기(2026-09-29) — 구버전 앱이 '그룹 여유분'을 띄우지 않게 0
            out["my_group"] = summary
        return out

    assigned_emails = set().union(*members.values()) if members else set()
    all_emails = {f["account_email"] for f in usage.facts} | available | usage.observed_emails
    unassigned_emails = {e for e in all_emails if e not in assigned_emails}
    un_usage = range_usage(usage, workspace_id, unassigned_emails, cycle_start, cycle_end)
    month_usage = range_usage(usage, workspace_id, None, cycle_start, cycle_end)
    un_used, un_unknown = un_usage['used'], un_usage['unknown_count']
    used_month, unknown_month = month_usage['used'], month_usage['unknown_count']
    first_in_cycle = next((h for h in history if h["day"] >= cycle_start), None)
    recent_topups = [t for t in topups if t["day"] >= _months_ago_day(month, 3)]
    return {
        "month": month,
        "today": today,
        "cycle_start": cycle_start,
        "cycle_end": cycle_end,
        "configured": configured,
        "revision": int(plan["revision"]) if plan else 0,
        "pool": {
            # 정기 충전 = 손 입력이 있으면 그 값, 없으면 프로젝트 '예산 한도(매월)' 합에서 파생(Jay 2026-09-23).
            "monthly_topup": recurring if recurring is not None else monthly_topup,
            "monthly_topup_source": "manual" if recurring is not None else ("derived" if monthly_topup is not None else "none"),
            "recurring_auto": _plan_auto(plan),
            "recurring_period": _plan_period(plan),
            "recurring_anchor": plan.get("recurring_anchor") if plan else None,
            "topup_day": anchor,
            "note": plan["note"] if plan else None,
            "used_month": _shown(used_month),
            "unknown_month": unknown_month,
            "month_usage": {**usage_metadata(month_usage), "unlinked_api": month_usage.get("unlinked_api")},
            "balance": balance['credits'],
            "balance_seen_at": observed_iso(balance),
            "balance_meta": balance,
            # 월초 잔액 = 이번 충전 달 첫 관측일의 **첫** 관측값(같은 날 후속 보고로 안 바뀜 — 코덱스 P2). 관측이 없으면 None.
            "month_start_balance": first_in_cycle["first_credits"] if first_in_cycle else None,
            "month_start_day": first_in_cycle["day"] if first_in_cycle else None,
            "topups_month": _topup_summary(topups, cycle_start, cycle_end),  # 이번 충전 달 긴급 충전 합·횟수
        },
        "groups": [_shown_group(s) for s in summaries.values()],
        "members": member_rows,
        "unassigned": {
            "group_id": UNASSIGNED_GROUP,  # 사용량 조회의 group_id 로 그대로 쓴다. 이 키가 없는 옛 서버에선 화면이 줄을 못 누르게 둔다
            "member_count": len(available - assigned_emails - hidden),
            "used_month": _shown(un_used),
            "unknown_month": un_unknown,
            "month_usage": usage_metadata(un_usage),
        },
        "topups": [
            {"id": t["id"], "day": t["day"], "credits": int(t["credits"] or 0), "note": t["note"]}
            for t in recent_topups
        ],
        "history": [{"day": h["day"], "credits": h["credits"]} for h in history],
        "history_basis": "daily_compatibility",
    }


UNASSIGNED_GROUP = "__none__"  # '그룹 없음' 줄의 id(실제 그룹 id 는 uuid hex 라 겹치지 않는다)


def _unassigned_emails(conn, workspace_id: str) -> list[str]:
    """어느 그룹에도 없는 이메일 — 가입 계정·워크스페이스 멤버·이 공간에 생성 기록이 있는 계정 중에서."""
    from .. import manage_db

    known = {r[0] for r in conn.execute(
        "SELECT email FROM account UNION SELECT account_email FROM workspace_member WHERE workspace_id=?", (workspace_id,)
    )}
    with manage_db.get_connection() as facts:
        known |= {r[0] for r in facts.execute(
            "SELECT DISTINCT account_email FROM team_generation_fact WHERE workspace_scope='team' AND workspace_id=?", (workspace_id,)
        )}
    assigned = {r[0] for r in conn.execute(
        "SELECT account_email FROM workspace_credit_group_member WHERE workspace_id=?", (workspace_id,)
    )}
    return sorted(known - assigned)


def group_emails(workspace_id: str, group_id: str) -> Optional[list[str]]:
    """그룹에 배정된 이메일 목록. 그 그룹이 이 워크스페이스 것이 아니면 **None**(라우터가 404 로 바꾼다).

    사용량 드릴이 요청마다 부르므로 **가볍게** 끝낸다 — `get_settings`/`plan_view` 는 팩트 사용량을
    통째로 집계하므로(수만 행 스캔) 소속만 알면 되는 이 경로에 쓰면 안 된다(2026-09-23).
    """
    with get_connection() as conn:
        _ensure_schema(conn)
        if group_id == UNASSIGNED_GROUP:
            return _unassigned_emails(conn, workspace_id)
        owns = conn.execute(
            "SELECT 1 FROM workspace_credit_group WHERE id=? AND workspace_id=?", (group_id, workspace_id)
        ).fetchone()
        if not owns:
            return None
        rows = conn.execute(
            "SELECT account_email FROM workspace_credit_group_member WHERE workspace_id=? AND group_id=?",
            (workspace_id, group_id),
        ).fetchall()
    return sorted(r["account_email"] for r in rows)


def my_models(workspace_id: str, email: str) -> dict[str, Any]:
    """본인(이메일)의 그룹이 쓸 수 있는 모델 — 생성 창·캔버스 모델 노드가 모델 목록을 거를 때 부른다(자주 호출).
    plan_view 와 달리 사용량(팩트)을 계산하지 않고, 배정·그룹·revision 을 **한 SELECT** 로 읽는다 — 배정이 없어도
    한 행이 나오게 LEFT JOIN 으로 묶어, 조회 사이에 저장이 끼어 '옛 배정 + 새 revision' 이 섞이지 않게 한다(코덱스 P2).
    배정이 없으면 group_id=None·빈 목록."""
    email = norm_email(email or "")
    with get_connection() as conn:
        _ensure_schema(conn)
        row = conn.execute(
            "SELECT g.id AS group_id, g.name AS group_name, g.allowed_models AS allowed_models, "
            "p.revision AS revision "
            "FROM (SELECT ? AS ws, ? AS mail) q "
            "LEFT JOIN workspace_credit_plan p ON p.workspace_id = q.ws "
            "LEFT JOIN workspace_credit_group_member m ON m.workspace_id = q.ws AND m.account_email = q.mail "
            "LEFT JOIN workspace_credit_group g ON g.id = m.group_id",
            (workspace_id, email or "\x00"),
        ).fetchone()
    return {
        "workspace_id": workspace_id,
        "group_id": row["group_id"] if row else None,
        "group_name": row["group_name"] if row else None,
        "allowed_models": _parse_allowed(row["allowed_models"]) if row else [],
        "revision": int(row["revision"]) if row and row["revision"] is not None else 0,
    }


def _months_ago_day(month: str, n: int) -> str:
    """month('YYYY-MM') 에서 n 개월 전 달의 1일 — 대시보드 긴급 충전 목록 범위(최근 3개월)."""
    y, m = (int(x) for x in month.split("-"))
    total = y * 12 + (m - 1) - n
    return f"{total // 12:04d}-{total % 12 + 1:02d}-01"
