// 사용량 화면의 크레딧 카드 — 워크스페이스 풀 / 고른 그룹 / 고른 사람 / 일반 멤버의 '내 크레딧' 중 하나(Jay 2026-12-22 시안).
// 힉스필드가 한도를 강제하므로 여기서는 보여주고 경고만 한다. 구서버(라우트 없음)·권한 없음이면 조용히 숨긴다(useCreditPlan).
// ★그룹 한도 = 1인당 또는 그룹 전체(limit_mode, Jay 2026-12-22) — 그룹 남은 양·사용률은 몫 합계(quota_total) 기준이고 이월은 없다.
import type { ReactNode } from "react";
import { UsageBasis } from "../common/UsageBasis";
import { useT } from "../../lib/i18n";
import { usageBasisText, usagePeriodText } from "../../lib/creditUsage";
import { formatCredits as n } from "../../lib/formatCredits";
import { formatBalanceTime, timestampMs } from "../../lib/format";
import { scheduleLabel } from "../../lib/workspaceConsole";
import {
  autoShareLabel,
  type CreditGroupSummary,
  type CreditMemberUsage,
  type CreditPlanView,
  type CreditTopup,
  cycleLabel,
  isSharedLimit,
  periodSuffix,
  periodUsageLabel,
  projectDepletion,
  remainingTone,
  shortDay,
  usagePercentLabel,
} from "../../lib/creditPlan";

const NO_LIMIT = <span className="mtable-dim">제한 없음</span>;

export function Cell({ title, value, note, className = "" }: { title: ReactNode; value: ReactNode; note?: ReactNode; className?: string }) {
  return <div className={className}><span>{title}</span><strong>{value}</strong>{note ? <em>{note}</em> : null}</div>;
}

function unknownNote(count: number | undefined): string {
  return count ? ` · 미상 ${count}건` : "";
}

function MineCard({ view }: { view: CreditPlanView }) {
  const t = useT();
  const mine = view.my_group;
  // 구서버는 인당 몫 계약을 모른다 — `quota_total` 키가 없으면(09-23 '÷ 인원' 서버도 포함) 숫자를 믿지 않고
  // 서버 업데이트를 안내한다. 옛 서버도 `my_quota_source` 는 주므로 그것만으로는 못 가른다(Codex 설계 검토 2026-09-29).
  const shared = isSharedLimit(mine);
  const quotaUnsupported = Boolean(mine) && mine!.quota_total === undefined;
  if (!mine) {
    return (
      <div className="credit-scope-note">
        {view.configured ? "아직 그룹에 배정되지 않았습니다. 매니저에게 요청하세요." : "이 워크스페이스에는 아직 크레딧 그룹이 설정되지 않았습니다."}
      </div>
    );
  }
  return (
    <div className="credit-pool-grid mine">
      <Cell title="그룹" value={mine.name} note={`${mine.member_count}명`} />
      <Cell
        title={`${shared ? "그룹 크레딧" : "내 할당 크레딧"} ${periodSuffix(mine.limit_period)}`}
        value={quotaUnsupported ? "—" : mine.my_quota == null ? "∞" : n(mine.my_quota)}
        note={quotaUnsupported ? "서버 업데이트 뒤 표시됩니다"
          : shared ? `${mine.member_count}명이 함께 쓰는 한도`
          : mine.my_quota_source === "manual" ? "따로 정해진 할당 크레딧"
            : mine.my_quota_source === "auto" ? "그룹 크레딧" : "그룹 한도 없음"}
      />
      <div>
        <span>{periodUsageLabel(mine.limit_period)} 내 사용</span>
        <strong>{n(mine.my_used_period ?? mine.my_used_month)}</strong>
        <UsageBasis value={mine.my_period_usage} />
        <em>
          그룹 전체 {n(mine.used_period ?? mine.used_month)}
          <UsageBasis value={mine.period_usage} />
          {unknownNote(mine.my_unknown_period ?? mine.my_unknown_month)}
        </em>
      </div>
      <Cell
        className={`left tone-${remainingTone(mine.my_remaining ?? null, mine.my_quota ?? null)}`}
        title={shared ? "그룹 잔여 크레딧" : "내 잔여 크레딧"}
        value={quotaUnsupported ? "—" : mine.my_remaining == null ? "∞" : n(mine.my_remaining)}
        note={mine.my_remaining != null && mine.my_remaining < 0
          ? `${shared ? "그룹" : "할당"} 크레딧보다 ${n(Math.abs(mine.my_remaining))} 크레딧 더 썼습니다`
          : mine.estimated ? `미상 ${mine.unknown_since_base}건 섞임 · 추정`
            : mine.my_period_usage?.basis ? t("사용량 출처는 위 기간별 표시를 따릅니다") : t("팀 기록 장부 기준")}
      />
    </div>
  );
}

