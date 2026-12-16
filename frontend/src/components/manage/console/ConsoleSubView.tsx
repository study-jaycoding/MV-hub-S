import { UsageBasis } from "../../common/UsageBasis";
// 서브(또는 메인 자체) 워크스페이스 — 그룹 · 크레딧 · 참가자. 쓰기는 모두 기존 PUT credit-plan(409 병합 포함).
import { useModalFocus } from "../../../lib/keyGate";
import { useEscapeClose } from "../../../lib/useEscapeClose";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { formatCredits } from "../../../lib/formatCredits";
import { formatBalanceTime, timestampMs } from "../../../lib/format";
import { useT } from "../../../lib/i18n";
import { getAccountNamespace, getConnectionKey } from "../../../lib/accountScope";
import { getAuthToken } from "../../../lib/http";
import { unknownUsageLabel, usageBasisText, usagePeriodText } from "../../../lib/creditUsage";
import { manageApi } from "../../../lib/manageApi";
import {
  draftFromSettings,
  GROUP_COLOR_PALETTE,
  formatDecimal,
  formatThousands,
  groupColor,
  newDraftGroup,
  acceptDecimal,
  acceptThousands,
  periodSuffix,
  remainingTone,
  type CreditPlanDraft,
  type CreditPlanSaveBody,
  type CreditPlanSettings,
  type CreditPlanView,
  type DraftGroup,
  type LimitPeriod,
} from "../../../lib/creditPlan";
import { api } from "../../../api";
import { groupAssignBody, groupColorBody, groupEditBody, type MemberTableData } from "../../../lib/memberTable";
import { PROJECT_ROLES } from "../../../types";
import { WorkSearchBox } from "../WorkFilterBar";
import { ConsoleFilterBar, emptyChipFilters, passesChipFilters, type ChipFilters, type FilterField } from "./ConsoleFilterBar";
import { creditDialogSub, EMAIL_RE, PERIOD_UNIT, recurringPlanBody, scheduleLabel, topupAddBody, type ConsoleSub } from "../../../lib/workspaceConsole";
import { GroupEditor } from "../CreditPlanFields";
import { ManageEditCancelled, useManageEditConflict } from "../useManageEditConflict";

type Pane = "groups" | "credits" | "people";
type Conflict = ReturnType<typeof useManageEditConflict>;

const errorText = (reason: unknown) => String(reason).replace(/^Error:\s*/, "");

/** 그룹 알약 — 그룹 색을 옅은 바탕·진한 글자로. 그룹이 없으면 회색 '그룹 없음'. */
function GroupPill({ name, color }: { name: string | null; color?: string | null }) {
  if (!name) return <span className="wc-gpill none">그룹 없음</span>;
  const c = groupColor(color);
  return <span className="wc-gpill" style={{ color: c, background: `${c}26`, borderColor: `${c}59` }}>{name}</span>;
}

const ROLE_SHORT: Record<string, string> = { project_manager: "PM", supervisor: "Sup", creator: "Creator" };

/** 프로젝트 역할 알약 — 관리 표와 같은 색(mtable-chip role-*). 역할이 없으면 회색 '없음'. */
function RolePills({ roles }: { roles: string[] }) {
  if (!roles.length) return <span className="wc-gpill none">없음</span>;
  return <span className="wc-role-pills">{PROJECT_ROLES.filter((r) => roles.includes(r)).map((r) => <span key={r} className={`mtable-chip role-${r}`}>{ROLE_SHORT[r]}</span>)}</span>;
}

/** 역할 켜고 끄기 — 누를 때마다 바로 저장. 마지막 역할을 끄면 프로젝트에서 빠지므로 한 번 더 확인한다. */
function RoleMenuBody({ roles, onSave, close }: { roles: string[]; onSave: (next: string[]) => void; close: () => void }) {
  const [confirmOut, setConfirmOut] = useState(false);
  return (
    <>
      {PROJECT_ROLES.map((r) => {
        const on = roles.includes(r);
        return (
          <button key={r} type="button" role="menuitemcheckbox" aria-checked={on} className={on ? "on" : ""} onClick={() => {
            const next = on ? roles.filter((x) => x !== r) : [...roles, r];
            if (!next.length) { setConfirmOut(true); return; }
            close(); onSave(next);
          }}>
            <span className={`mtable-chip role-${r}${on ? "" : " off"}`}>{ROLE_SHORT[r]}</span>
          </button>
        );
      })}
      {confirmOut ? (
        <button type="button" className="danger" onClick={() => { close(); onSave([]); }}>프로젝트에서 빼기</button>
      ) : null}
    </>
  );
}

/** 알약을 누르면 뜨는 작은 메뉴(바깥을 누르면 닫힘). */
function PillMenu({ trigger, disabled, children }: { trigger: React.ReactNode; disabled?: boolean; children: (close: () => void) => React.ReactNode }) {
  const [open, setOpen] = useState(false);
  // 잠기면(저장 중 · 역할 다시 읽는 중) 열린 메뉴도 닫는다 — 여는 단추만 잠그면 이미 열린 메뉴의 항목이 옛 역할 배열로 저장을 보냈고,
  //  다시 읽기가 다른 프로젝트로 넘어가면 남은 '프로젝트에서 빼기'가 그 프로젝트의 사람을 뺐다(58회차). 풀려도 저절로 다시 열지 않는다.
  const shown = open && !disabled;
  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
  useEscapeClose(() => setOpen(false), shown, true, true); // 펼침만 닫는다
  return (
    <span className="wc-status-wrap" onClick={(e) => e.stopPropagation()}>
      <button type="button" className="wc-pill-btn" disabled={disabled} aria-haspopup="menu" aria-expanded={shown} onClick={() => setOpen(!open)}>
        {trigger}
      </button>
      {shown ? (
        <>
          <div className="wc-menu-backdrop" onMouseDown={() => setOpen(false)} />
          <div className="wc-menu wc-status-menu" role="menu">{children(() => setOpen(false))}</div>
        </>
      ) : null}
    </span>
  );
}

