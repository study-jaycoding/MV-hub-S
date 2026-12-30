import type { MovePreviewSource, MovePreviewSnapshot } from "../../features/canvas/api";
import { unifiedCardBox } from "../../lib/unifiedBoardStore";
import { unifiedPorts, unifiedTargetAt, unifiedEdgesAt } from "../../lib/unifiedBoardGeometry";
import { UnifiedCards } from "./UnifiedCards";
import { useUnifiedBoard, type UnifiedHit, type UnifiedBox } from "../../lib/useUnifiedBoard";
import { useSceneAssetFolderCounts } from "../../lib/useSceneAssetFolderCounts";
import { DRAG_TYPES } from "../../lib/dragTypes";
import { parseSceneFolderDrag } from "../../lib/sceneSet";
import { isSceneTrashed } from "../../lib/sceneTrash";
import { TableCard, TablePlacementPreview, type TableGhost } from "./cards/TableCard";
import { PageCard, PagePlacementPreview } from "./cards/PageCard";
import { ScenePagePath } from "./ScenePagePath";
import { childrenOf, depthOf, entryOf, effectiveParent, hasPageCards, nextPageName, normalizePageCard, PAGE_MAX_DEPTH, PAGE_EXPORT_MESSAGE, PAGE_RELATION_MESSAGE, relationProblem, rootOf } from "../../lib/scenePages";
import { confirmSceneWrite, createScene, listScenes, listPersistedScenes } from "../../lib/scenes";
import { ownsTabList, ownsScene, canvasSceneTarget, currentSceneWindow, requestPageOpen } from "../../lib/popupWindows";
import { StrokeCard } from "./cards/StrokeCard";
import { DrawOverlay } from "./DrawOverlay";
import { SceneStrokeToolbar } from "./SceneStrokeToolbar";
import { useSceneDrawing } from "../../lib/useSceneDrawing";
import { normalizeStrokeCard, strokeGeometry } from "../../lib/sceneStroke";
import type { DrawSettings } from "./SceneToolRail";
import { normalizeTableCard, tableSelectionCells, moveTableCell, tableMinimumSize, tableMeasureSig, tableCellStyle, tableDragSize, type TableAction, type TableSelection } from "../../lib/sceneTable";
import { useSceneTableResize } from "../../lib/useSceneTableResize";
import { SceneToolRail, type SceneRailTool } from "./SceneToolRail";
import { useSceneGroupLabelScale } from "../../lib/useSceneGroupLabelScale";
import { useSceneBadgeScale } from "../../lib/useSceneBadgeScale";
import { MemoCard } from "./cards/MemoCard";
import { MemoPlacementPreview } from "./MemoPlacementPreview";
import { cleanMemoAuthor, memoBackground, memoMeasureSig, normalizeMemoCard } from "../../lib/sceneMemo";
import { SceneHeadToolbar } from "./SceneHeadToolbar";
import { isLockedNote } from "../../lib/sceneHead";
import { SceneObjectToolbar } from "./SceneObjectToolbar";
import { GroupFoldIcon, UngroupIcon, GroupFitIcon, GroupDeleteIcon, LockIcon, SearchIcon } from "../common/ViewIcons";
import { readComfyEnvelope, exportComfyWorkflow } from "../../lib/comfyImportExport";
import { stripComfyEnvelope, isComfyApiWorkflow } from "../../lib/comfyWorkflow";
import { downloadText, type DownloadMode } from "../../lib/download";
import { comfyRoleBindings, comfyPhysicalInputKeys } from "../../lib/comfyWorkflow";
import { useSceneCardRecovery } from "../../lib/useSceneCardRecovery";
import { SceneRecoveryPanel } from "./SceneRecoveryPanel";
import { useSceneCardLibraryActions } from "../../lib/useSceneCardLibraryActions";
import { useConfirmRegenerate } from "../../lib/useConfirmRegenerate";
import { saveSceneComfyToLibrary, takeComfyInside } from "../../lib/sceneComfyLibrary";
import { captureOperationContext, isOperationContextCurrent } from "../../app/operationContext";
// Canvas 씬 보드 — 계보 탭과 동일한 조작감:
//   · 좌드래그(배경)=마퀴 복수선택 · 미들버튼 드래그=화면이동(팬) · 휠=줌
//   · 카드 좌드래그=이동(선택된 것 함께) · 클릭=단일선택 · Ctrl=토글(누적) · Shift=연결 체인선택 · 배경클릭=해제
//   · Delete=선택 삭제(생성물 있으면 휴지통, 빈 카드면 그냥 제거)
// 기능: 에셋 드롭 레퍼런스 카드(S2) · n키 빈 카드+연결선(S3) · 포트 수동 연결/해제(S4).
import { backgroundKeysBlocked, contextMenuCovered, floatHost, pressStartedCovered, useModalFocus } from "../../lib/keyGate";
import { useEscapeClose } from "../../lib/useEscapeClose";
import { ownEntry } from "../../lib/ownEntry";
import { getDevicePixelRatio, subscribeDevicePixelRatio } from "../../lib/devicePixelRatio";
import {
  Fragment,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { CSSProperties, DragEvent as ReactDragEvent, MutableRefObject, ReactNode, SetStateAction } from "react";
import { api } from "../../api";
import type { CanvasDocumentPort, CanvasTarget } from "../../features/canvas/api";
import type { WorkspaceCommandOperation, WorkspaceCommandTarget } from "../../lib/workspaceCommand";
import { boardSpot, inBoardFolder, matchesBoardFilters } from "../../lib/boardFilters";
import type { ReviewAction, ReviewFilter } from "../../lib/generationReview";
import type { SceneScreenHandle } from "../../lib/agentScreenActions";
import type { GradeMode } from "../../lib/gradeStep";
import {
  assetVersionsSnapshot,
  subscribeAssetVersions,
} from "../../lib/assetVersions";
import {
  addFocusRefreshListener,
  assetProjectsFromRefs,
  runAssetVersionRefresh,
} from "../../lib/assetVersionRefresh";
import { APP_EVENTS, ASSET_CHANNEL_MESSAGES, dispatchAppEvent } from "../../lib/appEvents";
import { openAssetBroadcast } from "../../lib/assetBroadcast";
import { toggleDisabledGen } from "../../lib/deactivated";
import {
  sceneRefFingerprint,
  settleComfyRunning,
  shownVariantCount,
  uid,
  variantBadgeCount,
  variantIds,
  type Scene,
  type SceneCard,
  type SceneCardKind,
  type SceneEdge,
  type SceneEdgeRole,
  type ScenePortLane,
  type SceneGroup,
  type SceneRef,
  type SceneSetCfg,
  type SceneSetFolder,
} from "../../lib/scenes";
import {
  canConnect,
  classifyEdges,
  collectListInputs,
  collectRenderGenCardIds,
  collectViewGenItems,
  listResultIds,
  collectViewTexts,
  effectiveTextOf,
  comfyViewMedia,
  computeBridgeEdges,
  buildGenerationExecutionPlan,
  type SceneGenerationRun,
  comfyOutputTexts,
  comfyTextKeys,
  comfyBound,
  comfyInputPorts,
  selectComfyInput,
  comfyPortDelta,
  comfyConnectionReason,
  buildEdgeGeometry,
  edgeSourceOrderKey,
  type EdgeGeometry,
  buildWireTraceGeometry,
  edgeBoxOutside,
  edgeClassName,
  rectOutsideView,
  resolveInputSourceId,
  viewDirectionArrow,
  wireTracePairs,
  freezeLegacyCollectorOrder,
  refLaneOrderIndex,
  resolveEdgeRoles,
  resolvePortEdges,
} from "../../lib/sceneEdges";
import { alignNodes, alignWayOf, arrangeNodes, type AlignWay } from "../../lib/sceneLayout";
import {
  GROUP_HEADER_HEIGHT,
  canvasCardFrame,
  collapsedMemberIds,
  deriveGroupViews,
  followsCanvasCardShape,
  groupRectFromCards,
  liveSceneGroups,
  type CanvasCardShape,
} from "../../lib/sceneDerive";
import { paramAspectRatio } from "../../lib/gridVirtualRows";
import { canvasActionSelection, generationForCard, listReferenceTargets, refMediaSrc, refMediaType, refThumbSrc } from "../../lib/sceneMedia";
import {
  SCENE_GRID as GRID,
  snapSceneGrid,
  shouldStartListReorder,
} from "../../lib/sceneInteractions";
import { immovableSceneCardIds, lockedSceneCardIds, selectableSceneCards, sceneGroupClickSelection, sceneGroupControlTargetIds, sceneGroupDragTargetIds } from "../../lib/sceneGroupSelection";
import { useOutsideDragSelect } from "../../lib/useOutsideDragSelect";
import { getAccountNamespace } from "../../lib/accountScope";
import {
  comfyCardRunning,
  comfyRunningIn,
  comfyRunningScope,
  subscribeComfyRunning,
  getComfyRunningVersion,
} from "../../lib/sceneComfyRunningStore";
import { useSceneGenData } from "../../lib/useSceneGenData";
import { useSceneColorActions } from "../../lib/useSceneColorActions";
import {
  useSceneComfyExecution,
  type SaveComfyOptions,
  type SaveComfyResult,
} from "../../lib/useSceneComfyExecution";
import { getLang, useT } from "../../lib/i18n";
import type { Generation, InfoTarget, PreviewItem, PreviewTarget, Project, WorkspaceContext } from "../../types";
import { normalizeSceneWorkspace } from "../../lib/sceneWorkspace";
import { SceneMinimap, type MinimapBox } from "./SceneMinimap";
import { GpuPrepPill, GpuPrepVeil, firstPrepVeil } from "./GpuPrepPill";
import { createGpuPrepStore } from "../../features/canvas/api";
import { NodeTip } from "./NodeTip";
import { SceneIoButtons, type SceneIoAction } from "./SceneIoButtons";
import { SceneVariantPopup, type VariantDraftControls, type VariantResolveControls } from "./SceneVariantPopup";
import { SceneModelModal } from "./SceneModelModal";
import { SceneComfyModal, ComfyExportDialog } from "./SceneComfyModal";
import { cacheComfyDisplayMetadata, markComfyDisplayMemory, comfyDisplayFor, comfyDisplayMetadataFor, comfyDisplayNotice, comfyDisplayNoticeText, comfyDisplayChoices, subscribeComfyDisplay, comfyDisplayRevision } from '../../lib/comfyDisplayMetadata';
import { ComfyInsideView } from "./ComfyInsideView";
import { COMFY_LAYOUT_FILE_LIMIT, importComfyUILayout, comfyMetadataFor, comfyMetadataScope, subscribeComfyMetadata, comfyMetadataRevision, type ComfyMetadata } from "../../lib/comfyWorkflow";
import { comfyApi, type ComfyMetadataStatus, type ComfyParamCandidate } from "../../lib/comfyApi";
import { comfyMediaAssignment, driveTextParams, sameComfyParamValues } from "../../lib/sceneComfyInputs";
import {
  isRecentlyDone,
  observeStatus,
  subscribeRecentDone,
  getRecentDoneVersion,
} from "../../lib/sceneRecentDoneStore";
import {
  forceRefsAsk,
  getRefServerStatusVersion,
  heldText,
  recheckBrokenRef,
  refHeldInfo,
  recheckPastedRefs,
  refServerStatus,
  sceneAssetTokens,
  sceneRefWorkspaceId,
  subscribeRefServerStatus,
  type RelinkTarget,
} from "../../lib/sceneAssetRelink";
import { copyText, flashMsg } from "../../lib/flash";
import { notifyPeekDropAdded } from "../../lib/peekDragOut";
import { hubHasFeature, KT_RESULT_FEATURE, subscribeHubFeatures } from "../../lib/hubFeatures";
import { reconcileCanvasReferences, useCanvasSession, type CanvasInputCommand, type CanvasGroupResizeHandle, type CanvasWriteReceipt } from "../../features/canvas/api";
import { buildGpuScene, gpuScenePatch, patchGpuSceneCards, patchGpuSceneSelection, buildGpuConnections, flattenPath, cardColor, hexRgba, GpuBoard, GpuMeasure, GpuOverlayCard, SPOT_SCALE, SPOT_LIFT, spotlightPoint, useGpuBoardMode, type GpuSceneInput, type GpuMeasureItem, type GpuMeasureResult } from "../../features/canvas/api";
import { buildHitIndex, refreshHitIndex, updateHitIndex, hitPositionChanges, queryRect, hitTop, isOccluded, createGpuMeasureItem, gpuMeasureSignature, gpuMeasuresWidth, type GpuMeasureContext } from "../../features/canvas/api";
import { isComfyRunning } from "../../lib/sceneComfyRunningStore";
import { buildSceneNodePreview } from "../../lib/sceneKeep";
import { flushSync } from "react-dom";
import { BOARD_KINDS, boardItemSources, buildBoardItem, drawBoardItem, boardHasReadBody, boardRequiresDom, boardMeasureSignature, type BoardBuildContext } from "../../lib/boardCanvasDraw";
import { folderChipLabel } from "../../lib/folderLabel";
import { refTypeLabel } from "../../lib/sceneMedia";
import { STORAGE_KEYS } from "../../lib/storageKeys";
import { useGpuBoard, useUnifiedBoardFlag } from "../../lib/theme";
import { modelAllowed } from "../../lib/modelPolicyCore";
import { currentModelPolicy } from "../../lib/modelPolicy";
import higgsfieldLogo from "../../assets/higgsfield-logo.svg";
import { comfyCardRuntime, projectComfyCard } from "../../lib/comfyRunState";
import { useSceneKeyboardShortcuts } from "../../lib/useSceneKeyboardShortcuts";
import { isSceneTextEntryTarget, sceneEscapeTarget } from "../../lib/sceneKeyboard";
import { SCENE_NODE_CATALOG } from "../../lib/sceneNodeCatalog";
import { SceneNodeIcon } from "./SceneNodeIcon";
import { useSceneDragSession } from "../../lib/useSceneDragSession";
import type { SceneLayerMove, SceneNativeResultDrag } from "../../lib/useSceneCardMove";
import { SCENE_WINDOW_SELECTOR, useSceneViewport, type ScenePageJump } from "../../lib/useSceneViewport";
import { boardShown, readQuickmark, useQuickmarkKeys, writeQuickmark, type QuickmarkNotice } from "../../lib/quickmarks";
import { QuickmarkToast } from "../common/QuickmarkToast";
import { getSceneZoomPct, subscribeSceneZoomPct } from "../../lib/sceneZoomStore";
import type { HubDropItem } from "../../lib/mvhubDrop";
import { nativeDragTraceEnabled, traceNativeDropSegment, registerNativeDropTrace, finishNativeDropTrace,
  traceNativeDropDom, traceNativeDropReactCommit, traceNativeDropReactBegin, clearNativeDropTraces,
  hasNativeDropTrace, needsNativeDropRenderCounts, traceNativeDropObservation, type NativeGenerationDragOptions, type NativeDropTrace } from "../../lib/assetsApi";
import { useSceneClipboardDrop, type SceneHubDropItem } from "../../lib/useSceneClipboardDrop";
import { useSceneCardResize } from "../../lib/useSceneCardResize";
import { isResultNativeDragActive, releaseSceneDragPointer, useSceneCardMove, sceneCardMoveTargets } from "../../lib/useSceneCardMove";
import { nativeDragBrowserSupported, prepareNativeGenerationDrag } from "../assets/exportDrag";
import { useSceneGroupMove } from "../../lib/useSceneGroupMove";
import { useSceneMarqueeSelection } from "../../lib/useSceneMarqueeSelection";
import { sceneMarqueeHits } from "../../lib/marquee";
import {
  type CardHistoryCursor,
  type CardHistoryLink,
} from "../../lib/canvasDetached";
import type { SceneModelCfg } from "../../lib/scenes";
import { canvasHandoffSelection, markCanvasHandoffSelectionUsed, onCanvasMemoryReturn, type CanvasSelection } from "../../lib/popupWindows";
import { collectSceneGenerationCardInput, modelNodeImageRefCount, modelNodeRefSummary, resolveSceneGenerationModel, svgReferenceConflicts, type SceneGenerationAssignment } from "../../lib/sceneGenerationInputs";
import { referenceOverLimit } from "../../lib/spotlightPromptConfig";
import { ViewTimeline, type TimelineClip } from "./ViewTimeline";
import { displayThumb, thumbOf } from "../../lib/media";
import { planAutoConnections } from "../../lib/sceneAutoConnect";
import { OutputCard } from "./cards/OutputCard";
import { ReferenceCard } from "./cards/ReferenceCard";
import { TextCard } from "./cards/TextCard";
import { ktSetInputs, setShotDisplay } from "../../lib/sceneKt";
import { ktCatalogNow, subscribeKtCatalog } from "../../lib/ktApi";
import { SetCard } from "./cards/SetCard";
import { ListCard, InputCount } from "./cards/ListCard";
import { RenderCard, RenderBar } from "./cards/RenderCard";
import { GenerationCard, ResultTagEditor } from "./cards/GenerationCard";
import type { CanvasGenerationTarget } from "../../lib/canvasGenerationRecovery";
import { useGenerationViewsSynced } from "../../lib/useGenerationViewsSynced";
import { ComfyCard } from "./cards/ComfyCard";
import { ModelCard } from "./cards/ModelCard";
import { InputCard } from "./cards/InputCard";
import { HeadCard } from "./cards/HeadCard";
import { KtCard } from "./cards/KtCard";
import { ViewCard } from "./cards/ViewCard";
import { CARD_H, CARD_W, inkOn } from "./sceneColors";
import { SceneColorPalette } from "./SceneColorPalette";
import {
  resolveCardForGeneration,
  resolveSelectionGenerationIds,
  type ResolveOpenPopup,
  type ResolveSceneSelectionTarget,
} from "../../lib/resolveSelection";
import { sceneCullNeedsCommit, sceneCullRect, sceneCullSetChanged, sceneIoPanelLeft, type SceneCullItems, type SceneViewRect } from "../../lib/sceneViewport";
// GPU 판의 카드 몸통 그리기 — gpuScene 에 넘긴다(그쪽이 직접 import 하면 canvas api 를 쓰는 lib 모듈까지 무거워진다)
const BOARD_DRAW = { kinds: BOARD_KINDS, build: buildBoardItem, sources: boardItemSources, draw: drawBoardItem };
const EMPTY_COMFY_METADATA: ComfyMetadata = {};
const NO_FILTER: Set<string> = new Set(); // 스포트라이트가 켜진 동안 결과 노드에 넘기는 빈 필터(같은 값이라 노드를 다시 그리지 않는다)
// 카드 속 그림·영상의 실제 비율(가로÷세로, 열쇠 = 카드 id) — 보기 창 Masonry 가 쓴다. 보드를 다시 열어도 다시 재지 않게 모듈에 둔다
const canvasMediaRatios = new Map<string, number>();
// ── 뷰포트 컬링(가상화) 플래그 — 화면 밖 카드를 렌더에서 빼 메모리·DOM 절감. 단계 롤아웃용. ──
// CULL_ENABLED=false 면 완전 무동작(rAF·setState·ResizeObserver 없음, renderCards===visibleCards).
// Phase 1: 켜되 마진 넉넉(먼 카드만 언마운트) — 문제 시 이 값만 false 로 되돌리면 즉시 원복.
const CULL_ENABLED = true;
// 이미 붙은 카드를 떼는 범위 — 보이는 범위의 몇 배인가(아래 renderCards)
const SCENE_CULL_KEEP_SPAN = 4;
// 점 배경 격자 간격(scene.css 의 22px 와 동일). 카드 이동·크기조절이 이 격자에 스냅된다.
// 카드 최소 크기(격자 배수). 너비는 완료 카드 상단 버튼(S/T/C/ⓘ)이 안 잘리게 넉넉히, 높이는 더 낮게 허용.
const CARD_MIN_W = GRID * 5; // 110
const CARD_MIN_H = GRID * 3; // 66
// 그룹 고정 색 팔레트 — sceneColors.ts 로 이동(HeadCard 와 공용, R2 분할).
// 그룹 멤버 카드를 이 속도(화면 px/ms) 이상으로 경계 밖으로 빼면 '속도 이탈' — 프레임이 카드를 놓아주고
//  그룹에서 빠진다(느리게 빼면 기존처럼 프레임이 늘어나 덮음). 폴더에서 아이콘 확 빼내는 제스처.
const GROUP_EJECT_SPEED = 3.0;
// 입력 포트 세로 위치 — 카드별 '레인 목록'을 카드 세로 중앙에 대칭으로 놓는다(Jay 2026-09-09: 세트 레인이 들어오며
//  -26·0·+26·+52 로 아래로 치우쳤던 것을 생성 카드는 -39·-13·+13·+39 로). 생성 = model·ref·text·set 4레인,
//  comfy = ref(+텍스트 파라미터가 노출돼 있으면 text) 1~2레인. 카드가 짧으면 간격을 줄여 포트가 카드 안에 들어오게.
//  포트(카드 컴포넌트)와 선 끝점(edgeEnds)이 같은 함수·같은 카드를 써야 어긋나지 않는다.
//  ★컴포넌트 밖의 순수 함수로 둔다 — 생성 카드(memo)가 **그릴 때** 이 함수를 불러 포트 자리를 얻는다. 결과가 (lane, card) 만으로
//   정해져야 카드가 바뀔 때만 다시 그려도 낡지 않는다(보드의 상태·ref 를 읽게 만들지 말 것). 여러 레인을 갖는 카드(생성·comfy)는
//   높이를 재지 않는 종류라 card.h(없으면 기본 높이)가 곧 높이다.
const PORT_V_GAP = 26;
const laneSlots = (card: SceneCard): ScenePortLane[] =>
  card.kind === "generation" || card.kind === "kt"
    ? ["model", "ref", "text", "set"]
    : card.kind === "comfy" &&
        comfyTextKeys(card.comfyCfg).size > 0
      ? ["ref", "text"]
      : ["ref"];
const laneDelta = (lane: ScenePortLane, card: SceneCard) => {
  if (card.kind === "comfy" && lane === "set") return comfyPortDelta(card, "$set");
  const slots = laneSlots(card);
  const n = slots.length;
  if (n <= 1) return 0;
  const gap = Math.min(PORT_V_GAP, Math.max(8, ((card.h ?? CARD_H) - 16) / (n - 1)));
  const i = slots.indexOf(lane);
  const idx = i < 0 ? (n - 1) / 2 : i; // 그 카드에 없는 레인은 중앙
  return (idx - (n - 1) / 2) * gap;
};
function displayStrokeCard(card: SceneCard): SceneCard {
  if (card.kind === "stroke") { try { return normalizeStrokeCard(card); } catch { /* 손상 원문은 표시에서만 건너뛰고 저장하지 않는다. */ } }
  return card;
}

// 렌더마다 새로 만들어지는 핸들러 묶음을 '정체성이 안 바뀌는' 묶음으로 바꾼다 — 부르면 늘 **마지막 렌더의 것**이 돈다.
//  memo 카드에 넘기는 함수에 쓴다: 정체성이 그대로라 카드는 다시 그려지지 않고, 마지막 것을 부르므로 낡은 값을 보지 않는다.
//  ★이벤트에서 부르는 함수에만 쓴다. 카드가 **그릴 때** 불러 값을 얻는 함수에 쓰면, 그 함수가 읽는 값이 바뀌어도 카드가 다시
//   그려지지 않아 화면이 낡는다(그런 함수는 위 laneDelta 처럼 순수하게 두거나 값을 직접 넘긴다).
//  키 집합은 호출 자리마다 고정이다. 렌더 중에 ref 에 적는 것은 이 파일의 다른 ref(cardsRef 등)와 같은 방식이다.
function useStableHandlers<T extends Record<string, ((...args: never[]) => unknown) | undefined>>(latest: T): T {
  const ref = useRef(latest);
  ref.current = latest;
  return useMemo(() => {
    const stable: Record<string, unknown> = {};
    for (const key of Object.keys(latest)) {
      stable[key] = (...args: unknown[]) => (ref.current[key] as ((...a: unknown[]) => unknown) | undefined)?.(...args);
    }
    return stable as T;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}
// 편집용 설정자 — 씬을 바꾸는 틈(SceneBoard 의 switchingRef)에는 넣지 않는다. 정체성은 바뀌지 않는다.
// 생성 카드에 넘기는 전역 태그 후보가 없을 때의 빈 목록 — 렌더마다 새 [] 를 만들면 카드(memo)가 매번 다시 그려진다.
const NO_TAG_OPTIONS: string[] = [];
// 여러 장을 고른 끌기의 그리기 상태 — 끌기 하나에 하나(첫 걸음에 조건이 맞으면 만들고, 조건을 잃거나 끝나거나 씬이 바뀌면 버린다).
//  SceneBoard 의 moveOrigins 주석 참고.
interface SceneMoveDraw {
  /** 끄는 카드의 끌기 전 자리 */
  at: Readonly<Record<string, { x: number; y: number }>>;
  /** 끄는 카드의 속(memo 컴포넌트)에 마지막으로 넘긴 카드 */
  inner: Map<string, SceneCard>;
}
// 자리(x·y)만 다른 같은 카드인가 — x·y 를 뺀 **모든** 필드를 얕게 견준다(필드가 생기거나 없어진 것도 다른 것이다).
//  필드를 골라 견주지 않는다: 카드에 새 필드가 생겼을 때 '내용이 바뀌었는데 같다'고 하는 일이 없게.
function sameCardButPlace(a: SceneCard, b: SceneCard, gpuAppearance = false): boolean {
  const before = a as unknown as Record<string, unknown>;
  const after = b as unknown as Record<string, unknown>;
  const has = (card: Record<string, unknown>, key: string) => Object.prototype.hasOwnProperty.call(card, key);
  // 저장 JSON 왕복은 설정·표·획·배열도 복사한다. 하나의 판만 직렬화 값으로 견준다.
  const same = (key: string) => Object.is(before[key], after[key]) || (gpuAppearance
    && typeof before[key] === "object" && typeof after[key] === "object"
    && JSON.stringify(before[key]) === JSON.stringify(after[key]));
  // 놓기 때 연결 참조를 새 배열로 정규화해도 모든 필드가 같으면 GPU 그림·측정은 같다.
  const sameRefs = gpuAppearance && (a.refs === b.refs || ((a.refs?.length ?? 0) === (b.refs?.length ?? 0)
    && (a.refs ?? []).every((ref, i) => {
      const next = b.refs![i];
      return (Object.keys({ ...ref, ...next }) as (keyof SceneRef)[]).every(key => Object.is(ref[key], next[key]));
    })));
  for (const key of Object.keys(before)) {
    if (sameRefs && key === "refs") continue;
    if (key !== "x" && key !== "y" && !((has(after, key) || gpuAppearance) && same(key))) return false;
  }
  for (const key of Object.keys(after)) {
    if (sameRefs && key === "refs") continue;
    if (key !== "x" && key !== "y" && !has(before, key) && !(gpuAppearance && after[key] === undefined)) return false;
  }
  return true;
}
// 끄는 카드의 속에 넘길 카드 — 마지막으로 넘긴 것과 자리만 다르면 그것을 그대로 넘긴다(속이 다시 그려지지 않는다).
//  내용이 바뀌었으면 새 카드를 넘기고 **그것으로 바꿔 쥔다** — 그 뒤의 걸음은 새 내용과 견준다(옛 내용으로 돌아가지 않는다).
function moveInnerCard(draw: SceneMoveDraw, card: SceneCard): SceneCard {
  const held = draw.inner.get(card.id);
  if (held && sameCardButPlace(held, card)) return held;
  draw.inner.set(card.id, card);
  return card;
}
// ── 그 그리기를 켜는 조건(2026-10-11 격리 실측에서 나온 문턱 — SceneBoard 의 moveOrigins 주석) ──
// 끄는 카드가 이만큼은 돼야 한다: 20장은 이득이 없고(1.0배) 레이어만 는다. 40장 약 1.2배 · 80장 1.3~1.4배 · 158장 1.5배.
const MOVE_LAYER_MIN_CARDS = 40;
// 화면 배율이 이 %(툴바에 보이는 반올림 값) 이상이어야 한다: 배율 25% 아래(0.232 와 0.255 사이가 경계)에서는 끄는 동안 카드가
//  흐려진다(끄는 카드 안의 픽셀 21~70% 가 달라짐). 0.255 이상에서는 그림이 같았다 — 여유를 두어 30 으로 한다.
//  반올림한 % 로 재는 까닭: 줌이 바뀐 것을 알리는 저장소(lib/sceneZoomStore)가 이 값이 바뀔 때만 알린다 — 같은 단위로 재야 문턱을
//  넘는 순간을 놓치지 않는다(툴바에 30% 로 보이는 배율 — 약 0.295 부터 — 은 켠다).
//  화면 맞춤(F)의 250ms 전환 동안에는 저장소가 **목표** 배율을 알린다 — 눈에 보이는 중간 배율과 잠시 다를 수 있다.
const MOVE_LAYER_MIN_ZOOM_PCT = 30;
// 모니터 배율(devicePixelRatio)이 1 일 때만 켠다. 실측(2026-10-11, 크롬을 `--force-device-scale-factor` 로 띄움 — CDP 의 배율 흉내는
//  그리는 방식이 달라 믿을 수 없었다): 흐려짐의 문턱(줌 0.233 과 0.257 사이)은 배율 1·1.25·1.5·1.75 에서 같다. 다만 1.25·1.75 는 문턱
//  위에서도 끄는 동안 반 픽셀 어긋남이 남는다(격자 22px × 배율이 정수가 아니다 — 끄는 카드 안의 픽셀 1.5~12%, 놓으면 0). 1.5 는 줌 0.28
//  이상에서 그림이 같았다(고른 158장만 쟀다).
// ponytail: 배율 1 만 허용한다(실측이 가장 두텁다). 1.5 를 넣으려면 이 줄에 더한다 — 배율이 바뀐 것을 듣는 쪽은 그대로 쓰인다.
const moveLayerDprOk = (dpr: number) => dpr === 1;
/** 화면 조건(배율·모니터 배율) — 켤 때와 끄는 동안 같은 함수로 본다. */
function moveLayerScreenOk(zoomPct: number, dpr: number): boolean {
  return zoomPct >= MOVE_LAYER_MIN_ZOOM_PCT && moveLayerDprOk(dpr);
}
/** 캔버스 층이 **지금 실제로 그려지는** 배율(반올림 %). 화면 맞춤(F)은 캔버스를 250ms 에 걸쳐 미끄러뜨리는데
 *  (useSceneViewport.frameRects) 줌 저장소는 누른 순간 이미 목표 배율을 알린다 — 계산된 transform 은 미끄러지는 중의 값을 준다
 *  (브라우저는 늘 matrix(…) 로 돌려준다. 첫 값이 가로 배율이다). 읽을 수 없으면 null — 부르는 쪽이 목표 배율로 본다. */
function shownZoomPct(canvas: HTMLElement | null): number | null {
  const scale = canvas && /^matrix(?:3d)?\(\s*(-?[\d.]+(?:e-?\d+)?)/.exec(getComputedStyle(canvas).transform)?.[1];
  return scale ? Math.round(Number(scale) * 100) : null;
}
/** 지금 살아 있는 끄는 카드의 수 — 그중 하나라도 선택 밖이면 -1(고르지 않은 채 끌리는 카드는 쌓임 맥락이 새로 생겨 배지·포트가
 *  이웃 카드 아래로 내려간다. 고른 카드는 원래 z-index 5 라 달라지는 것이 없다). 켤 때와 끄는 동안 같은 함수로 본다.
 *  숨긴(회색)·접힌 그룹의 카드도 센다 — 좌표는 같이 옮겨지지만 그려지지는 않으므로, 그런 카드가 많으면 장수 문턱만큼의 이득은 안 난다. */
function moveLayerTargets(at: SceneMoveDraw["at"], cards: readonly SceneCard[], selected: ReadonlySet<string>): number {
  let count = 0;
  for (const card of cards) {
    if (!at[card.id]) continue;
    if (!selected.has(card.id)) return -1;
    count += 1;
  }
  return count;
}
const subscribeNothing = () => () => {};

/** 무선 짝이 화면 밖이면 위쪽 가운데 꼬리표 — 보드의 최신 범위(useSceneViewport.liveView)를 구독해, 끄는 동안 컬링 확정을
 *  건너뛰어도 범위가 바뀔 때마다 갱신된다(2026-11-10 전엔 SceneBoard 의 확정값으로 그렸다). */
function SceneTraceChips({
  liveView,
  wireTrace,
  cardById,
  cardRect,
  navigateTo,
}: {
  liveView: { subscribe: (listener: () => void) => () => void; getSnapshot: () => SceneViewRect | null };
  wireTrace: readonly [string, string][];
  cardById: (id: string) => SceneCard | undefined;
  cardRect: (card: SceneCard) => { x: number; y: number; w: number; h: number };
  navigateTo: (worldX: number, worldY: number, commit: boolean) => void;
}) {
  const view = useSyncExternalStore(liveView.subscribe, liveView.getSnapshot);
  if (!view) return null;
  const off = wireTrace
    .map(([, toId]) => cardById(toId))
    .filter((c): c is SceneCard => !!c && rectOutsideView(cardRect(c), view));
  if (!off.length) return null;
  const MAX_CHIPS = 6; // shortcut: 짝이 아주 많으면 6개 + '+N' 만, 목록 창이 필요하면 그때
  return (
    <div className="scene-trace-chips" onMouseDown={(e) => e.stopPropagation()}>
      {off.slice(0, MAX_CHIPS).map((c) => {
        const r = cardRect(c);
        const name = ((c.kind === "input" ? cardById(c.channel || "")?.text : c.text) || "").trim() || "(이름 없음)";
        return (
          <button
            key={c.id}
            type="button"
            className="scene-trace-chip"
            title="눌러서 그 카드로 이동"
            onClick={() => navigateTo(r.x + r.w / 2, r.y + r.h / 2, true)}
          >
            <b>{viewDirectionArrow(r, view)}</b>
            {c.kind === "input" ? "INPUT" : "OUTPUT"} {name} · 화면 밖
          </button>
        );
      })}
      {off.length > MAX_CHIPS && <span className="scene-trace-chip more">+{off.length - MAX_CHIPS}</span>}
    </div>
  );
}
// 상태를 바꾸면서 그 상태를 비추는 ref 도 바로 맞춘다 — 다음 렌더 전에 같은 입력 처리가 ref 를 읽을 때(범위 선택 확정).
const setAndSync =
  <T,>(ref: MutableRefObject<T>, set: (value: T) => void) =>
  (action: React.SetStateAction<T>) => {
    const next = typeof action === "function" ? (action as (prev: T) => T)(ref.current) : action;
    ref.current = next;
    set(next);
  };

// refThumbSrc·refTypeLabel — lib/sceneMedia.ts 로 이동(R2 카드 분할로 카드 컴포넌트들과 공용).
// refMediaSrc·refMediaType·mediaFileName 은 순수 헬퍼라 sceneMedia.ts 로 분리(상단에서 import).

// 단순 미디어 비교 아이템(레퍼런스 포함) — fallback=로드 실패 시 대체, full=크게 보기용 원본.
type CompareMediaItem = { url: string; name: string; type: "image" | "video"; fallback?: string; full?: string; thumb?: boolean };

interface Props {
  scene: Scene;
  pageScenes?: Scene[];
  onOpenScene?: (id: string) => boolean;
  onPageScenesChanged?: (id: string) => void;
  onRenamePage?: (id: string, name: string) => void;
  onDeletePage?: (id: string) => void;
  memoAuthor?: string | null;
  workspaceContext?: WorkspaceContext;
  comfyDocument?: CanvasDocumentPort;
  authKey?: string;
  authReady?: boolean;
  onChange: (snapshot: { cards: SceneCard[]; edges: SceneEdge[]; groups?: SceneGroup[] }) => CanvasWriteReceipt | void;
  // 씬 패널 — 현재 씬을 파일로 내보내기(Export) / 파일에서 새 탭으로 가져오기(Import).
  //  · onSaveScene 은 저장 시점의 '라이브 카메라'를 받아 debounce 로 지연된 stale 카메라 대신 최신을 쓴다.
  onSaveScene?: (camera?: { z: number; x: number; y: number }) => void;
  onLoadSceneFile?: (file: File) => void;
  onKeepScene?: (getCamera: () => { z: number; x: number; y: number }) => void;
  onOpenSceneKeeps?: () => void;
  // 로컬 파일(끌어다 놓기·붙여넣기)로 레퍼런스를 만든 직후 — 자동 복구를 한 번 불러 서버 판정을 받는다
  //  (같은 내용이 서버에 있으면 원본으로 잇고, 없으면 '이 PC에만' 표시가 남는다, Jay 2026-09-29).
  onLocalRefsAdded?: () => void;
  // '레퍼런스 찾기' 단추(Jay 2026-09-29) — 이 씬의 참조를 저장된 판정과 무관하게 render 폴더까지 다시 찾는다.
  //  signal = '대기 중단'(기다리기만 멈춘다). 끝나면 부르는 쪽이 결과를 알린다.
  onFindRefs?: (sceneId: string, signal: AbortSignal) => Promise<void>;
  ioRequest?: { sceneId: string; action: SceneIoAction } | null; // 탭 설명 창에서 누른 단추 — 그 씬이 열리면 한 번 실행한다
  onIoRequestDone?: () => void;
  // 씬의 생성 카드 1개만 선택되면 그 카드(id+연결된 레퍼런스)를 하단 프롬프트에 바인딩하도록 App 에 알림.
  //  sceneId = 그 카드가 속한 씬(이 보드가 지금 **그리고 있는** 씬 — 씬을 바꾸는 틈에는 prop 의 씬과 다르다). 받는 쪽이 활성 씬과 견준다.
  onBindingChange?: (binding: { sceneId: string; cardId: string; refs: SceneRef[] } | null) => void;
  // 마지막으로 본 화면(확대/이동)을 씬에 기록 — 마지막 조작 뒤 유휴 시간에·떠날 때 한 번(lib/useSceneViewport). target = 그 카메라를 잴 때의
  //  씬·계정(받는 쪽은 그 target 으로 쓴다 — 지금 활성 씬으로 만들지 않는다). false = 접수 거절(다시 시도할 수 있음).
  onCameraChange?: (camera: { z: number; x: number; y: number }, target: CanvasTarget) => boolean | void;
  // Resolve Media Pool에서 고른 생성물 — 기존 변형 팝업만 열고 대표/Last viewed는 바꾸지 않는다.
  resolveSelection?: ResolveSceneSelectionTarget | null;
  onResolveSelectionConsumed?: (nonce: number) => void;
  onResolvePopupChange?: (popup: ResolveOpenPopup | null) => void;
  // 생성 결과 카드 = 히스토리 카드(HistoryBoardNode). 히스토리와 동일한 액션을 그대로 위임.
  onPreview?: (t: PreviewTarget) => void;
  onInfo?: (t: InfoTarget) => void;
  onRegenerate?: (g: Generation, target?: CanvasGenerationTarget) => void;
  onPublish?: (g: Generation) => void;
  onUnpublish?: (g: Generation) => void;
  onFinalize?: (g: Generation) => void;
  onUnfinalize?: (g: Generation) => void;
  onReview?: (g: Generation, action: ReviewAction) => void; // 최종 → 해제(한 번에)
  canFinalize?: (g: Generation) => boolean;
  // 다중 결과 팝업의 액션바(라이브러리와 동일) — 선택 변형들에 대해 위임.
  projects?: Project[];
  onVariantShare?: (sel: Generation[]) => void;
  onVariantDownload?: (sel: Generation[], mode?: DownloadMode) => void;
  onVariantCompare?: (sel: Generation[]) => void;
  // 레퍼런스 등 비생성 미디어가 섞인 선택 → 상단 선택바가 '미디어 비교'를 띄우게 App 에 보고(없으면 null).
  onSelectionCompare?: (media: CompareMediaItem[] | null) => void;
  onVariantAssign?: (
    sel: Generation[],
    projectId: string | null,
    folderPath?: string | null,
  ) => void;
  variantResolve?: VariantResolveControls; // ▤ 팝업 선택바의 Resolve 전송(캔버스 선택바와 동일)
  variantDraft?: VariantDraftControls; // ▤ 팝업 선택바의 Draft 생성(캔버스 선택바와 동일)
  onVariantDelete?: (sel: Generation[], current?: () => boolean) => Promise<string[]>; // 삭제 성공 id 반환
  // 캔버스에서 선택된 '결과 카드'들의 Generation 을 App 에 올려 프롬프트 위 선택바를 띄운다.
  onSelectionGens?: (gens: Generation[], target?: CanvasGenerationTarget) => void;
  // 선택바의 '삭제'·트레이 편집이 부를 명령형 핸들.
  actionRef?: MutableRefObject<{
    commitDocument: (command: CanvasInputCommand) => boolean;
    sceneId: string; // 이 캔버스가 보고 있는 씬 — App 이 비동기 결과를 입히기 전에 활성 씬과 같은지 본다
    deleteSelected: () => void;
    setCardRefs: (cardId: string, refs: SceneRef[]) => SceneRef[];
    flushPending: () => void; // 밀린 입력 저장 확정 — App 이 씬 전환 직전 호출(옛 씬에 정확히 저장)
    flushCamera: () => void; // 밀린 카메라 기록을 지금 넘긴다(팬이면 밀린 걸음까지) — 씬 전환 직전·분리 창 열기 전. 입력 확정(flushPending)과 따로다
    applyAssetRelink: (found: Map<string, RelinkTarget>) => number; // 자산 자동 복구 답을 메모리 카드에 입힘
    zoomFit: () => void; // 툴바 '맞춤' — f 키와 동일(선택 있으면 선택 중심, 없으면 전체)
    zoomStep: (dir: 1 | -1) => void; // 툴바 −/+ — 화면 중앙 기준 한 단계 확대/축소
    closeVariants: () => void; // '생성 결과' 창 닫기 — 캔버스 '폴더 보기' 창을 열 때(두 창을 겹쳐 두지 않는다)
    selection: () => CanvasSelection; // 지금 고른 카드·그룹 — 휠 클릭으로 여는 캔버스 창에 넘긴다
    comfyPlanRunning: () => boolean; // Comfy 를 앞세운 연결 생성이 도는 중 — 이 창이 뒤 단계를 이어 가야 해 캔버스를 다른 창으로 못 넘긴다
  } | null>;
  // MV Agent 화면 동작이 쓰는 손잡이(docs/status/MVAgent_화면동작_2026-11-12.md 3-3b) — 이 보드가 붙어 있는 동안만 채운다
  screenRef?: MutableRefObject<SceneScreenHandle | null>;
  // 생성 카드 아래 'Generate' 툴바 — 즉시 생성(하단 프롬프트 submit 재사용). 배치수는 노드별(card.batchCount)로 관리.
  onGenerateCard?: (
    cardId: string,
    batch?: number,
    assignment?: SceneGenerationAssignment | null,
  ) => void; // 최신 Set 정보와 정확한 목적 카드를 함께 전달
  onCanvasRecoveryCandidates?: () => Promise<Generation[]>;
  onCanvasRecoveryClaim?: (
    generationId: string,
    sceneId: string,
    cardId: string,
  ) => Promise<void>;
  // 지난 카드 소속 — 서버의 (생성물, 씬, 카드) 기록. '지금 붙어 있나'는 이쪽이 로컬로 판정한다.
  //  scope="scene" 은 이 캔버스만(인덱스를 타 즉시), "other" 는 다른 캔버스(눌렀을 때만).
  //  한 쪽씩 준다 — 거른 뒤 모자라면 next 커서로 이어 읽는다.
  onCanvasCardHistory?: (
    sceneId: string,
    scope: "scene" | "other",
    cursor: CardHistoryCursor | null,
  ) => Promise<{ links: CardHistoryLink[]; next: CardHistoryCursor | null }>;
  // 판정에 쓸 로컬 씬 목록. null 이면 못 읽은 것(= 판정 금지, 안내만).
  readLocalScenes?: () => Scene[] | null;
  // 떨어진 생성물을 화면에 보여주려면 본문이 필요하다 — 살아남은 것만 일괄 조회.
  onLoadGenerations?: (ids: string[]) => Promise<Record<string, Generation>>;
  // 렌더(배치) 노드 — 연결된 생성카드 id들을 넘기면 각 카드가 연결 모델(없으면 fallbackModel)·refs·텍스트로 한 번에 생성된다.
  onRenderCards?: (
    cardIds: string[],
    batch?: number,
    fallbackModel?: SceneModelCfg | null,
  ) => void | Promise<void>;
  // 배치 짝 생성 — 상류 comfy 를 배치수만큼 병렬 실행한 결과(runs)를 넘기면 각 run(짝)이 그 comfy 결과로 1장 생성.
  onRenderCardRuns?: (
    runs: SceneGenerationRun[],
    fallbackModel?: SceneModelCfg | null,
  ) => void | Promise<void>;
  // 모델 노드 없는 생성카드의 폴백 모델(하단 프롬프트에 보이는 것). 실행 훅이 클릭 시점에 1회 읽는다.
  getGenerationFallbackModel?: () => SceneModelCfg | null;
  // 현재 실행 중인 comfy 노드 목록 통지 — App 이 '내 작업'에 임시 생성중 카드(Comfy 로고)를 띄우는 데 쓴다.
  onComfyRunningChange?: (items: { id: string; name: string }[]) => void;
  grayOn?: boolean; // 상단 토글 — 켜면 비활성(회색) 카드를 캔버스에서 숨김
  fill?: boolean; // 툴바 fill 토글 — true=꽉채우기(cover), false=전체보기(contain). 결과·레퍼런스 카드에 적용.
  // 보기 창 Layout · Card size(Jay 12-10) — 손 안 댄 생성 카드·한 장짜리 레퍼런스의 모양·크기. 안 주면 옛 모양 그대로
  cardShape?: CanvasCardShape;
  cardScale?: number;
  // 라이브러리/계보와 동일한 필터 — 결과 카드(HistoryBoardNode)에 dim 처리로 그대로 적용.
  typeFilter?: "all" | "image" | "video" | "audio";
  // 툴바 카운트용 — 생성카드 안 생성물(변형 전부) 중 타입 필터 통과 수를 보고(딤 판정과 같은 규칙).
  onTypeCount?: (count: number) => void;
  colorFilter?: Set<string>;
  tagFilter?: Set<string>;
  sharedOnly?: boolean;
  reviewFilter?: ReviewFilter;
  resolveKeys?: ReadonlySet<string>;
  commentOnly?: boolean;
  finalOnly?: boolean;
  hideFailed?: boolean; // 필터 단추 창 Hide failed(라이브러리와 같은 값) — 실패 노드는 흐리게, '생성 결과' 창에서는 걸러 낸다
  // 사이드바에서 선택한 폴더 — 그 폴더(하위 포함) 밖 완성카드를 딤 처리(어떤 게 들어갔는지 표시).
  folderSel?: { projectId: string; path: string } | null;
  // 태그 편집(라이브러리와 공용 — 태그는 생성물 레코드에 저장되어 뷰 간 자동 공유).
  onSetTags?: (g: Generation, tags: string[]) => void;
  onSetAutoTags?: (g: Generation, names: string[]) => void;
  autoTagOptions?: string[]; // 내 전역(auto) 태그 목록 — TagEditor 의 # 전역 picker
  // 태그 편집기 ## 모드의 #+/#- 워크스페이스 변경 — App 핸들러(서버 저장+라이브러리 갱신)에 위임.
  onWorkspaceCommand?: (
    g: Generation,
    operation: WorkspaceCommandOperation,
    workspace: WorkspaceCommandTarget,
    targets?: Generation[], // '생성 결과' 창에서 여러 장을 고른 채 내린 명령 — 고른 전체
  ) => Promise<boolean>;
  onOpenComments?: (g: Generation) => void; // C → 공유 코멘트 스레드 패널 열기(생성탭 카드와 동일)
  onOpenFolder?: (g: Generation) => void; // 폴더 이름표가 붙은 생성 카드의 우클릭 → 그 폴더의 '폴더 보기' 창(App)
  onItemMenu?: (g: Generation, x: number, y: number, sceneId?: string, cardId?: string, group?: Generation[]) => void; // 이름표 없는 생성 카드(더 들어갈 곳 없음)·'생성 결과' 창 카드의 우클릭 → 메뉴(App, Jay 12-14)
  // ── '생성 결과' 창(라이브러리와 같은 격자·툴바, Jay 2026-10-07) ──
  libraryView?: { scale: number; layout: "grid" | "list"; groupByDate: boolean; masonry?: boolean }; // 카드 크기·레이아웃·날짜 구분·Layout(라이브러리와 공유하는 보기 설정)
  renderVariantToolbar?: (count: number) => ReactNode; // 창의 툴바 — 라이브러리 툴바를 이 창의 건수로
  onVariantGradeStep?: (gens: Generation[], mode: GradeMode) => void; // 여러 장을 고르고 S — 고른 전체에 등급 규칙(App 의 확인 모달)
  escBlocked?: boolean; // 위에 뜬 창(정보)이 Esc 를 받는 중 — 씬은 그 Esc 를 처리하지 않는다
  // Ctrl+K 로 프롬프트를 숨겼을 때 캔버스 상단 중앙(씬 패널·미니맵과 같은 줄)에 얹을 멀티선택 액션바.
  topCenterOverlay?: ReactNode;
}

// Present only in diagnostic runs. The first child layout effect precedes the
// board's height-measurement effects; it creates no DOM or product state.
function NativeDropCommitProbe({ owner, cards }: { owner: object; cards: readonly SceneCard[] }) {
  useLayoutEffect(() => { traceNativeDropReactBegin(owner, cards); });
  useLayoutEffect(() => () => clearNativeDropTraces(owner), [owner]);
  return null;
}

export function SceneBoard({
  scene,
  pageScenes,
  onOpenScene,
  onPageScenesChanged,
  onRenamePage,
  onDeletePage,
  memoAuthor,
  workspaceContext,
  comfyDocument,
  authKey = "",
  authReady = true,
  onChange,
  topCenterOverlay,
  onSaveScene,
  onLoadSceneFile,
  onKeepScene,
  onOpenSceneKeeps,
  onLocalRefsAdded,
  onFindRefs,
  ioRequest,
  onIoRequestDone,
  onBindingChange,
  onCameraChange,
  resolveSelection,
  onResolveSelectionConsumed,
  onResolvePopupChange,
  onPreview,
  onInfo,
  onRegenerate,
  onPublish,
  onUnpublish,
  onFinalize,
  onUnfinalize,
  onReview,
  canFinalize,
  projects,
  onVariantShare,
  onVariantDownload,
  onVariantCompare,
  onSelectionCompare,
  onVariantAssign,
  variantResolve,
  variantDraft,
  onVariantDelete,
  onSelectionGens,
  actionRef,
  screenRef,
  onGenerateCard,
  onCanvasRecoveryCandidates,
  onCanvasRecoveryClaim,
  onCanvasCardHistory,
  readLocalScenes,
  onLoadGenerations,
  onRenderCards,
  onRenderCardRuns,
  getGenerationFallbackModel,
  onComfyRunningChange,
  grayOn,
  fill = true,
  cardShape,
  cardScale = 1,
  typeFilter = "all",
  onTypeCount,
  colorFilter,
  tagFilter,
  sharedOnly = false,
  reviewFilter = "shared",
  resolveKeys,
  commentOnly = false,
  finalOnly = false,
  hideFailed = false,
  folderSel,
  onSetTags,
  onSetAutoTags,
  autoTagOptions,
  onWorkspaceCommand,
  onOpenComments,
  onOpenFolder,
  onItemMenu,
  libraryView,
  renderVariantToolbar,
  onVariantGradeStep,
  escBlocked = false,
}: Props) {
  const t = useT(); // 언어(한/영) — View 노드 헤더 등 라벨 치환. 언어 변경 시 즉시 리렌더.
  const lang = getLang(); // t 는 늘 같은 함수라 기억 조건이 못 본다 — 그림판(gpuModel)이 번역 글자를 구워 두므로 언어 값을 조건에 넣는다(Codex 묶음 검토 01a21695)
  // 최초 마운트에도 박제된 running 을 치유해 시작(effect 전 첫 페인트에 '생성중' 잔상 방지).
  const [cards, setCardsNow] = useState<SceneCard[]>(() => settleComfyRunning(scene.cards, comfyRunningIn(getAccountNamespace(), scene.id)));
  const sceneIdRef = useRef(scene.id);
  // 이 렌더의 cards 가 속한 씬. **카드와 같은 갱신으로** 바뀐다(씬 동기화 effect 가 카드와 함께 넣는다) — sceneIdRef 로 읽지 않는다.
  //  effect 는 돌았고(sceneIdRef·저장 기준이 새 씬) 카드 갱신은 아직 밀려 있는 사이에 다른 동기 렌더(Ctrl+K 등)가 끼면, ref 로 읽은
  //  이름은 새 씬인데 카드는 옛 씬의 것이다 — flushPending 의 방어를 지나 옛 씬의 카드가 새 씬에 저장된다(2026-10-11 Codex 코드 리뷰 P1.
  //  React 18 은 동기 렌더의 effect 가 넣은 갱신을 낮은 우선순위로 민다).
  const [cardsSceneId, setCardsSceneId] = useState(scene.id);
  // ── 씬을 바꾸는 틈 ──
  //  새 씬(scene prop)은 왔는데 그 카드는 아직 안 그려진 사이 — 화면과 cardsRef 는 **떠난 씬**의 것이다. 짧지만(다음 렌더까지) 밀려 있던
  //  키·클릭은 이 사이에 들어온다(탭을 누르고 곧바로 누른 키, 탭 연타). 그동안은 **편집도 저장도 되돌리기도 받지 않는다**:
  //   · 저장(persist·파생 저장·flushPending)은 부모의 '지금 활성 씬'(= 새 씬)에 쓰인다 → 떠난 씬의 카드가 새 씬을 덮는다.
  //   · 편집의 setCards 는 밀려 있는 '새 씬의 카드로 바꾸기' 뒤에 줄을 서 **다시 적용**된다(React 는 건너뛴 갱신 뒤의 갱신을 순서대로
  //     다시 돌린다) → 떠난 씬의 편집본이 새 씬의 이름으로 남아 다음 저장에 실린다(Codex 코드 리뷰 P1).
  //  문서 세션의 target/frozen 검사와 내부 history/input 엔진이 이 틈의 편집·저장을 거절한다.
  //  씬 동기화 effect 만 …Now 설정자로 바로 넣는다. 틈에 한 조작은 버려진다 — 그 화면은 곧 새 씬의 것으로 바뀐다.
  const switchingRef = useRef(false);
  switchingRef.current = cardsSceneId !== scene.id;
  // 레거시 수집기 순서 고정(order 없는 list·render 연결에 옛 표시 순서를 박음 — 변경 없으면 같은 참조). 저장은 다음 변경 때.
  const [edges, setEdgesNow] = useState<SceneEdge[]>(() => freezeLegacyCollectorOrder(scene.cards, scene.edges));
  const [groups, setGroupsNow] = useState<SceneGroup[]>(() => liveSceneGroups(scene.groups)); // 묶음 모양이 아닌 항목은 버린다(손상 씬)
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null); // 이름 편집 중인 그룹
  const [colorPopId, setColorPopId] = useState<string | null>(null); // 색 팔레트 팝오버가 열린 그룹
  const [ejectedIds, setEjectedIds] = useState<Set<string>>(new Set()); // 드래그 중 속도로 그룹에서 튕겨낸 카드 — 이탈해도 박스 크기 유지
  // 휠 클릭으로 연 캔버스 창은 메인 창에서 고른 카드·그룹으로 시작한다 — 처음 그릴 때 한 번만, 이 씬에 있는 것만(lib/popupWindows).
  //  생성 카드 한 장이면 아래 바인딩 effect 가 프롬프트 창도 그 카드에 잇는다
  const [selectedNow, setSelectedNow] = useState<Set<string>>(() =>
    new Set(canvasHandoffSelection(scene.id)?.cardIds.filter((id) => scene.cards.some((card) => card.id === id))));
  const [selectedGroupIds, setSelectedGroupIds] = useState<Set<string>>(() =>
    new Set(canvasHandoffSelection(scene.id)?.groupIds.filter((id) => (scene.groups || []).some((group) => group.id === id))));
  const cardsRef = useRef(cards);
  cardsRef.current = cards;
  const groupsRef = useRef(groups);
  groupsRef.current = groups;
  const lockedCardIds = useMemo(() => lockedSceneCardIds(groups), [groups]);
  const immovableCardIds = useMemo(() => immovableSceneCardIds(cards, groups), [cards, groups]);
  const lockedCardIdsRef = useRef(lockedCardIds);
  lockedCardIdsRef.current = lockedCardIds;
  const immovableCardIdsRef = useRef(immovableCardIds);
  immovableCardIdsRef.current = immovableCardIds;
  const selected = useMemo(() => selectableSceneCards(selectedNow, cards, groups), [selectedNow, cards, groups]);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const setSelected = useCallback((value: SetStateAction<Set<string>>) => {
    const next = selectableSceneCards(typeof value === "function" ? value(selectedRef.current) : value, cardsRef.current, groupsRef.current);
    if (next === selectedRef.current) return;
    selectedRef.current = next;
    setSelectedNow(next);
  }, []);
  useLayoutEffect(() => { if (selectedNow !== selected) setSelectedNow(selected); }, [selectedNow, selected]);
  useEffect(markCanvasHandoffSelectionUsed, []);
  // 방금 생성된 카드 — 라임 glow 로 '방금 만들어짐'을 직관 표시. '방금 완료' 판정은 모듈 store 로 분리해
  //  탭 전환(SceneBoard 언마운트)에도 유지된다(App watcher 가 탭 무관 폴링). glowVer 로 store 변경 시 리렌더.
  useSyncExternalStore(subscribeRecentDone, getRecentDoneVersion, getRecentDoneVersion);
  // 드래그 중인 카드 id — 컬링(keepIds)이 이동 중 카드를 마진 밖으로 나가도 언마운트하지 않게 유지한다.
  const [draggingIds, setDraggingIds] = useState<readonly string[]>([]);
  // 끄는 동안 판 테두리·'원본 복사' 알약은 띄우지 않는다(Jay 12-15 A) — 꺼낸 카드 흐리게만
  const [resultDragHint, setResultDragHint] = useState<{ ids: string[]; active: boolean }>({ ids: [], active: false });
  const gpuResultExportIds = useMemo(() => new Set(resultDragHint.active ? resultDragHint.ids : []), [resultDragHint]);
  const [nativeResultAvailable, setNativeResultAvailable] = useState(nativeDragBrowserSupported);
  const resultDragRef = useRef<{ key: string; drag: ReturnType<typeof prepareNativeGenerationDrag> } | null>(null);
  useEffect(() => {
    if (!nativeDragBrowserSupported()) return;
    let alive = true;
    void api.nativeAssetDragCapabilities().then(result => { if (alive) setNativeResultAvailable(result.supported); })
      .catch(() => { if (alive) setNativeResultAvailable(false); });
    return () => { alive = false; };
  }, []);
  useEffect(() => {
    setResultDragHint({ ids: [], active: false });
    return () => { resultDragRef.current?.drag.cancel(); resultDragRef.current = null; };
  }, [scene.id]);
  useEffect(() => {
    const nodes = scrollRef.current?.querySelectorAll<HTMLElement>(".scene-card[data-id]") ?? [];
    for (const node of nodes) node.toggleAttribute("data-result-export", resultDragHint.active && resultDragHint.ids.includes(node.dataset.id!));
    return () => { for (const node of nodes) node.removeAttribute("data-result-export"); };
  }, [resultDragHint]);
  // 고른 카드 여러 장을 끄는 동안(조건은 아래 — 전부 고른 끌기는 캔버스 층을 밀어 이것을 쓰지 않는다) 끄는 카드의 **그리는 방법**만 바꾼다.
  //  좌표는 지금처럼 걸음마다 상태·ref 에 넣는다(저장·단축키·줌·되돌리기가 늘 지금 좌표를 본다 — 넣을 때를 기다리는 것이 없다).
  //  ① 바깥 틀: left/top 을 끌기 전 자리(at)에 두고 translate(= 지금 좌표 − 끌기 전 자리)로 옮긴다. left/top 을 걸음마다 쓰면
  //     레이아웃·다시 칠하기·레이어 정리가 매번 돈다(2026-10-11 격리 실측: 412장 씬에서 158장을 끌 때 걸음 80ms, 초당 12~13번).
  //     translate 에 값 0 애니메이션이 걸려 있으면(표식 data-layer-move — styles/scene.css) 브라우저가 합성기만으로 민다.
  //     left/top 과 translate 를 **같은 렌더의 같은 style 객체**에서 낸다 — 둘을 더한 값이 늘 지금 좌표라 어긋난 채 그려질 수 없다.
  //  ② 속(memo 다섯 종류): 좌표가 걸음마다 들어가 카드 객체가 걸음마다 새것이다. 그대로 넘기면 끄는 카드의 속이 걸음마다 다시 그려진다
  //     (레퍼런스 158장이면 썸네일까지 316개). 속은 자리를 읽지 않으므로, 자리만 다른 카드가 오면 앞서 넘긴 것(inner)을 그대로 넘긴다.
  //     끄는 중에도 내용은 바뀐다(늦게 온 생성 결과·색·태그·다른 창의 편집·키 입력) — 내용이 바뀐 카드는 바로 넘기고 바꿔 쥔다.
  //     끌기가 끝나면 진짜 카드를 넘긴다(속이 한 번 다시 그려져 핸들러가 새 좌표의 카드를 쥔다).
  //  끌기 하나에 하나다 — 끝날 때(끌기 훅의 cleanupDrag)와 씬 전환(아래 effect — 버린 끌기는 끝맺음을 부르지 않고, 새 씬에 같은
  //  id 의 카드가 있을 수 있다)에 버린다.
  //  **시작할 때만 켤 수 있고, 조건을 잃으면 그 끌기가 끝날 때까지 끈다**(실측 근거는 파일 위쪽 MOVE_LAYER_* 주석):
  //  · 켜기 — 카드를 잡은 끌기의 첫 걸음에 한 번 본다(아래 setMoveOrigins): 살아 있는 끄는 카드가 40장 이상이고 전부 골라져 있다 ·
  //    화면 배율 30% 이상 · 모니터 배율 1. 한 장·그룹 머리 끌기·판 밀기는 전의 길이다.
  //  · 끄기 — 그릴 때마다 같은 함수로 다시 본다. 끄는 중에 선택이 풀리거나(Esc — 포인터를 쥐고 있어도 키는 온다) 배율이 문턱 아래로
  //    가면 **그 렌더에서** 원래 그리기로 돌아간다: 바깥 틀의 left/top 이 지금 좌표가 되고 translate·표식이 빠지며 속은 실제 카드를
  //    받는다. 좌표는 걸음마다 들어가 있으므로 넣을 것도 맞출 것도 없다 — 끌기는 그대로 이어진다.
  //    선택은 상태라 풀리는 그 렌더가 곧 판정이다. 배율은 상태가 아니다(useSceneViewport 가 캔버스에 직접 쓴다) — 그래서 켜져 있는
  //    동안에만 줌 저장소를 듣는다: 휠·툴바·화면 맞춤 어느 길이든 배율을 쓰는 그 호출에서 알림이 오고, 보드가 같은 작업 안에서
  //    다시 그려져 꺼진다(다음 mousemove 를 기다리지 않는다). 평소에는 듣지 않는다(줌마다 보드가 다시 그려지지 않게).
  //    다시 그리기는 알림을 받은 호출 안이 아니라 그 작업 끝의 마이크로태스크에서 돈다(React) — 브라우저가 칠하기 전이라 같은
  //    프레임이라고 보지만, 실제로 한 프레임 안에 끝나는지는 격리 실측으로 본다.
  //    모니터 배율도 같다 — 켜져 있는 동안에만 바뀌는 것을 듣는다(창을 배율이 다른 모니터로 옮기면 가만히 있어도 꺼진다. 전엔 다음
  //    걸음에서야 봤고, 같은 격자 칸 안에서만 움직이면 다시 그리지 않아 표식이 남았다 — Codex 리뷰 P3).
  //  · 한 번 끄면 상태를 비운다 — 다시 확대하거나 다시 골라도 그 끌기에서는 켜지 않는다(경계에서 레이어를 만들었다 부쉈다 하지 않게).
  const [moveOrigins, setMoveDraw] = useState<SceneMoveDraw | null>(null);
  const moveZoomPct = useSyncExternalStore(moveOrigins ? subscribeSceneZoomPct : subscribeNothing, getSceneZoomPct);
  const moveDpr = useSyncExternalStore(moveOrigins ? subscribeDevicePixelRatio : subscribeNothing, getDevicePixelRatio);
  const moveDraw =
    moveOrigins && moveLayerScreenOk(moveZoomPct, moveDpr) && moveLayerTargets(moveOrigins.at, cards, selected) >= 0 ? moveOrigins : null;
  if (moveOrigins && !moveDraw) setMoveDraw(null); // 이 렌더를 버리고 비운 상태로 곧바로 다시 그린다(같은 커밋)
  // 범위 선택 사각형 — 상태가 아니라 늘 있는 요소를 직접 옮긴다(2026-09-29). 상태로 그리면 끄는 한 걸음마다 캔버스
  //  전체(카드 수백 장)를 다시 맞춰, 12% 에서 한 프레임이 0.05초까지 멈췄다(40걸음에 다시 그리기 42번 실측).
  const marqueeElRef = useRef<HTMLDivElement>(null);
  const marqueeActiveRef = useRef(false);
  const setMarquee = useCallback((rect: { l: number; t: number; w: number; h: number } | null) => {
    marqueeActiveRef.current = !!rect;
    const el = marqueeElRef.current;
    if (!el) return;
    el.hidden = !rect;
    if (!rect) return;
    el.style.left = `${rect.l}px`;
    el.style.top = `${rect.t}px`;
    el.style.width = `${rect.w}px`;
    el.style.height = `${rect.h}px`;
  }, []);
  // 끄는 임시선. 다시 잇기(edgeId)는 남는 끝(anchor)에서 그리고, rev = 보내는 쪽 끝을 뗀 것(커서 → 받는 쪽).
  const [tempWire, setTempWire] = useState<{ fromId: string; x2: number; y2: number; hint?: string; rejected?: boolean;
    edgeId?: string; anchor?: { x: number; y: number }; rev?: boolean } | null>(null);
  // genId→실제 생성물 바인딩·폴링·계보(refParents)·비활성/삭제 상태는 useSceneGenData 훅으로 추출(동작 보존).
  //  각 생성물이 '레퍼런스로 쓴' 부모 gen id(refParents)는 수동 연결선 색(레퍼런스 점선 vs 계보 실선) 판정 근거.
  const { genData, setGenData, genDataRef, missingIds, disabledIds, refParents, answeredIds, colors, refreshGenerationAfter } = useSceneGenData(cards,
    { sceneKey: cardsSceneId, authKey, authReady }, nativeDragTraceEnabled() ? (): object => canvasSession.target : undefined);
  // 서버가 '없음'으로 돌려준 결과(휴지통) — 결과 수 세기(scenes.shownVariantCount)가 같이 쓴다
  const isGenGone = useCallback((gid: string) => missingIds.has(gid), [missingIds]);
  const { applyColorToGids } = useSceneColorActions(colors, genDataRef);
  // 캔버스에 있는 동안 관찰한 생성 카드 상태를 store 에 반영(전환 규칙은 store 가 판정). 초기 done/새로고침은
  //  store 가 baseline 으로만 처리해 glow 안 함. active→done 만 recentlyDone. (App watcher 와 공동으로 채움)
  useEffect(() => {
    for (const c of cards) {
      if (c.kind !== "generation") continue;
      // 변형 전체를 반영(useSceneGenData 가 모든 변형을 조회) — 대표가 바뀌거나 비대표가 늦게 완료돼도 커버.
      for (const gid of variantIds(c)) {
        const st = ownEntry(genData, gid)?.status;
        if (st) observeStatus(gid, String(st));
      }
    }
  }, [genData, cards]);
  // 툴바 카운트 — 생성카드 '안의 생성물(변형 전부)'을 센다. 카드 수가 아니다.
  //  '전체'=모든 생성물(타입 미로드 포함), 특정 타입=asset 타입이 그 타입으로 확인된 생성물만
  //  (딤 판정과 같은 기준이라 화면에서 밝게 남는 것과 숫자가 일치).
  const typeCount = useMemo(() => {
    let n = 0;
    for (const c of cards) {
      if (c.kind !== "generation") continue;
      for (const gid of variantIds(c)) {
        if (ownEntry(genData, gid)?.deleted || missingIds.has(gid)) continue; // 휴지통 결과는 세지 않는다(결과 창·배지와 같은 수 — scenes.shownVariantCount)
        if (typeFilter === "all") n += 1;
        else if (generationForCard(c, ownEntry(genData, gid))?.assets?.[0]?.type === typeFilter) n += 1;
      }
    }
    return n;
  }, [cards, genData, missingIds, typeFilter]);
  useEffect(() => {
    onTypeCount?.(typeCount);
  }, [typeCount, onTypeCount]);
  const [cardMenu, setCardMenu] = useState<string | null>(null); // 변형(결과) 팝업이 열린 카드 id
  // Tab 노드 피커(Houdini식) — 커서 위치에 New/Model/List/Text 메뉴. sx/sy=보드기준 화면좌표(팝업 배치), cx/cy=새 노드 캔버스좌표.
  const [nodeQuery, setNodeQuery] = useState("");
  const filteredNodes = SCENE_NODE_CATALOG.filter(item => item.label.toLocaleLowerCase().includes(nodeQuery.trim().toLocaleLowerCase()));
  const [nodePicker, setNodePicker] = useState<{ sx: number; sy: number; cx: number; cy: number; center?: boolean } | null>(null);
  const nodePickerRef = useRef<typeof nodePicker>(null);
  nodePickerRef.current = nodePicker; // 열림여부(truthy) + 생성 좌표(cx/cy) 둘 다 여기서 참조
  const [railTool, setRailTool] = useState<SceneRailTool>("select");
  const railClickBlocked = useRef(false);
  const drawingPathRef = useRef<SVGPathElement>(null);
  const drawStarted = useRef<(() => void) | null>(null);
  const [drawSettings, setDrawSettings] = useState<DrawSettings>(() => {
    try {
      const raw = JSON.parse(localStorage.getItem(STORAGE_KEYS.sceneDrawSettings) || "null");
      return { tool: raw?.tool === "eraser" ? "eraser" : "pen", width: raw?.width === 6 ? 6 : 2, color: /^#[0-9a-f]{6}$/i.test(raw?.color) ? raw.color : "#ffffff" };
    } catch { return { tool: "pen", width: 2, color: "#ffffff" }; }
  });
  const [memoColor, setMemoColor] = useState(() => { try { return memoBackground(localStorage.getItem(STORAGE_KEYS.sceneMemoColor)); } catch { return memoBackground(null); } });
  const [modelModalId, setModelModalId] = useState<string | null>(null); // 모델 노드 설정 모달 대상 카드 id
  const [comfyModalId, setComfyModalId] = useState<string | null>(null); // comfy 노드 설정 모달 대상 카드 id
  const [comfyInside, setComfyInside] = useState<{ sceneId: string; cardId: string } | null>(null);
  const gpuFlag = useGpuBoard();
  // 설정 'GPU 모드' ON 은 하나의 판 표식도 켠다 — 열린 캔버스가 바로 따른다. 끄기는 gpuFlag 만 내려 하나의 판 끄기 길을 탄다(Jay 12-14).
  const unifiedFlag = useUnifiedBoardFlag();
  const unifiedEnabled = gpuFlag && unifiedFlag;
  const [gpuPrep] = useState(createGpuPrepStore); // GPU 준비 알약 숫자 — 판 수명 동안 하나
  const metadataRevision = useSyncExternalStore(subscribeComfyMetadata, comfyMetadataRevision);
  const displayRevision = useSyncExternalStore(subscribeComfyDisplay, comfyDisplayRevision);
  const metadataScope = comfyMetadataScope();
  const metadataRequests = useRef(new Map<string, ReturnType<typeof comfyApi.parse>>());
  const metadataContents = useMemo(() => [...new Set(cards.filter(card => card.kind === "comfy" && comfyRoleBindings(card.comfyCfg) && card.comfyCfg.content).map(card => card.comfyCfg!.content!))], [cards]);
  const metadataContentList = useRef({ contents: [] as string[], revision: 0 });
  if (metadataContents.length !== metadataContentList.current.contents.length
    || metadataContents.some((content, index) => content !== metadataContentList.current.contents[index]))
    metadataContentList.current = { contents: metadataContents, revision: metadataContentList.current.revision + 1 };
  const metadataContentsKey = metadataContentList.current.revision;
  useEffect(() => {
    metadataRequests.current.clear();
    for (const content of metadataContentList.current.contents) if (!comfyMetadataFor(content)) {
      const promise = comfyApi.parse(content);
      metadataRequests.current.set(content, promise);
      void promise.catch(() => {}).finally(() => {
        if (metadataRequests.current.get(content) === promise) metadataRequests.current.delete(content);
      });
    }
  }, [metadataContentsKey, metadataScope]);
  const cardsById = useMemo(() => new Map(cards.map((c) => [c.id, displayStrokeCard(c)] as const)), [cards]);
  const cardsByIdRef = useRef(cardsById);
  cardsByIdRef.current = cardsById;
  // U8: 위치·크기 대신 내용·입력 순서를 의존값으로 쓴다. 표시 기하는 아래 live map에서 합친다.
  // Display values ignore position/size, but connected source order still invalidates them. Legacy GPU view stays unchanged.
  const cacheComfyDisplay = !gpuFlag || unifiedEnabled;
  const inputOrder = useMemo(() => cacheComfyDisplay ? edgeSourceOrderKey(cardsById, edges) : "", [cacheComfyDisplay, cardsById, edges]);
  const derivedBasis = useRef({ sceneId: cardsSceneId, cards, compared: cards, inputOrder });
  const oldDerived = derivedBasis.current;
  if (!cacheComfyDisplay || oldDerived.sceneId !== cardsSceneId || oldDerived.inputOrder !== inputOrder
    || oldDerived.cards.length !== cards.length || cards.some((card, i) => card !== oldDerived.compared[i] && !sameCardButPlace({ ...card, w: oldDerived.compared[i]?.w, h: oldDerived.compared[i]?.h }, oldDerived.compared[i], true)))
    derivedBasis.current = { sceneId: cardsSceneId, cards, compared: cards, inputOrder };
  derivedBasis.current.compared = cards;
  const derivedCards = cacheComfyDisplay ? derivedBasis.current.cards : cards;
  // 하나의 판에서는 좌표·크기가 낡을 수 있다 — 기하 판정에는 현재 cardsById를 쓴다.
  const derivedCardsById = useMemo(() => unifiedEnabled
    ? new Map(derivedCards.map(card => [card.id, displayStrokeCard(card)] as const)) : cardsById,
  [unifiedEnabled, derivedCards, unifiedEnabled ? null : cardsById]);
  const derivedRevisionState = useRef({ cards: new Map<string, SceneCard>(), edges: [] as SceneEdge[], order: inputOrder, versions: new Map<string, object>() });
  const derivedVersions = useMemo(() => {
    if (!cacheComfyDisplay) return new Map<string, object>();
    const previous = derivedRevisionState.current, nextCards = new Map(derivedCards.map(card => [card.id, card]));
    const changed = new Set<string>();
    for (const card of derivedCards) {
      const old = previous.cards.get(card.id);
      // Size affects this card's geometry/measurement, not downstream text or workflow values.
      if (!old || (card !== old && !sameCardButPlace({ ...card, w: old.w, h: old.h }, old, true))) changed.add(card.id);
    }
    if (previous.edges !== edges) {
      const oldEdges = new Map(previous.edges.map(edge => [edge.id, edge])), nextEdges = new Map(edges.map(edge => [edge.id, edge]));
      for (const edge of [...previous.edges, ...edges]) if (JSON.stringify(oldEdges.get(edge.id)) !== JSON.stringify(nextEdges.get(edge.id))) {
        changed.add(edge.from); changed.add(edge.to);
      }
    }
    if (previous.order !== inputOrder) {
      const before = new Map<string, string[]>(JSON.parse(previous.order || "[]"));
      for (const [id, order] of JSON.parse(inputOrder || "[]") as [string, string[]][])
        if (JSON.stringify(before.get(id)) !== JSON.stringify(order)) changed.add(id);
    }
    for (const id of previous.cards.keys()) if (!nextCards.has(id)) changed.add(id);
    if (!changed.size) {
      derivedRevisionState.current = { ...previous, cards: nextCards, edges, order: inputOrder };
      return previous.versions;
    }
    const readers = new Map<string, Set<string>>();
    const add = (from: string, to: string) => { const ids = readers.get(from) ?? new Set<string>(); ids.add(to); readers.set(from, ids); };
    for (const edge of [...previous.edges, ...edges]) add(edge.from, edge.to);
    for (const card of [...previous.cards.values(), ...derivedCards]) if (card.kind === "input" && card.channel) add(card.channel, card.id);
    for (const id of changed) for (const reader of readers.get(id) ?? []) changed.add(reader);
    const versions = new Map(derivedCards.map(card => [card.id, changed.has(card.id) ? {} : previous.versions.get(card.id) ?? {}]));
    derivedRevisionState.current = { cards: nextCards, edges, order: inputOrder, versions };
    return versions;
  }, [cacheComfyDisplay, derivedCards, edges, inputOrder]);
  const displayMetadataCache = useMemo(() => new Map<string | undefined, ReturnType<typeof comfyDisplayMetadataFor>>(),
    [cardsSceneId, metadataRevision, displayRevision, metadataScope]);
  const displayMetadata = useMemo(() => {
    if (!cacheComfyDisplay) return comfyDisplayMetadataFor;
    const cache = displayMetadataCache;
    return (content?: string) => {
      if (!cache.has(content)) cache.set(content, comfyDisplayMetadataFor(content));
      return cache.get(content);
    };
  }, [cacheComfyDisplay, displayMetadataCache]);
  const displayCfgs = useRef(new WeakMap<NonNullable<SceneCard['comfyCfg']>, NonNullable<SceneCard['comfyCfg']>>());
  const drivenCache = useMemo(() => new Map<string, { version: object | undefined; result: SceneCard["comfyCfg"] }>(),
    [cardsSceneId, refParents, displayMetadata, cacheComfyDisplay]);
  const derivedDisplayCards = useMemo(() => {
    if (cacheComfyDisplay) {
      const contents = new Set(derivedCards.map(card => card.comfyCfg?.content));
      for (const content of displayMetadataCache.keys()) if (!contents.has(content)) displayMetadataCache.delete(content);
      for (const id of drivenCache.keys()) if (!derivedVersions.has(id)) drivenCache.delete(id);
    }
    return new Map(derivedCards.map(card => {
      const id = card.id;
      const cfg = card.comfyCfg;
      if (card.kind !== 'comfy' || !cfg) return [id, card] as const;
      const cached = cacheComfyDisplay ? drivenCache.get(id) : undefined;
      // 내용 버전은 cfg 전체도 비교한다. 저장 JSON의 객체 교체만으로 작업흐름을 다시 해석하지 않는다.
      if (cached && cached.version === derivedVersions.get(id))
        return [id, cached.result === cfg ? card : { ...card, comfyCfg: cached.result }] as const;
      const metadata = displayMetadata(cfg.content);
      const paramValues = driveTextParams(id, cfg.paramValues ?? {}, cfg.params, derivedCards, edges, refParents, undefined, metadata);
      if (sameComfyParamValues(cfg.paramValues, paramValues)) {
        if (cacheComfyDisplay) drivenCache.set(id, { version: derivedVersions.get(id), result: cfg });
        return [id, card] as const;
      }
      let displayCfg = displayCfgs.current.get(cfg);
      if (!displayCfg || !sameComfyParamValues(displayCfg.paramValues, paramValues)) {
        displayCfg = { ...cfg, paramValues };
        displayCfgs.current.set(cfg, displayCfg);
      }
      if (cacheComfyDisplay) drivenCache.set(id, { version: derivedVersions.get(id), result: displayCfg });
      return [id, { ...card, comfyCfg: displayCfg }] as const;
    }));
  }, [derivedCards, edges, refParents, displayMetadata, metadataRevision, displayRevision, metadataScope, cacheComfyDisplay, drivenCache, derivedVersions, displayMetadataCache]);
  const displayCardsById = useMemo(() => !cacheComfyDisplay ? derivedDisplayCards : new Map(cards.map(card => {
    const cfg = derivedDisplayCards.get(card.id)?.comfyCfg;
    return [card.id, cfg === card.comfyCfg ? card : { ...card, comfyCfg: cfg }] as const;
  })), [cacheComfyDisplay, cards, derivedDisplayCards]);
  const [insideLayoutNotice, setInsideLayoutNotice] = useState("");
  const insideInputRef = useRef<(() => void) | null>(null);
  const insideCard = comfyInside?.sceneId === scene.id && cardsSceneId === scene.id
    ? cards.find((card) => card.id === comfyInside.cardId && card.kind === "comfy" && card.comfyCfg?.content) : undefined;
  const insideContent = insideCard?.comfyCfg?.content;
  const insideDisplayMetadata = useMemo(() => comfyDisplayMetadataFor(insideContent), [insideContent, metadataRevision, displayRevision, metadataScope]);
  const insideDrivenCache = useRef<Record<string, string | number | boolean>>({});
  const insideDrivenValues = useMemo(() => {
    if (!insideCard) return undefined;
    const cfg = insideCard.comfyCfg;
    const values = displayCardsById.get(insideCard.id)?.comfyCfg?.paramValues ?? {};
    const ports = comfyInputPorts(cfg, insideDisplayMetadata);
    const driven = comfyBound(cfg) ? Object.fromEntries(resolvePortEdges(displayCardsById, edges, true, comfyDisplayMetadataFor)
      .filter(edge => edge.to === insideCard.id && ports.some(port => port.type === 'text' && port.enabled !== false && port.key === edge.comfyInput))
      .flatMap(edge => comfyPhysicalInputKeys(cfg!, edge.comfyInput!).map(key => [key, values[key] ?? ''])))
      : driveTextParams(insideCard.id, {}, cfg?.params, cards, edges, refParents, undefined, insideDisplayMetadata);
    if (sameComfyParamValues(insideDrivenCache.current, driven)) return insideDrivenCache.current;
    insideDrivenCache.current = driven;
    return driven;
  }, [insideCard, cards, edges, refParents, insideDisplayMetadata, displayCardsById]);
  // 안쪽 늘어나는 묶음이 밖에서 이은 만큼 칸을 보이게(Jay 11-27 '컨피처럼') — 실행 배정과 같은 칸 이름 → 들어갈 미디어 이름. 보기 전용.
  const insideAssignedCache = useRef(new Map<string, string>());
  const insideAssigned = useMemo(() => {
    if (!insideCard) return undefined;
    const assigned = new Map<string, string>();
    const effectiveCards = cards.map(item => displayCardsById.get(item.id) ?? item);
    for (const row of comfyMediaAssignment(insideCard.id, effectiveCards, edges, genData, undefined, false, insideDisplayMetadata).rows)
      if (row.group && row.mode === "자동" && row.item) assigned.set(row.key, row.item.label || row.item.name);
    const previous = insideAssignedCache.current;
    if (assigned.size === previous.size && [...assigned].every(([key, value]) => previous.get(key) === value)) return previous;
    insideAssignedCache.current = assigned;
    return assigned;
  }, [insideCard, cards, edges, genData, displayCardsById, insideDisplayMetadata]);
  const insideRequest = useMemo(() => insideCard && insideContent
    ? { sceneId: scene.id, cardId: insideCard.id, content: insideContent } : null,
  [scene.id, insideCard?.id, insideContent, metadataScope]);
  const insideRequestRef = useRef(insideRequest);
  insideRequestRef.current = insideRequest;
  const insideSeq = useRef(0);
  const [insideMeta, setInsideMeta] = useState<{ request: typeof insideRequest; metadata: ComfyMetadata; candidates: ComfyParamCandidate[]; status?: ComfyMetadataStatus } | null>(null);
  useEffect(() => {
    // 씬을 바꾸는 틈(카드가 아직 떠난 씬의 것)에는 지우지 않는다 — [Open in canvas] 의 요청이 새 씬 카드가 들어오기 전에 지워졌다(Jay 12-02)
    if (comfyInside && !insideCard && cardsSceneId === scene.id) setComfyInside(null);
  }, [comfyInside, insideCard, cardsSceneId, scene.id]);
  useEffect(() => {
    const request = insideRequest;
    setInsideLayoutNotice("");
    const seq = ++insideSeq.current;
    if (!request) return;
    const displayBefore = comfyDisplayFor(request.content);
    void (metadataRequests.current.get(request.content) ?? comfyApi.parse(request.content)).then((result) => {
      if (insideRequestRef.current === request && insideSeq.current === seq) {
        cacheComfyDisplayMetadata(request.content, result);
        setInsideMeta({ request, metadata: result.node_metadata ?? EMPTY_COMFY_METADATA, candidates: result.candidates, status: result.metadata_status });
      }
    }).catch(error => {
      if ((error as { name?: string } | null)?.name === 'AbortError' || (error as { status?: number } | null)?.status === 409) return;
      // 메타 조회가 실패해도 API JSON 그래프는 그대로 보이고, 점은 칸 이름 그대로 켤 수 있다.
      if (insideRequestRef.current === request && insideSeq.current === seq) {
        markComfyDisplayMemory(request.content, displayBefore);
        setInsideMeta({ request, metadata: EMPTY_COMFY_METADATA, candidates: [] });
      }
    });
    return () => { insideSeq.current += 1; };
  }, [insideRequest]);
  const enterComfy = (cardId: string) => setComfyInside({ sceneId: scene.id, cardId });
  // 생성 정보의 [캔버스에서 열기] 로 만든 씬 — 처음 그릴 때 그 Comfy 카드 안으로 바로 들어간다(Jay 12-01). 요청은 한 번만 쓴다.
  //  그 카드에서 나오면 한 번 판 가운데로(Jay 12-02 — 새 씬 기본 카메라에선 왼쪽 위 끝에 걸렸다). 씬이 바뀌면 잊는다 —
  //  같은 씬에서 effect 만 다시 돌면(개발 화면 StrictMode: 요청은 첫 번째가 이미 썼다) 지우지 않는다(묶음 리뷰 12-02).
  const centerOnExitRef = useRef<{ sceneId: string; cardId: string } | null>(null);
  useLayoutEffect(() => {
    const cardId = takeComfyInside(scene.id);
    if (cardId) {
      centerOnExitRef.current = { sceneId: scene.id, cardId };
      setComfyInside({ sceneId: scene.id, cardId });
    } else if (centerOnExitRef.current?.sceneId !== scene.id) centerOnExitRef.current = null;
  }, [scene.id]);
  // 리스트 더블클릭 → 텍스트 노드처럼 카드 안에서 키워 순서 바꾸기(Jay 2026-11-11, ListCard expanded)
  const [listPop, setListPop] = useState<{ id: string } | null>(null);
  const [viewTextModal, setViewTextModal] = useState<string[] | null>(null); // View 텍스트 보기 모달 내용
  // 떠 있는 동안 Esc 는 이 창들이 갖는다(맨 위 겹만 닫힌다) — 뒤 보드의 단축키도 쉰다(lib/keyGate).
  useEscapeClose(() => setViewTextModal(null), !!viewTextModal);
  // 두 창 모두 막이 있는 모달 — 떠 있는 동안 초점을 창 안에 둔다(lib/keyGate '모달의 초점'). 닫으면 연 자리(보드의 단추)로 돌아간다.
  const viewTextRef = useRef<HTMLDivElement>(null);
  useModalFocus(viewTextRef, !!viewTextModal);
  const [viewTimeline, setViewTimeline] = useState<{ viewId: string; clips: TimelineClip[] } | null>(null); // View 재생 타임라인(연속 재생) — 어느 View 의 클립들
  const [editTextId, setEditTextId] = useState<string | null>(null); // 편집 중인 텍스트/제목 노드(그 외엔 @토큰 알약 미리보기)
  const [tableSelection, setTableSelection] = useState<TableSelection | null>(null);
  const tableSelectionRef = useRef(tableSelection); tableSelectionRef.current = tableSelection;
  const [tableGhost, setTableGhost] = useState<TableGhost | null>(null); // 표 도구 미리보기 — 끌어 정한 칸 수, 한 번 더 누르면 만든다
  const tableGhostRef = useRef(tableGhost); tableGhostRef.current = tableGhost;
  useEffect(() => { setTableGhost(null); }, [railTool, scene.id]); // 도구·캔버스를 바꾸면 미리보기는 사라진다
  const tableInputRef = useRef<(() => void) | null>(null);
  const tableDragFinishRef = useRef<(() => void) | null>(null);
  const editTextIdRef = useRef<string | null>(null);
  editTextIdRef.current = editTextId;
  // 편집 중이던 노드가 사라지면(삭제·undo·씬 전환) 편집 상태 해제 — 유령 editTextId 가 남아
  // 일반 캔버스 단축키를 계속 차단하지 않게 한다(Ctrl+C는 키보드 훅에서 별도로 안전 우선 처리).
  useEffect(() => {
    if (editTextId && !cards.some((c) => c.id === editTextId)) setEditTextId(null);
  }, [cards, editTextId]);
  const caretPosRef = useRef<Map<string, number>>(new Map()); // 텍스트 노드별 마지막 캐럿 위치 — 재편집 시 그곳으로 복원
  const [popupSel, setPopupSel] = useState<Set<string>>(new Set()); // 팝업 내 다중선택(gid)
  const [resolveHighlightedIds, setResolveHighlightedIds] = useState<Set<string>>(new Set());
  // I 로 연 창에서 고른 노드의 결과 — 다빈치가 고른 것처럼 필터와 무관하게 보인다(안 보이면 고를 수 없다, Codex 묶음 리뷰 10 [3]). 직접 고르면 풀린다.
  const [pickShownId, setPickShownId] = useState<string | null>(null);
  // 직접 선택(클릭·범위·마퀴)은 기존 라임 표시로 돌아간다. Resolve 신호만 별도 강조한다.
  const setUserPopupSel = useCallback((next: React.SetStateAction<Set<string>>) => {
    setResolveHighlightedIds(new Set());
    setPickShownId(null);
    setPopupSel(next);
  }, []);
  const [gripDragging, setGripDragging] = useState(false); // 결과 창의 카드를 끄는 중 — 백드롭 클릭통과(프롬프트로 드롭)
  // 다빈치가 고른 결과로 창의 격자를 한 번 옮긴다(격자의 이동 장치). focus = 그 카드가 방향키·Shift 범위 선택의 기준이 된다.
  const [variantScroll, setVariantScroll] = useState<{ generationId: string; nonce: number; focus: true } | null>(null);
  const sceneFileRef = useRef<HTMLInputElement>(null); // 씬 불러오기 파일 인풋(숨김)
  // 씬 패널(Import·Export·레퍼런스 찾기) — 평소 숨김, '레퍼런스 찾기'가 도는 동안만 그 탭 밑에 진행을 보인다. 단추는 탭 설명 창·우클릭 메뉴가 부른다
  //  (휠 클릭으로 열던 길은 12-02 Jay 가 휠 클릭을 '별도 창'으로 바꾸며 지웠다). 숨김은 CSS(opacity)로 —
  // 언마운트하면 'Import' 파일 선택창이 열린 사이 hidden input 이 사라져 선택이 무시된다.
  const ioPanelRef = useRef<HTMLDivElement>(null);
  const [ioPanelLeft, setIoPanelLeft] = useState<number | null>(null);
  // '레퍼런스 찾기' 도는 중 — 이 씬에서 누른 것만 표시한다(씬을 바꾸면 그 씬은 평소 단추). 도는 동안 패널을 숨기지 않는다.
  const [findRun, setFindRun] = useState<{ sceneId: string; count: number; ctrl: AbortController } | null>(null);
  const finding = findRun?.sceneId === scene.id ? findRun : null;
  const ioPanelVisible = !!finding;
  // 탭 자리는 그린 뒤에 잰다 — 다른 탭에서 누르면 그 탭이 켜지며 커져서 누른 순간의 자리와 달라진다. 열린 동안 보드가 좁아지면 다시 잰다.
  useLayoutEffect(() => {
    if (!ioPanelVisible) return; // 탭 설명 창에서 누른 '레퍼런스 찾기'가 도는 동안 패널이 탭 밑에 뜬다
    const place = () => {
      const board = scrollRef.current?.getBoundingClientRect();
      const tabs = [...document.querySelectorAll<HTMLElement>("[data-scene-tab]")];
      const tab = tabs.find((element) => element.dataset.sceneTab === scene.id)?.getBoundingClientRect();
      if (!board || !tab) return;
      setIoPanelLeft(sceneIoPanelLeft(tab.left - board.left, tab.right - board.left, board.width, ioPanelRef.current?.offsetWidth ?? 0));
    };
    place();
    if (!scrollRef.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(place);
    observer.observe(scrollRef.current);
    return () => observer.disconnect();
  }, [ioPanelVisible, scene.id, finding?.count]);
  // 팝업이 '모달 레이어'인지·그 선택을 전역 keydown 에서 읽기 위한 ref(빈-deps 핸들러용).
  const cardMenuRef = useRef(cardMenu);
  cardMenuRef.current = cardMenu;
  const popupSelRef = useRef(popupSel);
  popupSelRef.current = popupSel;
  const handledResolveSelectionRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    onResolvePopupChange?.(cardsSceneId === scene.id && cards.some((card) => card.id === cardMenu)
      ? { sceneId: scene.id, cardId: cardMenu! } : null);
    return () => onResolvePopupChange?.(null);
  }, [cardMenu, cardsSceneId, scene.id, cards, onResolvePopupChange]);
  useEffect(() => {
    // 창이 바뀌면 먼저 초기화한다. Resolve 신호는 아래에서 열린 창을 확인한 뒤 적용·소비한다.
    setPopupSel(new Set());
    setResolveHighlightedIds(new Set());
    setPickShownId(null);
    setVariantScroll(null);
  }, [cardMenu, scene.id]);
  // I 로 연 '생성 결과' 창(Jay 12-04 시안 ⑱ ⑤) — 노드에 보이던 결과를 고르고 보이게. 위 초기화 뒤에 돈다(같은 커밋의 초기화가 지우지 않게).
  //  nonce 는 음수 — 다빈치 고르기의 nonce 와 겹치지 않게(격자는 nonce 가 바뀌어야 다시 옮긴다).
  const [variantPick, setVariantPick] = useState<{ cardId: string; generationId: string } | null>(null);
  const variantPickSeq = useRef(0);
  useEffect(() => {
    if (!variantPick) return;
    setVariantPick(null);
    if (variantPick.cardId !== cardMenu) return;
    setPickShownId(variantPick.generationId);
    setPopupSel(new Set([variantPick.generationId]));
    setVariantScroll({ generationId: variantPick.generationId, nonce: -++variantPickSeq.current, focus: true });
  }, [variantPick, cardMenu]);
  // 반드시 초기화 effect 뒤에서 실행: 팝업이 열린 커밋에서 초기화 → 선택 순서를 보장한다.
  useEffect(() => {
    if (!resolveSelection || resolveSelection.sceneId !== scene.id) return;
    if (cardsSceneId !== scene.id) return;
    if (handledResolveSelectionRef.current === resolveSelection.nonce) return;
    if (Date.now() - resolveSelection.at > 30_000) {
      handledResolveSelectionRef.current = resolveSelection.nonce;
      onResolveSelectionConsumed?.(resolveSelection.nonce);
      return;
    }
    const consume = () => {
      handledResolveSelectionRef.current = resolveSelection.nonce;
      onResolveSelectionConsumed?.(resolveSelection.nonce);
    };
    const clearResolveSelection = () => {
      // Resolve가 만든 선택만 지운다. 이후 직접 클릭으로 고른 라임 선택은 별도 상태다.
      if (!resolveHighlightedIds.size) return;
      setPopupSel((current) => new Set([...current].filter((id) => !resolveHighlightedIds.has(id))));
      setResolveHighlightedIds(new Set());
    };
    const generationIds = resolveSelectionGenerationIds(resolveSelection.generationIds, resolveSelection.generationId);
    if (!generationIds.length) {
      clearResolveSelection();
      consume();
      return;
    }
    const multiple = Math.max(generationIds.length, resolveSelection.selectedCount ?? 0) > 1;
    const openCard = cards.find((card) => card.id === cardMenu);
    const stayInOpenPopup = !resolveSelection.openPopup || resolveSelection.truncated || (multiple && !!openCard);
    const targetCard = stayInOpenPopup ? openCard : resolveCardForGeneration(cards, cardMenu, generationIds);
    // 씬 전환 첫 렌더에는 내부 cards가 직전 씬 값일 수 있다. cards가 새 씬으로 동기화되면
    // 이 effect가 다시 돌아오고, 실제 목표를 찾은 시점에만 nonce를 소비한다.
    if (!targetCard) {
      if (stayInOpenPopup) consume();
      return;
    }
    const targetIds = new Set(generationIds);
    const matchedIds = variantIds(targetCard).filter((id) => targetIds.has(id));
    if (!matchedIds.length) {
      clearResolveSelection();
      consume();
      return;
    }
    if (targetCard.id !== cardMenu) {
      setCardMenu(targetCard.id);
      return;
    }
    setPopupSel(new Set(matchedIds));
    setResolveHighlightedIds(new Set(matchedIds));
    // 첫 대상으로 창의 격자를 옮기고, 그 카드를 Shift 범위·방향키의 기준으로 삼는다(격자가 대상이 그려진 뒤에 옮긴다).
    setVariantScroll({ generationId: matchedIds[0], nonce: resolveSelection.nonce, focus: true });
    consume();
  }, [resolveSelection, scene.id, cardsSceneId, cards, cardMenu, resolveHighlightedIds, onResolveSelectionConsumed]);
  // ── '생성 결과' 창의 표시 목록·선택 ──
  // 표시: 그 카드의 결과를 최신순으로. 툴바 필터에 안 맞는 것과(회색 숨김이 켜져 있으면) 비활성은 **걸러 낸다** — 단 다빈치가
  //  고른 것은 필터와 무관하게 보인다(안 보이면 연동이 '아무 일도 안 한 것'이 된다). 데이터가 아직 안 온 결과·지운 결과는 그리지 않는다.
  // 선택: 조작(선택 막대·색·비활성·끌기·일괄)은 **보이는 것**에만 걸린다 — 필터로 가려진 카드가 선택에 남아 같이 지워지면 안 된다.
  const variantView = useMemo(() => {
    const card = cardMenu ? cards.find((c) => c.id === cardMenu) : undefined;
    if (!card) return null;
    const ts = (g: Generation) => {
      if (typeof g.sort_ts === "number") return g.sort_ts;
      const t = Date.parse(g.created_at);
      return Number.isNaN(t) ? 0 : t;
    };
    const ids = variantIds(card);
    const filters = { typeFilter, colorFilter, tagFilter, sharedOnly, reviewFilter, resolveKeys, commentOnly, finalOnly, hideFailed };
    const shown = ids
      .map((id) => ownEntry(genData, id))
      .filter((g): g is Generation => !!g && !g.deleted)
      .filter((g) => {
        const picked = resolveHighlightedIds.has(g.id) || g.id === pickShownId;
        if (picked && !(sharedOnly && reviewFilter === "resolve")) return true;
        return matchesBoardFilters(g, filters) && (picked || !(grayOn && disabledIds.has(g.id)));
      })
      .sort((a, b) => ts(b) - ts(a));
    // 선택에 남겨 둘 수 있는 것 = 보이는 것 + 데이터가 아직 안 온 것(곧 보일 것 — 다빈치가 방금 고른 결과를 선택에서 떨구지
    //  않는다). **조작 대상은 보이는 것(shownIds)뿐이다** — 안 불러온(또는 서버에서 사라진) id 에 비활성·색이 걸리면 안 된다.
    const shownIds = new Set(shown.map((g) => g.id));
    const selectable = new Set(shownIds);
    for (const id of ids) if (!ownEntry(genData, id)) selectable.add(id);
    const dimIds = new Set(shown.filter((g) => !inBoardFolder(g, folderSel)).map((g) => g.id));
    return { card, total: shownVariantCount(card, genData, isGenGone), shown, shownIds, selectable, dimIds }; // 휴지통 결과는 수에서도 뺀다(격자처럼)
  }, [cardMenu, cards, genData, isGenGone, resolveHighlightedIds, pickShownId, disabledIds, grayOn, folderSel,
    typeFilter, colorFilter, tagFilter, sharedOnly, reviewFilter, resolveKeys, commentOnly, finalOnly, hideFailed]);
  const variantViewRef = useRef(variantView);
  variantViewRef.current = variantView;
  // 가려진 카드는 선택에서도 뺀다(다시 보이게 됐을 때 '고른 적 없는데 골라져 있는' 일이 없게).
  useEffect(() => {
    if (!variantView) return;
    const kept = [...popupSel].filter((id) => variantView.selectable.has(id));
    if (kept.length !== popupSel.size) setPopupSel(new Set(kept));
  }, [variantView, popupSel]);
  // 창에 보이는 선택(격자·선택 막대가 쓰는 것) — 보이는 카드만. 개수가 화면의 카드 수와 맞아야 한다.
  const variantSelected = useMemo(
    () => (variantView ? new Set([...popupSel].filter((id) => variantView.shownIds.has(id))) : popupSel),
    [popupSel, variantView],
  );
  // 전역 단축키(빈 deps 핸들러)가 읽는 '지금 조작 대상' — 렌더된 선택이 아니라 ref 로, 보이는 것만.
  const variantTargetIds = () => {
    const view = variantViewRef.current;
    const ids = [...popupSelRef.current];
    return view ? ids.filter((id) => view.shownIds.has(id)) : ids;
  };
  const escBlockedRef = useRef(escBlocked);
  escBlockedRef.current = escBlocked;
  // 가위(연결 자르기) — 후디니식: Y 를 누르고 있는 동안만 활성. 좌드래그로 궤적을 그리고 지나간
  // 연결선을 빨갛게 표시(예고)했다가, 마우스를 떼면 그 선들을 실제로 끊는다.
  const [cutHeld, setCutHeld] = useState(false); // Y 키를 누르고 있는 중
  const [cutStroke, setCutStroke] = useState<{ x: number; y: number }[] | null>(null); // 드래그 궤적(캔버스 좌표)
  const [edgesToCut, setEdgesToCut] = useState<Set<string>>(new Set()); // 끊을 예정(빨강) 연결 id
  // 줄 맞추기 — 후디니식(Jay 11-26): A 를 누르고 있는 동안 왼쪽 끌기 = 고른 카드를 끄는 방향으로 한 줄(lib/sceneLayout alignNodes)
  const [alignHeld, setAlignHeld] = useState(false);
  const [alignGhost, setAlignGhost] = useState<{ id: string; x: number; y: number; w: number; h: number }[] | null>(null); // 놓일 자리(캔버스 좌표)
  // 순서변경 드래그 — 삽입 위치 흰 선(화면좌표·fixed) + 잡고 있는 항목(흐리게)
  const [reorderLine, setReorderLine] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const [reorderFrom, setReorderFrom] = useState<string | null>(null);
  // 리스트/렌더 행 선택 — listId 스코프의 항목(cid) 집합. 클릭=단일, Ctrl+클릭=복수 토글.
  //  선택 후 그립 드래그하면 선택 전부 함께 이동, 렌더는 선택 전부 일괄 체크/해제.
  const [rowSel, setRowSel] = useState<{ listId: string; cids: Set<string> }>({ listId: "", cids: new Set() });
  const rowSelRef = useRef(rowSel);
  rowSelRef.current = rowSel;
  const toggleRowSel = (listId: string, cid: string, additive: boolean) => {
    setRowSel((prev) => {
      if (additive && prev.listId === listId) {
        const cids = new Set(prev.cids);
        cids.has(cid) ? cids.delete(cid) : cids.add(cid);
        return { listId, cids };
      }
      return { listId, cids: new Set([cid]) };
    });
  };
  // 씬 전환 = 선택 해제. 같은 씬이라도 외부(생성 결과 바인딩·프롬프트 순서변경)에서 cards/edges 가
  // 바뀌면 반영하되 선택은 유지 — 끄는 중에 밖에서 바뀌면 끌기가 쥔 값을 받은 값 위에 다시 얹는다(아래 replaced).
  // '마지막으로 본' 표시 — 모듈 store 라 구성 탭을 벗어나 언마운트돼도 값이 남는다.
  // 생성물 변경(휴지통 이동·복원 등) 때 다시 읽는 것까지 훅이 맡는다 — 생성 탭과 같은 훅.
  const genViews = useGenerationViewsSynced(scene.id);

  // 컬링 다시 확정 판정의 자료 — 같은 렌더의 카드 사각형(늘 그리는 카드 제외)·일반 연결선 끝점 상자를 layout 단계에서 한 묶음으로 넣는다(아래)
  const cullItemsRef = useRef<SceneCullItems>({ cards: [], edges: [] });
  // 카드·그룹을 쥐고 있나 — 줌 뒤의 쉼 정리가 끄는 중에 판을 다시 그리지 않게 미룬다(아래 moveHeldRef 를 선언 뒤에 이어 준다)
  const interactingRef = useRef<() => boolean>(() => false);
  // 다른 페이지 퀵마크 요청(lib/quickmarks) — 그 씬이 열려 카메라를 설치할 때 그 화면으로. 설치 직전 확인(pageJumpOkRef)은 아래 pageList 뒤에서 채운다.
  const pageJumpRef = useRef<(ScenePageJump & { account: string; rootId: string }) | null>(null);
  const pageJumpOkRef = useRef<(jump: ScenePageJump) => boolean>(() => false);
  // GPU 판이 그리는 동안(gpu 단계) — DOM 카드를 안 그리므로 컬링 범위를 다시 확정하지 않는다(판을 다시 그리지 않게). 돌아올 때 한 번 확정.
  const gpuViewRef = useRef(false);
  // 카메라 기록 대상 — 아래 canvasSession 뒤 렌더에서 채운다. viewport 는 씬이 바뀔 때만 읽어 설치한다(lib/useSceneViewport).
  const cameraOwnerRef = useRef<CanvasTarget | null>(null);
  const unifiedCameraRef = useRef(false);
  const {
    scrollRef,
    canvasRef,
    gridRef,
    zoomRef,
    panRef,
    minimapUpdateRef: mmUpdateRef,
    viewRect,
    liveView,
    commitLiveView,
    getCamera,
    toCanvas,
    toMoveCanvas,
    navigateTo,
    frameRects,
    stepZoom,
    beginPan,
    leaveCamera,
    cancelSettle: cancelViewSettle,
    cameraSource,
    contentOffset,
    getQuickmarkCenter,
    jumpToCenter,
    isPanning,
  } = useSceneViewport<CanvasTarget>({
    sharedCamera: () => unifiedCameraRef.current,
    sceneId: scene.id,
    camera: scene.camera,
    cameraOwnerRef,
    // 기록은 잴 때의 target(씬·계정)으로 간다 — 씬을 바꾸는 틈·떠난 뒤에도 그 씬에 쓰인다(지금 활성 씬으로 만들지 않으므로 틈에 버릴 까닭이 없다).
    onCameraChange: onCameraChange && ((camera, target) => {
      if (target.accountNamespace !== getAccountNamespace()) return true; // 계정이 바뀐 대기 — 쓰지 않고 버린다(정상 계정 전환은 페이지를 다시 읽는다)
      // 카메라를 저장하기 전에 밀린 편집을 먼저 확정한다 — 카메라만 저장해도 저장소가 돌려주는 씬의 카드는 '마지막으로 저장한 것'이라,
      //  아직 저장 안 된 좌표·글이 그 값으로 덮였다(끄는 중 화면 맞춤 F·휠 줌 → 추가 이동 없이 놓으면 옛 자리가 저장됐다 — Codex 코드 리뷰).
      //  이 판이 지금 그 씬을 그릴 때만 — 떠난 씬의 밀린 편집은 전환 직전(selectScene)의 확정이 이미 넘겼다.
      if (!switchingRef.current && target === canvasTargetRef.current) flushPendingRef.current();
      return onCameraChange(camera, target);
    }),
    cullingEnabled: CULL_ENABLED,
    gridSize: GRID,
    // 가운데 버튼으로 끄는 동안·줌: 새로 붙일 카드·선이 없으면 확정하지 않는다(다시 그리기 생략). 씬을 바꾸는 틈엔 늘 확정.
    shouldCommitView: (committed: SceneViewRect | null, next: SceneViewRect) =>
      !committed || switchingRef.current || ((!gpuViewRef.current || marqueeActiveRef.current) && sceneCullNeedsCommit(sceneCullRect(committed), sceneCullRect(next), cullItemsRef.current)),
    // 줌을 쉬었을 때의 정리: 붙이거나 뗄 카드·선이 있을 때만(확대로 화면 밖이 된 카드를 떼어 낸다)
    cullSetChanged: (committed: SceneViewRect | null, next: SceneViewRect) =>
      !committed || switchingRef.current || ((!gpuViewRef.current || marqueeActiveRef.current) && sceneCullSetChanged(sceneCullRect(committed), sceneCullRect(next), cullItemsRef.current)),
    isInteracting: () => interactingRef.current(),
    pageJumpRef,
    pageJumpValid: (jump) => pageJumpOkRef.current(jump),
  });
  // ── GPU 보기 모드(docs/status/캔버스_GPU판설계_2026-11-11.md) — 설정 ▸ 화면 'GPU 모드' ON 일 때만(바꾸면 바로 따른다). 꺼져 있으면 아래 훅은
  //  이벤트를 보내지 않아 상태가 그대로이고(phase dom), 그릴 모델도 만들지 않는다. 씬은 카드가 속한 씬(cardsSceneId) — 바꾸는 틈에 옛 씬의
  //  카드로 새 씬을 미지원으로 막지 않게.
  unifiedCameraRef.current = unifiedEnabled;
  const unifiedHitRef = useRef<(x: number, y: number) => UnifiedHit | null>(() => null);
  // GPU 판이 그림을 그릴 수 없다고 알린 카드 — 그 카드 객체 그대로인 동안만 미지원으로 센다(옮기거나 그림을 바꾸거나 지우면 풀려, 모드 단추로
  //  다시 켤 수 있다). 늦은·취소된 결과는 아틀라스가 걸렀다(Codex 리뷰 5·6차).
  const [gpuUndrawable, setGpuUndrawable] = useState<ReadonlyMap<string, { card: SceneCard; sceneId: string }>>(() => new Map());
  const cardsSceneIdRef = useRef(cardsSceneId);
  cardsSceneIdRef.current = cardsSceneId;
  // sceneId = 그 알림을 낸 아틀라스 세대의 씬 — 씬을 바꾸는 틈의 옛 씬 결과가 같은 id 의 새 씬 카드를 막지 않게(Claude 리뷰 7차 P3)
  const onGpuUndrawable = useCallback((id: string, sceneId: string) => {
    if (sceneId !== cardsSceneIdRef.current) return;
    const card = cardsRef.current.find((c) => c.id === id);
    if (card) {
      setGpuUndrawable(m => m.get(id)?.card === card && m.get(id)?.sceneId === sceneId ? m : new Map(m).set(id, { card, sceneId }));
    }
  }, []);
  // GPU 판 굽기가 디코드하며 안 그림 원본 크기 — 한 장짜리 레퍼런스만 진짜 카드가 그림을 띄울 때와 같은 비율을 배운다(처음 마우스를 올릴 때
  //  카드 크기가 바뀌지 않게, 12-17). 생성 카드는 생성 설정 비율이 있고 생성 중엔 원천이 로고라 배우지 않는다
  const onGpuImageSize = useCallback((id: string, size: { w: number; h: number }) => {
    if (cardsSceneIdRef.current !== cardsSceneId) return;
    const card = cardsByIdRef.current.get(id);
    if (card?.kind === "reference" && card.refs?.length === 1) learnMediaRatioRef.current?.(id, size.w, size.h);
  }, [cardsSceneId]);
  const gpuKindsUnsupported = useMemo(() => gpuFlag && cards.some((c) => !BOARD_KINDS.has(c.kind)), [gpuFlag, cards]);
  const gpuDecodeFailed = gpuFlag && cards.some(c => {
    const failed = gpuUndrawable.get(c.id);
    return failed?.card === c && (!unifiedEnabled || failed.sceneId === cardsSceneId);
  });
  const gpuUnsupported = !unifiedEnabled && (gpuKindsUnsupported || gpuDecodeFailed);
  const gpu = useGpuBoardMode({
    flash: flashMsg,
    flag: gpuFlag,
    sceneId: cardsSceneId,
    unsupported: gpuUnsupported,
    unified: unifiedEnabled,
    resourceFailed: unifiedEnabled && gpuDecodeFailed,
    cameraSource,
    busy: !!(editTextId || draggingIds.length || tempWire || cutHeld || alignHeld || cardMenu || nodePicker || modelModalId || comfyModalId || listPop
      || viewTextModal || viewTimeline || colorPopId || editingGroupId),
  });
  // 하나의 판을 끄는 렌더에서도 DOM을 잇는다. flag effect를 기다리면 빈 옛 덧판 경로를 한 번 거친다.
  const gpuView = gpu.mode.phase === "gpu" && (!unifiedFlag || gpuFlag);
  const unifiedView = unifiedEnabled && gpuView;
  // GPU 준비 표시 — 장면을 연 뒤 첫 준비는 판 위 흐린 막(Jay 12-17 시안 B), 그 뒤 다시 하는 준비는 줌 막대 옆 알약(12-16)
  const gpuPreparing = unifiedEnabled && (gpu.mode.phase === "preparing" || gpu.mode.phase === "probing");
  const prepVeilMemo = useRef({ sceneId: "", token: -1 });
  const gpuPrepVeil = firstPrepVeil(prepVeilMemo.current, gpuPreparing, gpu.mode.sceneId, gpu.mode.token, gpu.mode.idle);
  const cardEditAllowed = gpu.editAllowed || unifiedEnabled;
  // 결과 수 배지도 줌과 함께 0.75~1.5 배(Jay 12-01) — 결과가 하나라도 있는 New·Comfy 카드가 있을 때만 카메라를 듣는다.
  //  배지 조건(variantBadgeCount — 둘 이상, 또는 대표가 휴지통에 가고 하나 남음 = '1')을 모두 덮는 넓은 조건이라 배지를 놓치지 않는다(Codex 리뷰)
  //  페이지 카드 이름표도 같은 배율로 묶는다(Jay 12-02) — 페이지 카드가 있으면 켠다
  //  훅 호출은 덧판(gpuOverlayId) 아래 — GPU 판에서 덧판이 없으면 DOM 배지가 없어 쓰지 않는다
  const hasResultBadges = useMemo(() => cards.some(card => card.kind === "page" || card.kind === "kt" || ((card.kind === "generation" || card.kind === "comfy") && variantIds(card).length > 0)), [cards]);
  const showObjectToolbar = !gpuFlag || cardEditAllowed;
  const showSelectionToolbar = showObjectToolbar && !variantView;
  useEffect(() => { if (insideCard || !showObjectToolbar) setRailTool("select"); }, [insideCard?.id, showObjectToolbar]);
  gpuViewRef.current = gpuView;
  // GPU 판에서 돌아오면 지금 화면 범위로 컬링을 한 번 확정한다(그리는 동안 확정을 멈췄다)
  const gpuWasViewRef = useRef(false);
  useEffect(() => {
    if (gpuWasViewRef.current && !gpuView) commitLiveView();
    gpuWasViewRef.current = gpuView;
  }, [gpuView, commitLiveView]);
  // 사용자 편집 허용(isFrozen 과 따로) — probing·gpu 단계는 보기 모드. 입력 진입점이 렌더 밖에서 읽는다.
  const gpuEditRef = useRef(cardEditAllowed);
  gpuEditRef.current = cardEditAllowed;
  // 모드 단추·` 키 — 그림 때문에(종류는 지원) 막힌 씬이면 그림 기록을 지우고 처음부터 다시 검사한다(그림이 그대로면 또 알려 DOM 으로 돌아간다).
  //  카드 객체는 그대로인데 그림만 바뀐 경우(생성 결과 자료만 갱신·리스트의 원본 연결 변경)에도 다시 켤 수 있게(Codex 리뷰 7차).
  const gpuToggle = () => {
    if (unifiedEnabled) return;
    const m = gpu.mode;
    if (m.phase === "dom" && !m.userDom && !m.locked && m.reason === "unsupported" && !gpuKindsUnsupported && gpuUndrawable.size) {
      setGpuUndrawable(new Map());
      gpu.dispatch({ type: "unsupported", sceneId: cardsSceneId, unsupported: false });
      gpu.dispatch({ type: "user-mode", mode: "gpu" });
      return;
    }
    gpu.toggle();
  };
  /** 판 위의 입력인가(보드 배경·점 격자·GPU 판·카드 층) — 덧판(읽기 카드)과 판 밖의 창·단추·미니맵은 아니다 */
  const onGpuPlate = (e: React.SyntheticEvent) => {
    const t = e.target as HTMLElement;
    if (t === e.currentTarget) return true;
    return !t.closest?.(".scene-gpu-overlay") && !!t.closest?.(".scene-canvas, .scene-grid, .scene-gpu-board");
  };
  // 캔버스 위 마지막 마우스 좌표(클라이언트) — 선택 없이 n 눌렀을 때 이 위치에 카드 생성.
  const lastMouseRef = useRef<{ x: number; y: number; over: boolean }>({ x: 0, y: 0, over: false });
  const edgesRef = useRef(edges);
  edgesRef.current = edges;
  const selectedGroupIdsRef = useRef(selectedGroupIds);
  selectedGroupIdsRef.current = selectedGroupIds;

  // 전역 어셋 버전 표 구독 — 어셋 원본이 바뀌어 버전이 갱신되면 리렌더돼 카드 썸네일 URL 을 다시 만든다.
  useSyncExternalStore(subscribeAssetVersions, assetVersionsSnapshot, assetVersionsSnapshot);
  const assetFolderCounts = useSceneAssetFolderCounts(cards);
  // Comfy '생성중' 모듈 store 구독 — 탭 전환(언마운트·재마운트)에도 실행중 표시가 살아있게(#2).
  const comfyRunningVersion = useSyncExternalStore(subscribeComfyRunning, getComfyRunningVersion, getComfyRunningVersion);
  // 서버에 없는 레퍼런스 판정(assets.locate) 구독 — 판정이 오면 레퍼런스 카드를 빨간 테두리로 다시 그린다.
  useSyncExternalStore(subscribeRefServerStatus, getRefServerStatusVersion, getRefServerStatusVersion);
  const refWorkspaceId = sceneRefWorkspaceId(scene); // 판정 열쇠의 공간 — 자동 복구가 물을 때와 같은 도우미

  // 카드가 참조하는 어셋 프로젝트들(only 로 제한 가능)을 다시 읽어 전역 버전 표를 갱신한다.
  // 프로젝트별 in-flight 로 중복 조회를 막는다. 포커스 재조회(Phase 1)와 실시간 변경 수신(Phase 2) 공용.
  const assetVerInFlight = useRef<Set<string>>(new Set());
  const refreshAssetVersions = useCallback((only?: string[], srcCards?: SceneCard[], fresh = false) => {
    // srcCards 를 주면 그 목록으로(씬 전환 직후엔 내부 cardsRef 가 아직 이전 씬이라, prop scene.cards 를 넘겨 정확히).
    const refs = (srcCards ?? cardsRef.current).flatMap((c) => c.refs || []);
    runAssetVersionRefresh(assetProjectsFromRefs(refs, only), assetVerInFlight.current, fresh);
  }, []);

  // Phase 0(초기 로드): 카드가 처음 생기면 즉시 최신 버전 확인 — 포커스/WS 신호를 기다리지 않는다.
  // 새로고침 직후엔 localStorage 의 '마지막 본 버전'으로 먼저 그리는데, 앱을 안 보는 사이 원본이
  // 바뀌었을 수 있어 여기서 한 번 맞춘다(바뀐 게 없으면 버전 동일 → 리렌더 없음).
  const didInitVerRefreshScene = useRef<string | null>(null);
  useEffect(() => {
    // 씬별 1회 — 씬 전환 후 새 씬도 최초 1회 버전 맞춤. ★scene.cards(prop=새 씬 카드)로 판정·조회 —
    //  내부 cards state 는 전환 직후 한 박자 늦어(이전 씬), 그걸 쓰면 새 씬을 옛 카드로 '처리완료' 표시해 버린다.
    if (didInitVerRefreshScene.current === scene.id || scene.cards.length === 0) return;
    didInitVerRefreshScene.current = scene.id;
    refreshAssetVersions(undefined, scene.cards, true);
  }, [scene.id, scene.cards, refreshAssetVersions]);

  // Phase 1(안전망): 창을 다시 볼 때(포커스/탭 전환) 최신 버전 확인 — watchdog 이 없거나 놓친 경우 대비.
  useEffect(
    () => addFocusRefreshListener(() => refreshAssetVersions(undefined, undefined, true)),
    [refreshAssetVersions],
  );

  // Phase 2(실시간): 어셋 파일 변경 신호(WS→BroadcastChannel) 수신 → 변경된 프로젝트 중 카드가 참조하는
  // 것만 즉시 다시 읽어 버전 표 갱신(새로고침·포커스 불필요). 변경 목록이 비면 카드의 전 프로젝트를 갱신.
  useEffect(() => {
    const bc = openAssetBroadcast();
    if (!bc) return;
    bc.onmessage = (event) => {
      if (event.data?.type !== ASSET_CHANNEL_MESSAGES.assetsUpdated) return;
      const changed: string[] = Array.isArray(event.data.projects) ? event.data.projects : [];
      refreshAssetVersions(changed.length ? changed : undefined);
    };
    return () => bc.close();
  }, [refreshAssetVersions]);
  const cardEls = useRef<Record<string, HTMLDivElement | null>>({});
  const gpuSelectionPreviewRef = useRef<((cards: ReadonlySet<string> | null, groups: ReadonlySet<string> | null, order: readonly string[]) => void) | null>(null);
  const marqueePreviewRef = useRef<{ cards: ReadonlySet<string>; groups: ReadonlySet<string> | null; order: string[] } | null>(null);
  // 범위 선택 미리보기(Jay 2026-09-30 b안) — 끄는 동안에는 선택 상태를 바꾸지 않고 카드·그룹의 선택 표시만 직접 켜고 끈다.
  //  연결선 색·미니맵·카드 위 조절 칸은 확정 때 바뀐다. cards 가 없으면(null) 마지막으로 그린 선택대로 되돌린다 — 훅이
  //  확정 직전에, 씬 전환은 버린 끌기를 지울 때 부른다. 그 뒤 React 는 이전 속성과 비교해 바뀐 카드의 클래스만 다시 쓴다.
  const paintMarqueePreview = useCallback((cards?: ReadonlySet<string> | null, groups?: ReadonlySet<string> | null) => {
    const cardSel = cards ?? selectedRef.current;
    const locked = cards ? immovableCardIdsRef.current : lockedCardIdsRef.current;
    for (const [id, el] of Object.entries(cardEls.current)) {
      if (!el) continue;
      const on = cardSel.has(id) && !locked.has(id);
      el.classList.toggle("sel", on);
      // 완료 생성 카드는 선택 링을 안쪽 노드가 그린다(scene.css .scene-card.has-node.sel) — 함께 켠다.
      if (el.classList.contains("has-node")) el.querySelectorAll(".linb-node").forEach((node) => node.classList.toggle("sel", on));
    }
    const groupSel = cards ? groups : selectedGroupIdsRef.current;
    if (!groupSel) return;
    canvasRef.current?.querySelectorAll<HTMLElement>(".scene-group[data-group-id]").forEach((el) => {
      const on = groupSel.has(el.dataset.groupId as string);
      el.classList.toggle("selected", on);
      el.dataset.selected = on ? "true" : "false";
    });
  }, [canvasRef]);
  const heightsRef = useRef<Record<string, number>>({});
  const widthsRef = useRef<Record<string, number>>({}); // head 등 폭도 내용에 맞춰 자동측정
  const [heightTick, bumpHeights] = useState(0);
  const [gpuMeasurementTick, bumpGpuMeasurements] = useState(0);
  const gpuMeasuredSizeChanged = useRef(false);
  // 측정 지문 — 크기가 내용에 맞춰 정해지는 카드(레퍼런스 높이 = 장수, 제목 = 글·글씨 크기)의 무엇으로 쟀는가. GPU 보기 모드의 숨은 측정 칸이
  //  지금 지문과 다른 카드만 다시 잰다(DOM 측정도 적어 둔다 — 들어가자마자 전부 다시 재지 않게).
  const measuredSigRef = useRef<Record<string, string>>({});
  // 보기 창 Layout · Card size 틀(Jay 12-10) — 따르지 않는 카드·값을 안 받은 보드는 null(옛 크기). 비율 = 잰 값 → 생성 설정 비율 → 1
  const shapedFrame = (c: SceneCard) => {
    if (!cardShape || !followsCanvasCardShape(c)) return null;
    const ratio = canvasMediaRatios.get(c.id) ?? (c.genId ? paramAspectRatio(generationForCard(c, ownEntry(genData, c.genId))?.params) : null) ?? 1;
    return canvasCardFrame(cardShape, Math.round((c.kind === "reference" ? CARD_W : c.w ?? CARD_W) * cardScale), ratio);
  };
  // 한 장짜리 레퍼런스 썸네일 비율 — 틀을 따를 때만(높이는 이 비율로 그려진 것을 잰다)
  const refThumbRatio = (c: SceneCard) => { const f = c.kind === "reference" ? shapedFrame(c) : null; return f ? f.w / f.h : undefined; };
  const measureSig = (c: SceneCard) => (c.kind === "table" ? tableMeasureSig(c) : c.kind === "memo" ? memoMeasureSig(c) : c.kind === "head" ? `head:${c.text || ""}:${c.fontSize || 0}:${c.fontFamily}:${c.bold}:${c.italic}:${c.bg || ""}` : c.kind === "reference" ? `ref:${c.refs?.length || 0}:${shapedFrame(c)?.w ?? ""}x${shapedFrame(c)?.h ?? ""}` : "");

  // 카드 크기(캔버스 좌표). 레퍼런스·Input·Output 은 고정폭·측정높이(내용에 맞춰 컴팩트, 리사이즈 없음),
  // 그 외(생성/텍스트/모델/리스트)는 사용자가 조절한 w/h(없으면 기본 CARD_W/CARD_H).
  const isAutoCard = (c: SceneCard) =>
    c.kind === "reference" || c.kind === "output" || c.kind === "input";
  // head = 폭·높이 모두 글씨에 맞춘 자동 크기(측정값). 아직 측정 전이면 fallback.
  const isAutoSize = (c: SceneCard) => c.kind === "head";
  const strokeSize = (card: SceneCard) => { try { return normalizeStrokeCard(card); } catch { return { w: 1, h: 1 }; } };
  const widthOf = (c: SceneCard) => shapedFrame(c)?.w ?? (
    c.kind === "page" ? normalizePageCard(c).w! :
    c.kind === "stroke" ? strokeSize(c).w :
    c.kind === "reference"
      ? CARD_W
      : c.kind === "output" || c.kind === "input"
        ? 150
        : c.kind === "head"
          ? widthsRef.current[c.id] || c.w || 160
          : c.kind === "table" ? tableMinimumSize(c.table).w : c.kind === "memo" ? normalizeMemoCard(c).w! : c.w ?? CARD_W);
  // 레퍼런스 높이는 틀을 따라도 잰 값(썸네일 비율로 그려진 카드) — 생성 카드만 틀 높이를 바로 쓴다
  const heightOf = (c: SceneCard) => (c.kind === "generation" ? shapedFrame(c)?.h : undefined) ?? (
    c.kind === "page" ? normalizePageCard(c).h! :
    c.kind === "stroke" ? strokeSize(c).h :
    isAutoCard(c)
      ? heightsRef.current[c.id] || CARD_H
      : c.kind === "head"
        ? heightsRef.current[c.id] || c.h || 48
        : c.kind === "table" ? Math.max(tableMinimumSize(c.table).h, heightsRef.current[c.id] || 0) : c.kind === "memo" ? Math.max(normalizeMemoCard(c).h!, heightsRef.current[c.id] || 0) : c.h ?? CARD_H);

  const onMemoHeight = useCallback((id: string, height: number) => {
    const card = cardsRef.current.find(item => item.id === id);
    if (!card) return;
    // 산 카드의 높이 알림은 종류/폭/배경을 함께 담은 GPU 측정 지문을 덮지 않는다.
    if (unifiedCameraRef.current) {
      // 숨김/미배치 DOM의 0은 유효한 GPU 측정 높이를 지우지 않는다.
      if (!height || height === heightsRef.current[id]) return;
      heightsRef.current[id] = height;
      bumpHeights(n => n + 1);
      return;
    }
    const sig = card.kind === "table" ? tableMeasureSig(card) : memoMeasureSig(card);
    if (height === heightsRef.current[id] && sig === measuredSigRef.current[id]) return;
    heightsRef.current[id] = height;
    measuredSigRef.current[id] = sig;
    bumpHeights(n => n + 1);
  }, []);
  // ── f 키 프레이밍 · 미니맵 이동 공용 카메라 유틸 ──
  // 카드 한 장의 바깥 사각형(캔버스 좌표). 레퍼런스는 실제 측정 높이, 생성은 고정.
  const cardRect = (raw: SceneCard) => {
    const c = displayStrokeCard(raw);
    return { x: c.x, y: c.y, w: widthOf(c), h: heightOf(c) };
  };
  // f 키 — 선택 있으면 그 카드(들) 중심, 없으면 전체 카드. 단일 카드는 과확대 방지로 줌 상한을 낮게.
  const frameView = () => {
    const sel = selectedRef.current;
    const list = sel.size
      ? cardsRef.current.filter((c) => sel.has(c.id))
      : cardsRef.current;
    frameRects(list.map(cardRect), sel.size ? 1.4 : 1.0);
  };

  // 카드 실제 높이 측정 → 연결선 끝점(세로 중앙)을 정확히. offsetHeight 는 scale 영향 없는 레이아웃 높이.
  // 카드 구성(개수·레퍼런스 수)이 바뀔 때만 측정 — 단순 위치 이동(드래그)엔 재측정하지 않는다.
  // 카드 객체는 편집 때 교체된다. 외부 크기 문맥이 바뀌면 측정 지문 캐시도 비운다.
  const structParts = useMemo(() => new WeakMap<SceneCard, string>(), [cardShape, cardScale, genData, heightTick]);
  const structSig = useMemo(() => cards.map(c => {
    const cached = structParts.get(c);
    if (cached !== undefined) return cached;
    const value = c.id + ":" + c.kind + ":" + (c.refs?.length || 0) +
        // head 는 글씨 내용·크기·글꼴·굵기·기울임·배경(여백)이 바뀌면 박스 크기도 달라지므로 재측정 트리거에 포함.
        // 레퍼런스는 보기 창 틀(Layout · Card size · 잰 비율)이 바뀌어도 다시 잰다(Jay 12-10)
        ((c.kind === "memo" || c.kind === "table" || c.kind === "reference") ? ":" + measureSig(c) : c.kind === "head" ? ":" + (c.text || "") + ":" + (c.fontSize || 0) + ":" + c.fontFamily + ":" + c.bold + ":" + c.italic + ":" + (c.bg || "") : "");
    structParts.set(c, value);
    return value;
    // measureSig의 외부 입력은 위 structParts 의존값으로 갱신한다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }).join("|"), [cards, structParts]);

  useLayoutEffect(() => {
    const tracing = nativeDragTraceEnabled() && hasNativeDropTrace(canvasSession.target);
    const measuredAt = tracing ? performance.now() : 0;
    let heightReads = 0, widthReads = 0;
    let changed = false;
    const nextH: Record<string, number> = {};
    const nextW: Record<string, number> = {};
    for (const c of cardsRef.current) {
      if (c.kind === "stroke") continue;
      const el = cardEls.current[c.id];
      if (tracing && el) heightReads++;
      if (el?.offsetHeight) measuredSigRef.current[c.id] = measureSig(c);
      if (tracing && el) heightReads++;
      const h = el?.offsetHeight || heightsRef.current[c.id];
      if (h) nextH[c.id] = h;
      if (h && h !== heightsRef.current[c.id]) changed = true;
      if (c.kind === "head") {
        if (tracing && el) widthReads++;
        const w = el?.offsetWidth || widthsRef.current[c.id];
        if (w) nextW[c.id] = w;
        if (w && w !== widthsRef.current[c.id]) changed = true;
      }
    }
    if (changed) {
      heightsRef.current = nextH;
      widthsRef.current = nextW; // head 만 담김 — widthOf 는 head 에서만 이 값을 참조
      bumpHeights((n) => n + 1);
    }
    if (tracing) traceNativeDropObservation(canvasSession.target, "height_measure", {
      height_reads: heightReads, width_reads: widthReads, count: cardsRef.current.length, elapsed_work_ms: performance.now() - measuredAt,
    }, cardsRef.current);
  }, [structSig]);
  // 보기 창 Masonry 의 실제 비율 — 결과 카드·한 장짜리 레퍼런스 속 그림·영상이 뜨면 잰다(Jay 12-10). load 는 거품이 없어 잡기 단계로 받고,
  //  열 때 한꺼번에 떠도 다시 그리기는 프레임마다 한 번(카드 부품은 그대로 둔다)
  //  GPU 판이 그리는 카드는 DOM 그림이 없다 — 굽기 디코드가 안 원본 크기로 같은 길(learnMediaRatioRef)을 쓴다(onGpuImageSize)
  // 디코드 알림부터 다음 크기 반영까지, 이전 모델로 준비 완료를 알리지 않는다.
  const ratioPending = useRef(false);
  useLayoutEffect(() => { ratioPending.current = false; }, [heightTick, cardShape]);
  const learnMediaRatioRef = useRef<((id: string, w: number, h: number) => void) | null>(null);
  useLayoutEffect(() => {
    const root = scrollRef.current;
    if (!root) return;
    let frame = 0;
    const learn = (id: string, w: number, h: number) => {
      if (!w || !h || Math.abs((canvasMediaRatios.get(id) ?? 0) - w / h) < 0.01) return;
      canvasMediaRatios.set(id, w / h);
      if (cardShape === "masonry" && !frame) {
        ratioPending.current = true;
        frame = requestAnimationFrame(() => { frame = 0; bumpHeights((n) => n + 1); });
      }
    };
    learnMediaRatioRef.current = learn;
    const onMedia = (event: Event) => {
      const media = event.target;
      const [w, h] = media instanceof HTMLImageElement ? [media.naturalWidth, media.naturalHeight]
        : media instanceof HTMLVideoElement ? [media.videoWidth, media.videoHeight] : [0, 0];
      if (!w || !h || !(media as Element).closest(".linb-node, .scene-card-body.single .scene-refthumb")) return;
      const id = (media as Element).closest<HTMLElement>(".scene-card[data-id]")?.dataset.id;
      if (id) learn(id, w, h);
    };
    root.addEventListener("load", onMedia, true);
    root.addEventListener("loadedmetadata", onMedia, true);
    return () => {
      root.removeEventListener("load", onMedia, true);
      root.removeEventListener("loadedmetadata", onMedia, true);
      if (learnMediaRatioRef.current === learn) learnMediaRatioRef.current = null;
      cancelAnimationFrame(frame);
    };
  }, [cardShape]);
  // 보기 창 값이 바뀌면 크기를 쓰는 계산(선·그룹 틀·GPU 판)도 다시 — 크기가 바뀌었다는 신호는 heightTick 하나다(처음 그릴 때는 이미 새 값)
  const shapeKey = `${cardShape ?? ""}:${cardScale}`;
  const shapeKeyRef = useRef(shapeKey);
  useLayoutEffect(() => {
    if (shapeKeyRef.current === shapeKey) return;
    shapeKeyRef.current = shapeKey;
    bumpHeights((n) => n + 1);
  }, [shapeKey]);

  const layerMoveRef = useRef<SceneLayerMove | null>(null);
  // 입력·Undo·저장 정책은 문서 세션이 소유한다. 화면 상태와 ref는 Board에 남긴다.
  const canvasSession = useCanvasSession({
    layerMoveRef,
    beforeFlush: () => { tableDragFinishRef.current?.(); tableInputRef.current?.(); insideInputRef.current?.(); },
    onTableError: flashMsg,
    onComfyLayoutError: (message) => { flashMsg(message); setInsideLayoutNotice(message); },
    generationDataRef: genDataRef,
    cardSize: card => ({ w: widthOf(card), h: heightOf(card) }),
    sourceScene: scene,
    onReceiveScene: (sceneId, switched, replaced) => {
      if (switched) {
        tableInputRef.current = null; setTableSelection(null);
        setCardsSceneId(sceneId);
        setSelected(new Set());
        setSelectedGroupIds(new Set());
        setRowSel({ listId: "", cids: new Set() });
      }
      if (replaced) rebaseDrag();
    },
    sceneId: scene.id,
    initialSnapshot: {
      cards: settleComfyRunning(scene.cards, comfyRunningIn(getAccountNamespace(), scene.id)),
      edges,
      groups: liveSceneGroups(scene.groups),
    },
    sceneIdRef,
    cardsRef,
    edgesRef,
    groupsRef,
    setCards: setCardsNow,
    setEdges: setEdgesNow,
    setGroups: setGroupsNow,
    // 되돌린 화면에는 고른 카드·그룹이 없다 — 카드만 비우면 되돌려 사라진 그룹이 선택에 남아, 그 뒤의 색 키가 없는 그룹에 저장을 냈다
    //  (조작 규칙 44)
    clearSelection: () => {
      tableInputRef.current = null; setTableSelection(null);
      setSelected(previous => previous.size ? new Set() : previous);
      setSelectedGroupIds(previous => previous.size ? new Set() : previous);
    },
    onChange,
    frozenRef: switchingRef,
    // GPU 보기 모드 — 세션 실행점에서도 사용자 변경을 한 번 더 거절(입력 진입점과 둘 다). 표식이 꺼져 있으면 넘기지 않는다.
    ...(gpuFlag ? { editAllowed: () => gpuEditRef.current, onEditRefused: gpu.refuse } : {}),
  });
  const { undo, redo } = canvasSession;
  const commitDocument: typeof canvasSession.commit = useCallback((command) => {
    const changed = canvasSession.commit(command);
    if (changed) setSelected(previous => previous);
    return changed;
  }, [canvasSession.commit, setSelected]);
  const finishTableEditing = () => {
    const finish = tableInputRef.current; tableInputRef.current = null; finish?.();
    if (tableSelectionRef.current?.editing) setTableSelection(previous => previous?.editing ? { ...previous, editing: false } : previous);
  };
  const editSelectedTable = (cardId: string, action: TableAction) => {
    if (action.type !== "text") finishTableEditing();
    const changed = commitDocument({ type: "editTable", cardId, action });
    if (!changed && action.type === "axis" && action.operation !== "move") flashMsg(action.operation === "insert" ? "표는 최대 20열·100줄까지 만들 수 있습니다" : "표의 마지막 줄이나 열은 지울 수 없습니다");
    if (changed && action.type === "axis") { tableSelectionRef.current = { cardId }; setTableSelection({ cardId }); }
    return changed;
  };
  // 이번 누름 전에 골라져 있지 않던 표 — 그 누름의 칸 고르기는 표 통째로 바꾼다(첫 누름 = 표, 다음 누름부터 칸 — Jay 12-04)
  const freshTableRef = useRef<string | null>(null);
  const selectTablePart = (next: TableSelection) => {
    if (freshTableRef.current === next.cardId) freshTableRef.current = null; // 그 표를 골랐으면 '첫 누름'은 끝 — 이어 오는 두 번 누르기는 칸으로
    const previous = tableSelectionRef.current;
    if (previous?.editing && (previous.cardId !== next.cardId || previous.row !== next.row || previous.col !== next.col)) tableInputRef.current?.();
    tableSelectionRef.current = next; setTableSelection(next);
    if (selectedRef.current.size !== 1 || !selectedRef.current.has(next.cardId)) setSelected(new Set([next.cardId]));
    setSelectedGroupIds(previous => previous.size ? new Set() : previous);
  };
  useEffect(() => {
    const target = tableSelectionRef.current;
    if (!target) return;
    const card = cards.find(card => card.id === target.cardId), table = card?.kind === "table" ? normalizeTableCard(card).table : null;
    const valid = scene.id === cardsSceneId && selected.size === 1 && selected.has(target.cardId) && !selectedGroupIds.size
      && table && card?.locked !== true && !lockedCardIds.has(target.cardId)
      && (target.row === undefined || (target.row < table.rows.length && target.col! < table.cols.length))
      && (!target.axis || (Number.isInteger(target.index) && target.index! >= 0 && target.index! < (target.axis === "row" ? table.rows.length : table.cols.length)))
      && tableSelectionCells(target).every(cell => cell.row >= 0 && cell.row < table.rows.length && cell.col >= 0 && cell.col < table.cols.length);
    if (!valid) { tableInputRef.current = null; tableSelectionRef.current = null; setTableSelection(null); }
  }, [scene.id, cardsSceneId, selected, selectedGroupIds, cards, lockedCardIds]);
  const comfyOperation = captureOperationContext({ scope: "personal", id: null, name: null });
  const flushPending = () => { canvasSession.flush(); };
  const flushPendingRef = useRef(flushPending);
  flushPendingRef.current = flushPending;
  const canvasTargetRef = useRef(canvasSession.target);
  canvasTargetRef.current = canvasSession.target;
  cameraOwnerRef.current = canvasSession.target;
  // 분리 창 돌려주기·허브 넘기기(flushCanvasMemoryReturn — 숨김·pagehide 포함) 전에 밀린 카메라도 넘긴다(팬이면 밀린 걸음까지)
  const leaveCameraRef = useRef(leaveCamera);
  leaveCameraRef.current = leaveCamera;
  useEffect(() => onCanvasMemoryReturn(() => { leaveCameraRef.current(); }), []);
  // 입력이 바뀌면 입력이 모두 보이게 카드를 늘린다 — 모델 설정 저장(Jay 2026-10-22), Comfy 워크플로 넣기·파라미터 창 저장,
  //  SET 태그 입력 마침(Jay 2026-10-30). 새 내용이 그려진 뒤 본문이 넘친 만큼 잰다. 줄이지는 않고, 사용자가 정한 높이는 다음 입력 변경 때까지 그대로다.
  //  useLayoutEffect 금지: 그 단계에서 늘리면 뒤이어 도는 씬 수신(useCanvasSession — App 이 돌려준 '설정만 바뀐' 씬)이
  //  늘린 카드를 남의 변경으로 보고 되돌린다. 위 canvasSession 의 수신 effect 뒤에 돌도록 여기(그 아래)의 useEffect 로 둔다.
  //  fitTick — SET 은 카드 값이 그대로인 채(태그는 치는 동안 이미 저장됐다) 글칸이 알약으로 바뀌므로 cards 만으로는 다시 돌지 않는다.
  // 목록 하나를 이으면 여러 SET을 한꺼번에 측정해야 한다.
  const fitQueue = useRef(new Set<string>());
  const [fitTick, setFitTick] = useState(0);
  const requestFit = (cardId: string) => {
    fitQueue.current.add(cardId);
    setFitTick((n) => n + 1);
  };
  useEffect(() => {
    const id = fitQueue.current.values().next().value;
    if (!id) return;
    fitQueue.current.delete(id);
    const el = cardEls.current[id];
    const body = el?.querySelector<HTMLElement>(".scene-modelnode-body, .scene-comfynode-body, .scene-setnode-body");
    const extra = body ? body.scrollHeight - body.clientHeight : 0;
    if (el && extra > 0) commitDocument({ type: "fitCardHeight", cardId: id, h: el.offsetHeight + extra });
    if (unifiedView || fitQueue.current.size) setFitTick(n => n + 1); // 측정용 유지 이유를 다음 렌더에서 해제한다.
  }, [cards, fitTick]);
  // 보드를 통째로 끄는 동안 캔버스 층에만 밀어 둔 이동량의 손잡이(lib/useSceneCardMove 의 빠른 길). 좌표가 필요한 자리 —
  //  저장 확정(아래 flushPending)·단축키 직전 — 에서 settle 로 먼저 좌표에 넣고, 씬 전환으로 끌기를 버릴 때 drop 한다.

  const { canvasRecovery, setCanvasRecovery, openCanvasRecovery, loadMoreDetached, claimCanvasRecovery, claimDetachedGeneration } = useSceneCardRecovery({
    sceneId: scene.id, cardsRef, genDataRef, setGenData, commitDocument, flushPendingRef,
    isDocumentCurrent: () => canvasSession.snapshot() !== undefined && isOperationContextCurrent(comfyOperation),
    onCanvasRecoveryCandidates, onCanvasRecoveryClaim, onCanvasCardHistory, readLocalScenes, onLoadGenerations,
  });
  // ── 선택된 단일 생성 카드를 하단 프롬프트에 바인딩(App 에 통지) ──
  // 카드 이동(위치 변경)만으론 다시 안 쏘도록 cardId+레퍼런스 지문으로 변화만 감지.
  const onBindingRef = useRef(onBindingChange);
  onBindingRef.current = onBindingChange;
  // 전역 keydown 핸들러([] deps)가 mount 시점 onSetTags 를 붙잡지 않게 미러(향후 undefined→정의 전환 방어).
  // onNodePreview(안정 useCallback)가 최신 onPreview 를 참조하게 미러.
  const onPreviewRef = useRef(onPreview);
  onPreviewRef.current = onPreview;
  const lastEmitRef = useRef<string>("");
  useEffect(() => {
    const ids = [...selected];
    let payload: { sceneId: string; cardId: string; refs: SceneRef[] } | null = null;
    // GPU 보기 모드에서는 프롬프트를 카드에 잇지 않는다(App 의 프롬프트 편집이 카드 글·참조를 바꾸므로) — 편집 모드로 돌아오면 다시 잇는다
    if (ids.length === 1 && cardEditAllowed) {
      const c = cards.find((cc) => cc.id === ids[0]);
      if (c && c.kind === "generation") {
        // ★연결 상태로 정규화 — 저장 refs 가 비어도 연결된 레퍼런스를 다시 모아 프롬프트·생성에 반영한다
        //  ('캔버스에서 연결=레퍼런스'). @·드래그로 직접 넣은 참조는 reconcileRefs 가 보존(List 로 새로 온 것은 List 차례 자리).
        const normRefs = reconcileCanvasReferences(c.refs || [], c.id, cards, edges, genDataRef.current);
        // 저장값과 다르면(=연결됐는데 refs 가 비었던 깨진 카드) 한 번 고쳐 저장(undo 대상). 재수집은
        //  idempotent 라 다음 커밋에서 지문이 같아 멈춘다(루프·undo 오염 없음).
        if (sceneRefFingerprint(c.refs || []) !== sceneRefFingerprint(normRefs)) {
          commitDocument({ type: "setCardReferences", cardId: c.id, references: normRefs });
        }
        payload = { sceneId: cardsSceneId, cardId: c.id, refs: normRefs };
      }
    }
    // 지문에 씬도 넣는다 — 두 씬에 같은 id 의 카드가 있으면(가져온 씬) 씬만 바뀐 것도 다시 알려야 한다
    const sig = payload ? payload.sceneId + "|" + payload.cardId + "|" + sceneRefFingerprint(payload.refs) : "";
    if (sig === lastEmitRef.current) return;
    lastEmitRef.current = sig;
    onBindingRef.current?.(payload);
  }, [selected, cards, edges, cardEditAllowed, missingIds]);
  useEffect(() => () => onBindingRef.current?.(null), []); // 언마운트(탭·씬 이탈) → 바인딩 해제

  const { tagEditCardId, setTagEditCardId, tagEditNodeGenId, setTagEditNodeGenId, applyCardTags, applyCardAutoTags,
    applyCardWorkspace, variantWorkspace, bulkVariantTags, variantShare, sConfirm, setSConfirm, onNodeSClick,
    onNodeSConfirmYes, onNodeSConfirmNo, onNodeTag, editSelectedTag } = useSceneCardLibraryActions({
    cardsRef, selectedRef, genDataRef, setGenData, refreshGenerationAfter, variantTargetIds,
    onSetTags, onSetAutoTags, onWorkspaceCommand, onPublish, onUnpublish, onFinalize, onUnfinalize, onReview, canFinalize,
  });
  // 폴더 이름표가 붙은 카드의 우클릭 = 그 폴더의 '폴더 보기' 창(Jay 2026-10-15 — 라이브러리 카드의 우클릭과 같은 뜻). 브라우저 메뉴는 노드가 막는다.
  //  위에 뜬 메뉴·창을 닫는 우클릭은 열지 않는다(lib/keyGate 의 contextMenuCovered — 라이브러리 격자와 같은 규칙). 안정 참조라 노드의 memo 를 깨지 않는다.
  const onOpenFolderRef = useRef(onOpenFolder);
  onOpenFolderRef.current = onOpenFolder;
  const onNodeFolder = useCallback((g: Generation, button: number) => {
    if (!contextMenuCovered(button)) onOpenFolderRef.current?.(g);
  }, []);
  const onItemMenuRef = useRef(onItemMenu);
  onItemMenuRef.current = onItemMenu;
  const onNodeItemMenu = useCallback((g: Generation, x: number, y: number, button: number, cardId: string) => {
    if (!contextMenuCovered(button)) onItemMenuRef.current?.(g, x, y, cardsSceneIdRef.current, cardId);
  }, []);
  // 미리보기 핸들러 — 카드별로 '안정 참조'를 캐시한다(같은 card.id → 같은 함수). HistoryBoardNode memo 를
  //  안 깨서 드래그·선택 중 전 노드 재렌더를 막고, 동시에 '렌더된 그 카드'(card.id)로 정확히 조회한다
  //  → 같은 gen 이 여러 카드에 있어도(중복 gid) 인라인 때처럼 정확한 카드의 변형 묶음을 방향키로 넘긴다.
  const nodePreviewHandlers = useRef(new Map<string, (target: PreviewTarget) => void>());
  // 이 함수 자체도 정체성을 고정한다(useCallback) — 생성 카드(memo)가 **그릴 때** 불러 값을 얻으므로 렌더마다 새 함수면 카드가 매번
  //  다시 그려진다. 고정해도 낡지 않는다: ref 만 읽고, 한 카드에는 늘 같은 핸들러를 돌려준다(그 핸들러가 누를 때 최신값을 읽는다).
  //  렌더 중에 불리는 함수라, 여기서 렌더마다 달라지는 값(state·props)을 읽게 되면 그 값을 카드에도 넘겨야 한다.
  const getNodePreview = useCallback((cardId: string) => {
    const cache = nodePreviewHandlers.current;
    let h = cache.get(cardId);
    if (!h) {
      h = (target: PreviewTarget) => {
        const op = onPreviewRef.current;
        if (!op) return;
        const card = cardsRef.current.find((c) => c.id === cardId);
        const items: PreviewItem[] = [];
        if (card) {
          for (const id of variantIds(card)) {
            const gen = generationForCard(card, ownEntry(genDataRef.current, id));
            const av = gen?.assets?.[0];
            if (gen && av)
              items.push({
                url: av.file_path,
                type: av.type,
                name: gen.prompt?.slice(0, 50) || "결과",
                genId: id,
                thumb: thumbOf(gen), // 노드가 띄우는 것과 같은 URL(HistoryBoardNode)
                // '마지막으로 본' 표시를 남길 묶음 — card_id 는 씬 간 유일하지 않아 씬과 짝으로 보낸다.
                sceneId: cardsSceneIdRef.current,
                cardId,
              });
          }
        }
        const ctx = { sceneId: cardsSceneIdRef.current, cardId, viewOnlyCard: !!card && card.kind !== "generation" };
        if (items.length > 1) {
          const index = Math.max(0, items.findIndex((it) => it.genId === target.genId));
          op({ ...target, ...ctx, items, index });
        } else op({ ...target, ...ctx });
      };
      cache.set(cardId, h);
    }
    return h;
  }, []);
  // 카드 삭제·씬 전환에도 핸들러 캐시가 무한 누적되지 않게 — 현재 카드에 없는 id 는 정리(누수 방지).
  useEffect(() => {
    const cache = nodePreviewHandlers.current;
    if (cache.size === 0) return; // 비었으면 지울 것 없음
    // 캐시는 '미리보기를 요청한 카드'만 담긴 subset — size 를 cards.length 와 비교하면 stale 이 남으므로
    //  항상 현재 카드 id 로 prune 한다.
    const live = new Set(cards.map((c) => c.id));
    for (const id of cache.keys()) if (!live.has(id)) cache.delete(id);
  }, [cards]);

  // 노드 복사, 캡처 붙여넣기, 에셋/파일 드롭은 전용 훅이 브라우저 이벤트와 업로드 수명주기를 맡는다.
  // 폴더 창 등에서 끌어 놓은 생성물 → 놓은 자리에 생성물 카드(Draft 소스 카드와 같은 종류, Jay 2026-10-22). 생성물을 실제로 읽어
  //  상태를 정하고 genData 를 먼저 채운다 — 새 카드에 연결하자마자 레퍼런스가 잡혀 '레퍼런스가 빠진 생성'이 나지 않게(Codex 설계 검토).
  //  미디어가 없는 생성물(생성 중·실패)은 레퍼런스가 될 수 없어 넣지 않고 알린다. 읽는 사이 씬·보드가 바뀌었으면 넣지 않는다.
  const dropAliveRef = useRef(true);
  const dropTargetRef = useRef(canvasSession.target);
  dropTargetRef.current = canvasSession.target;
  const dropCacheContextRef = useRef<ReturnType<typeof captureOperationContext> | null>(null);
  useEffect(() => {
    dropCacheContextRef.current = captureOperationContext({ scope: "personal", id: null, name: null });
  }, [genData]);
  useEffect(() => { dropAliveRef.current = true; return () => { dropAliveRef.current = false; }; }, []);
  type DropEntry = { kind: "generation"; generation_id: string; file_path?: string; requirePick: boolean }
    | Extract<SceneHubDropItem, { kind: "reference" }>;
  const registerDroppedReferences = (tokens: string[]) => {
    forceRefsAsk(refWorkspaceId, tokens);
    onLocalRefsAdded?.();
  };
  const dropCards = (entries: DropEntry[], point: { x: number; y: number }, positions: { x: number; y: number }[] | undefined, fromD: boolean, earlierSkipped = 0, trace?: NativeDropTrace) => {
    if (trace) traceNativeDropSegment(trace, "receiver_begin");
    const target = canvasSession.target;
    const sceneAtDrop = sceneIdRef.current;
    const operation = captureOperationContext({ scope: "personal", id: null, name: null });
    const validRow = (generation: Generation | undefined, id: string): generation is Generation =>
      !!generation && generation.id === id && Array.isArray(generation.assets)
      && generation.assets.every(asset => !!asset && typeof asset === "object" && typeof asset.type === "string");
    const accepts = (generation: Generation | undefined, index: number) => {
      const entry = entries[index];
      if (entry.kind !== "generation" || !validRow(generation, entry.generation_id)) return false;
      const picked = entry.file_path;
      const media = generation.assets.filter(asset => ["image", "video", "audio"].includes(asset.type));
      return !!media.length && (!entry.requirePick || (picked ? media.some(asset => asset.file_path === picked || asset.source_url === picked) : media.length === 1));
    };
    const cacheContext = dropCacheContextRef.current;
    const cacheCurrent = cacheContext && isOperationContextCurrent(cacheContext);
    if (trace) traceNativeDropSegment(trace, "cache_check_begin");
    const cached = entries.map((entry, index) => {
      const generation = entry.kind === "generation" && cacheCurrent ? ownEntry(genDataRef.current, entry.generation_id) : undefined;
      return accepts(generation, index) ? generation : undefined;
    });
    if (trace) traceNativeDropSegment(trace, "cache_check_end");
    const dropCurrent = () => dropAliveRef.current && isOperationContextCurrent(operation)
      && dropTargetRef.current === target && sceneIdRef.current === sceneAtDrop && !switchingRef.current;
    const add = (usable: { generation?: Generation; index: number }[]) => {
      if (!dropCurrent()) return;
      if (!usable.length) {
        if (fromD) flashMsg(`${earlierSkipped + entries.length}개는 미디어가 없거나 불러오지 못해 넣지 않았습니다.`);
        else flashMsg("놓은 생성물을 캔버스에 넣지 못했습니다 — 미디어가 없거나(생성 중·실패) 불러오지 못했습니다.");
        return;
      }
      const step = CARD_W + 30;
      const cards: SceneCard[] = usable.map(({ generation, index }, order) => {
        const entry = entries[index];
        const x = (positions?.[index]?.x ?? point.x + (order - (usable.length - 1) / 2) * step) - CARD_W / 2;
        const y = (positions?.[index]?.y ?? point.y) - CARD_H / 2;
        if (entry.kind === "reference") return { id:uid(), kind:"reference", x:snapSceneGrid(x), y:snapSceneGrid(y), refs:[entry.ref] };
        const picked = entry.file_path;
        return {
          id:uid(), kind:"generation", x:Math.round(x), y:Math.round(y),
          genId:generation!.id, genIds:[generation!.id],
          ...(picked ? { selected_output: { generation_id:generation!.id, file_path:picked } } : {}),
          prompt:generation!.display_prompt || generation!.prompt,
          status:generation!.status === "nsfw" ? "failed" : generation!.status,
        };
      });
      const generations = usable.flatMap(({ generation }) => generation ? [generation] : []);
      if (trace) registerNativeDropTrace(target, trace, cards.map(card => card.id), cardsRef.current, { sceneKey: sceneAtDrop, authKey });
      if (trace) traceNativeDropSegment(trace, "gen_data_merge_begin", { count: generations.length });
      if (generations.length) {
        const loaded = Object.fromEntries(generations.map(generation => [generation.id, generation]));
        genDataRef.current = { ...genDataRef.current, ...loaded }; // 다음 렌더 전에 연결해도 레퍼런스가 잡히게(미러를 먼저)
        setGenData((prev) => {
          if (trace) traceNativeDropSegment(trace, "gen_data_state_begin");
          const next = { ...prev, ...loaded };
          if (trace) traceNativeDropSegment(trace, "gen_data_state_end");
          return next;
        });
      }
      if (trace) traceNativeDropSegment(trace, "gen_data_merge_end");
      let acceptedCards: SceneCard[];
      if (fromD) {
        if (trace) {
          traceNativeDropSegment(trace, "commit_begin");
        }
        let receipt;
        try { receipt = canvasSession.commitDroppedCards(cards, trace); }
        catch (error) {
          if (trace) { traceNativeDropSegment(trace, "commit_error"); finishNativeDropTrace(target, trace, []); }
          throw error;
        }
        if (trace) {
          traceNativeDropSegment(trace, "commit_end");
          finishNativeDropTrace(target, trace, receipt?.acceptedCards.map(card => card.id) ?? []);
        }
        if (!receipt) return;
        acceptedCards = receipt.acceptedCards;
      } else {
        if (!commitDocument({ type:"addGenerationCards", cards })) return;
        acceptedCards = cards;
      }
      // onChange is synchronous and can hand off/unmount the scene or change credentials.
      // Never deliver selection or reference notifications into a different document.
      if (!dropCurrent()) return;
      const skipped = earlierSkipped+entries.length-acceptedCards.length;
      if (trace) traceNativeDropSegment(trace, "selection_begin", { count: acceptedCards.length });
      if (acceptedCards.length) setSelected(new Set(acceptedCards.map(card => card.id)));
      if (trace) traceNativeDropSegment(trace, "selection_end");
      if (acceptedCards.some(card => card.kind === "generation")) notifyPeekDropAdded();
      const tokens = acceptedCards.flatMap(card => card.kind === "reference" ? card.refs!.map(ref => ref.file_path) : []);
      if (tokens.length) registerDroppedReferences(tokens);
      if (skipped) flashMsg(`${skipped}개는 미디어가 없거나 불러오지 못해 넣지 않았습니다.`);
    };
    if (entries.every((entry, index) => entry.kind === "reference" || cached[index])) return add(cached.map((generation, index) => ({ generation, index })));
    if (trace) traceNativeDropSegment(trace, "generation_reads_begin");
    const reads = new Map<string, Promise<Generation>>();
    return Promise.allSettled(entries.map((entry, index) => {
      if (entry.kind === "reference") return undefined;
      if (cached[index]) return cached[index];
      if (!reads.has(entry.generation_id)) reads.set(entry.generation_id, api.getGeneration(entry.generation_id));
      return reads.get(entry.generation_id)!;
    })).then(results => {
      if (trace) traceNativeDropSegment(trace, "generation_reads_end");
      // One fresh row owns every output choice of the same generation. Mixing a
      // cached hit with a newer miss result would make the loaded row disagree
      // with an earlier card's selected output when that output was removed.
      const fresh = new Map<string, Generation>();
      results.forEach((result, index) => {
        const entry = entries[index];
        if (entry.kind === "generation" && !cached[index] && result.status === "fulfilled"
          && validRow(result.value, entry.generation_id)) fresh.set(entry.generation_id, result.value);
      });
      if (trace) traceNativeDropSegment(trace, "fresh_check_begin");
      const usable = entries.flatMap((entry, index) => {
        if (entry.kind === "reference") return [{ index }];
        const generation = fresh.get(entry.generation_id) ?? cached[index];
        return accepts(generation, index) ? [{ generation, index }] : [];
      });
      if (trace) traceNativeDropSegment(trace, "fresh_check_end");
      add(usable);
    });
  };
  const dropGenerations = (ids: string[], point: { x: number; y: number }, picks?: Extract<HubDropItem, { kind: "generation" }>[], positions?: { x: number; y: number }[]) =>
    dropCards(ids.map((generation_id, index) => ({ kind:"generation", generation_id, file_path:picks?.[index]?.file_path, requirePick:!!picks })), point, positions, false);
  const dropHubItems = (items: SceneHubDropItem[], point: { x: number; y: number }, positions: { x: number; y: number }[], skipped = 0, trace?: NativeDropTrace) =>
    dropCards(items.map(item => item.kind === "generation" ? { ...item, requirePick:true } : item), point, positions, true, skipped, trace);

  const dropHintRef = useRef<HTMLDivElement | null>(null);
  const { copySelectedNodes, onDragOver, onDrop, pendingImports, dismissPendingImport } = useSceneClipboardDrop({
    importTarget: { target_project_id: folderSel?.projectId, target_workspace_id: refWorkspaceId || undefined },
    document: canvasSession,
    frozenRef: switchingRef,
    sceneIdRef,
    cardsRef,
    edgesRef,
    selectedRef,
    lastMouseRef,
    scrollRef,
    setSelected,
    toCanvas,
    onLoadSceneFile,
    dropHintRef,
    // 이 PC 설치 폴더에만 있는 새 참조 — 저장된 판정과 무관하게 한 번 묻게 하고 자동 복구를 부른다(같은 파일을 다시
    //  넣으면 같은 사본 토큰이다). '이 PC에만' 표시는 서버 답으로만 켠다.
    onLocalRefsAdded: (tokens) => {
      registerDroppedReferences(tokens);
    },
    // 붙여 넣은 카드 — 다른 공간의 탭에서 복사했으면 이 공간에 남은 옛 판정이 먼저 보인다. 지우고 한 번 다시 묻는다(Jay 2026-10-22).
    onNodesPasted: (refs) => {
      if (recheckPastedRefs(refWorkspaceId, refs)) onLocalRefsAdded?.();
    },
    onDropGenerations: dropGenerations,
    onDropHubItems: dropHubItems,
    cardWidth: CARD_W,
    cardHeight: CARD_H,
    ...(gpuFlag ? { isViewMode: () => !gpuEditRef.current, onViewRefuse: gpu.refuse } : {}),
  });
  // GPU 보기 모드에 들어가기를 미루는 것 중 이 아래에서 정해지는 것 — 태그 편집·S 확인·되찾기 창·올리는 중인 파일(편집 모드에서 놓은 것이
  //  보기 모드에서 끝나면 카드가 거절됐다)·보드 안 입력칸 초점(글을 치는 사이 카드가 내려가면 친 글이 사라진다)
  const [boardTyping, setBoardTyping] = useState(false);
  const gpuLateBusy = !!(tagEditCardId || sConfirm || canvasRecovery || pendingImports.length || boardTyping);
  const { setLateBusy: setGpuLateBusy } = gpu;
  useEffect(() => {
    if (gpuFlag) setGpuLateBusy(gpuLateBusy);
  }, [gpuFlag, gpuLateBusy, setGpuLateBusy]);

  // ★연결 refs 지연 재동기화 — gatherTarget 은 genData 가 로드된 카드만 asset ref 로 잡는다. 연결 시점에
  //  리스트/렌더로 묶인 둘째~N째 카드의 genData 가 아직 안 실렸으면 그 카드는 skip 돼 card.refs 에 '첫째만'
  //  남아 굳었다(연결 변경 때만 재계산되므로 늦게 온 genData 를 못 반영). genData(또는 생성 소스·토폴로지)
  //  변화 시 모든 생성카드 refs 를 다시 모아, 값이 바뀐 것만 파생 커밋한다(undo 스택 오염·무한루프 없음:
  //  지문 비교 가드 + 시그니처가 refs 를 안 봄).
  const genRefSourceSig = useMemo(
    () =>
      cards
        // Comfy 의 글이 도착하면 New 가 번호를 따를 Text 가 바뀐다(references.ts textOrder)
        .filter((c) => c.kind === "generation" || ((c.kind === "comfy" || c.kind === "kt") && !!(c.genIds?.length || c.genId)) ||
          (c.kind === "comfy" && comfyOutputTexts(c).length > 0))
        .map((c) => `${c.id}:${c.genId || ""}:${(c.genIds || []).join(",")}${c.kind === "comfy" && comfyOutputTexts(c).length ? ":t" : ""}`)
        .join("|"),
    [cards],
  );
  const refTopologySig = useMemo(
    () => edges.map((e) => `${e.from}>${e.to}:${e.order ?? ""}:${e.role ?? ""}`).join("|"),
    [edges],
  );
  const syncGenRefs = () => { commitDocument({ type: "synchronizeReferences" }); };
  useEffect(() => {
    syncGenRefs();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [genRefSourceSig, refTopologySig, genData, missingIds]);
  // 되돌리기·다시 하기 뒤에도 맞춘다(조작 규칙 44) — 되살린 스냅샷이 '생성 결과가 오기 전'의 것이면 그 안의 연결 레퍼런스는 그때의
  //  것(비어 있다)인데, 위 effect 의 재료(카드의 결과 id·연결·생성물)는 그대로라 다시 돌지 않는다. 그대로 두면 그 카드를 고르는 순간
  //  선택 쪽의 정규화가 그것을 '사용자 저장'으로 고쳐, 고르기만 했는데 다시 하기가 지워졌다.


  // 하단 프롬프트 트레이 편집(직접ref 삭제·순서변경)을 카드에 저장한다. App 이 sceneActionRef 로 호출.
  //  · 연결 상태로 정규화(reconcileRefs+gatherTarget) → 연결된 레퍼런스는 트레이에서 지워도 다시 병합(연결=레퍼런스).
  //  · persist 경로를 타 undo 스택(Ctrl+Z)에 자연스럽게 섞인다. 값이 안 바뀌면 무시(undo 오염 방지).
  //  ★정규화된 refs 를 반환한다 — 트레이가 이 값을 재채택해 자기 UI 를 맞춘다(전체비우기·재사용 등으로
  //   연결 ref 가 트레이에서 빠져도, 정규화가 되살린 값으로 트레이가 되돌아온다. stale tray·유령생성 방지).
  const setCardRefs = (cardId: string, refs: SceneRef[]): SceneRef[] => {
    commitDocument({ type: "setCardReferences", cardId, references: refs });
    return cardsRef.current.find(card => card.id === cardId && card.kind === "generation")?.refs || refs;
  };

  // 자산 자동 복구의 답을 **지금 메모리의 카드**에 입힌다(2026-09-29) — 저장본으로 화면을 갈아끼우지 않으므로
  //  디바운스 중인 글·끌고 있는 카드가 그대로 남는다(useSceneCardMove 는 매 프레임 cardsRef 를 쓴다). 예전에는
  //  복구가 저장소만 고치고 몇 초 뒤 화면을 통째로 바꿔, 그 사이 친 글이 지워지거나 옮긴 카드가 옛 참조를 도로
  //  저장했다. App 이 sceneActionRef 로, 이 캔버스가 활성 씬을 보고 있을 때만 부른다.
  const applyAssetRelink = (found: Map<string, RelinkTarget>): number =>
    canvasSession.relinkAssets(refWorkspaceId, found);

  // '레퍼런스 찾기' 단추 — 도는 중에 다시 누르면 '대기 중단'(기다리기만 멈춘다, 서버는 하던 확인을 끝까지 한다).
  const onFindClick = () => {
    if (finding) {
      finding.ctrl.abort();
      return;
    }
    if (!onFindRefs) return;
    flushPending(); // 친 글·옮긴 카드를 먼저 저장 — 찾기는 저장된 씬을 본다
    const run = {
      sceneId: scene.id,
      count: sceneAssetTokens([{ ...scene, cards: cardsRef.current }]).length,
      ctrl: new AbortController(),
    };
    setFindRun(run);
    void onFindRefs(run.sceneId, run.ctrl.signal).finally(() =>
      setFindRun((current) => (current === run ? null : current)),
    );
  };
  // 씬 단추의 동작 — 휠 클릭 패널과 탭 설명 창이 같이 쓴다.
  const ioHandlers: Record<SceneIoAction, unknown> = {
    keep: hubHasFeature("scene_keep_v1") && onKeepScene,
    keeps: hubHasFeature("scene_keep_v1") && onOpenSceneKeeps,
    import: onLoadSceneFile,
    export: onSaveScene,
    find: onFindRefs,
  };
  const runIoAction = (action: SceneIoAction) => {
    if ((action === "keep" || action === "export") && cardsRef.current.some(card => card.kind === "page")) { flashMsg(t(PAGE_EXPORT_MESSAGE)); return; }
    if (action === "keep") onKeepScene?.(getCamera);
    else if (action === "keeps") onOpenSceneKeeps?.();
    else if (action === "import") sceneFileRef.current?.click();
    else if (action === "export") onSaveScene?.(getCamera());
    else onFindClick();
  };
  // 탭 설명 창에서 누른 단추 — 다른 탭이면 씬을 바꾸는 틈(switchingRef)이 끝난 뒤 실행한다. 떠난 씬에 작동하면 안 된다.
  //  찾는 중이면 그대로 둔다 — 그 단추는 '찾기'로 보이니 눌렀다고 중단되면 안 된다(중단은 패널의 '대기 중단'). 같은 요청은 한 번만(StrictMode 의 두 번 실행).
  const ioRequestDoneRef = useRef<typeof ioRequest>(null);
  useEffect(() => {
    if (!ioRequest || ioRequestDoneRef.current === ioRequest) return;
    if (ioRequest.sceneId !== scene.id || cardsSceneId !== scene.id) return;
    ioRequestDoneRef.current = ioRequest;
    onIoRequestDone?.();
    if (ioRequest.action !== "find" || !finding) runIoAction(ioRequest.action);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ioRequest, scene.id, cardsSceneId]);

  // 전역 mousemove/mouseup/blur 생명주기와 프레임당 이동 합치기는 전용 훅이 담당한다.
  // settleDrag — 보드 위의 새 누름은 남아 있는 끌기를 **먼저** 끝낸다. 새 조작이 시작 좌표·표시를 읽고 만들기 전에(그 뒤 새 조작은 평소대로
  //  시작한다. 다시 잡아 끄는 것은 이어진다). 남은 끌기 = mouseup 을 놓친 것, 또는 다른 단추로 하던 것(가운데로 판을 밀다 왼쪽으로 카드를
  //  잡음 — 세션은 보드에 하나라 어차피 beginDrag 가 끝낸다).
  //  안 하면 그 끝은 beginDrag 에서야 나서 ① 앞 끌기의 밀린 걸음이 새 끌기가 읽은 시작 좌표 **뒤에** 반영된다 — 같이 고른 카드나 같은
  //  카드를 다시 잡으면 앞 끌기의 이동이 통째로 사라졌고(2026-10-11 격리 실측 5/5), 판을 밀다 카드를 잡으면 밀린 화면 이동이 카드 이동량에
  //  섞인다 ② 앞 끌기의 취소 뒤처리가 방금 켠 새 표시(임시 연결선·순서 선·panning)를 지운다(Codex 통합 검토 — 카드·그룹·크기·판·
  //  마퀴·연결선·순서·가위 9곳이 같은 순서다).
  //  새 조작을 시작하지 않는 누름(끄는 중의 오른쪽 단추)에도 끝난다 — 전에도 그 단추를 떼는 순간 끝났다(mouseup 은 단추를 가리지 않는다).
  //  알고 두는 것: 보드가 포인터를 쥔 뒤(4px 넘게 끈 뒤)에 놓친 끌기라면 새 누름은 카드가 아니라 보드로 온다(포인터 캡처) — 그 누름은
  //  범위 선택이 된다(실측 15/15). 마우스가 한 번이라도 움직이면 규칙 21 이 먼저 끝내므로 손으로는 닿기 어렵다.
  const { begin: beginDrag, abort: abortDrag, settle: settleDrag, rebase: rebaseDrag, discard: discardDrag, isActive: dragActive } = useSceneDragSession();
  // 씬을 바꾸면 옛 씬의 카드·그룹·좌표에 묶인 창·조작 상태를 비운다(2026-09-29, Codex 전수 표). 안 그러면 안 보이는 결과
  //  팝업이 단축키를 막고(Esc 전까지 Ctrl+A 가 안 먹음), 노드 선택기가 새 씬에 떠서 옛 좌표에 카드를 만든다. 진행 중 끌기는
  //  마지막 움직임을 반영하지 않고 버리고(abort — blur 취소처럼 반영하면 옛 끌기를 새 씬에 한 번 더 쓴다), 끌기가 붙인 보드
  //  표시(dragging·panning)도 뗀다. 선택·그룹 선택·행 선택·히스토리는 위 씬 동기화 effect 가 맡는다. 가위(cutHeld)는 Y 키를
  //  누르고 있는 동안의 상태라 그대로 둔다.
  const uiSceneIdRef = useRef(scene.id);
  useEffect(() => {
    if (uiSceneIdRef.current === scene.id) return;
    uiSceneIdRef.current = scene.id;
    abortDrag();
    releaseSceneDragPointer(); // 버린 끌기가 보드에 쥐여 둔 포인터도 놓는다 — abort 는 끌기의 끝맺음(콜백)을 부르지 않는다
    layerMoveRef.current?.drop(); // 버린 끌기가 캔버스 층에만 밀어 둔 이동량도 버린다 — 새 씬이 밀려 보이지 않게
    scrollRef.current?.classList.remove("dragging");
    scrollRef.current?.removeAttribute("data-panning");
    setMarquee(null);
    // 버린 범위 선택은 확정하지 않고(다음 키 입력이 새 씬에서 확정하지 않게) 직접 켜 둔 선택 표시도 지운다 — 새 씬에
    //  id 가 같은 카드가 있으면 요소가 재사용돼 선택돼 보였다.
    forgetBoardMarquee();
    paintMarqueePreview();
    setDraggingIds((ids) => (ids.length ? [] : ids));
    // 버린 끌기의 그리기 상태 — 새 씬에 id 가 같은 카드가 있으면 옛 자리·옛 카드가 그 카드에 쓰인다. 씬 전환은 선택도 비우므로
    //  (씬 동기화 effect) 끄는 조건이 같은 렌더에서 이미 끈다 — 선택 해제에 기대지 않게 여기서도 버린다(두 겹).
    setMoveDraw(null);
    setEjectedIds((ids) => (ids.size ? new Set() : ids));
    setEdgesToCut((ids) => (ids.size ? new Set() : ids));
    setCardMenu(null);
    setNodePicker(null);
    setRailTool("select");
    setTempWire(null);
    setEditTextId(null);
    setEditingGroupId(null);
    setColorPopId(null);
    setTagEditCardId(null);
    setTagEditNodeGenId(null);
    setCanvasRecovery(null);
    setModelModalId(null);
    setComfyModalId(null);
    setViewTextModal(null);
    setViewTimeline(null);
    setGripDragging(false);
    setGpuResizeId(null);
    setCutStroke(null);
    setReorderLine(null);
    setReorderFrom(null);
    setSConfirm(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scene.id]);
  const onTableDrag = useSceneTableResize({ beginDrag, settle: settleDrag, hold: () => holdMove(), release: () => endMoveGesture(),
    toCanvas: unifiedEnabled ? toMoveCanvas : undefined,
    target: canvasSession.target,
    registerFinish: finish => { tableDragFinishRef.current = finish; },
    current: id => !switchingRef.current && cardsSceneId === scene.id && !lockedCardIds.has(id) ? cardsRef.current.find(card => card.id === id) : undefined,
    zoom: () => zoomRef.current, commit: editSelectedTable, finishText: () => { finishTableEditing(); flushPending(); } });
  const spotRef = useRef<{ hit: Set<string> } | null>(null); // 아래 필터 스포트라이트 판정(spot)을 크기 조절이 읽는다
  const displayCardPoint = (card: SceneCard, point: { x: number; y: number }) => unifiedEnabled && spotRef.current?.hit.has(card.id)
    ? spotlightPoint({ ...card, w: widthOf(card), h: heightOf(card) }, point) : point;
  const [gpuResizeId, setGpuResizeId] = useState<string | null>(null);
  const onResizeDown = useSceneCardResize({
    toCanvas: unifiedEnabled ? toMoveCanvas : undefined,
    onStart: unifiedEnabled ? setGpuResizeId : undefined,
    cardsRef, zoomRef, gestures: canvasSession.gestures, beginDrag,
    onEnd: () => { setGpuResizeId(null); endMoveGesture(); }, hold: () => holdMove(),
    cardSize: card => ({ w: widthOf(card), h: heightOf(card) }),
    defaultSize: { w: CARD_W, h: CARD_H }, minSize: { w: CARD_MIN_W, h: CARD_MIN_H },
    // 스포트라이트 카드는 가운데 기준 1.35배 — 오른쪽 아래 손잡이는 크기 1 늘 때 (1+1.35)/2 움직인다(scene.css .spot-hit 와 같이)
    visualScale: id => spotRef.current?.hit.has(id) ? (1 + SPOT_SCALE) / 2 : 1,
  });

  // ── S4: 출력 포트 드래그 → 입력 포트에 놓으면 연결 · 연결선을 잡아 끌면 다시 잇기(아래 onEdgeDown) ──
  // 여러 연결을 한 번에 추가(중복·자기연결 제외). 다중 레퍼런스 일괄 연결·c 자동연결에서 재사용.
  const addEdges = (pairs: Array<[string, string]>, role?: SceneEdgeRole, comfyInput?: string) => { commitDocument({ type: "connectCards", pairs, role, comfyInput }); };
  // 생성 카드에 놓은 칸 — 칸 점 위면 그 점, 아니면 놓은 높이에 가장 가까운 모델·레퍼런스·텍스트 점(세트 칸은 Set 노드 전용).
  //  출력을 아직 못 푸는 INPUT 을 미리 이을 때만 쓰인다(edits 가 그 선에만 붙인다).
  const laneFromDrop = (toCard: SceneCard, hit: string | undefined, y: number): SceneEdgeRole => {
    if (hit === "model" || hit === "ref" || hit === "text") return hit;
    const mid = toCard.y + heightOf(toCard) / 2;
    const gap = (lane: ScenePortLane) => Math.abs(displayCardPoint(toCard, { x: toCard.x, y: mid + laneDelta(lane, toCard) }).y - y);
    return (["model", "ref", "text"] as const).reduce((best, lane) => (gap(lane) < gap(best) ? lane : best));
  };
  const removeEdge = (id: string) => removeEdges([id]);
  // 여러 연결을 한 번에 끊기(가위 드래그) — 실제로 사라지는 게 있을 때만 반영/저장.
  const removeEdges = (ids: string[]) => { commitDocument({ type: "disconnectEdges", edgeIds: ids }); };
  // 끄는 선 끝이 Comfy 카드 위일 때 놓일 입력 이름·거절 사유(새 연결·다시 잇기 공용). links = 판정에 쓸 선(다시 잇기는 옮기는 선을 뺀다).
  const wireTargetAt = (clientX: number, clientY: number): { el: HTMLElement | null; id?: string; role?: string; comfyInput?: string; blocked?: boolean } => {
    const el = document.elementFromPoint?.(clientX, clientY) as HTMLElement | null;
    if (el?.closest(".scene-kt-below")) return { el, blocked: true }; // 펼친 설정은 카드 몸통이 아니다
    const domId = el?.closest<HTMLElement>(".scene-card")?.dataset.id;
    if (!unifiedEnabled || !gpuViewRef.current || domId) return { el, id: domId, role: el?.closest<HTMLElement>(".scene-port.in[data-role]")?.dataset.role,
      comfyInput: el?.closest<HTMLElement>(".scene-port.in[data-comfy-input]")?.dataset.comfyInput };
    const excluded = el && (!scrollRef.current?.contains(el) || el.closest('.comfy-inside, [data-comfy-enter], [role="dialog"], .scene-tool-rail, .scene-object-toolbar, .scene-minimap, .scene-minimap-zoom, [class*="scene-group-"]'));
    if (excluded) return { el, blocked: true };
    const hit = unifiedHitRef.current(clientX, clientY);
    return { el, id: hit?.part !== "edge" ? hit?.id : undefined,
      role: hit?.part === "in" ? hit.role : undefined, comfyInput: hit?.part === "in" ? hit.comfyInput : undefined };
  };
  const comfyWireHint = (sourceId: string, drop: ReturnType<typeof wireTargetAt>, links: SceneEdge[]) => {
    const toId = drop.id;
    const byId = cardsByIdRef.current;
    const source = byId.get(sourceId), to = toId && !lockedCardIdsRef.current.has(toId) ? byId.get(toId) : undefined;
    if (!source || to?.kind !== "comfy" || source === to) return { hint: undefined, rejected: false };
    const key = drop.comfyInput;
    const reason = comfyConnectionReason(source, to, byId, links, key);
    const target = selectComfyInput(source, to, byId, links, key);
    return { hint: reason || (canConnect(source, to, byId, links) && comfyRoleBindings(to.comfyCfg) && target !== undefined ? comfyInputPorts(to.comfyCfg).find(port => port.key === target)?.name : undefined), rejected: !!reason };
  };

  const onOutPortDown = (e: React.MouseEvent, cardId: string) => {
    e.stopPropagation();
    e.preventDefault();
    if (lockedSceneCardIds(groupsRef.current).has(cardId)) return;
    const p0 = toCanvas(e.clientX, e.clientY);
    setTempWire({ fromId: cardId, x2: p0.x, y2: p0.y });
    const move = (ev: MouseEvent) => {
      const p = toCanvas(ev.clientX, ev.clientY);
      setTempWire({ fromId: cardId, x2: p.x, y2: p.y, ...comfyWireHint(cardId, wireTargetAt(ev.clientX, ev.clientY), edgesRef.current) });
    };
    const up = (ev: MouseEvent) => {
      setTempWire(null);
      const drop = wireTargetAt(ev.clientX, ev.clientY);
      // 드롭 판정: 예전엔 작은 입력 포트(.scene-port.in) 위에 정확히 놔야만 연결됐다 → 조작이 불편.
      // 이제 카드 몸통 어디에 놔도 그 카드로 연결되게 히트영역을 카드 전체로 넓힌다. 유효성(자기연결·종류
      // 규칙)은 아래 canConnect 가 이미 거르므로 안전하다.
      const toId = drop.id;
      if (!toId || lockedSceneCardIds(groupsRef.current).has(toId)) return;
      const toCard = cardsRef.current.find((c) => c.id === toId);
      if (!toCard) return;
      // ① 다중 레퍼런스 일괄 연결 — 드래그한 카드가 선택에 포함돼 있으면, 같은 종류(레퍼런스/생성)로
      //    선택된 카드 전부를 한 번에 연결한다. 아니면 그 카드 하나만. 규칙에 맞는 소스만(canConnect).
      const sel = selectedRef.current;
      const srcKind = cardsRef.current.find((c) => c.id === cardId)?.kind;
      const byId = new Map(cardsRef.current.map((c) => [c.id, c] as const));
      const froms = (sel.has(cardId)
        ? [...sel].filter((id) => cardsRef.current.find((c) => c.id === id)?.kind === srcKind)
        : [cardId]
      ).filter((id) => {
        const f = cardsRef.current.find((c) => c.id === id);
        return f && canConnect(f, toCard, byId, edgesRef.current);
      });
      const role = srcKind === "input" && toCard.kind === "generation"
        ? laneFromDrop(toCard, drop.role, toCanvas(ev.clientX, ev.clientY).y)
        : undefined;
      const comfyInput = drop.comfyInput;
      const source = byId.get(cardId);
      const reason = source && comfyConnectionReason(source, toCard, byId, edgesRef.current, comfyInput);
      if (reason) { flashMsg(`✕ ${reason}`); return; }
      if (froms.length) addEdges(froms.map((f) => [f, toId] as [string, string]), role, comfyInput);
    };
    beginDrag(move, up, () => setTempWire(null), undefined, () => setTempWire(null)); // blur·Esc: 연결 없이 임시선·이름을 함께 지운다.
  };

  // ── 연결선 다시 잇기(Jay 2026-12-04) — 회색 선 어디든 잡아 끌면 잡은 점에서 더 가까운 쪽 끝이 떨어져 따라온다.
  //  카드에 놓기 = 그 카드로 옮김(reconnectEdge, 되돌리기 한 번) · 빈 곳 = 끊기 · Esc = 원래대로 · 끌지 않고 뗌 = 아무 일 없음.
  //  곡선은 가운데 점 대칭이라 두 끝까지의 거리만 비교하면 된다. 하나의 판에서는 공통 선 기하로도 들어온다.
  type EdgeEnds = { id: string; from: string; to: string; x1: number; y1: number; x2: number; y2: number };
  const grabRingRef = useRef<SVGGElement>(null);
  const nearEndIsTo = (line: EdgeEnds, p: { x: number; y: number }) =>
    (p.x - line.x2) ** 2 + (p.y - line.y2) ** 2 < (p.x - line.x1) ** 2 + (p.y - line.y1) ** 2;
  // 올린 선의 떨어질 끝에 잡는 고리 — 마우스가 움직일 때마다 보드를 다시 그리지 않게 DOM 에 바로 쓴다.
  const showGrabRing = (ev: React.MouseEvent, line: EdgeEnds) => {
    const ring = grabRingRef.current;
    if (!ring || tempWire) return;
    const to = nearEndIsTo(line, (unifiedEnabled ? toMoveCanvas : toCanvas)(ev.clientX, ev.clientY));
    ring.setAttribute("transform", `translate(${to ? line.x2 : line.x1} ${to ? line.y2 : line.y1})`);
    ring.style.display = "inline";
  };
  const hideGrabRing = () => { if (grabRingRef.current) grabRingRef.current.style.display = "none"; };
  const onEdgeDown = (e: React.MouseEvent, line: EdgeEnds) => {
    if (e.button !== 0 || cutHeld || railTool !== "select") return; // 가위·도구 막대·가운데 단추 화면 이동은 보드 몫
    e.stopPropagation();
    e.preventDefault();
    const locked = lockedSceneCardIds(groupsRef.current);
    if (locked.has(line.from) || locked.has(line.to)) return;
    const rev = !nearEndIsTo(line, (unifiedEnabled ? toMoveCanvas : toCanvas)(e.clientX, e.clientY)); // DOM과 같은 끝을 떼고, 선/놓기 대상은 표시 카메라로 판정한다.
    const keep = rev ? line.to : line.from;
    const anchor = rev ? { x: line.x2, y: line.y2 } : { x: line.x1, y: line.y1 };
    const others = () => edgesRef.current.filter(edge => edge.id !== line.id);
    const sx = e.clientX, sy = e.clientY;
    let started = false;
    const far = (ev: MouseEvent) => started || (started = Math.hypot(ev.clientX - sx, ev.clientY - sy) >= 4);
    const move = (ev: MouseEvent) => {
      if (!far(ev)) return;
      hideGrabRing();
      const p = toCanvas(ev.clientX, ev.clientY);
      setTempWire({ fromId: keep, x2: p.x, y2: p.y, edgeId: line.id, anchor, rev, ...(rev ? {} : comfyWireHint(line.from, wireTargetAt(ev.clientX, ev.clientY), others())) });
    };
    const up = (ev: MouseEvent) => {
      setTempWire(null);
      const old = edgesRef.current.find(edge => edge.id === line.id);
      if (!far(ev) || !old) return;
      const targetAt = wireTargetAt(ev.clientX, ev.clientY), { el, id: dropId } = targetAt;
      if (targetAt.blocked) return;
      if (!dropId) {
        // 끊기는 판 바탕(펼친 그룹 틀 안 포함)에 놓을 때만 — 접힌 그룹 막대·그룹 이름표·단추·막대 위는 아무 일 없음(묶음 리뷰 8 A3)
        if (el && (el === scrollRef.current || el.closest(".scene-canvas, .scene-gpu-board"))
          && !el.closest('.scene-group.collapsed, [class*="scene-group-"], .scene-object-toolbar, button, input, textarea, select')) removeEdge(line.id);
        return;
      }
      if (dropId === keep || lockedSceneCardIds(groupsRef.current).has(dropId)) return;
      const byId = new Map(cardsRef.current.map(card => [card.id, card] as const));
      const drop = byId.get(dropId), source = rev ? drop : byId.get(old.from), target = rev ? byId.get(old.to) : drop;
      if (!source || !target) return;
      const comfyInput = rev ? old.comfyInput : targetAt.comfyInput;
      if (rev ? dropId === old.from : dropId === old.to && (comfyInput ?? old.comfyInput) === old.comfyInput) return; // 제자리
      const reason = comfyConnectionReason(source, target, byId, others(), comfyInput);
      if (reason) { flashMsg(`✕ ${reason}`); return; }
      const role = rev ? old.role : source.kind === "input" && target.kind === "generation"
        ? laneFromDrop(target, targetAt.role, toCanvas(ev.clientX, ev.clientY).y) : undefined;
      if (!commitDocument({ type: "reconnectEdge", edgeId: old.id, from: source.id, to: target.id, role, comfyInput }))
        flashMsg("✕ 여기로는 옮길 수 없습니다");
    };
    beginDrag(move, up, () => setTempWire(null), undefined, () => setTempWire(null)); // blur·Esc: 선은 그대로 두고 임시선만 지운다.
  };

  // ── 노드 생성(Tab 피커·단축키 공용) ─────────────────────────────────────────
  // 마우스 위치(캔버스 위)를 새 노드 좌상단 좌표로. 캔버스 밖이면 화면 중앙 폴백.
  const centerSpawn = (): { x: number; y: number } => {
    const rect = scrollRef.current?.getBoundingClientRect();
    if (!rect) return { x: 200, y: 200 };
    const c = toCanvas(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return { x: Math.round(c.x - CARD_W / 2), y: Math.round(c.y - CARD_H / 2) };
  };
  const cursorSpawn = (): { x: number; y: number } => {
    const m = lastMouseRef.current;
    if (m.over) {
      const p = toCanvas(m.x, m.y);
      return { x: Math.round(p.x - CARD_W / 2), y: Math.round(p.y - CARD_H / 2) };
    }
    return centerSpawn();
  };
  // 새 노드 한 개 생성(연결 없음) — text/model/list/generation. 선택 후 저장.
  const createNode = (kind: SceneCardKind, pos?: { x: number; y: number }) => {
    const id = uid();
    if (!commitDocument({ type: "createNode", id, kind, position: pos ?? cursorSpawn() })) return;
    setSelected(new Set([id]));
    return id;
  };
  // 'New'(빈 생성 카드) 생성 — 선택된 카드(들)에서 새 카드로 자동 연결(부적합 소스는 제외). 아무것도
  // 선택 안 했으면 단독. pos 있으면 그 위치(피커), 없으면 선택 오른쪽/마우스 위치에.
  const createGenerationConnected = (pos?: { x: number; y: number }) => {
    const srcCards = [...selectedRef.current]
      .map((id) => cardsRef.current.find((c) => c.id === id))
      .filter((c): c is SceneCard => !!c);
    let nx: number;
    let ny: number;
    if (pos) {
      nx = pos.x;
      ny = pos.y;
    } else if (srcCards.length) {
      nx = Math.max(...srcCards.map((c) => c.x + widthOf(c))) + 64;
      ny = Math.round(srcCards.reduce((s, c) => s + c.y, 0) / srcCards.length);
    } else {
      const sp = cursorSpawn();
      nx = sp.x;
      ny = sp.y;
    }
    const id = uid();
    if (commitDocument({ type: "createConnectedGeneration", id, position: { x: nx, y: ny }, sourceIds: srcCards.map(card => card.id) }))
      setSelected(new Set([id]));
  };
  // 선택 노드(2개 이상)를 키로 연결 — 포트 드래그 대신. 공간 순서(왼→오른쪽,위→아래)로 인접쌍을
  // canConnect 허용 방향으로 잇는다(a→b 불가면 b→a 시도). 이미 있는 엣지·불가쌍은 건너뛴다.
  const connectSelected = () => { commitDocument({ type: "connectSelectedCards", cardIds: [...selectedRef.current] }); };
  // text 노드 내용 편집 저장(디바운스 없이 즉시 — 로컬 저장이라 가벼움). output 노드의 채널 이름도 text 필드 공용.
  const setNodeText = (cardId: string, text: string) => {
    commitDocument({ type: "editNodeText", cardId, text });
  };
  const setNodeSetShot = (cardId: string, ktShot?: SceneSetCfg["ktShot"]) => {
    commitDocument({ type: "setSetKtShot", cardId, ktShot });
  };
  const setNodeSetFolder = (cardId: string, folder?: SceneSetFolder) => {
    commitDocument({ type: "setSetFolder", cardId, folder });
  };
  const setNodeSetTagsText = (cardId: string, tagsText: string) => {
    commitDocument({ type: "editSetTags", cardId, tagsText });
  };
  // 노드별 배치수 설정 — 카드에 저장해 노드마다 각자 관리(1~4). 씬 저장으로 유지.
  const setCardBatch = (cardId: string, n: number) => {
    commitDocument({ type: "setCardBatch", cardId, count: n });
  };
  // comfy 노드: 노출 파라미터 1개 값 변경(카드 인라인 컨트롤에서).
  const setComfyParam = (cardId: string, key: string, value: string | number | boolean) => {
    commitDocument({ type: "editComfyParam", cardId, key, value });
  };
  // comfy 노드에 새 API(워크플로우 JSON)를 넣는다 — 빈 노드 최초 로드·기존 노드 교체 공용.
  //  파싱 성공해야 반영한다(실패 시 기존 유지). 다른 워크플로우로 바뀌므로 노출 파라미터·값·결과는 초기화한다.
  //  같은 카드에 잇달아 넣으면 나중 것이 이긴다(조작 규칙 39) — 파싱은 Comfy 서버를 조회해 수십 초가 걸릴 수 있고, 늦게 끝난 앞 파싱이
  //  나중에 넣은 워크플로를 덮어 그대로 저장됐다. 순번으로 가린다:
  //  · 순번(next)은 **파일을 읽기 전에** 잡는다(느린 드라이브의 앞 파일이 늦게 읽혀 더 큰 순번을 받지 않게) — 그래서 파일째 받는다.
  //  · 그 카드에 **이미 반영된 것(applied)보다 앞선 것만** 버린다 — 나중 것이 읽기·파싱에 실패하면 아직 돌던 앞의 것은 그대로 들어온다.
  //  · 워크플로 창에서 저장한 것도 '반영된 것'이다(아래 onSave) — 그 전에 카드에 놓아 아직 파싱 중인 불러오기가 그것을 덮지 않는다.
  //  · 반영된 순번은 **씬과 카드**로 적는다 — 같은 씬 파일을 두 번 가져오면 카드 id 가 같다(다른 씬의 반영이 이 씬의 불러오기를 버리지 않게).
  // applied = API 교체·[P] 저장의 순번 · layoutApplied = 배치 가져오기·안쪽 끌기·자동 배치의 순번 — 앞선 '배치 가져오기'는 둘 다로 막고
  //  앞서 놓은 API 교체는 배치 쪽 변경이 막지 않는다(1C 독립 리뷰 80911ed4 지적 1·Claude 합의 2차 낮음 1, 11-26).
  const comfyLoads = useRef({ next: 0, applied: new Map<string, number>(), layoutApplied: new Map<string, number>() }).current;
  // 가져오기·자동 배치를 실제로 적용했을 때만 그 씬·카드의 값을 올린다 — 그 카드의 안쪽 화면만 한 번 전체 맞춤
  //  (다른 카드의 가져오기가 지금 보는 카드의 카메라를 맞추지 않게 — Codex 1C 합의 2차 지적, 11-26)
  const [insideLayoutFits, setInsideLayoutFits] = useState<ReadonlyMap<string, number>>(new Map());
  const bumpInsideLayoutFit = (key: string) => setInsideLayoutFits((prev) => new Map(prev).set(key, (prev.get(key) ?? 0) + 1));
  const comfyLoadKey = (sceneId: string, cardId: string) => `${sceneId}\n${cardId}`;
  // 워크플로를 읽는 중인 카드(키 = comfyLoadKey) — JSON 을 놓거나 ↻ 를 누른 뒤 응답(Comfy 서버 조회, 최대 30초)까지 카드가 그대로라 또
  //  눌렀다(28회차, Jay 결정). 카드는 덮개를 보이고 ↻·실행을 잠근다(새 파일은 계속 받는다 — 규칙 39). 돌고 있는 수는 ref 로 세고 0↔1 에서만
  //  state 를 바꾼다. 함수형 갱신 없이 ref 사본으로 새 Set 을 만든다(규칙 54).
  const comfyBusyCountRef = useRef(new Map<string, number>());
  const comfyBusyRef = useRef(new Set<string>());
  const [comfyBusy, setComfyBusy] = useState<Set<string>>(comfyBusyRef.current);
  const beginComfyBusy = (key: string) => {
    const next = (comfyBusyCountRef.current.get(key) ?? 0) + 1;
    comfyBusyCountRef.current.set(key, next);
    if (next !== 1) return;
    comfyBusyRef.current = new Set(comfyBusyRef.current).add(key);
    setComfyBusy(comfyBusyRef.current);
  };
  const endComfyBusy = (key: string) => {
    const next = (comfyBusyCountRef.current.get(key) ?? 1) - 1;
    if (next > 0) return void comfyBusyCountRef.current.set(key, next);
    comfyBusyCountRef.current.delete(key);
    const set = new Set(comfyBusyRef.current);
    set.delete(key);
    comfyBusyRef.current = set;
    setComfyBusy(set);
  };
  const applyComfyApi = async (cardId: string, file: File): Promise<boolean> => {
    const sid = sceneIdRef.current;
    const target = canvasTargetRef.current;
    const documentSession = canvasSession;
    const commit = commitDocument;
    const seq = ++comfyLoads.next;
    const expectedContent = documentSession.snapshot()?.cards.find(card => card.id === cardId)?.comfyCfg?.content;
    const key = comfyLoadKey(sid, cardId);
    const stale = () => canvasTargetRef.current !== target || sceneIdRef.current !== sid
      || !isOperationContextCurrent(comfyOperation)
      || !documentSession.snapshot()?.cards.some(card => card.id === cardId && card.kind === "comfy")
      || (comfyLoads.applied.get(key) ?? 0) > seq;
    if (stale()) return false;
    if (file.size > COMFY_LAYOUT_FILE_LIMIT) {
      const message = "20MB를 넘는 파일은 가져올 수 없습니다";
      flashMsg(message); setInsideLayoutNotice(message);
      return false;
    }
    beginComfyBusy(key);
    try {
      const content = await file.text();
      if (stale()) return false;
      let raw: unknown = null;
      try { raw = JSON.parse(content); } catch { /* JS 가 못 읽는 API 파일(NaN·Infinity 등)은 예전처럼 서버 /parse 가 판단한다 */ }
      if (raw && typeof raw === "object" && "nodes" in raw && Array.isArray(raw.nodes)) {
        if (documentSession.snapshot()?.cards.find(card => card.id === cardId)?.comfyCfg?.content !== expectedContent) return false;
        if ((comfyLoads.layoutApplied.get(key) ?? 0) > seq) return false; // 그사이 끌기·자동 배치가 반영됐다
        const metadata = insideMeta?.request === insideRequest && insideRequest?.cardId === cardId && insideRequest.content === expectedContent
          ? insideMeta.metadata : EMPTY_COMFY_METADATA;
        const result = importComfyUILayout(raw, expectedContent ?? "", metadata);
        if (!result.layout) { flashMsg(result.message); setInsideLayoutNotice(result.message); return false; }
        if (!commit({ type: "importComfyLayout", cardId, expectedContent: expectedContent!, layout: result.layout })) return false;
        // 배치만 바꿨다 — 배치 전용 순번만 올린다. 앞선 API 교체는 막지 않고, 앞선 배치 가져오기는 위 확인이 막는다(Claude 1C 합의 2차 낮음 1)
        comfyLoads.layoutApplied.set(key, seq);
        bumpInsideLayoutFit(key);
        const message = result.message + " · 배치만 가져왔습니다 — 실행은 API 그대로";
        flashMsg(message); setInsideLayoutNotice(message);
        return true;
      }
      const stripped = stripComfyEnvelope(content);
      if (stripped !== content && !isComfyApiWorkflow(stripped)) throw new Error("ComfyUI 파일을 읽지 못했습니다 — 올바른 파일인지 확인하세요");
      const res = await comfyApi.parse(stripped, []);
      if (stale()) return false;
      const imported = readComfyEnvelope(content, res);
      cacheComfyDisplayMetadata(imported.content, res);
      const workflow = { name: file.name.replace(/\.json$/i, ""), content: imported.content, nodeCount: res.node_count };
      if (!commit(imported.cfg ? { type: "importComfyWorkflow", cardId, workflow, imported: imported.cfg }
        : { type: "replaceComfyWorkflow", cardId, workflow })) return false;
      if (imported.message) { flashMsg(imported.message); setInsideLayoutNotice(imported.message); }
      comfyLoads.applied.set(key, seq);
      requestFit(cardId); // 새 워크플로의 줄이 모두 보이게
      return true;
    } catch (reason) {
      // 읽기·파싱 실패 — 기존 워크플로우 그대로 둔다(교체 취소). 그 사실을 알린다(조작 규칙 41): 전엔 아무 반응이 없어, 새 파일이
      //  들어간 줄 알고 옛 워크플로를 실행할 수 있었다. 낡은 불러오기(그사이 다른 것이 반영됐거나 씬을 떠났다)의 실패는 알리지 않는다.
      if (!stale()) {
        const message = `워크플로를 불러오지 못했습니다 — 카드는 그대로입니다. ${reason instanceof Error ? reason.message : ""}`.trim();
        flashMsg(message); setInsideLayoutNotice(message);
      }
      return false;
    } finally {
      endComfyBusy(key);
    }
  };
  // comfy 노드: 파일 선택으로 API 교체(.json). 버튼에서 호출 — 숨은 input 을 즉석 생성.
  const [comfyExport, setComfyExport] = useState<{ cardId: string; target: typeof canvasTargetRef.current; sceneId: string } | null>(null);
  const openComfyExport = (cardId: string) => {
    setComfyExport({ cardId, target: canvasTargetRef.current, sceneId: sceneIdRef.current });
  };
  const pickComfyFile = (cardId: string) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".json,application/json";
    input.onchange = async () => {
      const f = input.files?.[0];
      if (!f) return;
      await applyComfyApi(cardId, f);
    };
    input.click();
  };
  // comfy 노드: 현재 워크플로우를 다시 파싱(노드수 갱신 + 실행상태/에러 리셋 → 재실행 준비). 내용·노출은 유지.
  const refreshComfy = async (cardId: string) => {
    if (!isOperationContextCurrent(comfyOperation)) return;
    const documentSession = canvasSession;
    const content = documentSession.snapshot()?.cards.find((c) => c.id === cardId)?.comfyCfg?.content;
    if (!content) return;
    const sid = sceneIdRef.current;
    const target = canvasTargetRef.current;
    const key = comfyLoadKey(sid, cardId);
    beginComfyBusy(key);
    try {
      const res = await comfyApi.parse(content, [], true);
      if (canvasTargetRef.current !== target || sceneIdRef.current !== sid || !documentSession.snapshot() || !isOperationContextCurrent(comfyOperation)) return;
      // 다시 읽는 사이에 다른 워크플로로 바뀌었으면 버린다 — 옛 워크플로의 노드 수를 새것에 적고 그 상태를 지웠다(조작 규칙 39)
      if (cardsRef.current.find((c) => c.id === cardId)?.comfyCfg?.content !== content) return;
      cacheComfyDisplayMetadata(content, res);
    } catch (reason) {
      // 파싱 실패 — 카드는 그대로 둔다. 눌렀는데 아무 일도 없는 것처럼 보이지 않게 알린다(이 씬·이 워크플로를 아직 보고 있을 때만)
      if (canvasTargetRef.current === target && sceneIdRef.current === sid && isOperationContextCurrent(comfyOperation) && documentSession.snapshot()?.cards.find((c) => c.id === cardId)?.comfyCfg?.content === content) {
        flashMsg(`워크플로를 다시 읽지 못했습니다. ${reason instanceof Error ? reason.message : ""}`.trim());
      }
    } finally {
      endComfyBusy(key);
    }
  };
  // comfy 노드 입력 수집 — 연결된 레퍼런스/생성물/리스트를 공간 순서(위→아래,왼→오)대로,
  // 종류(image/video)별로 풀해상도 URL 로 모은다. (텍스트 노드 gather 패턴과 동형)
  // Comfy 노드의 이미지/영상 출력을 라이브러리 generation 으로 저장 → '내 작업'에 자동 편입.
  //  · 실행이 끝나 출력이 생기면 자동 호출(silent). 텍스트 출력은 서버가 제외.
  //  · 프롬프트=노출 text 파라미터 값(연결이면 연결텍스트), 없으면 워크플로명.
  //  · 저장 후 outputs[i].saved_generation_id 마킹(표시용). 멱등은 서버가 file_path 로 판정(재실행마다 새 파일=새 항목).
  const saveComfyToLibrary = (cardId: string, opts?: SaveComfyOptions): Promise<SaveComfyResult> =>
    saveSceneComfyToLibrary(cardId, opts, { sceneIdRef, cardsRef, edgesRef, genDataRef, refParents, commitDocument,
      isOperationCurrent: () => isOperationContextCurrent(comfyOperation) });
  // Comfy 실행의 중복 방지·배치 정산·씬 전환 중단·실행 표시를 전용 훅에 위임한다.
  const {
    comfyWaitingIds,
    runningComfyIds,
    runComfy,
    orchestrateGenerate,
    orchestrateRender,
    comfyPlanRunning,
  } = useSceneComfyExecution({
    workspace: workspaceContext,
    getSceneWorkspace: () => {
      const assigned = normalizeSceneWorkspace(scene.workspace);
      return assigned ? { scope: "team", id: assigned.id, name: assigned.name } : { scope: "unknown", id: null, name: null };
    },
    canvasDocument: comfyDocument,
    projectId: folderSel?.projectId,
    isDocumentCurrent: () => canvasSession.snapshot() !== undefined && isOperationContextCurrent(comfyOperation),
    sceneIdRef,
    cardsRef,
    edgesRef,
    genDataRef,
    refParents,
    flushPending,
    commitDocument,
    saveComfyToLibrary,
    onGenerateCard,
    onRenderCards,
    onRenderCardRuns,
    getGenerationFallbackModel,
    onComfyRunningChange,
    // 워크플로를 읽는 중인 카드의 실행은 입구(훅)에서 막는다 — 카드의 실행 단추 말고도 본문 결과물의 재생성·연결된 렌더가 실행을 부른다(28회차 ③).
    isWorkflowLoading: (cardId) => comfyBusyRef.current.has(comfyLoadKey(sceneIdRef.current, cardId)),
  });
  const rerunComfy = useConfirmRegenerate(scene.id, workspaceContext?.scope, workspaceContext?.id)(runComfy, (cardId: string) => {
    const card = cardsRef.current.find((c) => c.id === cardId);
    const runtimeRunning = comfyCardRuntime(scene, cardId)?.status === "running" ? true : scene.comfyCardRuns?.[cardId] ? false : undefined;
    // 이 창이 돌리는 중인 것을 먼저 본다 — 접수 기록이 생기기 전에는 지난 실행의 '끝남'이 comfyCardRunning 을 가린다
    return runningComfyIds.has(cardId)
      || card && comfyCardRunning(projectComfyCard(card, scene), comfyRunningScope(getAccountNamespace(), scene.id), runtimeRunning, false)
      ? t("재생성 처리 중입니다 — 완료 후 다시 누르세요.") : null;
  });
  // render 노드: 특정 생성카드의 체크 토글(체크된 카드만 Render 대상). unchecked 목록에 넣고 뺀다.
  // 행이 복수 선택돼 있고 클릭한 게 그중 하나면 선택 전부, 아니면 그 행만 — 렌더 체크·리스트 펼침 공용.
  const rowTargets = (nodeId: string, cid: string) => {
    const rs = rowSelRef.current;
    const exists = new Set(cardsRef.current.map((c) => c.id)); // stale 선택 방어 — 존재하는 카드만
    return rs.listId === nodeId && rs.cids.has(cid) && rs.cids.size > 1 ? [...rs.cids].filter((c) => exists.has(c)) : [cid];
  };
  const toggleRenderCheck = (renderId: string, genCardId: string) => {
    commitDocument({ type: "toggleRenderItems", renderId, clickedId: genCardId, targetIds: rowTargets(renderId, genCardId) });
  };
  // input 노드가 참조할 output(채널) 선택 저장. channel = output 카드 id(빈 문자열이면 미선택).
  // ★채널이 바뀌면 무선으로 끌어오던 레퍼런스가 달라지므로 생성카드 refs 를 다시 계산해야 한다(안 하면 stale).
  const setNodeChannel = (cardId: string, channel: string) => { commitDocument({ type: "setInputChannel", cardId, channel }); };
  // 리스트 노드 항목 순서 변경. 직접 입력은 edge.order 로, 중첩/무선 레퍼런스는 연결선 하나 안에
  // 여러 항목이 있으므로 대상 list 카드의 listOrder 로 저장한다(원본 리스트 순서는 건드리지 않음).
  const commitListOrder = (listId: string, order: string[]) => { commitDocument({ type: "orderListItems", listId, orderedIds: order }); };
  // fromCardId 를 insertIndex(원래 배열 기준 삽입 위치, 0..n) 로 옮긴다. 순서가 그대로면 아무것도 안 함.
  const reorderListToIndex = (listId: string, fromCardId: string, insertIndex: number) => {
    const byId = new Map(cardsRef.current.map((c) => [c.id, c] as const));
    const li = collectListInputs(listId, byId, resolvePortEdges(byId, edgesRef.current));
    const order = [...(li.kind === "set" ? li.setCardIds : li.kind === "reference" ? li.referenceCardIds : li.sourceIds)];
    const fi = order.indexOf(fromCardId);
    if (fi < 0) return;
    let ti = insertIndex;
    order.splice(fi, 1);
    if (ti > fi) ti -= 1; // 제거로 인덱스가 하나 당겨짐
    ti = Math.max(0, Math.min(order.length, ti));
    if (ti === fi) return; // 위치 변화 없음
    order.splice(ti, 0, fromCardId);
    commitListOrder(listId, order);
  };
  // 여러 항목(movingCids)을 insertIndex(원래 배열 기준) 로 함께 옮긴다 — 상대순서 보존, insertIndex 이후
  //  첫 '이동 안 하는' 항목 앞에 블록으로 삽입. 순서가 그대로면 아무것도 안 함.
  // ▼ 개별 결과 줄 하나를 그 카드 결과 줄 사이 insertIndex 자리로 — 줄은 화면에 보이는 것(휴지통 결과 뺌, 눈 끈 것 포함)과 같은 차례
  const reorderListResults = (listId: string, genCardId: string, fromId: string, insertIndex: number) => {
    const list = cardsRef.current.find((c) => c.id === listId);
    const gc = cardsRef.current.find((c) => c.id === genCardId);
    if (!gc) return;
    const order = listResultIds(list, gc).filter((id) => !ownEntry(genDataRef.current, id)?.deleted && !missingIds.has(id));
    const from = order.indexOf(fromId);
    if (from < 0) return;
    const next = order.filter((id) => id !== fromId);
    next.splice(insertIndex > from ? insertIndex - 1 : insertIndex, 0, fromId);
    if (next.join("|") === order.join("|")) return; // 제자리
    commitDocument({ type: "orderListResults", listId, genCardId, orderedIds: next });
  };
  const reorderListMultiToIndex = (listId: string, movingCids: string[], insertIndex: number) => {
    const byId = new Map(cardsRef.current.map((c) => [c.id, c] as const));
    const li = collectListInputs(listId, byId, resolvePortEdges(byId, edgesRef.current));
    const order = [...(li.kind === "set" ? li.setCardIds : li.kind === "reference" ? li.referenceCardIds : li.sourceIds)];
    const movingSet = new Set(movingCids.filter((c) => order.includes(c)));
    if (!movingSet.size) return;
    if (movingSet.size === 1) return reorderListToIndex(listId, [...movingSet][0], insertIndex);
    const movingOrdered = order.filter((c) => movingSet.has(c)); // 현재 상대순서 보존
    const rest = order.filter((c) => !movingSet.has(c));
    let anchor: string | null = null; // insertIndex 이후 첫 비이동 항목 = 이 앞에 블록 삽입
    for (let i = insertIndex; i < order.length; i++)
      if (!movingSet.has(order[i])) { anchor = order[i]; break; }
    const pos = anchor ? rest.indexOf(anchor) : rest.length;
    const next = [...rest.slice(0, pos), ...movingOrdered, ...rest.slice(pos)];
    if (next.join("|") === order.join("|")) return; // 변화 없음
    commitListOrder(listId, next);
  };
  // 그립/타일을 마우스로 잡아 순서 변경(HTML5 드래그 대신 — 빠르게 움직여도 안정적). 드래그 중 삽입 위치를
  // 흰 선으로 표시하고, 손 떼는 순간 그 위치로 이동. orientation: "v"=세로 행 리스트, "h"=가로 감싸는 썸네일.
  const startReorder = (
    e: React.MouseEvent,
    listId: string,
    fromId: string,
    orientation: "v" | "h",
    resultsOf?: string, // ▼ 개별 결과 줄 끌기 — 그 생성 카드 id(결과 묶음 data-reorder-results 안에서 data-resid 줄끼리만)
  ) => {
    if (e.button !== 0) return;
    // ★리스트만 단독 선택됐을 때만 내부 순서를 바꾼다. 다른 카드도 함께 선택된 상태라면 이벤트를
    // 보드로 흘려 선택 노드 전체 이동을 우선한다. 펼친 리스트는 예외 — 떠 있는 칸의 누름은 보드로 가지 않고, Ctrl+Z 가 선택을
    //  되돌려 리스트가 풀려도 펼친 채 이어서 바꿀 수 있어야 한다(2026-11-11 격리 확인에서 발견).
    if (listPop?.id !== listId && !shouldStartListReorder(selectedRef.current, listId)) return;
    e.preventDefault();
    e.stopPropagation(); // 카드 이동/마퀴로 번지지 않게
    const container = (e.currentTarget as HTMLElement).closest(resultsOf ? "[data-reorder-results]" : "[data-reorder]") as HTMLElement | null;
    if (!container) return;
    const GAP = 4; // 삽입선을 항목 사이 틈 가운데쯤에
    let insertIndex = -1;
    const recompute = (cx: number, cy: number) => {
      const items = Array.from(container.querySelectorAll<HTMLElement>(resultsOf ? "[data-resid]" : "[data-reid]"));
      if (!items.length) return;
      // 흰 선은 마퀴와 같은 컨테이너(scrollRef)에 absolute 로 그린다 — 화면좌표를 그 기준 로컬좌표로 변환.
      // (position:fixed 는 상위 backdrop-filter/transform 이 있으면 엉뚱하게 잡혀 안 보일 수 있어 회피.)
      const sr = scrollRef.current?.getBoundingClientRect();
      const ox = sr ? sr.left : 0;
      const oy = sr ? sr.top : 0;
      let idx = items.length;
      if (orientation === "v") {
        for (let i = 0; i < items.length; i++) {
          const r = items[i].getBoundingClientRect();
          if (cy < r.top + r.height / 2) { idx = i; break; }
        }
        const line =
          idx < items.length
            ? (() => { const r = items[idx].getBoundingClientRect(); return { x: r.left - ox, y: r.top - oy - GAP, w: r.width, h: 3 }; })()
            : (() => { const r = items[items.length - 1].getBoundingClientRect(); return { x: r.left - ox, y: r.bottom - oy + GAP - 3, w: r.width, h: 3 }; })();
        setReorderLine(line);
      } else {
        // 가로 감싸는 배치 — 중심이 포인터에 가장 가까운 타일 기준, 포인터가 그 중심보다 오른쪽이면 뒤에 삽입.
        let best = 0, bestD = Infinity, after = false;
        for (let i = 0; i < items.length; i++) {
          const r = items[i].getBoundingClientRect();
          const c = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
          const d = Math.hypot(cx - c.x, cy - c.y);
          if (d < bestD) { bestD = d; best = i; after = cx > c.x; }
        }
        idx = after ? best + 1 : best;
        const line =
          idx < items.length
            ? (() => { const r = items[idx].getBoundingClientRect(); return { x: r.left - ox - GAP, y: r.top - oy, w: 3, h: r.height }; })()
            : (() => { const r = items[items.length - 1].getBoundingClientRect(); return { x: r.right - ox + GAP - 3, y: r.top - oy, w: 3, h: r.height }; })();
        setReorderLine(line);
      }
      insertIndex = idx;
    };
    recompute(e.clientX, e.clientY);
    setReorderFrom(fromId);
    // 드래그한 항목이 이 리스트의 선택에 포함돼 있으면 선택 전부를 함께 이동(상대순서 보존). 아니면 그것만.
    const rs = rowSelRef.current;
    const movingCids =
      rs.listId === listId && rs.cids.has(fromId) ? [...rs.cids] : [fromId];
    const move = (ev: MouseEvent) => recompute(ev.clientX, ev.clientY);
    const up = () => {
      if (insertIndex >= 0 && resultsOf) reorderListResults(listId, resultsOf, fromId, insertIndex);
      else if (insertIndex >= 0) reorderListMultiToIndex(listId, movingCids, insertIndex);
      setReorderLine(null);
      setReorderFrom(null);
    };
    beginDrag(move, up, () => { setReorderLine(null); setReorderFrom(null); }); // blur: 순서 커밋 안 함, 표시선만 정리
  };
  // View 에 연결된(직접+generation-list) 생성물을 순서대로 타임라인 클립(url·타입·썸네일)으로 모은다. 재생·미리보기 공용.
  const buildViewClips = (
    viewId: string,
    byId: Map<string, SceneCard>,
    es: SceneEdge[],
  ): TimelineClip[] => {
    const clips: TimelineClip[] = [];
    for (const card of collectViewGenItems(viewId, byId, es, genDataRef.current, isGenGone)) {
      const gid = card.genId || variantIds(card)[0];
      if (gid && disabledIds.has(gid)) continue; // 비활성(회색) 결과는 View 재생·미리보기에서 제외
      const gen = generationForCard(card, gid ? ownEntry(genDataRef.current, gid) : undefined);
      const a = gen?.assets?.[0];
      if (a && gid)
        clips.push({
          url: a.file_path,
          type: a.type === "video" ? "video" : "image",
          name: gen?.prompt?.slice(0, 50) || "결과",
          thumb: gen ? thumbOf(gen, 256) : null,
          key: gid, // 재생 창 길이 저장 열쇠 — 연결 순서가 바뀌어도 그 결과에 붙는다
        });
    }
    // comfy 노드의 이미지/영상 출력물도 View 클립으로 추가(연결 순서 = 공간순).
    const comfySrcs = es
      .filter((e) => e.to === viewId)
      .map((e) => byId.get(e.from))
      .filter((c): c is SceneCard => c?.kind === "comfy")
      .sort((a, b) => (a.y !== b.y ? a.y - b.y : a.x - b.x));
    for (const c of comfySrcs)
      for (const m of comfyViewMedia(c, (id) => ownEntry(genDataRef.current, id)?.assets?.[0]?.file_path))
        clips.push({ url: m.url, type: m.kind, name: c.comfyCfg?.name || "Comfy 결과", thumb: m.url });
    return clips;
  };
  // View 노드 재생 — 연결된 생성물을 순서대로 이어 타임라인 플레이어로 '연속 재생'.
  const playView = (viewId: string) => {
    const byId = new Map(cardsRef.current.map((c) => [c.id, c] as const));
    const clips = buildViewClips(viewId, byId, resolvePortEdges(byId, edgesRef.current));
    if (clips.length) setViewTimeline({ viewId, clips });
  };
  // 생성물 리스트 → 연결된 생성물 전부를 레퍼런스로 추가(하단 프롬프트 트레이). 단일 카드 @ 버튼과 동일 경로.
  //  items = 리스트가 넘기는 항목(listGenItems — ▼ 개별로 펼친 카드는 결과마다)
  const addListAsReference = (items: SceneCard[]) => {
    const targets = listReferenceTargets(items);
    if (targets.length) dispatchAppEvent(APP_EVENTS.addReference, targets);
  };
  // 리스트 줄의 ▶ 묶음 / ▼ 개별 — 여러 줄을 고른 채 누르면 고른 줄 모두 같은 상태로(렌더 체크와 같은 규칙)
  const toggleListSplit = (listId: string, genCardId: string) => {
    commitDocument({ type: "toggleListSplit", listId, clickedId: genCardId, targetIds: rowTargets(listId, genCardId) });
  };
  // ▼ 개별 결과 줄의 눈 — 끄면 그 결과는 다음 노드에 안 넘긴다
  const toggleListResult = (listId: string, generationId: string) => {
    commitDocument({ type: "toggleListResult", listId, generationId });
  };
  // View 열기(더블클릭·버튼 공용) — 생성물이 있으면 재생, 없고 텍스트가 있으면 텍스트 보기.
  const openView = (viewId: string) => {
    const byId = new Map(cardsRef.current.map((c) => [c.id, c] as const));
    const es = resolvePortEdges(byId, edgesRef.current);
    if (buildViewClips(viewId, byId, es).length) {
      playView(viewId);
      return;
    }
    const texts = collectViewTexts(viewId, byId, es);
    if (texts.length) setViewTextModal(texts);
  };

  // ── 색/비활성은 '대상 gid 배열'만 받는 command — 캔버스/팝업 두 레이어가 같은 로직 재사용 ──
  // 레이어별 '선택 → 대상 gid' 변환.
  const canvasSelGids = () =>
    cardsRef.current.filter(card => selectedRef.current.has(card.id) && !immovableCardIdsRef.current.has(card.id))
      .flatMap(card => card.genId ? [card.genId] : []);
  const setSelColor = (color: string) => applyColorToGids(canvasSelGids(), color);

  // 팝업/재생성에서 특정 변형을 카드의 '대표(현재 표시)'로 바꾼다.
  const setCardVariant = (cardId: string, gid: string) => { commitDocument({ type: "selectCardVariant", cardId, generationId: gid }); };
  // 삭제 성공한 변형 id 를 카드의 genIds/genId 에서 정리(대표가 지워졌으면 남은 것/없으면 빈 카드).
  const pruneVariants = (cardId: string, removed: Set<string>) => { commitDocument({ type: "removeCardVariants", cardId, removedIds: [...removed] }); };

  // ── 그룹(Ctrl+G) — 선택 카드를 하나의 묶음으로. 테두리(rect)는 수동 지정·리사이즈, 멤버십은 드롭 위치로 ──
  // 카드 id 목록의 바운딩박스 → 그룹 테두리 rect(위쪽 헤더 높이 포함). 그룹 생성 시 초기 rect 로 사용.
  const rectFromCards = (ids: string[]) =>
    groupRectFromCards(
      ids,
      new Map(cardsRef.current.map((card) => [card.id, displayStrokeCard(card)] as const)),
      (card) => ({ w: widthOf(card), h: heightOf(card) }),
    );
  // pruneGroups(삭제·유령 카드 정리)는 순수 계산이라 sceneDerive.ts 로 분리(테스트 대상).
  useEffect(() => {
    const valid = new Set(groups.map(group => group.id));
    setSelectedGroupIds(previous => {
      const next = new Set([...previous].filter(id => valid.has(id)));
      return next.size === previous.size ? previous : next;
    });
  }, [groups]);
  const groupSelected = () => {
    const ids = [...selectedRef.current].filter(id => cardsRef.current.some(card => card.id === id));
    if (!ids.length) return;
    const id = uid();
    if (commitDocument({ type: "createGroup", id, cardIds: ids, rect: rectFromCards(ids) })) {
      setSelected(new Set());
      setSelectedGroupIds(new Set([id]));
    }
  };
  const selectLockedGroup = (event: React.MouseEvent, id: string) => {
    setSelected(previous => previous.size ? new Set() : previous);
    setSelectedGroupIds(previous => {
      const next = sceneGroupClickSelection(previous, id, event.shiftKey || event.ctrlKey || event.metaKey);
      return next.size === previous.size && [...next].every(id => previous.has(id)) ? previous : next;
    });
  };
  const lockedCardTarget = (target: EventTarget) => {
    const id = (target as HTMLElement).closest?.<HTMLElement>(".scene-card")?.dataset.id;
    return id && lockedSceneCardIds(groupsRef.current).has(id) ? id : null;
  };
  useLayoutEffect(() => {
    const active = document.activeElement as HTMLElement | null;
    if (active && lockedCardTarget(active)) active.blur();
    if (editTextId && (lockedCardIds.has(editTextId) || cards.some(card => card.id === editTextId && isLockedNote(card)))) setEditTextId(null);
  }, [lockedCardIds, cards, editTextId]);
  const groupControlIds = (id: string) =>
    sceneGroupControlTargetIds(selectedGroupIdsRef.current, id);
  const activateGroupControl = (id: string) => {
    if (selectedGroupIdsRef.current.has(id)) return;
    setSelected(new Set());
    setSelectedGroupIds(new Set([id]));
  };
  // × 버튼 = 그룹 해제(멤버 카드는 그대로 두고 묶음만 제거).
  const removeGroup = (id: string) => { commitDocument({ type: "removeGroups", groupIds: groupControlIds(id) }); };
  const renameGroup = (id: string, name: string) => { commitDocument({ type: "renameGroup", groupId: id, name }); };
  const toggleGroupCollapsed = (id: string) => { commitDocument({ type: "toggleGroupsCollapsed", groupIds: groupControlIds(id), anchorId: id }); };
  const setGroupColor = (id: string, color?: string) => { commitDocument({ type: "colorGroups", groupIds: groupControlIds(id), color }); };
  const setSelectedGroupsColor = (color?: string) => {
    const groupIds = groupsRef.current.filter(group => selectedGroupIdsRef.current.has(group.id) && !group.locked).map(group => group.id);
    if (groupIds.length) commitDocument({ type: "colorGroups", groupIds, color });
  };
  const clearDeletedCardState = (idset: ReadonlySet<string>) => {
    setSelected(new Set());
    // 삭제된 카드가 리스트/렌더 행 선택에 있으면 그 항목만 걷어낸다(리스트 노드 자체가 지워지면 통째 해제).
    setRowSel((prev) => {
      if (!prev.cids.size) return prev;
      if (idset.has(prev.listId)) return { listId: "", cids: new Set() };
      const cids = new Set([...prev.cids].filter((c) => !idset.has(c)));
      return cids.size === prev.cids.size ? prev : { listId: prev.listId, cids };
    });
    setCardMenu((m) => (m && idset.has(m) ? null : m)); // 삭제된 카드의 팝업은 닫는다
  };
  // ── 카드 삭제(선택) — 내 것·미공유·비최종 변형만 휴지통, 공유/최종/남의 것은 라이브러리에 보존 ──
  const deleteCards = (ids: string[]) => {
    ids = ids.filter(id => !cardsRef.current.some(card => card.id === id && isLockedNote(card)));
    const pageGone = cardsRef.current.some(card => card.kind === "page" && ids.includes(card.id));
    if (!ids.length || !commitDocument({ type: "removeCards", cardIds: ids })) return;
    clearDeletedCardState(new Set(ids));
    // 페이지 카드는 입구일 뿐 — 페이지는 남는다는 걸 바로 알린다(Jay 12-02, 지운 페이지가 남은 줄 알았다)
    if (pageGone) flashMsg(t("페이지는 떨어진 페이지 목록에 남아 있습니다"));
  };
  const deleteSelectedGroups = (id: string) => {
    const before = cardsRef.current;
    if (!commitDocument({ type: "deleteGroups", groupIds: groupControlIds(id) })) return;
    const remaining = new Set(cardsRef.current.map(card => card.id));
    const removed = before.filter(card => !remaining.has(card.id));
    clearDeletedCardState(new Set(removed.map(card => card.id)));
    if (removed.some(card => card.kind === "page")) flashMsg(t("페이지는 떨어진 페이지 목록에 남아 있습니다"));
    setSelectedGroupIds(new Set());
    setColorPopId(null);
  };

  // ── 캔버스 선택 → App 선택바(프롬프트 위 topSlot)로 결과 카드들 올리기 + 삭제 명령형 핸들 ──
  const selResultCardIds = () =>
    [...selectedRef.current].filter((id) => {
      const c = cardsRef.current.find((cc) => cc.id === id);
      return !!c && c.kind === "generation" && !!c.genId && !!generationForCard(c, ownEntry(genDataRef.current, c.genId))?.assets?.[0];
    });
  const onSelGensRef = useRef(onSelectionGens);
  onSelGensRef.current = onSelectionGens;
  const ktResults = useSyncExternalStore(subscribeHubFeatures, () => hubHasFeature(KT_RESULT_FEATURE));
  const lastSelGensRef = useRef<{ gens: Generation[]; target?: CanvasGenerationTarget }>({ gens: [] });
  useEffect(() => {
    // 변형 팝업이 열려 있으면(그 자체 액션바가 있으니) 캔버스 선택바는 숨긴다 — 선택 자체는 유지.
    //  GPU 보기 모드도 숨긴다(선택바의 지우기·공유·폴더 지정은 변경이다) — 편집 모드로 돌아오면 다시 보인다.
    const { gens, target } = cardMenu || !cardEditAllowed
      ? { gens: [], target: undefined }
      : canvasActionSelection(cards, selected, genData, cardsSceneId, ktResults);
    // 같은 카드라도 자료가 바뀌었으면 다시 올린다(조작 규칙 42). 전엔 id 만 견줘, 고른 채로 공유를 풀거나 등급을 바꾼 카드가 App 의
    //  선택바에 옛 객체로 남았다 — [팀 공유]가 "공유할 항목이 없습니다"처럼 옛 상태로 대상을 가렸다. 자료는 내용이 같으면 같은 객체라
    //  (useSceneGenData 의 reconcileRecordState) 바뀌지 않은 동안에는 App 을 다시 깨우지 않는다.
    const last = lastSelGensRef.current;
    if (target?.sceneId === last.target?.sceneId && target?.cardId === last.target?.cardId
      && gens.length === last.gens.length && gens.every((g, index) => g === last.gens[index])) return;
    lastSelGensRef.current = { gens, target };
    onSelGensRef.current?.(gens, target);
  }, [selected, cards, cardsSceneId, genData, cardMenu, cardEditAllowed, ktResults]);
  useEffect(() => () => onSelGensRef.current?.([]), []); // 언마운트 → 선택바 비우기
  // 명령형 핸들 바인딩은 렌더 중 write(비순수) 대신 커밋 후 useLayoutEffect 에서(refs 라 항상 최신).
  //  언마운트(탭 이탈·씬 언마운트) 시 핸들을 비워 옛 SceneBoard 클로저/refs 가 App 에 붙잡히지 않게 한다.
  // 화면 맞춤·한 단계 확대 — 네비게이터 위 줌 막대(Jay 2026-10-30 — 전엔 툴바)와 actionRef 가 같이 쓴다.
  //  씬을 바꾸는 틈에는 받지 않는다 — 떠난 씬의 카드로 잰 화면이 새 씬에 남는다
  const guardedZoom = {
    onFit: () => { if (!switchingRef.current) frameView(); },
    onStep: (dir: 1 | -1) => { if (!switchingRef.current) stepZoom(dir); },
  };
  useLayoutEffect(() => {
    if (actionRef)
      actionRef.current = {
        // props 의 scene.id 가 아니라 **지금 cards 가 속한 씬** — 씬 전환 첫 렌더에는 cards·cardsRef 가 아직 옛 씬이다
        //  (동기화는 useEffect). 그때 비동기 결과가 새 씬 id 로 들어와 옛 카드를 새 씬에 저장하지 않게(Codex).
        sceneId: cardsSceneId,
        commitDocument,
        // GPU 보기 모드 — 부모 명령도 입구에서 거절(세션 실행점이 한 번 더 거절한다)
        deleteSelected: () => (gpuFlag && !gpuEditRef.current ? gpu.refuse() : deleteCards(selResultCardIds())),
        setCardRefs: (cardId, refs) => (gpuFlag && !gpuEditRef.current ? (gpu.refuse(), refs) : setCardRefs(cardId, refs)),
        flushPending,
        flushCamera: () => { leaveCamera(); },
        applyAssetRelink,
        zoomFit: guardedZoom.onFit,
        zoomStep: guardedZoom.onStep,
        closeVariants: () => setCardMenu(null),
        selection: () => ({ sceneId: cardsSceneId, cardIds: [...selected], groupIds: [...selectedGroupIds] }),
        comfyPlanRunning,
      };
    if (screenRef)
      screenRef.current = {
        sceneId: cardsSceneId,
        commit: commitDocument, // 세션 실행점이 보기 모드를 한 번 더 거절한다
        snapshot: () => ({ cards: cardsRef.current, edges: edgesRef.current, groups: groupsRef.current }),
        viewCenter: () => {
          const rect = scrollRef.current?.getBoundingClientRect();
          return rect ? toCanvas(rect.left + rect.width / 2, rect.top + rect.height / 2) : { x: 200, y: 200 };
        },
        canEdit: () => !(gpuFlag && !gpuEditRef.current) && !switchingRef.current,
        insideComfy: () => !!insideCard,
        selectCards: (ids) => setSelected(new Set(ids)),
        selectedCardIds: () => [...selectedRef.current],
      };
    return () => {
      if (actionRef) actionRef.current = null;
      if (screenRef) screenRef.current = null;
    };
  });

  // ── 전역 키보드 단축키 ──
  // 실제 키 판정·리스너 생명주기는 useSceneKeyboardShortcuts가 담당하고,
  // 여기서는 SceneBoard 상태를 바꾸는 행동만 제공한다.
  const createNodeFromPicker = (kind: SceneCardKind) => {
    const picker = nodePickerRef.current;
    if (!picker) return;
    const at = picker.center ? centerSpawn() : { x: picker.cx, y: picker.cy };
    setNodePicker(null);
    // 페이지는 막대 페이지 칸과 같은 관문(placePage)으로만 만든다 — 막대가 막히는 창이면 안내만
    if (kind === "page") {
      if (pageBlockedHere()) flashMsg(t("페이지는 메인 창에서만 만들 수 있어요"));
      else void placePage({ x: Math.round(at.x), y: Math.round(at.y) });
    } else if (kind === "generation") createGenerationConnected(at);
    else createNode(kind, at);
  };

  const toggleNodePicker = (anchor?: DOMRect): boolean => {
    if (nodePickerRef.current) {
      setNodePicker(null);
      return true;
    }
    const mouse = lastMouseRef.current;
    const rect = scrollRef.current?.getBoundingClientRect();
    if ((!anchor && !mouse.over) || !rect) return false;

    const canvasPoint = toCanvas(mouse.x, mouse.y);
    setNodeQuery("");
    const menuWidth = 200;
    // 피커 높이 = 실제 항목 수 파생 — 9행 하드코딩이 실제 11종과 어긋나 하단에서 넘치던 버그 수정.
    const menuHeight = Math.min(SCENE_NODE_CATALOG.length * 36 + 54, rect.height - 8);
    let screenX = anchor ? anchor.right - rect.left + 8 : mouse.x - rect.left;
    let screenY = anchor ? Math.max(4, Math.min(anchor.top - rect.top, rect.height - menuHeight - 4)) : mouse.y - rect.top;
    if (screenX + menuWidth > rect.width) {
      screenX = Math.max(4, rect.width - menuWidth - 4);
    }
    if (screenY + menuHeight > rect.height) {
      screenY = Math.max(4, screenY - menuHeight);
    }
    setNodePicker({
      sx: screenX,
      sy: screenY,
      cx: Math.round(canvasPoint.x - CARD_W / 2),
      cy: Math.round(canvasPoint.y - CARD_H / 2),
      center: !!anchor,
    });
    return true;
  };

  const pageList = useMemo(() => (pageScenes ?? [scene]).map(item => item.id === scene.id ? { ...item, cards } : item), [pageScenes, scene, cards]);
  const pageRetry = useRef<{ account: string; parentId: string; pageId: string } | null>(null);
  const pageToolTarget = useRef<{ account: string; parentId: string } | null>(null);
  useEffect(() => {
    const wanted = pageToolTarget.current;
    if (!wanted) return;
    pageToolTarget.current = null;
    if (wanted.account === getAccountNamespace() && wanted.parentId === scene.id) setRailTool("page");
  }, [scene.id]);
  const pageBusy = useRef(false);
  // 막대 페이지 칸·노드 메뉴 Page 가 함께 막히는 창(씬별 창이거나 탭 주인이 아님)
  const pageBlockedHere = () => !!currentSceneWindow() || !ownsTabList();
  const pageAllowed = () => showObjectToolbar && ownsTabList() && !currentSceneWindow() && ownsScene(canvasSceneTarget(scene.id))
    && listScenes(null).some(item => item.id === scene.id)
    && !isSceneTrashed(listScenes(null), scene.id) && !relationProblem(listScenes(null), scene.id) && depthOf(listScenes(null), scene.id) < PAGE_MAX_DEPTH;
  const openPage = (id: string) => {
    if (isSceneTrashed(listScenes(null), id)) return false;
    if (currentSceneWindow()) {
      void requestPageOpen(id).then(result => flashMsg(t(result === "opened" ? "페이지를 메인 창에서 열었습니다. 이 창에서는 페이지를 만들 수 없어요" : result === "timeout" ? "페이지 열기 응답이 없습니다. 메인 창을 확인하세요" : "페이지를 열 수 없습니다")));
      return false;
    } else return onOpenScene?.(id);
  };
  const openPageCard = (card: SceneCard) => {
    const list = listScenes(null).map(item => item.id === scene.id ? { ...item, cards: cardsRef.current } : item);
    if (card.pageId && entryOf(list, scene.id, card.pageId)?.id === card.id) openPage(card.pageId);
    else flashMsg(t("페이지를 찾을 수 없습니다"));
  };
  const placePage = async (position: { x: number; y: number }, existingId?: string) => {
    if (pageBusy.current || !pageAllowed()) { flashMsg(t(PAGE_RELATION_MESSAGE)); return; }
    pageBusy.current = true;
    const account = getAccountNamespace(), parentId = scene.id;
    const current = () => getAccountNamespace() === account && sceneIdRef.current === parentId && canvasSession.snapshot() !== undefined && pageAllowed();
    try {
      const before = canvasSession.flush();
      if (!before.queued || !await before.confirmed || !current()) return;
      const retry = pageRetry.current, pages = listScenes(null);
      if (retry && (retry.account !== account || !pages.some(item => item.id === retry.pageId)
        || (isSceneTrashed(pages, retry.pageId) || relationProblem(pages, retry.pageId)) || effectiveParent(pages, retry.pageId)?.id !== retry.parentId)) pageRetry.current = null;
      let pageId = existingId ?? (pageRetry.current?.account === account && pageRetry.current.parentId === parentId ? pageRetry.current.pageId : undefined);
      if (!pageId) {
        const all = listScenes(null), parent = all.find(item => item.id === parentId)!;
        const write = confirmSceneWrite(() => createScene(null, nextPageName(all, parentId), { pageOf: { parentId }, workspace: parent.workspace }));
        if (!write.value) return;
        pageId = write.value.id;
        pageRetry.current = { account, parentId, pageId };
        onPageScenesChanged?.(pageId);
        if (!await write.confirmed) { flashMsg(t("페이지 저장을 확인하지 못했습니다. 다시 놓기로 이어서 시도하세요")); return; }
      }
      const latest = listScenes(null);
      if (pageRetry.current?.pageId === pageId && (!latest.some(item => item.id === pageId)
        || (isSceneTrashed(latest, pageId) || relationProblem(latest, pageId)) || effectiveParent(latest, pageId)?.id !== parentId)) pageRetry.current = null;
      if (!current() || !listPersistedScenes(null).some(item => item.id === pageId) || (isSceneTrashed(latest, pageId) || relationProblem(latest, pageId)) || effectiveParent(latest, pageId)?.id !== parentId) {
        flashMsg(t(latest.some(item => item.id === pageId) ? "페이지는 떨어진 페이지 목록에 남아 있습니다" : "페이지를 찾을 수 없습니다")); return;
      }
      if (entryOf(latest, parentId, pageId) || cardsRef.current.some(card => card.kind === "page" && card.pageId === pageId)) {
        pageRetry.current = null; setRailTool("select"); return;
      }
      const id = uid();
      const write = confirmSceneWrite(() => commitDocument({ type: "createPage", id, pageId: pageId!, position }));
      if (!write.value || !await write.confirmed) { flashMsg(t("페이지 입구 저장을 확인하지 못했습니다. 페이지 내용은 보존됩니다")); return; }
      pageRetry.current = null;
      if (current()) { setSelected(new Set([id])); setSelectedGroupIds(new Set()); setRailTool("select"); }
    } finally { pageBusy.current = false; }
  };
  const pageCenter = () => { const box = scrollRef.current?.getBoundingClientRect(); return box ? toCanvas(box.left + box.width / 2, box.top + box.height / 2) : { x: 0, y: 0 }; };
  const chooseRailTool = (tool: SceneRailTool) => {
    if (backgroundKeysBlocked() || cardMenuRef.current) return;
    settleDrag();
    const active = document.activeElement as HTMLElement | null;
    if (active && scrollRef.current?.contains(active) && isSceneTextEntryTarget(active)) active.blur();
    finishTableEditing();
    setNodePicker(null);
    if (tool === "page" && !pageAllowed()) { flashMsg(t(PAGE_RELATION_MESSAGE)); return; }
    setRailTool((tool === "memo" || tool === "table" || tool === "page") && railTool === tool ? "select" : tool);
    scrollRef.current?.focus({ preventScroll: true });
  };
  const finishMemoEditing = () => {
    if (cardsRef.current.find(card => card.id === editTextIdRef.current)?.kind !== "memo") return;
    // 막대는 초점을 유지하므로 기록을 바꾸기 전에 메모의 글쓰기를 끝낸다.
    scrollRef.current?.querySelector<HTMLTextAreaElement>(".scene-memonode-edit")?.blur();
    editTextIdRef.current = null;
    setEditTextId(null);
  };
  const undoCanvas = () => { if (!moveHeldRef.current && !backgroundKeysBlocked() && !cardMenuRef.current) { finishTableEditing(); finishMemoEditing(); undo(); } };
  const redoCanvas = () => { if (!moveHeldRef.current && !backgroundKeysBlocked() && !cardMenuRef.current) { finishTableEditing(); finishMemoEditing(); redo(); } };

  // 'c' 자동 연결 — 규칙은 lib/sceneAutoConnect(순수)에. 텍스트→생성·레퍼런스/리스트→텍스트는 위치와 무관하게 고정.
  const autoConnectSelection = (): boolean => {
    const selectedCards = [...selectedRef.current]
      .map((id) => cardsRef.current.find((card) => card.id === id))
      .filter((card): card is SceneCard => !!card);
    if (selectedCards.length < 2) return false;
    const cardsById = new Map(cardsRef.current.map((card) => [card.id, card] as const));
    const pairs = planAutoConnections(selectedCards, cardsById, edgesRef.current);
    if (!pairs.length) {
      if (selectedCards.some(card => card.kind === "comfy")) flashMsg("Comfy 입력 역할·종류를 확인하세요 — 회색 입력이나 모호한 Prompt에는 자동 연결하지 않습니다");
      return false;
    }
    addEdges(pairs);
    return true;
  };

  const arrangeSelection = (repeat: boolean): boolean => {
    const folded = collapsedMemberIds(groupsRef.current); // Ctrl+A 는 접힌 그룹의 숨은 멤버도 고른다 — 정렬은 숨은 배치를 건드리지 않는다
    const picked = [...selectedRef.current]
      .filter((id) => !folded.has(id))
      .map((id) => cardsRef.current.find((card) => card.id === id))
      .filter((card): card is SceneCard => !!card);
    if (picked.length < 2) return false;
    if (repeat) return true;

    const layoutNodes = picked.map((card) => ({
      id: card.id,
      x: card.x,
      y: card.y,
      w: widthOf(card),
      h: cardEls.current[card.id]?.offsetHeight || heightOf(card),
    }));
    const positions = arrangeNodes(layoutNodes, edgesRef.current);
    const changed = picked.some(
      (card) => card.x !== positions[card.id].x || card.y !== positions[card.id].y,
    );
    if (!changed) return true;

    commitDocument({ type: "arrangeCards", positions });
    return true;
  };

  const disableSelected = (): boolean => {
    const generationIds = [...selectedRef.current]
      .map((id) => cardsRef.current.find((card) => card.id === id)?.genId)
      .filter((id): id is string => !!id);
    if (!generationIds.length) return false;
    toggleDisabledGen(generationIds);
    return true;
  };

  useSceneKeyboardShortcuts({
    isFrozen: () => switchingRef.current, // 씬을 바꾸는 틈 — 아직 보이는 것은 떠난 씬의 카드다(위 switchingRef)
    isTextEditing: () => !!editTextIdRef.current || !!tableSelectionRef.current?.editing,
    isPopupOpen: () => !!cardMenuRef.current,
    isPickerOpen: () => !!nodePickerRef.current,
    selectionCount: () => selectedRef.current.size,
    onEscape: () => {
      if (escBlockedRef.current) return; // 위에 뜬 창(정보)의 Esc — 그 창이 닫힌다
      if (railTool !== "select" && !nodePickerRef.current && !cardMenuRef.current && !colorPopId) {
        if (!discardDrag()) settleDrag();
        if (railTool === "table" && tableGhostRef.current) { setTableGhost(null); return; } // 표 미리보기만 지우고 도구는 그대로(Jay 12-10 시안 v5)
        setRailTool("select"); return;
      }
      const target = sceneEscapeTarget({
        colorOpen: !!colorPopId,
        pickerOpen: !!nodePickerRef.current,
        popupOpen: !!cardMenuRef.current,
        selectionCount: selectedRef.current.size + selectedGroupIdsRef.current.size,
        rowSelectionCount: rowSelRef.current.cids.size,
      });
      if (target === "color") setColorPopId(null);
      else if (target === "picker") setNodePicker(null);
      // 결과 창: 고른 것이 있으면 선택부터 풀고, 없을 때 닫는다(폴더 창과 같은 순서). 격자에 초점이 있어 격자가 먼저
      //  선택을 푼 Esc 는 여기까지 오지 않는다(lib/keyHandled).
      else if (target === "popup") {
        if (variantTargetIds().length) setUserPopupSel(new Set());
        else setCardMenu(null);
      }
      // 끄는 중의 Esc = 끌기 취소(29회차, Jay 안 A — 이동·크기만 버린다: lib/useSceneCardMove·useSceneGroupMove·useSceneCardResize·그룹 크기
      //  손잡이의 onDiscard). 위에 뜬 색 창·노드 선택기(끄는 중에도 Tab 으로 열린다)·결과 창이 먼저 닫히고, 그다음이 끌기, 선택 해제는 마지막이다
      //  (Codex 코드 리뷰 P2). 선택은 그대로다 — 끌기를 버린 Esc 가 선택까지 풀지 않는다. 버릴 끌기가 없으면(범위 선택·판 밀기·가위) 평소대로.
      else if (discardDrag()) return;
      else if (tableSelectionRef.current && (tableSelectionRef.current.axis || tableSelectionRef.current.row !== undefined || tableSelectionRef.current.cells !== undefined)) {
        selectTablePart({ cardId: tableSelectionRef.current.cardId });
      }
      else if (target === "selection") {
        setSelected(new Set());
        setSelectedGroupIds(new Set());
        setRowSel({ listId: "", cids: new Set() });
      }
    },
    onPopupColor: (color) => applyColorToGids(variantTargetIds(), color),
    onPopupDisable: () => {
      const ids = variantTargetIds();
      if (!ids.length) return false;
      toggleDisabledGen(ids);
      return true;
    },
    onPopupTag: () => false, // 태그 키는 창의 격자가 받는다(카드 안 인라인 편집) — 씬은 손대지 않는다
    onCreateNode: createNodeFromPicker,
    onTogglePicker: () => toggleNodePicker(),
    // 카드·그룹을 누르고 있는 동안(끌기 세션)에는 받지 않는다 — 끄는 중에 되돌리면 다음 움직임이 그 취소를 덮고 다시 실행 기록도
    //  지워졌다. 범위 선택 중의 Ctrl+Z 는 그대로다(세션은 카드·그룹 이동만 건다 — 아래 holdMove).
    onUndo: undoCanvas,
    onRedo: redoCanvas,
    onCopy: copySelectedNodes,
    onSelectAll: () => {
      setTableSelection(null);
      setSelected(new Set(cardsRef.current.filter(card => !isLockedNote(card)).map((c) => c.id)));
      setSelectedGroupIds(new Set());
      setRowSel({ listId: "", cids: new Set() });
    },
    // 끄는 중의 묶기는 받지 않는다(되돌리기와 같다) — 새 그룹의 네모는 그 순간의 좌표로 만들어지는데 이미 시작한 끌기는 그 그룹을
    //  모른다. 카드만 더 움직이고 네모는 남아 틀이 늘어진 채 저장됐다(Codex 설계 검토).
    onGroup: () => { if (!moveHeldRef.current) groupSelected(); },
    onFrame: frameView,
    onAutoConnect: autoConnectSelection,
    // 끄는 중의 정렬도 받지 않는다 — 정렬이 바꾼 좌표와 이미 시작한 끌기의 시작 좌표가 엇갈린다
    onArrange: (repeat) => !moveHeldRef.current && arrangeSelection(repeat),
    onConnect: connectSelected,
    onDisable: disableSelected,
    onColor: (color) =>
      selectedGroupIdsRef.current.size ? setSelectedGroupsColor(color) : setSelColor(color),
    onTag: editSelectedTag,
    onCutHeldChange: setCutHeld,
    onAlignHeldChange: setAlignHeld,
    onTableKey: event => {
      const part = tableSelectionRef.current;
      if (!part || part.axis || part.row === undefined || part.col === undefined || part.editing || moveHeldRef.current
        || selectedRef.current.size !== 1 || !selectedRef.current.has(part.cardId)) return false;
      const card = cardsRef.current.find(card => card.id === part.cardId);
      if (card?.kind !== "table" || card.locked || lockedCardIds.has(card.id)) return false;
      if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key) && !event.ctrlKey && !event.metaKey && !event.altKey) {
        selectTablePart(moveTableCell(part, normalizeTableCard(card).table, event.key, event.shiftKey));
        return true;
      }
      if (event.key === "Delete" || event.key === "Backspace") {
        // 0칸도 칸 선택 상태다 — Ctrl로 뺀 직후 표 전체를 지우지 않는다.
        editSelectedTable(card.id, { type: "clear", cells: tableSelectionCells(part) });
        return true;
      }
      return false;
    },
    onDelete: () => {
      const part = tableSelectionRef.current;
      if (part?.axis && part.index !== undefined && selectedRef.current.size === 1 && selectedRef.current.has(part.cardId)) {
        editSelectedTable(part.cardId, { type: "axis", axis: part.axis, operation: "delete", index: part.index });
      } else if (part?.row !== undefined && part.col !== undefined) {
        editSelectedTable(part.cardId, { type: "clear", cells: tableSelectionCells(part) });
      } else deleteCards([...selectedRef.current]);
    },
    // U — 경로의 위 층 이름을 누른 것과 같은 이동(openPage: Comfy 연결 중 거절·씬 창이면 메인에 요청). 맨 위 캔버스면 키를 쓰지 않는다.
    onUp: () => {
      const parent = effectiveParent(pageList, scene.id);
      if (!parent) return false;
      openPage(parent.id);
      return true;
    },
    onEnter: () => {
      const [id] = selectedRef.current.size === 1 ? [...selectedRef.current] : [];
      const card = id ? cardsRef.current.find((c) => c.id === id) : undefined;
      if (card?.kind === "page") { openPageCard(card); return true; }
      if (card?.kind === "comfy" && card.comfyCfg?.content) {
        enterComfy(card.id);
        return true;
      }
      // 결과가 있는 노드 = '생성 결과' 창, 노드에 보이던 결과를 고른 채(시안 ⑱ ⑤)
      const ids = card && (card.kind === "generation" || card.kind === "comfy" || card.kind === "kt") ? variantIds(card) : [];
      if (!card || !ids.length) return false;
      setCardMenu(card.id);
      setVariantPick({ cardId: card.id, generationId: card.genId && ids.includes(card.genId) ? card.genId : ids[0] });
      return true;
    },
    onPopupUp: () => {
      if (!cardMenuRef.current) return false;
      setCardMenu(null); // 노드 선택은 그대로
      return true;
    },
    // GPU 보기 모드 — 보는 키만(표식이 꺼져 있으면 넘기지 않아 지금과 같다)
    ...(gpuFlag && !unifiedEnabled ? { isViewMode: () => !gpuEditRef.current, onViewRefuse: gpu.refuse, onToggleView: gpuToggle } : {}),
  });

  // ── 퀵마크(Jay 12-02, docs/status/캔버스_퀵마크_2026-12-02.md) — Alt+1~5 = 지금 화면 저장 · 1~5 = 그 화면으로. 탭(맨 위 캔버스)마다 번호 5개,
  //  번호에 페이지(씬 id)도 적어 다른 페이지에서 눌러도 그 페이지의 그 화면으로 간다. 보기 모드(GPU)에서도 된다 — 보는 동작이다.
  const [quickmarkNotice, setQuickmarkNotice] = useState<QuickmarkNotice | null>(null);
  const quickmarkSeq = useRef(0);
  const notifyQuickmark = (kind: QuickmarkNotice["kind"], n: number, sub?: string, text?: string) =>
    setQuickmarkNotice({ kind, n, sub, text, seq: ++quickmarkSeq.current });
  // 설치 직전·이동 전 확인 — 같은 계정, 대상이 있고 관계가 정상이며 같은 맨 위 캔버스(관계 오류면 다른 탭으로 옮기지 않고 알림만, Codex 4차 C)
  const quickmarkPageOk = (jump: { account: string; rootId: string; sceneId: string }) =>
    jump.account === getAccountNamespace() && pageList.some((item) => item.id === jump.sceneId)
    && !relationProblem(pageList, jump.sceneId) && rootOf(pageList, jump.sceneId)?.id === jump.rootId;
  pageJumpOkRef.current = (jump) => { const full = pageJumpRef.current; return !!full && full.seq === jump.seq && quickmarkPageOk(full); };
  useQuickmarkKeys(
    () => !switchingRef.current && !editTextIdRef.current && !tableSelectionRef.current?.editing && !cardMenuRef.current && !nodePickerRef.current
      && !document.querySelector(".folder-peek") && boardShown(scrollRef.current),
    ({ n, save }) => {
      if (moveHeldRef.current || isPanning()) return; // 카드를 쥐었거나 가운데 버튼으로 미는 중 — 키만 먹고 쉰다
      const rootId = rootOf(pageList, scene.id)?.id ?? scene.id;
      const scope = `canvas:${rootId}`;
      const pageName = (id: string) => (id === rootId ? undefined : pageList.find((item) => item.id === id)?.name);
      if (save) {
        const center = getQuickmarkCenter();
        if (!center) return;
        if (!writeQuickmark(scope, n, { at: scene.id, ...center })) { notifyQuickmark("warn", n, undefined, `Quickmark ${n} not saved`); return; }
        notifyQuickmark("set", n, pageName(scene.id));
        return;
      }
      const mark = readQuickmark(scope, n);
      if (!mark) { notifyQuickmark("empty", n); return; }
      if (mark.at === scene.id) {
        jumpToCenter(mark);
        notifyQuickmark("jump", n);
        return;
      }
      const jump = { seq: ++quickmarkSeq.current, account: getAccountNamespace(), rootId, sceneId: mark.at, center: mark };
      if (!quickmarkPageOk(jump)) { notifyQuickmark("warn", n, undefined, `Quickmark ${n}: page not found`); return; }
      if (currentSceneWindow()) { notifyQuickmark("warn", n, undefined, `Quickmark ${n}: open in main window`); return; } // 페이지는 메인 창에서 열린다
      pageJumpRef.current = jump;
      if (!openPage(mark.at)) { if (pageJumpRef.current === jump) pageJumpRef.current = null; return; } // 거절 — 까닭은 페이지 열기가 알린다
      notifyQuickmark("jump", n, pageName(mark.at));
    },
  );

  // ── 마우스: 미들=팬 · 카드=이동/선택 · 배경=마퀴 복수선택 ──
  // 캔버스(카드/배경)를 클릭하면 열려 있던 프롬프트 입력창의 포커스를 해제한다 → 카드 선택 후
  // r/g/b(색)·n·c·a 등 캔버스 단축키가 프롬프트에 글자로 새지 않게. 프롬프트는 직접 클릭해야 타이핑.
  // capture 단계라 카드의 stopPropagation 과 무관하게 항상 먼저 잡는다. 캔버스 내부 입력요소(태그 편집
  // 등)를 클릭한 경우는 제외(그건 그 입력창을 쓰려는 것).
  const onBoardMouseDownCapture = (e: React.MouseEvent) => {
    settleDrag(); // 남은 앞 끌기를 먼저 끝낸다 — 아래의 누름 처리들이 시작 좌표를 읽기 전에
    // 손을 뗀 것을 놓친 전체 끌기가 남아 있으면 그 이동량을 좌표에 먼저 넣는다 — 새로 누른 카드·그룹이 시작 좌표를 읽기 전에
    //  (안 넣으면 새 끌기가 옛 좌표에서 출발해 앞의 이동이 사라진다 — Codex 코드 리뷰).
    layerMoveRef.current?.settle();
    const t = e.target as HTMLElement;
    // capture 라 칸의 Shift/Ctrl 누름(칸이 mousedown 을 막는다)도 여기서 본다 — 카드 누름 처리가 표를 고르기 전의 고름으로
    const pressedTable = t.closest<HTMLElement>(".scene-card-table")?.dataset.id ?? null;
    freshTableRef.current = pressedTable && !selectedRef.current.has(pressedTable) ? pressedTable : null;
    if (t.closest(".scene-tool-rail, .scene-memo-palette, .scene-draw-palette, .scene-object-toolbar, .scene-minimap-zoom, .scene-minimap")) return;
    if (isSceneTextEntryTarget(t)) return;
    const ae = document.activeElement as HTMLElement | null;
    // 쓰는 중인 칸 안의 '못 고치는 조각'(텍스트 카드 편집칸의 알약 — contentEditable=false 라 위 판정이 놓친다)도 칸 안의 누름이다.
    //  아래 blur 가 편집을 끝내 알약을 글자로 풀지 못하고 선택이 풀린 것처럼 보였다(Jay 2026-11-18).
    if (ae && isSceneTextEntryTarget(ae) && ae.contains(t)) return;
    // 편집 요소 + 프롬프트 dock(레퍼런스 트레이 등) 포커스를 캔버스 클릭 시 해제 — 안 하면 트레이가 계속
    //  포커스로 남아, 캔버스 클릭 후 붙여넣기가 캔버스 카드 대신 트레이로 잘못 가던 문제가 생긴다.
    if (
      ae &&
      ae !== t &&
      isSceneTextEntryTarget(ae)
    )
      ae.blur();
    // 화면에 남은 글자 선택을 걷는다 — 선택이 남은 채 카드를 누르면 브라우저가 '선택한 글자 끌기'로 가로채 mousemove·mouseup 이 끊기고
    //  보드가 끌기 상태에 갇힌다(2026-10-10 실측: 씬 탭 줄에서 시작한 끌기 뒤 13/13). 왼쪽 단추만(끌기는 왼쪽 단추가 시작한다 — 우클릭은
    //  고른 글자를 두고 메뉴를 연다), 입력칸의 초점을 내려놓은 **뒤에**(조합 중인 글·캐럿을 먼저 건드리지 않는다).
    if (e.button === 0) window.getSelection()?.removeAllRanges();
    // 캔버스 자체를 명시적인 키보드 포커스 대상으로 만든다. 단순 div 배경은 브라우저/확장에 따라
    // body 포커스로 남아 전역 Ctrl+C/V가 간헐적으로 빠질 수 있다. 카드·배경을 누른 뒤에는 항상
    // 이 보드가 키 이벤트의 출발점이 되고, 실제 버튼은 이후 기본 동작으로 자기 포커스를 받는다.
    // '생성 결과' 창 안의 누름에는 가져오지 않는다 — 창은 보드 안에 그려져 그 안의 누름도 여기를 지난다. 창의 격자는 가운데 단추의 기본
    //  동작(자동 스크롤)을 막는데 초점 이동도 같이 막혀, 여기서 가져온 초점이 보드에 남았다(카드를 휠로 누른 뒤 — 6회차 기록).
    //  창의 툴바가 연 태그 패널은 body 에 그려진다 — 그 누름도 창 안의 누름이다(lib/keyGate floatHost).
    if (floatHost(t).closest?.(".scene-varwin")) return;
    // body 에 옮겨 그린 것(포털 — 선택 막대의 Draft 화질 메뉴 등)의 누름도 React 트리를 따라 여기를 지난다. 보드 밖이면 가져오지 않는다 —
    //  가져오면 그 메뉴가 '초점 잃음'으로 닫혀 누른 단추가 클릭 전에 사라졌다('생성 결과' 창의 [1080p로 생성], Jay 2026-11-18).
    if (!(e.currentTarget as HTMLElement).contains(t)) return;
    (e.currentTarget as HTMLElement).focus({ preventScroll: true });
  };

  // '생성에 쓰인 노드 전체' — 시작 카드 + 위로 연결된 모든 소스(조상)를 모은다. 엣지를 거꾸로(to→from)
  // 따라가며, 무선(Input/Output)은 resolvePortEdges 로 실제 소스까지 해석해 함께 포함한다.
  const collectRecipe = (startId: string): Set<string> => {
    const byId = new Map(cardsRef.current.map((c) => [c.id, c] as const));
    // to → [from...] 역방향 인접맵을 1회만 만든다(노드마다 전체 엣지 재순회 회피). (from,to) 중복은 Set 으로 제거.
    const rev = new Map<string, Set<string>>();
    for (const ed of [...edgesRef.current, ...resolvePortEdges(byId, edgesRef.current)]) {
      let s = rev.get(ed.to);
      if (!s) rev.set(ed.to, (s = new Set()));
      s.add(ed.from);
    }
    const out = new Set<string>([startId]);
    const stack = [startId];
    while (stack.length) {
      const cur = stack.pop()!;
      // input 노드가 참조하는 output(channel)도 함께 선택한다. resolvePortEdges 는 input 을 실제 소스로
      //  건너뛰어(input→하류 를 소스→하류 로 치환) 중간 output 노드를 빠뜨린다 → 여기서 output 만 채운다.
      //  ★스택에 넣지 않는다: output 의 '대표 소스'는 이미 resolvePortEdges 가 수집했다. output 을 따라가면
      //   rev[output] 의 모든 소스(대표가 아닌 것 포함)까지 잡혀 실제 사용보다 과수집된다.
      const curCard = byId.get(cur);
      if (curCard?.kind === "input" && curCard.channel && byId.has(curCard.channel))
        out.add(curCard.channel);
      const froms = rev.get(cur);
      if (froms)
        for (const from of froms)
          if (!out.has(from)) {
            out.add(from);
            stack.push(from);
          }
    }
    return out;
  };

  // 카드·그룹 끌기의 끝맺음 — 놓기, 창을 떠남, 놓친 mouseup(단추를 다 뗀 채 움직임 — lib/sceneDragSession) 어느 길로 끝나든 두 훅이
  //  이것을 부른다. 되돌리기 묶음을 닫으면서 '누르고 있는 동안' 표시(moveHeldRef — 아래 holdMove)도 같이 내린다: 그 표시는 mouseup·blur
  //  로만 내려갔는데, mouseup 을 놓친 끌기는 끝난 뒤에도 Ctrl+Z·묶기·정렬이 다음 mouseup 까지 잠겨 있었다.
  const gpuBodyMoveRef = useRef(false);
  useLayoutEffect(() => { gpuBodyMoveRef.current = false; }, [cardsSceneId]);
  const endMoveGesture = () => {
    gpuBodyMoveRef.current = false;
    unified.endGroup();
    moveHeldRef.current = false;
  };
  // 카드 끌기 훅이 (판 밀기가 아닌) 끌기의 첫 걸음에 끌기 전 자리 표를 올리고, 끝나면 null 로 비운다(위 moveOrigins).
  //  켜는 조건은 여기서 한 번 본다 — 안 맞으면 올리지 않고, 그 끌기는 끝까지 전의 길이다(끄는 조건은 그릴 때마다 위 moveDraw 가 본다).
  //  대상은 **지금 살아 있는** 끌기 전 자리 표의 카드다(고른 수로 세지 않는다 — 고른 그룹의 안 고른 멤버도 같이 끌린다).
  //  속에 넘길 카드는 **지금 손에 든 카드**로 시작한다 — 훅이 첫 걸음의 좌표를 넣기 전에 부르므로 카드 속이 쥐고 있는 바로 그 객체다
  //  (그래야 첫 걸음에도 속이 다시 그려지지 않는다).
  const setMoveOrigins = (origins: SceneMoveDraw["at"] | null) => {
    if (!origins) {
      setMoveDraw(null);
      return;
    }
    if (unifiedView) return; // GPU는 전체 DOM 층 이동량을 아직 공유하지 않는다
    if (!moveLayerScreenOk(getSceneZoomPct(), getDevicePixelRatio())) return;
    if (moveLayerTargets(origins, cardsRef.current, selectedRef.current) < MOVE_LAYER_MIN_CARDS) return;
    // 줌 저장소의 배율은 **목표**다 — 화면 맞춤(F)이 낮은 배율에서 30% 이상으로 미끄러지는 중에 끌기를 시작하면, 보이는 배율이 아직
    //  문턱 아래인 프레임에 켜졌다(2026-10-11 격리 실측 6/6 — 8% → 43% 에서 두세 프레임). 켜는 이 순간 캔버스가 실제로 그려지는
    //  배율도 같은 함수로 본다. 여기서 한 번만 읽는다(걸음마다 읽지 않는다 — 계산된 스타일을 읽으면 스타일 계산이 그 자리에서 돈다).
    //  켜진 뒤에는 보지 않는다: 문턱 위에서 문턱 위로 가는 화면 맞춤은 켜진 채 두고, 문턱 아래로 가는 것은 목표 배율이 끈다.
    if (!moveLayerScreenOk(shownZoomPct(canvasRef.current) ?? getSceneZoomPct(), getDevicePixelRatio())) return;
    setMoveDraw({ at: origins, inner: new Map(cardsRef.current.filter((card) => origins[card.id]).map((card) => [card.id, card] as const)) });
  };
  // 지금의 그룹 틀 — 새 조작(카드 끌기의 재배정 기준·자동 그룹의 크기 조절)이 **누르는 순간**에 부른다. 렌더가 계산한 틀(groupViews)은
  //  남은 끌기를 끝낸 바로 그 누름(settleDrag)에서는 한 박자 낡다 — 방금 확정된 카드·그룹은 ref 에만 있고 아직 안 그려졌다.
  //  이탈 미리보기(ejectedIds)는 넣지 않는다: 앞 끌기와 함께 끝났고, 그 초기화도 아직 안 그려졌다.
  const currentGroupFrames = () =>
    deriveGroupViews(
      groupsRef.current,
      new Map(cardsRef.current.map((card) => [card.id, displayStrokeCard(card)] as const)),
      (card) => ({ w: widthOf(card), h: heightOf(card) }),
    ).map(({ g, frame }) => ({ id: g.id, frame }));
  const nativeResultDrag: SceneNativeResultDrag | undefined = nativeResultAvailable && (!gpuView || unifiedView) ? {
      discard: discardDrag,
      finishDiscard: () => { if (unifiedView) unified.cancel(); },
      prepare: targets => {
        // 생성 카드는 카드가 보이는 파일 하나(Jay 12-11 — 썸네일로 지정된 것), 레퍼런스 카드는 담긴 레퍼런스
        const isMedia = (type: string) => ["image", "video", "audio"].includes(type);
        const generationAssets: { generation_id: string; file_path: string }[] = [];
        const assets: { project: string; path: string }[] = [], urls: string[] = [], eligible: string[] = [];
        const orderedItems: NonNullable<NativeGenerationDragOptions["orderedItems"]> = [];
        for (const card of targets) {
          if ((card.kind === "generation" || card.kind === "comfy" || card.kind === "kt") && card.genId) {
            const shown = generationForCard(card, ownEntry(genDataRef.current, card.genId))?.assets?.find(asset => isMedia(asset.type));
            const filePath = (card.selected_output?.generation_id === card.genId && card.selected_output.file_path) || shown?.file_path;
            if (!filePath) continue;
            generationAssets.push({ generation_id: card.genId, file_path: filePath });
            orderedItems.push({ kind: "generation", generation_id: card.genId, file_path: filePath });
            eligible.push(card.id);
          } else if (card.kind === "reference") {
            let added = false;
            for (const ref of card.refs ?? []) {
              if (!isMedia(ref.type) || !ref.file_path) continue;
              const [project, path] = ref.file_path.startsWith("asset:") ? ref.file_path.slice(6).split("|") : [];
              if (project && path) { assets.push({ project, path }); orderedItems.push({ kind: "asset", project, path }); }
              else if (ref.source_gen_id) { generationAssets.push({ generation_id: ref.source_gen_id, file_path: ref.file_path }); orderedItems.push({ kind: "generation", generation_id: ref.source_gen_id, file_path: ref.file_path }); }
              else if (/^https?:\/\//.test(ref.file_path)) { urls.push(ref.file_path); orderedItems.push({ kind: "url", url: ref.file_path }); }
              else continue;
              added = true;
            }
            if (added) eligible.push(card.id);
          }
        }
        if (!eligible.length) return null;
        // 같은 결과·어셋을 가리키는 카드가 여럿이어도 한 번만 — 100개 상한은 중복을 뺀 수로 센다(Codex 리뷰 1)
        const unique = <T,>(list: T[], keyOf: (item: T) => string) => [...new Map(list.map(item => [keyOf(item), item])).values()];
        generationAssets.splice(0, Infinity, ...unique(generationAssets, pick => `${pick.generation_id}\n${pick.file_path}`));
        assets.splice(0, Infinity, ...unique(assets, item => `${item.project}\n${item.path}`));
        urls.splice(0, Infinity, ...new Set(urls));
        const key = JSON.stringify([generationAssets, assets, urls, orderedItems]);
        let drag = resultDragRef.current?.key === key && !resultDragRef.current.drag.cancelled ? resultDragRef.current.drag : null;
        if (!drag) {
          resultDragRef.current?.drag.cancel();
          drag = prepareNativeGenerationDrag([], undefined, { generationAssets, assets, urls, orderedItems });
          resultDragRef.current = { key, drag };
        }
        setResultDragHint({ ids: eligible, active: false });
        return drag;
      },
      hint: (ids, active) => setResultDragHint(previous => ({ ...previous, ids: ids.length ? previous.ids : [], active })),
    } : undefined;
  const moveProjection = useRef<() => MoveDisplay | null>(() => null);
  const moveDrawing = useMemo<MovePreviewSource<MoveDisplay>>(() => ({
    subscribe: canvasSession.movePreview.subscribe, getSnapshot: () => moveProjection.current(),
  }), [canvasSession.movePreview]);
  const moveGroupBoxes = useMemo(() => ({ subscribe: moveDrawing.subscribe, getSnapshot: () => moveDrawing.getSnapshot()?.groupBoxes ?? null }), [moveDrawing]);
  const moveMinimap = useMemo(() => ({ subscribe: moveDrawing.subscribe, getSnapshot: () => moveDrawing.getSnapshot()?.minimap ?? null }), [moveDrawing]);
  const moveBoxes = useMemo(() => ({ subscribe: moveDrawing.subscribe, getSnapshot: () => moveDrawing.getSnapshot()?.boxes ?? null }), [moveDrawing]);
  const beginCardMove = useSceneCardMove({
    getMovePreview: () => unifiedView && gpuBodyMoveRef.current ? canvasSession.movePreview : undefined,
    onMoveStart: () => unified.startBodyMove(),
    contentOffset: unifiedEnabled ? contentOffset : undefined,
    canvasRef, layerMoveRef, setMoveOrigins, toCanvas: unifiedEnabled ? toMoveCanvas : toCanvas, cardsRef, groupsRef,
    selectedRef, selectedGroupIdsRef, groupFrames: currentGroupFrames, zoomRef, scrollRef,
    setSelected, setDraggingIds, setEjectedIds, beginDrag,
    cardSize: card => ({ w: widthOf(card), h: heightOf(card) }), collectRecipe,
    gestures: canvasSession.gestures, onEnd: endMoveGesture, ejectSpeed: GROUP_EJECT_SPEED,
    nativeResultDrag,
  });
  const beginGroupMove = useSceneGroupMove({
    layerMoveRef, getMovePreview: () => unifiedView && gpuBodyMoveRef.current ? canvasSession.movePreview : undefined,
    reprojectOnDrop: unifiedEnabled, zoomRef,
    cardsRef, groupsRef, selectedGroupIdsRef, selectedRef, toCanvas: unifiedEnabled ? toMoveCanvas : toCanvas, scrollRef,
    setSelected, setSelectedGroupIds, setDraggingIds, beginDrag,
    gestures: canvasSession.gestures, onEnd: endMoveGesture,
  });
  const {
    begin: beginBoardMarquee,
    settle: settleBoardMarquee,
    forget: forgetBoardMarquee,
  } = useSceneMarqueeSelection<string, string>({
    selected: new Set([...selected].filter(id => !immovableCardIds.has(id))),
    surfaceRef: scrollRef,
    hitRootRef: canvasRef,
    // 확정할 때 ref 도 바로 맞춘다 — 확정 직후 같은 입력(Delete·카드 끌기)이 selectedRef 를 읽는다(Codex P1).
    setSelected,
    setMarquee,
    beginDrag,
    cellSelector: ".scene-card",
    keyOf: (element) => element.dataset.id && !immovableCardIdsRef.current.has(element.dataset.id) ? element.dataset.id : null,
    // 사각형이 그룹을 통째로 감싸면 그룹도 함께 잡는다 — 그래야 전체를 끌 때 프레임이 남지 않는다.
    secondary: {
      selected: selectedGroupIds,
      setSelected: setAndSync(selectedGroupIdsRef, setSelectedGroupIds),
      cellSelector: ".scene-group",
      keyOf: (element) => element.dataset.groupId,
    },
    preserveSelectionOnEmptyDrag: true,
    // 끄는 동안은 선택 표시만 — 걸음마다 선택을 바꾸면 캔버스 전체를 다시 그려 12% 에서 끊겼다(33ms 넘는 장면 5~7 → 0~2 실측).
    previewSelection: paintMarqueePreview,
    geometry: unifiedView ? {
      toCanvas,
      query: bounds => {
        const candidates = new Set(queryRect(gpuHitIndex, { l: bounds.x0, t: bounds.y0, r: bounds.x1, b: bounds.y1 }).map(box => box.id));
        // 색인 격자 순서가 선택 순서를 바꾸지 않게 DOM 카드 순서로 모은다.
        const boxes = renderCards.filter(card => candidates.has(card.id) || !gpuHitIndex.byId.has(card.id))
          .map(card => {
            const gpuBox = gpuHitIndex.byId.get(card.id);
            if (gpuBox) return gpuBox;
            const box = cardRect(card);
            return { id: card.id, ...box, ...(spot?.hit.has(card.id) ? {
              x: box.x - box.w * (SPOT_SCALE - 1) / 2, y: box.y - box.h * (SPOT_SCALE - 1) / 2 - SPOT_LIFT,
              w: box.w * SPOT_SCALE, h: box.h * SPOT_SCALE,
            } : {}) };
          });
        return sceneMarqueeHits(bounds, {
          cards: boxes.map(box => ({ id: box.id, box: { x0: box.x, y0: box.y, x1: box.x + box.w, y1: box.y + box.h },
            locked: immovableCardIdsRef.current.has(box.id) })),
          groups: groupViews.map(({ g, frame, bar }) => { const box = g.collapsed ? bar : frame;
            return { id: g.id, box: { x0: box.x, y0: box.y, x1: box.x + box.w, y1: box.y + box.h } }; }),
        });
      },
      onPreview: (cards, groups) => {
        paintMarqueePreview(cards, groups);
        const rank = (card: SceneCard) => spot?.hit.has(card.id) ? 3 : cards?.has(card.id) ? 2
          : (card.kind === "generation" || card.kind === "comfy" || card.kind === "kt") && variantIds(card).some(isRecentlyDone) ? 1 : 0;
        // 네 층의 안정 정렬은 한 번 분류로 충분하다. 비교마다 생성물 빛남을 다시 확인하지 않는다.
        const layers: string[][] = [[], [], [], []];
        if (cards) for (const card of visibleCards) layers[rank(card)].push(card.id);
        const order = layers.flat();
        marqueePreviewRef.current = cards ? { cards, groups, order } : null;
        unified.preview(cards ? order : null);
        gpuSelectionPreviewRef.current?.(cards, groups ?? selectedGroupIdsRef.current, order);
      },
    } : undefined,
    onPlainClick: () => {
      setSelected(new Set());
      setSelectedGroupIds(new Set());
      setRowSel({ listId: "", cids: new Set() });
    },
  });
  // 끄는 도중 다른 입력(키·새 마우스 누름)이 오면 미리보기를 먼저 확정한다 — 단축키(Delete·Esc·Ctrl+A)와 카드·그룹 끌기가
  //  선택을 읽기 전에(window capture 라 가장 먼저 돈다). 안 그러면 화면에서 꺼 둔 옛 선택을 지우거나 옮겼다(Codex P1).
  useEffect(() => {
    window.addEventListener("keydown", settleBoardMarquee, true);
    window.addEventListener("mousedown", settleBoardMarquee, true);
    return () => {
      window.removeEventListener("keydown", settleBoardMarquee, true);
      window.removeEventListener("mousedown", settleBoardMarquee, true);
    };
  }, [settleBoardMarquee]);

  // 보드 밖(사이드바 여백·상단바)에서 시작한 드래그도 선택으로 — 생성 탭과 같은 규칙.
  //  카드 이동·가위·패닝은 보드 안에서만 의미가 있으므로 바깥에서는 선택만 시작한다.
  //  '생성 결과' 창이 떠 있는 동안은 끈다 — 창의 격자(라이브러리 부품)가 같은 바깥 끌기를 받는다. 둘 다 켜 두면 상단바
  //  여백에서 끈 한 번에 창의 선택과 뒤 캔버스의 선택이 같이 시작된다(Codex 코드 리뷰 10-07).
  useOutsideDragSelect(".scene-board", (e) => {
    // 씬을 바꾸는 틈에는 시작하지 않는다 — 그때의 보드는 inert 라 보드 위를 눌러도 '보드 밖 누름'으로 여기에 온다(떠난 씬의 카드를 고르게 된다)
    if (switchingRef.current) return;
    // 글자 선택·네이티브 드래그 방지(생성 탭·에셋과 같다). 안 막으면 씬 탭 줄에서 끌기 시작할 때 탭 이름이 글자로 선택되고, 그 뒤의
    //  카드 끌기를 브라우저가 '선택한 글자 끌기'로 가로채 mousemove·mouseup 이 끊긴다(2026-10-10 실측: 이후 카드 끌기·범위 선택이 전부 멈춤).
    e.preventDefault();
    settleDrag(); // 보드 밖의 누름은 보드의 잡는 단계를 지나지 않는다 — 남은 앞 끌기를 여기서 먼저 끝낸다
    // preventDefault 는 초점 이동도 막는다 — 입력칸(프롬프트·텍스트 카드)에 초점을 둔 채 보드 밖에서 끌어 카드를 고르면 Delete·c 가
    //  카드가 아니라 그 입력칸에 들어갔다(Codex 코드 리뷰). 보드 안을 누를 때와 같게: 입력칸을 내려놓고 보드에 초점.
    const typing = document.activeElement as HTMLElement | null;
    if (typing && isSceneTextEntryTarget(typing)) typing.blur();
    scrollRef.current?.focus({ preventScroll: true });
    if (unifiedView) commitLiveView();
    beginBoardMarquee(e as unknown as React.MouseEvent);
  }, !cardMenu);

  // 카드·그룹을 누르고 있는 동안 = 끌기 세션. 누른 순간부터 손을 뗄 때(또는 창을 떠날 때)까지다 — 보드의 dragging 클래스는 4px 넘게
  //  움직인 뒤에야 붙고 React 가 className 을 다시 쓰면 지워져(가위 Y 를 누를 때) 기준으로 못 쓴다(Codex 코드 리뷰).
  //  손을 뗀 것을 놓친(mouseup 이 오지 않은) 끌기는 끌기의 끝맺음이 내린다(위 endMoveGesture).
  const moveHeldRef = useRef(false);
  interactingRef.current = () => moveHeldRef.current;
  // 끄는 중에 키가 오면 층에만 밀어 둔 전체 끌기의 이동량을 좌표에 먼저 넣는다 — 붙여넣기·삭제·맞춤·색이 옛 좌표를 보고 저장하지
  //  않게. 잡는 단계로 들어 다른 키 처리보다 먼저 돈다(수식키만 누른 것은 뺀다). 그런 끌기가 없으면 아무 일도 없다.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Shift" || event.key === "Control" || event.key === "Alt" || event.key === "Meta") return;
      if (event.key === "Escape") return; // 끌기 취소(위 onEscape 의 discardDrag)는 좌표가 필요 없다 — 넣었다가 되돌리지 않는다
      layerMoveRef.current?.settle();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  const holdMove = () => {
    moveHeldRef.current = true;
    cancelViewSettle(); // 카드·그룹 끌기 시작 — 휠 줌 뒤의 쉼 정리가 끄는 중에 판을 다시 그리지 않게

    const release = () => {
      moveHeldRef.current = false;
      window.removeEventListener("mouseup", release, true);
      window.removeEventListener("blur", release);
    };
    window.addEventListener("mouseup", release, true);
    window.addEventListener("blur", release);
  };
  const onCardBodyDown = (e: React.MouseEvent, cardId: string) => {
    // ★이미 선택돼 있는 카드를 잡는 건 '선택한 것 전체를 옮긴다'는 뜻이라 그룹 선택을 살려 둔다.
    //  여기서 지우면 그룹 rect 가 같이 안 움직여, 카드만 빠져나가고 프레임이 늘어난다
    //  (프레임 = rect ∪ 멤버 카드 — sceneDerive.groupFrame).
    //  선택 밖 카드를 새로 누른 것이면 종전대로 그룹 선택을 해제한다.
    if (!selectedRef.current.has(cardId) && selectedGroupIdsRef.current.size) setSelectedGroupIds(new Set());
    if (cardsRef.current.some(card => card.id === cardId && isLockedNote(card))) {
      e.preventDefault();
      setSelected(previous => {
        if (!(e.ctrlKey || e.metaKey || e.shiftKey)) return new Set([cardId]);
        const next = new Set(previous); next.has(cardId) ? next.delete(cardId) : next.add(cardId); return next;
      });
      return;
    }
    beginCardMove(e, cardId);
    holdMove();
  };

  const onMouseDown = (e: React.MouseEvent) => {
    // 우클릭 누름 — 고르기·끌기·범위 선택은 시작하지 않는다(종전처럼). 가림은 문서가 적는다(lib/keyGate contextMenuCovered)
    if (e.button === 2) return;
    // 위에 뜬 창·메뉴의 클릭(바깥을 눌러 닫는 것 포함)은 그것의 몫 — 보드의 선택·범위 선택·화면 이동을 시작하지 않는다
    //  (2026-10-10 재실측: 재생 창·모델 설정 창의 바깥을 눌러 닫으면 뒤의 선택까지 풀렸다).
    if (pressStartedCovered()) return;
    // 미들 버튼 화면 이동은 뷰포트 훅이 카메라 갱신·저장·커서 정리를 함께 담당한다. settleDrag = 떠날 때 도는 팬을 밀린 걸음까지 끝내는 손잡이.
    if (beginPan(e, beginDrag, settleDrag)) return;
    // 가위(Y 누른 채) → 좌드래그로 궤적을 그리고 지나간 선을 빨갛게 예고, 손 떼면 실제 절단.
    if (cutHeld && e.button === 0) {
      e.preventDefault();
      const pts: { x: number; y: number }[] = [];
      const marked = new Set<string>();
      let lastCx = e.clientX;
      let lastCy = e.clientY;
      // 한 지점(화면좌표)에서 겹치는 연결선(넓은 히트 패스 data-edge)을 마킹.
      const hitAt = (cx: number, cy: number) => {
        if (unifiedView) {
          const p = toCanvas(cx, cy);
          unifiedEdgesAt(unifiedLines, p.x, p.y).forEach(id => marked.add(id));
          return;
        }
        for (const el of document.elementsFromPoint(cx, cy)) {
          const id = (el as HTMLElement).dataset?.edge;
          if (id) marked.add(id);
        }
      };
      // 이전 점 → 현재 점 사이를 ~8px 간격으로 촘촘히 검사 — 빠르게 움직여 샘플이 듬성해도 지나간 선을 놓치지 않게.
      const sample = (cx: number, cy: number, interpolate: boolean) => {
        if (interpolate) {
          const dist = Math.hypot(cx - lastCx, cy - lastCy);
          const steps = Math.max(1, Math.ceil(dist / 8));
          for (let i = 1; i <= steps; i++)
            hitAt(lastCx + ((cx - lastCx) * i) / steps, lastCy + ((cy - lastCy) * i) / steps);
        } else {
          hitAt(cx, cy);
        }
        lastCx = cx;
        lastCy = cy;
        pts.push(toCanvas(cx, cy));
        setCutStroke([...pts]);
        setEdgesToCut(new Set(marked));
      };
      sample(e.clientX, e.clientY, false);
      const move = (ev: MouseEvent) => sample(ev.clientX, ev.clientY, true);
      const up = () => {
        if (marked.size) removeEdges([...marked]); // 손 떼는 순간 절단
        setCutStroke(null);
        setEdgesToCut(new Set());
      };
      beginDrag(move, up, () => { setCutStroke(null); setEdgesToCut(new Set()); }); // blur: 절단 안 하고 표시만 정리
      return;
    }
    // 줄 맞추기(A 누른 채) → 고른 카드 2장 이상을 끄는 방향으로 한 줄 — 고른 카드끼리 연결이 있으면 연결 순서대로 열(입력이 앞, 같은 열은 쌓아
    //  가운데 맞춤, Jay 11-26 이미지 2). 기준 = 누른 카드(고른 것이면), 아니면 누른 곳에서 가장 가까운 고른 카드 — 그 자리. 끄는 동안 놓일 자리를
    //  점선 상자로 미리 보이고, 손을 떼면 자동 정렬과 같은 편집 한 번으로 옮긴다(Ctrl+Z 로 되돌림).
    if (alignHeld && e.button === 0) {
      const folded = collapsedMemberIds(groupsRef.current); // 자동 정렬(H)과 같이 — 접힌 그룹의 숨은 멤버는 줄 맞추기에서 뺀다
      const picked = [...selectedRef.current]
        .filter((id) => !folded.has(id))
        .map((id) => cardsRef.current.find((card) => card.id === id))
        .filter((card): card is SceneCard => !!card);
      // 숨은 멤버를 빼서 두 장이 안 되면 여기서 멈춘다 — 아래 보통 끌기로 넘어가면 고른 숨은 멤버까지 옮겨졌다(12-11 Codex 리뷰)
      if (picked.length < 2 && [...selectedRef.current].some((id) => folded.has(id))) { e.preventDefault(); return; }
      if (picked.length >= 2) {
        e.preventDefault();
        const nodes = picked.map((card) => ({
          id: card.id, x: card.x, y: card.y, w: widthOf(card), h: cardEls.current[card.id]?.offsetHeight || heightOf(card),
        }));
        const at = toCanvas(e.clientX, e.clientY);
        const under = unifiedView ? unifiedHit(e.clientX, e.clientY)?.id : ((e.target as HTMLElement).closest(".scene-card") as HTMLElement | null)?.dataset.id;
        const far = (node: (typeof nodes)[number]) => Math.hypot(node.x + node.w / 2 - at.x, node.y + node.h / 2 - at.y);
        const ref = under && nodes.some((node) => node.id === under) ? under : nodes.reduce((best, node) => (far(node) < far(best) ? node : best)).id;
        const sx = e.clientX, sy = e.clientY;
        let way: AlignWay | null = null;
        let plan: Record<string, { x: number; y: number }> | null = null;
        const move = (ev: MouseEvent) => {
          const next = alignWayOf(ev.clientX - sx, ev.clientY - sy);
          if (next === way) return; // 방향이 바뀔 때만 다시 그린다
          way = next;
          const placed = next ? alignNodes(nodes, ref, next, 40, edgesRef.current) : null; // 고른 카드끼리 연결이 있으면 연결 순서대로 열
          plan = placed;
          setAlignGhost(placed ? nodes.map((node) => ({ ...node, ...placed[node.id] })) : null);
        };
        const up = () => {
          setAlignGhost(null);
          endMoveGesture();
          const placed = plan;
          if (placed && picked.some((card) => card.x !== placed[card.id].x || card.y !== placed[card.id].y)) {
            commitDocument({ type: "arrangeCards", positions: placed });
          }
        };
        // blur·놓친 mouseup: 옮기지 않고 미리 보기만 지운다 · Esc: 끌기를 버린다(놓아도 옮기지 않는다 — 카드 끌기의 Esc 와 같다, Codex 리뷰 11-26).
        //  셋 다 아래 holdMove 의 '누르고 있음'을 바로 내린다 — 안 내리면 다음 mouseup 까지 H·Ctrl+Z·묶기가 잠겼다(그룹 크기 손잡이와 같다)
        beginDrag(move, up, () => { setAlignGhost(null); endMoveGesture(); }, undefined, () => { plan = null; setAlignGhost(null); endMoveGesture(); });
        holdMove(); // 끄는 동안 H·Ctrl+Z·묶기는 받지 않는다 — 시작 좌표로 만든 줄이 놓을 때 그 편집을 덮었다(카드 끌기와 같은 보호)
        return;
      }
    }
    if (e.button !== 0) return;
    // 그룹 헤더/테두리 잡기 → 선택된 그룹 전체 이동 · 제자리 클릭 = 그룹 자체 선택(Shift/Ctrl=토글)
    const grabEl = (e.target as HTMLElement).closest(".scene-group-grab") as HTMLElement | null;
    if (grabEl?.dataset.groupId && groupsRef.current.find(group => group.id === grabEl.dataset.groupId)?.locked) {
      e.preventDefault();
      selectLockedGroup(e, grabEl.dataset.groupId);
      return;
    }
    if (grabEl?.dataset.groupId) {
      if (unifiedView && gpuPositionOnly) {
        const groupIds = new Set(sceneGroupDragTargetIds(selectedGroupIdsRef.current, grabEl.dataset.groupId, e.shiftKey || e.ctrlKey || e.metaKey));
        const ids = new Set(groupsRef.current.filter(group => groupIds.has(group.id) && !group.locked).flatMap(group => group.cardIds));
        if (selectedGroupIdsRef.current.has(grabEl.dataset.groupId)) selectedRef.current.forEach(id => ids.add(id));
        const readyIds = [...ids].filter(id => !immovableCardIdsRef.current.has(id) && gpuHitIndex.byId.has(id));
        for (const group of groupsRef.current) if (group.collapsed && (groupIds.has(group.id) || group.cardIds.every(id => ids.has(id)))) readyIds.push(`group-folded:${group.id}`);
        gpuBodyMoveRef.current = unified.beginGroup(readyIds);
      }
      if (beginGroupMove(e, grabEl.dataset.groupId)) { holdMove(); return; }
      gpuBodyMoveRef.current = false; unified.endGroup();
    }
    const cardEl = (e.target as HTMLElement).closest(".scene-card") as HTMLElement | null;
    if (cardEl?.dataset.id) {
      onCardBodyDown(e, cardEl.dataset.id);
      return;
    }

    if (!unifiedView) setSelectedGroupIds(new Set());
    if (unifiedView) commitLiveView();
    beginBoardMarquee(e);
  };

  // 그룹 색 팔레트 — 팝오버 바깥 클릭 시 닫기.
  useEffect(() => {
    if (!colorPopId) return;
    const onDown = (ev: MouseEvent) => {
      if (!(ev.target as HTMLElement)?.closest?.(".scene-group-colorwrap, .scene-headnode-colorwrap"))
        setColorPopId(null);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [colorPopId]);
  // 엣지 계산·렌더에서 카드를 id 로 매우 자주 조회한다(E×C). 선형 find 대신 Map(O(1))로 —
  // cards 가 바뀔 때만(드래그 등) 1회 재구성. 드래그 중 렌더 비용을 크게 줄인다.
  const cardById = (id: string) => cardsById.get(id);
  // INPUT·OUTPUT 하나만 골랐을 때 그 무선 짝 — 빨간 화살표·화면 밖 꼬리표(Jay 2026-10-29). 고른 동안만, 그리기만 한다.
  const wireTrace = selected.size === 1 ? wireTracePairs([...selected][0], cards, cardsById) : [];
  // 출력을 아직 못 푸는 INPUT — 같은 카드/연결이면 다시 풀지 않는다.
  const pendingInputs = useMemo(() => new Set([...cardsById.values()]
    .filter(c => c.kind === "input" && !resolveInputSourceId(c.id, cardsById, edges)).map(c => c.id)),
  [cardsById, edges]);

  // 상류 comfy 가 'running' 인 생성카드 집합 — 어느 버튼(생성카드 Generate / comfy 노드 실행)으로 돌리든
  //  컨피가 도는 동안 그 다운스트림 생성카드가 '생성중(회색)'으로 보이게 comfy 상태에서 파생한다.
  //  (running comfy 가 없으면 조기 반환 — 매 렌더 계획수립 비용 회피.)
  const genWaitingFromComfy = useMemo(() => {
    const runningComfy = new Set(
      cards.filter((c) => c.kind === "comfy" && projectComfyCard(c, scene).comfyCfg?.status === "running").map((c) => c.id),
    );
    const out = new Set<string>();
    if (!runningComfy.size) return out;
    const resolved = resolvePortEdges(cardsById, edges);
    for (const c of cards) {
      if (c.kind !== "generation") continue;
      const plan = buildGenerationExecutionPlan(c.id, cardsById, resolved);
      if (plan.comfyIds.some((id) => runningComfy.has(id))) out.add(c.id);
    }
    return out;
  }, [cards, edges, cardsById, scene.comfyRuns, scene.comfyCardRuns]);

  // 다중선택 '미디어 비교' 대상 — 레퍼런스처럼 비생성 카드가 섞였을 때 이미지·영상을 나란히 보기(영상은 동시재생).
  //  전부 생성카드면 여기선 null → App 상단 선택바가 기존 생성 비교(CompareModal)로 처리한다(생성정보 포함).
  //  비교 불가 조합(오디오·모델·리스트·컨피·결과없는 생성)이면 null.
  const sceneCompareMedia = useMemo((): CompareMediaItem[] | null => {
    if (selected.size < 2) return null;
    const sels = [...selected].map((id) => cardsById.get(id)).filter((c): c is SceneCard => !!c);
    const media: CompareMediaItem[] = [];
    let hasRef = false;
    for (const c of sels) {
      if (c.kind === "generation") {
        const g = c.genId ? generationForCard(c, ownEntry(genData, c.genId)) : undefined;
        const a = g?.assets?.[0];
        if (!g || !a) return null; // 아직 결과 없는 생성카드 → 비교 불가
        // 이미지는 같은 크기 썸네일을 대체로 둔다 — 레퍼런스가 썸네일이면 바뀐 픽셀을 썸네일끼리 잰다(재확인 지적 5)
        media.push({ url: a.file_path, name: g.prompt?.slice(0, 40) || "생성", type: a.type === "video" ? "video" : "image", full: a.file_path,
          fallback: a.type === "video" ? undefined : displayThumb(a.file_path, 1024) ?? undefined });
      } else if (c.kind === "reference") {
        hasRef = true;
        const r = c.refs?.[0];
        if (!r) return null;
        const mt = refMediaType(r);
        if (mt !== "image" && mt !== "video") return null; // 오디오·빈 레퍼런스는 제외
        // 이미지: displayThumb 로 표시용 URL(백엔드 리사이즈, 로컬 에셋 원본은 서버에 없어 <img> 로 깨짐).
        //  선명하게 r.file_path 로 1024 를 요청하되, 로드 실패(스테일 경로 등)면 캔버스에서 검증된 썸네일(refThumbSrc)로
        //  폴백한다. 영상: 재생해야 하므로 실제 파일 URL(refMediaSrc).
        if (mt === "video") {
          const url = refMediaSrc(r);
          if (!url) return null;
          media.push({ url, name: r.name || "레퍼런스", type: "video" });
        } else {
          const thumb = refThumbSrc(r); // 캔버스와 동일한 검증된 표시 URL(폴백)
          const url = displayThumb(r.file_path, 1024) ?? thumb ?? refMediaSrc(r);
          if (!url) return null;
          // 크게 보기(zoom)는 원본(refMediaSrc=assetFileUrl, 고해상도). 없으면 표시 URL.
          const full = refMediaSrc(r);
          media.push({ url, name: r.name || "레퍼런스", type: "image", fallback: thumb, full: full ?? url, thumb: url !== full });
        }
      } else {
        return null; // 모델·리스트·컨피 등은 비교 대상 아님
      }
    }
    return hasRef ? media : null; // 레퍼런스 없이 전부 생성 → 기존 생성 비교로
  }, [selected, cardsById, genData]);
  // 미디어 비교 대상(레퍼런스 포함)을 상단 선택바에 보고 — 변형 팝업 열려 있으면(그 자체 바) 숨긴다.
  const onSelCmpRef = useRef(onSelectionCompare);
  onSelCmpRef.current = onSelectionCompare;
  useEffect(() => {
    onSelCmpRef.current?.(cardMenu ? null : sceneCompareMedia);
  }, [sceneCompareMedia, cardMenu]);
  useEffect(() => () => onSelCmpRef.current?.(null), []);

  // ── 미니맵(네비게이터)용 박스·바운즈 — 카드가 바뀔 때만 재계산 ──
  const mmBoxCache = useMemo(() => new WeakMap<SceneCard, MinimapBox>(), [heightTick, cardShape, cardScale, genData]);
  const previousMmBoxes = useRef<MinimapBox[]>([]);
  const mmBoxes = useMemo(() => {
    const next = cards.map((c, i): MinimapBox => {
      const cached = mmBoxCache.get(c);
      if (cached) return cached;
      let box: MinimapBox = { id: c.id, ...cardRect(c), kind: c.kind };
      if (c.kind === "stroke") {
        try { box.stroke = { path: strokeGeometry(c).path, color: normalizeStrokeCard(c).color }; } catch { /* 칸으로 */ }
      }
      const old = previousMmBoxes.current[i];
      if (old && old.id === box.id && old.kind === box.kind && old.x === box.x && old.y === box.y
        && old.w === box.w && old.h === box.h && old.stroke?.path === box.stroke?.path && old.stroke?.color === box.stroke?.color) box = old;
      mmBoxCache.set(c, box);
      return box;
    });
    if (next.length === previousMmBoxes.current.length && next.every((box, i) => box === previousMmBoxes.current[i])) return previousMmBoxes.current;
    previousMmBoxes.current = next;
    return next;
    // cardRect의 크기 문맥은 mmBoxCache가 무효화한다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cards, mmBoxCache]);
  // ★그래프 파생값 memo — 셀렉션/마퀴 드래그(selected 만 변경) 중엔 cards/edges/groups 가
  //  안 바뀌므로 아래 Set/Map·분류·정렬을 매 프레임 재계산하지 않는다(드래그 렌더 비용 절감).
  // grayOn: 비활성(회색) 카드 숨김 — 그 카드와 연결선을 렌더에서 제외(상태는 유지).
  const grayHidden = useMemo(
    () =>
      new Set(
        grayOn
          ? cards
              .filter((c) => c.kind === "generation" && c.genId && disabledIds.has(c.genId))
              .map((c) => c.id)
          : [],
      ),
    [grayOn, cards, disabledIds],
  );
  // 방금 가려진 카드는 선택에서 뺀다(조작 규칙 42). 숨김은 그리기에서만 빼므로, d 로 숨긴 카드가 선택에 남아 다음에 고른 카드의
  //  삭제·색·복사·끌기에 같이 걸렸다. **이미 숨어 있던** 카드를 Ctrl+A 로 고른 것은 건드리지 않는다(전체 선택은 숨은 카드까지다).
  //  접힌 그룹의 멤버는 대상이 아니다 — 그 선택은 그룹 막대가 대신 보여 준다. 그리기 전에 맞춘다(낡은 선택으로 키가 나갈 틈이 없게).
  const grayHiddenBeforeRef = useRef(grayHidden);
  useLayoutEffect(() => {
    const before = grayHiddenBeforeRef.current;
    grayHiddenBeforeRef.current = grayHidden;
    const kept = [...selectedRef.current].filter((id) => !grayHidden.has(id) || before.has(id));
    if (kept.length !== selectedRef.current.size) setSelected(new Set(kept));
  }, [grayHidden]);
  // 접힌 그룹의 멤버 카드 → 그 그룹. 접히면 멤버를 숨기고 연결은 그룹 막대로 브릿지한다.
  const collapsedMemberOf = useMemo(() => {
    const m = new Map<string, SceneGroup>();
    for (const g of groups)
      if (g.collapsed && g.cardIds.length) for (const id of g.cardIds) m.set(id, g);
    return m;
  }, [groups]);
  const hiddenIds = useMemo(
    () => new Set<string>([...grayHidden, ...collapsedMemberOf.keys()]),
    [grayHidden, collapsedMemberOf],
  );
  const drawingStrokes = useMemo(() => cards.filter(card => card.kind === "stroke" && !hiddenIds.has(card.id)), [cards, hiddenIds]);
  const [erasedIds, setErasedIds] = useState<ReadonlySet<string>>(new Set());
  const onDrawDown = useSceneDrawing({ target: canvasSession.target, beginDrag, pathRef: drawingPathRef,
    settings: drawSettings, toCanvas, zoom: () => zoomRef.current, strokes: drawingStrokes,
    valid: () => !switchingRef.current && sceneIdRef.current === scene.id && cardsSceneId === scene.id && (!gpuFlag || gpuEditRef.current),
    eligible: id => !hiddenIds.has(id) && !lockedCardIdsRef.current.has(id) && cardsById.get(id)?.kind === "stroke" && !cardsById.get(id)?.locked,
    element: id => cardEls.current[id] ?? undefined, hold: holdMove, release: endMoveGesture,
    previewErased: unifiedEnabled ? setErasedIds : undefined,
    create: card => { commitDocument({ type: "createStroke", card: { ...card, id: uid() } }); }, remove: deleteCards });
  const strokeSelectionId = selected.size === 1 ? [...selected][0] : null;
  useEffect(() => () => canvasSession.endStrokeStyle(), [scene.id, strokeSelectionId]);
  const visibleCards = useMemo(
    () => cards.flatMap(card => {
      if (hiddenIds.has(card.id)) return [];
      if (card.kind === "stroke") { try { return [normalizeStrokeCard(card)]; } catch { return []; } }
      return [card];
    }),
    [cards, hiddenIds],
  );
  // 필터 스포트라이트(Jay 2026-12-03 시안 A) — 색 점·골드·S·T·C 를 켜면 맞는 생성 카드(hit)만 필터 색 테두리·빛·1.35배로 띄우고 나머지 카드·선·그룹 틀은
  //  흐린다(scene.css .spot-hit/.spot-rest). DOM 카드와 GPU 판이 이 한 판정을 같이 쓴다. 켜진 동안 결과 노드 자체의 흐림(.linb-node.dimmed)은 끈다(겹쳐 흐려지지 않게).
  const nextSpot = useMemo(() => {
    const look = boardSpot({ colorFilter, tagFilter, sharedOnly, reviewFilter, commentOnly, finalOnly });
    if (!look) return null;
    const filters = { typeFilter, colorFilter, tagFilter, sharedOnly, reviewFilter, resolveKeys, commentOnly, finalOnly, hideFailed };
    const hit = new Set<string>();
    // 접힌 그룹 안 카드도 센다(회색 숨김만 뺌) — 맞는 카드를 품은 접힌 그룹이 흐려지거나 칩이 0 이 되지 않게
    for (const card of cards) {
      if (grayHidden.has(card.id)) continue;
      const g = card.genId ? generationForCard(card, ownEntry(genData, card.genId)) : undefined;
      if (g && !g.deleted && matchesBoardFilters(g, filters) && inBoardFolder(g, folderSel)) hit.add(card.id);
    }
    return { ...look, hit };
  }, [cards, grayHidden, genData, typeFilter, colorFilter, tagFilter, sharedOnly, reviewFilter, resolveKeys, commentOnly, finalOnly, hideFailed, folderSel]);
  const stableSpot = useRef(nextSpot);
  const previousSpot = stableSpot.current;
  if (!unifiedEnabled || !previousSpot || !nextSpot || previousSpot.color !== nextSpot.color || previousSpot.label !== nextSpot.label
    || previousSpot.hit.size !== nextSpot.hit.size || [...nextSpot.hit].some(id => !previousSpot.hit.has(id))) stableSpot.current = nextSpot;
  const spot = stableSpot.current;
  spotRef.current = spot;
  const spotOn = !!spot;
  const spotCls = (id: string) => (!spot ? "" : spot.hit.has(id) ? " spot-hit" : " spot-rest");
  const spotGroupRest = (g: SceneGroup) => !!spot && !g.cardIds.some((id) => spot.hit.has(id)); // 맞는 카드를 품은 그룹 틀은 그대로
  const nodeFilters = useMemo(() => spotOn
    ? { typeFilter: "all" as const, colorFilter: NO_FILTER, tagFilter: NO_FILTER, sharedOnly: false, reviewFilter, resolveKeys, commentOnly: false, finalOnly: false, hideFailed: false, folderSel: null }
    : { typeFilter, colorFilter, tagFilter, sharedOnly, reviewFilter, resolveKeys, commentOnly, finalOnly, hideFailed, folderSel },
  [spotOn, typeFilter, colorFilter, tagFilter, sharedOnly, reviewFilter, resolveKeys, commentOnly, finalOnly, hideFailed, folderSel]);
  const historyFilters = useMemo(() => {
    const { hideFailed: _, ...filters } = nodeFilters;
    return { disabledIds, ...filters };
  }, [disabledIds, nodeFilters]);
  const resultHist = {
    ...historyFilters,
    hideFailed: nodeFilters.hideFailed,
    sConfirm,
    canFinalize,
    onSClick: onNodeSClick,
    onSConfirmYes: onNodeSConfirmYes,
    onSConfirmNo: onNodeSConfirmNo,
    onInfo,
    onRegenerate,
    onTag: onSetTags ? onNodeTag : undefined,
    onOpenComments,
    onOpenFolder: onOpenFolder ? onNodeFolder : undefined,
    onItemMenu: onItemMenu ? onNodeItemMenu : undefined,
  };
  const cullFocusedCard = document.activeElement?.closest<HTMLElement>(".scene-card[data-id]");
  const cullFocusedId = cullFocusedCard && scrollRef.current?.contains(cullFocusedCard) ? cullFocusedCard.dataset.id : undefined;
  const cullFitId = fitQueue.current.values().next().value;
  // 생성 카드는 DOM과 cardRect가 같은 고정 프레임을 쓴다. 선택/미측정만으로 화면 밖 DOM을
  // 붙이지 않는다. Masonry의 미측정 비율은 잠정 크기이므로 먼저 붙여 잰다.
  // 자동 높이 카드와 입력·팝업·끌기·대기 중인 카드는 기존처럼 유지한다.
  const keepIds = useMemo(() => {
    const ids = new Set<string>(selected);
    for (const c of cards) {
      if (c.kind === "stroke") continue;
      if (c.kind === "generation" && (cardShape !== "masonry" || !followsCanvasCardShape(c) || canvasMediaRatios.has(c.id))) {
        const w = widthOf(c), h = heightOf(c);
        if (Number.isFinite(w) && w > 0 && Number.isFinite(h) && h > 0) {
          ids.delete(c.id);
          if (c.pendingGenerationAttempts?.length) ids.add(c.id);
          continue;
        }
      }
      if (!Object.prototype.hasOwnProperty.call(heightsRef.current, c.id) || ((c.kind === "memo" || c.kind === "table") && measuredSigRef.current[c.id] !== measureSig(c))) ids.add(c.id);
    }
    for (const id of [editTextId, cullFocusedId, cardMenu, tagEditCardId, cullFitId, tempWire?.fromId]) if (id) ids.add(id);
    for (const id of comfyWaitingIds) ids.add(id);
    for (const id of genWaitingFromComfy) ids.add(id);
    for (const id of draggingIds) ids.add(id); // 드래그 중 카드는 마진 밖으로 나가도 유지(언마운트 방지)
    return ids;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, editTextId, cullFocusedId, cardMenu, tagEditCardId, cullFitId, tempWire?.fromId, comfyWaitingIds,
    genWaitingFromComfy, draggingIds, cards, heightTick, gpuMeasurementTick, cardShape, cardScale, canvasMediaRatios, genData]);
  // 실제 렌더 대상 — 플래그 off/뷰포트 미측정이면 전체(visibleCards). on 이면 뷰포트+마진 교차 || keepIds.
  // 확장 뷰포트(뷰포트 ± 마진) — 카드·연결선 컬링이 공유하는 단 하나의 기준 사각형. 컬링 꺼졌거나
  // 뷰포트 미측정이면 null → 전부 렌더(무동작). viewRect 는 팬/줌 시 rAF 로, 네 변 중 하나가 SCENE_CULL_REFRESH_DISTANCE 넘게 움직일 때만 갱신됨.
  const cullRect = useMemo(() => (CULL_ENABLED && viewRect ? sceneCullRect(viewRect) : null), [viewRect]);
  // 보드의 카드를 전부 끄는 동안에는 연결선·끝 점을 컬링하지 않는다 — 그때는 좌표를 놓을 때까지 그대로 두고 캔버스 층만 밀어서
  //  (lib/useSceneCardMove 의 빠른 길) 화면 밖에 있던 선이 끌려 들어와도 다시 계산되지 않는다. 카드는 keepIds 가 이미 다 그린다.
  //  끄는 중 카드가 새로 생겨도(생성 완료) 그 끌기가 끝날 때까지 쉰다 — 층을 미는 끌기가 살아 있는 동안이 기준이다.
  const edgeCullRect = useMemo(
    () => (draggingIds.length > 0 && layerMoveRef.current ? null : cullRect),
    [cullRect, draggingIds],
  );

  // 범위 판정으로 붙은 카드는 보이는 범위를 사방으로 넓혀 SCENE_CULL_KEEP_SPAN 배(+ 마진)가 된 곳 밖으로 나가야 뗀다 — 확대 뒤 쉴 때 떼어 낸 카드를
  //  다시 축소할 때 그대로 다시 붙여 그 프레임이 끊겼다(2026-11-11 격리 실측: 이 PC 그대로도 66장 = 약 38ms). 들어오는 기준(보이는 범위 ± 마진)은 그대로다.
  //  늘 그리는 카드(keepIds — 선택·편집·대기·끄는 중·높이 미측정)로만 붙어 있던 카드는 기억하지 않는다(씬을 연 직후 높이를 재려고 전부 붙인 것 등).
  //  떼는 범위 밖으로 나간 카드는 다음 컬링 확정(카드가 컬링 범위를 드나들 때) 때 뗀다 — 떼기만을 위해 보드를 다시 그리지 않는다.
  //  씬을 바꾸면 기억을 쓰지 않는다 — 바꾼 직후 몇 번의 그리기는 보이는 범위(viewRect)가 아직 옛 씬의 것이라, 그 범위로 잰 것도 새 씬의 기억으로 남기지 않는다
  //  (범위 객체가 처음 쓰인 씬을 같이 적어 둔다 — 새로 잰 범위는 새 객체다).
  const culledInRef = useRef<{ sceneId: string; view: SceneViewRect | null; viewScene: string; ids: ReadonlySet<string> }>({ sceneId: "", view: null, viewScene: "", ids: new Set() });
  const culled = useMemo(() => {
    const prev = culledInRef.current;
    const viewScene = prev.view === viewRect ? prev.viewScene : cardsSceneId;
    if (!cullRect || !viewRect) return { cards: visibleCards, inside: null, viewScene };
    const current = viewScene === cardsSceneId;
    const kept = current && prev.sceneId === cardsSceneId ? prev.ids : null;
    const spanX = ((viewRect.r - viewRect.l) * (SCENE_CULL_KEEP_SPAN - 1)) / 2;
    const spanY = ((viewRect.b - viewRect.t) * (SCENE_CULL_KEEP_SPAN - 1)) / 2;
    const keepRect = sceneCullRect({ l: viewRect.l - spanX, t: viewRect.t - spanY, r: viewRect.r + spanX, b: viewRect.b + spanY });
    const inside = new Set<string>();
    const cards = visibleCards.filter((card) => {
      const r = cardRect(card);
      const box = kept?.has(card.id) ? keepRect : cullRect;
      if (r.x <= box.r && r.x + r.w >= box.l && r.y <= box.b && r.y + r.h >= box.t) inside.add(card.id);
      return inside.has(card.id) || keepIds.has(card.id);
    });
    return { cards, inside: current ? inside : null, viewScene };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibleCards, cullRect, keepIds, heightTick]);
  const renderCards = culled.cards;
  // Snapshot the reasons from this render, before layout effects update measurement refs.
  // The diagnostic-only branch allocates nothing when the product flag is off.
  const nativeDropRenderDetails = nativeDragTraceEnabled() && hasNativeDropTrace(canvasSession.target) ? (() => {
        const countedAt = performance.now();
        if (!needsNativeDropRenderCounts(canvasSession.target, cards)) return undefined;
        const kinds: Record<string, number> = {}, reasons: Record<string, number> = {};
        let unknownRatio = 0;
        for (const card of cards) {
          kinds[card.kind] = (kinds[card.kind] ?? 0) + 1;
          const missingRatio = cardShape === "masonry" && followsCanvasCardShape(card) && !canvasMediaRatios.has(card.id);
          if (missingRatio) unknownRatio++;
          const unknown = card.kind === "generation" && missingRatio;
          if (!keepIds.has(card.id)) continue;
          const fixed = card.kind === "generation" && !unknown && Number.isFinite(widthOf(card)) && widthOf(card) > 0 && Number.isFinite(heightOf(card)) && heightOf(card) > 0;
          const keptFor = {
            selected: selected.has(card.id) && !fixed,
            masonry_ratio: unknown && selected.has(card.id),
            unmeasured: !fixed && card.kind !== "stroke" && !Object.prototype.hasOwnProperty.call(heightsRef.current, card.id),
            auto_changed: (card.kind === "memo" || card.kind === "table") && measuredSigRef.current[card.id] !== measureSig(card),
            pending: !!card.pendingGenerationAttempts?.length,
            editing: card.id === editTextId, focus: card.id === cullFocusedId,
            popup: card.id === cardMenu || card.id === tagEditCardId, fit: card.id === cullFitId,
            wire: card.id === tempWire?.fromId, waiting: comfyWaitingIds.has(card.id) || genWaitingFromComfy.has(card.id),
            dragging: draggingIds.includes(card.id),
          };
          for (const [reason, kept] of Object.entries(keptFor)) if (kept) reasons[reason] = (reasons[reason] ?? 0) + 1;
        }
        return { count: cards.length, rendered: renderCards.length,
          shape: cardShape ?? "legacy", ratio_unmeasured: unknownRatio, kind_counts: kinds, keep_reasons: reasons,
          elapsed_work_ms: performance.now() - countedAt };
  })() : undefined;
  useLayoutEffect(() => {
    culledInRef.current = { sceneId: cardsSceneId, view: viewRect, viewScene: culled.viewScene, ids: culled.inside ?? new Set() };
    if (nativeDragTraceEnabled()) {
      if (nativeDropRenderDetails) traceNativeDropObservation(canvasSession.target, "render_counts", nativeDropRenderDetails, cards);
      traceNativeDropReactCommit(canvasSession.target, cards);
    }
  }, [culled, cardsSceneId, viewRect]);
  // 컬링 다시 확정 판정의 자료 — 늘 그리는 카드를 뺀 카드 사각형과 같은 렌더의 일반선 끝점 상자를 쓴다.
  const cullCardRects = useMemo(
    () => visibleCards.filter((card) => !keepIds.has(card.id)).map((card) => cardRect(card)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [visibleCards, keepIds, heightTick],
  );
  // 같은 렌더의 묶음을 그린 뒤(layout 단계)에 내놓는다 — 렌더 중에 공유 ref 에 쌓으면 중단된 렌더·측정 전후 값이 섞인다(Codex 설계 검토).
  //  확정 범위가 최신 범위보다 낡았으면 여기서 다시 판정해 필요하면 확정한다 — 끄는 동안 확정을 건너뛴 뒤 선택 해제·Comfy 대기 끝·
  //  높이 측정·카드 추가·숨김/접힘·연결 변경으로 새로 그려야 할 것이 생기면, 낡은 확정값 때문에 카드·선이 빠지지 않게(칠하기 전이라 깜박임이 없다).
  useLayoutEffect(() => {
    cullItemsRef.current = { cards: cullCardRects, edges: cullEdgeBoxes };
    const live = liveView.getSnapshot();
    if (live && viewRect && live !== viewRect && sceneCullNeedsCommit(sceneCullRect(viewRect), sceneCullRect(live), cullItemsRef.current)) {
      commitLiveView();
    }
  });

  // 장기 누적 방지 — 실제 삭제된(현재 cards 에 없는) 카드의 측정 캐시를 정리. ★컬링으로 언마운트된
  // 카드는 cards 에 남아 있어 안 지워진다(측정값 유지 → keepIds 의 '미측정' 오판 방지). ref 직접 변경(무리렌더).
  useEffect(() => {
    const live = new Set(cards.map((c) => c.id));
    const prune = (obj: Record<string, unknown>) => {
      for (const k of Object.keys(obj)) if (!live.has(k)) delete obj[k];
    };
    prune(heightsRef.current);
    prune(widthsRef.current);
    prune(measuredSigRef.current); // 크기와 함께 지운다 — 지문만 남으면 돌아온 카드를 '이미 쟀다'고 보고 기본 높이로 그린다
    prune(cardEls.current);
  }, [cards]);
  // 숨긴(회색) 카드가 중간에 있어도 앞뒤 흐름이 끊긴 것처럼 보이지 않게 — 숨김 노드를 건너뛰어
  // 보이는 '앞 카드 → 뒤 카드'로 회색 점선 우회선을 만든다(중간에 뭔가 숨겨져 있다는 표시).
  const bridgeEdges = useMemo(
    () => computeBridgeEdges(cards, edges, grayHidden),
    [cards, edges, grayHidden],
  );

  // ── 그룹 기하 — 순수 계산은 sceneDerive로 분리. 저장 rect 아래로 줄지 않고 멤버가 넘을 때만 임시 확장한다. ──
  // 각 그룹의 프레임(펼침)·막대(접힘) 사각형. 접힘 막대는 프레임 좌상단에 고정폭으로.
  // 매 렌더 전체 그룹×멤버 bounds 계산이라 메모화 — 입력(그룹·카드위치/크기·이탈·측정)이 바뀔 때만.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const groupViews = useMemo(
    () =>
      deriveGroupViews(
        groups,
        cardsById,
        (card) => ({ w: widthOf(card), h: heightOf(card) }),
        ejectedIds,
      ),
    [groups, cards, ejectedIds, heightTick],
  );
  const collapsedBarById = useMemo(
    () => new Map(groupViews.filter((v) => v.g.collapsed).map((v) => [v.g.id, v.bar] as const)),
    [groupViews],
  );
  // 미니맵 그룹 상자 — 판의 상자 자리·색, 접힌 그룹은 막대(Jay 12-04 ⑰ A). 접힌 그룹의 멤버는 판처럼 미니맵에서도 뺀다
  const previousMmGroups = useRef<NonNullable<React.ComponentProps<typeof SceneMinimap>["groups"]>>([]);
  const mmGroups = useMemo(() => {
    const next = groupViews.map(({ g, frame, bar }) => ({ id: g.id, ...(g.collapsed ? bar : frame), color: g.color, collapsed: !!g.collapsed }));
    if (next.length === previousMmGroups.current.length && next.every((g, i) => {
      const old = previousMmGroups.current[i];
      return g.id === old.id && g.x === old.x && g.y === old.y && g.w === old.w && g.h === old.h && g.color === old.color && g.collapsed === old.collapsed;
    })) return previousMmGroups.current;
    previousMmGroups.current = next;
    return next;
  }, [groupViews]);
  const mmShown = useMemo(
    () => (collapsedMemberOf.size ? mmBoxes.filter((b) => !collapsedMemberOf.has(b.id)) : mmBoxes),
    [mmBoxes, collapsedMemberOf],
  );
  // 미니맵 범위 = 실제로 그리는 칸 + 그룹 상자 — 숨은 멤버 자리까지 담으면 접힌 막대가 2px 로 준다(묶음 리뷰 9 M1). 카드가 모두 접힌 그룹 안이어도 막대로 범위가 생긴다
  const mmBounds = useMemo(() => {
    const rects = [...mmShown, ...mmGroups];
    if (!rects.length) return null;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const b of rects) {
      minX = Math.min(minX, b.x);
      minY = Math.min(minY, b.y);
      maxX = Math.max(maxX, b.x + b.w);
      maxY = Math.max(maxY, b.y + b.h);
    }
    return { minX, minY, maxX, maxY };
  }, [mmShown, mmGroups]);
  // 그룹 이름표·틀 줌 보정은 화면 안 것만 — 보드의 카드를 전부 끄는 동안은 캔버스 층만 밀어(lib/useSceneCardMove 의 빠른 길) 렌더·카메라 알림 없이
  //  화면 밖 그룹이 끌려 들어오므로 그동안은 전부 맞춘다(연결선 컬링 edgeCullRect 와 같은 기준 — Codex 리뷰).
  //  상자·편집 그룹은 렌더 값을 넘긴다 — 휠마다 이름표 DOM 을 읽지 않게(12-02 프로파일: 화면 맞춤 배율에서 휠 한 칸 실제 CPU 2~4ms)
  const groupShieldEls = useRef<Map<string, HTMLDivElement> | null>(null);
  if (unifiedView && !groupShieldEls.current) groupShieldEls.current = new Map();
  const groupLabelBoxes = useMemo(() => new Map(groupViews.map((v) => [v.g.id, v.g.collapsed ? v.bar : v.frame] as const)), [groupViews]);
  const { labels: groupLabelEls, frames: groupFrameEls } = useSceneGroupLabelScale(canvasRef, cameraSource, groups.length > 0,
    draggingIds.length > 0 && layerMoveRef.current !== null, groupLabelBoxes, editingGroupId, unifiedView ? moveGroupBoxes : undefined);
  // 접힌 그룹 멤버에 닿는 연결선 → 멤버 대신 그룹 막대의 포트로 재연결(브릿지). 내부(같은 그룹끼리)는 숨김.
  const barOut = (id: string) => {
    const g = collapsedMemberOf.get(id);
    if (g) {
      const bar = collapsedBarById.get(g.id);
      return bar ? { x: bar.x + bar.w, y: bar.y + bar.h / 2 } : null;
    }
    const c = cardById(id);
    return c ? { x: c.x + widthOf(c), y: c.y + heightOf(c) / 2 } : null;
  };
  const barIn = (id: string) => {
    const g = collapsedMemberOf.get(id);
    if (g) {
      const bar = collapsedBarById.get(g.id);
      return bar ? { x: bar.x, y: bar.y + bar.h / 2 } : null;
    }
    const c = cardById(id);
    return c ? { x: c.x, y: c.y + heightOf(c) / 2 } : null;
  };

  const edgeCardSnapshot = useRef({ cards: derivedCardsById, versions: derivedVersions, edges });
  const edgeCardsById = useMemo(() => {
    if (!unifiedEnabled) return derivedCardsById;
    const previous = edgeCardSnapshot.current;
    const endpoints = new Set(edges.flatMap(edge => [edge.from, edge.to]));
    // 표 칸은 포트/무선 입력의 자료가 아니다. 저장본에 표 연결이 있으면 옛 전체 판정을 유지한다.
    const unchanged = previous.edges === edges && previous.cards.size === derivedCardsById.size
      && [...derivedCardsById].every(([id, card]) => previous.cards.has(id)
        && (previous.versions.get(id) === derivedVersions.get(id)
          && previous.cards.get(id)!.x === card.x && previous.cards.get(id)!.y === card.y
          && previous.cards.get(id)!.w === card.w && previous.cards.get(id)!.h === card.h
          || (card.kind === "table" && previous.cards.get(id)?.kind === "table" && !endpoints.has(id))));
    const result = unchanged ? previous.cards : derivedCardsById;
    edgeCardSnapshot.current = { cards: result, versions: derivedVersions, edges };
    return result;
  }, [unifiedEnabled, derivedCardsById, derivedVersions, edges]);
  // 수집·분류에 넘길 '해석된 엣지' — input(무선) 소스를 실제 소스로 치환. 그리기(선 좌표)는 원본 edges 사용.
  //  ★엣지 id 는 보존되므로(from 만 치환) refCardEdgeIds/genRefEdgeIds 의 e.id 판정이 원본 렌더와 그대로 맞물린다.
  const resolvedEdges = useMemo(() => resolvePortEdges(edgeCardsById, edges), [edgeCardsById, edges]);
  const ktSets = useMemo(() => {
    const sources = resolvedEdges.filter(edge => edgeCardsById.get(edge.to)?.kind === "kt")
      .map(edge => edgeCardsById.get(edge.from)).filter((card): card is SceneCard => !!card);
    return new Set(ktSetInputs(sources, edgeCardsById, resolvedEdges).ids);
  }, [edgeCardsById, resolvedEdges]);
  const ktCatalog = useSyncExternalStore(ktSets.size ? subscribeKtCatalog : subscribeNothing, ktCatalogNow);
  const setShots = useMemo(() => new Map([...ktSets].map(id => [id, setShotDisplay(cardsById.get(id)!, ktCatalog)])), [ktSets, cardsById, ktCatalog]);
  const shotKey = useMemo(() => JSON.stringify([...setShots]), [setShots]);
  const previousShots = useRef(new Map<string, string | undefined>());
  useEffect(() => {
    const next = new Map<string, string | undefined>();
    for (const id of ktSets) {
      const shot = cardsById.get(id)?.setCfg?.ktShot?.url;
      if (!previousShots.current.has(id) || previousShots.current.get(id) !== shot) requestFit(id);
      next.set(id, shot);
    }
    previousShots.current = next;
  }, [ktSets, cardsById]);
  // GPT 2.6 SVG 인데 연결된 생성카드에 참조 이미지가 붙은 모델 노드 — 'SVG + 참조 불가' 알약(제출은 건너뛴다). svg 가 아닌 노드는 계산하지 않는다.
  const svgConflicts = useMemo(() => svgReferenceConflicts(edgeCardsById, resolvedEdges), [edgeCardsById, resolvedEdges]);
  // 고른 생성 카드 하나의 레퍼런스가 이어진 모델 노드의 한도를 넘었는가 — Generate 막대 밑 한 줄(넘칠 때만, Jay 11-27).
  //  막대가 뜨는 때(카드 하나만 고름)만 세서 큰 판에서도 가볍다. 셈은 제출과 같은 함수, 모델은 노드 것만(노드가 없으면 줄 없음 — 제출 검사는 그대로).
  const refOver = useMemo(() => {
    if (selected.size !== 1) return null;
    const [id] = selected;
    if (edgeCardsById.get(id)?.kind !== "generation") return null;
    const model = resolveSceneGenerationModel(id, edgeCardsById, resolvedEdges)?.model;
    const refs = model ? collectSceneGenerationCardInput(id, edgeCardsById, resolvedEdges)?.refs : null;
    const items = model && refs ? referenceOverLimit(model, refs) : null;
    return items ? { id, items } : null;
  }, [selected, edgeCardsById, resolvedEdges]);
  // 연결 종류 판정 — 카드 종류가 아니라 실제 데이터 기준. input 은 해석된 실제 소스로 판정(레퍼런스 무선연결도 파란점선).
  //  · refCardEdgeIds: 레퍼런스 카드 → 생성(파란 점선)
  //  · genRefEdgeIds : 생성물을 레퍼런스로 사용 → 초록 점선. 두 근거를 OR:
  //      (1) 씬 로컬 refs 에 소스의 source_gen_id 가 들어있거나(@·드래그로 넣은 경우),
  //      (2) 백엔드 history: 타깃이 소스를 레퍼런스 부모(materials)로 실제 사용(수동 연결도 잡힘).
  //  · 그 외 생성→생성은 '단순 계보 연결'(초록 실선).
  const { refCardEdgeIds, genRefEdgeIds } = useMemo(
    () => classifyEdges(resolvedEdges, edgeCardsById, refParents),
    [resolvedEdges, edgeCardsById, refParents],
  );
  // 한 포트에 연결이 여러 개면 세로로 펼쳐(fan-out) 끝점이 겹치지 않게 — 선마다 자기 색 점을 갖게 한다.
  // (연결이 1개면 오프셋 0 → 포트 정중앙. 흔한 경우는 그대로.)
  // ★실제로 렌더되는(보이는·유효한) 연결만으로 계산 — 숨긴 형제 연결이 보이는 단일선을 밀지 않게.
  const visibleEdgesRef = useRef<SceneEdge[]>([]);
  const visibleEdges = useMemo(
    () => {
      const next = edges.filter(
        (e) =>
          !hiddenIds.has(e.from) &&
          !hiddenIds.has(e.to) &&
          edgeCardsById.has(e.from) &&
          edgeCardsById.has(e.to),
      );
      if (unifiedEnabled && next.length === visibleEdgesRef.current.length && next.every((edge, i) => edge === visibleEdgesRef.current[i]))
        return visibleEdgesRef.current;
      visibleEdgesRef.current = next;
      return next;
    },
    [edges, hiddenIds, edgeCardsById, unifiedEnabled],
  );
  // 팬아웃 정렬 맵 — 상대 카드 y 순(교차 최소화). 카드 이동(y 변경) 시 edgeCardsById 갱신으로 재정렬된다.
  const { outEdges, inEdges } = useMemo(() => {
    const out = new Map<string, SceneEdge[]>();
    const inn = new Map<string, SceneEdge[]>();
    for (const e of visibleEdges) {
      const o = out.get(e.from);
      if (o) o.push(e);
      else out.set(e.from, [e]);
      const i = inn.get(e.to);
      if (i) i.push(e);
      else inn.set(e.to, [e]);
    }
    const yOf = (id: string) => edgeCardsById.get(id)?.y ?? 0;
    const resolvedFromById = new Map(resolvedEdges.map((e) => [e.id, e.from] as const)); // 무선 input → 실제 소스
    for (const [, list] of out) list.sort((p, q) => yOf(p.to) - yOf(q.to));
    for (const [toId, list] of inn) {
      // 수집기(list·render) 타깃은 '카드가 보여주는 항목 순서'로 fan-in 정렬 — 썸네일 번호와 연결선 순서가
      // 항상 일치한다(레퍼런스 리스트의 listOrder·edge.order·연결 순서를 collect* 가 이미 반영). 못 찾은 소스
      // (무선 input 등)는 뒤로, 서로는 원래 순서 유지(안정 정렬). 그 외 타깃은 소스 y 순(교차 최소화).
      const toKind = edgeCardsById.get(toId)?.kind;
      if (toKind === "list" || toKind === "render") {
        // 각 연결을 '그 연결이 제공하는 첫 항목'의 순번으로 — 중첩 리스트는 자기 레퍼런스들 중 가장 앞 번호,
        //  무선 input 은 해석된 실제 소스로 본다(코덱스 리뷰 ④). 못 찾으면 뒤(Infinity), 서로는 원래 순서 유지.
        const firstIndexOf = new Map<string, number>();
        if (toKind === "list") {
          const li = collectListInputs(toId, edgeCardsById, resolvedEdges);
          if (li.kind === "reference") {
            const refIdx = new Map(li.referenceCardIds.map((id, i) => [id, i] as const));
            for (const srcId of li.sourceIds) {
              let first = refIdx.get(srcId);
              const srcKind = edgeCardsById.get(srcId)?.kind;
              // 중첩 소스가 펼쳐 낸 항목들 — 레퍼런스 리스트는 그 레퍼런스들, 섞인 리스트에 들어온 생성물 리스트·렌더는 그 생성물들(2026-10-22)
              const nestedIds = (): string[] => {
                if (srcKind === "render") return collectRenderGenCardIds(srcId, edgeCardsById, resolvedEdges);
                const nested = collectListInputs(srcId, edgeCardsById, resolvedEdges);
                return nested.kind === "generation" ? nested.generationCardIds : nested.referenceCardIds;
              };
              if (first == null && (srcKind === "list" || srcKind === "render"))
                for (const rid of nestedIds()) {
                  const i = refIdx.get(rid);
                  if (i != null && (first == null || i < first)) first = i;
                }
              firstIndexOf.set(srcId, first ?? Infinity);
            }
          } else li.sourceIds.forEach((id, i) => firstIndexOf.set(id, i));
        } else collectRenderGenCardIds(toId, edgeCardsById, resolvedEdges).forEach((id, i) => firstIndexOf.set(id, i));
        const keyOf = (e: SceneEdge) => firstIndexOf.get(resolvedFromById.get(e.id) ?? e.from) ?? Infinity;
        list.sort((p, q) => {
          const ip = keyOf(p);
          const iq = keyOf(q);
          return ip === iq ? 0 : ip - iq;
        });
      } else list.sort((p, q) => yOf(p.from) - yOf(q.from));
    }
    return { outEdges: out, inEdges: inn };
  }, [visibleEdges, edgeCardsById, resolvedEdges]);
  // 연결 끝점(선 끝·점)을 카드 밖으로 이만큼 띄운다. 포트마다 점 하나 — 선이 여럿이어도 같은 점에서 끝나고,
  //  카드를 고르거나 올리면 보이는 연결점 고리도 이 자리다(styles/scene.css .scene-port, Jay 2026-10-29).
  //  ★끝점 좌표는 정수로 반올림한다 — 고리는 CSS 상자라 화면에서 정수 칸에 붙고 점(SVG)은 소수 자리에 남아, 높이가 홀수인
  //   카드(레퍼런스 115px)에서 고리가 0.5px 아래로 어긋나 확대할수록 보였다(Jay 2026-11-02).
  //   shortcut: 자동 높이 카드의 측정값(offsetHeight)은 이미 정수라 실제 높이가 소수면 1px 안쪽으로 어긋날 수 있다, 눈에 띄면 측정 높이를 소수로 받는다.
  const PORT_GAP = 24;
  // 엣지 역할(model/ref/text/lineage/list) — 색·생성카드 입력 레인 결정. edge.role 우선, 없으면 추론.
  const edgeRoles = useMemo(
    () => resolveEdgeRoles(edges, edgeCardsById, refParents),
    [edges, edgeCardsById, refParents, metadataRevision],
  );
  // 물리 레인 — model/text/set 은 각자, ref·lineage 는 같은 중앙 레인('ref')으로 묶는다(같은 y라 fan 을 합쳐야
  // 겹치지 않는다). 위=모델·중간=ref/계보·아래=텍스트·맨아래=세트(Set 노드 전용 입력, Jay 2026-09-09).
  const laneOf = (role: SceneEdgeRole): ScenePortLane =>
    role === "model" ? "model" : role === "text" ? "text" : role === "set" ? "set" : "ref";
  // 입력 포트 세로 위치(laneDelta)는 컴포넌트 밖에 있다(파일 위쪽) — 카드만으로 정해지는 순수 함수다.
  // memo 카드(레퍼런스·머리글·모델·Set·생성)에 넘기는 핸들러 — 정체성을 고정한다. 보드는 카드를 끄는 걸음마다 다시 그려지는데,
  //  아래 함수들은 렌더마다 새로 만들어져 움직이지 않은 카드까지 전부 다시 그리게 했다(2026-10-11 실측: 412장 씬에서 한 장만 끌어도
  //  컴포넌트 651개). 전부 카드가 **이벤트에서** 부르는 것들이다(누름·입력·오류) — 그릴 때 부르는 것은 여기 넣지 않는다.
  const cardFns = useStableHandlers({
    getGen: (id: string) => ownEntry(genDataRef.current, id),
    // 판정을 받았는데 그림이 안 뜬다 — 한 번 다시 묻는다(onLocalRefsAdded = 자동 복구를 지금 한 번 부르기)
    onBroken: (r: SceneRef) => {
      if (recheckBrokenRef(refWorkspaceId, r)) onLocalRefsAdded?.();
    },
    closeTagEdit: () => {
      setTagEditCardId(null);
      setTagEditNodeGenId(null);
    },
    onOutPortDown,
    flushPending,
    setNodeText,
    setNodeSetFolder,
    setNodeSetShot,
    setNodeSetTagsText,
    requestFit,
    setCardBatch,
    orchestrateGenerate,
    openCanvasRecovery,
    applyCardTags,
    applyCardAutoTags,
    applyCardWorkspace,
    toggleRowSel, // 리스트 카드(memo)의 행 클릭·순서 끌기·@ 단추
    startReorder,
    addListAsReference,
    toggleListSplit,
    toggleListResult,
    closeListPop: () => setListPop(null), // 펼친 리스트 접기(바깥 누름·Esc)
  });
  // 다입력 카드(생성·comfy)로 들어오는 연결의 fan-in 을 (타깃+물리레인) 단위로 — 같은 레인끼리만 세로로
  //  펼쳐 겹침 방지. comfy 도 ref(중앙)·text(아래) 레인 포트로 그려지므로 레인별 fan 이 포트와 맞아야 한다
  //  (안 그러면 전체 입력 기준 fan 이라 ref 선이 ref 포트에서 어긋남).
  const inEdgesLaned = useMemo(() => {
    const m = new Map<string, SceneEdge[]>();
    for (const e of visibleEdges) {
      const toKind = edgeCardsById.get(e.to)?.kind;
      if (toKind !== "generation" && toKind !== "comfy" && toKind !== "kt") continue;
      const key = e.to + ":" + laneOf(edgeRoles.get(e.id) || "ref");
      const arr = m.get(key);
      if (arr) arr.push(e);
      else m.set(key, [e]);
    }
    const yOf = (id: string) => edgeCardsById.get(id)?.y ?? 0;
    // 생성카드의 ref 레인 fan-in 은 card.refs 순서를 따른다(프롬프트에서 순서 바꾸면 연결선도 그대로).
    //  · card.refs 가 순서 권위이므로 타깃별로 인덱스 맵을 만들어 정렬한다. 못 매핑한 엣지(comfy 등)는 뒤(Infinity),
    //    동률/미매핑은 기존처럼 소스 y 로 tie-break. ref 레인·생성카드에만 적용하고 그 외(model/text·comfy 타깃)는 y 순 유지.
    const refIdxCache = new Map<string, Map<string, number>>();
    const refIdxFor = (genId: string) => {
      let mp = refIdxCache.get(genId);
      if (!mp) {
        mp = refLaneOrderIndex(genId, edgeCardsById, visibleEdges);
        refIdxCache.set(genId, mp);
      }
      return mp;
    };
    for (const [key, list] of m) {
      const ci = key.lastIndexOf(":");
      const toId = key.slice(0, ci);
      const lane = key.slice(ci + 1);
      const idx = lane === "ref" && edgeCardsById.get(toId)?.kind === "generation" ? refIdxFor(toId) : null;
      // ref 레인엔 lineage(계보) 엣지도 같은 물리 레인으로 섞인다(laneOf). card.refs 로 재정렬할 실제 ref
      //  엣지가 2개 이상 매핑됐을 때만 적용해, 순수 계보/단일 입력 레인의 기존 y 정렬을 흐트러뜨리지 않는다.
      //  매핑 안 된 엣지(lineage·comfy·무선 input)는 Infinity 라 뒤로, 서로는 y 로 tie-break(기존과 동일).
      const reorderable = idx ? list.filter((e) => idx.has(e.id)).length >= 2 : false;
      if (idx && reorderable) {
        list.sort((p, q) => {
          const ip = idx.get(p.id) ?? Infinity;
          const iq = idx.get(q.id) ?? Infinity;
          if (ip !== iq) return ip - iq;
          return yOf(p.from) - yOf(q.from);
        });
      } else list.sort((p, q) => yOf(p.from) - yOf(q.from));
    }
    return m;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibleEdges, edgeCardsById, edgeRoles]);

  // 접힌 그룹 막대로 재연결되는 브릿지 선 — 멤버가 숨어 visibleEdges 에서 빠진 연결을 막대 포트로 그린다.
  // 접힌 그룹이 있을 때만 도는 flatMap 이지만 매 렌더 재계산되던 것을 메모화(입력 변경 시에만).
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const groupBridges = useMemo(
    () =>
      collapsedMemberOf.size
        ? edges.flatMap((e) => {
            if (grayHidden.has(e.from) || grayHidden.has(e.to)) return [];
            const fg = collapsedMemberOf.get(e.from);
            const tg = collapsedMemberOf.get(e.to);
            if (!fg && !tg) return []; // 둘 다 안 접힘 → 일반선(visibleEdges)이 그림
            if (fg && tg && fg.id === tg.id) return []; // 같은 접힌 그룹 내부 연결 → 숨김
            const a = barOut(e.from);
            const b = barIn(e.to);
            if (!a || !b) return [];
            return [
              { id: e.id, from: e.from, to: e.to, a, b, role: edgeRoles.get(e.id), ref: refCardEdgeIds.has(e.id), refg: genRefEdgeIds.has(e.id) },
            ];
          })
        : [],
    [collapsedMemberOf, edges, grayHidden, edgeRoles, refCardEdgeIds, genRefEdgeIds, collapsedBarById, cards, heightTick],
  );
  // 측정 크기: heightTick·모양·미디어 비율, 포트: 내용 버전·메타데이터·역할, 변환: spot. x/y/w/h는 선 양 끝만 비교한다.
  // refParents는 포트 enabled/invalid에 영향 없음: bound 표시값은 이를 읽지 않고 unbound는 invalid 대상 아님(선 역할 변화는 edgeRoles로 반영).
  const edgeGeometryBasis = useMemo(() => unifiedEnabled ? {} : undefined, [edgeCardsById, visibleEdges, heightTick, edgeRoles,
    inEdges, inEdgesLaned, outEdges, unifiedEnabled, spot, displayMetadata, genData, canvasMediaRatios, cardShape, cardScale]);
  const bridgeGeometryKey = unifiedEnabled ? JSON.stringify([bridgeEdges, groupBridges]) : null;
  const edgeDisplaySnapshot = useRef(displayCardsById);
  const edgeDisplayCards = useMemo(() => {
    if (!unifiedEnabled) return displayCardsById;
    // Geometry reads only these endpoints. An unconnected table edit must not invalidate every line.
    const previous = edgeDisplaySnapshot.current;
    const same = (id: string) => {
      const before = previous.get(id), after = displayCardsById.get(id);
      return before === after || !!before && !!after && before.x === after.x && before.y === after.y
        && sameCardButPlace(before, after, true);
    };
    if (![...visibleEdges, ...bridgeEdges].every(edge => same(edge.from) && same(edge.to)))
      edgeDisplaySnapshot.current = displayCardsById;
    return edgeDisplaySnapshot.current;
    // Bridge content is compared above; DOM keeps its existing array dependencies.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unifiedEnabled, displayCardsById, visibleEdges, unifiedEnabled ? bridgeGeometryKey : bridgeEdges]);
  const previousGeometry = useRef<EdgeGeometry | undefined>(undefined);
  const edgeGeometry = useMemo(() => {
    const result = buildEdgeGeometry({
      cacheKey: unifiedEnabled ? edgeGeometryBasis : undefined,
      edges: visibleEdges, cardsById: edgeDisplayCards, cardSize: (card) => ({ w: widthOf(card), h: heightOf(card) }),
      transformPoint: unifiedEnabled ? displayCardPoint : undefined,
      laneDelta, edgeRoles, inEdges, inEdgesLaned, outEdges, bridgeEdges,
      groupBridges: unifiedEnabled && spot ? groupBridges.map(line => ({ ...line,
        a: collapsedMemberOf.has(line.from) ? line.a : displayCardPoint(cardsById.get(line.from)!, line.a),
        b: collapsedMemberOf.has(line.to) ? line.b : displayCardPoint(cardsById.get(line.to)!, line.b) })) : groupBridges,
      portGap: PORT_GAP, comfyMetadata: displayMetadata,
    }, unifiedEnabled ? previousGeometry.current : undefined);
    previousGeometry.current = result;
    return result;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [edgeGeometryBasis, visibleEdges, edgeDisplayCards, heightTick, edgeRoles, inEdges, inEdgesLaned, outEdges,
    unifiedEnabled ? bridgeGeometryKey : bridgeEdges, unifiedEnabled ? null : groupBridges, unifiedEnabled, spot, displayMetadata]);
  const cullEdgeBoxes = edgeGeometry.cullEdgeBoxes;
  const linePoints = useRef(new Map<string, { d: string; points: number[] }>());
  const unifiedLines = useMemo(() => {
    if (!unifiedEnabled) { linePoints.current.clear(); return []; }
    const lines = [
      ...edgeGeometry.edges,
      ...edgeGeometry.groupBridges.map(line => ({ ...line, x1: line.a.x, y1: line.a.y, x2: line.b.x, y2: line.b.y })),
    ];
    const ids = new Set(lines.map(line => line.id));
    for (const id of linePoints.current.keys()) if (!ids.has(id)) linePoints.current.delete(id);
    return lines.map(line => {
      let cached = linePoints.current.get(line.id);
      if (!cached || cached.d !== line.d) {
        cached = { d: line.d, points: flattenPath(line.d, 16, .5) };
        linePoints.current.set(line.id, cached);
      }
      return { ...line, points: cached.points };
    });
  }, [unifiedEnabled, edgeGeometry]);
  const traceGeometry = useMemo(
    () => buildWireTraceGeometry(wireTrace, cardsById, card => {
      const scale = unifiedEnabled && spot?.hit.has(card.id) ? SPOT_SCALE : 1;
      return { ...displayCardPoint(card, card), w: widthOf(card) * scale, h: heightOf(card) * scale };
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selected, cardsById, heightTick, unifiedEnabled, spot],
  );
  // ── GPU 판의 그릴 모델 — preparing·probing·gpu 단계에서만 만든다(dom 이면 null: 표식 끔이면 늘 null). DOM 과 같은 자료·같은 판정을 쓴다.
  const gpuActive = gpuFlag && gpu.mode.phase !== "dom";
  const pendingKey = gpuActive ? [...pendingInputs].join(",") : "";
  const cutKey = gpuActive ? [...edgesToCut].join(",") : "";
  const refStatusVersion = getRefServerStatusVersion();
  const assetVersion = assetVersionsSnapshot();
  const recentDoneVersion = getRecentDoneVersion();
  // 선이 닿은 포트 — 카드 틀의 data-linked(out · in · in-<칸>). 고르지도 올리지도 않은 카드에서 선이 없는 포트만 작은 빈 원으로
  //  보이게 CSS 가 읽는다(Jay 2026-10-29 A안). 점 층과 같은 선(visibleEdges) + 숨긴 카드 우회선의 보이는 쪽 끝. GPU 판도 같은 값으로 그린다.
  const linkedPorts = useMemo(() => {
    const m = new Map<string, Set<string>>();
    const add = (id: string, token: string) => {
      const s = m.get(id) ?? new Set<string>();
      m.set(id, s.add(token));
    };
    for (const e of [...visibleEdges, ...groupBridges]) {
      add(e.from, "out");
      add(e.to, "in");
      add(e.to, "in-" + laneOf(edgeRoles.get(e.id) || "ref"));
    }
    return new Map([...m].map(([id, s]) => [id, [...s].join(" ")]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibleEdges, groupBridges, edgeRoles]);
  const gpuPositionOnly = gpuActive && unifiedEnabled;
  const gpuAppearanceRef = useRef({ sceneId: cardsSceneId, cards, compared: cards, visible: visibleCards, byId: cardsById });
  const previousAppearance = gpuAppearanceRef.current;
  if (previousAppearance.sceneId !== cardsSceneId || (!gpuPositionOnly
    ? previousAppearance.cards !== cards || previousAppearance.visible !== visibleCards
    : previousAppearance.cards.length !== cards.length
    || !cards.every((card, i) => card === previousAppearance.compared[i] || sameCardButPlace(previousAppearance.compared[i], card, true))
    || previousAppearance.visible.length !== visibleCards.length
    || !visibleCards.every((card, i) => previousAppearance.visible[i].id === card.id))) {
    gpuAppearanceRef.current = { sceneId: cardsSceneId, cards, compared: cards, visible: visibleCards, byId: cardsById };
  }
  // 같은 값인 저장 복사는 다음 비교의 기준으로만 쓴다. 모델의 위치 원점은 그대로 둔다.
  gpuAppearanceRef.current.compared = cards;
  const gpuAppearance = gpuAppearanceRef.current;
  const gpuPageData = useMemo(() => {
    const pages = (gpuFlag ? pageScenes ?? [scene] : []).map(item => item.id === scene.id ? { ...item, cards: gpuAppearance.cards } : item);
    return new Map((gpuFlag ? gpuAppearance.cards : []).filter(card => card.kind === "page").map(card => {
      const page = card.pageId && entryOf(pages, scene.id, card.pageId)?.id === card.id ? pages.find(item => item.id === card.pageId) : undefined;
      return [card.id, { page, childCount: card.pageId ? childrenOf(pages, card.pageId).length : 0, nodeCount: page?.cards.length ?? 0,
        generationCount: page?.cards.filter(card => card.kind === "generation" || card.kind === "comfy" || card.kind === "kt").length ?? 0,
        preview: page ? buildSceneNodePreview(page.cards, page.edges) : null }];
    }));
  }, [gpuFlag, gpuAppearance, pageScenes, scene]);
  // 저장 왕복의 새 배열 대신 Page 그림이 읽는 값만 견준다. 자식 페이지의 미리보기 위치는 모습이다.
  const gpuPageKey = gpuFlag ? JSON.stringify([...gpuPageData].map(([id, { page, ...data }]) => [id, { ...data, exists: !!page, name: page?.name || "" }])) : "";
  const gpuResolvedEdgesKey = gpuFlag ? JSON.stringify(resolvedEdges) : "";
  const gpuMeasurementsRef = useRef({ sceneId: cardsSceneId, values: new Map<string, GpuMeasureResult>() });
  if (gpuMeasurementsRef.current.sceneId !== cardsSceneId) gpuMeasurementsRef.current = { sceneId: cardsSceneId, values: new Map() };
  // 문맥 deps가 측정 입력 전부를 덮어야 한다. 측정 함수가 저장소를 직접 읽게 되면 그 버전도 deps에 넣는다.
  const gpuKindSignatures = useRef(new Map<string, { basis: object; version: object | undefined; w?: number; h?: number; sig: string | null }>());
  const gpuKindSignature = (card: SceneCard, context: BoardBuildContext) => {
    if (!gpuPositionOnly) return boardMeasureSignature(card, context);
    const old = gpuKindSignatures.current.get(card.id), version = derivedVersions.get(card.id);
    if (old?.basis === gpuContextBasis && old.version === version && old.w === card.w && old.h === card.h) return old.sig;
    const sig = boardMeasureSignature(card, context);
    gpuKindSignatures.current.set(card.id, { basis: gpuContextBasis, version, w: card.w, h: card.h, sig });
    return sig;
  };
  const gpuContextBasis = useMemo(() => ({}), [cardsSceneId, scene.comfyRuns, scene.comfyCardRuns, scene.pageOf, scene.name, gpuPositionOnly ? null : edges, gpuPositionOnly ? null : gpuResolvedEdgesKey, genData, refParents, gpuPageKey, gpuPositionOnly ? null : displayCardsById,
    runningComfyIds, comfyBusy, comfyRunningVersion, metadataRevision, displayRevision, metadataScope, gpuPositionOnly ? JSON.stringify([rowSel.listId, [...rowSel.cids]]) : rowSel, reorderFrom, !!onRenderCards,
    fill, refWorkspaceId, nodeFilters, comfyWaitingIds, gpuPositionOnly ? JSON.stringify([...genWaitingFromComfy]) : genWaitingFromComfy, missingIds, answeredIds, disabledIds,
    genViews.lastCardId, gpuPositionOnly ? null : selected, refStatusVersion, assetVersion, lang, gpuPositionOnly ? JSON.stringify(assetFolderCounts) : assetFolderCounts, shotKey, cardShape, cardScale]);
  const gpuBuildContext = useMemo(() => {
    // GPU 위치 원점은 그대로 두고 입력 순서가 바뀐 경우에만 새 좌표로 내용을 계산한다.
    const cards = gpuAppearance.cards, cardsById = gpuPositionOnly ? derivedCardsById : gpuAppearance.byId;
    const policy = currentModelPolicy();
    for (const id of gpuMeasurementsRef.current.values.keys()) if (!cardsById.has(id)) gpuMeasurementsRef.current.values.delete(id);
    for (const id of gpuKindSignatures.current.keys()) if (!cardsById.has(id)) gpuKindSignatures.current.delete(id);
    const context: BoardBuildContext = {
      workspaceId: refWorkspaceId, fill, cardsById, resolvedEdges, genData, assetFolderCounts, setShots,
      filters: nodeFilters, // 스포트라이트가 켜지면 빈 필터 — 결과 노드는 굽기에서 흐리지 않고 판이 카드째 흐린다
      folderSel: nodeFilters.folderSel, modelBlocked: (model) => !modelAllowed(policy, model),
      waiting: (id) => comfyWaitingIds.has(id) || genWaitingFromComfy.has(id),
      genMissing: (gid) => missingIds.has(gid),
      genKnown: (gid) => !answeredIds || answeredIds.has(gid),
      disabled: (gid) => disabledIds.has(gid),
      hideFailed: nodeFilters.hideFailed, lastViewedCardId: genViews.lastCardId ?? null, logo: higgsfieldLogo,
      isSelected: (id) => (gpuPositionOnly ? selectedRef.current : selected).has(id),
      refStatus: refServerStatus,
      refHeldTitle: (ws, r) => { const h = refHeldInfo(ws, r); return h ? heldText(h).title : undefined; },
      refThumbRatio, // 진짜 카드(ReferenceCard thumbRatio)와 같은 그림 칸 비율
    };
    context.kinds = {
      sceneId: cardsSceneId, cards, edges, refParents, translate: t,
      page: card => gpuPageData.get(card.id)!,
      view: card => ({ clips: buildViewClips(card.id, cardsById, resolvedEdges),
        texts: collectViewTexts(card.id, cardsById, resolvedEdges), inputTexts: collectViewTexts(card.id, cardsById, resolvedEdges, false) }),
      comfy: card => ({
        card: projectComfyCard(card, scene),
        get displayCard() { return projectComfyCard(comfyBound(card.comfyCfg) ? displayCardsById.get(card.id) ?? card : card, scene); },
        runtimeRunning: comfyCardRuntime(scene, card.id)?.status === "running" ? true : scene.comfyCardRuns?.[card.id] ? false : undefined,
        runningStore: isComfyRunning(card.id, comfyRunningScope(getAccountNamespace(), scene.id)),
        runningLocal: runningComfyIds.has(card.id), loadingWorkflow: comfyBusy.has(comfyLoadKey(scene.id, card.id)),
        get metadata() { return comfyDisplayMetadataFor(card.comfyCfg?.content); },
        get choices() { return comfyDisplayChoices(card.comfyCfg?.content ?? "", card.comfyCfg?.paramValues); },
        get notice() { return comfyDisplayNoticeText(comfyDisplayNotice(card.comfyCfg?.content ?? "")); },
      }),
      render: { rowSelection: rowSel, reorderFrom, showRenderBar: !!onRenderCards },
    };
    context.measurement = card => {
      const result = gpuMeasurementsRef.current.values.get(card.id);
      return result?.h && result.sig === gpuMeasureSignature(card, { build: context, widthOf, legacySig: measureSig,
        kindSig: card => gpuKindSignature(card, context), legacyNode: () => null }) ? result : undefined;
    };
    return context;
    // 그림·측정·임시 DOM 판정이 같은 자료를 읽는다. 무거운 계산은 종류가 요청할 때만 한다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gpuContextBasis, gpuAppearance, heightTick, gpuMeasurementTick, gpuPositionOnly ? JSON.stringify(edges) : null, gpuPositionOnly ? gpuResolvedEdgesKey : null, derivedVersions, gpuPositionOnly ? derivedCardsById : null]);
  const gpuTemporaryDom = gpuFlag && !unifiedEnabled && cards.some(card => boardRequiresDom(card, gpuBuildContext));
  useLayoutEffect(() => {
    if (gpuFlag) gpu.dispatch({ type: "temporary-dom", sceneId: cardsSceneId, required: gpuTemporaryDom });
  }, [gpuFlag, cardsSceneId, gpuTemporaryDom, gpu.dispatch]);
  const gpuMeasureContext: GpuMeasureContext = {
    build: gpuBuildContext, widthOf, legacySig: measureSig, kindSig: card => gpuKindSignature(card, gpuBuildContext),
    legacyNode: card => card.kind === "reference"
      ? <ReferenceCard mode="read" card={card} fill={fill} workspaceId={refWorkspaceId} getGen={cardFns.getGen} thumbRatio={refThumbRatio(card)} />
      : card.kind === "comfy" ? <ComfyCard mode="read" card={projectComfyCard(card, scene)} sel={false} toolbar={null}
        fill={fill} width={widthOf(card)} height={heightOf(card)} runtimeRunning={false} runningLocal={false}
        runningScope={comfyRunningScope(getAccountNamespace(), scene.id)} loadingWorkflow={false} laneDelta={laneDelta}
        getNodePreview={() => () => {}} lastViewed={genViews.lastCardId === card.id}
        graph={{ cards, cardsById, edges, refParents, genData, missingIds }}
        hist={{ ...historyFilters, sConfirm: null, onSClick: () => {}, onSConfirmYes: () => {}, onSConfirmNo: () => {} }}
        tagEdit={{ cardId: null, nodeGenId: null, enabled: false, hasAutoTags: false, autoTagOptions: [],
          applyCardTags: () => {}, applyCardAutoTags: () => {}, close: () => {} }}
        actions={{ applyComfyApi: async () => false, pickComfyFile: () => {}, enterComfy: () => {}, setComfyModalId: () => {},
          refreshComfy: async () => {}, setComfyParam: () => {}, flushPending: () => {}, runComfy: async () => false,
          setCardMenu: () => {}, setCardBatch: () => {}, onOutPortDown: () => {}, onResizeDown: () => {}, requestFit: () => {} }} />
      : <HeadCard mode="read" card={card} />,
  };
  const [gpuOverlayId, setGpuOverlayId] = useState<string | null>(null);
  const connectionStyles = useMemo(() => unifiedView ? ({
    edges: new WeakMap<object, { line: { id?: string; d: string; cls: string }; dots: { x: number; y: number; cls: string; on: boolean }[]; lit: boolean }>(),
    paths: new WeakMap<object, { id?: string; d: string; cls: string }>(),
    dim: new WeakMap<object, { x: number; y: number; cls: string; on: boolean }>(),
  }) : null, [edgeRoles, refCardEdgeIds, genRefEdgeIds, selected, spot, pendingKey, cutKey, unifiedView, tempWire?.edgeId, unifiedEnabled]);
  const makeGpuConnections = (edgeGeometry: EdgeGeometry, traceGeometry: ReturnType<typeof buildWireTraceGeometry>) => {
    if (!gpuActive) return { lines: [], dots: [] };
    const lines: { id?: string; d: string; cls: string }[] = [];
    const dots = new Map<string, { x: number; y: number; cls: string; on: boolean }>();
    const putDot = (dot: { x: number; y: number; cls: string; on: boolean }) => {
      const { x, y, cls, on } = dot;
      const key = x + "," + y;
      const had = dots.get(key);
      if (!had || (on && !had.on)) dots.set(key, dot);
      else if (on && had.cls !== cls) dots.set(key, { ...had, cls: "scene-dot mix" });
    };
    const litDots = new Set<string>(); // 스포트라이트 — 양 끝이 다 맞는 카드인 선이 닿은 끝 점만 그대로
    for (const e of edgeGeometry.edges) {
      let part = connectionStyles?.edges.get(e);
      if (!part) {
        const role = edgeRoles.get(e.id);
        const active = selected.has(e.from) || selected.has(e.to);
        const rest = !!spot && !(spot.hit.has(e.from) && spot.hit.has(e.to));
        const line = { ...(unifiedEnabled ? { id: "edge:" + e.id } : {}), d: e.d, cls: edgeClassName({ role, ref: refCardEdgeIds.has(e.id), refg: genRefEdgeIds.has(e.id), active, pending: pendingInputs.has(e.from), cut: edgesToCut.has(e.id), invalid: e.invalid }) + (rest ? " spot-rest" : "") + (unifiedView && tempWire?.edgeId === e.id ? " rw-ghost" : "") };
        const cls = "scene-dot" + (active
          ? role === "model" ? " model" : role === "text" ? " text" : role === "set" ? " set"
            : refCardEdgeIds.has(e.id) || genRefEdgeIds.has(e.id) || role === "ref" ? " ref" : ""
          : " idle");
        part = { line, dots: [{ x: e.x1, y: e.y1, cls, on: active }, { x: e.x2, y: e.y2, cls, on: active }], lit: !rest };
        connectionStyles?.edges.set(e, part);
      }
      lines.push(part.line);
      for (const dot of part.dots) { putDot(dot); if (part.lit) litDots.add(dot.x + "," + dot.y); }
    }
    if (spot) for (const [key, dot] of dots) if (!litDots.has(key)) {
      let dim = connectionStyles?.dim.get(dot);
      if (!dim) { dim = { ...dot, cls: dot.cls + " spot-rest" }; connectionStyles?.dim.set(dot, dim); }
      dots.set(key, dim);
    }
    const path = (item: { id: string; d: string }, prefix: string, cls: () => string) => {
      let line = connectionStyles?.paths.get(item);
      if (!line) { line = { ...(unifiedEnabled ? { id: prefix + item.id } : {}), d: item.d, cls: cls() }; connectionStyles?.paths.set(item, line); }
      lines.push(line);
    };
    for (const t of traceGeometry) path(t, "trace:", () => "scene-edge trace");
    for (const be of edgeGeometry.bridges) path(be, "bridge:", () => "scene-edge bridge" + (spot ? " spot-rest" : ""));
    for (const gb of edgeGeometry.groupBridges) path(gb, "group:", () => edgeClassName({ role: gb.role, ref: gb.ref, refg: gb.refg, active: selected.has(gb.from) || selected.has(gb.to), cut: edgesToCut.has(gb.id) }) + (spot ? " spot-rest" : "") + (unifiedView && tempWire?.edgeId === gb.id ? " rw-ghost" : ""));
    return { lines, dots: [...dots.values()] };
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const gpuConnections = useMemo(() => makeGpuConnections(edgeGeometry, traceGeometry), [gpuActive, edgeGeometry, traceGeometry, edgeRoles, refCardEdgeIds, genRefEdgeIds, selected, spot, pendingKey, cutKey, unifiedView, tempWire?.edgeId, unifiedEnabled]);
  const gpuGroups = (gpuActive ? groupViews : []).map(({ g, frame, bar }) => {
    const box = g.collapsed ? bar : frame;
    return { id: g.id, ...box, color: g.color ?? null, name: g.name, count: g.cardIds.filter(id => cardsById.has(id)).length,
      collapsed: !!g.collapsed, locked: !!g.locked, selected: selectedGroupIds.has(g.id), dim: spotGroupRest(g) };
  });
  const gpuGroupKey = gpuActive ? JSON.stringify(groups.map((g, i) => ({ ...g, rect: undefined,
    foldedSize: g.collapsed ? [gpuGroups[i]?.w, gpuGroups[i]?.h] : undefined }))) : "";
  const gpuConnectionCache = useRef<ReturnType<typeof buildGpuConnections> | undefined>(undefined);
  const gpuGeometry = useMemo(() => gpuPositionOnly ? {
    groups: new Map(gpuGroups.map(box => [box.id, { x: box.x, y: box.y, w: box.w, h: box.h }])),
    ...(gpuConnectionCache.current = buildGpuConnections({ ...gpuConnections, curveTolerance: .5 }, gpuConnectionCache.current)),
  } : undefined, [gpuPositionOnly, groupViews, gpuConnections]);
  const gpuResizeModel = useRef<{ sceneId: string; model: ReturnType<typeof buildGpuScene> } | null>(null);
  const gpuModelBasis = useMemo(() => ({}), [gpuActive, gpuContextBasis, gpuPositionOnly ? null : gpuResolvedEdgesKey,
    genData, gpuPositionOnly ? null : gpuConnections, gpuPositionOnly ? gpuGroupKey : groupViews, gpuPositionOnly ? null : selectedGroupIds,
    fill, refWorkspaceId, nodeFilters, spot, comfyWaitingIds, gpuPositionOnly ? JSON.stringify([...genWaitingFromComfy]) : genWaitingFromComfy,
    missingIds, answeredIds, disabledIds, genViews.lastCardId, !gpuPositionOnly && gpuActive ? JSON.stringify([...edgeRoles]) : "",
    !gpuPositionOnly && gpuActive ? JSON.stringify([...refCardEdgeIds]) : "", !gpuPositionOnly && gpuActive ? JSON.stringify([...genRefEdgeIds]) : "", gpuPositionOnly ? null : pendingKey, gpuPositionOnly ? null : cutKey,
    refStatusVersion, assetVersion, recentDoneVersion, !gpuPositionOnly && gpuActive ? JSON.stringify([...linkedPorts]) : "", lang, gpuPositionOnly ? JSON.stringify(assetFolderCounts) : assetFolderCounts, shotKey]);
  const gpuSelectionModel = useRef<{ basis: object; input: GpuSceneInput; model: ReturnType<typeof buildGpuScene>; measurements: ReadonlyMap<string, GpuMeasureResult>; versions: ReadonlyMap<string, object>; visibleOrder: string[] } | null>(null);
  const gpuModel = useMemo(() => {
    if (!gpuActive) return null;
    // 크기 예고는 산 카드와 현재 선 기하가 그린다. 확정·취소 뒤에만 그 카드의 아틀라스 키를 바꾼다.
    if (unifiedEnabled && gpuResizeId && gpuResizeModel.current?.sceneId === cardsSceneId) return gpuResizeModel.current.model;
    const visibleCards = gpuAppearance.visible, cardsById = gpuBuildContext.cardsById;
    const previous = gpuSelectionModel.current;
    if (gpuPositionOnly && previous?.basis === gpuModelBasis && previous.input.build === gpuBuildContext) {
      const rank = (card: SceneCard) => spot?.hit.has(card.id) ? 3 : selected.has(card.id) ? 2 : previous.input.glow.has(card.id) ? 1 : 0;
      const order = [...visibleCards].sort((a, b) => rank(a) - rank(b)).map(card => card.id);
      const model = patchGpuSceneSelection(previous.model, previous.input, selected, order);
      gpuSelectionModel.current = { ...previous, input: { ...previous.input, selected }, model };
      return model;
    }
    const oldCards = new Map(previous?.input.cards.map(entry => [entry.card.id, entry]));
    const patchable = gpuPositionOnly && previous?.basis === gpuModelBasis
      && oldCards.size === visibleCards.length && visibleCards.every((card, i) => previous.visibleOrder[i] === card.id);
    const changed = new Set<string>();
    if (patchable) {
      for (const card of visibleCards) {
        const old = oldCards.get(card.id)!;
        if (previous.versions.get(card.id) !== derivedVersions.get(card.id) || (old.card !== card && !sameCardButPlace(old.card, card, true)) || old.w !== widthOf(card) || old.h !== heightOf(card)
          || previous.measurements.get(card.id) !== gpuMeasurementsRef.current.values.get(card.id)) changed.add(card.id);
      }
      // 다른 카드의 내용을 읽는 List·View·Render·무선 Input도 함께 갱신한다.
      const readers = new Map<string, Set<string>>();
      const addReader = (from: string, to: string) => { const ids = readers.get(from) ?? new Set(); ids.add(to); readers.set(from, ids); };
      for (const edge of [...edges, ...resolvedEdges]) addReader(edge.from, edge.to);
      for (const card of gpuAppearance.cards) if (card.kind === "input" && card.channel) addReader(card.channel, card.id);
      for (const id of changed) for (const reader of readers.get(id) ?? []) changed.add(reader);
      for (const card of visibleCards) if (selected.has(card.id) !== previous.input.selected.has(card.id)) changed.add(card.id);
    } else if (unifiedEnabled && window.__mvhubUnifiedProbe) window.__mvhubUnifiedProbe.sceneBuilds = (window.__mvhubUnifiedProbe.sceneBuilds ?? 0) + 1;
    const missingHere = (refs: SceneRef[] | undefined) =>
      !!refs?.some((r) => {
        const status = refServerStatus(refWorkspaceId, r);
        return status === "missing" || status === "held";
      });
    const listKinds = new Map<string, string | null>(patchable
      ? visibleCards.filter(card => card.kind === "list").map(card => [card.id, previous.input.listKind(card.id)]) : []);
    const offServer = new Set<string>(patchable ? previous.input.offServer : []);
    const glow = new Set<string>(patchable ? previous.input.glow : []);
    for (const card of visibleCards) {
      if (patchable && !changed.has(card.id)) continue;
      offServer.delete(card.id); glow.delete(card.id);
      if (card.kind === "reference" && missingHere(card.refs)) offServer.add(card.id);
      if (card.kind === "list") {
        const li = collectListInputs(card.id, cardsById, resolvedEdges);
        listKinds.set(card.id, li.kind);
        if (li.referenceCardIds.some((rid) => { const item = cardsById.get(rid); return item?.kind === "reference" && missingHere(item.refs); })) offServer.add(card.id);
      }
      if ((card.kind === "generation" || card.kind === "comfy" || card.kind === "kt") && variantIds(card).some(isRecentlyDone)) glow.add(card.id);
    }
    // 쌓임 = DOM 순서, 다만 방금 생성(z 4)·고름(z 5)·스포트라이트로 떠오른 카드(z 6)는 위로(scene.css)
    const rank = (c: SceneCard) => (spot?.hit.has(c.id) ? 3 : selected.has(c.id) ? 2 : glow.has(c.id) ? 1 : 0);
    const ordered = [...visibleCards].sort((a, b) => rank(a) - rank(b));
    const input: GpuSceneInput = {
      cards: ordered.map((card) => patchable && !changed.has(card.id) ? oldCards.get(card.id)! : ({ card, w: widthOf(card), h: heightOf(card) })),
      boardDraw: BOARD_DRAW,
      build: gpuBuildContext,
      selected, glow, offServer, reserveSelection: gpuPositionOnly,
      listKind: (id) => listKinds.get(id) ?? null,
      ...gpuConnections,
      groups: gpuGroups,
      spot: spot && { color: spot.color, hit: spot.hit },
      variantCount: (card) => variantBadgeCount(card, genData, isGenGone), // DOM 배지와 같은 수(휴지통 결과 뺌)
      folderChip: (card) => {
        const g = card.genId ? generationForCard(card, ownEntry(genData, card.genId)) : undefined;
        return !g || (card.genId && missingIds.has(card.genId)) || g.deleted ? undefined : folderChipLabel(g.folder_path);
      },
      refTypeLabel: (card) => refTypeLabel(card.refs),
      linkedPorts: (id) => linkedPorts.get(id),
      laneDelta, portGap: PORT_GAP,
    };
    const model = patchable ? patchGpuSceneCards(previous.model, input, changed, ordered.map(card => card.id)) : buildGpuScene(input);
    gpuSelectionModel.current = { basis: gpuModelBasis, input, model, measurements: new Map(gpuMeasurementsRef.current.values), versions: derivedVersions, visibleOrder: visibleCards.map(card => card.id) };
    return model;
    // 모든 판정 자료를 넣는다 — pendingInputs·edgesToCut 은 Set 참조가 아닌 내용 글자로, 서버 판정·어셋 버전·방금 생성은 저장소 판 번호로
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gpuModelBasis, gpuBuildContext, selected, gpuResizeId]);
  if (gpuModel) gpuResizeModel.current = { sceneId: cardsSceneId, model: gpuModel };
  const gpuOriginRef = useRef({ model: gpuModel, byId: gpuAppearance.byId });
  if (gpuOriginRef.current.model !== gpuModel) gpuOriginRef.current = { model: gpuModel, byId: gpuPositionOnly && gpuSelectionModel.current?.model === gpuModel
    ? new Map(gpuSelectionModel.current.input.cards.map(({ card }) => [card.id, card])) : gpuAppearance.byId };
  const gpuOrigins = gpuOriginRef.current.byId;
  const moveCache = useRef<{ snapshot: MovePreviewSnapshot; context: object; basis: object; basePositions: MoveDisplay["positions"] | undefined;
    cards: SceneCard[]; model: typeof gpuModel; origins: typeof gpuOrigins; baseBoxes: readonly UnifiedBox[];
    display: MoveDisplay; edges: EdgeGeometry; connections: ReturnType<typeof buildGpuConnections> } | null>(null);
  const gpuPositions = useMemo(() => {
    if (!gpuPositionOnly || !gpuModel) return undefined;
    const cached = moveCache.current;
    // 마지막 표시의 좌표만 확정됐을 때만 넘겨받는다. 다른 카드의 이동·내용 변경은 기존 계산으로 간다.
    if (cached && cached.snapshot === canvasSession.movePreview.getSnapshot() && cached.model === gpuModel && cached.origins === gpuOrigins
      && cached.cards.length === cards.length && cards.every((card, i) => {
        const before = cached.cards[i], point = cached.snapshot.positions[card.id];
        if (point && (card.x !== point.x || card.y !== point.y)) return false;
        return card === before || !!point && before.id === card.id && sameCardButPlace(before, card);
      })) return cached.display.positions;
    const positions = new Map<string, { x: number; y: number }>();
    for (const box of gpuModel.cards) {
      const card = cardsById.get(box.id), origin = gpuOrigins.get(box.id);
      if (card && origin) positions.set(box.id, { x: box.x + card.x - origin.x, y: box.y + card.y - origin.y });
    }
    return positions;
  }, [gpuPositionOnly, gpuModel, gpuOrigins, cardsById, cards, canvasSession.movePreview]);
  // 숨은 측정 칸 — GPU 단계에서 크기를 다시 재야 하는 카드(측정 지문이 다르거나 한 번도 안 잰 레퍼런스·제목) 전부(칸이 프레임마다 4장씩 잰다)
  const gpuMeasureList = useRef({ sceneId: cardsSceneId, items: [] as GpuMeasureItem[] });
  const gpuMeasureItems = useMemo(() => {
    if (!gpuActive || gpuTemporaryDom) return [];
    const previous = gpuMeasureList.current.sceneId === cardsSceneId ? gpuMeasureList.current.items : [];
    const byId = new Map(previous.map(item => [item.id, item]));
    const out: GpuMeasureItem[] = [];
    for (const card of gpuAppearance.visible) {
      const sig = gpuMeasureSignature(card, gpuMeasureContext);
      // memo/table의 컬링 지문은 DOM 형식, GPU의 폭·문맥 포함 지문은 측정 결과에 보존한다.
      if (sig === null || (unifiedEnabled && (card.kind === "memo" || card.kind === "table")
        ? gpuMeasurementsRef.current.values.get(card.id)?.sig === sig
        : measuredSigRef.current[card.id] === sig
          && (boardHasReadBody(card.kind) || gpuMeasurementsRef.current.values.get(card.id)?.sig === sig))) continue;
      const cached = byId.get(card.id);
      const item = cached?.sig === sig ? cached : createGpuMeasureItem(card, gpuMeasureContext);
      if (item) out.push(item);
    }
    // 선택·행 선택은 측정 지문이 아니다. 같은 요청이면 진행 중인 목록과 본문을 그대로 둔다.
    if (out.length === previous.length && out.every((item, i) => item === previous[i])) return previous;
    gpuMeasureList.current = { sceneId: cardsSceneId, items: out };
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gpuActive, gpuTemporaryDom, cardsSceneId, gpuAppearance, heightTick, gpuBuildContext, fill, refWorkspaceId, cardShape, cardScale]);
  // 첫 측정은 기다리되, 같은 준비 차례에서 추가 측정이 생겨도 이미 올린 아틀라스는 유지한다.
  const mountedGpu = useRef<{ sceneId: string; token: number } | null>(null);
  const keepGpu = mountedGpu.current?.sceneId === cardsSceneId && mountedGpu.current.token === gpu.mode.token;
  const showGpu = !!gpuModel && gpu.mode.phase !== "dom" && (gpu.mode.phase !== "preparing" || !gpuMeasureItems.length || keepGpu);
  useLayoutEffect(() => {
    mountedGpu.current = showGpu ? { sceneId: cardsSceneId, token: gpu.mode.token } : null;
  }, [showGpu, cardsSceneId, gpu.mode.token]);
  /** 측정 결과 반영 — 최신 요청(같은 씬·카드가 있고 지문이 그대로)일 때만. 늦은 결과는 버린다. 저장은 하지 않는다(화면 크기 값만). */
  const onGpuMeasured = (sceneId: string, results: GpuMeasureResult[], complete = true) => {
    if (sceneId !== cardsSceneId) return;
    const heights = unifiedEnabled ? { ...heightsRef.current } : null, widths = unifiedEnabled ? { ...widthsRef.current } : null;
    for (const r of results) {
      const card = cardsById.get(r.id);
      if (!card || gpuMeasureSignature(card, gpuMeasureContext) !== r.sig) continue;
      gpuMeasurementsRef.current.values.set(r.id, r);
      measuredSigRef.current[r.id] = unifiedEnabled && (card.kind === "memo" || card.kind === "table") ? measureSig(card) : r.sig;
      if (!r.h) continue; // 0 은 못 잰 것 — 옛 크기를 둔다(지문은 적어 같은 카드를 다시 고르지 않는다)
      if (heightsRef.current[r.id] !== r.h || gpuMeasuresWidth(card.kind) && widthsRef.current[r.id] !== r.w)
        gpuMeasuredSizeChanged.current = true;
      if (heights) heights[r.id] = r.h;
      else if (heightsRef.current[r.id] !== r.h) heightsRef.current = { ...heightsRef.current, [r.id]: r.h };
      if (gpuMeasuresWidth(card.kind)) {
        if (widths) widths[r.id] = r.w;
        else if (widthsRef.current[r.id] !== r.w) widthsRef.current = { ...widthsRef.current, [r.id]: r.w };
      }
    }
    if (heights && widths) { heightsRef.current = heights; widthsRef.current = widths; }
    // 하나의 판은 중간 결과를 보존하되 전부 잰 뒤 한 번 그린다. 입력으로 중단되어도 완료한 지문은 다시 재지 않는다.
    if (!unifiedEnabled || complete) {
      // A new text signature/row measurement refreshes the GPU card, not every size-dependent memo.
      if (!unifiedEnabled || gpuMeasuredSizeChanged.current) bumpHeights(n => n + 1);
      else bumpGpuMeasurements(n => n + 1);
      gpuMeasuredSizeChanged.current = false;
    }
  };
  /** GPU 단계의 읽기 동작 — 화면 좌표 아래 맨 앞 카드(그리는 쌓임과 같은 순서)의 크게 보기·정보. 덧판이 아직 안 떴거나 가려진 카드용. */
  /** 화면 좌표 아래 맨 앞 GPU 카드 — 그리는 쌓임 순서와 같다. covered = 그 카드보다 앞의 카드가 겹친다(덧판을 안 띄우는 카드) */
  const previousGpuHit = useRef<ReturnType<typeof buildHitIndex> | null>(null);
  const gpuHitIndex = useMemo(() => {
    const next = unifiedEnabled ? refreshHitIndex(previousGpuHit.current, gpuModel?.cards ?? [], gpuPositions, gpuScenePatch(gpuModel))
      : buildHitIndex((gpuModel?.cards ?? []).map(box => ({ ...box })));
    previousGpuHit.current = next;
    return next;
    // Positions are applied below every render; a model refresh must start at those same live positions.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gpuModel, unifiedEnabled]);
  updateHitIndex(gpuHitIndex, unifiedEnabled ? hitPositionChanges(gpuHitIndex, gpuPositions) : (gpuModel?.cards ?? []).map(box => {
    const point = gpuPositions?.get(box.id);
    return point ? { ...box, ...point, hitExtras: box.hitExtras?.map(extra => ({ ...extra,
      x: extra.x + point.x - box.x, y: extra.y + point.y - box.y })) } : box;
  }));
  const gpuTopAt = (clientX: number, clientY: number) => {
    const p = toCanvas(clientX, clientY);
    if (unifiedEnabled) { const offset = contentOffset.getSnapshot(); p.x -= offset.x; p.y -= offset.y; }
    const top = hitTop(gpuHitIndex, p.x, p.y);
    if (!top) return null;
    const t = top;
    const covered = isOccluded(gpuHitIndex, t);
    return { card: cardById(t.id), rect: t, covered };
  };
  const gpuReadAt = (clientX: number, clientY: number, what: "preview" | "info") => {
    const hit = gpuTopAt(clientX, clientY);
    const card = hit?.card;
    if (!hit || !card) return;
    if (card.kind === "page" && what === "preview") return openPageCard(card);
    if (card.kind === "view" && what === "preview") return openView(card.id);
    if (card.kind === "comfy" && card.comfyCfg?.content && what === "preview") {
      enterComfy(card.id);
      return;
    }
    if (card.kind === "list" && what === "preview") {
      // 리스트 — DOM 의 두 번 누름은 카드 안에서 펼쳐 순서를 바꾸는 편집이다(d670d568). 보기 모드에서는 모은 항목을 크게 보기 창으로 읽는다
      //  (생성물·레퍼런스 = 여러 장 넘기는 크게 보기, 글 = 글 보기 창). 가려진 카드에 덧판을 띄우면 앞 카드를 덮는다(계약 overlay)
      const li = collectListInputs(card.id, cardsById, resolvedEdges);
      if (li.kind === "text") {
        const texts = li.sourceIds.map((id) => effectiveTextOf(id, cardsById, resolvedEdges)).filter((t) => t.trim());
        if (texts.length) setViewTextModal(texts);
        return;
      }
      // 항목 해석은 그림(boardCanvasDraw 리스트)과 같다 — 생성 카드 = genId 없으면 첫 변형의 결과물, 레퍼런스 리스트 안의 생성 카드도 결과물(Codex 리뷰 2차)
      const items: PreviewItem[] = [];
      const pushGen = (gc: SceneCard | undefined) => {
        const gid = gc?.genId || (gc ? variantIds(gc)[0] : undefined);
        const g = generationForCard(gc, gid ? ownEntry(genData, gid) : undefined);
        const a = g?.assets?.[0];
        if (g && a) items.push({ url: a.file_path, type: a.type, name: g.prompt?.slice(0, 50) || "결과", genId: g.id, thumb: thumbOf(g),
          ...(gc?.kind === "generation" ? { sceneId: cardsSceneId, cardId: gc.id } : {}) });
      };
      if (li.kind === "generation") for (const id of li.generationCardIds) pushGen(cardById(id));
      else if (li.kind === "reference")
        for (const id of li.referenceCardIds) {
          const rc = cardById(id);
          if (rc && rc.kind !== "reference") {
            pushGen(rc);
            continue;
          }
          for (const r of rc?.refs ?? []) {
            const url = refMediaSrc(r);
            if (url) items.push({ url, type: refMediaType(r), name: r.name || "레퍼런스" });
          }
        }
      if (items.length) onPreview?.({ ...items[0], sceneId: undefined, cardId: undefined, items, index: 0 });
      return;
    }
    if ((card.kind === "generation" || card.kind === "kt") && card.genId) {
      const g = generationForCard(card, ownEntry(genData, card.genId));
      const a = g?.assets?.[0];
      if (!g || String(g.status) !== "done") return;
      if (what === "info") onInfo?.({ kind: "generation", gen: g, x: clientX, y: clientY, sceneId: cardsSceneId, cardId: card.id });
      else if (a) getNodePreview(card.id)({ url: a.file_path, type: a.type, name: g.prompt.slice(0, 50), genId: g.id });
    } else if (card.kind === "reference" && what === "preview") {
      const r = card.refs?.[0];
      const url = r ? refMediaSrc(r) : null;
      if (r && url) onPreview?.({ url, type: refMediaType(r), name: r.name || "레퍼런스" });
    }
  };
  // 덧판(마우스 올린 카드 한 장, 읽기 형태) — GPU 단계에서만
  const gpuOverlayRef = useRef<HTMLDivElement>(null);
  const [gpuOverlayPinned, setGpuOverlayPinned] = useState(false);
  useEffect(() => {
    if (!gpuView) {
      setGpuOverlayId(null);
      setGpuOverlayPinned(false);
    }
  }, [gpuView]);
  // 덧판에서 무언가 누른 카드 — 그 누름이 연 창(정보·크게 보기: 위에 뜬 창은 keyGate 가 센다)이 떠 있는 동안 덧판을 두고 새 덧판도 안 띄운다(계약 overlay)
  const gpuOverlayPopupRef = useRef<string | null>(null);
  const gpuOverlayIdRef = useRef(gpuOverlayId);
  gpuOverlayIdRef.current = gpuOverlayId;
  useSceneBadgeScale(canvasRef, cameraSource, hasResultBadges, !gpuView || unifiedView || gpuOverlayId !== null);
  const onGpuHover = useCallback((id: string | null) => {
    if (gpuOverlayPopupRef.current && gpuOverlayPopupRef.current === gpuOverlayIdRef.current && backgroundKeysBlocked()) return;
    gpuOverlayPopupRef.current = null;
    setGpuOverlayId(id);
  }, []);
  // 덧판이 뜨기 전의 첫 휠 — 글·리스트 카드 위면 그 자리에서 덧판을 바로 붙여, 속이 넘치면 그 속을 굴린다(DOM 판에서 넘치는 카드 위 휠이 줌이
  //  아니라 스크롤인 것과 같게 — 계약 overlay '첫 휠'). 안 넘치면 그대로 줌(useSceneViewport 의 휠)으로 간다. 가려진 카드는 덧판을 안 띄운다.
  const gpuTopAtRef = useRef(gpuTopAt);
  gpuTopAtRef.current = gpuTopAt;
  useEffect(() => {
    const board = scrollRef.current;
    if (!gpuView || unifiedView || !board) return;
    const onWheel = (e: WheelEvent) => {
      if ((e.target as HTMLElement).closest?.(".comfy-inside")) return;
      if ((e.target as HTMLElement).closest?.(".scene-gpu-overlay") || gpuOverlayPinned) return;
      const hit = gpuTopAtRef.current(e.clientX, e.clientY);
      const card = hit?.card;
      if (!card || hit.covered || (card.kind !== "text" && card.kind !== "list") || card.id === gpuOverlayIdRef.current) return;
      flushSync(() => onGpuHover(card.id));
      for (let n = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null; n && n !== board; n = n.parentElement) {
        const s = getComputedStyle(n);
        if ((s.overflowY === "auto" || s.overflowY === "scroll") && n.scrollHeight > n.clientHeight) {
          e.preventDefault();
          e.stopImmediatePropagation(); // 대상이 보드 자신이면(GPU 판은 누름을 안 받는다) 같은 요소의 줌 휠까지 막아야 한다
          n.scrollBy({ top: e.deltaY });
          return;
        }
        if (n.classList.contains("scene-gpu-overlay")) return;
      }
    };
    board.addEventListener("wheel", onWheel, { capture: true, passive: false });
    return () => board.removeEventListener("wheel", onWheel, { capture: true });
  }, [gpuView, unifiedView, gpuOverlayPinned, onGpuHover]);

  // 그림이 없거나 실행 중인 종류는 같은 산 카드로 둔다.
  const unifiedPaintCache = useMemo(() => new Map<string, { card: SceneCard; width: number; selected: boolean; parts: readonly object[]; box: UnifiedBox; scale: number; ports: ReturnType<typeof unifiedPorts>; reach: number }>(),
    [cardsSceneId, unifiedView, spot, metadataRevision, displayRevision, metadataScope, recentDoneVersion]);
  const unifiedBaseBoxes = useMemo(() => {
    if (!unifiedView) return [];
    const drawn = new Map(gpuModel?.cards.map(card => [card.id, card]));
    const fragments = new Map<string, { x: number; y: number; w: number; h: number }[]>();
    for (const part of [...(gpuModel?.rects ?? []), ...(gpuModel?.quads ?? [])]) if (part.owner) {
      const list = fragments.get(part.owner) ?? []; list.push(part); fragments.set(part.owner, list);
    }
    for (const id of unifiedPaintCache.keys()) if (!gpuAppearance.byId.has(id)) unifiedPaintCache.delete(id);
    const rank = (card: SceneCard) => spot?.hit.has(card.id) ? 3 : selected.has(card.id) ? 2 : variantIds(card).some(isRecentlyDone) ? 1 : 0;
    return [...gpuAppearance.visible].sort((a, b) => rank(a) - rank(b)).map((card, z) => {
      const original = drawn.get(card.id);
      const box = original ?? { id: card.id, x: card.x, y: card.y, w: widthOf(card), h: heightOf(card), z };
      const display = displayCardsById.get(card.id) ?? card, width = widthOf(card), picked = selected.has(card.id);
      const parts = fragments.get(card.id) ?? [], cached = unifiedPaintCache.get(card.id);
      if (cached && cached.width === width && cached.selected === picked && cached.card.kind === display.kind && cached.card.h === display.h
        && (cached.card.comfyCfg === display.comfyCfg || JSON.stringify(cached.card.comfyCfg) === JSON.stringify(display.comfyCfg))
        && cached.box.x === box.x && cached.box.y === box.y && cached.box.w === box.w && cached.box.h === box.h
        && cached.parts.length === parts.length && parts.every((part, i) => part === cached.parts[i])) {
        if (cached.box.z !== box.z) cached.box = { ...cached.box, z: box.z };
        return cached.box;
      }
      const scale = box.w / width, ports = unifiedPorts(display, box, scale, PORT_GAP, laneDelta, card.comfyCfg ? displayMetadata(card.comfyCfg.content) : undefined);
      const result = unifiedCardBox(box, { scale, ports, selected: picked,
        shadow: !["head", "stroke"].includes(card.kind),
        glow: (card.kind === "generation" || card.kind === "comfy" || card.kind === "kt") && variantIds(card).some(isRecentlyDone),
        fragments: parts.map(part => ({ ...part, x: part.x + box.x - (original?.x ?? box.x), y: part.y + box.y - (original?.y ?? box.y) })) });
      // 카드 밖의 포트·표 손잡이도 몸통 공간 색인으로 찾을 수 있도록 검색 여백을 미리 계산한다.
      let reach = 4 * scale;
      for (const port of ports) {
        const outside = Math.max(box.x - port.x, port.x - box.x - box.w, box.y - port.y, port.y - box.y - box.h);
        reach = Math.max(reach, outside + 10 * scale);
      }
      unifiedPaintCache.set(card.id, { card: display, width, selected: picked, parts, box: result, scale, ports, reach });
      return result;
    });
    // laneDelta는 모듈 함수; displayCardsById의 내용·Comfy 설명은 gpuAppearance와 metadataRevision/displayRevision/metadataScope로 갱신한다.
    // 포트·그림 크기는 heightTick·gpuModel, 막 끝난 빛남은 recentDoneVersion → gpuModel로 갱신한다. 위치는 아래에서 따로 옮긴다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unifiedView, gpuModel, gpuAppearance, selected, spot, heightTick, metadataRevision, displayRevision, metadataScope, unifiedPaintCache]);
  const unifiedBoxCache = useRef<{ base: readonly UnifiedBox[]; boxes: readonly UnifiedBox[] }>({ base: unifiedBaseBoxes, boxes: unifiedBaseBoxes });
  const unifiedBoxes = useMemo(() => {
    const cached = moveCache.current;
    if (cached?.baseBoxes === unifiedBaseBoxes && cached.display.positions === gpuPositions) {
      unifiedBoxCache.current = { base: unifiedBaseBoxes, boxes: cached.display.boxes };
      return cached.display.boxes;
    }
    const previous = unifiedBoxCache.current.base === unifiedBaseBoxes ? unifiedBoxCache.current.boxes : unifiedBaseBoxes;
    const boxes = unifiedBaseBoxes.map((base, i) => {
      const point = gpuPositions?.get(base.id) ?? cardsById.get(base.id) ?? base;
      if (previous[i].x === point.x && previous[i].y === point.y) return previous[i];
      if (base.x === point.x && base.y === point.y) return base;
      const dx = point.x - base.x, dy = point.y - base.y;
      const shift = (parts: UnifiedBox["paint"]) => parts?.map(part => ({ ...part, x: part.x + dx, y: part.y + dy }));
      return { ...base, x: point.x, y: point.y, surface: shift(base.surface), paint: shift(base.paint), hoverPaint: shift(base.hoverPaint) };
    });
    unifiedBoxCache.current = { base: unifiedBaseBoxes, boxes };
    return boxes;
  }, [unifiedBaseBoxes, gpuPositions, cardsById]);
  const baseGroupViews = useMemo(() => unifiedView ? new Map(groupViews.map(view => [view.g.id, view])) : null, [unifiedView, groupViews]);
  const moveContext = {}; // render-time changes invalidate the projection; pointer moves do not render this component.
  const moveTraceKey = unifiedView ? JSON.stringify(wireTrace) : "";
  const moveBasis = useMemo(() => ({}), [unifiedView, gpuModel, gpuBuildContext, gpuAppearance, groups, edges,
    spot, moveTraceKey, selected, unifiedBaseBoxes, genData, heightTick, cardScale, cardShape, canvasMediaRatios]);
  moveProjection.current = () => {
    const snapshot = canvasSession.movePreview.getSnapshot();
    if (!unifiedView || !snapshot || !gpuModel || !gpuPositions) return null;
    if (moveCache.current?.snapshot === snapshot && moveCache.current.context === moveContext) return moveCache.current.display;
    const cached = moveCache.current;
    // 첫 이동 상태만 바뀐 렌더와 위치 확정은 같은 그림을 쓴다. 모습·연결·그룹 변경은 다시 계산한다.
    if (cached?.snapshot === snapshot && cached.basis === moveBasis && (cached.basePositions === gpuPositions || cached.display.positions === gpuPositions || (gpuPositions.size === cached.display.positions.size
      && [...gpuPositions].every(([id, point]) => {
        const previous = cached.display.positions.get(id);
        return previous?.x === point.x && previous.y === point.y;
      })))) {
      cached.context = moveContext;
      return cached.display;
    }
    const movingCards = new Map(displayCardsById);
    for (const [id, point] of Object.entries(snapshot.positions)) {
      const card = movingCards.get(id);
      if (card) movingCards.set(id, { ...card, ...point });
    }
    const movingGroups = groups.map(group => snapshot.rects[group.id] ? { ...group, rect: snapshot.rects[group.id] } : group);
    const views = movingGroups.flatMap(group => {
      const base = baseGroupViews?.get(group.id);
      return base && !snapshot.rects[group.id] && !group.cardIds.some(id => snapshot.positions[id] || snapshot.ejected.has(id))
        ? [base] : deriveGroupViews([group], movingCards, card => ({ w: widthOf(card), h: heightOf(card) }), snapshot.ejected);
    });
    const groupBoxes = new Map(views.map(({ g, frame, bar }) => [g.id, g.collapsed ? bar : frame]));
    const endpoint = (id: string, output: boolean) => {
      const group = collapsedMemberOf.get(id);
      if (group) {
        const box = groupBoxes.get(group.id);
        return box ? { x: box.x + (output ? box.w : 0), y: box.y + box.h / 2 } : null;
      }
      const card = movingCards.get(id);
      // 기본 edgeGeometry도 barOut/barIn 뒤 카드 끝점에 스포트라이트를 적용한다.
      return card ? displayCardPoint(card, { x: card.x + (output ? widthOf(card) : 0), y: card.y + heightOf(card) / 2 }) : null;
    };
    const geometry = buildEdgeGeometry({ cacheKey: edgeGeometryBasis, edges: visibleEdges, cardsById: movingCards,
      cardSize: card => ({ w: widthOf(card), h: heightOf(card) }), transformPoint: displayCardPoint,
      laneDelta, edgeRoles, inEdges, inEdgesLaned, outEdges, bridgeEdges,
      groupBridges: groupBridges.flatMap(line => {
        const a = endpoint(line.from, true), b = endpoint(line.to, false);
        return a && b ? [{ ...line, a, b }] : [];
      }),
      portGap: PORT_GAP, comfyMetadata: displayMetadata,
    }, moveCache.current?.context === moveContext ? moveCache.current.edges : edgeGeometry);
    const trace = buildWireTraceGeometry(wireTrace, movingCards, card => {
      const scale = spot?.hit.has(card.id) ? SPOT_SCALE : 1;
      return { ...displayCardPoint(card, card), w: widthOf(card) * scale, h: heightOf(card) * scale };
    });
    const connections = buildGpuConnections({ ...makeGpuConnections(geometry, trace), curveTolerance: .5 },
      moveCache.current?.context === moveContext ? moveCache.current.connections : gpuConnectionCache.current);
    const positions = new Map(gpuPositions);
    for (const [id, point] of Object.entries(snapshot.positions)) {
      const base = cardsById.get(id), shown = positions.get(id);
      if (base && shown) positions.set(id, { x: shown.x + point.x - base.x, y: shown.y + point.y - base.y });
    }
    const changedPositions = new Map<string, { x: number; y: number }>();
    for (const id of new Set([...Object.keys(snapshot.positions), ...(moveCache.current?.display.changedPositions.keys() ?? [])])) {
      const point = positions.get(id);
      if (point) changedPositions.set(id, point);
    }
    const boxes = unifiedBoxes.map(base => {
      const point = positions.get(base.id);
      if (!point || (point.x === base.x && point.y === base.y)) return base;
      const shift = (parts: UnifiedBox["paint"]) => parts?.map(part => ({ ...part, x: part.x + point.x - base.x, y: part.y + point.y - base.y }));
      return { ...base, ...point, surface: shift(base.surface), paint: shift(base.paint), hoverPaint: shift(base.hoverPaint) };
    });
    const miniBoxes = mmShown.map(box => snapshot.positions[box.id] ? { ...box, ...snapshot.positions[box.id] } : box);
    const miniGroups = views.map(({ g, frame, bar }) => ({ id: g.id, ...(g.collapsed ? bar : frame), color: g.color, collapsed: !!g.collapsed }));
    const bounds = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
    for (const box of [...miniBoxes, ...miniGroups]) {
      bounds.minX = Math.min(bounds.minX, box.x); bounds.minY = Math.min(bounds.minY, box.y);
      bounds.maxX = Math.max(bounds.maxX, box.x + box.w); bounds.maxY = Math.max(bounds.maxY, box.y + box.h);
    }
    const lines = [...geometry.edges, ...geometry.groupBridges].map(line => {
      let cached = linePoints.current.get(line.id);
      if (!cached || cached.d !== line.d) { cached = { d: line.d, points: flattenPath(line.d, 16, .5) }; linePoints.current.set(line.id, cached); }
      return { id: line.id, points: cached.points };
    });
    const display: MoveDisplay = { positions, changedPositions, geometry: { ...connections, groups: groupBoxes }, boxes, groupBoxes,
      minimap: { boxes: miniBoxes, groups: miniGroups, bounds }, lines };
    moveCache.current = { snapshot, context: moveContext, basis: moveBasis, basePositions: gpuPositions, cards, model: gpuModel, origins: gpuOrigins,
      baseBoxes: unifiedBaseBoxes, display, edges: geometry, connections };
    return display;
  };
  useLayoutEffect(() => {
    if (!unifiedView) return;
    const update = (notification = false) => {
      const display = moveDrawing.getSnapshot();
      updateHitIndex(gpuHitIndex, hitPositionChanges(gpuHitIndex, (notification ? display?.changedPositions : display?.positions) ?? gpuPositions));
      const boxes = display?.groupBoxes ?? groupLabelBoxes;
      for (const [id, box] of boxes) {
        const label = groupLabelEls.current.get(id), frame = groupFrameEls.current.get(id);
        if (label) { label.style.left = box.x + "px"; label.style.top = box.y + "px"; }
        if (frame) { frame.style.left = box.x + "px"; frame.style.top = box.y + "px"; frame.style.width = box.w + "px"; frame.style.height = box.h + "px"; }
        const shield = groupShieldEls.current?.get(id);
        if (shield) { shield.style.left = box.x + "px"; shield.style.top = box.y + "px"; shield.style.width = box.w + "px"; shield.style.height = box.h + "px"; }
      }
    };
    update();
    return moveDrawing.subscribe(() => update(true));
  });
  useLayoutEffect(() => {
    // Resource failure/flag-off ends the held GPU gesture before the DOM fallback paints.
    if (!unifiedView) {
      if (gpuBodyMoveRef.current) settleDrag();
      if (!canvasSession.movePreview.getSnapshot()) return;
    }
    canvasSession.movePreview.acknowledge(cards, groups);
  });
  const unifiedOrderCards = unifiedView ? gpuAppearance.visible : visibleCards;
  const unifiedOrder = useMemo(() => new Map(unifiedOrderCards.map((card, i) => [card.id, i])), [unifiedOrderCards]);
  const unifiedPinned = new Set<string>();
  if (gpuResizeId) unifiedPinned.add(gpuResizeId);
  if (unifiedView) {
    // 검사 완료 렌더에서도 입력을 먼저 보존한다. 수명 훅의 layout effect보다 DOM 교체가 먼저다.
    const focusedCard = document.activeElement?.closest<HTMLElement>(".scene-card[data-id]");
    if (focusedCard && scrollRef.current?.contains(focusedCard)) unifiedPinned.add(focusedCard.dataset.id!);
    for (const id of [editTextId, cardMenu, modelModalId, comfyModalId, insideCard?.id, cullFitId, listPop?.id, tagEditCardId, ...(gpuBodyMoveRef.current ? [] : draggingIds)]) if (id) unifiedPinned.add(id);
    if (tempWire) unifiedPinned.add(tempWire.fromId);
    for (const card of visibleCards) {
      if (!BOARD_KINDS.has(card.kind) || boardRequiresDom(card, gpuBuildContext)) unifiedPinned.add(card.id);
      if (card.kind !== "comfy") continue;
      const runtimeRunning = comfyCardRuntime(scene, card.id)?.status === "running" ? true : scene.comfyCardRuns?.[card.id] ? false : undefined;
      if (comfyCardRunning(projectComfyCard(card, scene), comfyRunningScope(getAccountNamespace(), scene.id), runtimeRunning, runningComfyIds.has(card.id))
        || comfyBusy.has(comfyLoadKey(scene.id, card.id))) unifiedPinned.add(card.id);
    }
  }
  const hitReach = useMemo(() => unifiedBaseBoxes.reduce((max, box) =>
    Math.max(max, unifiedPaintCache.get(box.id)?.reach ?? 0), 0), [unifiedBaseBoxes, unifiedPaintCache]);
  const unifiedHit = (clientX: number, clientY: number): UnifiedHit | null => {
    // KT 는 GPU 그림이 없어 아래 색인에 없다. 늘 DOM 카드이므로 화면의 실제 원소로 판정한다.
    if (unifiedOrderCards.some(card => card.kind === "kt")) {
      const el = document.elementFromPoint(clientX, clientY), id = el?.closest<HTMLElement>(".scene-card-kt")?.dataset.id;
      const role = el?.closest<HTMLElement>(".scene-port")?.dataset.role as SceneEdgeRole | undefined;
      if (id) return role ? { id, part: "in", role } : { id, part: "card" };
    }
    const p = toCanvas(clientX, clientY);
    const offset = contentOffset.getSnapshot(); p.x -= offset.x; p.y -= offset.y;
    // 보통은 GPU 색인의 쌓임 순서 그대로다. 범위 선택 직후 React 반영 전의 누름만 새 선택을 적용한다.
    let ranks: Map<string, number> | undefined;
    if (selectedRef.current !== selected) {
      ranks = new Map();
      for (const [id, index] of unifiedOrder) {
        const layer = spot?.hit.has(id) ? 3 : selectedRef.current.has(id) ? 2 : gpuSelectionModel.current?.input.glow.has(id) ? 1 : 0;
        ranks.set(id, layer * unifiedOrder.size + index);
      }
    }
    const top = hitTop(gpuHitIndex, p.x, p.y, ranks);
    const nearby = queryRect(gpuHitIndex, { l: p.x - hitReach, t: p.y - hitReach, r: p.x + hitReach, b: p.y + hitReach });
    if (top && !nearby.includes(top)) nearby.push(top); // 몸통에서 떨어진 이름표
    const targets = nearby.flatMap(box => {
      const card = cardsById.get(box.id), cached = unifiedPaintCache.get(box.id);
      if (!card || !cached) return [];
      const dx = box.x - cached.box.x, dy = box.y - cached.box.y;
      const ports = dx || dy ? cached.ports.map(port => ({ ...port, x: port.x + dx, y: port.y + dy })) : cached.ports;
      return [{ ...box, scale: cached.scale, z: ranks?.get(box.id) ?? box.z, ports,
        tableSelected: card.kind === "table" && !card.locked && selectedRef.current.size === 1 && selectedRef.current.has(card.id),
        resizable: !isLockedNote(card) && !["reference", "head", "stroke", "input", "output", "table"].includes(card.kind), locked: lockedCardIds.has(card.id) }];
    });
    const hit = unifiedTargetAt(targets, p.x, p.y, top?.id);
    if (hit || top) return hit;
    const ids = unifiedEdgesAt(moveDrawing.getSnapshot()?.lines ?? unifiedLines, p.x, p.y), id = ids[ids.length - 1];
    return id ? { id, part: "edge" } : null;
  };
  unifiedHitRef.current = unifiedHit;
  const unified = useUnifiedBoard({
    enabled: unifiedView, sceneId: cardsSceneId, model: gpuModel, boxes: unifiedBoxes, moveBoxes: unifiedView ? moveBoxes : undefined, pinned: unifiedPinned, boardRef: scrollRef,
    hit: unifiedHit, blocked: () => switchingRef.current || pressStartedCovered() || railTool !== "select" || cutHeld || alignHeld,
    popupOpen: () => backgroundKeysBlocked() || !!(cardMenu || modelModalId || comfyModalId || listPop || viewTextModal || viewTimeline || tagEditCardId),
    cancelGesture: discardDrag,
    gpuBody: (hit, event) => {
      if (!gpuPositionOnly) return null;
      const stored = cardsRef.current.find(card => card.id === hit.id);
      const point = canvasSession.movePreview.getSnapshot()?.positions[hit.id];
      const card = stored && point ? { ...stored, ...point } : stored;
      if (!card || (card.kind !== "text" && (card.kind !== "memo" || isLockedNote(card) || !selectedRef.current.has(card.id)))) return null;
      // 복사(오른쪽 아래 24px)·손잡이·스크롤바·이름표와 떨어진 본문만 판정한다(scene.css).
      const p = toCanvas(event.clientX, event.clientY), w = widthOf(card), h = heightOf(card);
      if (p.x < card.x + 8 || p.x > card.x + w - 24 || p.y < card.y + 8 || p.y > card.y + h - 26) return null;
      if ((event.target as Element).closest('button, input, textarea, select, [contenteditable="true"], .scene-port, .scene-resize')) return null;
      const members = groupsRef.current.filter(group => !group.locked && selectedGroupIdsRef.current.has(group.id)).flatMap(group => group.cardIds);
      // 접힌 멤버도 같은 손잡이가 옮긴다. 그림 준비는 실제 보이는 대상만 확인한다.
      const targets = sceneCardMoveTargets(card.id, selectedRef.current, lockedCardIdsRef.current, members).filter(id => gpuHitIndex.byId.has(id));
      // 메모 단독 누름·편집은 그대로, 이미 고른 묶음의 본문 끌기만 GPU로 보낸다.
      return card.kind === "memo" && targets.length < 2 ? null : targets;
    },
    startBody: (id, event) => {
      onBoardMouseDownCapture(event);
      gpuBodyMoveRef.current = true;
      onCardBodyDown(event, id);
    },
    startGeometry: (hit, event, target) => {
      const forwarded = { ...event, target, currentTarget: scrollRef.current!, preventDefault: () => event.preventDefault(), stopPropagation: () => event.stopPropagation() } as React.MouseEvent;
      onBoardMouseDownCapture(forwarded);
      if (hit.part === "out") onOutPortDown(forwarded, hit.id);
      else if (hit.part === "resize") onResizeDown(forwarded, hit.id);
      else if (hit.part === "table-resize") onTableDrag({ ...forwarded, currentTarget: target } as React.MouseEvent, hit.id, { type: "whole", edge: hit.handle });
      else if (hit.part === "edge") {
        const line = unifiedLines.find(line => line.id === hit.id);
        if (line) onEdgeDown(forwarded, line);
      }
      else onMouseDown(forwarded);
    },
  });
  useEffect(() => {
    if (unifiedView && window.__mvhubUnifiedProbe) {
      window.__mvhubUnifiedProbe.selectedCount = selected.size;
      window.__mvhubUnifiedProbe.selectedGroupCount = selectedGroupIds.size;
    }
  }, [unifiedView, selected, selectedGroupIds]);
  useLayoutEffect(() => {
    if (!unifiedView && marqueePreviewRef.current) {
      paintMarqueePreview(null, null);
      marqueePreviewRef.current = null;
      unified.preview(null);
    }
    const preview = marqueePreviewRef.current;
    if (unifiedView && preview) {
      paintMarqueePreview(preview.cards, preview.groups);
      gpuSelectionPreviewRef.current?.(preview.cards, preview.groups, preview.order);
    } else if (unifiedView) {
      // 머리 첫 이동의 그룹 선택도 같은 부분 쓰기로 반영한다. 카드 쌓임·그림은 그대로다.
      gpuSelectionPreviewRef.current?.(null, selectedGroupIds, []);
    }
  });
  interactingRef.current = () => moveHeldRef.current || (unifiedView && unified.isInteracting());

  const renderCard = (card: SceneCard) => {
          const sel = selected.has(card.id);
          const isRef = card.kind === "reference";
          const autoH = isAutoCard(card); // 레퍼런스·Input·Output = 내용에 맞춘 자동 높이(고정 height 미지정)
          const autoSize = isAutoSize(card); // head = 폭·높이 모두 자동(글씨에 맞춰 박스가 줄고 늘어남)
          const isGen = card.kind === "generation";
          const g = (isGen && card.genId ? generationForCard(card, ownEntry(genData, card.genId)) : null) ?? null; // 바인딩된 실제 생성물
          const tagGeneration = card.kind === "kt" && card.genId ? ownEntry(genData, card.genId) : g;
          const tagEdit = {
            active: card.id === tagEditCardId && (!tagEditNodeGenId || tagEditNodeGenId === tagGeneration?.id) && !!onSetTags,
            hasAutoTags: !!onSetAutoTags,
            autoTagOptions: autoTagOptions ?? NO_TAG_OPTIONS,
            applyCardTags: cardFns.applyCardTags,
            applyCardAutoTags: cardFns.applyCardAutoTags,
            applyCardWorkspace: onWorkspaceCommand ? cardFns.applyCardWorkspace : undefined, // 있을 때만 — 카드가 '있나'를 본다
            close: cardFns.closeTagEdit,
          };
          const showNode = card.kind === "kt" ? !!tagGeneration?.assets?.length && !tagGeneration.deleted : !!g && String(g.status) === "done"; // 완료 → 히스토리 카드로 표시
          // 빨간 테두리 = 서버 원본과 연결 안 됨 — 서버 어디에도 없음·판정 보류(Jay 2026-09-30: 후보 여럿·사본도 빨강).
          //  '이 PC 에만'(가진 사람)은 오른쪽 위 마크만(Jay 2026-09-29, 09-30 유지), 판정 못 끝냄(incomplete)은 빨강 아님.
          const missingHere = (refs: SceneRef[] | undefined) =>
            !!refs?.some((r) => {
              const status = refServerStatus(refWorkspaceId, r);
              return status === "missing" || status === "held";
            });
          // 리스트가 모은 것 — 색(lk-*, Jay 2026-10-29)과 서버에 없는 레퍼런스 판정에 같이 쓴다
          const listIn = card.kind === "list" ? collectListInputs(card.id, cardsById, resolvedEdges) : null;
          const kindCls =
            card.kind === "reference"
              ? "scene-card-ref" +
                (card.refs?.[0]?.origin === "asset" ? " from-asset" : "") +
                (missingHere(card.refs) ? " off-server" : "")
              : card.kind === "generation"
                ? "scene-card-gen"
                : "scene-card-" +
                  card.kind +
                  (listIn ? " lk-" + listIn.kind : "") +
                  // 리스트 — 모은 레퍼런스 카드에 서버 어디에도 없는 참조가 하나라도 있으면 빨간 테두리(Jay 2026-09-29)
                  //  레퍼런스 항목만 본다 — 섞인 리스트의 생성물 항목의 refs 는 그 카드의 입력이다(2026-10-22)
                  (listIn?.referenceCardIds.some((rid) => {
                    const item = cardsById.get(rid);
                    return item?.kind === "reference" && missingHere(item.refs);
                  })
                    ? " off-server"
                    : ""); // text/model/list
          // 빠른 그리기가 켜져 있고(위 moveDraw) 이 카드가 끌리고 있으면 그 끌기 전 자리 — 바깥 틀은 translate 로 그리고,
          //  속(memo 다섯 종류)에는 자리만 다른 카드를 다시 넘기지 않는다. 속에 넘기는 다른 값(선택·결과·크기…)은 그대로 넘긴다.
          const origin = moveDraw?.at[card.id];
          const inner = moveDraw && origin ? moveInnerCard(moveDraw, card) : card;
          return (
            <div
              key={card.id}
              ref={(el) => {
                cardEls.current[card.id] = el;
                if (el && nativeDragTraceEnabled()) traceNativeDropDom(canvasSession.target, card.id);
              }}
              className={
                "scene-card " +
                kindCls +
                (sel ? " sel" : "") +
                ((card.kind === "generation" || card.kind === "comfy" || card.kind === "kt") && variantIds(card).some(isRecentlyDone) ? " glow" : "") + // 방금 생성됨 — 라임 glow(클릭 시 해제, comfy 완료도 포함 #1b)
                (editTextId === card.id ? " editing" : "") + // 편집 중 — head 이중 외곽선 방지 등
                (showNode ? " has-node" : "") + // 완료 결과가 있으면 히스토리 노드가 카드 뼈대를 대체
                spotCls(card.id) // 필터 스포트라이트 — 맞는 생성 카드는 떠오르고 나머지는 흐림
              }
              {...(lockedCardIds.has(card.id) ? { inert: "" } : {})}
              data-id={card.id}
              onClick={card.kind === "table" ? event => { if (event.target === event.currentTarget) selectTablePart({ cardId: card.id }); } : undefined}
              data-linked={linkedPorts.get(card.id)} // 선이 닿은 포트(scene.css 의 작은 빈 원)
              data-layer-move={origin ? "" : undefined} // 끄는 동안만 — 값 0 애니메이션을 거는 표식(styles/scene.css)
              style={{
                // 끄는 중: left/top 은 끌기 전 자리에 두고 translate 로 지금 좌표까지 옮긴다. 이동량은 캔버스 좌표 그대로다
                //  (줌은 캔버스 층의 scale 이 곱한다 — 여기서 곱하지 않는다). 둘을 이 한 객체에서 낸다: 더한 값이 늘 지금 좌표다.
                left: origin ? origin.x : card.x,
                top: origin ? origin.y : card.y,
                ...(origin ? { translate: `${card.x - origin.x}px ${card.y - origin.y}px` } : null),
                ...(autoSize ? {} : { width: widthOf(card), ...(card.kind === "table" ? { minHeight: tableMinimumSize(card.table).h } : card.kind === "memo" ? { minHeight: normalizeMemoCard(card).h } : autoH ? {} : { height: heightOf(card) }) }),
              }}
              // View=재생, 모델=모달, 리스트=그 자리에서 크게. 레퍼런스는 각 썸네일 더블클릭으로 큰화면(아래). 생성 카드는 각자 처리.
              onDoubleClick={
                card.kind === "page" ? event => { event.stopPropagation(); openPageCard(card); } : card.kind === "comfy" && card.comfyCfg?.content
                  ? (event) => {
                      // 결과(.scene-comfynode-outputs)의 더블클릭은 결과 크게 보기만 — 안으로 들어가지 않는다(Jay 11-27)
                      if ((event.target as HTMLElement).closest("button, input, textarea, select, .scene-port, .scene-resize, .scene-comfynode-outputs")) return;
                      event.stopPropagation();
                      enterComfy(card.id);
                    }
                  : card.kind === "view"
                  ? () => openView(card.id)
                  : card.kind === "model"
                    ? () => setModelModalId(card.id)
                    : card.kind === "list"
                      ? (e) => {
                          // 행 미리보기·결과 수·복사 단추·연결점·손잡이를 두 번 누른 것은 그 단추의 일이다
                          if ((e.target as HTMLElement).closest(".scene-listrow-view, .scene-listrow-count, .scene-copy-btn, .scene-port, .scene-resize")) return;
                          const k = collectListInputs(card.id, cardsById, resolvedEdges).kind;
                          if (k !== "reference" && k !== "generation" && k !== "text" && k !== "set") return;
                          setSelected(new Set([card.id])); // 순서 끌기는 리스트만 선택됐을 때만 된다(텍스트 노드의 두 번 누름과 같다)
                          setListPop({ id: card.id });
                        }
                      : card.kind === "render"
                        ? (e) => {
                            // 렌더도 리스트처럼 그 자리에서 크게 펼쳐 순서를 바꾼다(Jay 2026-12-03 시안 A) — 줄의 단추·체크·막대를 두 번 누른 것은 그것의 일
                            if ((e.target as HTMLElement).closest(".scene-listrow-view, .scene-listrow-count, .scene-listrow-check, .scene-cardgen-bar, .scene-port, .scene-resize")) return;
                            if (!collectRenderGenCardIds(card.id, cardsById, resolvedEdges).length) return;
                            setSelected(new Set([card.id]));
                            setListPop({ id: card.id });
                          }
                        : undefined
              }
            >
              {isRef ? (
                <ReferenceCard
                  card={inner}
                  fill={fill}
                  thumbRatio={refThumbRatio(card)}
                  workspaceId={refWorkspaceId}
                  getGen={cardFns.getGen}
                  onInfo={onInfo}
                  onPreview={onPreview}
                  onOutPortDown={cardFns.onOutPortDown}
                  onBroken={cardFns.onBroken}
                />
              ) : card.kind === "text" ? (
                <TextCard
                  card={card}
                  cardsById={cardsById}
                  resolvedEdges={resolvedEdges}
                  genData={genData}
                  missingIds={missingIds}
                  editing={editTextId === card.id}
                  caretPosRef={caretPosRef}
                  setEditTextId={setEditTextId}
                  setSelected={setSelected}
                  setNodeText={cardFns.setNodeText}
                  flushPending={cardFns.flushPending}
                  onOutPortDown={cardFns.onOutPortDown}
                  onResizeDown={onResizeDown}
                />
              ) : card.kind === "set" ? (
                <SetCard selected={sel} assetCount={assetFolderCounts[card.id]} display={setShots.get(card.id)}
                  catalog={ktSets.has(card.id) ? ktCatalog : undefined}
                  setShot={cardFns.setNodeSetShot}
                  card={inner}
                  setFolder={cardFns.setNodeSetFolder}
                  setTagsText={cardFns.setNodeSetTagsText}
                  flushPending={cardFns.flushPending}
                  requestFit={cardFns.requestFit}
                  onOutPortDown={cardFns.onOutPortDown}
                  onResizeDown={onResizeDown}
                />
              ) : card.kind === "model" ? (
                <ModelCard card={inner} svgRefBlocked={svgConflicts.modelNodeIds.has(card.id)} onOutPortDown={cardFns.onOutPortDown} onResizeDown={onResizeDown} />
              ) : card.kind === "list" ? (
                <ListCard
                  card={card}
                  cardsById={cardsById}
                  resolvedEdges={resolvedEdges}
                  genData={genData}
                  disabledIds={disabledIds}
                  missingIds={missingIds}
                  rowSel={rowSel}
                  reorderFrom={reorderFrom}
                  cardWidth={widthOf(card)}
                  workspaceId={refWorkspaceId}
                  toggleRowSel={cardFns.toggleRowSel}
                  startReorder={cardFns.startReorder}
                  getNodePreview={getNodePreview}
                  setCardMenu={setCardMenu}
                  addListAsReference={cardFns.addListAsReference}
                  toggleListSplit={cardFns.toggleListSplit}
                  toggleListResult={cardFns.toggleListResult}
                  onOutPortDown={cardFns.onOutPortDown}
                  onResizeDown={onResizeDown}
                  expanded={listPop?.id === card.id}
                  onCollapse={cardFns.closeListPop}
                />
              ) : card.kind === "view" ? (
                <ViewCard
                  card={card}
                  cardsById={cardsById}
                  resolvedEdges={resolvedEdges}
                  buildViewClips={buildViewClips}
                  playView={playView}
                  setViewTextModal={setViewTextModal}
                  onResizeDown={onResizeDown}
                />
              ) : card.kind === "output" ? (
                <OutputCard
                  card={card}
                  sel={sel}
                  edges={edges}
                  cardsById={cardsById}
                  setNodeText={setNodeText}
                  flushPending={flushPending}
                />
              ) : card.kind === "input" ? (
                <InputCard
                  card={card}
                  sel={sel}
                  cards={cards}
                  cardsById={cardsById}
                  edges={edges}
                  setNodeChannel={setNodeChannel}
                  onOutPortDown={onOutPortDown}
                />
              ) : card.kind === "render" ? (
                <RenderCard
                  card={card}
                  sel={sel}
                  cardsById={cardsById}
                  resolvedEdges={resolvedEdges}
                  genData={genData}
                  disabledIds={disabledIds}
                  missingIds={missingIds}
                  rowSel={rowSel}
                  reorderFrom={reorderFrom}
                  showRenderBar={!!onRenderCards}
                  toggleRowSel={toggleRowSel}
                  toggleRenderCheck={toggleRenderCheck}
                  startReorder={startReorder}
                  getNodePreview={getNodePreview}
                  setCardMenu={setCardMenu}
                  setCardBatch={setCardBatch}
                  orchestrateRender={orchestrateRender}
                  onOutPortDown={onOutPortDown}
                  onResizeDown={onResizeDown}
                  expanded={listPop?.id === card.id}
                  onCollapse={cardFns.closeListPop}
                />
              ) : card.kind === "comfy" ? (
                <ComfyCard
                  card={projectComfyCard(card, scene)}
                  runtimeRunning={comfyCardRuntime(scene, card.id)?.status === "running" ? true : scene.comfyCardRuns?.[card.id] ? false : undefined}
                  runningScope={comfyRunningScope(getAccountNamespace(), scene.id)}
                  sel={sel}
                  toolbar={showSelectionToolbar && sel && selected.size === 1 && selectedGroupIds.size === 0 ? { box: cardRect(card), boardRef: scrollRef, canvasRef, cameraSource } : null}
                  fill={fill}
                  width={widthOf(card)}
                  height={heightOf(card)}
                  runningLocal={runningComfyIds.has(card.id)}
                  loadingWorkflow={comfyBusy.has(comfyLoadKey(scene.id, card.id))}
                  laneDelta={laneDelta}
                  getNodePreview={getNodePreview}
                  lastViewed={genViews.lastCardId === card.id}
                  graph={{ cards, cardsById, edges, refParents, genData, missingIds }}
                  hist={{
                    ...historyFilters,
                    sConfirm,
                    canFinalize,
                    onSClick: onNodeSClick,
                    onSConfirmYes: onNodeSConfirmYes,
                    onSConfirmNo: onNodeSConfirmNo,
                    onInfo,
                    onRegenerate,
                    onTag: onSetTags ? onNodeTag : undefined,
                    onOpenComments,
                  }}
                  tagEdit={{
                    cardId: tagEditCardId,
                    nodeGenId: tagEditNodeGenId,
                    enabled: !!onSetTags,
                    hasAutoTags: !!onSetAutoTags,
                    autoTagOptions: autoTagOptions ?? [],
                    applyCardTags,
                    applyCardAutoTags,
                    applyCardWorkspace,
                    close: () => {
                      setTagEditCardId(null);
                      setTagEditNodeGenId(null);
                    },
                  }}
                  actions={{
                    applyComfyApi,
                    pickComfyFile,
                    enterComfy,
                    setComfyModalId,
                    refreshComfy,
                    setComfyParam,
                    flushPending,
                    runComfy,
                    rerunComfy,
                    setCardMenu,
                    setCardBatch,
                    onOutPortDown,
                    onResizeDown,
                    requestFit,
                  }}
                />
              ) : card.kind === "head" ? (
                <HeadCard
                  card={inner}
                  editing={editTextId === card.id}
                  setEditTextId={setEditTextId}
                  setNodeText={cardFns.setNodeText}
                  flushPending={cardFns.flushPending}
                />
              ) : card.kind === "kt" ? (
                <>
                  <KtCard hist={resultHist} editable={cardEditAllowed && !switchingRef.current} sel={sel} width={widthOf(card)} height={heightOf(card)} fill={fill}
                    missingIds={missingIds} card={card} sceneId={cardsSceneId} cardsById={cardsById} edges={edges} laneDelta={laneDelta}
                    workspace={workspaceContext} generations={genData} onPreview={getNodePreview(card.id)}
                    onOutPortDown={cardFns.onOutPortDown} variantCount={variantBadgeCount(card, genData, isGenGone)} onVariants={() => setCardMenu(card.id)}
                    onResults={showObjectToolbar ? (ids, restored) => cardsSceneIdRef.current === cardsSceneId
                      && commitDocument({ type: "addKtResults", cardId: card.id, ids, restored }) : undefined}
                    open={showObjectToolbar && sel && selected.size === 1 && selectedGroupIds.size === 0}
                    onConfig={(cardId, patch) => { commitDocument({ type: "editKtConfig", cardId, patch }); }} />
                  {tagGeneration && tagEdit.active && <ResultTagEditor g={tagGeneration} tagEdit={tagEdit} />}
                </>
              ) : card.kind === "stroke" ? (
                <StrokeCard card={inner} />
              ) : card.kind === "page" ? (
                <PageCard page={card.pageId && entryOf(pageList, scene.id, card.pageId)?.id === card.id ? pageList.find(item => item.id === card.pageId) : undefined} count={card.pageId ? childrenOf(pageList, card.pageId).length : 0}
                  onRename={showObjectToolbar && ownsTabList() && !currentSceneWindow() ? onRenamePage : undefined} />
              ) : card.kind === "table" ? (
                <TableCard card={inner} selected={sel && selected.size === 1 && selectedGroupIds.size === 0 && showObjectToolbar} selection={tableSelection}
                  onSelection={next => selectTablePart(freshTableRef.current === card.id ? { cardId: card.id } : next)} onEdit={action => {
                    const changed = editSelectedTable(card.id, action), current = cardsRef.current.find(item => item.id === card.id);
                    return current && (changed || (action.type === "text" && current.table?.cells[action.row]?.[action.col] === action.text)) ? current : false;
                  }} onDrag={onTableDrag}
                  onHeight={onMemoHeight} flushPending={flushPending} registerInput={finish => { tableInputRef.current = finish; }} />
              ) : card.kind === "memo" ? (
                <MemoCard card={inner} editing={editTextId === card.id} setEditTextId={setEditTextId} setNodeText={cardFns.setNodeText}
                  flushPending={cardFns.flushPending} onResizeDown={onResizeDown} onHeight={onMemoHeight} />
              ) : (
                <GenerationCard
                  sceneId={cardsSceneId}
                  card={inner}
                  sel={sel}
                  g={g}
                  variantCount={variantBadgeCount(inner, genData, isGenGone)}
                  showNode={showNode}
                  waiting={comfyWaitingIds.has(card.id) || genWaitingFromComfy.has(card.id)}
                  genMissing={!!card.genId && missingIds.has(card.genId)}
                  genKnown={!inner.genId || !answeredIds || answeredIds.has(inner.genId)}
                  width={widthOf(card)}
                  height={heightOf(card)}
                  fill={fill}
                  selectedOnly={selected.size === 1}
                  refOver={refOver?.id === card.id ? refOver.items : null}
                  laneDelta={laneDelta}
                  getNodePreview={getNodePreview}
                  lastViewed={genViews.lastCardId === card.id}
                  hist={resultHist}
                  actions={{
                    setCardMenu,
                    setCardBatch: cardFns.setCardBatch,
                    orchestrateGenerate: cardFns.orchestrateGenerate,
                    showGenerateBar: !!onGenerateCard,
                    onRecover:
                      onCanvasRecoveryCandidates && onCanvasRecoveryClaim
                        ? cardFns.openCanvasRecovery
                        : undefined,
                    onOutPortDown: cardFns.onOutPortDown,
                    onResizeDown,
                  }}
                  tagEdit={tagEdit}
                />
              )}
            </div>
          );
  };

  // GPU 판의 SET 카드는 읽기 그림이라 폴더를 못 받는다 — 판이 손가락 아래 SET 을 찾아 편집 형태(SetCard)와 같게 넣는다(Jay 2026-12-18).
  //  undefined = 폴더 끌기가 아니거나 판 위 창(기존 놓기), null = SET 이 아닌 곳.
  const folderDropSet = (e: ReactDragEvent) => {
    if (!unifiedView || ![DRAG_TYPES.folder, DRAG_TYPES.assetFolder].some((type) => e.dataTransfer.types.includes(type))) return undefined;
    const target = e.target as Element;
    if (target.closest?.(SCENE_WINDOW_SELECTOR) || !e.currentTarget.contains(target)) return undefined;
    // 바꾸는 중·결과 창 끌기·보기 모드·다른 창이 연 캔버스는 기존 놓기가 거절·안내한다(Codex 리뷰)
    if (switchingRef.current || isResultNativeDragActive() || (gpuFlag && !gpuEditRef.current) || !ownsScene(canvasSceneTarget(sceneIdRef.current))) return undefined;
    const id = unifiedHit(e.clientX, e.clientY)?.id;
    return id && cardsById.get(id)?.kind === "set" ? id : null;
  };
  const onBoardDragOver = (e: ReactDragEvent) => {
    const setId = folderDropSet(e);
    if (setId === undefined) return onDragOver(e);
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = setId ? "copy" : "none";
  };
  const onBoardDrop = (e: ReactDragEvent) => {
    const setId = folderDropSet(e);
    if (setId === undefined) return onDrop(e);
    e.preventDefault();
    e.stopPropagation();
    const folder = setId && parseSceneFolderDrag(e.dataTransfer.getData(DRAG_TYPES.assetFolder) || e.dataTransfer.getData(DRAG_TYPES.folder));
    if (!setId || !folder) return;
    cardFns.setNodeSetFolder(setId, folder);
    cardFns.requestFit(setId);
  };

  return (
    <div
      className={"scene-board" + (cutHeld ? " cutting" : "") + (tempWire ? (tempWire.rev ? " wiring wiring-src" : " wiring") : "") + (railTool === "select" ? "" : ` tool-${railTool}`)}
      // 씬을 바꾸는 틈 — 그려진 카드는 떠난 씬의 것이다. 칠하지 않는다(scene.css): 칠하면 새 탭 아래 이전 씬이 한 번 보였다(70회차 격리 실측 3/3)
      data-switching={cardsSceneId !== scene.id ? "" : undefined}
      ref={scrollRef}
      tabIndex={-1}
      // 씬을 바꾸는 틈(switchingRef)에는 보드를 누를 수 없다 — 아직 보이는 것은 떠난 씬의 카드다. 틈에 시작한 끌기·크기 조절이 틈이 끝난
      //  뒤에 놓이면 옛 시작값이 새 씬의 카드·그룹에 섞이고, Comfy 실행 단추는 옛 카드로 실행을 건다(Codex 코드 리뷰 — React 18
      //  타입에 inert 가 없어 spread 로 넘긴다). 키는 아래 useSceneKeyboardShortcuts 의 isFrozen 이 막는다.
      {...(cardsSceneId !== scene.id ? { inert: "" } : {})}
      data-gpu={gpuActive ? gpu.mode.phase : undefined}
      data-unified-board={unifiedView ? "" : undefined}
      data-unified-enabled={unifiedEnabled ? "" : undefined}
      // 필터 스포트라이트 — 바탕을 어둡게 하고 떠오른 카드의 테두리·빛 색(--spot)을 준다(scene.css)
      data-spot={spot ? "" : undefined}
      style={spot ? ({ "--spot": spot.color ?? "var(--accent)" } as CSSProperties) : undefined}
      // GPU 보기 모드 — 판(배경·카드) 누름은 캡처에서 자식에 닿기 전에 거절하고 안내 한 번(가운데 버튼 화면 이동만 남김). 덧판(읽기 카드)·판 밖
      //  창·단추의 누름은 그대로 둔다 — 아래 onMouseDown 이 보드 동작(고르기·끌기·범위 선택)만 막는다.
      onPointerDownCapture={unifiedView ? e => { settleBoardMarquee(); unified.pointerDown(e); } : undefined}
      onPointerUpCapture={unifiedView ? unified.pointerUp : undefined}
      onMouseDownCapture={(e) => {
        if (unifiedView && unified.mouseDown(e)) return;
        railClickBlocked.current = false;
        if (e.button === 0 && railTool !== "select" && showObjectToolbar && !insideCard && !pressStartedCovered() && !(e.target as HTMLElement).closest?.(".comfy-inside, [data-comfy-enter], .scene-gpu-overlay") && onGpuPlate(e)) {
          e.preventDefault(); e.stopPropagation(); railClickBlocked.current = true;
          settleDrag();
          if (railTool === "hand") {
            scrollRef.current?.focus({ preventScroll: true });
            beginPan(e, beginDrag, settleDrag, true);
          } else if (railTool === "draw") {
            finishTableEditing(); flushPending();
            scrollRef.current?.focus({ preventScroll: true });
            onDrawDown(e);
            drawStarted.current?.();
          } else if (railTool === "page") {
            const at = toCanvas(e.clientX, e.clientY);
            void placePage({ x: Math.round(at.x), y: Math.round(at.y) });
          } else if (railTool === "table") {
            // 표 도구(Jay 12-10 시안 v5, MV board 와 같음): 누른 채 끌어 행·열을 정하고, 놓으면 미리보기, 한 번 더 누르면 그 칸 수로 만든다.
            //  끌지 않고 누르기만 하면 기본 3×3 미리보기. 누른 곳이 한 모서리라 왼쪽·위로 끌어도 된다.
            const ghost = tableGhostRef.current;
            if (ghost?.placed) {
              const id = uid();
              if (commitDocument({ type: "createTable", id, position: { x: ghost.x, y: ghost.y }, rows: ghost.rows, cols: ghost.cols })) {
                setTableGhost(null); setSelected(new Set([id])); setSelectedGroupIds(new Set()); setTableSelection({ cardId: id }); setRailTool("select");
              }
            } else {
              const at = toCanvas(e.clientX, e.clientY), sx = e.clientX, sy = e.clientY;
              const place = () => setTableGhost(current => current && { ...current, placed: true });
              let moved = false, last = { x: Math.round(at.x), y: Math.round(at.y), rows: 3, cols: 3, placed: false };
              setTableGhost(last);
              beginDrag(m => {
                if (!moved && Math.abs(m.clientX - sx) + Math.abs(m.clientY - sy) < 4) return;
                moved = true;
                const next = { ...tableDragSize(at, toCanvas(m.clientX, m.clientY)), placed: false };
                // 칸 수·자리가 그대로면 상태를 건드리지 않는다 — 판 전체를 다시 그리지 않게(12-10 실측: 60걸음에 63번 → 칸이 바뀔 때만)
                if (next.rows === last.rows && next.cols === last.cols && next.x === last.x && next.y === last.y) return;
                last = next;
                setTableGhost(next);
              }, place, place, undefined, () => setTableGhost(null)); // Esc(끄는 중) = 미리보기만 지운다
            }
          } else if (railTool === "memo") {
            const at = toCanvas(e.clientX, e.clientY), id = uid();
            if (commitDocument({ type: "createMemo", id, position: { x: Math.round(at.x), y: Math.round(at.y) }, bg: memoColor, author: cleanMemoAuthor(memoAuthor) })) {
              setSelected(new Set([id])); setSelectedGroupIds(new Set()); setEditTextId(id); setRailTool("select");
            }
          } else if (railTool === "head") {
            const at = toCanvas(e.clientX, e.clientY), id = createNode("head", { x: Math.round(at.x), y: Math.round(at.y) });
            if (id) { setSelectedGroupIds(new Set()); setEditTextId(id); setRailTool("select"); }
          }
          return;
        }
        const lockedId = lockedCardTarget(e.target);
        if (lockedId && e.button !== 1) {
          e.preventDefault(); e.stopPropagation();
          if (e.button === 0) {
            const group = groupsRef.current.find(group => group.locked && group.cardIds.includes(lockedId));
            if (group) selectLockedGroup(e, group.id);
          }
          return;
        }
        if ((e.target as HTMLElement).closest?.(".comfy-inside, [data-comfy-enter]")) return;
        if (gpuView && (e.target as HTMLElement).closest?.(".scene-gpu-overlay")) gpuOverlayPopupRef.current = gpuOverlayId; // 덧판에서 연 창이면 덧판을 둔다
        if (gpuFlag && !gpuEditRef.current && e.button !== 1 && onGpuPlate(e)) {
          e.stopPropagation();
          gpu.refuse();
          return;
        }
        onBoardMouseDownCapture(e);
      }}
      onMouseDown={(e) => {
        if (gpuFlag && !gpuEditRef.current && e.button !== 1) return;
        onMouseDown(e);
      }}
      // 문맥 메뉴도 캡처에서 — 버블이면 검사 중 보이는 DOM 카드의 메뉴(결과 수·카드 메뉴)가 먼저 열렸다(Codex 리뷰 2차)
      onContextMenuCapture={gpuFlag ? (e) => {
        if (unifiedView && !contextMenuCovered(e.button) && unified.contextMenu(e)) return;
        if (!gpuEditRef.current && onGpuPlate(e)) {
          e.preventDefault();
          e.stopPropagation();
          gpu.refuse();
        }
      } : undefined}
      onFocus={gpuFlag ? (e) => setBoardTyping(isSceneTextEntryTarget(e.target as HTMLElement)) : undefined}
      onBlur={gpuFlag ? () => setBoardTyping(false) : undefined}
      // 검사(probing) 중엔 DOM 카드가 보이지만 보기 모드다 — 카드의 클릭(Generate·S·↻ 같은 단추 — 키보드 Enter·Space 로 난 클릭 포함)·두 번 누름(리스트 카드 안
      //  펼치기·모델 설정 창 등)이 카드에 닿지 않게 캡처에서 막는다. 누름은 위 onMouseDownCapture 가 막지만 click 은 따로 온다(11-11 리뷰 2차: 보기 모드에서 유료 생성).
      onClickCapture={(e) => { if (unifiedView && unified.click(e)) return; if ((railClickBlocked.current || railTool === "hand") && onGpuPlate(e)) { railClickBlocked.current = false; e.preventDefault(); e.stopPropagation(); return; } if (lockedCardTarget(e.target)) { e.preventDefault(); e.stopPropagation(); return; } if (gpuFlag && !(e.target as HTMLElement).closest?.("[data-comfy-enter]") && !gpuEditRef.current && !gpuView && onGpuPlate(e)) { e.preventDefault(); e.stopPropagation(); } }}
      onDoubleClickCapture={(e) => {
        if (unifiedView && unified.click(e)) return;
        if (railTool !== "select" && onGpuPlate(e)) { e.preventDefault(); e.stopPropagation(); return; }
        if (lockedCardTarget(e.target)) { e.preventDefault(); e.stopPropagation(); return; }
        if (gpuFlag && !gpuEditRef.current && !gpuView && onGpuPlate(e)) {
          const id = (e.target as HTMLElement).closest<HTMLElement>(".scene-card")?.dataset.id;
          if (!(e.target as HTMLElement).closest("button, input, textarea, select, .scene-port, .scene-resize")
            && id && cardsById.get(id)?.kind === "comfy" && cardsById.get(id)?.comfyCfg?.content) enterComfy(id);
          e.stopPropagation();
        }
      }}
      // GPU 보기 모드 — 덧판이 뜨기 전(또는 가려져 덧판이 안 뜨는 카드)의 더블클릭·휠클릭도 읽기 동작으로 받는다(사라지지 않게)
      onDoubleClick={gpuView && !unifiedView ? (e) => { if (!(e.target as HTMLElement).closest?.(".scene-gpu-overlay")) gpuReadAt(e.clientX, e.clientY, "preview"); } : undefined}
      onAuxClick={gpuView && !unifiedView ? (e) => { if (e.button === 1 && !(e.target as HTMLElement).closest?.(".scene-gpu-overlay")) gpuReadAt(e.clientX, e.clientY, "info"); } : undefined}
      onMouseMove={(e) => {
        lastMouseRef.current = { x: e.clientX, y: e.clientY, over: true };
        if (unifiedView && !e.buttons && !pressStartedCovered() && railTool === "select" && !cutHeld && !alignHeld) {
          const covered = (e.target as Element).closest('.comfy-inside, [data-comfy-enter], [role="dialog"], .scene-tool-rail, .scene-object-toolbar, .scene-minimap, .scene-minimap-zoom, [class*="scene-group-"]');
          const p = toCanvas(e.clientX, e.clientY);
          const hit = !covered && unifiedEdgesAt(unifiedLines, p.x, p.y).length ? unifiedHit(e.clientX, e.clientY) : null;
          const line = hit?.part === "edge" ? unifiedLines.find(line => line.id === hit.id) : undefined;
          if (line) showGrabRing(e, line); else hideGrabRing();
        }
      }}
      onMouseLeave={() => {
        lastMouseRef.current.over = false;
        hideGrabRing();
      }}
      onDragEnter={onBoardDragOver}
      onDragOver={onBoardDragOver}
      onDrop={onBoardDrop}
      // 보드 안에서 시작한 브라우저의 끌기(선택한 글자·그림)는 받지 않는다 — 끌 수 있게 만든 것(draggable: 결과 창의 카드)만 예외.
      //  받으면 mousemove·mouseup 이 끊겨 카드가 끌기 상태에 갇힌다(위 onBoardMouseDownCapture 주석과 한 쌍).
      onDragStart={(e) => {
        if (!(e.target as HTMLElement).closest?.('[draggable="true"]')) e.preventDefault();
      }}
    >
      {nativeDragTraceEnabled() && <NativeDropCommitProbe owner={canvasSession.target} cards={cards} />}
      <div className="scene-grid" ref={gridRef} />
      <QuickmarkToast notice={quickmarkNotice} />
      <MemoPlacementPreview key={scene.id} enabled={railTool === "memo" && showObjectToolbar && !insideCard && !nodePicker} color={memoColor} boardRef={scrollRef} canvasRef={canvasRef} cameraSource={cameraSource} />
      <PagePlacementPreview enabled={railTool === "page" && showObjectToolbar && !insideCard && !nodePicker} boardRef={scrollRef} cameraSource={cameraSource} />
      <TablePlacementPreview ghost={railTool === "table" ? tableGhost : null} boardRef={scrollRef} cameraSource={cameraSource} />
      {!insideCard && <ScenePagePath scenes={pageList} scene={scene} canEdit={showObjectToolbar && ownsTabList() && !currentSceneWindow()}
        onOpen={openPage} onPlace={id => { void placePage(pageCenter(), id); }} onCreate={parentId => {
          if (parentId === scene.id) { chooseRailTool("page"); return; }
          pageToolTarget.current = { account: getAccountNamespace(), parentId };
          if (openPage(parentId) === false) pageToolTarget.current = null;
        }} onRename={onRenamePage} onDelete={onDeletePage} />}
      {/* 파일을 끄는 동안 놓을 자리(점선)와 '레퍼런스로 넣기' 알약(Jay 2026-11-23 시안) — 자리·크기·글은 useSceneClipboardDrop 이 직접 옮긴다 */}
      <div ref={dropHintRef} className="scene-drop-hint" hidden aria-hidden="true">
        <b>놓을 자리</b>
        <span className="scene-drop-hint-pill" />
      </div>
      {showGpu && gpuModel && gpu.mode.phase !== "dom" && (
        // 본체는 처음 켤 때 불러온다(lazy) — 불러오는 동안은 준비 단계라 DOM 판이 그대로 보인다
        <Suspense fallback={null}>
          <GpuBoard
            phase={gpu.mode.phase}
            measurementsPending={gpuMeasureItems.length > 0}
            ratioPending={ratioPending}
            measurementTick={gpu.mode.phase === "preparing" ? heightTick : undefined}
            token={gpu.mode.token}
            sceneId={cardsSceneId}
            model={gpuModel}
            positions={gpuPositions} moveDrawing={unifiedView ? moveDrawing : undefined}
            geometry={gpuGeometry}
            selectionPreviewRef={unifiedView ? gpuSelectionPreviewRef : undefined}
            bodyMoving={unifiedView ? unified.isGpuBody : undefined}
            interacting={unifiedEnabled ? dragActive : undefined}
            activationPending={unifiedEnabled && gpu.mode.phase === "probing" && gpu.mode.probePassed && gpu.mode.idle}
            resultExportIds={unifiedView ? gpuResultExportIds : undefined}
            erasedIds={unifiedView ? erasedIds : undefined}
            hiddenId={!unifiedEnabled && gpuOverlayId && boardHasReadBody(cardById(gpuOverlayId)?.kind ?? "") ? gpuOverlayId : null}
            unifiedStore={unifiedView ? unified.store : undefined}
            hoverColor={unifiedEnabled ? id => {
              const card = cardsById.get(id);
              return card ? hexRgba(cardColor(card, card.kind === "list" ? collectListInputs(id, cardsById, resolvedEdges).kind : null), 0.3) : [0, 0, 0, 0];
            } : undefined}
            unified={unifiedEnabled}
            onAtlasFrame={unifiedEnabled ? unified.onAtlasFrame : undefined}
            onPrepareProgress={unifiedEnabled ? gpuPrep.set : undefined}
            cameraSource={cameraSource}
            contentOffset={unifiedEnabled ? contentOffset : undefined}
            boardRef={scrollRef}
            dispatch={gpu.dispatch}
            onHover={unifiedEnabled ? unified.hover : onGpuHover}
            overlayPinned={unifiedEnabled ? false : gpuOverlayPinned}
            onUndrawable={onGpuUndrawable}
            onImageSize={onGpuImageSize}
          />
        </Suspense>
      )}
      <div className="scene-canvas" ref={canvasRef} style={{ transformOrigin: "0 0" }}>
        {/* 가져오는 중인 파일의 자리 표시(28회차, Jay 결정) — 놓은(붙인) 자리에 점선 카드. 올라가면 그 자리가 진짜 카드가 된다(레퍼런스 카드가
            놓이는 자리와 같은 식: 가운데에서 N 장 폭의 절반). 실패하면 빨간 테두리와 까닭이 남고 ✕ 로 치운다. 지금 씬의 것만 그린다. */}
        {pendingImports.filter((p) => p.sceneId === scene.id).map((p) => {
          const width = CARD_W + (p.count - 1) * (CARD_W + 20);
          return (
            <div
              key={p.id}
              className={"scene-import-ghost" + (p.error ? " err" : "")}
              role="status"
              style={{ left: p.x - width / 2, top: p.y - CARD_H / 2, width, height: CARD_H }}
            >
              {!p.error && <i className="busy-ring lg" aria-hidden="true" />}
              <b>{p.error ? p.error : p.loading ? "불러오는 중" : p.count > 1 ? `가져오는 중 ${p.count}개` : "가져오는 중"}</b>
              <small>{p.names[0]}{p.names.length > 1 ? ` 외 ${p.names.length - 1}` : ""}</small>
              {p.error && (
                <button
                  type="button"
                  className="scene-import-ghost-x"
                  title="치우기"
                  aria-label="치우기"
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    dismissPendingImport(p.id);
                  }}
                >
                  ✕
                </button>
              )}
            </div>
          );
        })}
        {/* 그룹 프레임(펼침)·막대(접힘) — 카드 뒤(맨 앞 렌더). 헤더만 잡기/이름변경/접기 가능 */}
        {groupViews.map(({ g, frame, bar }) => {
          const collapsed = !!g.collapsed;
          const box = collapsed ? bar : frame;
          const memberCount = g.cardIds.filter((id) => cardById(id)).length;
          const editing = editingGroupId === g.id;
          const groupSelected = selectedGroupIds.has(g.id);
          const gstyle: CSSProperties = { left: box.x, top: box.y, width: box.w, height: box.h };
          if (g.color) (gstyle as Record<string, string | number>)["--gc"] = g.color;
          return (
            <Fragment key={g.id}>
            {(!gpuView || unifiedView) && <div
              ref={element => { if (element) groupFrameEls.current.set(g.id, element); else groupFrameEls.current.delete(g.id); }}
              className={
                "scene-group" +
                (collapsed ? " collapsed" : "") +
                (groupSelected ? " selected" : "") +
                (spotGroupRest(g) ? " spot-rest" : "")
              }
              style={unifiedView ? { ...gstyle, background: "transparent", borderColor: "transparent", boxShadow: "none", outline: "none" } : gstyle}
              data-group-id={g.id}
              data-selected={groupSelected ? "true" : "false"}
            >
              {!collapsed && (
                <>
                  <span className="scene-group-edge edge-top scene-group-grab" data-group-id={g.id} />
                  <span className="scene-group-edge edge-right scene-group-grab" data-group-id={g.id} />
                  <span className="scene-group-edge edge-bottom scene-group-grab" data-group-id={g.id} />
                  <span className="scene-group-edge edge-left scene-group-grab" data-group-id={g.id} />
                </>
              )}
              {collapsed && !gpuView && <span className="scene-group-folded">카드 {memberCount}장 접힘</span>}
              {!collapsed && !g.locked && (
                <div
                  className="scene-group-resize"
                  title="크기 조절"
                  onMouseDown={(e) => {
                    e.stopPropagation();
                    e.preventDefault();
                    // 자동 그룹이면 현재 프레임을 초기 rect 로 고정. 네모·틀은 ref 에서 읽는다 — 이 누름이 방금 끝낸 앞 끌기의 마지막 값(다음 렌더 전).
                    //  렌더가 잡은 g.rect·frame 을 쓰면 옛 틀이 수동 네모로 저장된다(Codex 코드 리뷰). 그룹이 그사이 사라졌으면(앞 끌기의
                    //  확정이 마지막 멤버를 빼 그룹을 지웠다) 시작하지 않고 고르지도 않는다 — 없는 그룹이 선택에 남지 않게.
                    const rectNow = () => groupsRef.current.find((x) => x.id === g.id)?.rect ?? currentGroupFrames().find((x) => x.id === g.id)?.frame;
                    if (groupsRef.current.find(group => group.id === g.id)?.locked) return;
                    const pressed = rectNow();
                    if (!pressed) return;
                    activateGroupControl(g.id);
                    const sx = e.clientX, sy = e.clientY;
                    const startPoint = unifiedEnabled ? toMoveCanvas(sx, sy) : null;
                    let lastMove: MouseEvent | null = null;
                    let rect0 = pressed, last = rect0;
                    let stretched = false;
                    let handle: CanvasGroupResizeHandle;
                    const mv = (ev: MouseEvent) => {
                      lastMove = ev;
                      const point = startPoint ? toMoveCanvas(ev.clientX, ev.clientY) : null;
                      const z = zoomRef.current;
                      last = { x: rect0.x, y: rect0.y,
                        w: Math.max(140, rect0.w + (point && startPoint ? point.x - startPoint.x : (ev.clientX - sx) / z)),
                        h: Math.max(GROUP_HEADER_HEIGHT + 48, rect0.h + (point && startPoint ? point.y - startPoint.y : (ev.clientY - sy) / z)) };
                      stretched = true;
                      handle.preview(last);
                    };
                    const end = () => {
                      const containedIds = cardsRef.current.filter(card => {
                        const cx = card.x + widthOf(card) / 2, cy = card.y + heightOf(card) / 2;
                        return cx >= last.x && cx <= last.x + last.w && cy >= last.y && cy <= last.y + last.h;
                      }).map(card => card.id);
                      handle.finish({ containedIds });
                      endMoveGesture();
                    };
                    beginDrag(mv, () => { if (startPoint && lastMove) mv(lastMove); end(); }, end, () => {
                      if (!stretched) { rect0 = rectNow() ?? rect0; last = rect0; }
                      handle.rebase(rectNow());
                    }, () => { handle.cancel(); endMoveGesture(); });
                    handle = canvasSession.gestures.beginGroupResize(g.id, pressed);
                    holdMove();
                  }}
                />
              )}
            </div>}
              <div
                ref={element => { if (element) groupLabelEls.current.set(g.id, element); else groupLabelEls.current.delete(g.id); }}
                className={"scene-group-hd scene-group-grab" + (spotGroupRest(g) ? " spot-rest" : "")}
                data-group-id={g.id}
                style={{ left: box.x, top: box.y, "--gc": g.color || "var(--accent)", color: inkOn(g.color) } as CSSProperties}
                onDoubleClick={e => { e.stopPropagation(); if (showObjectToolbar) setEditingGroupId(g.id); }}
                title={!showObjectToolbar ? (g.locked ? "잠긴 그룹" : "그룹") : g.locked ? "잠긴 그룹 · 더블클릭=이름 변경" : "끌어서 그룹 이동 · 더블클릭=이름 변경"}
              >
                {g.locked && <LockIcon locked />}
                {editing ? (
                  <input
                    className="scene-group-name-input"
                    autoFocus
                    defaultValue={g.name}
                    onMouseDown={(e) => e.stopPropagation()}
                    onKeyDown={(e) => {
                      e.stopPropagation();
                      if (e.key === "Enter") {
                        renameGroup(g.id, (e.target as HTMLInputElement).value.trim() || g.name);
                        setEditingGroupId(null);
                      } else if (e.key === "Escape") setEditingGroupId(null);
                    }}
                    onBlur={(e) => {
                      renameGroup(g.id, e.target.value.trim() || g.name);
                      setEditingGroupId(null);
                    }}
                  />
                ) : (
                  <span
                    className="scene-group-name"
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      if (showObjectToolbar) setEditingGroupId(g.id);
                    }}
                  >
                    {g.name}
                  </span>
                )}
              </div>
            {(!gpuView || unifiedView) && g.locked && <div ref={unifiedView ? element => { if (element) groupShieldEls.current?.set(g.id, element); else groupShieldEls.current?.delete(g.id); } : undefined} className="scene-group-lock-shield" data-locked-group={g.id}
              style={{ left: box.x, top: box.y, width: box.w, height: box.h }}
              onMouseDown={e => { if (e.button === 0) { e.preventDefault(); e.stopPropagation(); selectLockedGroup(e, g.id); } }}
              onClick={e => e.stopPropagation()} onDoubleClick={e => { e.preventDefault(); e.stopPropagation(); }}
              onContextMenu={e => { e.preventDefault(); e.stopPropagation(); }} />}
            </Fragment>
          );
        })}
        {!gpuView && <svg
          className="scene-edges"
          style={{ position: "absolute", top: 0, left: 0, overflow: "visible", pointerEvents: "none" }}
        >
          {edgeGeometry.edges.map((e) => {
            if (edgeBoxOutside(e.box, edgeCullRect)) return null;
            const cls = edgeClassName({
              role: edgeRoles.get(e.id), ref: refCardEdgeIds.has(e.id), refg: genRefEdgeIds.has(e.id),
              invalid: e.invalid,
              active: selected.has(e.from) || selected.has(e.to), pending: pendingInputs.has(e.from), cut: edgesToCut.has(e.id),
            }) + (spot && !(spot.hit.has(e.from) && spot.hit.has(e.to)) ? " spot-rest" : "") + (tempWire?.edgeId === e.id ? " rw-ghost" : "");
            const { d } = e;
            return (
              <g key={e.id}>
                <path
                  className="scene-edge-hit"
                  data-edge={e.id}
                  d={d}
                  onMouseDown={(ev) => onEdgeDown(ev, e)}
                  onMouseMove={(ev) => showGrabRing(ev, e)}
                  onMouseLeave={hideGrabRing}
                />
                <path className={cls} d={d}>{e.invalid && <title>Comfy 입력 역할을 확인하세요 — 실행할 수 없는 선입니다</title>}</path>
              </g>
            );
          })}
          {/* 무선 짝 화살표 — 고른 INPUT → 그 OUTPUT, 고른 OUTPUT → 그것을 고른 INPUT 들(화살촉 = 짝 쪽) */}
          {wireTrace.length > 0 && (
            <defs>
              <marker id="scene-trace-head" markerWidth="9" markerHeight="9" refX="7.5" refY="4.5" orient="auto" markerUnits="userSpaceOnUse">
                <path className="scene-trace-head" d="M0,0 L9,4.5 L0,9 z" />
              </marker>
            </defs>
          )}
          {traceGeometry.map((trace) => (
            <path key={trace.id} className="scene-edge trace" d={trace.d} markerEnd="url(#scene-trace-head)" />
          ))}
          {/* 숨긴 중간 카드 우회선 — 회색 점선. 연결은 유지되지만 중간에 숨겨진 게 있다는 표시 */}
          {edgeGeometry.bridges.map((be) => (
            <path key={be.id} className={"scene-edge bridge" + (spot ? " spot-rest" : "")} d={be.d} />
          ))}
          {/* 접힌 그룹 브릿지 — 멤버 대신 그룹 막대 포트로 이어 그린다(연결 유지 표시).
              일반 엣지와 동일하게 hit-path(잡아 다시 잇기) + data-edge(가위 절단) + cut 예고 스타일을 태운다. */}
          {edgeGeometry.groupBridges.map((gb) => {
            const { d } = gb;
            const cls = edgeClassName({
              role: gb.role, ref: gb.ref, refg: gb.refg,
              active: selected.has(gb.from) || selected.has(gb.to), cut: edgesToCut.has(gb.id),
            }) + (spot ? " spot-rest" : "") + (tempWire?.edgeId === gb.id ? " rw-ghost" : "");
            const ends = { id: gb.id, from: gb.from, to: gb.to, x1: gb.a.x, y1: gb.a.y, x2: gb.b.x, y2: gb.b.y };
            return (
              <g key={gb.id}>
                <path
                  className="scene-edge-hit"
                  data-edge={gb.id}
                  d={d}
                  onMouseDown={(ev) => onEdgeDown(ev, ends)}
                  onMouseMove={(ev) => showGrabRing(ev, ends)}
                  onMouseLeave={hideGrabRing}
                />
                <path className={cls} d={d} />
              </g>
            );
          })}
        </svg>}
        {(!gpuView || unifiedView) && <svg className="scene-edges scene-transient-edges"
          style={{ position: "absolute", top: 0, left: 0, overflow: "visible", pointerEvents: "none" }}>
          {/* 가위 드래그 궤적 */}
          {cutStroke && cutStroke.length > 1 && (
            <polyline
              className="scene-cut-stroke"
              points={cutStroke.map((p) => `${p.x},${p.y}`).join(" ")}
            />
          )}
          {/* 줄 맞추기 — 놓일 자리(점선 상자). 손을 떼면 카드가 이 자리로 간다 */}
          {alignGhost?.map((ghost) => (
            <rect
              key={`align-${ghost.id}`}
              className="scene-align-ghost"
              x={ghost.x}
              y={ghost.y}
              width={ghost.w}
              height={ghost.h}
              rx={10}
              style={{ fill: "rgba(var(--accent-rgb), 0.08)", stroke: "var(--accent)", strokeWidth: 2, strokeDasharray: "6 5", pointerEvents: "none" }}
            />
          ))}
          {/* 올린 선의 떨어질 끝 고리 — 위치·보이기는 showGrabRing 이 DOM 에 바로 쓴다 */}
          <g ref={grabRingRef} className="scene-edge-grab" style={{ display: "none" }}>
            <circle r={8} /><circle className="in" r={3} />
          </g>
          {tempWire &&
            (() => {
              const a = cardById(tempWire.fromId);
              if (!a) return null;
              // 출력 포트 위치(카드 밖)에서 시작 · 다시 잇기는 남는 끝에서, 보내는 쪽을 뗐으면 커서에서 받는 쪽으로
              const at = tempWire.anchor ?? displayCardPoint(a, { x: Math.round(a.x + widthOf(a) + PORT_GAP), y: Math.round(a.y + heightOf(a) / 2) });
              const [x1, y1, x2, y2] = tempWire.rev ? [tempWire.x2, tempWire.y2, at.x, at.y] : [at.x, at.y, tempWire.x2, tempWire.y2];
              const mx = (x1 + x2) / 2;
              const d = `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`;
              return (
                <path
                  className={"scene-edge temp" + (!tempWire.rev && a.kind === "generation" ? " temp-gen" : "")}
                  d={d}
                />
              );
            })()}
        </svg>}

        {tempWire?.hint && <div className={`scene-comfy-wire-name${tempWire.rejected ? " rejected" : ""}`} role="status"
          style={{ left: tempWire.x2 + 14, top: tempWire.y2 + 12 }}>{tempWire.hint}</div>}
        <UnifiedCards store={unified.store} enabled={unifiedView} order={unifiedOrder} pinned={unifiedPinned}
          renderCard={id => { const card = visibleCards[unifiedOrder.get(id)!]; return card ? renderCard(card) : null; }}
          fallback={() => (gpuView ? [] : renderCards).map(renderCard)} committed={() => {
            unified.committed();
            const preview = marqueePreviewRef.current;
            if (preview) paintMarqueePreview(preview.cards, preview.groups);
          }} />

        {/* 연결선 끝점 색 점 — 포트마다 점 하나(Jay 2026-10-29: 전엔 선마다 13px 벌려 찍었다). 같은 자리에서 끝나는 선은
            점 하나를 같이 쓰고, 색은 켜진(고른 카드에 닿은) 선을 따른다(파랑=레퍼런스, 초록=계보). 켜진 선끼리 색이 다르면 흰 점. */}
        {gpuView && !unifiedEnabled && gpuOverlayId && (() => {
          // GPU 보기 모드의 덧판 — 마우스 올린 카드 한 장을 읽기 형태로(변경 콜백 없음). 자리·크기는 GPU 판이 그린 것과 같은 값.
          const card = cardById(gpuOverlayId);
          if (!card) return null;
          const gpuCard = gpuModel?.cards.find(item => item.id === card.id);
          const g = card.kind === "generation" && card.genId ? generationForCard(card, ownEntry(genData, card.genId)) ?? null : null;
          const showNode = !!g && String(g.status) === "done";
          const listKind = card.kind === "list" ? collectListInputs(card.id, cardsById, resolvedEdges).kind : null;
          const kindCls = card.kind === "reference" ? "scene-card-ref" : card.kind === "generation" ? "scene-card-gen" : "scene-card-" + card.kind + (listKind ? " lk-" + listKind : "");
          return (
            <GpuOverlayCard
              ref={gpuOverlayRef}
              transparent={!boardHasReadBody(card.kind)}
              x={card.x}
              y={card.y}
              w={widthOf(card)}
              h={heightOf(card)}
              className={kindCls + (selected.has(card.id) ? " sel" : "") + (showNode ? " has-node" : "") + spotCls(card.id)}
              onPinChange={setGpuOverlayPinned}
            >
              {!selected.has(card.id) && gpuCard?.inputCounts && <InputCount parts={gpuCard.inputCounts} />}
              {gpuCard?.renderBar && <RenderBar card={card} renderCount={gpuCard.renderBar.count}
                setCardBatch={(id, n) => { flushSync(() => gpu.dispatch({ type: "user-mode", mode: "dom" })); setCardBatch(id, n); }}
                orchestrateRender={async id => { flushSync(() => gpu.dispatch({ type: "user-mode", mode: "dom" })); await orchestrateRender(id); }} />}
              {card.kind === "reference" ? (
                <ReferenceCard mode="read" card={card} fill={fill} workspaceId={refWorkspaceId} getGen={cardFns.getGen} onInfo={onInfo} onPreview={onPreview} thumbRatio={refThumbRatio(card)} />
              ) : card.kind === "text" ? (
                <TextCard mode="read" card={card} cardsById={cardsById} resolvedEdges={resolvedEdges} genData={genData} missingIds={missingIds} />
              ) : card.kind === "model" ? (
                <ModelCard mode="read" card={card} />
              ) : card.kind === "head" ? (
                <HeadCard mode="read" card={card} />
              ) : card.kind === "set" ? (
                <SetCard mode="read" card={card} display={setShots.get(card.id)} assetCount={assetFolderCounts[card.id]} />
              ) : card.kind === "list" ? (
                <ListCard mode="read" card={card} cardsById={cardsById} resolvedEdges={resolvedEdges} genData={genData} disabledIds={disabledIds}
                  missingIds={missingIds} cardWidth={widthOf(card)} workspaceId={refWorkspaceId} getNodePreview={getNodePreview} />
              ) : card.kind === "generation" ? (
                <GenerationCard
                  sceneId={cardsSceneId}
                  mode="read"
                  card={card}
                  g={g}
                  variantCount={variantBadgeCount(card, genData, isGenGone)}
                  showNode={showNode}
                  waiting={comfyWaitingIds.has(card.id) || genWaitingFromComfy.has(card.id)}
                  genMissing={!!card.genId && missingIds.has(card.genId)}
                  genKnown={!card.genId || !answeredIds || answeredIds.has(card.genId)}
                  width={widthOf(card)}
                  height={heightOf(card)}
                  fill={fill}
                  getNodePreview={getNodePreview}
                  lastViewed={genViews.lastCardId === card.id}
                  hist={{ ...historyFilters, hideFailed: nodeFilters.hideFailed, onInfo }}
                />
              ) : !boardHasReadBody(card.kind) ? (
                <div style={{ position: "absolute", inset: 0 }} onDoubleClick={(event) => {
                  if ((event.target as HTMLElement).closest("button")) return;
                  event.stopPropagation();
                  if (card.kind === "comfy" && card.comfyCfg?.content) enterComfy(card.id);
                  else if (card.kind === "page") openPageCard(card);
                  else if (card.kind === "view") openView(card.id);
                }} />
              ) : null}
            </GpuOverlayCard>
          );
        })()}
        {!gpuView && <svg
          className="scene-edge-dots"
          style={{ position: "absolute", top: 0, left: 0, overflow: "visible", pointerEvents: "none", zIndex: 9 }}
        >
          {(() => {
            const dots = new Map<string, { x: number; y: number; cls: string; on: boolean }>();
            const put = (x: number, y: number, cls: string, on: boolean) => {
              const key = x + "," + y;
              const had = dots.get(key);
              if (!had || (on && !had.on)) dots.set(key, { x, y, cls, on });
              else if (on && had.cls !== cls) had.cls = "scene-dot mix"; // 켜진 선끼리 색이 섞이면 흰 점(Jay 2026-10-29)
            };
            const lit = new Set<string>(); // 스포트라이트 — 양 끝이 다 맞는 카드인 선의 끝 점만 그대로(꺼져 있으면 모두)
            for (const e of edgeGeometry.edges) {
              const dotRole = edgeRoles.get(e.id);
              const active = selected.has(e.from) || selected.has(e.to);
              const cls =
                "scene-dot" +
                (active
                  ? dotRole === "model"
                    ? " model"
                    : dotRole === "text"
                      ? " text"
                      : dotRole === "set"
                        ? " set"
                      : refCardEdgeIds.has(e.id) || genRefEdgeIds.has(e.id) || dotRole === "ref"
                        ? " ref" // 생성물을 레퍼런스로 쓴 선(refg)도 선처럼 파랑
                        : ""
                  : " idle");
              const { x1, y1, x2, y2 } = e;
              if (edgeBoxOutside(e.box, edgeCullRect)) continue;
              put(x1, y1, cls, active);
              put(x2, y2, cls, active);
              if (!spot || (spot.hit.has(e.from) && spot.hit.has(e.to))) { lit.add(x1 + "," + y1); lit.add(x2 + "," + y2); }
            }
            return [...dots].map(([key, p]) => <circle key={key} className={p.cls + (lit.has(key) ? "" : " spot-rest")} cx={p.x} cy={p.y} r={5} />);
          })()}
        </svg>}
      </div>

      {gpuActive && <GpuMeasure flushMeasurement={flushSync} unified={unifiedEnabled} sceneId={cardsSceneId} items={gpuMeasureItems} onMeasured={onGpuMeasured} />}
      {/* 노드 설명 창 — 노드 안 요소의 설명(title)을 앱 모양 창으로(Jay 2026-10-30 B안) */}
      <NodeTip rootRef={scrollRef} within=".scene-card, .scene-tool-rail" />
      {/* Ctrl+K 로 프롬프트를 숨겼을 때 — 멀티선택 액션바를 캔버스 상단 중앙(씬 패널·미니맵과 같은 줄)에 얹는다. */}
      {topCenterOverlay && (
        <div className="scene-topbar-overlay" onMouseDown={(e) => e.stopPropagation()}>
          {topCenterOverlay}
        </div>
      )}
      {gpuFlag && !unifiedEnabled && (
        // GPU 보기 모드 단추(개발 표식) — 지금 모드와 까닭을 한 줄로, 누르면(또는 ` 키) 편집 ↔ 보기
        <button
          type="button"
          className="scene-gpu-mode"
          data-on={gpu.mode.phase === "gpu" ? "" : undefined}
          title={"편집 모드 ↔ 보기 모드(GPU) 바꾸기 — ` 키\n보기 모드에서는 줌·이동·읽기만 됩니다"}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={gpuToggle}
        >
          {gpu.mode.phase === "gpu" ? "보기 모드(GPU)" : gpu.mode.phase === "dom"
            ? gpu.mode.reason === "locked" ? "편집 모드 · GPU 못 씀" : gpu.mode.reason === "unsupported" ? "편집 모드 · 미지원 노드"
              : gpu.mode.reason === "user" ? "편집 모드" : gpu.mode.reason === "zoom" ? "편집 모드 · 확대" : "편집 모드"
            : "보기 모드 준비 중"}
        </button>
      )}
      {/* 캔버스 ref가 붙은 뒤 한 곳에서 배율을 듣는다. */}
      <DrawOverlay key={`draw:${scene.id}`} enabled={railTool === "draw" || cards.some(card => card.kind === "stroke")} pathRef={drawingPathRef} canvasRef={canvasRef} cameraSource={cameraSource} />
      {gpuPrepVeil && <GpuPrepVeil store={gpuPrep} token={gpu.mode.token} probing={gpu.mode.phase === "probing"} />}
      {mmBounds && mmBoxes.length > 0 && (
        <SceneMinimap
          movePreview={unifiedView ? moveMinimap : undefined}
          boxes={mmShown}
          edges={edges}
          groups={mmGroups}
          bounds={mmBounds}
          selected={selected}
          scrollRef={scrollRef}
          panRef={panRef}
          zoomRef={zoomRef}
          updateRef={mmUpdateRef}
          onNavigate={navigateTo}
          zoom={guardedZoom}
          prepSlot={gpuPreparing && !gpuPrepVeil
            ? <GpuPrepPill store={gpuPrep} token={gpu.mode.token} probing={gpu.mode.phase === "probing"} /> : null}
        />
      )}
      {/* 필터 칩 — 판 왼쪽 아래(Jay 2026-12-03 시안 A): 켠 필터 이름 + 맞는 카드 수 · 회색 점(비활성 숨김)은 숨긴 수 */}
      {(spot || grayOn) && (
        <div className="scene-spot-chips" role="status">
          {spot && <span className="scene-spot-chip"><i style={{ background: spot.color ?? "var(--accent)" }} />{spot.label} {spot.hit.size}</span>}
          {grayOn && <span className="scene-spot-chip off"><i />비활성 {grayHidden.size} 숨김</span>}
        </div>
      )}

      {/* 범위 선택 사각형 — 늘 있고 숨겨 두었다가 setMarquee 가 직접 보이고 옮긴다(다시 그리기 없음). */}
      {showSelectionToolbar && selected.size === 1 && selectedGroupIds.size === 0 && (() => {
        const card = cardsById.get([...selected][0]);
        if (card?.kind === "stroke") return <SceneObjectToolbar key={`${scene.id}:${card.id}`} target="stroke" headerHeight={0} box={cardRect(card)} boardRef={scrollRef} canvasRef={canvasRef} cameraSource={cameraSource}>
          <SceneStrokeToolbar card={card} onStyle={style => { commitDocument({ type: "styleStroke", cardId: card.id, style }); }}
            onDelete={() => deleteCards([card.id])} onCustomStart={() => canvasSession.beginStrokeStyle(card.id)} onCustomEnd={canvasSession.endStrokeStyle} />
        </SceneObjectToolbar>;
        if (card?.kind === "table") {
          const safe = normalizeTableCard(card), part = tableSelection?.cardId === card.id ? tableSelection : null;
          const axis = part?.axis, index = part?.index;
          const row = axis === "row" ? index : axis === "col" ? 0 : part?.anchor?.row ?? part?.row;
          const col = axis === "col" ? index : axis === "row" ? 0 : part?.anchor?.col ?? part?.col;
          const cells = part && !axis && part.row !== undefined ? tableSelectionCells(part) : undefined;
          return <SceneHeadToolbar key={`${scene.id}:${card.id}:${part?.row}:${part?.col}:${axis}:${index}`} card={safe} box={cardRect(card)} boardRef={scrollRef} canvasRef={canvasRef} cameraSource={cameraSource}
            tableTarget={{ style: tableCellStyle(safe.table, row, col), opts: safe.table.opts!,
              deleteLabel: axis === "row" ? "Delete row" : axis === "col" ? "Delete column" : "Delete table",
              deleteDisabled: axis === "row" ? safe.table.rows.length === 1 : axis === "col" ? safe.table.cols.length === 1 : false, onOption: (key, value) => { editSelectedTable(card.id, { type: "option", key, value }); } }}
            onStyle={style => { editSelectedTable(card.id, style.locked !== undefined ? { type: "lock", locked: style.locked } : { type: "style", style, row: part?.row, col: part?.col, axis, index, cells }); }}
            onDelete={() => { if (axis && index !== undefined) editSelectedTable(card.id, { type: "axis", axis, operation: "delete", index }); else { finishTableEditing(); deleteCards([card.id]); } }} />;
        }
        return card && (card.kind === "head" || card.kind === "memo") ? <SceneHeadToolbar key={`${scene.id}:${card.id}`} card={card} box={cardRect(card)} boardRef={scrollRef} canvasRef={canvasRef} cameraSource={cameraSource}
          onStyle={style => { commitDocument({ type: card.kind === "memo" ? "styleMemo" : "styleHead", cardId: card.id, style }); }} onDelete={() => deleteCards([card.id])} /> : null;
      })()}
      {showSelectionToolbar && (() => {
        const anchor = groupViews.find(view => selectedGroupIds.has(view.g.id));
        if (!anchor) return null;
        const controlGroups = groups.filter(group => selectedGroupIds.has(group.id));
        const locked = controlGroups.some(group => group.locked);
        const g = anchor.g;
        const title = (action: string) => controlGroups.length > 1 ? `선택 그룹 ${controlGroups.length}개 ${action}` : action;
        const sharedColor = controlGroups.every(group => group.color === g.color) ? g.color : undefined;
        return <SceneObjectToolbar target="group" headerHeight={0} key={scene.id} box={g.collapsed ? anchor.bar : anchor.frame} boardRef={scrollRef} canvasRef={canvasRef} cameraSource={cameraSource}>
          {locked ? <button className="on" title={title("잠금 풀기")} onClick={() => { commitDocument({ type: "lockGroups", groupIds: groupControlIds(g.id), locked: false }); setColorPopId(null); }}><LockIcon locked /></button> : <>
            <div className="scene-group-colorwrap">
              <button className="scene-group-color" title={title("그룹 색")} onClick={() => setColorPopId(previous => previous === g.id ? null : g.id)}><span style={{ background: g.color || "var(--accent)" }} />▾</button>
              {/* 캔버스 색 펼침 한 모양(Jay 12-01) — 끝에 '색 없음' = 강조색 */}
              {colorPopId === g.id && <SceneColorPalette label="그룹" value={sharedColor} customValue={sharedColor || "#5a6270"} noneLabel="색 없음"
                onPick={color => { setGroupColor(g.id, color); setColorPopId(null); }} onCustom={color => setGroupColor(g.id, color)} />}
            </div>
            <span className="scene-minimap-sep" />
            {/* 접기 = Ungroup 앞, 글자 달린 단추(Jay 12-11 시안 A) */}
            <button className="scene-group-btn scene-group-fold" title={title(g.collapsed ? "펼치기" : "접기")} onClick={() => toggleGroupCollapsed(g.id)}><GroupFoldIcon collapsed={!!g.collapsed} />{g.collapsed ? "Expand" : "Collapse"}</button>
            <button className="scene-group-ungroup" title={title("그룹 해제(카드는 유지)")} onClick={() => removeGroup(g.id)}><UngroupIcon />Ungroup</button>
            <button className="scene-group-fit" title={title("그룹 틀을 안의 노드에 맞춤")} onClick={() => commitDocument({ type: "fitGroups", groupIds: groupControlIds(g.id) })}><GroupFitIcon />Fit</button>
            <span className="scene-minimap-sep" />
            <button className="danger" title={title("그룹과 카드 삭제")} onClick={() => deleteSelectedGroups(g.id)}><GroupDeleteIcon /></button>
            <button title={title("잠그기")} onClick={() => { commitDocument({ type: "lockGroups", groupIds: groupControlIds(g.id), locked: true }); setColorPopId(null); }}><LockIcon locked={false} /></button>
          </>}
        </SceneObjectToolbar>;
      })()}
      <div ref={marqueeElRef} className="scene-marquee" hidden />


      {/* 순서변경 삽입 위치 — 화면좌표 기준(fixed) 흰 선. 항목 사이 어디에 놓일지 보여준다. */}
      {reorderLine && (
        <div
          className="scene-reorder-line"
          style={{ left: reorderLine.x, top: reorderLine.y, width: reorderLine.w, height: reorderLine.h }}
        />
      )}

      {cutHeld && (
        <div className="scene-cut-hint">✂ 연결 자르기 — 드래그로 선을 지나가고 손을 떼면 끊깁니다</div>
      )}
      {alignHeld && !cutHeld && (
        <div className="scene-cut-hint">⇔ 줄 맞추기 — 고른 카드를 끄는 방향으로 정리합니다(연결된 카드는 연결 순서대로 · 누른 카드는 그 자리)</div>
      )}

      {/* 무선 짝이 화면 밖이면 위쪽 가운데 꼬리표 — 누르면 그 카드로 화면 이동(선택은 그대로). 오른쪽 위는 미니맵 자리.
          최신 범위를 스스로 구독한다 — 끄는 동안 컬링 확정을 건너뛰어도 꼬리표는 범위가 바뀔 때마다 갱신된다. */}
      {wireTrace.length > 0 && (
        <SceneTraceChips liveView={liveView} wireTrace={wireTrace} cardById={cardById} cardRect={cardRect} navigateTo={navigateTo} />
      )}

      {/* 씬 패널 — 평소 숨김, 레퍼런스 찾기가 도는 동안 그 탭 밑에 뜬다. Import(새 탭)·Export(파일로)·레퍼런스 찾기. 미디어 없이 참조만 저장(ComfyUI식 가벼운 텍스트). */}
      {(onSaveScene || onLoadSceneFile || onFindRefs || onKeepScene || onOpenSceneKeeps) && (
        <div
          ref={ioPanelRef}
          className={"scene-io-panel" + (ioPanelVisible ? "" : " io-hidden")}
          style={ioPanelLeft === null ? undefined : { left: ioPanelLeft }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <SceneIoButtons
            blocked={hasPageCards({ cards }) ? PAGE_EXPORT_MESSAGE : undefined}
            actions={(Object.keys(ioHandlers) as SceneIoAction[]).filter((action) => ioHandlers[action])}
            run={runIoAction}
            finding={finding}
          />
          <input
            ref={sceneFileRef}
            type="file"
            accept=".json,application/json"
            style={{ display: "none" }}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) onLoadSceneFile?.(f);
              e.target.value = ""; // 같은 파일을 다시 고를 수 있게 초기화
            }}
          />
        </div>
      )}

      {/* 화면 도구는 캔버스 층 밖에 두어 팬·줌에 다시 배치하지 않는다. */}
      {showObjectToolbar && !insideCard && <SceneToolRail tool={railTool} drawStarted={drawStarted} drawSettings={drawSettings} onDrawSettings={settings => { setDrawSettings(settings); try { localStorage.setItem(STORAGE_KEYS.sceneDrawSettings, JSON.stringify(settings)); } catch {} }} memoColor={memoColor} onMemoColor={color => { setMemoColor(color); try { localStorage.setItem(STORAGE_KEYS.sceneMemoColor, color); } catch {} }} onTool={chooseRailTool} onUndo={undoCanvas} onRedo={redoCanvas}
        pageDisabled={pageBlockedHere()}
        onAdd={anchor => { if (!backgroundKeysBlocked() && !cardMenuRef.current) { chooseRailTool("select"); toggleNodePicker(anchor); } }} />}
      {/* Tab은 커서 자리, ＋는 화면 가운데에 생성한다. 배경/Esc 로 닫힘. */}
      {nodePicker && (
        <>
          <div className="scene-nodepick-backdrop" onMouseDown={() => setNodePicker(null)} />
          <div className="scene-nodepick" style={{ left: nodePicker.sx, top: nodePicker.sy, maxHeight: `calc(100% - ${nodePicker.sy + 4}px)` }}>
            <label className="scene-nodepick-search"><SearchIcon /><input aria-label="노드 찾기" placeholder="노드 찾기" value={nodeQuery}
              onChange={e => setNodeQuery(e.target.value)} onMouseDown={e => e.stopPropagation()}
              onKeyDown={e => {
                e.stopPropagation();
                if (e.nativeEvent.isComposing) return;
                if (e.key === "Escape") { e.preventDefault(); setNodePicker(null); }
                if (e.key === "Enter") { e.preventDefault(); if (filteredNodes[0]) createNodeFromPicker(filteredNodes[0].kind); }
              }} /></label>
            {filteredNodes.map(({ label, key, kind }) => {
              const run = () => createNodeFromPicker(kind);
              const blocked = kind === "page" && pageBlockedHere();
              return (
              <button
                key={kind}
                className={"scene-nodepick-item" + (blocked ? " dim" : "")}
                aria-disabled={blocked || undefined}
                onMouseDown={(e) => {
                  e.stopPropagation();
                  run();
                }}
                // Tab 으로 닿은 항목은 Enter·Space 로도 만든다 — mousedown 에만 걸려 있어 키보드로는 아무 일도 없었다(조작 규칙 51)
                onKeyDown={(e) => {
                  if (e.key !== "Enter" && e.key !== " ") return;
                  e.preventDefault();
                  e.stopPropagation();
                  run();
                }}
              >
                <span className="scene-nodepick-lead">
                  <span className={"scene-nodepick-tile k-" + kind}><SceneNodeIcon kind={kind} size={14} /></span>
                  <span className="scene-nodepick-name">{label}</span>
                </span>
                <span className="scene-nodepick-key">{key}</span>
              </button>
              );
            })}
          </div>
        </>
      )}

      {/* 모델 노드 더블클릭 → 모델 설정 모달(하단 프롬프트 모델 UI 재사용). 저장 시 modelCfg 스냅샷. */}
      {modelModalId &&
        (() => {
          const c = cards.find((x) => x.id === modelModalId);
          if (!c) return null;
          return (
            <SceneModelModal
              key={modelModalId}
              initial={c.modelCfg}
              svgRefCount={modelNodeImageRefCount(c.id, cardsById, resolvedEdges)}
              refInfo={modelNodeRefSummary(c.id, cardsById, resolvedEdges)}
              onClose={() => setModelModalId(null)}
              onSave={(cfg) => {
                if (commitDocument({ type: "saveModelConfig", cardId: modelModalId, config: cfg })) requestFit(modelModalId);
              }}
            />
          );
        })()}

      {/* 안쪽은 보드 세션을 유지하는 덮개, [P] 설정은 별도 모달이다. */}
      {comfyExport && <ComfyExportDialog key={comfyExport.cardId}
        name={cards.find(card => card.id === comfyExport.cardId)?.comfyCfg?.name || "ComfyUI"}
        onClose={() => setComfyExport(null)} onSave={async (filename, alive) => {
          const current = () => alive() && canvasTargetRef.current === comfyExport.target && sceneIdRef.current === comfyExport.sceneId
            && isOperationContextCurrent(comfyOperation) && cardsRef.current.some(card => card.id === comfyExport.cardId && card.kind === "comfy");
          if (!current()) throw new DOMException("저장 대상이 변경되었습니다", "AbortError");
          const result = await exportComfyWorkflow(comfyExport.cardId, cardsRef.current, edgesRef.current, genDataRef.current, refParents, current);
          if (!current()) throw new DOMException("저장 대상이 변경되었습니다", "AbortError");
          downloadText(filename, result.content, "application/json");
          flashMsg(t("{name} 저장했습니다").replace("{name}", filename) + (result.redacted
            ? " · " + t("비밀·파일 위치를 가렸습니다 · 입력 {count}개를 다시 넣어 주세요").replace("{count}", String(result.inputsNeeded)) : ""));
        }} />}
      {insideCard?.comfyCfg?.content && <ComfyInsideView
        key={`${scene.id}|${insideCard.id}`}
        sceneName={scene.name} workflowName={insideCard.comfyCfg.name || "workflow"}
        content={insideCard.comfyCfg.content}
        cutLinks={insideCard.comfyCfg.cutLinks}
        onRestoreCuts={() => {
          commitDocument({ type: "restoreComfyLinks", cardId: insideCard.id, expectedContent: insideCard.comfyCfg!.content! });
          requestFit(insideCard.id);
        }}
        onCutLinks={(keys, roleKeys) => {
          commitDocument({ type: "cutComfyLinks", cardId: insideCard.id, expectedContent: insideCard.comfyCfg!.content!, keys, roleKeys });
          requestFit(insideCard.id);
        }}
        onPlaceInput={(kind, position) => {
          commitDocument({ type: "placeComfyInputNode", cardId: insideCard.id, expectedContent: insideCard.comfyCfg!.content!, kind, position });
          requestFit(insideCard.id);
        }}
        onDeleteInputs={(kinds, nodeIds) => {
          commitDocument({ type: "deleteComfyInputNodes", cardId: insideCard.id, expectedContent: insideCard.comfyCfg!.content!, kinds, nodeIds });
          requestFit(insideCard.id);
        }}
        onRenameInput={(nodeId, label) => {
          commitDocument({ type: "renameComfyInputNode", cardId: insideCard.id, expectedContent: insideCard.comfyCfg!.content!, nodeId, label });
        }}
        inputRoles={insideCard.comfyCfg.inputRoles} inputNodes={insideCard.comfyCfg.inputNodes} inputNodeOf={insideCard.comfyCfg.inputNodeOf} inputGroupPlan={insideCard.comfyCfg.inputGroupPlan} inputBindingVersion={insideCard.comfyCfg.inputBindingVersion}
        paramExposed={insideCard.comfyCfg.paramExposed} paramValues={insideCard.comfyCfg.paramValues}
        params={insideCard.comfyCfg.params}
        insideLayout={insideCard.comfyCfg.insideLayout} layoutNotice={insideLayoutNotice}
        onExport={() => openComfyExport(insideCard.id)}
        onImportFile={(file) => { void applyComfyApi(insideCard.id, file); }}
        onMoveNodes={(positions, inputs, inputPositions) => {
          if (commitDocument({ type: "moveComfyInsideNodes", cardId: insideCard.id, expectedContent: insideCard.comfyCfg!.content!, positions, inputs, inputPositions }))
            comfyLoads.layoutApplied.set(comfyLoadKey(scene.id, insideCard.id), ++comfyLoads.next);
        }}
        onResetLayout={() => {
          if (commitDocument({ type: "resetComfyLayout", cardId: insideCard.id, expectedContent: insideCard.comfyCfg!.content! })) {
            comfyLoads.layoutApplied.set(comfyLoadKey(scene.id, insideCard.id), ++comfyLoads.next);
            setInsideLayoutNotice("자동 배치로 돌아왔습니다");
            bumpInsideLayoutFit(comfyLoadKey(scene.id, insideCard.id));
          }
        }}
        fitEpoch={insideLayoutFits.get(comfyLoadKey(scene.id, insideCard.id)) ?? 0}
        candidates={comfyDisplayFor(insideContent)?.candidates ?? (insideMeta?.request === insideRequest ? insideMeta.candidates : undefined)}
        metadata={insideDisplayMetadata}
        currentMetadata={comfyMetadataFor(insideContent) ?? (insideMeta?.request === insideRequest ? insideMeta.metadata : EMPTY_COMFY_METADATA)}
        metadataStatus={insideMeta?.request === insideRequest ? insideMeta.status : null}
        metadataNotice={insideMeta?.request === insideRequest ? comfyDisplayNoticeText(comfyDisplayNotice(insideContent ?? ''), true) : ''}
        nodeMetadataNotice={classType => comfyDisplayNoticeText(comfyDisplayNotice(insideContent!, classType), true)}
        drivenValues={insideDrivenValues}
        assignedMedia={insideAssigned}
        readOnly={!cardEditAllowed || switchingRef.current}
        flushRef={insideInputRef}
        onEdit={(key, value) => {
          commitDocument({ type: "editComfyParam", cardId: insideCard.id, key, value });
          canvasSession.flush();
          requestFit(insideCard.id);
        }}
        onRole={(key, role, param, optionOnly, inputNodeId) => {
          const applied = commitDocument({ type: "setComfyInputRole", cardId: insideCard.id, expectedContent: insideCard.comfyCfg!.content!, key, role, param, inputNodeId, ...(optionOnly ? { optionOnly } : {}) });
          requestFit(insideCard.id);
          return applied;
        }}
        onUndo={undo} onRedo={redo}
        onExit={() => {
          setComfyInside(null);
          const center = centerOnExitRef.current;
          if (center?.sceneId !== scene.id || center.cardId !== insideCard.id) return;
          centerOnExitRef.current = null;
          frameRects([cardRect(insideCard)], 1.0); // F 키 맞춤과 같은 길(상한 100%)
        }}
      />}
      {comfyModalId &&
        (() => {
          const c = cards.find((x) => x.id === comfyModalId);
          if (!c) return null;
          return (
            <SceneComfyModal
              key={comfyModalId}
              initial={c.comfyCfg}
              onClose={() => setComfyModalId(null)}
              onSave={(cfg) => {
                if (commitDocument({ type: "saveComfyConfig", cardId: comfyModalId, cfg })) {
                  comfyLoads.applied.set(comfyLoadKey(scene.id, comfyModalId), ++comfyLoads.next);
                  requestFit(comfyModalId); // 고른 파라미터가 모두 보이게
                }
              }}
            />
          );
        })()}

      {/* View 텍스트 보기 모달 — 연결된 텍스트 블록들을 순서대로 표시(+전체 복사). */}
      {viewTimeline && (
        <ViewTimeline
          clips={viewTimeline.clips}
          onClose={() => setViewTimeline(null)}
          timing={cardsRef.current.find((c) => c.id === viewTimeline.viewId)?.viewTiming}
          onTimingChange={(timing) => commitDocument({ type: "setViewTiming", cardId: viewTimeline.viewId, timing })}
          onDownload={async (srcs, name, plan) => {
            const blob = await api.mergeVideos(srcs, name, plan);
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = `${name}.mp4`;
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 8000);
          }}
        />
      )}

      {viewTextModal && (
        <div className="scene-modelmodal-backdrop" onMouseDown={() => setViewTextModal(null)}>
          <div ref={viewTextRef} className="scene-textview" onMouseDown={(e) => e.stopPropagation()}>
            <div className="scene-modelmodal-hd">
              <span>텍스트</span>
              <button
                className="scene-modelmodal-x"
                onClick={() => setViewTextModal(null)}
                title="닫기"
              >
                ✕
              </button>
            </div>
            <div className="scene-textview-body">
              {viewTextModal.map((t, i) => (
                <div key={i} className="scene-textview-block">
                  {t}
                </div>
              ))}
            </div>
            <div className="scene-modelmodal-ft">
              <button
                onClick={() => void copyText(viewTextModal.join("\n\n"))}
              >
                전체 복사
              </button>
              <button className="primary" onClick={() => setViewTextModal(null)}>
                닫기
              </button>
            </div>
          </div>
        </div>
      )}

      <SceneRecoveryPanel canvasRecovery={canvasRecovery} setCanvasRecovery={setCanvasRecovery}
        loadMoreDetached={loadMoreDetached} claimCanvasRecovery={claimCanvasRecovery}
        claimDetachedGeneration={claimDetachedGeneration} onPreview={onPreview} />

      {/* 다중 결과 팝업 — 라이브러리 그리드처럼 다중선택→액션바(다운로드/비교/담기/공유/삭제),
          ★대표 지정, 더블클릭 크게보기(방향키). .scene-board 직계(줌/팬 밖). 배경클릭/Esc 닫기. */}
      {cardMenu && variantView && (
        <SceneVariantPopup
          card={variantView.card}
          total={variantView.total}
          generations={variantView.shown}
          dimIds={variantView.dimIds}
          sceneId={cardsSceneId}
          viewedGenId={genViews.card[cardMenu] || null}
          disabledIds={disabledIds}
          projects={projects || []}
          autoTagOptions={autoTagOptions ?? []}
          view={{
            scale: libraryView?.scale ?? 1,
            layout: libraryView?.layout ?? "grid",
            groupByDate: libraryView?.groupByDate ?? false,
            masonry: libraryView?.masonry ?? false,
            fill,
          }}
          toolbar={renderVariantToolbar?.(variantView.shown.length)}
          ui={{
            selectedIds: variantSelected,
            setSelected: setUserPopupSel,
            resolveHighlightedIds,
            scrollRequest: variantScroll,
            gripDragging,
            setGripDragging,
          }}
          gen={{
            canFinalize,
            onInfo,
            onOpenComments,
            // Comfy 결과의 ↻ = 카드 본문의 ↻ 와 같다(그 카드를 다시 실행)
            onRegenerate: variantView.card.kind === "comfy" ? () => rerunComfy(variantView.card.id) : onRegenerate,
            onPreview,
            onItemMenu,
            onSetTags: onSetTags ? applyCardTags : undefined,
            onSetAutoTags: onSetAutoTags ? applyCardAutoTags : undefined,
            onWorkspaceCommand: variantWorkspace,
            onBulkTags: bulkVariantTags,
            onGradeStep: onVariantGradeStep,
            ...variantShare,
          }}
          actions={{
            setCardMenu,
            setCardVariant,
            pruneVariants,
            latestCard: (id) => cardsRef.current.find((x) => x.id === id),
            onVariantDelete,
            onVariantShare,
            onVariantDownload,
            onVariantCompare,
            onVariantAssign,
            variantResolve,
            variantDraft,
          }}
        />
      )}

      {cards.length === 0 && !(railTool === "table" && tableGhost) && ( // 표 미리보기 중엔 안내 글을 숨긴다(겹쳐 보임 — MV board 와 같게)
        <div className="scene-empty">
          <div className="scene-empty-title">{scene.name}</div>
          <b>에셋 창에서 레퍼런스를 이 화면으로 드래그</b>하면 레퍼런스 카드가 만들어집니다.
          <div className="scene-empty-hint">
            <b>Tab</b> → 노드 만들기 메뉴(New/Model/Text/List/Render/View/Input/Output/Head) · <b>Delete</b> → 삭제 · <b>Y</b> → 연결 자르기 · 미들버튼 드래그 → 화면 이동
          </div>
        </div>
      )}
    </div>
  );
}


type MoveDisplay = {
  changedPositions: ReadonlyMap<string, { x: number; y: number }>;
  positions: ReadonlyMap<string, { x: number; y: number }>;
  geometry: NonNullable<React.ComponentProps<typeof GpuBoard>["geometry"]>;
  boxes: readonly UnifiedBox[];
  groupBoxes: ReadonlyMap<string, { x: number; y: number; w: number; h: number }>;
  minimap: Pick<React.ComponentProps<typeof SceneMinimap>, "boxes" | "groups" | "bounds">;
  lines: readonly { id: string; points: readonly number[] }[];
};
