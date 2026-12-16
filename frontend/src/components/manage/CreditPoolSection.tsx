import { UsageBasis } from "../common/UsageBasis";
import { useT } from "../../lib/i18n";
import { usageBasisText } from "../../lib/creditUsage";
// 대시보드 '워크스페이스 사용 현황' 패널 안, 고리·통계 격자 바로 아래의 크레딧 풀 구역(Jay 2026-09-10).
// 매니저: 풀 카드(월 충전·이번 달 사용·현재 잔액·월초 잔액) → 그룹별 한도 표 → 잔액 추이(관측값).
// 일반 멤버: '내 그룹' 카드 하나(그룹 합계는 보이되 팀원 개인 내역은 없음).
// 힉스필드가 한도를 강제하므로 여기서는 보여주고 경고만 한다. 구서버(라우트 없음)·권한 없음이면 조용히 숨긴다.
// ★그룹 한도 = **인당** 한도(Jay 2026-09-29) — 그룹 남은 양·사용률은 몫 합계(quota_total) 기준이고 이월은 없다.
import { useEffect, useState } from "react";
import { isHttpStatus, isRouteMissing } from "../../lib/http";
import { manageApi } from "../../lib/manageApi";
import { formatCredits } from "../../lib/formatCredits";
import { formatBalanceTime, timestampMs } from "../../lib/format";
import { getAccountNamespace, getConnectionKey } from "../../lib/accountScope";
import { getAuthToken } from "../../lib/http";
import { scheduleLabel } from "../../lib/workspaceConsole";
import {
  autoShareLabel,
  cycleLabel,
  chartScaleMax,
  limitTotal,
  periodSuffix,
  periodUsageLabel,
  projectDepletion,
  usagePercentLabel,
  remainingTone,
  balanceIncreaseSteps,
  usagePercent,
  type BalancePoint,
  type CreditGroupSummary,
  type CreditPlanView,
  type CreditTopup,
} from "../../lib/creditPlan";

function n(value: number | null | undefined): string {
  return formatCredits(value);
}

function monthLabel(month: string): string {
  const [, m] = month.split("-");
  return `${Number(m)}월`;
}

function dayLabel(day: string): string {
  const [, m, d] = day.split("-");
  return `${Number(m)}/${Number(d)}`;
}

function GroupRemaining({ group }: { group: CreditGroupSummary }) {
  const base = group.quota_total ?? null;
  const tone = remainingTone(group.remaining, base);
  const percent = usagePercent(group.used_period ?? group.used_month, base);
  return (
    <>
      <td className="tnum" title="할당 크레딧 합계 − 이번 기간 사용(이월 없음)">
        {group.remaining == null ? "—" : n(group.remaining)}
        {group.estimated ? <span className="credit-est" title={`미상 ${group.unknown_since_base}건이 섞여 추정치`}> 추정</span> : null}
      </td>
      <td>
        <span className={`credit-pct tone-${tone}`}>{usagePercentLabel(group.used_period ?? group.used_month, base)}</span>
        {percent != null ? (
          <span className="credit-mini"><i className={`tone-${tone}`} style={{ width: `${Math.min(100, percent)}%` }} /></span>
        ) : null}
      </td>
    </>
  );
}