/** 참가시키기 창 — 이메일 + 그룹 알약 하나 고르기. 힉스필드 보고 전이어도 넣을 수 있다('확인 전'). 관리 표 크레딧 시트도 쓴다(§16). */
export function AddMemberDialog({ groups, onClose, onSave }: {
  groups: CreditPlanSettings["groups"];
  onClose: () => void;
  onSave: (email: string, groupId: string) => Promise<void>;
}) {
  const [email, setEmail] = useState("");
  const [gid, setGid] = useState("");
  // 저장 중에는 단추뿐 아니라 칸도 잠근다(조작 규칙 43) — 칸이 열려 있으면 그사이 고친 글은 보낸 것에 없는데, 앞 요청의 성공이
  //  창을 닫으며 말없이 버린다. 아래 크레딧 창·할당 기준값 창·크레딧 정보 창도 같다.
  const [busy, setBusy] = useState(false);
  useEscapeClose(() => { if (!busy) onClose(); }); // 바깥 클릭과 같은 규칙 — 처리 중엔 닫지 않는다
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocus(dialogRef); // 초점도 창 안에 둔다 — Tab 이 뒤 화면으로 나가지 않는다(lib/keyGate '모달의 초점')
  const [error, setError] = useState("");
  const addr = email.trim().toLowerCase();
  const valid = EMAIL_RE.test(addr) && !!gid;
  const submit = async () => {
    if (!valid || busy) return;
    setBusy(true); setError("");
    try { await onSave(addr, gid); onClose(); }
    catch (reason) { if (!(reason instanceof ManageEditCancelled)) setError(errorText(reason)); }
    finally { setBusy(false); }
  };
  return (
    <div className="credit-modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div ref={dialogRef} className="wc-dialog" role="dialog" aria-label="참가시키기">
        <h3>참가시키기</h3>
        <p>이메일을 그룹에 넣어 할당 크레딧을 줍니다. 그 사람의 앱이 이 워크스페이스를 보고하기 전이면 '확인 전'으로 보입니다.</p>
        <label>이메일<input id="wc-add-email" className="wc-left" value={email} readOnly={busy} onChange={(e) => setEmail(e.target.value)} placeholder="name@example.com"
          onKeyDown={(e) => { if (e.key === "Enter") void submit(); }} /></label>
        <div className="wc-hint">그룹</div>
        <div className="wc-pill-pick" role="radiogroup" aria-label="그룹">
          {groups.map((g) => (
            <button key={g.id} type="button" role="radio" aria-checked={gid === g.id} className={gid === g.id ? "on" : ""} disabled={busy} onClick={() => setGid(g.id)}>
              <GroupPill name={g.name} color={g.color} />
            </button>
          ))}
          {!groups.length ? <span className="wc-hint">그룹이 없습니다. 그룹 탭에서 먼저 만드세요.</span> : null}
        </div>
        {error ? <div className="wc-error">{error}</div> : null}
        <footer>
          <button type="button" onClick={onClose} disabled={busy}>취소</button>
          <button type="button" className="pri" disabled={!valid || busy} onClick={() => void submit()}>참가시키기</button>
        </footer>
      </div>
    </div>
  );
}

/** 크레딧 창 — 메인 표의 ＋. 자동(힉스필드가 주기마다 넣음)·수동(반복 없음) = 정기 설정, 추가 = 이번에 더 넣은 크레딧 한 건 기록.
 *  금액을 비우면 프로젝트 월 예산 합(파생)으로 돌아간다. 월 주기의 날짜는 '매월 그 날'이며 이 서브의 달 경계도 옮긴다. */
