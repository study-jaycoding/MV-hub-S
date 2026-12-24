import type { CSSProperties, ReactNode } from "react";
import { UsageBasis } from "../common/UsageBasis";
import { type CreditGroupSummary, type CreditPlanView, groupColor, isSharedLimit, limitTotal, periodSuffix, periodUsageLabel, remainingTone, usagePercent } from "../../lib/creditPlan";
import { usageBasisText, usagePeriodText } from "../../lib/creditUsage";
import { formatCredits as n } from "../../lib/formatCredits";
import { useT } from "../../lib/i18n";
import { LimitMark } from "./LimitMark";

export function GroupChip({ group }: { group: CreditGroupSummary | null }) {
  return group
    ? <span className="mtable-chip mtable-group-chip" style={{ "--mtable-group-color": groupColor(group.color) } as CSSProperties}>{group.name}</span>
    : <span className="mtable-chip uv-nogroup">그룹 없음</span>;
}

/** 표에서 한 줄을 고르는 단추 — 누르면 줄의 onClick 이 받는다(키보드로도 고를 수 있게 진짜 단추) */
export function PickButton({ on, children }: { on: boolean; children: ReactNode }) {
  return <button type="button" className="uv-pick" aria-pressed={on}><i className="uv-dot" />{children}</button>;
}

/** 줄 상태 — 고른 줄은 밝게, 다른 것이 골라져 있으면 흐리게 */
export function pickClass(picked: boolean, others: boolean): string {
  return `uv-row${picked ? " uv-on" : others ? " uv-off" : ""}`;
}

const dash = <span className="mtable-dim">—</span>;
const free = <span className="mtable-dim">제한 없음</span>;

function UsedOfQuota({ used, quota, children }: { used: number; quota: ReactNode; children?: ReactNode }) {
  return <td className="num"><b>{n(used)}</b><span className="uv-of"><i>/</i>{quota}</span>{children}</td>;
}