function BalanceChart({ history, month, cycleStart, topups }: {
  history: BalancePoint[];
  month: string;
  cycleStart?: string; // 이번 충전 달의 시작일(기준일 기준) — 없으면 옛 서버라 1일로 본다
  topups: CreditTopup[];
}) {
  const t = useT();
  if (history.length < 2) {
    return (
      <div className="credit-chart-empty">
        {t("일별 잔액 확인이 쌓이는 중입니다 · {count}일 기록").replace("{count}", String(history.length))}
      </div>
    );
  }
  const width = 1000;
  const height = 240;
  const pad = { l: 56, r: 24, t: 18, b: 28 };
  const projection = projectDepletion(history);
  const steps = balanceIncreaseSteps(history);
  const firstDay = history[0].day;
  const lastDay = projection ? projection.depleteDay : history[history.length - 1].day;
  const spanDays = Math.max(1, dayIndex(firstDay, lastDay));
  const maxValue = chartScaleMax(Math.max(...history.map((point) => point.credits))) || 1000;
  const x = (day: string) => pad.l + (dayIndex(firstDay, day) / spanDays) * (width - pad.l - pad.r);
  const y = (value: number) => pad.t + (1 - Math.max(0, value) / maxValue) * (height - pad.t - pad.b);
  const points = history.map((point) => `${x(point.day).toFixed(1)},${y(point.credits).toFixed(1)}`);
  const last = history[history.length - 1];
  const area = `M${x(firstDay).toFixed(1)},${y(0).toFixed(1)} L${points.join(" L")} L${x(last.day).toFixed(1)},${y(0).toFixed(1)} Z`;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((ratio) => maxValue * ratio);
  // ★세로선은 달력 1일이 아니라 **충전 기준일**에 긋는다(2026-09-23) — 기준일이 15일이면 9/15 가 달의 시작이다.
  const monthStartDay = cycleStart || `${month}-01`;
  return (
    <svg className="credit-chart" viewBox={`0 0 ${width} ${height}`} role="img" aria-label="워크스페이스 잔액 추이">
      {ticks.map((tick) => (
        <g key={tick}>
          <line x1={pad.l} x2={width - pad.r} y1={y(tick)} y2={y(tick)} className="grid" />
          <text x={pad.l - 8} y={y(tick) + 4} textAnchor="end">{n(tick)}</text>
        </g>
      ))}
      {dayIndex(firstDay, monthStartDay) > 0 && dayIndex(firstDay, monthStartDay) <= spanDays ? (
        <line x1={x(monthStartDay)} x2={x(monthStartDay)} y1={pad.t} y2={height - pad.b} className="month-line" />
      ) : null}
      <path d={area} className="area" />
      <polyline points={points.join(" ")} className="line" />
      {steps.map((step) => (
        <g key={step.day}>
          <circle cx={x(step.day)} cy={y(history.find((point) => point.day === step.day)!.credits)} r={4} className="dot" />
          <text x={x(step.day) + 6} y={y(history.find((point) => point.day === step.day)!.credits) - 6}>{`${dayLabel(step.day)} ${t("잔액 증가")} +${n(step.amount)}`}</text>
        </g>
      ))}
      {topups
        .filter((topup) => dayIndex(firstDay, topup.day) >= 0 && dayIndex(firstDay, topup.day) <= spanDays)
        .map((topup) => (
          <g key={`topup-${topup.id}`} className="topup-mark">
            <line x1={x(topup.day)} x2={x(topup.day)} y1={pad.t} y2={height - pad.b} />
            <text x={x(topup.day) + 4} y={pad.t + 12}>{`추가 +${n(topup.credits)}`}</text>
          </g>
        ))}
      <circle cx={x(last.day)} cy={y(last.credits)} r={5} className="dot now" />
      <text x={Math.min(x(last.day) + 8, width - 130)} y={y(last.credits) - 8}>{`${dayLabel(last.day)} 잔액 ${n(last.credits)}`}</text>
      {projection ? (
        <>
          <line x1={x(last.day)} y1={y(last.credits)} x2={x(projection.depleteDay)} y2={y(0)} className="projection" />
          <text x={Math.min(x(projection.depleteDay), width - pad.r) - 4} y={y(0) - 6} textAnchor="end" className="warn">
            {`이 속도면 ${dayLabel(projection.depleteDay)} 소진 (하루 ${n(projection.perDay)} 크레딧)`}
          </text>
        </>
      ) : null}
      <text x={x(firstDay)} y={height - 8}>{dayLabel(firstDay)}</text>
      <text x={x(last.day)} y={height - 8} textAnchor="middle">{dayLabel(last.day)}</text>
    </svg>
  );
}

function dayIndex(from: string, to: string): number {
  const [fy, fm, fd] = from.split("-").map(Number);
  const [ty, tm, td] = to.split("-").map(Number);
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86_400_000);
}

