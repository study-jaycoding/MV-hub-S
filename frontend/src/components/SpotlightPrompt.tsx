import { resultOrigin } from "../lib/resultOrigin";
// 스포트라이트 프롬프트(항상 하단 도킹) — PV 스타일.
//  · contentEditable 프롬프트 + 선택 소스를 인라인 이미지 칩으로 삽입
//  · @ → 소스 피커, # → 태그 목록 피커. 태그 선택 시 tagFilter 고정 + @ 피커가 그 태그로 필터되어 열림
//  · Esc → 피커 닫기 / tagFilter 해제. 제출 시 본문 텍스트 + 칩→references 직렬화.
import { backgroundBlockCount, backgroundKeysBlocked } from "../lib/keyGate";
import { markKeyHandled } from "../lib/keyHandled";
import { useEscapeClose } from "../lib/useEscapeClose";
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { ReactNode } from "react";
import { api } from "../api";
import { APP_EVENTS, ASSET_CHANNEL_MESSAGES, dispatchAppEvent, joinAssetSync, type AssetSyncDemand } from "../lib/appEvents";
import { openAssetBroadcast } from "../lib/assetBroadcast";
import {
  assetVersionsSnapshot,
  subscribeAssetVersions,
} from "../lib/assetVersions";
import {
  addFocusRefreshListener,
  assetProjectsFromRefs,
  runAssetVersionRefresh,
} from "../lib/assetVersionRefresh";
import { DRAG_TYPES } from "../lib/dragTypes";
import { hasHubDrop, readHubDrop } from "../lib/mvhubDrop";
import { useMvboardDropIdentity } from "../lib/mvboard";
import { buildPromptParts, refsToChips } from "../lib/promptParts";
import { getAccountNamespace, getConnectionKey } from "../lib/accountScope";
import {
  audioTagTrigger,
  insertAudioTag,
  unwrapTokenPill,
  buildChipEl,
  countImageChips,
  getCaretRange,
  detectMention,
  hasContent,
  hideChipDropBar,
  insertChip,
  insertRefToken,
  insertTextAtCaret,
  loadHistory,
  moveChipToPoint,
  partsText,
  placeCaretAtEnd,
  restoreParts,
  serialize,
  serializeParts,
  showChipDropBar,
  stripQuery,
  wrapRefTokens,
} from "../lib/promptEditor";
import type { ChipRef, HistEntry, PromptPart } from "../lib/promptEditor";
import { t as translate } from "../lib/i18n";
import { copyText, flashMsg } from "../lib/flash";
import { upscaleModel } from "../lib/upscaleModels";
import { libraryDraftKey, readLibraryDraft, writeLibraryDraft, type LibraryPromptDraft } from "../lib/libraryPromptDraft";
import { draftRule } from "../lib/seedanceDraft";
import { takeCanvasHandoff, type CanvasPromptDraft } from "../lib/popupWindows";
import { dataTransferHasFiles, displayRefThumb, filesFromDataTransfer, referenceThumb } from "../lib/media";
import {
  OMNI_MODE_MODELS,
  emptySeedanceTokenRoles,
  effectiveSeedanceMode,
  seedanceTokenRoles,
  seedanceTrayToken,
  usesMediaRefTokens,
} from "../lib/seedancePrompt";
import { useAccountStatus } from "../lib/useAccountStatus";
import { useCustomEvent } from "../lib/useCustomEvent";
import { spotlightEnterAction } from "../lib/spotlightPromptKeyboard";
import { useSpotlightAgentStatus } from "../lib/useSpotlightAgentStatus";
import {
  useSpotlightMentionSources,
  type SpotlightMention,
} from "../lib/useSpotlightMentionSources";
import { useSpotlightTray } from "../lib/useSpotlightTray";
import { useSpotlightTokenWrap } from "../lib/useSpotlightTokenWrap";
import { useSeedanceRoleMenu } from "../lib/useSeedanceRoleMenu";
import { useModels, ALLOWED, HIDDEN_PARAMS, SVG_REF_MESSAGE, inferModelType, isSvgWithReferences, optionsMatchModel, stripHiddenParams, withEffectiveDefaults, withSvgReferenceConstraint } from "../lib/useModels";
import { SvgReferenceBand } from "./spotlight/SvgReferenceBand";
import { SPEECH_TEXT_LIMITS } from "../lib/spotlightSubmit";
import { videoCostContext } from "../lib/useSceneGenerationSubmission";
import { AUDIO_TASK_MODELS, audioModelBlocked, audioTagMatches, audioTagModel, audioTaskOf, isTtsModel, isVideoVoiceModel, refTrayShown, videoVoiceInputRef,
  videoVoiceReferenceError, type RefSummary, type VideoCostContext } from "../lib/spotlightPromptConfig";
import { policyNote, submitBlockMessage } from "../lib/modelPolicyCore";
import { useModelPolicy } from "../lib/modelPolicy";
import {
  notifySpotlightAssetsChanged,
  parseSpotlightAssetItems,
  readSpotlightAssetPayload,
  readSpotlightAssetCtx,
  referenceDropTypeFromFile,
  spotlightAssetRefBase,
  type SpotlightAssetDragItem,
} from "../lib/spotlightAssetRefs";
import { SpotlightOptionsBar } from "./spotlight/SpotlightOptionsBar";
import { ServerConsolePanel } from "./spotlight/ServerConsolePanel";
import { SpotlightGenerateControls } from "./spotlight/SpotlightGenerateControls";
import { SpotlightMentionPicker } from "./spotlight/SpotlightMentionPicker";
import { AudioTagList, SpotlightPromptRow } from "./spotlight/SpotlightPromptRow";
import { SpotlightRefTray } from "./spotlight/SpotlightRefTray";
import { SpotlightRefRoleMenu } from "./spotlight/SpotlightRefRoleMenu";
import {
  SPOTLIGHT_MAX_COUNT,
  useSpotlightSubmit,
} from "./spotlight/useSpotlightSubmit";
import type { SceneRef, SceneModelCfg } from "../lib/scenes";
import type { SceneGenerationAssignment } from "../lib/sceneGenerationInputs";
import type {
  CanvasGenerationLink,
  CanvasGenerationTarget,
} from "../lib/canvasGenerationRecovery";
import type { ListReferenceTarget } from "../lib/sceneMedia";
import type { Generation, PreviewTarget, WorkspaceContext } from "../types";
import { captureOperationContext, isOperationContextCurrent } from "../app/operationContext";
import { assetRefFields, usableReceipt, indexAssetReceipts, referenceContentId, assetIdentityForProject, isLiveProjectRef, promoteAssetReference, type AssetSyncReceipt } from "../shared/contracts/assets";
import type { OperationContext } from "../shared/contracts/generation";
import { chunked } from "../lib/batching";

interface Props {
  // created: 방금 만든 pending 생성본들 — 즉시 '대기' 카드로 띄우게(optimistic). 없으면 그냥 리로드.
  // dragParentId: 카드를 드래그해 불러와 만든 경우 그 원본 gen id → 자동 히스토리(원본→파생) 부모.
  onCreated: (created?: Generation[], dragParentId?: string | null) => void;
  reload: () => unknown;
  armedAutoTags: string[]; // 무장된 자동 태그 — 생성 시 결과물에 자동 적용(별도 네임스페이스)
  // 무장된 폴더 — 그 프로젝트로 생성 시 folder_path 로 자동 라벨링(전역변수식). 프로젝트 불일치면 미적용.
  armedFolder?: { projectId: string; path: string } | null;
  topSlot?: ReactNode; // 도크 상단(프롬프트 바로 위)에 끼우는 슬롯 — 멀티 선택 바
  // 지금 표시 중인 오류를 밖으로 알린다. Ctrl+K 로 프롬프트를 숨기면 이 안의 .sl-error 가
  // display:none 이 되어, 왜 생성이 안 되는지 알 길이 없어진다 — App 이 하단 중앙에 대신 띄운다.
  onErrorChange?: (message: string | null) => void;
  activeProjectId?: string; // 현재 보고 있는 프로젝트 — 생성 시 자동 귀속(로드맵 §0-4)
  workspace: WorkspaceContext; // 계정 메뉴에서 선택한 생성/조회 대상
  expanded: boolean; // '+' 확장 — 레퍼런스 트레이(위)+프롬프트(아래) 2단. App 이 보유.
  onToggleExpand: () => void; // '+' 버튼 토글
  // ── Canvas 씬 연동 ── 씬의 생성 카드 1개를 선택하면 그 카드의 레퍼런스를 이 트레이에 바인딩.
  //  key = `${sceneId}:${cardId}` (카드 바뀜 감지) · refs = 카드에 연결된 레퍼런스(순서).
  //  트레이에서 순서변경/추가/삭제하면 onTrayBindingRefsChange 로 씬 카드에 되돌린다. null=일반 모드.
  //  prompt = 그 카드에 저장된 프롬프트 초안(직렬화 텍스트). 카드 전환 시 입력창에 복원.
  trayBinding?: {
    key: string;
    refs: SceneRef[];
    prompt?: string;
    promptKey?: string;
    promptDerived?: boolean; // 연결 Text 노드에서 온 입력은 생성 후에도 유지한다.
    model?: SceneModelCfg | null;
    modelKey?: string;
    assignment?: SceneGenerationAssignment;
  } | null;
  onTrayBindingRefsChange?: (refs: SceneRef[]) => SceneRef[] | void;
  onTrayBindingPromptChange?: (text: string) => void; // 입력창 편집 → 그 카드에 초안 저장
  onTrayBindingPromptBlur?: () => void;
  onPreview?: (target: PreviewTarget) => void; // 트레이 소스 더블클릭 → 크게 보기
  // 캔버스(구성)탭 여부 — 켜지면 프롬프트를 자동 포커스하지 않는다(카드 선택 후 r/g/b 등 캔버스
  // 단축키가 글자로 새지 않게). 프롬프트는 직접 클릭해야 타이핑. sceneMode(카드 바인딩)보다 넓게 —
  // 카드를 아직 안 골랐어도 캔버스에선 자동 포커스 금지.
  inCompose?: boolean;
  // Ctrl+K 표시 여부. false 면 도크 안쪽(패널·오류)만 감추고 상태줄은 우측 하단에 남긴다.
  visible?: boolean;
  // 상태줄 끝 칸으로 위 표시 여부를 뒤집는다(Ctrl+K 와 같은 상태, Jay 2026-10-22). 없으면 칸을 그리지 않는다(편집 탭).
  onTogglePrompt?: () => void;
  // 폴더 창이 뜬 동안 켠다 — 상태 줄(Host 콘솔 단추·공간 선택)과 그 줄이 그리는 떠 있는 창이 키보드로도 닿지 않게 된다.
  //  마우스는 app-shell.css(`body:has(.folder-peek) …`)가 막지만 Tab·Enter 로는 닿아 폴더 창 위로 콘솔이 떴다.
  statusInert?: boolean;
  // ── 캔버스 카드 아래 Generate 버튼 연동 ── 배치수를 App 이 보유(카드 툴바와 공유).
  count?: number; // 배치 장수(컨트롤드). 없으면 내부 상태 사용.
  onCountChange?: (n: number) => void;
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
}

const CANVAS_RETURN_TTL_MS = 10_000; // 돌려받은 캔버스 프롬프트 값이 묶임을 기다리는 시간 — 메인 창이 그 씬으로 돌아오는 데 쓰는 틈이다

export interface SpotlightPromptHandle {
  submit: (
    batch?: number,
    assignmentOverride?: SceneGenerationAssignment | null,
    canvasTargetOverride?: CanvasGenerationTarget | null,
  ) => void;
  // 하단에 지금 보이는 모델·옵션 스냅샷 — 캔버스 렌더가 모델 노드 없는 생성카드에 쓰는 폴백.
  // submit 과 같은 게이트(모델 없음·옵션 로딩 중·옵션이 아직 이전 모델 것)면 null.
  currentModel: () => SceneModelCfg | null;
  // 캔버스 창 왕복(lib/useCanvasPromptReturn) — 지금 고른 종류·모델(옵션을 읽는 중이면 옵션 없이) · 카드를 안 고른 캔버스의 글 · 돌려받은 값 놓기.
  shownModel: () => SceneModelCfg | null;
  canvasDraft: () => string;
  adoptCanvasPrompt: (returned: CanvasPromptDraft & { model: SceneModelCfg | null }) => void;
  // 씬 일괄 생성 오류도 내부 setError → onErrorChange 통로로 표시한다.
  reportError: (message: string | null) => void;
}

// 노출 모델 화이트리스트(ALLOWED)·숨김 파라미터(HIDDEN_PARAMS)·모델/파라미터/비용 로직은
// useModels 훅으로 추출. onPanelDrop 에서 쓰는 상수만 훅 모듈에서 import 해 재사용.


