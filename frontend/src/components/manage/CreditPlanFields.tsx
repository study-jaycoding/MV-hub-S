// 프로젝트 설정 창의 '크레딧 풀 · 그룹' 절 — 워크스페이스 단위 설정(월 충전·그룹 한도와 방식·멤버 배정).
// 힉스필드 관리 창(User Group)과 같은 흐름: 그룹 표 + "그룹 추가" → 그룹 창(이름·한도 없음 토글·인당 한도 |
// 멤버 목록·멤버 추가). 저장은 ProjectManagerPanel 이 프로젝트 저장 뒤 별도 PUT 으로(revision 낙관적 잠금 — 409).
// 초안 상태는 부모(다이얼로그 state)가 들고, 여기서는 초안만 바꾼다. 숫자 칸은 천 단위 구분으로 보여 준다.
import { useEffect, useRef, useState } from "react";
import { errorDetail, isHttpStatus, isRouteMissing } from "../../lib/http";
import { manageApi } from "../../lib/manageApi";
import { useModelDisplayName } from "../../lib/modelCatalog";
import { BUDGET_PERIOD_OPTIONS } from "../../lib/projectPlanning";
import { useModalFocus } from "../../lib/keyGate";
import { useEscapeClose } from "../../lib/useEscapeClose";
import { POLICY_EXEMPT_MODELS } from "../../lib/modelPolicyCore";
import { ALLOWED } from "../../lib/useModels";
import { UPSCALE_MODELS, upscaleModel } from "../../lib/upscaleModels";
import { formatCredits } from "../../lib/formatCredits";
import { CloseIcon, StepIcon } from "../common/ViewIcons";
import { LimitMark } from "./LimitMark";
import { useManageEditConflict } from "./useManageEditConflict";
import {
  draftFromSettings,
  draftMemberCount,
  formatThousands,
  mergeTopupsFromServer,
  acceptThousands,
  newDraftGroup,
  newGroupId,
  hasActiveBoost,
  periodSuffix,
  supportsTopupUse,
  stripThousands,
  TOPUP_DAY_OPTIONS,
  todayLocal,
  topupsOnlyBody,
  topupUseKey,
  validateTopup,
  type CreditPlanDraft,
  type CreditPlanMember,
  type DraftGroup,
  type DraftTopup,
  type LimitMode,
  type LimitPeriod,
} from "../../lib/creditPlan";

function n(value: number | null): string {
  return formatCredits(value, "∞");
}

function memberLabel(member: CreditPlanMember): string {
  return member.name || member.email.split("@")[0];
}

// 그룹 창의 '사용 모델' 후보 — 생성창 모델과 영상 수정 workflow. 기존 이미지 수정 전용 모델은 제외한다.
// 저장값은 job_type 문자열이라 여기 없는 옛·미래 id 도 알약으로는 보여 주고 그대로 보존한다.
const SELECTABLE_MODEL_GROUPS: { title: string; ids: readonly string[] }[] = [
  // 면제 모델(Seedream 5.0 Pro)은 그룹이 막을 수 없어 눌러도 소용없으니 고르는 칸에서 뺀다.
  { title: "이미지", ids: ALLOWED.image.filter((id) => !POLICY_EXEMPT_MODELS.has(id)) },
  { title: "영상", ids: [...ALLOWED.video, "draw_to_video"] },
  { title: "오디오", ids: [...ALLOWED.audio, "voice_change", "dubbing"] },
  // 크게 보기 [⤢ Upscale] 의 모델(생성창 목록 밖) — 제한 그룹에서도 체크하면 쓸 수 있게(Codex 설계 확인 P2-3)
  { title: "업스케일", ids: UPSCALE_MODELS.map((model) => model.id) },
];

