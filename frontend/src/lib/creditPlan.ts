import { formatCredits } from "./formatCredits";
import type { UsageBasis } from "./creditUsage";
import type { BalanceMeta } from "../shared/contracts/hfBalance";

// 크레딧 풀 · 그룹 한도 · 잔액 추이 — 타입과 순수 계산(대시보드 카드·프로젝트 설정 창 공용).
// 힉스필드가 한도를 강제하고 우리는 보여주기·경고만 한다(Jay 2026-09-10). 서버 계약은
// backend/app/repo/manage_credit_plan.py — 몫·남은 양·미상 건수는 서버가 계산해 준다.
// ★그룹 한도 = **인당** 한도(Jay 2026-09-29). 그룹 남은 양 = 몫 합계 − 이번 기간 사용(이월 없음).

export interface BalancePoint {
  day: string; // YYYY-MM-DD (서버 KST)
  credits: number;
}

export interface CreditPool {
  month_usage?: UsageBasis;
  monthly_topup: number | null; // 파생값 — 이 워크스페이스 프로젝트들의 예산 한도(매월) 합
  monthly_topup_source?: "manual" | "derived" | "none"; // 손 입력=manual · 파생=derived · 서브스페이스 서브에 정기 없음=none(§13)
  recurring_auto?: boolean; // 충전 방식 — true=자동(매월 충전일) · false=수동 · 구서버는 없음(=자동)
  recurring_period?: LimitPeriod; // 자동 충전 주기 · 구서버는 없음(=month)
  recurring_anchor?: string | null; // 주=그 요일 · 일=그날부터
  topup_day?: number; // 매월 충전 기준일(1~31, 없는 날짜는 월말) — 달 경계
  note: string | null;
  used_month: number; // 팀 기록 장부(팩트) 이번 달 합
  unknown_month: number; // 크레딧을 모르는 건 수(0원 아님)
  balance: number | null; // 힉스필드 보고 잔액(마지막 동기화)
  balance_seen_at: string | null;
  balance_meta?: BalanceMeta;
  month_start_balance: number | null; // 이번 달 첫 관측값(계산값 아님)
  month_start_day: string | null;
  topups_month: { count: number; credits: number }; // 이번 달 긴급 충전 합·횟수
}

export interface CreditTopup {
  id: string;
  day: string; // YYYY-MM-DD
  credits: number;
  note: string | null;
  use?: TopupUse; // 구서버는 없음(= 워크스페이스 전체)
}

/** 추가 크레딧의 용도 — 그룹·사람이면 확인한 그 기간의 할당에만 더해진다(docs/CREDIT_QUOTA_DESIGN.md).
 *  1인당 그룹이면 받는 사람마다 credits 그대로, 그룹 전체 그룹이면 함께 쓰는 한도에 한 번 더한다(나누지 않는다).
 *  인원·기간은 서버가 확정한 값이고, 저장할 때는 kind 와 대상만 보낸다. */
export interface TopupUse {
  kind: "workspace" | "group" | "member";
  group_id?: string | null;
  email?: string | null;
  shared?: boolean; // 그룹 전체가 함께 쓰는 한도에 더한 기록 — 받는 사람 수가 없다
  recipient_count?: number;
  start_day?: string;
  end_day?: string;
  active_count?: number; // 지금도 적용 중인 사람 수(shared 면 1 또는 0)
  record_only?: boolean;
}

export interface PendingReceipt {
  start_ms: number;
  end_ms: number;
  day: string;
  credits: number;
  approx: boolean;
}

type ReceiptSource = Pick<PendingReceipt, "start_ms" | "end_ms"> & { found_credits: number };
export type ReceiptSaveBody = { revision: number; id: string } & (
  | ({ action: "confirm"; day: string; credits: number; note: string | null } & ReceiptSource & (
    | { kind: "topup"; use: TopupUse; expect_record_only?: boolean }
    | { kind: "regular" }
  ))
  | ({ action: "dismiss" } & ReceiptSource)
  | { action: "delete" }
);

export type TopupSaveBody = { revision: number; id: string; expect_record_only?: boolean } & (
  | { action: "add"; day: string; credits: number; note: string | null; use: TopupUse }
  | { action: "update"; day: string; credits: number; note: string | null; use?: TopupUse }
  | { action: "delete" }
);

export type LimitPeriod = "day" | "week" | "month"; // 기간마다 몫이 새로 시작한다(이월 없음, 2026-09-29)

export const DEFAULT_GROUP_COLOR = "#64748b";
export const GROUP_COLOR_PALETTE = [
  "#84cc16", "#22c55e", "#14b8a6", "#06b6d4", "#3b82f6", "#6366f1",
  "#a855f7", "#ec4899", "#ef4444", "#f97316", "#f59e0b", "#94a3b8",
] as const;
export const TOPUP_DAY_OPTIONS = Array.from({ length: 31 }, (_, index) => index + 1);

export function groupColor(value: string | null | undefined): string {
  return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : DEFAULT_GROUP_COLOR;
}

export function periodSuffix(period: LimitPeriod | undefined): string {
  return period === "day" ? "/일" : period === "week" ? "/주" : "/월";
}

