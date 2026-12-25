import { askNotice } from "../../lib/askConfirm";
import { CONFIRM_STALE, useConfirmTarget, useScopedConfirm } from "../../lib/useScopedConfirm";
import { DateField } from "./DateField";
import { UsageBasis } from "../common/UsageBasis";
import { CreditInput } from "./CreditInput";
import { CreditGridBar, CreditGridCell, useCreditGrid, type CreditChange, type CreditGrid } from "./useCreditGrid";
// PM 대시보드 '관리 표' — 엑셀 시트처럼 멤버(그룹 포함)·프로젝트·크레딧을 나눠 보고, 편집 가능한 칸은 바로 저장한다(크레딧 칸만 모아 두었다가 [N명 저장]에서 보낸다 — useCreditGrid).
// 설계: docs/MEMBER_TABLE_DESIGN.md. 표에는 자기만의 쓰기 API 가 없다 — 칸마다 기존 API 를 부른다(권한·감사 그대로).
// 저장은 직렬 큐 하나로 줄 세우고, 큐가 비면 성공·실패와 관계없이 표를 다시 읽는다(다른 창·다른 사람의 변경은 큐 밖이다).
// 재조회는 서버 표시만 갱신한다. 편집 기준과 실패한 저장 의도는 성공할 때까지 보존한다.
import { useEscapeClose } from "../../lib/useEscapeClose";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode, type SelectHTMLAttributes } from "react";
import { flushSync } from "react-dom";
import { api } from "../../api";
import {
  draftFromSettings,
  autoShareLabel,
  formatThousands,
  GROUP_COLOR_PALETTE,
  groupColor,
  hasActiveBoost,
  isSharedLimit,
  newDraftGroup,
  newGroupId,
  periodSuffix,
  previousReceiptCycle,
  recordOnlyTarget,
  remainingTone,
  stripThousands,
  TOPUP_DAY_OPTIONS,
  todayLocal,
  supportsTopupUse,
  topupActiveCount,
  topupEndDay,
  topupRowKey,
  topupTargetKey,
  topupsOnlyBody,
  topupUseFromKey,
  topupUseKey,
  validateTopup,
  type CreditPlanDraft,
  type CreditPlanSettings,
  type CreditPlanSaveBody,
  type CreditTopup,
  type DraftGroup,
  type DraftTopup,
  type LimitMode,
  type LimitPeriod,
  type PendingReceipt,
  type ReceiptSaveBody,
  type TopupSaveBody,
  type TopupUse,
} from "../../lib/creditPlan";
import { isSystemAccountEmail } from "../../lib/accountIdentity";
import { formatCredits as credits } from "../../lib/formatCredits";
import { formatBalanceTime, timestampMs } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { getAccountNamespace, getConnectionKey, subscribeAccountContext } from "../../lib/accountScope";
import { getAuthToken, subscribeAuthToken } from "../../lib/http";
import { unknownUsageLabel, usageBasisText, usagePeriodText, type UsageBasis as Basis } from "../../lib/creditUsage";
import { errorDetail, isHttpStatus, isRouteMissing } from "../../lib/http";
import { holdUnload, trackPlanningSave } from "../../lib/unloadGuard";
import { HostConfirm } from "../common/HostConfirm";
import { manageApi } from "../../lib/manageApi";
import { manageConnection, subscribeManageConnection } from "../../lib/useManageCaps";
import {
  creditAccessors,
  fillReorder,
  mainMembers,
  mainSubStates,
  mainPeople,
  groupAssignBody,
  groupColorBody,
  groupDeleteBody,
  memberQuotaBody,
  groupEditBody,
  editedBaseline, groupLimitsBody,
  groupTermsBody,
  matchesMemberQuery,
  type MemberTableData,
  type MemberTableGroup,
  type MainMember,
  type MainPerson,
  type MainPersonEntry,
  type MemberTableRow,
  type SubCreditTable,
} from "../../lib/memberTable";
import { createMutationQueue } from "../../lib/mutationQueue";
import {
  BUDGET_PERIOD_OPTIONS,
  planningBudgetInput,
  planningBudgetPeriod,
  validateProjectPlanning,
} from "../../lib/projectPlanning";
import { defaultProjectRoles, GLOBAL_ROLE_LABEL, PROJECT_ROLE_LABEL, PROJECT_ROLES, type Member } from "../../types";
import { ChevronIcon, PeopleIcon, PersonIcon } from "../common/ViewIcons";
import { GroupEditor } from "./CreditPlanFields";
import { LimitMark } from "./LimitMark";
import { PROJECT_STATUS_OPTIONS } from "./ProjectPlanningDialog";
import type { Planning } from "./types";
import { mergeCreditPlan } from "../../lib/creditPlanMerge";
import {
  consoleSchedule,
  consoleStatusOf,
  nextRecurringDay,
  PERIOD_UNIT,
  PLAN_STATUS,
  recurringEditBody,
  scheduleLabel,
  STATUS_LABEL as CONSOLE_STATUS_LABEL,
  syncConsoleStatus,
  type ConsoleStatus,
} from "../../lib/workspaceConsole";
import { AddMemberDialog, PillMenu } from "./console/ConsoleSubView";
import { ManageEditCancelled, useManageEditConflict } from "./useManageEditConflict";

const STATUS_LABEL: Record<string, string> = { approved: "승인", pending: "대기", rejected: "거절" };
const short = (label: string | undefined, fallback: string) => (label ? label.split(" · ")[0] : fallback);
// 크레딧 표기는 공용 계약을 따른다(소수 2자리 — 0.12 를 0 으로 찍던 옛 버릇을 막는다). 이름만 짧게 빌린다.
type TableSheet = "members" | "projects" | "credits";

// 시스템 부트스트랩 계정은 관리 화면 어디에도 보이지 않는다(관리자 창과 같게) — 메인 표·서브 합본 모두(Codex main 검토 P2-1)
const withoutSystemRows = (table: MemberTableData): MemberTableData =>
  ({ ...table, rows: table.rows.filter((row) => !isSystemAccountEmail(row.email)) });
const UNASSIGNED = "__unassigned__";
const GLOBAL_ROLE_ORDER = ["admin", "production_director", "product_manager", "member"] as const;
const GLOBAL_ROLE_SET = new Set<string>(GLOBAL_ROLE_ORDER);
const GROUP_COLOR_NAMES = ["라임", "초록", "청록", "시안", "파랑", "인디고", "보라", "핑크", "빨강", "주황", "노랑", "회색"];

interface TableFilters {
  members: { status: string; role: string; project: string; group: string; sub: string };
  projects: { status: string; sub: string };
  credits: { group: string; usage: string; sub: string }; // sub = 메인 합본에서 고른 서브
}

interface MemberAddState {
  options: Member[];
  projectId: string;
  uid: string;
  roles: string[];
  loading: boolean;
  saving: boolean;
  error: string;
}

interface PlanningDraft {
  baseline: Planning;
  form: Planning;
  budgetInput: string;
  touched: Partial<Record<Exclude<keyof Planning, "project_id">, true>>;
}

const planningForm = (planning: Planning): Planning => ({
  status: planning.status || "active",
  start_date: planning.start_date || null,
  due_date: planning.due_date || null,
  budget_credits: planning.budget_credits ?? null,
  budget_period: planningBudgetPeriod(planning),
  archive_after_days: planning.archive_after_days ?? 30,
  note: planning.note || null,
});
/** 같은 줄을 저장한 뒤의 초안 — 새로 받은 값 위에 내가 고친 칸만 얹는다(손대지 않은 칸의 남의 변경을 옛 값으로 덮지 않게).
 *  sent = 방금 보낸 초안. 그대로인 칸은 이미 저장됐다.
 *  내가 고친 칸을 그사이 남도 바꿨으면 그 칸의 시작값과 옛 번호를 지킨다 — 다음 저장이 409 로 묻는다.
 *  손대지 않은 칸의 기준은 늘 화면의 값과 같다 — 다르면 그 뒤의 남의 변경을 내 입력으로 알고 덮는다. */
const movePlanningDraft = (draft: PlanningDraft, planning: Planning, sent?: PlanningDraft): PlanningDraft => {
  const keys = (Object.keys(draft.touched) as (keyof PlanningDraft["touched"])[]).filter((key) => !sent || draft.form[key] !== sent.form[key]);
  const pick = (from: Planning) => Object.fromEntries(keys.map((key) => [key, from[key]])) as Partial<Planning>;
  const latest = planningForm(planning), form = { ...latest, ...pick(draft.form) };
  const start = sent ? sent.form : planningForm(draft.baseline);
  const moved = keys.every((key) => latest[key] === start[key]);
  const baseline = moved ? planning : { ...planning, ...pick(start), revision: draft.baseline.revision };
  return { baseline, form, budgetInput: planningBudgetInput(form), touched: Object.fromEntries(keys.map((key) => [key, true])) };
};

/** 저장을 걸었고 그 뒤로 아직 새로 읽지 못한 역할 칸. failed = 다시 읽기까지 끝났는데도 못 읽었다(다음 저장이 걸릴 때 적는다) */
/** 지금 연결·로그인. 저장을 건 뒤 바뀌었으면 다른 곳에 저장하지 않도록 보내지 않는다 */
const LOGIN_EXPIRED = "로그인이 만료됐습니다. 다시 로그인해 주세요.";
const NO_ACCESS = "관리 표를 볼 권한이 없습니다(관리자·Manager 전용).";
const identity = () => JSON.stringify([getAccountNamespace(), getConnectionKey(), getAuthToken(), manageConnection.identity]);
const subscribeIdentity = (notify: () => void) => {
  const remove = [subscribeAccountContext(notify), subscribeAuthToken(notify), subscribeManageConnection(notify)];
  return () => remove.forEach((unsubscribe) => unsubscribe());
};
const requireIdentity = (from: string) => {
  if (!manageConnection.verified) throw new Error("서버 연결을 확인하지 못해 보내지 않았습니다. 잠시 뒤 다시 저장해 주세요.");
  if (from !== identity()) throw new Error("그사이 연결이나 계정이 바뀌어 보내지 않았습니다. 새로 읽은 값에서 다시 골라 주세요.");
};

interface RoleCell { uid: string; projectId: string; failed?: boolean }

// 렌더 폴더 칸 — 이 PC 설정(서브스페이스 폴더 창과 같은 API·규칙)
interface FolderCell { root: string; initial: string; selected: string; state: "loading" | "ready" | "saving" | "saved" | "unread" | "error"; error?: string }

const errorText = (reason: unknown) => String(reason).replace(/^Error:\s*/, "");

const groupColorStyle = (color: string | null | undefined) => ({
  "--mtable-group-color": groupColor(color),
}) as CSSProperties;

function GroupChip({ group }: { group: MemberTableGroup | undefined }) {
  return group ? (
    <span className="mtable-chip mtable-group-chip" style={groupColorStyle(group.color)}>{group.name}</span>
  ) : (
    <span className="mtable-dim">그룹 없음</span>
  );
}

/** 펼쳐 고르는 알약 — 진짜 select 를 그대로 쓰고 모양만 알약으로(키보드·읽어 주기 유지). */
function PillSelect({ className = "", style, icon, ...props }: SelectHTMLAttributes<HTMLSelectElement> & { icon?: ReactNode }) {
  return (
    <span className={`mtable-pick ${className}`} style={style}>
      {icon}
      <select {...props} />
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
    </span>
  );
}

function AvailableChip({ value }: { value: boolean | null }) {
  return value == null ? <>—</> : <span className={`wc-chip${value ? " ok" : " pend"}`}>{value ? "확인" : "확인 전"}</span>;
}

const monthDay = (day: string) => `${Number(day.slice(5, 7))}/${Number(day.slice(8, 10))}`;

type ReceiptDraft = DraftTopup & { regular: boolean; target?: string };
const receiptKey = (workspace: string, item: PendingReceipt) => `${workspace}:${item.start_ms}:${item.end_ms}:${item.credits}`;
const receiptHint = (item: PendingReceipt) => {
  const kst = (ms: number) => new Date(ms + 9 * 3600_000).toISOString().slice(0, 16).replace("T", " ");
  const start = kst(item.start_ms), end = kst(item.end_ms);
  const offset = start.slice(0, 10) === end.slice(0, 10) ? 11 : 0;
  return `메인에서 받음 · ${start.slice(offset)}~${end.slice(offset)}${item.approx ? " · 대략" : ""}`;
};

const canTarget = (settings: CreditPlanSettings, use: TopupUse) => use.kind === "workspace" || recordOnlyTarget(settings, use)
  || !!(use.kind === "group" ? settings.groups.find((group) => group.id === use.group_id)?.topup_recipients
    : settings.members.find((member) => member.email === use.email)?.topup_eligible);

const receiptTarget = (settings: CreditPlanSettings, use: TopupUse, day: string) => use.kind === "workspace" ? ""
  : `${topupTargetKey(settings, use)}|${previousReceiptCycle(settings, day)}`;

/** 추가 크레딧의 용도 — 이름은 그 워크스페이스의 지금 그룹·사람에서 찾는다. */
const topupUseName = (use: TopupUse, table: MemberTableData) => (use.kind === "group"
  ? table.groups.find((group) => group.id === use.group_id)?.name ?? "삭제된 그룹"
  : table.rows.find((row) => row.email === use.email)?.name ?? table.credit?.members.find((member) => member.email === use.email)?.name ?? use.email);
function TopupUseChip({ use, table }: { use: TopupUse | undefined; table: MemberTableData }) {
  if (!use || use.kind === "workspace") return <span className="mtable-chip mtable-use mtable-use-workspace">워크스페이스</span>;
  return <span className={`mtable-chip mtable-use mtable-use-${use.kind}`}>{use.kind === "group" ? "그룹" : "사람"} <b>{topupUseName(use, table)}</b></span>;
}

/** 메모 칸 — 적은 메모 뒤에 누구에게 얼마, 언제까지인지 붙인다. */
function TopupNote({ item, today }: { item: CreditTopup; today: string }) {
  const use = item.use;
  if (!use || use.kind === "workspace") return <>{item.note || "—"}</>;
  if (use.record_only) return <>{item.note && `${item.note} · `}<span className="mtable-muted">기록만</span></>;
  const share = use.kind !== "group" ? "" : use.shared ? `함께 쓰는 한도 +${credits(item.credits)}`
    : !use.recipient_count ? "" : use.active_count && use.active_count < use.recipient_count
      ? `${use.recipient_count}명 중 ${use.active_count}명에게 +${credits(item.credits)}` : `${use.recipient_count}명 각자 +${credits(item.credits)}`;
  const until = !use.end_day ? "" : today > use.end_day ? `${monthDay(use.end_day)} 끝남` : use.active_count === 0 ? "적용 끝남" : `${monthDay(use.end_day)}까지`;
  return <>{item.note ? `${item.note} ` : ""}<span className="mtable-muted">{[share, until].filter(Boolean).join(" · ")}</span></>;
}

const BoostChip = ({ value }: { value: number | undefined }) => (value
  ? <span className="mtable-chip mtable-boost" title="추가 크레딧으로 이번 기간에만 더해진 할당입니다">이번 기간 +{credits(value)}</span> : null);

const WorkspaceBadge = ({ name }: { name: string }) => <span className="admin-badge proj-workspace-badge">{name}</span>;

const usageBasisKey = (value: Basis | null | undefined, t: (text: string) => string) =>
  value?.basis ? `${usageBasisText(value, t)}|${usagePeriodText(value)}|${value.collected_at_ms ?? ""}` : "";

function GroupColorInput({ label, color, disabled, onCommit }: {
  label: string;
  color: string;
  disabled: boolean;
  onCommit: (color: string) => boolean;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const commitRef = useRef(onCommit);
  const colorRef = useRef(color);
  commitRef.current = onCommit;
  colorRef.current = color;

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    const commit = () => {
      if (!commitRef.current(input.value)) input.value = colorRef.current;
    };
    // React의 color onChange는 드래그 중 input 이벤트도 받는다. 네이티브 change만 들어 최종 선택색을 저장한다.
    input.addEventListener("change", commit);
    return () => input.removeEventListener("change", commit);
  }, []);
  useEffect(() => {
    if (inputRef.current && inputRef.current.value !== color) inputRef.current.value = color;
  }, [color]);

  return <input ref={inputRef} type="color" aria-label={label} title={label} defaultValue={color} disabled={disabled} />;
}

function GroupColorPicker({ label, color, disabled, onCommit, onEditingChange }: {
  label: string;
  color: string;
  disabled: boolean;
  onCommit: (color: string) => boolean;
  onEditingChange?: (editing: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [editingColor, setEditingColor] = useState(color);
  const commitRef = useRef(onCommit);
  const [position, setPosition] = useState({ top: 0, left: 0 });
  const rootRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const presetIndex = GROUP_COLOR_PALETTE.indexOf(color as typeof GROUP_COLOR_PALETTE[number]);
  const currentColorName = presetIndex >= 0 ? GROUP_COLOR_NAMES[presetIndex] : `커스텀 ${color}`;

  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!rootRef.current?.contains(target) && !panelRef.current?.contains(target)) setOpen(false);
    };
    const closeScroll = () => setOpen(false);
    document.addEventListener("pointerdown", closeOutside);
    window.addEventListener("resize", closeScroll);
    window.addEventListener("scroll", closeScroll, true);
    return () => {
      document.removeEventListener("pointerdown", closeOutside);
      window.removeEventListener("resize", closeScroll);
      window.removeEventListener("scroll", closeScroll, true);
    };
  }, [open]);
  useEscapeClose(() => setOpen(false), open, true, true); // 펼침만 닫는다(겹 순서대로)
  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
  useEffect(() => { onEditingChange?.(open); }, [open, onEditingChange]);

  const choose = (nextColor: string) => {
    if (disabled) return false;
    const accepted = commitRef.current(nextColor);
    if (accepted) setOpen(false);
    return accepted;
  };
  const toggle = () => {
    if (disabled) return;
    if (!open) { commitRef.current = onCommit; setEditingColor(color); }
    const rect = buttonRef.current?.getBoundingClientRect();
    if (rect) {
      const width = 222;
      const height = 136;
      const below = rect.bottom + 6;
      const top = below + height > window.innerHeight - 8 ? rect.top - height - 6 : below;
      setPosition({ top: Math.max(8, top), left: Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8)) });
    }
    setOpen((current) => !current);
  };

  return (
    <div ref={rootRef} className="mtable-color-picker">
      <button
        ref={buttonRef}
        type="button"
        className="mtable-color-trigger"
        style={{ backgroundColor: color }}
        aria-label={`${label} 색상 선택 (현재 ${currentColorName})`}
        aria-expanded={open}
        aria-haspopup="dialog"
        disabled={disabled}
        onClick={toggle}
      />
      {open ? (
        <div ref={panelRef} className="mtable-color-popover" role="dialog" aria-label={`${label} 색상 팔레트`} style={position}>
          <div className="mtable-color-presets">
            {GROUP_COLOR_PALETTE.map((preset, index) => (
              <button
                key={preset}
                type="button"
                className={preset === color ? "on" : ""}
                style={{ backgroundColor: preset }}
                aria-label={`${GROUP_COLOR_NAMES[index]} 색상`}
                aria-pressed={preset === color}
                onClick={() => choose(preset)}
              />
            ))}
          </div>
          <div className="mtable-color-custom">
            <span>커스텀</span>
            <GroupColorInput label={`${label} 커스텀 색상`} color={editingColor} disabled={disabled} onCommit={choose} />
          </div>
        </div>
      ) : null}
    </div>
  );
}

const emptyFilters = (): TableFilters => ({
  members: { status: "", role: "", project: "", group: "", sub: "" },
  projects: { status: "", sub: "" },
  credits: { group: "", usage: "", sub: "" },
});

