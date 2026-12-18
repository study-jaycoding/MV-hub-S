import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "../../api";
import { captureSubmissionScope } from "../../app/operationContext";
import { sharedCostEstimate } from "../../lib/useModels";
import { useEscapeClose } from "../../lib/useEscapeClose";
import { useOutsideMouseDown } from "../../lib/useOutsideMouseDown";
import { ProjectAssignMenu } from "../ProjectAssignMenu";
import { CompareIcon, GridIcon } from "../common/ViewIcons";
import { downloadItemsForGenerations, type DownloadMode } from "../../lib/download";
import { useT } from "../../lib/i18n";
import { APP_EVENTS } from "../../lib/appEvents";
import type { GradeMode } from "../../lib/gradeStep";
import type { Generation, Project } from "../../types";
import { canFinishDraft, draftRule, isDraftGeneration, normalizeSeedanceDraftParams, summarizeDraftChildren, type DraftResolution } from "../../lib/seedanceDraft";

type AssignHandlers = {
  projects: Project[];
  onAssign: (projectId: string | null, folderPath?: string | null) => void;
};

type DraftHandlers = {
  onFinishDraft?: (generation: Generation, resolution: DraftResolution) => void;
  draftBusy?: (resolution: DraftResolution) => boolean | "uncertain";
  draftContextKey?: string;
  draftRevision?: number;
};

function DraftFinishButton({ selected, draftContextKey, ...handlers }: { selected: Generation[] } & DraftHandlers) {
  if (!handlers.onFinishDraft || selected.length !== 1 || !isDraftGeneration(selected[0])) return null;
  const generation = selected[0];
  return <DraftFinishPicker key={JSON.stringify([generation.id, generation.job_id, generation.model, draftContextKey])} generation={generation} {...handlers} />;
}