// ── 그룹 창(힉스필드 "Add new group" 과 같은 두 칸 구성) ──────────────────────
export function GroupEditor({
  draft,
  group,
  onClose,
  onApply,
  busy = false,
  externalError = "",
}: {
  draft: CreditPlanDraft;
  group: DraftGroup; // 새 그룹이면 isNew=true 로 미리 만든 것
  onClose: () => void;
  onApply: (next: DraftGroup, memberEmails: string[]) => void;
  busy?: boolean;
  externalError?: string;
}) {
  const [name, setName] = useState(group.name);
  const [unlimited, setUnlimited] = useState(group.unlimited);
  const [limitInput, setLimitInput] = useState(group.limitInput);
  const [limitPeriod, setLimitPeriod] = useState<LimitPeriod>(group.limitPeriod);
  // 한도 방식(1인당·그룹 전체)은 용도를 아는 서버에서만 고르고 보낸다
  const modeSupported = supportsTopupUse(draft.baseline);
  const [limitMode, setLimitMode] = useState<LimitMode>(group.limitMode ?? "person");
  const endsBoost = !group.isNew && ((unlimited && !group.unlimited) || limitMode !== (group.limitMode ?? "person") || limitPeriod !== group.limitPeriod) && hasActiveBoost(draft.baseline, group.id);
  // 사용 모델(**허용 목록** — 체크한 것만 쓴다, 아무것도 없으면 제한 없음). 저장해야 서버에 간다.
  const [allowed, setAllowed] = useState<string[]>(group.allowedModels);
  const [pickingModels, setPickingModels] = useState(false);
  const catalogModelLabel = useModelDisplayName();
  const modelLabel = (id: string) => id === "draw_to_video" ? "영상 수정"
    : id === "voice_change" ? "보이스 체인지" : id === "dubbing" ? "번역(더빙)"
    // CLI 목록은 Topaz 셋을 모두 "Topaz" 로 불러 구분이 안 된다 — 업스케일 창의 이름 + 종류
    : upscaleModel(id) ? `${upscaleModel(id)!.label} (${upscaleModel(id)!.kind === "video" ? "영상" : "이미지"})` : catalogModelLabel(id);
  const toggleAllowed = (id: string) =>
    setAllowed((current) => (current.includes(id) ? current.filter((item) => item !== id) : [...current, id]));
  const [emails, setEmails] = useState<string[]>(
    () => draft.members.filter((member) => member.group_id === group.id).map((member) => member.email),
  );
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState("");
  const groupName = (id: string | null) => (id ? draft.groups.find((item) => item.id === id)?.name || "" : "");
  const assigned = emails
    .map((email) => draft.members.find((member) => member.email === email))
    .filter((member): member is CreditPlanMember => Boolean(member));
  const candidates = draft.members.filter((member) => !emails.includes(member.email));

  const save = () => {
    const trimmed = name.trim();
    if (!trimmed) {
      setError("그룹 이름을 입력하세요.");
      return;
    }
    if (draft.groups.some((item) => item.id !== group.id && item.name.trim() === trimmed)) {
      setError("같은 이름의 그룹이 이미 있습니다.");
      return;
    }
    if (!unlimited && !stripThousands(limitInput)) {
      setError("그룹 크레딧을 입력하거나 '한도 없음'을 켜세요.");
      return;
    }
    if (endsBoost && !window.confirm(`${trimmed} 그룹의 한도를 바꿀까요?\n이번 기간에 더한 추가 크레딧의 적용이 끝납니다.`)) return;
    onApply(
      { ...group, name: trimmed, unlimited, limitInput: stripThousands(limitInput), limitPeriod, ...(modeSupported ? { limitMode } : {}), allowedModels: allowed },
      emails,
    );
  };

  // 그룹 창은 프로젝트 설정·멤버 표 위에 뜬다 — 떠 있는 동안 Tab 은 이 창 안에서만 돈다(lib/keyGate '모달의 초점'). 처음 초점은 이름 칸 그대로.
  const modalRef = useRef<HTMLDivElement>(null);
  useModalFocus(modalRef);
  return (
    <div className="credit-modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div ref={modalRef} className="credit-modal" role="dialog" aria-label={group.isNew ? "그룹 추가" : "그룹 편집"}>
        <fieldset className="manage-group-fields" disabled={busy}>
        <div className="credit-modal-left">
          <h4>{group.isNew ? "그룹 추가" : "그룹 편집"}</h4>
          <label className="credit-modal-field">
            <span>그룹 이름</span>
            <input
              className="settings-input"
              value={name}
              placeholder="예: Producer"
              autoFocus
              onChange={(event) => { setName(event.target.value); setError(""); }}
              onKeyDown={(event) => { if (event.key === "Enter") save(); }}
            />
          </label>
          <label className="credit-modal-toggle">
            <span>한도 없음</span>
            <input type="checkbox" className="credit-switch" checked={unlimited} onChange={(event) => { setUnlimited(event.target.checked); setError(""); }} />
          </label>
          {!unlimited && modeSupported ? (
            <div className="credit-modal-field" role="radiogroup" aria-label="한도 방식">
              <span>한도 방식</span>
              <div className="credit-mode-pick">
                {([["person", "1인당", "한 사람마다 이만큼"], ["group", "그룹 전체", "모두 합쳐 이만큼"]] as const).map(([mode, label, hint]) => (
                  <label key={mode} className={limitMode === mode ? "on" : ""}>
                    <input type="radio" name="credit-limit-mode" checked={limitMode === mode} onChange={() => setLimitMode(mode)} />
                    <b>{label}</b><small>{hint}</small>
                  </label>
                ))}
              </div>
            </div>
          ) : null}
          {!unlimited ? (
            <label className="credit-modal-field">
              <span>그룹 크레딧</span>
              <div className="manage-budget-limit">
                <input
                  type="text"
                  inputMode="numeric"
                  value={formatThousands(limitInput)}
                  placeholder="예: 5,000"
                  maxLength={11}
                  onChange={(event) => { const next = acceptThousands(event.target.value); if (next !== null) { setLimitInput(next); setError(""); } }}
                />
                <em>크레딧</em>
                <select
                  value={limitPeriod}
                  aria-label="기간"
                  title={`${modeSupported && limitMode === "group" ? "그룹이 모두 합쳐" : "한 사람이"} 이 기간마다 쓸 수 있는 양입니다. 기간이 바뀌면 새로 시작합니다(이월 없음).`}
                  onChange={(event) => setLimitPeriod(event.target.value as LimitPeriod)}
                >
                  {BUDGET_PERIOD_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>{option.label}</option>
                  ))}
                </select>
              </div>
            </label>
          ) : null}
          {endsBoost ? <small className="credit-allow-empty" role="status">저장하면 이번 기간에 더한 추가 크레딧의 적용이 끝납니다.</small> : null}
          <div className="credit-modal-field credit-allow">
            <div className="credit-allow-head">
              <span>허용 모델</span>
              <button
                type="button"
                className={"credit-pill" + (pickingModels ? " solid" : "")}
                onClick={() => setPickingModels((current) => !current)}
              >
                {pickingModels ? "완료" : <><StepIcon plus size={10} />고르기</>}
              </button>
            </div>
            {allowed.length ? (
              <>
                <div className="credit-allow-chips">
                  {allowed.map((id) => (
                    <span className="credit-chip" key={id} title={id}>
                      {modelLabel(id)}
                      <button type="button" aria-label={`${modelLabel(id)} 빼기`} onClick={() => toggleAllowed(id)}><CloseIcon size={10} /></button>
                    </span>
                  ))}
                </div>
                <small className="credit-allow-empty">이 {allowed.length}개만 쓸 수 있습니다 — 나머지는 참가자의 생성 창·캔버스 모델 선택 목록에서 빠집니다.</small>
              </>
            ) : (
              <small className="credit-allow-empty">제한 없음 — 이 그룹 참가자는 모든 모델을 씁니다. 특정 모델만 쓰게 하려면 아래에서 체크하세요.</small>
            )}
            {pickingModels ? (
              <div className="credit-allow-pick" role="group" aria-label="쓸 수 있는 모델 고르기">
                {SELECTABLE_MODEL_GROUPS.map((section) => (
                  <div key={section.title}>
                    <div className="credit-allow-group">{section.title}</div>
                    {section.ids.map((id) => (
                      <label className="credit-allow-row" key={id}>
                        <span>{modelLabel(id)}</span>
                        <input type="checkbox" checked={allowed.includes(id)} onChange={() => toggleAllowed(id)} />
                      </label>
                    ))}
                  </div>
                ))}
              </div>
            ) : null}
          </div>
          {error || externalError ? <div className="login-error">{error || externalError}</div> : null}
          {/* 삭제는 그룹 표의 휴지통에서 한다(Jay 2026-09-11) — 편집 창에서는 저장·닫기만. */}
          <div className="credit-modal-actions">
            <button type="button" className="admin-confirm-yes" onClick={save} disabled={busy}>{busy ? "저장 중" : "저장"}</button>
            <button type="button" className="credit-modal-delete" onClick={onClose} disabled={busy}>닫기</button>
          </div>
        </div>
        <div className="credit-modal-right">
          {/* 머리줄 = [멤버 N] … [+ 멤버 추가] [×] — 닫기 X 를 줄 안에 넣어 아래 멤버들의 × 와 세로로 맞춘다(Jay). */}
          <div className="credit-modal-members-head">
            <span>참가자 {assigned.length}</span>
            <div className="credit-modal-head-right">
              {!picking && candidates.length ? (
                <button type="button" className="credit-pill" onClick={() => setPicking(true)}><StepIcon plus size={10} />참가자 추가</button>
              ) : null}
              <button type="button" className="credit-modal-close" aria-label="닫기" onClick={onClose} disabled={busy}><CloseIcon size={12} /></button>
            </div>
          </div>
          {picking ? (
            <div className="credit-pick">
              <div className="credit-pick-head">
                <span>추가할 참가자를 고르세요 — 다른 그룹에 있으면 옮겨집니다</span>
                <button type="button" className="credit-pill" onClick={() => setPicking(false)}>완료</button>
              </div>
              {candidates.map((member) => (
                <button
                  type="button"
                  key={member.email}
                  className={`credit-pick-row${member.is_available ? "" : " off"}`}
                  onClick={() => setEmails((current) => [...current, member.email])}
                >
                  <strong>{memberLabel(member)}</strong>
                  <small>
                    {member.email}
                    {member.group_id && member.group_id !== group.id ? ` · 지금 ${groupName(member.group_id)}` : ""}
                    {member.is_available ? "" : " · 확인 전"}
                  </small>
                </button>
              ))}
              {!candidates.length ? <div className="admin-empty">추가할 참가자가 없습니다.</div> : null}
            </div>
          ) : assigned.length ? (
            <div className="credit-modal-members">
              {assigned.map((member) => (
                <div className={`credit-modal-member${member.is_available ? "" : " off"}`} key={member.email}>
                  <span>
                    <strong>{memberLabel(member)}</strong>
                    <small>{member.email}{member.is_available ? "" : " · 확인 전"}</small>
                  </span>
                  <button type="button" aria-label="그룹에서 빼기" onClick={() => setEmails((current) => current.filter((email) => email !== member.email))}><CloseIcon size={12} /></button>
                </div>
              ))}
            </div>
          ) : (
            <div className="credit-modal-empty">
              <div className="credit-modal-empty-icon" aria-hidden="true">👥</div>
              <strong>아직 참가자가 없습니다</strong>
              <small>참가자를 추가해 이 그룹에 배정하세요</small>
              {candidates.length ? <button type="button" className="credit-pill solid" onClick={() => setPicking(true)}>참가자 추가</button> : null}
            </div>
          )}
        </div>
        </fieldset>
      </div>
    </div>
  );
}

