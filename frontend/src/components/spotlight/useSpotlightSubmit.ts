import { useCallback, useRef } from "react";
import { assetDestinationErrorMessage } from "../../lib/generationDisplay";
import { api } from "../../api";
import type { RefObject, MutableRefObject } from "react";
import { resolveAutoAspectRatio } from "../../lib/aspectAuto";
import { isGenerationWorkspaceReady } from "../../lib/workspaceContext";
import { prepareCreateSubmission } from "../../features/generation/api";
import { listScenes } from "../../lib/scenes";
import { relationProblem, PAGE_RELATION_MESSAGE } from "../../lib/scenePages";
import { isTtsModel, isVideoVoiceModel, type VideoCostContext } from "../../lib/spotlightPromptConfig";
import { runSubmission } from "../../features/generation/api";
import {
  forgetRequestKey, hasPendingRequestKey, isReusedKeyConflict, libraryRequestKey, pendingRequestKey, reusedKeyNotice,
} from "../../lib/pendingGenerationRequest";
import { STORAGE_KEYS } from "../../lib/storageKeys";
import { assertOperationContextCurrent, captureSubmissionScope } from "../../app/operationContext";
import { t } from "../../lib/i18n";
import {
  appendHistory,
  partsDisplay,
  serialize,
  serializeParts,
} from "../../lib/promptEditor";
import type { ChipRef, HistEntry } from "../../lib/promptEditor";
import {
  buildSpotlightCreateBody,
  normalizeSpotlightBatch,
  referenceImageSizeError,
} from "../../lib/spotlightSubmit";
import type { Generation, ModelParam, WorkspaceContext } from "../../types";
import type { SpotlightTrayRef } from "./SpotlightRefTray";
import type { SceneGenerationAssignment } from "../../lib/sceneGenerationInputs";
import type {
  CanvasGenerationLink,
  CanvasGenerationTarget,
} from "../../lib/canvasGenerationRecovery";


export const SPOTLIGHT_MAX_COUNT = 4;

interface UseSpotlightSubmitOptions {
  activeProjectId?: string;
  armedAutoTags: string[];
  armedFolder?: { projectId: string; path: string } | null;
  generationAssignment?: SceneGenerationAssignment;
  busy: boolean;
  count: number;
  dragParentRef: MutableRefObject<string | null>;
  editorRef: RefObject<HTMLDivElement>;
  historyRef: MutableRefObject<HistEntry[]>;
  inCompose: boolean;
  preservePromptAfterSubmit?: boolean;
  promptContextKey?: string | null;
  model: string;
  // 그룹 사용 모델 가드 문구(modelPolicyCore.submitBlockMessage) — 값이 있으면 pending 기록·업로드 전에 막는다.
  modelBlockedMessage?: string | null;
  onCreated: (created?: Generation[], dragParentId?: string | null) => void;
  reload: () => unknown;
  canvasTarget?: CanvasGenerationTarget | null;
  // ★비동기다 — 생성 요청보다 '어느 카드 것인지' 표식이 **먼저 저장돼야** 한다. 저장이 IndexedDB 로
  //  옮겨가며 기다리는 일이 됐으므로, 호출부는 반드시 await 한 뒤 제출한다.
  prepareCanvasGeneration?: (
    target: CanvasGenerationTarget,
    count: number,
  ) => Promise<CanvasGenerationLink[]>;
  confirmCanvasGeneration?: (links: readonly CanvasGenerationLink[]) => boolean;
  settleCanvasGeneration?: (link: CanvasGenerationLink, generation: Generation) => void;
  discardCanvasGeneration?: (link: CanvasGenerationLink) => void;
  onCanvasBatchCreated?: (created: Generation[]) => void;
  optionValues: Record<string, unknown>;
  /** 보이스 체인지·번역 — 넣은 영상에서 읽은 길이(견적 문맥). */
  costContext?: VideoCostContext | null;
  paramsLoading: boolean;
  paramsModel: string;
  /** 모델 옵션이 이 모델과 안 맞는 상태로 멈췄다 — 못 받았거나(retryParams 가 다시 받는다) 고른 값이 새 옵션에 없다(false). */
  paramsError?: boolean;
  retryParams?: () => boolean;
  trayRefs: SpotlightTrayRef[];
  /** 트레이가 지금의 묶임(카드·씬)에 맞춰졌는가(lib/useSpotlightTray). 아니면 trayRefs 는 **앞 카드의 것**이다 — 제출하지 않는다. */
  trayReady: boolean;
  /** 지금 올리는 중인 레퍼런스(놓은 파일·붙여 넣은 그림)의 수 — 0 이 될 때까지 제출하지 않는다(아래). */
  importingRefs?: number;
  tunable: ModelParam[];
  workspace: WorkspaceContext;
  setBusy: (busy: boolean) => void;
  setError: (message: string | null) => void;
  clearMention: () => void;
  updatePlaceholder: () => void;
  notifyPromptChanged: () => void;
  onHistorySaved?: () => void;
  /** 프롬프트를 비울 때 보낸 레퍼런스(트레이 uid)도 뺀다 — 묶이지 않은 트레이만 준다(캔버스 카드의 트레이는 그 카드의 입력이라 두지 않는다). */
  clearSubmittedRefs?: (uids: ReadonlySet<string>) => void;
}