export const SpotlightPrompt = forwardRef<SpotlightPromptHandle, Props>(function SpotlightPrompt({
  onCreated,
  reload,
  armedAutoTags,
  armedFolder,
  topSlot,
  onErrorChange,
  activeProjectId,
  workspace,
  expanded,
  onToggleExpand,
  trayBinding,
  inCompose = false,
  visible = true,
  onTogglePrompt,
  statusInert = false,
  onTrayBindingRefsChange,
  onTrayBindingPromptChange,
  onTrayBindingPromptBlur,
  onPreview,
  count: countProp,
  onCountChange,
  canvasTarget,
  prepareCanvasGeneration,
  confirmCanvasGeneration,
  settleCanvasGeneration,
  discardCanvasGeneration,
  onCanvasBatchCreated,
}, ref) {
  const importTarget = { target_project_id: trayBinding?.assignment?.projectId || activeProjectId,
    target_workspace_id: workspace.id || undefined };
  // 모델/파라미터/비용 로직은 useModels 훅으로 추출(동작 100% 보존). 로드 실패는 setError 로 보고.
  // 그룹 사용 모델 정책(앱 수준 모듈 저장소) — 못 쓰는 모델은 목록에서 빼고, 이미 고른 것이면 제출만 막는다.
  const modelPolicy = useModelPolicy();
  const [costPrompt, setCostPrompt] = useState("");
  // 보이스 체인지·번역의 견적 문맥 — 넣은 영상에서 실제로 읽은 길이(아래 트레이 effect 가 채운다).
  const [costContext, setCostContext] = useState<VideoCostContext | null>(null);
  const [videoLengthFailed, setVideoLengthFailed] = useState(false);
  // 휠 클릭으로 연 캔버스 창은 메인 창 하단에 보이던 종류·모델·옵션으로 시작한다 — 복원은 초기값 길로(useModels 의 policy.initial*)
  const [handoff] = useState(() => takeCanvasHandoff()?.prompt ?? null);
  const { type, setType, model, setModel, markModelSelection, modelPickedByUser, firstAllowed,
          currentModel: readSelectedModel, loadedParams, tunable, constraints, typeModels, modelName,
          optionValues, setOptionValues, setOpt, cost, costLoading, paramsModel, paramsLoading, paramsError, retryParams,
          pendingOptsRef, setOpenRef, params: schemaParams, selectedBlocked, typeFullyBlocked } =
    useModels((msg) => setError(msg), { allowed: modelPolicy.allowed, ready: modelPolicy.status !== "loading", costPrompt, costContext,
      initialType: handoff?.type as "image" | "video" | "audio" | undefined, initialModel: handoff?.model, initialOpts: handoff?.params });
  // Audio 의 일(TTS·Voice Change·Translate)은 모델에서 나온다 — 재사용·복원이 모델만 돌려줘도 같은 일로 돌아온다.
  const audioTask = audioTaskOf(model);
  // 보이스 체인지·번역은 영상 1개가 입력이라 레퍼런스 칸을 늘 쓴다(접혀 있어도 칸으로 — 인라인 칩으로 가지 않게).
  const trayMode = expanded || isVideoVoiceModel(model);
  const lastTtsModelRef = useRef("");
  useEffect(() => { if (isTtsModel(model)) lastTtsModelRef.current = model; }, [model]);
  // 이 타입을 통째로 못 써서 고를 모델이 없으면 "모델을 선택하세요" 대신 이유를 말한다(코덱스 P2).
  const modelBlockedMessage = audioModelBlocked(model) || (typeFullyBlocked && !isVideoVoiceModel(model)
    ? `이 그룹에서 쓸 수 있는 ${type === "video" ? "영상" : type === "audio" ? "오디오" : "이미지"} 모델이 없습니다. 매니저에게 문의하세요.`
    : submitBlockMessage(modelPolicy, model, modelName));
  const [countState, setCountState] = useState(1); // 한 번에 N장 생성(배치) — 내부 폴백
  const count = countProp ?? countState; // App 이 배치수를 보유하면 컨트롤드(카드 툴바와 공유)
  // SpotlightGenerateControls 는 Dispatch<SetStateAction<number>> 를 기대하므로 함수형 업데이트도 받는다.
  const setCount = (v: number | ((prev: number) => number)) => {
    const n = typeof v === "function" ? v(count) : v;
    (onCountChange ?? setCountState)(n);
  };
  const [open, setOpen] = useState<string | null>(null); // 열린 드롭다운 키(파라미터명 또는 'model')
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [importingRefs, setImportingRefs] = useState(0); // 올리는 중인 레퍼런스(놓은 파일·붙여 넣은 그림) — 끝날 때까지 제출하지 않는다(규칙 52)
  const readDropIdentity = useMvboardDropIdentity();
  // 오류를 밖(App)에도 알린다 — 프롬프트가 숨겨져 있으면 여기 .sl-error 는 안 보이기 때문이다.
  //  콜백은 ref 로 잡아 두어 부모가 익명 함수를 넘겨도 매 렌더마다 다시 돌지 않게 한다.
  const errorChangeRef = useRef(onErrorChange);
  errorChangeRef.current = onErrorChange;
  useEffect(() => {
    errorChangeRef.current?.(error);
  }, [error]);
  // setOpt 가 옵션 선택 후 드롭다운을 닫도록 훅에 setOpen 등록(open/setOpen 은 UI 상태로 컴포넌트에 잔류).
  setOpenRef.current = setOpen;
  // 옵션 팝오버(모델·비율·고급 등)가 열린 동안 바깥을 클릭하면 닫는다. 지금까진 값 선택/Escape 로만 닫혀
  // '바깥 클릭해도 계속 떠 있던' 문제를 보완. 클릭이 어떤 .sl-chip-wrap(칩+팝오버 묶음) 안이면 유지, 밖이면 닫기.
  // capture 단계라 내부에서 stopPropagation 해도 판정이 먼저 돈다(칩 재클릭 토글은 이후 onClick 이 처리).
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && t.closest(".sl-chip-wrap")) return;
      setOpen(null);
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [open]);
  // 계정·CLI 연결 상태(크레딧·이메일 부차 정보) — 데이터 도메인 훅으로 분리(IME·에디터 무관).
  const { account, checkAccount } = useAccountStatus(workspace);
  // 프롬프트를 숨겨도 상태줄은 화면 우측 하단에 남으므로 폴링은 계속한다 — 멈추면 점 색이
  // 숨긴 순간에 얼어붙어 '연결됨'인데 실제로는 끊긴 상태를 보여 준다. (숨은 탭 쉼은 훅 안에 있다.)
  const { hubOk, agentOn, hfHold } = useSpotlightAgentStatus();
  // @/# 피커
  const [mention, setMention] = useState<SpotlightMention>(null);
  // 알약을 클릭해 텍스트로 풀어 이름 편집 중인 노드 — 그 안에서는 @가 멘션으로 재감지되지 않게 한다.
  const editingTokenNodeRef = useRef<Node | null>(null);
  const [hIdx, setHIdx] = useState(0);
  const [assetCtx, setAssetCtx] = useState(readSpotlightAssetCtx);
  const { allSources, sourceList, tagCounts, tagFilter, tagList, setTagFilter } =
    useSpotlightMentionSources(mention, assetCtx.project);
  // ── 확장(+) 레퍼런스 트레이 + Canvas 씬 카드 양방향 바인딩 — useSpotlightTray 훅으로 추출(동작 보존).
  //  외부 파일 임포트(importExternalFilesAsRefs)는 카드/에셋 도메인이라 컴포넌트에 남기고 콜백으로 주입.
  //  화살표로 감싸는 이유: importExternalFilesAsRefs 는 아래(선언 순서상 뒤)에 있어 호출 시점(드롭=마운트 후)에만 참조 → TDZ 회피.
  const {
    trayRefs, setTrayRefs, localTrayRefs, setLocalTrayRefs, trayReady, sceneMode, withFreshTrayUids,
    addAssetToTray, removeTrayRef, onTrayKeyDown, onTrayDragOver, onTrayDrop,
    reorderTray,
  } = useSpotlightTray({
    importTarget,
    trayBinding,
    onTrayBindingRefsChange,
    onImportFiles: (files) => importExternalFilesAsRefs(files),
  });
  const [promptTick, setPromptTick] = useState(0); // contentEditable 텍스트 변경 신호(트레이 역할 배지 갱신)
  const editorRef = useRef<HTMLDivElement>(null);
  // 다음 프롬프트 포커스를 허용할지 — 편집창을 직접 클릭(mousedown)했거나, 명시적 포커스 요청
  // (Ctrl+K·재사용) 직전에 true 로 세운다. 캔버스탭에선 이 플래그 없이 잡힌 포커스(자동·새로고침 복원·
  // 프로그램)를 focusin 에서 즉시 해제해, 프롬프트가 클릭 없이는 타이핑을 못 받게 한다.
  const allowFocusRef = useRef(false);
  const listRef = useRef<HTMLDivElement>(null);
  const composingRef = useRef(false);
  // 프롬프트 기록(쉘식 ↑↓): historyRef=제출 기록(오래된→최신), histIdxRef=탐색 위치(-1=라이브)
  const historyRef = useRef<HistEntry[]>(loadHistory());
  const histIdxRef = useRef(-1);
  // 드래그해서 불러온 원본 gen id — 다음 생성의 자동 히스토리(원본→파생) 부모. 제출 시 1회 소모.
  const dragParentRef = useRef<string | null>(null);

  // 트레이 역할 배지 갱신 신호 — 안정된 콜백으로 만들어 토큰 훅 blur effect 가 원본처럼 model/trayRefs 변화 때만 재구독되게 한다.
  const bumpPromptTick = useCallback(() => setPromptTick((n) => n + 1), []);
  const [promptLength, setPromptLength] = useState(0); // 글자 수 표시용 — 견적(costPrompt)은 대본 모델만 글을 넘긴다
  useEffect(() => {
    const raw = editorRef.current ? serialize(editorRef.current, false).text : ""; // 공백도 치는 즉시 센다
    setPromptLength(raw.length);
    setCostPrompt(isTtsModel(model) ? raw.trim() : "");
  }, [model, promptTick]);
  // `[` 오디오 태그 목록(ElevenLabs v4·v3) — 검색어(null = 닫힘). 글이 바뀔 때(promptTick)·커서가 움직일 때(onCaretMove)·엔진을 바꿀 때 다시 잰다.
  //  Esc 로 닫은 그 `[` 에서는 다시 열지 않는다 — 친 글은 남긴다(대본의 `[` 가 글자일 수도 있다).
  const tagsOn = audioTagModel(model, optionValues.variant);
  const [atagQuery, setAtagQuery] = useState<string | null>(null);
  const [atagIdx, setAtagIdx] = useState(0);
  const atagDismissRef = useRef<{ node: Text; idx: number } | null>(null);
  const syncAudioTag = () => {
    const ed = editorRef.current;
    const t = ed && tagsOn && !composingRef.current && document.activeElement === ed
      && !detectMention(ed, editingTokenNodeRef.current) ? audioTagTrigger(ed) : null;
    const d = atagDismissRef.current;
    const dismissed = !!t && !!d && d.node === t.node && d.idx === t.idx;
    if (!dismissed) atagDismissRef.current = null;
    setAtagQuery(t && !dismissed ? t.query : null);
  };
  useEffect(() => syncAudioTag(), [tagsOn, promptTick]);
  useEffect(() => setAtagIdx(0), [atagQuery]);
  const atagItems = useMemo(() => (atagQuery === null ? [] : audioTagMatches(atagQuery)), [atagQuery]);
  // replaceQuery = `[검색어` 자리를 바꾼다 — [+ Tag] 창에서는 `[` 목록이 열려 있을 때만(Esc 로 닫은 `[` 는 글자로 둔다).
  const putAudioTag = (tag: string, replaceQuery = true) => {
    const ed = editorRef.current;
    if (!ed) return;
    insertAudioTag(ed, tag, replaceQuery);
    onEditorInput(); // DOM 을 직접 넣어 input 이 오지 않는다(붙여넣기와 같다)
  };
  // 보이스 체인지·번역 — 넣은 영상 1개의 실제 길이를 읽어 견적 문맥으로 둔다. 영상·계정·연결이 바뀌면 앞 측정을 버리고,
  //  못 읽으면 문맥 없이 둔다(견적·제출 모두 막힘 — 기본 길이를 만들지 않는다).
  const videoInput = isVideoVoiceModel(model) && !videoVoiceReferenceError(trayRefs) ? trayRefs[0] : null;
  const videoInputRef = videoInput ? videoVoiceInputRef(videoInput) : "";
  const videoInputPath = videoInput?.file_path ?? "";
  const measureScope = `${getAccountNamespace()}\0${getConnectionKey()}`;
  useEffect(() => {
    setCostContext(null);
    setVideoLengthFailed(false);
    if (!videoInputRef) return;
    let alive = true;
    void videoCostContext(model, [{ type: "video", file_path: videoInputPath, asset_content_id: videoInputRef === videoInputPath ? undefined : videoInputRef }])
      .then((measured) => {
        if (!alive) return;
        if (!measured) setVideoLengthFailed(true);
        else setCostContext(measured);
      });
    return () => { alive = false; };
    // model 은 두 워크플로 사이를 오가도 같은 영상이면 다시 재지 않는다(입력 식별자·경로·계정이 기준).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videoInputRef, videoInputPath, measureScope]);
  // 전역 어셋 버전 표 구독 — 원본이 바뀌면 트레이/멘션/인라인 칩/입력창 토큰 썸네일을 다시 그린다.
  const assetVersionTick = useSyncExternalStore(
    subscribeAssetVersions,
    assetVersionsSnapshot,
    assetVersionsSnapshot,
  );
  // 어셋 파일 실시간 변경 신호(WS→BroadcastChannel) 수신 → 트레이가 참조하는 asset 프로젝트를
  // 다시 읽어 전역 버전 표를 갱신한다. 트레이 전용 asset(캔버스 카드에 없는 것)도 실시간 반영되게.
  const trayRefsRef = useRef(trayRefs);
  trayRefsRef.current = trayRefs;
  const registeringRefs = useRef(new Set<string>());
  const demandFingerprint = useRef("");
  const demandEpoch = useRef(0);
  const promptReferences = () => {
    // Library 편집 중에는 0.5초 늦게 저장되는 초안보다 현재 편집기가 우선이다.
    const stored = bindingKeyRef.current === null ? null : readLibraryDraft(libraryDraftStoreKey);
    return [...localTrayRefs, ...(editorRef.current ? serialize(editorRef.current).refs : []),
      ...(stored?.trayRefs || []), ...(stored?.parts.flatMap(part => part?.t === "chip" ? [part.ref] : []) || [])]
      .filter(ref => !!ref.target_project_id && !isLiveProjectRef(ref));
  };
  const reportDemand = (operation: OperationContext, fingerprint: string, pending: boolean, progress: boolean) =>
    dispatchAppEvent<AssetSyncDemand>(APP_EVENTS.assetSyncDemand, { source: "prompt", operation, fingerprint, pending, progress });
  const readDemand = () => {
    const op = captureOperationContext(workspace);
    const refs = libraryDraftStoreKey === libraryDraftKey() ? promptReferences() : [];
    const fingerprint = refs.length ? JSON.stringify([bindingKey, op.sessionEpoch, refs.map(assetRefFields)]) : "";
    return { op, fingerprint };
  };
  useCustomEvent(APP_EVENTS.assetSyncReady, (event) => {
    const detail = (event as CustomEvent<{ receipts: AssetSyncReceipt[]; items: AssetSyncReceipt[]; operation: OperationContext }>).detail;
    if (!detail) return;
    const turn = demandEpoch.current;
    const initial = demandFingerprint.current;
    const sync = async (active: () => boolean) => {
      const current = () => active() && !document.hidden && turn === demandEpoch.current
        && isOperationContextCurrent(detail.operation) && libraryDraftStoreKey === libraryDraftKey();
      if (!current()) return;
      const references = promptReferences();
      if (!references.length) return;
      const local = indexAssetReceipts(detail.items, detail.operation.serverOrigin);
      const receipts = [...detail.receipts];
      let indexed = indexAssetReceipts(receipts, detail.operation.serverOrigin);
      // 타 PC의 대기열·캔버스에는 없는 Library 전용 참조도 현재 루트를 검증받는다.
      const byProject = new Map<string, Map<string, Set<string>>>();
      for (const ref of references) {
        const cid = referenceContentId(ref);
        if (!cid || !ref.target_project_id || isLiveProjectRef(ref) || indexed(ref).ready.some(receipt =>
          usableReceipt(ref, receipt))) continue;
        let ids = byProject.get(ref.target_project_id);
        if (!ids) byProject.set(ref.target_project_id, ids = new Map());
        let previous = ids.get(cid);
        if (!previous) ids.set(cid, previous = new Set());
        if (ref.server_location) previous.add(ref.server_location.location_id);
      }
      for (const [project, ids] of byProject) for (const batch of chunked([...ids.keys()])) {
        if (!current()) return;
        const previous = Object.fromEntries(batch.filter(cid => ids.get(cid)!.size).map(cid => [cid, [...ids.get(cid)!]]));
        try {
          const resolved = await api.resolveManagedAssets(batch, project, previous);
          if (!current()) return;
          receipts.push(...resolved.items.filter(receipt => receipt.state === "ready" && !!receipt.owner_uid && !!receipt.storage_id
            && receipt.server_origin?.replace(/\/$/, "") === detail.operation.serverOrigin.replace(/\/$/, "")));
        } catch { /* 서버가 끊겼으면 기존 참조를 유지하고 다음 상태 확인에서 다시 묻는다. */ }
      }
      if (!current()) return;
      indexed = indexAssetReceipts(receipts, detail.operation.serverOrigin);
      const missing = references.filter(ref => !indexed(ref).ready.some(row => usableReceipt(ref, row)));
      const sources = missing.filter(ref => !ref.asset_content_id || (!ref.server_location && !local(ref).all.length));
      const keyOf = (ref: ChipRef) => JSON.stringify([ref.target_project_id, ref.file_path, referenceContentId(ref)]);
      const unique = new Map(sources.map(ref => [keyOf(ref), ref]));
      const registeredIds = new Map<string, string>();
      for (const [id, ref] of unique) {
        if (!current()) return;
        if (initial !== demandFingerprint.current) break;
        const key = detail.operation.sessionEpoch + "/" + id;
        if (registeringRefs.current.has(key)) continue;
        registeringRefs.current.add(key);
        try {
          const registered = await api.registerAssetReference(ref.file_path, { target_project_id: ref.target_project_id,
            target_workspace_id: detail.operation.workspaceId || undefined }, ref.asset_content_id);
          if (!current()) return;
          if (!ref.asset_content_id && registered.asset_content_id
            && (!referenceContentId(ref) || referenceContentId(ref) === registered.asset_content_id))
            registeredIds.set(id, registered.asset_content_id);
        } catch { /* 다음 확인에서 다시 등록한다. */ }
        finally { registeringRefs.current.delete(key); }
      }
      if (!current()) return;
      const promote = <T extends ChipRef>(ref: T): T => {
        if (isLiveProjectRef(ref)) return ref;
        const id = registeredIds.get(keyOf(ref));
        const next = id && !ref.asset_content_id ? { ...ref, asset_content_id: id } : ref;
        return indexed(next).ready.reduce<T>((value, receipt) => promoteAssetReference(value, receipt), next);
      };
      setLocalTrayRefs(previous => {
        if (!current()) return previous;
        const next = previous.map(promote);
        return next.some((ref, index) => ref !== previous[index]) ? next : previous;
      });
      let changed = false;
      for (const node of editorRef.current?.querySelectorAll<HTMLElement>(".inline-ref[data-ref]") || []) {
        try {
          const before = JSON.parse(node.dataset.ref!) as ChipRef;
          const after = promote(before);
          if (after !== before) { node.dataset.ref = JSON.stringify(after); changed = true; }
        } catch { /* 손상된 칩은 기존 편집 복구 경로로 남긴다. */ }
      }
      if (changed) setPromptTick(tick => tick + 1);
      if (bindingKeyRef.current !== null) {
        const stored = readLibraryDraft(libraryDraftStoreKey);
        if (stored) {
          const draft = { parts: stored.parts.map(part => part.t === "chip" ? { ...part, ref: promote(part.ref) } : part),
            trayRefs: stored.trayRefs.map(promote) };
          if (JSON.stringify(draft) !== JSON.stringify(stored)) {
            writeLibraryDraft(libraryDraftStoreKey, draft);
            setPromptTick(tick => tick + 1);
          }
        }
        const parts = draftParse(libraryDraftRef.current);
        const promoted = parts.map(part => part.t === "chip" ? { ...part, ref: promote(part.ref) } : part);
        if (JSON.stringify(parts) !== JSON.stringify(promoted)) libraryDraftRef.current = JSON.stringify(promoted);
      }
      const transferring = references.some(ref => local(ref).all.some(row => ["queued", "uploading"].includes(row.state)));
      return { pending: !!missing.length || transferring, progress: transferring || references.some(ref => promote(ref) !== ref) };
    };
    return joinAssetSync(detail.operation, async active => {
      let result;
      try {
        result = await sync(active);
      } finally {
        // 새 편집·언마운트가 이미 보고한 수요는 이전 응답으로 덮지 않는다.
        if (turn === demandEpoch.current && initial === demandFingerprint.current) {
          if (result) reportDemand(detail.operation, initial, result.pending, result.progress);
          else {
            // 중단된 실행의 대기는 풀되, 표시 복귀 때 다시 확인할 트레이는 유지한다.
            const { op, fingerprint } = readDemand();
            demandFingerprint.current = fingerprint;
            reportDemand(op, fingerprint, !!fingerprint && fingerprint !== initial, false);
          }
        }
      }
    });
  });
  const promptAssetProjectsKey = useMemo(() => {
    const projects = new Set<string>();
    const inlineRefs = editorRef.current ? serialize(editorRef.current).refs : [];
    for (const ref of [...trayRefs, ...inlineRefs]) {
      if (!ref.file_path?.startsWith("asset:")) continue;
      const project = ref.file_path.slice(6).split("|")[0];
      if (project) projects.add(project);
    }
    return [...projects].sort().join("|");
  }, [trayRefs, promptTick]);
  // 붙어 있는 참조 이미지 수(트레이 + 프롬프트 안 칩) — GPT 2.6 SVG 는 참조와 함께 못 쓴다(띠·Generate 잠금·Set 창 svg 잠금)
  const imageRefCount = useMemo(() => {
    const inlineRefs = editorRef.current ? serialize(editorRef.current).refs : [];
    return [...trayRefs, ...inlineRefs].filter((ref) => ref.type === "image").length;
  }, [trayRefs, promptTick]);
  const svgRefBlocked = isSvgWithReferences(model, optionValues, imageRefCount);
  const trayAssetVerInFlightRef = useRef<Set<string>>(new Set());
  const refreshTrayAssetVersions = useCallback((changed: string[] = [], fresh = false) => {
    const inlineRefs = editorRef.current ? serialize(editorRef.current).refs : [];
    runAssetVersionRefresh(
      assetProjectsFromRefs([...trayRefsRef.current, ...inlineRefs], changed),
      trayAssetVerInFlightRef.current,
      fresh,
    );
  }, []);
  useEffect(() => {
    const bc = openAssetBroadcast();
    if (!bc) return;
    bc.onmessage = (event) => {
      if (event.data?.type !== ASSET_CHANNEL_MESSAGES.assetsUpdated) return;
      const changed: string[] = Array.isArray(event.data.projects) ? event.data.projects : [];
      refreshTrayAssetVersions(changed);
    };
    return () => bc.close();
  }, [refreshTrayAssetVersions]);
  // 새 레퍼런스가 트레이나 인라인 칩에 들어온 직후에도 버전표를 채우고 실제 폴더를 감시 등록한다.
  // 이것이 없으면 첫 포커스 안전망 전까지 v 없는 썸네일 주소가 남아 즉시 덮어쓰기를 놓칠 수 있다.
  useEffect(() => {
    if (!promptAssetProjectsKey) return;
    refreshTrayAssetVersions([], true);
  }, [promptAssetProjectsKey, refreshTrayAssetVersions]);
  // 창을 다시 볼 때는 watchdog 미설치/이벤트 누락도 복구하도록 서버 캐시를 건너뛴다.
  useEffect(
    () => addFocusRefreshListener(() => refreshTrayAssetVersions([], true)),
    [refreshTrayAssetVersions],
  );
  // 미디어 레퍼런스 토큰(@image1/<<<video1>>>) → 색 있는 알약 정규화 — useSpotlightTokenWrap 훅으로 추출(동작 보존).
  //  editingTokenNodeRef 는 멘션 감지와 공유하므로 컴포넌트 소유, 훅엔 주입(blur 에서 null 로만 해제).
  //  scheduleLiveWrap 은 아래 onEditorInput/onCaretMove 가 (이벤트 시점에) 참조 — 선언 순서상 forward 참조지만 호출은 마운트 후라 안전.
  const { resolveTokenMedia, scheduleLiveWrap } = useSpotlightTokenWrap({
    model,
    trayRefs,
    editorRef,
    editingTokenNodeRef,
    composingRef,
    onPromptChanged: bumpPromptTick,
    assetVersionTick,
  });

  const updatePlaceholder = () => {
    const ed = editorRef.current;
    if (ed) ed.toggleAttribute("data-empty", !hasContent(ed));
  };

  useEffect(() => {
    // 캔버스(구성)탭에선 자동 포커스하지 않는다 — 카드를 선택해 r/g/b 등 단축키를 쓰려는데 프롬프트가
    // 포커스를 쥐고 있으면 글자로 새기 때문. 프롬프트는 사용자가 직접 클릭했을 때만 타이핑되게.
    if (!inCompose) editorRef.current?.focus();
    updatePlaceholder();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 캔버스(구성)탭에선 프롬프트가 '직접 클릭' 없이 포커스를 얻으면 즉시 해제한다 → 카드 선택 후
  // r/g/b 등 캔버스 단축키가 프롬프트로 새지 않게. 자동 포커스·새로고침 시 브라우저 포커스 복원·
  // 프로그램 포커스를 모두 focusin 에서 차단. 편집창 클릭(mousedown)이나 명시적 요청(Ctrl+K·재사용)은
  // allowFocusRef 로 허용. inCompose 가 바뀔 때 재부착.
  useEffect(() => {
    const ed = editorRef.current;
    if (!ed) return;
    const onFocusIn = () => {
      if (inCompose && !allowFocusRef.current) ed.blur();
      allowFocusRef.current = false;
    };
    const arm = () => {
      allowFocusRef.current = true;
    };
    // 포커스가 빠지면 arm 플래그도 반드시 초기화 — 이미 포커스된 상태에서 재클릭(mousedown 만 발생,
    // focusin 없음)해 플래그가 남아, 다음 프로그램 포커스가 오탐 허용되던 것 방지.
    const onFocusOut = () => {
      allowFocusRef.current = false;
    };
    ed.addEventListener("focusin", onFocusIn);
    ed.addEventListener("focusout", onFocusOut);
    ed.addEventListener("mousedown", arm);
    ed.addEventListener("touchstart", arm, { passive: true });
    return () => {
      ed.removeEventListener("focusin", onFocusIn);
      ed.removeEventListener("focusout", onFocusOut);
      ed.removeEventListener("mousedown", arm);
      ed.removeEventListener("touchstart", arm);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inCompose]);

  // Ctrl/⌘+K(또는 툴바 버튼)·프롬프트 dock 자동표시 → 포커스 요청. 단 캔버스(구성)탭에선 무시한다 —
  // dock 이 promptVisible 로 focusPrompt 를 자동 발신하므로, 여기서 허용하면 캔버스에서도 프롬프트가
  // 포커스를 가져가 단축키가 새기 때문. 캔버스에선 프롬프트를 직접 클릭해야 타이핑.
  useCustomEvent(APP_EVENTS.focusPrompt, () => {
    if (inCompose) return;
    allowFocusRef.current = true;
    editorRef.current?.focus();
  });

  // 카드의 '재사용' 버튼 → 그 생성물의 프롬프트+옵션을 입력바로 불러온다(드래그 없이 버튼으로도).
  //  (캔버스 생성결과 팝업 등에서 dispatchAppEvent(reusePrompt, id) 로 호출. useCustomEvent 가 항상
  //   최신 reusePromptFromGen 을 부르므로 stale 없음.)
  useCustomEvent(APP_EVENTS.reusePrompt, (e) => {
    const id = (e as CustomEvent<string>).detail;
    if (id) void reusePromptFromGen(id);
  });

  // ── 카드별 프롬프트 초안 동기화 (레퍼런스 트레이 sync 와 같은 fingerprint 방식) ──
  //  초안은 parts(JSON)로 저장 → 순수 텍스트뿐 아니라 인라인 소스칩까지 왕복 보존.
  //  (A) 바인딩 전환(카드↔카드, 라이브러리↔씬) 처리 · (B) 편집 시 현재 카드에 저장.
  const bindingKey = trayBinding?.key ?? null;
  const bindingPrompt = trayBinding?.prompt ?? ""; // JSON(PromptPart[]) 또는 "" (없음)
  const bindingPromptKey = trayBinding?.promptKey ?? null; // 연결 텍스트 변경 감지(같은 카드에서 파생 반영)
  // 지금의 묶임 — 응답을 기다린 뒤에 레퍼런스·프롬프트를 넣는 길(외부 파일 가져오기·'레퍼런스로 사용'·프롬프트 재사용)이 본다.
  //  기다리는 사이 고른 카드가 바뀌었으면 넣지 않는다: 트레이·입력칸은 이미 새 카드의 것이라, 넣으면 **새 카드에 저장**된다(Codex 검토).
  //  재사용과 드롭은 돌아온 카드에 옛 응답이 섞이지 않게 중간 전환도 감지한다.
  const bindingKeyRef = useRef(bindingKey);
  const bindingTurnRef = useRef(0);
  if (bindingKeyRef.current !== bindingKey) bindingTurnRef.current += 1;
  bindingKeyRef.current = bindingKey;
  const reuseSeqRef = useRef(0); // 프롬프트 재사용 요청의 순번 — 나중에 누른 것이 이긴다(응답이 뒤바뀌어 와도)
  // 교체만 순번을 올린다. 연속 @ 추가와 파일 가져오기는 서로를 취소하지 않는다.
  const startPromptWork = (replace = false) => {
    const turn = bindingTurnRef.current;
    const seq = replace ? ++reuseSeqRef.current : reuseSeqRef.current;
    return () => bindingTurnRef.current === turn && reuseSeqRef.current === seq;
  };
  const roleMenu = useSeedanceRoleMenu({
    scope: JSON.stringify([bindingKey, bindingPromptKey, model]),
    model, mode: optionValues.mode,
    ready: !paramsLoading && paramsModel === model && readSelectedModel() === model,
    active: expanded && visible,
    trayRefs, editorRef, allowFocusRef, resolveMedia: resolveTokenMedia,
    onEdited: () => {
      editingTokenNodeRef.current = null;
      histIdxRef.current = -1;
      setMention(null);
      updatePlaceholder();
      bumpPromptTick();
    },
  });
  const lastPromptFpRef = useRef<string>("");
  // undefined = 아직 한 번도 안 돎. 처음 실행은 '라이브러리 → 씬 전환'이 아니다 — 캔버스 탭으로 켜졌을 때 빈 편집기를 라이브러리 초안으로
  //  적지 않고, 라이브러리로 켜졌을 때는 담아 둔 초안을 되살린다(Jay 결정 5B, Codex C17).
  const prevBindingKeyRef = useRef<string | null | undefined>(undefined);
  // 초안 키는 켤 때의 계정으로 고정한다 — 읽은 계정과 쓰는 계정이 갈리면 A 의 글을 B 키로 적을 수 있다(로그인 직후 다시 읽기 전, Codex 5B 리뷰).
  const [libraryDraftStoreKey] = useState(libraryDraftKey);
  const [storedLibraryDraft] = useState(() => readLibraryDraft(libraryDraftStoreKey)); // 같은 브라우저에 담아 둔 라이브러리 초안(켤 때 한 번)
  const libraryDraftRef = useRef<string>(storedLibraryDraft ? JSON.stringify(storedLibraryDraft.parts) : ""); // 비-씬(라이브러리) 프롬프트 보관
  // 되살린 직후의 내용 지문 — 되살리기만 하고 고치지 않았으면 담지 않는다(오래된 탭이 손대지 않고 다른 탭의 새 초안을 덮지 않게, Codex 5B 리뷰).
  const restoredDraftFpRef = useRef<string | null>(null);
  // 담아 둔 트레이는 다음 그리기부터 상태에 들어온다 — 그 전의 판정은 빈 트레이로 견줘 되살리기를 고친 것으로 오인했다(Codex 5B 재리뷰).
  const trayRestorePendingRef = useRef(!!storedLibraryDraft?.trayRefs.length);
  const draftFingerprint = (draft: LibraryPromptDraft) => JSON.stringify([draft.parts, draft.trayRefs]);
  const draftParse = (s: string): PromptPart[] => {
    if (!s) return [];
    let p: unknown;
    try {
      p = JSON.parse(s);
    } catch {
      return [{ t: "text", v: s }]; // 옛 순수텍스트 초안 하위호환(JSON 아님 → 원문 텍스트)
    }
    // JSON 이지만 배열이 아니면(숫자/객체) 원문을 텍스트로 — 내용 손실 방지.
    if (!Array.isArray(p)) return [{ t: "text", v: s }];
    // 원소 검증 — text 는 문자열 v, chip 은 ref 객체만. 손상 씬/localStorage/import 의 [null]·
    //  {t:'text',v:1} 같은 값이 restoreParts 에서 p.t/p.v.split 예외를 내던 것 차단.
    const out: PromptPart[] = [];
    for (const it of p) {
      if (!it || typeof it !== "object") continue;
      const rec = it as Record<string, unknown>;
      if (rec.t === "text" && typeof rec.v === "string") out.push(it as PromptPart);
      else if (rec.t === "chip" && rec.ref && typeof rec.ref === "object") out.push(it as PromptPart);
    }
    // 배열이었으나 유효 PromptPart 가 하나도 없으면(예: 텍스트노드에 쓴 ["prompt"]·[1]) 원문을 텍스트로.
    //  (빈 배열 []=의도된 빈 프롬프트는 그대로 빈 결과.)
    if (!out.length && p.length) return [{ t: "text", v: s }];
    return out;
  };
  useEffect(() => {
    const prev = prevBindingKeyRef.current;
    prevBindingKeyRef.current = bindingKey;
    const ed = editorRef.current;
    if (!ed) return;
    if (bindingKey === null) {
      // 씬 → 라이브러리 이탈: 보관해둔 라이브러리 프롬프트 복원(직전이 씬이었을 때만). 처음 실행이면 담아 둔 초안이 있을 때만.
      if (prev !== null && (prev !== undefined || libraryDraftRef.current)) {
        restoreParts(ed, draftParse(libraryDraftRef.current));
        restoredDraftFpRef.current = draftFingerprint({
          parts: serializeParts(ed),
          // 처음 실행이면 트레이는 아직 상태에 안 들어왔다(아래 effect 가 놓는다) — 담아 둔 값으로 견준다
          trayRefs: prev === undefined ? storedLibraryDraft?.trayRefs ?? [] : localTrayRefs.map(({ uid: _uid, ...ref }) => ref),
        });
        scheduleLiveWrap();
        updatePlaceholder();
        bumpPromptTick();
      }
      return;
    }
    // 라이브러리 → 씬 진입: 현재(라이브러리) 프롬프트를 보관해 이탈 시 되살린다.
    if (prev === null) libraryDraftRef.current = JSON.stringify(serializeParts(ed));
    // 카드 전환마다 그 카드 초안 복원. lastPromptFp 를 맞춰 (B)가 복원을 편집으로 오인해 되-저장하지 않게.
    //  지문은 원문이 아니라 되살린 편집기의 저장 형식이다 — 평문·빈 글자 원문은 저장 형식(`[]`·조각 JSON)과 달라, 고르기만 해도 카드에
    //  다시 저장돼 되돌리기 기록이 하나 늘었다(첫 Ctrl+Z 가 헛돎 — 2026-10-22 격리 실측).
    restoreParts(ed, draftParse(bindingPrompt));
    lastPromptFpRef.current = JSON.stringify(serializeParts(ed));
    scheduleLiveWrap(); // 트레이 refs 정착 후 @토큰 알약화(미디어 해석 타이밍 안전)
    updatePlaceholder();
    bumpPromptTick();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bindingKey, bindingPromptKey]);

  // ── 연결된 모델 노드 → 하단 모델 적용(카드 전환·모델노드 변경 시만). 라이브러리 탭 오염 방지: 씬 진입 때
  //    현재 모델을 저장해 두고, 씬 이탈(binding=null) 때 복원한다. useModels 의 type→기본모델 자동선택과
  //    경쟁하지 않게 'ALLOWED 로 타입 추론 → pendingOpts → setType/setModel' 순서. ALLOWED 밖이면 적용 안 함(폴백 금지).
  const bindingModel = trayBinding?.model ?? null;
  const bindingModelKey = trayBinding?.modelKey ?? null;
  const savedLibModelRef = useRef<{
    type: "image" | "video" | "audio";
    model: string;
    opts: Record<string, string | number | boolean>;
    explicit: boolean; // 라이브러리에서 그 모델을 사용자가 골랐는지(자동 선택이면 복원도 자동으로)
  } | null>(null);
  const prevBindingKeyModelRef = useRef<string | null>(null);
  // 모델 적용 공통 — 목표 모델이 현재와 같으면 setModel 이 no-op(=params effect 안 돎)이라 옵션이 안 실린다.
  // 그 경우 옵션을 직접 반영하고, 다르면 pendingOpts 예약 후 type/model 전환(params 로드 시 옵션 덮음).
  //  explicit=false 로 부르면 '자동으로 고른 모델을 그대로 되돌린 것'이라 나중에 정책이 바뀌면 다시 고를 수 있다
  //  (씬을 보기만 하고 돌아온 라이브러리 복원 — 코덱스 P2).
  const applyModelCfg = (
    t: "image" | "video" | "audio",
    m: string,
    rawOpts: Record<string, string | number | boolean>,
    explicit = true,
  ) => {
    // 씬 카드에 저장된 params 는 필터를 안 거쳤을 수 있다 — 숨김 파라미터(is_inpaint 등)가
    // 이 경로로 body 에 되살아나지 않게 여기서 걸러낸다(코덱스 검토).
    const opts = stripHiddenParams(rawOpts);
    if (m === model) {
      // 같은 모델이면 params effect 가 안 돌아 기본값 병합이 없다 — 실효 기본값 위에 얹는다(mode 등 빈 키 방지).
      // 값은 그대로여도 '이 모델을 쓰기로 한 출처'는 남겨야, 나중에 그 모델이 제한돼도 작업 중에 안 바뀐다.
      markModelSelection(explicit);
      // 옵션을 아직 못 받았으면 받은 뒤 이 값이 들어가야 한다 — 앞 카드의 예약값이 남으면 그 값(길이 등)으로 생성된다
      if (!loadedParams(m)) pendingOptsRef.current = { model: m, opts };
      setOptionValues(withEffectiveDefaults(schemaParams, m, opts));
    } else {
      pendingOptsRef.current = { model: m, opts };
      setType(t);
      setModel(m, explicit);
    }
  };
  useEffect(() => {
    const prev = prevBindingKeyModelRef.current;
    prevBindingKeyModelRef.current = bindingKey;
    // 라이브러리 → 씬 진입: 지금(씬 모델 적용 전=라이브러리) 모델 상태를 저장.
    if (prev === null && bindingKey !== null)
      savedLibModelRef.current = { type, model, opts: optionValues, explicit: modelPickedByUser() };
    if (bindingKey === null) {
      // 씬 → 라이브러리 이탈: 저장한 라이브러리 모델 복원(그때의 선택 출처까지 그대로 되돌린다).
      const s = savedLibModelRef.current;
      if (prev !== null && s?.model) applyModelCfg(s.type, s.model, s.opts, s.explicit);
      savedLibModelRef.current = null;
      return;
    }
    // 연결된 모델 적용 — model id 로 타입 추론(cfg.type 보다 우선). ALLOWED 밖이면 적용 안 함(폴백 금지).
    //  보이스 체인지·번역은 목록 밖이지만 Audio 의 일이다 — inferModelType 이 같이 안다(Codex B-2).
    if (bindingModel?.model) {
      const m = bindingModel.model;
      const t = inferModelType(m) ?? null;
      if (t) applyModelCfg(t, m, bindingModel.params ?? {});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bindingKey, bindingModelKey]);
  // 캔버스 창 왕복으로 받은 모델·글 — 그 씬의 카드 없는 묶임이 될 때 함께 놓는다. 위 두 effect 뒤라 편집기 비우기·라이브러리 모델 보관이 먼저 끝난다(그래서 라이브러리
  //  값이 오염되지 않는다). 같은 키로 돌아오면 묶임 effect 가 다시 돌지 않으므로 returnedTurn 으로도 돈다. 끝내 안 맞으면 나중에 옛 글이 나오지 않게 버린다.
  const [handedDraft] = useState(() => takeCanvasHandoff()?.promptDraft ?? null);
  const returnedRef = useRef(handedDraft?.draft ? { ...handedDraft, model: null as SceneModelCfg | null, at: Date.now() } : null);
  const [returnedTurn, setReturnedTurn] = useState(0);
  useEffect(() => {
    const returned = returnedRef.current;
    const ed = editorRef.current;
    if (!returned || !ed || returned.key !== bindingKey) return;
    returnedRef.current = null;
    if (Date.now() - returned.at > CANVAS_RETURN_TTL_MS) return;
    const handed = returned.model;
    // 옵션 없이 온 같은 모델 — 옵션을 읽는 중에 닫았다. 지금 옵션을 기본값으로 되돌리지 않는다
    if (handed?.model && (handed.model !== model || Object.keys(handed.params ?? {}).length))
      applyModelCfg(handed.type as "image" | "video" | "audio", handed.model, handed.params ?? {});
    restoreParts(ed, draftParse(returned.draft));
    lastPromptFpRef.current = JSON.stringify(serializeParts(ed));
    scheduleLiveWrap();
    updatePlaceholder();
    bumpPromptTick();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bindingKey, returnedTurn]);
  // 씬/라이브러리 옵션 복원 effect 뒤에 둔다. 함수형 갱신으로 방금 복원된 edit/extension을 보존한다.
  useEffect(() => {
    if (!OMNI_MODE_MODELS.has(model) || paramsLoading || paramsModel !== model || readSelectedModel() !== model) return;
    const inlineCount = editorRef.current ? serialize(editorRef.current).refs.length : 0;
    const referenceCount = trayRefs.length + inlineCount;
    setOptionValues((prev) => {
      const mode = effectiveSeedanceMode(model, prev.mode, referenceCount);
      return mode === prev.mode ? prev : { ...prev, mode };
    });
    // mode도 감시해 첨부가 그대로인 상태에서 t2v/omni를 수동 선택해도 다시 맞춘다.
  }, [model, paramsLoading, paramsModel, readSelectedModel, trayRefs, promptTick, optionValues.mode, setOptionValues]);
  useEffect(() => {
    if (!bindingKey) return;
    const ed = editorRef.current;
    const json = ed ? JSON.stringify(serializeParts(ed)) : "";
    if (json === lastPromptFpRef.current) return; // (A)복원 에코면 무시
    lastPromptFpRef.current = json;
    onTrayBindingPromptChange?.(json);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [promptTick]);

  // ── 라이브러리 초안 담기·되살리기(Jay 결정 5B, 10-15) — 글은 위 바인딩 effect 가 처음 실행 때 되살린다. 트레이는 여기서 라이브러리 쪽에
  //    직접 놓는다(씬 모드의 setTrayRefs 는 씬 카드 트레이를 가리킨다 — Codex C17). 새 uid 는 이때 한 번만 붙인다.
  useEffect(() => {
    if (!storedLibraryDraft) return;
    if (storedLibraryDraft.trayRefs.length) setLocalTrayRefs(withFreshTrayUids(storedLibraryDraft.trayRefs));
    if (bindingKey === null) {
      if (storedLibraryDraft.trayRefs.length && !expanded) onToggleExpand();
      flashMsg("지난번 쓰던 프롬프트를 되살렸습니다");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // 담기 — 그 순간의 계정 키·내용을 고정해 0.5초 뒤 쓴다(그때의 DOM 을 다시 읽지 않는다 — 씬 글이 섞이지 않게). 글이 비면(보내기 성공·지우기)
  //  기다리던 쓰기를 버리고 바로 쓴다 — 안 그러면 0.5초 뒤 보낸 글이 다시 적힌다. 씬에 들어가거나 창을 닫으면 기다리던 것을 바로 쓴다(Codex C18).
  const pendingDraftRef = useRef<{ timer: ReturnType<typeof setTimeout>; key: string; draft: LibraryPromptDraft } | null>(null);
  const flushLibraryDraft = useCallback(() => {
    const pending = pendingDraftRef.current;
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingDraftRef.current = null;
    writeLibraryDraft(pending.key, pending.draft);
  }, []);
  useEffect(() => {
    if (bindingKey !== null) {
      flushLibraryDraft();
      return;
    }
    const ed = editorRef.current;
    if (!ed) return;
    const parts = serializeParts(ed);
    const draft: LibraryPromptDraft = { parts, trayRefs: localTrayRefs.map(({ uid: _uid, ...ref }) => ref) };
    const key = libraryDraftStoreKey;
    if (pendingDraftRef.current) clearTimeout(pendingDraftRef.current.timer);
    pendingDraftRef.current = null;
    if (trayRestorePendingRef.current) {
      if (!localTrayRefs.length) return; // 트레이 되살림이 아직 상태에 안 들어왔다 — 판정을 미룬다
      trayRestorePendingRef.current = false;
    }
    if (restoredDraftFpRef.current !== null) {
      if (draftFingerprint(draft) === restoredDraftFpRef.current) return; // 되살리기만 했다 — 고친 게 없다
      restoredDraftFpRef.current = null; // 한 번이라도 고쳤으면 그 뒤로는 늘 담는다(되돌려 같아져도)
    }
    if (parts.every((part) => part.t === "text" && !part.v.trim())) {
      writeLibraryDraft(key, draft);
      return;
    }
    pendingDraftRef.current = { key, draft, timer: setTimeout(flushLibraryDraft, 500) };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [promptTick, localTrayRefs, bindingKey]);
  useEffect(() => {
    const announce = () => {
      const { op, fingerprint } = readDemand();
      if (demandFingerprint.current === fingerprint) return;
      demandFingerprint.current = fingerprint;
      const turn = demandEpoch.current;
      // 자식이 먼저 마운트돼도 부모의 예약기가 수요를 받게 한다.
      queueMicrotask(() => {
        if (turn === demandEpoch.current && fingerprint === demandFingerprint.current) reportDemand(op, fingerprint, !!fingerprint, false);
      });
    };
    announce();
    const scopeChanged = (event: Event) => {
      if ((event as CustomEvent).detail === "scope" || event.type === APP_EVENTS.accountUpdated) announce();
    };
    window.addEventListener(APP_EVENTS.assetSyncWake, scopeChanged);
    window.addEventListener(APP_EVENTS.accountUpdated, scopeChanged);
    return () => {
      window.removeEventListener(APP_EVENTS.assetSyncWake, scopeChanged);
      window.removeEventListener(APP_EVENTS.accountUpdated, scopeChanged);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [promptTick, localTrayRefs, bindingKey, workspace.scope, workspace.id]);
  useEffect(() => () => {
    demandEpoch.current++;
    if (demandFingerprint.current) reportDemand(captureOperationContext(workspace), "", false, false);
    demandFingerprint.current = "";
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    window.addEventListener("pagehide", flushLibraryDraft);
    return () => {
      window.removeEventListener("pagehide", flushLibraryDraft);
      flushLibraryDraft();
    };
  }, [flushLibraryDraft]);

  // 카드의 '레퍼런스로 사용'(@) 버튼 → 그 생성물을 레퍼런스로 추가(확장이면 트레이, 아니면 인라인 칩).
  useCustomEvent(APP_EVENTS.addReference, (e) => {
    const detail = (e as CustomEvent<string | ListReferenceTarget[]>).detail;
    if (typeof detail === "string" && detail) void addGenerationRefs([{ generation_id: detail }]);
    else if (Array.isArray(detail) && detail.length) void addGenerationRefs(detail);
  });

  // 에셋 파트(분리창) 프로젝트 변경 알림 → 컨텍스트 갱신.
  // 값이 실제로 바뀐 경우에만 갱신(스크롤 저장 등 다른 ch.assets.* 쓰기로 인한 재요청 폭주 방지).
  useEffect(() => {
    const update = () =>
      setAssetCtx((prev) => {
        const next = readSpotlightAssetCtx();
        return next.project === prev.project && next.dir === prev.dir ? prev : next;
      });
    const bc = openAssetBroadcast();
    bc?.addEventListener("message", update);
    window.addEventListener("storage", update);
    return () => {
      bc?.removeEventListener("message", update);
      bc?.close();
      window.removeEventListener("storage", update);
    };
  }, []);

  // 멘션/리스트 바뀌면 하이라이트 0 으로.
  useEffect(() => setHIdx(0), [mention?.kind, mention?.query, tagFilter, allSources]);

  // 방향키로 하이라이트 이동 시 그 항목이 보이게 리스트 스크롤(↓ 로 내려가면 함께 이동).
  useEffect(() => {
    listRef.current
      ?.querySelector(".sl-mention-item.on")
      ?.scrollIntoView({ block: "nearest" });
  }, [hIdx]);

  // 실제 입력(내용 변경) — 기록 탐색 종료(사용자가 편집 시작).
  const onEditorInput = () => {
    const ed = editorRef.current;
    if (!ed) return;
    histIdxRef.current = -1;
    updatePlaceholder();
    setMention(composingRef.current ? null : detectMention(ed, editingTokenNodeRef.current));
    setPromptTick((n) => n + 1);
    scheduleLiveWrap(); // 손으로 친 토큰을 곧(디바운스) 알약으로 — blur 까지 안 기다림
  };

  const liveSeedanceRoles = useMemo(() => {
    // 트레이 배지 전용 — 트레이가 비어 있으면(레퍼런스 미사용) 소비처가 없으니
    // 키 입력마다 에디터 DOM 직렬화+정규식 스캔을 하지 않는다.
    if (!trayRefs.length) return emptySeedanceTokenRoles();
    const ed = editorRef.current;
    return seedanceTokenRoles(ed ? serialize(ed).text : "");
  }, [promptTick, trayRefs]);

  // 붙은 레퍼런스 요약(종류 무관 개수 + 시작·끝 프레임 지정) — 참조가 붙으면 길이 상한이 낮은 영상 모델(Gemini Omni 10초)의 길이 칸 상한에 쓴다
  const refSummary = useMemo<RefSummary>(() => {
    const inlineRefs = editorRef.current ? serialize(editorRef.current).refs : [];
    let start = false;
    let end = false;
    for (const kinds of liveSeedanceRoles.image.values()) {
      start = start || kinds.has("start");
      end = end || kinds.has("end");
    }
    return { count: trayRefs.length + inlineRefs.length, start, end };
  }, [trayRefs, promptTick, liveSeedanceRoles]);

  // @ 피커에 얹을 '트레이 항목' 목록 — seedance 모드에서만(@imageN 토큰이 그때만 해석됨). 고르면
  // @image1 같은 텍스트 토큰을 넣는다(소스=시각적 칩과 구분). 입력한 @뒤 질의로 필터(빈 질의=전체).
  const trayMentionList = useMemo(() => {
    if (mention?.kind !== "@" || !usesMediaRefTokens(model) || !trayRefs.length) return [];
    const q = mention.query.toLowerCase();
    return trayRefs
      .map((ref, index) => ({
        index,
        token: seedanceTrayToken(trayRefs, index),
        type: ref.type as string,
        name: ref.name,
        // 비디오도 원본 자동재생 대신 첫 프레임 캐시를 표시한다. 피커를 열 때 여러 원본 영상이
        // 동시에 preload=auto 되는 비용을 막고, 실제 원본은 선택/미리보기 때만 읽는다.
        media: displayRefThumb(ref, 128) || "",
      }))
      .filter((it) => !q || it.token.slice(1).toLowerCase().includes(q));
  }, [mention, model, trayRefs, assetVersionTick]);

  // 그림 붙여넣기를 맡은 Ctrl+V 를 길게 누르면 반복 keydown 마다 paste 가 또 와, 같은 그림이 그만큼 올라가고 레퍼런스로 붙었다(59회차,
  //  조작 규칙 38). 그 키를 뗄 때까지 반복의 기본 동작(paste)만 막는다 — 글자 붙여넣기의 반복은 그대로다.
  const imagePasteHeldRef = useRef(false);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (imagePasteHeldRef.current && event.repeat && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "v") event.preventDefault();
    };
    const release = () => { imagePasteHeldRef.current = false; };
    // V 나 Ctrl(⌘)을 뗄 때만 — 누른 채 다른 키(Shift 등)만 떼어도 풀리면 다음 반복이 또 붙였다(Codex 검토)
    const onUp = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() === "v" || event.key === "Control" || event.key === "Meta") release();
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("keyup", onUp, true);
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("keyup", onUp, true);
      window.removeEventListener("blur", release);
    };
  }, []);
  // 화면 캡쳐 붙여넣기(Ctrl+V) — 클립보드의 이미지를 내장 'captures' 폴더에 올리고 곧바로
  // 레퍼런스로 추가(확장=트레이, 접힘=인라인 칩). 이미지가 아니면 기본 텍스트 붙여넣기 유지. 처리했으면 true.
  const pasteCaptureAsRef = (e: { clipboardData: DataTransfer | null; preventDefault: () => void }): boolean => {
    const items = e.clipboardData?.items;
    if (!items) return false;
    let blob: File | null = null;
    for (let i = 0; i < items.length; i++) {
      if (items[i].type.startsWith("image/")) {
        blob = items[i].getAsFile();
        break;
      }
    }
    if (!blob) return false; // 이미지 없음 → 기본 동작(텍스트 붙여넣기)
    e.preventDefault();
    imagePasteHeldRef.current = true; // 아래 — 이 Ctrl+V 를 뗄 때까지 반복은 막는다
    // 붙여넣은 그림은 이 PC 설치 폴더(captures)에 저장한다(Jay 2026-09-29 옛 방식).
    const startedFor = bindingKeyRef.current;
    const operation = captureOperationContext(workspace);
    setImportingRefs((n) => n + 1);
    api
      .uploadCapture(blob, { ...importTarget })
      .then((r) => {
        if (!isOperationContextCurrent(operation)) return;
        // 올리는 사이 고른 카드가 바뀌었으면 지금 카드의 레퍼런스에는 넣지 않는다(아래 importExternalFilesAsRefs 와 같다) — 넣으면 A 에서
        //  붙여 넣은 그림이 B 의 레퍼런스로 저장된다(조작 규칙 48). 그림은 가져왔다(Assets 에 있다).
        if (bindingKeyRef.current !== startedFor) setError(translate("붙여 넣은 그림을 가져왔지만, 그사이 고른 카드가 바뀌어 레퍼런스에는 넣지 않았습니다 — Assets 에서 끌어 넣으세요."));
        else addAssetRefs(JSON.stringify([{ ...r, type: "image" }]));
        // 임포트와 동일하게 에셋창에 변경 신호 — 캡쳐도 실시간 반영되도록.
        notifySpotlightAssetsChanged([{ project: r.project, path: r.path, name: r.name, type: r.type || "image" }]);
      })
      .catch((err) => flashMsg("캡쳐 추가 실패: " + String(err)))
      .finally(() => setImportingRefs((n) => n - 1));
    return true;
  };
  const onEditorPaste = (e: React.ClipboardEvent) => {
    if (pasteCaptureAsRef(e)) return; // 이미지 캡쳐면 그쪽이 처리(preventDefault 포함)
    // 이미지가 아니면 '평문'만 붙여넣는다 — 기본 붙여넣기는 클립보드의 text/html 을 그대로
    //  contentEditable DOM 에 넣어 <img onerror=…> 등 실행형 HTML 이 삽입되는 XSS 표면이 된다.
    //  서식/스크립트를 버리고 text/plain 만 캐럿에 삽입한다.
    const ed = editorRef.current;
    if (!ed) return;
    e.preventDefault();
    const text = e.clipboardData.getData("text/plain");
    if (text) {
      insertTextAtCaret(ed, text);
      // ★insertTextAtCaret 은 DOM 을 직접 넣어 'input' 이벤트를 쏘지 않는다 → onEditorInput 이 안 돌아
      //  placeholder(data-empty) 가 안 사라지고 직렬화(promptTick)·토큰 알약화도 stale 이 된다.
      //  타이핑과 동일하게 직접 호출해 갱신한다.
      onEditorInput();
    }
  };
  // 트레이(레퍼런스 넣는 곳)를 클릭한 상태에서 붙여넣기 — 에디터가 포커스가 아니라 React onPaste 가 안 걸린다.
  //  dock 안에 포커스가 있으면(에디터 제외) document paste 를 받아 캡쳐를 레퍼런스로 넣는다. 최신 클로저는 ref 로.
  const pasteCaptureRef = useRef(pasteCaptureAsRef);
  pasteCaptureRef.current = pasteCaptureAsRef;
  useEffect(() => {
    const onDocPaste = (e: ClipboardEvent) => {
      if (e.defaultPrevented) return; // 에디터 등 다른 핸들러가 이미 처리
      if (backgroundKeysBlocked()) return; // 위에 뜬 창(크게 보기 등)의 붙여넣기 — 뒤 트레이에 붙이지 않는다
      const active = document.activeElement as HTMLElement | null;
      if (!active?.closest(".sl-dockbar")) return; // 프롬프트 dock 밖(캔버스 등)은 무시 — 그쪽이 처리
      if (active.isContentEditable) return; // 에디터는 자체 onPaste 가 처리(중복 방지)
      pasteCaptureRef.current(e);
    };
    document.addEventListener("paste", onDocPaste);
    return () => document.removeEventListener("paste", onDocPaste);
  }, []);

  // 프롬프트 전체를 클립보드로 복사 — @소스명 토큰을 포함한 표시 프롬프트(화면 그대로).
  const copyPrompt = () => {
    const ed = editorRef.current;
    if (!ed) return;
    const txt = partsText(serializeParts(ed)) || serialize(ed).text;
    if (!txt) {
      flashMsg("복사할 프롬프트가 없습니다");
      return;
    }
    void copyText(txt).then((ok) => ok && flashMsg("프롬프트를 복사했습니다")); // 실패는 copyText 가 알린다(클립보드가 없을 때도 — 59회차)
  };
  // 캐럿 이동(keyup/click) — 멘션만 재감지(기록 탐색·placeholder 는 건드리지 않음).
  const onCaretMove = (e?: React.SyntheticEvent) => {
    const ed = editorRef.current;
    if (!ed || composingRef.current) return;
    // 클릭 시: 알약을 눌렀으면 텍스트로 풀어 이름 편집(이동/blur 시 재알약화). 다른 곳을 눌렀으면
    // 앞서 풀어둔 토큰이 있을 수 있으니 디바운스 재알약화를 예약(캐럿 있는 노드는 skip).
    if (e && e.type === "click" && usesMediaRefTokens(model)) {
      const clickedPill = (e.target as HTMLElement).closest<HTMLElement>(".sl-tok");
      if (clickedPill) {
        editingTokenNodeRef.current = unwrapTokenPill(clickedPill); // 이 노드 안에선 멘션 감지 끔
        setPromptTick((n) => n + 1);
        return; // 편집 진입 — 멘션 감지 스킵
      }
      scheduleLiveWrap();
    }
    const next = detectMention(ed, editingTokenNodeRef.current);
    // 내용이 같으면 이전 참조를 유지한다. 방향키 keyup 도 이 핸들러를 타는데(onKeyUp),
    // 매번 새 객체로 setMention 하면 소스 목록이 재로드되며 하이라이트(hIdx)가 0 으로 리셋돼
    // 피커에서 ↑↓ 이동이 안 먹힌다.
    setMention((prev) => {
      if (prev && next && prev.kind === next.kind && prev.query === next.query) return prev;
      return prev === next ? prev : next;
    });
    syncAudioTag();
  };

  const selectTag = (tag: string) => {
    const ed = editorRef.current;
    if (ed) {
      stripQuery(ed, "#");
      insertTextAtCaret(ed, "@"); // 그 태그로 필터된 @ 소스 피커 자동 오픈
      updatePlaceholder();
      setPromptTick((n) => n + 1);
    }
    setTagFilter(tag);
    setMention({ kind: "@", query: "" });
    ed?.focus();
  };

  const selectSource = (s: Generation) => {
    const ed = editorRef.current;
    if (!ed) return;
    const a = s.assets[0];
    if (!a) return;
    const isVid = a.type === "video";
    const ref: ChipRef = {
      ...assetIdentityForProject(a, importTarget.target_project_id),
      file_path: a.asset_content_id ? a.file_path : a.source_url || a.file_path,
      type: a.type,
      role: isVid ? "@Video" : `@Image${countImageChips(ed) + 1}`,
      name: s.source_name || "source",
      thumb: referenceThumb(a) ?? "",
      source_gen_id: s.id, // 출처 generation → 히스토리 reference 엣지 기록용
    };
    insertChip(ed, ref);
    updatePlaceholder();
    setPromptTick((n) => n + 1);
    setMention(null);
    ed.focus();
  };

  // 트레이 항목을 @토큰(@image1 등) '색 있는 알약'으로 삽입 — 소스(시각적 칩)와 달리 기존 트레이
  // 레퍼런스를 가리킨다(새 레퍼런스 아님). 텍스트로는 @image1 이라 파싱/제출은 그대로.
  const selectTrayRef = (index: number) => {
    const ed = editorRef.current;
    if (!ed) return;
    const item = trayRefs[index];
    const type = item?.type;
    const kind = type === "video" ? "video" : type === "audio" ? "audio" : "image";
    const media = type === "video" && item ? displayRefThumb(item, 128) : item?.thumb || undefined;
    insertRefToken(ed, seedanceTrayToken(trayRefs, index), kind, media);
    updatePlaceholder();
    setPromptTick((n) => n + 1);
    setMention(null);
    ed.focus();
  };

  // ↑↓ 히스토리 항목 복원 — 에디터(파트)뿐 아니라 트레이 레퍼런스도 되살린다(uid 재생성). 토큰 프롬프트가
  // 레퍼런스 없이 제출되던 문제 해결. 방금 만든 freshTray 로 알약 썸네일을 풀어 stale 방지.
  const applyHistEntry = (ed: HTMLElement, entry: HistEntry) => {
    const freshTray = withFreshTrayUids(entry.trayRefs ?? []);
    // 씬 모드에선 트레이가 씬 카드에 바인딩돼 있다 — 히스토리 '미리보기' 스크럽이 씬 카드 레퍼런스를
    // 덮어쓰지 않도록 트레이는 건드리지 않는다(재사용=확정 로드와 달리 히스토리는 비파괴적).
    if (!sceneMode) {
      setTrayRefs(freshTray);
      if (freshTray.length && !expanded) onToggleExpand(); // 레퍼런스 있으면 트레이 펼쳐 보이게(재사용과 동일)
    }
    restoreParts(ed, entry.parts);
    if (usesMediaRefTokens(model)) wrapRefTokens(ed, (k, n) => resolveTokenMedia(k, n, freshTray));
    updatePlaceholder();
    setPromptTick((n) => n + 1);
  };

  const clearTagFilter = () => setTagFilter(null);

  // ── 프롬프트 재사용(명시적): 그 생성의 프롬프트+옵션을 입력바로 그대로 불러옴 ──
  //    카드 오버레이의 '프롬프트 재사용' 버튼(ch:reuse-prompt 이벤트)이 호출. 드래그와 분리.
  const reusePromptFromGen = async (id: string, filePath?: string, hubDrop = false, current = startPromptWork(true)) => {
    // 재사용은 명시적 사용자 행동(카드 재사용 버튼·끌어내림) → 캔버스에서도 프롬프트 포커스 허용.
    allowFocusRef.current = true;
    try {
      const original = await api.getGeneration(id);
      if (hubDrop && !filePath && original.assets.filter(asset => ["image", "video", "audio"].includes(asset.type)).length !== 1) throw new Error(translate("고른 생성물 파일을 확인하지 못했습니다."));
      const selected = filePath ? original.assets.find(asset => asset.file_path === filePath || asset.source_url === filePath) : undefined;
      if (filePath && (!selected || !["image", "video", "audio"].includes(selected.type))) throw new Error(translate("고른 생성물 파일을 확인하지 못했습니다."));
      const g = selected ? { ...original, assets: [selected] } : original;
      // 기다리는 사이 고른 카드가 바뀌었거나(다녀온 것 포함) 더 나중의 재사용이 눌렸다 — 입력칸을 갈아 치우지 않는다
      if (!current()) return false;
      // 업스케일 카드는 생성창 모델로 옮기면 다른 유료 생성이 된다(Codex 설계 확인 P2-4) — 입력칸을 바꾸지 않고 안내만
      if (upscaleModel(g.model || "")) {
        flashMsg("업스케일 결과는 재사용하지 않습니다 — 크게 보기의 [⤢ Upscale] 로 다시 업스케일하세요.");
        return false;
      }
      // 재사용 원본 → 다음 생성의 자동 히스토리 부모(원본→파생).
      dragParentRef.current = id;
      // 모드 판정 — 출력 자산 타입이 우선(성공작). 단 실패 생성은 자산이 없어 무조건 image 로
      //  떨어졌다 → 모델이 속한 모드로 폴백(seedance(video) 재사용이 Nano Banana(image)로 깨지던 문제).
      const assetType = g.assets[0]?.type;
      // 보이스 체인지·번역은 결과가 영상이어도 Audio 의 일이다 — 목록(ALLOWED) 밖이라 아래 판정으로는 영상 모델로 바뀐다(Codex B-2).
      const voiceWorkflow = isVideoVoiceModel(g.model || "");
      const t: "image" | "video" | "audio" =
        voiceWorkflow || assetType === "audio"
          ? "audio"
          : assetType === "video"
          ? "video"
          : assetType === "image"
            ? "image"
            : ALLOWED.audio.includes(g.model || "")
              ? "audio"
              : ALLOWED.video.includes(g.model || "")
              ? "video"
              : "image";
      // 원래 모델이 화이트리스트에 있으면 유지(명시 복원), 아니면 '지금 고를 수 있는' 첫 모델로 클램프(자동 대체).
      // 폴백이 그룹에서 못 쓰는 모델을 집지 않게 firstAllowed 를 쓴다. 자동 대체는 explicit 로 굳히지 않아
      // 나중에 정책이 바뀌면 다시 고를 수 있다(코덱스 P1).
      const keepsOriginal = voiceWorkflow || ALLOWED[t].includes(g.model || "");
      const useModel = keepsOriginal ? (g.model as string) : firstAllowed(t) || ALLOWED[t][0];
      // 표시 옵션만 추려 임시 보관(프롬프트·미디어 등 내부 파라미터 제외).
      const opts: Record<string, string | number | boolean> = {};
      for (const [k, v] of Object.entries(g.params || {})) {
        if (
          !HIDDEN_PARAMS.has(k) &&
          (typeof v === "string" || typeof v === "number" || typeof v === "boolean")
        ) {
          opts[k] = v;
        }
      }
      const draft = draftRule(g.model);
      if (draft && g.params?.draft === true && !g.params.draft_job_id) {
        opts.resolution = draft.resolution;
      }
      setType(t);
      // 비교는 **응답이 도착한 지금**의 모델로 한다 — 요청 중에 정책이 바뀌어 모델이 교체됐을 수 있다(코덱스 P1).
      if (useModel === readSelectedModel()) {
        // 모델 동일 → [model] effect 안 돎. 옵션을 직접 병합. 출처는 항상 다시 기록한다 — 폴백이 마침 지금 모델과
        // 같을 때 이전의 '명시 선택'이 남아 자동 대체가 막히지 않게(코덱스 P2).
        markModelSelection(keepsOriginal);
        // 지금 값 위가 아니라 **실효 기본값 위에** 얹는다 — 원본에서 비워 둔 옵션(Nano Banana 2.1 의 시드·웹 검색 등)에
        // 앞서 넣은 값이 남아 다음 요청에 실리지 않게(Codex P2, 2026-10-14). 다른 모델로 옮길 때·씬 카드 적용과 같은 규칙.
        // 스키마를 아직 받는 중이면 받은 뒤 기본값 위에 덮이도록 예약한다.
        const loaded = loadedParams(useModel);
        if (loaded) setOptionValues(withEffectiveDefaults(loaded, useModel, opts));
        else pendingOptsRef.current = { model: useModel, opts };
      } else {
        pendingOptsRef.current = { model: useModel, opts }; // 그 모델 로드 때 기본값 위에 덮음(model 스탬프)
        setModel(useModel, keepsOriginal);
      }
      const ed = editorRef.current;
      // ★재사용은 '현재 접힘/펼침'이 아니라 '생성물이 토큰 방식인지'로 분기 → 접든 열든 같은 결과가 들어온다.
      //  · 토큰 방식(<<<imageN>>>·@imageN 이 프롬프트에 있음): 레퍼런스를 트레이로, 프롬프트 토큰은 알약으로.
      //  · 인라인-칩 방식(@소스명): display_prompt 로 인라인 소스칩 복원(트레이는 비움).
      // 토큰 감지·복원은 display_prompt 기준(원본 토큰 @image1·@simage1 보존). g.prompt(CLI)는 <<<image1>>>
      //  또는 시작/끝 프레임의 경우 '첫 프레임/끝 프레임' 텍스트로 정규화돼 있어 토큰이 사라진다.
      const tokenSrc = g.display_prompt || (g.prompt && g.prompt !== "(no text)" ? g.prompt : "");
      // 트레이 vs 인라인 소스칩 판정 — display_prompt 에 그 소스의 @이름 토큰이 실제로 박혀 있으면
      // '인라인 소스칩'으로 만든 것(그 자리에 칩 복원). 없으면 트레이 레퍼런스 → 트레이로 복원.
      // (이미지 모델은 @imageN 토큰을 프롬프트에 안 심어서, 예전엔 토큰 없다는 이유로 트레이 refs 가
      //  인라인 칩으로 잘못 붙었다 — 캔버스 생성물 재사용이 그 경우였다.)
      const hasInlineSourceChips = g.references.some(
        (r) => !!r.source && r.source !== "uploaded" && tokenSrc.includes("@" + r.source),
      );
      const tokenMode = g.references.length > 0 && !hasInlineSourceChips;
      if (tokenMode) {
        const chipRefs = refsToChips(g.references).flatMap((p) =>
          p.t === "chip" ? [p.ref as ChipRef] : [],
        );
        const freshTray = withFreshTrayUids(chipRefs);
        setTrayRefs(freshTray);
        if (!expanded) onToggleExpand(); // 토큰 방식은 트레이를 써야 하므로 펼쳐 보인다(접힘/펼침 동일하게)
        if (ed) {
          restoreParts(ed, tokenSrc ? [{ t: "text" as const, v: tokenSrc }] : []);
          // 방금 만든 freshTray 로 미디어를 풀어 알약 썸네일이 안 어긋나게(setTrayRefs 는 아직 state 반영 전).
          if (usesMediaRefTokens(useModel))
            wrapRefTokens(ed, (k, n) => resolveTokenMedia(k, n, freshTray));
          updatePlaceholder();
          setPromptTick((n) => n + 1);
          ed.focus();
        }
      } else {
        // 인라인-칩 방식 — display_prompt 로 @소스명 칩을 제자리에 복원. 트레이는 비워 이중표현 방지.
        setTrayRefs([]);
        let parts = buildPromptParts(g.display_prompt || g.prompt || "", g.references);
        // 매칭 못한 레퍼런스는 버리지 않고 말미에 칩으로 보충(누락 방지). buildPromptParts 는 큐를 앞에서부터
        // 소비하므로 매칭된 칩 수만큼이 앞쪽 refs 이고, 그 뒤(막힌 것)가 누락분이다.
        const matched = parts.filter((p) => p.t === "chip").length;
        if (matched < g.references.length) {
          parts = [...parts, ...refsToChips(g.references.slice(matched))];
        }
        if (ed) {
          restoreParts(ed, parts); // 재사용은 '교체' — 입력바를 그 프롬프트로 채움
          if (usesMediaRefTokens(useModel)) wrapRefTokens(ed, resolveTokenMedia);
          updatePlaceholder();
          setPromptTick((n) => n + 1);
          ed.focus();
        }
      }
      setMention(null);
      histIdxRef.current = -1;
      if (!keepsOriginal && resultOrigin(g) === "kt") flashMsg(translate("프롬프트를 넣었어요 · 모델이 바뀌었어요"));
      return true;
    } catch (err) {
      if (current()) setError(String(err));
      return false;
    }
  };

  // ── 카드 상호작용(맞바꿈) ──────────────────────────────────────────────
  //  · 카드를 프롬프트로 끌어내림(드롭) = '프롬프트 재사용'(그 프롬프트·옵션을 입력바로 불러옴)
  //  · 카드의 '@' 버튼(ch:add-reference) = 그 생성물을 '레퍼런스로 추가'(확장이면 트레이, 아니면 칩)
  //    (이전엔 드롭=레퍼런스, ✎=재사용이었다 — 사용자 요청으로 서로 교환)
  const onPanelDragOver = (e: React.DragEvent) => {
    const tps = e.dataTransfer.types;
    // 카드(x-ch-gen)=재사용 · 에셋/외부 파일=레퍼런스 추가. 둘 다 프롬프트로 끌어내려 받는다.
    if (hasHubDrop(e.dataTransfer) || tps.includes(DRAG_TYPES.generation) || tps.includes(DRAG_TYPES.asset) || dataTransferHasFiles(e.dataTransfer)) {
      e.preventDefault(); // drop 허용 + contentEditable 기본 삽입 차단
      e.dataTransfer.dropEffect = "copy";
    }
  };
  const addGenerationRefs = async (targets: ListReferenceTarget[], hubDrop = false, current = startPromptWork()) => {
    setImportingRefs(n => n + 1);
    try {
      // 같은 생성물의 서로 다른 파일도 한 번만 조회한다. 모두 확인한 뒤 요청 순서대로 한꺼번에 반영한다.
      const requests = new Map<string, Promise<Generation>>();
      const generations = await Promise.all(targets.map(({ generation_id: id }) => {
        if (!requests.has(id)) requests.set(id, api.getGeneration(id));
        return requests.get(id)!;
      }));
      const ed = editorRef.current;
      if (!current() || !ed) return false;
      let images = countImageChips(ed);
      const refs = generations.map((g, index): ChipRef => {
        const path = targets[index].file_path;
        if (hubDrop && !path && g.assets.filter(asset => ["image", "video", "audio"].includes(asset.type)).length !== 1)
          throw new Error(translate("고른 생성물 파일을 확인하지 못했습니다."));
        const a = path == null ? g.assets[0] : g.assets.find(asset => asset.file_path === path || asset.source_url === path);
        if (g.deleted || !a || !["image", "video", "audio"].includes(a.type))
          throw new Error(translate("이 항목엔 사용할 미디어가 없습니다 (생성중/실패)."));
        const isVid = a.type === "video";
        return {
          ...assetIdentityForProject(a, importTarget.target_project_id),
          file_path: a.asset_content_id ? a.file_path : a.source_url || a.file_path,
          type: a.type,
          role: isVid ? "@Video" : trayMode ? "@Image" : `@Image${++images}`,
          name: g.source_name || `${isVid ? "vid" : "img"}-${g.id.slice(0, 8)}`,
          thumb: referenceThumb(a) ?? "",
          source_gen_id: g.id,
        };
      });
      if (trayMode) {
        const fresh = withFreshTrayUids(refs);
        setTrayRefs(prev => [...prev, ...fresh]);
      } else {
        if (refs.length === 1) insertChip(ed, refs[0]);
        else {
          // 칩마다 포커스를 다시 잡으면 커서가 앞으로 이동할 수 있다. 같은 위치에 묶어서 한 번만 넣는다.
          ed.focus();
          stripQuery(ed, "@");
          if (!getCaretRange(ed)) placeCaretAtEnd(ed);
          const range = getCaretRange(ed);
          if (!range) return false;
          const fragment = document.createDocumentFragment();
          for (const ref of refs) fragment.append(buildChipEl(ref), " ");
          const last = fragment.lastChild!;
          range.insertNode(fragment);
          range.setStartAfter(last);
          range.collapse(true);
        }
        updatePlaceholder();
        setPromptTick(n => n + 1);
        ed.focus();
      }
      return true;
    } catch (err) {
      if (current()) setError(String(err));
      return false;
    } finally {
      setImportingRefs(n => n - 1);
    }
  };

  const importExternalFilesAsRefs = async (files: File[], current = startPromptWork()) => {
    const operation = captureOperationContext(workspace);
    const target = { ...importTarget };
    const accepted = files.filter((f) => referenceDropTypeFromFile(f));
    const ignored = files.length - accepted.length;
    if (!accepted.length) {
      setError(translate("이미지/영상/오디오 파일만 레퍼런스로 추가할 수 있습니다."));
      return;
    }
    setError(null);
    const startedSeq = reuseSeqRef.current;
    setImportingRefs((n) => n + 1);
    try {
      // 로컬 파일은 이 PC 설치 폴더(imports)에 저장한다(Jay 2026-09-29 옛 방식).
      const res = await api.uploadReferenceFiles(accepted, target);
      if (!isOperationContextCurrent(operation)) return;
      const items: SpotlightAssetDragItem[] = res.saved || [];
      const skipped = res.skipped || [];
      if (!current()) {
        if (!items.length) return;
        // 올리는 사이 고른 카드가 바뀌었다 — 파일은 가져왔지만(Assets 에 있다) 지금 카드의 레퍼런스에는 넣지 않는다.
        //  넣으면 A 에 놓은 파일이 B 의 레퍼런스로 저장된다(큰 영상은 올리는 데 몇 초 걸린다).
        notifySpotlightAssetsChanged(items);
        if (startedSeq === reuseSeqRef.current) setError(translate("{count}개 파일을 가져왔지만, 그사이 고른 카드가 바뀌어 레퍼런스에는 넣지 않았습니다 — Assets 에서 끌어 넣으세요.").replace("{count}", String(items.length)));
        return;
      }
      const skippedCount = ignored + skipped.length;
      if (items.length) {
        addAssetRefs(JSON.stringify(items));
        const reused = (res.saved || []).filter((item) => item.reused).length;
        const imported = items.length - reused;
        const label = reused && imported
          ? translate("{imported}개 가져오고 {reused}개 재사용했습니다").replace("{reused}", String(reused)).replace("{imported}", String(imported))
          : reused
            ? translate("{reused}개 기존 파일을 재사용했습니다").replace("{reused}", String(reused))
            : translate("{count}개 외부 파일을 레퍼런스로 추가했습니다").replace("{count}", String(items.length));
        // 섞어 놓은 것 중 빠진 것도 알린다 — 전엔 하나라도 들어가면 빠진 파일은 말없이 사라졌다(48회차).
        flashMsg(skippedCount ? translate("{label} · {count}개는 넣지 못했습니다(이미지·영상·오디오가 아니거나 빈 파일)").replace("{count}", String(skippedCount)).replace("{label}", () => label) : label);
        notifySpotlightAssetsChanged(items);
      }
      if (!items.length && skippedCount > 0) {
        setError(translate("이미지/영상/오디오 파일만 레퍼런스로 추가할 수 있습니다."));
      }
    } catch (err) {
      if (current() && isOperationContextCurrent(operation)) setError(translate("외부 파일 가져오기 실패: ") + String(err));
    } finally {
      setImportingRefs((n) => n - 1);
    }
  };

  const onPanelDrop = (e: React.DragEvent) => {
    if (hasHubDrop(e.dataTransfer)) {
      e.preventDefault();
      e.stopPropagation();
      try {
        const identity = readDropIdentity();
        const { items, localFiles, skipped, fromHub, hub_id } = readHubDrop(e.dataTransfer, identity, [DRAG_TYPES.generation, DRAG_TYPES.asset]);
        // Only the prompt distinguishes canvas bodies; other Hub receivers keep legacy routing.
        const canvasCards = (!fromHub || e.dataTransfer.types.includes(DRAG_TYPES.canvasDrag))
          && e.dataTransfer.types.includes(DRAG_TYPES.hubOrigin) && e.dataTransfer.getData(DRAG_TYPES.hubOrigin) === hub_id;
        if (!fromHub || canvasCards) {
          // 같은 Hub의 캔버스 표지(또는 예전 형식 없는 몸통 끌기)는 카드마다 레퍼런스로(신원은 readHubDrop이 이미 확인) —
          //  사본을 올리지 않고 생성물 파일을 가리킨다(Jay 12-15 "캔버스에서 잡고 프롬프트에 넣으면 들어가졌는데").
          const generations = items.filter(item => item.kind === "generation");
          const replace = !canvasCards && !isVideoVoiceModel(model) && generations.length > 0;
          const currentDrop = startPromptWork(replace);
          const notices = [skipped ? translate("{count}개는 이미지·영상·오디오가 아니라 넣지 않았어요.").replace("{count}", String(skipped)) : "",
            generations.length > 1 && !canvasCards ? translate("프롬프트는 첫 생성물 한 개만 불러왔어요. 나머지 {count}개는 넣지 않았어요.").replace("{count}", String(generations.length - 1)) : ""].filter(Boolean);
          void (async () => {
            // Reuse replaces the tray, so complete it before adding this drop's references.
            const ordered = canvasCards ? items : [...generations.slice(0, 1), ...items.filter(item => item.kind !== "generation")];
            for (const item of ordered) {
              if (!currentDrop()) return;
              if (item.kind === "generation") {
                const applied = replace
                  ? await reusePromptFromGen(item.generation_id, item.file_path, true, currentDrop)
                  : await addGenerationRefs([item], true, currentDrop);
                if (!applied) return;
              } else if (item.kind === "asset") addAssetRefs(JSON.stringify([item]));
              else {
                const ed = editorRef.current;
                if (!ed) continue;
                const ref = { file_path: item.url, type: item.type, name: item.name, thumb: item.type === "image" ? item.url : "",
                  role: item.type === "video" ? "@Video" : `@Image${countImageChips(ed) + 1}` };
                if (trayMode) setTrayRefs(previous => [...previous, ...withFreshTrayUids([{ ...ref, role: item.type === "video" ? "@Video" : "@Image" }])]);
                else { insertChip(ed, ref); updatePlaceholder(); setPromptTick(n => n + 1); }
              }
            }
            // Local files keep their own import; Hub-origin files never enter that path.
            if (localFiles.length && currentDrop()) await importExternalFilesAsRefs(localFiles, currentDrop);
          })().catch(error => { if (currentDrop()) setError(String(error)); }).finally(() => {
            if (currentDrop() && notices.length) {
              setError(previous => [...new Set([previous, ...notices].filter(Boolean))].join(" "));
            }
          });
          return;
        }
      } catch (error) { setError(error instanceof Error ? error.message : "Hub 항목을 넣지 못했습니다."); return; }
    }
    const gen = e.dataTransfer.getData(DRAG_TYPES.generation);
    if (gen) {
      e.preventDefault();
      // 카드 끌어내림 = 프롬프트 재사용(불러오기). 보이스 체인지·번역에서는 그 카드의 영상을 입력으로 넣는다.
      void (isVideoVoiceModel(model) ? addGenerationRefs([{ generation_id: gen }]) : reusePromptFromGen(gen));
      return;
    }
    if (e.dataTransfer.types.includes(DRAG_TYPES.asset)) {
      e.preventDefault();
      addAssetRefs(readSpotlightAssetPayload(e.dataTransfer)); // 에셋 끌어내림 = 레퍼런스(확장=트레이, 접힘=인라인 칩) · 다중 일괄
      return;
    }
    if (dataTransferHasFiles(e.dataTransfer)) {
      e.preventDefault();
      void importExternalFilesAsRefs(filesFromDataTransfer(e.dataTransfer));
    }
  };

  // 에셋 드롭 공용(프롬프트 패널/트레이): 확장이면 트레이로, 접힘이면 인라인 칩으로 — 다중선택 일괄.
  const addAssetRefs = (raw: string) => {
    raw = JSON.stringify(parseSpotlightAssetItems(raw).map(item => ({ ...item,
      ...assetIdentityForProject(item, importTarget.target_project_id) })));
    if (trayMode) {
      addAssetToTray(raw); // 트레이(배열 그대로 — 중복 허용)
      return;
    }
    const ed = editorRef.current;
    if (!ed) return;
    let added = false;
    for (const d of parseSpotlightAssetItems(raw)) {
      insertChip(ed, {
        ...spotlightAssetRefBase(d),
        role: d.type === "video" ? "@Video" : `@Image${countImageChips(ed) + 1}`, // 칩마다 다음 슬롯
      });
      added = true;
    }
    if (added) {
      updatePlaceholder();
      setPromptTick((n) => n + 1);
      ed.focus();
    }
  };
  const submit = useSpotlightSubmit({
    activeProjectId,
    armedAutoTags,
    armedFolder,
    generationAssignment: trayBinding?.assignment,
    busy,
    count,
    dragParentRef,
    editorRef,
    historyRef,
    inCompose,
    preservePromptAfterSubmit: !!trayBinding?.promptDerived,
    promptContextKey: JSON.stringify([bindingKey, bindingPromptKey]),
    model,
    modelBlockedMessage: modelBlockedMessage || (svgRefBlocked ? SVG_REF_MESSAGE : null),
    onCreated,
    reload,
    canvasTarget,
    prepareCanvasGeneration,
    confirmCanvasGeneration,
    settleCanvasGeneration,
    discardCanvasGeneration,
    onCanvasBatchCreated,
    optionValues,
    costContext,
    paramsLoading,
    paramsModel,
    paramsError,
    retryParams,
    trayRefs,
    trayReady,
    importingRefs,
    tunable,
    workspace,
    setBusy,
    setError,
    clearMention: () => setMention(null),
    updatePlaceholder,
    onHistorySaved: () => { histIdxRef.current = -1; },
    notifyPromptChanged: () => {
      histIdxRef.current = -1;
      bumpPromptTick();
    },
    // 제출이 성공해 프롬프트를 비울 때 보낸 레퍼런스도 — 묶이지 않은 트레이만(캔버스 카드의 트레이는 그 카드의 입력이다). 기다리는 사이 넣은 것은 남는다.
    clearSubmittedRefs: sceneMode ? undefined : (uids) =>
      setLocalTrayRefs((prev) => (prev.some((ref) => uids.has(ref.uid)) ? prev.filter((ref) => ref.from_card || !uids.has(ref.uid)) : prev)),
  });
  // 캔버스 렌더 폴백용 — submit 이 body 를 만들 때 쓰는 것과 같은 model·optionValues 를 같은 게이트로 돌려준다.
  const currentModel = useCallback((): SceneModelCfg | null => {
    if (!model || paramsLoading || paramsModel !== model) return null;
    return {
      type,
      model,
      modelName: typeModels.find((m) => m.job_set_type === model)?.display_name,
      params: { ...optionValues },
    };
  }, [type, model, paramsLoading, paramsModel, typeModels, optionValues]);
  useImperativeHandle(ref, () => ({
    submit, currentModel, reportError: setError,
    shownModel: () => (model ? { type, model, params: !paramsLoading && paramsModel === model ? { ...optionValues } : {} } : null),
    canvasDraft: () => (bindingPromptKey === "none" && editorRef.current ? JSON.stringify(serializeParts(editorRef.current)) : ""),
    adoptCanvasPrompt: (returned) => {
      returnedRef.current = { ...returned, at: Date.now() };
      setReturnedTurn((turn) => turn + 1);
    },
  }));

  // 드롭다운(model/ratio) Esc 닫기 — 맨 위 겹으로(lib/useEscapeClose): 같은 Esc 가 뒤 화면의 선택까지 풀지 않고, 떠 있는 동안 뒤 단축키도
  //  쉰다. 도크는 숨겨도 마운트돼 있으므로 **숨기면 닫는다** — 열림이 남으면 보이지 않는 겹이 키를 다 막고 다른 곳의 첫 Esc 를 삼킨다
  //  (Codex 코드 리뷰).
  useEffect(() => {
    if (!visible) setOpen(null);
  }, [visible]);
  useEscapeClose(() => setOpen(null), !!open && visible, true, true);

  // 프롬프트 글·인라인 칩 비우기 — 프롬프트 비우기 단추와 Shift+Backspace 가 같이 쓴다. 한글 조합 중에도 무조건.
  const clearPrompt = () => {
    const ed = editorRef.current;
    if (!ed) return;
    const hadFocus = document.activeElement === ed;
    ed.blur(); // 조합 강제 종료 후 clear — IME 잔존 방지
    ed.innerHTML = "";
    composingRef.current = false;
    dragParentRef.current = null; // 입력 비우면 '재사용 원본' 부모 참조도 폐기(엉뚱한 계보 방지)
    updatePlaceholder();
    bumpPromptTick(); // 수동 비우기도 바인딩 카드 초안에 반영
    setMention(null);
    histIdxRef.current = -1;
    // 위의 blur 로 내려놓은 초점을 다음 프레임에 돌려받는다(프롬프트에 있었을 때만 — 레퍼런스 칸에서 비우면 그 칸에 둔다).
    //  그사이 다른 곳(검색칸 등)을 눌렀으면 그 초점을 둔다.
    //  캔버스에서는 '직접 누르지 않은' 초점을 곧바로 튕기므로(위 focusin — allowFocusRef) 되돌리는 초점은 허용해 둔다(Codex C2).
    if (hadFocus)
      requestAnimationFrame(() => {
        if (document.activeElement && document.activeElement !== document.body) return;
        allowFocusRef.current = true;
        ed.focus();
      });
  };
  // 레퍼런스 비우기 단추 — 캔버스 연결(from_card)은 남긴다(연결선이 진실 — 레퍼런스 칸의 Shift+Backspace 와 같은 범위, Codex 10-22).
  const clearReferences = () =>
    setTrayRefs((prev) => (prev.some((r) => !r.from_card) ? prev.filter((r) => r.from_card) : prev));

  const onEditorKeyDown = (e: React.KeyboardEvent) => {
    // Shift+Backspace(프롬프트 포커스): 프롬프트만 비운다 — 레퍼런스는 그 칸에 초점을 두고 따로(Jay 2026-10-22 '각각 나눠서').
    const isBackspace =
      e.key === "Backspace" || e.code === "Backspace" || e.nativeEvent.keyCode === 8;
    if (isBackspace && e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      // 다른 창·메뉴가 떠 있으면 쉰다(레퍼런스 칸과 같은 규칙). 프롬프트 자신의 드롭다운(open — 옵션·모델, 아래 useEscapeClose 한 겹)도
      //  막는 겹으로 잡히지만 프롬프트의 일부라 그 한 겹만 빼고 센다 — 역할 메뉴가 같이 떠 있으면 쉰다(Codex C1).
      if (backgroundBlockCount() <= (open && visible ? 1 : 0)) clearPrompt();
      return;
    }

    // Esc: 멘션 피커 닫기(+토큰 제거) → tagFilter 해제
    if (e.key === "Escape") {
      const ed = editorRef.current;
      // 여기서 쓴 Esc 는 '쓴 것'으로 표시한다 — 안 하면 같은 키가 window 까지 가 뒤 화면의 Esc(선택 해제·폴더 창 닫기)도 같이 했다
      //  (폴더 창이 뜬 채 프롬프트를 쓸 수 있게 되면서 피커를 닫는 Esc 가 창까지 닫는 길이 생긴다 — Codex 설계 검토).
      if (atagQuery !== null) {
        e.preventDefault();
        markKeyHandled(e.nativeEvent);
        const t = ed ? audioTagTrigger(ed) : null;
        atagDismissRef.current = t && { node: t.node, idx: t.idx };
        setAtagQuery(null);
      } else if (mention) {
        e.preventDefault();
        markKeyHandled(e.nativeEvent);
        if (ed) {
          stripQuery(ed, mention.kind);
          updatePlaceholder();
          bumpPromptTick(); // 글이 바뀌었다 — 라이브러리 초안도 따라가게(안 그러면 지운 검색어가 다음에 되살아났다, Codex 5B 리뷰)
        }
        setMention(null);
      } else if (tagFilter) {
        e.preventDefault();
        markKeyHandled(e.nativeEvent);
        clearTagFilter();
      }
      return;
    }

    const composing = composingRef.current || e.nativeEvent.isComposing;

    // `[` 오디오 태그 목록 — ↑↓ 이동 · Enter·Tab 으로 `[검색어` 를 `[태그]` 로(목록은 늘 한 줄 이상 — 없는 말은 Custom).
    if (atagQuery !== null && atagItems.length && !composing) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setAtagIdx((i) => (e.key === "ArrowDown" ? Math.min(i + 1, atagItems.length - 1) : Math.max(i - 1, 0)));
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        putAudioTag(atagItems[Math.min(atagIdx, atagItems.length - 1)].tag);
        return;
      }
    }

    // Shift+Home = 커서에서 프롬프트 '맨 앞'까지 선택(앞쪽 레퍼런스 알약 포함). 브라우저 기본 Shift+Home 은
    //  contenteditable=false 알약을 원자로 건너뛰어 앞 레퍼런스가 안 잡히던 문제 → 앵커 유지·포커스만 맨앞으로.
    if (e.key === "Home" && e.shiftKey && !composing) {
      const ed = editorRef.current;
      const sel = window.getSelection();
      if (ed && sel && sel.rangeCount) {
        e.preventDefault();
        sel.extend(ed, 0);
      }
      return;
    }

    // 프롬프트 기록(쉘식 ↑↓) — 피커 닫힘 + (비었거나 이미 기록 탐색 중)일 때만.
    if (!mention && !composing && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      const ed = editorRef.current;
      const hist = historyRef.current;
      const navigating = histIdxRef.current >= 0;
      const empty = ed ? !hasContent(ed) : true;
      if (hist.length && (navigating || empty)) {
        if (e.key === "ArrowUp") {
          e.preventDefault();
          const idx = navigating ? Math.max(0, histIdxRef.current - 1) : hist.length - 1;
          histIdxRef.current = idx;
          if (ed) applyHistEntry(ed, hist[idx]);
          return;
        }
        // ArrowDown — 기록 탐색 중일 때만(빈 라이브 상태에선 무시)
        if (navigating) {
          e.preventDefault();
          const idx = histIdxRef.current + 1;
          if (idx >= hist.length) {
            histIdxRef.current = -1;
            if (ed) {
              ed.innerHTML = "";
              if (!sceneMode) setTrayRefs([]); // 프롬프트 비우면 트레이도 비움(씬 모드는 씬 카드 보호)
              updatePlaceholder();
              placeCaretAtEnd(ed);
              setPromptTick((n) => n + 1);
            }
          } else {
            histIdxRef.current = idx;
            if (ed) applyHistEntry(ed, hist[idx]);
          }
          return;
        }
      }
    }

    // # 태그 피커 네비
    if (mention?.kind === "#" && tagList.length) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setHIdx((i) => Math.min(i + 1, tagList.length - 1));
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setHIdx((i) => Math.max(i - 1, 0));
        return;
      }
      if ((e.key === "Enter" || e.key === "Tab") && !composing) {
        e.preventDefault();
        selectTag(tagList[Math.max(0, hIdx)]);
        return;
      }
    }

    // @ 피커 네비 — 트레이 항목(앞) + 소스(뒤) 통합 인덱스로 이동/선택.
    const atLen = trayMentionList.length + sourceList.length;
    if (mention?.kind === "@" && atLen) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setHIdx((i) => Math.min(i + 1, atLen - 1));
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setHIdx((i) => Math.max(i - 1, 0));
        return;
      }
      if ((e.key === "Enter" || e.key === "Tab") && !composing) {
        e.preventDefault();
        const i = Math.max(0, Math.min(hIdx, atLen - 1));
        if (i < trayMentionList.length) selectTrayRef(trayMentionList[i].index);
        else selectSource(sourceList[i - trayMentionList.length]);
        return;
      }
    }

    // 실수로 Enter만 눌러 유료 생성이 시작되지 않게 정확히 Alt+Enter만 생성한다.
    // 그 외 Enter는 <br> 줄바꿈으로 고정해 serialize/reuse 에서 줄 구조도 보존한다.
    const enterAction = !composing && !mention ? spotlightEnterAction(e) : null;
    if (enterAction === "submit") {
      e.preventDefault();
      if (!busy) submit();
      return;
    }
    if (enterAction === "consume") {
      e.preventDefault();
      return;
    }
    if (enterAction === "line_break") {
      e.preventDefault();
      // 빈 프롬프트(안내 글이 보이는 상태)에서는 줄을 넣지 않는다 — 넣으면 글 없이 칸만 한 줄씩 커졌다. 빈 판정은 안내 글과 같은
      //  함수고, 공백·줄바꿈을 글로 치지 않는 것은 제출 거절("프롬프트를 입력하세요")과 같다. 위의 제출 분기(Alt+Enter)는 그대로다.
      const ed = editorRef.current;
      if (ed && !hasContent(ed)) return;
      document.execCommand("insertLineBreak");
      onEditorInput();
    }
  };

  // 입력칸을 떠나면 @/# 피커도 닫는다 — 카드·그리드를 누르거나 카드 전환으로 글이 바뀐 뒤에도 피커가 남았다(Jay 10-22).
  //  피커 안을 누르는 건 초점을 안 뺏으므로(mousedown preventDefault) 여기 오지 않는다.
  const onPromptBlur = () => {
    setMention(null);
    setAtagQuery(null);
    onTrayBindingPromptBlur?.();
  };
  const onPromptCompositionStart = () => {
    composingRef.current = true;
  };
  const onPromptCompositionEnd = () => {
    composingRef.current = false;
    onEditorInput();
  };
  const onPromptChipDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer.types.includes(DRAG_TYPES.chip)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "move";
    showChipDropBar(e.clientX, e.clientY);
  };
  const onPromptChipDrop = (e: React.DragEvent<HTMLDivElement>) => {
    // 보이스 체인지·번역 — 글 칸에 놓아도 레퍼런스 칸으로(패널 놓기 처리로 넘긴다).
    if (isVideoVoiceModel(model)) return;
    if (!e.dataTransfer.types.includes(DRAG_TYPES.chip)) return;
    e.preventDefault();
    e.stopPropagation();
    hideChipDropBar();
    const ed = editorRef.current;
    if (ed && moveChipToPoint(ed, e.clientX, e.clientY)) onEditorInput();
  };
  const onPromptChipDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    if (!editorRef.current?.contains(e.relatedTarget as Node)) hideChipDropBar();
  };
  return (
    <div
      className={
        "sl-dockbar" +
        (agentOn === false ? " sl-offline" : "") +
        (visible ? "" : " sl-hidden")
      }
    >
      <div className="sl-dock">
        {topSlot}
        {/* SVG + 참조 이미지 — 프롬프트 창 바로 위에 붙는 띠(창 윗모서리를 곧게 맞춘다) */}
        {svgRefBlocked && <SvgReferenceBand onFix={() => setOpt("output_format", "png")} />}
        <div
          className={"sl-panel" + (trayMode ? " expanded" : "") + (isVideoVoiceModel(model) ? " sl-video-voice" : "") + (svgRefBlocked ? " has-band" : "")}
          onDragOver={onPanelDragOver}
          onDragEnter={onPanelDragOver}
          onDrop={onPanelDrop}
        >
          {/* @/# 피커 드롭다운 */}
          {mention && (
            <SpotlightMentionPicker
              mention={mention}
              tagList={tagList}
              tagCounts={tagCounts}
              sourceList={sourceList}
              activeIndex={hIdx}
              listRef={listRef}
              assetProject={assetCtx.project}
              tagFilter={tagFilter}
              onHoverIndex={setHIdx}
              onSelectTag={selectTag}
              onSelectSource={selectSource}
              trayList={trayMentionList}
              onSelectTrayRef={selectTrayRef}
            />
          )}
          {atagQuery !== null && atagItems.length > 0 && (
            <AudioTagList items={atagItems} activeIndex={atagIdx} onHoverIndex={setAtagIdx} onSelect={(tag) => putAudioTag(tag)} />
          )}

          {/* 확장(+) 레퍼런스 트레이 — 에셋 폴더 드래그 전용. 번호 = 생성 --image 순서 */}
          {trayMode && refTrayShown(model, trayRefs.length) && (
            <SpotlightRefTray
              trayRefs={trayRefs}
              model={model}
              voiceSelected={!!optionValues.voice_id}
              videoNote={!isVideoVoiceModel(model) ? null
                : videoVoiceReferenceError(trayRefs) ? "영상 1개를 넣으세요 — 에셋 창·탐색기·카드에서 끌어 놓기"
                : costContext ? `영상 ${costContext.duration.toFixed(1)}초`
                : videoLengthFailed ? "영상 길이를 읽지 못했습니다 — 다른 영상을 넣으세요" : "영상 길이를 읽는 중"}
              liveSeedanceRoles={liveSeedanceRoles}
              onDragOver={onTrayDragOver}
              onDrop={onTrayDrop}
              onKeyDown={onTrayKeyDown}
              onReorder={reorderTray}
              onRemove={removeTrayRef}
              onClearAll={clearReferences}
              onPreview={onPreview}
              onRoleContextMenu={roleMenu.openMenu}
            />
          )}
          {expanded && visible && roleMenu.menu && (
            <SpotlightRefRoleMenu {...roleMenu.menu} enabled={roleMenu.enabled} plain={!OMNI_MODE_MODELS.has(model)}
              onChoose={roleMenu.choose} onClose={roleMenu.close} />
          )}

          {/* 프롬프트 행 */}
          <SpotlightPromptRow
            expanded={expanded}
            tagFilter={tagFilter}
            editorRef={editorRef}
            onToggleExpand={onToggleExpand}
            onClearTagFilter={clearTagFilter}
            onInput={onEditorInput}
            onBlur={onPromptBlur}
            onCaretMove={onCaretMove}
            onKeyDown={onEditorKeyDown}
            onPaste={onEditorPaste}
            onCompositionStart={onPromptCompositionStart}
            onCompositionEnd={onPromptCompositionEnd}
            onDragOver={onPromptChipDragOver}
            onDrop={onPromptChipDrop}
            onDragLeave={onPromptChipDragLeave}
            onCopyPrompt={copyPrompt}
            onClearPrompt={clearPrompt}
            charCount={promptLength}
            script={isTtsModel(model)
              ? { count: promptLength, max: model === "text2speech_v2" ? SPEECH_TEXT_LIMITS[String(optionValues.variant ?? "")] : undefined }
              : null}
            notice={model === "voice_change" ? "글은 넣지 않습니다 — 위 칸에 영상 1개를 넣고 Voice 를 고르세요"
              : model === "dubbing" ? "글은 넣지 않습니다 — 위 칸에 영상 1개를 넣고 번역 언어를 고르세요" : null}
            onAudioTag={tagsOn ? (tag) => putAudioTag(tag, atagQuery !== null) : null}
          />

          {/* 컨트롤 행 */}
          <SpotlightGenerateControls
            count={isVideoVoiceModel(model) ? 1 : count}
            maxCount={isVideoVoiceModel(model) ? 1 : SPOTLIGHT_MAX_COUNT}
            setCount={setCount}
            busy={busy}
            cost={cost}
            costLoading={costLoading}
            onSubmit={submit}
            blockedReason={svgRefBlocked ? SVG_REF_MESSAGE : null}
          >
              <SpotlightOptionsBar
                refInfo={refSummary}
                type={type}
                setType={setType}
                audioTask={audioTask}
                onAudioTaskChange={(task) => {
                  const next = AUDIO_TASK_MODELS[task] ?? (lastTtsModelRef.current || firstAllowed("audio"));
                  if (next && next !== model) setModel(next);
                }}
                model={model}
                setModel={setModel}
                onPickModel={(picked, opts) => applyModelCfg(type, picked, opts)}
                modelName={modelName}
                typeModels={typeModels}
                modelBlocked={selectedBlocked}
                blockedNote={selectedBlocked ? modelBlockedMessage : null}
                typeFullyBlocked={typeFullyBlocked}
                policyNote={policyNote(modelPolicy)}
                // 옵션은 받았는데 고른 값이 거기 없는 때(paramsError)도 보인다 — 다시 골라야 풀린다
                tunable={optionsMatchModel(type, model, paramsError && loadedParams(model) ? model : paramsModel) ? tunable : []}
                constraints={withSvgReferenceConstraint(constraints, model, tunable, imageRefCount)}
                optionValues={optionValues}
                setOptionValues={setOptionValues}
                setOpt={setOpt}
                open={open}
                setOpen={setOpen}
                optionsLoading={paramsLoading}
              />
          </SpotlightGenerateControls>
        </div>

        {error && <div className="sl-error">{error}</div>}

        {/* React 18 타입에 inert 가 없어 spread 로 넘긴다(App 의 <div className="body"> 와 같다) */}
        <div className="sl-status-row" {...(statusInert ? { inert: "" } : {})}>
          <ServerConsolePanel
            hubOk={hubOk}
            agentOn={agentOn}
            hfHold={hfHold}
            account={account}
            workspace={workspace}
            onCheckAccount={checkAccount}
            promptOpen={visible}
            onTogglePrompt={onTogglePrompt}
          />
        </div>
      </div>
    </div>
  );
});