export function periodUsageLabel(period: LimitPeriod | undefined): string {
  return period === "day" ? "오늘" : period === "week" ? "이번 주" : "이번 달";
}

/** 'YYYY-MM-DD' → 'M/D'. 충전 달 범위 표시용. */
export function shortDay(day: string | undefined): string {
  if (!day) return "";
  const [, m, d] = day.split("-");
  return `${Number(m)}/${Number(d)}`;
}

/** 이번 충전 달 범위 문구 — 기준일 1이면 "9월", 아니면 "9/15 ~ 10/14". */
export function cycleLabel(view: { month: string; cycle_start?: string; cycle_end?: string }, topupDay?: number): string {
  if (!view.cycle_start || !view.cycle_end || (topupDay ?? 1) === 1) return `${Number(view.month.split("-")[1])}월`;
  return `${shortDay(view.cycle_start)} ~ ${shortDay(view.cycle_end)}`;
}

/** 그룹 한도 방식 — person = 한 사람마다, group = 모두 합쳐 */
export type LimitMode = "person" | "group";
/** 그룹 전체가 함께 쓰는 한도인가 — ∞ 그룹이면 방식은 뜻이 없다 */
export const isSharedLimit = (group: { limit_mode?: LimitMode; monthly_limit: number | null } | null | undefined) =>
  group?.limit_mode === "group" && group.monthly_limit != null;

export interface CreditGroupSummary {
  period_usage?: UsageBasis;
  month_usage?: UsageBasis;
  my_period_usage?: UsageBasis;
  my_month_usage?: UsageBasis;
  id: string;
  name: string;
  monthly_limit: number | null; // 한도(방식은 limit_mode) · null = ∞
  limit_mode?: LimitMode; // 구서버는 없음(= person)
  topup_recipients?: number; // 새 추가 크레딧을 받을 수 있는 사람 수 — 편집 권한이 있는 설정 응답에만
  topup_record_only?: boolean;
  limit_period?: LimitPeriod; // 구서버는 없음(=month)
  used_period?: number; // 한도 주기 안 사용(month 면 used_month 와 같음)
  unknown_period?: number;
  my_used_period?: number; // 멤버 뷰만
  my_unknown_period?: number;
  base_start?: string; // 옛 이월 재기준점 — 2026-09-29 부터 동결(쓰지 않는다)
  base_balance?: number;
  member_count: number;
  used_month: number;
  unknown_month: number;
  remaining: number | null; // 몫 합계 − 이번 기간 사용(이월 없음) · ∞ 면 null
  unknown_since_base: number;
  estimated: boolean; // 미상 건이 섞여 추정치
  my_used_month?: number; // 멤버 뷰만
  my_unknown_month?: number;
  allowed_models?: string[]; // 그룹이 쓸 수 있는 모델(job_type, **빈 목록=제한 없음**) — 구서버는 없음
  color?: string | null; // 그룹 표시색(#rrggbb) · 구서버/NULL은 기본색
  // 사람별 몫(2026-09-23) — 구서버는 없음
  quota_fixed?: number; // 손으로 덮어쓴 몫의 합
  quota_auto?: number | null; // 덮어쓰지 않은 사람의 몫 = 인당 한도(null = 무제한)
  // 몫 합계(Σ 사람별 몫, null = 무제한). **인당 규칙 서버(2026-09-29)만** 준다 — 이 키가 없으면 옛 '÷ 인원' 서버다.
  quota_total?: number | null;
  quota_over?: boolean; // 옛 계약 — 인당 규칙 서버는 늘 false
  // 멤버 뷰만 — 내 몫은 **이번 기간** 기준
  my_quota?: number | null;
  my_quota_source?: "manual" | "auto" | "none";
  my_remaining?: number | null; // 내 몫 − 이번 기간 내 사용(음수 = 초과)
  group_carryover?: number; // 옛 계약 — 그룹 이월 폐기로 늘 0
}

/** GET /api/manage/credit-plan/my-models — 본인 그룹이 쓸 수 있는 모델(생성 창·캔버스 모델 노드가 거르는 근거). */
export interface MyModelPolicy {
  workspace_id: string;
  group_id: string | null; // null = 배정 없음(제한 없음)
  group_name: string | null;
  allowed_models: string[]; // 빈 목록 = 제한 없음(전부 사용)
  revision: number;
}

export interface CreditUnassigned {
  group_id?: string; // 사용량 조회에 넘길 id — 없으면 그 조회를 모르는 구서버
  month_usage?: UsageBasis;
  member_count: number;
  used_month: number;
  unknown_month: number;
}

export interface CreditPlanView {
  month: string;
  today?: string;
  cycle_start?: string; // 이번 충전 달 범위(기준일 기준) — 예: 09-15 ~ 10-14
  cycle_end?: string;
  configured: boolean;
  revision?: number; // 매니저만
  pool?: CreditPool; // 매니저만
  groups?: CreditGroupSummary[]; // 매니저만
  unassigned?: CreditUnassigned; // 매니저만
  topups?: CreditTopup[]; // 매니저만 · 최근 3개월 긴급 충전(최근순)
  history?: BalancePoint[]; // 매니저만 · 최근 60일
  my_group?: CreditGroupSummary | null; // 멤버만(null=배정 전)
  members?: CreditMemberUsage[]; // 매니저만 · 사람별 몫(이번 기간) — 구서버는 없음
}

