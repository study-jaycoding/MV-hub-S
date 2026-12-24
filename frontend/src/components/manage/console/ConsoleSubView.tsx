import { DateField } from "../DateField";
import { creditText } from "../../../lib/creditInput";
import { UsageBasis } from "../../common/UsageBasis";
// 그룹·크레딧·참가자의 손 편집과 힉스필드 맞춤은 충돌 처리 방식이 다르다.
import { useModalFocus } from "../../../lib/keyGate";
import { useEscapeClose } from "../../../lib/useEscapeClose";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { formatCredits } from "../../../lib/formatCredits";
import { formatBalanceAbsolute, formatBalanceTime, timestampMs } from "../../../lib/format";
import { t, useT } from "../../../lib/i18n";
import { getAccountNamespace, getConnectionKey, subscribeAccountContext } from "../../../lib/accountScope";
import { getAuthToken, HttpError, isHttpStatus, subscribeAuthToken } from "../../../lib/http";
import { sharedApi } from "../../../lib/sharedApi";
import { unknownUsageLabel, usageBasisText, usagePeriodText } from "../../../lib/creditUsage";
import { manageApi } from "../../../lib/manageApi";
import {
  draftFromSettings,
  GROUP_COLOR_PALETTE,
  formatDecimal,
  formatThousands,
  groupColor,
  newDraftGroup,
  periodSuffix,
  remainingTone,
  type CreditPlanDraft,
  type CreditPlanSaveBody,
  type CreditPlanSettings,
  type CreditPlanView,
  type DraftGroup,
  type LimitPeriod,
  type CreditTopup,
} from "../../../lib/creditPlan";
import { api } from "../../../api";
import { groupAssignBody, groupColorBody, groupEditBody, type MemberTableData } from "../../../lib/memberTable";
import { PROJECT_ROLES } from "../../../types";
import { WorkSearchBox } from "../WorkFilterBar";
import { ConsoleFilterBar, emptyChipFilters, passesChipFilters, type ChipFilters, type FilterField } from "./ConsoleFilterBar";
import { newGroupId, supportsTopupUse } from "../../../lib/creditPlan";
import { creditDialogSub, EMAIL_RE, PERIOD_UNIT, recurringPlanBody, scheduleLabel, topupAddBody, type ConsoleSub } from "../../../lib/workspaceConsole";
import { CreditInput } from "../CreditInput";
import { GroupEditor } from "../CreditPlanFields";
import { LimitMark } from "../LimitMark";
import type { HfChoices, HfRisk, HfSnapshot, HfSyncBody, HfSyncResult } from "../../../lib/workspaceConsole";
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
export function PillMenu({ trigger, disabled, children, portal = false, label }: {
  trigger: ReactNode; disabled?: boolean; children: (close: () => void) => ReactNode; portal?: boolean; label?: string;
}) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  // 잠기면(저장 중 · 역할 다시 읽는 중) 열린 메뉴도 닫는다 — 여는 단추만 잠그면 이미 열린 메뉴의 항목이 옛 역할 배열로 저장을 보냈고,
  //  다시 읽기가 다른 프로젝트로 넘어가면 남은 '프로젝트에서 빼기'가 그 프로젝트의 사람을 뺐다(58회차). 풀려도 저절로 다시 열지 않는다.
  const shown = open && !disabled;
  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
  const close = () => {
    setOpen(false);
    if (portal) button.current?.focus({ preventScroll: true });
  };
  useEscapeClose(close, shown, true, true);
  // 관리 창이 포털의 Tab을 창 바깥에서 온 것으로 보고 첫 칸으로 보내지 않게 한다.
  useModalFocus(menu, shown && portal);
  useLayoutEffect(() => {
    if (!portal || !shown || !menu.current || !button.current) return;
    const panel = menu.current, rect = button.current.getBoundingClientRect();
    const below = window.innerHeight - rect.bottom - 12, above = rect.top - 12;
    const up = panel.offsetHeight > below && above > below;
    panel.style.maxHeight = `${Math.max(0, up ? above : below)}px`;
    panel.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - panel.offsetWidth - 8))}px`;
    panel.style.top = `${up ? rect.top - panel.offsetHeight - 4 : rect.bottom + 4}px`;
    (panel.querySelector<HTMLButtonElement>('[aria-checked="true"]') ?? panel.querySelector("button"))?.focus();
    const hide = (event: Event) => {
      if (!(event.target instanceof Node && panel.contains(event.target))) setOpen(false);
    };
    window.addEventListener("resize", hide);
    window.addEventListener("scroll", hide, true);
    return () => {
      window.removeEventListener("resize", hide);
      window.removeEventListener("scroll", hide, true);
    };
  }, [portal, shown]);
  const popup = shown && (
    <>
      <div className={portal ? "wc-menu-backdrop mtable-menu-backdrop" : "wc-menu-backdrop"} onMouseDown={() => setOpen(false)} />
      <div ref={menu} className={portal ? "wc-menu wc-status-menu mtable-menu" : "wc-menu wc-status-menu"} role="menu" aria-label={label}
        onKeyDown={portal ? (event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            if (event.target instanceof HTMLButtonElement) event.target.click();
          } else if (event.key === "Tab") {
            event.preventDefault();
            const anchor = button.current!;
            const controls = Array.from(anchor.closest("tr")!.querySelectorAll<HTMLElement>("input:enabled, button:enabled, select:enabled"));
            close();
            controls[controls.indexOf(anchor) + (event.shiftKey ? -1 : 1)]?.focus();
          } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            const items = Array.from(event.currentTarget.querySelectorAll("button"));
            const index = items.indexOf(document.activeElement as HTMLButtonElement);
            items[(index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length].focus();
          }
        } : undefined}>
        {children(close)}
      </div>
    </>
  );
  return (
    <span className="wc-status-wrap" onClick={(e) => e.stopPropagation()}>
      <button ref={button} type="button" className="wc-pill-btn" disabled={disabled} aria-label={label} aria-haspopup="menu" aria-expanded={shown} onClick={() => setOpen(!open)}
        onKeyDown={(event) => {
          if (portal && ["ArrowDown", "Enter", " "].includes(event.key)) { event.preventDefault(); setOpen(true); }
        }}>
        {trigger}
      </button>
      {portal && shown ? createPortal(popup, document.body) : popup}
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
  onAdd: (topup: { id: string; day: string; credits: number; note: string | null }) => Promise<void>;
}) {
  const current = sub.monthly_topup_source === "manual" ? sub.monthly_topup : null;
  // 칸에는 오늘을 보여 주되(Jay 2026-09-29), 손대지 않으면 기존 충전일(다음 충전일)을 그대로 보낸다 —
  // 금액만 고쳐 저장했는데 충전일이 오늘로 바뀌는 일을 막는다.
  const startDate = sub.next_topup_day && sub.next_topup_day >= today ? sub.next_topup_day : today;
  const [mode, setMode] = useState<"auto" | "manual" | "add">(sub.recurring_auto ? "auto" : "manual");
  const [period, setPeriod] = useState<LimitPeriod>(sub.recurring_period);
  const [text, setText] = useState(current == null ? "" : formatDecimal(creditText(current)));
  const [date, setDate] = useState(today);
  const [dateTouched, setDateTouched] = useState(false);
  const [addDay, setAddDay] = useState(today);
  const [addText, setAddText] = useState("");
  const [addId] = useState(newGroupId);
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
      if (adding) await onAdd({ id: addId, day: addDay, credits: addAmount, note: note.trim() || null });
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
            <label>날짜<DateField id="wc-add-day" value={addDay} readOnly={busy} onValue={setAddDay} /></label>
            <label>크레딧<CreditInput id="wc-add-credits" value={addText} readOnly={busy} onValue={(raw) => setAddText(formatThousands(raw))} padTitle="추가 크레딧" placeholder="예: 8,000"
              onEnter={() => void save()} /></label>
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
                <DateField repickable id="wc-recurring-day" min={today} value={date} readOnly={busy} onValue={(next) => { setDate(next); setDateTouched(true); }} />
              </span>
            </label>
            <label>크레딧 / {unit}<CreditInput id="wc-recurring" decimals value={text} readOnly={busy} onValue={(raw) => setText(formatDecimal(raw))} padTitle="정기 크레딧"
              placeholder={sub.monthly_topup_source === "derived" && sub.monthly_topup ? `비우면 프로젝트 월 예산 합 ${formatCredits(sub.monthly_topup)}` : "예: 60,000"}
              onEnter={() => void save()} /></label>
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

// 저장소에는 이메일·주소 대신 계정/서버/공간 조합의 지문과 성공 시각만 남긴다.
function hfTimeKey(workspaceId: string, connection: string) {
  const source = JSON.stringify([getAccountNamespace(), connection, workspaceId]);
  let hash = 14695981039346656037n;
  for (const char of source) hash = BigInt.asUintN(64, (hash ^ BigInt(char.codePointAt(0)!)) * 1099511628211n);
  return "wc.hfSync." + hash.toString(16);
}

// 별도 관리 창은 App의 연결 키가 없다. 로컬 허브가 중계하는 서버와 로그인 계정을 직접 확인한다.
async function standaloneKey(ws: string, signal: AbortSignal) {
  const status = await sharedApi.sharedServerStatus(signal);
  return hfTimeKey(ws, JSON.stringify([status.url || location.origin, status.email]));
}

function lastSync(key: string) {
  try {
    const time = Number(sessionStorage.getItem(key));
    return time > 0 && time <= Date.now() ? time : 0;
  } catch { return 0; }
}

type HfReview = "mapping" | "confirm";
type HfRun = { snapshot: HfSnapshot; result: HfSyncResult };

// 순서와 객체 속성 나열 방식이 달라도 같은 명단으로 본다.
function rosterKey(snapshot: HfSnapshot) {
  return JSON.stringify([snapshot.workspace_id, snapshot.complete, snapshot.caller_role,
    snapshot.members.map(m => JSON.stringify([m.email, m.group_name, m.hf_role, m.hf_status, m.you])).sort()]);
}

function useRosterSync(ws: string, contextKey: string | undefined, peopleOpen: boolean, blocked: boolean,
  settings: CreditPlanSettings | null, refresh: () => void, acceptLatest: (latest: CreditPlanSettings) => void) {
  const connection = getConnectionKey();
  const standalone = !connection && !getAuthToken() && !!contextKey;
  const key = useRef(hfTimeKey(ws, connection || contextKey || location.origin));
  const [time, setTime] = useState(() => standalone ? 0 : lastSync(key.current));
  const [run, setRun] = useState<HfRun | null>(null);
  const [message, setMessage] = useState<string | { workspace: string }>("");
  const [review, setReview] = useState<HfReview | null>(null);
  const [stage, setStage] = useState<"idle" | "reading" | "waiting" | "posting">("idle");
  const entered = useRef(false);
  const request = useRef<AbortController | null>(null);
  const queued = useRef<{ snapshot: HfSnapshot; revision: number; at: number } | null>(null);
  const sent = useRef(false);
  const needsRestart = useRef(false);
  const [, resume] = useState(0);
  const current = (ticket: AbortController, token: string | null) =>
    request.current === ticket && !ticket.signal.aborted && getAuthToken() === token && getConnectionKey() === connection;
  useEffect(() => {
    const cancel = () => { request.current?.abort(); request.current = null; queued.current = null; };
    const invalidate = () => {
      cancel();
      setRun(null); setReview(null); setStage("idle"); setTime(0); setMessage("");
    };
    const visibility = () => {
      if (!document.hidden) {
        resume(n => n + 1);
      } else if (request.current && !sent.current) {
        // 전송 전 명단만 폐기한다. 이미 보낸 저장은 응답을 기다린다.
        cancel(); entered.current = false; setStage("idle");
      }
    };
    document.addEventListener("visibilitychange", visibility);
    const offToken = subscribeAuthToken(invalidate);
    const offAccount = subscribeAccountContext(invalidate);
    return () => { document.removeEventListener("visibilitychange", visibility); offToken(); offAccount(); cancel(); };
  }, []);

  const fetchRoster = async (ticket: AbortController, token: string | null) => {
    if (document.hidden || !current(ticket, token)) return null;
    try {
      const { selected_workspace, caller_ok, ...snapshot } = await api.hfWorkspaceMembers(ticket.signal);
      if (document.hidden || !current(ticket, token)) return null;
      if (selected_workspace.id !== ws || snapshot.workspace_id !== ws) {
        setMessage({ workspace: selected_workspace.name });
      } else if (!caller_ok || !["Owner", "Admin"].includes(snapshot.caller_role ?? "")) {
        setMessage("힉스필드에서 본인의 Owner 또는 Admin 권한을 확인할 수 없어 맞추지 않았습니다.");
      } else return snapshot;
    } catch (reason) {
      if (current(ticket, token)) setMessage(hfError(reason, false));
    }
    return null;
  };

  const read = async (manual = false) => {
    if (document.hidden || request.current || blocked || !settings || settings.workspace_id !== ws || !peopleOpen) return;
    if (manual) needsRestart.current = false;
    const revision = settings.plan.revision;
    const ticket = new AbortController(), token = getAuthToken();
    request.current = ticket;
    entered.current = true;
    setStage("reading"); setMessage(""); setReview(null);
    try {
      if (standalone) {
        const resolved = await standaloneKey(ws, ticket.signal);
        if (!current(ticket, token)) return;
        if (key.current !== resolved) setRun(null);
        key.current = resolved;
        const last = lastSync(resolved);
        setTime(last);
        if (!manual && last && Date.now() - last < 300_000) return;
      }
      setRun(null);
      const snapshot = await fetchRoster(ticket, token);
      if (snapshot && current(ticket, token) && !document.hidden) {
        queued.current = { snapshot, revision, at: Date.now() };
        setStage("waiting");
      }
    } catch (reason) {
      if (current(ticket, token)) setMessage(hfError(reason, false));
    } finally {
      if (request.current === ticket && !queued.current) {
        request.current = null; setStage("idle");
      }
    }
  };

  const post = async (snapshot: HfSnapshot, revision: number, choices: HfChoices = {}) => {
    const ticket = new AbortController(), token = getAuthToken();
    if (document.hidden) return;
    request.current = ticket;
    setStage("posting"); setMessage(""); setReview(null);
    let retried = false;
    try {
      const send = async (body: HfSyncBody) => {
        if (standalone && await standaloneKey(ws, ticket.signal).catch(() => null) !== key.current) {
          if (current(ticket, token)) {
            setRun(null); setTime(0);
            setMessage("로그인 계정과 연결 서버를 확인한 뒤 다시 맞춰 주세요.");
          }
          return null;
        }
        if (!current(ticket, token) || document.hidden) return null;
        sent.current = true;
        try { return await manageApi.syncHfRoster(ws, body); }
        finally { sent.current = false; }
      };
      let result: HfSyncResult | null;
      try {
        result = await send({ revision, snapshot, ...choices });
      } catch (reason) {
        if (!current(ticket, token) || !isHttpStatus(reason, 409)) throw reason;
        setRun(null);
        if (document.hidden) { entered.current = false; return; }
        const latest = await manageApi.creditPlanSettings(ws);
        if (!current(ticket, token) || document.hidden || latest.workspace_id !== ws) return;
        acceptLatest(latest);
        const fresh = await fetchRoster(ticket, token);
        if (!fresh || !current(ticket, token) || document.hidden) return;
        if (rosterKey(snapshot) !== rosterKey(fresh)) {
          needsRestart.current = true;
          setMessage("힉스필드 명단이 바뀌었습니다. 지금 맞추기를 눌러 새 명단으로 다시 진행해 주세요.");
          return;
        }
        snapshot = fresh;
        // 바뀐 revision에는 이전 확인·짝 선택을 보내지 않는다. 서버가 보류 대상을 다시 계산한다.
        retried = true;
        result = await send({ revision: latest.plan.revision, snapshot });
      }
      if (!result || !current(ticket, token)) return;
      const now = Date.now();
      setRun({ snapshot, result }); setTime(now);
      try { sessionStorage.setItem(key.current, String(now)); } catch { /* 이 화면의 성공 시각은 유지한다. */ }
      if (result.changed || retried) refresh();
    } catch (reason) {
      if (current(ticket, token)) setMessage(hfError(reason, true));
    } finally {
      if (request.current === ticket) { request.current = null; setStage("idle"); }
    }
  };

  // 탭을 열 때만 시작한다. 30초 재조회는 새 시도가 아니며, 조회 도중 열린 편집 창도 기다린다.
  useEffect(() => {
    if (!peopleOpen) { entered.current = false; return; }
    if (document.hidden || !settings || blocked || review || needsRestart.current) return;
    if (queued.current) {
      const { snapshot, revision, at } = queued.current;
      queued.current = null;
      entered.current = true;
      if (revision !== settings.plan.revision || Date.now() - at >= 300_000) {
        request.current = null;
        void read(true);
      } else void post(snapshot, revision);
    } else if (!entered.current) {
      entered.current = true;
      if (standalone || !time || Date.now() - time >= 300_000) void read();
    }
  });

  const apply = (choices: HfChoices) => {
    if (run && !request.current && !blocked) void post(run.snapshot, run.result.revision, choices);
  };
  return { run, time, message, stage, review, setReview, read, apply };
}

function hfError(reason: unknown, server: boolean) {
  if (isHttpStatus(reason, 401)) return "서버에 로그인한 뒤 맞춰 주세요.";
  if (isHttpStatus(reason, 403)) return "참가자를 맞출 서버 권한이 없습니다. 프로젝트 생성 권한이 필요합니다.";
  if (isHttpStatus(reason, 404)) return server ? "서버 업데이트 뒤에 맞출 수 있습니다" : "작업자 PC의 최신 로컬 앱에서 맞춰 주세요.";
  if (isHttpStatus(reason, 409)) return server ? "다른 저장과 겹쳐 맞추지 못했습니다. 다시 맞춰 주세요." : "조회 중 계정이나 선택 공간이 바뀌었습니다. 다시 맞춰 주세요.";
  if (reason instanceof HttpError && ((!server && reason.status === 502 && reason.info?.code) || (server && reason.status === 400))) return reason.detail;
  return server ? "맞춤 결과를 확인하지 못했습니다. 명단을 다시 확인해 주세요." : "힉스필드 명단을 읽지 못했습니다. CLI 로그인을 확인해 주세요.";
}

function hfStatus(m: CreditPlanSettings["members"][number]) {
  if (!m.hf_status) return m.is_available ? "확인" : "확인 전";
  if (m.hf_status === "pending") return "초대 대기";
  return m.hf_role === "Owner" ? "Owner" : "Active";
}

const riskNames: Record<HfRisk, string> = {
  bulk_hide: "힉스필드에서 빠진 사람 숨기기",
  model_release: "모델 제한이 풀리거나 넓어짐",
  quota_loss: "직접 입력한 몫 삭제",
};

function HfReviewDialog({ mode, run, close, apply }: {
  mode: HfReview; run: HfRun; close: () => void; apply: (choices: HfChoices) => void;
}) {
  const dialog = useRef<HTMLDivElement>(null);
  useModalFocus(dialog);
  useEscapeClose(close);
  const mapping = mode === "mapping" ? run.result.needs_mapping : null;
  const risks = run.result.needs_confirm;
  const [pairs, setPairs] = useState<Record<string, string>>({});
  const names = Object.keys(mapping?.groups ?? {});
  const title = t(mapping ? "힉스필드 그룹과 잇기" : "보류한 변경 확인");
  const submit = () => {
    if (mapping) {
      apply({ mapping_fingerprint: mapping.fingerprint,
        group_map: Object.fromEntries(names.map(name => [name, pairs[name] === "new" ? null : pairs[name].slice(3)])) });
    } else {
      apply({ confirm: Object.fromEntries(Object.entries(risks).map(([kind, risk]) => [kind, risk.fingerprint])) });
    }
  };
  return (
    <div className="credit-modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) close(); }}>
      <div ref={dialog} className="wc-dialog wc-hf-dialog" role="dialog" aria-modal="true" aria-label={title}>
        <h3>{title}</h3>
        {mapping ? <>
          <p>{t("같은 그룹을 고르면 MV 그룹 이름만 바뀝니다. 한도·기간·허용 모델과 직접 입력한 몫은 유지됩니다.")}</p>
          {names.map(name => (
            <label key={name} className="wc-hf-pair">
              <span>{name} · {t("{n}명").replace("{n}", String(mapping.groups[name].length))}</span>
              <select aria-label={name} value={Object.prototype.hasOwnProperty.call(pairs, name) ? pairs[name] : ""}
                onChange={e => setPairs({ ...pairs, [name]: e.target.value })}>
                <option value="">{t("그룹을 선택해 주세요")}</option>
                {mapping.candidates.map(g => <option key={g.id} value={"id:" + g.id}
                  disabled={Object.entries(pairs).some(([other, id]) => name !== other && id === "id:" + g.id)}>
                  {t("MV ‘{name}’과 같은 그룹").replace("{name}", () => g.name)}
                </option>)}
                <option value="new">{t("새 그룹으로 만들기")}</option>
              </select>
            </label>
          ))}
        </> : <>
          <p>{t("아래 변경을 함께 적용합니다. 숨기면 그룹 배정이 풀립니다. 사용 기록과 보고서는 남습니다.")}</p>
          {(Object.keys(risks) as HfRisk[]).map(kind => <section key={kind}>
            <strong>{t(riskNames[kind])} · {t("{n}명").replace("{n}", String(risks[kind]!.targets.length))}</strong>
            {risks[kind]!.targets.map(target => <div key={target.email}>{target.email} · {target.before ?? t("그룹 없음")} → {target.hide ? t("숨김") : target.after ?? t("그룹 없음")}
              {kind === "quota_loss" ? ` · ${t("몫")} ${formatCredits(target.quota)}` : ""}</div>)}
          </section>)}
        </>}
        <footer>
          <button type="button" onClick={close}>{t("나중에")}</button>
          <button type="button" className="pri" disabled={names.some(name => !Object.prototype.hasOwnProperty.call(pairs, name) || !pairs[name])}
            onClick={submit}>{t(mapping ? "이대로 맞추기" : "확인하고 적용")}</button>
        </footer>
      </div>
    </div>
  );
}

function HfSummary({ sync, disabled, lastChange }: {
  sync: ReturnType<typeof useRosterSync>; disabled: boolean; lastChange?: string | null;
}) {
  const { run, message, time, stage } = sync;
  const result = run?.result;
  const waiting = stage === "waiting";
  return <div className="wc-hf-status">
    <div className="wc-hf-clock">
      <span>{t("마지막 맞춤")} {time ? formatBalanceAbsolute(time) : t("기록 없음")}</span>
      {lastChange ? <span>{t("마지막 변경")} {formatBalanceAbsolute(lastChange)}</span> : null}
    </div>
    {stage !== "idle" ? <div role="status" className="wc-notice">{t(waiting ? "편집이 끝나면 맞춥니다." :
      stage === "reading" ? "힉스필드 명단을 읽고 있습니다." : "참가자와 그룹을 맞추고 있습니다.")}</div> : null}
    {message ? <div className="wc-notice" role="status">{typeof message === "string" ? t(message) :
      t("힉스필드 MCP가 지금 ‘{name}’을 고르고 있어 이 공간은 맞추지 않았습니다. 힉스필드에서 이 공간을 선택해 주세요.").replace("{name}", () => message.workspace)}</div> : null}
    {result && stage === "idle" ? <div className="wc-hf-summary">
      <div className="wc-people-head">
        <strong role="status">{t(run.snapshot.complete ? "힉스필드와 맞췄습니다" : "일부 명단만 맞췄습니다")} · {t("그룹 바뀜")} {result.group_changed} · {t("새로 들어옴")} {result.added} · {t("숨김")} {result.hidden} · {t("복귀")} {result.restored}</strong>
        {result.needs_mapping && run.snapshot.complete ? <button type="button" disabled={disabled} className="wc-btn" onClick={() => sync.setReview("mapping")}>{t("그룹 짝 정하기")}</button> : null}
        {Object.keys(result.needs_confirm).length ? <button type="button" disabled={disabled} className="wc-btn" onClick={() => sync.setReview("confirm")}>{t("보류한 변경 확인")}</button> : null}
      </div>
      {!run.snapshot.complete ? <p>{t("전체 인원을 확인하지 못해 숨김·배정 해제·제한 해제·그룹 짝 선택을 보류했습니다.")}</p> : null}
      {result.new_groups.length ? <p>{t("새 그룹 {names} · 그룹 탭에서 한도를 넣어 주세요.").replace("{names}", () => result.new_groups.join(", "))}</p> : null}
      {result.changed ? <details><summary>{t("바뀐 내용")}</summary>
        {result.changes.map(c => <div key={c.email}>{c.email} · {c.before ?? t("그룹 없음")} → {c.after ?? t("그룹 없음")}</div>)}
        {Object.entries(result.renamed_groups).map(([id, name]) => <div key={id}>{t("그룹 이름 맞춤")} · {name}</div>)}
        {result.added ? <div>{t("새로 들어옴")} · {result.added_emails.join(", ")}</div> : null}
        {result.hidden ? <div>{t("숨김")} · {result.hidden_emails.join(", ")}</div> : null}
        {result.restored ? <div>{t("복귀")} · {result.restored_emails.join(", ")}</div> : null}
        {!result.changes.length && !result.added && !result.hidden && !result.restored && !Object.keys(result.renamed_groups).length ?
          <div>{t("힉스필드 명단 정보를 갱신했습니다.")}</div> : null}
      </details> : null}
    </div> : null}
  </div>;
}

interface ConsoleSubProps {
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
}

export function ConsoleSubView(props: ConsoleSubProps) {
  const account = useSyncExternalStore(subscribeAccountContext, getAccountNamespace);
  const server = useSyncExternalStore(subscribeAccountContext, getConnectionKey);
  // 같은 id라도 계정·서버가 달라지면 이전 화면의 명단·편집 기준·확인 지문을 넘기지 않는다.
  const scope = JSON.stringify([account, server, props.workspaceId, props.tier, props.canEdit, props.contextKey]);
  return <ConsoleSubContent key={scope} {...props} />;
}

function ConsoleSubContent({ workspaceId, name, tier, sub, today, canEdit, conflict, onChanged, reloadSignal = 0, contextKey, headAction }: ConsoleSubProps) {
  const t = useT();
  const [pane, setPane] = useState<Pane>("people");
  const [view, setView] = useState<CreditPlanView | null>(null);
  const [settings, setSettings] = useState<CreditPlanSettings | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [saving, setBusy] = useState(false);
  const [showHidden, setShowHidden] = useState(false);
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
    scopeRef.current = scopeKey;
    return () => { scopeRef.current = ""; requestSeq.current += 1; rolesSeq.current += 1; };
  }, [scopeKey]);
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
      const projects = table.projects.filter((p) => !p.archived); // 서버는 보관 프로젝트의 역할을 싣지 않는다 — 고르게 두면 있는 역할을 모른 채 저장한다
      setRoleTable(table.caps.project_roles ? { ...table, projects } : null);
      setProjectId((cur) => (projects.some((p) => p.id === cur) ? cur : projects[0]?.id ?? ""));
    } catch { if (current()) setRoleTable(null); } finally {
      if (current()) setRolesStale(false);
    }
  }, [workspaceId, contextKey, scopeKey]);
  useEffect(() => { if (canEdit) void loadRoles(); }, [canEdit, loadRoles, reloadSignal]);
  const canSync = canEdit && tier === "sub";
  const editing = !!(editor || creditOpen || addOpen || saving || conflict.active || conflict.dialog);
  const hf = useRosterSync(workspaceId, contextKey, canSync && pane === "people", editing, settings, () => {
    void load(); void loadRoles(); onChanged();
  }, latest => setSettings(prev => !prev || latest.plan.revision > prev.plan.revision ? latest : prev));
  const busy = saving || hf.stage === "posting";
  const hidden = settings?.hidden_members ?? [];
  const result = hf.run?.result;
  const added = new Set(result?.added_emails);
  const moved = new Set(result?.changes.map(c => c.email));
  const newGroups = new Set(result?.new_groups);
  const roleRowOf = (email: string) => roleTable?.rows.find((r) => r.email.toLowerCase() === email.toLowerCase());
  // shown = 메뉴에 보이던 역할(null = 참여 안 함)
  const saveRoles = async (name: string, uid: string, next: string[], shown: string[] | null) => {
    const project = roleTable?.projects.find((p) => p.id === projectId);
    if (!project) return;
    const account = getAccountNamespace(), connection = getConnectionKey(), token = getAuthToken();
    const current = () => scopeRef.current === scopeKey && account === getAccountNamespace() && connection === getConnectionKey() && token === getAuthToken();
    setBusy(true); setNotice("");
    try {
      if (next.length) await api.setProjectRoles(project.id, uid, next, shown);
      else await api.removeProjectMember(project.id, uid, shown ?? []);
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
  // 그룹·사람에게 나눈 추가 크레딧이면 누구 몫인지(전체용은 적지 않는다) — 용도를 모르는 서버의 값은 쓰지 않는다
  const useText = ({ use }: CreditTopup) => (!supportsTopupUse(settings) ? "" : use?.kind === "group" ? `그룹 ${groups.find((g) => g.id === use.group_id)?.name ?? "삭제된 그룹"}`
    : use?.kind === "member" ? `사람 ${members.find((m) => m.email === use.email)?.name ?? use.email}` : "");
  const groupNameOf = (gid: string | null) => settings?.groups.find((g) => g.id === gid)?.name ?? "그룹 없음";
  const memberValue = (m: CreditPlanSettings["members"][number], key: string) =>
    key === "group" ? groupNameOf(m.group_id) : key === "hf" ? hfStatus(m)
      : m.remaining != null && m.remaining < 0 ? "초과" : "여유";
  const memberFilterFields: FilterField[] = [
    { key: "group", label: "그룹", options: [...new Set(members.map((m) => groupNameOf(m.group_id)))].sort() },
    { key: "hf", label: t("힉스필드"), display: t, options: [...new Set(members.map(hfStatus))] },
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

      {!canEdit ? <div className="wc-note">보기 전용입니다 — 그룹·크레딧·참가자 편집은 프로젝트 생성 권한(Manager)이 있어야 합니다.</div> : null}

      {pane === "groups" && (
        <div className="usage-card">
          <div className="usage-card-head">
            <div><h3>그룹</h3></div>
            {canEdit && settings ? (
              <button type="button" className="wc-btn" disabled={busy} onClick={() => setEditor({ draft: draftFromSettings(settings), group: newDraftGroup(), base: settings })}>＋ 그룹 만들기</button>
            ) : null}
          </div>
          {canSync && (hf.run || hf.message) ? <HfSummary sync={hf} disabled={editing} lastChange={settings?.hf_synced_at} /> : null}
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
                    {newGroups.has(g.name) ? <span className="wc-chip wc-hf-new">{t("새로")}</span> :
                      result?.renamed_groups[g.id] ? <span className="wc-chip ok">{t("이름 맞춤")}</span> : null}
                  </td>
                  <td>{g.monthly_limit == null ? newGroups.has(g.name) ? <span className="wc-chip pend">{t("한도를 넣어 주세요")}</span> : "∞" : <><LimitMark group={g} />{formatCredits(g.monthly_limit)}</>}</td>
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
                <tr key={t.id}><td>{t.day}</td><td>{formatCredits(t.credits)}</td><td>{[useText(t), t.note].filter(Boolean).join(" · ")}</td></tr>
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
            {/* 두 줄 고정·오른쪽 끝 맞춤 — 1줄 찾기(필터·검색), 2줄 동작(맞춤 단추 | 참가) */}
            <div className="wc-people-tools">
              <div className="wc-people-head">
                <ConsoleFilterBar fields={memberFilterFields} filters={memberFilters} onChange={setMemberFilters} />
                <WorkSearchBox value={memberQuery} onChange={setMemberQuery} />
              </div>
              {canEdit && settings ? <div className="wc-people-head">
                {canSync ? <>
                  <button type="button" className="wc-btn" aria-expanded={showHidden} onClick={() => setShowHidden(!showHidden)}>{t("숨긴 사람")} {hidden.length}</button>
                  <button type="button" className="wc-btn" disabled={editing || hf.stage !== "idle"} onClick={() => void hf.read(true)}>{t("지금 맞추기")}</button>
                  <span className="wc-people-sep" aria-hidden="true" />
                </> : null}
                <button type="button" className="wc-btn" disabled={busy} onClick={() => setAddOpen(settings)}>＋ 참가</button>
              </div> : null}
            </div>
          </div>
          {canSync && settings ? <HfSummary sync={hf} disabled={editing} lastChange={settings.hf_synced_at} /> : null}
          {canSync && showHidden ? <section className="wc-hf-hidden" aria-label={t("숨긴 사람")}>
            <div className="wc-note">{t("힉스필드에서 나간 사람의 사용 기록과 보고서는 남습니다. 다시 참여하면 자동으로 표시됩니다.")}</div>
            {hidden.length ? <table className="usage-table">
              <thead><tr><th>{t("이름 · 이메일")}</th><th>{t("마지막 그룹")}</th><th>{t("숨긴 시각")}</th></tr></thead>
              <tbody>{hidden.map(m => <tr key={m.email}>
                <td>{m.name} <span className="credit-est">{m.email}</span></td>
                <td><GroupPill name={m.last_group} /></td><td>{formatBalanceAbsolute(m.hidden_at)}</td>
              </tr>)}</tbody>
            </table> : <div className="wc-note">{t("숨긴 사람이 없습니다.")}</div>}
          </section> : null}
          {settings ? (
            <table className="usage-table">
              <thead><tr><th>{t("이름 · 이메일")}</th>{roleTable ? <th>역할</th> : null}<th>그룹</th><th>할당 크레딧</th><th>이번 기간 사용</th><th>잔여 크레딧</th><th>{t("힉스필드")}</th></tr></thead>
              <tbody>
                {shownMembers.map((m) => (
                  <tr key={m.email} className={added.has(m.email) ? "wc-hf-added" : moved.has(m.email) ? "wc-hf-moved" : ""}>
                    <td>{m.name} <span className="credit-est">{m.email}</span>{added.has(m.email) ? <span className="wc-chip wc-hf-new">{t("새로")}</span> : null}</td>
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
                              {(close) => <RoleMenuBody roles={roles} close={close} onSave={(next) => void saveRoles(m.name, row!.uid as string, next, row!.projects[projectId] ?? null)} />}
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
                      {moved.has(m.email) && !added.has(m.email) ? <span className="wc-chip ok">{t("바뀜")}</span> : null}
                    </td>
                    <td className={m.group_id ? "" : "zero"}>{!m.group_id ? "—" : m.quota_effective == null ? "∞" : <><LimitMark group={groups.find((g) => g.id === m.group_id)} />{formatCredits(m.quota_effective)}</>}</td>
                    <td className={m.used_period ? "" : "zero"}>{formatCredits(m.used_period)}{peopleBasis ? null : <UsageBasis value={m.usage} short />}</td>
                    <td className={m.remaining != null && m.remaining < 0 ? "mtable-over" : m.remaining == null ? "zero" : ""}>{m.remaining == null ? null : <LimitMark group={groups.find((g) => g.id === m.group_id)} />}{formatCredits(m.remaining)}</td>
                    <td><span className={`wc-chip${["확인 전", "초대 대기"].includes(hfStatus(m)) ? " pend" : hfStatus(m) === "Owner" ? "" : " ok"}`}>{t(hfStatus(m))}</span></td>
                  </tr>
                ))}
                {!shownMembers.length ? <tr><td colSpan={roleTable ? 7 : 6} className="mtable-muted">{members.length ? "조건에 맞는 참가자가 없습니다." : "보고된 참가자가 없습니다."}</td></tr> : null}
              </tbody>
            </table>
          ) : <div className="wc-note">참가자 명단은 편집 권한(Manager)이 있어야 보입니다.</div>}
          <div className="wc-note">{t("'확인 전' = 그룹에는 넣었지만 그 사람의 앱이 아직 이 워크스페이스를 보고하지 않음 · 초과해도 막지 않고 경고만(실제 한도는 힉스필드)")}</div>
        </div>
      )}
      </div>

      {hf.review && hf.run && !editing ? <HfReviewDialog mode={hf.review} run={hf.run}
        close={() => hf.setReview(null)} apply={hf.apply} /> : null}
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