export function CreditDialog({ name, sub, today, onClose, onSave, onAdd }: {
  name: string;
  sub: { monthly_topup: number | null; monthly_topup_source: ConsoleSub["monthly_topup_source"]; recurring_auto: boolean;
    recurring_period: LimitPeriod; recurring_anchor: string | null; topup_day: number; next_topup_day: string | null };
  today: string;
  onClose: () => void;
  onSave: (plan: { value: number | null; auto: boolean; period: LimitPeriod; date?: string }) => Promise<void>;
  onAdd: (topup: { day: string; credits: number; note: string | null }) => Promise<void>;
}) {
  const current = sub.monthly_topup_source === "manual" ? sub.monthly_topup : null;
  // 칸에는 오늘을 보여 주되(Jay 2026-09-29), 손대지 않으면 기존 충전일(다음 충전일)을 그대로 보낸다 —
  // 금액만 고쳐 저장했는데 충전일이 오늘로 바뀌는 일을 막는다.
  const startDate = sub.next_topup_day && sub.next_topup_day >= today ? sub.next_topup_day : today;
  const [mode, setMode] = useState<"auto" | "manual" | "add">(sub.recurring_auto ? "auto" : "manual");
  const [period, setPeriod] = useState<LimitPeriod>(sub.recurring_period);
  const [text, setText] = useState(current == null ? "" : formatDecimal(String(current)));
  const [date, setDate] = useState(today);
  const [dateTouched, setDateTouched] = useState(false);
  const [addDay, setAddDay] = useState(today);
  const [addText, setAddText] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  useEscapeClose(() => { if (!busy) onClose(); }); // 바깥 클릭과 같은 규칙 — 처리 중엔 닫지 않는다
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocus(dialogRef); // 초점도 창 안에 둔다 — Tab 이 뒤 화면으로 나가지 않는다(lib/keyGate '모달의 초점')
  const [error, setError] = useState("");
  const auto = mode === "auto";
  const adding = mode === "add";
  const raw = text.replace(/,/g, "").trim();
  const value = raw ? Number(raw) : null;
  const addAmount = Number(addText.replace(/,/g, ""));
  const effDate = dateTouched ? date : startDate;
  const validDate = /^\d{4}-\d{2}-\d{2}$/.test(effDate);
  const valid = adding
    ? /^\d{4}-\d{2}-\d{2}$/.test(addDay) && Number.isInteger(addAmount) && addAmount > 0
    : validDate && (value === null || (Number.isFinite(value) && value >= 0));
  const monthly = !auto || period === "month";
  // 날짜를 안 건드리고 방식·주기도 그대로면 날짜를 보내지 않는다 — 금액만 고쳤는데 매월 31일이 다음 충전일(11-30)의 30일로
  // 바뀌던 것(2026-10-03 점검 CXF-3). 방식·주기를 바꾸면 종전처럼 다음 충전일부터 시작한다.
  const sendDate = dateTouched || auto !== sub.recurring_auto || (auto && period !== sub.recurring_period);
  const dayOfMonth = sendDate && validDate ? Number(effDate.slice(8, 10)) : sub.topup_day;
  const weekday = validDate ? "일월화수목금토"[new Date(`${effDate}T00:00:00`).getDay()] : "";
  const changed = adding || value !== current || auto !== sub.recurring_auto || effDate !== startDate
    || (auto && period !== sub.recurring_period);
  const unit = monthly ? "월" : PERIOD_UNIT[period];
  const save = async () => {
    if (!valid || !changed || busy) return;
    setBusy(true); setError("");
    try {
      if (adding) await onAdd({ day: addDay, credits: addAmount, note: note.trim() || null });
      else await onSave({ value, auto, period, date: sendDate ? effDate : undefined });
      onClose();
    } catch (reason) { if (!(reason instanceof ManageEditCancelled)) setError(errorText(reason)); }
    finally { setBusy(false); }
  };
  const dateLabel = !auto ? "주기 기준일 (매월 이 날짜)" : period === "month" ? "충전일 (매월 이 날짜)"
    : period === "week" ? "충전일 (매주 이 요일)" : "시작일 (이날부터 매일)";
  const repeat = period === "month" ? `이후 매월 ${dayOfMonth}일` : period === "week" ? `이후 매주 ${weekday}요일` : "이후 매일";
  const hint = mode === "auto" ? "충전일마다 힉스필드가 자동으로 넣습니다. 메인 잔액 예정표에 잡힙니다."
    : mode === "manual" ? "반복 충전하지 않습니다. 넣을 때마다 '추가'로 기록하세요. 예정표에서 빠집니다."
    : "힉스필드에서 이번에 더 넣은 크레딧을 기록합니다. 정기 설정은 바뀌지 않습니다. 이 기록은 실제 이체가 아닙니다.";
  return (
    <div className="credit-modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div ref={dialogRef} className="wc-dialog" role="dialog" aria-label="크레딧">
        <h3>크레딧 · {name}</h3>
        <p>이 서브로 나갈 크레딧을 정합니다. 실제 이체는 힉스필드가 합니다.</p>
        <div className="wc-seg" role="radiogroup" aria-label="크레딧 방식">
          {([["auto", "자동"], ["manual", "수동"], ["add", "추가"]] as const).map(([v, label]) => (
            <button key={v} type="button" role="radio" aria-checked={mode === v} className={mode === v ? "on" : ""} disabled={busy} onClick={() => setMode(v)}>{label}</button>
          ))}
        </div>
        <p className="wc-hint">{hint}</p>
        {adding ? (
          <>
            <label>날짜<input id="wc-add-day" type="date" value={addDay} readOnly={busy} onChange={(e) => setAddDay(e.target.value)} /></label>
            <label>크레딧<input id="wc-add-credits" inputMode="numeric" value={addText} readOnly={busy} onChange={(e) => { const next = acceptThousands(e.target.value); if (next !== null) setAddText(formatThousands(next)); }} placeholder="예: 8,000"
              onKeyDown={(e) => { if (e.key === "Enter") void save(); }} /></label>
            <label>메모<input id="wc-add-note" value={note} readOnly={busy} onChange={(e) => setNote(e.target.value)} placeholder="선택" /></label>
          </>
        ) : (
          <>
            <label>{dateLabel}
              <span className="wc-date-row">
                {auto ? (
                  <span className="wc-seg" role="radiogroup" aria-label="충전 주기">
                    {(["month", "week", "day"] as LimitPeriod[]).map((p) => (
                      <button key={p} type="button" role="radio" aria-checked={period === p} className={period === p ? "on" : ""} disabled={busy}
                        onClick={() => setPeriod(p)}>{PERIOD_UNIT[p]}</button>
                    ))}
                  </span>
                ) : null}
                <input id="wc-recurring-day" type="date" min={today} value={date} readOnly={busy} onChange={(e) => { setDate(e.target.value); setDateTouched(true); }} />
              </span>
            </label>
            <label>크레딧 / {unit}<input id="wc-recurring" inputMode="decimal" value={text} readOnly={busy} onChange={(e) => { const next = acceptDecimal(e.target.value); if (next !== null) setText(formatDecimal(next)); }}
              placeholder={sub.monthly_topup_source === "derived" && sub.monthly_topup ? `비우면 프로젝트 월 예산 합 ${formatCredits(sub.monthly_topup)}` : "예: 60,000"}
              onKeyDown={(e) => { if (e.key === "Enter") void save(); }} /></label>
            {auto && validDate ? <div className="wc-hint"><span className="wc-next">Next</span>{effDate} · {repeat}{dateTouched ? "" : " (지금 충전일 유지 — 날짜를 고르면 바뀝니다)"}</div> : null}
            {monthly && dayOfMonth !== sub.topup_day ? <div className="wc-hint">충전일을 바꾸면 이 서브의 이번 주기(사용량·그룹 기간) 경계도 {dayOfMonth}일 기준으로 바뀝니다.</div> : null}
          </>
        )}
        {error ? <div className="wc-error">{error}</div> : null}
        <footer>
          <button type="button" onClick={onClose} disabled={busy}>취소</button>
          <button type="button" className="pri" disabled={!valid || !changed || busy} onClick={() => void save()}>{adding ? "기록" : "저장"}</button>
        </footer>
      </div>
    </div>
  );
}