/** 그룹별 한도 — 줄을 누르면 화면 전체가 그 그룹 값이 된다(Jay 2026-12-22). focusGroup = 고른 사람이 든 그룹(거르지는 않고 그 줄만 밝게) */
export function GroupLimitTable({ view, selected, focusGroup, onPick }: {
  view: CreditPlanView;
  selected: string | null;
  focusGroup?: string | null;
  onPick: (groupId: string) => void;
}) {
  const t = useT();
  const groups = view.groups || [];
  const none = view.unassigned;
  const noneShown = Boolean(none && (none.member_count > 0 || none.used_month > 0 || none.unknown_month > 0));
  // 인당 규칙 서버가 아니면(quota_total 없음) 몫·남음·사용률을 옛 뜻으로 잘못 그리게 된다 — 비우고 안내한다.
  const perPerson = groups.every((group) => group.quota_total !== undefined);
  // 사람도 사용도 없는 그룹은 한 줄로 접는다(통일 시안 — 빈 그룹이 표를 길게 만들었다)
  const isIdle = (group: CreditGroupSummary) => group.member_count === 0 && !isSharedLimit(group) && !(group.used_period ?? group.used_month);
  const shown = groups.filter((group) => !isIdle(group)), idle = groups.filter(isIdle);
  // 머리글 = 보이는 줄에서 가장 많은 기준(같으면 먼저 나온 것) — 첫 그룹 하나가 정하면 나머지 줄이 전부 예외로 적힌다
  const basisKey = (value: CreditGroupSummary["period_usage"]) => value?.basis ? usageBasisText(value, t) + usagePeriodText(value) : "";
  const bases = [...shown.map((group) => group.period_usage), noneShown ? none?.month_usage : undefined].filter((value) => value?.basis);
  const votes = (value: CreditGroupSummary["period_usage"]) => bases.filter((other) => basisKey(other) === basisKey(value)).length;
  const basis = bases.reduce((top, value) => top && votes(top) >= votes(value) ? top : value, undefined);
  const otherBasis = (value: CreditGroupSummary["period_usage"]) =>
    value?.basis && basisKey(value) !== basisKey(basis) ? <UsageBasis value={value} short /> : null;
  const monthly = groups.filter((group) => (group.limit_period ?? "month") === "month" && group.remaining != null);
  const stateOf = (id: string | null) => pickClass(selected != null && selected === id, selected != null || (focusGroup !== undefined && focusGroup !== id));
  return (
    <div className="uv-part">
      <div className="mtable-section-head">
        <b>그룹별 한도</b>
        <span>
          {[selected ? "다시 누르면 전체로 돌아갑니다" : "누르면 그 그룹만 봅니다",
            !perPerson ? "인당 크레딧·할당은 서버 업데이트 뒤 표시" : "",
            basis ? [usageBasisText(basis, t), usagePeriodText(basis)].filter(Boolean).join(" · ") : ""].filter(Boolean).join(" · ")}
        </span>
      </div>
      <div className="mtable-scroll uv-fill">
        <div className="uv-scroll">
          <table className="mtable-stripe uv-groups">
            <thead><tr><th>그룹</th><th className="num" title="계정 수">인원</th><th className="num">{groups.some(isSharedLimit) ? "그룹 크레딧" : "인당 크레딧"}</th><th className="num">사용 / 할당</th><th className="num">남음</th><th>사용률</th></tr></thead>
            <tbody>
              {shown.map((group) => {
                const used = group.used_period ?? group.used_month, quota = group.quota_total ?? null;
                const unknown = group.unknown_period ?? group.unknown_month;
                const tone = remainingTone(group.remaining, quota), percent = usagePercent(used, quota);
                return (
                  <tr key={group.id} className={stateOf(group.id)} onClick={() => onPick(group.id)}>
                    <td><PickButton on={selected === group.id}><GroupChip group={group} /></PickButton></td>
                    <td className="num">{group.member_count}명</td>
                    <td className="num">{!perPerson ? dash : group.monthly_limit == null ? free : <><LimitMark group={group} />{`${n(group.monthly_limit)} ${periodSuffix(group.limit_period)}`}</>}</td>
                    <UsedOfQuota used={used} quota={perPerson && quota != null
                      ? <span title={group.quota_fixed ? `직접 정한 몫 ${n(group.quota_fixed)} 포함` : undefined}>{n(quota)}</span> : dash}>
                      {(group.limit_period ?? "month") !== "month" ? <span className="credit-est"> {periodUsageLabel(group.limit_period)}</span> : null}
                      {unknown ? <span className="credit-est"> 미상 {unknown}</span> : null}
                      {otherBasis(group.period_usage)}
                    </UsedOfQuota>
                    <td className="num" title="할당 크레딧 합계 − 이번 기간 사용(이월 없음)">
                      {!perPerson ? dash : group.remaining == null ? free : n(group.remaining)}
                      {perPerson && group.estimated ? <span className="credit-est"> 추정</span> : null}
                    </td>
                    <td>{perPerson && percent != null
                      ? <span className="uv-rate"><i><b className={`tone-${tone}`} style={{ width: `${Math.min(100, percent)}%` }} /></i><em>{percent}%</em></span> : dash}</td>
                  </tr>
                );
              })}
              {noneShown && none ? (
                // group_id 가 없으면 '그룹 없음' 조회를 모르는 옛 서버다 — 누를 수 없게 둔다
                <tr className={none.group_id ? stateOf(none.group_id) : stateOf(null).replace("uv-row", "")}
                  onClick={none.group_id ? () => onPick(none.group_id!) : undefined}>
                  <td>{none.group_id ? <PickButton on={selected === none.group_id}><GroupChip group={null} /></PickButton> : <GroupChip group={null} />}</td>
                  <td className="num">{none.member_count}명</td>
                  <td className="num">{dash}</td>
                  <UsedOfQuota used={none.used_month} quota={dash}>
                    {none.unknown_month ? <span className="credit-est"> 미상 {none.unknown_month}</span> : null}
                    {otherBasis(none.month_usage)}
                  </UsedOfQuota>
                  <td className="num">{dash}</td>
                  <td><span className="mtable-chip uv-warn" title="힉스필드 그룹과 대조해 배정하세요">배정 필요</span></td>
                </tr>
              ) : null}
              {idle.length ? (
                <tr><td colSpan={6} className="mtable-dim uv-idle">{`빈 그룹 ${idle.length}개 · ${idle.map((group) => group.name).join(", ")}`}</td></tr>
              ) : null}
              {!groups.length && !noneShown ? (
                <tr><td colSpan={6} className="mtable-empty">워크스페이스 관리 표에서 힉스필드 User Group 과 같은 이름으로 그룹을 만드세요.</td></tr>
              ) : null}
            </tbody>
          </table>
        </div>
        <p className="uv-note">프로젝트에 넣지 않은 사용도 포함합니다. 한도는 힉스필드가 막고, 여기서는 보여 주기만 합니다.</p>
        <div className="uv-sum">
          <span>그룹 <b>{groups.length}개</b></span>
          <span title="그룹에 배정된 계정과 그룹 없는 계정의 합">인원 <b>{groups.reduce((sum, group) => sum + group.member_count, 0) + (none?.member_count ?? 0)}명</b></span>
          <span>이번 달 사용 <b>{n(view.pool?.used_month)}</b></span>
          {perPerson ? <span title={`매월 한도 그룹의 할당 합 ${n(limitTotal(groups))} 중`}>남음(매월 한도 그룹) <b>{monthly.length ? n(monthly.reduce((sum, group) => sum + (group.remaining ?? 0), 0)) : "—"}</b></span> : null}
        </div>
      </div>
    </div>
  );
}