function DraftFinishPicker({ generation, onFinishDraft, draftBusy, draftRevision }: { generation: Generation } & DraftHandlers) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [costs, setCosts] = useState<Partial<Record<DraftResolution, number>>>({});
  const [summary, setSummary] = useState<ReturnType<typeof summarizeDraftChildren> | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const focusedOptionRef = useRef<HTMLButtonElement | null>(null);
  const menuId = useId();
  const [placement, setPlacement] = useState({ left: 0, bottom: 0, maxHeight: 360 });
  const model = generation.model!;
  const rule = draftRule(model)!; // DraftFinishButton에서 지원 모델만 통과한다.
  const busy1080 = draftBusy?.("1080p") ?? false;
  const busy4k = rule.finishes.includes("4k") && (draftBusy?.("4k") ?? false);
  const optionsKey = JSON.stringify(generation.params || {});
  useEffect(() => {
    let active = true;
    const scope = captureSubmissionScope({ scope: generation.workspace_scope || "unknown", id: generation.workspace_id, name: null });
    if (rule.quoteWithJob && !generation.job_id?.trim()) return;
    for (const resolution of rule.finishes) {
      const opts = normalizeSeedanceDraftParams(model, { ...JSON.parse(optionsKey), resolution });
      // Seedance는 기존 길이별 견적을 유지한다. Kling은 원본을 지정한 완성 견적만 쓴다.
      if (rule.quoteWithJob) {
        for (const key of rule.omit) delete opts[key];
        opts.draft = false;
        opts.draft_job_id = generation.job_id;
      }
      void sharedCostEstimate(model, opts).then((value) => {
        if (active && scope.isCurrent!()) setCosts((previous) => ({ ...previous, [resolution]: value.credits }));
      }).catch(() => {
        if (active && scope.isCurrent!()) setCosts(previous => ({ ...previous, [resolution]: undefined }));
      });
    }
    return () => { active = false; };
  }, [model, rule, optionsKey, generation.job_id, generation.workspace_scope, generation.workspace_id]);
  useEffect(() => {
    if (!open) return;
    let active = true;
    const scope = captureSubmissionScope({ scope: generation.workspace_scope || "unknown", id: generation.workspace_id, name: null });
    void api.history(generation.id).then((history) => {
      if (active && scope.isCurrent!()) setSummary(summarizeDraftChildren(generation.job_id!, history.children, model));
    }).catch(() => {});
    return () => { active = false; };
  }, [open, model, generation.id, generation.job_id, generation.workspace_scope, generation.workspace_id, busy1080, busy4k, draftRevision]);
  useLayoutEffect(() => {
    if (!open) return;
    const position = () => {
      const rect = buttonRef.current?.getBoundingClientRect();
      if (rect) setPlacement({ left: Math.max(8, Math.min(rect.left, window.innerWidth - 328)),
        bottom: window.innerHeight - rect.top + 8, maxHeight: Math.max(0, rect.top - 16) });
    };
    position();
    (menuRef.current?.querySelector<HTMLButtonElement>(".draft-finish-1080p:not(:disabled)")
      ?? menuRef.current)?.focus();
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    return () => { window.removeEventListener("resize", position); window.removeEventListener("scroll", position, true); };
  }, [open]);
  useLayoutEffect(() => {
    if (!open) { focusedOptionRef.current = null; return; }
    const focused = focusedOptionRef.current;
    // Enter 반복으로 다른 화질까지 제출되지 않게 창 자체로 옮긴다.
    if (focused?.disabled && (document.activeElement === focused || document.activeElement === document.body)) {
      menuRef.current?.focus();
    }
  }, [open, summary, busy1080, busy4k, generation]);
  useOutsideMouseDown(buttonRef, () => setOpen(false), open, menuRef, true);
  useEscapeClose(() => { setOpen(false); buttonRef.current?.focus(); }, open, true, true);
  const credit = (resolution: DraftResolution) => `✦${costs[resolution] ?? ""}`;
  const counts = summary ? rule.finishes.filter((resolution) => summary.done[resolution] > 0)
    .map((resolution) => `${resolution === "4k" ? "4K" : resolution} ${summary.done[resolution]}`).join(" · ") : "";
  return <>
    <button ref={buttonRef} type="button" className="sb-draft" disabled={!canFinishDraft(generation)}
      aria-expanded={open} aria-controls={menuId} aria-haspopup="dialog"
      onClick={() => setOpen((previous) => !previous)}>
      Draft 1080p {credit("1080p")} ⌃
    </button>
    {open && createPortal(<div ref={menuRef} id={menuId} className="draft-finish-menu" role="dialog" tabIndex={-1} aria-label={t("Draft 완성 화질")}
      style={{ position: "fixed", ...placement }}>
      <p>{t("{seconds}초 · Higgsfield 견적").replace("{seconds}", String(generation.params?.duration ?? "—"))}<br />
        {t("누를 때마다 새로 생성하며 크레딧이 듭니다")}
        {counts && <><br />{t("이 드래프트로 만든 것")}: {counts}</>}
      </p>
      {summary?.expired && <p role="status">{t("드래프트 만료 · 새 드래프트를 만드세요")}</p>}
      {[...rule.finishes].reverse().map((resolution) => {
        const busy = resolution === "4k" ? busy4k : busy1080;
        const inProgress = busy === true || (busy !== "uncertain" && summary?.pending[resolution]);
        const disabled = !canFinishDraft(generation) || summary?.expired || inProgress;
        return <button key={resolution} type="button" className={`draft-finish-option draft-finish-${resolution}`}
          onFocus={(event) => { focusedOptionRef.current = event.currentTarget; }}
          // 막대 단추에서 Enter 를 누른 채 창이 열리면 반복 입력이 이 단추로 와 유료 생성이 된다 — 누름 키(Enter·Space)의 반복만 막고 Tab 반복 이동은 둔다.
          onKeyDown={(event) => { if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault(); }}
          disabled={!!disabled} aria-busy={busy === true} onClick={() => { onFinishDraft?.(generation, resolution); }}>
          {t("{resolution}로 생성").replace("{resolution}", resolution === "4k" ? "4K" : resolution)} {credit(resolution)}
          {busy === "uncertain" && <span> · {t("접수 재확인")}</span>}
          {inProgress && !summary?.expired && <span> · {t("진행·확인 중")}</span>}
        </button>;
      })}
    </div>, document.body)}
  </>;
}

// ⤓ 다운로드 — 받을 것이 2개 이상이면 단추 위 작은 창에서 Files(하나씩) / ZIP(한 파일)을 고른다(Jay 12-14 시안 v4).
//  위 줄 = 종류별 개수 + 못 받는 카드 수. 지난번에 쓴 쪽이 라임·처음 초점(Enter = 그쪽). 0~1개면 묻지 않고 지금처럼 바로 받는다.
const DOWNLOAD_MODE_KEY = "mvhub.multiDownloadMode";
const KIND_ICON = {
  image: <svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2" /><circle cx="9" cy="10" r="2" /><path d="M21 16l-5-5-9 9" /></svg>,
  video: <svg viewBox="0 0 24 24"><rect x="3" y="5" width="14" height="14" rx="2" /><path d="M17 10l4-2v8l-4-2z" /></svg>,
  audio: <svg viewBox="0 0 24 24"><path d="M9 18V5l12-2v13" /><circle cx="6" cy="18" r="3" /><circle cx="18" cy="16" r="3" /></svg>,
};
const KIND_LABEL = { image: "이미지", video: "영상", audio: "오디오" } as const;