export interface CreditMemberUsage {
  creator_uid: string;
  group_id: string | null;
  limit_period: LimitPeriod;
  quota: number | null; // null = 제한 없음 또는 그룹 없음
  quota_source: "manual" | "auto" | "none";
  used_period: number;
  unknown_period: number;
  remaining: number | null;
  period_usage?: UsageBasis;
}

export interface CreditPlanMember {
  hf_role?: "Owner" | "Admin" | "Member" | null;
  hf_status?: "active" | "pending" | null;
  usage?: UsageBasis;
  email: string;
  name: string;
  workspace_role: string | null;
  is_available: boolean;
  group_id: string | null;
  // 사람별 몫(2026-09-23) — 구서버는 없음
  quota?: number | null; // 손으로 덮어쓴 값(null = 자동)
  quota_effective?: number | null; // 실제 적용되는 몫(자동이면 그룹 인당 한도) · 이번 기간 추가분 포함
  quota_base?: number | null; // 추가분을 뺀 기본 몫 · 구서버는 없음(= quota_effective)
  topup_eligible?: boolean; // 이 사람에게 새로 더할 수 있는가 — 편집 권한이 있는 설정 응답에만
  topup_record_only?: boolean;
  quota_boost?: number; // 이번 기간에만 더해진 추가 크레딧 · 구서버는 없음
  quota_source?: "manual" | "auto" | "none";
  used_period?: number; // 이번 기간(그룹 주기) 내 사용
  unknown_period?: number;
  remaining?: number | null; // 몫 − 사용
}

export interface CreditPlanSettings {
  hf_synced_at?: string | null;
  hidden_members?: { email: string; name: string; last_group: string | null; hidden_at: string }[];
  workspace_id: string;
  month: string;
  today?: string;
  cycle_start?: string;
  cycle_end?: string;
  plan: {
    monthly_topup: number | null; // 손 입력이 있으면 그 값, 없으면 프로젝트 '매월 예산' 합에서 파생
    monthly_topup_source?: "manual" | "derived" | "none";
    recurring_topup?: number | null; // 손 입력 원본(null = 파생)
    derived_topup?: number | null; // 손 입력을 지우면 돌아갈 값
    recurring_auto?: boolean; // 충전 방식(true=자동 매월 · false=수동) · 구서버는 없음(=자동)
    recurring_period?: LimitPeriod; // 자동 충전 주기 · 구서버는 없음(=month)
    recurring_anchor?: string | null;
    topup_day?: number;
    note: string | null;
    revision: number;
    updated_at: string | null;
    updated_by?: string | null;
  };
  groups: CreditGroupSummary[];
  members: CreditPlanMember[];
  topups: CreditTopup[];
  topup_use_version?: number; // 2 = 추가 크레딧의 용도와 그룹 한도 방식을 아는 서버(1 은 인원으로 나누던 미완성 서버라 쓰지 않는다)
  receipt_version?: number;
  receipts?: { pending: PendingReceipt[]; regular: Omit<CreditTopup, "use">[] };
}

export const supportsTopupUse = (settings: Pick<CreditPlanSettings, "topup_use_version"> | null | undefined) => (settings?.topup_use_version ?? 0) >= 2;
/** 용도를 모르는 서버(버전 2 미만)가 준 use 는 읽는 자리에서 버린다 — 화면마다 버전을 묻지 않아도 새지 않는다 */
export const withKnownUse = <T extends Pick<CreditPlanSettings, "topup_use_version" | "topups">>(settings: T): T => (supportsTopupUse(settings)
  ? settings : { ...settings, topups: settings.topups.map(({ use: _use, ...item }) => item) });
/** 이 그룹의 방식·한도·기간을 바꾸면 끝나 버릴 추가 크레딧이 지금 적용 중인가 */
export const hasActiveBoost = (settings: CreditPlanSettings | null | undefined, groupId: string) => Boolean(settings
  && (settings.members.some((member) => member.group_id === groupId && member.quota_boost)
    || settings.topups.some(({ use }) => use?.shared && use.group_id === groupId && use.active_count)));

export interface CreditPlanSaveBody {
  revision: number;
  note: string | null;
  topup_day?: number; // 매월 충전 기준일 · 없으면 그대로
  // limit_mode/allowed_models/color: 키를 빼면 서버가 기존값을 유지한다(구버전 앱이 설정을 지우지 않게).
  groups?: { id?: string; name: string; monthly_limit: number | null; limit_period: LimitPeriod; limit_mode?: LimitMode; allowed_models?: string[]; color?: string | null }[]; // 없으면그룹·배정 그대로
  // quota: 키를 빼면 서버가 기존 몫을 유지하고, null 을 보내야 자동으로 돌아간다(구버전 저장이 몫을 지우지 않게).
  //  group_id 도 같은 규칙이라 '몫만 바꾸기'는 group_id 키 없이 보낸다.
  members?: { email: string; group_id?: string | null; quota?: number | null }[];
  recurring_topup?: number | null; // 정기 충전 손 입력 · 키 없음=그대로 · null=파생으로
  recurring_auto?: boolean; // 충전 방식 · 키 없음=그대로
  recurring_period?: LimitPeriod; // 자동 충전 주기 · 키 없음=그대로
  recurring_anchor?: string | null; // 기준 날짜 · 키 없음=그대로
  topups?: { id?: string; day: string; credits: number; note: string | null }[]; // 전체 교체 · 없으면 그대로
}