function PoolCard({ view }: { view: CreditPlanView }) {
  const t = useT();
  const pool = view.pool;
  if (!pool) return null;
  const projection = projectDepletion(view.history || [], 7, view.today);
  const cycle = cycleLabel(view, pool.topup_day);
  // 손 입력 정기 크레딧이면 방식 글자(수동·자동 · 매월/매주/매일)를 서브스페이스와 같은 규칙으로. 파생(옛 서버 포함)이면 null.
  const schedule = pool.monthly_topup_source === "manual" || pool.monthly_topup_source === "none"
    ? scheduleLabel({ recurring_auto: pool.recurring_auto ?? true, recurring_period: pool.recurring_period ?? "month",
      recurring_anchor: pool.recurring_anchor ?? null, topup_day: pool.topup_day ?? 1 })
    : null;
  return (
    <div className="credit-pool-grid">
      <Cell
        title={schedule ? `정기 크레딧 (${schedule})` : `프로젝트 예산 한도 합 (매월 ${pool.topup_day ?? 1}일)`}
        value={pool.monthly_topup == null ? "없음" : n(pool.monthly_topup)}
        note={pool.monthly_topup == null ? (pool.monthly_topup_source === "none" ? "서브스페이스 정기 크레딧 없음" : "매월 예산 한도 없음")
          : pool.monthly_topup_source === "manual" ? "손 입력 · 이월됨" : "매월 예산 한도의 합 · 이월됨"}
      />
      <Cell
        className={pool.topups_month?.count ? "tone-warn" : ""}
        title={`추가 크레딧 (${cycle})`}
        value={pool.topups_month?.count ? `+${n(pool.topups_month.credits)}` : "없음"}
        note={pool.topups_month?.count ? `${pool.topups_month.count}회 · 아래 기록` : "정기 크레딧 밖 추가 크레딧"}
      />
      <div>
        <span>{cycle} 사용{!pool.month_usage?.basis && ` (${t("팀 기록 장부")})`}</span>
        <strong>{n(pool.used_month)}</strong>
        <UsageBasis value={pool.month_usage} short />
        {!!pool.month_usage?.unlinked_api && <small>{t("사람을 연결하지 못한 사용")} {n(pool.month_usage.unlinked_api)}</small>}
        <em>{pool.unknown_month ? pool.month_usage?.basis === "api"
          ? t("합계에 안 든 기록 {count}건").replace("{count}", String(pool.unknown_month))
          : `미상 ${pool.unknown_month}건 제외 · 미분류 포함` : "미분류 포함"}</em>
      </div>
      <div className="left">
        <span>{t("잔액")}</span>
        <strong>{n(pool.balance)}{projection ? <span className="credit-warn-pill">{`이 속도면 ${shortDay(projection.depleteDay)} 소진`}</span> : null}</strong>
        <em>{t("잔액은 {time}").replace("{time}", formatBalanceTime(pool.balance_meta ?? { basis: "legacy_snapshot", received_at_ms: pool.balance_seen_at ? timestampMs(pool.balance_seen_at) : null }))}</em>
      </div>
      <Cell
        title={t("월초 확인 잔액")}
        value={n(pool.month_start_balance)}
        note={pool.month_start_day ? t("{day} 처음 확인한 잔액 · 지난달에서 넘어온 몫").replace("{day}", shortDay(pool.month_start_day)) : t("{period} 잔액 확인 없음").replace("{period}", cycle)}
      />
    </div>
  );
}