// ── 절 본체 ───────────────────────────────────────────────────────────────
export function CreditPlanFields({
  workspaceId,
  draft,
  onChange,
  onBusyChange,
  disabled = false,
}: {
  workspaceId: string;
  draft: CreditPlanDraft | null;
  onChange: (draft: CreditPlanDraft | null) => void;
  onBusyChange?: (busy: boolean) => void;
  disabled?: boolean;
}) {
  const conflict = useManageEditConflict();
  const [status, setStatus] = useState<"idle" | "loading" | "unsupported" | "error">("idle");
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<DraftGroup | null>(null);
  // 그룹 삭제 확인 — 브라우저 기본 창 대신 우리 디자인 확인창(이름을 보여 주고 묻는다).
  const [deleting, setDeleting] = useState<DraftGroup | null>(null);
  // 그룹 창·삭제 확인의 Esc 는 여기서 먼저 소비한다 — 흘려 보내면 바깥 프로젝트 대화상자가 닫혀 입력이 사라진다.
  useEscapeClose(() => (deleting ? setDeleting(null) : setEditing(null)), !!(deleting || editing) && !conflict.active, true, true);
  const deleteRef = useRef<HTMLDivElement>(null);
  useModalFocus(deleteRef, !!deleting); // 삭제 확인 창 — 초점을 창 안에 둔다(그룹 창은 GroupEditor 가 스스로 올린다)
  const [topupBusy, setTopupBusy] = useState("");
  const [topupError, setTopupError] = useState("");
  const loaded = draft && draft.loadedFor === workspaceId;

  useEffect(() => {
    if (!workspaceId || loaded) return;
    let active = true;
    setStatus("loading");
    manageApi.creditPlanSettings(workspaceId)
      .then((settings) => {
        if (!active) return;
        onChange(draftFromSettings(settings));
        setStatus("idle");
      })
      .catch((reason) => {
        if (!active) return;
        if (isRouteMissing(reason) || isHttpStatus(reason, 403)) {
          setStatus("unsupported"); // 구서버 또는 권한 없음 — 절을 접는다
          onChange(null);
          return;
        }
        setStatus("error");
        setError(String(reason).replace(/^Error:\s*/, ""));
      });
    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId, loaded]);

  if (!workspaceId || status === "unsupported") return null;

  const update = (patch: Partial<CreditPlanDraft>) => {
    if (!draft) return;
    onChange({ ...draft, ...patch, dirty: true });
  };
  const applyGroup = (next: DraftGroup, memberEmails: string[]) => {
    if (!draft) return;
    const exists = draft.groups.some((group) => group.id === next.id);
    update({
      groups: exists ? draft.groups.map((group) => (group.id === next.id ? next : group)) : [...draft.groups, next],
      members: draft.members.map((member) => {
        if (memberEmails.includes(member.email)) return { ...member, group_id: next.id };
        if (member.group_id === next.id) return { ...member, group_id: null };
        return member;
      }),
    });
    setEditing(null);
  };
  const deleteGroup = (id: string) => {
    if (!draft) return;
    update({
      groups: draft.groups.filter((group) => group.id !== id),
      members: draft.members.map((member) => (member.group_id === id ? { ...member, group_id: null } : member)),
    });
    setEditing(null);
  };
  const startNew = () => setEditing(newDraftGroup());
  const updateTopup = (id: string, patch: Partial<DraftTopup>) => {
    if (!draft) return;
    update({ topups: draft.topups.map((topup) => (topup.id === id ? { ...topup, ...patch } : topup)) });
  };
  const addTopup = () => {
    if (!draft) return;
    update({ topups: [{ id: newGroupId(), day: todayLocal(), creditsInput: "", note: "" }, ...draft.topups] });
  };
  // 줄 단위 저장·삭제 — 이 줄이 반영된 충전 기록 전체를 바로 서버에 쓴다(그룹 초안은 안 보냄). 성공하면 revision·기록을 서버값으로.
  const saveTopups = async (rowId: string, nextTopups: DraftTopup[]) => {
    if (!draft || topupBusy || disabled) return;
    const invalid = nextTopups.map(validateTopup).find(Boolean);
    if (invalid) {
      setTopupError(invalid);
      return;
    }
    setTopupBusy(rowId);
    onBusyChange?.(true);
    setTopupError("");
    try {
      const baseline = draft.topupBaseline ?? draft.baseline;
      if (!baseline) throw new Error("편집 시작값이 없습니다. 입력은 유지됩니다.");
      const body = topupsOnlyBody(draft, nextTopups);
      body.note = baseline.plan.note;
      const saved = await conflict.saveCredit(workspaceId, baseline, body);
      onChange(mergeTopupsFromServer(draft, saved));
    } catch (reason) {
      setTopupError(isHttpStatus(reason, 409)
        ? `저장하지 못했습니다. 입력은 유지했습니다. ${errorDetail(reason)}`
        : `저장하지 못했습니다. ${String(reason).replace(/^Error:\s*/, "")}`);
    } finally {
      setTopupBusy("");
      onBusyChange?.(false);
    }
  };
  const unassigned = draft ? draft.members.filter((member) => member.is_available && !member.group_id).length : 0;

  return (
    <section className="project-settings-section credit-plan-fields">
      {conflict.dialog}
      <fieldset className="manage-edit-fields" disabled={!!topupBusy || disabled}>
      <h5>
        크레딧 풀 · 그룹
        <small> 워크스페이스 단위 · 힉스필드 User Group 과 이름을 맞춰 두세요 · 한도 강제는 힉스필드가 합니다</small>
      </h5>
      {status === "loading" && !loaded ? <div className="admin-empty">크레딧 설정 불러오는 중</div> : null}
      {status === "error" ? <div className="login-error">크레딧 설정을 불러오지 못했습니다. {error}</div> : null}
      {loaded && draft ? (
        <>
          {/* 월 충전은 위 '예산 한도(매월)'가 곧 그 값이라 여기선 다시 보여주지 않는다(Jay). 대시보드 풀 카드가 파생값을 보여 준다. */}
          <label className="manage-field">
            <span>충전일</span>
            <div className="manage-budget-limit credit-topup-day">
              <em>매월</em>
              <select
                value={draft.topupDay === Number(todayLocal().slice(8, 10)) ? "today" : draft.topupDay}
                aria-label="매월 충전일"
                title="힉스필드가 이 워크스페이스에 크레딧을 넣는 날 — 이날부터 다음 충전일 전날까지를 한 기간으로 셉니다. 없는 날짜는 월말을 씁니다."
                onChange={(event) => update({ topupDay: event.target.value === "today" ? Number(todayLocal().slice(8, 10)) : Number(event.target.value) })}
              >
                <option value="today">오늘</option>
                {TOPUP_DAY_OPTIONS.map((day) => (
                  <option key={day} value={day}>{day}일</option>
                ))}
              </select>
            </div>
          </label>
          <div className="credit-topup-editor">
            <div className="credit-plan-table-head">
              <span>추가 크레딧 {draft.topups.length ? `· ${draft.topups.length}건` : ""}</span>
              <button type="button" className="credit-group-add" onClick={addTopup}>+ 추가</button>
            </div>
            {draft.topups.map((topup) => {
              // 그룹·사람에게 나눈 기록의 금액·삭제는 관리 표에서만 — 서버도 이 창의 전체 저장으로는 받지 않는다
              const shared = topupUseKey((draft.topupBaseline ?? draft.baseline)?.topups.find((item) => item.id === topup.id)?.use) !== "workspace";
              const sharedHint = "그룹·사람에게 나눈 기록입니다 — 금액과 삭제는 관리 표의 크레딧 관리에서 해 주세요";
              return (
              <div className="credit-topup-row" key={topup.id}>
                <input type="date" value={topup.day} aria-label="추가 크레딧 날짜" onChange={(event) => updateTopup(topup.id, { day: event.target.value })} />
                <input
                  className="settings-input"
                  type="text"
                  inputMode="numeric"
                  value={formatThousands(topup.creditsInput)}
                  placeholder="크레딧"
                  aria-label="추가 크레딧"
                  disabled={shared}
                  title={shared ? sharedHint : undefined}
                  onChange={(event) => { const next = acceptThousands(event.target.value); if (next !== null) updateTopup(topup.id, { creditsInput: next }); }}
                />
                <input className="settings-input" value={topup.note} placeholder="메모 (선택)" aria-label="메모" onChange={(event) => updateTopup(topup.id, { note: event.target.value })} />
                <button
                  type="button"
                  className="credit-topup-save"
                  disabled={topupBusy === topup.id}
                  title="이 줄을 바로 저장"
                  onClick={() => saveTopups(topup.id, draft.topups)}
                >
                  {topupBusy === topup.id ? "저장 중" : "저장"}
                </button>
                <button
                  type="button"
                  className="credit-topup-remove"
                  disabled={shared || topupBusy === topup.id}
                  title={shared ? sharedHint : "이 기록을 바로 삭제"}
                  onClick={() => {
                    if (!window.confirm(`${topup.day} 추가 크레딧 기록을 삭제할까요?`)) return;
                    void saveTopups(topup.id, draft.topups.filter((item) => item.id !== topup.id));
                  }}
                >
                  삭제
                </button>
              </div>
              );
            })}
            {topupError ? <div className="login-error">{topupError}</div> : null}
          </div>
          <div className="credit-plan-table-head">
            <span>그룹 {draft.groups.length}{unassigned ? ` · 그룹 없음 ${unassigned}명` : ""}</span>
            <button type="button" className="credit-group-add" onClick={startNew}>+ 그룹 추가</button>
          </div>
          {draft.groups.length ? (
            <table className="credit-plan-table">
              <thead><tr><th>그룹</th><th>그룹 크레딧</th><th>인원</th><th title="할당 크레딧 합계 − 이번 기간 사용(이월 없음)">남음</th><th aria-label="삭제" /></tr></thead>
              <tbody>
                {draft.groups.map((group) => (
                  <tr key={group.id} onClick={() => setEditing(group)} title="클릭하면 그룹 창이 열립니다">
                    <td>
                      <b>{group.name}</b>{group.isNew ? <small> 저장 전</small> : null}
                      {group.allowedModels.length ? (
                        <small className="credit-allow-badge" title={group.allowedModels.join(", ")}> · 모델 {group.allowedModels.length}개만</small>
                      ) : null}
                    </td>
                    <td>{group.unlimited ? "∞" : <><LimitMark group={{ limit_mode: group.limitMode, monthly_limit: 0 }} />{`${formatThousands(group.limitInput)} ${periodSuffix(group.limitPeriod)}`}</>}</td>
                    <td>{draftMemberCount(draft, group.id)}</td>
                    <td>{group.isNew ? "저장 후 계산" : n(group.remaining)}</td>
                    <td className="credit-plan-del-cell">
                      <button
                        type="button"
                        className="credit-plan-del"
                        aria-label={`${group.name} 그룹 삭제`}
                        title="이 그룹 삭제"
                        onClick={(event) => {
                          event.stopPropagation(); // 줄 클릭(그룹 창 열기)과 겹치지 않게
                          setDeleting(group);
                        }}
                      >
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M3 6h18" />
                          <path d="M8 6V4h8v2" />
                          <path d="M19 6l-1 14H6L5 6" />
                          <path d="M10 11v6M14 11v6" />
                        </svg>
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : null}
          {editing ? (
            <GroupEditor
              draft={draft}
              group={editing}
              onClose={() => setEditing(null)}
              onApply={applyGroup}
            />
          ) : null}
          {deleting ? (
            <div className="admin-confirm-backdrop" onMouseDown={() => setDeleting(null)}>
              <div ref={deleteRef} className="admin-confirm" onMouseDown={(event) => event.stopPropagation()}>
                <p className="admin-confirm-q">
                  <b>{deleting.name}</b> 그룹을 삭제하시겠습니까?
                  <br />
                  <small>이 그룹에 배정된 참가자 {draftMemberCount(draft, deleting.id)}명의 배정도 함께 풀립니다.</small>
                </p>
                <div className="admin-confirm-actions">
                  <button
                    type="button"
                    className="admin-confirm-yes"
                    onClick={() => {
                      deleteGroup(deleting.id);
                      setDeleting(null);
                    }}
                  >
                    삭제
                  </button>
                  <button type="button" className="admin-confirm-no" onClick={() => setDeleting(null)}>
                    취소
                  </button>
                </div>
              </div>
            </div>
          ) : null}
        </>
      ) : null}
      </fieldset>
    </section>
  );
}