// ── 표시 판정 ──────────────────────────────────────────────────────────────
export type LimitTone = "none" | "ok" | "warn" | "bad";

/** 남은 양 기준 경고색. limit 는 그 남은 양의 기준 몫(그룹이면 몫 합계, 사람이면 내 몫).
 *  bad = 다 씀(0 이하), warn = 몫의 20% 이하, ok = 그 외, none = ∞. */
export function remainingTone(remaining: number | null, limit: number | null): LimitTone {
  if (limit == null || remaining == null) return "none";
  if (remaining <= 0) return "bad";
  if (remaining <= limit * 0.2) return "warn";
  return "ok";
}

/** 기간 사용 / 기준 몫(%). 몫 없음·0 이면 null. 그룹이면 몫 합계(quota_total)를 넘긴다. */
export function usagePercent(used: number, limit: number | null): number | null {
  if (!limit || limit <= 0) return null;
  return Math.round((used / limit) * 100);
}

/** 사용률 칸 문구 — 기준 몫이 null(무제한)이면 "∞", 0(쓸 몫 없음: 인당 한도 0·멤버 0명)이면 "—", 그 밖엔 "N%".
 *  0 을 "∞" 로 그리면 쓸 몫이 없는 그룹이 '제한 없음'처럼 보인다(Codex 코드 리뷰 2026-09-29). */
export function usagePercentLabel(used: number, base: number | null): string {
  if (base == null) return "∞";
  const percent = usagePercent(used, base);
  return percent == null ? "—" : `${percent}%`;
}

/** 유한한 **매월** 그룹의 몫 합계(∞·매일·매주 그룹 제외) — 대시보드 머리의 '몫 합' 표시용.
 *  충전액을 넘어도 정상이다(Jay 2026-09-29: 지갑은 매니저가 충전으로 채운다) — 경고에 쓰지 않는다. */
export function limitTotal(groups: { quota_total?: number | null; limit_period?: LimitPeriod }[]): number {
  return groups.reduce(
    (sum, group) => sum + ((group.limit_period ?? "month") === "month" ? group.quota_total ?? 0 : 0),
    0,
  );
}

// ── 잔액 추이 ──────────────────────────────────────────────────────────────
export function addDays(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d + n));
  return date.toISOString().slice(0, 10);
}

export function dayDiff(from: string, to: string): number {
  const [fy, fm, fd] = from.split("-").map(Number);
  const [ty, tm, td] = to.split("-").map(Number);
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86_400_000);
}