/** 추가 크레딧 기록 — 그룹·사람을 골라도 남겨 카드 높이를 지킨다. 그 대상의 값이 아니라서 '워크스페이스'를 적는다 */
function TopupList({ topups }: { topups: CreditTopup[] }) {
  return (
    <div className="credit-topup-list">
      <span className="credit-topup-list-head">워크스페이스 추가 크레딧 기록 · 최근 3개월</span>
      {topups.map((topup) => (
        <span className="credit-topup-item" key={topup.id}>
          <b>{shortDay(topup.day)}</b> +{n(topup.credits)}{topup.note ? <i> · {topup.note}</i> : null}
        </span>
      ))}
    </div>
  );
}

function BalanceCell({ view }: { view: CreditPlanView }) {
  return <Cell className="whole" title="워크스페이스 잔액" value={n(view.pool?.balance)} note="모든 그룹이 함께 쓰는 잔액" />;
}

/** 고른 그룹 — group=null 이면 '그룹 없음' 줄 */
function GroupCard({ view, group }: { view: CreditPlanView; group: CreditGroupSummary | null }) {
  if (!group) {
    const none = view.unassigned;
    return (
      <div className="credit-pool-grid">
        <Cell title="인당 크레딧" value="—" note="그룹이 없어 정해진 한도가 없습니다" />
        <Cell title="할당 합계" value="—" note={`${none?.member_count ?? 0}명`} />
        <Cell title="이번 달 사용" value={n(none?.used_month)} note={unknownNote(none?.unknown_month).replace(" · ", "")} />
        <Cell title="남음" value="—" />
        <BalanceCell view={view} />
      </div>
    );
  }
  const used = group.used_period ?? group.used_month, quota = group.quota_total, shared = isSharedLimit(group);
  return (
    <div className="credit-pool-grid">
      {/* 할당 합계를 주지 않는 옛 서버의 그룹 한도는 그룹 전체 값이다(인원으로 나누던 규칙) */}
      <Cell title={shared ? "그룹 크레딧" : "인당 크레딧"} value={quota === undefined ? "—" : group.monthly_limit == null ? NO_LIMIT : n(group.monthly_limit)}
        note={quota === undefined ? "서버 업데이트 뒤 표시됩니다" : group.monthly_limit == null ? "" : { day: "매일", week: "매주", month: "매월" }[group.limit_period ?? "month"]} />
      <Cell title="할당 합계" value={quota === undefined ? "—" : quota === null ? NO_LIMIT : autoShareLabel(quota)}
        note={quota === undefined ? "서버 업데이트 뒤 표시됩니다"
          : shared ? `${group.member_count}명이 함께 쓰는 한도` : `${group.member_count}명 몫${group.quota_fixed ? ` · 직접 ${n(group.quota_fixed)} 포함` : ""}`} />
      <Cell title={`${periodUsageLabel(group.limit_period)} 사용`} value={n(used)}
        note={`${quota ? `할당의 ${usagePercentLabel(used, quota)}` : quota === null ? "그룹 한도 없음" : ""}${unknownNote(group.unknown_period ?? group.unknown_month)}`} />
      <Cell className={`left tone-${remainingTone(group.remaining, quota ?? null)}`} title="남음"
        value={quota === undefined ? "—" : group.remaining == null ? NO_LIMIT : n(group.remaining)}
        note={group.remaining == null ? "" : group.estimated ? "이월 없음 · 추정" : "이월 없음"} />
      <BalanceCell view={view} />
    </div>
  );
}