export function CreditPoolSection({
  scope,
  workspaceId,
  reloadSignal = 0,
  focusMember = null,
}: {
  scope: "all" | "mine";
  workspaceId?: string;
  reloadSignal?: number;
  /** 대시보드에서 멤버를 고른 상태 — 이 카드의 숫자는 **워크스페이스 전체**라는 것을 밝히려고 받는다
   *  (사람별 몫은 관리 표 '크레딧' 시트에 있다). 고른 사람에 맞춰 숫자를 바꾸지 않는다. */
  focusMember?: { uid: string | null; name: string | null } | null;
}) {
  const t = useT();
  const [view, setView] = useState<CreditPlanView | null>(null);
  const [error, setError] = useState("");
  const [hidden, setHidden] = useState(false);

  useEffect(() => {
    setView(null); setError(""); setHidden(false);
    if (!workspaceId) {
      setView(null);
      return;
    }
    let active = true;
    const account = getAccountNamespace(), connection = getConnectionKey(), token = getAuthToken();
    const current = () => active && account === getAccountNamespace() && connection === getConnectionKey() && token === getAuthToken();
    manageApi.creditPlan(workspaceId)
      .then((next) => {
        if (!current()) return;
        setView(next);
        setError("");
        setHidden(false);
      })
      .catch((reason) => {
        if (!current()) return;
        // 구서버(라우트 없음)·소속 아님(403)은 구역 자체를 숨긴다 — 오류 배너로 대시보드를 어지럽히지 않는다.
        if (isRouteMissing(reason) || isHttpStatus(reason, 403)) {
          setHidden(true);
          return;
        }
        setError(`크레딧 풀을 불러오지 못했습니다. ${String(reason)}`);
      });
    return () => { active = false; };
  }, [workspaceId, reloadSignal]);

  if (!workspaceId || hidden) return null;
  if (error) return <div className="usage-error">{error}</div>;
  if (!view) return null;

  if (scope === "mine") {
    const mine = view.my_group;
    // 구서버는 인당 몫 계약을 모른다 — `quota_total` 키가 없으면(09-23 '÷ 인원' 서버도 포함) 숫자를 믿지 않고
    // 서버 업데이트를 안내한다. 옛 서버도 `my_quota_source` 는 주므로 그것만으로는 못 가른다(Codex 설계 검토 2026-09-29).
    const quotaUnsupported = Boolean(mine) && mine!.quota_total === undefined;
    return (
      <div className="usage-card credit-card">
        <div className="usage-card-head">
          <div><h3>내 크레딧 · {monthLabel(view.month)}</h3></div>
          <span>할당 크레딧은 이번 기간 기준 · 이월 없음</span>
        </div>
        {!mine ? (
          <div className="credit-scope-note">
            {view.configured ? "아직 그룹에 배정되지 않았습니다. 매니저에게 요청하세요." : "이 워크스페이스에는 아직 크레딧 그룹이 설정되지 않았습니다."}
          </div>
        ) : (
          <div className="credit-pool-grid mine">
            <div><span>그룹</span><strong>{mine.name}</strong><em>{mine.member_count}명</em></div>
            {/* 내 몫 = 그룹 인당 한도(매니저가 덮어썼으면 그 값). 이번 기간 기준이고 이월은 없다. */}
            <div>
              <span>내 할당 크레딧 {periodSuffix(mine.limit_period)}</span>
              {/* ★구서버의 null 을 '제한 없음'으로 읽으면 몫이 없는 것처럼 보인다 — 서버 업데이트가 필요하다고 밝힌다. */}
              <strong>
                {quotaUnsupported ? "—" : mine.my_quota == null ? "∞" : n(mine.my_quota)}
              </strong>
              <em>
                {quotaUnsupported
                  ? "서버 업데이트 뒤 표시됩니다"
                  : mine.my_quota_source === "manual"
                    ? "따로 정해진 할당 크레딧"
                    : mine.my_quota_source === "auto"
                      ? "그룹 크레딧"
                      : "그룹 한도 없음"}
              </em>
            </div>
            <div>
              <span>{periodUsageLabel(mine.limit_period)} 내 사용</span>
              <strong>{n(mine.my_used_period ?? mine.my_used_month)}</strong>
              <UsageBasis value={mine.my_period_usage} />
              <em>
                그룹 전체 {n(mine.used_period ?? mine.used_month)}
                <UsageBasis value={mine.period_usage} />
                {(mine.my_unknown_period ?? mine.my_unknown_month) ? ` · 미상 ${mine.my_unknown_period ?? mine.my_unknown_month}건` : ""}
              </em>
            </div>
            <div className={`left tone-${remainingTone(mine.my_remaining ?? null, mine.my_quota ?? null)}`}>
              <span>내 잔여 크레딧</span>
              <strong>{quotaUnsupported ? "—" : mine.my_remaining == null ? "∞" : n(mine.my_remaining)}</strong>
              <em>
                {mine.my_remaining != null && mine.my_remaining < 0
                  ? `할당 크레딧보다 ${n(Math.abs(mine.my_remaining))} 크레딧 더 썼습니다`
                  : mine.estimated ? `미상 ${mine.unknown_since_base}건 섞임 · 추정`
                    : mine.my_period_usage?.basis ? t("사용량 출처는 위 기간별 표시를 따릅니다") : t("팀 기록 장부 기준")}
              </em>
            </div>
          </div>
        )}
      </div>
    );
  }

  const pool = view.pool;
  // 손 입력 정기 크레딧이면 방식 글자(수동·자동 · 매월/매주/매일)를 서브스페이스와 같은 규칙으로. 파생(옛 서버 포함)이면 null.
  const recurringSchedule = pool && (pool.monthly_topup_source === "manual" || pool.monthly_topup_source === "none")
    ? scheduleLabel({ recurring_auto: pool.recurring_auto ?? true, recurring_period: pool.recurring_period ?? "month",
      recurring_anchor: pool.recurring_anchor ?? null, topup_day: pool.topup_day ?? 1 })
    : null;
  const groups = view.groups || [];
  const unassigned = view.unassigned;
  const total = limitTotal(groups);
  const topups = view.topups || [];
  // 인당 규칙 서버가 아니면(quota_total 없음) 몫·남음·사용률을 옛 뜻으로 잘못 그리게 된다 — 비우고 안내한다.
  const perPersonServer = groups.every((group) => group.quota_total !== undefined);
  return (
    <>
      <div className="usage-card credit-card">
        <div className="usage-card-head">
          <div>
            <h3>크레딧 풀 · {cycleLabel(view, pool?.topup_day)}</h3>
            {focusMember ? (
              <span className="credit-scope-hint">
                {`인원 · ${focusMember.name || "이름 없는 멤버"} 을(를) 고른 중 — 이 카드는 워크스페이스 전체이고, 사람별 할당 크레딧은 관리 표 '크레딧' 에 있습니다`}
              </span>
            ) : null}
          </div>
          <span>{view.configured ? `${recurringSchedule ?? `충전일 매월 ${pool?.topup_day ?? 1}일`} · ${pool?.month_usage?.basis ? t("잔액은 힉스필드 보고 · 사용은 {basis}").replace("{basis}", usageBasisText(pool.month_usage, t)) : "잔액은 힉스필드 보고 · 사용은 팀 기록 장부"}` : "프로젝트 설정에서 예산 한도(매월)와 그룹을 적으면 채워집니다"}</span>
        </div>
        {pool ? (
          <div className="credit-pool-grid">
            <div>
              {/* 출처별 이름(§15 합의 1): 손 입력 = 정기 크레딧(방식은 서브스페이스와 같은 scheduleLabel) · 파생(옛 서버 포함) = 프로젝트 예산 한도 합 */}
              <span>{recurringSchedule ? `정기 크레딧 (${recurringSchedule})` : `프로젝트 예산 한도 합 (매월 ${pool.topup_day ?? 1}일)`}</span>
              <strong>{pool.monthly_topup == null ? "없음" : n(pool.monthly_topup)}</strong>
              <em>{pool.monthly_topup == null ? (pool.monthly_topup_source === "none" ? "서브스페이스 정기 크레딧 없음" : "매월 예산 한도 없음")
                : pool.monthly_topup_source === "manual" ? "손 입력 · 이월됨" : "매월 예산 한도의 합 · 이월됨"}</em>
            </div>
            <div className={pool.topups_month?.count ? "tone-warn" : ""}>
              <span>추가 크레딧 ({cycleLabel(view, pool.topup_day)})</span>
              <strong>{pool.topups_month?.count ? `+${n(pool.topups_month.credits)}` : "없음"}</strong>
              <em>{pool.topups_month?.count ? `${pool.topups_month.count}회 · 아래 기록` : "정기 크레딧 밖 추가 크레딧"}</em>
            </div>
            <div>
              <span>{cycleLabel(view, pool.topup_day)} 사용{!pool.month_usage?.basis && ` (${t("팀 기록 장부")})`}</span>
              <strong>{n(pool.used_month)}</strong>
              <UsageBasis value={pool.month_usage} />
              {!!pool.month_usage?.unlinked_api && <small>{t("사람을 연결하지 못한 사용")} {n(pool.month_usage.unlinked_api)}</small>}
              <em>{pool.unknown_month ? pool.month_usage?.basis === "api"
                ? t("합계에 안 든 기록 {count}건").replace("{count}", String(pool.unknown_month))
                : `미상 ${pool.unknown_month}건 제외 · 미분류 포함` : "미분류 포함"}</em>
            </div>
            <div className="left">
              <span>{t("잔액")}</span>
              <strong>{n(pool.balance)}</strong>
              <em>{t("잔액은 {time}").replace("{time}", formatBalanceTime(pool.balance_meta ?? { basis: "legacy_snapshot", received_at_ms: pool.balance_seen_at ? timestampMs(pool.balance_seen_at) : null }))}</em>
            </div>
            <div>
              <span>{t("월초 확인 잔액")}</span>
              <strong>{n(pool.month_start_balance)}</strong>
              <em>{pool.month_start_day ? t("{day} 처음 확인한 잔액 · 지난달에서 넘어온 몫").replace("{day}", dayLabel(pool.month_start_day)) : t("{period} 잔액 확인 없음").replace("{period}", cycleLabel(view, pool.topup_day))}</em>
            </div>
          </div>
        ) : null}
        {topups.length ? (
          <div className="credit-topup-list">
            <span className="credit-topup-list-head">추가 크레딧 기록 · 최근 3개월</span>
            {topups.map((topup) => (
              <span className="credit-topup-item" key={topup.id}>
                <b>{dayLabel(topup.day)}</b> +{n(topup.credits)}{topup.note ? <i> · {topup.note}</i> : null}
              </span>
            ))}
          </div>
        ) : null}
      </div>

      <div className="usage-card credit-card">
        <div className="usage-card-head">
          <div><h3>그룹별 한도</h3></div>
          <span>
            {groups.length
              ? perPersonServer ? `${groups.length}그룹 · 매월 그룹 할당 크레딧 합 ${n(total)}` : `${groups.length}그룹 · 서버 업데이트 뒤 몫 표시`
              : "그룹 없음"}
          </span>
        </div>
        <div className="usage-table-scroll">
          <table className="usage-table credit-group-table">
            <thead>
              <tr><th>그룹</th><th>인원</th><th>그룹 크레딧</th><th>할당 크레딧 합계</th><th>이번 기간 사용</th><th>남음</th><th>사용률</th></tr>
            </thead>
            <tbody>
              {groups.map((group) => (
                <tr key={group.id}>
                  <td><b>{group.name}</b></td>
                  <td className="tnum">{group.member_count}</td>
                  <td className="tnum">{group.monthly_limit == null ? "∞" : `${n(group.monthly_limit)} ${periodSuffix(group.limit_period)}`}</td>
                  {/* 몫 합계 = 인당 한도 × 덮어쓰지 않은 사람 + 직접 정한 몫들. 직접 정한 몫이 있으면 그 합도 알려 준다. */}
                  <td className="tnum">
                    {!perPersonServer ? "—" : group.quota_total == null ? "∞" : autoShareLabel(group.quota_total)}
                    {perPersonServer && group.quota_fixed ? (
                      <span className="credit-est">{` · 직접 ${n(group.quota_fixed)} 포함`}</span>
                    ) : null}
                  </td>
                  <td className="tnum">
                    {n(group.used_period ?? group.used_month)}
                    <UsageBasis value={group.period_usage} />
                    <span className="credit-est"> {periodUsageLabel(group.limit_period)}{(group.unknown_period ?? group.unknown_month) ? ` · 미상 ${group.unknown_period ?? group.unknown_month}` : ""}</span>
                  </td>
                  {perPersonServer ? <GroupRemaining group={group} /> : <><td className="tnum">—</td><td>—</td></>}
                </tr>
              ))}
              {unassigned && (unassigned.member_count > 0 || unassigned.used_month > 0) ? (
                <tr className="credit-unassigned">
                  <td><b>그룹 없음</b> <span className="credit-est bad">배정 안 됨 — 힉스필드 그룹과 대조 필요</span></td>
                  <td className="tnum">{unassigned.member_count}</td>
                  <td className="tnum">—</td>
                  <td className="tnum">—</td>
                  <td className="tnum">{n(unassigned.used_month)}<UsageBasis value={unassigned.month_usage} />{unassigned.unknown_month ? <span className="credit-est"> · 미상 {unassigned.unknown_month}</span> : null}</td>
                  <td className="tnum">—</td>
                  <td><span className="credit-pct tone-bad">!</span></td>
                </tr>
              ) : null}
              {!groups.length && !(unassigned && (unassigned.member_count > 0 || unassigned.used_month > 0)) ? (
                <tr><td colSpan={7} className="usage-inline-state">프로젝트 설정 → 크레딧 풀 · 그룹에서 힉스필드 User Group 과 같은 이름으로 만드세요.</td></tr>
              ) : null}
            </tbody>
          </table>
        </div>
        <div className="credit-scope-note">사용량은 이 워크스페이스에서 쓴 전부(프로젝트 폴더 미배정 포함). 힉스필드가 한도를 강제하므로 여기서는 보여주고 경고만 합니다.</div>
      </div>

      <div className="usage-card credit-card usage-chart-card">
        <div className="usage-card-head">
          <div><h3>잔액 추이 · 최근 60일</h3></div>
          <span>{t("잔액 확인 {count}일 · 충전일 세로선 · 늘어난 곳=잔액 증가 · 점선=최근 7일 속도 예상").replace("{count}", String(view.history?.length || 0))}</span>
        </div>
        <BalanceChart history={view.history || []} month={view.month} cycleStart={view.cycle_start} topups={topups} />
      </div>
    </>
  );
}