/** day 가 속한 한도 기간의 첫날 — 백엔드 manage_credit_plan.period_start 와 같은 규칙(주=월요일, 월=충전 기준일·없는 날짜는 월말). */
export function periodStartDay(day: string, period: LimitPeriod, topupDay = 1): string {
  if (period === "day") return day;
  const [y, m, d] = day.split("-").map(Number);
  if (period === "week") return addDays(day, -((new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7));
  const anchor = (month: number) => new Date(Date.UTC(y, month, Math.min(topupDay, new Date(Date.UTC(y, month + 1, 0)).getUTCDate())))
    .toISOString().slice(0, 10);
  return day >= anchor(m - 1) ? anchor(m - 1) : anchor(m - 2);
}

/** 날마다 쓴 양 → 한도 기간마다 0부터 다시 쌓은 양. days 는 기간 첫날부터 빈 날 없이 이어져 있어야 한다. */
export function accumulateByPeriod(
  days: { bucket: string; credits: number }[], period: LimitPeriod, topupDay = 1,
): Map<string, number> {
  const out = new Map<string, number>();
  let start = "", sum = 0;
  for (const { bucket, credits } of days) {
    const from = periodStartDay(bucket, period, topupDay);
    sum = from === start ? sum + credits : credits;
    start = from;
    out.set(bucket, sum);
  }
  return out;
}

/** 잔액 그래프에 마우스를 올린 날의 정보 — 확인한 날이면 그 값과 앞 확인 대비 변화·그 사이 추가·쓴 양,
 *  확인이 없는 날이면 앞뒤 확인을 이은 값(observed=false). 첫 확인 전·마지막 확인 뒤는 null. */
export interface BalanceTip {
  day: string;
  balance: number;
  observed: boolean;
  prevDay: string | null; // 앞 확인 날
  change: number | null; // 앞 확인보다 늘어난(+)·줄어든(−) 양
  topups: CreditTopup[]; // 앞 확인 다음날 ~ 이날의 추가 크레딧(확인 없는 날은 그날 것만)
  spent: number | null; // 앞 잔액 + 그 사이 추가 − 이날 잔액 (음수면 기록 밖 증가라 모름)
}

export function balanceTip(history: BalancePoint[], topups: CreditTopup[], day: string): BalanceTip | null {
  if (!history.length || dayDiff(history[0].day, day) < 0 || dayDiff(day, history[history.length - 1].day) < 0) return null;
  const at = history.findIndex((point) => point.day === day);
  if (at < 0) {
    const next = history.findIndex((point) => dayDiff(day, point.day) > 0);
    const prev = history[next - 1], after = history[next];
    const ratio = dayDiff(prev.day, day) / dayDiff(prev.day, after.day);
    return {
      day, balance: prev.credits + (after.credits - prev.credits) * ratio, observed: false,
      prevDay: prev.day, change: null, topups: topups.filter((topup) => topup.day === day), spent: null,
    };
  }
  const now = history[at], prev = at > 0 ? history[at - 1] : null;
  const between = prev ? topups.filter((topup) => dayDiff(prev.day, topup.day) > 0 && dayDiff(topup.day, day) >= 0) : topups.filter((topup) => topup.day === day);
  const added = between.reduce((sum, topup) => sum + topup.credits, 0);
  const spent = prev ? prev.credits + added - now.credits : null;
  return {
    day, balance: now.credits, observed: true, prevDay: prev?.day ?? null,
    change: prev ? now.credits - prev.credits : null, topups: between, spent: spent != null && spent >= 0 ? spent : null,
  };
}

/** 확인한 잔액 사이의 증가만 표시한다. 증가 원인은 이 값만으로 확정하지 않는다. */
export function balanceIncreaseSteps(history: BalancePoint[]): { day: string; amount: number }[] {
  const steps: { day: string; amount: number }[] = [];
  for (let i = 1; i < history.length; i += 1) {
    const delta = history[i].credits - history[i - 1].credits;
    if (delta > 0) steps.push({ day: history[i].day, amount: delta });
  }
  return steps;
}

export interface Depletion {
  perDay: number; // 최근 소진 속도(크레딧/일)
  daysLeft: number;
  depleteDay: string;
}

export function todayLocal(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

/** 최근 lookback 일의 관측으로 하루 소진 속도를 재고, 그 속도면 언제 바닥나는지. 충전(증가) 구간은 소진에서 뺀다.
 *  관측 3점 미만·소진 없음·관측 공백이 lookback 을 넘으면 null(코덱스 P2 — 공백·충전 처리). 마지막 관측이 오늘 기준
 *  lookback 일보다 오래됐으면(보고가 끊김) 예측하지 않는다. 1년 넘게 남으면 null. */
export function projectDepletion(history: BalancePoint[], lookbackDays = 7, today = todayLocal()): Depletion | null {
  if (history.length < 3) return null;
  const last = history[history.length - 1];
  if (dayDiff(last.day, today) > lookbackDays) return null;
  const window = history.filter((point) => dayDiff(point.day, last.day) <= lookbackDays);
  if (window.length < 3) return null;
  let spent = 0;
  for (let i = 1; i < window.length; i += 1) {
    const delta = window[i - 1].credits - window[i].credits;
    if (delta > 0) spent += delta;
  }
  const span = dayDiff(window[0].day, last.day);
  if (span <= 0 || spent <= 0) return null;
  const perDay = spent / span;
  const daysLeft = last.credits / perDay;
  if (!Number.isFinite(daysLeft) || daysLeft > 365) return null;
  return { perDay, daysLeft, depleteDay: addDays(last.day, Math.ceil(daysLeft)) };
}

/** 눈금 4칸의 끝값 — 값이 그래프를 거의 채우도록 촘촘한 둥근 수에서 고른다. whole = 생성 수(소수 눈금 금지) */
export function chartScaleMax(value: number, whole = false): number {
  const need = Math.max(value / 4, whole ? 1 : 0);
  if (need <= 0) return 0;
  const unit = 10 ** Math.floor(Math.log10(need));
  const step = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find((ratio) => ratio * unit >= need * 0.999999 && (!whole || Number.isInteger(ratio * unit))) ?? 10;
  return step * unit * 4;
}

// ── 숫자 입력(천 단위 구분) ────────────────────────────────────────────────
/** 입력 문자열에서 숫자만 남긴다("20,000" → "20000"). 초안은 항상 이 형태로 들고 있다. */
export function stripThousands(text: string): string {
  return text.replace(/[^\d]/g, "");
}

/** 정수 칸에 **들어온 입력**을 받을지 — 숫자(와 천 단위 쉼표·빈칸)뿐이면 숫자만 돌려주고, 아니면 null: 그 입력을 받지 않는다(칸이
 *  그대로다 — 조작 규칙 43). 전엔 `stripThousands` 로 숫자 아닌 글자를 지워서, 붙여 넣은 "1.5" 가 15 로·"-100" 이 100 으로·"1,500.50" 이
 *  150050 으로 저장됐다 — 지우면 **다른 수**가 된다. (`stripThousands` 는 이미 받아 둔 초안을 다듬는 데만 쓴다.) */
export function acceptThousands(text: string): string | null {
  const bare = text.replace(/[,\s]/g, "");
  return /^\d*$/.test(bare) ? bare : null;
}

/** 소수 칸에 들어온 입력 — 숫자와 점 하나까지 받는다(부호·둘째 점·글자가 섞이면 null). 위와 같은 까닭. */
export function acceptDecimal(text: string): string | null {
  const bare = text.replace(/[,\s]/g, "");
  return /^\d*\.?\d*$/.test(bare) ? bare : null;
}

/** 숫자 문자열을 천 단위 구분으로("20000" → "20,000"). 빈 값은 빈 문자열. */
export function formatThousands(digits: string): string {
  const clean = stripThousands(digits);
  return clean ? Number(clean).toLocaleString("en-US") : "";
}

/** 몫 표기 — 둘째 자리로 줄여 보여 줄 때 값이 달라지면 `≈` 를 붙인다(33.333… 을 33.33 으로 보여 주므로). */
export function autoShareLabel(value: number | null | undefined): string {
  if (value == null) return "—";
  const shown = formatCredits(value);
  return Number(shown.replace(/,/g, "")) === value ? shown : `≈${shown}`;
}

/** 소수를 허용하는 숫자 입력 정리 — **크레딧은 소수다**(−1.5·0.12·33.33). 사람별 몫·정기 충전 칸이 쓴다.
 *  점은 하나만 남기고(둘째 점부터는 버린다) 숫자 아닌 글자는 지운다. 그룹 한도·긴급 충전은 서버가 정수만
 *  받으므로 그쪽은 종전 `stripThousands` 를 그대로 쓴다. */
export function stripDecimal(text: string): string {
  const cleaned = text.replace(/[^\d.]/g, "");
  const [head, ...rest] = cleaned.split(".");
  return rest.length ? `${head}.${rest.join("")}` : head;
}

/** 소수 입력을 천 단위 구분으로 보여 준다("24491.5" → "24,491.5"). 입력 중인 끝점("12.")은 그대로 둔다. */
export function formatDecimal(value: string): string {
  const clean = stripDecimal(value);
  if (!clean) return "";
  const [head, tail] = clean.split(".");
  const intPart = head ? Number(head).toLocaleString("en-US") : "0";
  return tail === undefined ? intPart : `${intPart}.${tail}`;
}

/** 새 그룹에 클라이언트가 미리 붙이는 id(uuid hex 32자) — 같은 저장에 멤버 배정을 실을 수 있게. 서버가 형식·소유를 검사한다. */
export function newGroupId(): string {
  const g = globalThis.crypto as Crypto | undefined;
  if (g?.randomUUID) return g.randomUUID().replace(/-/g, "");
  let out = "";
  for (let i = 0; i < 32; i += 1) out += Math.floor(Math.random() * 16).toString(16);
  return out;
}

// ── 설정 창 초안 ────────────────────────────────────────────────────────────
export interface DraftGroup {
  id: string; // 기존 그룹은 서버 id, 새 그룹은 newGroupId()
  isNew: boolean;
  name: string;
  limitInput: string; // 숫자만 · 빈 값 + unlimited=false 는 오류
  limitPeriod: LimitPeriod;
  unlimited: boolean;
  limitMode?: LimitMode; // 없으면 보내지 않는다(서버가 기존값 유지, 구서버는 모름)
  remaining: number | null; // 서버가 준 현재 남은 양(표시용)
  usedMonth: number;
  memberCount: number; // 서버 기준(표시용) — 초안의 실제 인원은 members 로 센다
  allowedModels: string[]; // 그룹이 쓸 수 있는 모델(job_type). 빈 배열=제한 없음. 앱이 모르는 id 도 그대로 보존한다
  color: string | null; // #rrggbb · null은 서버 기본색을 그대로 유지
}

export function newDraftGroup(): DraftGroup {
  const id = newGroupId();
  const paletteIndex = Number.parseInt(id.slice(-2), 16) % GROUP_COLOR_PALETTE.length;
  return {
    id, isNew: true, name: "", limitInput: "", limitPeriod: "month", unlimited: false,
    remaining: null, usedMonth: 0, memberCount: 0, allowedModels: [], color: GROUP_COLOR_PALETTE[paletteIndex],
  };
}

export interface DraftTopup {
  id: string; // 기존은 서버 id, 새 기록은 newGroupId()
  day: string; // YYYY-MM-DD
  creditsInput: string; // 숫자만
  note: string;
  use?: string; // 용도 열쇠(topupUseKey) — 관리 표만 쓴다
  sentRevision?: number; // 보냈지만 답을 못 받은 때의 판 — 판이 그대로면 들어가지 않은 것이다. 보낸 값은 남기지 않는다(저장된 값이 그와 같아도 남이 저장한 것일 수 있다)
  seen?: boolean; // 새로 넣은 이 기록이 저장된 것을 다시 읽어 확인했다 — 없어졌으면 남이 지운 것이다
  withUse?: boolean; // 용도를 아는 서버에서 시작한 입력인가 — 도중에 서버가 바뀌면 보내지 않는다
  origin?: CreditTopup; // 사람이 마지막으로 확인한 저장된 기록(고치기 시작할 때, 또는 바뀐 값을 확인 창에서 받아들인 때) — 그사이 지워졌거나 금액·대상·적용 인원이 바뀌었는지 저장할 때 본다
}

/** 용도 ↔ 고르는 칸의 값: workspace · group:<id> · member:<email> */
export const topupUseKey = (use: TopupUse | undefined): string =>
  use?.kind === "group" ? `group:${use.group_id ?? ""}` : use?.kind === "member" ? `member:${use.email ?? ""}` : "workspace";
export function topupUseFromKey(key: string): TopupUse {
  if (key.startsWith("group:")) return { kind: "group", group_id: key.slice(6) };
  if (key.startsWith("member:")) return { kind: "member", email: key.slice(7) };
  return { kind: "workspace" };
}

/** 저장된 충전 한 건의 내용 — 확인할 때 본 것과 보낼 때의 것이 같은지 견준다. */
export const topupRowKey = (item: Pick<CreditTopup, "day" | "credits" | "note" | "use"> | undefined) =>
  item ? JSON.stringify([item.day, item.credits, item.note || "", topupUseKey(item.use), !!item.use?.record_only]) : "";

/** 자동 후보만 지난 충전 주기를 기록으로 남긴다. 주간 기준은 월요일이 아니라 정기 충전 요일이다. */
export function previousReceiptCycle(settings: CreditPlanSettings, day: string): boolean {
  const { plan, today = todayLocal() } = settings;
  if (plan.recurring_auto !== false) {
    if (plan.recurring_period === "day") return day < today;
    if (plan.recurring_period === "week" && plan.recurring_anchor) {
      return day < addDays(today, -((dayDiff(plan.recurring_anchor, today) % 7 + 7) % 7));
    }
  }
  return day < (settings.cycle_start ?? periodStartDay(today, "month", plan.topup_day));
}

export function recordOnlyTarget(settings: CreditPlanSettings, use: TopupUse): boolean {
  if (use.record_only) return true;
  if (settings.receipt_version !== 1) return false;
  if (use.kind === "group") return !!settings.groups.find((item) => item.id === use.group_id)?.topup_record_only;
  return use.kind === "member" && !!settings.members.find((item) => item.email === use.email)?.topup_record_only;
}

/** 고른 대상에게 지금 더하면 적용될 건수 — 저장된 기록의 active_count 와 같은 셈(함께 쓰는 한도·한 사람은 1) */
export function topupActiveCount(settings: CreditPlanSettings, use: TopupUse): number {
  if (recordOnlyTarget(settings, use)) return 0;
  const group = use.kind === "group" ? settings.groups.find((item) => item.id === use.group_id) : undefined;
  return group && !isSharedLimit(group) ? group.topup_recipients ?? 0 : 1;
}
/** 고른 대상에게 지금 더하면 달라지는 조건(방식·기간·인원·그 사람의 할당). */
export function topupTargetKey(settings: CreditPlanSettings, use: TopupUse): string {
  const member = use.kind === "member" ? settings.members.find((item) => item.email === use.email) : undefined;
  const group = settings.groups.find((item) => item.id === (use.kind === "group" ? use.group_id : member?.group_id));
  return use.kind === "workspace" ? "" : JSON.stringify([group?.id, group?.limit_mode, group?.monthly_limit, group?.limit_period, group?.topup_recipients,
    topupEndDay(group?.limit_period ?? "month", settings), member?.topup_eligible, member?.quota_effective, recordOnlyTarget(settings, use)]);
}

/** 지금 확인하면 적용될 기간의 마지막 날 — 그룹 기간 기준(주는 일요일, 월은 충전 달의 끝). */
export function topupEndDay(period: LimitPeriod, settings: Pick<CreditPlanSettings, "today" | "cycle_end">): string | null {
  const today = settings.today ?? todayLocal();
  if (period === "day") return today;
  if (period === "month") return settings.cycle_end ?? null;
  const end = new Date(`${today}T00:00:00Z`);
  end.setUTCDate(end.getUTCDate() + (7 - end.getUTCDay()) % 7);
  return end.toISOString().slice(0, 10);
}

export interface CreditPlanDraft {
  baseline?: CreditPlanSettings; // Fixed until this draft's edits are saved or explicitly resolved.
  topupBaseline?: CreditPlanSettings; // Independent row saves must not rebase unsaved groups.
  loadedFor: string; // workspaceId
  revision: number;
  monthlyTopup: number | null; // 파생값(예산 한도 매월 합) — 표시만
  topupDay: number; // 매월 충전 기준일(1~31, 없는 날짜는 월말)
  note: string;
  groups: DraftGroup[];
  members: CreditPlanMember[];
  topups: DraftTopup[];
  dirty: boolean;
}

export function draftFromSettings(settings: CreditPlanSettings): CreditPlanDraft {
  return {
    baseline: settings,
    topupBaseline: settings,
    loadedFor: settings.workspace_id,
    revision: settings.plan.revision,
    monthlyTopup: settings.plan.monthly_topup,
    topupDay: settings.plan.topup_day ?? 1,
    note: settings.plan.note || "",
    topups: (settings.topups || []).map((topup) => ({
      id: topup.id, day: topup.day, creditsInput: String(topup.credits), note: topup.note || "",
    })),
    groups: settings.groups.map((group) => ({
      id: group.id,
      isNew: false,
      name: group.name,
      limitInput: group.monthly_limit == null ? "" : String(group.monthly_limit),
      limitPeriod: group.limit_period ?? "month",
      limitMode: supportsTopupUse(settings) ? group.limit_mode : undefined,
      unlimited: group.monthly_limit == null,
      remaining: group.remaining,
      usedMonth: group.used_month,
      memberCount: group.member_count,
      allowedModels: [...(group.allowed_models ?? [])],
      color: group.color ?? null,
    })),
    members: settings.members.map((member) => ({ ...member })),
    dirty: false,
  };
}

function parseNonNegative(input: string): number | null | undefined {
  const text = input.trim();
  if (!text) return null;
  const value = Number(text);
  if (!Number.isInteger(value) || value < 0) return undefined;
  return value;
}

/** 긴급 충전 한 줄 검사 — 오류 문구 또는 null. */
export function validateTopup(topup: DraftTopup): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(topup.day)) return "추가 크레딧 날짜를 골라 주세요.";
  if (!parseNonNegative(topup.creditsInput)) return `추가 크레딧(${topup.day}): 크레딧을 1 이상으로 입력하세요.`;
  return null;
}