function DownloadButton({ selected, onDownload }: {
  selected: Generation[];
  onDownload: (selected: Generation[], mode?: DownloadMode) => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [placement, setPlacement] = useState({ left: 0, bottom: 0 });
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  // 고른 것이 바뀔 때만 다시 센다 — 막대가 다시 그려질 때마다 수천 장 목록을 만들지 않게(묶음 리뷰 R11)
  const { items, kinds } = useMemo(() => {
    const kinds = { image: 0, video: 0, audio: 0 };
    for (const g of selected) {
      const type = g.assets?.[0]?.type;
      if (type === "image" || type === "video" || type === "audio") kinds[type]++;
    }
    return { items: downloadItemsForGenerations(selected), kinds };
  }, [selected]);
  const skipped = selected.length - items.length;
  let last: DownloadMode = "files";
  try { if (localStorage.getItem(DOWNLOAD_MODE_KEY) === "zip") last = "zip"; } catch { /* 저장소를 못 쓰면 Files */ }
  useLayoutEffect(() => {
    if (!open) return;
    const position = () => {
      const rect = buttonRef.current?.getBoundingClientRect();
      if (rect) setPlacement({ left: Math.max(120, Math.min(rect.left + rect.width / 2, window.innerWidth - 120)), bottom: window.innerHeight - rect.top + 8 });
    };
    position();
    menuRef.current?.querySelector<HTMLButtonElement>(".dl-pick-act.last")?.focus();
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    return () => { window.removeEventListener("resize", position); window.removeEventListener("scroll", position, true); };
  }, [open]);
  useOutsideMouseDown(buttonRef, () => setOpen(false), open, menuRef, true);
  useEscapeClose(() => { setOpen(false); buttonRef.current?.focus(); }, open, true, true);
  const pick = (mode: DownloadMode) => {
    try { localStorage.setItem(DOWNLOAD_MODE_KEY, mode); } catch { /* 기억 못 해도 받기는 한다 */ }
    setOpen(false);
    onDownload(selected, mode);
  };
  const asks = items.length > 1;
  return <>
    <button ref={buttonRef} onClick={() => (asks ? setOpen((previous) => !previous) : onDownload(selected))}
      title={t("선택한 결과물 일괄 다운로드(레퍼런스 이름으로 저장)")}
      aria-haspopup={asks ? "dialog" : undefined} aria-expanded={asks ? open : undefined} aria-controls={open ? menuId : undefined}>
      ⤓ {t("다운로드")}
    </button>
    {open && createPortal(<div ref={menuRef} id={menuId} className="dl-pick" role="dialog" aria-label={t("다운로드 방식")}
      style={{ position: "fixed", ...placement }}>
      <div className="dl-pick-hd">
        {(["image", "video", "audio"] as const).filter((kind) => kinds[kind]).map((kind, index) => <span key={kind} className="dl-pick-kind">
          {index > 0 && <i className="dl-pick-dot" />}{KIND_ICON[kind]}{t(KIND_LABEL[kind])} {kinds[kind]}
        </span>)}
        <span>{t("받기")}</span>
        {skipped > 0 && <><i className="dl-pick-dot" /><span>{t("{count}개 제외").replace("{count}", String(skipped))}</span></>}
      </div>
      <div className="dl-pick-acts">
        <button type="button" className={`dl-pick-act${last === "files" ? " last" : ""}`} onClick={() => pick("files")}><GridIcon />Files</button>
        <button type="button" className={`dl-pick-act${last === "zip" ? " last" : ""}`} onClick={() => pick("zip")}>
          <svg viewBox="0 0 24 24"><path d="M5 3h10l4 4v14H5z" /><path d="M11 3v2M11 7v2M11 11v2" /><rect x="9.5" y="14" width="3" height="4" rx=".6" /></svg>ZIP
        </button>
      </div>
    </div>, document.body)}
  </>;
}

// [⤢ Upscale](Jay 11-20 '리졸브 보내기 옆에') — 완료된 이미지·영상 한 개를 골랐을 때만(비교가 2개부터 보이는 것과 같은 규칙).
//  크게 보기의 단추와 같은 upscale 이벤트 — 캔버스에서 고른 것이면 그 카드(target)를 실어 결과가 그 카드에 쌓인다.
export type UpscaleTargetOf = (generation: Generation) => { sceneId: string; cardId: string } | undefined;

function UpscaleButton({ selected, targetOf }: { selected: Generation[]; targetOf?: UpscaleTargetOf }) {
  const t = useT();
  const generation = selected.length === 1 ? selected[0] : null;
  const kind = generation?.assets?.[0]?.type;
  if (!generation || generation.deleted || generation.status !== "done" || (kind !== "image" && kind !== "video")) return null;
  return (
    <button
      className="sb-upscale"
      title={t("고른 결과를 더 큰 크기로 업스케일 — 결과는 새 카드")}
      onClick={() => window.dispatchEvent(new CustomEvent(APP_EVENTS.upscale, {
        detail: { genId: generation.id, mode: kind, ...targetOf?.(generation) },
      }))}
    >
      ⤢ Upscale
    </button>
  );
}

export function BoardSelectionActionBar({
  selected,
  upscaleTarget,
  projects,
  onShare,
  onDownload,
  onCompare,
  onAssign,
  onDelete,
  onResolveTransfer,
  onResolveRetry,
  resolveRetryProjectName,
  resolveTransferBusy,
  resolveTransferPendingCount,
  onFinishDraft,
  draftBusy,
  draftContextKey,
  draftRevision,
}: {
  selected: Generation[];
  upscaleTarget?: UpscaleTargetOf; // 캔버스에서 고른 것 — 업스케일 결과를 쌓을 카드
  onShare: (selected: Generation[]) => void;
  onDownload: (selected: Generation[], mode?: DownloadMode) => void;
  onCompare: (selected: Generation[]) => void;
  onDelete: (selected: Generation[]) => void;
  // Resolve 전송 — 넘긴 곳(캔버스 선택바)에서만 버튼 노출. 라이브러리 바와 동일 동작.
  onResolveTransfer?: (selected: Generation[]) => void;
  onResolveRetry?: (() => void) | null;
  resolveRetryProjectName?: string;
  resolveTransferBusy?: boolean;
  resolveTransferPendingCount?: number;
} & AssignHandlers & DraftHandlers) {
  const t = useT();
  if (!selected.length) return null;

  return (
    <div className="select-bar">
      <span className="sb-count">
        {selected.length}
        {t("개 선택")}
      </span>
      <DraftFinishButton selected={selected} onFinishDraft={onFinishDraft} draftBusy={draftBusy} draftContextKey={draftContextKey} draftRevision={draftRevision} />
      <button onClick={() => onShare(selected)}>{t("↗ 팀 공유")}</button>
      <DownloadButton selected={selected} onDownload={onDownload} />
      {onResolveTransfer && (
        <button
          className="sb-resolve"
          aria-busy={resolveTransferBusy}
          onClick={() => onResolveTransfer(selected)}
          title={
            resolveTransferBusy
              ? t("Resolve 작업 {count}건 처리 중 · 선택 항목을 대기열에 추가").replace("{count}", String(resolveTransferPendingCount ?? 0))
              : t("선택한 완료본을 프로젝트의 Render 폴더 구조로 저장하고 Resolve로 가져오기")
          }
        >
          {resolveTransferBusy
            ? `${t("◆ Resolve에 추가")} (${resolveTransferPendingCount ?? 0})`
            : t("◆ Resolve 보내기")}
        </button>
      )}
      {onResolveRetry && (
        <button
          className="sb-resolve"
          onClick={onResolveRetry}
          title={t("이미 준비된 원본을 다시 복사하지 않고 {project}에 가져오기").replace("{project}", resolveRetryProjectName || t("예정된 Resolve 프로젝트"))}
        >
          ↻ {t("준비 원본 다시 가져오기")}
        </button>
      )}
      <UpscaleButton selected={selected} targetOf={upscaleTarget} />
      {selected.length >= 2 && (
        <button
          className="cmp-open-btn"
          onClick={() => onCompare(selected)}
          title={t("선택한 결과물들을 나란히 비교(프롬프트·파라미터 차이 색칠)")}
        >
          <CompareIcon />{t("비교")}
        </button>
      )}
      <ProjectAssignMenu projects={projects} onAssign={onAssign} />
      <button className="sb-del" onClick={() => onDelete(selected)} title={t("휴지통으로 보내기")}>
        🗑 {t("삭제")}
      </button>
    </div>
  );
}

export function LibrarySelectionActionBar({
  selectedCount,
  selectedGenerations,
  projects,
  onShare,
  onGradeStep,
  onDownload,
  onResolveTransfer,
  onResolveRetry,
  resolveRetryProjectName,
  resolveTransferBusy,
  resolveTransferPendingCount,
  onCompare,
  onAssign,
  onDelete,
  onRestore,
  onPurge,
  onFinishDraft,
  draftBusy,
  draftContextKey,
  draftRevision,
}: {
  selectedCount: number;
  selectedGenerations: Generation[];
  onShare: (selected: Generation[]) => void;
  // 공유&리뷰 탭 — '팀 공유' 자리를 ↑/↓ 등급 한 칸 이동 버튼 2개로 교체(넘긴 곳에서만).
  onGradeStep?: (mode: GradeMode) => void;
  onDownload: (selected: Generation[], mode?: DownloadMode) => void;
  onResolveTransfer: (selected: Generation[]) => void;
  onResolveRetry: (() => void) | null;
  resolveRetryProjectName: string;
  resolveTransferBusy: boolean;
  resolveTransferPendingCount: number;
  onCompare: (selected: Generation[]) => void;
  onDelete: () => void;
  onRestore: () => void;
  onPurge: () => void;
} & AssignHandlers & DraftHandlers) {
  const t = useT();
  const hasActive = selectedGenerations.some((generation) => !generation.deleted);
  const hasDeleted = selectedGenerations.some((generation) => generation.deleted);

  if (selectedCount <= 0) return null;

  return (
    <div className="select-bar">
      <span className="sb-count">
        {selectedCount}
        {t("개 선택")}
      </span>
      {selectedCount === 1 && (
        <DraftFinishButton selected={selectedGenerations} onFinishDraft={onFinishDraft} draftBusy={draftBusy} draftContextKey={draftContextKey} draftRevision={draftRevision} />
      )}
      {/* 캔버스 선택바와 동일 — 휴지통 항목만 선택했을 땐 숨김(공유 대상 없음).
          공유&리뷰 탭(onGradeStep)에서는 '팀 공유' 대신 ↑/↓ 등급 한 칸 이동 버튼 2개. */}
      {hasActive &&
        (onGradeStep ? (
          <span className="sb-grade">
            <button
              title={t("단계 내리기 (최종→공유, 공유·보류→일반)")}
              onClick={() => onGradeStep("down")}
            >
              ↓
            </button>
            <button
              title={t("단계 올리기 (일반·보류→공유, 공유→최종)")}
              onClick={() => onGradeStep("up")}
            >
              ↑
            </button>
          </span>
        ) : (
          <button onClick={() => onShare(selectedGenerations)}>{t("↗ 팀 공유")}</button>
        ))}
      <DownloadButton selected={selectedGenerations} onDownload={onDownload} />
      <button
        className="sb-resolve"
        aria-busy={resolveTransferBusy}
        onClick={() => onResolveTransfer(selectedGenerations)}
        title={
          resolveTransferBusy
            ? t("Resolve 작업 {count}건 처리 중 · 선택 항목을 대기열에 추가").replace("{count}", String(resolveTransferPendingCount))
            : t("선택한 완료본을 프로젝트의 Render 폴더 구조로 저장하고 Resolve로 가져오기")
        }
      >
        {resolveTransferBusy
          ? `${t("◆ Resolve에 추가")} (${resolveTransferPendingCount})`
          : t("◆ Resolve 보내기")}
      </button>
      {onResolveRetry && (
        <button
          className="sb-resolve"
          onClick={onResolveRetry}
          title={t("이미 준비된 원본을 다시 복사하지 않고 {project}에 가져오기").replace("{project}", resolveRetryProjectName || t("예정된 Resolve 프로젝트"))}
        >
          ↻ {t("준비 원본 다시 가져오기")}
        </button>
      )}
      <UpscaleButton selected={selectedGenerations} />
      {selectedCount >= 2 && (
        <button
          className="cmp-open-btn"
          onClick={() => onCompare(selectedGenerations)}
          title={t("선택한 버전들을 나란히 비교(프롬프트·파라미터 차이 색칠)")}
        >
          <CompareIcon />{t("비교")}
        </button>
      )}
      <ProjectAssignMenu projects={projects} onAssign={onAssign} />
      {hasActive && (
        <button className="sb-del" onClick={onDelete} title={t("휴지통으로 보내기")}>
          🗑 {t("삭제")}
        </button>
      )}
      {hasDeleted && (
        <button onClick={onRestore} title={t("휴지통에서 복구")}>
          ↺ {t("복구")}
        </button>
      )}
      {hasDeleted && (
        <button className="sb-del" onClick={onPurge} title={t("휴지통에서 영구 삭제(복원 불가)")}>
          ⨯ {t("영구삭제")}
        </button>
      )}
    </div>
  );
}