// headAction = 관리 표 단추(켜짐) — 머리의 검색칸 앞에, 불러오는 중·오류에는 따로 한 줄로 둔다(서브스페이스로 돌아갈 길).
export function MemberTable({ workspaceId = "", reloadSignal = 0, headAction }: { workspaceId?: string; reloadSignal?: number; headAction?: ReactNode }) {
  const t = useT();
  const readIdentityRef = useRef(""); // 지금 표를 읽은 연결·계정 — 저장은 이 연결로만 보낸다
  const conflict = useManageEditConflict(() => requireIdentity(readIdentityRef.current));
  const [data, setData] = useState<MemberTableData | null>(null);
  // 역할은 줄 세우지 않는다 — 저장이 하나라도 걸려 있으면(뒤이은 다시 읽기까지) 역할 단추와 멤버 추가를 잠근다. 그래서 늘 방금 읽은 줄을 기준으로 바로 나간다
  const busyRef = useRef(0);
  const [busy, setBusy] = useState(false);
  const holdRoles = (change: number) => { busyRef.current += change; setBusy(busyRef.current > 0); };
  // 저장을 건 칸은 그 뒤에 새로 읽을 때까지 값을 보이지 않고 잠근다
  const [unreadRoles, setUnreadRoles] = useState<RoleCell[]>([]);
  const rolesRead = useCallback((projectIds: string[]) => setUnreadRoles((cells) => {
    const next = cells.filter((cell) => !projectIds.includes(cell.projectId));
    return next.length === cells.length ? cells : next;
  }), []);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState<{ tone: "ok" | "bad"; text: string } | null>(null);
  const [query, setQuery] = useState("");
  const [sheet, setSheet] = useState<TableSheet>("members");
  const [savedFilters, setFilters] = useState<TableFilters>(emptyFilters);
  const [memberAdd, setMemberAdd] = useState<MemberAddState | null>(null);
  const [planningEdits, setPlanningEdits] = useState<Record<string, PlanningDraft>>({});
  const [planningBusy, setPlanningBusy] = useState<Set<string>>(new Set());
  const [planningInvalid, setPlanningInvalid] = useState<Set<string>>(new Set()); // 검사에 걸려 저장을 미룬 줄(빨간 표시)
  // 초안의 최신 값 — 칸마다 바로 저장하는 큐가 **실행되는 순간** 읽는다(렌더 전 연달아 고친 칸도 놓치지 않게)
  const planningEditsRef = useRef(planningEdits);
  planningEditsRef.current = planningEdits;
  // 크레딧 열은 모아 두었다가 [N명 저장]에서만 보낸다(Jay 2026-12-23) — 멤버 할당 · 그룹 한도 · 프로젝트 예산 · 정기 크레딧
  const quotaOrder = useRef<(string | null)[]>([]), limitOrder = useRef<(string | null)[]>([]), budgetOrder = useRef<(string | null)[]>([]), recurringOrder = useRef<(string | null)[]>(["recurring"]);
  // 그룹 배정처럼 화면을 먼저 바꾸는 저장이 실패하면 칸이 되돌아온다 — 다시 읽을 때까지 그 칸의 입력을 버리지 않는다
  const inlineDirtyRef = useRef(new Set<string>());
  // 연결을 확인하지 못한 동안도 같다
  const connected = useSyncExternalStore(subscribeManageConnection, () => manageConnection.verified);
  const settling = busy || !connected;
  const markDirty = (prefix: string) => (key: string, dirty: boolean) => { if (dirty) inlineDirtyRef.current.add(prefix + key); else inlineDirtyRef.current.delete(prefix + key); };
  const creditBase = data?.credit ?? null;
  const access = data ? creditAccessors(data) : null;
  const sharedGroups = new Set(data?.groups.filter(isSharedLimit).map((group) => group.id));
  const quotaGrid = useCreditGrid<CreditPlanSettings>({
    field: "할당 크레딧", unit: "명", decimals: true, order: quotaOrder, onDirty: markDirty(""), settling,
    cells: data && access && creditBase ? data.rows.filter((row) => row.group_id && !sharedGroups.has(row.group_id)).map((row) => ({
      key: row.email, name: row.name, value: access.quotaOf(row.email)?.quota ?? null, empty: access.unlimitedOf(row) ? "제한 없음" : "자동", base: creditBase,
      // 남이 배정에서 뺀 사람 — 아래 지워진 그룹과 같다
      locked: !inlineDirtyRef.current.has(row.email) && !creditBase.members.some((member) => member.email.toLowerCase() === row.email.toLowerCase()),
    })) : null,
  });
  const limitGrid = useCreditGrid<CreditPlanSettings>({
    field: "크레딧 한도", unit: "개", order: limitOrder, onDirty: markDirty(""), settling,
    cells: data && creditBase ? data.groups.map((group) => ({ key: group.id, name: group.name, value: group.monthly_limit, empty: "제한 없음", base: creditBase,
      // 남이 지운 그룹은 고치던 입력이 있는 동안만 보인다. 되돌린 뒤에는 원문이 없어 다시 고쳐도 저장할 수 없다
      locked: !inlineDirtyRef.current.has(group.id) && !creditBase.groups.some((item) => item.id === group.id) })) : null,
  });
  const budgetGrid = useCreditGrid<Planning>({
    field: "예산 크레딧", unit: "개", order: budgetOrder, onDirty: markDirty("budget:"), settling,
    cells: data ? data.projects.filter((project) => !project.console_managed && !project.console_limit).map((project) => ({
      key: project.id, name: project.name, value: project.planning?.budget_credits ?? null, empty: "제한 없음", base: project.planning ?? {}, locked: planningBusy.has(project.id),
    })) : null,
  });
  const recurringGrid = useCreditGrid<CreditPlanSettings>({
    field: "금액", unit: "건", decimals: true, order: recurringOrder, onDirty: markDirty(""),
    cells: creditBase ? [{ key: "recurring", name: "정기 크레딧", value: creditBase.plan.recurring_topup ?? null, empty: data?.console_limit ? "없음" : "예산 합계", base: creditBase }] : null,
  });
  const creditDirty = quotaGrid.unsaved || limitGrid.unsaved || budgetGrid.unsaved || recurringGrid.unsaved;
  useEffect(() => {
    holdUnload("member-credit", creditDirty);
  }, [creditDirty]);
  useEffect(() => () => holdUnload("member-credit", false), []);
  // 저장하지 못한 프로젝트 설정 칸(치는 중 · 틀린 조합으로 보류 · 저장 실패)은 이 표의 메모리에만 있다 — 그동안 창을 닫거나 새로고침하면
  //  브라우저가 묻는다(57회차, 작업표 설명 칸과 같게).
  useEffect(() => {
    holdUnload("member-planning", Object.keys(planningEdits).length > 0);
  }, [planningEdits]);
  useEffect(() => () => holdUnload("member-planning", false), []);
  const [groupEditor, setGroupEditor] = useState<{
    source: CreditPlanSettings;
    draft: CreditPlanDraft;
    group: DraftGroup;
  } | null>(null);
  const [topup, setTopup] = useState<DraftTopup | null>(null);
  // 일반 설정 저장 응답에는 후보가 없다. 관리 표 조회·결정 응답만 목록과 초안을 정리한다.
  const currentIdentity = useSyncExternalStore(subscribeIdentity, identity);
  const [receiptSettings, setReceiptSettings] = useState<CreditPlanSettings | null>(null);
  const [receiptDrafts, setReceiptDrafts] = useState<Record<string, ReceiptDraft>>({});
  const refreshReceipts = useCallback((settings?: CreditPlanSettings | null) => {
    const list = settings?.workspace_id === workspaceId && settings.receipt_version === 1 && supportsTopupUse(settings) ? settings.receipts : undefined;
    setReceiptSettings(list && settings ? settings : null);
    const keys = new Set(list?.pending.map((item) => receiptKey(workspaceId, item)));
    setReceiptDrafts((old) => Object.fromEntries(Object.entries(old).filter(([key]) => keys.has(key))));
  }, [workspaceId]);
  const receiptScope = useRef("");
  // 묻는 동안 표를 다시 읽으면 옛 렌더의 것은 스스로 멈춘다 — 답한 뒤엔 지금 것을 부른다(판 번호·내역은 서버가 견준다)
  const decideReceiptRef = useRef<(body: ReceiptSaveBody) => void>(() => {});
  useEffect(() => {
    receiptScope.current = workspaceId;
    refreshReceipts();
    return () => { receiptScope.current = ""; };
  }, [workspaceId, currentIdentity, refreshReceipts]);
  const [creditBusy, setCreditBusy] = useState(false);
  const [creditError, setCreditError] = useState("");
  // 그룹 삭제 확인 — 이름·배정 인원을 보여 주고 묻는다(Jay 2026-11-05 — 프로젝트 설정 창의 그룹 삭제와 같은 문구).
  // 연 순간의 크레딧 설정(source)도 쥔다 — 확인 중 표가 다시 읽혀도 본 것 기준으로 보내 바뀌었으면 409(Codex 리뷰 P1).
  const [groupDeleting, setGroupDeleting] = useConfirmTarget<{ group: MemberTableGroup; source: CreditPlanSettings }>(workspaceId, currentIdentity, connected, sheet);
  const [retries, setRetries] = useState<{ key: string; label: string; from: string; operation: () => Promise<void> }[]>([]);
  const [statusBusy, setStatusBusy] = useState(false); // 서브스페이스 서브 상태 반영 중(서브 전체 — §16)
  const [folders, setFolders] = useState<Record<string, FolderCell>>({}); // 렌더 폴더(이 PC)
  const [dragProject, setDragProject] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false); // 참가시키기 창
  const [subTables, setSubTables] = useState<SubCreditTable[] | null>(null); // 메인 멤버·크레딧 시트 합본(서브 관리 표들)
  const savedRef = useRef(false); // 저장한 뒤 서브를 아직 다 읽지 않았다
  const [subsSettling, setSubsSettling] = useState(false);
  const rolesLocked = busy || subsSettling; // 메인은 서브까지 다시 읽어야 저장이 끝난 것이다
  const [subReload, setSubReload] = useState(0); // 메인을 다시 읽지 못했어도 서브는 다시 읽는다
  const [openRows, setOpenRows] = useState<Set<string>>(new Set()); // 메인 멤버 시트에서 펼친 줄(sub:<id> · person:<email> · credit:<email>)
  const subRequestRef = useRef(0);
  const mismatchRef = useRef(false); // 앞 조회에서 서브와 메인의 프로젝트 목록이 어긋났다 — 되풀이해 읽지 않게
  const outdatedMainRef = useRef<string[] | null>(null); // 어긋난 것을 안 메인 표(그 응답의 서브 목록으로 알아본다)
  const subsReadingRef = useRef(false); // 메인을 새로 읽었는데 서브 표는 아직 옛것이다 — 옛 줄의 작성자로 역할을 보내지 않는다
  const topupSourceRef = useRef<CreditPlanSettings | null>(null);
  const dirtyRef = useRef(false);
  dirtyRef.current = !!groupEditor || !!topup || Object.keys(receiptDrafts).length > 0 || Object.keys(planningEdits).length > 0 || retries.length > 0;
  const editing = creditDirty || dirtyRef.current || Boolean(memberAdd) || addOpen;
  useEffect(() => { manageConnection.editing = editing; }, [editing]); // 연결 확인이 잠깐 실패해도 이 표를 내리지 않게(useManageCaps)
  useEffect(() => () => { manageConnection.editing = false; }, []);
  const dataRef = useRef(data);
  dataRef.current = data;
  const subTablesRef = useRef(subTables);
  subTablesRef.current = subTables;
  const ownCreditRef = useRef<CreditPlanSettings | null>(null);
  const creditRef = useRef<CreditPlanSettings | null>(null); // 그룹 저장에 쓰는 최신 원문(revision 포함)
  const requestRef = useRef(0);
  // 저장이 걸리거나 끝날 때마다 올린다 — 그 사이에 떠난 조회(reloadSignal 등)는 저장 전 값일 수 있어 버린다.
  // 안 버리면 낡은 revision 이 creditRef 를 덮어 다음 그룹 저장이 409 로 사라진다(코덱스 P1). 큐가 비면 어차피 다시 읽는다.
  const epochRef = useRef(0);
  const mainReadRef = useRef(-1); // 저장이 모두 반영된 메인 표를 읽은 때의 epoch(서브를 새로 읽어도 메인 줄이 옛것이면 역할 칸을 풀지 않는다)
  const savingRef = useRef(0); // 끝나지 않은 저장 수 — 저장 중에 온 조회는 저장 전 값일 수 있어 버린다(저장이 끝나면 다시 읽는다)
  const [readStale, setReadStale] = useState(false); // 다시 읽지 못해 서버가 계산한 인원·합계가 옛것일 수 있다
  const readFailedRef = useRef(false); // 마지막 조회가 실패했다 — 저장 결과와 함께 알린다

  const latestLoadRef = useRef<Promise<void>>(Promise.resolve());
  const supersedeRef = useRef<(next: Promise<void>) => void>(() => {});
  const load = useCallback(() => {
    // 새 조회에 밀렸으면 그 조회까지 기다린다 — 저장 뒤 잠금은 마지막으로 읽은 뒤에 푼다
    const newer = () => (latestLoadRef.current === done ? undefined : latestLoadRef.current);
    let supersede: (next: Promise<void>) => void = () => {};
    const replaced = new Promise<void>((resolve) => { supersede = resolve; });
    const run: Promise<void> = (async () => {
      const requestId = ++requestRef.current;
      const epoch = epochRef.current;
      const from = identity();
      // 연결을 확인하지 못한 동안은 읽지도 받지도 않는다 — 다른 서버의 표로 바꾸면 거기 없는 칸의 입력이 사라진다. 확인되면 다시 읽는다
      readFailedRef.current = !manageConnection.verified;
      if (!manageConnection.verified) return;
      const stale = () => {
        if (!manageConnection.verified) readFailedRef.current = true;
        return !manageConnection.verified || requestRef.current !== requestId || epochRef.current !== epoch || savingRef.current > 0 || from !== identity();
      };
      try {
        const raw = await manageApi.memberTable(workspaceId || undefined, !!workspaceId);
        if (manageConnection.check) await manageConnection.check; // 같은 갱신에서 함께 떠난 연결 확인의 결과를 본 뒤에 받는다
        if (stale()) return newer();
        readIdentityRef.current = identity();
        const next = withoutSystemRows(raw);
        const previous = dataRef.current;
        const ownCredit = ownCreditRef.current;
        const acknowledgedCredit = ownCredit && ownCredit.workspace_id === next.credit?.workspace_id && ownCredit.plan.revision === next.credit.plan.revision;
        if (previous && (dirtyRef.current || inlineDirtyRef.current.size) && (
          (previous.credit?.plan.revision !== next.credit?.plan.revision && !acknowledgedCredit) ||
          JSON.stringify(previous.projects.map((p) => p.planning)) !== JSON.stringify(next.projects.map((p) => p.planning))
        )) setNotice({ tone: "bad", text: "서버 설정이 갱신됐습니다. 편집 중인 입력과 시작값은 유지했습니다. 저장 시 변경 내용을 확인합니다." });
        creditRef.current = next.credit;
        // 바로 그린다 — 받은 뒤 그리기 전에 누른 옛 단추가 옛 작성자로 저장하지 않게
        flushSync(() => {
          refreshReceipts(next.caps.credit && next.workspace_id === workspaceId && !next.console_subs ? next.credit : null);
          setData(previous ? {
            ...next,
            groups: [...next.groups, ...previous.groups.filter((group) => (inlineDirtyRef.current.has(group.id) || inlineDirtyRef.current.has(`color:${group.id}`)) && !next.groups.some((item) => item.id === group.id))],
            rows: [...next.rows, ...previous.rows.filter((row) => inlineDirtyRef.current.has(row.email) && !next.rows.some((item) => item.email === row.email))],
          } : next);
        });
        // 메인의 서브 프로젝트 역할은 서브 표의 줄로 보인다 — 그 서브를 새로 읽었을 때 푼다
        mainReadRef.current = epoch;
        rolesRead(next.projects.filter((project) => !next.console_subs?.includes(project.workspace_id ?? "")).map((project) => project.id));
        setError("");
        setReadStale(false);
      } catch (reason) {
        // 로그인이 만료됐거나 볼 권한이 없어졌으면 앞서 읽은 이메일·크레딧도 지운다. 401 은 토큰을 먼저 지우므로 연결이 바뀐 것으로 버리기 전에 본다
        if (!isHttpStatus(reason, 401) && manageConnection.check) await manageConnection.check;
        const denied = (isHttpStatus(reason, 401) || (isHttpStatus(reason, 403) && manageConnection.verified)) && requestRef.current === requestId;
        if (denied) { setData(null); creditRef.current = null; refreshReceipts(); }
        else if (stale()) return newer();
        else if (dataRef.current) {
          setReadStale(true);
          setSubReload((count) => count + 1);
          readFailedRef.current = true;
          setNotice({ tone: "bad", text: `다시 읽지 못했습니다.${dirtyRef.current || inlineDirtyRef.current.size ? " 입력은 유지했습니다." : ""} ${String(reason)}` });
          return;
        }
        setError(
          isRouteMissing(reason)
            ? "이 서버 버전은 관리 표를 지원하지 않습니다. 공유 서버 업데이트 뒤 표시됩니다."
            : isHttpStatus(reason, 401)
              ? LOGIN_EXPIRED
            : isHttpStatus(reason, 403)
              ? NO_ACCESS
              : `관리 표를 불러오지 못했습니다. ${String(reason)}`,
        );
      }
    })();
    const done = Promise.race([run, replaced]); // 응답이 안 오는 옛 조회는 기다리지 않는다
    supersedeRef.current(done);
    supersedeRef.current = supersede;
    latestLoadRef.current = done;
    return done;
  }, [workspaceId, rolesRead, refreshReceipts]);

  useEffect(() => {
    void load();
    return () => { requestRef.current += 1; };
  }, [load, reloadSignal, connected]);

  useEffect(() => {
    setMemberAdd(null);
    setUnreadRoles([]);
    setPlanningEdits({});
    setPlanningBusy(new Set());
    setGroupEditor(null);
    setTopup(null);
    topupSourceRef.current = null;
    ownCreditRef.current = null;
    inlineDirtyRef.current.clear();
    for (const grid of [quotaGrid, limitGrid, budgetGrid, recurringGrid]) grid.reset();
    setRetries([]);
    setCreditError("");
    setFolders({});
    setAddOpen(false);
    setDragProject(null);
    // 그룹·서브 필터는 워크스페이스마다 다른 id — 넘어가면 새 표의 줄을 모두 숨길 수 있다(Codex 코드 리뷰)
    setFilters((current) => ({ ...current, members: { ...current.members, group: "", sub: "" }, projects: { ...current.projects, sub: "" }, credits: { ...current.credits, group: "", sub: "" } }));
    setOpenRows(new Set());
  }, [workspaceId]);

  // 메인 멤버·크레딧 시트 = 서브 관리 표 합본 — 그 시트를 열었을 때만, 메인 표를 다시 읽을 때마다 서브도 다시 읽는다(같은 계산·같은 숫자).
  // 요청 번호로 늦은 응답(다른 워크스페이스·옛 조회)을 버린다(Codex 설계 검토). 새 합본이 올 때까지 앞 합본을 두고, 워크스페이스·시트가 바뀌면 비운다.
  const mainSubs = data && data.workspace_id === (workspaceId || null) && (sheet === "members" || (sheet === "credits" && data.credit))
    ? data.console_subs ?? null : null;
  useEffect(() => {
    const requestId = ++subRequestRef.current;
    const epoch = epochRef.current; // 저장이 걸리기 전에 떠난 조회는 버린다 — 저장이 끝나면 메인 표와 함께 다시 읽는다
    const from = identity();
    setSubsSettling(Boolean(mainSubs?.length) && savedRef.current);
    subsReadingRef.current = Boolean(mainSubs?.length);
    if (!mainSubs?.length) { setSubTables(null); return; }
    if (!manageConnection.verified) return; // 메인 표와 같다 — 확인되면(connected) 다시 읽는다
    const left = () => !manageConnection.verified || subRequestRef.current !== requestId || from !== identity();
    void Promise.allSettled(mainSubs.map((id) => manageApi.memberTable(id).catch(async (reason) => {
      if (!isHttpStatus(reason, 401) && manageConnection.check) await manageConnection.check;
      // 실패한 서브는 다른 서브를 기다리지 않고 바로 못 읽음으로 — 그 사이 저장이 있었어도(실패에는 옛 값이 없다) 옛 역할 단추를 남기지 않는다
      // 로그인 만료(토큰이 먼저 지워져 left() 가 참이다)·권한 없음(서버가 계정으로 판정한다)은 메인 표처럼 통째로 지운다
      if (subRequestRef.current === requestId && (isHttpStatus(reason, 401) || (isHttpStatus(reason, 403) && manageConnection.verified))) {
        setData(null); creditRef.current = null;
        setError(isHttpStatus(reason, 401) ? LOGIN_EXPIRED : NO_ACCESS);
      }
      if (!left()) setSubTables((current) => [...(current ?? []).filter((sub) => sub.id !== id), { id, table: null, error: errorText(reason) }]);
      throw reason;
    }))).then(async (settled) => {
      if (manageConnection.check) await manageConnection.check;
      if (left()) return;
      setSubsSettling(false);
      if (epochRef.current !== epoch || savingRef.current) return;
      // 서브의 프로젝트가 메인이 아는 그 서브의 것과 다르거나 두 서브에 함께 있으면, 읽는 사이 생겼거나 없어졌거나 옮겨진 것이다 —
      // 섞어 쓰지 않고 메인부터 한 번 다시 읽는다. 그래도 어긋나면 그 서브는 다음 조회까지 못 읽은 것으로 둔다
      const owned = settled.map((result, index) => (result.status === "fulfilled" ? result.value.projects.filter((project) => project.workspace_id === mainSubs[index]).map((project) => project.id) : []));
      const all = owned.flat();
      const mismatched = owned.map((ids, index) => {
        const known = (dataRef.current?.projects ?? []).filter((project) => project.workspace_id === mainSubs[index]).map((project) => project.id);
        return settled[index].status === "fulfilled" && (known.some((id) => !ids.includes(id)) || ids.some((id) => !known.includes(id) || all.indexOf(id) !== all.lastIndexOf(id)));
      });
      const again = mismatched.includes(true) && !mismatchRef.current;
      mismatchRef.current = mismatched.includes(true);
      if (mismatchRef.current) outdatedMainRef.current = mainSubs;
      if (again) { void loadRef.current(); return; }
      savedRef.current = false;
      if (mainReadRef.current === epoch) rolesRead(settled.flatMap((result, index) => (result.status === "fulfilled" && !mismatched[index] ? result.value.projects.map((project) => project.id) : [])));
      flushSync(() => setSubTables(mainSubs.map((id, index) => {
        const result = settled[index];
        if (mismatched[index]) return { id, table: null, error: "프로젝트 목록이 메인과 맞지 않습니다" };
        return result.status === "fulfilled" ? { id, table: withoutSystemRows(result.value), error: "" } : { id, table: null, error: errorText(result.reason) };
      })));
      // 새 서브를 그린 뒤에 푼다. 어긋난 것을 안 메인 표면, 메인을 새로 읽을 때까지 그 줄로도 보내지 않는다
      if (subRequestRef.current === requestId) subsReadingRef.current = outdatedMainRef.current === mainSubs;
    });
  }, [mainSubs, subReload, rolesRead, connected]);

  // 렌더 폴더는 프로젝트 시트를 열 때 활성 프로젝트마다 이 PC 설정을 읽는다(서브스페이스 폴더 창과 같은 API).
  const folderKey = sheet === "projects" && data && data.workspace_id === (workspaceId || null)
    ? data.projects.filter((project) => !project.archived).map((project) => project.id).join("\n") : "";
  const folderGeneration = useRef(0);
  const readFolder = async (id: string) => {
    const generation = folderGeneration.current;
    const empty = { root: "", initial: "", selected: "" };
    setFolders((current) => ({ ...current, [id]: { ...empty, state: "loading" } }));
    let cell: FolderCell;
    try {
      const folder = await api.projectFolder(id, { tree: false });
      cell = { root: folder.root_path || "", initial: folder.root_path || "", selected: folder.selected_path || "", state: "ready" };
    } catch (reason) {
      cell = { ...empty, state: "unread", error: errorText(reason) };
    }
    if (generation === folderGeneration.current) setFolders((current) => ({ ...current, [id]: cell }));
  };
  useEffect(() => {
    if (!folderKey) return;
    for (const id of folderKey.split("\n")) void readFolder(id);
    return () => { folderGeneration.current++; };
  }, [folderKey, workspaceId]);
  const loadRef = useRef(load);
  loadRef.current = load;
  // 새로 넣던 기록이 다시 읽은 목록에 보이면 저장된 것이다 — 그 뒤 없어지면 남이 지운 것이라 다시 넣지 않는다
  useEffect(() => {
    setTopup((current) => (current && !current.origin && !current.seen && data?.credit?.topups.some((item) => item.id === current.id) ? { ...current, seen: true } : current));
  }, [data]);
  /** 그룹·크레딧 값을 마지막으로 읽거나 저장한 값으로 맞춘다 — 저장이나 다시 읽기가 실패해도 미리 바꿔 보인 값·옛 합계가 남지 않게 */
  const showSavedCredit = () => {
    const saved = creditRef.current;
    if (!saved) return;
    setData((current) => current && {
      ...current,
      credit: saved,
      rows: current.rows.map((row) => ({ ...row, group_id: saved.members.find((member) => member.email === row.email)?.group_id ?? null })),
      groups: current.groups.map((group) => {
        const item = saved.groups.find((other) => other.id === group.id);
        return item ? { ...group, color: item.color, monthly_limit: item.monthly_limit, limit_period: item.limit_period, limit_mode: item.limit_mode,
          member_count: item.member_count, quota_total: item.quota_total, remaining: item.remaining, used_period: item.used_period, unknown_period: item.unknown_period, period_usage: item.period_usage } : group;
      }),
    });
  };
  const droppedRef = useRef(""); // 저장 응답에서 빠진 사람 안내 — 뒤이은 다시 읽기의 안내가 덮지 않게
  const queue = useMemo(
    () =>
      createMutationQueue(
        async (errors) => {
          const dropped = droppedRef.current && `${droppedRef.current} · `;
          droppedRef.current = "";
          const conflict = errors.some((reason) => isHttpStatus(reason, 409));
          const failed = conflict ? `${dropped}다른 사람이 먼저 바꿨습니다.` : `${dropped}저장하지 못했습니다. ${errorDetail(errors[0])}`;
          const text = conflict ? `${failed} 최신 값을 다시 읽었습니다.` : failed;
          setNotice({ tone: "bad", text });
          showSavedCredit();
          await loadRef.current();
          if (readFailedRef.current) setNotice({ tone: "bad", text: `${failed} 최신 값도 다시 읽지 못했습니다.` });
          else if (dropped) setNotice({ tone: "bad", text }); // 다시 읽은 표의 안내가 이름을 덮는다
        },
        async () => {
          const dropped = droppedRef.current;
          droppedRef.current = "";
          await loadRef.current();
          if (readFailedRef.current) {
            showSavedCredit();
            setNotice({ tone: "bad", text: dropped ? `${dropped} · 최신 값도 다시 읽지 못했습니다.` : "저장했지만 최신 값을 다시 읽지 못했습니다." });
          } else if (dropped) setNotice({ tone: "bad", text: dropped });
        },
      ),
    [],
  );

  // 저장 한 건 — 걸 때와 끝날 때 epoch 를 올려 그 사이의 조회를 무효로 만든다.
  const save = (operation: () => Promise<void>, retained?: { key: string; label: string; from?: string }, refused?: (reason: unknown) => void) => {
    if (!busyRef.current) setUnreadRoles((cells) => cells.map((cell) => ({ ...cell, failed: true })));
    epochRef.current += 1;
    savingRef.current += 1;
    savedRef.current = true;
    holdRoles(1);
    const from = retained?.from ?? readIdentityRef.current; // 다시 저장은 처음 고른 때의 연결로 본다
    return queue.enqueue(async () => {
      try {
        if (from !== identity() || !manageConnection.verified) { setCreditBusy(false); setStatusBusy(false); setPlanningBusy(new Set()); setMemberAdd((current) => current && { ...current, saving: false }); } // 저장을 부르지 않으므로 그 안의 잠금 풀기도 여기서
        try { requireIdentity(from); } catch (reason) { refused?.(reason); throw reason; } // 저장에 들어가지 못했다 — 칸의 실패 표시를 여기서
        await operation();
        if (retained) setRetries((current) => current.filter((retry) => retry.key !== retained.key));
      } catch (reason) {
        if (retained) setRetries((current) => [...current.filter((retry) => retry.key !== retained.key), { ...retained, from, operation }]);
        throw reason;
      } finally {
        epochRef.current += 1;
        savingRef.current -= 1;
      }
    }).then(() => holdRoles(-1)); // 마지막 저장이면 다시 읽기까지 끝난 뒤다
  };
  const saveInline = (key: string, label: string, operation: () => Promise<void>) => save(operation, { key, label });
  /** seen = 고치기 시작할 때 본 가장 새 번호. 내 저장 응답이 그보다 옛것이면 먼저 합치지 않는다 — 그 뒤 본 남의 값을 옛 값과 견주게 된다 */
  const saveCredit = async (source: CreditPlanSettings, body: CreditPlanSaveBody, seen = source.plan.revision) => {
    // 창을 연 뒤나 다시 저장하기 전에 권한이 없어졌을 수 있다
    if (!dataRef.current?.caps.credit) throw new Error("크레딧을 바꿀 권한이 없어 보내지 않았습니다.");
    const own = ownCreditRef.current;
    if (own && own.plan.revision > source.plan.revision && own.plan.revision >= seen) {
      const merged = mergeCreditPlan(source, body, own);
      if (!merged.changes.some((change) => change.conflict)) { source = own; body = merged.value; }
    }
    const saved = await conflict.saveCredit(workspaceId, source, body);
    ownCreditRef.current = saved;
    creditRef.current = saved;
    return saved;
  };
  // 표가 지금 고른 워크스페이스의 것일 때만 고친다 — 전환 직후 이전 표로 새 워크스페이스에 저장하는 일을 막는다(코덱스 P0).
  // 표를 읽을 때마다 새로 서는 값(data·subTables·receipt*)은 넣지 않는다 — 30초마다 저절로 읽혀 '확인'이 버려진다. 묻는 동안 남이 바꾼 것은
  //  저장할 때 판 번호(409)·역할 재확인·충전 내역 대조가 막고 알린다. 그것으로 못 막는 둘(역할을 뺄 사람·서브의 프로젝트)은 답을 받은 뒤 지금 표와 견준다.
  const ask = useScopedConfirm(workspaceId, currentIdentity, connected, sheet, rolesLocked, creditBusy, groupEditor, topup, statusBusy);
  const inScope = (data?.workspace_id ?? "") === workspaceId;
  // planning 은 이 화면보다 늦게 추가됐다. 권한만 구형 응답과 호환하고, 원문이 없으면 기본값으로 덮지 않게 잠근다.
  const planningDataReady = Boolean(data && data.projects.every((project) => Object.prototype.hasOwnProperty.call(project, "planning")));
  const canPlan = Boolean(data && planningDataReady && (data.caps.planning ?? (data.caps.credit || data.caps.project_roles)));

  const setGroup = (row: MemberTableRow, groupId: string | null) => {
    if (!data || !inScope || !workspaceId || groupId === row.group_id) return;
    const source = data.credit;
    if (!source) return;
    const groupName = data.groups.find((group) => group.id === groupId)?.name ?? "그룹 없음";
    setData((current) => current && { ...current, rows: current.rows.map((item) => (item.email === row.email ? { ...item, group_id: groupId } : item)) });
    saveInline(`assign:${row.email}`, `${row.name} 그룹: ${groupName}`, async () => {
      await saveCredit(source, groupAssignBody(source, row.email, groupId));
      setNotice({ tone: "ok", text: `저장됨 · 그룹 (${row.name} → ${groupName})` });
    });
  };

  const openGroupEditor = (groupId?: string) => {
    const credit = creditRef.current;
    if (!credit || !inScope || !workspaceId || creditBusy) return;
    const draft = draftFromSettings(credit);
    const group = groupId ? draft.groups.find((item) => item.id === groupId) : newDraftGroup();
    if (!group) return;
    setCreditError("");
    setGroupEditor({ source: credit, draft, group });
  };

  const saveGroupEdit = (edited: DraftGroup, memberEmails: string[]) => {
    if (!groupEditor || !inScope || !workspaceId || creditBusy) return;
    // 창을 연 시점의 revision 과 멤버 배정을 기준으로 보낸다. 최신 조회값과 오래된 창 값을
    // 섞으면 다른 관리자의 변경을 409 없이 되돌릴 수 있다.
    const source = groupEditor.source;
    setCreditBusy(true);
    setCreditError("");
    save(async () => {
      try {
        await saveCredit(source, groupEditBody(source, edited, memberEmails));
        setGroupEditor(null);
        setNotice({ tone: "ok", text: `저장됨 · 그룹 (${edited.name.trim()})` });
      } catch (reason) {
        setCreditError(isHttpStatus(reason, 409)
          ? "다른 곳에서 먼저 바꿨습니다. 입력은 유지했습니다. 다시 저장해 주세요."
          : `그룹을 저장하지 못했습니다. ${String(reason).replace(/^Error:\s*/, "")}`);
        throw reason;
      } finally {
        setCreditBusy(false);
      }
    });
  };

  const saveGroupColor = (groupId: string, color: string) => {
    if (!data || !inScope || !workspaceId || creditBusy || groupEditor) return false;
    const source = data.credit;
    if (!source) return false;
    const nextColor = groupColor(color);
    setData((current) => current ? {
      ...current,
      groups: current.groups.map((group) => group.id === groupId ? { ...group, color: nextColor } : group),
      credit: current.credit ? {
        ...current.credit,
        groups: current.credit.groups.map((group) => group.id === groupId ? { ...group, color: nextColor } : group),
      } : null,
    } : current);
    setCreditBusy(true);
    setCreditError("");
    saveInline(`color:${groupId}`, `그룹 색상: ${nextColor}`, async () => {
      try {
        await saveCredit(source, groupColorBody(source, groupId, nextColor));
        setNotice({ tone: "ok", text: "저장됨 · 그룹 색상" });
      } catch (reason) {
        setCreditError(isHttpStatus(reason, 409)
          ? "다른 곳에서 먼저 바꿨습니다. 최신 값을 읽었으니 다시 저장해 주세요."
          : `그룹 색상을 저장하지 못했습니다. ${String(reason).replace(/^Error:\s*/, "")}`);
        throw reason;
      } finally {
        setCreditBusy(false);
      }
    });
    return true;
  };

  // 그룹 삭제 — 확인 창에서 [삭제]를 눌렀을 때만. 창을 연 때의 설정에서 그 그룹만 뺀 목록을 같은 크레딧 설정 API 로 저장한다.
  const openGroupDelete = (group: MemberTableGroup) => {
    if (data?.credit) setGroupDeleting({ group, source: data.credit });
  };
  const deleteGroup = ({ group, source }: { group: MemberTableGroup; source: CreditPlanSettings }) => {
    setGroupDeleting(null);
    if (!data || !inScope || !workspaceId || creditBusy || groupEditor) return;
    setCreditBusy(true);
    setCreditError("");
    save(async () => {
      try {
        await saveCredit(source, groupDeleteBody(source, group.id));
        setNotice({ tone: "ok", text: `삭제됨 · 그룹 (${group.name})` });
      } catch (reason) {
        setCreditError(isHttpStatus(reason, 409)
          ? "다른 곳에서 먼저 바꿨습니다. 최신 값을 읽었으니 다시 삭제해 주세요."
          : `그룹을 삭제하지 못했습니다. ${String(reason).replace(/^Error:\s*/, "")}`);
        throw reason;
      } finally {
        setCreditBusy(false);
      }
    });
  };

  /** 정기 크레딧 한 칸 저장(방식·주기·충전일·금액 — 서브스페이스 CreditDialog 와 같은 `recurringPlanBody`, §16).
   *  날짜는 만진 칸일 때만 바꾸고 나머지는 지금 값을 되보낸다. 서브스페이스 서브가 아니면 금액을 비울 때 프로젝트 월 예산 합(파생)으로 돌아간다. */
  const saveRecurring = async (
    patch: { value?: number | null; auto?: boolean; period?: LimitPeriod; day?: number; date?: string },
    label: string,
    changes?: CreditChange<CreditPlanSettings>[], // 금액 칸에서 왔을 때 — 고치기 시작한 때의 설정을 기준으로 보낸다
  ) => {
    if (!data || !inScope || !workspaceId || creditBusy || groupEditor) return false;
    if (patch.value != null && (!Number.isFinite(patch.value) || patch.value < 0)) return false;
    const source = changes ? changes[0].base : data.credit;
    if (!source) return false;
    const plan = source.plan;
    // 충전일(달 경계)을 옮기면 이번 주기(사용량·그룹 기간) 경계도 바뀐다 — 서브스페이스 크레딧 창과 같은 경고
    if (patch.day !== undefined && patch.day !== (plan.topup_day ?? 1)) {
      const monthEndNote = patch.day > 28 ? " (없는 날짜는 그 달 마지막 날)" : "";
      if (!await ask(`충전일을 매월 ${patch.day}일${monthEndNote}로 바꿀까요?\n이 워크스페이스의 이번 주기(사용량·그룹 기간) 경계도 ${patch.day}일 기준으로 바뀝니다.`, { confirmLabel: "바꾸기" })) return false;
    }
    const body = recurringEditBody(source, todayLocal(), patch);
    // 고른 칸이 저장 뒤 재조회 전까지 되돌아 보이지 않게(표시는 재조회 결과가 정한다)
    if (!changes) setData((current) => current && { ...current, credit: { ...source, plan: {
      ...plan,
      ...(body.recurring_auto !== undefined ? { recurring_auto: body.recurring_auto } : {}),
      ...(body.recurring_period ? { recurring_period: body.recurring_period } : {}),
      ...(body.recurring_anchor !== undefined ? { recurring_anchor: body.recurring_anchor } : {}),
      ...(body.topup_day !== undefined ? { topup_day: body.topup_day } : {}),
    } } });
    setCreditBusy(true);
    setCreditError("");
    const send = async () => {
      try {
        await saveCredit(source, body);
        if (changes) { showSavedCredit(); recurringGrid.saved(changes); }
        setNotice({ tone: "ok", text: patch.value === null && !data.console_limit ? "저장됨 · 정기 크레딧을 프로젝트 예산 한도 합으로" : `저장됨 · 정기 크레딧 (${label})` });
      } catch (reason) {
        if (changes) recurringGrid.fail(changes, errorText(reason));
        setCreditError(isHttpStatus(reason, 409)
          ? "다른 곳에서 먼저 바꿨습니다. 최신 값을 읽었으니 다시 저장해 주세요."
          : `정기 크레딧을 저장하지 못했습니다. ${String(reason).replace(/^Error:\s*/, "")}`);
        throw reason;
      } finally {
        setCreditBusy(false);
      }
    };
    if (changes) save(send, undefined, (reason) => recurringGrid.fail(changes, errorText(reason))); // 입력이 칸에 남아 있어 [저장]을 다시 누르면 된다
    else saveInline("recurring", `정기 크레딧: ${label}`, send);
    return true;
  };

  /** 크레딧 설정 한 요청으로 보내는 열(멤버 할당·그룹 한도) — 모두 저장되거나 모두 안 된다. 실패하면 입력은 칸에 남는다.
   *  그사이 남이 바꾼 칸은 충돌 창이 묻는다(`editedBaseline`). */
  const saveCreditCells = (
    grid: CreditGrid<CreditPlanSettings>,
    changes: CreditChange<CreditPlanSettings>[],
    what: string,
    field: "quota" | "limit",
    body: (source: CreditPlanSettings) => CreditPlanSaveBody,
  ) => {
    if (!data || !inScope || !workspaceId || creditBusy || groupEditor) return;
    const source = editedBaseline(changes, field);
    setCreditBusy(true);
    setCreditError("");
    save(async () => {
      try {
        const payload = body(source);
        const missing = changes.filter(({ key }) => !(field === "limit" ? payload.groups?.some((group) => group.id === key) : payload.members?.some((member) => member.email === key)));
        if (missing.length) throw new Error(`서버에서 지워진 항목입니다: ${missing.map(({ name }) => name).join(", ")}`);
        const saved = await saveCredit(source, payload, Math.max(...changes.map(({ base }) => base.plan.revision)));
        // 그사이 그룹에서 빠진 사람의 할당은 서버가 받지 않는다 — 저장됐다고 하지 않는다(다시 읽으면 그 칸이 없어지며 입력을 뺐다고 알린다)
        const grouped = new Set(saved.members.filter((member) => member.group_id).map((member) => member.email.toLowerCase()));
        const dropped = field === "quota" ? changes.filter(({ key, value }) => value !== null && !grouped.has(key.toLowerCase())) : [];
        const kept = changes.length - dropped.length;
        showSavedCredit();
        grid.saved(changes.filter((change) => !dropped.includes(change)));
        if (dropped.length) {
          droppedRef.current = `${kept ? `저장됨 · ${what} ${kept}${grid.unit} · ` : ""}그룹에서 빠져 저장하지 못했습니다: ${dropped.map(({ name }) => name).join(", ")}`;
          setNotice({ tone: "bad", text: droppedRef.current });
        } else setNotice({ tone: "ok", text: `저장됨 · ${what} ${changes.length}${grid.unit}` });
      } catch (reason) {
        grid.fail(changes, errorText(reason));
        setCreditError(isHttpStatus(reason, 409)
          ? "다른 곳에서 먼저 바꿨습니다. 입력은 그대로 두었으니 확인하고 다시 저장해 주세요."
          : `${what}을 저장하지 못했습니다. ${errorText(reason)}`);
        throw reason;
      } finally {
        setCreditBusy(false);
      }
    }, undefined, (reason) => grid.fail(changes, errorText(reason)));
  };
  /** 사람별 할당 — 비우면(null) 그룹의 1인당 한도로 돌아간다. 소속은 건드리지 않는다(본문에 group_id 키를 싣지 않는다). */
  const saveQuotas = (changes: CreditChange<CreditPlanSettings>[]) => saveCreditCells(quotaGrid, changes, "할당 크레딧", "quota",
    (source) => memberQuotaBody(source, changes.map(({ key, value }) => ({ email: key, quota: value }))));
  const saveLimits = async (changes: CreditChange<CreditPlanSettings>[]) => {
    // 한도를 없애면 이번 기간에 더한 추가 크레딧이 끝나고 되돌려도 살아나지 않는다
    const ending = changes.filter(({ key, value, base }) => value === null && (hasActiveBoost(base, key) || (data?.credit && hasActiveBoost(data.credit, key))));
    if (ending.length && !await ask(`${ending.map(({ name }) => name).join(", ")} 그룹의 한도를 바꿀까요?\n이번 기간에 더한 추가 크레딧의 적용이 끝납니다.`, { confirmLabel: "바꾸기" })) return;
    const limits = new Map(changes.map(({ key, value }) => [key, value]));
    saveCreditCells(limitGrid, changes, "그룹 한도", "limit", (source) => groupLimitsBody(source, limits));
  };

  const saveGroupTerms = async (groupId: string, monthlyLimit: number | null, limitPeriod: LimitPeriod, limitMode?: LimitMode) => {
    if (!data || !inScope || !workspaceId || creditBusy || groupEditor) return false;
    const current = data.groups.find((group) => group.id === groupId);
    if (!current || monthlyLimit !== null && (!Number.isInteger(monthlyLimit) || monthlyLimit < 0)) return false;
    if (current.monthly_limit === monthlyLimit && (current.limit_period ?? "month") === limitPeriod && (!limitMode || (current.limit_mode ?? "person") === limitMode)) return true;
    const source = data.credit;
    if (!source) return false;
    // 방식·기간을 바꾸거나 한도를 없애면 이번 기간에 더한 추가 크레딧이 끝나고 되돌려도 살아나지 않는다
    const ends = (monthlyLimit === null && current.monthly_limit !== null) || (current.limit_period ?? "month") !== limitPeriod || (limitMode !== undefined && (current.limit_mode ?? "person") !== limitMode);
    if (ends && hasActiveBoost(source, groupId) && !await ask(`${current.name} 그룹의 한도를 바꿀까요?\n이번 기간에 더한 추가 크레딧의 적용이 끝납니다.`, { confirmLabel: "바꾸기" })) return false;
    const updateGroup = <T extends { id: string; monthly_limit: number | null; limit_period?: LimitPeriod; limit_mode?: LimitMode }>(group: T): T => (
      group.id === groupId ? { ...group, monthly_limit: monthlyLimit, limit_period: limitPeriod, ...(limitMode ? { limit_mode: limitMode } : {}) } : group
    );
    setData((value) => value ? {
      ...value,
      groups: value.groups.map(updateGroup),
      credit: value.credit ? { ...value.credit, groups: value.credit.groups.map(updateGroup) } : null,
    } : value);
    setCreditBusy(true);
    setCreditError("");
    saveInline(`terms:${groupId}`, `${current.name} 한도: ${monthlyLimit ?? "∞"} (${limitPeriod}${limitMode ? ` · ${limitMode === "group" ? "그룹 전체" : "1인당"}` : ""})`, async () => {
      try {
        await saveCredit(source, groupTermsBody(source, groupId, monthlyLimit, limitPeriod, limitMode));
        setNotice({ tone: "ok", text: "저장됨 · 그룹 한도" });
      } catch (reason) {
        setCreditError(isHttpStatus(reason, 409)
          ? "다른 곳에서 먼저 바꿨습니다. 최신 값을 읽었으니 다시 저장해 주세요."
          : `그룹 한도를 저장하지 못했습니다. ${String(reason).replace(/^Error:\s*/, "")}`);
        throw reason;
      } finally {
        setCreditBusy(false);
      }
    });
    return true;
  };

  // 용도를 아는 서버에서는 한 건씩 저장한다 — 충돌은 합치지 않고 다시 읽은 값(인원·금액·기간)을 보고 다시 누르게 한다.
  // checked = 확인 창·미리보기가 본 설정. 줄을 서는 사이 다른 저장이 끝나 설정이 바뀌었으면, 그 기록이나 대상이 그대로일 때만 새 revision 으로 보낸다.
  const writeTopup = async (checked: CreditPlanSettings, id: string, use: TopupUse, body: (source: CreditPlanSettings) => TopupSaveBody) => {
    if (!dataRef.current?.caps.credit) throw new Error("크레딧을 바꿀 권한이 없어 보내지 않았습니다.");
    const base = creditRef.current ?? checked;
    const state = (settings: CreditPlanSettings) => {
      const row = settings.topups.find((item) => item.id === id);
      return `${topupRowKey(row)}|${row?.use?.active_count ?? ""}|${topupTargetKey(settings, use)}`;
    };
    if (!supportsTopupUse(base) || state(base) !== state(checked)) throw new Error("저장하는 사이 내용이 바뀌었습니다. 확인하고 다시 저장해 주세요.");
    const saved = await manageApi.saveTopup(workspaceId, body(base));
    ownCreditRef.current = saved;
    creditRef.current = saved;
    showSavedCredit(); // 뒤이은 조회가 실패해도 다음 확인 창은 방금 더한 것을 안다
  };

  const startTopup = () => {
    if (!data?.credit || !inScope || !workspaceId) return;
    setCreditError("");
    topupSourceRef.current = data.credit;
    setTopup({ id: newGroupId(), day: todayLocal(), creditsInput: "", note: "", use: "workspace", withUse: supportsTopupUse(data.credit) });
  };

  const editTopup = (item: CreditTopup) => {
    if (!inScope || !workspaceId || creditBusy || topup) return;
    setCreditError("");
    topupSourceRef.current = data?.credit ?? null;
    setTopup({ id: item.id, day: item.day, creditsInput: String(item.credits), note: item.note || "", use: topupUseKey(item.use), withUse: supportsTopupUse(data?.credit), origin: item });
  };

  const saveTopup = async () => {
    if (!topup || !inScope || !workspaceId || creditBusy) return;
    const invalid = validateTopup(topup);
    if (invalid) {
      setCreditError(invalid);
      return;
    }
    const pending = { ...topup };
    const latest = data?.credit ? creditRef.current ?? data.credit : null;
    if (!latest || supportsTopupUse(latest) !== Boolean(pending.withUse)) {
      setCreditError("추가 크레딧을 넣는 조건이 그사이 바뀌었습니다. 취소한 뒤 다시 넣어 주세요.");
      return;
    }
    // 용도를 아는 서버: 확인도 전송도 지금 설정 하나로 한다. 구서버: 입력을 시작한 때의 설정으로 보내 충돌 합치기에 맡긴다.
    const source = pending.withUse ? latest : topupSourceRef.current ?? latest;
    if (pending.withUse) {
      const now = source.topups.find((item) => item.id === pending.id);
      const same = (item: Pick<CreditTopup, "day" | "credits" | "note" | "use">) => topupRowKey(item) === topupRowKey(now);
      const mine = { day: pending.day, credits: Number(stripThousands(pending.creditsInput)), note: pending.note.trim() || null, use: topupUseFromKey(pending.use ?? "workspace") };
      const savedFor = now?.use && now.use.kind !== "workspace" && data ? `${now.use.kind === "group" ? "그룹" : "사람"} ${topupUseName(now.use, data)}` : "";
      // 대상은 한 번 정하면 못 바꾼다 — 남이 먼저 다른 대상에게 더했으면 그 할당을 내 금액으로 바꾸지 않는다
      if (savedFor && topupUseKey(now?.use) !== topupUseKey(mine.use)) {
        setCreditError(`다른 사람이 이 추가 크레딧을 ${savedFor}${now?.use?.record_only ? " 용도로 먼저 기록했습니다" : "에게 먼저 더했습니다"}. 취소한 뒤 기록을 확인해 주세요.`);
        return;
      }
      // 답을 못 받은 저장이 들어갔다가 지워졌는지 알 수 없다 — 판이 그대로면 들어가지 않은 것이라 묻지 않는다
      if (!now && !pending.origin && !pending.seen && pending.sentRevision !== undefined && source.plan.revision !== pending.sentRevision
        && !await ask("앞서 저장한 결과를 확인하지 못했습니다. 저장된 것을 다른 사람이 지웠을 수 있습니다.\n기록에 없는 것이 맞으면 새로 넣을까요?", { confirmLabel: "추가" })) return;
      // 기준은 사람이 마지막으로 확인한 기록(origin)뿐이다 — 답을 못 받은 내 전송값과 같다는 것으로 내 것이라 치지 않는다
      const rowSame = Boolean(pending.origin && same(pending.origin));
      // 내 입력에는 기록 전용 표식이 없다. 이미 본 기록이면 당시 표식의 변경도 확인한다.
      const mineSame = same({ ...mine, use: { ...mine.use, record_only: (pending.origin ?? now)?.use?.record_only } });
      const seenUse = pending.origin?.use && pending.origin.use.kind !== "workspace" ? pending.origin.use : null;
      const active = savedFor ? now?.use?.active_count ?? 0 : 0;
      const activeSame = !savedFor || active === (seenUse ? seenUse.active_count ?? 0 : topupActiveCount(topupSourceRef.current ?? source, mine.use));
      // 적용 인원이 다르면 내 입력이 지금 값과 같아도 다시 확인한다
      if (now && (!activeSame || !(rowSame || mineSame))) {
        const applied = !savedFor ? "" : now.use?.record_only ? " · 기록만" : !active ? " · 적용 끝남" : now.use?.shared ? " · 함께 쓰는 한도에 적용 중" : ` · ${active}명 적용 중`;
        if (!await ask(`${rowSame || mineSame ? "이 추가 크레딧을 적용받는 인원이 그사이 바뀌었습니다." : pending.sentRevision !== undefined ? "앞서 저장한 결과를 확인하지 못했고, 지금 저장된 값이 내 입력과 다릅니다." : "이 추가 크레딧을 다른 사람이 먼저 바꿨습니다."}\n지금 저장된 값: ${now.day} · ${credits(now.credits)}${now.note ? ` · ${now.note}` : ""}${savedFor ? ` · ${savedFor}` : ""}${applied}\n내가 입력한 값으로 저장할까요?`, { confirmLabel: "저장" })) return;
        pending.origin = now;
        setTopup((current) => (current?.id === pending.id ? { ...current, origin: now } : current));
      }
      // 고른 대상이 목록에서 사라지면 칸은 다른 이름을 보인다 — 보이지 않는 대상으로 보내지 않는다
      if (topupUseKey(now?.use) === "workspace" && !canTarget(source, mine.use)) {
        setCreditError("고른 그룹·사람에게는 지금 더할 수 없습니다. 용도를 다시 골라 주세요.");
        return;
      }
      const seen = topupSourceRef.current;
      if (seen && topupUseKey(now?.use) === "workspace" && topupTargetKey(seen, mine.use) !== topupTargetKey(source, mine.use)) {
        topupSourceRef.current = source;
        setCreditError("고른 대상의 인원이나 한도가 그사이 바뀌었습니다. 오른쪽 내용을 확인하고 다시 저장해 주세요.");
        return;
      }
    }
    if (pending.use && pending.use !== "workspace" && pending.day > (source.today ?? todayLocal())) {
      setCreditError("앞으로의 날짜로는 그룹·사람에게 더할 수 없습니다. 오늘이나 지난 날짜를 골라 주세요.");
      return;
    }
    setCreditBusy(true);
    setCreditError("");
    save(async () => {
      let sentAt: number | null = null;
      try {
        const draft = draftFromSettings(source);
        const editing = draft.topups.some((item) => item.id === pending.id);
        if (supportsTopupUse(source)) {
          await writeTopup(source, pending.id, topupUseFromKey(pending.use ?? "workspace"), (base) => {
            const current = base.topups.find((item) => item.id === pending.id);
            const values = { revision: base.plan.revision, id: pending.id, day: pending.day, credits: Number(stripThousands(pending.creditsInput)), note: pending.note.trim() || null };
            const use = topupUseFromKey(pending.use ?? "workspace");
            if (!current && (pending.origin || pending.seen)) throw new Error(`${pending.origin ? "고치던" : "앞서 저장한"} 기록이 그사이 지워졌습니다. 필요하면 취소한 뒤 새로 넣어 주세요.`);
            if (!current && pending.sentRevision !== undefined && base.plan.revision !== source.plan.revision) throw new Error("저장하는 사이 내용이 바뀌었습니다. 확인하고 다시 저장해 주세요.");
            sentAt = base.plan.revision;
            const target = base.receipt_version === 1 && use.kind !== "workspace"
              ? { use, expect_record_only: recordOnlyTarget(base, use) } : { use };
            if (!current) return { action: "add", ...values, ...target };
            // 이미 더한 기록의 대상은 바꾸지 않는다 — 전체용이던 기록에 처음 정할 때만 보낸다
            return { action: "update", ...values, ...(topupUseKey(current.use) === "workspace" && use.kind !== "workspace" ? target : {}) };
          });
        } else {
          await saveCredit(source, topupsOnlyBody(draft, editing
            ? draft.topups.map((item) => item.id === pending.id ? pending : item)
            : [pending, ...draft.topups]));
        }
        setTopup(null);
        setNotice({ tone: "ok", text: editing ? "저장됨 · 추가 크레딧 수정" : `저장됨 · 추가 크레딧 +${formatThousands(pending.creditsInput)}` });
      } catch (reason) {
        // 서버가 거절한 것(4xx)은 저장되지 않은 것이 분명하다 — 앞서 답을 못 받은 판이 있으면 그것을 남긴다
        if (sentAt !== null && !isHttpStatus(reason, 400, 401, 403, 404, 409, 422)) {
          // topupSourceRef 는 지우지 않는다 — 다시 저장할 때 대상 조건이 마지막으로 확인한 것과 같은지 견준다
          const sentRevision = sentAt;
          setTopup((current) => current?.id === pending.id ? { ...current, sentRevision } : current);
        }
        setCreditError(isHttpStatus(reason, 409)
          ? "다른 곳에서 먼저 바꿨습니다. 최신 값을 읽었으니 다시 저장해 주세요."
          : `크레딧을 저장하지 못했습니다. ${String(reason).replace(/^Error:\s*/, "")}`);
        throw reason;
      } finally {
        setCreditBusy(false);
      }
    });
  };

  const deleteTopup = async (item: CreditTopup) => {
    if (!inScope || !workspaceId || creditBusy || topup) return;
    const active = !item.use?.record_only && item.use?.kind !== "workspace" && (item.use?.end_day ?? "") >= (data?.credit?.today ?? todayLocal()) ? item.use?.active_count ?? 0 : 0;
    if (!await ask(`${item.day} 추가 크레딧 ${credits(item.credits)}을 삭제할까요?${active ? `\n${item.use?.shared ? "그룹 전체가 함께 쓰는 이번 기간 한도" : `${active}명의 이번 기간 할당`}에서도 빠집니다.` : ""}`, { confirmLabel: "삭제", danger: true })) return;
    const source = data?.credit;
    if (!source) return;
    setCreditBusy(true);
    setCreditError("");
    // 용도를 아는 서버에서는 '다시 저장'을 두지 않는다 — 최신 금액·인원을 보고 다시 지우게 한다
    const run = supportsTopupUse(source) ? save : (operation: () => Promise<void>) => saveInline(`delete-topup:${item.id}`, `${item.day} 추가 크레딧 삭제`, operation);
    run(async () => {
      try {
        if (supportsTopupUse(source)) {
          await writeTopup(source, item.id, { kind: "workspace" }, (base) => ({ action: "delete", revision: base.plan.revision, id: item.id }));
          setNotice({ tone: "ok", text: "저장됨 · 추가 크레딧 삭제" });
          return;
        }
        const draft = draftFromSettings(source);
        const nextTopups = draft.topups.filter((topupItem) => topupItem.id !== item.id);
        if (nextTopups.length === draft.topups.length) throw new Error("삭제할 추가 크레딧 기록을 찾지 못했습니다");
        await saveCredit(source, topupsOnlyBody(draft, nextTopups));
        setNotice({ tone: "ok", text: "저장됨 · 추가 크레딧 삭제" });
      } catch (reason) {
        setCreditError(isHttpStatus(reason, 409)
          ? "다른 곳에서 먼저 바꿨습니다. 최신 값을 읽었으니 다시 삭제해 주세요."
          : `추가 크레딧을 삭제하지 못했습니다. ${String(reason).replace(/^Error:\s*/, "")}`);
        throw reason;
      } finally {
        setCreditBusy(false);
      }
    });
  };

  /** 이 표에서 프로젝트 역할을 보내는 한 곳(역할 단추 · 멤버 추가). 목록 전체를 덮어쓰는 저장이라, 보내기 직전에 서버의 지금 역할을 읽어
   *  화면이 기준으로 삼은 역할(base, null = 참여 안 함)과 다르면 보내지 않는다. 다른 저장이 걸려 있으면 받지 않는다(busy).
   *  읽기와 저장 사이에 바뀐 것은 함께 보낸 base 로 서버가 거절한다 — 보내기 전 읽기는 그 대조가 없는 옛 서버를 위해 남긴다 */
  const saveRoles = (uid: string, project: { id: string; name: string }, name: string, base: string[] | null, roles: string[],
    { done, fail }: { done?: () => void; fail?: (reason: unknown) => void } = {}) => {
    if (busyRef.current) return;
    const from = readIdentityRef.current;
    save(async () => {
      try {
        const now = (await api.projectMembers(project.id)).find((member) => member.uid === uid)?.roles ?? null;
        if ((now && [...now].sort().join()) !== (base && [...base].sort().join())) {
          throw new Error(base ? "그사이 역할이 바뀌어 보내지 않았습니다. 새로 읽은 값에서 다시 골라 주세요." : "이미 이 프로젝트에 참여한 계정입니다. 표에서 역할을 바꿔 주세요.");
        }
        requireIdentity(from);
        if (roles.length) await api.setProjectRoles(project.id, uid, roles, base);
        else await api.removeProjectMember(project.id, uid, base ?? []);
      } catch (reason) {
        fail?.(reason);
        throw reason;
      }
      done?.();
      setNotice({ tone: "ok", text: `저장됨 · ${project.name} (${name})` });
    });
    setUnreadRoles((cells) => [...cells, { uid, projectId: project.id }]);
  };
  /** 서브를 다시 읽는 짧은 동안은 받지 않는다 — 단추를 흐리게 하면 주기 재조회마다 깜빡이므로 눌렀을 때만 알린다 */
  const subsReading = () => {
    if (subsReadingRef.current) setNotice({ tone: "bad", text: "메인과 서브를 모두 새로 읽기 전이라 보내지 않았습니다. 잠시 뒤 다시 눌러 주세요." });
    return subsReadingRef.current;
  };
  /** 묻는 동안 표가 다시 읽혔을 수 있다 — 지금 표에서도 같은 계정이 같은 작성자이고 이 프로젝트를 고칠 수 있는가 */
  const roleTargetStands = (row: MemberTableRow, projectId: string) => {
    const now = dataRef.current;
    const asked = data?.projects.find((item) => item.id === projectId);
    if (!now || !asked) return false;
    const stands = (table: MemberTableData) => {
      const project = table.projects.find((item) => item.id === projectId);
      return project && project.workspace_id === asked.workspace_id && Boolean(project.archived) === Boolean(asked.archived);
    };
    // 서브의 프로젝트는 그 서브의 표로만 본다 — 명단에서 빠졌거나 못 읽었으면 메인 줄로 대신하지 않는다(상세 표의 역할 칸과 같은 규칙).
    //  메인과 서브는 따로 읽으므로 프로젝트의 소속·보관은 둘 다에서 본다
    const home = asked.workspace_id;
    const table = now.console_subs && home && home !== workspaceId ? subTablesRef.current?.find((sub) => sub.id === home)?.table : now;
    const latest = table?.rows.find((item) => item.email === row.email);
    return Boolean(table && stands(now) && stands(table) && latest && latest.uid === row.uid && latest.project_editable);
  };
  const toggleRole = async (row: MemberTableRow, project: { id: string; name: string }, role: string) => {
    const uid = row.uid;
    if (!data || !inScope || !uid || rolesLocked || subsReading()) return;
    const base = row.projects[project.id] ?? null;
    const current = base ?? [];
    const roles = current.includes(role) ? current.filter((item) => item !== role) : [...current, role];
    // 마지막 역할을 빼면 프로젝트에서 제거 — 제거 기록이 남아 워크스페이스 자동 편입이 되살리지 못한다.
    if (!roles.length) {
      if (!await ask(`${row.name} 님을 '${project.name}' 에서 뺄까요?\n자동 편입으로는 다시 들어오지 않습니다(역할을 다시 주면 돌아옵니다).`, { confirmLabel: "빼기" })) return;
      if (subsReading()) return;
      if (!roleTargetStands(row, project.id)) return void askNotice(CONFIRM_STALE);
    }
    saveRoles(uid, project, row.name, base, roles);
  };
  /** 이 프로젝트에 추가할 수 있는 계정 — 그 프로젝트가 속한 표의 줄(없으면 메인 줄)과 작성자가 맞고, 참여 중도 확인 안 됨도 아닌 계정.
   *  그 서브를 못 읽었으면 대조할 수 없어 비운다. 메인 명단은 가입 계정을 모두 실으므로 거기 없으면(서브에만 남았어도) 뺀다 */
  const unreadHome = (projectId: string) => {
    const home = data?.projects.find((project) => project.id === projectId)?.workspace_id;
    return data?.console_subs ? mainSubStates(workspaceId, data.console_subs, subTables, data.projects).find((sub) => sub.id === home && !sub.table) : undefined;
  };
  const availableMembers = (options: Member[], projectId: string) => {
    if (!data || unreadHome(projectId)) return [];
    const home = data.projects.find((project) => project.id === projectId)?.workspace_id;
    const rows = (data.console_subs && subTables?.find((sub) => sub.id === home)?.table?.rows) || data.rows;
    return options.filter((member) => {
      const row = [...rows, ...data.rows].find((item) => item.email === member.email);
      const account = data.rows.find((item) => item.email === member.email); // 창을 연 뒤 가입 자격이 바뀌었을 수 있다
      const own = rows.filter((item) => item.uid === member.uid); // 참여 중인지는 나중에 읽은 서브 줄이 말한다(없으면 메인 줄)
      return (account ? account.status === "approved" && row?.status === "approved" : !data.console_subs)
        && (!row || (row.uid === member.uid && row.project_editable))
        && !(own.length ? own : data.rows).some((item) => item.uid === member.uid && Object.prototype.hasOwnProperty.call(item.projects, projectId))
        && !unreadRoles.some((cell) => cell.uid === member.uid && cell.projectId === projectId);
    });
  };

  const startMemberAdd = async () => {
    const projectId = data?.projects.find((project) => !project.archived)?.id; // 보관 프로젝트엔 넣지 않는다
    if (!data || !inScope || !workspaceId || !data.caps.project_roles || !projectId) return;
    setMemberAdd({ options: [], projectId, uid: "", roles: [], loading: true, saving: false, error: "" });
    try {
      const byUid = new Map<string, Member>();
      for (const member of await api.members()) {
        if (member.status === "approved" && member.email && member.uid && !member.uid.startsWith("acct:")) {
          byUid.set(member.uid, member);
        }
      }
      const options = [...byUid.values()];
      const first = availableMembers(options, projectId)[0];
      setMemberAdd({
        options,
        projectId,
        uid: first?.uid ?? "",
        roles: first ? (defaultProjectRoles(first.global_roles).length ? defaultProjectRoles(first.global_roles) : ["creator"]) : [],
        loading: false,
        saving: false,
        error: "",
      });
    } catch (reason) {
      setMemberAdd({ options: [], projectId, uid: "", roles: [], loading: false, saving: false, error: `계정 목록을 불러오지 못했습니다. ${String(reason).replace(/^Error:\s*/, "")}` });
    }
  };

  const pickMemberProject = (projectId: string) => setMemberAdd((current) => {
    if (!current) return current;
    const first = availableMembers(current.options, projectId)[0];
    return {
      ...current,
      projectId,
      uid: first?.uid ?? "",
      roles: first ? (defaultProjectRoles(first.global_roles).length ? defaultProjectRoles(first.global_roles) : ["creator"]) : [],
      error: "",
    };
  });

  const pickMember = (uid: string) => setMemberAdd((current) => {
    if (!current) return current;
    const member = current.options.find((item) => item.uid === uid);
    const roles = defaultProjectRoles(member?.global_roles);
    return { ...current, uid, roles: roles.length ? roles : ["creator"], error: "" };
  });

  // 창을 연 뒤 다시 읽어 후보에서 빠진 계정·프로젝트는 고른 것으로 치지 않는다(칸에는 다른 것이 보인다)
  const addable = Boolean(memberAdd && data?.caps.project_roles && data.projects.some((project) => project.id === memberAdd.projectId && !project.archived)
    && availableMembers(memberAdd.options, memberAdd.projectId).some((member) => member.uid === memberAdd.uid));
  const saveMemberAdd = () => {
    if (!memberAdd || !addable || !memberAdd.projectId || !memberAdd.roles.length || memberAdd.saving || !inScope || rolesLocked || busyRef.current || subsReading()) return;
    const pending = memberAdd;
    const member = pending.options.find((item) => item.uid === pending.uid);
    const project = data?.projects.find((item) => item.id === pending.projectId);
    setMemberAdd({ ...pending, saving: true, error: "" });
    saveRoles(pending.uid, { id: pending.projectId, name: project?.name ?? "프로젝트" }, member?.name || member?.email || pending.uid, null, pending.roles, {
      done: () => setMemberAdd(null),
      fail: (reason) => setMemberAdd((current) => current ? { ...current, saving: false, error: `멤버를 추가하지 못했습니다. ${errorText(reason)}` } : current),
    });
  };
  const setEdits = (update: (edits: Record<string, PlanningDraft>) => Record<string, PlanningDraft>) => {
    planningEditsRef.current = update(planningEditsRef.current);
    setPlanningEdits(planningEditsRef.current);
  };

  const planningDraft = (project: MemberTableData["projects"][number]): PlanningDraft => {
    const saved = planningEditsRef.current[project.id];
    if (saved) return saved;
    const form = planningForm(project.planning ?? {});
    return { baseline: project.planning ?? {}, form, budgetInput: planningBudgetInput(form), touched: {} };
  };

  const editPlanning = (project: MemberTableData["projects"][number], patch: Partial<Planning>) => {
    const current = planningDraft(project);
    const touched = { ...current.touched };
    for (const key of Object.keys(patch) as Exclude<keyof Planning, "project_id">[]) touched[key] = true;
    setEdits((edits) => ({
      ...edits,
      [project.id]: { ...current, form: { ...current.form, ...patch }, touched },
    }));
  };

  /** 프로젝트 설정 칸 저장(적용 단추 없이 — Jay 2026-09-30). 날짜·선택은 고르는 순간, 글자·숫자 칸은 칸을 나가거나 Enter 에서 부른다.
   *  큐가 **실행될 때** 그 줄의 최신 초안을 읽어 저장한다(읽은 기준 + 바뀐 칸, 409 는 병합 창 — 종전 '적용'과 같은 경로).
   *  저장 도중 또 고쳤으면 그 초안은 남기고 기준만 새 revision 으로 옮겨 다음 저장이 이어 간다. 검사에 걸리면 줄을 빨갛게 두고 저장하지 않는다. */
  const queuePlanningSave = (projectId: string) => {
    if (!data || !inScope || !canPlan) return;
    const pending = save(async () => {
      const draft = planningEditsRef.current[projectId];
      const project = dataRef.current?.projects.find((item) => item.id === projectId);
      if (!draft || !project) return; // 앞선 저장이 이미 가져갔다
      const result = validateProjectPlanning(draft.form, draft.budgetInput);
      if (!result.planning) {
        setPlanningInvalid((current) => new Set(current).add(projectId));
        setNotice({ tone: "bad", text: `${project.name} — ${result.error} 고치면 바로 저장됩니다.` });
        return;
      }
      setPlanningInvalid((current) => { if (!current.has(projectId)) return current; const next = new Set(current); next.delete(projectId); return next; });
      setPlanningBusy((busy) => new Set(busy).add(projectId));
      try {
        const planning = await conflict.savePlanning(projectId, draft.baseline, result.planning);
        setData((current) => current ? { ...current, projects: current.projects.map((item) => item.id === projectId ? { ...item, planning } : item) } : current);
        setEdits((edits) => {
          const latest = edits[projectId];
          const next = { ...edits };
          if (latest === draft) delete next[projectId];
          else if (latest) next[projectId] = movePlanningDraft(latest, planning, draft); // 저장하는 사이 또 고친 칸
          return next;
        });
        budgetGrid.rebase(projectId, planning, planning.budget_credits ?? null);
        setNotice({ tone: "ok", text: `저장됨 · 프로젝트 설정 (${project.name})` });
      } finally {
        setPlanningBusy((busy) => { const next = new Set(busy); next.delete(projectId); return next; });
      }
    });
    trackPlanningSave(pending, () => Object.keys(planningEditsRef.current).length > 0);
  };
  /** 예산 열 저장 — 프로젝트마다 따로 보낸다. 하나가 실패해도 나머지는 저장되고, 실패한 칸만 빨갛게 남는다. */
  const saveBudgets = (changes: CreditChange<Planning>[]) => {
    if (!data || !inScope || !canPlan) return;
    setPlanningBusy((busy) => new Set([...busy, ...changes.map(({ key }) => key)]));
    for (const change of changes) save(async () => {
      try {
        const result = validateProjectPlanning(change.base, change.value === null ? "" : String(change.value));
        if (!result.planning) throw new Error(result.error);
        const planning = await conflict.savePlanning(change.key, change.base, result.planning);
        setData((current) => current ? { ...current, projects: current.projects.map((item) => item.id === change.key ? { ...item, planning } : item) } : current);
        // 같은 줄의 다른 칸을 치는 중이면 방금 저장한 값 위에서 이어 간다
        setEdits((edits) => edits[change.key] ? { ...edits, [change.key]: movePlanningDraft(edits[change.key], planning) } : edits);
        budgetGrid.saved([change]);
        setNotice({ tone: "ok", text: `저장됨 · 예산 크레딧 (${change.name})` });
      } catch (reason) {
        budgetGrid.fail([change], errorText(reason));
        throw reason;
      } finally {
        setPlanningBusy((busy) => { const next = new Set(busy); next.delete(change.key); return next; });
      }
    }, undefined, (reason) => budgetGrid.fail([change], errorText(reason)));
  };
  const commitPlanning = (project: MemberTableData["projects"][number], patch: Partial<Planning>) => {
    editPlanning(project, patch);
    queuePlanningSave(project.id);
  };
  /** 글자·숫자 칸의 Enter = 칸 나가기(나갈 때 저장한다) */
  const blurOnEnter = (event: { key: string; currentTarget: HTMLInputElement }) => {
    if (event.key === "Enter") event.currentTarget.blur();
  };

  /** 서브스페이스 서브 상태(활성·비활성·완료) — '적용' 초안이 아니라 바로 실행한다(§16 합의 2). 서브 전체에 적용되고,
   *  서브스페이스와 같은 공용 `syncConsoleStatus` 를 부른다. 끝나면 그 서브 프로젝트들의 초안을 버리고 표를 다시 읽는다. */
  const changeConsoleStatus = async (target: MemberTableData["projects"][number], status: ConsoleStatus) => {
    if (!data || !inScope || !workspaceId || statusBusy) return;
    // 메인을 고르면 여러 서브가 섞인다 — 그 줄의 서브에만 적용(구서버는 workspace_id 가 없어 고른 워크스페이스)
    const subId = target.workspace_id ?? workspaceId;
    const projectsOf = (source: MemberTableData) => source.projects.filter((project) => project.console_managed && (project.workspace_id ?? workspaceId) === subId);
    const keyOf = (list: MemberTableData["projects"]) => list.map((project) => `${project.id}:${Boolean(project.archived)}`).sort().join("\n");
    const projects = projectsOf(data);
    const name = target.workspace_name ?? projects.find((project) => project.console_limit)?.console_limit?.workspace_name ?? data.console_limit?.workspace_name ?? "이 워크스페이스";
    if (!await ask(`'${name}' 서브 전체(프로젝트 ${projects.length}개)의 상태를 '${CONSOLE_STATUS_LABEL[status]}'(으)로 바꿀까요?\n서브스페이스와 같게 바로 적용됩니다${status === "done" ? " — 완료하면 프로젝트를 보관합니다" : ""}.`, { confirmLabel: "바꾸기" })) return;
    // 그사이 다른 서브로 옮긴 프로젝트까지 바꾸지 않는다 — 표가 아직 옛것이면 서버가 거절한다(console_guard.guard_project_change)
    if (!dataRef.current || keyOf(projectsOf(dataRef.current)) !== keyOf(projects)) return void askNotice(CONFIRM_STALE);
    setStatusBusy(true);
    save(async () => {
      try {
        await syncConsoleStatus(subId, projects.map((project) => ({ id: project.id, archived: Boolean(project.archived) })), status, {
          consoleSetStatus: manageApi.consoleSetStatus, updateProject: api.updateProject, getPlanning: manageApi.getPlanning, savePlanning: conflict.savePlanning,
        });
        setNotice({ tone: "ok", text: `저장됨 · 상태 ${CONSOLE_STATUS_LABEL[status]} (${name})` });
        // 성공했을 때만 그 서브 프로젝트들의 초안을 버린다 — 실패면 적어 둔 기간·메모 초안을 지키고 다시 시도하게(Codex 코드 리뷰)
        setPlanningEdits((edits) => {
          const next = { ...edits };
          for (const project of projects) delete next[project.id];
          return next;
        });
      } catch (reason) {
        // 부분 실패여도 각 단계가 멱등이라 같은 상태를 다시 고르면 수렴한다. 이름 충돌(409) 등 서버 문구는 그대로 보인다.
        if (!(reason instanceof ManageEditCancelled)) {
          setNotice({ tone: "bad", text: `${name} 상태 반영이 끝나지 않았습니다 — 같은 상태를 다시 골라 주세요. ${errorText(reason)}` });
        }
      } finally {
        setStatusBusy(false);
      }
    });
  };

  /** 렌더 폴더 저장(이 PC) — 서브스페이스 폴더 창과 같은 규칙: 루트가 그대로면 고른 하위 폴더 유지, 바뀌면 비움, 비우면 연결 해제. */
  const saveFolder = async (projectId: string) => {
    const cell = folders[projectId];
    const generation = folderGeneration.current;
    if (!cell || cell.state === "unread" || cell.state === "loading" || cell.state === "saving" || !canPlan || cell.root.trim() === cell.initial) return;
    const root = cell.root.trim();
    setFolders((current) => ({ ...current, [projectId]: { ...cell, state: "saving", error: "" } }));
    try {
      const state = await api.setProjectFolder(projectId, { root_path: root, selected_path: root && root === cell.initial ? cell.selected : "" });
      if (generation === folderGeneration.current) setFolders((current) => ({ ...current, [projectId]: { root: state.root_path || "", initial: state.root_path || "", selected: state.selected_path || "", state: "saved" } }));
    } catch (reason) {
      if (generation === folderGeneration.current) setFolders((current) => ({ ...current, [projectId]: { ...cell, state: "error", error: errorText(reason) } }));
    }
  };

  /** 프로젝트 줄 끌기 — 전체 활성 목록을 새로 읽고, 이 워크스페이스 활성 프로젝트가 있던 자리에만 새 순서를 채운다(§16 합의 4).
   *  다른 워크스페이스·보관 프로젝트는 건드리지 않고 보관 ID 는 본문에 넣지 않는다. */
  const moveProject = (fromId: string, toId: string) => {
    if (!data || !inScope || !workspaceId || fromId === toId) return;
    const order = data.projects.filter((project) => !project.archived).map((project) => project.id).filter((id) => id !== fromId);
    const at = order.indexOf(toId);
    if (at < 0) return;
    order.splice(at, 0, fromId);
    save(async () => {
      const all = await api.projects("team", true);
      const next = fillReorder(all.projects.filter((project) => !project.archived).map((project) => project.id), order);
      if (!next) throw new Error("프로젝트 목록이 그 사이 바뀌었습니다. 다시 읽은 뒤 옮겨 주세요.");
      await api.reorderProjects(next);
      setNotice({ tone: "ok", text: "저장됨 · 프로젝트 순서" });
    });
  };

  /** 참가시키기 — 서브스페이스와 같은 창·같은 본문(`groupAssignBody`). 창이 결과를 기다려 오류를 보인다. */
  const addParticipant = (email: string, groupId: string) => new Promise<void>((resolve, reject) => {
    const source = data?.credit;
    if (!source || !inScope || !workspaceId) { reject(new Error("크레딧 설정을 다시 읽은 뒤 해 주세요.")); return; }
    save(async () => {
      try {
        await saveCredit(source, groupAssignBody(source, email, groupId));
        setNotice({ tone: "ok", text: `저장됨 · 참가자 (${email})` });
        resolve();
      } catch (reason) {
        reject(reason);
        throw reason;
      }
    }, undefined, reject); // 저장에 들어가지 못해도 창의 잠금을 푼다
  });

  const headBar = headAction ? <div className="usage-actions ws-panel-bar">{headAction}</div> : null;
  if (error) return <>{headBar}<div className="usage-error">{error}</div></>;
  if (!data) return <>{headBar}<div className="usage-loading">관리 표를 불러오는 중</div></>;

  const groupById = new Map(data.groups.map((group) => [group.id, group]));
  // 그룹 배정 칸 — 멤버 시트·크레딧 시트가 같은 칸(같은 `groupAssignBody` 저장, §16)
  const groupCell = (row: MemberTableRow) => {
    const group = row.group_id ? groupById.get(row.group_id) : undefined;
    return canGroup ? (
      <PillSelect
        className={group ? "mtable-group-chip" : ""}
        style={group ? groupColorStyle(group.color) : undefined}
        aria-label={`${row.name} 크레딧 그룹`}
        value={row.group_id ?? ""}
        onChange={(event) => setGroup(row, event.target.value || null)}
      >
        <option value="">그룹 없음</option>
        {data.groups.map((item) => (
          <option key={item.id} value={item.id}>{item.name}</option>
        ))}
      </PillSelect>
    ) : (
      <GroupChip group={group} />
    );
  };
  // 보관 프로젝트는 프로젝트 시트에만(흐리게) — 멤버 시트 역할 칸·필터·멤버 추가·합계에서는 뺀다(§16 합의 3)
  const activeProjects = data.projects.filter((project) => !project.archived);
  const archivedCount = data.projects.length - activeProjects.length;
  const canReorder = data.caps.credit && inScope && !statusBusy; // 서브스페이스 순서 바꾸기와 같은 권한(프로젝트 생성)
  // 몫·사용 읽기 — 메인 합본(서브 표마다)과 같은 계산(lib `creditAccessors`, 구서버면 칸을 잠근다)
  const { quotaSupported, quotaOf, unlimitedOf, usageOf } = creditAccessors(data);
  const quotaLock = quotaSupported ? "" : "공유 서버를 업데이트하면 사람별 할당 크레딧을 정할 수 있습니다";
  // 고른 프로젝트·그룹이 새로 읽은 표에서 빠졌으면 고르지 않은 것으로 친다(메인의 그룹은 서브마다라 아래 mainGroupFilter 가 본다)
  const liveGroup = (id: string) => (data.console_subs || id === UNASSIGNED || data.groups.some((group) => group.id === id) ? id : "");
  const filters: TableFilters = {
    ...savedFilters,
    members: { ...savedFilters.members, project: activeProjects.some((project) => project.id === savedFilters.members.project) ? savedFilters.members.project : "", group: liveGroup(savedFilters.members.group) },
    credits: { ...savedFilters.credits, group: liveGroup(savedFilters.credits.group) },
  };
  // 그룹·사용 상태 필터 — 멤버·크레딧 시트와 메인 합본(서브 표마다 그 표의 사용 계산)이 같이 쓴다
  const groupPass = (row: MemberTableRow, groupFilter: string) =>
    !(groupFilter === UNASSIGNED ? row.group_id : groupFilter && row.group_id !== groupFilter);
  const usagePass = (used: MemberTableRow["usage"]) => {
    const usage = filters.credits.usage;
    if (usage === "used") return Boolean(used && used.credits > 0);
    if (usage === "unused") return Boolean(used && used.credits === 0);
    return usage !== "unknown" || Boolean(used && used.unknown > 0);
  };
  // 저장한 뒤 새로 읽지 못한 칸 — 그 사람의 참여 수·합계·필터에서 옛 역할을 쓰지 않는다
  const rolesUnknown = unreadRoles.filter((cell) => (cell.failed || !rolesLocked) && activeProjects.some((project) => project.id === cell.projectId));
  const filterUnknown = rolesUnknown.filter((cell) => cell.projectId === filters.members.project);
  const accountPass = (row: MemberTableRow, uid = row.uid) => {
    const filter = filters.members;
    return matchesMemberQuery(row, query)
      && (!filter.status || (row.status ?? "none") === filter.status)
      && (!filter.role || row.global_roles.includes(filter.role))
      && (!filter.project || (Boolean(row.projects[filter.project]?.length) && !filterUnknown.some((cell) => cell.uid === uid)));
  };
  const rows = data.rows.filter((row) => {
    if (sheet === "projects") return true;
    if (sheet === "members") return accountPass(row) && groupPass(row, filters.members.group);
    return matchesMemberQuery(row, query) && groupPass(row, filters.credits.group) && usagePass(usageOf(row));
  });
  // 여러 칸 고르기·붙여넣기는 보이는 줄 차례를 따른다(넣을 수 없는 줄은 자리만 차지한다)
  quotaOrder.current = rows.map((row) => (quotaGrid.cellOf(row.email) ? row.email : null));
  limitOrder.current = data.groups.map((group) => group.id);
  // 메인 멤버·크레딧 시트 = 서브 관리 표 합본(Jay 2026-09-30 · 2026-12-22) — 서버가 서브 목록을 줄 때만(구서버는 종전 메인 표).
  // 줄 = 계정 하나. 멤버 시트는 한 줄 요약을 펼쳐 서브별로 보고, 크레딧 시트는 서브 값을 더한 한 줄을 펼쳐 서브별로 본다.
  const mainMemberSheet = sheet === "members" && Boolean(data.console_subs);
  const mainCredit = sheet === "credits" && Boolean(data.console_subs) && Boolean(data.credit);
  const mainBlocked = sheet === "credits" && Boolean(data.console_subs) && !data.credit;
  const mainView = mainMemberSheet || mainCredit;
  const mainFilter = sheet === "members" ? filters.members : filters.credits;
  const subName = (sub: SubCreditTable) => sub.table?.console_limit?.workspace_name
    ?? data.projects.find((project) => project.workspace_id === sub.id)?.workspace_name ?? sub.id;
  // 지금 메인 목록의 서브마다 읽음·읽는 중·못 읽음(내린 서브의 옛 합본은 빠진다). 고른 서브가 목록에서 빠졌으면 전체로
  const liveSubs = data.console_subs ? mainSubStates(workspaceId, data.console_subs, subTables, data.projects) : [];
  const unreadSubs = liveSubs.filter((sub) => !sub.table);
  const unreadText = (subs: SubCreditTable[]) => (subs.some((sub) => sub.loading) ? "불러오는 중" : "확인 안 됨");
  const unreadNote = (subs: SubCreditTable[]) => {
    const loading = subs.filter((sub) => sub.loading).length;
    return [subs.length - loading ? `${subs.length - loading}곳 제외` : "", loading ? `${loading}곳 불러오는 중` : ""].filter(Boolean).join(" · ");
  };
  // 서브를 더한 값 — 못 읽은 서브가 있으면 0·'없음'이라고 하지 않고, 더한 값에는 뺀 곳 수를 적는다
  const subTotal = (value: string, empty: boolean, missing = unreadSubs) => (!missing.length ? value : empty ? unreadText(missing) : `${value} (${unreadNote(missing)})`);
  const atLeast = (count: number) => `${count}개${unreadSubs.length ? " 이상" : ""}`;
  const subFilter = liveSubs.some((sub) => sub.id === mainFilter.sub) ? mainFilter.sub : "";
  const shownSubs = liveSubs.filter((sub) => !subFilter || sub.id === subFilter);
  const groupKnown = mainFilter.group === UNASSIGNED || shownSubs.some((sub) => sub.table?.groups.some((group) => group.id === mainFilter.group));
  // 못 읽은 서브가 있으면 고른 그룹이 거기 있을 수 있다 — 필터를 풀어 다른 그룹 사람을 보이지 않는다
  const mainGroupFilter = groupKnown || shownSubs.some((sub) => !sub.table) ? mainFilter.group : "";
  // 크레딧을 읽은 서브만 더한다(못 읽은 서브는 따로 줄). 못 읽은 서브에 누가 있는지 모르므로 개인 값의 '없음'·0 도 확인 안 됨이다
  const filterSub = data.projects.find((project) => project.id === filters.members.project)?.workspace_id; // 프로젝트 참여는 그 프로젝트의 서브가 안다
  const shownUnread = unreadSubs.filter((sub) => shownSubs.includes(sub) || sub.id === filterSub);
  const creditUnread = shownSubs.filter((sub) => !sub.table?.credit);
  const mainPersons = mainCredit ? mainPeople(shownSubs.filter((sub) => sub.table?.credit)).filter((person) =>
    person.entries.some((entry) => matchesMemberQuery(entry.row, query))
    && (mainGroupFilter === UNASSIGNED ? !person.grouped && !creditUnread.length : !mainGroupFilter || person.entries.some((entry) => entry.row.group_id === mainGroupFilter))
    && usagePass(person.used) && !(filters.credits.usage === "unused" && creditUnread.length)) : [];
  const orUnread = (known: boolean, text: ReactNode) => (known || !creditUnread.length ? text : <span className="mtable-muted">{unreadText(creditUnread)}</span>);
  // 역할은 그 프로젝트가 속한 서브의 줄이 보고한 작성자의 것이다(서브마다 다를 수 있다). 그 서브의 줄이 없으면 메인 줄
  const homeOf = (projectId: string) => data.projects.find((project) => project.id === projectId)?.workspace_id;
  const roleUid = (member: MainMember, projectId: string) => (member.entries.find((entry) => entry.sub.id === homeOf(projectId))?.row ?? member.row).uid;
  const unknownCells = (member: MainMember) => rolesUnknown.filter((cell) => roleUid(member, cell.projectId) === cell.uid);
  // 서브 명단에 없는 사람은 프로젝트 참여로만 그 서브에 속한다 — 그 역할을 새로 읽지 못했으면 속했는지 모른다
  const placeUnknown = (member: MainMember, sub = "") => unknownCells(member).some((cell) => {
    const home = homeOf(cell.projectId);
    return home !== workspaceId && (!sub || home === sub) && !member.entries.some((entry) => entry.sub.id === home);
  });
  // 멤버 시트 — 서브 하나에 한 줄(그룹 현황)·사람 하나에 한 줄. 그룹 현황과 합계는 필터와 무관하게 전체 기준이다.
  const members = (data.console_subs ? mainMembers(data.rows, activeProjects, liveSubs) : [])
    .map((member) => (member.available && placeUnknown(member) ? { ...member, available: null } : member)); // 속한 서브를 모두 확인해야 힉스필드 확인이다
  const passes = (member: MainMember) => accountPass(member.row, roleUid(member, filters.members.project));
  const listUnknown = filterUnknown.length > 0 || Boolean(subFilter && members.some((member) => passes(member) && placeUnknown(member, subFilter)));
  const shownMembers = members.filter((member) => passes(member)
    && (!subFilter || (member.places.includes(subFilter) && !member.unread.includes(subFilter) && !placeUnknown(member, subFilter)))
    && (mainGroupFilter === UNASSIGNED
      // 서브를 골랐으면 그 서브의 배정만 본다(못 읽은 서브는 '없음'이라고 할 수 없다)
      ? (subFilter ? !member.unread.includes(subFilter) && !member.entries.some((entry) => entry.sub.id === subFilter && entry.group) : member.groupCount === 0)
      : !mainGroupFilter || member.entries.some((entry) => entry.row.group_id === mainGroupFilter)));
  const placeName = (id: string) => {
    const sub = liveSubs.find((item) => item.id === id);
    return sub ? subName(sub) : data.projects.find((project) => project.workspace_id === id)?.workspace_name ?? "워크스페이스 미지정";
  };
  const toggleOpen = (key: string) => setOpenRows((current) => {
    const next = new Set(current);
    if (!next.delete(key)) next.add(key);
    return next;
  });
  const foldButton = (key: string, label: string, content: ReactNode) => (
    <button type="button" className="mtable-fold" aria-expanded={openRows.has(key)} aria-label={`${label} 자세히`} onClick={() => toggleOpen(key)}>
      <ChevronIcon dir="right" />{content}
    </button>
  );
  // 합친 칸의 툴팁 — 서브마다의 값(기간이 서로 다를 수 있다)
  const perSub = (person: MainPerson, value: (entry: MainPersonEntry) => string) => person.entries.map((entry) => `${subName(entry.sub)} ${value(entry)}`).join(" · ");
  const allTopups = liveSubs
    .flatMap((sub) => (sub.table?.credit?.topups ?? []).map((item) => ({ sub, item })))
    .sort((a, b) => b.item.day.localeCompare(a.item.day));
  const mainTopups = allTopups.filter(({ sub }) => shownSubs.includes(sub)); // 기록 표만 서브 필터를 따른다 — 합계는 전체 기준
  const mainRecurring = new Map<LimitPeriod, number>(); // 서브 정기 크레딧 합계 — 주기가 다르면 주기별로
  for (const sub of liveSubs) {
    const limit = sub.table?.console_limit;
    if (limit?.credits) mainRecurring.set(limit.period, (mainRecurring.get(limit.period) ?? 0) + limit.credits);
  }
  // 메인만 — 프로젝트가 있는 워크스페이스로 거른다. 고른 서브가 목록에서 빠졌으면 전체로
  const projectSubs = data.console_subs ? [...new Map(data.projects.filter((project) => project.workspace_id).map((project) => [project.workspace_id!, project.workspace_name ?? project.workspace_id!]))] : [];
  const projectSub = projectSubs.some(([id]) => id === filters.projects.sub) ? filters.projects.sub : "";
  const filteredProjects = data.projects.filter((project) => {
    if (projectSub && project.workspace_id !== projectSub) return false;
    if (query.trim() && !project.name.toLowerCase().includes(query.trim().toLowerCase())) return false;
    return !filters.projects.status || (project.planning?.status || "active") === filters.projects.status;
  });
  budgetOrder.current = filteredProjects.map((project) => (budgetGrid.cellOf(project.id) ? project.id : null));
  // 보이는 프로젝트가 모두 서브스페이스 서브면 칸 이름도 서브스페이스 서브 표와 같게(다음 할당일 · 남은/할당 크레딧)
  const consoleColumns = filteredProjects.length > 0 && filteredProjects.every((project) => project.console_managed);
  const usedText = (used: MemberTableRow["usage"]) => (used?.credits ? <b>{credits(used.credits)}</b> : <span className="mtable-muted">{used ? credits(0) : "—"}</span>);
  /** 메인 한 줄은 여러 서브의 합이다 — 방식이 모두 같을 때만 표시를 붙인다 */
  const commonLimit = (entries: MainPersonEntry[]) => {
    const limited = entries.flatMap(({ group }) => (group && group.monthly_limit != null ? [group] : []));
    return limited.every((group) => group.limit_mode === limited[0].limit_mode) ? limited[0] : undefined;
  };
  const quotaText = (grouped: boolean, unlimited: boolean, quota: number | null, group?: MemberTableGroup) => (!grouped || unlimited
    ? <span className="mtable-muted">{grouped ? "제한 없음" : "그룹 없음"}</span> : quota == null ? "—" : <><LimitMark group={group} />{credits(quota)}</>);
  const remainingText = (unlimited: boolean, remaining: number | null, group?: MemberTableGroup) => (unlimited || remaining == null
    ? <span className="mtable-muted">{unlimited ? "제한 없음" : "—"}</span> : <><LimitMark group={group} />{credits(remaining)}</>);
  const unknownText = (used: MemberTableRow["usage"]) => (used?.unknown ? <b className="mtable-unknown">{used.unknown.toLocaleString()}건</b> : <span className="mtable-muted">{used ? "없음" : "—"}</span>);
  // 사용 기준 글자는 제목 옆에 한 번 — 가장 많은 사람이 쓰는 기준·기간을 두고, 다른 줄만 칸에 따로 적는다
  const usageCounts = new Map<string, number>();
  const usageValues = mainCredit ? mainPersons.flatMap((person) => person.entries.map((entry) => entry.used)) : sheet === "credits" ? data.rows.map(usageOf) : [];
  for (const used of usageValues) {
    const key = usageBasisKey(used, t);
    if (key) usageCounts.set(key, (usageCounts.get(key) ?? 0) + 1);
  }
  const commonUsageKey = [...usageCounts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
  const commonUsage = commonUsageKey ? usageValues.find((used) => usageBasisKey(used, t) === commonUsageKey) : null;
  const memberCandidates = !memberAdd ? [] : memberAdd.saving ? memberAdd.options.filter((member) => member.uid === memberAdd.uid) : availableMembers(memberAdd.options, memberAdd.projectId);
  const canGroup = data.caps.credit && Boolean(data.credit);
  const planHead = canPlan ? "ed" : "ro"; // 프로젝트 시트 머리의 연필·자물쇠
  const lock = (can: boolean, why: string) => (can ? undefined : why);
  const topups = data.credit?.topups ?? [];
  const topupTotal = topups.reduce((sum, topup) => sum + topup.credits, 0);
  const todayDay = Number(todayLocal().slice(8, 10));
  // 정기 크레딧 편집 칸의 지금 값 — 구서버의 빈 방식·주기는 자동·월(§16 합의 1)
  const recurring = (() => {
    const plan = data.credit?.plan;
    const auto = plan?.recurring_auto ?? true;
    const period: LimitPeriod = plan?.recurring_period ?? "month";
    const schedule = { recurring_auto: auto, recurring_period: period, recurring_anchor: plan?.recurring_anchor ?? null, topup_day: plan?.topup_day ?? 1 };
    return {
      auto,
      period,
      monthly: !auto || period === "month",
      day: plan?.topup_day ?? 1,
      next: data.console_limit?.next_topup_day !== undefined ? data.console_limit.next_topup_day : plan ? nextRecurringDay(plan, todayLocal()) : null,
      label: scheduleLabel(schedule),
      lock: !canGroup || creditBusy || Boolean(groupEditor),
    };
  })();
  const recurringTopup = data.credit?.plan.monthly_topup ?? null;
  // 정기 충전은 손 입력이 우선이고, 비면 프로젝트 '매월 예산' 합에서 파생한다(Jay 2026-09-23).
  const derivedTopup = data.credit?.plan.derived_topup ?? null;
  const manualTopup = data.credit?.plan.monthly_topup_source === "manual";
  // 고른 워크스페이스가 서브스페이스 서브면 정기 크레딧·충전 기간은 서브스페이스 값(읽기 전용, 설계 §14)
  const consoleCredit = data.console_limit ?? null;
  const cycleRange = consoleCredit ? `${consoleCredit.cycle_start} ~ ${consoleCredit.cycle_end}`
    : data.cycle_start && data.cycle_end ? `${data.cycle_start} ~ ${data.cycle_end}` : "—";
  // 비웠을 때 돌아갈 기본 몫 — 이번 기간 추가분을 뺀 값(구서버는 quota_effective 가 곧 기본 몫)
  const baseOf = (email: string) => { const quota = quotaOf(email); return quota?.quota_base !== undefined ? quota.quota_base : quota?.quota_effective; };
  const useSupported = supportsTopupUse(data.credit);
  const creditToday = data.credit?.today ?? todayLocal();
  const ledger = inScope && canGroup && useSupported && currentIdentity === readIdentityRef.current ? receiptSettings?.receipts : undefined;
  const receiptLocked = busy || creditBusy || !connected || readStale || !ledger || data.credit !== receiptSettings;
  const decideReceipt = (body: ReceiptSaveBody) => {
    const source = data.credit;
    if (receiptLocked || !source) return setNotice({ tone: "bad", text: CONFIRM_STALE }); // 잠긴 동안 단추는 눌리지 않는다 — 묻는 사이 잠긴 때다
    const from = readIdentityRef.current;
    setCreditBusy(true);
    setCreditError("");
    save(async () => {
      try {
        // 큐 앞의 저장이 원문을 바꾸면 후보와 용도를 새 조건에 자동으로 적용하지 않는다.
        const current = dataRef.current;
        if (!current?.caps.credit || receiptScope.current !== workspaceId || current.workspace_id !== workspaceId ||
          source.workspace_id !== workspaceId || creditRef.current !== source || source.receipts !== ledger) {
          throw new Error("크레딧 기록이 바뀌었습니다. 다시 확인해 주세요.");
        }
        const saved = await manageApi.saveReceipt(workspaceId, body);
        if (from !== identity() || receiptScope.current !== workspaceId || saved.workspace_id !== workspaceId) return;
        ownCreditRef.current = saved;
        creditRef.current = saved;
        refreshReceipts(saved);
        showSavedCredit();
        setNotice({ tone: "ok", text: body.action === "delete" ? "정기 기록을 삭제했습니다." : body.action === "dismiss" ? "크레딧 기록에서 제외했습니다." : "크레딧 기록을 확인했습니다." });
      } catch (reason) {
        if (isHttpStatus(reason, 401, 403)) refreshReceipts();
        throw reason;
      } finally {
        setCreditBusy(false);
      }
    });
  };
  decideReceiptRef.current = decideReceipt;
  /** 고른 용도로 지금 저장하면 무엇이 달라지는지 한 줄 */
  const topupPreview = (draft: DraftTopup, automatic = false) => {
    const settings = automatic ? receiptSettings : data.credit;
    const amount = Number(stripThousands(draft.creditsInput)) || 0;
    const use = topupUseFromKey(draft.use ?? "workspace");
    if (!settings || use.kind === "workspace" || !canTarget(settings, use)) return null;
    const member = settings.members.find((item) => item.email === use.email);
    const group = settings.groups.find((item) => item.id === (use.kind === "group" ? use.group_id : member?.group_id));
    if (automatic && previousReceiptCycle(settings, draft.day)) return "지난 충전 주기라 기록만 남습니다";
    if (recordOnlyTarget(settings, use)) {
      if (!group) return "소속 그룹이 없어 기록만 남습니다";
      if (member && isSharedLimit(group)) return "그룹 전체 한도를 사용해 기록만 남습니다";
      return "한도가 없어 기록만 남습니다";
    }
    if (!group || !amount) return null;
    const end = topupEndDay(group.limit_period ?? "month", settings);
    const until = end ? ` · ${monthDay(end)}까지` : "";
    if (use.kind === "member") {
      const now = member?.quota_effective;
      return now == null ? null : <>이번 기간 할당 <b>{credits(now)} → {credits(now + amount)}</b>{until}</>;
    }
    if (isSharedLimit(group)) return <>함께 쓰는 한도 <b>+{credits(amount)}</b>{until}</>;
    const count = group.topup_recipients;
    return count ? <>{count}명 각자 <b>+{credits(amount)}</b>{until}</> : null;
  };
  const topupUseSelect = (draft: DraftTopup, select?: (use: string) => void) => {
    const settings = select ? receiptSettings : data.credit;
    if (!useSupported || !settings) return <>—</>;
    const saved = !select && topups.find((item) => item.id === draft.id);
    if (saved && topupUseKey(saved.use) !== "workspace") {
      return <span title="대상을 바꾸려면 이 기록을 지우고 새로 넣어 주세요"><TopupUseChip use={saved.use} table={data} /></span>;
    }
    const records = settings.receipt_version === 1;
    const people = settings.members.filter((member) => member.topup_eligible || (records && member.topup_record_only));
    const groups = settings.groups.filter((group) => group.topup_recipients || (records && group.topup_record_only));
    const personLabel = (member: typeof people[number]) => people.some((other) => other !== member && other.name === member.name)
      ? `${member.name} (${member.email})` : member.name;
    const use = topupUseFromKey(draft.use ?? "");
    const person = people.find((member) => member.email === use.email);
    const selected = !draft.use ? "선택" : use.kind === "workspace" ? "워크스페이스"
      : person ? personLabel(person) : groups.find((group) => group.id === use.group_id)?.name ?? "다시 선택";
    const option = (value: string, name: string, close: () => void) => (
      <button type="button" key={value} value={value} role="menuitemradio" tabIndex={-1} aria-checked={draft.use === value}
        onClick={() => {
          close();
          if (select) select(value);
          else { topupSourceRef.current = data.credit; setTopup({ ...draft, use: value }); }
        }}>
        <span className={`mtable-chip mtable-use-${topupUseFromKey(value).kind}`}>{name}</span>
      </button>
    );
    return (
      <PillMenu portal key={settings.plan.revision} label={select ? "확인 필요 용도" : "추가 크레딧 용도"}
        disabled={select ? receiptLocked : creditBusy || !inScope || currentIdentity !== readIdentityRef.current}
        trigger={<span className={`mtable-pick mtable-pick-use${draft.use ? ` mtable-use-${use.kind}` : ""}`} title="MV Hub 의 할당과 잔여에만 반영됩니다 — 힉스필드 한도는 따로 바꿔 주세요">
          {selected}<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
        </span>}>
        {(close) => <>
          {option("workspace", "워크스페이스", close)}
          {groups.length ? <><span>그룹</span>{groups.map((group) => option(`group:${group.id}`, group.name, close))}</> : null}
          {people.length ? <><span>사람</span>{people.map((member) => option(`member:${member.email}`, personLabel(member), close))}</> : null}
        </>}
      </PillMenu>
    );
  };
  const topupEditorRow = (draft: DraftTopup, label: string) => (
    <tr key={`editor-${draft.id}`} className="mtable-topup-row" aria-label={label}>
      <td><DateField aria-label="추가 크레딧 날짜" disabled={creditBusy} value={draft.day} onValue={(day) => setTopup({ ...draft, day })} /></td>
      <td><span className="mtable-chip mtable-charge-kind emergency">추가 크레딧</span></td>
      <td>{topupUseSelect(draft)}</td>
      <td>
        <CreditInput aria-label="추가 크레딧" padTitle="추가 크레딧" placeholder="크레딧" disabled={creditBusy}
          value={draft.creditsInput} onValue={(raw) => setTopup({ ...draft, creditsInput: raw })} />
      </td>
      <td>
        <div className="mtable-topup-note">
          <input aria-label="추가 크레딧 메모" disabled={creditBusy} value={draft.note} placeholder="메모 (선택)" onChange={(event) => setTopup({ ...draft, note: event.target.value })} />
          {topups.find((item) => item.id === draft.id)?.use?.record_only ? <span>기록만 남습니다. 할당은 바뀌지 않습니다</span>
            : topups.some((item) => item.id === draft.id && topupUseKey(item.use) !== "workspace") ? <span>금액을 바꾸면 더해 준 할당도 새 금액으로 바뀝니다</span>
            : <span>{topupPreview(draft)}</span>}
        </div>
      </td>
      <td>
        <div className="mtable-topup-actions">
          <button type="button" className="mtable-add" disabled={creditBusy} onClick={saveTopup}>{creditBusy ? "저장 중" : "저장"}</button>
          <button type="button" className="mtable-cancel" disabled={creditBusy} onClick={() => { setTopup(null); setCreditError(""); }}>취소</button>
        </div>
      </td>
    </tr>
  );
  const receiptRow = (item: PendingReceipt) => {
    const settings = receiptSettings!;
    const key = receiptKey(workspaceId, item);
    const draft: ReceiptDraft = receiptDrafts[key] ?? {
      id: "", regular: false, day: item.day, creditsInput: String(item.credits), note: "", use: "",
    };
    const use = draft.use && !draft.regular ? topupUseFromKey(draft.use) : null;
    const changed = use && (!canTarget(settings, use) || draft.target !== receiptTarget(settings, use, draft.day));
    const edit = (patch: Partial<ReceiptDraft>) => {
      const next = { ...draft, id: draft.id || newGroupId(), ...patch };
      if (patch.use !== undefined || (patch.day !== undefined && !changed && !draft.regular)) {
        next.target = receiptTarget(settings, topupUseFromKey(next.use ?? ""), next.day);
      }
      setReceiptDrafts((old) => ({ ...old, [key]: next }));
      return next.id;
    };
    const preview = changed ? "조건이 바뀌었습니다. 용도를 다시 골라 주세요" : use && topupPreview(draft, true);
    const amount = Number(draft.creditsInput);
    const date = new Date(`${draft.day}T00:00:00Z`);
    const valid = !validateTopup(draft) && amount <= 999_999_999 && draft.day <= creditToday
      && Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === draft.day;
    const found = { revision: settings.plan.revision, start_ms: item.start_ms, end_ms: item.end_ms, found_credits: item.credits };
    const confirm = () => {
      if (!valid || changed || (!draft.regular && !use)) return;
      const values = { ...found, action: "confirm" as const, id: draft.id, day: draft.day, credits: amount, note: draft.note.trim() || null };
      if (use) decideReceipt({ ...values, kind: "topup", use, ...(use.kind === "workspace" ? {} : {
        expect_record_only: previousReceiptCycle(settings, draft.day) || recordOnlyTarget(settings, use),
      }) });
      else decideReceipt({ ...values, kind: "regular" });
    };
    const kindChip = (regular: boolean) => <span className={`mtable-chip mtable-charge-kind ${regular ? "regular" : "emergency"}`}>
      {regular ? "정기 크레딧" : "추가 크레딧"}
    </span>;
    return (
      <tr key={key} className="mtable-topup-row" aria-label={`${item.day} 확인 필요`}>
        <td>
          <div className="mtable-receipt-day">
            <span className="wc-chip pend">확인 필요</span>
            <span aria-hidden="true">{draft.day || "날짜 선택"}</span>
            <DateField aria-label="확인 필요 날짜" value={draft.day} max={creditToday} disabled={receiptLocked} onValue={(day) => edit({ day })} />
          </div>
        </td>
        <td>
          <PillMenu portal label="확인 필요 구분" trigger={kindChip(draft.regular)} disabled={receiptLocked}>
            {(close) => [true, false].map((regular) => (
              <button key={String(regular)} type="button" role="menuitemradio" tabIndex={-1} aria-checked={draft.regular === regular}
                onClick={() => { close(); edit({ regular }); }}>{kindChip(regular)}</button>
            ))}
          </PillMenu>
        </td>
        <td>{draft.regular ? <TopupUseChip table={data} use={{ kind: "workspace" }} /> : topupUseSelect(draft, (value) => edit({ use: value }))}</td>
        <td onBlurCapture={(event) => { if (event.target.getAttribute("aria-invalid") === "true") edit({ creditsInput: "" }); }}>
          <CreditInput aria-label="확인 필요 크레딧" padTitle="크레딧" placeholder="크레딧" value={draft.creditsInput} disabled={receiptLocked}
            onValue={(creditsInput) => edit({ creditsInput })} />
        </td>
        <td>
          <div className="mtable-topup-note">
            <input aria-label="확인 필요 메모" placeholder="메모 (선택)" value={draft.note} disabled={receiptLocked} onChange={(event) => edit({ note: event.target.value })} />
            <span>{receiptHint(item)}{preview ? <> · {preview}</> : null}</span>
          </div>
        </td>
        <td>
          <div className="mtable-topup-actions">
            <button type="button" className="mtable-add" disabled={receiptLocked || !valid || !!changed || (!draft.regular && !use)} onClick={confirm}>확인</button>
            <button type="button" className="mtable-cancel" disabled={receiptLocked} onClick={async () => {
              if (await ask(`${item.day} 크레딧 ${credits(item.credits)}을 기록에서 제외할까요?`, { confirmLabel: "제외" }))
                decideReceiptRef.current({ action: "dismiss", ...found, id: draft.id || edit({}) });
            }}>제외</button>
          </div>
        </td>
      </tr>
    );
  };
  const history: { item: CreditTopup; regular: boolean }[] = [
    ...topups.map((item) => ({ item, regular: false })),
    ...(ledger?.regular ?? []).map((item) => ({ item, regular: true })),
  ].sort((a, b) => b.item.day.localeCompare(a.item.day));
  const groupMemberTotal = data.groups.reduce((sum, group) => sum + group.member_count, 0);
  // 그룹의 이번 기간 사용 — 서브스페이스 그룹 탭과 같은 값(used_period, 구서버는 크레딧 설정의 used_month)
  const groupUsed = (group: MemberTableGroup) => group.used_period
    ?? data.credit?.groups.find((item) => item.id === group.id)?.used_period ?? data.credit?.groups.find((item) => item.id === group.id)?.used_month ?? null;
  // 그룹 몫 합계(∞ 그룹 제외) — 구서버(quota_total 없음)면 null(—)
  const quotaTotal = data.groups.reduce<number | null>((sum, group) => (group.quota_total == null ? sum : (sum ?? 0) + group.quota_total), null);
  // 표에 보이는 사람의 이번 달 사용을 더한다. 구서버는 그룹 기간의 값만 주므로 합치지 않는다(—)
  const groupUsedTotal = data.rows.reduce<number | null>((sum, { usage }) => {
    const used = usage ? usage.used_month : 0;
    return sum === null || used === undefined ? null : sum + used;
  }, 0);
  // 남음 합계는 기간이 같은 그룹끼리만 뜻이 있다 — 월·주·일이 섞이면 합치지 않는다(§15 리뷰)
  const limitedGroups = data.groups.filter((group) => group.remaining != null);
  const remainingPeriods = new Set(limitedGroups.map((group) => group.limit_period ?? "month"));
  const groupRemainingTotal = remainingPeriods.size > 1 ? null : limitedGroups.reduce((sum, group) => sum + (group.remaining ?? 0), 0);
  // 월 예산 합 = 서브스페이스 서브가 아닌 프로젝트의 월 예산 + 서로 다른 서브스페이스 서브의 월 정기 크레딧(서브마다 한 번, 설계 §13)
  const listedMonthlyBudgets = activeProjects.filter((project) => !project.console_limit && planningBudgetPeriod(project.planning) === "month");
  const consoleMonthly = [...new Map(activeProjects.filter((project) => project.console_limit?.period === "month" && project.console_limit.credits != null)
    .map((project) => [project.console_limit!.workspace_id, project.console_limit!.credits ?? 0])).values()];
  const listedMonthlyBudgetTotal = listedMonthlyBudgets.reduce((sum, project) => sum + (project.planning?.budget_credits ?? 0), 0)
    + consoleMonthly.reduce((sum, value) => sum + value, 0);
  const projectBudgetSet = consoleMonthly.length > 0 || listedMonthlyBudgets.some((project) => project.planning?.budget_credits != null);
  const scheduledProjects = activeProjects.filter((project) => project.planning?.start_date || project.planning?.due_date).length;
  const statuses = [...new Set(data.rows.map((row) => row.status ?? "none"))];
  const roleSet = new Set(data.rows.flatMap((row) => row.global_roles));
  const roles = [...GLOBAL_ROLE_ORDER.filter((role) => roleSet.has(role)), ...[...roleSet].filter((role) => !GLOBAL_ROLE_SET.has(role))];
  const filtersActive = sheet === "members"
    ? Object.values(filters.members).some(Boolean)
    : sheet === "projects"
      ? Boolean(filters.projects.status || projectSub)
      : Object.values(filters.credits).some(Boolean);

  const clearSheetFilters = () => setFilters((current) => {
    if (sheet === "members") return { ...current, members: emptyFilters().members };
    if (sheet === "projects") return { ...current, projects: emptyFilters().projects };
    return { ...current, credits: { group: "", usage: "", sub: "" } };
  });

  // 멤버 시트의 두 표(서브 · 메인 한 줄 요약)가 같이 쓰는 칸들
  const accountCells = (row: MemberTableRow, available: boolean | null) => <>
    <td className="ro"><span className={"wc-chip" + (row.status === "approved" ? " ok" : row.status === "pending" ? " pend" : "")}>{row.status ? STATUS_LABEL[row.status] || row.status : "계정 없음"}</span></td>
    <td className="ro"><AvailableChip value={available} /></td>
    <td className="ro mtable-global-role-cell">
      <div className="mtable-role-grid mtable-role-grid-global">
        {GLOBAL_ROLE_ORDER.map((role) => (
          <span key={role} className="mtable-role-slot">
            {row.global_roles.includes(role)
              ? <span className={"mtable-chip role-" + role}>{short(GLOBAL_ROLE_LABEL[role], role)}</span>
              : <span className="mtable-role-placeholder" aria-hidden="true" />}
          </span>
        ))}
      </div>
      {row.global_roles.filter((role) => !GLOBAL_ROLE_SET.has(role)).map((role) => (
        <span key={role} className={"mtable-chip role-" + role}>{short(GLOBAL_ROLE_LABEL[role], role)}</span>
      ))}
    </td>
  </>;
  const projectLockText = (row: MemberTableRow) => (row.project_lock === "uid_conflict"
    ? "계정과 워크스페이스 보고의 작성자 정보가 서로 달라 여기서는 바꿀 수 없습니다"
    : "에이전트가 아직 연결되지 않아 프로젝트에 넣을 수 없습니다");
  const isJoined = (row: MemberTableRow, projectId: string) => Object.prototype.hasOwnProperty.call(row.projects, projectId);
  const projectRoleClass = (joined: boolean) => (data.caps.project_roles ? "" : "ro") + " mtable-project-role-cell" + (joined ? "" : " mtable-not-joined");
  // 저장하고 새로 읽지 못한 칸 — 옛 값도 고른 값도 보이지 않는다
  const roleUnread = (uid: string | null, projectId: string) => unreadRoles.some((cell) => cell.uid === uid && cell.projectId === projectId);
  const projectRoles = (row: MemberTableRow, project: { id: string; name: string }) => roleUnread(row.uid, project.id)
    ? <span className="mtable-muted">{rolesUnknown.some((cell) => cell.uid === row.uid && cell.projectId === project.id) ? "확인 안 됨" : "저장 중"}</span> : <>
    {/* 역할을 안 고른 것과 헷갈리지 않게 — 들어가 있지 않으면 '참여 안 함', 올리면 역할 단추(누르면 참여) */}
    {isJoined(row, project.id) ? null : <span className="mtable-not-joined-label">참여 안 함</span>}
    <div className="mtable-role-grid mtable-role-grid-project">
      {PROJECT_ROLES.map((role) => {
        const on = (row.projects[project.id] || []).includes(role);
        return (
          <span key={role} className="mtable-role-slot">
            {!data.caps.project_roles ? (
              on
                ? <span className={"mtable-chip role-" + role}>{short(PROJECT_ROLE_LABEL[role], role)}</span>
                : <span className="mtable-role-placeholder" aria-hidden="true" />
            ) : (
              <button
                type="button"
                className={"mtable-chip role-" + role + (on ? "" : " off")}
                aria-pressed={on}
                disabled={rolesLocked}
                title={rolesLocked ? "저장 중 — 끝나면 바꿀 수 있습니다" : PROJECT_ROLE_LABEL[role] + (row.linked_accounts > 1 ? ` — 같은 사람의 계정 ${row.linked_accounts}개에 함께 적용됩니다` : "")}
                onClick={() => toggleRole(row, project, role)}
              >
                {short(PROJECT_ROLE_LABEL[role], role)}
              </button>
            )}
          </span>
        );
      })}
    </div>
  </>;
  // 멤버 추가 줄 — lastSpan = 이름·이메일·계정(5칸) 뒤에 남은 칸 수
  const addUnread = memberAdd ? unreadHome(memberAdd.projectId) : undefined;
  const memberAddRow = (lastSpan: number) => (
    memberAdd ? (
    <tr className="mtable-member-add-row" aria-label="프로젝트 멤버 추가">
      <td colSpan={2} className="mtable-member-add-cell">
        <select aria-label="추가할 가입 계정" value={memberAdd.uid} disabled={memberAdd.loading || memberAdd.saving} onChange={(event) => pickMember(event.target.value)}>
          <option value="">{memberAdd.loading ? "계정 불러오는 중" : memberCandidates.length ? "계정 선택" : addUnread ? unreadText([addUnread]) : "추가할 계정 없음"}</option>
          {memberCandidates.map((member) => <option key={member.uid} value={member.uid}>{member.name || member.email} · {member.email}</option>)}
        </select>
      </td>
      <td colSpan={3} className="mtable-member-add-cell">
        <select aria-label="추가할 프로젝트" value={memberAdd.projectId} disabled={memberAdd.saving} onChange={(event) => pickMemberProject(event.target.value)}>
          {activeProjects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select>
      </td>
      <td colSpan={lastSpan} className="mtable-member-add-cell">
        <div className="mtable-member-add-project">
          <div className="mtable-member-role-list mtable-role-grid mtable-role-grid-project" aria-label="프로젝트 역할">
            {PROJECT_ROLES.map((role) => {
              const on = memberAdd.roles.includes(role);
              return <span key={role} className="mtable-role-slot"><button type="button" className={"mtable-chip role-" + role + (on ? "" : " off")} aria-pressed={on} disabled={memberAdd.saving} onClick={() => setMemberAdd((current) => current ? { ...current, roles: on ? current.roles.filter((item) => item !== role) : [...current.roles, role] } : current)}>{short(PROJECT_ROLE_LABEL[role], role)}</button></span>;
            })}
          </div>
          <div className="mtable-member-add-actions">
            <button type="button" className="mtable-add mtable-member-add-action" disabled={rolesLocked || !addable || !memberAdd.roles.length || memberAdd.loading || memberAdd.saving} onClick={saveMemberAdd}>{memberAdd.saving ? "추가 중" : rolesLocked ? "저장 중" : "추가"}</button>
            <button type="button" className="mtable-cancel mtable-member-add-action" disabled={memberAdd.saving} onClick={() => setMemberAdd(null)}>취소</button>
          </div>
          {memberAdd.error ? <span className="mtable-inline-error" role="alert">{memberAdd.error}</span> : null}
        </div>
      </td>
    </tr>
  ) : data.workspace_id && data.caps.project_roles && activeProjects.length ? (
    <tr className="mtable-new-row">
      <td colSpan={5 + lastSpan}><button type="button" disabled={rolesLocked} title={rolesLocked ? "저장 중 — 끝나면 추가할 수 있습니다" : undefined} onClick={() => void startMemberAdd()}>+ 멤버 추가</button></td>
    </tr>
  ) : null
  );
  const groupCreditText = (group: MemberTableGroup | undefined) => (!group ? "—" : group.monthly_limit === null ? "∞" : <><LimitMark group={group} />{`${credits(group.monthly_limit)} ${periodSuffix(group.limit_period)}`}</>);
  const withGroups = Boolean(data.workspace_id); // 워크스페이스를 고르지 않으면 그룹이 없다
  const memberTotals = (total: string, approved: string, available: string, joined: string, grouped: string) => (
    <div className="mtable-table-summary" aria-label="멤버 요약">
      <div><span>멤버</span><strong>{total}</strong></div>
      <div><span>MV Hub 승인</span><strong>{approved}</strong></div>
      <div><span>힉스필드 확인</span><strong>{available}</strong></div>
      <div><span>프로젝트 참여</span><strong>{joined}</strong></div>
      <div><span>그룹 배정</span><strong>{grouped}</strong></div>
    </div>
  );
  const joinedCount = (row: MemberTableRow) => activeProjects.filter((project) => isJoined(row, project.id)).length;

  // 메인에서 사람 줄을 펼친 안쪽 — 속한 서브마다 그룹(보기만)·프로젝트 역할(권한이 있으면 바로 바꾼다)
  // 메인에 바로 속한 프로젝트는 명단이 메인 줄이라, 메인 명단에 있으면 참여하지 않았어도 보여 역할을 줄 수 있게 한다
  const ownPlaces = workspaceId && activeProjects.some((project) => project.workspace_id === workspaceId) ? [workspaceId] : [];
  const inMain = (member: MainMember) => data.rows.some((row) => row.email === member.row.email);
  const detailPlaces = (member: MainMember) => (inMain(member) ? [...new Set([...member.places, ...ownPlaces])] : member.places);
  const memberDetail = (member: MainMember) => (
    <table className="mtable-fixed" aria-label={`${member.row.name} 서브별 참여`}>
      <colgroup><col style={{ width: 140 }} /><col style={{ width: 150 }} /><col style={{ width: 120 }} /><col /></colgroup>
      <thead><tr><th>서브</th><th className="ro">그룹</th><th className="ro num">그룹 크레딧</th><th className={data.caps.project_roles ? "ed" : "ro"}>프로젝트 역할</th></tr></thead>
      <tbody>
        {detailPlaces(member).map((id) => {
          const entry = member.entries.find((item) => item.sub.id === id);
          // 작성자·잠금은 서브마다 다를 수 있다 — 그 서브의 줄을 읽었을 때만 그 줄로 보이고 저장한다(메인 줄로 대신하지 않는다)
          const sub = liveSubs.find((item) => item.id === id);
          const roleRow = entry?.row ?? (id === workspaceId && inMain(member) ? member.row : null);
          const projects = activeProjects.filter((project) => (project.workspace_id ?? "") === id);
          return (
            <tr key={id}>
              <td><WorkspaceBadge name={placeName(id)} /></td>
              <td className="ro">{entry ? <GroupChip group={entry.group} /> : <span className="mtable-muted">{sub && !sub.table ? unreadText([sub]) : "그룹 없음"}</span>}</td>
              <td className="ro num">{groupCreditText(entry?.group)}</td>
              {!roleRow?.project_editable ? (
                <td className="mtable-off">{roleRow ? projectLockText(roleRow) : sub?.loading ? "불러오는 중" : !sub?.table ? "서브를 불러오지 못해 바꿀 수 없습니다" : "이 서브 명단에 없는 계정이라 여기서는 바꿀 수 없습니다"}</td>
              ) : (
                <td>
                  <div className="mtable-projs">
                    {projects.map((project) => (
                      <div key={project.id} className="mtable-proj">
                        <b title={project.name}>{project.name}</b>
                        <div className={projectRoleClass(isJoined(roleRow, project.id) || roleUnread(roleRow.uid, project.id))}>{projectRoles(roleRow, project)}</div>
                      </div>
                    ))}
                    {!projects.length ? <span className="mtable-muted">프로젝트 없음</span> : null}
                  </div>
                </td>
              )}
            </tr>
          );
        })}
        {!detailPlaces(member).length || placeUnknown(member) ? <tr><td className="mtable-empty" colSpan={4}>{placeUnknown(member) ? "저장한 뒤 새로 읽지 못해 참여한 서브를 확인하지 못했습니다." : !unreadSubs.length ? "참여한 서브가 없습니다." : unreadSubs.some((item) => item.loading) ? "서브를 불러오는 중" : "불러오지 못한 서브가 있어 참여한 서브를 확인하지 못했습니다."}</td></tr> : null}
      </tbody>
    </table>
  );

  const groupTotal = liveSubs.reduce((sum, sub) => sum + (sub.table?.groups.length ?? 0), 0);
  const groupedTotal = members.filter((member) => member.entries.some((entry) => entry.group)).length;
  const joinedTotal = members.filter((member) => joinedCount(member.row)).length;
  const approvedTotal = members.filter((member) => member.row.status === "approved").length;
  const availableTotal = members.filter((member) => member.available).length;
  // 그룹 현황 — 멤버 시트 맨 위(그룹 시트를 합침, Jay 2026-12-22). 메인은 서브마다 한 줄, 펼치면 그룹별 숫자.
  const groupOverview = mainMemberSheet ? <>
    <div className="mtable-section-head"><b>그룹 현황</b><span>서브 한 줄 · 펼치면 그룹별 숫자 · 고치기는 서브를 골라서</span></div>
    <div className="mtable-scroll">
      <table className="mtable-main-groups" aria-label="크레딧 그룹 현황">
        <colgroup><col style={{ width: 190 }} /><col /><col style={{ width: 110 }} /><col style={{ width: 180 }} /><col style={{ width: 180 }} /></colgroup>
        <thead>
          <tr>
            <th>서브</th>
            <th>그룹</th>
            <th className="num">인원</th>
            <th className="num">이번 기간 사용</th>
            <th className="num" title="할당 크레딧 합계 − 이번 기간 사용(이월 없음)">남음 (∞ 그룹 제외)</th>
          </tr>
        </thead>
        <tbody>
          {liveSubs.map((sub) => {
            if (!sub.table) return (
              <tr key={sub.id}>
                <td><span className="mtable-fold-none"><WorkspaceBadge name={subName(sub)} /></span></td>
                <td className="mtable-off" colSpan={4}>{sub.loading ? "불러오는 중" : `불러오지 못했습니다${sub.error ? ` (${sub.error})` : ""}`}</td>
              </tr>
            );
            const { groups } = sub.table;
            const key = `sub:${sub.id}`;
            const mixed = new Set(groups.map((group) => group.limit_period ?? "month")).size > 1;
            const limited = groups.filter((group) => group.remaining != null);
            const total = (values: (number | null | undefined)[]) => (!values.length || values.some((value) => value == null)
              ? "—" : credits(values.reduce<number>((sum, value) => sum + value!, 0)));
            const mixedText = <span className="mtable-muted">기간 섞임</span>;
            return (
              <Fragment key={sub.id}>
                <tr className={openRows.has(key) ? "mtable-open" : undefined}>
                  <td>{foldButton(key, `${subName(sub)} 그룹`, <WorkspaceBadge name={subName(sub)} />)}</td>
                  <td><span className="mtable-chips">{groups.length ? groups.map((group) => <GroupChip key={group.id} group={group} />) : <span className="mtable-muted">그룹 없음</span>}</span></td>
                  <td className="num">{groups.reduce((sum, group) => sum + group.member_count, 0).toLocaleString()}명</td>
                  <td className="num">{mixed ? mixedText : total(groups.map((group) => group.used_period))}</td>
                  <td className="num">{mixed ? mixedText : groups.length && groups.every((group) => group.monthly_limit == null)
                    ? <span className="mtable-muted">제한 없음</span> : total(limited.map((group) => group.remaining))}</td>
                </tr>
                {openRows.has(key) ? (
                  <tr className="mtable-detail">
                    <td colSpan={5}>
                      <div className="mtable-inner">
                        <table aria-label={`${subName(sub)} 그룹별 현황`}>
                          <thead><tr><th>그룹</th><th className="num">인원</th><th className="num">기간</th><th className="num">그룹 크레딧</th><th className="num">이번 기간 사용</th><th className="num">남음</th></tr></thead>
                          <tbody>
                            {groups.map((group) => (
                              <tr key={group.id}>
                                <td><GroupChip group={group} /></td>
                                <td className="num">{group.member_count.toLocaleString()}명</td>
                                <td className="num">{PERIOD_UNIT[group.limit_period ?? "month"]}</td>
                                <td className="num">{group.monthly_limit == null ? <span className="mtable-muted">제한 없음</span> : <><LimitMark group={group} />{credits(group.monthly_limit)}</>}</td>
                                <td className="num">{group.used_period == null ? "—" : credits(group.used_period)}<UsageBasis value={group.period_usage} /></td>
                                <td className="num">{group.remaining === null ? (group.monthly_limit == null ? <span className="mtable-muted">제한 없음</span> : "—") : <span className={`credit-pct tone-${remainingTone(group.remaining, group.quota_total ?? null)}`}>{credits(group.remaining)}</span>}</td>
                              </tr>
                            ))}
                            {!groups.length ? <tr><td className="mtable-empty" colSpan={6}>설정된 크레딧 그룹이 없습니다.</td></tr> : null}
                          </tbody>
                        </table>
                      </div>
                    </td>
                  </tr>
                ) : null}
              </Fragment>
            );
          })}
          {!liveSubs.length ? <tr><td className="mtable-empty" colSpan={5}>연결된 서브가 없습니다.</td></tr> : null}
        </tbody>
      </table>
    </div>
    <div className="mtable-table-summary" aria-label="그룹 요약">
      <div><span>서브</span><strong>{liveSubs.length}곳</strong></div>
      <div><span>그룹</span><strong>{subTotal(`${groupTotal}개`, !groupTotal)}</strong></div>
      <div><span>그룹에 든 사람</span><strong>{subTotal(`${groupedTotal}명`, !groupedTotal)}</strong></div>
    </div>
  </> : <>
    <div className="mtable-section-head">
      <b>그룹 현황</b><span>한도와 남은 크레딧</span>
    </div>
    {creditError && !groupEditor ? <div className="usage-error" role="alert">{creditError}</div> : null}
    <div className="mtable-scroll">
      <table aria-label="크레딧 그룹 현황">
        <thead>
          <tr>
            <th>그룹</th>
            <th className="num">인원</th>
            {useSupported ? <th className="mtable-mode-col">한도 방식</th> : null}
            <th className="num mtable-period-col">기간</th>
            <th className="num">그룹 크레딧</th>
            <th className="num">이번 기간 사용</th>
            <th className="num" title="할당 크레딧 합계 − 이번 기간 사용(이월 없음)">남음</th>
            {canGroup ? <th className="mtable-group-actions-col">관리</th> : null}
          </tr>
        </thead>
        <tbody>
          {data.groups.map((group) => (
            <tr key={group.id}>
              <td className="mtable-name mtable-group-main-cell">
                <span className="mtable-group-main">
                  <GroupColorPicker
                    label={group.name}
                    color={groupColor(group.color)}
                    disabled={!canGroup || creditBusy || Boolean(groupEditor)}
                    onCommit={(color) => saveGroupColor(group.id, color)}
                    onEditingChange={(editing) => { if (editing) inlineDirtyRef.current.add(`color:${group.id}`); else inlineDirtyRef.current.delete(`color:${group.id}`); }}
                  />
                  {canGroup ? (
                    <button type="button" className="mtable-chip mtable-group-chip" style={groupColorStyle(group.color)} disabled={creditBusy} onClick={() => openGroupEditor(group.id)} title="그룹 편집">{group.name}</button>
                  ) : (
                    <GroupChip group={group} />
                  )}
                </span>
              </td>
              <td className="num">{group.member_count.toLocaleString()}명</td>
              {useSupported ? (
                <td className="mtable-mode-col">
                  <PillSelect className={isSharedLimit(group) ? "mtable-use-shared" : ""} aria-label={`${group.name} 한도 방식`} icon={group.limit_mode === "group" ? <PeopleIcon /> : <PersonIcon />} value={group.limit_mode ?? "person"}
                    title={group.monthly_limit == null ? "한도를 정하면 고를 수 있습니다" : isSharedLimit(group) ? "모두 합쳐 이만큼 씁니다" : "한 사람마다 이만큼 씁니다"}
                    disabled={!canGroup || group.monthly_limit == null || creditBusy || Boolean(groupEditor)}
                    onChange={(event) => saveGroupTerms(group.id, group.monthly_limit, group.limit_period ?? "month", event.target.value as LimitMode)}>
                    <option value="person">1인당</option>
                    <option value="group">그룹 전체</option>
                  </PillSelect>
                </td>
              ) : null}
              <td className="mtable-period-col">
                <select
                  className="mtable-group-period"
                  aria-label={`${group.name} 기간`}
                  value={group.limit_period ?? "month"}
                  disabled={!canGroup || creditBusy || Boolean(groupEditor)}
                  onChange={(event) => saveGroupTerms(group.id, group.monthly_limit, event.target.value as LimitPeriod)}
                >
                  {BUDGET_PERIOD_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.shortLabel}</option>)}
                </select>
              </td>
              <td className="num">
                <CreditGridCell grid={limitGrid} cellKey={group.id} placeholder="제한 없음" disabled={!canGroup || creditBusy || Boolean(groupEditor)} />
              </td>
              <td className="num">{credits(groupUsed(group))}<UsageBasis value={group.period_usage} /></td>
              <td className="num">{group.remaining === null ? (group.monthly_limit == null ? <span className="mtable-muted">제한 없음</span> : "—") : <span className={`credit-pct tone-${remainingTone(group.remaining, group.quota_total ?? null)}`}>{credits(group.remaining)}</span>}</td>
              {canGroup ? (
                <td className="mtable-group-actions-col">
                  {/* 크레딧 기록 표와 같은 [수정]·[삭제](Jay 2026-11-05) — 수정 = 이름 칩과 같은 그룹 편집 창 */}
                  <div className="mtable-topup-actions">
                    <button type="button" className="mtable-cancel mtable-edit" aria-label={`${group.name} 그룹 수정`} disabled={creditBusy || Boolean(groupEditor)} onClick={() => openGroupEditor(group.id)}>수정</button>
                    <button type="button" className="mtable-cancel mtable-delete" aria-label={`${group.name} 그룹 삭제`} disabled={creditBusy || Boolean(groupEditor)} onClick={() => openGroupDelete(group)}>삭제</button>
                  </div>
                </td>
              ) : null}
            </tr>
          ))}
          {!data.groups.length ? (
            <tr><td className="mtable-empty" colSpan={(canGroup ? 7 : 6) + (useSupported ? 1 : 0)}>설정된 크레딧 그룹이 없습니다.</td></tr>
          ) : null}
          {canGroup ? (
            <tr className="mtable-new-row">
              <td colSpan={useSupported ? 8 : 7}><button type="button" disabled={creditBusy} onClick={() => openGroupEditor()}>+ 새 그룹</button></td>
            </tr>
          ) : null}
        </tbody>
      </table>
    </div>
    {canGroup && data.groups.length ? <CreditGridBar grid={limitGrid} busy={creditBusy} offline={!connected} hint="칸을 끌면 여러 칸을 고릅니다" onSave={saveLimits} /> : null}
    <div className="mtable-table-summary" aria-label="그룹 요약">
      <div><span>그룹</span><strong>{data.groups.length}개</strong></div>
      <div><span>참가자</span><strong>{groupMemberTotal.toLocaleString()}명</strong></div>
      <div title="충전일 기준 이번 달 — 그룹마다 기간이 달라도 같은 달로 센다"><span>이번 달 사용(충전일 기준)</span><strong>{groupUsedTotal == null ? "—" : credits(groupUsedTotal)}</strong></div>
      <div title={groupRemainingTotal == null ? "그룹마다 기간(월·주·일)이 달라 합치지 않습니다 — 각 행을 보세요" : undefined}><span>남음 (∞ 그룹 제외)</span><strong>{groupRemainingTotal == null ? "기간 섞임" : credits(groupRemainingTotal)}</strong></div>
      <div title={`그룹마다 그룹 크레딧 × 인원(사람별 할당 크레딧 반영)의 합${data.groups.some(isSharedLimit) ? " · 그룹 전체 방식은 인원을 곱하지 않습니다" : ""}`}><span>그룹 할당 크레딧 합계{data.groups.some((group) => group.quota_total === null) ? " (∞ 그룹 제외)" : ""}</span><strong>{credits(quotaTotal)}</strong></div>
    </div>
  </>;

  return (
    <div className="mtable">
      {conflict.dialog}
      {retries.map((retry) => <div className="mtable-notice bad" role="status" key={retry.key}>
        미저장 입력: {retry.label}
        <button type="button" disabled={creditBusy || conflict.active} onClick={() => {
          setCreditBusy(true);
          save(async () => { try { await retry.operation(); } finally { setCreditBusy(false); } }, retry);
        }}>입력 유지 · 다시 저장</button>
      </div>)}
      {readStale ? <div className="mtable-notice bad" role="status">
        최신 값을 읽지 못했습니다 — 인원·합계·사용량은 마지막으로 읽은 값입니다.
        <button type="button" onClick={() => void load()}>다시 읽기</button>
      </div> : null}
      <div className="mtable-top">
        <div className="mtable-sheets" role="tablist" aria-label="관리 표 보기">
          <button type="button" role="tab" aria-selected={sheet === "members"} className={sheet === "members" ? "on" : ""} onClick={() => { setCreditError(""); setSheet("members"); }}>{!data.console_subs ? `멤버 ${data.rows.length}` : unreadSubs.length ? "멤버" : `멤버 ${members.length}`}</button>
          <button type="button" role="tab" aria-selected={sheet === "credits"} className={sheet === "credits" ? "on" : ""} onClick={() => { setCreditError(""); setSheet("credits"); }}>크레딧 관리</button>
          <button type="button" role="tab" aria-selected={sheet === "projects"} className={sheet === "projects" ? "on" : ""} onClick={() => { setCreditError(""); setSheet("projects"); }}>프로젝트 {activeProjects.length}</button>
        </div>
        <div className="mtable-top-tools">
          {headAction ? <div className="usage-actions wc-head-tools">{headAction}<span className="wc-head-split" aria-hidden="true" /></div> : null}
          <div className="work-search">
            <span className="work-search-ic">🔍</span>
            <input value={query} placeholder="이름·이메일·프로젝트 검색" onChange={(event) => setQuery(event.target.value)} />
          </div>
        </div>
      </div>
      {sheet === "members" && data.workspace_id ? groupOverview : null}
      <div className="mtable-bar">
        <b>{sheet === "members" ? "멤버 관리" : sheet === "projects" ? "프로젝트 관리" : "크레딧 관리"}</b>
        <span className="mtable-hint">
          {mainMemberSheet ? "한 사람 한 줄 · 펼치면 서브별 그룹과 프로젝트 역할" : sheet === "members" ? "사람·계정·프로젝트 참여·그룹" : sheet === "projects" ? "기간·예산·보관 설정" : "정기·추가 크레딧과 개인별 사용량"}
        </span>
        <span className="mtable-gap" />
        {notice ? <span className={"mtable-notice " + notice.tone} role="status">{notice.tone === "ok" ? "✓ " : "⚠ "}{notice.text}</span> : null}
      </div>
      <div className="mtable-filterbar" aria-label="표 필터">
        <span>필터</span>
        {mainView ? (
          <select aria-label="서브 필터" value={subFilter} onChange={(event) => setFilters((current) => sheet === "members"
            ? { ...current, members: { ...current.members, sub: event.target.value, group: "" } }
            : { ...current, credits: { ...current.credits, sub: event.target.value, group: "" } })}>
            <option value="">서브 전체</option>
            {liveSubs.map((sub) => <option key={sub.id} value={sub.id}>{subName(sub)}</option>)}
          </select>
        ) : null}
        {sheet === "members" ? (
          <>
            <select aria-label="MV Hub 상태 필터" value={filters.members.status} onChange={(event) => setFilters((current) => ({ ...current, members: { ...current.members, status: event.target.value } }))}>
              <option value="">MV Hub 전체</option>
              {statuses.map((status) => <option key={status} value={status}>{status === "none" ? "계정 없음" : STATUS_LABEL[status] || status}</option>)}
            </select>
            <select aria-label="전역 역할 필터" value={filters.members.role} onChange={(event) => setFilters((current) => ({ ...current, members: { ...current.members, role: event.target.value } }))}>
              <option value="">전역 역할 전체</option>
              {roles.map((role) => <option key={role} value={role}>{short(GLOBAL_ROLE_LABEL[role], role)}</option>)}
            </select>
            <select aria-label="프로젝트 참여 필터" value={filters.members.project} onChange={(event) => setFilters((current) => ({ ...current, members: { ...current.members, project: event.target.value } }))}>
              <option value="">프로젝트 전체</option>
              {activeProjects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
            </select>
          </>
        ) : null}
        {sheet === "projects" && data.console_subs ? (
          <select aria-label="프로젝트 서브 필터" value={projectSub} onChange={(event) => setFilters((current) => ({ ...current, projects: { ...current.projects, sub: event.target.value } }))}>
            <option value="">서브 전체</option>
            {projectSubs.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
        ) : null}
        {sheet === "projects" ? (
          <select aria-label="프로젝트 상태 필터" value={filters.projects.status} onChange={(event) => setFilters((current) => ({ ...current, projects: { ...current.projects, status: event.target.value } }))}>
            <option value="">상태 전체</option>
            {PROJECT_STATUS_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        ) : data.workspace_id ? (
          <select
            aria-label="그룹 필터"
            value={mainView ? mainGroupFilter : mainFilter.group}
            onChange={(event) => setFilters((current) => sheet === "members"
              ? { ...current, members: { ...current.members, group: event.target.value } }
              : { ...current, credits: { ...current.credits, group: event.target.value } })}
          >
            <option value="">그룹 전체</option>
            <option value={UNASSIGNED}>그룹 없음</option>
            {mainView && mainGroupFilter && !groupKnown ? <option value={mainGroupFilter}>못 읽은 서브의 그룹</option> : null}
            {mainView
              ? shownSubs.flatMap((sub) => (sub.table?.groups ?? []).map((group) => <option key={group.id} value={group.id}>{subName(sub)} / {group.name}</option>))
              : data.groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
          </select>
        ) : null}
        {sheet === "credits" ? (
          <select aria-label="크레딧 사용 상태 필터" value={filters.credits.usage} onChange={(event) => setFilters((current) => ({ ...current, credits: { ...current.credits, usage: event.target.value } }))}>
            <option value="">사용 상태 전체</option>
            <option value="used">사용 있음</option>
            <option value="unused">사용 0</option>
            <option value="unknown">금액 미상 있음</option>
          </select>
        ) : null}
        {filtersActive ? <button type="button" onClick={clearSheetFilters}>필터 해제</button> : null}
        <span className="mtable-filter-count">{sheet === "projects" ? `${filteredProjects.length}개` : sheet === "members" && listUnknown ? "확인 안 됨" : mainMemberSheet ? subTotal(`${shownMembers.length}명`, !shownMembers.length, shownUnread)
              : mainView ? subTotal(`${mainPersons.length}명`, !mainPersons.length, creditUnread) : `${rows.length}명`}</span>
      </div>
      {sheet === "members" ? (
        <>
          {!data.workspace_id ? (
            <div className="mtable-note">워크스페이스를 고르면 프로젝트 참여가 함께 보입니다.</div>
          ) : null}
          {mainMemberSheet ? (
            <div className="mtable-scroll">
              <table className="mtable-main-members" aria-label="멤버 관리">
                <colgroup><col style={{ width: 130 }} /><col /><col style={{ width: 104 }} /><col style={{ width: 104 }} /><col style={{ width: 430 }} /><col style={{ width: 330 }} /><col style={{ width: 110 }} /><col style={{ width: 110 }} /></colgroup>
                <thead>
                  <tr className="mtable-groups">
                    <th colSpan={2}>사람</th>
                    <th colSpan={3} title="서버 보호(마지막 관리자)를 넣은 뒤 편집을 엽니다 — 지금은 보기만">계정 · 보기만</th>
                    <th colSpan={3}>참여</th>
                  </tr>
                  <tr>
                    <th className="mtable-sticky">이름</th>
                    <th>이메일</th>
                    <th className="ro">MV Hub</th>
                    <th className="ro" title="속한 서브에서 모두 확인됐을 때만 '확인'">힉스필드</th>
                    <th className="ro mtable-global-role-head">전역 역할</th>
                    <th className="ro">서브</th>
                    <th className="num">프로젝트</th>
                    <th className="num">그룹</th>
                  </tr>
                </thead>
                <tbody>
                  {shownMembers.map((member, index) => {
                    const { row } = member;
                    const key = `person:${row.email}`;
                    const joined = joinedCount(row);
                    return (
                      <Fragment key={row.email}>
                        <tr className={openRows.has(key) ? "mtable-open" : index % 2 ? "mtable-even" : undefined}>
                          <td className="mtable-sticky mtable-name" title={row.name}>{foldButton(key, row.name, <span>{row.name}</span>)}</td>
                          <td title={row.email}>{row.email}</td>
                          {accountCells(row, member.available)}
                          <td className="ro" title={member.places.map(placeName).join(" · ") || undefined}>
                            <span className="mtable-chips">
                              {member.places.slice(0, 3).map((id) => <WorkspaceBadge key={id} name={placeName(id)} />)}
                              {member.places.length > 3 ? <b className="mtable-muted">+{member.places.length - 3}</b> : null}
                              {placeUnknown(member) ? <span className="mtable-muted">확인 안 됨</span> : unreadSubs.length || !member.places.length
                                ? <span className="mtable-muted">{!unreadSubs.length ? "없음" : member.places.length ? unreadNote(unreadSubs) : unreadText(unreadSubs)}</span> : null}
                            </span>
                          </td>
                          <td className="num">{unknownCells(member).length ? <span className="mtable-muted">확인 안 됨</span> : joined ? atLeast(joined) : !row.project_editable && !member.entries.some((entry) => entry.row.project_editable) && !unreadSubs.length ? <span className="mtable-muted">연결 전</span> : <span className="mtable-muted">{unreadSubs.length ? unreadText(unreadSubs) : "없음"}</span>}</td>
                          <td className="num">{member.groupCount ? atLeast(member.groupCount) : <span className="mtable-muted">{member.groupCount === null ? unreadText(unreadSubs) : "없음"}</span>}</td>
                        </tr>
                        {openRows.has(key) ? (
                          <tr className="mtable-detail">
                            <td colSpan={8}>
                              <div className="mtable-inner">{memberDetail(member)}</div>
                            </td>
                          </tr>
                        ) : null}
                      </Fragment>
                    );
                  })}
                  {!shownMembers.length ? (
                    <tr><td className="mtable-empty" colSpan={8}>{listUnknown ? "확인 안 됨" : shownUnread.length ? unreadText(shownUnread) : query || filtersActive ? "검색 결과가 없습니다." : "표시할 멤버가 없습니다."}</td></tr>
                  ) : null}
                  {memberAddRow(3)}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="mtable-scroll">
              <table className="mtable-stripe mtable-fixed" aria-label="멤버 관리" style={{ minWidth: 974 + activeProjects.length * 300 + (withGroups ? 272 : 0) }}>
                <colgroup>
                  <col style={{ width: 96 }} /><col /><col style={{ width: 104 }} /><col style={{ width: 104 }} /><col style={{ width: 430 }} />
                  {activeProjects.map((project) => <col key={project.id} style={{ width: activeProjects.length > 1 ? 300 : 380 }} />)}
                  {withGroups ? <><col style={{ width: 150 }} /><col style={{ width: 122 }} /></> : null}
                </colgroup>
                <thead>
                  <tr className="mtable-groups">
                    <th colSpan={2}>사람</th>
                    <th colSpan={3} title="서버 보호(마지막 관리자)를 넣은 뒤 편집을 엽니다 — 지금은 보기만">계정 · 보기만</th>
                    {activeProjects.length ? <th colSpan={activeProjects.length}>프로젝트 참여</th> : null}
                    {withGroups ? <th colSpan={2}>그룹</th> : null}
                  </tr>
                  <tr>
                    <th className="mtable-sticky">이름</th>
                    <th>이메일</th>
                    <th className="ro">MV Hub</th>
                    <th className="ro" title="'확인 전' = 그 사람의 앱이 아직 이 워크스페이스를 보고하지 않음">힉스필드</th>
                    <th className="ro mtable-global-role-head">전역 역할</th>
                    {activeProjects.map((project) => (
                      <th key={project.id} className={(data.caps.project_roles ? "ed" : "ro") + " mtable-project-role-head"} title={lock(data.caps.project_roles, "Manager(멤버 역할 부여 권한)만 바꿀 수 있습니다")}>
                        {project.name}
                      </th>
                    ))}
                    {withGroups ? <>
                      <th className={canGroup ? "ed" : "ro"} title={lock(canGroup, "Manager(프로젝트 생성 권한)만 바꿀 수 있습니다")}>배정</th>
                      <th className="ro num">그룹 크레딧</th>
                    </> : null}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr key={row.email}>
                      <td className="mtable-sticky mtable-name" title={row.name}>{row.name}</td>
                      <td title={row.email}>{row.email}</td>
                      {accountCells(row, row.is_available)}
                      {!row.project_editable && activeProjects.length
                        ? <td className="mtable-off" colSpan={activeProjects.length}>{projectLockText(row)}</td>
                        : activeProjects.map((project) => <td key={project.id} className={projectRoleClass(isJoined(row, project.id) || roleUnread(row.uid, project.id))}>{projectRoles(row, project)}</td>)}
                      {withGroups ? <>
                        <td className={canGroup ? "" : "ro"}>{groupCell(row)}</td>
                        {/* 그룹의 인당 한도만 보인다 — 사람별 몫·남은 몫은 PM 권한인 '크레딧' 시트에만 있다. */}
                        <td className="ro num">{groupCreditText(row.group_id ? groupById.get(row.group_id) : undefined)}</td>
                      </> : null}
                    </tr>
                  ))}
                  {!rows.length ? (
                    <tr><td className="mtable-empty" colSpan={99}>{filterUnknown.length ? "확인 안 됨" : query || filtersActive ? "검색 결과가 없습니다." : "표시할 멤버가 없습니다."}</td></tr>
                  ) : null}
                  {memberAddRow(activeProjects.length + (withGroups ? 2 : 0))}
                </tbody>
              </table>
            </div>
          )}
          {mainMemberSheet
            ? memberTotals(subTotal(`${members.length}명`, !members.length), subTotal(`${approvedTotal}명`, !approvedTotal), members.some((member) => placeUnknown(member)) ? "확인 안 됨" : subTotal(`${availableTotal}명`, !availableTotal),
              rolesUnknown.length ? "확인 안 됨" : subTotal(`${joinedTotal}명`, !joinedTotal), subTotal(`${groupedTotal}명`, !groupedTotal))
            : memberTotals(`${data.rows.length}명`, `${data.rows.filter((row) => row.status === "approved").length}명`, `${data.rows.filter((row) => row.is_available).length}명`,
              rolesUnknown.length ? "확인 안 됨" : `${data.rows.filter((row) => joinedCount(row)).length}명`, `${data.rows.filter((row) => row.group_id).length}명`)}
        </>
      ) : sheet === "projects" ? (
        !data.workspace_id ? (
          <div className="mtable-note">워크스페이스를 먼저 골라 주세요.</div>
        ) : (
          <>
            {!planningDataReady && data.projects.length ? (
              <div className="mtable-note">서버가 일정·예산 원문을 보내지 않아 안전하게 잠갔습니다. 서버 업데이트 또는 재시작 뒤 편집할 수 있습니다.</div>
            ) : null}
            <div className="mtable-scroll">
              <table className="mtable-project-table mtable-stripe mtable-fixed" aria-label="프로젝트 일정 예산 관리">
                <colgroup>{[190, 112, 140, 140, 158, 190, 146, 0, 270].map((width, index) => <col key={index} style={width ? { width } : undefined} />)}</colgroup>
                <thead>
                  <tr className="mtable-groups">
                    <th colSpan={2}>프로젝트</th>
                    <th colSpan={2}>기간</th>
                    <th colSpan={2}>{consoleColumns ? "크레딧 · 보기만" : "크레딧"}</th>
                    <th colSpan={3}>설정</th>
                  </tr>
                  <tr>
                    <th>이름</th>
                    <th className={planHead}>상태</th>
                    <th className={planHead}>시작일</th>
                    <th className={planHead}>종료일</th>
                    {/* 서브스페이스 서브 워크스페이스를 고르면 서브스페이스 서브 표와 같은 칸 이름(다음 할당일 · 남은/할당 크레딧) */}
                    {consoleColumns ? <><th className="ro">다음 할당일</th><th className="ro num">남은 / 할당 크레딧</th></> : <><th className={planHead}>주기</th><th className={planHead + " num"}>예산</th></>}
                    <th className={planHead + " num"}>작업 자동 보관(일)</th>
                    <th className={planHead}>메모</th>
                    <th className={planHead} title="이 PC 에 저장되는 설정입니다(다른 PC 는 각자 지정). 비우고 저장하면 연결을 해제합니다">렌더 폴더 (이 PC)</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredProjects.map((project) => {
                    const draft = planningDraft(project);
                    const busy = planningBusy.has(project.id);
                    // 서브스페이스 서브 프로젝트 — 예산은 서브스페이스(크레딧 시트)에서 정한다(서버도 거절, 설계 §13). 저장은 기준값을 그대로 보낸다.
                    // 상태는 서브스페이스와 같은 경로로 바로 실행한다(§16 — 서브 전체에 적용).
                    const cl = project.console_limit ?? null;
                    const managed = Boolean(project.console_managed || cl); // 금액을 못 봐도 서브스페이스가 정하는 칸은 잠근다(§14)
                    const byConsole = managed ? "서브스페이스에서 정합니다" : undefined;
                    const folder = folders[project.id];
                    const movable = canReorder && !project.archived;
                    return (
                      <tr
                        key={project.id}
                        className={(project.archived ? "mtable-archived" : "") + (planningInvalid.has(project.id) ? " mtable-invalid" : "") + (dragProject && dragProject !== project.id && !project.archived ? " mtable-drop-ok" : "")}
                        onDragOver={(event) => { if (dragProject && dragProject !== project.id && !project.archived) event.preventDefault(); }}
                        onDrop={(event) => { event.preventDefault(); const from = dragProject; setDragProject(null); if (from && !project.archived) moveProject(from, project.id); }}
                      >
                        {/* 이름 칸이 손잡이 — 줄 전체를 끌게 하면 입력 칸의 글자 선택이 끌기로 바뀐다 */}
                        <td
                          className="mtable-name"
                          title={movable ? "끌어서 순서 변경" : undefined}
                          draggable={movable}
                          onDragStart={(event) => { if (!movable) return; event.dataTransfer?.setData("text/plain", project.id); setDragProject(project.id); }}
                          onDragEnd={() => setDragProject(null)}
                        >
                          {project.name}
                          {/* 서브스페이스 서브 표·프로젝트 관리 창과 같은 워크스페이스 배지 */}
                          <WorkspaceBadge name={project.workspace_name ?? "워크스페이스 미지정"} />
                          {project.archived ? <span className="mtable-chip mtable-archived-chip" title="보관된 프로젝트 — 상태를 활성으로 바꾸면 다시 나옵니다">보관</span> : null}
                        </td>
                        <td>{managed ? (
                          <PillSelect
                            className={`mtable-status-${project.planning?.status || "active"}`}
                            aria-label={`${project.name} 상태`}
                            value={consoleStatusOf(project.planning?.status)}
                            disabled={!canPlan || !data.caps.credit || statusBusy}
                            title="서브스페이스와 같게 서브 전체에 바로 적용됩니다"
                            onChange={(event) => changeConsoleStatus(project, event.target.value as ConsoleStatus)}
                          >
                            {(Object.keys(CONSOLE_STATUS_LABEL) as ConsoleStatus[]).map((status) => <option key={status} value={status} className={`mtable-status-${PLAN_STATUS[status]}`}>{CONSOLE_STATUS_LABEL[status]}</option>)}
                          </PillSelect>
                        ) : (
                          <PillSelect className={`mtable-status-${draft.form.status || "active"}`} aria-label={`${project.name} 상태`} value={draft.form.status || "active"} disabled={!canPlan || busy} onChange={(event) => commitPlanning(project, { status: event.target.value })}>{PROJECT_STATUS_OPTIONS.map((option) => <option className={`mtable-status-${option.value}`} key={option.value} value={option.value}>{option.label}</option>)}</PillSelect>
                        )}</td>
                        <td><DateField clearable className={draft.form.start_date ? undefined : "mtable-date-empty"} aria-label={`${project.name} 시작일`} value={draft.form.start_date || ""} disabled={!canPlan || busy} onValue={(next) => commitPlanning(project, { start_date: next || null })} /></td>
                        <td><DateField clearable className={draft.form.due_date ? undefined : "mtable-date-empty"} aria-label={`${project.name} 종료일`} value={draft.form.due_date || ""} disabled={!canPlan || busy} onValue={(next) => commitPlanning(project, { due_date: next || null })} /></td>
                        {managed ? <>
                          {/* 서브스페이스 서브 표와 같은 값(§16 후속): 다음 할당일 = 수동 칩 / Next 날짜 · 남은 크레딧(보고 잔액) / 할당 크레딧(정기) */}
                          <td title={byConsole}>{!cl ? "—" : !cl.auto ? <span className="wc-chip">수동</span>
                            : cl.credits && cl.next_topup_day ? <><span className="wc-next">Next</span>{cl.next_topup_day}</> : "—"}</td>
                          <td className="num" title={cl ? `남은 크레딧(힉스필드 보고 잔액) / 할당 크레딧(정기) — ${byConsole}` : byConsole}>{!cl ? "—" : <>
                            <b className={cl.balance != null && cl.balance < 0 ? "mtable-over" : ""}>{credits(cl.balance ?? null)}</b>
                            <span className="wc-alloc"> / {cl.credits ? credits(cl.credits) : "없음"}</span>
                          </>}</td>
                        </> : <>
                        <td><select aria-label={`${project.name} 예산 주기`} value={planningBudgetPeriod(draft.form)} disabled={!canPlan || busy} onChange={(event) => commitPlanning(project, { budget_period: event.target.value as Planning["budget_period"] })}>{BUDGET_PERIOD_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select></td>
                        <td><CreditGridCell grid={budgetGrid} cellKey={project.id} placeholder="제한 없음" disabled={!canPlan || busy} /></td>
                        </>}
                        <td><input className="num" type="number" min={1} max={3650} aria-label={`${project.name} 작업 자동 보관 일수`} value={draft.form.archive_after_days ?? ""} disabled={!canPlan || busy} onChange={(event) => editPlanning(project, { archive_after_days: event.target.value ? Number(event.target.value) : null })} onBlur={() => queuePlanningSave(project.id)} onKeyDown={blurOnEnter} /></td>
                        <td><input type="text" aria-label={`${project.name} 메모`} placeholder="메모 없음" value={draft.form.note || ""} disabled={!canPlan || busy} onChange={(event) => editPlanning(project, { note: event.target.value })} onBlur={() => queuePlanningSave(project.id)} onKeyDown={blurOnEnter} /></td>
                        <td className="mtable-folder-cell">
                          {project.archived ? <span className="mtable-muted">—</span> : (
                            <div className="mtable-folder">
                              <input
                                type="text"
                                aria-label={`${project.name} 렌더 폴더`}
                                value={folder?.root ?? ""}
                                placeholder={!folder || folder.state === "loading" ? "불러오는 중" : "예: Z:\\Project\\render"}
                                disabled={!canPlan || !folder || folder.state === "unread" || folder.state === "loading" || folder.state === "saving"}
                                onChange={(event) => { const root = event.target.value; setFolders((current) => current[project.id] ? { ...current, [project.id]: { ...current[project.id], root, state: "ready" } } : current); }}
                                onKeyDown={blurOnEnter}
                                onBlur={() => void saveFolder(project.id)}
                              />
                              {folder?.state === "saving" ? <span className="mtable-muted">저장 중</span> : folder?.state === "saved" ? <span className="mtable-muted">저장됨</span> : null}
                              {folder?.state === "unread" && <button type="button" onClick={() => void readFolder(project.id)}>다시 읽기</button>}
                              {folder?.state === "error" || folder?.state === "unread" ? <span className="mtable-inline-error" role="alert">{folder.error}</span> : null}
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                  {!filteredProjects.length ? <tr><td className="mtable-empty" colSpan={9}>{query ? "검색 결과가 없습니다." : "표시할 프로젝트가 없습니다."}</td></tr> : null}
                </tbody>
              </table>
            </div>
            {canPlan && (budgetGrid.count > 0 || budgetOrder.current.some(Boolean)) ? <CreditGridBar grid={budgetGrid} busy={planningBusy.size > 0} offline={!connected} hint="칸을 끌면 여러 칸을 고릅니다" onSave={saveBudgets} /> : null}
            <div className="mtable-table-summary" aria-label="프로젝트 요약">
              <div><span>프로젝트</span><strong>{activeProjects.length}개{archivedCount ? ` · 보관 ${archivedCount}` : ""}</strong></div>
              <div><span>기간 설정</span><strong>{scheduledProjects}개</strong></div>
              {consoleCredit
                ? <div><span>정기 크레딧</span><strong>{consoleCredit.credits ? `${credits(consoleCredit.credits)} /${PERIOD_UNIT[consoleCredit.period]}` : "없음"}</strong></div>
                : <div><span>표시 프로젝트 월 예산</span><strong>{projectBudgetSet ? `${credits(listedMonthlyBudgetTotal)} 크레딧` : "미설정"}</strong></div>}
              <div><span>완료</span><strong>{data.projects.filter((project) => project.planning?.status === "done").length}개</strong></div>
            </div>
          </>
        )
      ) : !data.workspace_id ? (
        <div className="mtable-note">워크스페이스를 먼저 골라 주세요.</div>
      ) : mainBlocked ? (
        <div className="mtable-note">크레딧 상세를 볼 권한이 없습니다.</div>
      ) : mainCredit ? (
        <>
          <div className="mtable-section-head"><b>개인별 사용량</b><span title="그룹 기간 기준 · 그룹 없음은 이번 달(충전일 기준) · 고치기는 서브를 골라서">한 사람 한 줄 · 펼치면 서브별 크레딧</span>{commonUsage?.basis ? <span><UsageBasis value={commonUsage} /></span> : null}</div>
          <div className="mtable-scroll">
            <table className="mtable-main-members" aria-label="서브별 개인 크레딧 사용량">
              <colgroup>{[150, 0, 350, 110, 220, 170, 170, 130].map((width, index) => <col key={index} style={width ? { width } : undefined} />)}</colgroup>
              <thead>
                <tr className="mtable-groups"><th colSpan={2}>사람</th><th colSpan={2}>배정</th><th colSpan={4}>크레딧 · 보기만</th></tr>
                <tr>
                  <th className="mtable-sticky">이름</th>
                  <th>이메일</th>
                  <th className="ro">서브</th>
                  <th className="ro">힉스필드</th>
                  <th className="ro num">할당 크레딧</th>
                  <th className="ro num">이번 기간 사용</th>
                  <th className="ro num">잔여 크레딧</th>
                  <th className="ro num">금액 미상</th>
                </tr>
              </thead>
              <tbody>
                {mainPersons.map((person, index) => {
                  const key = `credit:${person.email}`;
                  return (
                    <Fragment key={person.email}>
                      <tr className={openRows.has(key) ? "mtable-open" : index % 2 ? "mtable-even" : undefined}>
                        <td className="mtable-sticky mtable-name" title={person.name}>{foldButton(key, person.name, <span>{person.name}</span>)}</td>
                        <td title={person.email}>{person.email}</td>
                        <td className="ro" title={perSub(person, (entry) => entry.group?.name ?? "그룹 없음")}>
                          <span className="mtable-chips">
                            {person.entries.slice(0, 3).map((entry) => <WorkspaceBadge key={entry.sub.id} name={subName(entry.sub)} />)}
                            {person.entries.length > 3 ? <b className="mtable-muted">+{person.entries.length - 3}</b> : null}
                            {creditUnread.length ? <span className="mtable-muted">{unreadNote(creditUnread)}</span> : null}
                          </span>
                        </td>
                        <td className="ro" title={perSub(person, (entry) => (entry.row.is_available ? "확인" : "확인 전"))}><AvailableChip value={person.available && (creditUnread.length || (!subFilter && !members.some((member) => member.row.email === person.email && member.available))) ? null : person.available} /></td>
                        <td className="num" title={perSub(person, (entry) => (!entry.row.group_id ? "그룹 없음" : entry.unlimited ? "제한 없음" : entry.quota == null ? "—" : credits(entry.quota)))}>
                          {orUnread(person.grouped, quotaText(person.grouped, person.unlimited, person.quota, commonLimit(person.entries)))}
                        </td>
                        <td className="num" title={perSub(person, (entry) => (entry.used ? credits(entry.used.credits) : "—"))}>
                          {orUnread(Boolean(person.used?.credits), usedText(person.used))}{person.entries.some((entry) => usageBasisKey(entry.used, t) !== commonUsageKey) ? <UsageBasis value={person.used} /> : null}
                        </td>
                        <td className={`num${!person.unlimited && (person.remaining ?? 0) < 0 ? " mtable-over" : ""}`} title={perSub(person, (entry) => (entry.unlimited ? "제한 없음" : entry.remaining == null ? "—" : credits(entry.remaining)))}>
                          {orUnread(person.unlimited || Boolean(person.remaining), remainingText(person.unlimited, person.remaining, commonLimit(person.entries)))}
                        </td>
                        <td className="num" title={perSub(person, (entry) => (!entry.used ? "—" : entry.used.unknown ? `${entry.used.unknown.toLocaleString()}건` : "없음"))}>{orUnread(Boolean(person.used?.unknown), unknownText(person.used))}</td>
                      </tr>
                      {openRows.has(key) ? (
                        <tr className="mtable-detail">
                          <td colSpan={8}>
                            <div className="mtable-inner">
                              <table className="mtable-fixed" aria-label={`${person.name} 서브별 크레딧`}>
                                <colgroup>{[140, 0, 110, 220, 170, 170, 117].map((width, column) => <col key={column} style={width ? { width } : undefined} />)}</colgroup>
                                <thead><tr><th>서브</th><th>그룹</th><th>힉스필드</th><th className="num">할당 크레딧</th><th className="num">이번 기간 사용</th><th className="num">잔여 크레딧</th><th className="num">금액 미상</th></tr></thead>
                                <tbody>
                                  {person.entries.map((entry) => (
                                    <tr key={entry.sub.id}>
                                      <td><WorkspaceBadge name={subName(entry.sub)} /></td>
                                      <td><GroupChip group={entry.group} /></td>
                                      <td><AvailableChip value={entry.row.is_available} /></td>
                                      <td className="num"><BoostChip value={entry.boost} />{quotaText(Boolean(entry.row.group_id), entry.unlimited, entry.quota == null ? null : entry.quota - entry.boost, entry.group)}</td>
                                      <td className="num">{usedText(entry.used)}{usageBasisKey(entry.used, t) !== commonUsageKey ? <UsageBasis value={entry.used} /> : null}</td>
                                      <td className={`num${!entry.unlimited && (entry.remaining ?? 0) < 0 ? " mtable-over" : ""}`}>{remainingText(entry.unlimited, entry.remaining, entry.group)}</td>
                                      <td className="num">{unknownText(entry.used)}</td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          </td>
                        </tr>
                      ) : null}
                    </Fragment>
                  );
                })}
                {creditUnread.map((sub) => (
                  <tr key={`error:${sub.id}`}><td className="mtable-off" colSpan={8}>{subName(sub)} — {sub.loading ? "크레딧을 불러오는 중" : `크레딧을 불러오지 못했습니다${sub.error ? ` (${sub.error})` : ""}`}</td></tr>
                ))}
                {!mainPersons.length && !creditUnread.length ? <tr><td className="mtable-empty" colSpan={8}>{query || filtersActive ? "검색 결과가 없습니다." : "표시할 크레딧 사용량이 없습니다."}</td></tr> : null}
              </tbody>
            </table>
          </div>
          <div className="mtable-section-head"><b>크레딧 기록</b><span>메인 → 서브 · 정기 크레딧은 서브 설정값(이체 기록 아님) · 추가 크레딧은 전 기간 기록</span></div>
          <div className="mtable-scroll">
            <table className="mtable-topup-table mtable-stripe mtable-fixed" aria-label="크레딧 기록">
              <colgroup>{[170, 130, 170, 200, 160, 0].map((width, index) => <col key={index} style={width ? { width } : undefined} />)}</colgroup>
              <thead>
                <tr><th>날짜</th><th>구분</th><th>서브</th><th>{shownSubs.some((sub) => supportsTopupUse(sub.table?.credit)) ? "충전일 / 용도" : "충전일"}</th><th className="num">크레딧</th><th>메모</th></tr>
              </thead>
              <tbody>
                {shownSubs.map((sub) => {
                  const limit = sub.table?.console_limit;
                  return limit ? (
                    <tr key={`recurring:${sub.id}`} aria-label={`${subName(sub)} 정기 크레딧`}>
                      <td>{limit.auto && limit.next_topup_day ? <><span className="wc-next">Next</span>{limit.next_topup_day}</> : "—"}</td>
                      <td><span className="mtable-chip mtable-charge-kind regular">정기 크레딧</span></td>
                      <td><WorkspaceBadge name={subName(sub)} /></td>
                      <td>{consoleSchedule(limit)}</td>
                      <td className="num">{limit.credits ? credits(limit.credits) : "없음"}</td>
                      <td className="mtable-muted">설정값(이체 기록 아님)</td>
                    </tr>
                  ) : null;
                })}
                {mainTopups.map(({ sub, item }) => (
                  <tr key={`${sub.id}:${item.id}`}>
                    <td>{item.day}</td>
                    <td><span className="mtable-chip mtable-charge-kind emergency">추가 크레딧</span></td>
                    <td><WorkspaceBadge name={subName(sub)} /></td>
                    <td>{sub.table && supportsTopupUse(sub.table.credit) ? <TopupUseChip use={item.use} table={sub.table} /> : "—"}</td>
                    <td className="num mtable-credit-plus">+{credits(item.credits)}</td>
                    <td>{supportsTopupUse(sub.table?.credit) ? <TopupNote item={item} today={sub.table?.credit?.today ?? todayLocal()} /> : item.note || "—"}</td>
                  </tr>
                ))}
                {!shownSubs.some((sub) => sub.table?.console_limit) && !mainTopups.length ? (
                  <tr><td className="mtable-empty" colSpan={6}>{creditUnread.some((sub) => sub.loading) ? "서브 크레딧 기록을 불러오는 중" : creditUnread.length ? "불러오지 못한 서브가 있어 크레딧 기록을 확인하지 못했습니다." : "표시할 크레딧 기록이 없습니다."}</td></tr>
                ) : null}
              </tbody>
            </table>
          </div>
          <div className="mtable-table-summary" aria-label="메인 크레딧 요약">
            <div title={formatBalanceTime(data.main_balance?.balance_meta ?? { basis: "legacy_snapshot", received_at_ms: data.main_balance?.seen_at ? timestampMs(data.main_balance.seen_at) : null })}>
              <span>크레딧 풀(메인 잔액) · {formatBalanceTime(data.main_balance?.balance_meta ?? { basis: "legacy_snapshot", received_at_ms: data.main_balance?.seen_at ? timestampMs(data.main_balance.seen_at) : null })}</span>
              <strong>{data.main_balance?.credits == null ? "—" : credits(data.main_balance.credits)}</strong>
            </div>
            <div><span>서브 정기 크레딧 합계</span><strong>{subTotal(mainRecurring.size ? [...mainRecurring].map(([period, value]) => `${credits(value)} /${PERIOD_UNIT[period]}`).join(" · ") : "없음", !mainRecurring.size)}</strong></div>
            <div><span>추가 크레딧 합계(전 기간)</span><strong>{subTotal(allTopups.length ? `+${credits(allTopups.reduce((sum, { item }) => sum + item.credits, 0))}` : "없음", !allTopups.length, liveSubs.filter((sub) => !sub.table?.credit))}</strong></div>
            <div><span>서브</span><strong>{liveSubs.length}곳</strong></div>
          </div>
        </>
      ) : (
        <>
          {!data.credit ? (
            <div className="mtable-note">크레딧 상세를 볼 권한이 없습니다.</div>
          ) : null}
          <div className="mtable-section-head">
            <b>개인별 사용량</b><span title="그룹 기간 기준 · 그룹 없음은 이번 달(충전일 기준)">{commonUsage?.basis ? <UsageBasis value={commonUsage} /> : "그룹 기간 기준 · 그룹 없음은 이번 달(충전일 기준)"}</span>
            {canGroup ? <button type="button" className="mtable-add" disabled={creditBusy || Boolean(groupEditor)} onClick={() => setAddOpen(true)}>＋ 참가</button> : null}
          </div>
          <div className="mtable-scroll">
            <table className="mtable-credit-people mtable-stripe mtable-fixed" aria-label="개인별 크레딧 사용량">
              <colgroup>{[96, 0, 170, 110, 220, 200, 200, 140].map((width, index) => <col key={index} style={width ? { width } : undefined} />)}</colgroup>
              <thead>
                <tr className="mtable-groups"><th colSpan={2}>사람</th><th colSpan={2}>배정</th><th colSpan={4}>크레딧</th></tr>
                <tr>
                  <th className="mtable-sticky">이름</th>
                  <th>이메일</th>
                  <th className={canGroup ? "ed" : "ro"} title={lock(canGroup, "Manager(프로젝트 생성 권한)만 바꿀 수 있습니다")}>그룹</th>
                  <th className="ro" title="'확인 전' = 그룹에는 넣었지만 그 사람의 앱이 아직 이 워크스페이스를 보고하지 않음">힉스필드</th>
                  <th className={canGroup && quotaSupported ? "ed num" : "ro num"} title={quotaLock || lock(canGroup, "Manager(프로젝트 생성 권한)만 바꿀 수 있습니다")}>할당 크레딧</th>
                  <th className="ro num">이번 기간 사용</th>
                  <th className="ro num">잔여 크레딧</th>
                  <th className="ro num">금액 미상</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.email}>
                    <td className="mtable-sticky mtable-name" title={row.name}>{row.name}</td>
                    <td title={row.email}>{row.email}</td>
                    <td className={canGroup ? "" : "ro"}>{groupCell(row)}</td>
                    <td className="ro"><AvailableChip value={row.is_available} /></td>
                    <td className="num mtable-quota-cell">
                      {!row.group_id ? <span className="mtable-muted" title="그룹에 넣으면 정할 수 있습니다">—</span> : (
                        <div className="mtable-quota-line">
                        <BoostChip value={quotaOf(row.email)?.quota_boost} />
                        <LimitMark group={groupById.get(row.group_id)} />
                        {isSharedLimit(groupById.get(row.group_id)) ? <span title="그룹 전체가 함께 쓰는 한도라 한 사람만 따로 정할 수 없습니다">{credits(baseOf(row.email))}</span> : <CreditGridCell grid={quotaGrid} cellKey={row.email}
                          placeholder={baseOf(row.email) != null ? `${groupById.get(row.group_id)?.limit_mode ? "" : "그룹 "}${autoShareLabel(baseOf(row.email))}` : unlimitedOf(row) ? "제한 없음" : "그룹"}
                          disabled={!canGroup || !quotaSupported || creditBusy || Boolean(groupEditor)} />}
                        </div>
                      )}
                    </td>
                    <td className="num">{usedText(usageOf(row))}{usageBasisKey(usageOf(row), t) !== commonUsageKey ? <UsageBasis value={usageOf(row)} /> : null}</td>
                    <td className={`num${(quotaOf(row.email)?.remaining ?? 0) < 0 ? " mtable-over" : ""}`}>
                      {quotaOf(row.email)?.remaining == null ? (unlimitedOf(row) ? <span className="mtable-muted">제한 없음</span> : <span className="mtable-muted">—</span>) : <><LimitMark group={row.group_id ? groupById.get(row.group_id) : undefined} />{credits(quotaOf(row.email)!.remaining!)}</>}
                    </td>
                    <td className="num">{unknownText(usageOf(row))}</td>
                  </tr>
                ))}
                {!rows.length ? (
                  <tr><td className="mtable-empty" colSpan={8}>{query ? "검색 결과가 없습니다." : "표시할 크레딧 사용량이 없습니다."}</td></tr>
                ) : null}
              </tbody>
            </table>
          </div>
          {canGroup && quotaSupported ? <CreditGridBar grid={quotaGrid} busy={creditBusy} offline={!connected} hint="칸을 끌면 여러 칸을 고릅니다" onSave={saveQuotas} /> : null}
          <div className="mtable-section-head"><b>크레딧 기록</b><span>{consoleCredit ? "정기 크레딧(서브스페이스) · 전 기간 추가 크레딧" : "정기 크레딧 · 전 기간 추가 크레딧"}</span></div>
          {canGroup && data.receipts_unavailable ? <div className="usage-error" role="status">받은 크레딧을 확인하지 못했습니다</div> : null}
          {creditError && !groupEditor ? <div className="usage-error" role="alert">{creditError}</div> : null}
          <div className="mtable-scroll">
            <table className="mtable-topup-table mtable-ledger mtable-stripe mtable-fixed" aria-label="크레딧 기록">
              <colgroup>{[170, 130, 310, 160, 0, 140].map((width, index) => <col key={index} style={width ? { width } : undefined} />)}</colgroup>
              <thead>
                <tr>
                  <th>날짜</th>
                  <th>구분</th>
                  <th className={canGroup ? "ed" : "ro"}>{useSupported ? "충전일 / 용도" : "충전일"}</th>
                  <th className={(canGroup ? "ed" : "ro") + " num"}>크레딧</th>
                  <th>메모</th>
                  <th>관리</th>
                </tr>
              </thead>
              <tbody>
                {data.credit ? (
                  // 정기 크레딧 — 서브스페이스 크레딧 창과 같은 칸(방식·주기·충전일·금액)을 칸마다 바로 저장한다(§16). 모든 워크스페이스.
                  <tr aria-label="정기 크레딧">
                    <td>{recurring.auto && recurring.next ? <><span className="wc-next">Next</span>{recurring.next}</> : "—"}</td>
                    <td><span className="mtable-chip mtable-charge-kind regular">정기 크레딧</span></td>
                    <td>
                      <div className="mtable-recurring">
                        <PillSelect className="mtable-pick-sm" aria-label="정기 크레딧 방식" value={recurring.auto ? "auto" : "manual"} disabled={recurring.lock}
                          onChange={(event) => saveRecurring({ auto: event.target.value === "auto" }, event.target.value === "auto" ? "자동" : "수동")}>
                          <option value="auto">자동</option>
                          <option value="manual">수동</option>
                        </PillSelect>
                        {recurring.auto ? (
                          <PillSelect className="mtable-pick-sm" aria-label="정기 크레딧 주기" value={recurring.period} disabled={recurring.lock}
                            onChange={(event) => saveRecurring({ period: event.target.value as LimitPeriod }, `주기 ${PERIOD_UNIT[event.target.value as LimitPeriod]}`)}>
                            {(["month", "week", "day"] as LimitPeriod[]).map((period) => <option key={period} value={period}>{PERIOD_UNIT[period]}</option>)}
                          </PillSelect>
                        ) : null}
                        {recurring.monthly ? (
                          <PillSelect
                            className="mtable-pick-day"
                            aria-label="충전일"
                            value={recurring.day === todayDay ? "today" : recurring.day}
                            disabled={recurring.lock}
                            onChange={(event) => { const day = event.target.value === "today" ? todayDay : Number(event.target.value); if (day !== recurring.day) saveRecurring({ day }, `충전일 매월 ${day}일`); }}
                          >
                            <option value="today">오늘</option>
                            {TOPUP_DAY_OPTIONS.map((day) => <option key={day} value={day}>매월 {day}일</option>)}
                          </PillSelect>
                        ) : (
                          <DateField aria-label="충전일" title={recurring.period === "week" ? "매주 이 요일" : "이날부터 매일"} value={data.credit.plan.recurring_anchor ?? ""} disabled={recurring.lock}
                            onValue={(date) => { if (date) saveRecurring({ date }, `충전일 ${date}`); }} />
                        )}
                      </div>
                    </td>
                    <td className="num mtable-quota-cell">
                      <CreditGridCell grid={recurringGrid} cellKey="recurring" disabled={recurring.lock || !quotaSupported}
                        placeholder={consoleCredit ? "없음" : derivedTopup === null ? "예산 합계" : `예산 합계 ${credits(derivedTopup)}`} />
                    </td>
                    <td className="mtable-muted">
                      {consoleCredit
                        ? `서브스페이스와 같은 설정 · ${recurring.label} · 비우면 없음`
                        : manualTopup
                          ? "손으로 적은 값 — 비우면 프로젝트 월 예산 합계로 돌아갑니다"
                          : "프로젝트 월 예산 합계와 자동 동기화"}
                    </td>
                    <td>—</td>
                  </tr>
                ) : null}
                {ledger?.pending.slice().sort((a, b) => b.end_ms - a.end_ms).map(receiptRow)}
                {history.map(({ item, regular }) => regular ? (
                  <tr key={item.id}>
                    <td>{item.day}</td>
                    <td><span className="mtable-chip mtable-charge-kind regular">정기 크레딧</span></td>
                    <td><TopupUseChip table={data} use={{ kind: "workspace" }} /></td>
                    <td className="num">{credits(item.credits)}</td>
                    <td>{item.note || "—"}</td>
                    <td><div className="mtable-topup-actions">
                      <button type="button" className="mtable-cancel mtable-delete" aria-label={`${item.day} 정기 기록 삭제`} disabled={receiptLocked}
                        onClick={async () => {
                          if (await ask(`${item.day} 정기 크레딧 ${credits(item.credits)} 기록을 삭제할까요?`, { confirmLabel: "삭제", danger: true }))
                            decideReceiptRef.current({ action: "delete", revision: data.credit!.plan.revision, id: item.id });
                        }}>삭제</button>
                    </div></td>
                  </tr>
                ) : topup?.id === item.id ? topupEditorRow(topup, "추가 크레딧 수정") : (
                  <tr key={item.id}>
                    <td>{item.day}</td>
                    <td><span className="mtable-chip mtable-charge-kind emergency">추가 크레딧</span></td>
                    <td>{useSupported ? <TopupUseChip use={item.use} table={data} /> : "—"}</td>
                    <td className="num mtable-credit-plus">+{credits(item.credits)}</td>
                    <td>{useSupported ? <TopupNote item={item} today={creditToday} /> : item.note || "—"}</td>
                    <td>
                      <div className="mtable-topup-actions">
                        <button type="button" className="mtable-cancel mtable-edit" aria-label={`${item.day} 추가 크레딧 수정`} disabled={creditBusy || Boolean(topup)} onClick={() => editTopup(item)}>수정</button>
                        <button type="button" className="mtable-cancel mtable-delete" aria-label={`${item.day} 추가 크레딧 삭제`} disabled={creditBusy || Boolean(topup)} onClick={() => deleteTopup(item)}>삭제</button>
                      </div>
                    </td>
                  </tr>
                ))}
                {!data.credit ? (
                  <tr><td className="mtable-empty" colSpan={6}>표시할 크레딧 기록이 없습니다.</td></tr>
                ) : null}
                {topup && !topups.some((item) => item.id === topup.id) ? topupEditorRow(topup, "새 추가 크레딧") : !topup && canGroup ? (
                  <tr className="mtable-new-row">
                    <td colSpan={6}><button type="button" onClick={startTopup}>+ 추가 크레딧</button></td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
          <CreditGridBar grid={recurringGrid} busy={creditBusy} offline={!connected} onSave={(changes) => saveRecurring({ value: changes[0].value }, changes[0].value === null ? "비움" : credits(changes[0].value), changes)} />
          {data.credit ? (
            <div className="mtable-table-summary" aria-label="충전 요약">
              <div><span>이번 주기</span><strong>{cycleRange}</strong></div>
              <div title={manualTopup ? "손으로 적은 정기 크레딧입니다" : data.credit?.plan.monthly_topup_source === "none" ? "서브스페이스에서 정기 크레딧을 정하지 않았습니다" : "월 주기로 설정된 프로젝트 예산의 합계입니다"}>
                <span>{consoleCredit ? `정기 크레딧 · ${consoleSchedule(consoleCredit)}` : `정기 크레딧${manualTopup ? " (손 입력)" : ""}`}</span>
                <strong>{consoleCredit ? (consoleCredit.credits ? credits(consoleCredit.credits) : "없음")
                  : recurringTopup === null ? "없음" : credits(recurringTopup)}</strong>
              </div>
              {/* 바로 위 표에 보이는 추가 크레딧 줄의 합·건수 — 이번 주기만 센 값은 서브스페이스 화면에 있다 */}
              <div><span>추가 크레딧 합계(전 기간)</span><strong>{topups.length ? `+${credits(topupTotal)}` : "없음"}</strong></div>
              <div><span>추가 크레딧 건수</span><strong>{topups.length}건</strong></div>
              {/* 서브스페이스 서브 요약(§16) — 서브스페이스 서브 화면 머리 카드와 같은 값(서버 console_limit 상세) */}
              {consoleCredit && consoleCredit.balance !== undefined ? (
                <div title={formatBalanceTime(consoleCredit.balance_meta ?? { basis: "legacy_snapshot", received_at_ms: consoleCredit.balance_seen_at ? timestampMs(consoleCredit.balance_seen_at) : null })}>
                  <span>{t("잔액은 {time}").replace("{time}", formatBalanceTime(consoleCredit.balance_meta ?? { basis: "legacy_snapshot", received_at_ms: consoleCredit.balance_seen_at ? timestampMs(consoleCredit.balance_seen_at) : null }))}</span><strong>{credits(consoleCredit.balance)}</strong>
                </div>
              ) : null}
              {consoleCredit?.used_cycle !== undefined ? (
                <div><span>이번 주기 사용{consoleCredit.unknown_cycle ? ` · ${unknownUsageLabel(consoleCredit.cycle_usage)} ${consoleCredit.unknown_cycle}건` : ""}</span><strong>{credits(consoleCredit.used_cycle)}</strong>{usageBasisKey(consoleCredit.cycle_usage, t) !== commonUsageKey ? <UsageBasis value={consoleCredit.cycle_usage} /> : null}</div>
              ) : null}
              {consoleCredit && consoleCredit.next_topup_day !== undefined ? (
                <div><span>Next</span><strong>{consoleCredit.auto && consoleCredit.next_topup_day ? consoleCredit.next_topup_day : "—"}</strong></div>
              ) : null}
            </div>
          ) : null}
        </>
      )}
      {groupEditor ? (
        <GroupEditor
          draft={groupEditor.draft}
          group={groupEditor.group}
          busy={creditBusy}
          externalError={creditError}
          onClose={() => { if (!creditBusy) { setGroupEditor(null); setCreditError(""); } }}
          onApply={saveGroupEdit}
        />
      ) : null}
      {groupDeleting ? (
        <HostConfirm label="그룹 삭제" title="그룹 삭제" confirmLabel="삭제" busy={creditBusy}
          onConfirm={() => deleteGroup(groupDeleting)} onCancel={() => setGroupDeleting(null)}>
          <b>{groupDeleting.group.name}</b> 그룹을 삭제하시겠습니까?
          <br />
          <small>이 그룹에 배정된 참가자 {groupDeleting.group.member_count.toLocaleString()}명의 배정도 함께 풀립니다.</small>
        </HostConfirm>
      ) : null}
      {addOpen && data.credit ? (
        <AddMemberDialog groups={data.credit.groups} onClose={() => setAddOpen(false)} onSave={addParticipant} />
      ) : null}
    </div>
  );
}