/** 초안 검사 — 오류 문구 또는 null. */
export function validateDraft(draft: CreditPlanDraft): string | null {
  for (const topup of draft.topups) {
    const error = validateTopup(topup);
    if (error) return error;
  }
  const names = new Set<string>();
  for (const group of draft.groups) {
    const name = group.name.trim();
    if (!name) return "그룹 이름을 입력하세요.";
    if (names.has(name)) return `그룹 이름이 겹칩니다: ${name}`;
    names.add(name);
    if (!group.unlimited) {
      const limit = parseNonNegative(group.limitInput);
      if (limit === undefined || limit === null) return `${name}: 한도를 0 이상의 정수로 입력하거나 '한도 없음'을 켜세요.`;
    }
  }
  return null;
}

/** 초안 → 저장 본문. 새 그룹도 클라이언트 id 를 그대로 보내므로 멤버 배정을 같은 저장에 싣는다.
 *  초안에서 사라진 그룹을 가리키는 배정은 해제(null)로 보낸다. */
export function draftToBody(draft: CreditPlanDraft): CreditPlanSaveBody {
  const validIds = new Set(draft.groups.map((group) => group.id));
  return {
    revision: draft.revision,
    note: draft.note.trim() || null,
    topup_day: draft.topupDay,
    topups: draft.topups.map((topup) => ({
      id: topup.id,
      day: topup.day,
      credits: parseNonNegative(topup.creditsInput) ?? 0,
      note: topup.note.trim() || null,
    })),
    groups: draft.groups.map((group) => ({
      id: group.id,
      name: group.name.trim(),
      monthly_limit: group.unlimited ? null : parseNonNegative(group.limitInput) ?? null,
      limit_period: group.limitPeriod,
      ...(group.limitMode ? { limit_mode: group.limitMode } : {}),
      // 설정 창은 항상 명시한다(빈 배열 = 제한 없음). 초안에 값이 없는 비정상 상태에서는 키를 빼
      // 서버가 기존값을 유지하게 한다 — 크래시도, 조용한 설정 해제도 없게.
      ...(Array.isArray(group.allowedModels) ? { allowed_models: [...group.allowedModels] } : {}),
      ...(group.color ? { color: group.color } : {}),
    })),
    members: draft.members.map((member) => ({
      email: member.email,
      group_id: member.group_id !== null && validIds.has(member.group_id) ? member.group_id : null,
    })),
  };
}