function PersonCard({ view, member, moved, name }: { view: CreditPlanView; member: CreditMemberUsage | undefined; moved: boolean; name: string }) {
  if (!member) {
    return (
      <div className="credit-scope-note">
        {moved ? "이 사람은 지금 이 그룹에 있지 않아 한도를 표시하지 않습니다." : view.members ? "이 사람의 한도를 하나로 정할 수 없어 표시하지 않습니다." : "사람별 한도는 서버 업데이트 뒤 표시됩니다."}
      </div>
    );
  }
  const group = view.groups?.find((item) => item.id === member.group_id);
  const period = periodUsageLabel(member.limit_period);
  const groupUsed = group ? group.used_period ?? group.used_month : 0;
  const free = group ? NO_LIMIT : "—";
  return (
    <div className="credit-pool-grid">
      <Cell title={`${period} 한도`} value={member.quota == null ? free : n(member.quota)}
        note={isSharedLimit(group) ? "그룹 전체가 함께 쓰는 한도" : member.quota_source === "manual" ? "따로 정해진 한도" : member.quota_source === "auto" ? "그룹 인당 한도" : ""} />
      <Cell title={`${period} 사용`} value={n(member.used_period)}
        note={`${member.quota ? `${isSharedLimit(group) ? "그룹 전체 " : ""}한도의 ${usagePercentLabel(member.used_period, member.quota)}` : member.quota === 0 ? "" : "한도 없음"}${unknownNote(member.unknown_period)}`} />
      <Cell className={`left tone-${remainingTone(member.remaining, member.quota)}`} title={isSharedLimit(group) ? "그룹 전체 남음" : "남음"}
        value={member.remaining == null ? free : n(member.remaining)} note={member.remaining == null ? "" : "이월 없음"} />
      {group
        ? <Cell title={`${group.name} 그룹 사용`} value={n(groupUsed)}
          note={groupUsed ? `이 중 ${name} ${((member.used_period / groupUsed) * 100).toFixed(1)}%` : ""} />
        : <Cell title="그룹" value="—" note="배정이 필요합니다" />}
      <BalanceCell view={view} />
    </div>
  );
}

export function CreditPoolSection({ scope, view, error, groupId = null, person = null, tags = null }: {
  scope: "all" | "mine";
  view: CreditPlanView | null;
  error: string;
  /** 고른 그룹 id(그룹 없음 줄이면 unassigned.group_id) */
  groupId?: string | null;
  person?: { uid: string | null; name: string } | null;
  /** 제목 옆 '지금 누구 값인지' 알약 */
  tags?: ReactNode;
}) {
  const t = useT();
  if (!view) return error ? <div className="usage-error">{error}</div> : null;
  const pool = view.pool;
  if (scope === "all" && !pool) return null;
  const cycle = cycleLabel(view, pool?.topup_day);
  const found = person ? view.members?.find((item) => item.creator_uid === person.uid) : undefined;
  const member = found && groupId && (found.group_id ?? view.unassigned?.group_id) !== groupId ? undefined : found;
  const group = groupId ? view.groups?.find((item) => item.id === groupId) ?? null : null;
  const basis = person ? member?.period_usage : groupId ? group ? group.period_usage : view.unassigned?.month_usage : undefined;
  const usageText = pool?.month_usage?.basis
    ? t("잔액은 힉스필드 보고 · 사용은 {basis}").replace("{basis}", usageBasisText(pool.month_usage, t))
    : "잔액은 힉스필드 보고 · 사용은 팀 기록 장부";
  return (
    <section className="credit-card uv-part">
      <div className="mtable-section-head">
        <b>{scope === "mine" ? `내 크레딧 · ${Number(view.month.split("-")[1])}월`
          : person ? `${person.name} 크레딧` : groupId ? "그룹 크레딧" : `크레딧 풀 · ${cycle}`}</b>
        {tags}
        <span>{scope === "mine" ? "할당 크레딧은 이번 기간 기준 · 이월 없음"
          : person || groupId ? [basis?.basis && usageBasisText(basis, t), usagePeriodText(basis)].filter(Boolean).join(" · ")
            : view.configured ? usageText : "프로젝트 설정에서 예산 한도(매월)와 그룹을 적으면 채워집니다"}</span>
      </div>
      {/* 일시 실패 — 마지막 성공 값을 둔 채 카드 안에 알린다 */}
      {error ? <div className="usage-error">{error}</div> : null}
      {/* 풀 카드의 '사용' 칸에만 있는 줄(출처·연결 못 한 사용)만큼 다른 카드도 높여, 고를 때 아래가 밀리지 않게 한다 */}
      <div className={`uv-box${scope === "mine" ? "" : ` pool-lines-${3 + (pool?.month_usage?.basis ? 1 : 0) + (pool?.month_usage?.unlinked_api ? 1 : 0)}`}`}>
        {scope === "mine" ? <MineCard view={view} />
          : person ? <PersonCard view={view} member={member} moved={Boolean(found && !member)} name={person.name} />
            : groupId ? <GroupCard view={view} group={group} /> : <PoolCard view={view} />}
        {scope === "all" && view.topups?.length ? <TopupList topups={view.topups} /> : null}
      </div>
    </section>
  );
}
