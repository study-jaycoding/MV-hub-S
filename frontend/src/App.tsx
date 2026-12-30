import { useScopedConfirm } from "./lib/useScopedConfirm";
import { useConfirmRegenerate } from "./lib/useConfirmRegenerate";
import { PageTrashPanel } from "./components/scene/PageTrashPanel";
import { isSceneTrashed, trashCountsByAncestor } from "./lib/sceneTrash";
import { useMcpScreenActions } from "./lib/useMcpScreenActions";
import { McpScreenNotice } from "./components/mcp/McpScreenNotice";
import { CanvasWriterStatus } from "./components/CanvasWriterStatus";
import { CanvasRestoreNotice } from "./components/scene/CanvasRestoreNotice";
import { useSceneWriter } from "./lib/sceneWriter";
import { ktRunVersion, subscribeKtRuns } from "./lib/sceneKt";
import { ktCompletedVersion, ktPendingCards, subscribeKtAttempts, ktAttemptVersion, watchKtAttempts } from "./lib/ktApi";
import { useLibraryAuthKey } from "./lib/accountIdentity";
import { getAccountNamespace } from "./lib/accountScope";
import { captureSubmissionScope, configureOperationContext, watchOperationContext } from "./app/operationContext";
import { prepareCreateSubmission, prepareRegenerateSubmission, runSubmission } from "./features/generation/api";
import { resultOrigin } from "./lib/resultOrigin";
import { canFinishDraft, draftRequestKey, type DraftResolution } from "./lib/seedanceDraft";
import { useDraftRequests } from "./lib/useDraftRequests";
// 앱 루트: 탭·필터 상태, 데이터 로딩, WebSocket 진행률, 액션 오케스트레이션.
import { cloneElement, lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
// 코드 스플리팅 — 드물게 여는 구성보드는 지연 로드해 초기 번들에서 분리.
// 씬 카드가 선택되지 않았을 때의 트레이 바인딩 refs — 렌더마다 같은 참조여야 한다(아래 trayBinding 주석).
const EMPTY_SCENE_REFS: SceneRef[] = [];

const HistoryBoard = lazy(() =>
  import("./components/HistoryBoard").then((m) => ({ default: m.HistoryBoard })),
);
import { LoginScreen } from "./components/LoginScreen";
import { ServerLoginScreen } from "./components/ServerLoginScreen";
import { FilterSidebar } from "./components/FilterSidebar";
import { CanvasFolderSidebar } from "./components/sidebar/CanvasFolderSidebar";
import { ResizableSidebar } from "./components/common/ResizableSidebar";
import { LibraryToolbar } from "./components/LibraryToolbar";
import {
  SpotlightPrompt,
  type SpotlightPromptHandle,
} from "./components/SpotlightPrompt";
import { ThumbnailGrid } from "./components/ThumbnailGrid";
import { ensureTeamBase } from "./lib/teamSeen";
import { beginCanvasCoordinatorHandoff, bringCanvasForward, bringSceneForward, canvasSceneTarget, canvasSceneWindowTitle, currentSceneWindow, hasSceneTabDrag, openSceneWindow, ownsScene, ownsTabList, readSceneTabDrag, sceneWindowDropRect, isSceneCoordinator, isSceneWindow, CANVAS_OTHER_TAB, canFloatCanvas, canvasWindowLive, closeEmbedWindow, EMBED_MODES, isCanvasFloating, isCanvasFollower, isCanvasWindow, leaveCanvasHandoff, openEmbedWindow, takeCanvasHandoff, useCanvasFloating, useCanvasFollower, useEmbedWindowOpen, type CanvasHandoff, type SceneWindowContext } from "./lib/popupWindows";
import { flushWriterInput } from "./lib/popupWindows";
import { settleSceneWrites, watchOldTabWrites } from "./lib/sceneStore";
import { canvasPromptDraft, useCanvasPromptReturn } from "./lib/useCanvasPromptReturn";
import { CanvasFloatIcon, TopBar } from "./components/TopBar";
const McpConnection = lazy(() => import("./components/mcp/McpConnection").then((m) => ({ default: m.McpConnection })));
const AgentPanel = lazy(() => import("./components/agent-chat/AgentPanel").then((m) => ({ default: m.AgentPanel })));
import { SceneBar } from "./components/scene/SceneBar";
import { CanvasList } from "./components/scene/CanvasList";
import { CanvasLoading } from "./components/scene/CanvasLoading";
import type { SceneIoAction } from "./components/scene/SceneIoButtons";
import { SceneKeepDialog } from "./components/scene/SceneKeepDialog";
import { SceneKeepWindow } from "./components/scene/SceneKeepWindow";
import { assertSceneKeepScope, captureSceneKeep, defaultSceneKeepProject, openSceneKeep } from "./lib/sceneKeep";
import { SceneBoardBoundary } from "./components/scene/SceneBoardBoundary";
const SceneBoard = lazy(() =>
  import("./components/scene/SceneBoard").then((m) => ({ default: m.SceneBoard })),
);
import { AppOverlays, VideoCompareOverlay } from "./components/app/AppOverlays";
import { cardCommentOpensDrawing } from "./components/MediaPreview";
import { ResolveNotices } from "./components/app/ResolveNotices";
import { AuthPauseBanner } from "./components/app/AuthPauseBanner";
import { getApiPause, HttpError } from "./lib/http";
const EditTab = lazy(() =>
  import("./components/timeline/EditTab").then((m) => ({ default: m.EditTab })),
);
import {
  BoardSelectionActionBar,
  LibrarySelectionActionBar,
} from "./components/app/SelectionActionBar";
import { KEY_COLORS } from "./lib/appConstants";
import { useCanvasGenerationLinks } from "./lib/useCanvasGenerationLinks";
import { canvasGenerationState, type CanvasGenerationTarget } from "./lib/canvasGenerationRecovery";
import { useCanvasComfyRuns } from "./lib/useCanvasComfyRuns";
import { buildComfyRunScene, requestComfyInside } from "./lib/sceneComfyLibrary";
import { canvasTarget, type CanvasWriteReceipt } from "./features/canvas/api";
import { useSceneGenerationSubmission } from "./lib/useSceneGenerationSubmission";
import { useMcpCanvasTasks } from "./lib/mcpCanvasTasks";
import { folderPeekQuery, generationQueryKey } from "./lib/appGenerationQuery";
import { useResolveLibraryFollow } from "./lib/useResolveLibraryFollow";
import { generationsByIds, uniqueTagNames } from "./lib/generationTags";
import { reloadedCanvasView, reloadedIntoEdit, useAppNavigation } from "./lib/useAppNavigation";
import { useLibraryInOut } from "./lib/useLibraryInOut";
import { useOpenGeneration } from "./lib/useOpenGeneration";
import {
  exportSceneText,
  confirmSceneWrite,
  listScenes,
  parseSceneImport,
  SCENE_IMPORT_MAX_BYTES,
  sceneCardFor,
  variantIds,
  type SceneRef,
} from "./lib/scenes";
import {
  collectGenText,
  collectGenModel,
  resolvePortEdges,
} from "./lib/sceneEdges";
import {
  collectSceneGenerationAssignment, sceneAssignmentParams,
  type SceneGenerationAssignment,
} from "./lib/sceneGenerationInputs";
import { downloadText } from "./lib/download";
import { GenerationCardMenu, type GenerationMenuState } from "./components/common/CardMenu";
import { downloadSceneArchive } from "./lib/sceneArchive";
import { buildRecipeScene } from "./lib/recipeScene";
import { useGenerationAutoRefresh } from "./lib/useGenerationAutoRefresh";
import { useCommentBadgePoll } from "./lib/useCommentBadgePoll";
import { useGenerationAutoTagActions } from "./lib/useGenerationAutoTagActions";
import { useGenerationCardActions } from "./lib/useGenerationCardActions";
import { useGenerationFilterActions } from "./lib/useGenerationFilterActions";
import { useGenerationKeyboardActions } from "./lib/useGenerationKeyboardActions";
import { useGenerationLibraryData, type LibraryOwner } from "./lib/useGenerationLibraryData";
import { useGenerationProgress } from "./lib/useGenerationProgress";
import { useGenerationProjectActions } from "./lib/useGenerationProjectActions";
import { useGenerationSelection, withoutHidden } from "./lib/useGenerationSelection";
import { useGenerationShareActions } from "./lib/useGenerationShareActions";
import { useBackgroundEscape } from "./lib/useEscapeClose";
import { backgroundKeysBlocked, floatHost, isTypingTarget, usePageSelectAllGuard } from "./lib/keyGate";
import { onPeekDropAdded, onPeekGenerationDragStart, onPeekGenerationDragEnd } from "./lib/peekDragOut";
import { isKeyHandled, markKeyHandled } from "./lib/keyHandled";
import { manageApi } from "./lib/manageApi";
import { folderMenuLabel, type FolderMenuKind } from "./lib/folderContextMenu";
import { useGenerationTagActions } from "./lib/useGenerationTagActions";
import { useGenerationWorkspaceActions } from "./lib/useGenerationWorkspaceActions";
import { useGenerationTrashActions } from "./lib/useGenerationTrashActions";
import { useGenerationUtilityActions } from "./lib/useGenerationUtilityActions";
import { useResolveTransferActions } from "./lib/useResolveTransferActions";
import type { NoticeLine } from "./lib/useStateNotices";
import { useHubAuth } from "./lib/useHubAuth";
import { useEditDocBackup } from "./lib/useEditDocBackup";
import { AGENT_CHAT_FEATURE, hubHasFeature } from "./lib/hubFeatures";
import { buildAgentContext } from "./lib/agentChatApi";
import type { SceneScreenHandle, ScreenHost } from "./lib/agentScreenActions";
import { useAppToast } from "./lib/useAppToast";
import { useDisabledGenerations } from "./lib/useDisabledGenerations";
import { useLibraryFilters } from "./lib/useLibraryFilters";
import { useWorkspaceFilterOptions } from "./lib/useWorkspaceFilterOptions";
import { useRelinkOnWorkspaceChange, useSceneCoordination } from "./lib/useSceneCoordination";
import { ancestors, effectiveParent, entryOf, hasPageCards, PAGE_EXPORT_MESSAGE, PAGE_RELATION_MESSAGE, relationProblem } from "./lib/scenePages";
import { onPageOpenRequest } from "./lib/popupWindows";
import { useSceneCompletionWatcher } from "./lib/useSceneCompletionWatcher";
import { seedPending } from "./lib/sceneRecentDoneStore";
import { useHistoryBoardState } from "./lib/useHistoryBoardState";
import { usePromptDock } from "./lib/usePromptDock";
import { mergeLocalGenerations, usePromptCreatedActions } from "./lib/usePromptCreatedActions";
import { APP_EVENTS, dispatchAppEvent } from "./lib/appEvents";
import { useCustomEvent } from "./lib/useCustomEvent";
import {
  resolveSceneForGeneration,
  resolveSelectionGenerationIds,
  type ResolveOpenPopup,
  type ResolveSceneSelectionTarget,
} from "./lib/resolveSelection";
import { useResolveSelectionFollow } from "./lib/resolveSelectionSettings";
import { postLibraryChanged } from "./lib/libraryBroadcast";
import { UpdateProgressOverlay } from "./components/UpdateProgressOverlay";
import type { EditCanvasOps } from "./lib/canvasResultSubmit";
import { editDestination } from "./lib/spotlightSubmit";
import { PartialEditHost } from "./components/edit/PartialEditHost";
import { UpscaleHost } from "./components/upscale/UpscaleHost";
import {
  canFinalizeGeneration,
  expandDisabledGenerationIds,
  filterDisabledGenerations,
  isFailedGeneration,
} from "./lib/generationDisplay";
import { useDisabledFolders } from "./lib/useDisabledFolders";
import { useGradeStep } from "./lib/useGradeStep";
import type { GradeMode } from "./lib/gradeStep";
import { matchesReviewFilter, reviewTargets } from "./lib/generationReview";
import { readResolveUsage, sameResolveUsage, useResolveUsageKeys } from "./lib/resolveUsage";
import { GradeStepModal } from "./components/GradeStepModal";
import { useAskPrompt } from "./lib/prompt";
import { loadString, makeStore, saveString } from "./lib/storage";
import { TEAM_LOCATION_KEY, type TeamLocationMemory } from "./lib/useLibraryPersistence";
import type {
  CardMark,
  FolderCard,
  Generation,
  History,
  InfoTarget,
  PreviewTarget,
  WorkspaceContext,
} from "./types";
import type { EditCardMenu, EditCutFolder } from "./components/timeline/EditTab";
import { api } from "./api";
import { FolderCardGrid } from "./components/FolderCardGrid";
import { folderCardsPlace, folderUnder, hasFindFilters, parentFolder, passedFolder, singleTeamWorkspace, type FolderCardsScope } from "./lib/folderCards";
import { fillFolderCards, groupGenerations, lacksCounts } from "./lib/folderCardsLocal";
import { FETCH_ALL_MAX } from "./lib/fetchAllGenerations";
import { useLocalFolderCards } from "./lib/useLocalFolderCards";
import { placeViewKey } from "./lib/placeViews";
import { FolderTabs } from "./components/common/FolderTabs";
import { CompareIcon } from "./components/common/ViewIcons";
import { useLibraryFolderTabs } from "./lib/useLibraryFolderTabs";
import { usePlaceView } from "./lib/usePlaceView";
import { prefetchFolderCards, useFolderCards, useSameQueryRevision } from "./lib/useFolderCards";
import { CutInfoPopup } from "./components/CutInfoPopup";
import { CutReel, type ReelMode } from "./components/CutReel";
import {
  loadStoredWorkspaceContext,
  saveStoredWorkspaceContext,
  UNKNOWN_WORKSPACE,
  sameWorkspace,
} from "./lib/workspaceContext";
import { configureModelPolicy } from "./lib/modelPolicy";
import { normalizeSceneWorkspace, sceneMatchesWorkspace, type SceneMove, type SceneWorkspace } from "./lib/sceneWorkspace";
import { STORAGE_KEYS } from "./lib/storageKeys";
import type { CanvasCardShape } from "./lib/sceneDerive";
import { t as tGlobal, useT } from "./lib/i18n";
import { hasWorkspaceFilter, workspaceViewKey } from "./lib/libraryWorkspaceScope";

// 마지막으로 보던 라이브러리 상태 영속화(탭·서브탭·필터·크기·레이아웃 등)
const LS = makeStore("ch.lib.");
// 폴더를 옮긴 뒤 격자 자리를 비우거나 잠가 두는 최대 시간 — 응답이 매달려도 이 뒤엔 전처럼 화면의 목록을 보이고 누르게 둔다(아래 waitExpired).
const LIST_WAIT_MAX_MS = 4000;
const NO_GENERATIONS: Generation[] = []; // 자동 조회가 보는 행이 없을 때 — 렌더마다 새 배열이면 그 훅의 판정이 매번 다시 돈다

// 3색(빨강·초록·파랑) 필터 도트 — 툴바 여러 곳에 같은 값이라 모듈 상수로(매 렌더 배열 재생성 제거).
const COLOR_DOTS = [
  { k: "r", hex: KEY_COLORS.r },
  { k: "g", hex: KEY_COLORS.g },
  { k: "b", hex: KEY_COLORS.b },
];

export default function App() {
  const t = useT();
  // 생성·과금 문맥은 기존대로 유지하고 공유&리뷰의 보기만 이 선택을 따라간다.
  const [workspaceContext, setWorkspaceContext] = useState<WorkspaceContext>(
    () => loadStoredWorkspaceContext() ?? UNKNOWN_WORKSPACE,
  );
  // 편집 탭(docs/EDIT_TAB.md) — filters.tab 의 값이 아니라 본문만 바꾸는 별도 '보기'다. 밑의 탭 상태·목록 훅은 그대로 돈다.
  //  떠 있는 동안: 캔버스 폴더 창 닫힘(folderPeek) · 프롬프트 단축키 쉼 · 다빈치 따라가기 쉼. 라이브러리 단축키는 편집 탭이 연
  //  폴더 창이 떠 있을 때만 듣는다(아래 teamPeek).
  const [editOpen, setEditOpen] = useState(reloadedIntoEdit); // 새로 고침해도 편집 탭에 남는다(Jay 2026-10-14)
  // Ask Agent 옆 칸(docs/status/AskAgent_옆칸_설계_2026-11-09.md) — 열림은 이 브라우저에 기억한다. 닫아도 진행 중 차례는 허브에서 계속 돈다.
  const [agentOpen, setAgentOpen] = useState(() => loadString(STORAGE_KEYS.agentPanelOpen) === "1");
  useEffect(() => saveString(STORAGE_KEYS.agentPanelOpen, agentOpen ? "1" : "0"), [agentOpen]);
  const [agentFloat, setAgentFloat] = useState(() => loadString(STORAGE_KEYS.agentPanelFloat) === "1"); // 새 창 모드 — 옆 칸 없이 ?embed=agent 창으로
  useEffect(() => saveString(STORAGE_KEYS.agentPanelFloat, agentFloat ? "1" : "0"), [agentFloat]);
  const editOpenRef = useRef(editOpen);
  editOpenRef.current = editOpen;
  // 편집 탭이 연 '폴더 보기' 창(컷 더블클릭, Jay 2026-10-08) — 공유 & 리뷰의 폴더 창을 그대로 쓴다. 그 창은 하나뿐인 목록
  //  조회를 빌려 그리고 카드 동작이 탭에 묶여 있어, 떠 있는 동안 목록·카드·액션만 공유 & 리뷰로 본다(useLibraryFilters 의
  //  teamPeek). 편집을 떠나면 그 렌더부터 꺼진 것으로 본다(&& editOpen) — 떠난 탭이 한순간 공유 & 리뷰로 그려지지 않게.
  const [teamPeek, setTeamPeek] = useState(false);
  // 라이브러리 필터/뷰 상태 + genQuery/selectionResetKey 파생 + LS 저장(useLibraryPersistence)은 useLibraryFilters 훅으로 추출.
  const libraryFilters = useLibraryFilters(LS, workspaceContext, teamPeek && editOpen);
  const {
    filters, storedTab, setFilters, patch, restoreLocation, adoptShownLocation, restoredLocationRef, teamScopeKey, teamAutoReady,
    typeFilter, setTypeFilter, scale: legacyScale, fill: legacyFill,
    showFilters, setShowFilters, colorFilter, setColorFilter,
    sharedOnly, setSharedOnly, reviewFilter, setReviewFilter, tagFilter, setTagFilter, tagPanelOpen, setTagPanelOpen,
    commentOnly, setCommentOnly, finalOnly, setFinalOnly, grayOn, setGrayOn,
    armedAutoTags, setArmedAutoTags, armedFolder, setArmedFolder,
    generationScope, filterAutoTags, followLocation, toggleAutoTag, manualRevision, followRevision,
    workspaceChips, setWorkspaceChips,
    genQuery, selectionResetKey, workspaceFollow, workspaceScopeKey, workspaceQueryReady,
  } = libraryFilters;
  // 공간 변경은 **동기**다 — 네트워크를 타지 않으므로 늦게 온 응답이 선택을 덮을 일이 없다.
  //  (예전엔 허브에 `workspace set` 을 보내느라 변경 순번으로 옛 응답을 걸러야 했다. 2026-09-11 에
  //   허브가 CLI 전역을 안 건드리게 되면서 그 장치가 통째로 필요 없어졌다.)
  const changeWorkspaceContext = useCallback((next: WorkspaceContext) => {
    setWorkspaceContext((previous) =>
      sameWorkspace(previous, next) && previous.name === next.name ? previous : next,
    );
  }, []);
  // 별도 키로 영속화 — 관리/에셋 창이 이 키(storage 이벤트)로 같은 범위를 따라간다.
  useEffect(() => {
    const before = loadStoredWorkspaceContext();
    saveStoredWorkspaceContext(workspaceContext);
    if (before?.scope !== workspaceContext.scope || before?.id !== workspaceContext.id)
      dispatchAppEvent(APP_EVENTS.assetSyncWake, "workspace");
  }, [workspaceContext]);
  // 다른 메인 탭이 전환하면 이 탭도 따라간다 — 안 따라가면 이 탭의 생성이 옛 컨텍스트로 스탬프된다.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== STORAGE_KEYS.workspaceContext) return;
      if (getApiPause()) return; // 다른 탭 로그아웃 뒤 멈춘 중 — 다른 계정의 범위를 따라가지 않는다(Jay 결정 4B)
      const stored = loadStoredWorkspaceContext();
      if (stored) changeWorkspaceContext(stored);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [changeWorkspaceContext]);
  // 사이드바 프로젝트 목록 스코프 — 실제 선택된 워크스페이스의 프로젝트만 보인다(생성물 가시성과 별개).
  const projectWorkspaceId =
    workspaceContext.scope === "team" ? workspaceContext.id || undefined : undefined;
  const [compareFromEdit, setCompareFromEdit] = useState(false);
  const [compareGens, setCompareGens] = useState<Generation[] | null>(null); // DAM 버전 비교
  // 단순 미디어 비교(레퍼런스 포함) — 열림 대상 + 씬 선택이 미디어비교 가능한지(상단 선택바가 비교버튼 표시).
  type CompareMedia = { url: string; name: string; type: "image" | "video"; fallback?: string; full?: string };
  const [videoCompare, setVideoCompare] = useState<CompareMedia[] | null>(null);
  const [sceneCompareMedia, setSceneCompareMedia] = useState<CompareMedia[] | null>(null);
  const { flash, toast: rawToast } = useAppToast();
  const toast = typeof rawToast === "string" ? t(rawToast) : rawToast;
  // 앱 창 X 닫기는 확인 없이 조용히 닫힌다(Jay 결정 — 크롬 기본 확인창 디자인을 못 바꾸므로 제거).
  // 확인이 필요한 종료는 Host 콘솔의 '앱 종료' 버튼(우리 디자인 확인창) 경로가 담당한다.
  // 캔버스 탭을 휠 클릭해 띄운 창이 떠 있다(Jay 2026-10-30) — 그동안 이 창의 캔버스 자리는 알림만 보이고 씬은 저장본을 따른다
  const canvasFloating = useCanvasFloating();
  const canvasOtherTab = useCanvasFollower(); // 그중 다른 메인 탭이 쓰는 경우 — 안내 글자만 다르다
  const canvasWriter = useSceneWriter();
  // 업데이트 전에 열어 둔 탭은 쓰는 탭 규칙을 모른다 — 함께 쓰면 나중 저장이 덮어쓰므로 새 탭이 알아채 알린다
  useEffect(() => (isCanvasWindow() ? undefined : watchOldTabWrites(
    () => flash(tGlobal("업데이트 전에 열어 둔 탭이 캔버스를 쓰고 있습니다 — 그 탭을 닫거나 새로 고쳐 주세요. 함께 쓰면 나중 저장이 덮어씁니다.")),
    isCanvasFloating,
  )), [flash]);
  // Canvas 씬(빈 캔버스) 상태·CRUD 는 useSceneCoordination 훅으로 추출. S1: 프로젝트 무관 전역(projectId=null).
  //  flash 전달 — 다른 탭이 이 씬을 바꾸면(멀티탭) 비파괴 알림용.
  const captureCanvasViewRef = useRef<() => void>(() => {});
  const {
    scenes, allScenes = scenes, trashedScenes = [], restorePages, deletePagesForever, activeSceneId, activeScene, detachedIds, sceneAway, attachScene,
    sceneBinding, setSceneBinding, sceneSelGens, sceneSelTarget, setSceneSelGens, sceneActionRef,
    flushScenePending, flushBeforeSceneLeave, selectScene, addScene, importSceneSnapshot, relinkSceneRefsNow, findSceneRefs, renameScene,
    removeSceneById,
    canvasDocument, writeBoardSnapshot, refreshSceneById, reorderScenes, changeTabFolder, setSceneWorkspace, backupOnly, importBackupScenes,
    sceneSaveFailing, sceneBackupSkippedIds,
  } = useSceneCoordination(flash, canvasFloating, () => captureCanvasViewRef.current());
  const [pageTrashOpen, setPageTrashOpen] = useState(false);
  // 목록 카드 빨간 칩(Jay 12-18 G2)으로 열면 그 캔버스 밑 묶음을 맨 위로 — 사이드바 '휴지통'으로 열면 null
  const [pageTrashFirst, setPageTrashFirst] = useState<string | null>(null);
  const trashCounts = useMemo(() => trashCountsByAncestor(allScenes), [allScenes]);
  const fixedCanvasScene = currentSceneWindow();
  // 새로 고침해도 목록 화면·들어간 폴더에 남는다(Jay 12-03, 편집 탭과 같이 지금 기록에서) — 캔버스 창엔 목록이 없다
  const [canvasListOpen, setCanvasListOpen] = useState(() => !fixedCanvasScene && !!reloadedCanvasView()?.list);
  // 목록에서 폴더 카드로 들어간 폴더 — 뒤로가기 기록에 싣느라 App 이 든다(Jay 12-02 — 폴더 안에서 뒤로 가면 폴더 카드 화면으로)
  const [canvasListFolder, setCanvasListFolder] = useState<string | null>(() => (canvasListOpen && reloadedCanvasView()?.folder) || null);
  const atCanvasList = canvasListOpen && !fixedCanvasScene && !editOpen && filters.tab === "compose";
  // 목록 격자 카드 크기 — 보기 창 Card size(0.7~1.7, 이 브라우저에 저장, Jay 12-03)
  const [canvasListScale, setCanvasListScale] = useState(() => {
    const value = Number(loadString(STORAGE_KEYS.canvasListScale));
    return value >= 0.7 && value <= 1.7 ? value : 1;
  });
  useEffect(() => saveString(STORAGE_KEYS.canvasListScale, String(canvasListScale)), [canvasListScale]);
  // 캔버스 안 생성·레퍼런스 카드 Layout · Card size — 모든 캔버스 같이, 이 브라우저에 저장(Jay 12-10, 처음 값 Masonry·100%)
  const [canvasCardShape, setCanvasCardShape] = useState<CanvasCardShape>(() => {
    const value = loadString(STORAGE_KEYS.canvasCardShape);
    return value === "square" || value === "wide" ? value : "masonry";
  });
  useEffect(() => saveString(STORAGE_KEYS.canvasCardShape, canvasCardShape), [canvasCardShape]);
  const [canvasCardScale, setCanvasCardScale] = useState(() => {
    const value = Number(loadString(STORAGE_KEYS.canvasCardScale));
    return value >= 0.7 && value <= 1.7 ? value : 1;
  });
  useEffect(() => saveString(STORAGE_KEYS.canvasCardScale, String(canvasCardScale)), [canvasCardScale]);
  // 목록 격자/리스트 보기 — 리스트면 Card size 를 막는다(Jay 12-03). 저장은 CanvasList 가 한다
  const [canvasListView, setCanvasListView] = useState<"grid" | "list">(() => loadString(STORAGE_KEYS.canvasListView) === "list" ? "list" : "grid");
  const [canvasTreeSlot, setCanvasTreeSlot] = useState<HTMLDivElement | null>(null); // 목록을 볼 때 왼쪽 사이드바 칸 — 목록이 트리를 여기에 그린다
  const canvasTitle = fixedCanvasScene && activeScene ? canvasSceneWindowTitle(activeScene.name) : null;
  useEffect(() => { if (canvasTitle) document.title = canvasTitle; }, [canvasTitle]);
  // 위에서 고른 워크스페이스가 바뀌면 탭에 공간이 없는 씬의 참조를 새 공간으로 한 번 묻는다(2026-10-01 점검 R2-2).
  //  ★선택 저장 effect(위 190행) 뒤에 둔다 — 묻는 쪽이 저장된 선택을 읽는다(앞에 두면 옛 공간으로 묻는다).
  useRelinkOnWorkspaceChange(`${workspaceContext.scope}:${workspaceContext.id ?? ""}`, relinkSceneRefsNow);
  const [resolveSceneSelection, setResolveSceneSelection] =
    useState<ResolveSceneSelectionTarget | null>(null);
  const resolveSelectionNonceRef = useRef(0);
  const resolveSelectionFollow = useResolveSelectionFollow();
  useEffect(() => setResolveSceneSelection(null), [resolveSelectionFollow]);
  const resolveSelectionEventRef = useRef("");
  // 다빈치(미디어 풀)에서 마지막으로 고른 생성물 — 편집 탭의 풀·타임라인이 빨간 '다빈치' 표로 보인다(Jay 2026-10-14). 탭과 상관없이 둔다
  //  (편집 탭을 열기 전에 고른 것도 열면 보인다). 다빈치에서 선택을 풀면 빈다.
  const [resolvePicked, setResolvePicked] = useState<ReadonlySet<string>>(() => new Set());
  const resolvePickedRef = useRef(resolvePicked);
  // 편집 탭 타임라인을 그 클립까지 넘기라는 신호 — 표시와 달리 화면을 옮기는 일이라 '따라가는 탭'만 올린다(Codex 리뷰)
  const [resolveScroll, setResolveScroll] = useState(0);
  const resolveOpenPopupRef = useRef<ResolveOpenPopup | null>(null);
  // 캔버스 '생성 결과' 창이 떠 있나 — 창이 라이브러리 툴바·격자를 쓰므로 '폴더 보기' 창과 겹쳐 두지 않고(격자 둘이 같은
  //  바깥 끌기·키를 받는다), 보드 툴바의 태그 패널도 창 쪽 하나만 띄운다.
  const [variantOpen, setVariantOpen] = useState(false);
  const onResolvePopupChange = useCallback((popup: ResolveOpenPopup | null) => {
    resolveOpenPopupRef.current = popup;
    setVariantOpen(!!popup);
    if (popup) setFolderPeek(false);
  }, []);
  const resolveFollowerTabIdRef = useRef(
    `mvhub-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  useEffect(() => {
    // Resolve를 클릭하는 순간 브라우저는 OS 포커스를 잃는다. 그래서 "지금 포커스인가"가 아니라
    // 마지막으로 사용한 MV Hub 탭을 기억해 두고, 그 탭만 선택 이벤트를 따라가게 한다.
    const claim = () => {
      if (document.visibilityState !== "visible") return;
      try {
        if (
          localStorage.getItem("ch.resolve-follower-tab") !== resolveFollowerTabIdRef.current
        )
          localStorage.setItem("ch.resolve-follower-tab", resolveFollowerTabIdRef.current);
      } catch {
        // 저장소를 막은 브라우저는 보이는 탭 기준으로 동작한다.
      }
    };
    const claimIfActive = () => {
      if (document.hasFocus()) claim();
    };
    const release = () => {
      try {
        if (localStorage.getItem("ch.resolve-follower-tab") === resolveFollowerTabIdRef.current)
          localStorage.removeItem("ch.resolve-follower-tab");
      } catch {
        // 저장소를 막은 브라우저는 해제할 값도 없다.
      }
    };
    claimIfActive();
    window.addEventListener("focus", claim);
    window.addEventListener("pointerdown", claim, true);
    document.addEventListener("visibilitychange", claimIfActive);
    window.addEventListener("pagehide", release);
    return () => {
      window.removeEventListener("focus", claim);
      window.removeEventListener("pointerdown", claim, true);
      document.removeEventListener("visibilitychange", claimIfActive);
      window.removeEventListener("pagehide", release);
    };
  }, []);
  // ── 캔버스별 워크스페이스(Jay 2026-09-11) ──────────────────────────────────
  //  씬 탭을 우클릭해 팀 워크스페이스를 지정하면, 다른 공간을 보고 있을 때 그 탭은 회색이고
  //  누르면 **그 공간으로 바꾸면서** 씬을 연다. 전환은 계정 메뉴와 같은 뜻이다 —
  //  이후 생성 요청에 그 공간이 실려 나가고, 에이전트가 제출 직전에 CLI 를 그 공간으로 맞춘다.
  //  ★이미 제출된 잡·대기 중인 잡은 영향 없다: 제출 시점에 힉스필드에서 확정되고, 대기 잡은
  //   요청에 박힌 공간으로 나간다(agent_push._ensure_request_workspace — 현재 CLI 값을 추측하지 않는다).
  // 공간이 바뀐 것을 알리는 한 줄 — 씬 탭·계정 메뉴가 같은 문구를 쓴다. 이름을 굵게 강조하고,
  // 개인 공간은 이름이 없어 "개인"으로 표기한다.
  const flashWorkspaceSwitched = useCallback(
    (name: string | null) =>
      flash(
        name ? (
          <>
            {t("워크스페이스")} <b className="toast-ws-name">{name}</b> {t("— 이후 생성 크레딧은 이 공간에서 차감됩니다.")}
          </>
        ) : (
          "워크스페이스 전환 — 이후 생성 크레딧은 이 공간에서 차감됩니다."
        ),
      ),
    [flash, t],
  );
  const sceneViewMemoryRef = useRef(new Map<string, CanvasHandoff>());
  // 사람이 고른 캔버스 이동(목록↔캔버스·캔버스/페이지 열기) — 다음 캔버스 보기 동기화가 뒤로가기 기록을 한 칸 쌓는다(Jay 12-02, 아래 syncCanvas effect)
  const canvasNavPushRef = useRef(false);
  const selectSceneWithWorkspace = (id: string | null): boolean => {
    if (id !== activeSceneId && sceneActionRef.current?.comfyPlanRunning()) { flash(t("Comfy 연결 실행 중에는 캔버스를 바꿀 수 없습니다")); return false; }
    if (fixedCanvasScene && id !== fixedCanvasScene.sceneId) return false;
    if (id && !ownsScene(canvasSceneTarget(id))) { bringSceneForward(canvasSceneTarget(id)); return false; }
    const moving = id !== activeSceneId || canvasListOpen; // 보는 것이 실제로 바뀔 때만 — 남은 표시가 뒤의 자동 변화를 기록으로 쌓지 않게
    if (!selectScene(id)) return false;
    if (moving) canvasNavPushRef.current = true;
    setCanvasListOpen(false);
    if (!id) return true;
    const scene = scenes.find((item) => item.id === id);
    const assigned = scene ? normalizeSceneWorkspace(scene.workspace) : undefined;
    if (!assigned) return true; // 지정 없는 씬은 어느 공간에서나 연다
    if (workspaceContext.scope === "team" && (workspaceContext.id || "") === assigned.id) return true;
    // ★전환은 **동기**다 — 허브에 아무것도 안 보낸다. 앱이 고른 공간이 곧 생성 대상이고,
    //  에이전트가 제출 직전에 요청에 박힌 그 공간으로 CLI 를 맞춘다(agent_push._ensure_request_workspace,
    //  2026-09-11 부터는 생성 호출의 HIGGSFIELD_WORKSPACE_ID 로 못 박는다).
    //  예전엔 여기서 허브에 `workspace set` 을 시켜 CLI 전역을 맞췄다 — 왕복 1.4초가 걸렸고,
    //  그 전역을 에이전트와 나눠 쓰는 바람에 '확인 뒤 제출 전' 에 끼어드는 과금 경합이 있었다.
    changeWorkspaceContext({ scope: "team", id: assigned.id, name: assigned.name });
    flashWorkspaceSwitched(assigned.name);
    return true;
  };
  // 지금 보고 있는 캔버스에서 생성을 막아야 하는가 — 앱 공간이 그 캔버스의 지정 공간과 다를 때다
  //  (계정 메뉴로 딴 데 갔거나 지정 공간이 사라졌다). 어긋난 채로 만들면 의도하지 않은 공간에서
  //  크레딧이 빠진다. ★'CLI 전환 실패' 분기는 없앴다 — 허브가 더는 CLI 를 바꾸지 않아 실패할 게 없다.
  const activeSceneWorkspace = activeScene ? normalizeSceneWorkspace(activeScene.workspace) : undefined;
  // 씬 창의 페이지 카드로 연 페이지는 이 창이 라이브러리·편집 화면이어도 보이게 캔버스 탭으로 넘긴다(Jay 12-02 — 전엔 활성 캔버스만 바뀌어
  //  "메인 창에서 열었습니다"만 떴다). 탭 넘김 기록 한 칸을 그 페이지 보기로 고쳐 적게 쌓기 표시를 지운다 — 뒤로가기 = 보던 화면
  const pageOpenRef = useRef(selectSceneWithWorkspace);
  pageOpenRef.current = (id: string | null) => {
    if (!selectSceneWithWorkspace(id)) return false;
    if (filters.tab !== "compose" || editOpen) { navTab("compose"); canvasNavPushRef.current = false; }
    return true;
  };
  useEffect(() => onPageOpenRequest((id, sourceId) => {
    const list = listScenes(null);
    if (isSceneTrashed(list, id) || isSceneTrashed(list, sourceId) || !list.some(scene => scene.id === id) || !list.some(scene => scene.id === sourceId)) return false;
    if (!entryOf(list, sourceId, id) && !ancestors(list, sourceId).some(scene => scene.id === id)
      && !(effectiveParent(list, sourceId) && effectiveParent(list, sourceId)?.id === effectiveParent(list, id)?.id)) return false;
    if (sceneActionRef.current?.comfyPlanRunning()) { flash(t("Comfy 연결 실행 중에는 캔버스를 바꿀 수 없습니다")); return false; }
    if (!ownsScene(canvasSceneTarget(id))) { bringSceneForward(canvasSceneTarget(id)); return true; }
    return pageOpenRef.current(id);
  }), [flash, sceneActionRef, t]);
  const sceneWorkspaceBlock =
    activeScene && relationProblem(scenes, activeScene.id) ? t(PAGE_RELATION_MESSAGE) : activeScene && !sceneMatchesWorkspace(activeScene, workspaceContext)
      ? `이 캔버스는 '${activeSceneWorkspace?.name || "다른"}' 워크스페이스입니다. 탭을 다시 눌러 그 공간으로 바꾼 뒤 생성하세요.`
      : null;
  // 탭 설명 창의 단추(Jay 2026-11-02) — 같은 이유로 다른 탭이면 그 씬부터 열고, SceneBoard 가 그 씬이 열린 뒤 실행한다.
  const [ioRequest, setIoRequest] = useState<{ sceneId: string; action: SceneIoAction; scope: string; authKey: string } | null>(null);
  const clearIoRequest = useCallback(() => setIoRequest(null), []);
  const runTabAction = (sceneId: string, action: SceneIoAction) => {
    setIoRequest(null);
    const target = listScenes(null).find(scene => scene.id === sceneId);
    if (target && (action === "keep" || action === "export") && hasPageCards(target)) { flash(t(PAGE_EXPORT_MESSAGE)); return; }
    if (!listScenes(null).some(scene => scene.id === sceneId) || !ownsScene(canvasSceneTarget(sceneId))) return;
    if (action === "keep" && !hubHasFeature("scene_keep_v1")) return;
    if (!selectSceneWithWorkspace(sceneId)) return;
    setIoRequest({ sceneId, action, scope: getAccountNamespace(), authKey: libraryAuthKey });
  };
  // 공유&리뷰 '새로 들어옴' — 항목 단위 확인(ack) 모델. 여기선 기준선만 보장한다(최초 진입 시각).
  // 글로우 판정·확인 처리는 ThumbnailGrid/GenerationCard 가 teamSeen 스토어를 직접 구독.
  useEffect(() => {
    if (filters.tab === "team") ensureTeamBase();
  }, [filters.tab]);
  // 캔버스 '방금 생성' glow — App 레벨에서 완료를 상시 감시(탭 전환·SceneBoard 언마운트와 무관).
  //  후보 = 활성 씬 생성·저장된 Comfy 카드의 변형 genId(새로고침 뒤 store가 빈 경우 발견 보완).
  const glowCandidateIds = useMemo(
    () =>
      (activeScene?.cards || [])
        .filter(
          (c) =>
            c.kind === "generation" ||
            ((c.kind === "comfy" || c.kind === "kt") && Boolean(c.genIds?.length || c.genId)),
        )
        .flatMap((c) => variantIds(c)),
    [activeScene],
  );
  // 현재 SceneBoard의 id는 useSceneGenData가 담당하므로 App watcher에서만 제외한다. watcher 자체는
  // 계속 살아 있어 P34의 다른 씬 동시 렌더·히스토리 화면에서도 백그라운드 완료를 놓치지 않는다.
  //  편집 탭이 떠 있으면 SceneBoard 가 없다 — 그 id 도 App 감시가 맡아야 완료를 놓치지 않는다.
  const sceneBoardCoveredIds = filters.tab === "compose" && activeScene && !editOpen && !atCanvasList ? glowCandidateIds : [];
  useSceneCompletionWatcher(glowCandidateIds, { coveredIds: sceneBoardCoveredIds });
  // 배치수(한 번에 N장)를 App 이 보유 — 하단 프롬프트와 '카드 아래 Generate 버튼'이 공유. submit 은 ref 로 노출.
  const [batchCount, setBatchCount] = useState(() => takeCanvasHandoff()?.batchCount ?? 1); // 휠 클릭으로 연 캔버스 창은 메인 창의 개수로
  // 프롬프트가 지금 보여주는 오류 — Ctrl+K 로 프롬프트를 숨겼을 때 하단 중앙에 대신 띄운다.
  const [promptError, setPromptError] = useState<string | null>(null);
  const spotlightPromptRef = useRef<SpotlightPromptHandle>(null);
  // 구성탭 히스토리 보드(계보 트리) 상태는 useHistoryBoardState 훅으로 추출.
  const {
    boardFocusId, setBoardFocusId, boardFocusIdRef,
    boardSignal, bumpBoard, boardArrange, setBoardArrange,
    boardSelected, setBoardSelected, boardSelectedRef,
    boardStats, setBoardStats, boardControl, lastBoardFocusRef,
  } = useHistoryBoardState(LS);
  const [info, setInfo] = useState<InfoTarget | null>(null); // 휠클릭 정보 팝업
  const [genMenu, setGenMenu] = useState<GenerationMenuState | null>(null); // 더 들어갈 곳 없는 생성 카드의 우클릭 메뉴(Jay 12-14)
  // 씬(캔버스) 툴바 카운트 — SceneBoard 가 생성카드 안 생성물(변형 전부) 중 타입 필터 통과 수를 보고.
  const [sceneTypeCount, setSceneTypeCount] = useState(0);
  const [commentGenId, setCommentGenId] = useState<string | null>(null); // 공유 코멘트 스레드 패널 대상
  const [commentDraw, setCommentDraw] = useState<Generation | null>(null); // 작은 코멘트 창의 [편집] 으로 연 코멘트 그림 창
  const [commentGen, setCommentGen] = useState<Generation | null>(null); // 카드로 연 작은 창의 생성물 — [편집] 판정(이미지·영상)
  const [commentDrawText, setCommentDrawText] = useState(""); // [편집] 때 작은 창에서 넘겨받은 쓰던 글
  const [commentReread, setCommentReread] = useState(0); // 그림 창을 닫으면 작은 창 목록을 다시 읽는다
  const [syncTick, setSyncTick] = useState(0); // WS 'synced' 수신 카운터 — 열린 코멘트 패널 실시간 갱신용
  const [preview, setPreview] = useState<PreviewTarget | null>(null); // 클릭 미리보기
  const [folderPeek, setFolderPeek] = useState(false); // 캔버스 '폴더 보기' 창 — 규칙은 아래 folderSel 옆
  const folderPeekRef = useRef<HTMLElement>(null);
  const folderPeekOpenRef = useRef(folderPeek);
  folderPeekOpenRef.current = folderPeek;
  // 카드의 폴더 이름표로 연 '폴더 보기' 창(작업 공간·공유 & 리뷰, Jay 2026-10-07) — 캔버스 창과 같은 원리다: 창이 떠 있는
  //  동안 목록 조회가 그 폴더로 바뀌고(folderPeekQuery), 하나뿐인 격자·툴바·선택 막대를 창에 그린다. 닫으면 본 목록을
  //  처음부터 다시 받는다. 사이드바 필터(filters)는 건드리지 않는다 — patch() 는 다음 생성 위치까지 바꾼다.
  //  ctx = 연 시점의 문맥. 탭·보던 위치·휴지통 보기·계정·공간이 바뀌면 그 렌더부터 닫힌 것으로 본다(아래 listPeek).
  //  genId = 이름표를 누른 그 카드 — 창 안에서 '방금 누른 카드' 로 표시하고, 아래쪽에 있으면 보이게 내려가서 연다.
  //  edit = 편집 탭이 연 창(위 teamPeek) — genId 는 열릴 때 보이게 할 카드("" = 없음).
  //  묶음 보기의 컷 카드로 열면 그런 카드가 없다(null) — 표시도 이동도 없이 맨 위부터 보인다.
  const [folderWindow, setFolderWindow] = useState<{
    projectId: string | null; path: string; projectName: string; genId: string | null; ctx: string; edit?: boolean;
  } | null>(null);
  const [editReloadSignal, setEditReloadSignal] = useState(0); // 편집 탭이 연 창이 닫혔다 — 편집 탭이 공유 목록을 다시 받는다
  // 그 창의 카드에 붙는 표("V1 - 선택 카드") — 창이 떠 있는 동안 편집 탭이 넣고 바꾸는 대로 다시 알린다(창을 조회·스크롤과
  //  묶인 folderWindow 에 두지 않는다 — 표가 바뀔 때마다 창의 조회 조건이 새 객체가 된다). 창의 카드를 휠 클릭하면 편집 탭의
  //  트랙 메뉴를 연다(편집 탭이 ref 에 걸어 둔다).
  const [editMarks, setEditMarks] = useState<Record<string, CardMark>>({});
  const editCardMenuRef = useRef<EditCardMenu | null>(null);
  const openEditCardMenu = useCallback<EditCardMenu>((g, x, y) => editCardMenuRef.current?.(g, x, y), []);
  // 회색(비활성) — 카드별 비활성화 표시(d 키, gen id 기준 로컬). grayOn(useLibraryFilters)=ON 이면 목록에서 제외.
  const disabledGen = useDisabledGenerations();
  const disabledFolders = useDisabledFolders(); // 폴더 단위 비활성(그 폴더·하위 생성물 자동 회색)
  const [adminOpen, setAdminOpen] = useState(false); // 관리자 창(로고 클릭)
  const [mcpOpen, setMcpOpen] = useState(false);
  const [mcpLoaded, setMcpLoaded] = useState(false);
  const askPrompt = useAskPrompt(); // 플로팅 입력(네이티브 prompt 대체)
  const {
    account,
    apiPause,
    authConfig,
    authPending,
    authReady,
    finalizeProjects,
    hubAccount,
    leavePause,
    loggedOutElsewhere,
    logout,
    onProxyConnected,
    operationServerOrigin,
    setAccount,
    sharedSrv,
  } = useHubAuth();
  useEditDocBackup({ authPending, authReady, hubAccount, apiPause });
  // 그룹 사용 모델 정책 — (공간, 로그인 이메일, 서버)가 바뀔 때만 다시 조회. 생성 창·캔버스 모델 노드·제출 가드가 함께 읽는다.
  useEffect(() => {
    configureModelPolicy({
      context: workspaceContext,
      email: hubAccount?.email ?? null,
      serverKey: sharedSrv?.url ?? "",
    });
  }, [workspaceContext, hubAccount?.email, sharedSrv?.url]);
  // genQuery(서버 쿼리)·selectionResetKey 는 useLibraryFilters 훅에서 파생(위 destructure).
  const { clearSelect, selected, selectedRef, setSelected, toggleSelect } = useGenerationSelection({
    resetKey: selectionResetKey,
  });
  const libraryAuthKey = useLibraryAuthKey(hubAccount, account, sharedSrv?.url);
  useEffect(() => {
    if (authConfig && (!authConfig.auth_enabled || account)) return watchKtAttempts();
  }, [libraryAuthKey, authConfig?.auth_enabled, account?.email]);
  const validIoRequest = ioRequest && !atCanvasList && !editOpen && filters.tab === "compose"
    && ioRequest.scope === getAccountNamespace() && ioRequest.authKey === libraryAuthKey
    && ioRequest.sceneId === activeSceneId && ownsScene(canvasSceneTarget(ioRequest.sceneId))
    && listScenes(null).some(scene => scene.id === ioRequest.sceneId) ? ioRequest : null;
  useEffect(() => { if (ioRequest && !validIoRequest) setIoRequest(null); }, [ioRequest, validIoRequest]);
  const [keepDialog, setKeepDialog] = useState<{ scope: string; authKey: string; sceneId: string; name: string; projectId: string; workspace: SceneWorkspace | null; selectedProjectId?: string | null; camera: () => { z: number; x: number; y: number } } | null>(null);
  const [keepWindow, setKeepWindow] = useState<{ scope: string; authKey: string } | null>(null);
  useEffect(() => { setKeepDialog(null); setKeepWindow(null); }, [libraryAuthKey]);
  useLayoutEffect(() => {
    configureOperationContext({ key: libraryAuthKey, ready: authReady && !apiPause && (!hubAccount?.email || getAccountNamespace() === `acct:${hubAccount.email}`),
      serverOrigin: operationServerOrigin,
      authority: authConfig?.auth_enabled ? "team" : "local" });
    dispatchAppEvent(APP_EVENTS.assetSyncWake, "scope");
    return watchOperationContext();
  }, [libraryAuthKey, authReady, apiPause, operationServerOrigin, authConfig?.auth_enabled]);
  useMcpCanvasTasks({ authReady, authKey: libraryAuthKey, workspace: workspaceContext, flushScenePending, refreshSceneById });
  // 보는 자리의 문맥(계정·서버·공간 범위) — 브라우저 기록(lib/useAppNavigation)과 공유 탭의 마지막 자리 기억이 같은 문맥의 자리만 되살린다.
  //  탭마다 센다 — 기록의 자리는 **그 기록의 탭**이 지금 갖게 될 문맥과 견준다(공유 탭의 폴더 → 작업 공간 탭 → 뒤로 가기).
  const locationCtxFor = useCallback(
    (tab: "my" | "team" | "compose") => JSON.stringify([libraryAuthKey, tab === "team" ? teamScopeKey : ""]),
    [libraryAuthKey, teamScopeKey],
  );
  const locationCtx = locationCtxFor(filters.tab);
  const currentLocation = useMemo(
    () => ({
      project_id: filters.project_id, folder_path: filters.folder_path,
      deleted_only: filters.deleted_only || undefined, include_deleted: filters.include_deleted || undefined, ctx: locationCtx,
    }),
    [filters.project_id, filters.folder_path, filters.deleted_only, filters.include_deleted, locationCtx],
  );
  // 공유 탭의 마지막 자리를 기억하는 문맥 — 확정된 자동 공간일 때만(전체 보기·공간 미확정은 저장도 복원도 안 한다, Codex 설계 검토)
  const teamMemoryCtx = teamAutoReady ? JSON.stringify([libraryAuthKey, teamScopeKey]) : "";
  const pushLocationRef = useRef(false); // 다음 자리 변경이 명시적 이동(컷 카드·사이드바를 눌러 들어감)인가 — 기록을 한 칸 쌓는다
  const previousWorkspaceView = useRef(workspaceScopeKey);
  useLayoutEffect(() => {
    if (previousWorkspaceView.current === workspaceScopeKey) return;
    previousWorkspaceView.current = workspaceScopeKey;
    if (filters.tab !== "team") return;
    setInfo(null);
    setPreview(null);
    setCommentGenId(null);
    setCommentDraw(null);
    setCompareGens(null);
    setCompareFromEdit(false);
    setVideoCompare(null);
    selectedRef.current = new Set();
    setSelected(new Set());
  }, [workspaceScopeKey, filters.tab]);
  // 휴지통 보기도 문맥이다 — 목록 훅은 filters.deleted_only 로 휴지통 조회를 고르는데 그 조회에는 폴더 조건이 없다(창에 휴지통 전체가 뜬다).
  const listPeekCtx = JSON.stringify([
    filters.tab, filters.project_id ?? null, filters.folder_path ?? null, !!filters.deleted_only, libraryAuthKey, workspaceScopeKey,
    editOpen, // 편집 탭에 들어가면 창은 닫힌 것으로 본다(창은 .body 밖에 그려지고 .body 를 inert 로 만든다)
  ]);
  const listPeekCtxRef = useRef(listPeekCtx);
  listPeekCtxRef.current = listPeekCtx;
  // 편집 탭이 연 창의 문맥 = 계정·공간뿐이다. 탭·위치는 창이 스스로 정하고(공유 & 리뷰·그 컷 폴더), 창 안에서 W(자동/전체)를
  //  바꾸는 것은 문맥 변경이 아니다 — 그것까지 넣으면 W 를 고르는 순간 창이 닫힌다(Codex 설계 검토).
  const editPeekCtx = JSON.stringify([libraryAuthKey, workspaceViewKey(workspaceContext)]);
  const editPeekCtxRef = useRef(editPeekCtx);
  editPeekCtxRef.current = editPeekCtx;
  const listPeek = folderWindow && (folderWindow.edit
    ? editOpen && teamPeek && folderWindow.ctx === editPeekCtx
    : folderWindow.ctx === listPeekCtx) ? folderWindow : null;
  const listPeekRef = useRef(listPeek);
  listPeekRef.current = listPeek;
  // 라이브러리 단축키(r/g/b/d·격자 키)는 편집 탭에서 쉰다 — 편집 탭이 연 폴더 창이 떠 있을 때만 듣는다(그때 편집 키는 쉰다).
  const libraryKeysOffRef = useRef(false);
  libraryKeysOffRef.current = editOpen && !listPeek;
  // 모양(리스트/그리드 · 리스트 한 번 더)은 **보는 폴더**마다 기억한다(Jay 2026-10-13 저녁 — lib/usePlaceView). 폴더 창이 떠 있으면 그 창의 폴더가
  //  보는 폴더다: 창 안에서 바꾼 모양은 그 폴더 것으로 적히고, 닫으면 뒤 화면은 제 모양 그대로다(뒤 폴더에 적히지 않는다 — Codex 코드 리뷰).
  //  창이 없을 때의 자리는 **저장된 탭**의 것이다 — 편집 탭이 연 창이 무효가 된 렌더(창은 닫혔는데 teamPeek 는 아직 참)에서는 filters.tab 이
  //  공유 & 리뷰라, 보지도 않은 공유 탭 자리에 모양이 적혔다(Codex 코드 리뷰).
  const { layout, setLayout, groupByDate, setGroupByDate, scale, setScale, fill, setFill, masonry, setMasonry,
    folders: cutView, setFolders: setCutViewState } = usePlaceView(LS, placeViewKey(
    listPeek ? { tab: filters.tab, project_id: listPeek.projectId ?? undefined, folder_path: listPeek.path } : { ...filters, tab: storedTab },
  ), { scale: legacyScale, fill: legacyFill, folders: LS.get("cutView", "1") === "1" });
  useEffect(() => {
    LS.set("scale", String(scale));
    LS.set("fill", fill ? "1" : "0");
    LS.set("cutView", cutView ? "1" : "0");
  }, [scale, fill, cutView]);
  const listGenQuery = useMemo(() => (listPeek ? folderPeekQuery(genQuery, listPeek) : genQuery), [genQuery, listPeek]);
  const resolveOnly = listGenQuery.review_filter === "resolve" && !filters.deleted_only;
  const resolveKeys = useResolveUsageKeys(resolveOnly && authReady);
  const resolveCanvasOnly = resolveOnly && authReady && filters.tab === "compose" && !folderPeek;
  useEffect(() => {
    if (!resolveCanvasOnly) return;
    let alive = true;
    void readResolveUsage(false).catch((error) => {
      if (alive) flash(String(error));
    });
    return () => { alive = false; };
  }, [resolveCanvasOnly, libraryAuthKey, flash]);
  // 지금 화면의 자료 주인 — 아래(걸러진 목록까지 본 뒤)에서 판정해 커밋마다 적는다. 목록 훅은 다시 받을 때 이것을 읽는다(83회차 — 늦은 state 로
  //  넘기면 판정이 오기 전에 200건이 먼저 출발한다).
  const ownerRef = useRef<LibraryOwner | null>(null);
  const readOwner = useCallback(() => ownerRef.current, []);
  const readCutOwned = useCallback(() => ownerRef.current?.kind === "cut", []);
  // 창의 격자는 열 때마다 새로 마운트되므로 nonce 는 고정값이면 된다(한 번 열 때 한 번만 이동).
  const listPeekScroll = useMemo(() => (listPeek?.genId ? { generationId: listPeek.genId, nonce: 0 } : null), [listPeek]);
  const {
    archivedCount,
    facets,
    filtersRef,
    gens,
    gensRef,
    hasMore,
    listRevision,
    loadError,
    loadMore,
    loading,
    loadingMore,
    projects,
    projectsLoadedRef,
    reload,
    currentListUsage,
    appliedListUsage,
    reloadIfStale,
    revealLocated,
    locatedVisibleIds,
    locatedSettle,
    isLocatedView,
    setFacets,
    setGens,
    beginComposeList,
    colorLedger,
    staleList,
    shownStaleCopy,
    listBehind,
    autoRefreshPaused,
    autoReload,
    refreshCommentStats,
    captureBadgeCoverage,
    stats,
    unassignedCount,
  } = useGenerationLibraryData({
    authReady: authReady && workspaceQueryReady,
    authKey: libraryAuthKey,
    filters,
    flash,
    genQuery: listGenQuery,
    workspaceScopeKey,
    projectWorkspaceId,
    composeListEnabled: folderPeek, // 창이 열려 있을 때만 compose 탭에서 목록 조회·추가 로드
    owner: readOwner,
  });
  // 앱을 연 뒤 첫 목록이 실패했으면 계정이 확인된 뒤 한 번만 다시 받는다 — 전에는 계정 확인이 목록을 늘 다시 받게 해 가려졌다.
  //  확인되면서 열쇠도 바뀌었으면(번호를 처음 안 때) 그 변화가 이미 다시 받는다 — 여기서 또 받으면 서로의 응답을 버린다.
  const opening = useRef({ key: libraryAuthKey, settled: false });
  useEffect(() => {
    const moved = opening.current.key !== libraryAuthKey;
    opening.current.key = libraryAuthKey;
    if (!account?.email || opening.current.settled) return;
    if (moved) { opening.current.settled = true; return; }
    if (!loadError || listRevision) return;
    opening.current.settled = true;
    void reload(true);
  }, [loadError, listRevision, account?.email, libraryAuthKey, reload]);
  // ── 폴더 묶음 보기(공유 & 리뷰 탭, Jay 2026-10-08) ──
  //  폴더를 고르면 그 바로 아래 폴더(컷)마다 카드 한 장으로 보인다. 컷 카드 두 번 클릭 = 모아보기, 우클릭 = 그 폴더의 창(Jay 2026-10-13 낮 —
  //  아침의 ② '두 번 클릭 = 들어가기' 를 뒤집음), 에피소드 카드 두 번 클릭 = 들어가기. 창 안·들어간 낱장 목록의 카드 위 [대표] 로 그 폴더의
  //  대표(팀이 같이 보는 값 — 공유 서버가 권위)를 정한다. 묶어 보일 수 있는 조회인지는 lib/folderCards 가 정한다(무엇을 찾는 조건이 켜져
  //  있으면 지금처럼 한 장씩).
  //  shortcut: 안 거른 묶음 보기(서버 카드만)에서는 본 목록(한 장씩)도 지금처럼 받는다 — 그 화면의 유일한 갱신 신호다(옛 서버 채우기 포함).
  //   걸러 보는 컷 화면은 본 목록을 받지 않는다(아래 '이 화면의 자료 주인', 83회차). 안 거른 화면까지 줄이려면 서버 카드에 바뀜 신호가 필요하다.
  //  **찾는 조건(종류·작성자·태그·색·검색·회색 숨김…)이 켜져 있어도 묶음은 풀리지 않는다**(Jay 2026-10-13 저녁 — 전엔 조건이 하나라도 켜지면
  //  낱장이 됐다). 그때는 서버 카드(그 폴더의 전부를 센다) 대신 걸러진 목록을 따로 끝까지 받아 화면이 직접 묶는다(lib/useLocalFolderCards ·
  //  lib/folderCardsLocal). cutScope 는 '자리'(프로젝트·폴더·공간)다 — 찾는 조건과 무관하다.
  const cutScope = useMemo(() => folderCardsPlace(genQuery), [genQuery]);
  const cutFiltered = cutScope !== null && hasFindFilters(genQuery, grayOn);
  // 창이 떠 있으면 그 폴더의 부모를 받는다 — 그 폴더의 지금 대표를 알려고. 컷 카드로 연 창이면 뒤의 묶음과 같은 요청이다.
  const cardsScope = useMemo<FolderCardsScope | null>(() => {
    if (filters.tab !== "team" || !authReady || !workspaceQueryReady) return null;
    if (!listPeek) return cutView ? cutScope : null;
    if (!listPeek.projectId) return null;
    const workspaceId = singleTeamWorkspace(genQuery);
    return { projectId: listPeek.projectId, parent: parentFolder(listPeek.path), ...(workspaceId ? { workspaceId } : {}) };
  }, [filters.tab, authReady, workspaceQueryReady, listPeek, cutView, cutScope, genQuery]);
  // 폴더 카드를 다시 받는 신호 = 목록이 **같은 조회를 다시 받았을 때**(주기 조회·통보·내 조작 뒤의 다시 받기). 조회가 바뀌어(폴더 이동·찾는 조건·
  //  폴더 창) 받은 첫 쪽은 변경 통보가 아니다 — 자리가 바뀐 것은 훅이 스스로 받는다. 둘 다 따라가면 폴더를 옮길 때마다 같은 묶음 조회가 두 번
  //  나간다(아래 두 훅이면 네 번 — Codex 코드 리뷰 10-13).
  //  주인(아래 cutOwns — 커밋된 값)도 조회의 일부다 — 컷 화면이 주인이던 동안 뒤 목록을 되찾은 첫 적용은 같은 조회의 재갱신이 아니다
  //  (그동안의 서버 카드는 컷 쪽 갱신이 같이 받았다, Codex FE-05).
  const [ownerKind, setOwnerKind] = useState<LibraryOwner["kind"]>("list");
  const listQueryKey = useMemo(
    () => JSON.stringify([libraryAuthKey, workspaceScopeKey, listGenQuery, ownerKind]), [libraryAuthKey, workspaceScopeKey, listGenQuery, ownerKind],
  );
  const cardsReloadKey = useSameQueryRevision(listQueryKey, listRevision);
  const {
    cards: folderCards, unsupported: folderCardsUnsupported, loading: folderCardsLoading, reload: reloadFolderCards, refresh: refreshFolderCards,
  } = useFolderCards({
    scope: cardsScope, authKey: libraryAuthKey, reloadKey: cardsReloadKey,
  });
  // 지금 고른 자리의 서버 카드(안 거른 것) — 어느 폴더가 묶음인지·팀이 정한 대표가 무엇인지의 근거다.
  const baseHere =
    cutView && cutScope && cardsScope && folderCards &&
    cardsScope.projectId === cutScope.projectId && cardsScope.parent === cutScope.parent &&
    cardsScope.workspaceId === cutScope.workspaceId
      ? folderCards
      : null;
  // 목록에서 직접 묶을 때 — ① 걸러 보는 중(서버는 걸러진 범위를 못 센다) ② 옛 공유 서버(새 집계 칸이 없다 — 그 칸만 목록에서 세어 채운다).
  //  자료는 본 목록 훅의 것이 아니라 따로 끝까지 받는다(그 목록은 첫 쪽으로 줄고 폴더 창에 빌려 준다). 본 목록은 '바뀜 신호'로만 쓴다 —
  //  지금 조회의 것일 때만(창·사본·옛 조회·위치 주입의 목록은 신호가 아니다). 옛 서버(경로 없음)는 전처럼 묶지 않는다.
  //  옛 서버 채우기는 그 자리의 전부를 받을 수 있을 때만(상한 안) — 잘린 목록으로 센 값은 서버 건수와 어긋난다.
  const fillable = baseHere !== null && lacksCounts(baseHere)
    && baseHere.folders.reduce((sum, folder) => sum + folder.count, baseHere.own_count) <= FETCH_ALL_MAX;
  const localWanted = cutView && cutScope !== null && filters.tab === "team" && authReady && workspaceQueryReady && !folderCardsUnsupported
    && (cutFiltered || fillable);
  //  신호 = 첫 쪽의 내용 서명(객체가 아니라 내용 — 폴더 창을 닫으며 목록 훅이 만드는 사본 배열에 다시 받지 않게) + 서버 카드 객체.
  const listSig = useMemo(() => gens.map((g) => `${g.id}${g.is_final ? "f" : ""}${g.is_held ? "h" : ""}`).join(","), [gens]);
  const listOurs = !listPeek && !staleList && !listBehind && !isLocatedView; // 본 목록이 지금 조회의 것인가
  const local = useLocalFolderCards({
    place: localWanted ? cutScope : null, query: genQuery, authKey: libraryAuthKey,
    listSig: listOurs ? listSig : null, base: baseHere,
    listUsed: resolveOnly ? appliedListUsage : undefined,
    // 옛 서버 채우기는 본 목록의 첫 쪽이 온 뒤에 출발한다 — 자리를 옮긴 직후 화면을 세우는 응답과 큰 요청이 겹치지 않게(걸러 보기는 바로)
    ready: cutFiltered || listOurs,
  });
  // 회색 숨김·비활성은 받은 것 위에서 다시 거른다(다시 받지 않는다 — 낱장 격자의 gridGens 와 같은 식).
  const localVisible = useMemo(
    () => {
      if (!local.gens) return null;
      const shown = filterDisabledGenerations(local.gens, expandDisabledGenerationIds(local.gens, disabledGen, disabledFolders), grayOn);
      return resolveOnly ? shown.filter(g => matchesReviewFilter(g, "resolve", resolveKeys)) : shown;
    },
    [local.gens, disabledGen, disabledFolders, grayOn, resolveOnly, resolveKeys],
  );
  //  서버 카드를 알기 전에는 묶지 않는다 — 하위 폴더 수(구조)를 모른 채 묶으면 에피소드가 잠깐 '컷'으로 보여 두 번 클릭이 들어가기 대신
  //  모아보기를 연다(Codex 코드 리뷰). 그동안은 서버 카드를 기다리는 빈 자리(cutLoading)다.
  const localCards = useMemo(
    () => (localVisible && cutScope && baseHere ? groupGenerations(localVisible, cutScope.projectId, cutScope.parent, baseHere) : null),
    [localVisible, cutScope, baseHere],
  );
  // ── 이 화면의 자료 주인(83회차 — Codex FH 1~4절) ──
  //  걸러 보는 컷 화면 — 서버 카드로 이 자리에 하위 폴더가 있음을 알고, 지금 조회로 거른 결과에도 묶을 폴더가 있거나 아직 모른다 — 은 걸러진 목록과
  //  서버 카드가 화면의 자료다. 본 목록 훅은 그 조회의 목록(200건 원문)을 보내지 않고 다시 받기(주기·통보·내 조작·창 복귀)를 이쪽에 맡긴다.
  //  그 밖(폴더 창·위치 주입·[전체]·옛 서버·서버 카드를 아직 모름·거른 결과에 폴더가 없어 낱장)은 본 목록이 주인이다. 서버 카드를 모르는 첫 진입은
  //  전처럼 둘 다 받는다(그 자리에 하위 폴더가 있는지 모른다) — 카드가 와서 주인이 바뀌어도 목록 요청을 더 만들지 않는다(Codex FF-03).
  // 마지막 사용 카드가 먼저 사라져도 새 컷 목록을 받기 전에는 주인을 바꾸지 않는다.
  const emptyCutFolders = local.fresh && localCards !== null && localCards.folders.length === 0 &&
    (!resolveOnly || (sameResolveUsage(local.appliedUsage, resolveKeys) && !!local.gens?.length));
  const cutOwns = filters.tab === "team" && !listPeek && !isLocatedView && !folderCardsUnsupported && cutFiltered && localWanted
    && baseHere !== null && baseHere.folders.length > 0 && !emptyCutFolders;
  const visibleLoadError = resolveOnly && cutOwns ? local.error : loadError;
  const ownerSig = JSON.stringify([!!filters.deleted_only, listGenQuery]); // 목록 훅의 sig 꼴 — 이 판정이 어느 조회의 것인가
  const localRequest = local.request;
  const localContext = local.contextKey; // 조회 + 회차 — 컷 쪽 결과가 지금 주인의 것인지(A → B → A 의 옛 A 결과를 가린다, Codex fix8 P2)
  const localUsage = local.currentUsage;
  const localSide = cutFiltered && localWanted; // 낱장이어도 걸러진 목록이 표시 형태(묶음/낱장)를 정한다 — 실제 바뀜은 그쪽에도 넘긴다
  useLayoutEffect(() => {
    ownerRef.current = cutOwns
      ? { kind: "cut", sig: ownerSig, key: localContext(), request: (intent) => localRequest(intent, refreshFolderCards) }
      : { kind: "list", sig: ownerSig, key: null, request: localSide ? () => localRequest("invalidate") : null };
  });
  useLayoutEffect(() => {
    setOwnerKind(cutOwns ? "cut" : "list");
  }, [cutOwns]);
  // 본문에 그릴 묶음 — 하위 폴더가 하나라도 있을 때만. 창이 떠 있어도 뒤에 그대로 둔다.
  //  · 걸러 보는 중: 걸러진 목록을 묶은 것. 지금 조회의 답이 아직이면 같은 자리의 앞 결과(local 이 쥐고 있다)를, 그것도 없으면(막 켰다) 안 거른
  //    서버 카드를 그대로 둔다 — **같은 자리에서 조건만 바뀌는 동안 묶음이 null 이 되면 안 된다**: 낱장이 번쩍이고 고른 것이 지워진다(규칙 55).
  //    도구 줄이 '거르는 중…'을 알린다(cutFiltering).
  //  · 옛 서버: 서버 카드 그대로 두고, 목록을 끝까지 받았으면(잘리지 않았을 때만) 없는 칸을 채운다.
  const cutFiltering = cutFiltered && localWanted && !local.fresh && local.loading; // 지금 조회로 거른 답을 아직 모른다
  const shownCards = useMemo(() => {
    if (cutFiltered) {
      if (resolveOnly) return local.fresh && !local.failed ? localCards : null;
      if (local.fresh) return localCards; // 지금 조회의 답 — 묶을 폴더가 없으면 낱장
      // 받는 중·받지 못함 — 같은 자리의 앞 결과를, 그것이 없거나 묶을 것이 없었으면 안 거른 서버 카드를 그대로 둔다
      return localCards && localCards.folders.length > 0 ? localCards : baseHere;
    }
    if (baseHere && fillable && localCards && local.fresh && !local.truncated) return fillFolderCards(baseHere, localCards);
    return baseHere;
  }, [cutFiltered, localCards, baseHere, fillable, local.fresh, local.truncated, local.failed, resolveOnly]);
  const cutCards = shownCards && shownCards.folders.length > 0 ? shownCards : null;
  const cutMode = cutCards !== null;
  // ── 폴더를 옮기는 동안(Jay 2026-10-13 ③ 깜빡임 → "아직 딜레이") ──
  //  묶음 보기에서 자리(프로젝트·폴더)를 옮기면 서버 답 둘(묶음·목록)이 오기 전의 화면이 문제다. 낱장 격자는 옛 자리의 목록을 들고 있어
  //  그대로 그리면 '전체 카드가 한 번 보였다가' 바뀐다. 그래서:
  //   · 묶음 답을 모르는 동안(cutLoading)은 격자 자리를 비운다 — 다시 온 폴더·컷은 `useFolderCards` 의 기억이 바로 답해 이 구간이 없다.
  //   · 목록이 아직 옛 조회의 것인 동안(narrowing)은 **이미 받아 둔 더 넓은 목록**(에피소드의 첫 쪽 — 아래 widePoolRef)에서 새 자리에 드는
  //     것만 골라 먼저 보인다(컷으로 들어갈 때 서버를 기다리지 않는다). 고른 것은 새 목록의 앞부분이다(둘 다 최신 순). 낡았을 수 있어 그동안은
  //     격자를 잠근다(staleList 와 같은 잠금 — listLocked)·더 받기도 쉰다. 고를 것이 없으면 자리를 비운다(cutPending).
  //  조회가 실패하면 꺼져 낱장으로(옛 서버는 unsupported). 창이 떠 있으면 격자는 창의 것이라 무관. 위치 주입(다빈치 따라가기)·사본·실패 화면은
  //  목록 훅이 캐시를 지운 구간이라 listBehind 가 참이어도 건드리지 않는다.
  //  이 둘은 **자리를 옮긴 뒤 그 자리의 화면이 다 설 때까지만** 한다(moved). 자리는 그대로 두고 보기 필터만 바꾼 때는 전처럼 옛 목록을 새 목록이
  //  올 때까지 보인다 — 필터 변경은 선택을 남기므로(규칙 55), 화면을 비우거나 바꿔 그리면 보이지 않는 선택에 선택 막대·전역 단축키가 걸린다
  //  (Codex 코드 리뷰). 자리를 옮기면 선택은 이미 비어 있고 잠긴 격자에서는 새로 생기지 않는다. '다 섰다' = 목록이 지금 조회의 것이고 묶음 답도
  //  안다 — 둘 중 하나만 온 때에 풀면 그 자리의 낱장이 잠깐 섰다가 컷 카드로 바뀐다(③).
  const cutWaiting = cutView && !listPeek && cardsScope !== null && !folderCardsUnsupported;
  const hereKey = JSON.stringify([filters.tab, filters.project_id ?? null, filters.folder_path ?? null, !!filters.deleted_only]);
  const seenHereRef = useRef(hereKey);
  const settledHereRef = useRef<string | null>(null);
  if (seenHereRef.current !== hereKey) {
    // 자리를 떠났다 — 되돌아와도 다시 서야 한다. 남기면 빠른 A→B→A 에서(B 는 목록만 오고 묶음 답은 아직) A 가 '선 자리'로 보여 B 의 목록이
    //  A 에 그대로, 잠금 없이 선다(Codex 31회차). 렌더 중 ref 갱신 — 같은 값이면 아무 일도 없어 두 번 그려도 같다.
    seenHereRef.current = hereKey;
    settledHereRef.current = null;
  }
  useEffect(() => {
    // '다 섰다' = 지금 조회·지금 주인의 자료가 왔다 — 컷 화면이 주인이면 걸러진 목록의 지금 조회 답, 아니면 본 목록의 지금 조회 첫 쪽.
    //  목록을 받지 않는 것은 증거가 아니다(Codex FE-02). 창이 떠 있으면 목록은 창의 것이다 — 적지 않는다(창은 자리를 바꾸지 않는다)
    const ready = cutOwns ? local.fresh : !listBehind;
    if (ready && !listPeek && !(cutWaiting && folderCardsLoading)) settledHereRef.current = hereKey;
  });
  const moved = settledHereRef.current !== hereKey;
  const cutLoadingRaw = cutWaiting && folderCardsLoading && moved;
  // 자리를 옮긴 뒤 새 목록이 오기 전(공유 탭) — 화면의 낱장은 옛 자리의 것이거나 아래에서 먼저 고른 것이다. **잠금은 묶어 보일 수 있는지와
  //  무관하다**: 기다리는 사이 검색어를 치면 묶음 조건이 풀리는데, 그때 잠금까지 풀면 옛 자리의 카드가 눌린다(Codex 31회차).
  //  먼저 골라 그리기(narrowing)·자리 비우기만 묶음 보기의 것이다. **조회를 보낼 수 있을 때만** — 공간을 아직 모르면(workspaceQueryReady 거짓)
  //  조회가 나가지 않아 목록이 영영 안 오고, 그 화면의 [전체 보기](main 안)까지 잠긴다(Codex 31회차 코드 리뷰).
  //  컷 화면이 주인인 동안은 본 목록을 기다리지 않는다(받지 않는다) — 낱장으로 넘어간 때부터 잰다.
  const behindRaw = !cutOwns && authReady && workspaceQueryReady && filters.tab === "team" && !listPeek && moved && !!listBehind
    && !staleList && !isLocatedView && !loadError;
  // 기다림은 길어야 LIST_WAIT_MAX_MS — 응답이 실패도 없이 매달리면(허브가 멎는 등) 자리를 비우거나 잠근 채로 남는다. 그 뒤엔 오늘 고치기 전처럼
  //  화면의 목록을 그대로 보이고 누르게 둔다(Codex 31회차 코드 리뷰 — 요청 자체의 제한 시간은 없다, 기록만). 자리마다 따로 잰다.
  const waitingAfterMove = cutLoadingRaw || behindRaw;
  const [waitExpiredAt, setWaitExpiredAt] = useState<string | null>(null);
  useEffect(() => {
    if (!waitingAfterMove) {
      setWaitExpiredAt(null);
      return;
    }
    const timer = window.setTimeout(() => setWaitExpiredAt(hereKey), LIST_WAIT_MAX_MS);
    return () => window.clearTimeout(timer);
  }, [waitingAfterMove, hereKey]);
  const waitExpired = waitExpiredAt === hereKey;
  const cutLoading = cutLoadingRaw && !waitExpired;
  const behindAfterMove = behindRaw && !waitExpired;
  const narrowing = cutWaiting && behindAfterMove;
  // ── 낱장 목록에서 나오는 잠금(main inert·고르기 잠금·더 받기 가리기)은 **낱장 격자를 실제로 그릴 때만** 건다(listShown) — 컷 카드가 보이는 동안에는 컷 카드·
  //  전환 단추를 잠그지 않는다(뒤에 숨은 본 목록의 상태는 컷 카드와 무관하다 — Codex FE-01·fix8d·fix8e). 낱장 유래 입력은 셋이다:
  //   · staleList — 폴더 창을 닫은 직후 옛 첫 쪽 사본을 보이는 중(새 첫 쪽이 오면 풀린다)
  //   · shownStaleCopy — 컷 화면의 갱신으로 낡았다고 알려진 사본(목록 훅). 자리 이동·기다림 한도(4초)와 무관하게 새 응답·실패 정리 때 풀린다(목록 요청은
  //     30초 제한 — 81회차 15A, Codex fix8b·fix8c)
  //   · behindAfterMove — 자리를 옮긴 뒤 새 첫 쪽 전(4초 한도 — 31회차: 앞 자리에서 실제로 받은 목록은 4초 뒤 누르게 둔다. 위 사본이 아닐 때 그대로다)
  //  컷 화면이 주인이면(cutOwns) 낱장이 없다. 컷 화면 자체의 기다림(cutLoading·cutPending)은 잠금이 아니라 자리 비움이다.
  const listShown = !cutMode;
  const listGate = listShown && (staleList || shownStaleCopy || behindAfterMove);
  const listLocked = !cutOwns && listGate;
  const canLoadMore = hasMore && !listGate && (!listBehind || (isLocatedView && !!loadError)); // 위치 보기 갱신 실패 때는 같은 조회에서 유지한 커서로 이어 받는다.
  // 창이 보여 주는 폴더의 지금 대표 — 표지가 '가장 최근 것' 일 뿐이면 대표가 아니다(null).
  const peekFolderCard = listPeek ? folderCards?.folders.find((folder) => folder.path === listPeek.path) : undefined;
  const peekCoverId = peekFolderCard?.rep ? peekFolderCard.cover.id : null;
  // 들어간 폴더의 지금 대표 — 본 목록의 카드 위에 [대표]를 그린다(Jay 2026-10-13 ② A안: 사이드바로 컷에 들어가도 대표를 정할 수 있게 —
  //  낮에 두 번 클릭은 모아보기로 바뀌었지만 이것은 남긴다). 그 폴더 자신은 **부모**의 컷 카드 목록에 한 줄로 든다 — 부모 범위를 따로 받는다(위 cardsScope 는 하위 묶음용
  //  그대로, 저장 뒤엔 둘 다 다시 읽는다). 프로젝트 맨 위·휴지통·폴더 창이 떠 있는 동안은 없다. ponytail: 폴더에 들어가면 조회가 하나 더 간다(부모).
  const ownScope = useMemo<FolderCardsScope | null>(() => {
    if (filters.tab !== "team" || !authReady || !workspaceQueryReady || listPeek || filters.deleted_only) return null;
    if (!filters.project_id || filters.project_id === "none" || !filters.folder_path) return null;
    const workspaceId = singleTeamWorkspace(genQuery);
    return { projectId: filters.project_id, parent: parentFolder(filters.folder_path), ...(workspaceId ? { workspaceId } : {}) };
  }, [filters.tab, filters.project_id, filters.folder_path, filters.deleted_only, authReady, workspaceQueryReady, listPeek, genQuery]);
  const { cards: ownCards, reload: reloadOwnCards, refresh: refreshOwnCards } = useFolderCards({ scope: ownScope, authKey: libraryAuthKey, reloadKey: cardsReloadKey });
  // 컷 화면이 주인인 동안 부모 범위의 카드(들어간 폴더의 [대표])는 다시 받지 않았다 — 컷 쪽 갱신은 하위 묶음 카드만 받는다. 본 목록이 주인을 되찾으면
  //  (폴더 창 아님) 한 번 다시 받는다. 되찾은 첫 적용은 갱신 신호에서 빠지므로 그대로 두면 다음 주기 조회까지 옛 [대표]가 남는다(Codex fix8 P2).
  //  건너뛰는 것은 **넘김과 같은 커밋에 부모 범위가 바뀐 때**뿐이다 — 그 이동이 바뀐 범위를 방금 묻는다(받는 중에 얹으면 같은 부모를 두 번 묻는다, fix8b P2).
  //  그 앞의 이동 이력(A → B → A 등)으로는 건너뛰지 않는다 — 그 조회 뒤에 대표가 바뀌었을 수 있다(fix8c P2).
  const ownKey = ownScope ? JSON.stringify([ownScope.projectId, ownScope.parent, ownScope.workspaceId ?? null]) : null;
  const ownCutRef = useRef({ cut: cutOwns, key: ownKey });
  useEffect(() => {
    const was = ownCutRef.current;
    ownCutRef.current = { cut: cutOwns, key: ownKey };
    if (was.cut && !cutOwns && !listPeek && was.key === ownKey) void refreshOwnCards();
  }, [cutOwns, listPeek, ownKey, refreshOwnCards]);
  const ownFolderCard = ownScope ? ownCards?.folders.find((folder) => folder.path === filters.folder_path) : undefined;
  const ownCoverId = ownFolderCard?.rep ? ownFolderCard.cover.id : null;
  // 한 장씩 → 묶음으로 바뀌는 순간 고른 것을 비운다 — 남기면 보이지 않는 카드에 삭제·공유가 걸린다.
  //  (묶음 화면에는 격자가 없어 새로 고를 길도 없다. 창이 떠 있으면 고른 것은 창의 카드라 건드리지 않는다.)
  useLayoutEffect(() => {
    if (!cutMode || listPeekRef.current) return;
    selectedRef.current = new Set();
    setSelected(new Set());
  }, [cutMode]);
  const setCutView = useCallback((on: boolean) => {
    LS.set("cutView", on ? "1" : "0");
    setCutViewState(on);
  }, [setCutViewState]);
  // ── 컷 카드 고르기 · 컷 정보(휠 클릭) · 모아보기(Jay 2026-10-08) ──
  //  고른 것은 폴더 경로의 집합. 그릴 때 지금 카드로 걸러(없어진 폴더는 저절로 빠진다) 격자 순서의 목록을 만든다. 묶음의 범위
  //  (프로젝트·부모·공간)가 바뀌면 비운다. 두 창(컷 정보·모아보기)은 폴더 창처럼 연 시점의 문맥(listPeekCtx)을 들고 있어
  //  문맥이 바뀌면 그 렌더부터 닫힌 것으로 본다 — 다른 프로젝트의 같은 이름 폴더에 잘못 붙지 않게(Codex 설계 검토).
  //  창이 보여 주는 카드는 늘 지금 받아 둔 카드다(대표를 바꾸면 카드가 새로 와서 창도 새 값).
  const [cutSel, setCutSel] = useState<Set<string>>(() => new Set());
  const [cutInfo, setCutInfo] = useState<{ projectId: string; folder: FolderCard; x: number; y: number; ctx: string } | null>(null);
  const [cutReel, setCutReel] = useState<{ paths: string[]; ctx: string; mode?: ReelMode } | null>(null); // mode = 이번만의 보기(묶음의 알약 = 연결)
  const [reelMode, setReelModeState] = useState<ReelMode>(() => (LS.get("cutReelMode", "grid") === "linked" ? "linked" : "grid"));
  const setReelMode = useCallback((mode: ReelMode) => {
    LS.set("cutReelMode", mode);
    setReelModeState(mode);
  }, []);
  const cutScopeKey = cutCards && cutScope ? JSON.stringify([cutScope.projectId, cutScope.parent, cutScope.workspaceId ?? null]) : null;
  // 뒤로(Backspace·브라우저 뒤로) 온 자리 — 그 자리의 묶음이 서면(응답 뒤일 수 있다) 지나온 폴더 카드를 고르고 보이게 한다. 어셋 탭과 같은 규칙(Jay 2026-10-30).
  const cutBackRef = useRef<{ key: string; path: string } | null>(null);
  const noteCutBack = (to: string | undefined) => {
    const path = passedFolder(filters.folder_path?.replace(/\\/g, "/") ?? "", to ?? "");
    cutBackRef.current = path ? { key: JSON.stringify([cutScope?.projectId, to ?? "", cutScope?.workspaceId ?? null]), path } : null;
  };
  useLayoutEffect(() => {
    const back = cutBackRef.current;
    if (!back || back.key !== cutScopeKey) {
      setCutSel(new Set());
      return;
    }
    cutBackRef.current = null;
    setCutSel(new Set([back.path]));
    [...document.querySelectorAll<HTMLElement>("main.main .cut-card[data-path]")].find((card) => card.dataset.path === back.path)?.scrollIntoView?.({ block: "nearest" });
  }, [cutScopeKey]);
  const selectedCuts = useMemo(
    () => (cutCards ? cutCards.folders.filter((folder) => cutSel.has(folder.path)) : []),
    [cutCards, cutSel],
  );
  // 걸러 본 답이 끝까지 온 순간, 화면에 없는 폴더는 고른 것에서 뺀다(검색으로 가려진 카드를 선택에서 빼는 규칙과 같게) — 안 빼면 조건을 풀 때
  //  안 보이던 선택이 되살아난다. 받는 중(앞 결과·안 거른 카드를 보이는 동안)에는 빼지 않는다.
  useEffect(() => {
    if (!cutFiltered || !local.fresh || !cutCards) return;
    setCutSel((previous) => {
      const kept = [...previous].filter((path) => cutCards.folders.some((folder) => folder.path === path));
      return kept.length === previous.size ? previous : new Set(kept);
    });
  }, [cutFiltered, local.fresh, cutCards]);
  const cutInfoFolder = cutInfo && cutInfo.ctx === listPeekCtx && cutScope?.projectId === cutInfo.projectId
    ? cutCards?.folders.find((folder) => folder.path === cutInfo.folder.path) ?? (resolveOnly ? cutInfo.folder : null)
    : null;
  // 창의 조회 조건은 연 폴더(경로)와 지금 조회로만 — 카드가 다시 와서 folder 객체가 바뀌어도 조건은 같다(같으면 창이 다시 받지 않는다).
  const cutInfoQuery = useMemo(
    () => (cutInfo ? folderPeekQuery(genQuery, { projectId: cutInfo.projectId, path: cutInfo.folder.path }) : null),
    [cutInfo, genQuery],
  );
  const cutReelFolders = useMemo(
    () => (cutReel && cutReel.ctx === listPeekCtx && cutCards ? cutCards.folders.filter((folder) => cutReel.paths.includes(folder.path)) : []),
    [cutReel, listPeekCtx, cutCards],
  );
  const cutReelOpen = cutReelFolders.length > 0;
  // 문맥이 바뀌어 무효가 된 창은 상태도 치운다(폴더 창과 같다).
  useEffect(() => {
    if (cutInfo && !cutInfoFolder) setCutInfo(null);
  }, [cutInfo, cutInfoFolder]);
  useEffect(() => {
    if (cutReel && !cutReelOpen) setCutReel(null);
  }, [cutReel, cutReelOpen]);
  // 캔버스(compose 탭)에서 태그하면 scheduleTagReload 가 compose·light 라 facets 를 안 불러와
  // '등록된 태그' 패널이 탭을 나갔다 와야 갱신되던 문제 → 새 태그 이름을 facets.tags 에 낙관적 병합해 즉시 반영.
  const mergeFacetTags = useCallback(
    (names: string[]) =>
      setFacets((f) => {
        const tags = uniqueTagNames([...f.tags, ...names]);
        return tags.length === f.tags.length && tags.every((tag, index) => tag === f.tags[index])
          ? f
          : { ...f, tags };
      }),
    [setFacets],
  );
  const { prepareCanvasGenerationBatch, prepareCanvasGeneration, confirmCanvasGeneration, refreshCanvasGeneration,
    isCanvasGenerationRemoved, settleCanvasGeneration, discardCanvasGeneration } =
    useCanvasGenerationLinks({ authReady, scenes: allScenes, canvasDocument, filtersRef, setGens });
  useCanvasComfyRuns({ authReady, authKey: libraryAuthKey, canvasDocument });
  const selectedGenerations = useMemo(() => generationsByIds(gens, selected), [gens, selected]);
  // MV Agent 계획 카드의 썸네일·상태 — 앱이 이미 읽은 카드에서 찾는다(새 조회 없음, 진행 소켓이 갱신)
  const genById = useMemo(() => new Map(gens.map((g) => [g.id, g])), [gens]);
  const findGeneration = useCallback((id: string) => genById.get(id), [genById]);
  // 목록에서 사라진 카드는 선택에서도 뺀다(조작 규칙 42). 선택은 id 집합이라, 다른 폴더로 담거나 다른 창에서 지우거나 자동 새로고침으로
  //  목록에서 빠진 카드가 그대로 남았다 — 남은 카드를 더 골라 지우면 보이지 않는 그 카드까지 지워졌다(삭제·복원·담기·색·d 는 선택 id 를
  //  그대로 쓴다). 숨김 필터로 가린 카드(Ctrl+A 가 고른 것)는 목록에 있으므로 남는다. 그리기 전에 맞춘다 — 낡은 선택으로 조작이 나갈 틈이 없게.
  useLayoutEffect(() => {
    // 다빈치에서 뺀 카드는 목록을 다시 받기 전에 먼저 사라진다 — 선택도 그때 함께 뺀다
    const kept = resolveOnly && !resolveCanvasOnly
      ? selectedGenerations.filter(g => matchesReviewFilter(g, "resolve", resolveKeys)) : selectedGenerations;
    if (kept.length === selected.size) return;
    setSelected(new Set(kept.map((generation) => generation.id)));
  }, [selectedGenerations, selected, setSelected, resolveOnly, resolveCanvasOnly, resolveKeys]);

  const {
    assignSelectedToProject,
    boardAssign,
    dropOnFolder,
    dropUnassign,
  } = useGenerationProjectActions({
    bumpBoard,
    filtersRef,
    flash,
    reload,
    selectedRef,
  });

  // 모든 필터(project_id·컬러·태그·타입 포함)가 서버 쿼리에 들어가므로, 무엇이 바뀌든
  // 첫 페이지부터 다시 받는다(무한 스크롤 누적 초기화). 서버가 거르니 누락 없이 정확.
  const serverFilterKey = useMemo(() => generationQueryKey(listGenQuery), [listGenQuery]);
  // 필터 변경 또는 인증 준비(로그인 완료/차단 off) 시 데이터 로드. 한 effect 로 합쳐 마운트 시
  // 중복 reload(예전엔 이 effect + 별도 authReady effect 가 둘 다 발화 → 2회) 제거. reload 내부가
  // authReadyRef 로 게이트하므로 authReady 가 false 면 no-op, true 로 바뀌면 여기서 다시 발화해 로드.
  // filters.tab 도 의존성에 포함 — compose 는 서버 쿼리상 'my' 로 합쳐져 serverFilterKey 가 같으므로,
  // 이게 없으면 compose→내작업 전환 때 즉시 reload 가 안 돌고 3초 폴링이 뒤늦게 채운다(전환 딜레이 원인).
  const reloadedWorkspaceScopeRef = useRef(projectWorkspaceId);
  useEffect(() => {
    const projectScopeChanged = reloadedWorkspaceScopeRef.current !== projectWorkspaceId;
    reloadedWorkspaceScopeRef.current = projectWorkspaceId;
    // 공간/필터를 한 번에 반영한다. my/compose의 목록 조건이 같아도 프로젝트는 다시 받는다.
    //  자료 주인이 바뀌어도(cutOwns) 새 주인의 진입이다 — 낱장으로 넘어가면 본 목록이 그 조회의 첫 쪽을 받고, 컷 화면이 되면 걸러진 목록에 합류한다.
    if (projectScopeChanged) void reload(true);
    else void reloadIfStale();
  }, [serverFilterKey, filters.tab, authReady, libraryAuthKey, reloadIfStale, reload,
    projectWorkspaceId, workspaceScopeKey, workspaceQueryReady, cutOwns]);

  // 프로젝트 미배정 = 검수 역할 개념이 없음 → 본인 것이면 최종 가능(백엔드 require_edit 와 일치).
  const canFinalize = (g: Generation) => canFinalizeGeneration(g, finalizeProjects);

  // 등급 S 다중선택 — 카드 S(단일/더블)를 선택 전체에 한 칸씩 적용(공유/최종). 인앱 확인 모달.
  const grade = useGradeStep({
    canFinalize,
    reload: async () => {
      await reload();
    },
    flash,
  });
  const onBulkGradeStep = (mode: GradeMode) => grade.requestGradeStep(selectedGenerations, mode);


  // WebSocket 진행률: 상태 전이 메시지를 받으면 해당 카드만 갱신하고, 놓친 전이는 reload 로 따라잡는다.
  const teamReady = useGenerationProgress({
    enabled: !!hubAccount,
    connectionKey: libraryAuthKey,
    teamTab: filters.tab === "team",
    badgePoll: true,
    gens,
    scopeKey: JSON.stringify([libraryAuthKey, authReady && workspaceQueryReady, workspaceScopeKey]),
    setGens,
    reload,
    bumpBoard,
    setSyncTick,
    historyBoardVisible: filters.tab === "compose" && !activeScene,
    commentsVisible: commentGenId !== null,
    colorLedger, // 완료 뒤 상세 조회의 응답도 색 장부를 탄다 — 출발 뒤에 칠한 색을 덮지 않게(규칙 6)
    cutOwned: readCutOwned, // 걸러 보는 컷 화면이 주인이면 완료 통지는 그쪽을 다시 받게 한다(목록 setter 로는 그 화면에 닿지 않는다)
  });

  // 진행중 잡·팀 탭 폴링 + 탭 재포커스 새로고침.
  // 새 첫 쪽을 기다리는 동안(폴더 창을 닫은 직후 staleList · 바뀐 조회의 첫 쪽 — 목록 훅의 autoRefreshPaused)에는 자동 조회를 쉰다
  //  — 끼어들면 받던 첫 쪽을 버리고 같은 목록을 한 번 더 받는다.
  //  걸러 보는 컷 화면이 주인이면 활성 잡은 그쪽이 쥔 행 전체로 보고(뒤 목록은 앞 조건의 것이다), 쉬지 않는다 — 그쪽의 확인은 받는 중이면 합류해
  //  받던 응답을 버리지 않는다. 숨은 본 목록의 사본·대기로 컷 화면의 갱신이 멈추지 않게(Codex FE-01).
  const teamChangePending = useGenerationAutoRefresh({
    generations: cutOwns ? local.gens ?? NO_GENERATIONS : gens, tab: filters.tab, reload: autoReload,
    paused: !cutOwns && autoRefreshPaused, teamReady, loadError: visibleLoadError,
    scopeKey: JSON.stringify([libraryAuthKey, workspaceScopeKey]),
  });
  useEffect(() => {
    const owner = readOwner();
    // 공유 변경 통보로 예약된 목록은 출발할 때 같은 사용 기록을 기다린다.
    if (!resolveOnly || resolveCanvasOnly || !owner || teamChangePending?.current()) return;
    const sent = owner.kind === "cut" ? localUsage() : currentListUsage();
    const side = owner.kind === "list" && owner.request ? localUsage() : undefined;
    if ((sent && !sameResolveUsage(sent, resolveKeys)) || (side && !sameResolveUsage(side, resolveKeys))) {
      void reload(true, true, "invalidate");
    }
  }, [resolveKeys, resolveOnly, resolveCanvasOnly, currentListUsage, localUsage, readOwner, reload, teamChangePending]);

  // 코멘트 배지 실시간 갱신: 공유 카드의 미확인 여부만 가볍게 주기 조회해 제자리 갱신.
  // 새 미확인이 잡히면 syncTick 을 올려 열린 코멘트 패널도 즉시 새로고침.
  // ★격자가 실제로 떠 있을 때만 돈다 — 캔버스는 '폴더 보기' 를 열었을 때만 같은 격자를 쓴다.
  //  탭으로 판단하면 그 폴더 보기가 빠진다(2026-09-12).
  useCommentBadgePoll({
    generations: gens,
    setGens,
    gridVisible: filters.tab !== "compose" || folderPeek,
    openCommentGenId: commentGenId,
    teamReady,
    scopeKey: JSON.stringify([libraryAuthKey, authReady && workspaceQueryReady, workspaceScopeKey]),
    captureCoverage: authConfig?.auth_enabled ? captureBadgeCoverage : undefined,
    onRefreshPanel: () => setSyncTick(t => t + 1),
    onRefreshStats: refreshCommentStats,
  });

  const promptInactiveRef = useRef(false);
  promptInactiveRef.current = editOpen || atCanvasList;
  const {
    composerExpanded,
    promptVisible,
    setPromptVisible,
    toggleComposerExpanded,
  } = usePromptDock(LS, promptInactiveRef);
  usePageSelectAllGuard(); // 입력칸 밖의 Ctrl+A 가 화면 글자를 긁지 않게(lib/keyGate)

  const {
    onBulkAddAutoTags,
    onBulkAddTags,
    onBulkRemoveAutoTags,
    onBulkRemoveTags,
    onSetAutoTags,
    onSetTags,
  } = useGenerationTagActions({
    flash,
    gensRef,
    onTagNamesAdded: mergeFacetTags,
    reload,
    selectedRef,
    setGens,
  });
  const { onWorkspaceCommand } = useGenerationWorkspaceActions({
    activeWorkspaceIds: genQuery.workspace_ids,
    activeWorkspaceScope: genQuery.workspace_scope,
    flash,
    gensRef,
    reload,
    selectedRef,
    setGens,
    setSelected,
    teamTab: filters.tab === "team",
  });
  // 캔버스(구성탭) 태그 편집기의 #+/#- — 캔버스 선택과 라이브러리 선택은 다른 세계라
  // 선택 ref 는 늘 비어 있다: 캔버스 노드는 '그 카드 단건', '생성 결과' 창은 고른 대상을 직접 넘긴다(4번째 인자).
  // 캔버스 카드는 전부 로컬 카드라 teamTab 아님.
  const canvasWsSelectionRef = useRef<Set<string>>(new Set());
  const { onWorkspaceCommand: onCanvasWorkspaceCommand } = useGenerationWorkspaceActions({
    activeWorkspaceIds: filters.workspace_ids,
    flash,
    gensRef,
    reload,
    selectedRef: canvasWsSelectionRef,
    setGens,
    setSelected,
    teamTab: false,
  });
  useGenerationKeyboardActions({
    clearSelect,
    filtersRef,
    flash,
    gensRef,
    // "panel" = 다른 탭의 목록도 다음에 갈 때 다시 받게 — 칠한 탭을 떠난 뒤 저장이 실패하면 그 탭에 저장되지 않은 색이 남았다
    reload: (silent, light) => autoReload(silent, light, "check", "panel"),
    selectedRef,
    setGens,
    composeGridActiveRef: folderPeekOpenRef, // 캔버스 '폴더 보기' 창이 떠 있으면 compose 에서도 r/g/b/d
    inactiveRef: libraryKeysOffRef,
    colorLedger,
  });
  // 열고 닫을 때 목록을 먼저 비운다 — 조회가 끝날 때까지 본 목록 카드가 창에(닫을 때는 창의 카드가 뒤 목록 자리에) 비치지
  //  않게. 선택도 비운다: 창의 목록과 본 목록은 다른 카드라, 남기면 보이지 않는 카드에 일괄 작업이 걸린다.
  //  닫은 직후의 빈 화면은 '본 목록 첫 쪽 사본'으로 메운다(Jay 2026-10-07): 열 때 본 목록 조회의 키로 담고, 닫을 때 같은 키면
  //  먼저 그린다(목록 훅의 beginComposeList). 본 목록 조회의 키 = 창 조건이 섞이기 전의 genQuery — 창에서 툴바 필터를 바꾸면
  //  키가 달라져 사본을 쓰지 않는다.
  const backQueryKeyRef = useRef("");
  const backQueryKey = generationQueryKey(genQuery);
  backQueryKeyRef.current = backQueryKey;
  // 창을 닫은 뒤 초점을 본 목록 격자로 돌려줄 뜻(닫는 순간의 문맥 = listPeekCtx, "*" = 컷 카드로 폴더에 들어간 뒤 — 어느 문맥이든). null = 돌려주지 않는다.
  const refocusGridRef = useRef<string | null>(null);
  // 창을 닫으면 누른 카드를 열기 전과 같은 높이에 다시 놓는다(Jay 2026-12-22) — 본 목록 격자가 새로 떠 맨 위에서 시작한다.
  //  rowTop = 그 카드의 줄이 격자 위 끝에서 떨어진 거리(px). 화면에 없는 카드(크게 보기에서 연 창)면 없다 — 보이게만 내려간다.
  //  other = 열 때 남아 있던 다른 이동 요청(다빈치 따라가기·키 이동)의 열쇠 — 돌아온 뒤 그 옛 요청이 다시 끌고 가지 않게. 새 요청은 이긴다.
  //  done = 돌아온 뒤 사용자가 손댔다 — 격자가 다시 떠도 또 끌고 가지 않는다.
  //  key = 열 때의 목록 조회 — 창 안에서 필터를 바꿨으면 다른 목록이라 돌아갈 자리가 없다.
  type PeekPlace = { generationId: string; rowTop?: number; other: string; key: string };
  const peekPlaceRef = useRef<PeekPlace | null>(null);
  const otherScrollKeyRef = useRef("");
  const [peekReturn, setPeekReturn] = useState<(PeekPlace & { ctx: string; done?: boolean }) | null>(null);
  const endPeekReturn = useCallback(() => setPeekReturn((prev) => (prev && !prev.done ? { ...prev, done: true } : prev)), []);
  const openFolderPath = useCallback((folder: {
    projectId: string | null; path: string; projectName: string; genId: string | null;
  }) => {
    if (filtersRef.current.tab === "compose" || !folder.path) return;
    const grid = document.querySelector<HTMLElement>("main.main .gen-grid");
    let row = [...grid?.querySelectorAll<HTMLElement>(".gen-cell") ?? []].find((cell) => cell.dataset.id === folder.genId) ?? null;
    while (row && row.parentElement?.parentElement !== grid) row = row.parentElement; // 격자 > 가상 목록 > 줄
    peekPlaceRef.current = folder.genId ? {
      generationId: folder.genId, other: otherScrollKeyRef.current, key: backQueryKeyRef.current,
      rowTop: grid && row ? row.getBoundingClientRect().top - grid.getBoundingClientRect().top : undefined,
    } : null;
    setPeekReturn(null);
    beginComposeList({ keep: backQueryKeyRef.current });
    setSelected(new Set());
    setFolderWindow({ ...folder, ctx: listPeekCtxRef.current });
  }, [filtersRef, beginComposeList, setSelected]);
  // 편집 탭의 컷 더블클릭 — 같은 창을 그 컷 폴더로 연다(위 teamPeek). 한 핸들러 안에서 같이 바꿔, 다음 렌더가 곧바로
  //  '공유 & 리뷰 · 그 폴더'의 조회가 된다(사이에 다른 조회가 끼지 않는다). 밑의 탭 목록은 숨어 있어 사본을 담지 않는다.
  const openEditFolderWindow = useCallback((target: EditCutFolder) => {
    if (!editOpenRef.current || listPeekRef.current) return;
    beginComposeList();
    setSelected(new Set());
    setTeamPeek(true);
    setEditMarks(target.marks);
    setFolderWindow({
      projectId: target.projectId, path: target.path, projectName: target.projectName, genId: target.focusId ?? "",
      ctx: editPeekCtxRef.current, edit: true,
    });
  }, [beginComposeList, setSelected]);
  const openFolderWindow = useCallback((g: Generation) => {
    if (!g.folder_path) return;
    openFolderPath({ projectId: g.project_id, path: g.folder_path, projectName: g.project_name ?? "", genId: g.id });
  }, [openFolderPath]);
  // 캔버스 카드 우클릭(폴더 이름표가 붙은 카드, Jay 2026-10-15) → 그 폴더의 캔버스 '폴더 보기' 창. 사이드바 폴더 누름(onArmFolder)의 ②③만 —
  //  보는 자리만 옮기고(restoreLocation, adopt 없음) 다음 생성 위치·분홍 무장은 그대로다(라이브러리의 우클릭 폴더 창처럼). patch 는 생성 위치까지 옮긴다.
  const openCanvasFolder = useCallback((g: Generation) => {
    if (!g.project_id || !g.folder_path) return;
    restoreLocation({ project_id: g.project_id, folder_path: g.folder_path });
    setFolderPeek(true);
    sceneActionRef.current?.closeVariants(); // 두 창을 겹쳐 두지 않는다(사이드바와 같이)
  }, [restoreLocation, sceneActionRef]);
  // 컷 카드 우클릭·컷 정보 창의 [폴더 열기] → 그 폴더의 창. 누른 생성물 카드가 없으니 '방금 누른 카드'·이동 없이 맨 위부터 연다.
  //  (2026-10-13 낮 — 아침엔 두 번 클릭이 들어가기였고 창은 없었다. 그 전엔 컷 두 번 클릭이 이 창이었다.)
  // 에피소드 카드(하위 폴더 있음) 두 번 클릭 → 그 폴더로 들어간다 = 사이드바에서 그 폴더를 누른 것과 같다(생성 위치도 그 폴더, Jay 2026-10-09).
  //  컷(잎) 카드의 두 번 클릭은 모아보기(FolderCardGrid 가 가른다) — 컷에 들어가는 길은 사이드바다.
  const enterFolderCard = useCallback((folder: FolderCard) => {
    const projectId = folder.cover.project_id;
    if (!projectId) return;
    pushLocationRef.current = true; // 명시적 이동 — 브라우저 기록을 한 칸 쌓는다(뒤로 가기가 이 목록으로 돌아온다, 2026-10-13 ②)
    // 컷 카드 격자가 사라지니 초점을 새 목록의 격자로 돌려준다("*" = 어느 문맥이든 — 들어간 뒤의 문맥은 아직 모른다. 실측: 전엔 body 로 떨어졌다)
    refocusGridRef.current = "*";
    setArmedFolder({ projectId, path: folder.path });
    patch({ project_id: projectId, folder_path: folder.path });
  }, [setArmedFolder, patch]);
  const openFolderCard = useCallback((folder: FolderCard) => {
    if (folder.subfolders) {
      enterFolderCard(folder);
      return;
    }
    openFolderPath({
      projectId: folder.cover.project_id, path: folder.path, projectName: folder.cover.project_name ?? "", genId: null,
    });
  }, [enterFolderCard, openFolderPath]);
  // 들어가기 직전의 누름(두 번 클릭의 둘째·[열기]) — 들어간 뒤의 묶음(위 cardsScope 와 같은 자리)을 미리 묻는다(Jay 10-16 2A — 에피소드로
  //  들어갈 때 빈 칸). 들어간 훅의 첫 조회가 이 요청을 이어받는다. 묶음 보기가 아니거나 옛 서버면 묻지 않는다.
  const prefetchFolderCard = useCallback((folder: FolderCard) => {
    const projectId = folder.cover.project_id;
    if (!projectId || !cutView || folderCardsUnsupported) return;
    const workspaceId = singleTeamWorkspace(genQuery);
    prefetchFolderCards(libraryAuthKey, { projectId, parent: folder.path, ...(workspaceId ? { workspaceId } : {}) });
  }, [cutView, folderCardsUnsupported, genQuery, libraryAuthKey]);
  // 폴더 창의 [대표] — 그 폴더의 대표를 정한다. 누르자마자 먼저 그리지 않는다: 저장하는 동안 단추를 잠그고, 끝나면(성공·실패
  //  모두) 서버 값을 다시 읽은 뒤에 푼다 — 먼저 그리면 저장 전에 출발한 조회가 늦게 와서 방금 고른 대표를 지운다(Codex 설계 검토).
  //  다시 읽기는 '지금' 문맥의 것을 부른다: 저장 중에 창을 닫으면 닫기 전의 것은 옛 폴더를 받아 뒤 묶음의 카드를 밀어낸다.
  const [savingRep, setSavingRep] = useState(false);
  const savingRepRef = useRef(false);
  //  다시 읽기는 묶음(cardsScope)과 들어간 폴더의 부모(ownScope) 둘 다 — 어느 쪽이 그 폴더를 보여 주든 새 대표가 보이게.
  const reloadFolderCardsRef = useRef(async () => {});
  reloadFolderCardsRef.current = async () => { await Promise.all([reloadFolderCards(), reloadOwnCards()]); };
  //  컷 정보 창의 ★ 도 같은 저장 — 그쪽은 어느 폴더인지(where)를 같이 준다(폴더 창이 떠 있지 않다).
  //  돌려주는 값 = 저장했나(거른 누름은 undefined) — 컷 정보 창은 실패하면 자기 목록을 다시 받는다(50회차: 남이 옮긴 것이 남아 같은 404 를 되풀이했다).
  const pickFolderCover = useCallback(async (g: Generation, where?: { projectId: string | null; path: string }): Promise<boolean | undefined> => {
    const peek = listPeekRef.current;
    const target = where ?? (peek ? { projectId: peek.projectId, path: peek.path } : null);
    if (!target?.projectId || savingRepRef.current) return undefined;
    savingRepRef.current = true;
    setSavingRep(true);
    try {
      await api.setFolderCover(target.projectId, target.path, g.id);
      return true;
    } catch (error) {
      flash(`${t("썸네일을 정하지 못했습니다")} — ${error instanceof Error ? error.message : String(error)}`);
      return false;
    } finally {
      await reloadFolderCardsRef.current();
      savingRepRef.current = false;
      setSavingRep(false);
    }
  }, [flash, t]);
  // 카드 위의 대표 표시/지정 — 폴더 창(peek)과 들어간 폴더(own)가 같은 모양을 쓴다. 캔버스 '생성 결과' 창과 같은 자리·같은 모양이다.
  const coverHeader = (coverId: string | null, pick: (g: Generation) => void) => (g: Generation) =>
    g.id === coverId ? (
      <span className="scene-varpop-cur">{t("썸네일")}</span>
    ) : g.assets?.[0] && !g.deleted ? (
      <button
        type="button"
        className="scene-varpop-rep"
        disabled={savingRep}
        title={t("이 결과를 이 폴더의 썸네일로 지정 (팀이 같이 봅니다)")}
        // preventDefault = 단추가 초점을 가져가 격자가 움직이는 것을 막는다. mousedown 에서 바로 정한다(생성 결과 창과 같다).
        //  왼쪽 단추만 — 우클릭·휠 클릭으로 팀의 대표가 바뀌면 안 된다(Codex 코드 리뷰).
        onMouseDown={(e) => {
          e.preventDefault();
          if (e.button === 0) pick(g);
        }}
        // Tab 으로 와서 Enter·Space 로 누른 것(키보드가 만든 click 은 detail 0) — mousedown 에만 걸면 키보드로는 못 정한다(조작 규칙 51).
        //  마우스의 click(detail 1 이상)은 위에서 이미 했다.
        onClick={(e) => {
          if (e.detail === 0) pick(g);
        }}
      >
        {t("썸네일")}
      </button>
    ) : null;
  const closeFolderWindow = useCallback(() => {
    // 한 번만 닫는다 — 같은 Esc 가 창의 키 처리와 전역 Esc 훅에 둘 다 닿을 수 있다. 두 번 비우면 방금 시작한 본 목록 조회의
    //  응답을 버려 뒤 목록이 빈 채로 남는다.
    if (!listPeekRef.current) return;
    const fromEdit = !!listPeekRef.current.edit;
    listPeekRef.current = null;
    if (fromEdit) {
      // 편집 탭이 연 창 — 밑의 탭 목록은 숨어 있다: 사본도 격자 초점도 없다. 비우고(창의 카드가 밑의 탭 캐시에 남지 않게)
      //  원래 조회로 돌아간다. 편집 탭에는 공유 목록을 다시 받으라고 알린다(창에서 공유를 풀거나 지웠을 수 있다).
      refocusGridRef.current = null;
      beginComposeList();
      setTeamPeek(false);
      setEditReloadSignal((n) => n + 1);
    } else {
      // 닫는 순간 초점이 창 안(또는 아무 데도 없음)이면, 본 목록이 조작 가능해진 뒤 격자로 돌려줄 뜻을 그 문맥과 함께 적어 둔다.
      //  초점이 창 밖 다른 곳(크게 보기·프롬프트 등)에 있으면 적지 않는다 — 남의 초점은 건드리지 않는다.
      //  창의 툴바가 연 태그 패널은 body 에 그려진다 — 그 안의 초점도 창 안의 초점이다(lib/keyGate floatHost).
      const active = document.activeElement as HTMLElement | null;
      refocusGridRef.current =
        !active || active === document.body || floatHost(active).closest(".folder-peek") ? listPeekCtxRef.current : null;
      beginComposeList({ restore: backQueryKeyRef.current });
      const place = peekPlaceRef.current;
      setPeekReturn(place?.key === backQueryKeyRef.current ? { ...place, ctx: listPeekCtxRef.current } : null);
    }
    setSelected(new Set());
    setFolderWindow(null);
  }, [beginComposeList, setSelected]);
  // 보던 자리로 돌아가는 요청은 그 화면에서만 — 문맥이 바뀌면 치운다. 옛 사본으로 먼저 맞추고, 새 목록이 적용되면(settle) 한 번 더.
  useEffect(() => {
    if (peekReturn && (peekReturn.ctx !== listPeekCtx || peekReturn.key !== backQueryKey)) setPeekReturn(null);
  }, [peekReturn, listPeekCtx, backQueryKey]);
  const peekReturnScroll = useMemo(() => (peekReturn && !peekReturn.done
    ? { generationId: peekReturn.generationId, nonce: 0, rowTop: peekReturn.rowTop, settle: staleList ? 0 : 1 }
    : null), [peekReturn, staleList]);
  // 문맥이 바뀌어 무효가 된 창은 상태도 치운다(그 렌더부터 이미 닫힌 것으로 그렸다 — 목록은 바뀐 문맥의 조회가 채운다.
  //  선택은 문맥을 바꾼 쪽이 비운다: 필터 조작은 선택 초기화 키로, 공간 전환은 위 useLayoutEffect 로).
  //  ★여기서 목록을 비우지 않는다 — 바뀐 문맥의 조회가 이미 떠났고, 비우면 그 응답까지 버려 빈 채로 남는다(Codex 설계 검토).
  //  편집 탭이 연 창이었으면 teamPeek 도 끈다(편집을 떠났거나 계정·공간이 바뀌었다). 창 없이 teamPeek 만 남는 일도 막는다.
  useEffect(() => {
    if (folderWindow && !listPeek) setFolderWindow(null);
    if (teamPeek && !(folderWindow?.edit && listPeek)) setTeamPeek(false);
  }, [folderWindow, listPeek, teamPeek]);
  // 크게 보기의 [부분 수정]으로 넘어가면 창을 닫는다 — 부분 수정의 Esc 가 뒤에 남은 창까지 닫지 않게(코덱스 코드 리뷰 10-07).
  useCustomEvent(APP_EVENTS.partialEdit, closeFolderWindow);
  useCustomEvent(APP_EVENTS.upscale, closeFolderWindow); // 업스케일 창도 같은 이유(그 창의 Esc 가 뒤 창까지 닫지 않게)

  // 정보(ⓘ) 버튼: 복수 선택 상태에서 선택된 카드의 정보를 누르면 비교창, 그 외엔 단일 정보창.
  const handleInfo = (target: InfoTarget) => {
    if (target.kind === "generation" && selected.size >= 2 && selected.has(target.gen.id)) {
      if (selectedGenerations.length >= 2) {
        setCompareGens(selectedGenerations);
        return;
      }
    }
    setInfo(target);
  };


  // stale 프로젝트 필터 자동 해제 — 보던 프로젝트가 (다른 기기/세션에서) 삭제됐는데
  // localStorage 에 id 가 남아 재방문 시 빈 화면이 되는 것 방지. 'none'(미분류)은 항상 유효.
  useEffect(() => {
    if (!projectsLoadedRef.current) return; // 첫 로드 전엔 판단 보류
    // 자동 조회 위치는 재시작 후에도 생성 목적지와 다를 수 있다. 공간 제한 목록만으로 지우지 않는다.
    //  뒤로 가기·공유 탭 기억으로 **되살린** 자리(restoredLocationRef)도 지우지 않는다 — 보관·공간 제한 목록은 삭제의 증거가 아니고, 생성 목적지와
    //  우연히 같을 수 있다(작업 공간 탭에서 골랐다가 뒤로 가 맨 위 → 공유 탭. 2026-10-13 ① Codex 3차 P2).
    if (isLocatedView || restoredLocationRef.current || filters.project_id !== generationScope.project_id) return;
    const pid = filters.project_id;
    if (pid && pid !== "none" && !projects.some((p) => p.id === pid)) {
      patch({ project_id: undefined });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projects]);

  const askTag = useScopedConfirm(libraryAuthKey, workspaceScopeKey, selectionResetKey);
  const { addAutoTag, removeAutoTag } = useGenerationAutoTagActions({
    ask: askTag,
    askPrompt,
    flash,
    reload,
    setArmedAutoTags,
    workspaceContext,
    setWorkspaceChips,
    allowWorkspaceChipRegistration: filters.tab !== "team",
  });
  // 워크스페이스 침(옵트인 필터) — 툴바 필터와 **같은 선택**을 넣고 뺀다(중복 선택).
  //  최신 state 기준으로 뒤집는다(연속 클릭이 서로를 덮지 않게).
  const toggleWorkspaceChip = (id: string) =>
    setFilters((previous) => {
      const current = previous.workspace_ids ?? [];
      const next = current.includes(id)
        ? current.filter((item) => item !== id)
        : [...current, id];
      return { ...previous, workspace_ids: next.length ? next : undefined };
    });
  // 등록 해제는 **보기 필터를 건드리지 않는다**(2026-09-14). 지금은 툴바에 해제용 칩이 늘 있어
  // 거기서 풀면 된다 — 등록을 지웠다고 보던 화면이 말없이 전체로 되돌아가면 안 된다.
  const removeWorkspaceChip = (id: string) => {
    setWorkspaceChips((prev) => prev.filter((chip) => chip.id !== id));
  };

  // 툴바 워크스페이스 필터 — 목록은 `#+` 피커·씬 메뉴와 같은 모듈 캐시를 쓴다.
  //  걸려 있을 때만 미리 받아 온다(칩에 이름을 보여줘야 하므로).
  // ★`!![]` 는 true 다 — 길이로 판단해야 안 걸렸을 때 헛 조회를 안 한다.
  const workspaceFilterOptions = useWorkspaceFilterOptions(
    (filters.workspace_ids?.length ?? 0) > 0,
  );
  const workspaceFilter = {
    value: filters.workspace_ids ?? [],
    options: workspaceFilterOptions.options,
    loading: workspaceFilterOptions.loading,
    failed: workspaceFilterOptions.failed,
    onOpen: workspaceFilterOptions.reload,
    onToggle: toggleWorkspaceChip,
    onClear: () => patch({ workspace_ids: undefined }),
    follow: workspaceFollow,
  };

  // comfy 노드 실행 중 목록(SceneBoard 통지) — '내 작업'에 임시 생성중 카드(Comfy 로고)를 프론트 전용으로 띄운다.
  const [comfyRunning, setComfyRunning] = useState<{ id: string; name: string }[]>([]);
  // 로컬 우선: 내 작업(tab=my)은 로컬 DB 를 그대로 읽으므로 로드된 페이지가 곧 화면 결과
  // (진행중·실패 placeholder 포함). 별도 머지 불필요.
  // 넓은 목록 하나 — **컷 카드를 보이는 자리**(하위 폴더가 있는 폴더)의 첫 쪽이 적용돼 있는 동안 든다. 컷(잎)에서는 바꾸지 않는다: 에피소드 →
  //  컷 → 형제 컷 동안 에피소드의 것이 남아, 형제 컷으로 옮길 때도 거기서 고른다. 문맥(계정·서버·공간·프로젝트)이 다르면 쓰지 않는다.
  //  ponytail: 하나뿐이라 새로 고친 뒤 컷에서 형제 컷으로 바로 가면 고를 것이 없다(목록 응답을 기다린다) — 에피소드를 한 번 보면 채워진다.
  const widePoolRef = useRef<{ ctx: string; folder: string; gens: Generation[] } | null>(null);
  //  찾는 조건도 문맥이다 — 조건이 켜진 채 받은 첫 쪽(걸러진 것)을 조건을 끈 뒤의 자리에 먼저 그리지 않는다(반대도). 자리(프로젝트·폴더)만 뺀 조회 전체.
  const poolCtx = cutScope
    ? JSON.stringify([libraryAuthKey, cutScope.workspaceId ?? null, cutScope.projectId, { ...genQuery, project_id: undefined, folder_path: undefined }, grayOn])
    : null;
  useEffect(() => {
    if (!cutMode || !cutScope || poolCtx === null || listPeek || listBehind || staleList || isLocatedView || loadError) return;
    widePoolRef.current = { ctx: poolCtx, folder: cutScope.parent, gens };
  }, [gens, cutMode, cutScope, poolCtx, listPeek, listBehind, staleList, isLocatedView, loadError]);
  const narrowed = useMemo(() => {
    if (!narrowing || !cutScope) return null;
    const pool = widePoolRef.current;
    if (!pool || pool.ctx !== poolCtx || !folderUnder(cutScope.parent, pool.folder)) return [];
    return pool.gens.filter((g) => !g.deleted && g.project_id === cutScope.projectId && folderUnder(g.folder_path ?? "", cutScope.parent));
  }, [narrowing, cutScope, poolCtx]);
  const visibleGens = narrowed ?? gens;
  const ktRuns = useSyncExternalStore(subscribeKtRuns, ktRunVersion);
  const ktAttemptsRevision = useSyncExternalStore(subscribeKtAttempts, ktAttemptVersion);
  const ktRunning = useMemo(() => ktPendingCards(), [ktRuns, ktAttemptsRevision, account]);
  // 닫힌 캔버스는 결과를 붙일 때의 완료 알림을 못 받는다. 여러 요청 중 하나만 끝나도 목록을 읽는다.
  const completedKt = useSyncExternalStore(subscribeKtAttempts, ktCompletedVersion);
  const previousKt = useRef(completedKt);
  useEffect(() => {
    if (previousKt.current === completedKt) return;
    previousKt.current = completedKt;
    void reload();
  }, [completedKt, reload]);
  // 내 작업에서만 서버에 없는 실행 카드를 격자 맨 앞에 붙인다.
  const pendingCards = useMemo<Generation[]>(() => {
    if (filters.tab !== "my" || (!comfyRunning.length && !ktRunning.length)) return [];
    const now = new Date();
    const created = now.toISOString().slice(0, 19).replace("T", " "); // "YYYY-MM-DD HH:MM:SS"(UTC) — 그룹핑 정합
    const running = [
      ...ktRunning.map(item => ({ id: "kt-pending:" + item.id, name: "KT", label: item.label })),
      ...comfyRunning.map(item => ({ id: "comfy-pending:" + item.id, name: item.name || "Comfy", label: undefined })),
    ];
    return running.map((c) => ({
      id: c.id,
      worker_id: "",
      worker_name: null,
      prompt: c.name,
      display_prompt: null,
      model: null,
      params: null,
      color: null,
      status: "running",
      created_at: created,
      sort_ts: Math.floor(now.getTime() / 1000),
      assets: [],
      references: [],
      tags: [],
      auto_tags: [],
      shared: false,
      parent_gen_id: null,
      is_source: false,
      source_name: null,
      comment: null,
      error: null,
      comment_count: 0,
      has_unread: false,
      local_only: true,
      creator_uid: account?.creator_uid ?? null,
      creator_name: null,
      workspace_scope: "unknown",
      workspace_id: null,
      workspace_name: null,
      is_mine: true,
      project_id: null,
      deleted: false,
      _comfyPending: !c.label,
      _ktPending: c.label,
    }));
  }, [filters.tab, comfyRunning, ktRunning, account]);
  // comfy 실행이 방금 끝났으면(1개↑→0) reload 로 저장된 결과를 당겨 placeholder→실제 카드 전환 간극을 줄인다.
  const prevComfyRunningRef = useRef(0);
  useEffect(() => {
    if (prevComfyRunningRef.current > 0 && comfyRunning.length === 0) void reload();
    prevComfyRunningRef.current = comfyRunning.length;
  }, [comfyRunning, reload]);
  // 회색 버튼 ON → 비활성(회색)으로 표시된 카드를 그리드에서 제외(숨김). 색 dot 과 반대 방향 필터.
  // (비활성은 로컬 시각 상태라 서버가 모름 → 클라이언트 측에서 거른다.)
  // id 직접 비활성(d) + 폴더 비활성을 합친 '확장 집합' — 라이브러리 회색/숨김, 썸네일그리드에 공통 사용.
  const effectiveDisabled = useMemo(
    () => expandDisabledGenerationIds(visibleGens, disabledGen, disabledFolders),
    [visibleGens, disabledGen, disabledFolders],
  );
  // 필터 창의 Hide failed(Jay 2026-10-30) — 실패·차단 카드를 격자에서만 숨긴다(지우지 않음). '실패' = 서버 정리·숫자와 같은 기준
  //  (완료·대기·진행 중이 아닌 것 — backend delete_failed_orphans). 이 브라우저에 기억한다.
  const [hideFailed, setHideFailed] = useState(() => LS.get("hideFailed", "0") === "1");
  useEffect(() => LS.set("hideFailed", hideFailed ? "1" : "0"), [hideFailed]);
  // memo — App 은 진행률·토스트 등으로 자주 리렌더되므로 매번 전량 filter 하지 않게.
  const gridGens = useMemo(() => {
    if (resolveOnly && (cutOwns || finalOnly)) return NO_GENERATIONS;
    const shown = filterDisabledGenerations(visibleGens, effectiveDisabled, grayOn);
    const combined = [...pendingCards, ...(hideFailed ? shown.filter((g) => !isFailedGeneration(g)) : shown)];
    return resolveOnly ? combined.filter(g => matchesReviewFilter(g, "resolve", resolveKeys)) : combined;
  }, [pendingCards, visibleGens, effectiveDisabled, grayOn, hideFailed, resolveOnly, resolveKeys, cutOwns, finalOnly]);
  // 격자 자리를 비우는 동안 — 묶음 답을 모르거나, 낱장이 될 자리인데 먼저 보일 것이 없다(위 '폴더를 옮기는 동안').
  const cutPending = cutLoading || (resolveOnly && cutOwns && cutFiltering) || (narrowing && !cutMode && gridGens.length === 0);
  // 회색 숨김을 켜면 가려지는 카드는 선택에서 뺀다(29회차 Jay "검색과 같게" — 보이는 것만 남긴다). 숨김은 gridGens 만 줄이고 gens 는 그대로라
  //  위 규칙 42 효과가 걷지 못한다(Codex 코드 리뷰 P2 — 전엔 숨김 전환이 선택을 통째로 비웠다). 숨긴 채 Ctrl+A 로 고른 가려진 카드는 전처럼
  //  남는다(재제안 금지 — Ctrl+A 는 숨긴 카드까지 고른다).
  const toggleGray = () => {
    const next = !grayOn;
    setGrayOn(next);
    if (next && selected.size) setSelected((prev) => withoutHidden(prev, effectiveDisabled));
  };
  // Hide failed 도 회색 숨김처럼 — 켜면 가려지는 카드는 선택에서 뺀다
  const toggleHideFailed = () => {
    const next = !hideFailed;
    setHideFailed(next);
    if (next && selected.size) setSelected((prev) => withoutHidden(prev, new Set(visibleGens.filter(isFailedGeneration).map((g) => g.id))));
  };
  // 회색/휴지통 공간 필터가 페이지를 전부 가리면(빈 그리드) ThumbnailGrid 가 센티넬을 못 그려
  // onLoadMore 가 영영 안 불린다 → 뒤 페이지의 활성 항목이 사라진 것처럼 보임. hasMore 인 한
  // 활성 항목이 나오거나 끝날 때까지 다음 페이지를 자동으로 당긴다(필터·페이지네이션 분리).
  // 단 연쇄에 상한을 둔다 — 비활성 항목이 수십 페이지 이어지는 데이터 분포에서 무한 자동
  // 순회(요청 폭주)를 막는다. 활성 항목이 한 번이라도 보이면 카운터는 리셋된다.
  const grayAutoLoadCountRef = useRef(0);
  const scopedTrash = !!filters.deleted_only && hasWorkspaceFilter(genQuery);
  useEffect(() => { grayAutoLoadCountRef.current = 0; }, [serverFilterKey, workspaceScopeKey, libraryAuthKey]);
  useEffect(() => {
    if ((!grayOn && !hideFailed && !scopedTrash) || gridGens.length > 0) {
      grayAutoLoadCountRef.current = 0;
      return;
    }
    if (canLoadMore && !loading && !loadingMore && grayAutoLoadCountRef.current < 10) {
      grayAutoLoadCountRef.current += 1;
      loadMore();
    }
  }, [grayOn, hideFailed, scopedTrash, gridGens.length, canLoadMore, loading, loadingMore, loadMore, workspaceScopeKey]);

  // 미확인 코멘트 여부·내 실패 수는 서버 stats 에서 계산한다(전량 로드 대체).
  const hasAnyUnread = stats.has_unread;
  const failedCount = stats.failed_count;
  const {
    clearTagFilter,
    deleteTagEverywhere,
    selectTagFilter,
    toggleColorFilter,
    toggleTagPanel,
  } = useGenerationFilterActions({
    ask: askTag,
    flash,
    gensRef,
    reload,
    setColorFilter,
    setTagFilter,
    setTagPanelOpen,
  });

  const { boardShare, onPublish, folderShare } = useGenerationShareActions({
    bumpBoard,
    flash,
    reload,
  });
  // 폴더 우클릭 메뉴 — 팀 공유 / 공유 저장 · 최종 저장 / 원본 위치 열기.
  //  저장 단추는 메뉴가 서버에 물어 할 수 있는 것만 보인다 — 그사이 권한이 바뀌었으면 서버의 403 사유를 그대로 보여준다.
  const onFolderAction = async (kind: FolderMenuKind, projectId: string, path: string, name: string) => {
    if (kind === "share") {
      await folderShare(projectId, path, name);
      return;
    }
    if (kind === "open-folder") {
      try {
        await api.openProjectFolder(projectId, path);
      } catch (e) {
        flash("원본 위치 열기 실패: " + String(e).replace(/^Error:\s*\d+:\s*/, ""));
      }
      return;
    }
    const label = folderMenuLabel(kind); // 공유 저장 / 최종 저장 — 완료 탭의 두 단추와 같은 저장을 이 폴더로만 좁힌다
    try {
      const r = await manageApi.saveFinals(projectId, path, kind === "save-shared" ? "shared" : undefined);
      const failed = r.errors.length ? ` · 실패 ${r.errors.length}(${r.errors[0].reason})` : "";
      flash(`'${name}' ${label} — 저장 ${r.saved} · 건너뜀 ${r.skipped}${failed}`);
    } catch (e) {
      flash(`${label} 실패: ` + String(e).replace(/^Error:\s*\d+:\s*/, ""));
    }
  };
  const {
    boardDelete,
    bulkDelete,
    bulkPurge,
    bulkRestore,
    clearFailed,
    deleteReturningIds,
    onRestore,
  } = useGenerationTrashActions({
      scopeKey: JSON.stringify([libraryAuthKey, workspaceScopeKey, selectionResetKey, activeSceneId, filters.tab, filters.project_id, filters.folder_path, filters.deleted_only]),
      boardSelected,
      bumpBoard,
      clearSelect,
      flash,
      reload,
      selected,
      setBoardSelected,
    });

  const {
    closeOverlay,
    navTab,
    enterBoard,
    openEdit,
    openPreview,
    openComment,
    openAdmin,
    syncLocation,
    syncCanvas,
  } = useAppNavigation({
    currentTab: storedTab, // 저장된 탭 — 편집 탭이 연 폴더 창의 임시 '공유 & 리뷰'가 뒤로가기 기록에 남지 않게
    previewScopeKey: JSON.stringify([workspaceContext.scope, workspaceContext.id, workspaceFollow?.mode ?? "auto", libraryAuthKey]),
    lastBoardFocusRef,
    setPreview,
    setCommentGenId,
    setAdminOpen,
    setInfo,
    setBoardFocusId,
    setBoardArrange,
    setFilters,
    currentLocation,
    restoreLocation: (location, adopt) => {
      if (adopt) noteCutBack(location.folder_path);
      restoreLocation(location, adopt);
    },
    locationCtxFor,
    setEditOpen,
    restoreCanvas: (canvas) => restoreCanvasView(canvas), // 아래(changeCanvasView 옆)에 둔다 — 뒤로·앞으로 가기 때만 불린다
  });
  useOpenGeneration(openComment);
  const libraryTabs = useLibraryFolderTabs({
    library: libraryFilters, authKey: libraryAuthKey,
    enabled: authReady && !editOpen && !listPeek,
    canLeave: () => !editOpen && !listPeek && !listLocked,
    onNavigate: () => {
      clearSelect();
      setCutSel(new Set());
      setTagPanelOpen(false);
      refocusGridRef.current = null;
    },
  });
  const selectLibraryTab = (id: number) => {
    const changed = id !== libraryTabs.active;
    const selected = libraryTabs.select(id);
    if (selected && changed) pushLocationRef.current = true;
    return selected;
  };
  const openLibraryFolderTab = (projectId: string, path: string, name?: string) => {
    return libraryTabs.openFolder(projectId, path, name);
  };
  const closeLibraryTab = (id: number) => {
    if (id === libraryTabs.active && libraryTabs.tabs.length > 1 && !listLocked) pushLocationRef.current = true;
    libraryTabs.close(id);
  };
  // 목록이 자리 옮기는 키(Backspace·I·U)를 받는가 — 편집 탭·창·잠금·휴지통이면 쉰다
  const libraryKeysOn = storedTab !== "compose" && !editOpen && !listPeek && !listLocked && authReady && !filters.deleted_only;
  // 위 폴더로(Backspace·U 같은 길) — 기록을 한 칸 쌓고 지나온 카드를 고른다
  const goUpFolder = () => {
    const path = filters.folder_path ? parentFolder(filters.folder_path.replace(/\\/g, "/")) : "";
    pushLocationRef.current = true;
    noteCutBack(path);
    patch({ project_id: filters.folder_path ? filters.project_id : undefined, folder_path: path || undefined });
    adoptShownLocation();
    clearSelect();
    setCutSel(new Set());
    setTagPanelOpen(false);
  };
  useEffect(() => {
    const onBackspace = (event: KeyboardEvent) => {
      if (!libraryKeysOn
        || event.key !== "Backspace" || event.defaultPrevented || isKeyHandled(event)
        || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || event.repeat || event.isComposing
        || isTypingTarget(event.target) || backgroundKeysBlocked()
        || (!filters.folder_path && !filters.project_id)) return;
      event.preventDefault();
      markKeyHandled(event);
      goUpFolder();
    };
    window.addEventListener("keydown", onBackspace, true);
    return () => window.removeEventListener("keydown", onBackspace, true);
  });
  // I(안으로)·U(밖으로)(Jay 12-04 시안 ⑱) — I 는 두 번 클릭(enterFolderCard)·사이드바와 같은 길로 들어가 기록을 한 칸 쌓는다. U 는 그 기록으로 뒤로.
  const libraryInOut = useLibraryInOut({
    enabled: libraryKeysOn, tab: filters.tab, place: { projectId: filters.project_id, folder: filters.folder_path },
    cutFolders: cutCards?.folders ?? null, cutSel, gens: gridGens, selected, listReady: !listBehind && !staleList,
    enterFolder: enterFolderCard,
    enterPlace: (projectId, path) => {
      pushLocationRef.current = true;
      refocusGridRef.current = "*"; // 격자가 새 목록으로 바뀐다 — 초점을 새 격자로
      patch({ project_id: projectId, folder_path: path || undefined });
      adoptShownLocation();
    },
    goUp: goUpFolder,
    select: (id) => {
      selectedRef.current = new Set([id]);
      setSelected(new Set([id]));
    },
  });
  // 편집 탭에 들어오는 모든 길(단추·뒤로/앞으로)에서 밑의 목록 선택을 비운다 — 안 보이는 카드에 단축키·일괄 작업이 걸리지 않게.
  useEffect(() => {
    if (editOpen) setSelected((prev) => (prev.size ? new Set() : prev));
  }, [editOpen, setSelected]);
  // 보는 자리를 브라우저 기록에 맞춘다(렌더마다 — 같은 자리면 아무 일도 없다): 명시적 이동이면 한 칸 쌓고, 그 밖은 지금 기록을 고쳐 적는다.
  //  표식은 렌더마다 내린다 — 같은 폴더를 다시 눌러 자리가 안 바뀌어도 다음 자동 변경(따라가기)이 '명시적'으로 쌓이지 않게.
  //  편집 탭이 떠 있는 동안은 쉰다 — 그 안의 '폴더 보기' 창은 filters 를 임시로 공유 탭으로 보인다(useLibraryFilters 의 shown) — 그 임시 자리를
  //  기록에 적지 않는다(편집 탭 병합 10-13).
  useEffect(() => {
    const push = pushLocationRef.current;
    pushLocationRef.current = false;
    if (editOpen) return;
    syncLocation(currentLocation, push);
  });
  // 공유 탭의 마지막 자리 기억(2026-10-13 ①) — 확정된 자동 공간에서 **일반 목록**을 보는 동안 자리마다 적는다(휴지통 보기는 자리가 아니다 — 휴지통에
  //  들어가면 프로젝트가 지워져 마지막 일반 자리를 '맨 위'로 덮었다, Codex 코드 리뷰). 되살리는 곳은 상단바의 탭 누름(onTab). 편집 탭 동안은 같은 이유로 쉰다.
  useEffect(() => {
    if (editOpen || filters.tab !== "team" || !teamMemoryCtx || filters.deleted_only) return;
    LS.setJSON(TEAM_LOCATION_KEY, { ctx: teamMemoryCtx, project_id: filters.project_id, folder_path: filters.folder_path } satisfies TeamLocationMemory);
  }, [editOpen, filters.tab, filters.project_id, filters.folder_path, filters.deleted_only, teamMemoryCtx]);
  const canFollowResolve = useCallback(() => {
    if (document.visibilityState !== "visible") return false;
    try {
      return localStorage.getItem("ch.resolve-follower-tab") === resolveFollowerTabIdRef.current;
    } catch { return true; }
  }, []);
  // 폴더 창이 떠 있는 동안은 따라가지 않는다(체크를 끈 것과 같이 창에 보이는 카드만 강조) — 따라가기는 본 목록의 위치를 옮기고
  //  목록을 그 위치의 카드로 갈아 끼우는데, 위치가 안 바뀌는 경우(보던 폴더 안의 복수 선택)엔 창이 닫히지 않아 제목과 다른 카드가
  //  창에 남는다(코덱스 코드 리뷰 10-07). enabled 가 바뀌면 진행 중이던 조회 응답도 버려진다(훅의 context).
  //  창을 닫은 직후 옛 사본을 보이는 동안(staleList)에도 같다 — 따라가기가 사본 위에 목록을 갈아 끼우면 새 첫 쪽과 섞인다.
  //  컷 정보·모아보기 창이 떠 있는 동안도 같다 — 따라가기가 위치를 옮기면 창의 문맥이 깨져 닫힌다.
  const resolveLibrary = useResolveLibraryFollow({
    filters, enabled: resolveSelectionFollow && !listPeek && !staleList && !editOpen && !cutInfoFolder && !cutReelOpen,
    authReady: authReady && workspaceQueryReady,
    authKey: libraryAuthKey,
    workspaceFilter: filters.tab === "team" ? genQuery : undefined,
    workspaceScopeKey,
    onWorkspaceFilterUnsupported: () => flash(t("워크스페이스별 다빈치 확인에는 공유 서버 업데이트가 필요합니다. 임시로 전체 보기를 사용할 수 있습니다.")),
    manualRevision, gens: gridGens, locatedVisibleIds, locatedSettle, followLocation, revealLocated, colorLedger, canFollow: canFollowResolve,
  });
  const otherScroll = resolveLibrary.scrollRequest ?? libraryInOut.scroll;
  const otherScrollKey = otherScroll ? `${otherScroll.generationId} ${otherScroll.nonce}` : "";
  otherScrollKeyRef.current = otherScrollKey;
  useEffect(() => { // 돌아온 뒤 새 이동 요청이 왔다 — 그 요청이 끝난 다음 옛 자리로 되돌아가지 않게 치운다
    if (peekReturn && otherScrollKey && otherScrollKey !== peekReturn.other) setPeekReturn(null);
  }, [peekReturn, otherScrollKey]);
  useCustomEvent(APP_EVENTS.resolveSelection, (event) => {
    const detail = (
      event as CustomEvent<{
        generationId?: string; generationIds?: string[]; selectedCount?: number;
        truncated?: boolean; selectionId?: string;
      }>
    ).detail;
    const generationIds = resolveSelectionGenerationIds(detail?.generationIds, detail?.generationId);
    if (!generationIds.length && !Array.isArray(detail?.generationIds)) return;
    // 편집 탭의 '다빈치' 표는 화면을 옮기지 않는 표시라 **모든 탭**이 받는다 — 따라가는 탭만 받으면, 다른 탭에 있는 동안 다빈치에서
    //  선택을 풀어도 돌아온 탭에 옛 빨간 표가 남았다(서버는 바뀔 때만 보낸다 — Codex 리뷰). 같은 선택이 다시 오면(중복 신호) 그대로 둔다.
    const prevPicked = resolvePickedRef.current;
    const pickChanged = prevPicked.size !== generationIds.length || generationIds.some((id) => !prevPicked.has(id));
    if (pickChanged) {
      resolvePickedRef.current = new Set(generationIds);
      setResolvePicked(resolvePickedRef.current);
    }
    // 같은 계정의 여러 탭이 /ws를 받아도 마지막으로 사용한 MV Hub 탭 하나만 화면을 움직인다.
    if (document.visibilityState !== "visible") return;
    try {
      if (localStorage.getItem("ch.resolve-follower-tab") !== resolveFollowerTabIdRef.current)
        return;
    } catch {
      // 저장소를 막은 브라우저에서는 visibility만으로 최선의 탭을 고른다.
    }
    if (pickChanged && generationIds.length) setResolveScroll((count) => count + 1); // 편집 탭 타임라인을 그 클립까지(따라가는 탭만)
    if (editOpenRef.current) return; // 편집 탭 — 숨은 목록의 위치·활성 씬을 다빈치 선택이 바꾸지 않는다(표시만 — 위)
    const selectedCount = Math.max(generationIds.length,
      Number.isInteger(detail?.selectedCount) ? detail!.selectedCount! : 0);
    const truncated = detail?.truncated === true;
    const selectionId = String(detail?.selectionId || "");
    if (selectionId && resolveSelectionEventRef.current === selectionId) return;
    if (selectionId) resolveSelectionEventRef.current = selectionId;
    if (filters.tab !== "compose") {
      setResolveSceneSelection(null);
      resolveLibrary.receive(generationIds, truncated);
      return;
    }
    // 선택 해제·상한 초과·체크 OFF는 현재 창에만 전달한다. 복수 선택도 열린 창을 우선한다.
    const openPopup = resolveSelectionFollow && !truncated && generationIds.length > 0;
    if (!openPopup && filters.tab !== "compose") {
      setResolveSceneSelection(null);
      return;
    }
    const keepOpenPopup = selectedCount > 1 && filters.tab === "compose" &&
      resolveOpenPopupRef.current?.sceneId === activeSceneId;
    const targetScene = openPopup && !keepOpenPopup
      ? resolveSceneForGeneration(scenes, activeSceneId, generationIds)
      : activeScene;
    if (!targetScene) {
      setResolveSceneSelection(null);
      if (openPopup) flash("Resolve에서 선택한 생성물이 저장된 캔버스에 없습니다.");
      return;
    }
    resolveSelectionNonceRef.current += 1;
    setResolveSceneSelection({
      sceneId: targetScene.id,
      generationId: generationIds[0] ?? "",
      generationIds,
      selectedCount,
      truncated,
      nonce: resolveSelectionNonceRef.current,
      at: Date.now(),
      openPopup,
      followEnabled: resolveSelectionFollow,
    });
    if (openPopup && ownsScene(canvasSceneTarget(targetScene.id))) {
      if (filters.tab !== "compose") navTab("compose");
      if (activeSceneId !== targetScene.id) selectSceneWithWorkspace(targetScene.id);
    }
  });
  // 캔버스가 다른 창에 떠 있는 동안 이 창은 씬을 열거나 옮기지 않는다 — 그 창에서 하도록 알리고 앞으로 가져온다.
  const canvasIsElsewhere = () => {
    if (isSceneWindow()) { flash(t("새 캔버스는 메인 창에서 열어 주세요.")); return true; }
    if (!isCanvasFloating()) return false;
    if (isCanvasFollower()) {
      flash(CANVAS_OTHER_TAB);
      return true;
    }
    flash(t("캔버스가 별도 창에 떠 있습니다 — 그 창에서 열어 주세요."));
    bringCanvasForward();
    return true;
  };
  // 히스토리 버튼 → 그 생성물 recipe(어떻게 만들었나)를 새 씬 탭으로 연다(편집·재생성 가능). 팀 결과물도 동일.
  // history 없이도 연다 — 파일 드롭 복원처럼 계보 조회가 실패해도 레시피 본체(레퍼런스·모델·
  // 프롬프트)는 생성물 자체에 있어 그릴 수 있다(buildRecipeScene 이 null 을 허용).
  const openRecipe = (g: Generation, history: History | null) => {
    if (canvasIsElsewhere()) return;
    importSceneSnapshot(buildRecipeScene(g, history));
    setSceneBinding(null);
    setSceneSelGens([]);
    navTab("compose");
    flash(`"${g.model || "생성물"}" 을(를) 노드로 열었습니다.`);
  };
  // 캔버스 위 탭 줄에 놓은 파일이 우리가 내보낸 생성물이면(각인) 그 레시피를 새 탭에 노드로 펼친다 = 히스토리(Jay 2026-11-23).
  //  · 새 씬 탭으로 열리므로 지금 작업 중인 씬은 그대로 남는다. 판에 놓은 파일은 늘 레퍼런스다(useSceneClipboardDrop).
  //  · 각인이 없거나(판독 실패·구버전 허브 포함) 카탈로그에서 못 찾으면(다른 PC·계정에서 만든 것일 수 있다) 알리기만 한다.
  const openRecipeFromFile = async (file: File): Promise<void> => {
    const notFound = () => { flash("이 파일의 생성 기록을 찾지 못했습니다 — 캔버스 빈 곳에 놓으면 레퍼런스로 들어갑니다."); };
    let genId: string | null = null;
    try {
      genId = (await api.readFileStamp(file)).gen_id;
    } catch {
      return notFound();
    }
    if (!genId) return notFound();
    try {
      const [gen, history] = await Promise.all([
        api.getGeneration(genId),
        api.history(genId).catch(() => null),
      ]);
      openRecipe(gen, history);
    } catch {
      notFound();
    }
  };
  const {
    bulkDownload,
    onShowHistory,
    openAssetsWindow,
    openManageWindow,
  } = useGenerationUtilityActions({
    flash,
    openRecipe,
  });
  const resolveTransfer = useResolveTransferActions({ flash });
  // 편집 탭의 경고 줄(Jay 2026-10-24) — Resolve 결과 알림과 같은 줄의 위쪽에 선다. 편집 탭이 떠날 때 비운다(lib/useStateNotices)
  const [editNotices, setEditNotices] = useState<readonly NoticeLine[]>([]);
  const { handlePromptCreated } = usePromptCreatedActions({
    boardFocusIdRef,
    boardSelectedRef,
    bumpBoard,
    filtersRef,
    flash,
    reload,
    setGens,
  });
  // 캔버스 폴더 창이 떠 있는가 — 아래 canvasPeek 와 같은 조건(folderSel 은 아래 훅이라 같은 식으로 직접 본다).
  //  떠 있는 동안 하단 프롬프트·레퍼런스 칸·선택 막대는 그 창(폴더 = 라이브러리 공간)의 것이다: 뒤 캔버스 카드에 묶지 않고, 그 사이의
  //  생성은 그 카드에 붙지 않는다. 닫으면 보던 카드로 돌아간다(SpotlightPrompt 가 씬 ↔ 라이브러리 초안을 각자 보관·복원 — Jay 2026-10-22).
  // 캔버스가 별도 창에 떠 있는 동안 이 창의 캔버스 탭 자리 — 회색 아이콘과 글씨만, 프롬프트·폴더 창도 비킨다(Jay 2026-10-30)
  const canvasAway = canvasFloating && !editOpen && filters.tab === "compose";
  const sceneCanvasAway = sceneAway && !editOpen && filters.tab === "compose";
  useCanvasPromptReturn({
    floating: canvasFloating, atCanvas: !editOpen && filters.tab === "compose", sceneId: activeScene?.id ?? null,
    promptVisible, batchCount, setPromptVisible, setBatchCount, prompt: spotlightPromptRef,
  });
  const canvasPeekOpen = !editOpen && !atCanvasList && filters.tab === "compose" && folderPeek && !!activeScene && !canvasAway
    && !!filters.project_id && filters.project_id !== "none" && !!filters.folder_path;
  // ── Canvas 씬 모드 ── 구성 탭에서 씬 생성 카드 1개를 선택하면 하단 프롬프트가 그 카드에 바인딩된다.
  const sceneMode = filters.tab === "compose" && !!activeScene && !!sceneBinding && !canvasPeekOpen;
  // compose 탭 + 활성 씬이면 트레이는 항상 '캔버스 바인딩' 모드 —
  //  · 카드 선택 시: 그 카드의 refs 를 트레이에 로드
  //  · 아무것도 선택 안 함: refs=[] 로 줘서 트레이를 비운다(→ '선택 없음'을 시각적으로 알 수 있게).
  // 바인딩된 카드의 저장된 프롬프트 초안(카드 전환 시 입력창에 복원).
  const boundCardPrompt =
    activeScene && sceneBinding
      ? activeScene.cards.find((c) => c.id === sceneBinding.cardId)?.prompt ?? ""
      : "";
  // 수집 전 input(무선) 소스를 실제 소스로 해석한 엣지 — 텍스트/모델 모두 이 기준으로 잡는다.
  const boundCardsById =
    activeScene && sceneBinding ? new Map(activeScene.cards.map((c) => [c.id, c])) : null;
  const boundResolvedEdges =
    boundCardsById && activeScene ? resolvePortEdges(boundCardsById, activeScene.edges) : [];
  // 연결된 텍스트(text·text-list)가 있으면 그 합친 텍스트가 프롬프트의 진실원천(파생 우선). 없으면 카드 자체 프롬프트.
  const boundGenText =
    boundCardsById && sceneBinding
      ? collectGenText(sceneBinding.cardId, boundCardsById, boundResolvedEdges)
      : { text: "", count: 0 };
  const textDerived = boundGenText.count > 0;
  const derivedPrompt = textDerived ? boundGenText.text : boundCardPrompt;
  // 연결된 모델 노드(1개만 유효)의 설정 — 있으면 하단 프롬프트 모델로 적용.
  const boundModel =
    boundCardsById && sceneBinding
      ? collectGenModel(sceneBinding.cardId, boundCardsById, boundResolvedEdges)
      : null;
  const boundAssignment =
    boundCardsById && sceneBinding
      ? collectSceneGenerationAssignment(sceneBinding.cardId, boundCardsById, boundResolvedEdges)
      : undefined;
  const trayBinding =
    filters.tab === "compose" && activeScene && !canvasPeekOpen
      ? sceneBinding
        ? {
            key: `${activeScene.id}:${sceneBinding.cardId}`,
            // promptKey: 같은 카드에서 연결 텍스트가 바뀌면 에디터를 다시 채우도록(파생 반영). 파생 아니면 고정.
            promptKey: textDerived ? `txt:${boundGenText.text}` : "card",
            promptDerived: textDerived,
            refs: sceneBinding.refs,
            prompt: derivedPrompt,
            model: boundModel,
            assignment: boundAssignment,
            // modelKey: 연결 모델(모델/타입/파라미터) 변경 감지 — 같은 카드에서 모델노드 바뀌면 재적용.
            modelKey: boundModel
              ? `${boundModel.model}|${boundModel.type ?? ""}|${JSON.stringify(boundModel.params ?? {})}`
              : "none",
          }
        : {
            key: `${activeScene.id}:none`,
            promptKey: "none",
            // ★고정 빈 배열 — 매 렌더 새 [] 를 주면 트레이 동기화(A)가 App 재렌더마다 다시 돌아, 카드 없이 '프롬프트
            //  재사용'으로 넣은 레퍼런스를 빈 배열로 되돌린다(폴더 보기 창을 닫는 순간 알약이 ⚠ 로 — 2026-09-09).
            refs: EMPTY_SCENE_REFS,
            prompt: "",
            model: null,
            modelKey: "none",
            assignment: undefined as SceneGenerationAssignment | undefined,
          }
      : null;
  // 씬 생성 카드의 레퍼런스를 프롬프트 트레이 편집(순서변경·추가·삭제)으로 되돌려 저장.
  // ★refs·prompt 저장이 같은 순간 겹치면(재사용 등) 서로를 덮어쓰지 않게, 렌더 스냅샷 대신
  //  '최신 씬'을 다시 읽어 그 위에 얹는다(onPromptCreated 와 동일 안전 패턴).
  const setSceneCardRefs = (refs: SceneRef[]): SceneRef[] => {
    if (!sceneBinding) return refs;
    // SceneBoard 의 명령형 핸들로 위임 — 연결 상태 정규화(연결=레퍼런스) + persist(undo 스택) 를 그쪽에서 처리.
    //  (예전엔 patchActiveScene 로 직접 저장해 undo 우회 + 연결 무시 문제가 있었다.)
    //  정규화된 결과를 반환 → 트레이가 재채택(전체비우기·재사용으로 연결 ref 가 빠져도 되살아난다).
    return sceneActionRef.current?.setCardRefs(sceneBinding.cardId, refs) ?? refs;
  };
  // 프롬프트 입력창 편집 → 현재 바인딩된 카드에 초안 저장(카드별 프롬프트 기억).
  const setSceneCardPrompt = (prompt: string) => {
    if (!activeScene || !sceneBinding) return;
    // 연결된 텍스트가 있으면 프롬프트는 파생(연결 텍스트 우선) — 에디터 편집을 카드에 저장하지 않는다.
    if (textDerived) return;
    canvasDocument.commit(canvasTarget(activeScene.id), { type: "editCardPrompt", cardId: sceneBinding.cardId, prompt });
  };
  // 생성 완료 → 결과 gen id 를 선택 카드에 바인딩(카드에 썸네일 표시). 씬 모드에선 구성보드 부모 자동연결은 건너뜀.
  const onPromptCreated = async (created?: Generation[], dragParentId?: string | null) => {
    if (sceneMode && activeScene && sceneBinding) {
      const newIds = (created || []).map((x) => x.id); // 복수 생성이면 여러 장 → 카드에 모두 누적
      if (newIds.length) seedPending(newIds); // 방금 생성 glow — 첫 폴링이 이미 done 이어도 뜨게 baseline 선등록
      if (newIds.length) {
        canvasDocument.commit(canvasTarget(activeScene.id), { type: "linkCardResults", cardId: sceneBinding.cardId, generationIds: newIds });
      }
      if (created?.length) {
        mergeFacetTags(created.flatMap((item) => item.tags || []));
        mergeLocalGenerations(filtersRef, setGens, created);
      }
      flash("생성 잡을 시작했습니다.");
      void reload();
      bumpBoard();
      return;
    }
    return handlePromptCreated(created, dragParentId);
  };
  // 씬 저장 — 현재 활성 씬을 가벼운 텍스트(JSON)로 내려받는다. 미디어는 참조만(가볍게).
  //  camera 인자는 SceneBoard 의 '라이브 카메라'(debounce 로 지연된 activeScene.camera 대신 최신).
  const handleSaveScene = (camera?: { z: number; x: number; y: number }) => {
    if (!activeScene) return;
    if (hasPageCards(activeScene)) { flash(t(PAGE_EXPORT_MESSAGE)); return; }
    let text: string;
    try { text = exportSceneText(camera ? { ...activeScene, camera } : activeScene); }
    catch (error) { flash(error instanceof Error ? error.message : "캔버스를 내보내지 못했습니다"); return; }
    // 공용 헬퍼로 저장 — 앵커를 문서에 붙였다 떼고(브라우저에 따라 미부착 앵커의 click 은 무시됨),
    // object URL 회수도 클릭 뒤로 미룬다(동기 revoke 는 저장 전에 URL 이 사라질 수 있음).
    downloadText(
      `${(activeScene.name || "scene").replace(/[^\w가-힣 .-]/g, "_")}.mvscene.json`,
      text,
      "application/json",
    );
  };
  // 캔버스 전체를 파일로 — 탭 줄의 '저장 안 됨'이 부른다(설정 창의 [전체 내보내기]와 같은 파일).
  //  밀린 입력을 먼저 저장으로 넘겨, 방금 친 글까지 파일에 들어가게 한다.
  const exportAllScenes = () => {
    if (activeScene) flushScenePending(activeScene.id);
    void downloadSceneArchive().then(
      (count) => flash(t("캔버스 {count}개를 파일로 내려받았습니다.").replace("{count}", String(count))),
      (error) => flash(error instanceof Error ? error.message : "내려받지 못했습니다."),
    );
  };
  // 씬 불러오기 — 파일을 검증해 '새 탭'으로 연다(현재 캔버스 보존). 선택·프롬프트 바인딩은 초기화.
  const handleLoadSceneFile = async (file: File) => {
    if (file.size > SCENE_IMPORT_MAX_BYTES) {
      flash(t("파일이 너무 큽니다(최대 5MB)."));
      return;
    }
    try {
      const snap = parseSceneImport(await file.text());
      importSceneSnapshot(snap);
      setSceneBinding(null);
      setSceneSelGens([]);
      flash(t("캔버스 ‘{name}’을 새 탭으로 가져왔습니다.").replace("{name}", () => snap.name));
    } catch (e) {
      flash(e instanceof Error ? e.message : t("캔버스 가져오기에 실패했습니다."));
    }
  };
  const canWriteKeepScene = () => ownsTabList() && !!activeSceneId && ownsScene(canvasSceneTarget(activeSceneId));
  const handleOpenSceneKeep = async (id: string) => {
    if (!keepWindow) return;
    const scope = keepWindow.scope;
    const result = await openSceneKeep({ id, scope, canWrite: canWriteKeepScene, importSnapshot: importSceneSnapshot,
      restoreWorkspace: async (scene, workspace) => {
        const mine = await api.workspaces();
        assertSceneKeepScope(scope);
        if (!canWriteKeepScene()) throw new Error("캔버스 창이 바뀌었습니다.");
        const own = mine.find(item => item.id === workspace.id);
        if (!own) return;
        const write = confirmSceneWrite(() => setSceneWorkspace(scene.id, { id: own.id, name: own.name }));
        if (!await write.confirmed) throw new Error("탭 표식 저장 실패");
        assertSceneKeepScope(scope);
        if (listScenes(null).find(item => item.id === scene.id)?.workspace?.id !== own.id) throw new Error("탭 표식 저장 실패");
      },
    });
    assertSceneKeepScope(scope);
    setSceneBinding(null); setSceneSelGens([]);
    flash(`새 탭으로 열었습니다.${result.rejected ? ` 생성 결과 ${result.rejected}개는 연결하지 못했습니다.` : ""}${result.workspaceError ? ` ${result.workspaceError}` : ""}${result.saveWarning ? ` ${result.saveWarning}` : ""}`);
    setKeepWindow(null);
  };
  // 폴더 필터가 해제되거나(프로젝트/라이브러리/미분류 선택) 다른 프로젝트로 바뀌면 무장 폴더(armedFolder)도
  // 함께 해제한다 — 안 그러면 폴더 필터를 풀어도 새 생성이 예전 폴더로 저장되던 문제(라이브러리·캔버스 공통).
  useEffect(() => {
    if (
      armedFolder &&
      (generationScope.folder_path !== armedFolder.path || generationScope.project_id !== armedFolder.projectId)
    ) {
      setArmedFolder(null);
    }
  }, [generationScope.folder_path, generationScope.project_id, armedFolder, setArmedFolder]);
  const {
    onFinalize,
    onReviewSelection,
    onReview,
    onImport,
    onRecoveryRequeue,
    onRegenerate,
    isRegenerating,
    onSetSource,
    onUnfinalize,
    onUnpublish,
  } = useGenerationCardActions({
    recoveryTarget: info,
    armedAutoTags,
    bumpBoard,
    canFinalize,
    flash,
    navTab,
    reload,
    workspace: workspaceContext,
  });
  const { onSceneRegenerate, isSceneRegenerating, generateCards, generateCardRuns } = useSceneGenerationSubmission({
    activeScene, workspaceContext, sceneWorkspaceBlock, generationProjectId: generationScope.project_id,
    batchCount, armedFolder, armedAutoTags, flushScenePending, prepareCanvasGenerationBatch, confirmCanvasGeneration,
    refreshCanvasGeneration, isCanvasGenerationRemoved, settleCanvasGeneration, discardCanvasGeneration, onRegenerate, flash,
    reportPromptError: (message) => spotlightPromptRef.current?.reportError(message),
    mergeFacetTags, reload, bumpBoard,
  });
  // 카드의 ↻ 는 아래 셋만 받는다 — 묻고 나서 보낸다. 묻는 동안 공간이 바뀌면(캔버스는 페이지도) 옛 답으로 보내지 않는다.
  const confirmRegenerate = useConfirmRegenerate(workspaceContext.scope, workspaceContext.id);
  const confirmSceneRegenerate = useConfirmRegenerate(workspaceContext.scope, workspaceContext.id, activeScene?.id);
  // Comfy 결과는 힉스필드 모델이 없어 여기서 다시 만들 수 없다 — Comfy 카드와 그 묶음 창의 ↻ 는 SceneBoard 가 카드를 다시 실행한다.
  //  공유로 받은 것은 generator 가 비고 model 만 남는다.
  const regenerateBlocked = (generation: Generation) => resultOrigin(generation) === "kt"
    ? t("KT 카드에서 다시 만들어 주세요")
    : resultOrigin(generation) === "comfy"
    ? t("Comfy 결과는 캔버스의 Comfy 카드에서 다시 실행해 주세요.")
    : isRegenerating(generation.id) || isSceneRegenerating(generation.id) ? t("재생성 처리 중입니다 — 완료 후 다시 누르세요.") : null;
  const askRegenerate = confirmRegenerate((generation: Generation) => onRegenerate(generation), regenerateBlocked);
  const askSceneRegenerate = confirmSceneRegenerate(onSceneRegenerate, regenerateBlocked);
  const askImport = confirmRegenerate(onImport, regenerateBlocked);
  const draftRequests = useDraftRequests(gens);
  // onCanvas = 캔버스 선택바에서 눌렀다 — 결과를 그 카드에 쌓는다. 워크스페이스(라이브러리)에서 누르면 보이지 않는 캔버스에 잇지 않는다(10-22).
  const draftContextKey = JSON.stringify([libraryAuthKey, workspaceContext.scope, workspaceContext.id]);
  const draftBusy = (generation: Generation, resolution: DraftResolution): boolean | "uncertain" => {
    const key = draftRequestKey(generation.id, generation.job_id || "", resolution);
    return draftRequests.pending.has(key) || (draftRequests.uncertain.has(key) ? "uncertain" : false);
  };
  const finishDraft = async (generation: Generation, resolution: DraftResolution, target?: CanvasGenerationTarget) => {
    if (!canFinishDraft(generation)) return;
    const targetPageId = target?.sceneId;
    if (target && target.sceneId !== activeScene?.id) return;
    let pageBlocked = false;
    const pageCurrent = () => {
      if (targetPageId && (isSceneTrashed(listScenes(null), targetPageId) || relationProblem(listScenes(null), targetPageId))) { pageBlocked = true; flash(t(PAGE_RELATION_MESSAGE)); return false; }
      return true;
    };
    if (!pageCurrent()) return;
    if (await draftRequests.recheck(generation.id, generation.job_id!, resolution)) return;
    const scope = captureSubmissionScope(workspaceContext);
    const attempt = draftRequests.begin(generation.id, generation.job_id!, resolution, scope);
    if (!attempt) return;
    let link: Awaited<ReturnType<typeof prepareCanvasGenerationBatch>>[number] | undefined;
    try {
      if (target) {
        flushScenePending(target.sceneId);
        const scene = listScenes(null).find((item) => item.id === target.sceneId);
        const card = scene && sceneCardFor(scene.cards, generation.id, target.cardId);
        if (!card) throw new Error("Draft 결과를 쌓을 캔버스 카드를 찾지 못했습니다.");
        link = (await prepareCanvasGenerationBatch(target.sceneId, [card.id]))[0];
        if (!link) throw new Error("캔버스 저장을 확인하지 못했습니다.");
      }
      const prepared = prepareRegenerateSubmission(generation.id, { finish_draft: true, finish_resolution: resolution }, workspaceContext, link,
        { ...scope, isCurrent: () => scope.isCurrent!() && pageCurrent() });
      let uncertain = false;
      const submit = async () => {
        if (!scope.isCurrent!()) return;
        let acceptedOrUnknown = false;
        try {
          const result = await runSubmission(prepared, link ? {
            confirm: () => confirmCanvasGeneration([link!]),
            apply: (next) => settleCanvasGeneration(link!, next),
          } : undefined);
          // 재확인의 준비 실패·사전 거절은 원래 키의 원격 미제출 증거가 아니다.
          const stillUncertain = uncertain && ["prepare_failed", "rejected"].includes(result.outcome.kind);
          acceptedOrUnknown = stillUncertain || ["accepted", "accepted_local_pending", "acceptance_unknown"].includes(result.outcome.kind);
          if (!scope.isCurrent!()) return;
          if (!result.generation) {
            if (result.outcome.kind === "acceptance_unknown" || stillUncertain) {
              uncertain = true;
              draftRequests.retain(attempt, submit);
              let reason = stillUncertain && result.error ? (result.error instanceof HttpError ? result.error.detail
                : result.error instanceof Error ? result.error.message : String(result.error)) : "";
              if (/\b(?:generation|source_gen_id)\b/i.test(reason)) reason = t("원본 카드를 찾지 못했습니다");
              else if (/\bworkspace(?:_id|_scope)?\b/i.test(reason)) reason = t("선택한 작업 공간을 확인하지 못했습니다");
              else if (/\b(?:idempotency_key|canvas_link|placeholder|request_id)\b/i.test(reason)) reason = t("요청 정보를 확인하지 못했습니다");
              flash(pageBlocked ? `${t(PAGE_RELATION_MESSAGE)}\n${t("Draft 요청의 접수 여부를 확인하지 못했습니다. 같은 화질을 눌러 기존 요청을 확인하세요.")}` : stillUncertain
                ? <span style={{ whiteSpace: "pre-line" }}>{`${t("앞선 요청은 계속 확인합니다. 새로 고치기 전에 생성 목록에 같은 화질 결과가 있는지 먼저 보세요.")}${reason ? `\n${reason}` : ""}`}</span>
                : t("Draft 요청의 접수 여부를 확인하지 못했습니다. 같은 화질을 눌러 기존 요청을 확인하세요."));
              return;
            }
            throw pageBlocked ? new Error(t(PAGE_RELATION_MESSAGE)) : result.error ?? new Error("Draft 생성 요청을 제출하지 못했습니다.");
          }
          draftRequests.accept(attempt, result.generation);
          flash(result.outcome.kind === "accepted_local_pending" && link
            ? t("Draft 생성 요청은 접수됐습니다. 캔버스 연결은 재시작 시 복구됩니다.")
            : t("Draft {resolution} 생성 요청을 접수했습니다.").replace("{resolution}", resolution === "4k" ? "4K" : resolution));
          await reload();
          if (scope.isCurrent!()) { bumpBoard(); postLibraryChanged(); }
        } catch (error) {
          if (scope.isCurrent!()) flash(`${t("Draft 생성 실패")}: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
          if (!acceptedOrUnknown) {
            if (link && scope.isCurrent!()) discardCanvasGeneration(link);
            draftRequests.release(attempt);
          }
        }
      };
      await submit();
    } catch (error) {
      if (scope.isCurrent!()) {
        if (link) discardCanvasGeneration(link);
        flash(`${t("Draft 생성 실패")}: ${error instanceof Error ? error.message : String(error)}`);
      }
      draftRequests.release(attempt);
    }
  };

  // 정보팝업 '⧉ 히스토리' → 구성탭 계보 트리(뒤로가기로 직전 화면 복원).
  // ★씬 탭 바에서 고정 '히스토리' 탭이 빠져 이 버튼들이 유일한 진입로다 — 활성 씬을 내려놓아야
  //   (activeScene null) 캔버스 대신 트리가 실제로 렌더된다. 돌아갈 땐 씬 탭을 클릭.
  const onOpenInBoard = (g: Generation) => {
    if (canvasIsElsewhere()) return;
    selectScene(null);
    enterBoard(g.id);
  };

  // 카드의 C(격자·캔버스·편집 풀·크게 보기 Ctrl 카드) → 작은 코멘트 창. 그 창의 [편집] → 코멘트 그림 창(Jay 11-09 — 어셋과 같은 순서,
  //  11-05 시안 ⑮의 'C = 그림 창 바로'를 바꿨다). [편집] 은 그림을 아는 허브의 이미지·영상만(cardCommentOpensDrawing).
  const openCardComment = (g: Generation) => {
    setCommentGen(g);
    openComment(g.id);
  };

  // 미리보기(크게 보기) '구성에서 보기' → 구성탭 계보 트리(위와 동일).
  const onOpenInBoardFromPreview = (genId: string) => {
    if (canvasIsElsewhere()) return;
    selectScene(null);
    enterBoard(genId);
  };

  // 캔버스 탭 휠 클릭 → 캔버스를 새 창으로. 새 창은 저장소에서 씬을 읽으므로 밀린 입력과 저장 중인 쓰기가 모두 확정된 뒤에 연다
  //  (평소에는 밀린 것이 없어 곧바로 열린다). 끝나지 않으면 열지 않는다 — 저장이 막힌 채 띄우면 창마다 카드가 달라진다.
  const openingCanvasRef = useRef(false);
  const canvasViewRef = useRef({ promptVisible, batchCount, sceneId: activeScene?.id ?? null }); // 저장을 기다리는 동안 바뀐 값도 넘기게
  canvasViewRef.current = { promptVisible, batchCount, sceneId: activeScene?.id ?? null };
  captureCanvasViewRef.current = () => {
    const { sceneId, ...view } = canvasViewRef.current;
    if (sceneId && filters.tab === "compose" && !editOpen) sceneViewMemoryRef.current.set(JSON.stringify([getAccountNamespace(), sceneId]), { ...view,
      prompt: spotlightPromptRef.current?.shownModel() ?? null, promptDraft: canvasPromptDraft(spotlightPromptRef.current, sceneId),
      selection: sceneActionRef.current?.sceneId === sceneId ? sceneActionRef.current.selection() : null });
  };
  const detachCanvasScene = (sceneId: string, screenX: number, screenY: number) => {
    return openSceneWindow(canvasSceneTarget(sceneId), () => {
      captureCanvasViewRef.current();
      return sceneViewMemoryRef.current.get(JSON.stringify([getAccountNamespace(), sceneId]))
        ?? { promptVisible: true, batchCount: 1, prompt: null, promptDraft: null, selection: null };
    }, sceneWindowDropRect(screenX, screenY)).then(result => {
      if (!result.ok && result.reason === "busy") flash(t("작업이 끝난 뒤 다시 열어 주세요"));
      return result;
    });
  };
  // 캔버스 탭 휠 클릭 = 그 캔버스를 별도 창으로(Jay 2026-12-02 — 목록 'Open in new window' 와 같은 관문, 창 자리 = 그 탭 밑).
  //  크롬은 휠 클릭(auxclick) 처리 안의 window.open 을 같은 창의 새 탭으로 연다 — 한 박자 미룬다(2026-10-30 실측, openSceneWindow 는 동기로 연다).
  const wheelTabToWindow = (sceneId: string) => {
    if (fixedCanvasScene) return;
    const tab = [...document.querySelectorAll<HTMLElement>("[data-scene-tab]")].find(el => el.dataset.sceneTab === sceneId)?.getBoundingClientRect();
    const x = window.screenX + (tab?.left ?? 0), y = window.screenY + (tab?.bottom ?? 0);
    window.setTimeout(() => void detachCanvasScene(sceneId, x, y).then(result => {
      if (!result.ok && result.reason !== "busy" && result.reason !== "elsewhere") flash(t("창을 열지 못했습니다")); // busy = 위에서 안내 · elsewhere = 떠 있는 창을 앞으로
    }, () => flash(t("창을 열지 못했습니다"))), 0);
  };
  const attachCanvasScene = async (context: SceneWindowContext, beforeId?: string | null) => {
    try {
      if (await attachScene(context, beforeId)) return true;
    } catch { /* 자료는 기존 창·저장소에 남고 같은 동작으로 다시 시도할 수 있다. */ }
    flash(t("캔버스를 이 창으로 가져오지 못했습니다")); return false;
  };
  const canvasElsewhere = () => flash(t("캔버스가 다른 창에 이미 떠 있습니다. 그 창에서 작업해 주세요."));
  const CHAIN_RUNNING_NOTICE = t("연결 생성이 끝난 뒤 다시 띄워 주세요.");
  const openCanvasWindow = async () => {
    if (!canFloatCanvas()) return flash(t("이 주소에서는 캔버스를 별도 창으로 띄울 수 없습니다. 앱 주소로 열어 주세요."));
    if (isSceneWindow()) return;
    if (isCanvasFollower()) return flash(CANVAS_OTHER_TAB); // 쉬는 탭은 띄우지 않는다 — 씬은 쓰는 탭이 쓴다
    if (canvasWindowLive()) return openEmbedWindow(EMBED_MODES.canvas, canvasElsewhere); // 이미 떠 있다 — 앞으로 가져올 뿐
    if (!isSceneCoordinator() || !ownsTabList()) return;
    if (openingCanvasRef.current) return;
    if (sceneActionRef.current?.comfyPlanRunning()) return flash(CHAIN_RUNNING_NOTICE); // 떠나면 메인 창이 뒤 단계를 이어 가지 못한다
    openingCanvasRef.current = true;
    const finishHandoff = beginCanvasCoordinatorHandoff();
    try {
      // 새 창은 씬 문서의 카메라로 열린다 — 밀린 카메라 기록을 입력과 함께 먼저 넘긴다(lib/useSceneViewport leaveCamera)
      const settled = await settleSceneWrites(3000, () => flushWriterInput(() => { sceneActionRef.current?.flushCamera(); sceneActionRef.current?.flushPending(); }), () => {
        if (sceneActionRef.current?.comfyPlanRunning()) return flash(CHAIN_RUNNING_NOTICE); // 저장을 기다리는 사이 시작했다
        const { sceneId, ...view } = canvasViewRef.current;
        // 새 창이 보던 그대로 시작하게 저장 안 되는 화면 값을 넘긴다(lib/popupWindows)
        leaveCanvasHandoff({
          ...view, prompt: spotlightPromptRef.current?.shownModel() ?? null,
          promptDraft: canvasPromptDraft(spotlightPromptRef.current, sceneId),
          selection: sceneActionRef.current?.selection() ?? null, // 고른 카드·그룹(Jay "선택도 넘긴다")
        });
        openEmbedWindow(EMBED_MODES.canvas, canvasElsewhere);
      });
      if (!settled) flash(t("캔버스 저장이 끝나지 않아 창을 띄우지 않았습니다. 잠시 뒤 다시 시도해 주세요."));
    } finally {
      finishHandoff();
      openingCanvasRef.current = false;
    }
  };

  const onLogout = async () => {
    // 로그아웃된 뒤에 데이터를 비운다(조작 규칙 41). 전엔 먼저 비웠는데, 로그아웃하지 못하면(허브가 실패를 답했다 — 안내는 logout 이
    //  띄운다) 아직 그 계정인 채로 빈 목록만 남는다.
    if (await logout()) setGens([]);
  };

  // ★훅은 조기 return 위에서 무조건 호출돼야 한다(아래 authPending/로그인 게이트보다 위). memo 파생값.
  // 폴더 딤 대상 — 매 App 렌더마다 새 객체를 만들면 HistoryBoardNode memo 가 깨지므로 memo.
  const folderSel = useMemo(
    () =>
      filters.project_id && filters.project_id !== "none" && filters.folder_path
        ? { projectId: filters.project_id, path: filters.folder_path }
        : null,
    [filters.project_id, filters.folder_path],
  );
  // 캔버스 폴더 보기(2026-09-09, Jay) — 활성 씬이 열려 있으면 계보 보드가 숨어 폴더 내용이 안 보인다. 사이드바에서
  //  폴더를 고르면 가운데 플로팅 창에 라이브러리 격자(ThumbnailGrid, 같은 gridGens·툴바 필터·날짜 구분)를 그대로 띄워
  //  워크스페이스로 가지 않고 그 폴더에 뭐가 있는지 바로 본다. 닫기: ✕·Esc·바깥 클릭·씬 전환·탭 이탈·프로젝트만 선택.
  //  Esc 는 미리보기/정보 팝업이 위에 떠 있으면 그쪽이 먼저 닫히게 양보한다.
  useEffect(() => {
    if (filters.tab !== "compose" || !activeSceneId || !folderSel || editOpen) setFolderPeek(false);
  }, [filters.tab, activeSceneId, folderSel, editOpen]);
  // 열리거나(폴더 바뀜 포함) 열린 채 필터가 바뀌면 그 폴더 목록을 새로 받는다 — compose 는 평소 목록을 안 받아
  //  이전 탭(팀·휴지통) 카드가 남아 있을 수 있으니 먼저 비운다(코덱스 P1). 열릴 때 창으로 초점 이동 — 안 하면
  //  폴더 클릭 직후 Delete 가 뒤 캔버스 선택 노드를 지운다(코덱스 P2).
  //  비우기는 그리기 전에(layout) — 그린 뒤에 비우면 첫 화면에 직전 폴더(처음이면 워크스페이스 전체) 카드가 한 번 비쳤다. 그리고 아래 목록
  //  조회 effect(serverFilterKey)보다 먼저 — 뒤에 비우면 그 effect 가 방금 띄운 조회를 버리고 같은 조회를 줄 세워 요청이 두 번, 시간도
  //  두 배였다(69회차 격리 실측: 캔버스 우클릭 폴더 창 3단계·요청 2번 직렬 · 라이브러리 경로는 2단계·1번).
  useLayoutEffect(() => {
    if (folderPeek) beginComposeList(); // 소유 탭 전환 + 비우기(이전 탭 캐시 보존)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [folderPeek, serverFilterKey]);
  // 조회는 조건이 그대로일 때만(같은 폴더를 다시 열기 등) 여기서 — 조건이 바뀐 커밋은 목록 조회 effect 가 이미 띄웠다(compose 는 늘 다시 받는다)
  const peekQueryKeyRef = useRef(serverFilterKey);
  useEffect(() => {
    const queryChanged = peekQueryKeyRef.current !== serverFilterKey;
    peekQueryKeyRef.current = serverFilterKey;
    if (!folderPeek) return;
    if (!queryChanged) void reload();
    folderPeekRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [folderPeek, serverFilterKey]);
  // Esc(창 밖에 초점이 있을 때) — 창 안 초점은 section onKeyDown 이 직접 처리(stopPropagation 이 window 훅을 막는다).
  useBackgroundEscape(
    () => {
      // 초점이 창 안이면 그 Esc 의 주인은 창의 키 처리(renderFolderPeek)다. 이 훅은 선택이 없을 때만 켜지는데, 창이 선택을 풀면
      //  그 자리에서 다시 그려지며 이 훅이 켜지고 같은 키가 window 에 닿아 창까지 닫았다(2026-10-07 브라우저 실측: Esc 한 번에
      //  선택 해제 + 창 닫힘). 전파를 막는 대신 여기서 손을 뗀다 — 같은 Esc 를 기다리는 다른 창(등급 확인 등)은 그대로 받는다.
      if (folderPeekRef.current?.contains(document.activeElement)) return false;
      // 창 밖의 글 칸(하단 프롬프트 — 창이 뜬 동안에도 쓸 수 있다)에서 난 Esc 는 창을 닫지 않는다. 그 글 칸을 벗어나 창으로
      //  돌아오고, 한 번 더 누르면 닫힌다 — 창 안 글 칸·코멘트 입력칸의 Esc 와 같은 순서다(2026-10-10 격리 실측: 전엔 바로 닫혔다).
      if (isTypingTarget(document.activeElement)) {
        folderPeekRef.current?.focus();
        return;
      }
      if (listPeek) closeFolderWindow();
      else setFolderPeek(false);
    },
    (folderPeek || !!listPeek) && !preview && info === null && selected.size === 0, // 선택이 있으면 Esc 는 선택 해제(라이브러리와 동일)
  );
  // 컷 카드를 골랐을 때의 Esc = 고른 것 비우기 — 뒤 화면의 Esc 라, 그 위에 무엇이든(크게 보기·정보·컷 정보·모아보기·메뉴) 떠 있으면
  //  쉰다(lib/useEscapeClose). 폴더 창은 겹이 아니라 여기서 따로 본다 — 창을 닫은 Esc 는 '쓴 것'으로 표시돼 여기까지 오지 않는다
  //  (2026-10-10 실측: 폴더 창을 Esc 로 닫으면 뒤의 컷 선택까지 지워졌다).
  useBackgroundEscape(() => setCutSel(new Set()), cutMode && cutSel.size > 0 && !listPeek);
  // 목록 탭의 폴더 창도 열릴 때 초점을 창으로 — 조회는 위 serverFilterKey effect 가 맡는다(조회 조건이 그 폴더로 바뀌므로).
  useEffect(() => {
    if (listPeek) folderPeekRef.current?.focus();
  }, [listPeek]);
  // 폴더 창의 아래 끝 = 하단 프롬프트 위(app-shell.css 의 --peek-dock-gap). 프롬프트 높이는 바뀌므로(참조 줄·오류 줄·접힘) 창이 뜬 동안 잰다.
  //  프롬프트가 없는 화면이면 값을 두지 않는다(CSS 의 11vh 그대로).
  const peekOpen = folderPeek || !!listPeek;
  useEffect(() => {
    if (!peekOpen) return;
    const dock = document.querySelector(".sl-dock");
    if (!dock || typeof ResizeObserver === "undefined") return;
    const root = document.documentElement;
    const measure = () => {
      const gap = Math.max(0, Math.round(window.innerHeight - dock.getBoundingClientRect().top));
      root.style.setProperty("--peek-dock-gap", `${gap + 12}px`);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(dock);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
      root.style.removeProperty("--peek-dock-gap");
    };
  }, [peekOpen]);
  // 닫으면 초점을 본 목록 격자로 돌려준다 — 창이 사라지면 초점이 BODY 로 떨어져, 격자의 키(Ctrl+A·방향키…)가 격자에 초점을 다시
  //  줄 때까지 먹지 않았다(2026-10-07 실측). 본 목록이 조작 가능해진 뒤에 한다(옛 첫 쪽을 보이는 동안 main 은 inert, 받는 중이면
  //  격자가 아직 없다). 스크롤은 그대로. 기다리는 사이 문맥이 한 번이라도 달라졌거나 초점이 어디로든 옮겨 갔으면 그만둔다 —
  //  복원하는 순간의 상태만 보면 안 된다: 문맥이 바뀌었다 되돌아온 경우, 초점을 받았던 요소가 사라져 다시 BODY 가 된 경우
  //  (메뉴에서 설정 창을 연 직후 등)에 남이 시작한 일 뒤의 격자로 초점을 보내게 된다(Codex 코드 리뷰).
  useEffect(() => {
    if (refocusGridRef.current !== null && refocusGridRef.current !== "*" && refocusGridRef.current !== listPeekCtx) refocusGridRef.current = null;
    // 컷 화면이 주인이면 컷 카드 격자가 그 자리다 — 숨은 본 목록의 '받는 중'을 기다리지 않는다(Codex FE-01)
    if (refocusGridRef.current === null || listLocked || (!cutOwns && loading)) return;
    // 묶음 응답을 기다리는 동안(③ cutPending)은 격자가 비어 있다 — 어느 복원이든 **최종 격자가 선 뒤**에. 에피소드로 들어간 뒤("*")만이 아니라
    //  폴더 창을 닫은 뒤도(낱장 조회가 묶음 조회보다 먼저 끝나면 빈 격자에서 표식이 소비돼 초점이 안 돌아왔다 — Codex 코드 리뷰). 옛 서버·실패면
    //  낱장 격자가 최종이다(실패 뒤에도 기다리던 것 — Codex 설계 검토).
    if (cutPending) return;
    refocusGridRef.current = null; // 한 번만 — 격자가 없으면(빈 목록·실패) 그대로 끝낸다
    // 묶음 보기면 컷 카드 격자가 그 자리다(둘 중 하나만 떠 있다)
    document.querySelector<HTMLElement>("main.main .gen-grid, main.main .cut-grid")?.focus({ preventScroll: true });
  }, [listLocked, loading, listPeekCtx, cutPending, cutOwns]);
  useEffect(() => {
    const cancel = () => { refocusGridRef.current = null; };
    document.addEventListener("focusin", cancel);
    return () => document.removeEventListener("focusin", cancel);
  }, []);
  // 코멘트 패널 라벨 — 열렸을 때만, gens 가 바뀔 때만 계산(매 렌더 전량 find 방지).
  const commentLabel = useMemo(
    () =>
      commentGenId
        ? (gens.find((g) => g.id === commentGenId)?.prompt || "").slice(0, 40) || "생성본"
        : "생성본",
    [commentGenId, gens],
  );
  // 작은 창 [편집] 의 생성물 — 카드로 열었으면 그 카드(캔버스·팀 항목은 목록에 없을 수 있다), 아니면 목록에서
  const commentEditGen = useMemo(
    () => (commentGenId ? (commentGen?.id === commentGenId ? commentGen : gens.find((g) => g.id === commentGenId) ?? null) : null),
    [commentGenId, commentGen, gens],
  );
  // 여러 장을 골랐을 때 리뷰 메뉴에서 켤 항목 — 격자가 이 객체를 모든 카드에 그대로 넘긴다. 렌더마다 새 객체면 선택이 바뀔 때마다
  //  보이는 카드의 memo 가 전부 깨진다 → 네 값이 같으면 같은 객체를 쓴다(선택 목록에 걸면 선택마다 다시 만들어진다).
  //  훅이라 아래 조기 return 위에 둔다 — 격자 옆(return 뒤)에 두면 인증 확인이 끝나는 렌더에서 훅 수가 늘어 앱이 멈춘다.
  const allowUnshared = reviewTargets(selectedGenerations, "unshared", canFinalize).length > 0;
  const allowShared = reviewTargets(selectedGenerations, "shared", canFinalize).length > 0;
  const allowHeld = reviewTargets(selectedGenerations, "held", canFinalize).length > 0;
  const allowFinal = reviewTargets(selectedGenerations, "final", canFinalize).length > 0;
  const bulkReviewAllowed = useMemo(
    () => ({ unshared: allowUnshared, shared: allowShared, held: allowHeld, final: allowFinal }),
    [allowUnshared, allowShared, allowHeld, allowFinal],
  );

  // 폴더 창이 떠 있는 동안 그 뒤(상단바·사이드바·본문)는 inert 다 — 마우스는 창의 바깥 막이 막지만 Tab 으로는 닿았다(2026-10-11 실측:
  //  목록 탭의 창은 48번째 Tab 부터 상단바로, 캔버스의 창은 72번째부터 사이드바·상단바로 나갔다. 사이드바의 폴더 줄에 초점이 놓이면
  //  그 줄의 키 처리가 전파를 막아(common/FolderTreeView) Esc 로 창이 닫히지도 않았다). 그 밖에 남는 것 = 창·하단 프롬프트·창에서 연 것.
  //  창이 실제로 그려지는 조건과 같은 값으로 건다 — 상태(folderPeek)만 보면 창 없이 화면만 잠길 수 있다.
  //  편집 탭이 열려 있으면 캔버스는 그려지지 않는다 — 창도 같이 빠진다(창을 닫는 effect 는 한 박자 뒤에 돈다).
  //  아래 끌기 훅 때문에 조기 return 위에 둔다(그 뒤에 훅이 있으면 인증 확인이 끝나는 렌더에서 훅 수가 늘어 앱이 멈춘다).
  const canvasPeek = canvasPeekOpen;
  const behindInert = !!listPeek || canvasPeek;
  // 캔버스 폴더 창에서 생성물을 끄는 동안(peekDragOut) — 창·막은 비키고(app-shell.css body.peek-drag-out) 본문의 inert 를 잠깐 푼다.
  //  놓기는 보드만 받는다(CSS 가 사이드바·툴바는 지나가게 한다). 상단바는 그대로 잠근다. 넣기에 성공했으면 끌기가 끝난 뒤 창을 닫는다
  //  (Jay 2026-10-22 '폴더 창에서 끌어와 바로 씬에', Codex 설계 검토).
  const [peekDragOut, setPeekDragOut] = useState(false);
  useEffect(() => {
    if (!canvasPeek) return;
    let frame = 0;
    let dragging = false;
    let addedDuringDrag = false;
    const end = () => {
      cancelAnimationFrame(frame);
      frame = 0;
      if (!dragging) return;
      dragging = false;
      setPeekDragOut(false);
      if (addedDuringDrag) setFolderPeek(false);
      addedDuringDrag = false;
    };
    const offEnd = onPeekGenerationDragEnd(end);
    const offStart = onPeekGenerationDragStart(() => {
      dragging = true;
      cancelAnimationFrame(frame);
      // dragstart 안에서 창을 바꾸면 크롬이 끌기를 끊을 수 있다 — 다음 프레임에. 그 사이 끝났으면(빠른 취소) 비키지 않는다.
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (dragging) setPeekDragOut(true);
      });
    });
    // 보드는 생성물을 읽은 뒤(비동기) 넣는다 — 대개 끌기가 끝난 뒤라 바로 닫고, 아직 끄는 중이면 끝날 때 닫는다.
    const offAdded = onPeekDropAdded(() => {
      if (dragging) addedDuringDrag = true;
      else setFolderPeek(false);
    });
    const endSoon = () => window.setTimeout(end, 0);
    window.addEventListener("dragend", end, true);
    window.addEventListener("drop", endSoon, true);
    window.addEventListener("pointerdown", end, true); // dragend 를 놓쳤을 때(끌던 카드가 사라짐)의 마지막 정리
    return () => {
      offStart();
      offEnd();
      offAdded();
      window.removeEventListener("dragend", end, true);
      window.removeEventListener("drop", endSoon, true);
      window.removeEventListener("pointerdown", end, true);
      cancelAnimationFrame(frame);
      setPeekDragOut(false);
    };
  }, [canvasPeek]);
  useEffect(() => {
    document.body.classList.toggle("peek-drag-out", peekDragOut);
    return () => document.body.classList.remove("peek-drag-out");
  }, [peekDragOut]);
  const bodyInert = !!listPeek || (canvasPeek && !peekDragOut);

  // ── MV Agent — 옆 칸(agentShown) 또는 Assets 같은 새 창(agentFloat · ?embed=agent, docs/status/MVAgent_서랍_새창_2026-11-10.md) ──
  // 캔버스 창(휠 클릭으로 띄운 창)은 캔버스 탭에 있는 동안 머리줄이 없다(Jay 2026-10-30) — 머리줄의 단추가 없는 곳엔 칸도 없다
  const topBarShown = !(isCanvasWindow() && !editOpen && filters.tab === "compose");
  const agentFeature = topBarShown && hubHasFeature(AGENT_CHAT_FEATURE);
  const agentShown = agentOpen && !agentFloat && agentFeature;
  const agentWindowOpen = useEmbedWindowOpen(EMBED_MODES.agent);
  // MV Agent 화면 동작(docs/status/MVAgent_화면동작_2026-11-12.md) — 이 창의 보드가 붙어 있는 동안만 채워지는 손잡이(SceneBoard 가 채움)
  const sceneScreenRef = useRef<SceneScreenHandle | null>(null);
  // 돌려주는 값 = 그 보기가 됐는가(false = 거절 — 탭 × 닫기가 이 값을 보고 멈춘다, 묶음 리뷰 4 D2)
  const changeCanvasView = (list: boolean): boolean => {
    if (fixedCanvasScene) return false;
    if (list === canvasListOpen) return true;
    if (list) {
      if (sceneActionRef.current?.comfyPlanRunning()) { flash(t("연결 생성이 끝난 뒤 목록으로 전환해 주세요")); return false; }
      flushBeforeSceneLeave();
      setFolderPeek(false);
      clearIoRequest();
      setCanvasListFolder(null); // ⊞ 로 새로 열면 모든 캔버스부터(전처럼) — 뒤로가기 되살림은 이 뒤에 폴더를 다시 넣는다
    }
    canvasNavPushRef.current = true;
    setCanvasListOpen(list);
    return true;
  };
  // 사람이 폴더를 열고 닫으면 한 칸 쌓고, 폴더가 사라져 저절로 닫히면(replace) 고쳐 적는다. 같은 값이면 아무 일도 없다(쌓을 표시가 남지 않게)
  const openCanvasListFolder = (id: string | null, replace = false) => {
    if (id === canvasListFolder) return;
    if (!replace) canvasNavPushRef.current = true;
    setCanvasListFolder(id);
  };
  // 캔버스 탭 안의 보는 것을 뒤로가기 기록에 싣는다(Jay 12-02 — 페이지에 들어갔다 뒤로 가면 보던 목록으로). 사람이 고른 이동이고 이미 캔버스 탭에
  //  있었으면 한 칸 쌓고, 그 밖(지워져 바뀜·넘겨받음·탭을 막 바꾼 순간·되살림)은 지금 기록을 고쳐 적는다. 기록 = docs/status/캔버스_뒤로가기_기록_2026-12-02.md
  const [canvasNavTick, setCanvasNavTick] = useState(0);
  const canvasNavTabRef = useRef(filters.tab);
  useEffect(() => {
    const wasCanvas = canvasNavTabRef.current === "compose";
    canvasNavTabRef.current = filters.tab;
    const push = canvasNavPushRef.current && wasCanvas;
    canvasNavPushRef.current = false;
    if (filters.tab !== "compose" || fixedCanvasScene) return;
    syncCanvas({ list: canvasListOpen, scene: activeSceneId, ...(canvasListOpen && canvasListFolder ? { folder: canvasListFolder } : {}) }, push);
  }, [filters.tab, canvasListOpen, canvasListFolder, activeSceneId, fixedCanvasScene, syncCanvas, canvasNavTick]);
  // 뒤로·앞으로 가기로 온 캔버스 탭 기록의 보기를 기존 관문으로 되살린다. 지워졌거나 다른 창에 열린 캔버스(다른 창을 끌어오지 않는다)·Comfy 실행
  //  중이면 지금 화면을 둔다 — 틱을 올려 위 effect 가 그 기록을 지금 화면으로 고쳐 적게 한다. 되살림 자체는 기록을 쌓지 않는다.
  const restoreCanvasView = (canvas: { list: boolean; scene: string | null; folder?: string | null }) => {
    if (fixedCanvasScene) return;
    if (canvas.list) { changeCanvasView(true); setCanvasListFolder(canvas.folder ?? null); } // 그 기록의 폴더(없으면 모든 캔버스)
    else if (canvas.scene === activeSceneId) changeCanvasView(false);
    // 열린 캔버스 없는 기록(히스토리 보기 — '구성에서 보기')으로 — 고른 캔버스를 내려놓는다(같은 관문, Comfy 실행 중이면 거절). 12-02 묶음 리뷰 지적 1
    else if (!canvas.scene) selectSceneWithWorkspace(null);
    else if (scenes.some((scene) => scene.id === canvas.scene) && ownsScene(canvasSceneTarget(canvas.scene))) selectSceneWithWorkspace(canvas.scene);
    canvasNavPushRef.current = false;
    setCanvasNavTick((n) => n + 1);
  };
  const agentScreenHost = useRef<ScreenHost>({ scene: () => {
    const board = sceneScreenRef.current;
    return board && ownsScene(canvasSceneTarget(board.sceneId)) ? board : null;
  } }).current;
  const externalScreen = useMcpScreenActions({ ready: authReady && !apiPause && workspaceQueryReady, authKey: libraryAuthKey,
    workspace: workspaceContext, host: agentScreenHost, boardVisible: filters.tab === "compose" && !atCanvasList && !editOpen && !isCanvasWindow() && !!activeScene && ownsScene(canvasSceneTarget(activeScene.id)),
    sceneId: activeScene?.id || null,
    viewKey: JSON.stringify([filters.tab, editOpen, activeScene?.id, atCanvasList]) });
  // 칸에 넘기는 지금 화면(허브가 "자료(명령 아님)"로 붙인다 — 4KB 이하라 선택 카드는 40개까지만). 새 창은 이 값을 저장소로 받아 간다
  const agentScreen = agentFeature && (agentShown || agentFloat) ? (() => {
    const project = filters.project_id && filters.project_id !== "none" ? filters.project_id : undefined;
    const tab = editOpen ? "edit" : filters.tab;
    const tabLabel = { my: "워크스페이스", team: "공유 & 리뷰", compose: "캔버스", edit: "편집" }[tab];
    const openScene = tab === "compose" && !atCanvasList && activeScene && ownsScene(canvasSceneTarget(activeScene.id)) ? { id: activeScene.id, name: activeScene.name } : null;
    const place = openScene?.name || filters.folder_path?.split("/").filter(Boolean).pop() || projects.find((p) => p.id === project)?.name;
    return {
      context: buildAgentContext({
        tab,
        workspace: { scope: workspaceContext.scope, id: workspaceContext.id, name: workspaceContext.name },
        project,
        folder: filters.folder_path || undefined,
        selected,
        scene: openScene,
      }),
      label: place ? `${t(tabLabel)} › ${place}` : t(tabLabel),
    };
  })() : null;
  const agentScreenPayload = agentScreen ? JSON.stringify({ ...agentScreen, projects: Object.fromEntries(projects.map((p) => [p.id, p.name])) }) : "";
  const agentScreenJson = agentFloat ? agentScreenPayload : "";
  useEffect(() => { if (agentScreenJson) saveString(STORAGE_KEYS.agentPanelScreen, agentScreenJson); }, [agentScreenJson]);
  // 창은 누를 때만 연다(팝업 차단) — 연 창이 첫 그리기 전에 읽게 지금 화면을 먼저 적는다
  const openAgentWindow = () => {
    if (agentScreenPayload) saveString(STORAGE_KEYS.agentPanelScreen, agentScreenPayload);
    openEmbedWindow(EMBED_MODES.agent);
  };
  // 머리줄 번개 — 옆 칸이면 여닫기, 새 창 모드면 창을 열고 닫는다(Assets 단추와 같다)
  const toggleAgent = () => {
    if (!agentFloat) return setAgentOpen((open) => !open);
    if (agentWindowOpen) closeEmbedWindow(EMBED_MODES.agent);
    else openAgentWindow();
  };
  // 새 창의 [옆 칸으로 붙이기] — 그 창이 적은 값(새 창 모드 끔·옆 칸 열림)을 storage 알림으로 받는다
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === STORAGE_KEYS.agentPanelFloat) setAgentFloat(event.newValue === "1");
      if (event.key === STORAGE_KEYS.agentPanelOpen) setAgentOpen(event.newValue === "1");
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);
  // 계정이 바뀌면 새 창을 닫는다 — 옆 칸을 새로 올리는 것(key)처럼 이전 계정의 대화를 버린다
  const agentAuthKey = useRef(libraryAuthKey);
  useEffect(() => {
    if (agentAuthKey.current === libraryAuthKey) return;
    agentAuthKey.current = libraryAuthKey;
    closeEmbedWindow(EMBED_MODES.agent);
  }, [libraryAuthKey]);

  // 인증 검증이 끝나기 전(authConfig 로딩 중 또는 토큰 me 검증 중)에는 화면을 보류한다.
  // → 새로고침 시 메인(전역 provider 이름)·로그인 화면이 잠깐 깜빡이는 것을 방지.
  if (authPending) {
    return null;
  }
  // 인증 게이트: 로그인 필요(서버 모드)한데 미로그인 → 앱 전체를 로그인 화면으로 가린다.
  if (authConfig?.auth_enabled && !account) {
    return <LoginScreen config={authConfig} onAuthed={setAccount} notice={loggedOutElsewhere ? "다른 탭에서 로그아웃했습니다." : undefined} />;
  }
  // 로컬 허브 게이트: 백엔드 AUTH off(로컬)에서는 '팀 서버 로그인'을 강제 — 로그인해야 사용
  // (신원=서버 계정). 서버 계정으로 작업·공유가 기록되고, 역할은 서버가 관리·강제.
  if (!authConfig?.auth_enabled) {
    if (sharedSrv === null) return null; // 연결 상태 로딩 중 — 깜빡임 방지
    if (!sharedSrv.has_token) {
      return (
        <ServerLoginScreen
          url={sharedSrv.url}
          displayUrl={sharedSrv.display_url}
          transportError={sharedSrv.transport_error}
          serverName={sharedSrv.server_name}
          urlHistory={sharedSrv.url_history}
          onConnected={onProxyConnected}
        />
      );
    }
  }

  // 관리창(관리탭)은 로그인 사용자 모두에게 연다 — 작업/완료 탭은 전원 접근. 대시보드 탭만
  // 관리창 안에서 read_all(admin/PM/PD) 로 게이트한다(ManageWindow). 관리 기능 자체가 켜져 있어야.
  const canOpenManage = !!authConfig?.manage_enabled && !!hubAccount;
  const agentPanel = agentShown && agentScreen ? (
    <Suspense fallback={null}>
      <AgentPanel
        key={libraryAuthKey} // 계정이 바뀌면 칸을 새로 올린다 — 이전 계정의 대화·늦은 답을 버린다
        context={agentScreen.context}
        contextLabel={agentScreen.label}
        onClose={() => setAgentOpen(false)}
        onPopOut={() => { setAgentFloat(true); openAgentWindow(); }}
        projectName={(id) => projects.find((p) => p.id === id)?.name}
        findGeneration={findGeneration}
        onPreview={openPreview}
        screen={{ ...agentScreenHost, library: { workspace: workspaceContext, reload: () => autoReload(false, false, "invalidate", "panel"), bumpBoard } }}
      />
    </Suspense>
  ) : null;

  // 멀티선택 액션바 — 프롬프트가 보이면 프롬프트 상단(topSlot)에, Ctrl+K 로 프롬프트를 숨기면 화면 상단
  // 중앙에 플로팅으로 유지한다(프롬프트와 함께 사라지지 않게). 아래에서 상태에 따라 한 곳에서만 마운트.
  // 라이브러리 선택 액션바 — 라이브러리 탭 본문과 캔버스 '폴더 보기' 창이 같은 요소를 쓴다.
  // 컷 카드를 골랐을 때의 막대 — [모아보기]. 생성물 선택 막대와 같은 자리(프롬프트 위·Ctrl+K 땐 상단 중앙)에 뜬다.
  //  폴더 창이 떠 있으면 뒤의 고른 컷은 보이지 않으니 막대도 없다.
  //  그리드·리스트 보기에서 컷(잎)만 골랐으면 띄우지 않는다 — 고른 컷의 묶음 모양이 선택 표시이고 알약이 모아보기다(빈 곳·Esc 로 푼다. Jay 2026-11-09).
  //  표(리스트 + 날짜별 구분 자리), 에피소드(하위 폴더 있음 — 알약이 없다)를 고른 때는 그대로.
  const cutBarHidden = !listPeek && cutMode && !(layout === "list" && groupByDate)
    && selectedCuts.length > 0 && selectedCuts.every((folder) => !folder.subfolders);
  const cutSelectionBar =
    !listPeek && cutMode && !cutBarHidden && selectedCuts.length > 0 ? (
      <div className="select-bar">
        <span className="sb-count">{selectedCuts.length}{t("컷 선택")}</span>
        <button
          type="button"
          title={t("고른 컷의 썸네일(없으면 최신 것)을 순서대로 모아 본다")}
          onClick={() => setCutReel({ paths: selectedCuts.map((folder) => folder.path), ctx: listPeekCtx })}
        >
          ▦ {t("모아보기")}
        </button>
        <button type="button" onClick={() => setCutSel(new Set())}>{t("선택 해제")}</button>
      </div>
    ) : undefined;
  const librarySelectionBar = cutSelectionBar ?? (
    !cutBarHidden && selected.size > 0 ? (
      <LibrarySelectionActionBar
        selectedCount={selected.size}
        selectedGenerations={selectedGenerations}
        projects={projects}
        onShare={boardShare}
        onGradeStep={filters.tab === "team" ? onBulkGradeStep : undefined}
        onDownload={bulkDownload}
        onResolveTransfer={resolveTransfer.sendToResolve}
        onResolveRetry={resolveTransfer.retryable ? resolveTransfer.retryPreparedTransfer : null}
        resolveRetryProjectName={resolveTransfer.retryable?.target.project_name || ""}
        resolveTransferBusy={resolveTransfer.busy}
        resolveTransferPendingCount={resolveTransfer.pendingCount}
        onCompare={(items) => {
          if (items.length >= 2) setCompareGens(items);
        }}
        onAssign={assignSelectedToProject}
        onDelete={bulkDelete}
        onRestore={bulkRestore}
        onPurge={bulkPurge}
        onFinishDraft={finishDraft}
        draftBusy={(resolution) => selectedGenerations.length === 1 ? draftBusy(selectedGenerations[0], resolution) : false}
        draftContextKey={draftContextKey} draftRevision={draftRequests.revision}
      />
    ) : undefined);

  const selectionBar =
    atCanvasList ? null : filters.tab === "compose" ? (
      // 씬(캔버스)이 열려 있으면 씬 선택 결과카드 기준, 아니면 히스토리 보드 선택 노드 기준.
      activeScene ? (
        sceneCompareMedia ? (
          // 레퍼런스 등 비생성 미디어가 섞인 선택 → 단순 미디어 비교(이미지·영상 나란히, 영상 동시재생).
          <div className="select-bar">
            <span className="sb-count">{sceneCompareMedia.length}개 선택</span>
            <button
              className="cmp-open-btn"
              title="선택한 미디어를 나란히 비교(영상은 동시 재생, 보기 전용)"
              onClick={() => setVideoCompare(sceneCompareMedia)}
            >
              <CompareIcon />비교
            </button>
          </div>
        ) : sceneSelGens.length > 0 ? (
          <BoardSelectionActionBar
            selected={sceneSelGens}
            upscaleTarget={(g) => {
              if (!sceneSelTarget || sceneSelTarget.sceneId !== activeScene.id) return;
              const scene = listScenes(null).find(item => item.id === sceneSelTarget.sceneId);
              return scene && sceneCardFor(scene.cards, g.id, sceneSelTarget.cardId) ? sceneSelTarget : undefined;
            }}
            onFinishDraft={sceneSelTarget && ((g, resolution) => finishDraft(g, resolution, sceneSelTarget))}
            draftBusy={(resolution) => sceneSelGens.length === 1 ? draftBusy(sceneSelGens[0], resolution) : false}
            draftContextKey={JSON.stringify([draftContextKey, sceneSelTarget])} draftRevision={draftRequests.revision}
            projects={projects}
            onShare={boardShare}
            onDownload={bulkDownload}
            onCompare={(items) => setCompareGens(items)}
            onAssign={(pid, folder) => boardAssign(sceneSelGens, pid, folder)}
            onDelete={() => sceneActionRef.current?.deleteSelected()}
            onResolveTransfer={resolveTransfer.sendToResolve}
            onResolveRetry={resolveTransfer.retryable ? resolveTransfer.retryPreparedTransfer : null}
            resolveRetryProjectName={resolveTransfer.retryable?.target.project_name || ""}
            resolveTransferBusy={resolveTransfer.busy}
            resolveTransferPendingCount={resolveTransfer.pendingCount}
          />
        ) : undefined
      ) : boardSelected.length > 0 ? (
        <BoardSelectionActionBar
          selected={boardSelected}
          onFinishDraft={finishDraft}
          draftBusy={(resolution) => boardSelected.length === 1 ? draftBusy(boardSelected[0], resolution) : false}
          draftContextKey={draftContextKey} draftRevision={draftRequests.revision}
          projects={projects}
          onShare={boardShare}
          onDownload={bulkDownload}
          onCompare={(items) => setCompareGens(items)}
          onAssign={(pid, folder) => boardAssign(boardSelected, pid, folder)}
          onDelete={boardDelete}
          onResolveTransfer={resolveTransfer.sendToResolve}
          onResolveRetry={resolveTransfer.retryable ? resolveTransfer.retryPreparedTransfer : null}
          resolveRetryProjectName={resolveTransfer.retryable?.target.project_name || ""}
          resolveTransferBusy={resolveTransfer.busy}
          resolveTransferPendingCount={resolveTransfer.pendingCount}
        />
      ) : undefined
    ) : librarySelectionBar;

  // 라이브러리 툴바 — 라이브러리 탭 본문과 캔버스 '폴더 보기' 창이 같은 요소를 쓴다(창에서도 워크스페이스처럼 조작).
  // 도구 줄의 [모음 | 전체] 전환 — 묶어 보일 수 있을 때만. 켜 둔 채로는 실제로 묶어 보이는 동안(응답을 기다리는 동안 포함 — 사라졌다 다시
  //  나타나지 않게, ③)에만 보인다 — 하위 폴더가 없는 폴더에서는 바꿀 것이 없다.
  const cutToggle =
    cutScope && !folderCardsUnsupported && (cutMode || !cutView || cutPending)
      ? {
          on: cutView,
          onChange: setCutView,
          // 묶음 답을 기다리는 동안 — 숫자는 낱장 목록 것이라 '전체 · N건 · 로딩…' 이 비쳤다가 '컷 N · M건' 으로 바뀌었다(70회차)
          pending: cutPending && cutView ? { top: cutScope.parent === "" } : undefined,
          summary: cutCards
            ? {
                top: cutScope.parent === "",
                folders: cutCards.folders.length,
                items: cutCards.folders.reduce((sum, folder) => sum + folder.count, cutCards.own_count),
                // 걸러 보는 중 — 답을 받는 동안(앞 결과·안 거른 카드를 보이는 중) '거르는 중…', 상한에서 잘렸으면 '최근 N건 기준'
                //  받지 못했으면 그렇다고 알린다 — 화면의 카드는 앞 조건의 것이거나 안 거른 것이다(완료처럼 보이면 안 된다, Codex 코드 리뷰)
                note: cutFiltering ? t("거르는 중")
                  : cutFiltered && local.failed ? t("걸러 보기 실패")
                  : cutFiltered && local.fresh && local.truncated ? `${t("최근")} ${FETCH_ALL_MAX}${t("건 기준")}` : undefined,
              }
            : undefined,
        }
      : undefined;
  const libraryToolbar = (
    <LibraryToolbar
      workspaceFilter={workspaceFilter}
      typeFilter={typeFilter}
      onTypeFilter={setTypeFilter}
      scale={scale}
      onScale={setScale}
      fill={fill}
      onToggleFill={() => setFill((v) => !v)}
      masonry={masonry}
      onSetMasonry={setMasonry}
      layout={layout}
      onLayout={setLayout}
      groupByDate={groupByDate}
      onToggleGroupByDate={() => setGroupByDate((v) => !v)}
      filtersOpen={showFilters}
      onToggleFilters={() => setShowFilters((v) => !v)}
      count={gridGens.length}
      countMore={canLoadMore}
      folderCards={listPeek ? undefined : cutToggle} // 창 안의 툴바에는 전환 단추가 없다
      grayOn={grayOn}
      onToggleGray={toggleGray}
      loading={loading}
      failedCount={failedCount}
      onClearFailed={clearFailed}
      hideFailed={hideFailed}
      onToggleHideFailed={toggleHideFailed}
      colorDots={COLOR_DOTS}
      colorFilter={colorFilter}
      onToggleColor={toggleColorFilter}
      sharedOnly={sharedOnly}
      reviewFilter={reviewFilter}
      onReviewFilter={setReviewFilter}
      onToggleShared={() => setSharedOnly((v) => !v)}
      commentOnly={commentOnly}
      onToggleComment={() => setCommentOnly((v) => !v)}
      finalOnly={finalOnly}
      onToggleFinal={() => setFinalOnly((v) => !v)}
      hasUnread={hasAnyUnread}
      tags={facets.tags}
      tagFilter={tagFilter}
      onSelectTag={selectTagFilter}
      onDeleteTag={deleteTagEverywhere}
      onClearTags={clearTagFilter}
      tagPanelOpen={tagPanelOpen}
      onToggleTagPanel={toggleTagPanel}
    />
  );

  // 더 들어갈 곳 없는 생성 카드의 우클릭 메뉴 — 격자는 고른 묶음에 든 카드면 그 묶음을 다빈치로 보낸다(선택 막대의 ◆ 와 같다), 캔버스 노드는 그 카드만
  const openLibraryGenMenu = (g: Generation, x: number, y: number) =>
    setGenMenu({ gen: g, group: selected.has(g.id) && selectedGenerations.length > 1 ? selectedGenerations : [g], x, y });
  const openCanvasGenMenu = (g: Generation, x: number, y: number, sceneId?: string, cardId?: string, group?: Generation[]) =>
    setGenMenu({ gen: g, group: group ?? [g], x, y, sceneId, cardId });

  // 라이브러리 격자 — 라이브러리 탭 본문과 캔버스 '폴더 보기' 창이 같은 요소를 쓴다(동시에 마운트되지 않음).
  const thumbnailGrid = (
    <ThumbnailGrid
          allowNativeDrag
          dragPool={visibleGens}
          resolveHighlightedIds={resolveLibrary.highlightedIds}
          // 폴더 창에서는 이름표를 누른 그 카드로 한 번 내려간다(다빈치 따라가기와 같은 장치 — 창이 떠 있는 동안 따라가기는 꺼져 있다)
          resolveScrollRequest={listPeekScroll ?? (peekReturn?.ctx === listPeekCtx && (!otherScrollKey || otherScrollKey === peekReturn.other)
            ? peekReturnScroll : otherScroll)}
          onScrollTouched={endPeekReturn}
          openedFromId={listPeek && !listPeek.edit ? listPeek.genId : undefined}
          cardMarks={listPeek?.edit ? editMarks : undefined}
          onCardMenu={listPeek?.edit ? openEditCardMenu : undefined}
          onClearResolveHighlight={resolveLibrary.clear}
          generations={gridGens}
          disabledIds={effectiveDisabled}
          onBulkGradeStep={onBulkGradeStep}
          onBulkReview={(action) => void onReviewSelection(selectedGenerations, action, canFinalize)}
          bulkReviewAllowed={bulkReviewAllowed}
          tab={filters.tab === "team" ? "team" : "my"} // 캔버스 폴더 보기(compose)는 내 작업 격자
          myCreatorUid={account?.creator_uid ?? null}
          scale={scale}
          fill={fill}
          layout={layout}
          masonry={masonry}
          groupByDate={groupByDate}
          selectedIds={selected}
          // 창을 닫은 직후 옛 사본을 보이는 동안은 고를 수 없다 — 새 목록이 올 때까지(보통 0.5초 미만) 보이기만 한다.
          //  카드의 클릭·키는 <main inert> 가, 바깥에서 시작하는 끌기 선택과 그 결과는 여기서 막는다. 선택은 닫을 때 비웠고
          //  새로 생길 길이 이 둘뿐이라, 선택 막대·전역 단축키(선택이 있어야 움직인다)는 따로 막지 않아도 된다.
          selectLocked={listLocked}
          // 두 번 누름의 둘째가 '첫 누름으로 바뀐 화면'의 카드에 닿는 것을 버린다(조작 규칙 61) — 자리, 또는 그 위에 뜬 폴더 창이 화면이다
          placeKey={listPeek ? `peek:${listPeek.projectId ?? ""}:${listPeek.path}` : hereKey}
          loading={loading}
          onSelectedChange={(next) => {
            if (listLocked) return;
            // KT·Comfy 임시 카드(가짜 id)는 선택에서 제외 — 전체선택/범위선택으로 삭제·배정 API 에 흘러가지 않게.
            const pending = (id: string) => id.startsWith("comfy-pending:") || id.startsWith("kt-pending:");
            const clean = [...next].some(pending)
              ? new Set([...next].filter((id) => !pending(id)))
              : next;
            setSelected(clean);
            // 코멘트 패널이 열려 있으면 방금 클릭한(단일 선택) 카드로 따라가 그 카드 코멘트를 바로 보여준다.
            if (commentGenId != null && clean.size === 1) setCommentGenId([...clean][0]);
          }}
          onToggleSelect={toggleSelect}
          onSetSource={onSetSource}
          onSetTags={onSetTags}
          onBulkAddTags={onBulkAddTags}
          onBulkRemoveTags={onBulkRemoveTags}
          autoTagOptions={facets.auto_tags}
          onSetAutoTags={onSetAutoTags}
          onBulkAddAutoTags={onBulkAddAutoTags}
          onBulkRemoveAutoTags={onBulkRemoveAutoTags}
          onWorkspaceCommand={onWorkspaceCommand}
          onOpenComments={openCardComment}
          onRegenerate={askRegenerate}
          onPublish={onPublish}
          onUnpublish={onUnpublish}
          onFinalize={onFinalize}
          onUnfinalize={onUnfinalize}
          onReview={onReview}
          canFinalize={canFinalize}
          onImport={askImport}
          onRestore={onRestore}
          dimDeleted={!filters.deleted_only}
      onInfo={handleInfo}
      onPreview={openPreview}
      onShowHistory={onShowHistory}
      // 폴더 이름표는 목록 탭의 본 목록에서만 — '폴더 보기' 창 안 격자(캔버스·목록 탭 모두)에는 붙이지 않는다(그 창이 이미
      //  폴더 보기다). 휴지통 보기도 뺀다: 휴지통 조회에는 폴더 조건이 없다.
      onOpenFolder={filters.tab === "compose" || filters.deleted_only || listPeek ? undefined : openFolderWindow}
      // 더 들어갈 곳 없는 카드(폴더 없는 카드·폴더 창 안 카드)의 우클릭 = 메뉴(Jay 12-14) — 휴지통·편집 탭이 연 창(휠 클릭 트랙 메뉴)은 그대로
      onItemMenu={filters.deleted_only || listPeek?.edit ? undefined : openLibraryGenMenu}
      // 카드 위에 그 폴더의 대표 표시/지정(공유 & 리뷰 탭) — 폴더 창이 떠 있으면 그 폴더의, 아니면 **들어가 있는 폴더**의(컷 카드 두 번 클릭으로
      //  들어간 낱장 목록 — Jay 2026-10-13 ②). 그 폴더의 카드를 받아 온 뒤에만 그린다(옛 공유 서버·받기 전·묶음 보기 중에는 없다).
      cellHeader={
        listPeek?.projectId && filters.tab === "team" && folderCards
          ? coverHeader(peekCoverId, (g) => void pickFolderCover(g))
          : ownScope && ownCards && !cutMode
            ? coverHeader(ownCoverId, (g) => void pickFolderCover(g, { projectId: ownScope.projectId, path: filters.folder_path ?? "" }))
            : undefined
      }
      hasMore={canLoadMore}
      loadingMore={loadingMore}
      onLoadMore={loadMore}
      resetKey={JSON.stringify([serverFilterKey, storedTab, libraryTabs.active])}
      loadError={visibleLoadError}
      onRetryLoad={() => void reload()}
    />
  );

  // '폴더 보기' 창 — 캔버스(사이드바 폴더 클릭)와 목록 탭(카드의 폴더 이름표)이 같은 창을 쓴다. 본문은 하나뿐인 라이브러리
  //  격자·툴바·선택 막대라, 창에서도 워크스페이스처럼 조작한다. 창 안 키 입력은 캔버스 전역 단축키(c·Delete·y…)로 새지 않는다.
  const renderFolderPeek = (title: string, tip: string, close: () => void) => (
    <>
      <div className="folder-peek-catcher" onMouseDown={close} />
      <section
        ref={folderPeekRef}
        className="folder-peek"
        role="dialog"
        aria-label="폴더 보기"
        tabIndex={-1}
        onKeyDown={(e) => {
          // 창 안 키는 라이브러리 단축키(r/g/b/d·격자 키)가 받는다 — 씬 단축키·붙여넣기는 .folder-peek 안 키를
          //  무시하므로(sceneKeyboard) 막지 않는다. Esc 순서: 팝업(미리보기/정보) → 텍스트 입력(그 입력 몫) →
          //  선택 해제(슬라이더 같은 비텍스트 입력에 초점이 있어도 — 전역 훅은 INPUT 전부를 무시한다) → 창 닫기.
          if (e.key !== "Escape") return;
          // 위에 뜬 것(크게 보기·정보·메뉴·확인 창)의 Esc, 또는 안쪽(격자의 선택 해제)이 이미 쓴 Esc 는 건드리지 않는다.
          if (isKeyHandled(e.nativeEvent) || backgroundKeysBlocked()) return;
          const t = e.target as HTMLElement | null;
          const tag = t?.tagName?.toUpperCase();
          const typing =
            (tag === "INPUT" && !["range", "checkbox", "radio", "button"].includes((t as HTMLInputElement).type)) ||
            tag === "TEXTAREA" ||
            !!t?.isContentEditable;
          if (typing) return;
          e.preventDefault();
          markKeyHandled(e.nativeEvent); // 이 Esc 는 여기서 썼다 — 같은 키로 뒤의 컷 선택·씬 선택까지 풀리지 않는다
          if (selected.size > 0) {
            clearSelect();
            return;
          }
          close();
        }}
      >
        <header className="folder-peek-hd">
          <span className="folder-peek-title" title={tip}>
            {title}
          </span>
          <span className="folder-peek-count">
            {gridGens.length}
            {hasMore ? "+" : ""}
          </span>
          <button type="button" className="folder-peek-x" onClick={close} title="닫기 (Esc)">
            ✕
          </button>
        </header>
        {/* 떠 있는 창이라 사이드바 끝선 손잡이는 없다 — 뒤 화면의 도구 줄 것만 */}
        {cloneElement(libraryToolbar, { showFilterToggle: false })}
        {thumbnailGrid}
        {librarySelectionBar && <div className="folder-peek-selbar">{librarySelectionBar}</div>}
      </section>
    </>
  );

  const resultCanvas: EditCanvasOps = {
    destination: ({ sceneId, cardId }, source) => {
      flushScenePending(sceneId);
      const latest = listScenes(null);
      const scene = latest.find((item) => item.id === sceneId);
      if (!scene || !ownsScene(canvasSceneTarget(sceneId)) || isSceneTrashed(latest, sceneId) || relationProblem(latest, sceneId)
        || !sceneMatchesWorkspace(scene, workspaceContext)) throw new Error("원래 캔버스와 작업 공간을 확인하세요.");
      const cards = new Map(scene.cards.map((card) => [card.id, card]));
      if (cards.get(cardId)?.kind !== "generation") throw new Error("수정을 연 캔버스 노드가 사라져 보내지 않았습니다.");
      const assignment = collectSceneGenerationAssignment(cardId, cards, resolvePortEdges(cards, scene.edges));
      return editDestination(sceneAssignmentParams(assignment, source.project_id || undefined, source.folder_path || undefined, armedAutoTags));
    },
    accepts: (sceneId, cardId) =>
      !!listScenes(null).find((scene) => scene.id === sceneId)?.cards.some((card) => card.id === cardId && card.kind === "generation"),
    prepare: async (sceneId, cardId) => {
      flushScenePending(sceneId);
      return (await prepareCanvasGenerationBatch(sceneId, [cardId]))[0] ?? null;
    },
    state: canvasGenerationState,
    isRemoved: isCanvasGenerationRemoved,
    submit: async (link, body, ws, scope, restoreMissing) => {
      let pageBlocked = false;
      const result = await runSubmission(prepareCreateSubmission(body, ws, link, { ...scope, isCurrent: () => {
        if (scope.isCurrent && !scope.isCurrent()) return false;
        if ((isSceneTrashed(listScenes(null), link.scene_id) || relationProblem(listScenes(null), link.scene_id))) { pageBlocked = true; return false; }
        return true;
      } }), {
        confirm: () => resultCanvas.accepts(link.scene_id, link.card_id)
          && (restoreMissing ? refreshCanvasGeneration(link, true) : confirmCanvasGeneration([link])),
        apply: (generation) => isCanvasGenerationRemoved(link) ? discardCanvasGeneration(link) : settleCanvasGeneration(link, generation),
      });
      return pageBlocked && result.error ? { ...result, error: new Error(t(PAGE_RELATION_MESSAGE)) } : result;
    },
    discard: discardCanvasGeneration,
  };

  return (
    <div className={agentShown ? "app agent-open" : "app"}>
      {/* 캔버스 창(휠 클릭으로 띄운 창)은 캔버스 탭에 있는 동안 머리줄이 없다(Jay 2026-10-30) — 다른 탭으로 넘어가면(라이브러리에서 찾기 등) 다시 나와 갇히지 않는다 */}
      {topBarShown && <TopBar
        filters={filters}
        searchResetKey={JSON.stringify([followRevision, storedTab, libraryTabs.active, libraryAuthKey, teamScopeKey, filters.project_id, filters.folder_path, filters.deleted_only])}
        onTab={(tab) => {
          navTab(tab); // 브라우저 히스토리 엔트리 추가(뒤로/앞으로 연동)
          if ((tab === "my" || tab === "team") && libraryTabs.resume(tab)) return;
          // 직접 탭 클릭은 다른 필터를 초기화하되 무장된 워크스페이스 침 필터와 검색어는 유지(검색어 = 지우기 전까지 한 값, Jay 12-04)
          setFilters((previous) => ({ tab, workspace_ids: previous.workspace_ids, search: previous.search }));
          // 공유 탭을 **직접 눌러** 들어오면 같은 문맥의 마지막 자리로(2026-10-13 ①). **사이드바의 표시(= 다음 생성 위치·무장 폴더)도 그 자리로
          //  옮긴다**(2026-10-14 Jay: "이미지1처럼 선택되어있으면 이미지2처럼 나와야하고 만약 전에 눌러서 저 화면이 나왔다면 이미지3번처럼" —
          //  전에는 보는 자리만 되살려 사이드바는 프로젝트, 카드는 e035 였다. 뒤로·앞으로 가기와 같게(adopt)). 기억이 없거나 다른 문맥이면 프로젝트
          //  맨 위 — 사이드바의 표시도 맨 위로 맞춘다(Codex 코드 리뷰: 공간을 바꿔 공유 탭의 자리만 표시 전용으로 비운 뒤면 위의 setFilters 는 자리가
          //  그대로라 생성 위치를 안 건드려, 사이드바에 옛 폴더가 남았다). 뒤로·앞으로 가기는 여기를 거치지 않고 기록의 자리를 쓴다(lib/useAppNavigation).
          //  기억을 되살리는 것만 문맥이 있어야 한다 — 전체 보기(문맥 없음)에서도 사이드바의 표시는 맞춘다(Codex 36회차).
          if (tab === "team") {
            const remembered = teamMemoryCtx ? LS.loadJSON<TeamLocationMemory>(TEAM_LOCATION_KEY) : null;
            if (remembered && remembered.ctx === teamMemoryCtx && (remembered.project_id || remembered.folder_path)) {
              // 그사이 지워졌는지는 판정하지 않는다 — 사이드바의 프로젝트 목록은 보관·공간 제한이라 없다고 지워진 것이 아니고, 폴더는 알 길이 없다
              //  (컷 카드 0장은 공유 해제·필터로도 난다). 정말 사라졌으면 빈 목록이 보이고, 사이드바에서 다시 고르면 기억이 덮인다(Codex 코드 리뷰 2회).
              restoreLocation({ project_id: remembered.project_id, folder_path: remembered.folder_path }, true);
            } else adoptShownLocation();
          }
          clearSelect();
        }}
        editOpen={editOpen}
        onOpenEdit={openEdit}
        onSearch={(q) => patch({ search: q || undefined })}
        onWorkspaceSwitched={(context) =>
          flashWorkspaceSwitched(context.scope === "personal" ? "개인" : context.name)
        }
        workspaceContext={workspaceContext}
        onWorkspaceContextChange={changeWorkspaceContext}
        onImported={async (msg) => {
          await reload();
          flash(msg);
        }}
        onOpenAssets={openAssetsWindow}
        onOpenCanvas={() => void openCanvasWindow()}
        canvasFloating={canvasFloating}
        canvasOtherTab={canvasOtherTab}
        onRaiseCanvas={bringCanvasForward}
        onOpenMcp={() => { setMcpLoaded(true); setMcpOpen(true); }}
        onOpenManage={canOpenManage ? openManageWindow : undefined}
        onOpenAdmin={openAdmin}
        account={hubAccount}
        onLogout={onLogout}
        localHub={!authConfig?.auth_enabled}
        manageEnabled={authConfig ? !!authConfig.manage_enabled : undefined}
        hasUnreadComments={stats.has_unread}
        notificationUnreadCount={stats.unread_count}
        onOpenNotificationComment={openComment}
        onNotificationsChanged={() => dispatchAppEvent(APP_EVENTS.teamCommentsChanged)}
        inert={behindInert}
        agentOpen={agentFloat ? agentWindowOpen : agentShown}
        onToggleAgent={toggleAgent}
      />}
      {mcpLoaded && <Suspense fallback={null}><McpConnection
        open={mcpOpen}
        onClose={() => setMcpOpen(false)}
        authReady={authReady}
        authKey={libraryAuthKey}
        workspace={workspaceContext}
        activeSceneId={activeSceneId}
        canvasDocument={canvasDocument}
        prepareCanvasGenerationBatch={prepareCanvasGenerationBatch}
        confirmCanvasGeneration={confirmCanvasGeneration}
        settleCanvasGeneration={settleCanvasGeneration}
        discardCanvasGeneration={discardCanvasGeneration}
      /></Suspense>}
      {/* 폴더 창이 떠 있는 동안 뒤 화면(사이드바·본문)은 inert — 위 bodyInert(캔버스 폴더 창에서 생성물을 끄는 동안만 푼다. React 18 타입에 inert 가 없어 spread 로 넘긴다). */}
      <div className="body" {...(bodyInert ? { inert: "" } : {})}>
        {editOpen ? (
          <Suspense fallback={null}>
            <EditTab
              authKey={libraryAuthKey}
              authReady={authReady}
              workspace={workspaceContext}
              // 위에 뜬 창(관리자·미리보기·정보·비교·코멘트·등급 확인·폴더 창)이 있으면 편집 키는 쉰다.
              keysActive={!adminOpen && !preview && !info && !commentGenId && !compareGens && !videoCompare && !grade.pending && !listPeek}
              flash={flash}
              onOpenCutFolder={openEditFolderWindow}
              reloadSignal={editReloadSignal}
              peekPath={listPeek?.edit ? listPeek.path : null}
              onPeekMarks={setEditMarks}
              onNotices={setEditNotices}
              cardMenuRef={editCardMenuRef}
              resolvePicked={resolvePicked}
              resolveScroll={resolveScroll}
              onPreview={openPreview}
              onCompare={setCompareGens}
              resolve={{
                send: resolveTransfer.sendToResolve, busy: resolveTransfer.busy, pendingCount: resolveTransfer.pendingCount,
                sendTimeline: resolveTransfer.sendTimelineToResolve, timelineBusy: resolveTransfer.timelineBusy,
              }}
              onFolderAction={onFolderAction}
              // 최종 확정(클립 메뉴·목록 단추) — 공유 & 리뷰의 여러 장 등급 처리와 같은 길
              review={{
                canFinalize, apply: (gens, action) => onReviewSelection(gens, action, canFinalize),
                release: (gens) => onReviewSelection(gens, "shared", canFinalize, true),
              }}
              // 풀 카드의 호버 단추(Jay 2026-10-15) — 공유 & 리뷰 격자에 주는 것과 같은 동작. 정보는 라이브러리 선택(여러 장이면 비교)을 보지 않는다
              cardActions={{
                canFinalize, onReview, onPublish, onUnpublish, onFinalize, onUnfinalize, onSetTags, onSetAutoTags,
                autoTagOptions: facets.auto_tags, onOpenComments: openCardComment, onInfo: setInfo,
              }}
            />
          </Suspense>
        ) : canvasAway ? (
          (["away", "taking", "giving", "checking", "syncing"].includes(canvasWriter.mode)) && !canvasOtherTab ? <CanvasWriterStatus /> :
          <div className="canvas-away" role="status">
            <CanvasFloatIcon />
            <span>{t(canvasOtherTab ? CANVAS_OTHER_TAB : "캔버스가 별도 창에 떠 있습니다")}</span>
            {sceneSaveFailing && <span>{t("저장이 막혀 있습니다 — 설정의 [전체 내보내기]로 작업을 받아 두세요")}</span>}
          </div>
        ) : filters.tab === "compose" ? (
          <>
            {showFilters && !sceneCanvasAway && !atCanvasList && (
              <CanvasFolderSidebar
                pageTrash={{ open: pageTrashOpen, count: trashedScenes.length, onToggle: () => { setPageTrashFirst(null); setPageTrashOpen(open => !open); } }}
                filters={filters}
                onChange={patch}
                projects={projects}
                unassignedCount={unassignedCount}
                archivedCount={archivedCount}
                armedFolder={armedFolder}
                generationScope={generationScope}
                onArmFolder={(projectId, path) => {
                  // 폴더 선택 = ① 생성 라벨 무장 ② 그 폴더(하위 포함)로 계보 보드 필터 ③ 활성 씬이면 폴더 보기 창
                  setArmedFolder(path ? { projectId, path } : null);
                  patch({ project_id: projectId, folder_path: path || undefined });
                  setFolderPeek(!!path && !!activeSceneId);
                  if (path && activeSceneId) sceneActionRef.current?.closeVariants(); // 두 창을 겹쳐 두지 않는다
                }}
                onDropToFolder={(projectId, path, genId) => dropOnFolder(genId, projectId, path)}
                onDropToUnassigned={(genId) => dropUnassign(genId)}
                onFolderAction={onFolderAction}
              />
            )}
            {/* 모든 캔버스 목록을 볼 때만 같은 자리에 캔버스 트리(Jay 12-02 '목록 볼 때만') — 칸만 두고 트리는 CanvasList 가 그린다 */}
            {showFilters && atCanvasList && (
              <ResizableSidebar className="sidebar canvas-list-side"><div ref={setCanvasTreeSlot} className="canvas-list-side-slot" /></ResizableSidebar>
            )}
          <main className="main page-trash-host"
            onDragOverCapture={event => {
              if ((event.target as Element).closest(".scene-bar") || !hasSceneTabDrag(event.dataTransfer)) return;
              if (ownsTabList()) { event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = "move"; }
            }}
            onDropCapture={event => {
              if ((event.target as Element).closest(".scene-bar") || !hasSceneTabDrag(event.dataTransfer)) return;
              event.preventDefault(); event.stopPropagation();
              const context = readSceneTabDrag(event.dataTransfer);
              if (context) void attachCanvasScene(context);
            }}>
            {/* 첫 공책 전환 복구 알림 — 공책 켬·본 창에서만 스스로 그린다(components/scene/CanvasRestoreNotice) */}
            <CanvasRestoreNotice />
            {/* 목록 화면에서도 그린다 — 목록 카드 빨간 칩이 입구(Jay 12-18 G2) */}
            {pageTrashOpen && <PageTrashPanel scenes={allScenes} first={pageTrashFirst} onClose={() => { setPageTrashOpen(false); setPageTrashFirst(null); }}
              onRestore={restorePages} onDelete={deletePagesForever} />}
            {/* 구성탭에도 라이브러리 툴바 — 타입/컬러/태그/공유/코멘트 필터(노드 dim) +
                fill(블랙바↔꽉채우기) + scale(보드 확대)을 히스토리 보드에 그대로 적용. */}
            {(!sceneCanvasAway || !fixedCanvasScene) && <LibraryToolbar
              canvasView={fixedCanvasScene ? undefined : { list: atCanvasList, away: sceneCanvasAway, count: scenes.length, scale: canvasListScale, onScale: setCanvasListScale, sizeOff: canvasListView === "list" }}
              canvasCards={{ shape: canvasCardShape, onShape: setCanvasCardShape, scale: canvasCardScale, onScale: setCanvasCardScale }}
              typeFilter={typeFilter}
              onTypeFilter={setTypeFilter}
              scale={scale}
              onScale={setScale}
              fill={fill}
              onToggleFill={() => setFill((v) => !v)}
              layout={layout}
              onLayout={setLayout}
              groupByDate={groupByDate}
              onToggleGroupByDate={() => setGroupByDate((v) => !v)}
              filtersOpen={showFilters}
              onToggleFilters={() => setShowFilters((v) => !v)}
              // 씬(캔버스) 활성 시 boardStats 는 히스토리 보드 것(0으로 방치)이라 못 쓴다 —
              // SceneBoard 가 생성카드 안 생성물(변형 전부) 중 타입 필터 통과 수를 보고한다.
              count={activeScene ? sceneTypeCount : boardStats.count}
              grayOn={grayOn}
              onToggleGray={toggleGray}
              loading={loading}
              failedCount={failedCount}
              onClearFailed={clearFailed}
              // 씬 캔버스 단추 창의 Hide failed(라이브러리와 같은 값 — 캔버스에서는 실패 노드를 흐리게)
              hideFailed={hideFailed}
              onToggleHideFailed={toggleHideFailed}
              colorDots={COLOR_DOTS}
              colorFilter={colorFilter}
              onToggleColor={toggleColorFilter}
              sharedOnly={sharedOnly}
              reviewFilter={reviewFilter}
              onReviewFilter={setReviewFilter}
              onToggleShared={() => setSharedOnly((v) => !v)}
              commentOnly={commentOnly}
              onToggleComment={() => setCommentOnly((v) => !v)}
              finalOnly={finalOnly}
              onToggleFinal={() => setFinalOnly((v) => !v)}
              hasUnread={hasAnyUnread}
              tags={facets.tags}
              tagFilter={tagFilter}
              onSelectTag={selectTagFilter}
              onDeleteTag={deleteTagEverywhere}
              onClearTags={clearTagFilter}
              tagPanelOpen={tagPanelOpen && !folderPeek && !variantOpen} // 창이 열려 있으면 창 툴바만 태그 패널을 띄운다(중복 방지)
              onToggleTagPanel={toggleTagPanel}
              zoomValue={boardStats.zoomPct / 100}
              onZoomValue={(v) => boardControl.current?.zoomTo(v)}
              // 씬(캔버스) 활성 시 슬라이더(히스토리 보드 배선이라 무동작)를 뺀다 — 캔버스 줌은 네비게이터 위 막대(SceneMinimap, Jay 2026-10-30)
              sceneCanvas={!!activeScene}
              boardMode
              showFilterToggle
            />}
            <SceneBar
              scenes={fixedCanvasScene ? scenes.filter(scene => scene.id === fixedCanvasScene.sceneId) : scenes}
              fixedScene={!!fixedCanvasScene}
              listView={fixedCanvasScene ? undefined : { on: atCanvasList, onChange: changeCanvasView }}
              detachedIds={detachedIds}
              onFocusScene={sceneId => bringSceneForward(canvasSceneTarget(sceneId))}
              onDetachScene={isSceneWindow() ? undefined : detachCanvasScene}
              onAttachScene={isSceneCoordinator() && ownsTabList() ? attachCanvasScene : undefined}
              activeId={activeSceneId}
              workspaceContext={workspaceContext}
              // 씬 전환 직전 flush 는 selectScene(모든 전환의 단일 관문) 내부에서 중앙 처리된다.
              //  여기서는 그 관문을 감싸 '지정된 워크스페이스로 함께 전환'만 덧붙인다.
              onSelect={selectSceneWithWorkspace}
              onReorder={(move: SceneMove) => reorderScenes(move)}
              onTabFolder={fixedCanvasScene ? undefined : changeTabFolder}
              onAssignWorkspace={(sceneId: string, workspace: SceneWorkspace | null) =>
                setSceneWorkspace(sceneId, workspace)
              }
              onAdd={addScene}
              onRename={renameScene}
              onDelete={removeSceneById}
              onWheelTab={wheelTabToWindow}
              tabActions={fixedCanvasScene ? ["export", "find"] : hubHasFeature("scene_keep_v1") ? ["keep", "keeps", "import", "export", "find"] : ["import", "export", "find"]}
              onTabAction={runTabAction}
              backupOnly={fixedCanvasScene ? 0 : backupOnly}
              onImportBackup={importBackupScenes}
              saveFailing={sceneSaveFailing}
              backupSkippedIds={sceneBackupSkippedIds}
              onExportAll={exportAllScenes}
              onDropFile={fixedCanvasScene ? undefined : (file) => void openRecipeFromFile(file)}
            />
            {atCanvasList ? <CanvasList key={libraryAuthKey}
              scenes={scenes} activeId={activeSceneId} detachedIds={detachedIds}
              canEdit={id => ownsScene(canvasSceneTarget(id)) && scenes.some(scene => scene.id === id)}
              canAdd={ownsTabList} onOpen={selectSceneWithWorkspace} onAdd={addScene} onRename={renameScene}
              onDelete={removeSceneById} onAssignWorkspace={setSceneWorkspace} onDetach={detachCanvasScene}
              onAction={runTabAction} allowKeep={hubHasFeature("scene_keep_v1")}
              onTabFolder={fixedCanvasScene ? undefined : changeTabFolder} treeSlot={showFilters ? canvasTreeSlot : null}
              openFolder={canvasListFolder} onOpenFolder={openCanvasListFolder} cardScale={canvasListScale}
              view={canvasListView} onViewChange={setCanvasListView}
              trashCounts={trashCounts} onOpenTrash={id => { setPageTrashFirst(id); setPageTrashOpen(true); }} /> : sceneCanvasAway ? (
              <div className="canvas-away" role="status"><CanvasFloatIcon />
                <span>{t("캔버스가 다른 창에 열려 있습니다 — 탭을 누르면 그 창으로 이동합니다")}</span>
              </div>
            ) : activeScene ? (
              <SceneBoardBoundary fallback={
                <div role="status" style={{ flex: 1, display: "grid", placeContent: "center", gap: 12 }}>
                  <span>{t("캔버스를 불러오지 못했습니다.")}</span>
                  <button type="button" onClick={() => window.location.reload()}>{t("새로고침")}</button>
                </div>
              }>
              <Suspense fallback={<CanvasLoading label={t("캔버스를 불러오는 중")} />}>
              <SceneBoard
                memoAuthor={hubAccount?.name}
                workspaceContext={workspaceContext}
                comfyDocument={canvasDocument}
                authKey={libraryAuthKey}
                authReady={authReady}
                scene={activeScene}
                pageScenes={scenes}
                onOpenScene={selectSceneWithWorkspace}
                onPageScenesChanged={refreshSceneById}
                onRenamePage={renameScene}
                onDeletePage={id => { void removeSceneById(id); }}
                      onChange={(snapshot): CanvasWriteReceipt => writeBoardSnapshot(canvasTarget(activeScene.id), snapshot)}
                // Ctrl+K 로 프롬프트 숨김 시 멀티선택 액션바를 캔버스 상단 중앙(씬 패널·미니맵 줄)에 얹는다.
                topCenterOverlay={!promptVisible ? selectionBar : undefined}
                onSaveScene={handleSaveScene}
                onLoadSceneFile={fixedCanvasScene ? undefined : handleLoadSceneFile}
                onKeepScene={!fixedCanvasScene && hubHasFeature("scene_keep_v1") ? camera => {
                  if (!activeScene || !canWriteKeepScene()) return;
                  if (hasPageCards(activeScene)) { flash(t(PAGE_EXPORT_MESSAGE)); return; }
                  setKeepDialog({ scope: getAccountNamespace(), authKey: libraryAuthKey, sceneId: activeScene.id, name: activeScene.name,
                    projectId: defaultSceneKeepProject(activeScene, projects, filters.project_id)?.id ?? "", workspace: activeScene.workspace ?? null, selectedProjectId: filters.project_id, camera });
                } : undefined}
                onOpenSceneKeeps={!fixedCanvasScene && hubHasFeature("scene_keep_v1") ? () => setKeepWindow({ scope: getAccountNamespace(), authKey: libraryAuthKey }) : undefined}
                onLocalRefsAdded={relinkSceneRefsNow}
                onFindRefs={findSceneRefs}
                ioRequest={validIoRequest}
                onIoRequestDone={clearIoRequest}
                onBindingChange={setSceneBinding}
                // 세션 중 씬 전환했다 돌아와도 복원되게 카메라도 저장.
                onCameraChange={(camera, target) => canvasDocument.commit(target, { type: "recordCamera", camera }).queued}
                resolveSelection={
                  resolveSceneSelection?.sceneId === activeScene.id &&
                  resolveSceneSelection.followEnabled === resolveSelectionFollow
                    ? resolveSceneSelection
                    : null
                }
                onResolvePopupChange={onResolvePopupChange}
                onResolveSelectionConsumed={(nonce) =>
                  setResolveSceneSelection((current) =>
                    current?.nonce === nonce ? null : current,
                  )
                }
                onPreview={openPreview}
                onInfo={setInfo}
                onOpenFolder={openCanvasFolder}
                onItemMenu={openCanvasGenMenu}
                onRegenerate={askSceneRegenerate}
                onPublish={onPublish}
                onUnpublish={onUnpublish}
                onFinalize={onFinalize}
                onUnfinalize={onUnfinalize}
                onReview={onReview}
                canFinalize={canFinalize}
                projects={projects}
                onVariantShare={boardShare}
                onVariantDownload={bulkDownload}
                onVariantCompare={setCompareGens}
                onSelectionCompare={setSceneCompareMedia}
                onVariantAssign={boardAssign}
                variantResolve={{
                  send: resolveTransfer.sendToResolve,
                  retry: resolveTransfer.retryable ? resolveTransfer.retryPreparedTransfer : null,
                  retryProjectName: resolveTransfer.retryable?.target.project_name || "",
                  busy: resolveTransfer.busy,
                  pendingCount: resolveTransfer.pendingCount,
                }}
                variantDraft={{
                  finish: finishDraft,
                  busy: draftBusy,
                  contextKey: draftContextKey,
                  revision: draftRequests.revision,
                }}
                onVariantDelete={deleteReturningIds}
                onSelectionGens={setSceneSelGens}
                actionRef={sceneActionRef}
                screenRef={sceneScreenRef}
                onGenerateCard={(cardId, batch, assignment) =>
                  spotlightPromptRef.current?.submit(batch, assignment, {
                    sceneId: activeScene.id,
                    cardId,
                  })
                }
                onCanvasRecoveryCandidates={() =>
                  api.canvasGenerationCandidates(50).then((result) => result.items)
                }
                onCanvasRecoveryClaim={(generationId, sceneId, cardId) =>
                  api.claimCanvasGenerationCandidate(generationId, sceneId, cardId).then(() => undefined)
                }
                onCanvasCardHistory={(sceneId, scope, cursor) => api.cardGenerationHistory(sceneId, scope, cursor)}
                // 지금 열려 있는 캔버스는 목록에 반드시 있다 — 없으면 로컬을 제대로 못 읽은 것이니
                // 판정을 접는다(코덱스 P1: 읽기 실패를 '전부 떨어짐'으로 바꾸면 멀쩡한 생성물이
                // 전부 미아로 보인다).
                readLocalScenes={() => {
                  const list = listScenes(null);
                  return list.some((item) => item.id === activeScene.id) ? list : null;
                }}
                onLoadGenerations={(ids) =>
                  api.getGenerationsBatch(ids).then((batch) => batch.items)
                }
                onRenderCards={generateCards}
                onRenderCardRuns={generateCardRuns}
                getGenerationFallbackModel={() => spotlightPromptRef.current?.currentModel() ?? null}
                onComfyRunningChange={setComfyRunning}
                grayOn={grayOn}
                fill={fill}
                cardShape={canvasCardShape}
                cardScale={canvasCardScale}
                typeFilter={typeFilter}
                onTypeCount={setSceneTypeCount}
                colorFilter={colorFilter}
                tagFilter={tagFilter}
                sharedOnly={sharedOnly}
                reviewFilter={reviewFilter}
                resolveKeys={resolveKeys}
                commentOnly={commentOnly}
                finalOnly={finalOnly}
                hideFailed={hideFailed}
                // 사이드바에서 폴더를 선택(project_id+folder_path)했을 때만 그 폴더 밖 카드를 딤.
                // 프로젝트/라이브러리 선택(folder_path 없음)이면 null → 딤 해제. (memo=folderSel)
                folderSel={folderSel}
                onSetTags={onSetTags}
                onSetAutoTags={onSetAutoTags}
                autoTagOptions={facets.auto_tags}
                onWorkspaceCommand={onCanvasWorkspaceCommand}
                onOpenComments={openCardComment}
                // '생성 결과' 창 — 라이브러리와 같은 보기 설정·툴바(건수만 그 창의 것으로). 공간 필터·실패 정리는 목록의 것이라 뺀다.
                libraryView={{ scale, layout, groupByDate, masonry }}
                renderVariantToolbar={(count) =>
                  cloneElement(libraryToolbar, {
                    count, countMore: false, loading: false, workspaceFilter: undefined, failedCount: 0, showFilterToggle: false,
                  })
                }
                onVariantGradeStep={(gens, mode) => grade.requestGradeStep(gens, mode)}
                escBlocked={info !== null}
              />
              </Suspense>
              </SceneBoardBoundary>
            ) : (
            <Suspense fallback={null}>
            <HistoryBoard
              focusId={boardFocusId}
              reloadSignal={boardSignal}
              arrangeSignal={boardArrange}
              onPreview={openPreview}
              onInfo={setInfo}
              onRegenerate={askRegenerate}
              onPublish={onPublish}
              onUnpublish={onUnpublish}
              onFinalize={onFinalize}
              onUnfinalize={onUnfinalize}
              onReview={onReview}
              canFinalize={canFinalize}
              onSelectionChange={setBoardSelected}
              onStats={setBoardStats}
              controlRef={boardControl}
              fill={fill}
              scale={1}
              typeFilter={typeFilter}
              colorFilter={colorFilter}
              tagFilter={tagFilter}
              sharedOnly={sharedOnly}
              reviewFilter={reviewFilter}
              resolveKeys={resolveKeys}
              commentOnly={commentOnly}
              finalOnly={finalOnly}
            />
            </Suspense>
            )}
          </main>
          </>
        ) : (
          <>
            {showFilters && (
              <FilterSidebar
                onOpenFolderTab={openLibraryFolderTab}
                facets={facets}
                filters={filters}
                onChange={(p) => {
                  pushLocationRef.current = true; // 사이드바를 눌러 자리를 바꾸는 것은 명시적 이동 — 기록 한 칸(폴더 줄의 onFilter→onArmFolder 둘이 와도 한 칸)
                  patch(p);
                }}
                creatorWorkspaceFilter={genQuery}
                creatorQueryReady={authReady && workspaceQueryReady}
                creatorContextKey={libraryAuthKey}
                colorDots={COLOR_DOTS}
                colorFilter={colorFilter}
                onToggleColor={toggleColorFilter}
                finalOnly={finalOnly}
                onToggleFinal={() => setFinalOnly((v) => !v)}
                grayOn={grayOn}
                onToggleGray={toggleGray}
                armedAutoTags={filterAutoTags}
                onToggleAutoTag={toggleAutoTag}
                viewedFolder={resolveLibrary.viewedFolder}
                onAddAutoTag={addAutoTag}
                onDeleteAutoTag={removeAutoTag}
                workspaceChips={filters.tab === "team" ? [] : workspaceChips}
                onToggleWorkspaceChip={toggleWorkspaceChip}
                onRemoveWorkspaceChip={removeWorkspaceChip}
                armedFolder={armedFolder}
                generationScope={generationScope}
                onArmFolder={(projectId, path) => {
                  // 폴더 선택 = ① 생성 라벨 무장 ② 그 폴더(하위 포함)로 라이브러리 필터 — 명시적 이동(기록 한 칸)
                  pushLocationRef.current = true;
                  setArmedFolder(path ? { projectId, path } : null);
                  patch({ project_id: projectId, folder_path: path || undefined });
                }}
                onDropToFolder={(projectId, path, genId) =>
                  dropOnFolder(genId, projectId, path)
                }
                onDropToUnassigned={(genId) => dropUnassign(genId)}
                onFolderAction={onFolderAction}
                onCreatorChanged={reload}
                projects={projects}
                unassignedCount={unassignedCount}
                archivedCount={archivedCount}
              />
            )}
            {/* staleList = 폴더 창을 닫은 직후 옛 첫 쪽을 먼저 보이는 중 — 새 목록이 올 때까지 조작을 막는다(낡은 카드에 삭제·공유가 걸리지 않게) */}
            <main className="main" aria-busy={listLocked || undefined} {...(listLocked ? { inert: "" } : {})}>
              {/* 폴더 창이 떠 있으면 툴바·격자는 창에 그린다(하나뿐인 격자) — 뒤 목록 자리는 닫을 때까지 비워 둔다.
                  도구 줄 자리에는 **눌리지 않는 사본**을 남긴다 — 창을 열 때 도구 줄이 사라져 뒤 화면이 위로 당겨지지 않고, 모아보기처럼
                  뒤가 그대로 흐려 보이게(Jay 2026-10-13). 뒤 화면은 통째로 inert 다(behindInert) — 사본은 그림일 뿐이다: 창 밖에 뜨는
                  태그 패널은 창의 툴바만 그린다. 사본을 먼저 그리므로 창의 툴바가 뒤에 온다(둘은 같은 값을 받는다 — 전환 단추만 사본에). */}
              {listPeek ? (
                <div className="lib-toolbar-behind" aria-hidden="true">
                  {cloneElement(libraryToolbar, { folderCards: cutToggle, tagPanelOpen: false })}
                </div>
              ) : (
                libraryToolbar
              )}
              <FolderTabs label={storedTab === "team" ? "공유 & 리뷰 폴더 탭" : "워크스페이스 폴더 탭"}
                tabs={libraryTabs.tabs.map((tab) => ({ id: tab.id, view: {
                  dir: tab.view.filters.folder_path || "",
                  project: projects.find((project) => project.id === tab.view.filters.project_id)?.name || tab.view.projectName || "",
                  name: tab.view.filters.deleted_only ? t("휴지통") : tab.view.filters.project_id === "none" ? t("미분류") : undefined,
                } }))}
                active={libraryTabs.active} onSelect={selectLibraryTab} onClose={closeLibraryTab} onReorder={libraryTabs.reorder} />
              {/* 묶음 보기 — 격자 자리에 컷 카드. 폴더 창이 떠 있어도 뒤에 그대로 둔다(body 가 inert 라 눌리지 않는다). */}
              {cutCards ? (
                <FolderCardGrid
                  folders={cutCards.folders} scale={scale} fill={fill} layout={layout} onEnter={enterFolderCard} onOpen={openFolderCard}
                  onOpenTab={(folder) => { if (cutScope) openLibraryFolderTab(cutScope.projectId, folder.path); }}
                  onPrefetch={prefetchFolderCard}
                  table={groupByDate} onPreview={openPreview} // 리스트 단추 한 번 더(낱장 목록의 '날짜별 구분' 자리) = 표 · 컷 줄의 생성물 띠 = 크게 보기
                  placeKey={hereKey} // 두 번 누름의 둘째가 들어간 화면에 닿는 것을 버린다(조작 규칙 61)
                  top={!cutScope?.parent} selected={cutSel} onSelect={setCutSel}
                  onInfo={(folder, x, y) => {
                    if (cutScope) setCutInfo({ projectId: cutScope.projectId, folder, x, y, ctx: listPeekCtx });
                  }}
                  // 컷 두 번 클릭 = 모아보기(Jay 2026-10-13 낮) — 막대의 단추와 같은 창. 묶음의 알약(linked)은 이번만 연결로(Jay 2026-11-09)
                  onReel={(paths, linked) => setCutReel({ paths, ctx: listPeekCtx, mode: linked ? "linked" : undefined })}
                  outside={cutCards.own_count} onShowAll={() => setCutView(false)}
                />
              ) : listPeek ? null : cutPending ? (
                // 묶음 응답 전 — 낱장을 잠깐 보이지 않는다(③). 안내는 오래 걸릴 때만(0.3초 뒤 — 빨리 오면 글자가 번쩍이지 않게, 70회차)
                <div className="grid-wrap" aria-busy="true"><div className="empty grid-wait" role="status">{t("불러오는 중")}</div></div>
              ) : !workspaceQueryReady ? (
                <div className="grid-wrap"><div className="empty" role="status">
                  <p>{t("워크스페이스를 확인한 뒤 공유물을 표시합니다.")}</p>
                  <button className="settings-action" onClick={() => workspaceFollow?.onChange("all")}>
                    {t("전체 보기")}
                  </button>
                </div></div>
              ) : thumbnailGrid}
            </main>
          </>
        )}
      </div>
      {/* Ask Agent 옆 칸 — 화면 오른쪽에 붙고 앱(.app.agent-open)은 그만큼 좁아진다(agent-chat.css). .body 밖이라 폴더 창의 inert 에 들지 않는다 */}
      {agentPanel}

      {/* Ctrl+K 로 프롬프트를 숨겨도 멀티선택 액션바는 유지. 캔버스(활성 씬)에선 SceneBoard 가 상단 중앙에 얹으므로 여기선 제외하고,
          그 외(라이브러리 등)에서는 **화면 아래 가운데**(프롬프트가 있던 자리 — Jay 2026-10-13 "밑으로", 전엔 상단바 아래)에 띄운다.
          프롬프트를 숨기면 그 안의 오류 문구도 같이 숨으므로(왜 생성이 안 되는지 알 수 없게 된다 — 레퍼런스 번호 오류 등) 같은 묶음의
          위 칸에 대신 띄운다 — 둘을 한 세로 묶음에 두어 서로 겹치지 않는다(Codex 설계 검토). 오류가 풀리면 저절로 사라진다.
          편집 탭에는 프롬프트도 선택 막대도 없다(편집 탭 병합). */}
      {!promptVisible && !atCanvasList && !editOpen && !canvasAway && !sceneCanvasAway && (promptError || (selectionBar && !listPeek && !(filters.tab === "compose" && !!activeScene))) && (
        <div className="dock-float">
          {promptError && (
            <div className="sl-error-float" role="status">
              {promptError}
            </div>
          )}
          {selectionBar && !listPeek && !(filters.tab === "compose" && !!activeScene) && (
            <div className="selbar-bottom-float">{selectionBar}</div>
          )}
        </div>
      )}
      {/* 프롬프트 입력바 — 구성탭에서도 표시. Ctrl/⌘+K 로 표시/숨김 토글(display 토글로 입력 상태 보존).
          숨김은 SpotlightPrompt 안에서 처리한다 — 여기서 도크를 통째로 감추면 상태줄(● Host/연결됨)까지
          같이 사라진다. 상태줄은 숨겨도 화면 우측 하단에 남아 있어야 한다(Jay 2026-09-15). */}
      <div>
        <SpotlightPrompt
          ref={spotlightPromptRef}
          visible={promptVisible && !atCanvasList && !editOpen && !canvasAway && !sceneCanvasAway}
          onTogglePrompt={editOpen || atCanvasList || canvasAway || sceneCanvasAway ? undefined : () => setPromptVisible(!promptVisible)}
          // 폴더 창(캔버스·목록 탭)이 뜬 동안 상태 줄은 키보드로도 닿지 않는다 — 마우스는 app-shell.css 가 막는다(규칙 16)
          statusInert={peekOpen}
          expanded={composerExpanded || sceneMode}
          onToggleExpand={toggleComposerExpanded}
          onPreview={openPreview}
          trayBinding={trayBinding}
          inCompose={filters.tab === "compose"}
          onTrayBindingRefsChange={setSceneCardRefs}
          onTrayBindingPromptChange={setSceneCardPrompt}
          onTrayBindingPromptBlur={() => { if (activeScene) flushScenePending(activeScene.id); }}
          count={batchCount}
          onCountChange={setBatchCount}
          canvasTarget={
            activeScene && sceneBinding && !canvasPeek
              ? { sceneId: activeScene.id, cardId: sceneBinding.cardId }
              : null
          }
          prepareCanvasGeneration={prepareCanvasGeneration}
          confirmCanvasGeneration={confirmCanvasGeneration}
          settleCanvasGeneration={settleCanvasGeneration}
          discardCanvasGeneration={discardCanvasGeneration}
          onCanvasBatchCreated={(created) => {
            mergeFacetTags(created.flatMap((item) => item.tags || []));
            flash(`생성 잡 ${created.length}개를 시작했습니다.`);
            void reload();
            bumpBoard();
          }}
          armedAutoTags={[...armedAutoTags]}
          armedFolder={armedFolder}
          activeProjectId={
            generationScope.project_id && generationScope.project_id !== "none"
              ? generationScope.project_id
              : undefined
          }
          workspace={workspaceContext}
          // 폴더 창(목록 탭·캔버스)이 떠 있으면 선택 막대는 창 바닥에만 그린다 — 같은 막대가 두 곳에 뜨거나, 캔버스 폴더 창 아래에 뒤 캔버스
          //  카드의 막대가 겹쳐 뜨지 않게(Jay 2026-10-22)
          topSlot={promptVisible && !listPeek && !canvasPeek ? selectionBar : undefined}
          onErrorChange={setPromptError}
          onCreated={onPromptCreated}
          reload={reload}
        />
      </div>
      <McpScreenNotice {...externalScreen} />
      {grade.pending && (
        <GradeStepModal
          pending={grade.pending}
          busy={grade.busy}
          onConfirm={grade.confirm}
          onCancel={grade.cancel}
        />
      )}
      {listPeek &&
        renderFolderPeek(
          listPeek.projectName ? `${listPeek.projectName} / ${listPeek.path}` : listPeek.path,
          listPeek.path,
          closeFolderWindow,
        )}
      {/* 캔버스의 폴더 창 — 목록 탭의 창처럼 본문(.body) 밖에 그린다. 전엔 main 안이라 뒤 화면을 잠글 수 없었다(위 behindInert).
          창과 막은 fixed 라 화면의 자리·쌓임은 그대로다. */}
      {canvasPeek && folderSel &&
        renderFolderPeek(
          `${projects.find((p) => p.id === folderSel.projectId)?.name ?? ""} / ${folderSel.path}`,
          folderSel.path,
          () => setFolderPeek(false),
        )}
      {keepDialog && keepDialog.authKey === libraryAuthKey && keepDialog.scope === getAccountNamespace() && <SceneKeepDialog
        key={keepDialog.sceneId} scope={keepDialog.scope} name={keepDialog.name} projectId={keepDialog.projectId} projects={projects} workspace={keepDialog.workspace} selectedProjectId={keepDialog.selectedProjectId}
        onClose={() => setKeepDialog(null)}
        capture={(name, project) => {
          assertSceneKeepScope(keepDialog.scope);
          if (!canWriteKeepScene() || sceneActionRef.current?.sceneId !== keepDialog.sceneId) throw new Error("보관할 캔버스를 다시 열어 주세요.");
          flushScenePending(keepDialog.sceneId);
          const scene = listScenes(null).find(item => item.id === keepDialog.sceneId);
          if (!scene) throw new Error(t("캔버스를 찾을 수 없습니다."));
          return { ...captureSceneKeep(scene, name, keepDialog.camera()), project_id: project?.id ?? "", project_name: project?.name ?? null };
        }}
        onSaved={(name, missing) => {
          assertSceneKeepScope(keepDialog.scope);
          if (canWriteKeepScene() && listScenes(null).find(item => item.id === keepDialog.sceneId)?.name !== name) renameScene(keepDialog.sceneId, name);
          flash(`보관했습니다.${missing ? ` 생성 결과 ${missing}개는 정보를 찾지 못했습니다.` : ""}`);
        }}
      />}
      {keepWindow && keepWindow.authKey === libraryAuthKey && keepWindow.scope === getAccountNamespace() && <SceneKeepWindow
        scope={keepWindow.scope} projects={projects} onClose={() => setKeepWindow(null)} onOpen={handleOpenSceneKeep}
      />}
      <AppOverlays
        account={account}
        adminOpen={adminOpen}
        localHub={!authConfig?.auth_enabled}
        commentGenId={commentGenId}
        commentLabel={commentLabel}
        commentGen={commentEditGen}
        commentDraw={commentDraw}
        commentDrawText={commentDrawText}
        onCommentEditDraw={commentEditGen && cardCommentOpensDrawing(commentEditGen) ? (text) => {
          setCommentDrawText(text);
          setCommentDraw(commentEditGen);
          return true;
        } : undefined}
        compareGens={compareGens}
        compareFromEdit={compareFromEdit}
        info={info}
        myId={account?.creator_uid || "me"}
        preview={preview}
        projects={projects}
        syncTick={syncTick + commentReread}
        toast={typeof toast === "string" && toast === tGlobal("강제로 넘겨받았습니다\n다른 브라우저의 마지막 편집은 그 브라우저를 다시 열 때 [옛 창] 탭으로 들어옵니다") ? <span className="toast--canvas-forced">{toast}</span> : toast}
        onAdminClose={() => {
          closeOverlay(); // 히스토리 뒤로 → 관리자 창 닫힘 반영
          reload(); // 등급·프로젝트 변경이 라이브러리/필터에 반영되게
        }}
        onCloseOverlay={closeOverlay}
        onCommentClose={() => setCommentGenId(null)}
        onCommentDrawClose={() => {
          setCommentDraw(null);
          setCommentReread((n) => n + 1); // 떠 있던 작은 창으로 돌아와 목록을 새로 읽는다
        }}
        onCompareClose={() => { setCompareGens(null); setCompareFromEdit(false); }}
        onHistoryChanged={() => dispatchAppEvent(APP_EVENTS.teamCommentsChanged)}
        onInfoClose={() => setInfo(null)}
        onInfoOpenInBoard={(g) => {
          setInfo(null);
          onOpenInBoard(g);
        }}
        onInfoOpenCanvas={(g) => {
          setInfo(null);
          onShowHistory(g);
        }}
        onInfoOpenComfyCanvas={(g, workflow) => {
          if (canvasIsElsewhere()) throw new Error("캔버스가 다른 창에 열려 있습니다 — 그 창을 닫은 뒤 다시 열어 주세요");
          const snapshot = buildComfyRunScene(g, workflow), opened = importSceneSnapshot(snapshot, undefined, true); // 닫으면 보던 캔버스로(Jay 12-02)
          if (!opened) throw new Error("Comfy 카드를 가져오지 못했습니다 — 캔버스 저장 상태를 확인하세요");
          // 캔버스로 가자마자 그 Comfy 카드 안(워크플로 보기)으로(Jay 12-01) — 워크플로가 없으면(못 읽은 공개본) 밖에 둔다
          if (workflow && snapshot.cards[0]) requestComfyInside(opened.id, snapshot.cards[0].id);
          setCanvasListOpen(false); // 목록 화면이 열려 있었으면 판으로(탭 고르기와 같게 — 안 닫으면 목록이 그대로 보였다)
          setInfo(null);
          setSceneBinding(null);
          setSceneSelGens([]);
          navTab("compose");
        }}
        onRecoveryRequeue={onRecoveryRequeue}
        onOpenInBoardFromPreview={onOpenInBoardFromPreview}
        onPreview={openPreview}
        // 크게 보기 Ctrl 카드 단추(시안 ⑩) — 격자 카드와 같은 동작. 정보는 라이브러리 선택(여러 장이면 비교)을 보지 않는다
        previewCardActions={{
          canFinalize, onReview, onPublish, onUnpublish, onFinalize, onUnfinalize, onSetTags, onSetAutoTags,
          autoTagOptions: facets.auto_tags, onRegenerate: askRegenerate, onSceneRegenerate: askSceneRegenerate, onImport: askImport,
          onInfo: setInfo, onOpenComments: openCardComment,
          onOpenFolder: openFolderWindow, myCreatorUid: account?.creator_uid ?? null,
        }}
      />
      {/* Resolve 보내기 결과 가운데 확인이 필요한 것 — 알림 바로 아래에 닫을 때까지 남는다(겹이 아니다 — 뒤 화면을 그대로 쓴다).
          편집 탭의 경고(상황이 이어지는 동안)도 같은 줄의 위쪽에 — Jay 2026-10-24 */}
      <ResolveNotices items={[...editNotices, ...resolveTransfer.notices]} onDismiss={resolveTransfer.dismissNotice} />
      {genMenu && <GenerationCardMenu menu={genMenu} onClose={() => setGenMenu(null)} onPreview={openPreview} onInfo={setInfo}
        onResolve={resolveTransfer.sendToResolve} />}
      {apiPause && <AuthPauseBanner action={apiPause === "shared" ? "login" : "reload"} onLeave={leavePause} />}
      {/* 컷 정보(휠 클릭)·모아보기 — 크게 보기(AppOverlays)보다 아래 층. 크게 보기가 떠 있는 동안은 Esc 를 그쪽에 넘긴다. */}
      {cutInfo && cutInfoFolder && cutInfoQuery && (
        <CutInfoPopup
          folder={cutInfoFolder} x={cutInfo.x} y={cutInfo.y} query={cutInfoQuery} savingRep={savingRep} previewOpen={!!preview}
          onClose={() => setCutInfo(null)}
          onOpen={(folder) => { setCutInfo(null); openFolderCard(folder); }} // [폴더 열기] = 그 폴더의 창(컷 카드 우클릭과 같다, 2026-10-13 낮)
          onPreview={openPreview}
          onPickCover={(folder, g) => pickFolderCover(g, { projectId: cutInfo.projectId, path: folder.path })}
        />
      )}
      {cutReelOpen && (
        <CutReel
          // 알약으로 연 창은 이번만 연결(cutReel.mode). 창 안에서 바꾸면 그 값을 저장하고 이번만의 값은 버린다
          folders={cutReelFolders} mode={cutReel?.mode ?? reelMode} previewOpen={!!preview}
          onModeChange={(mode) => { setReelMode(mode); setCutReel((open) => (open?.mode ? { ...open, mode: undefined } : open)); }}
          onClose={() => setCutReel(null)} onPreview={openPreview}
          // [폴더로] = 그 컷 폴더로 이동(사이드바에서 누른 것과 같다 — 기록 한 칸). 창을 먼저 닫는다(컷 정보 창의 [폴더 열기]와 같은 순서)
          onEnter={(folder) => { setCutReel(null); enterFolderCard(folder); }}
        />
      )}
      {/* 지연 로딩 창 — 틀(막·빈 창·Esc 겹)은 연 순간에 서고 본문만 늦게 온다(AppOverlays 의 LazyModalShell). */}
      {videoCompare && <VideoCompareOverlay videos={videoCompare} onClose={() => setVideoCompare(null)} />}
      {/* 부분 수정(브러시 인페인트) — InfoPopup 의 partialEdit 이벤트로 열림.
          onQueued 는 좁은 목록 merge 만 — handlePromptCreated 를 재사용하면 구성 탭
          선택 상태에 따라 무관한 부모가 derived 로 붙는다(코덱스 설계 검토 반영). */}
      {/* 업데이트 진행 덮개 — 설정·알림센터 어느 쪽에서 눌러도 뜬다(포털로 body 에 그린다). */}
      <UpdateProgressOverlay />
      <PartialEditHost
        onCompare={(gens) => { setCompareFromEdit(true); setCompareGens(gens); }}
        canvas={resultCanvas}
        workspace={workspaceContext}
        onQueued={(g) => {
          mergeLocalGenerations(filtersRef, setGens, [g]);
          flash("부분 수정 생성을 시작했습니다.");
          postLibraryChanged();
        }}
      />
      {/* 업스케일 — 크게 보기·선택 단추 줄의 upscale 이벤트로 열림. 목록 merge 는 수정과 같다(좁은 merge 만).
          캔버스 카드에서 열면 결과를 그 카드에 쌓는다 — 캔버스 재생성(onSceneRegenerate)과 같은 자리 표·확인·정산. */}
      <UpscaleHost
        workspace={workspaceContext}
        canvas={resultCanvas}
        onQueued={(g) => {
          mergeLocalGenerations(filtersRef, setGens, [g]);
          flash("업스케일 생성을 시작했습니다 — 결과는 새 카드로 나옵니다.");
          postLibraryChanged();
        }}
      />
    </div>
  );
}