/** 긴급 충전 줄 단위 저장 본문 — 그룹·배정은 보내지 않아(서버가 그대로 둠) 편집 중인 그룹 초안을 건드리지 않는다. */
export function topupsOnlyBody(draft: CreditPlanDraft, topups: DraftTopup[]): CreditPlanSaveBody {
  return {
    revision: draft.revision,
    note: draft.note.trim() || null,
    topups: topups.map((topup) => ({
      id: topup.id,
      day: topup.day,
      credits: parseNonNegative(topup.creditsInput) ?? 0,
      note: topup.note.trim() || null,
    })),
  };
}

/** 충전 저장만 확정한다. 다른 초안의 revision·기준일은 유지해 다음 저장에서도 충돌을 검사한다. */
export function mergeTopupsFromServer(draft: CreditPlanDraft, settings: CreditPlanSettings): CreditPlanDraft {
  return {
    ...draft,
    topupBaseline: settings,
    baseline: draft.baseline ? { ...draft.baseline, topups: settings.topups } : undefined,
    monthlyTopup: settings.plan.monthly_topup,
    topups: (settings.topups || []).map((topup) => ({
      id: topup.id, day: topup.day, creditsInput: String(topup.credits), note: topup.note || "",
    })),
  };
}

/** 초안의 그룹별 실제 인원(초안 members 기준). */
export function draftMemberCount(draft: CreditPlanDraft, groupId: string): number {
  return draft.members.filter((member) => member.group_id === groupId).length;
}