export function ConsoleSubView({ workspaceId, name, tier, sub, today, canEdit, conflict, onChanged, reloadSignal = 0, contextKey, headAction }: {
  workspaceId: string;
  name: string;
  tier: "main" | "sub";
  sub?: ConsoleSub; // 메인 개요의 이 서브 한 줄 — 충전 방식·할당 주기 숫자를 메인 표와 똑같이 쓰려고
  today: string;
  canEdit: boolean;
  conflict: Conflict;
  onChanged: () => void;
  reloadSignal?: number; // 다른 관리자의 변경·30초 안전망 — 명단·그룹·역할을 다시 읽는다(2026-10-03 점검 L3-5)
  contextKey?: string;
  headAction?: ReactNode; // 관리 표 단추 — 그룹 탭 앞에 세로줄로 나눠 둔다(Jay 2026-12-16)
}) {
  const t = useT();
  const [pane, setPane] = useState<Pane>("people");
  const [view, setView] = useState<CreditPlanView | null>(null);
  const [settings, setSettings] = useState<CreditPlanSettings | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  // 편집 창마다 연 순간의 settings 를 기준(base)으로 쥔다 — 재조회가 settings 를 바꿔도 창의 저장 기준은 그대로(L3-5)
  const [editor, setEditor] = useState<{ draft: CreditPlanDraft; group: DraftGroup; base: CreditPlanSettings } | null>(null);
  const [creditOpen, setCreditOpen] = useState<CreditPlanSettings | null>(null);
  const [addOpen, setAddOpen] = useState<CreditPlanSettings | null>(null);
  const [roleTable, setRoleTable] = useState<MemberTableData | null>(null);
  // 그룹 편집 창의 Esc — 저장 중엔 닫지 않는다. 그 안에서 뜬 펼침·확인은 나중에 켜진 겹이라 먼저 닫힌다(lib/useEscapeClose).
  useEscapeClose(() => { if (!busy) setEditor(null); }, !!editor);
  const [projectId, setProjectId] = useState("");
  const [memberQuery, setMemberQuery] = useState("");
  const [memberFilters, setMemberFilters] = useState<ChipFilters>(emptyChipFilters);
  const requestSeq = useRef(0);
  const scopeKey = JSON.stringify([workspaceId, canEdit, contextKey]);
  const scopeRef = useRef(scopeKey);
  scopeRef.current = scopeKey;

  const load = useCallback(async () => {
    const request = ++requestSeq.current;
    const account = getAccountNamespace(), connection = getConnectionKey(), token = getAuthToken();
    const current = () => scopeRef.current === scopeKey && request === requestSeq.current && account === getAccountNamespace() && connection === getConnectionKey() && token === getAuthToken();
    try {
      const [v, s] = await Promise.all([
        manageApi.creditPlan(workspaceId),
        canEdit ? manageApi.creditPlanSettings(workspaceId) : Promise.resolve(null),
      ]);
      if (!current()) return;
      setView(v); setSettings(s); setError("");
    } catch (reason) {
      if (!current()) return;
      setError(`불러오지 못했습니다. ${errorText(reason)}`);
    }
  }, [workspaceId, canEdit, contextKey, scopeKey]);
  useEffect(() => {
    setView(null); setSettings(null); setRoleTable(null); setError("");
    setEditor(null); setCreditOpen(null); setAddOpen(null); setNotice("");
    setBusy(false);
    return () => { requestSeq.current += 1; rolesSeq.current += 1; };
  }, [workspaceId, canEdit, contextKey]);
  useEffect(() => { void load(); }, [load, reloadSignal]);
  // 마지막에 떠난 조회의 답만 쓴다 — 자동 재조회(reloadSignal)가 저장보다 먼저 떠나 뒤에 도착하면 방금 저장한 역할을 옛 명단으로 덮었다
  //  (조작 규칙 52, Codex 코드 리뷰). 실패도 그 조회가 마지막일 때만 반영한다.
  const rolesSeq = useRef(0);
  // 화면의 역할이 낡았을 수 있는 동안(마지막에 떠난 조회가 아직 안 옴) 역할 알약을 잠근다 — 저장 뒤의 조회가 뒤에 떠난 자동 조회에 밀려 버려지면
  //  저장의 잠금만으로는 옛 배열로 다음 저장이 나갔다(Codex 코드 리뷰). 마지막 조회의 답(성공·실패)만 이 깃발을 내린다.
  const [rolesStale, setRolesStale] = useState(false);
  const loadRoles = useCallback(async () => {
    const mine = ++rolesSeq.current;
    const account = getAccountNamespace(), connection = getConnectionKey(), token = getAuthToken();
    const current = () => scopeRef.current === scopeKey && mine === rolesSeq.current && account === getAccountNamespace() && connection === getConnectionKey() && token === getAuthToken();
    setRolesStale(true);
    try {
      const table = await manageApi.memberTable(workspaceId);
      if (!current()) return;
      setRoleTable(table.caps.project_roles ? table : null);
      setProjectId((cur) => (table.projects.some((p) => p.id === cur) ? cur : table.projects[0]?.id ?? ""));
    } catch { if (current()) setRoleTable(null); } finally {
      if (current()) setRolesStale(false);
    }
  }, [workspaceId, contextKey, scopeKey]);
  useEffect(() => { if (canEdit) void loadRoles(); }, [canEdit, loadRoles, reloadSignal]);
  const roleRowOf = (email: string) => roleTable?.rows.find((r) => r.email.toLowerCase() === email.toLowerCase());
  const saveRoles = async (name: string, uid: string, next: string[]) => {
    const project = roleTable?.projects.find((p) => p.id === projectId);
    if (!project) return;
    const account = getAccountNamespace(), connection = getConnectionKey(), token = getAuthToken();
    const current = () => scopeRef.current === scopeKey && account === getAccountNamespace() && connection === getConnectionKey() && token === getAuthToken();
    setBusy(true); setNotice("");
    try {
      if (next.length) await api.setProjectRoles(project.id, uid, next);
      else await api.removeProjectMember(project.id, uid);
      if (current()) setNotice(`저장됨 · ${project.name} 역할 (${name})`);
    } catch (reason) {
      if (current()) setNotice(`역할을 저장하지 못했습니다. ${errorText(reason)}`);
    } finally {
      if (current()) {
        setBusy(false);
        await loadRoles(); // 다시 읽는 동안 역할 알약은 rolesStale 이 잠근다(조작 규칙 52) — 옛 배열로 다음 저장이 나가지 않게
      }
    }
  };

  /** 저장 한 건 — base(편집 창이면 연 순간의 settings, 즉시 동작이면 지금 settings)를 기준으로 보내고(409 면 병합 창), 결과로 화면을 갱신한다. */
  const save = async (label: string, body: (s: CreditPlanSettings) => CreditPlanSaveBody, base = settings) => {
    if (!base) return;
    const account = getAccountNamespace(), connection = getConnectionKey(), token = getAuthToken();
    const current = () => scopeRef.current === scopeKey && account === getAccountNamespace() && connection === getConnectionKey() && token === getAuthToken();
    setBusy(true); setNotice("");
    try {
      const saved = await conflict.saveCredit(workspaceId, base, body(base));
      if (!current()) return;
      setSettings(saved);
      setNotice(`저장됨 · ${label}`);
      onChanged();
      // 저장은 끝났다 — 뒤의 다시 읽기가 실패한 것은 저장 실패가 아니다(조작 규칙 41·50). 같이 묶어 '저장하지 못했습니다'로 알리면 창이 열린
      //  채 남고, 거기서 다시 저장한 추가 크레딧이 새 id 로 한 번 더 기록된다(병합 창이 둘 다 살린다).
      try {
        const next = await manageApi.creditPlan(workspaceId);
        if (current()) setView(next);
      } catch (reason) {
        if (!current()) return;
        setNotice(`저장됨 · ${label} — 화면을 다시 읽지 못했습니다(새로 고치면 맞습니다). ${errorText(reason)}`);
      }
    } catch (reason) {
      if (!current()) return;
      if (!(reason instanceof ManageEditCancelled)) setNotice(`저장하지 못했습니다. ${errorText(reason)}`);
      await load();
      throw reason;
    } finally {
      if (current()) setBusy(false);
    }
  };
  const quiet = (p: Promise<unknown>) => { void p.catch(() => {}); };

  const pool = view?.pool;
  const unit = sub ? (sub.recurring_auto ? PERIOD_UNIT[sub.recurring_period] : "월") : "월";
  const cycleText = sub ? `${sub.cycle_start.slice(5)} ~ ${sub.cycle_end.slice(5)}` : view?.cycle_start ? `${view.cycle_start.slice(5)} ~` : "";
  const groups = settings?.groups ?? view?.groups ?? [];
  const quotaTotal = groups.reduce<number | null>((sum, g) => (g.quota_total == null ? sum : (sum ?? 0) + g.quota_total), null);
  const members = settings?.members ?? [];
  const groupNameOf = (gid: string | null) => settings?.groups.find((g) => g.id === gid)?.name ?? "그룹 없음";
  const memberValue = (m: CreditPlanSettings["members"][number], key: string) =>
    key === "group" ? groupNameOf(m.group_id) : key === "hf" ? (m.is_available ? "확인" : "확인 전")
      : m.remaining != null && m.remaining < 0 ? "초과" : "여유";
  const memberFilterFields: FilterField[] = [
    { key: "group", label: "그룹", options: [...new Set(members.map((m) => groupNameOf(m.group_id)))].sort() },
    { key: "hf", label: "힉스필드", options: ["확인", "확인 전"].filter((v) => members.some((m) => memberValue(m, "hf") === v)) },
    { key: "over", label: "잔여 크레딧", options: ["초과", "여유"].filter((v) => members.some((m) => memberValue(m, "over") === v)) },
  ];
  const q = memberQuery.trim().toLowerCase();
  const shownMembers = members.filter((m) =>
    (!q || m.name.toLowerCase().includes(q) || m.email.toLowerCase().includes(q)) && passesChipFilters(m, memberFilters, memberValue));
  // 이번 주기 사용 막대 — 기준 = 정기 크레딧 + 이번 주기 추가 크레딧(없으면 막대 없음)
  const cycleUsed = sub?.used_cycle ?? pool?.used_month ?? null;
  const cycleBase = (sub?.monthly_topup ?? pool?.monthly_topup ?? 0) + (sub?.topups_cycle.credits ?? pool?.topups_month.credits ?? 0);
  const cyclePercent = cycleBase > 0 && cycleUsed != null ? (cycleUsed / cycleBase) * 100 : null;
  // 참가자 표의 '이번 기간 사용' 기준 — 모두 같으면 카드 머리에 한 번만, 다르면 줄마다
  const memberBasisTexts = [...new Set(members.filter((m) => m.usage?.basis).map((m) => `${usageBasisText(m.usage, t)}${usagePeriodText(m.usage) ? ` · ${usagePeriodText(m.usage)}` : ""}`))];
  const peopleBasis = memberBasisTexts.length === 1 ? memberBasisTexts[0] : null;

  return (
    <div className="usage-dashboard">
      <div className="usage-head">
        <div className="usage-title">
          <div className="usage-avatar">{name.slice(0, 1).toUpperCase()}</div>
          <div>
            <div className="wc-title">{name} <span className={`wc-chip${tier === "main" ? " ok" : ""}`}>{tier === "main" ? "메인" : "서브"}</span></div>
            <p>그룹을 만들고 크레딧을 나누고 참가자를 넣습니다{sub ? ` · 충전 ${scheduleLabel(sub)}` : ""}</p>
          </div>
        </div>
        <div className="usage-actions wc-head-tools">
          {headAction ? <>{headAction}<span className="wc-head-split" aria-hidden="true" /></> : null}
          <div className="usage-segmented wc-subtabs" role="tablist">
            {([["groups", "그룹"], ["people", "참가자"], ["credits", "크레딧"]] as [Pane, string][]).map(([v, label]) => (
              <button key={v} type="button" role="tab" aria-selected={pane === v} className={pane === v ? "on" : ""} onClick={() => setPane(v)}>{label}</button>
            ))}
          </div>
        </div>
      </div>
      {error ? <div className="wc-error">{error}</div> : null}
      {notice ? <div className="wc-notice">{notice}</div> : null}

      <div className="usage-body">
      <div className="usage-card credit-card">
        <div className="credit-pool-grid">
          <div><span>잔액</span><strong>{formatCredits(pool?.balance)}</strong><em>{t("잔액은 {time}").replace("{time}", formatBalanceTime(pool?.balance_meta ?? { basis: "legacy_snapshot", received_at_ms: pool?.balance_seen_at ? timestampMs(pool.balance_seen_at) : null }))}</em></div>
          <div><span>크레딧 / {unit}</span><strong>{sub?.monthly_topup ? formatCredits(sub.monthly_topup) : sub ? "없음" : formatCredits(pool?.monthly_topup)}</strong><em>{sub ? scheduleLabel(sub) : ""}</em></div>
          <div><span>추가 크레딧(이번 주기)</span><strong>{formatCredits(sub?.topups_cycle.credits ?? pool?.topups_month.credits ?? 0)}</strong><em>{sub?.topups_cycle.count ?? pool?.topups_month.count ?? 0}건</em></div>
          <div>
            <span>이번 주기 사용</span><strong>{formatCredits(cycleUsed)}</strong>
            {cyclePercent != null ? <span className="credit-mini wide"><i className={`tone-${cyclePercent >= 100 ? "bad" : cyclePercent >= 80 ? "warn" : "ok"}`} style={{ width: `${Math.min(100, cyclePercent)}%` }} /></span> : null}
            <UsageBasis value={sub?.cycle_usage ?? pool?.month_usage} short />
            <em>{cyclePercent != null ? `${formatCredits(cycleBase)} 중 ${cyclePercent.toFixed(1)}% · ` : ""}{cycleText}{(sub?.unknown_cycle ?? pool?.unknown_month) ? ` · ${unknownUsageLabel(sub?.cycle_usage ?? pool?.month_usage)} ${sub?.unknown_cycle ?? pool?.unknown_month}건` : ""}</em>
          </div>
          <div>
            <span>그룹 할당 크레딧 합계</span>
            <strong>{groups.length ? formatCredits(quotaTotal) : "—"}</strong>
            <em>{!groups.length ? "그룹 없음" : groups.some((g) => g.quota_total == null) ? "∞ 그룹 제외" : `그룹 ${groups.length}개`}</em>
          </div>
        </div>
      </div>

      {!canEdit ? <div className="wc-note">보기 전용입니다 — 그룹·크레딧·참가자 편집은 프로젝트 생성 권한(PM)이 있어야 합니다.</div> : null}

      {pane === "groups" && (
        <div className="usage-card">
          <div className="usage-card-head">
            <div><h3>그룹</h3></div>
            {canEdit && settings ? (
              <button type="button" className="wc-btn" disabled={busy} onClick={() => setEditor({ draft: draftFromSettings(settings), group: newDraftGroup(), base: settings })}>＋ 그룹 만들기</button>
            ) : null}
          </div>
          <table className="usage-table">
            <thead><tr><th>그룹</th><th>그룹 크레딧</th><th>기간</th><th>인원</th><th>이번 기간 사용</th><th>남음</th></tr></thead>
            <tbody>
              {groups.map((g) => (
                <tr key={g.id} className={canEdit ? "wc-click" : ""} onClick={() => {
                  if (!canEdit || !settings || busy) return;
                  const draft = draftFromSettings(settings);
                  const group = draft.groups.find((d) => d.id === g.id);
                  if (group) setEditor({ draft, group, base: settings });
                }}>
                  <td>
                    {canEdit && settings ? (
                      <PillMenu trigger={<GroupPill name={g.name} color={g.color} />} disabled={busy}>
                        {(close) => (
                          <div className="wc-palette" role="group" aria-label={`${g.name} 색`}>
                            {GROUP_COLOR_PALETTE.map((c) => (
                              <button key={c} type="button" className={groupColor(g.color) === c ? "on" : ""} style={{ background: c }} aria-label={c}
                                onClick={() => { close(); if (groupColor(g.color) !== c) quiet(save(`${g.name} 색`, (st) => groupColorBody(st, g.id, c))); }} />
                            ))}
                          </div>
                        )}
                      </PillMenu>
                    ) : <GroupPill name={g.name} color={g.color} />}
                  </td>
                  <td>{g.monthly_limit == null ? "∞" : formatCredits(g.monthly_limit)}</td>
                  <td>{periodSuffix(g.limit_period).slice(1)}</td>
                  <td>{g.member_count}</td>
                  <td>{formatCredits(g.used_period ?? g.used_month)}<UsageBasis value={g.period_usage} short /></td>
                  <td>{g.remaining == null ? "—" : <span className={`credit-pct tone-${remainingTone(g.remaining, g.quota_total ?? null)}`}>{formatCredits(g.remaining)}</span>}</td>
                </tr>
              ))}
              {!groups.length ? <tr><td colSpan={6} className="mtable-muted">아직 그룹이 없습니다.</td></tr> : null}
            </tbody>
          </table>
          {canEdit ? <div className="wc-note">그룹 줄을 누르면 이름·한도·기간·허용 모델·참가자를 고칩니다.</div> : null}
        </div>
      )}

      {pane === "credits" && (
        <div className="usage-card">
          <div className="usage-card-head">
            <div><h3>크레딧</h3></div>
            {canEdit && settings && sub ? <button type="button" className="wc-btn" disabled={busy} onClick={() => setCreditOpen(settings)}>＋ 크레딧</button> : null}
          </div>
          <table className="usage-table wc-kv">
            <tbody>
              <tr><td>크레딧</td><td>{sub?.monthly_topup ? `${formatCredits(sub.monthly_topup)} / ${unit}` : "없음"}</td></tr>
              <tr>
                <td>충전</td>
                <td>
                  {sub ? scheduleLabel(sub) : "—"}
                  {sub?.recurring_auto && sub.monthly_topup && sub.next_topup_day ? <> · <span className="wc-next">Next</span>{sub.next_topup_day}</> : null}
                </td>
              </tr>
              <tr><td>이번 주기</td><td>{sub ? `${sub.cycle_start} ~ ${sub.cycle_end}` : `${view?.cycle_start ?? "—"} ~ ${view?.cycle_end ?? "—"}`}</td></tr>
            </tbody>
          </table>
          <div className="usage-card-head"><div><h3>추가 크레딧 기록</h3></div><span>최근순</span></div>
          <table className="usage-table">
            <thead><tr><th>날짜</th><th>크레딧</th><th>메모</th></tr></thead>
            <tbody>
              {(settings?.topups ?? view?.topups ?? []).map((t) => (
                <tr key={t.id}><td>{t.day}</td><td>{formatCredits(t.credits)}</td><td>{t.note ?? ""}</td></tr>
              ))}
              {!(settings?.topups ?? view?.topups ?? []).length ? <tr><td colSpan={3} className="mtable-muted">기록이 없습니다.</td></tr> : null}
            </tbody>
          </table>
        </div>
      )}

      {pane === "people" && (
        <div className="usage-card">
          <div className="usage-card-head">
            <div className="wc-people-head">
              <h3>참가자</h3><span className="wc-count">{shownMembers.length}/{members.length}</span>
              {roleTable && roleTable.projects.length > 1 ? (
                <label className="wc-proj-pick">역할 프로젝트
                  <select id="wc-role-project" value={projectId} onChange={(e) => setProjectId(e.target.value)}>
                    {roleTable.projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                </label>
              ) : roleTable && roleTable.projects.length === 1 ? <span className="credit-est">역할 = {roleTable.projects[0].name}</span> : null}
              {peopleBasis ? <span className="credit-est">{`이번 기간 사용 = ${peopleBasis}`}</span> : null}
            </div>
            <div className="wc-people-head">
              <WorkSearchBox value={memberQuery} onChange={setMemberQuery} />
              <ConsoleFilterBar fields={memberFilterFields} filters={memberFilters} onChange={setMemberFilters} />
              {canEdit && settings ? <button type="button" className="wc-btn" disabled={busy} onClick={() => setAddOpen(settings)}>＋ 참가시키기</button> : null}
            </div>
          </div>
          {settings ? (
            <table className="usage-table">
              <thead><tr><th>이름 · 이메일</th>{roleTable ? <th>역할</th> : null}<th>그룹</th><th>할당 크레딧</th><th>이번 기간 사용</th><th>잔여 크레딧</th><th>힉스필드</th></tr></thead>
              <tbody>
                {shownMembers.map((m) => (
                  <tr key={m.email}>
                    <td>{m.name} <span className="credit-est">{m.email}</span></td>
                    {roleTable ? (() => {
                      const row = roleRowOf(m.email);
                      const roles = row?.projects[projectId] ?? [];
                      const locked = !row?.uid || !row.project_editable || !projectId;
                      const why = !row ? "이 워크스페이스 계정 명단에 없는 이메일" : !row.uid ? "앱 계정과 아직 연결되지 않음" : row.project_lock === "uid_conflict" ? "계정 연결이 엉켜 있어 관리 표에서 정리 필요" : "";
                      return (
                        <td>
                          {locked ? <span title={why}><RolePills roles={roles} /></span> : (
                            // 프로젝트마다 새 메뉴 — 연 채 프로젝트를 바꾸면 앞 프로젝트에서 띄운 '빼기' 확인이 다음 프로젝트에 남았다(58회차 Codex 검토)
                            <PillMenu key={projectId} disabled={busy || rolesStale} trigger={<RolePills roles={roles} />}>
                              {(close) => <RoleMenuBody roles={roles} close={close} onSave={(next) => void saveRoles(m.name, row!.uid as string, next)} />}
                            </PillMenu>
                          )}
                        </td>
                      );
                    })() : null}
                    <td>
                      <PillMenu disabled={busy} trigger={<GroupPill name={settings.groups.find((g) => g.id === m.group_id)?.name ?? null}
                        color={settings.groups.find((g) => g.id === m.group_id)?.color} />}>
                        {(close) => (
                          <>
                            {settings.groups.map((g) => (
                              <button key={g.id} type="button" role="menuitemradio" aria-checked={g.id === m.group_id} className={g.id === m.group_id ? "on" : ""}
                                onClick={() => { close(); if (g.id !== m.group_id) quiet(save(`${m.name} 그룹`, (st) => groupAssignBody(st, m.email, g.id))); }}>
                                <GroupPill name={g.name} color={g.color} />
                              </button>
                            ))}
                            <button type="button" role="menuitemradio" aria-checked={!m.group_id} className={!m.group_id ? "on" : ""}
                              onClick={() => { close(); if (m.group_id) quiet(save(`${m.name} 그룹`, (st) => groupAssignBody(st, m.email, null))); }}>
                              <GroupPill name={null} />
                            </button>
                          </>
                        )}
                      </PillMenu>
                    </td>
                    <td className={m.group_id ? "" : "zero"}>{!m.group_id ? "—" : m.quota_effective == null ? "∞" : formatCredits(m.quota_effective)}</td>
                    <td className={m.used_period ? "" : "zero"}>{formatCredits(m.used_period)}{peopleBasis ? null : <UsageBasis value={m.usage} short />}</td>
                    <td className={m.remaining != null && m.remaining < 0 ? "mtable-over" : m.remaining == null ? "zero" : ""}>{formatCredits(m.remaining)}</td>
                    <td><span className={`wc-chip${m.is_available ? " ok" : " pend"}`}>{m.is_available ? "확인" : "확인 전"}</span></td>
                  </tr>
                ))}
                {!shownMembers.length ? <tr><td colSpan={roleTable ? 7 : 6} className="mtable-muted">{members.length ? "조건에 맞는 참가자가 없습니다." : "보고된 참가자가 없습니다."}</td></tr> : null}
              </tbody>
            </table>
          ) : <div className="wc-note">참가자 명단은 편집 권한(PM)이 있어야 보입니다.</div>}
          <div className="wc-note">'확인 전' = 그룹에는 넣었지만 그 사람의 앱이 아직 이 워크스페이스를 보고하지 않음 · 초과해도 막지 않고 경고만(실제 한도는 힉스필드)</div>
        </div>
      )}
      </div>

      {editor ? (
        <GroupEditor
          draft={editor.draft}
          group={editor.group}
          busy={busy}
          onClose={() => setEditor(null)}
          onApply={(next, emails) => quiet(
            save(`그룹 ${next.name.trim()}`, (s) => groupEditBody(s, next, emails), editor.base).then(() => setEditor(null)),
          )}
        />
      ) : null}
      {addOpen ? (
        <AddMemberDialog groups={addOpen.groups} onClose={() => setAddOpen(null)}
          onSave={(email, gid) => save(`참가자 ${email}`, (st) => groupAssignBody(st, email, gid), addOpen)} />
      ) : null}
      {creditOpen && sub ? (
        // 창의 처음 값도 연 순간의 settings 에서 — 재조회로 바뀐 sub 와 비교하면 안 건드린 날짜를 보냈다(Codex 2라운드 A-2)
        <CreditDialog name={name} sub={creditDialogSub(creditOpen, today)} today={today} onClose={() => setCreditOpen(null)}
          onSave={(plan) => save("크레딧", (s) => recurringPlanBody(s, plan), creditOpen)}
          onAdd={(t) => save("추가 크레딧", (s) => topupAddBody(s, t), creditOpen)} />
      ) : null}
    </div>
  );
}