export function useSpotlightSubmit({
  activeProjectId,
  armedAutoTags,
  armedFolder,
  generationAssignment,
  busy,
  count,
  dragParentRef,
  editorRef,
  historyRef,
  inCompose,
  preservePromptAfterSubmit = false,
  promptContextKey = null,
  model,
  modelBlockedMessage = null,
  onCreated,
  reload,
  canvasTarget,
  prepareCanvasGeneration,
  confirmCanvasGeneration,
  settleCanvasGeneration,
  discardCanvasGeneration,
  onCanvasBatchCreated,
  optionValues,
  costContext = null,
  paramsLoading,
  paramsModel,
  paramsError = false,
  retryParams,
  trayRefs,
  trayReady,
  importingRefs = 0,
  tunable,
  workspace,
  setBusy,
  setError,
  clearMention,
  updatePlaceholder,
  notifyPromptChanged,
  onHistorySaved,
  clearSubmittedRefs,
}: UseSpotlightSubmitOptions) {
  const contextKey = JSON.stringify([
    inCompose, canvasTarget?.sceneId, canvasTarget?.cardId,
    promptContextKey, workspace.scope, workspace.id,
  ]);
  const promptContextRef = useRef({ key: contextKey });
  // 객체 교체로 A→B→A 전환도 구별한다. 늦은 성공 응답이 돌아온 카드의 초안을 지우면 안 된다.
  if (promptContextRef.current.key !== contextKey) {
    promptContextRef.current = { key: contextKey };
  }
  return useCallback(async (
    batchOverride?: number,
    generationAssignmentOverride?: SceneGenerationAssignment | null,
    canvasTargetOverride?: CanvasGenerationTarget | null,
  ) => {
    if (busy) return;
    // 묶인 카드(씬)가 막 바뀌어 트레이가 아직 앞 카드의 레퍼런스를 들고 있는 한 박자 — 그대로 내면 앞 카드의 레퍼런스로 생성이 나간다
    //  (씬을 바꾼 직후에는 대상 카드도 없어 일반 생성으로. 2026-10-11 Codex 코드 리뷰). 그 사이에 밀려 들어온 제출 키는 받지 않는다.
    if (!trayReady) return;
    // 놓은 파일·붙여 넣은 그림은 올린 뒤에야 트레이에 들어온다 — 그 사이의 생성은 그 파일이 빠진 요청으로 나가고 레퍼런스는 뒤늦게 나타났다
    //  (조작 규칙 52, Codex 전수 검토). 끝날 때까지 막고 이유를 보인다.
    if (importingRefs > 0) {
      setError("레퍼런스 파일을 가져오는 중입니다 — 끝난 뒤 다시 생성하세요.");
      return;
    }
    setError(null);
    if (!isGenerationWorkspaceReady(workspace)) {
      setError("워크스페이스를 확인하는 중입니다. 계정 메뉴에서 공간을 선택해 주세요.");
      return;
    }
    const editor = editorRef.current;
    if (!editor) return;

    const { text, refs: inlineRefs } = serialize(editor);
    // 보이스 체인지·번역은 글이 없다 — 빈 입력도 아래 본문 만들기가 '영상 1개를 넣으세요'로 막는다(같은 문구).
    if (!isVideoVoiceModel(model) && !text && trayRefs.length + inlineRefs.length === 0) {
      setError("프롬프트를 입력하세요.");
      editor.focus();
      return;
    }
    if (modelBlockedMessage) {
      // 못 쓰는 모델·정책 첫 조회 중·이 타입을 전부 못 씀 — 캔버스 pending 기록·업로드보다 먼저 거절해 유령 표식을
      // 남기지 않는다. `!model` 검사보다 앞에 둬야 "모델을 선택하세요" 대신 진짜 이유가 나온다(코덱스 P2).
      setError(modelBlockedMessage);
      return;
    }
    if (!model) {
      setError("모델을 선택하세요.");
      return;
    }
    if (paramsError && !paramsLoading) {
      setError(retryParams?.()
        ? "모델 옵션을 불러오지 못해 다시 불러옵니다. 잠시 후 다시 생성해 주세요."
        : "고른 옵션 중 지금 모델에 없는 값이 있습니다. 옵션을 다시 고른 뒤 생성해 주세요.");
      return;
    }
    if (paramsLoading || paramsModel !== model) {
      setError("모델 옵션을 불러오는 중입니다. 잠시 후 다시 생성해 주세요.");
      return;
    }

    const operationWorkspace = { ...workspace };
    const operationScope = captureSubmissionScope(operationWorkspace);
    const operationCurrent = () => operationScope.isCurrent!();
    let pageBlocked = false;
    const parts = serializeParts(editor);
    const submittedParts = JSON.stringify(parts);
    const submittedContext = promptContextRef.current;
    const displayPrompt = partsDisplay(parts);
    setBusy(true);
    try {
      const effectiveAssignment =
        generationAssignmentOverride !== undefined
          ? generationAssignmentOverride || undefined
          : generationAssignment;
      const targetProjectId = effectiveAssignment?.projectId ?? activeProjectId;
      const targetFolderPath = effectiveAssignment?.folderPath ??
        (armedFolder && armedFolder.projectId === targetProjectId ? armedFolder.path : undefined);
      const targetTags = effectiveAssignment?.tags || [];
      const { body, error } = buildSpotlightCreateBody({
        text,
        inlineRefs,
        trayRefs,
        parts,
        displayPrompt,
        model,
        optionValues,
        tags: targetTags,
        assetDestinations: effectiveAssignment?.assetDestinations,
        assignmentError: effectiveAssignment?.error,
        armedAutoTags,
        activeProjectId: targetProjectId,
        folderPath: targetFolderPath,
        costContext,
      });
      if (error || !body) {
        setError(error || "생성 요청을 만들 수 없습니다.");
        setBusy(false);
        return;
      }
      if ((isTtsModel(model) || model === "voice_change") && body.params?.voice_id) {
        const selectedVoice = await api.voice(String(body.params?.voice_id ?? ""));
        if (!operationCurrent()) { setBusy(false); return; }
        if (selectedVoice.id !== body.params?.voice_id || selectedVoice.voice_type !== "preset") {
          setError("선택한 목소리를 확인할 수 없습니다. 목소리 목록에서 다시 선택하세요.");
          setBusy(false);
          return;
        }
      }
      // 이미지가 너무 작으면(Kling 300px·Wan 240px 미만) 힉스필드가 사유 없이 실패한다 — 업로드·캔버스 표식 전에 이유를 알린다.
      const sizeError = await referenceImageSizeError(model, body.references ?? []);
      if (!operationCurrent()) { setBusy(false); return; }
      if (sizeError) {
        // 크기를 재는 동안 다른 카드로 옮겼으면 그 카드에 이 오류를 띄우지 않는다(Codex 리뷰 — 다른 거절 길과 같은 규칙)
        if (promptContextRef.current === submittedContext) setError(sizeError);
        setBusy(false);
        return;
      }
      const typed = { ...body }; // 번호의 지문은 고른 내용으로 — 아래에서 잰 비율은 그림을 못 읽으면 누를 때마다 달라질 수 있다
      // 검증을 통과한 요청만 이미지 비율을 비동기로 잰다. 무시되는 옵션도 기존 auto 변환은 유지한다.
      body.params = await resolveAutoAspectRatio(body.params || {}, tunable, [...trayRefs, ...inlineRefs], body.model);

      // 보이스 체인지·번역은 대상당 1개로 고정 — 1/4·외부 개수(batchOverride)가 실려 같은 영상을 여러 번 과금하지 않게(번역은 초당 약 3 크레딧).
      const batch = isVideoVoiceModel(model) ? 1 : normalizeSpotlightBatch(
        batchOverride,
        count,
        SPOTLIGHT_MAX_COUNT,
      );
      const effectiveCanvasTarget =
        canvasTargetOverride !== undefined ? canvasTargetOverride : canvasTarget;
      // 요청보다 먼저 generation id와 목적 카드를 저장한다. 이 다음 순간 창이 닫혀도 재시작 복구가 가능하다.
      assertOperationContextCurrent(operationScope.operation!);
      const canvasLinks = effectiveCanvasTarget && prepareCanvasGeneration
        ? await prepareCanvasGeneration(effectiveCanvasTarget, batch)
        : [];
      if (effectiveCanvasTarget && canvasLinks.length !== batch) {
        throw new Error("캔버스 생성 위치를 저장하지 못했습니다. 씬을 다시 선택한 뒤 시도하세요.");
      }
      // 일반 생성은 번호를 **보내기 전에** 남긴다 — 답을 못 받고 새로 고쳐도 같은 내용은 새로 만들지 않고 앞 요청부터 확인한다.
      // 캔버스는 카드에 저장한 자리 표가 같은 일을 한다. 장마다 번호가 달라 답을 못 받은 장만 다시 확인한다.
      const requestKeys = canvasLinks.length ? [] : Array.from({ length: SPOTLIGHT_MAX_COUNT }, (_, index) =>
        libraryRequestKey(operationScope.operation!, operationWorkspace, "create", String(index), typed));
      let room = batch; // 이번에 다시 확인할 장만 붙잡는다
      const unanswered = requestKeys.filter(key => room > 0 && hasPendingRequestKey(key, STORAGE_KEYS.createPending) && room-- > 0);
      const requests = (unanswered.length ? unanswered : requestKeys).slice(0, batch).map(key => ({ key, ...pendingRequestKey(key, STORAGE_KEYS.createPending) }));
      const total = canvasLinks.length || requests.length;
      const outcomes = await Promise.all(
        Array.from({ length: total }, async (_, index) => {
          const link = canvasLinks[index];
          const request = requests[index];
          const prepared = prepareCreateSubmission(body, operationWorkspace, link, { ...operationScope, isCurrent: () => {
            if (!operationCurrent()) return false;
            if (link && relationProblem(listScenes(null), link.scene_id)) { pageBlocked = true; return false; }
            return true;
          } }, request?.id);
          const result = await runSubmission(prepared, link ? {
            confirm: () => confirmCanvasGeneration?.([link]) ?? false,
            apply: generation => settleCanvasGeneration?.(link, generation),
          } : undefined);
          if (link && (result.outcome.kind === "rejected" || result.outcome.kind === "prepare_failed") && operationCurrent()) discardCanvasGeneration?.(link);
          const reused = !!request?.reused;
          const conflict = isReusedKeyConflict(reused, result);
          // 다시 확인하다 거절돼도 앞서 보낸 것이 접수됐을 수 있다 — 번호를 남기고 '모름'으로 센다.
          const unsure = !result.generation && !conflict && (reused || result.outcome.kind === "acceptance_unknown");
          if (request && !unsure) forgetRequestKey(request.key, request.id, STORAGE_KEYS.createPending);
          return { ...result, reused, conflict, unsure };
        }),
      );
      const created = outcomes.flatMap((outcome) =>
        "generation" in outcome && outcome.generation ? [outcome.generation] : [],
      );
      const conflict = outcomes.find(result => result.conflict);
      const confirmed = outcomes.filter(result => result.reused && result.generation).length;
      const unknown = outcomes.filter(result => result.unsure).length;
      const failed = outcomes.filter(result => !result.generation && !result.unsure && !result.conflict).length;
      const applyFailed = outcomes.filter(result => result.outcome.kind === "accepted_local_pending").length;
      if (pageBlocked) setError(t(PAGE_RELATION_MESSAGE));
      if (!created.length && !unknown && !conflict) {
        if (pageBlocked) throw new Error(t(PAGE_RELATION_MESSAGE));
        throw outcomes.find(result => result.error)?.error ?? new Error("생성 요청 실패");
      }

      if (!operationCurrent()) { setBusy(false); return; }
      const dragParent = dragParentRef.current;
      // 캔버스는 요청 전에 이미 연결했다. 일반 생성만 기존 콜백으로 결과 카드를 추가한다.
      if (created.length) {
        dragParentRef.current = null;
        if (canvasLinks.length) onCanvasBatchCreated?.(created);
        else onCreated(created, dragParent);
      }
      if (!inCompose && !created.length && unknown) void reload();

      if (created.length && displayPrompt && promptContextRef.current === submittedContext) {
        const historyTray: ChipRef[] = trayRefs.map(({ uid: _uid, ...ref }) => ref);
        // 저장소의 최신 기록에 더한다(다른 창이 그사이 제출한 것을 지우지 않는다) — 이 창의 ↑↓ 탐색도 그 결과를 본다
        historyRef.current = appendHistory(
          { parts, text: displayPrompt, trayRefs: historyTray.length ? historyTray : undefined },
          historyRef.current,
        );
        onHistorySaved?.();
      }
      // 파생 Text는 같은 카드/원문이면 복원 effect가 다시 돌지 않으므로 비우지 않는다.
      // 일반 입력도 요청 대기 중 다른 카드로 이동하거나 새로 편집했으면 그대로 보존한다.
      if (!unknown && !conflict && !preservePromptAfterSubmit && editorRef.current === editor &&
          promptContextRef.current === submittedContext &&
          JSON.stringify(serializeParts(editor)) === submittedParts) {
        editor.innerHTML = "";
        updatePlaceholder();
        notifyPromptChanged();
        clearMention();
        // 보낸 레퍼런스도 같이 비운다(Jay 2026-10-23 — 둘 다 비어야 제출한 느낌) — 기다리는 사이 넣은 것은 남는다
        clearSubmittedRefs?.(new Set(trayRefs.map((ref) => ref.uid)));
        // 다음 입력을 바로 칠 수 있게 프롬프트에 초점을 — 단 응답을 기다리는 사이 **다른 곳으로 옮긴 초점은 빼앗지 않는다**(검색칸에 치던
        //  글자가 프롬프트로 들어갔다 — Codex 검토). 줄 때: 갈 곳을 잃었거나(BODY) · 아직 프롬프트 입력칸이거나 · 마우스로 누른 생성 단추에
        //  남아 있을 때뿐. 패널 안이라도 옵션의 입력칸(길이·시드 등)으로 옮긴 초점은 두어야 한다.
        if (!inCompose) requestAnimationFrame(() => {
          const active = document.activeElement;
          const free = !active || active === document.body || editor.contains(active) || active.matches("button.sl-gen");
          if (free && editorRef.current === editor && promptContextRef.current === submittedContext &&
              serializeParts(editor).length === 0) editor.focus();
        });
      }
      setBusy(false);
      const notices = [...new Set(outcomes.flatMap(result => {
        const message = assetDestinationErrorMessage(result.error);
        return message ? [message] : [];
      }))];
      if (failed) notices.push(t(created.length
        ? "{total}장 중 {failed}장 제출 실패 — 성공한 요청은 계속 진행됩니다."
        : "{total}장 중 {failed}장 제출 실패.").replace("{total}", String(total)).replace("{failed}", String(failed)));
      if (conflict) notices.push(reusedKeyNotice(conflict.error));
      if (confirmed) notices.push(t("앞서 답을 받지 못한 {count}장 요청이 접수된 것을 확인했습니다. 같은 요청이라 겹쳐 만들지 않습니다.").replace("{count}", String(confirmed)));
      // 번호를 저장하지 못했으면(저장 공간 부족 등) 새로 고친 뒤 다시 누르기가 새 요청이 될 수 있어 권하지 않는다.
      if (unknown) notices.push(t(requests.length && requests.every(request => request.kept)
        ? "{count}장 요청의 접수 여부를 확인하지 못했습니다. 같은 내용으로 다시 누르면 새로 만들지 않고 그 요청부터 확인합니다."
        : "{count}장 요청의 접수 여부를 확인하지 못했습니다. 다시 제출하지 말고 생성 목록에서 기존 요청을 확인하세요.").replace("{count}", String(unknown)));
      if (applyFailed) notices.push(t("접수된 요청 중 {count}장 화면 반영 실패 — 다시 제출하지 마세요. 재시작 시 자동 복구됩니다.").replace("{count}", String(applyFailed)));
      if (notices.length && promptContextRef.current === submittedContext) setError([...(pageBlocked ? [t(PAGE_RELATION_MESSAGE)] : []), ...notices].join("\n"));
    } catch (error) {
      if (operationCurrent() && promptContextRef.current === submittedContext) setError(pageBlocked ? t(PAGE_RELATION_MESSAGE) : assetDestinationErrorMessage(error) ?? String(error));
      setBusy(false);
    }
  }, [
    activeProjectId,
    armedAutoTags,
    armedFolder,
    generationAssignment,
    canvasTarget,
    busy,
    clearMention,
    clearSubmittedRefs,
    count,
    discardCanvasGeneration,
    dragParentRef,
    editorRef,
    historyRef,
    inCompose,
    preservePromptAfterSubmit,
    model,
    notifyPromptChanged,
    onCreated,
    reload,
    onHistorySaved,
    onCanvasBatchCreated,
    prepareCanvasGeneration,
    confirmCanvasGeneration,
  settleCanvasGeneration,
    optionValues,
    costContext,
    paramsLoading,
    paramsModel,
    paramsError,
    retryParams,
    setBusy,
    setError,
    trayRefs,
    trayReady,
    tunable,
    updatePlaceholder,
    workspace,
  ]);
}
