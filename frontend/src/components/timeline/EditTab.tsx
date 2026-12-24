import { askNotice } from "../../lib/askConfirm";
import { CONFIRM_STALE, useScopedConfirm } from "../../lib/useScopedConfirm";
// 편집 탭 — 공유된 생성물을 컷(폴더) 순서대로 이어 보는 다빈치식 화면. 계약·한계는 docs/EDIT_TAB.md.
//  왼쪽 = 시퀀스 폴더 고르기 · 그 옆 = 미디어 풀(재생헤드가 있는 컷의 생성물) · 오른쪽 = 뷰어 판(싱글/듀얼 — 판마다 타임라인·
//  소스·한 트랙만 중에서 고른다) · 아래 = 트랙 타임라인(트랙 추가·삭제·옮기기, 마크 인/아웃, 북마크). 컷 자리는 폴더 순서고
//  (이름순 — 컷 머리를 끌어 내 순서로 바꿀 수 있다), 고른 생성물만 들어간다(휠 클릭 메뉴, 또는 풀의 카드를 끌어 놓기).
//  편집은 이 브라우저(계정)에만 저장한다.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MutableRefObject } from "react";
import "../../styles/edit-tab.css";
import type { CardMark, Generation, PreviewTarget, WorkspaceContext } from "../../types";
import { APP_EVENTS, isCurrentGenerationEvent, isLibraryPollTick, readGenerationTagsSettled } from "../../lib/appEvents";
import { getAccountScope } from "../../lib/accountScope";
import { backgroundKeysBlocked, focusCameByTab, useDragKeyHold } from "../../lib/keyGate";
import { isKeyHandled, markKeyHandled } from "../../lib/keyHandled";
import { isFolderDisabled } from "../../lib/deactivated";
import {
  buildLayout,
  dropTargetAt,
  clipIsOn,
  clipKey,
  clipSource,
  clipSpeed,
  cutIsOff,
  cutPaths,
  DEFAULT_SEC,
  deleteEmptyTracks,
  EDIT_FPS,
  editPoints,
  folderOf,
  foldersReordered,
  genSeconds,
  groupByCut,
  isRepeatSlot,
  linkClip,
  markerAt,
  marksOf,
  nearestPoint,
  placeState,
  posAt,
  shownMarkers,
  slotFields,
  slotLabels,
  slotOf,
  slotOfFolder,
  slotTitle,
  soleRepeatClip,
  stepPoint,
  timecode,
  visibleClip,
  type SlotClip,
} from "../../lib/editTimeline";
import {
  EDIT_SPEEDS, editDocKey, isSourceView, loadEditTarget, loadEditUi, saveEditTarget, saveEditUi,
  type EditTarget, type EditUi, type ViewMode,
} from "../../lib/editTimelineStore";
import { buildTimelineExport, timelineExportName } from "../../lib/editResolveExport";
import { TAIL_KEY, withTail } from "../../lib/editShare";
import {
  actionDef, fillKeys, findKeyAction, hintOf, keySlot, pairHint, reservedOf, useEditShortcutsVersion, type EditActionId,
} from "../../lib/editShortcuts";
import type { FolderMenuKind } from "../../lib/folderContextMenu";
import { expandDisabledGenerationIds, generationListMeta } from "../../lib/generationDisplay";
import { previewTargetFromGenerations } from "../../lib/generationGrid";
import { reviewTargets, type ReviewAction } from "../../lib/generationReview";
import { TEAM_SCOPE } from "../../lib/generationViews";
import { useT } from "../../lib/i18n";
import { thumbOf } from "../../lib/media";
import { useCustomEvent } from "../../lib/useCustomEvent";
import { useDisabledFolders } from "../../lib/useDisabledFolders";
import { useDisabledGenerations } from "../../lib/useDisabledGenerations";
import type { ArchiveSnapshot } from "../../lib/useEditDoc";
import { useTimelineSession, type TimelineCommand, type TimelineCommandOptions } from "../../features/timeline/api";
import { useEditPlayback, type EditSource } from "../../lib/useEditPlayback";
import { useEscapeClose } from "../../lib/useEscapeClose";
import { useStateNotices, type NoticeLine } from "../../lib/useStateNotices";
import { useVideoPair } from "../../lib/editVideoPair";
import { workspaceViewKey } from "../../lib/libraryWorkspaceScope";
import type { ResolveProjectTarget, ResolveTimelineResult } from "../../lib/resolveTransfer";
import {
  allFolderPaths,
  editWorkspaceReady,
  findFolder,
  useEditGenerations,
  useEditProjects,
} from "../../lib/useEditSequence";
import { dropQueuedVideoMeasures, knownVideoSeconds, measureVideoSeconds, measuredExactly } from "../../lib/videoDuration";
import { editMarkLabel, sourceMarkLabel, type PoolCardActions } from "./EditCard";
import { EditExportConfirm } from "./EditExportConfirm";
import { EditArchiveExportConfirm, EditImportConfirm } from "./EditImportConfirm";
import { EditBackupPanel, useEditBackupWarn } from "./EditBackupPanel";
import { EditMarkerColorMenu, EditMarkerMenu } from "./EditMarkerMenu";
import { EditCleanFeedButton, EditCleanFeedWindow, useCleanFeed } from "./EditCleanFeed";
import { arrangePool, EditPool, poolFacets, poolFilterPass, type PoolItem } from "./EditPool";
import { EditShortcutsWindow } from "./EditShortcutsWindow";
import { EditShareMenu, ERROR_TEXT as SHARE_ERROR_TEXT, shareTime, useEditShare } from "./EditShareMenu";
import { EditShareViewer } from "./EditShareViewer";
import { EditSidebar } from "./EditSidebar";
import { EditSoloViewer } from "./EditSoloViewer";
import { dropLabel, EditTimeline, ZOOM_MAX, ZOOM_MIN, type ClipLink, type DropHint, type V0Lane } from "./EditTimeline";
import { EditClipMenu, EditListMenu, EditTrackHeadMenu, EditTrackMenu, EditV0Menu, type TrackAct, type TrackRow } from "./EditTrackMenu";
import { EditTrimPop, type TrimAnchor } from "./EditTrimPop";
import { EditTrimView } from "./EditTrimView";
import { speedText, type RetimeChange } from "./EditRetime";
import { EditViewer, writeText, type ViewerControls, type ViewOption } from "./EditViewer";
import { SRC_CUT, useSourcePane } from "./useSourcePane";
import { ResizableSidebar } from "../common/ResizableSidebar";
import { loadJSON, removeStorage, saveJSON } from "../../lib/storage";
import { EditSplit, TL_MIN } from "./EditSplit";

const TL_HEIGHT_KEY = "ch.editTimeline.tlHeight"; // 뷰어와 타임라인 사이 손잡이로 정한 타임라인 칸 높이(px) — 없으면 CSS 기본 비율

interface Props {
  authKey: string; // 계정·서버 — 바뀌면 받던 조회를 버린다
  authReady: boolean;
  workspace: WorkspaceContext;
  keysActive: boolean; // false = 위에 다른 창이 떠 있다(편집 키를 듣지 않는다)
  flash: (message: string) => void;
  // 컷을 더블클릭 — 공유 & 리뷰의 '폴더 보기' 창을 그 컷 폴더로 연다(창은 App 의 것, 여기는 무엇을 열지만 알린다).
  onOpenCutFolder: (target: EditCutFolder) => void;
  reloadSignal: number; // 그 창이 닫혔다 — 창에서 공유를 풀거나 지웠을 수 있으니 공유 목록을 다시 받는다
  // 그 창이 떠 있는 동안(peekPath = 그 컷 폴더): 창의 카드를 휠 클릭하면 App 이 cardMenuRef 로 넘겨주고(넣을 트랙 메뉴),
  //  표는 창에서 넣고 바꾸는 대로 다시 알린다(onPeekMarks).
  peekPath: string | null;
  onPeekMarks: (marks: Record<string, CardMark>) => void;
  // 경고(공유 오류·백업·목록 …) — 앱이 화면 위 알림 줄(Resolve 결과와 같은 줄)에 그린다(Jay 2026-10-24 — 전엔 막대의 알약). 안 주면 안 보인다.
  onNotices?: (lines: readonly NoticeLine[]) => void;
  cardMenuRef: MutableRefObject<EditCardMenu | null>;
  // 다빈치(미디어 풀)에서 고른 생성물(Jay 2026-10-14) — 풀의 카드·타임라인의 클립에 빨간 '다빈치' 표. 표시만 한다(재생헤드·풀은 그대로).
  //  새로 고르면 타임라인이 그 클립까지 가로로 넘어간다(화면 밖일 때만). 안 주면 없다.
  resolvePicked?: ReadonlySet<string>;
  resolveScroll?: number; // 올라가면 타임라인을 다빈치에서 고른 클립까지 넘긴다 — 화면을 옮기는 일이라 앱이 '따라가는 탭'에서만 올린다
  // 미디어 풀의 더블클릭·비교 — 앱의 크게 보기 창·비교 창을 그대로 쓴다(둘 다 보기 전용).
  onPreview: (target: PreviewTarget) => void;
  onCompare: (gens: Generation[]) => void;
  // 풀에서 고른 것·타임라인의 클립을 Resolve 보내기 — 앱의 보내기 줄(대기열·연결 확인)을 그대로 쓴다.
  //  sendTimeline = 막대의 [타임라인 Resolve 보내기] — 원본을 보내고 그 프로젝트에 새 타임라인을 짓는다(같은 줄에 선다).
  //  끝나면 결과로 풀린다(보내지 못했으면 null). timelineBusy = 그 일이 줄에 있다(탭을 떠났다 와도 남는다).
  resolve: {
    send: (gens: Generation[]) => void;
    busy: boolean;
    pendingCount: number;
    sendTimeline: (plan: unknown, gens: Generation[], target: ResolveProjectTarget) => Promise<ResolveTimelineResult | null>;
    timelineBusy: boolean;
  };
  // 왼쪽 폴더 트리의 폴더 메뉴(공유 저장 · 최종 저장 · 원본 위치 열기) — 앱의 것 그대로(공유 & 리뷰 탭과 같은 길)
  onFolderAction: (kind: FolderMenuKind, projectId: string, path: string, name: string) => void | Promise<void>;
  // 최종 확정(Jay 2026-10-13 — 클립 메뉴의 '최종 선택' · 목록 단추의 '모두 최종으로 확정') — 앱의 것 그대로(공유 & 리뷰의 여러 장
  //  등급 처리와 같은 길: 바꿀 수 있는 것만 거르고, 요청하고, 결과를 알리고, 목록을 다시 받는다. 서버가 권한을 다시 확인한다).
  //  canFinalize = 그 생성물에 내가 최종을 줄 수 있나(**그 프로젝트의 PM·supervisor 와 전역 관리자**: 서버의
  //  /api/projects/my-finalize-roles 와 finalize 의 rbac.REVIEW_ROLES). 안 주면 두 줄 모두 없다.
  review?: {
    canFinalize: (gen: Generation) => boolean;
    apply: (gens: Generation[], action: ReviewAction) => void | Promise<void>;
    // 최종 해제(Jay 2026-10-14) — '공유로'(고른 전환)와 다르다: 최종 전에 보류였던 것은 보류로 돌아온다. 최종인 것만 넘긴다
    release: (gens: Generation[]) => void | Promise<void>;
  };
  // 풀의 썸네일 카드 호버 단추(S·T·C·ⓘ·⤓ — Jay 2026-10-15) — 라이브러리 격자에 주는 앱의 동작 그대로. 안 주면 단추는 보이되 하는 일이 없다
  cardActions?: PoolCardActions;
}

export type EditCardMenu = (gen: Pick<Generation, "id">, x: number, y: number) => void;

export interface EditCutFolder {
  projectId: string;
  projectName: string;
  path: string;
  focusId: string | null; // 창이 열릴 때 보이게 할 카드(지금 뷰어에 보이는 것)
  marks: Record<string, CardMark>; // 타임라인에 넣은 카드의 표 — "V1 - 선택 카드"
}

export function EditTab(props: Props) {
  return props.authReady ? <EditTabInner {...props} /> : <main className="main ed-root" />;
}

// '전체 보기'를 켠 워크스페이스 — 탭을 오가도 남고 새로고침하면 사라진다(공유 & 리뷰 탭의 전체 보기와 같은 수명).
let allWorkspacesIn = "";

const NO_CUTS: ReadonlySet<string> = new Set();
const NO_MARKS: readonly number[] = [];
// 새 반복 자리의 ID(Jay 2026-10-23 ⑤) — 소문자·숫자 10자 무작위. 다시 나올 확률은 무시한다(순수 함수가 문서 안 중복만 거부한다).
const newSlotId = () => Array.from(crypto.getRandomValues(new Uint8Array(10)), (byte) => "abcdefghijklmnopqrstuvwxyz0123456789"[byte % 36]).join("");
export { MEASURE_SAVE_MS } from "../../features/timeline/api"; // 잰 값의 저장 주기는 문서 세션이 소유한다
const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const isTyping = (target: EventTarget | null) => {
  const element = target as HTMLElement | null;
  return !!element && (element.tagName === "INPUT" || element.tagName === "TEXTAREA" ||
    element.tagName === "SELECT" || element.isContentEditable);
};

function EditTabInner({
  authKey, workspace, keysActive, flash, onOpenCutFolder, reloadSignal, peekPath, onPeekMarks, onNotices, cardMenuRef, onPreview, onCompare,
  resolve, onFolderAction, review, resolvePicked = NO_CUTS, resolveScroll = 0, cardActions,
}: Props) {
  const t = useT();
  const [target, setTarget] = useState<EditTarget | null>(loadEditTarget);
  const [openProject, setOpenProject] = useState<string | null>(() => target?.projectId ?? null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [zoom, setZoom] = useState(20); // px/초
  // 화면 설정(미디어 풀의 보기 방식·크기·정렬, 싱글/듀얼 뷰어) — 이 브라우저에 남는다. 편집 내용이 아니다.
  const [ui, setUi] = useState<EditUi>(loadEditUi);
  const patchUi = useCallback((change: Partial<EditUi>) => {
    setUi((prev) => {
      const next = { ...prev, ...change };
      saveEditUi(next);
      return next;
    });
  }, []);
  // 미디어 풀에서 고른 생성물(고른 순서) — 마지막 것이 듀얼 뷰어의 소스, 2장 이상이면 비교할 수 있다.
  const [pickedIds, setPickedIds] = useState<string[]>([]);
  const pickGen = useCallback((gen: Generation, additive: boolean) => {
    setPickedIds((prev) => (!additive ? [gen.id] : prev.includes(gen.id) ? prev.filter((id) => id !== gen.id) : [...prev, gen.id]));
  }, []);
  const clearPicked = useCallback(() => setPickedIds([]), []);
  // 구간 반복 재생(뷰어 오른쪽 아래의 단추) — 켜져 있으면 타임라인이 마크 인/아웃 구간을 되풀이한다. 저장하지 않는다.
  const [rangeLoop, setRangeLoop] = useState(false);
  const rootRef = useRef<HTMLElement>(null);
  const [tlHeight, setTlHeight] = useState<number | null>(() => {
    const saved = loadJSON<unknown>(TL_HEIGHT_KEY);
    return typeof saved === "number" && Number.isFinite(saved) && saved >= TL_MIN ? Math.round(saved) : null;
  });
  const onTlHeight = useCallback((height: number | null) => {
    setTlHeight(height);
    if (height === null) removeStorage(TL_HEIGHT_KEY);
    else saveJSON(TL_HEIGHT_KEY, height);
  }, []);
  // 타임라인 판의 영상 요소 둘(앞 · 다음 것을 미리 받는 뒤)과 그 묶음 — 컷이 넘어갈 때 받느라 서지 않게(editVideoPair)
  const tlVideo = useVideoPair();
  const scrollRef = useRef<HTMLDivElement>(null);
  const headRef = useRef<HTMLDivElement>(null);
  const tcRef = useRef<HTMLSpanElement>(null); // 트랙 머리 맨 위의 지금 시각(EditTimeline — 다빈치, Jay 2026-10-23)
  // 뷰어 판들의 '지금 시각'·타임바 — 판이 그리기 함수를 걸어 두면 시계가 프레임마다 부른다(React 를 거치지 않는다).
  const painters = useRef(new Set<(time: number) => void>());

  const { projects, projectsState, tree, reload: reloadTree, reloadCounts, reloadFresh, freshByProject } =
    useEditProjects({ authKey, workspace, projectId: openProject });
  // 워크스페이스를 못 정한 계정의 출구 — 공유 & 리뷰 탭의 '전체 보기'와 같다(이번 공간에서만, 저장하지 않는다).
  const workspaceKey = workspaceViewKey(workspace);
  const [allIn, setAllIn] = useState(() => allWorkspacesIn);
  const allWorkspaces = allIn === workspaceKey;
  const list = useEditGenerations({
    authKey, workspace, projectId: target?.projectId ?? null, seq: target?.seq ?? null, allWorkspaces,
  });
  const docKey = target ? editDocKey(target.projectId, target.seq) : null;
  const edit = useTimelineSession(docKey, flash, target);
  const [backupView, setBackupView] = useState<string | null>(null);
  const { doc, commit, collectDurations } = edit;
  const seq = target?.seq ?? "";
  const archiveContext = JSON.stringify([authKey, getAccountScope(), target?.projectId, seq]);
  const [archiveView, setArchiveView] = useState<{ context: string; snapshot: ArchiveSnapshot | null } | null>(null);
  const closeArchive = useCallback(() => setArchiveView(null), []);
  useEffect(closeArchive, [archiveContext, closeArchive]);

  // 타임라인의 컷은 '시퀀스가 있는 프로젝트'의 폴더에서 나온다 — 왼쪽에서 다른 프로젝트를 펼쳐 둘러봐도 유지한다.
  const [targetTree, setTargetTree] = useState<{ projectId: string; paths: string[] } | null>(null);
  useEffect(() => {
    if (tree.state === "ready" && openProject && openProject === target?.projectId) {
      setTargetTree({ projectId: openProject, paths: allFolderPaths(tree.roots) });
    }
  }, [tree, openProject, target?.projectId]);
  const treePaths = targetTree && targetTree.projectId === target?.projectId ? targetTree.paths : null;

  const byCut = useMemo(() => groupByCut(seq, list.gens), [seq, list.gens]);
  const cuts = useMemo(
    () => (seq ? cutPaths(seq, [...(treePaths ?? []), ...byCut.keys()], doc) : []),
    [seq, treePaths, byCut, doc],
  );
  const links = useMemo(() => {
    const map = new Map<string, ClipLink>();
    for (const clip of doc.clips) map.set(clipKey(clip), linkClip(clip, byCut.get(clip.cut), list.complete));
    return map;
  }, [doc, byCut, list.complete]);
  // 컷(폴더) 비활성(Jay 2026-10-08) — 기본값: 공유물도 넣은 것도 없는 빈 폴더, 그리고 다른 탭의 사이드바에서 비활성(d)으로 둔
  //  폴더. '비었다'는 공유 목록을 한 번이라도 끝까지 받은 뒤에만 믿는다(list.known — 받는 중에 전부 비활성으로 보이지 않게).
  //  여기서 켜고 끈 것은 이 편집 문서에만 적는다 — 다른 탭의 폴더 비활성(회색·생략)은 읽기만 하고 바꾸지 않는다.
  const disabledFolders = useDisabledFolders();
  //  path = 자리 열쇠 — 다른 탭의 비활성·공유물은 그 **폴더**로, '넣은 것'은 그 **자리**로 본다(반복 자리는 자리마다 D).
  const autoOff = useCallback((path: string) =>
    (!!target && isFolderDisabled(disabledFolders, target.projectId, folderOf(path))) ||
    (list.known && !byCut.get(folderOf(path))?.length && !doc.clips.some((clip) => slotOf(clip) === path)),
  [target, disabledFolders, list.known, byCut, doc]);
  const offCuts = useMemo(
    () => new Set(cuts.filter((path) => cutIsOff(doc, path, autoOff(path)))),
    [cuts, doc, autoOff],
  );
  // 왼쪽 아래 '컬러 · 전역 태그 · 생성자'(Jay 2026-10-23) — 미디어 풀의 카드만 거른다(타임라인·소스 테이프는 그대로). 회색 = 공유 탭과 같은
  //  비활성(d 키 카드 · 비활성 폴더 아래), 생성자·전역 태그 목록은 이 시퀀스의 공유물에서 센다.
  //  회색 카드는 거르지 않을 때도 풀에 회색 + 빗금으로 보인다(Jay 2026-10-23 — 공유 탭처럼 구분되게)
  const disabledGen = useDisabledGenerations();
  const grayIds = useMemo(
    () => expandDisabledGenerationIds(list.gens, disabledGen, disabledFolders),
    [list.gens, disabledGen, disabledFolders],
  );
  const poolPass = useMemo(() => poolFilterPass(ui.poolFilter, grayIds), [ui.poolFilter, grayIds]);
  const facets = useMemo(() => poolFacets(list.gens), [list.gens]);
  // 숨기기를 켜면 비활성 컷은 배치에 아예 없다 — 타임라인에도 재생에도 없다. 문서의 클립은 그대로 남는다.
  const shownCuts = useMemo(
    () => (doc.hideOff ? cuts.filter((path) => !offCuts.has(path)) : cuts),
    [cuts, doc.hideOff, offCuts],
  );
  // 자리 이름(C0050 ①·②) — 숨기기 전 전체 순서로 센다(숨겨도 번호가 바뀌지 않게)
  const labels = useMemo(() => slotLabels(cuts), [cuts]);
  const layout = useMemo(
    () => buildLayout(shownCuts, doc, (clip) => {
      const gen = links.get(clipKey(clip))?.gen; // 길이가 안 적힌 옛 클립만 여기로 온다
      return gen?.assets[0]?.type === "video" ? gen.params?.duration : undefined;
    }, labels),
    [shownCuts, doc, links, labels],
  );
  // 마크 인/아웃·북마크(Jay 2026-10-08) — 문서에는 (컷, 컷 안 시각)으로 적혀 있고, 여기서 지금 배치의 시각으로 바꾼다.
  //  숨긴 컷에 있거나 컷이 그 자리보다 짧아진 것은 빠진다(문서에는 남는다).
  const marks = useMemo(() => marksOf(layout, doc), [layout, doc]);
  const hasBand = !!marks.band;
  useEffect(() => {
    if (!hasBand) setRangeLoop(false); // 구간이 사라지면 구간 반복도 꺼진다(새로 찍은 구간이 말없이 돌지 않게)
  }, [hasBand]);
  const bookmarks = useMemo(() => shownMarkers(layout, doc), [layout, doc]);
  const flags = useMemo(() => bookmarks.map((item) => ({ time: item.time, color: item.marker.color })), [bookmarks]);
  const sourceOf = useCallback((clip: SlotClip): EditSource => {
    const link = links.get(clipKey(clip));
    const asset = link?.gen?.assets[0];
    return {
      state: link?.state ?? "unknown", url: asset?.file_path ?? null, type: asset?.type === "audio" ? null : asset?.type ?? clip.kind ?? null,
      thumb: link?.gen ? thumbOf(link.gen, 512) : null,
    };
  }, [links]);

  // 편집 공유(Jay 2026-10-23 — 서버에 저장 · 다른 편집 보기 · V0). 상태·요청은 EditShareMenu.useEditShare, 규칙은
  //  docs/status/편집탭_편집공유_설계_2026-10-23.md. V0 은 보기만 — 그 사람 타임라인 그대로(내 컷과 어긋나도 된다, Jay ③).
  const shareTarget = useMemo(() => (target ? { projectId: target.projectId, seq: target.seq } : null), [target?.projectId, target?.seq]);
  const share = useEditShare({ scope: shareTarget ? `${authKey}:${shareTarget.projectId}:${shareTarget.seq}` : null, target: shareTarget, layout, doc, flash });
  const v0Share = share.v0?.share ?? null;
  // V0 전용 링크 — 조각마다 그 폴더의 내 팀 목록에서 찾는다(gen 먼저·job 보조 — 내 클립과 같은 규칙). 권한 밖으로 따로 찾지 않는다.
  const v0Links = useMemo(() => {
    const map = new Map<string, ClipLink>();
    for (const [key, part] of v0Share?.parts ?? []) {
      map.set(key, linkClip({ cut: part.folder, gen: part.gen, ...(part.job ? { job: part.job } : {}), track: 1 }, byCut.get(part.folder), list.complete));
    }
    return map;
  }, [v0Share, byCut, list.complete]);
  const v0SourceOf = useCallback((clip: SlotClip): EditSource => {
    const link = v0Links.get(clip.cut);
    const asset = link?.gen?.assets[0];
    return {
      state: link?.state ?? "unknown", url: asset?.file_path ?? null, type: asset?.type === "audio" ? null : asset?.type ?? clip.kind ?? null,
      thumb: link?.gen ? thumbOf(link.gen, 512) : null,
    };
  }, [v0Links]);
  // 재생용 배치 — 다른 편집 보기 중 V0 이 더 길면 내 배치 뒤에 빈 꼬리 자리(lib/editShare.withTail). 재생 엔진과 타임라인 폭·눈금·End·전체
  //  보기에만 쓴다 — 고르기·마크·북마크·Resolve 보내기·A1·클린 피드·한 트랙 보기는 layout(내 것)만.
  //  끝 = share.tail — 작업자를 바꾸는 동안은 앞 사람의 끝을 쥐고 있어, 새 사람의 것이 온 뒤 한 번에 맞춘다(중간에 내 끝으로 줄지 않는다).
  const playLayout = useMemo(() => (share.tail ? withTail(layout, share.tail) : layout), [layout, share.tail]);

  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const painted = useRef(0); // 마지막으로 그린 재생헤드 시각 — 꼬리가 줄 때 '줄기 전'에 어디 있었는지 본다
  const laneRef = useRef<((dir: 1 | -1) => void) | null>(null); // 트랙 높이 한 칸(EditTimeline 이 채운다) — 키로 지정한 트랙 높이 키우기·줄이기
  useEditShortcutsVersion(); // 단축키 지정이 바뀌면 툴팁의 키 글자를 다시 그린다(키 처리는 이벤트 때 지도를 읽어 바로 따른다)
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const playingRef = useRef(false);
  const isPlaying = useCallback(() => playingRef.current, []);
  const paint = useCallback((time: number) => {
    painted.current = time;
    const x = time * zoomRef.current;
    if (headRef.current) headRef.current.style.transform = `translateX(${x}px)`;
    const code = timecode(time);
    writeText(tcRef.current, code);
    painters.current.forEach((draw) => draw(time));
    const scroll = scrollRef.current; // 재생 중에는 재생헤드가 화면 밖으로 나가면 따라간다
    if (scroll && playingRef.current && (x < scroll.scrollLeft || x > scroll.scrollLeft + scroll.clientWidth - 40)) {
      scroll.scrollLeft = Math.max(0, x - 80);
    }
  }, []);
  // 꼬리가 줄어드는 순간(V0 끄기·사람 바꾸기·최신이 더 짧음) — 엔진이 위치를 맞추기 **전에** 그 전 시각을 보고(layout effect 가 엔진의
  //  effect 보다 먼저 돈다), 새 끝 뒤였으면 엔진이 새 배치를 받은 **뒤에** 정확히 새 끝으로 보낸다(settlePos 의 '−1프레임' 보정에 맡기지 않는다).
  //  같은 시퀀스 안에서만 — 시퀀스가 바뀌면 엔진이 그 시퀀스의 적힌 위치로 가야 한다(앞 시퀀스의 꼬리 시각으로 새 끝을 덮지 않는다).
  const playScope = target ? `${target.projectId}\n${target.seq}` : "";
  const shrinkTo = useRef<number | null>(null);
  const playTotal = useRef({ scope: playScope, total: playLayout.total });
  useLayoutEffect(() => {
    const before = playTotal.current;
    shrinkTo.current = before.scope === playScope && playLayout.total < before.total - 1e-9 && painted.current > playLayout.total - 1e-9
      ? playLayout.total : null;
    playTotal.current = { scope: playScope, total: playLayout.total };
  }, [playScope, playLayout.total]);
  const playback = useEditPlayback({
    scope: playScope, layout: playLayout, doc, sourceOf, videoRef: tlVideo.pair, paint, loop: ui.loop,
    range: rangeLoop ? marks.band : null, // 구간 반복 재생 — 반복(전체)과 따로 켠다
    speed: ui.speed,
    order: cuts, // 보던 컷이 빠졌을 때 '그다음 컷'을 내가 정한 순서에서 찾는다(숨긴 컷 포함)
    ephemeral: TAIL_KEY, // 꼬리 자리는 적어 두는 재생 위치에 남기지 않는다(내 끝으로)
  });
  const { view, now, seek, seekPos, stop, playRange } = playback;
  playingRef.current = view.playing;
  useEffect(() => {
    if (shrinkTo.current === null) return;
    const end = shrinkTo.current;
    shrinkTo.current = null;
    seek(end);
  }, [playScope, playLayout.total, seek]);
  const inTail = useCallback(() => now() > layout.total + 1e-9, [now, layout.total]); // 내 끝 뒤(V0 의 꼬리) — 위치 편집을 하지 않는다
  // 확대가 바뀌면 그리기 전에(layout) 재생헤드를 옮긴다 — useEffect 면 새 확대의 클립·눈금이 먼저 그려지고 재생헤드는 한 프레임 옛 자리에
  //  남아 Alt+휠 때마다 튀어 보였다(Jay 2026-10-23). 가로 스크롤 맞춤(EditTimeline 의 layout effect)도 같은 프레임이다.
  useLayoutEffect(() => paint(now()), [zoom, paint, now]);
  const registerPaint = useCallback((draw: (time: number) => void) => {
    painters.current.add(draw);
    draw(now());
    return () => {
      painters.current.delete(draw);
    };
  }, [now]);

  // 편집 화면이 키를 받게 초점을 둔다 — 탭 단추나 검색칸에 초점이 남아 있으면 Space·J·K·L 이 그쪽으로 간다.
  //  (화면 안의 단추들은 mousedown 에서 초점을 가져가지 않으므로, 누른 뒤에도 키는 계속 편집 화면 것이다.)
  const grabFocus = useCallback(() => {
    const root = rootRef.current;
    if (root && !root.contains(document.activeElement)) root.focus({ preventScroll: true });
  }, []);
  useEffect(grabFocus, [grabFocus]);

  // 폴더를 고른다 — 하위 폴더가 있으면 그 폴더가 시퀀스, 없으면(온전한 트리에서) 부모가 시퀀스고 그 컷으로 간다.
  const pendingCut = useRef<string | null>(null);
  const pickFolder = useCallback((path: string) => {
    if (!openProject) return;
    const node = findFolder(tree.roots, path);
    const parent = parentOf(path);
    const asCut = !node?.children?.length && tree.complete && !!parent;
    const next = { projectId: openProject, seq: asCut ? parent : path };
    pendingCut.current = asCut ? path : null;
    stop();
    setSelected(new Set());
    setTarget(next);
    saveEditTarget(next);
    // 그 폴더의 보이는 자리로 — 빈 첫 자리가 숨었으면 그 폴더의 첫 반복 자리(2026-10-26). 아직 없으면 배치에 생길 때(아래)
    const at = asCut && target?.projectId === next.projectId && target.seq === next.seq ? slotOfFolder(layout, path) : null;
    if (at) {
      pendingCut.current = null;
      seekPos({ cut: at, local: 0 });
    }
  }, [openProject, tree, target, stop, seekPos, layout]);
  useEffect(() => {
    const at = pendingCut.current && slotOfFolder(layout, pendingCut.current);
    if (!at) return;
    pendingCut.current = null;
    seekPos({ cut: at, local: 0 });
  }, [layout, seekPos]);

  // 길이 — 목록을 끝까지 받았으면 길이가 안 적힌 클립을 채우고, 영상은 실측값이 오면 고쳐 적는다(Undo 단계 아님).
  const rev = edit.rev;
  useEffect(() => {
    if (!list.complete) return;
    const durs = new Map<string, number>();
    for (const clip of doc.clips) {
      if (clip.dur !== undefined) continue;
      const gen = links.get(clipKey(clip))?.gen;
      durs.set(clipKey(clip), gen ? genSeconds(gen, knownVideoSeconds(gen.assets[0]?.file_path)) : DEFAULT_SEC);
    }
    if (durs.size) commit({ type: "recordDurations", args: [durs] }, { rev });
  }, [list.complete, doc, links, commit, rev]);
  //  · 영상 클립은 페이지를 열 때마다 다시 잰다(같은 페이지에서는 lib/videoDuration 이 기억한 값이 바로 온다). 적힌 길이만 보고
  //    '이미 쟀다'고 건너뛰지 않는다 — dur 에는 요청 길이와 실측값이 구분 없이 적히고, 요청 길이(params.duration)는 동기화로 바뀔 수
  //    있어 '지금의 요청 길이와 다르다'가 쟀다는 증거가 아니다. 건너뛰면 옛 요청 길이가 실측값인 양 굳는다(Codex 코드 리뷰 4회째 —
  //    10-13 에 그렇게 넣었다가 뺐다). 건너뛰려면 문서에 '쟀다'는 표시가 있어야 한다.
  //  · 잰 값은 첫 값이 온 뒤 MEASURE_SAVE_MS 동안 모아 한 번에 적는다 — 클립마다 적으면 영상 N개에 저장·다시 그리기가 N번이다.
  //    모으는 중에 문서가 바뀌거나 탭을 떠나면 그 자리에서 적는다. 시퀀스를 바꾸면 버려진다(rev 가 다르다) — 돌아오면 다시 잰다.
  //  · 잰 값과 조금이라도 다르면 고쳐 적는다 — 잰 값은 프레임에 맞춘 길이다(lib/videoDuration). 예전엔 '1프레임 넘게 다를 때만'
  //    적어, 소리까지 친 옛 길이(4.087초 = 98.1프레임)가 그림 길이(97프레임)로 안 바뀐 채 남았다(2026-10-14).
  //  · 그림 트랙으로 잰 값은 표(`durExact`)를 달아 적고, video.duration 으로 잰 값(서버가 그림 길이를 못 준 창)은 그 표가 있는
  //    클립을 **차이와 상관없이** 덮지 않는다 — 소리까지 친 길이라 그림보다 길게 나와, 두 창이 저장을 받을 때마다 서로 되돌렸다
  //    (Codex 코드 리뷰 — 처음엔 '1프레임 안쪽만' 막았는데 소리가 2프레임 이상 긴 파일에서 남았다).
  useEffect(() => {
    let alive = true;
    const batch = collectDurations();
    for (const clip of doc.clips) {
      const asset = links.get(clipKey(clip))?.gen?.assets[0];
      if (asset?.type !== "video" || !asset.file_path) continue;
      const key = clipKey(clip);
      void measureVideoSeconds(asset.file_path).then((seconds) => {
        if (!alive || !seconds) return;
        const sure = measuredExactly(asset.file_path);
        if (seconds === clip.dur && sure === !!clip.durExact) return;
        if (!sure && clip.durExact) return;
        batch.add(key, seconds, sure);
      });
    }
    return () => {
      alive = false;
      batch.dispose();
    };
  }, [doc, links, collectDurations, rev]);

  // 시퀀스를 바꾸거나 떠나면 줄 서 있던 길이 재기는 버린다(새 시퀀스의 것이 그 뒤로 밀리지 않게).
  useEffect(() => dropQueuedVideoMeasures, [target?.projectId, target?.seq]);

  // 고른 클립 중 타임라인에서 사라진 것은 고르기에서도 뺀다 — 문서에서 빠졌거나(되돌리기·다른 창의 변경) 그 컷이 숨겨졌다.
  //  안 빼면 D·Delete 가 보이지 않는 클립을 바꾼다(Codex 코드 리뷰).
  const shownKeys = useMemo(
    () => new Set(layout.cuts.flatMap((slot) => slot.clips.map(clipKey))),
    [layout],
  );
  useEffect(() => {
    setSelected((prev) => {
      const keep = [...prev].filter((key) => shownKeys.has(key));
      return keep.length === prev.size ? prev : new Set(keep);
    });
  }, [shownKeys]);

  const revNow = useRef(rev);
  revNow.current = rev;
  // 결과를 돌려준다(done 일 때만 고른 것을 새 열쇠로 바꾸는 곳이 있다). 낡은 rev 로 버린 것은 null.
  const act = useCallback((command: TimelineCommand, options?: TimelineCommandOptions) => {
    // 끌기·메뉴를 시작한 뒤 문서가 갈렸다(rev 가 낡았다) — 그 조작은 말없이 버린다. '잠긴 트랙…' 안내는 틀린 말이다(Codex 3회째 P3).
    if (options?.rev !== undefined && options.rev !== revNow.current) return null;
    // 'stopped'(다른 창의 저장 때문에 버림)에는 그 알림이 이미 떴다 — 덮지 않는다
    const result = commit(command, options);
    if (result === "none") flash(t("바꾸지 못했습니다 — 잠긴 트랙이 있거나 옮길 자리가 없습니다."));
    return result;
  }, [commit, flash, t]);

  const cut = view.cut === TAIL_KEY ? null : view.cut; // V0 의 꼬리(재생용 빈 자리)는 내 컷이 아니다
  // 이 컷의 공유 생성물과 넣은 트랙. '지금 보이는 것' 표는 따로 붙인다 — 그 표는 재생헤드가 클립을 넘을 때마다 바뀌는데,
  //  소스 테이프(아래)가 그때마다 다시 지어지면 안 된다(Codex 설계 검토). cut = 자리 열쇠 — 카드는 그 폴더의 것, 표는 그 자리의 것.
  const cutItems = useMemo<PoolItem[]>(() => {
    if (!cut) return [];
    const placed = doc.clips.filter((clip) => slotOf(clip) === cut);
    return (byCut.get(folderOf(cut)) ?? []).map((gen) => ({
      gen, track: placed.find((item) => links.get(clipKey(item))?.gen?.id === gen.id)?.track ?? null, showing: false,
    }));
  }, [cut, byCut, doc, links]);
  // 고른 생성물은 컷을 옮겨도 소스 뷰어에 남는다(이 시퀀스의 공유 목록에 있는 동안).
  const pickedId = pickedIds[pickedIds.length - 1] ?? null;
  const genById = useCallback((id: string | null) => (id ? list.gens.find((gen) => gen.id === id) ?? null : null), [list.gens]);
  // ── 뷰어 판(Jay 2026-10-08 · 10-14 오후) ── 판 자리: 왼쪽 0 · 오른쪽 1(싱글이면 오른쪽만 보인다). 판마다 무엇을 볼지 고른다:
  //  타임라인 · 소스 클립 · 소스 테이프 · 한 트랙만. 소스 엔진은 판마다 하나라(useSourcePane) 두 판이 서로 다른 소스 클립을 띄운다
  //  (Jay: "두개 화면 모두 소스클립이나 내가 정한 화면이 자유롭게 나와야한다"). 타임라인·같은 트랙은 시계가 하나라 두 판에 같이
  //  고르면 자리를 바꾼다. 한 트랙만 보는 판은 타임라인의 시계를 따라가는 보기다(EditSoloViewer) — 재생헤드·편집점·풀의 '지금 보이는
  //  것' 표는 판이 무엇을 보든 달라지지 않는다(Codex 설계 검토 — 엔진에 트랙만 거른 배치를 주면 다른 판과 아래 타임라인의 편집점이 바뀐다).
  // 다이나믹 재생 모드(Jay 2026-10-26 — 다빈치의 Dynamic Trim Mode, 아래 toggleDynamic) — 켜져 있는 동안 뷰어 자리는 타임라인 판 하나다:
  //  나뉘어 있던 판들이 한 창이 된다. 화면 설정(views·dual)은 건드리지 않으므로 끄면 보던 대로 돌아온다. 저장하지 않는다.
  const [dynamic, setDynamic] = useState(false);
  const places: (0 | 1)[] = ui.dual && !dynamic ? [0, 1] : [1];
  const viewAt = (place: 0 | 1): ViewMode => (dynamic ? "timeline" : ui.views[place]); // 그 판이 지금 보이는 것
  const slots: ViewMode[] = places.map(viewAt); // 보이는 판들(왼쪽부터)
  const orderOf = (place: 0 | 1) => places.indexOf(place); // 보이는 자리(-1 = 안 보인다)
  const srcModeOf = (place: 0 | 1) => (orderOf(place) >= 0 && isSourceView(viewAt(place)) ? (viewAt(place) as "source" | "tape") : null);
  // 판마다 고른 소스 클립 — null = 풀의 선택(마지막으로 고른 것)을 따라간다 · "" = 아무것도 안 띄운 채 굳었다 · id = 그 카드로 굳었다.
  //  저장하지 않는다. 풀의 선택을 따라가는 판은 한 번에 하나다(followPool) — 풀에서 고르기(누름·상자·해제)는 그 판에만 뜨고, 다른 소스
  //  클립 판은 지금 보이는 것으로 굳는다(Codex 코드 리뷰 — 안 그러면 같이 바뀌고, 상자 고르기·해제가 판에 안 따라왔다).
  const [paneGen, setPaneGen] = useState<[string | null, string | null]>([null, null]);
  const freezeOthers = (next: [string | null, string | null], keep: 0 | 1 | undefined) => {
    for (const place of [0, 1] as const) {
      if (place !== keep && next[place] === null && srcModeOf(place) === "source") next[place] = pickedId ?? "";
    }
    return next;
  };
  const setPaneGenAt = (place: 0 | 1, id: string | null) =>
    setPaneGen((prev) => {
      const next = freezeOthers([prev[0], prev[1]], place);
      next[place] = id;
      return next;
    });
  const tapeGens = useMemo(() => arrangePool(cutItems, "", ui.sort).map((item) => item.gen), [cutItems, ui.sort]);
  const tapeScope = `${target?.projectId ?? ""}\n${cut ?? ""}`;
  const gen0 = useMemo(() => genById(paneGen[0] ?? pickedId), [genById, paneGen, pickedId]);
  const gen1 = useMemo(() => genById(paneGen[1] ?? pickedId), [genById, paneGen, pickedId]);
  const src0 = useSourcePane({ place: 0, mode: srcModeOf(0), gen: gen0, tape: tapeGens, tapeScope, loop: ui.loopSrc, speed: ui.speed });
  const src1 = useSourcePane({ place: 1, mode: srcModeOf(1), gen: gen1, tape: tapeGens, tapeScope, loop: ui.loopSrc, speed: ui.speed });
  const srcPanes = [src0, src1] as const;
  // 풀의 '지금 보이는 것' 표 — 타임라인 뷰어에 보이는 클립((컷, 트랙)에 클립은 하나뿐이다)과 소스 클립 판에 떠 있는 카드(Jay 2026-10-14 —
  //  "소스클립에 들어가면 어떤게 들어갔는지 풀에도 표시". 싱글이면 S, 듀얼이면 어느 판인지 L·R·LR — 테이프는 재생하며 바뀌어 빼 둔다)
  const showingTrack = view.clip?.track ?? null;
  const srcIn0 = srcModeOf(0) === "source" ? gen0?.id : undefined;
  const srcIn1 = srcModeOf(1) === "source" ? gen1?.id : undefined;
  // 그 카드가 떠 있는 소스 클립 판 — 풀의 표와 폴더 창의 표가 같이 쓴다
  const sourceOfGen = useCallback((id: string): PoolItem["source"] => {
    const left = id === srcIn0;
    const right = id === srcIn1;
    return !left && !right ? undefined : !ui.dual ? "S" : left && right ? "LR" : left ? "L" : "R";
  }, [srcIn0, srcIn1, ui.dual]);
  // 타임라인에서 고른 클립의 카드 — 풀에서 다빈치에서 고른 것과 같은 빨간 고리로 보인다(Jay 2026-10-15 A, 다빈치처럼)
  const timelinePicked = useMemo(() => new Set([...selected].map((key) => links.get(key)?.gen?.id)), [selected, links]);
  const poolItems = useMemo<PoolItem[]>(() => cutItems.map((item) => {
    const source = sourceOfGen(item.gen.id);
    const showing = item.track !== null && item.track === showingTrack;
    const resolved = resolvePicked.has(item.gen.id); // 다빈치에서 고른 것(빨간 표)
    const onTimeline = timelinePicked.has(item.gen.id);
    const off = grayIds.has(item.gen.id); // 비활성(회색)
    return showing || source || resolved || onTimeline || off
      ? { ...item, showing, ...(source && { source }), ...(resolved && { resolve: true }), ...(onTimeline && { timeline: true }), ...(off && { off }) }
      : item;
  }), [cutItems, showingTrack, sourceOfGen, resolvePicked, timelinePicked, grayIds]);
  const tlOrder = slots.indexOf("timeline");
  const tlShown = tlOrder >= 0;
  // 재생 키(Space·J·K·L·←→·↑↓·Home·End)는 마지막에 누른 판의 시계로 간다(다빈치). 편집 키는 언제나 타임라인 것이다. 싱글이면 보이는 판.
  const [activePlace, setActivePlace] = useState<0 | 1>(1);
  const keyPlace: 0 | 1 = ui.dual && !dynamic ? activePlace : 1;
  const setModeAt = (place: 0 | 1, next: ViewMode) => {
    const views: [ViewMode, ViewMode] = [ui.views[0], ui.views[1]];
    if (views[1 - place] === next && !isSourceView(next)) views[1 - place] = views[place]; // 같은 시계의 같은 보기 — 자리를 바꾼다
    if (next === "source" && views[place] !== "source") setPaneGenAt(place, null); // 메뉴로 올린 소스 클립 판 = 마지막으로 고른 것
    views[place] = next;
    patchUi({ views });
    setActivePlace(place); // 방금 고른 판이 재생 키를 받는다
    setDynamic(false); // 다른 것을 보겠다고 골랐다(V0 단추·풀 카드 더블클릭) — 그 판이 보이게 모드를 끈다
  };
  type Engine = typeof playback;
  const engineOf = (place: 0 | 1): Engine => (isSourceView(viewAt(place)) ? srcPanes[place].play : playback);
  const totalOf = (place: 0 | 1) => (isSourceView(viewAt(place)) ? srcPanes[place].src.layout.total : playLayout.total);
  // 보이는 판의 시계들(같은 시계를 쓰는 두 판 — 타임라인 + 한 트랙만 — 은 하나로)
  const shownEngines = places.reduce<{ engine: Engine; total: number }[]>((all, place) => (
    all.some((item) => item.engine === engineOf(place)) ? all : [...all, { engine: engineOf(place), total: totalOf(place) }]), []);
  const multi = shownEngines.length > 1;
  // 다이나믹 재생 모드(Jay 2026-10-26 — "다빈치처럼 앞뒤 컷 보여주고 재생은 한 화면에서만") — 막대의 단추·W·무대의 ⊗. 켜면 뷰어 자리가
  //  타임라인 판 하나가 되고(위 places), 멈춘 동안 그 무대에 재생헤드에서 가장 가까운 편집점의 앞 컷 | 뒤 컷이 나란히 뜬다(EditTrimView).
  //  재생하면 두 칸을 걷고 한 화면으로 재생한다. ↑·↓ 는 재생헤드가 아니라 **보는 편집점**에서 앞·뒤로 간다(재생헤드가 편집점 사이에 있으면
  //  둘이 다르다 — 안 그러면 ↓ 를 눌러도 화면이 그대로다, Codex 설계 검토 10-08). 10-14 의 '두 판 재생을 한 번에'는 뺐다(Jay 2026-10-26).
  const volumeMemory = [useRef(1), useRef(1)] as const; // 판 자리마다 '끄기 전 소리 크기'(VolumeControl)
  const toggleDynamic = () => setDynamic(!dynamic);
  const keyEngine = engineOf(keyPlace);
  const keys = {
    toggle: keyEngine.toggle, stop: keyEngine.stop, shuttle: keyEngine.shuttle, stepFrames: keyEngine.stepFrames,
    stepEdit: dynamic ? (dir: 1 | -1) => {
      const points = editPoints(layout);
      seek(stepPoint(points, nearestPoint(points, now()), dir));
    } : keyEngine.stepEdit,
    edge: (end: boolean) => keyEngine.seek(end ? totalOf(keyPlace) : 0),
  };
  // 시계끼리는 같이 틀지 않는다 — 한쪽을 틀면 다른 쪽은 멈춘다(소리가 겹치지 않고, K 가 멈출 것이 하나다).
  //  타임라인 판이 없으면 타임라인의 영상은 소리를 끈다(아래 muted). 소스 판을 내리면 그 소스는 멈춘다(useSourcePane).
  const playingNow: [boolean, boolean, boolean] = [view.playing, src0.play.view.playing, src1.play.view.playing];
  const stopSrc0 = src0.play.stop;
  const stopSrc1 = src1.play.stop;
  const wasPlaying = useRef(playingNow);
  useEffect(() => {
    const before = wasPlaying.current;
    const nowOn = [view.playing, src0.play.view.playing, src1.play.view.playing];
    wasPlaying.current = nowOn as [boolean, boolean, boolean];
    const started = nowOn.findIndex((on, i) => on && !before[i]);
    if (started < 0) return;
    [stop, stopSrc0, stopSrc1].forEach((halt, i) => i !== started && halt());
  }, [view.playing, src0.play.view.playing, src1.play.view.playing, stop, stopSrc0, stopSrc1]);
  // 타임라인의 시계를 쓰는 판이 모두 사라지는 순간 그 시계도 멈춘다 — 가려진 채 돌면 K(같이 멈춤 포함)가 닿지 않았다(Codex 36회차).
  //  소스 판을 내리면 그 소스가 멈추는 것(useSourcePane)과 같은 규칙이다. 사라진 동안 Alt+/ 로 튼 것은 건드리지 않는다(바뀔 때만 돈다).
  const tlClockShown = places.some((place) => !isSourceView(viewAt(place)));
  useEffect(() => {
    if (!tlClockShown) stop();
  }, [tlClockShown, stop]);
  const controlsOf = (engine: Engine, total: number): ViewerControls =>
    ({ toggle: engine.toggle, stop: engine.stop, shuttle: engine.shuttle, seek: engine.seek, edge: (end) => engine.seek(end ? total : 0) });
  const viewOptions = useMemo<ViewOption[]>(() => [
    { value: "timeline", label: t("타임라인"), hint: t("위 트랙이 보인다") },
    { value: "source", label: t("소스 클립"), hint: t("풀에서 고른 것") },
    { value: "tape", label: t("소스 테이프"), hint: t("이 컷의 생성물을 이어서") },
    ...Array.from({ length: layout.tracks }, (_, i) => layout.tracks - i)
      .map((track) => ({ value: track, label: t("V{track} 만 보기").replace("{track}", String(track)) })),
    // 다른 편집 보기의 V0(편집 공유) — 켜져 있을 때만 고를 수 있다. 이미 고른 판은 꺼져도 안내 화면으로 남는다(저장값 그대로)
    ...(share.ui.others ? [{ value: "other" as const, label: share.ownerName ? `V0 · ${share.ownerName}` : t("V0 — 작업자 선택"), hint: t("다른 편집") }] : []),
  ], [layout.tracks, t, share.ui.others, share.ownerName]);
  // 풀에서 고르기(누름·상자·해제) — 풀의 선택을 따라갈 판: 재생 키를 받는 판이 소스면 그 판, 아니면 보이는 소스 판(왼쪽부터). 그 판이
  //  소스 클립이면 선택을 따라가고(마지막으로 고른 것 — 해제하면 빈다, 전과 같다), 소스 테이프면 테이프가 그 카드의 처음으로 간다(다빈치).
  //  다른 소스 클립 판은 지금 보이는 것으로 굳는다. 소스 판이 없으면 고르기만 한다(판을 소스로 올리면 그때 뜬다).
  const poolTarget = () => (srcModeOf(keyPlace) ? keyPlace : places.find((item) => srcModeOf(item)));
  const followPool = () => {
    const place = poolTarget();
    setPaneGen((prev) => {
      const next = freezeOthers([prev[0], prev[1]], place);
      if (place !== undefined && srcModeOf(place) === "source") next[place] = null;
      return next;
    });
    return place;
  };
  const pickInPool = (gen: Generation, additive: boolean) => {
    const adding = !additive || !pickedIds.includes(gen.id);
    const place = followPool();
    pickGen(gen, additive);
    const pane = place === undefined ? null : srcPanes[place];
    if (adding && pane && srcModeOf(place!) === "tape" && pane.src.byId.has(gen.id)) pane.play.seekPos({ cut: `${SRC_CUT}/${gen.id}`, local: 0 });
  };
  const pickManyInPool = (ids: string[]) => {
    followPool();
    setPickedIds(ids);
  };
  const clearPool = () => {
    followPool();
    clearPicked();
  };

  // 크게 보기·비교·폴더 창으로 넘길 때는 시계를 다 멈춘다 — 그 창이 떠 있는 동안 편집 키는 막혀 있어(backgroundKeysBlocked)
  //  뒤에서 도는 재생을 멈출 길이 없고, 크게 보기의 소리와 겹친다(Codex 배포 전 검토 2026-10-13).
  const stopBoth = useCallback(() => {
    stop();
    stopSrc0();
    stopSrc1();
  }, [stop, stopSrc0, stopSrc1]);
  // 더블클릭 = 크게 보기(재생) — 앱의 크게 보기 창. 앞뒤 넘기기는 풀에 지금 보이는 순서, '마지막으로 본'은 공유 & 리뷰 칸에 남는다.
  const openGen = useCallback((gen: Generation, shown: Generation[]) => {
    const target = previewTargetFromGenerations(shown, gen, 512);
    if (!target) return;
    stopBoth();
    onPreview({ ...target, sceneId: TEAM_SCOPE });
  }, [onPreview, stopBoth]);
  const openCompare = useCallback((gens: Generation[]) => {
    stopBoth();
    onCompare(gens);
  }, [onCompare, stopBoth]);
  // 카드의 트랙 메뉴(Jay 2026-10-08 — 10-13 부터 우클릭이 아니라 **휠 클릭**: 풀 카드의 우클릭은 폴더 창을 연다) — 미디어 풀의
  //  카드, 폴더 창의 카드를 휠 클릭하면 지금 있는 트랙을 보여 주고, 고르면 그 트랙에 넣는다(찬 트랙은 교체). 넣을 컷은 여는 순간에 정한다(풀 = 재생헤드가 있는 컷, 창 = 그 창의 컷). 편집 탭의 그 컷
  //  공유 목록에 있는 카드만 받는다 — 창에서 W 를 '전체'로 바꿔 보이는 다른 공간의 카드 등은 넣어도 '미디어 없음'으로 본다.
  //  그 카드가 그 컷의 '확인 못 한' 클립과 같은 것일 수 있으면 넣지 않는다: job 으로 이은 클립은 공유 목록을 끝까지 받기
  //  전에는 어느 카드인지 모른다 — 그때 넣으면 같은 생성물이 두 트랙에 들어가거나, 교체하면서 그 클립의 꺼짐이 사라진다.
  //  그 카드만 막는다: 컷 전체를 막으면 목록이 2,000건에서 잘린 시퀀스에서는 영영 풀리지 않는다(Codex 코드 리뷰).
  const maybePlaced = useCallback((path: string, gen: Generation) =>
    doc.clips.some((clip) => slotOf(clip) === path && !!clip.job && clip.job === gen.job_id &&
      links.get(clipKey(clip))?.state === "unknown"), [doc, links]);
  // rev = 연 순간의 문서 판 — 아래 트랙 머리 메뉴와 같게, 떠 있는 사이 다른 창이 이 편집을 바꾸면 닫고 고른 것도 그 판에서만 넣는다(58회차).
  const [menu, setMenu] = useState<{ gen: Generation; cut: string; x: number; y: number; rev: number } | null>(null);
  const menuBackRef = useRef<HTMLElement | null>(null); // 메뉴가 닫히면 초점을 돌려줄 곳(메뉴가 초점을 가져간다)
  const openMenu = useCallback((card: Pick<Generation, "id">, menuCut: string | null, x: number, y: number) => {
    const gen = menuCut ? byCut.get(folderOf(menuCut))?.find((item) => item.id === card.id) : undefined;
    if (!gen || !menuCut) return flash(t("이 카드는 넣을 수 없습니다 — 편집 탭의 이 컷 공유 목록에 없습니다."));
    if (maybePlaced(menuCut, gen)) return flash(t("이 카드는 이미 넣은 클립일 수 있습니다 — 공유 목록을 다 받은 뒤에 다시 해 주세요."));
    menuBackRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setMenu({ gen, cut: menuCut, x, y, rev });
  }, [byCut, maybePlaced, flash, t, rev]);
  // 트랙 머리 우클릭 메뉴·북마크 편집 창 — 여는 순간의 rev 를 잡아 둔다. 떠 있는 사이 다른 창이 이 편집을 바꾸면(rev 가
  //  갈린다) 닫고, 그 뒤에 고른 것은 저장하지 않는다(옛 화면을 보고 고른 것이 새 문서를 덮지 않게 — Codex 설계 검토).
  //  blank = 트랙 밖 빈 곳의 우클릭(Jay 2026-10-23) — '트랙 추가(맨 위에) · 빈 트랙 모두 삭제'만, track = 맨 위 트랙
  const [trackMenu, setTrackMenu] = useState<{ track: number; x: number; y: number; rev: number; blank?: boolean } | null>(null);
  const [markerMenu, setMarkerMenu] = useState<{ key: string; x: number; y: number; rev: number } | null>(null);
  const [colorMenu, setColorMenu] = useState<{ x: number; top: number; bottom: number; rev: number } | null>(null); // 막대의 북마크 단추 옆 ▾
  const [listMenu, setListMenu] = useState<{ x: number; top: number; bottom: number } | null>(null); // 막대의 목록 단추
  // 그 두 단추 — 메뉴가 뜬 채 다시 누르면 닫는다. 메뉴는 자기를 연 단추의 누름을 바깥 누름으로 치지 않는다(EditMenu 의 trigger):
  //  치면 누르는 순간 닫히고 뒤따르는 click 이 다시 열어, 다시 눌러도 닫히지 않았다(2026-10-11 조작 점검 R45).
  const colorBtnRef = useRef<HTMLButtonElement>(null);
  const listBtnRef = useRef<HTMLButtonElement>(null);
  // 클립 우클릭 메뉴(Jay 2026-10-08) — Resolve 보내기. 고른 클립 위에서 누르면 고른 것 모두, 아니면 그 클립 하나(고른 것은
  //  그대로 둔다). 문서가 바뀌면 닫는다 — 그 클립이 이미 없을 수 있다.
  const [clipMenu, setClipMenu] = useState<{ keys: string[]; x: number; y: number } | null>(null);
  const openClipMenu = useCallback((key: string, x: number, y: number) => {
    menuBackRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setClipMenu({ keys: selected.has(key) ? [...selected] : [key], x, y });
  }, [selected]);
  // 클립 길이 조절 창(Jay 2026-10-13) — 타임라인의 클립을 휠 클릭. 영상만이고 잠긴 트랙은 안 된다(setClipRange 의 거부와 같다 — 창을
  //  띄우기 전에 까닭을 알린다). group = 이 창을 한 번 연 동안의 걸음들을 되돌리기 한 단계로 묶는 이름(useEditDoc).
  //  **떠 있는 창이다**(같은 날 밤 Jay: "플로팅창으로") — 메뉴가 아니라서 다른 메뉴를 여닫아도(closeMenu) 떠 있고, 떠 있는 동안 타임라인을
  //  그대로 쓴다. 떠 있는 채 다른 클립을 휠 클릭하면 창이 그 클립으로 바뀐다(새 group). 닫는 것: ✕ · 창 안의 Esc · 아래의 셋.
  //  문서가 갈리면(rev) 닫는다 — 아래 효과. **저장 충돌을 알게 됐을 때도 닫는다**(edit.conflict): 슬라이더를 끄는 도중이면 같은 끌기의
  //  다음 걸음이 '알고 이어 가는 편집'으로 저장돼, 알림을 읽기도 전에 다른 창의 저장을 덮는다(Codex 코드 리뷰 2회째 P1).
  //  anchor = 연 순간의 그 클립의 화면 자리(보이는 부분) — 창이 그 근처에 뜬다(Jay 2026-10-14). 창이 새로 뜰 때만 쓰인다.
  const [trimPop, setTrimPop] = useState<{ key: string; group: string; rev: number; anchor: TrimAnchor | null } | null>(null);
  const trimSerial = useRef(0);
  const openTrim = useCallback((key: string) => {
    const clip = doc.clips.find((item) => clipKey(item) === key);
    if (!clip) return;
    if (doc.tracksLocked.includes(clip.track)) return flash(t("잠긴 트랙의 클립은 길이를 바꿀 수 없습니다."));
    // 그림인지는 이어진 생성물로 먼저 본다 — kind 가 안 적힌 옛 클립은 문서만으로는 영상으로 보인다
    if ((links.get(key)?.gen?.assets[0]?.type ?? clip.kind) === "image") return flash(t("그림은 길이를 줄일 수 없습니다 — 영상 클립만 됩니다."));
    stopBoth(); // 창을 열면 초점(키)이 창으로 간다 — Space 는 창 안의 재생이 되므로 뒤에서 도는 재생은 멈춰 둔다
    // 휠 클릭도 메뉴의 '길이 조절'도 그 클립 요소에서 잰다. 타임라인의 보이는 칸 밖(트랙 머리 밑·옆으로 넘긴 부분)은 뺀다
    const view = scrollRef.current?.getBoundingClientRect();
    const box = [...(scrollRef.current?.querySelectorAll<HTMLElement>(".ed-clip") ?? [])]
      .find((item) => item.dataset.clip === key)?.getBoundingClientRect();
    const left = box && view ? Math.max(box.left, view.left) : 0;
    const right = box && view ? Math.min(box.right, view.right) : 0;
    const anchor = box && right > left ? { x: left, y: box.top, width: right - left, height: box.height } : null;
    setTrimPop({ key, group: `trim:${key}:${++trimSerial.current}`, rev, anchor });
  }, [doc, links, flash, t, stopBoth, rev]);
  // 속도 막대(Jay 2026-10-23 Ctrl+R, 다빈치 리타임 컨트롤) — 고른 영상 클립 하나에 켠다. 화면 상태(저장 안 함). 길이 조절 창처럼 여는 순간의
  //  rev 를 잡아 두고, 문서가 갈리거나·저장 충돌·그 클립이 빠지거나 트랙이 잠기면 끈다(아래).
  const [retime, setRetime] = useState<{ key: string; rev: number } | null>(null);
  const editConflict = edit.conflict;
  useEffect(() => {
    if (editConflict) {
      setTrimPop(null);
      setRetime(null);
    }
  }, [editConflict]);
  const openTrackMenu = useCallback((track: number, x: number, y: number, blank = false) => {
    menuBackRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setTrackMenu({ track, x, y, rev, blank });
  }, [rev]);
  const openMarkerMenu = useCallback((key: string, x: number, y: number) => {
    menuBackRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setMarkerMenu({ key, x, y, rev });
  }, [rev]);
  useEffect(() => {
    setMenu(null);
    setTrackMenu(null);
    setMarkerMenu(null);
    setColorMenu(null);
    setListMenu(null);
    setClipMenu(null);
    setTrimPop(null);
    setRetime(null);
  }, [rev]);
  const closeMenu = useCallback(() => {
    setMenu(null);
    setTrackMenu(null);
    setMarkerMenu(null);
    setColorMenu(null);
    setListMenu(null);
    setClipMenu(null);
    const back = menuBackRef.current;
    menuBackRef.current = null;
    if (back?.isConnected) back.focus({ preventScroll: true });
  }, []);
  // 길이 조절 창을 닫는다 — 초점을 편집 화면으로 돌려 키가 바로 타임라인의 것이 되게 한다(창은 body 에 그려져 있어, 그대로 두면
  //  초점이 body 로 떨어진다).
  const closeTrim = useCallback(() => {
    setTrimPop(null);
    rootRef.current?.focus({ preventScroll: true });
  }, []);
  // 그 두 단추를 왼쪽이 아닌 단추(오른쪽·가운데)로 누른 것은 여닫기가 아니다(click 이 오지 않는다). 메뉴가 그 단추의 누름을
  //  바깥 누름에서 뺐으므로 여기서 닫는다 — 안 닫으면 그 누름에만 메뉴가 남는다(전에는 어느 단추로 눌러도 닫혔다).
  const closeOnAuxPress = (event: { button: number }) => {
    if (event.button !== 0) closeMenu();
  };
  // 반복 자리에서 연 폴더 창(Jay 2026-10-23 ⑤) — 창(App)에는 폴더 경로가 가고, 어느 자리에서 열었는지는 여기서 기억한다. 쓰는 조건 = 같은 문서 ·
  //  창이 그 폴더 · 그 자리가 전체 순서에 있음(숨겨도 된다). 어긋나면 첫 자리(peekPath)로 넣는다. 창을 연 순간의 null → 폴더 변화로는 지우지 않고,
  //  창이 닫히면(peekPath = null) 지운다(Codex 설계 3차).
  const [peekSlot, setPeekSlot] = useState<{ docKey: string | null; key: string } | null>(null);
  useEffect(() => { if (!peekPath) setPeekSlot(null); }, [peekPath]);
  //  연 반복 자리가 없으면 폴더(첫 자리) — 첫 자리가 숨어 있으면(빈 첫 자리, 2026-10-26) 그 폴더의 첫 살아 있는 반복 자리(숨은 첫 자리에 넣어 되살리지 않게)
  const peekKey = peekPath && peekSlot && peekSlot.docKey === docKey && folderOf(peekSlot.key) === peekPath && cuts.includes(peekSlot.key)
    ? peekSlot.key
    : peekPath && !cuts.includes(peekPath) ? cuts.find((key) => folderOf(key) === peekPath) ?? peekPath : peekPath;
  useEffect(() => setMenu(null), [peekKey, cut, target?.projectId, target?.seq]); // 보던 컷·창이 바뀌면 닫는다
  useEffect(() => {
    cardMenuRef.current = (card, x, y) => openMenu(card, peekKey, x, y);
    return () => {
      cardMenuRef.current = null;
    };
  }, [cardMenuRef, openMenu, peekKey]);
  // 보낼 것 — 공유 목록에서 찾은 생성물만(같은 생성물이 두 컷에 있으면 한 번)
  const clipMenuGens = useMemo(() => {
    const found = new Map<string, Generation>();
    for (const key of clipMenu?.keys ?? []) {
      const gen = links.get(key)?.gen;
      if (gen) found.set(gen.id, gen);
    }
    return [...found.values()];
  }, [clipMenu, links]);
  const clipMenuOne = clipMenu?.keys.length === 1 ? doc.clips.find((clip) => clipKey(clip) === clipMenu.keys[0]) : undefined;
  // 길이 조절 창이 보는 클립 — 지금 배치의 것(쓰는 길이·원본 길이가 걸음마다 새로 온다). 작은 화면은 틀 수 있는 영상일 때만.
  const trimClip = trimPop ? layout.cuts.flatMap((slot) => slot.clips).find((clip) => clipKey(clip) === trimPop.key) : undefined;
  const trimSource = trimClip ? sourceOf(trimClip) : null;
  const trimSrc = trimSource?.state === "ok" && trimSource.type === "video" ? trimSource.url : null;
  // 떠 있는 동안 그 클립이 타임라인에서 빠졌거나(지움·숨긴 컷) 그 트랙이 잠기면 창을 닫는다 — 조절할 것이 없다
  const trimGone = !!trimPop && (!trimClip || doc.tracksLocked.includes(trimClip.track));
  useEffect(() => {
    if (trimGone) setTrimPop(null);
  }, [trimGone]);
  // 속도 막대도 같다 — 그 클립이 빠졌거나 트랙이 잠기면 끈다
  const retimeClip = retime ? layout.cuts.flatMap((slot) => slot.clips).find((clip) => clipKey(clip) === retime.key) : undefined;
  const retimeGone = !!retime && (!retimeClip || doc.tracksLocked.includes(retimeClip.track));
  useEffect(() => {
    if (retimeGone) setRetime(null);
  }, [retimeGone]);
  const closeRetime = useCallback(() => setRetime(null), []);
  // 놓을 때 한 번 — 속도는 setClipSpeed(원본 길이를 문서가 모를 때를 위해 배치가 쓴 원본 길이를 같이 준다), 끝은 길이 조절 창과 같은 setClipRange
  const onRetime = useCallback((key: string, change: RetimeChange) => {
    if (!retime || retime.key !== key) return;
    const full = layout.cuts.flatMap((slot) => slot.clips).find((clip) => clipKey(clip) === key)?.full;
    act("speed" in change ? { type: "setClipSpeed", args: [key, change.speed, full] } : { type: "setClipRange", args: [key, change.range] },
      { rev: retime.rev });
  }, [retime, layout, act]);
  // 창이 스스로 닫힐 때(다른 창의 저장 · 저장 충돌 · 클립이 빠짐·트랙 잠김)도 초점을 편집 화면으로 돌린다 — 창은 body 에 그려져 있어,
  //  초점을 쥔 채 사라지면 초점이 body 로 떨어진다(✕·Esc 의 closeTrim 은 스스로 돌린다). 초점을 다른 곳(풀·폴더 창)에 둔 채였다면
  //  건드리지 않는다(2026-10-14 두 창 실측).
  const trimOpen = !!trimPop;
  const trimWasOpen = useRef(false);
  useEffect(() => {
    if (trimWasOpen.current && !trimOpen && document.activeElement === document.body) rootRef.current?.focus({ preventScroll: true });
    trimWasOpen.current = trimOpen;
  }, [trimOpen]);
  const menuOwn = menu && doc.clips.find((clip) => slotOf(clip) === menu.cut && links.get(clipKey(clip))?.gen?.id === menu.gen.id);
  const menuRows: TrackRow[] = !menu ? [] : Array.from({ length: layout.tracks }, (_, i) => layout.tracks - i).map((track) => ({
    track,
    state: placeState(doc, menu.cut, menuOwn, track),
  }));
  // 카드를 그 컷의 그 트랙에 넣는다 — 휠 클릭 메뉴와 끌어 놓기가 같이 쓰는 한 길이다(같은 문지기).
  //  카드는 **지금의 공유 목록**에서 다시 찾는다 — 메뉴가 떠 있거나 끄는 사이 그 카드가 목록에서 빠졌으면(다른 창의 공유 해제 →
  //  다시 받기) 연 순간의 사본으로 넣지 않는다: 잘 있던 클립이 '미디어 없음' 클립으로 갈린다.
  //  cutPath = 자리 열쇠 — 카드는 그 폴더의 공유 목록에서, 이미 넣은 클립은 그 자리에서 찾는다.
  const ownClip = (cutPath: string, genId: string) =>
    doc.clips.find((clip) => slotOf(clip) === cutPath && links.get(clipKey(clip))?.gen?.id === genId);
  const cardOf = (cutPath: string, genId: string) => byCut.get(folderOf(cutPath))?.find((item) => item.id === genId);
  const placeCard = (genId: string, cutPath: string, track: number, options?: { rev?: number }) => {
    const gen = cardOf(cutPath, genId);
    if (!gen) return flash(t("이 카드는 넣을 수 없습니다 — 편집 탭의 이 컷 공유 목록에 없습니다."));
    const asset = gen.assets[0];
    if (asset.type === "audio") return flash(t("오디오는 영상 타임라인에 넣을 수 없습니다."));
    if (maybePlaced(cutPath, gen)) return flash(t("이 카드는 이미 넣은 클립일 수 있습니다 — 공유 목록을 다 받은 뒤에 다시 해 주세요.")); // 그사이 다시 받기가 시작됐다
    const own = ownClip(cutPath, genId);
    const clip = {
      // job 으로 다시 이은 클립이면 그 클립을 옮긴다(문서에 적힌 옛 id 로 찾는다)
      cut: cutPath, gen: own?.gen ?? gen.id, job: gen.job_id, kind: asset.type,
      dur: genSeconds(gen, knownVideoSeconds(asset.file_path)),
    };
    act({ type: "placeClip", args: [clip, track] }, options);
  };
  // 카드를 컷 경계에 놓았다(Jay 2026-10-23 ⑤) — 그 카드 폴더의 새 자리를 before 앞에 만들고 그 트랙에 넣는다. 같은 생성물이 다른 자리에 있어도 된다.
  const insertCard = (genId: string, cutPath: string, before: string | null, track: number, options: { rev: number }) => {
    const gen = cardOf(cutPath, genId);
    if (!gen) return flash(t("이 카드는 넣을 수 없습니다 — 편집 탭의 이 컷 공유 목록에 없습니다."));
    const asset = gen.assets[0];
    if (asset.type === "audio") return flash(t("오디오는 영상 타임라인에 넣을 수 없습니다."));
    const card = { cut: folderOf(cutPath), gen: gen.id, job: gen.job_id, kind: asset.type, dur: genSeconds(gen, knownVideoSeconds(asset.file_path)) };
    act({ type: "insertSlot", args: [cuts, card, before, track, newSlotId()] }, options);
  };
  const placeTo = (track: number) => {
    if (!menu) return;
    closeMenu();
    placeCard(menu.gen.id, menu.cut, track, { rev: menu.rev });
  };

  // 풀의 카드를 끌어 타임라인에 넣기(Jay 2026-10-13) — 몸짓은 풀(EditPool)이 알리고, 여기서 무엇이 어디에 놓이는지를 정한다.
  //  · 끌기가 시작되는 순간 {컷, 카드 id, 문서의 rev}를 잡아 두고 재생을 멈춘다. 끄는 동안 재생·편집 키는 쉰다(Esc 겹) — Esc = 버림.
  //  · 넣을 컷은 **그때의 컷**이다(풀은 재생헤드가 있는 컷을 보여 주므로, 놓는 순간의 컷으로 보면 다른 컷일 수 있다).
  //  · 그사이 문서가 갈리거나(rev) 풀의 컷이 바뀌거나 그 카드가 목록에서 사라지면 끌기를 버린다.
  //  · 놓을 곳 = 포인터 바로 밑에 실제로 보이는 영상 줄(data-track)뿐 — 소리 줄·눈금자·컷 머리·창에 덮인 곳·화면 밖은 아니다.
  //    가로 위치는 보지 않는다(그 카드의 컷 칸에 들어간다). 이미 그 트랙에 있거나 잠겼으면 아무 일도 없다(메뉴의 흐린 줄과 같다).
  //  · 뷰어에 놓으면(Jay 2026-10-14) **놓은 판**이 그 카드를 소스 클립으로 본다(그 판이 무엇을 보고 있었든). 편집 문서는 바꾸지 않는다
  //    (풀에서 카드를 누른 것과 같다). view = 지금 뷰어 위다(안내 글).
  type CardDrag = { id: string; cut: string; rev: number; hint: Omit<DropHint, "cut"> | null; view?: boolean };
  const [cardDrag, setCardDragState] = useState<CardDrag | null>(null);
  const cardDragLive = useRef(cardDrag);
  cardDragLive.current = cardDrag;
  // 풀은 start 에 이어 같은 이벤트 안에서 move 를 부른다 — 다음 렌더를 기다리지 않게 ref 를 같이 고친다
  const setCardDrag = (next: CardDrag | null) => {
    cardDragLive.current = next;
    setCardDragState(next);
  };
  const ghostRef = useRef<HTMLDivElement | null>(null);
  const ghostAt = useRef<[number, number]>([0, 0]);
  const moveGhost = () => {
    const [x, y] = ghostAt.current;
    if (ghostRef.current) ghostRef.current.style.transform = `translate(${x + 14}px, ${y + 14}px)`;
  };
  //  컷 경계 위(트랙 줄)면 끼워 넣기다(Jay 2026-10-23 ⑤ — before 가 있는 힌트). 그 밖은 지금처럼 끌기 시작 때의 자리. 트랙 위의 빈 곳은
  //  놓을 곳이 아니다(data-track 이 없다 — 맨 위 빈 트랙 줄·새 트랙 만들기는 Jay 가 없앴다, 2026-10-23).
  const hintAt = (drag: { id: string; cut: string }, x: number, y: number): Omit<DropHint, "cut"> | null => {
    const lane = document.elementFromPoint(x, y)?.closest<HTMLElement>(".ed-lanes [data-track]");
    const track = Number(lane?.dataset.track);
    if (!lane || !(track > 0)) return null;
    // 경계 띠면 끼워 넣기 · 같은 폴더의 자리 몸통이면 **그 자리**(into — 2026-10-26) · 다른 폴더 몸통이면 가장 가까운 경계(Jay 2026-10-23)
    const target = dropTargetAt(layout, x - lane.getBoundingClientRect().left, zoomRef.current, drag.cut);
    if (target?.kind === "edge") return { track, state: doc.tracksLocked.includes(track) ? "locked" : "empty", before: target.before };
    const into = target?.kind === "slot" ? target.path : drag.cut;
    return { track, state: placeState(doc, into, ownClip(into, drag.id), track), into };
  };
  const onCardDrag = (phase: "start" | "move" | "drop" | "cancel", id: string, x: number, y: number) => {
    ghostAt.current = [x, y];
    if (phase === "start") {
      if (!cut || !cardOf(cut, id)) return;
      stopBoth();
      setCardDrag({ id, cut, rev, hint: null });
      return;
    }
    const drag = cardDragLive.current;
    if (!drag || drag.id !== id) return; // 버린 끌기에 딸려 온 것(Esc 로 버린 뒤의 움직임·놓기)
    if (phase === "cancel") return setCardDrag(null);
    const hint = hintAt(drag, x, y);
    const pane = hint ? null : viewerAt(x, y);
    if (phase === "move") {
      moveGhost();
      if (hint?.track !== drag.hint?.track || hint?.state !== drag.hint?.state || hint?.before !== drag.hint?.before ||
        hint?.into !== drag.hint?.into || !!pane !== !!drag.view) {
        setCardDrag({ ...drag, hint, view: !!pane });
      }
      return;
    }
    setCardDrag(null);
    if (hint && hint.state !== "here" && hint.state !== "locked") {
      if (hint.before !== undefined) insertCard(drag.id, drag.cut, hint.before, hint.track, { rev: drag.rev });
      else placeCard(drag.id, hint.into ?? drag.cut, hint.track, { rev: drag.rev });
    }
    const gen = pane && cardOf(drag.cut, drag.id);
    if (!pane || !gen) return;
    // 놓은 판(EditViewer 의 data-place)이 그 카드를 소스 클립으로 띄운다 — 타임라인·한 트랙만·소스 테이프 판이어도 바꾼다(Jay 2026-10-14
    //  오후: 오른쪽 타임라인 판에 놓았는데 왼쪽 소스 판만 바뀌었다). 다른 판은 그대로다.
    const place: 0 | 1 = pane.dataset.place === "0" ? 0 : 1;
    if (viewAt(place) !== "source") setModeAt(place, "source");
    else setActivePlace(place);
    setPaneGenAt(place, gen.id);
    pickGen(gen, false);
  };
  const viewerAt = (x: number, y: number) => document.elementFromPoint(x, y)?.closest<HTMLElement>(".ed-view:not([hidden])") ?? null;
  const cardDragging = !!cardDrag;
  useEscapeClose(() => setCardDrag(null), cardDragging, true, true);
  useDragKeyHold(cardDragging); // 초점이 남은 뒤의 단추(재생·트랙 눈)를 Space·Enter 가 누르지 않게
  const cardDragGone = !!cardDrag && (cardDrag.rev !== rev || cardDrag.cut !== cut || !cardOf(cardDrag.cut, cardDrag.id));
  useEffect(() => {
    if (cardDragGone) setCardDrag(null);
  }, [cardDragGone]);
  const cardDragGen = cardDrag ? cardOf(cardDrag.cut, cardDrag.id) ?? null : null;
  const dropHint = useMemo<DropHint | null>(
    () => (cardDrag?.hint ? { ...cardDrag.hint, cut: cardDrag.hint.into ?? cardDrag.cut } : null), // 강조 칸 = 도착 자리
    [cardDrag],
  );

  // 컷(폴더) 순서(Jay 2026-10-13) — 타임라인의 컷 머리 칸을 끌어 바꾼다(EditTimeline). before = 놓은 자리의 바로 뒤에 **보이는** 컷
  //  (없으면 맨 뒤). 전체 순서(cuts — 숨긴 컷 포함)에서 그 컷 앞에 끼우므로 숨긴 컷은 제자리에 남는다. 되돌리기 한 단계.
  const moveCutTo = useCallback((path: string, before: string | null, startedRev: number) => {
    act({ type: "moveCut", args: [cuts, path, before] }, { rev: startedRev });
  }, [act, cuts]);

  const lockedTrack = (track: number) => doc.tracksLocked.includes(track);
  const trackAct = (action: TrackAct) => {
    if (!trackMenu) return;
    const { track, rev: opened } = trackMenu;
    closeMenu();
    if (typeof action === "object") {
      commit({ type: "setTrackColor", args: [track, action.color] }, { rev: opened });
      return;
    }
    // 트랙을 지우면 그 트랙의 클립도 빠진다 — 되돌리기(Ctrl+Z)로 살린다
    const command: TimelineCommand = action === "add" ? { type: "addTrack", args: [track] }
      : action === "up" || action === "down" ? { type: "moveTrack", args: [track, action === "up" ? 1 : -1] }
        : action === "delete" ? { type: "deleteTrack", args: [track] } : { type: "deleteEmptyTracks", args: [] };
    act(command, { rev: opened });
  };
  // 북마크 편집 창이 보는 북마크 — 원래 열쇠로 찾는다. 사라졌으면(지움·되돌리기·컷 숨김) 창도 닫는다.
  const editing = markerMenu ? bookmarks.find((item) => item.key === markerMenu.key) ?? null : null;
  useEffect(() => {
    if (markerMenu && !editing) setMarkerMenu(null);
  }, [markerMenu, editing]);

  // 그림(클립)을 누르면 그 컷으로 간다 — 이미 그 컷이면 보던 자리 그대로.
  const pickCut = useCallback((path: string) => {
    if (view.cut !== path) seekPos({ cut: path, local: 0 });
  }, [view.cut, seekPos]);
  // 그 컷의 폴더 창에 붙일 표 — 넣은 트랙("V1 - 선택 카드") · 소스 클립 판("소스 L") · 우클릭해서 창을 연 카드("방금 누른 카드"),
  //  한 카드에 여럿이면 이어서 적는다(Jay 2026-10-14). 지금 뷰어에 보이는 것(타임라인의 그 클립·소스 판)과 누른 카드만 라임이고,
  //  창이 열릴 때 타임라인의 그 카드로 내려간다.
  //  path = 자리 열쇠. 넣은 트랙 표는 문서의 그 자리 클립으로 만든다 — 창을 연 채 그 자리가 숨겨져도(배치에 없다) 표가 남는다(Codex 설계 4차).
  //  '지금 보이는 것' 강조만 배치를 따른다.
  const cutMarks = useCallback((path: string, clicked: string | null) => {
    const slot = layout.cuts.find((item) => item.path === path);
    const lead = !slot ? null : view.cut === path ? view.clip : visibleClip(doc, slot, 0);
    const parts = new Map<string, { labels: string[]; lead: boolean }>();
    const add = (id: string, label: string, isLead: boolean) => {
      const part = parts.get(id) ?? { labels: [], lead: false };
      parts.set(id, { labels: [...part.labels, label], lead: part.lead || isLead });
    };
    let focusId: string | null = null;
    for (const clip of doc.clips.filter((item) => slotOf(item) === path).sort((a, b) => a.track - b.track)) {
      const id = links.get(clipKey(clip))?.gen?.id ?? clip.gen; // job 으로 다시 이은 클립은 지금의 카드 id
      const isLead = !!lead && lead.gen === clip.gen;
      add(id, editMarkLabel(clip.track, t), isLead);
      if (isLead) focusId = id;
    }
    for (const id of new Set([srcIn0, srcIn1])) if (id) add(id, sourceMarkLabel(sourceOfGen(id), t), true);
    if (clicked) add(clicked, t("방금 누른 카드"), true);
    const marks: Record<string, CardMark> = {};
    for (const [id, part] of parts) marks[id] = { label: part.labels.join(" · "), lead: part.lead };
    return { marks, focusId };
  }, [layout, view.cut, view.clip, doc, links, t, srcIn0, srcIn1, sourceOfGen]);
  const [peekClicked, setPeekClicked] = useState<string | null>(null); // 풀의 카드를 우클릭해 연 창 — 그 카드(창이 닫히면 잊는다)
  useEffect(() => { if (!peekPath) setPeekClicked(null); }, [peekPath]);
  // 컷을 더블클릭 — 그 컷으로 재생헤드를 옮기고(이미 그 컷이면 그대로) 재생을 멈춘 뒤, 공유 & 리뷰의 '폴더 보기' 창을 그 컷
  //  폴더로 연다. 창은 App 의 것이라 여기서는 무엇을 열지와, 타임라인에 넣은 카드에 붙일 표만 넘긴다.
  //  미디어 풀의 카드를 우클릭해도 같은 창이다(Jay 2026-10-13) — 그때는 누른 카드가 보이게 연다(focusId).
  const openCut = useCallback((path: string, focusId?: string) => {
    if (!target || !layout.cuts.some((item) => item.path === path)) return;
    stopBoth();
    if (view.cut !== path) seekPos({ cut: path, local: 0 });
    setPeekClicked(focusId ?? null);
    setPeekSlot(isRepeatSlot(path) ? { docKey, key: path } : null);
    onOpenCutFolder({
      projectId: target.projectId, projectName: projects.find((item) => item.id === target.projectId)?.name ?? "",
      path: folderOf(path), ...cutMarks(path, focusId ?? null), ...(focusId ? { focusId } : null),
    });
  }, [layout, target, stopBoth, view.cut, seekPos, cutMarks, onOpenCutFolder, projects, docKey]);
  // 창이 떠 있는 동안 표를 살려 둔다 — 창에서 트랙 메뉴(휠 클릭)로 넣고 바꾸면 그 자리에서 표가 바뀐다. 글로 비교해, 내용이 바뀔
  //  때만 알린다(알릴 때마다 App 이 다시 그려지므로 객체로 비교하면 끝없이 돈다).
  const peekMarks = peekKey ? JSON.stringify(cutMarks(peekKey, peekClicked).marks) : null;
  useEffect(() => {
    if (peekMarks !== null) onPeekMarks(JSON.parse(peekMarks) as Record<string, CardMark>);
  }, [peekMarks, onPeekMarks]);

  // 창에서(또는 다른 화면에서) 공유를 풀거나 지웠을 수 있다 — 창이 닫히면, 그리고 생성물이 바뀌었다는 알림이 오면 공유 목록을
  //  다시 받는다. 알림은 창을 닫은 뒤에 끝난 요청도 잡는다(닫을 때 한 번만 받으면 그 요청보다 먼저 끝날 수 있다).
  const reloadList = list.reload;
  const reloadTimer = useRef<number | null>(null);
  const reloadCountsNeeded = useRef(false);
  const reloadFullNeeded = useRef(false);
  const reloadTagIds = useRef(new Set<string>());
  useEffect(() => () => {
    if (reloadTimer.current !== null) window.clearTimeout(reloadTimer.current);
    reloadTimer.current = null;
    reloadCountsNeeded.current = false;
    reloadFullNeeded.current = false;
    reloadTagIds.current.clear();
  }, [authKey, workspace.scope, workspace.id, allWorkspaces, target?.projectId, target?.seq]);
  const reloadSoon = (countsNeeded = true, ids?: string[]) => {
    reloadCountsNeeded.current ||= countsNeeded;
    reloadFullNeeded.current ||= !ids;
    ids?.forEach((id) => reloadTagIds.current.add(id));
    if (reloadTimer.current !== null) window.clearTimeout(reloadTimer.current);
    reloadTimer.current = window.setTimeout(() => {
      reloadTimer.current = null;
      const withCounts = reloadCountsNeeded.current;
      const withFull = reloadFullNeeded.current;
      const ids = [...reloadTagIds.current];
      reloadCountsNeeded.current = false;
      reloadFullNeeded.current = false;
      reloadTagIds.current.clear();
      if (withFull) reloadList();
      if (ids.length) list.reloadIds(ids);
      if (withCounts) reloadCounts(); // 왼쪽 폴더 옆의 개수·최종·보류·새 항목
    }, 400);
  };
  useCustomEvent(APP_EVENTS.libraryChanged, (event) => {
    if (!isCurrentGenerationEvent(event)) return;
    // 밑의 탭이 공유 & 리뷰면 그 목록의 15초 폴링이 끝날 때마다 이 알림이 온다(실제 변경이 아니다 — 사이드바 숫자를 깨우는 틱).
    //  왼쪽의 숫자만 다시 받는다. 공유 목록은 다시 받지 않는다(§3 '폴링 없음' — 그 틱마다 목록 전체를 다시 받고 화면을 다시 그렸다).
    if (isLibraryPollTick(event)) return reloadCounts();
    const hint = (event as CustomEvent<{ projectId?: unknown }>).detail?.projectId;
    if (typeof hint === "string" && hint.trim().length > 0 && hint !== target?.projectId) return reloadFresh();
    reloadSoon();
  });
  // 태그 저장 묶음이 끝났다(풀 카드의 T — 앱의 태그 저장은 이 알림만 낸다) — 서버 값으로 다시 받는다(풀이 덧입힌 태그는 그때 걷힌다)
  useCustomEvent(APP_EVENTS.generationTagsSettled, (event) => {
    const detail = readGenerationTagsSettled(event);
    if (!detail) return reloadSoon(false);
    if (detail.ids.length) reloadSoon(false, detail.ids);
  });
  const seenSignal = useRef(reloadSignal);
  useEffect(() => {
    if (seenSignal.current === reloadSignal) return;
    seenSignal.current = reloadSignal;
    reloadList();
    reloadCounts();
  }, [reloadSignal, reloadList, reloadCounts]);

  // 컷(폴더) 켜고 끄기 — 재생헤드가 있는 컷. 숨기기를 켠 채 끄면 그 컷은 타임라인에서 사라지고 재생헤드는 다음 컷으로 간다.
  //  컷은 **누르는 순간의 재생헤드 자리**에서 구한다(I·O·M 과 같다) — 화면 상태의 컷(view.cut)은 한 박자 늦다: 시퀀스를 바꾼 그 박자에는
  //  앞 시퀀스의 컷이 남아 있는데 문서는 이미 새것이라, 거기 없는 컷이 새 문서에 '끈 컷'으로 적혔고, 다른 프로젝트에 같은 이름의 컷이
  //  있으면 재생헤드가 없는 그 컷이 꺼졌다(조작 규칙 46, Codex 코드 리뷰).
  const toggleCut = useCallback(() => {
    if (inTail()) return; // V0 의 꼬리 — 지금 컷이 없다(posAt 은 내 마지막 컷으로 자른다)
    const here = posAt(layout, now())?.cut;
    if (here) commit({ type: "toggleCutOff", args: [here, autoOff(here)] });
  }, [layout, now, commit, autoOff, inTail]);
  const toggleHideOff = useCallback(() => {
    commit({ type: "toggleHideOff", args: [] });
  }, [commit]);

  // 빈 곳 채우기(Jay 2026-10-08 — 막대의 목록 단추) — 클립이 하나도 없는 컷마다 생성물 하나를 넣는다: **최종 확인된 것**(검수
  //  골드)이 있으면 그중 최신, 없으면 그 컷의 **최신**(공유 목록은 최신 먼저 온다 — 풀의 '최신순' 맨 위와 같다). 꺼 둔 컷
  //  (비활성)은 건드리지 않는다. 넣는 자리는 넣기와 같다(그 컷에서 켜져 있고 안 잠긴 가장 낮은 트랙). 한 번이 되돌리기 한 단계다.
  //  공유 목록을 다시 받는 중·받지 못한 뒤에는 채우지 않는다 — 그동안 든 목록은 옛 것이라, 방금 공유를 푼 카드를 넣거나
  //  새로 최종이 된 것을 놓친다(Codex 코드 리뷰). 2,000건에서 잘린 목록은 받은 것 안에서 고른다.
  const listFresh = list.state === "ok" || list.state === "capped";
  const fillPicks = useMemo(() => (!listFresh ? [] : cuts.flatMap((path) => {
    if (offCuts.has(path) || doc.clips.some((clip) => slotOf(clip) === path)) return []; // 반복 자리는 늘 클립이 있다 — 첫 자리만 채운다
    const gens = (byCut.get(folderOf(path)) ?? []).filter((item) => item.assets[0]?.type === "image" || item.assets[0]?.type === "video");
    const gen = gens.find((item) => item.is_final) ?? gens[0];
    return gen ? [{ cut: path, gen }] : [];
  })), [listFresh, cuts, offCuts, doc, byCut]);
  const fillEmpty = () => {
    closeMenu();
    const picks = fillPicks.map(({ cut: path, gen }) => ({
      cut: path, gen: gen.id, job: gen.job_id, kind: gen.assets[0].type === "video" ? "video" as const : "image" as const,
      dur: genSeconds(gen, knownVideoSeconds(gen.assets[0].file_path)),
    }));
    // 고른 것은 이 렌더의 문서·비활성 판정으로 만든 것이다 — 그 사이 다른 창이 문서를 바꿨으면(rev) 넣지 않는다: 방금 꺼진
    //  컷에 들어가고, 채운 수도 틀리게 알린다(Codex 코드 리뷰).
    const filled = commit({ type: "fillEmptyCuts", args: [picks] }, { rev });
    if (filled === "stopped") return; // 다른 창의 저장을 받아들였다 — 그 알림이 떠 있다
    if (filled === "none") return flash(t("채울 빈 곳이 없습니다."));
    const finals = fillPicks.filter(({ gen }) => gen.is_final).length;
    flash(t("빈 곳 {count}개를 채웠습니다 — 최종 {finals}개 · 최신 {rest}개").replace("{count}", String(picks.length))
      .replace("{finals}", String(finals)).replace("{rest}", String(picks.length - finals)));
  };

  // 최종 확정(Jay 2026-10-13) — 클립 메뉴의 '최종 선택'과 목록 단추의 '모두 최종으로 확정'. 편집 문서를 바꾸지 않는다(되돌리기 단계가
  //  아니다): 생성물의 검수 상태를 바꾸는 것이고, 길은 앱의 것이다(review.apply). 무엇이 바뀔 수 있는지는 앱과 같은 판정으로 미리
  //  본다(reviewTargets — 공유된 완료본이고 내가 그 프로젝트에서 최종을 줄 수 있는 것). 그런 것이 하나도 없으면 줄을 보이지 않는다.
  //  메뉴가 떠 있을 때만 센다(떠 있지 않은 동안의 렌더에 얹지 않는다).
  // · 클립 메뉴: 줄 수 있는 것이 전부 최종이면 ✓ — 누르면 해제(최종 전에 보류였던 것은 보류로, 나머지는 공유로 — review.release.
  //   2026-10-14 전에는 전부 공유가 됐다). 아니면 누르면 전부 최종으로.
  const clipFinal = (() => {
    if (!clipMenu || !review) return undefined;
    const raise = reviewTargets(clipMenuGens, "final", review.canFinalize);
    const lower = reviewTargets(clipMenuGens.filter((gen) => gen.is_final), "shared", review.canFinalize);
    if (!raise.length && !lower.length) return undefined;
    const checked = !raise.length;
    return {
      checked,
      count: checked ? lower.length : raise.length,
      // 공유 목록을 다시 받는 중·받지 못한 뒤에는 누르지 못한다('모두 확정'·빈 곳 채우기와 같은 문지기 listFresh) — 그동안 든 목록은
      //  옛 것이다. 그사이 다른 창에서 공유를 푼 생성물을 최종으로 올리면 서버가 **다시 공유한다**(최종 = 공유 동반 — Codex 코드
      //  리뷰 6회째). 목록이 지금 것이어도 받은 뒤에 바뀐 것까지는 알 수 없다 — 그것은 공유 & 리뷰의 카드와 같은 틈이다.
      stale: !listFresh,
      onToggle: () => {
        closeMenu();
        if (!listFresh) return;
        // 해제는 최종인 것만 넘긴다 — 고른 것 전부를 넘기면 보류(R)해 둔 것까지 풀린다
        void (checked ? review.release(lower) : review.apply(clipMenuGens, "final"));
      },
    };
  })();
  // · 목록 단추: '타임라인에 있는 것' = **켜진 컷**의 켜진 클립이 가리키는 생성물. 숨긴 컷·꺼 둔 컷·꺼진 클립·꺼진 트랙은 뺀다 —
  //   최종은 집계·'최종 저장'에 쓰이고 잘못 올리면 하나씩 풀어야 해서 좁게 잡았다. 꺼 두기만 한(숨기지 않은) 컷은 2026-10-13 에는
  //   들었다(재생되고 Resolve 로도 나가서). Jay 2026-10-14: 뺀다 — 그 클립은 타임라인에서 회색인데 최종이 되면 놀란다(회색으로
  //   보이는 것은 전부 빠진다 = EditTimeline 의 off 와 같은 셋). 공유 목록을 다시 받는 중에는 누르지 못한다(빈 곳 채우기와 같다).
  const [finalBusy, setFinalBusy] = useState(false);
  const planFinal = () => {
    if (!review) return null;
    const shown = layout.cuts.flatMap((slot) => slot.clips);
    const live = shown.filter((clip) => !offCuts.has(slotOf(clip))); // 꺼 둔 컷(자리)의 클립은 뺀다
    const on = live.filter((clip) => clipIsOn(doc, clip));
    const found = new Map<string, Generation>();
    for (const clip of on) {
      const gen = links.get(clipKey(clip))?.gen;
      if (gen) found.set(gen.id, gen);
    }
    const gens = [...found.values()];
    const targets = reviewTargets(gens, "final", review.canFinalize);
    const finals = gens.filter((gen) => gen.is_final);
    if (!targets.length && !reviewTargets(finals, "shared", review.canFinalize).length) return null; // 내가 최종을 줄 수 있는 것이 없다
    return {
      gens, targets, clips: on.length, finals: finals.length, denied: gens.length - targets.length - finals.length,
      off: live.length - on.length, cutOff: shown.length - live.length, hidden: doc.clips.length - shown.length,
      unlinked: on.filter((clip) => !links.get(clipKey(clip))?.gen).length,
    };
  };
  const finalAll = listMenu ? planFinal() : null;
  const planFinalRef = useRef(planFinal);
  planFinalRef.current = planFinal;
  const ask = useScopedConfirm(authKey, docKey, openProject, finalBusy, !!review);
  const finalizeAll = async () => {
    const plan = finalAll;
    closeMenu();
    if (!review || !plan || finalBusy || !listFresh) return;
    if (!plan.targets.length) return flash(t("최종으로 확정할 것이 없습니다."));
    stopBoth(); // 확인 창이 떠 있는 동안 뒤에서 도는 재생을 멈출 길이 없다
    const skipped = ([
      [plan.off, t("꺼진 클립·트랙 {count}개")], [plan.cutOff, t("꺼 둔 컷의 클립 {count}개")], [plan.hidden, t("숨긴 컷의 클립 {count}개")],
      [plan.denied, t("권한이 없거나 공유가 풀린 것 {count}개")], [plan.unlinked, t("공유 목록에서 못 찾은 클립 {count}개")],
    ] as const).filter(([value]) => value > 0).map(([value, text]) => text.replace("{count}", String(value)));
    const asked = [
      t("타임라인의 생성물 {count}개를 최종으로 확정할까요?").replace("{count}", String(plan.targets.length)),
      "",
      t("· 켜진 컷의 켜진 클립 {clips}개 기준 — 이미 최종인 {finals}개는 그대로 둡니다")
        .replace("{clips}", String(plan.clips)).replace("{finals}", String(plan.finals)),
      ...(skipped.length ? [`${t("· 빼는 것:")} ${skipped.join(" · ")}`] : []),
      fillKeys(t("· 되돌리기({key})로는 돌아가지 않습니다 — 풀려면 클립 우클릭의 '최종 선택'으로 하나씩 해제합니다"), { key: hintOf("undo") }),
    ].join("\n");
    if (!await ask(asked, { confirmLabel: "최종 확정" })) return;
    // 묻는 동안 공유 목록을 다시 받는 일은 흔하다 — 확정할 생성물이 그대로면 진행하고, 달라졌으면 다시 묻게 한다
    const now = planFinalRef.current();
    const ids = (gens: Generation[]) => gens.map((item) => item.id).sort().join("\n");
    if (!now || ids(now.targets) !== ids(plan.targets)) return void askNotice(CONFIRM_STALE);
    setFinalBusy(true);
    void Promise.resolve(review.apply(now.gens, "final")).finally(() => setFinalBusy(false));
  };

  const fit = useCallback(() => {
    const width = scrollRef.current?.clientWidth ?? 0;
    const total = playLayout.total; // 다른 편집 보기 중이면 V0 끝까지
    if (total > 0 && width > 160) setZoom(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, (width - 140) / total)));
  }, [playLayout.total]);
  const zoomBy = (factor: number) => setZoom((value) => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, value * factor)));

  // 마크 인/아웃 — 재생헤드 자리에 찍는다. 편집 키라 언제나 타임라인 것이다(소스 판이 재생 키를 받고 있어도).
  // V0 의 꼬리(내 끝 뒤)에서는 위치 편집(마크·북마크·D 의 지금 컷)을 하지 않는다 — posAt 이 내 마지막 컷으로 잘라 엉뚱한 곳에 찍는다.
  //  막대 단추에서도 이 함수들을 부른다(단축키는 owns 거짓으로 넘긴다).
  const tailRefused = () => {
    if (!inTail()) return false;
    flash(t("V0 끝 구간에서는 찍을 수 없습니다."));
    return true;
  };
  const markHere = (which: "markIn" | "markOut") => {
    if (tailRefused()) return;
    const pos = posAt(layout, now());
    if (pos) commit({ type: "setMark", args: [layout, which, pos] });
  };
  const clearMarks = (...which: ("markIn" | "markOut")[]) => {
    commit({ type: "clearMarks", args: [layout, which] });
  };
  // 북마크 — 재생헤드 자리에 이미 있으면 그 편집 창을 열고(다빈치: M 을 한 번 더), 없으면 넣는다.
  const bookmarkHere = () => {
    if (tailRefused()) return;
    const found = markerAt(layout, bookmarks, now());
    if (found) {
      const box = headRef.current?.getBoundingClientRect();
      openMarkerMenu(found.key, box?.left ?? 0, (box?.top ?? 0) + 16);
      return;
    }
    const pos = posAt(layout, now());
    if (!pos || commit({ type: "addMarker", args: [pos, ui.markerColor] }) === "none") flash(t("이 자리에 북마크를 넣지 못했습니다."));
  };
  const removeBookmarkHere = () => {
    if (tailRefused()) return;
    const found = markerAt(layout, bookmarks, now());
    if (found) commit({ type: "removeMarker", args: [found.key] });
  };
  // 구간 반복 재생 — 켜는 순간 구간 처음에서 정방향으로 튼다. 끄면 재생은 그대로 두고 구간만 푼다. 뷰어 오른쪽 아래의 단추와
  //  Alt+/ 가 같은 길이다(좁은 판에서는 단추가 숨는다 — 켜 둔 것을 끌 길이 키로 남는다, Codex 코드 리뷰).
  const rangeOn = rangeLoop && hasBand;
  const toggleRangeLoop = () => {
    if (!marks.band) return;
    setRangeLoop(!rangeOn);
    if (!rangeOn) playRange(marks.band);
  };
  const stepMarker = (dir: 1 | -1) => {
    const time = now();
    const eps = 0.5 / EDIT_FPS;
    const next = dir > 0 ? bookmarks.find((item) => item.time > time + eps)
      : [...bookmarks].reverse().find((item) => item.time < time - eps);
    if (next) seek(next.time);
  };

  // Ctrl+R — 고른 클립 중 첫 영상 클립에 속도 막대를 켠다(켜져 있으면 끈다). 그림·잠긴 트랙은 까닭을 알린다(길이 조절 창과 같다).
  const toggleRetime = (picked: string[]) => {
    if (retime) return setRetime(null);
    const shown = layout.cuts.flatMap((slot) => slot.clips);
    const video = picked.map((key) => shown.find((clip) => clipKey(clip) === key))
      .find((clip) => clip && (links.get(clipKey(clip))?.gen?.assets[0]?.type ?? clip.kind) !== "image");
    if (!video) return flash(fillKeys(t("속도를 바꿀 영상 클립을 고른 뒤 {key} 을 누르세요."), { key: hintOf("retime") || t("속도 막대 단축키") }));
    if (doc.tracksLocked.includes(video.track)) return flash(t("잠긴 트랙의 클립은 속도를 바꿀 수 없습니다."));
    setRetime({ key: clipKey(video), rev });
  };

  // 편집 키 — 지정 지도(lib/editShortcuts: 기본값 + 개인 지정)로 동작을 찾고 아래 표가 처리한다. 순서·규칙의 정본은
  //  docs/status/편집탭_단축키설정_설계_2026-10-23.md(설계 3). 글자 키는 물리 키(code)로 본다(한/영 상태와 무관). 실제로 쓴 키만 기본 동작을 막는다.
  //  처리 함수는 이벤트의 수식키를 다시 읽지 않는다 — 이동량·방향은 동작이 정한다(1프레임/1초, 편집점/북마크는 따로인 동작).
  //  owns = 그 동작이 지금 이 키를 쓰는가 — 아니면 키를 먹지 않고 끝낸다(다른 동작을 다시 찾지 않는다 — 고른 것 없는 Alt+↑ 는 일반 ↑ 로 가지 않는다).
  //  길게 눌러 반복된 keydown — once 동작(토글·찍기·셔틀)은 첫 누름에만 한다(키는 먹는다). 반복마다 다시 하면 재생/정지·비활성·트림 모드가
  //  뒤집히고, 재생 중의 I·O·M 은 지나가는 프레임마다 찍히며, L·J 는 배속이 순식간에 끝까지 오른다(조작 규칙 38).
  const keyActions: Partial<Record<EditActionId, { owns?: () => boolean; run: () => void }>> = {
    play: { run: () => keys.toggle() },
    shuttleFwd: { run: () => keys.shuttle(1) },
    stop: { run: () => keys.stop() },
    shuttleBack: { run: () => keys.shuttle(-1) },
    frameNext: { run: () => keys.stepFrames(1) },
    framePrev: { run: () => keys.stepFrames(-1) },
    secNext: { run: () => keys.stepFrames(EDIT_FPS) },
    secPrev: { run: () => keys.stepFrames(-EDIT_FPS) },
    editNext: { run: () => keys.stepEdit(1) },
    editPrev: { run: () => keys.stepEdit(-1) },
    home: { run: () => keys.edge(false) },
    end: { run: () => keys.edge(true) },
    rangeLoop: { run: toggleRangeLoop },
    linked: { run: toggleDynamic }, // 동작 열쇠 'linked' 는 개인 지정 키가 그 이름으로 적혀 있어 그대로 둔다
    undo: { run: () => edit.undo() },
    redo: { run: () => edit.redo() },
    // 보이는 것만 — 숨긴 컷의 클립은 고르지 않는다
    selectAll: { run: () => setSelected(new Set(doc.clips.filter((clip) => !doc.tracksLocked.includes(clip.track)).map(clipKey)
      .filter((key) => shownKeys.has(key)))) },
    remove: { owns: () => selected.size > 0, run: () => act({ type: "removeClips", args: [[...selected]] }) },
    // D = 비활성(앱 공통) — 고른 클립이 있으면 그 클립, 없으면 재생헤드가 있는 컷(폴더)
    toggleOff: { owns: () => selected.size > 0 || (!!cut && !inTail()),
      run: () => (selected.size ? act({ type: "toggleClipsOff", args: [[...selected]] }) : toggleCut()) },
    clipsUp: { owns: () => selected.size > 0, run: () => act({ type: "shiftClips", args: [[...selected], 1] }) },
    clipsDown: { owns: () => selected.size > 0, run: () => act({ type: "shiftClips", args: [[...selected], -1] }) },
    retime: { run: () => toggleRetime([...selected]) }, // 대상이 없어도 까닭을 알리고 키를 먹는다(브라우저 새로고침을 막는다)
    // 마크 인/아웃·북마크(다빈치의 키) — I·O = 찍기, Alt = 지우기, Shift = 그 자리로
    // V0 의 꼬리에서는 위치 편집 키를 넘긴다(owns 거짓 — 키를 먹지 않는다)
    markIn: { owns: () => !inTail(), run: () => markHere("markIn") },
    markOut: { owns: () => !inTail(), run: () => markHere("markOut") },
    clearIn: { run: () => clearMarks("markIn") },
    clearOut: { run: () => clearMarks("markOut") },
    clearBoth: { run: () => clearMarks("markIn", "markOut") },
    goIn: { run: () => { if (marks.in !== null) seek(marks.in); } },
    goOut: { run: () => { if (marks.out !== null) seek(marks.out); } },
    bookmark: { owns: () => !inTail(), run: bookmarkHere },
    bookmarkRemove: { owns: () => !inTail(), run: removeBookmarkHere }, // 재생 중에 길게 누르면 지나가는 북마크가 줄줄이 지워졌다(once)
    markerPrev: { run: () => stepMarker(-1) },
    markerNext: { run: () => stepMarker(1) },
    zoomIn: { run: () => zoomBy(1.25) },
    zoomOut: { run: () => zoomBy(0.8) },
    fit: { run: fit },
    laneUp: { run: () => laneRef.current?.(1) },
    laneDown: { run: () => laneRef.current?.(-1) },
  };
  const onKey = (event: KeyboardEvent) => {
    // 위에 창·메뉴가 떠 있으면 키는 그쪽 것이다(lib/keyGate) — 풀의 보기·정렬 메뉴, 뷰어의 '무엇을 볼지' 메뉴, 단축키 창이 뜬 채 Delete·Space 가
    //  뒤의 클립·재생에 먹었다(2026-10-10 점검).
    if (!keysActive || backgroundKeysBlocked() || isTyping(event.target)) return;
    const input = keySlot(event);
    // 다른 처리가 이미 쓴 키는 건드리지 않는다. Ctrl+A 만 예외 — 앱이 '입력칸 밖 Ctrl+A 는 화면 글자를 긁지 않게' 늘 막아 두므로
    //  (lib/keyGate.usePageSelectAllGuard) 그것은 '쓴 키'가 아니다. 예외는 물리 입력에 붙인다 — 그 입력이 지금 어떤 편집 동작에 지정돼 있을 때.
    const selectAll = (event.ctrlKey || event.metaKey) && !event.altKey && event.code === "KeyA"
      && !!input && !reservedOf(input) && !!findKeyAction(input);
    if (event.defaultPrevented && !selectAll) return;
    const from = event.target as HTMLElement | null;
    // 상단바 단추에 남은 초점은 '다른 창'이 아니다 — 관리자 창·알림·계정 메뉴를 Esc 로 닫으면 초점이 그 단추에 남아 ←·→·L 이 안 먹었다
    //  (2026-10-10 재실측 3/3). 라이브러리 격자의 '초점 잃은 키'(lib/keyGate.useLooseKeys)와 같은 규칙이다.
    const onTopbar = !!from?.matches?.("button, a") && !!from.closest(".topbar");
    if (from && from !== document.body && !rootRef.current?.contains(from) && !onTopbar) return; // 다른 창 안에서 난 키
    const mod = event.ctrlKey || event.metaKey;
    if (mod && event.altKey) return;
    // Esc(고정 — 지정 표 밖): 속도 막대부터 끄고(고른 것은 그대로 — 다음 Esc 가 푼다), 아니면 고르기를 푼다. Shift+Esc 도 닿는다.
    if (event.key === "Escape") {
      if (mod || event.altKey || isKeyHandled(event)) return;
      if (!retime && !selected.size) return;
      markKeyHandled(event); // 이 Esc 는 여기서 썼다 — 같은 키로 다른 것까지 닫히지 않게(lib/keyHandled)
      event.preventDefault();
      if (retime) setRetime(null);
      else setSelected(new Set());
      return;
    }
    if (!input || reservedOf(input)) return; // 예약 입력은 찾지 않는다(Ctrl+Shift+R 이 Shift 같음 대체로 동작에 닿지 않게)
    const id = findKeyAction(input);
    const action = id && keyActions[id];
    if (!id || !action) return;
    // 초점이 있는 단추의 Space 는 그 단추 것 — Tab 으로 옮겨 간 초점일 때만(조작 규칙 8, lib/keyGate.focusCameByTab). 마우스로 누른
    //  뒤에 남은 초점은 화면 것이다: 상단바 단추에 남은 초점의 Space 가 방금 Esc 로 닫은 창을 다시 열었고, Tab 으로 간 공용 줄의 단추를
    //  두고 마우스로 ▶ 를 누른 뒤의 Space 가 멈춤 대신 그 단추(처음으로)를 눌렀다(Codex 39회차 — 편집 탭의 누름은 초점을 옮기지 않는다).
    //  입력 키의 성질이다 — Space 가 어느 동작에 지정돼 있든 양보한다.
    if (event.code === "Space" && from?.closest("button, a, [role=button]") && focusCameByTab()) return;
    if (action.owns && !action.owns()) return;
    event.preventDefault();
    if (actionDef(id).once && event.repeat) return;
    action.run();
  };
  const onKeyRef = useRef(onKey);
  onKeyRef.current = onKey;
  // 지금 지정된 키로 만드는 단추 글 — 기본값이면 전과 같은 글이다
  const dynamicText = fillKeys(t("다이나믹 재생 모드 ({key}) — 뷰어를 한 창으로: 멈추면 가장 가까운 편집점의 앞 컷 | 뒤 컷 · 재생은 한 화면 · {nav} 편집점"),
    { key: hintOf("linked"), nav: pairHint("editPrev", "editNext") });
  const bookmarkText = fillKeys(t("북마크 ({key}) · 앞/뒤 북마크로 {nav} · 지우기 {remove}"),
    { key: hintOf("bookmark"), nav: pairHint("markerPrev", "markerNext"), remove: hintOf("bookmarkRemove") });
  useEffect(() => {
    const listener = (event: KeyboardEvent) => onKeyRef.current(event);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);

  const select = useCallback((key: string, additive: boolean) => {
    setSelected((prev) => {
      if (!additive) return prev.size === 1 && prev.has(key) ? prev : new Set([key]);
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }, []);
  const clearSelection = useCallback(() => setSelected((prev) => (prev.size ? new Set() : prev)), []);
  // 끌어서 고르기(EditTimeline) — 상자에 걸친 클립으로 바꾼다. 같은 것이면 그대로(끄는 동안 움직일 때마다 다시 그리지 않게)
  const pickMany = useCallback((keys: string[]) => setSelected((prev) =>
    keys.length === prev.size && keys.every((key) => prev.has(key)) ? prev : new Set(keys)), []);
  const moveClip = useCallback((key: string, track: number, startedRev: number) => {
    act({ type: "moveClipToTrack", args: [key, track] }, { rev: startedRev });
  }, [act]);
  // 클립을 가로로 끌어 컷 경계에 놓았다(Jay 2026-10-23 ⑤ — 옮기기). 자리째 옮기면 열쇠가 그대로고, 새 자리로 옮기면 열쇠가 바뀐다 —
  //  고른 것은 바뀐 뒤에만(done) 새 열쇠로 바꾼다.
  const moveClipToSlot = useCallback((key: string, before: string | null, track: number, startedRev: number) => {
    const clip = doc.clips.find((item) => clipKey(item) === key);
    if (!clip) return;
    const id = newSlotId();
    const moved = soleRepeatClip(doc, key) ? key : clipKey({ cut: clip.cut, slot: id, gen: clip.gen });
    if (act({ type: "moveClipToSlot", args: [cuts, key, before, track, id] }, { rev: startedRev }) !== "done" || moved === key) return;
    setSelected((prev) => (prev.has(key) ? new Set([...prev].map((item) => (item === key ? moved : item))) : prev));
  }, [act, cuts, doc]);
  // 클립을 가로로 끌어 같은 폴더의 다른 자리 몸통에 놓았다(Jay 2026-10-26 — 원래 자리에 다시 쌓기). 찬 칸이면 맞바꿈 — 두 클립 모두 자리 열쇠가
  //  바뀌므로 고른 것은 바뀐 뒤에만(done) 둘 다 새 열쇠로.
  const moveClipIntoSlot = useCallback((key: string, target: string, track: number, startedRev: number) => {
    const clip = doc.clips.find((item) => clipKey(item) === key);
    if (!clip) return;
    const other = doc.clips.find((item) => slotOf(item) === target && item.track === track);
    const renamed = new Map([[key, clipKey({ ...slotFields(target), gen: clip.gen })]]);
    if (other) renamed.set(clipKey(other), clipKey({ ...slotFields(slotOf(clip)), gen: other.gen }));
    if (act({ type: "moveClipIntoSlot", args: [key, target, track] }, { rev: startedRev }) !== "done") return;
    setSelected((prev) => ([...prev].some((item) => renamed.has(item)) ? new Set([...prev].map((item) => renamed.get(item) ?? item)) : prev));
  }, [act, doc]);
  const nameOf = (clip: { cut: string; slot?: string }) => labels.get(slotOf(clip)) ?? clip.cut.slice(clip.cut.lastIndexOf("/") + 1);
  const toggleTrackList = useCallback((which: "tracksOff" | "tracksLocked", track: number) => {
    commit({ type: "toggleTrack", args: [which, track] });
  }, [commit]);
  const toggleMute = useCallback(() => {
    commit({ type: "toggleMute", args: [] });
  }, [commit]);

  const project = projects.find((item) => item.id === target?.projectId);
  // 막대의 [타임라인 Resolve 보내기](Jay 2026-10-13) — 누르면 확인 창(무엇이 어디로 가는지 · Resolve 가 켜져 있는지), 거기서
  //  [보내기]를 눌러야 간다. 계획은 창이 떠 있는 동안의 **지금 배치**로 짓는다(lib/editResolveExport). 누를 때마다 새 타임라인이다.
  //  exportDone = 방금 계획대로 끝났다(잠깐 보이는 표시). 다르게 놓였거나 실패한 것은 안내 줄이 말한다.
  const [exportOpen, setExportOpen] = useState(false);
  const [exportDone, setExportDone] = useState(false);
  const exportName = timelineExportName(project?.name ?? "", seq);
  const exported = useMemo(
    () => (exportOpen ? buildTimelineExport({ layout, doc, links, name: exportName }) : null),
    [exportOpen, layout, doc, links, exportName],
  );
  const doneTimer = useRef<number | null>(null);
  useEffect(() => {
    doneTimer.current = null; // 개발 화면(StrictMode)은 effect 를 한 번 걷었다 다시 돌린다 — 다시 살린다
    return () => {
      if (doneTimer.current !== null) window.clearTimeout(doneTimer.current);
      doneTimer.current = -1; // 떠난 뒤에 끝난 보내기는 표시를 켜지 않는다
    };
  }, []);
  const sendTimeline = (to: ResolveProjectTarget) => {
    if (!exported) return;
    setExportOpen(false);
    void resolve.sendTimeline(exported.plan, exported.gens, to).then((result) => {
      if (result?.timeline.status !== "complete" || doneTimer.current === -1) return;
      setExportDone(true);
      if (doneTimer.current !== null) window.clearTimeout(doneTimer.current);
      doneTimer.current = window.setTimeout(() => setExportDone(false), 3000);
    });
  };
  const slot = layout.cuts.find((item) => item.path === cut);
  const empty = !target ? t("왼쪽에서 컷 폴더가 들어 있는 폴더를 고르세요.")
    : !layout.cuts.length ? (treePaths === null && list.state === "loading" ? t("불러오는 중") : t("이 폴더 안에 컷 폴더가 없습니다."))
      : null;
  const needWorkspace = !!target && !allWorkspaces && !editWorkspaceReady(workspace);
  const poolNotice = !target ? t("폴더를 고르면 그 컷에 공유된 생성물이 여기에 보입니다.")
    : needWorkspace ? t("워크스페이스를 확인한 뒤 공유물을 표시합니다.") : !cut ? t("컷이 없습니다.") : null;
  // 막대에 붙던 긴 경고 → 화면 위 알림 줄(Jay 2026-10-24 — Resolve 결과 알림과 같은 자리·모양, ✕ 로 닫기, 단추는 알림 안 글자 단추).
  //  '저장 안 됨' 알약과 뷰어 위의 '편집을 멈췄습니다' 경고는 그대로다(앞은 편집마다 켜졌다 꺼지고, 뒤는 해결 단추가 달린 막힘이다).
  const backupWarn = useEditBackupWarn(docKey);
  useStateNotices([
    ...(share.error ? [{ key: `share:${share.error}`, text: t(SHARE_ERROR_TEXT[share.error]) }] : []),
    ...(edit.bad ? [{ key: "bad", text: `${t("저장된 편집을 읽지 못했습니다")} — ${t("편집을 시작하면 옛 내용은 따로 보관한 뒤 새로 저장합니다.")}` }] : []),
    ...(backupWarn ? [{
      key: `backup:${backupWarn.state}`, text: t(backupWarn.text), action: { label: t("백업 보기"), run: () => setBackupView(archiveContext) },
    }] : []),
    ...(needWorkspace ? [{
      key: "workspace", text: t("워크스페이스를 확인한 뒤 공유물을 표시합니다."),
      action: { label: t("모든 워크스페이스 보기"), run: () => setAllIn((allWorkspacesIn = workspaceKey)) },
    }] : []),
    ...(!needWorkspace && list.state === "error" ? [{
      key: "list", text: t("공유 목록을 받지 못했습니다."), title: list.error ?? undefined, action: { label: t("다시 시도"), run: list.reload },
    }] : []),
    ...(!needWorkspace && list.state === "capped" ? [{ key: "capped", text: t("최대 2,000건까지만 표시합니다.") }] : []),
  ], onNotices);
  const filled = layout.cuts.filter((item) => item.clips.length).length;
  const genDetail = (gen: Generation | null | undefined) => (gen ? [gen.creator_name || gen.worker_name, gen.model,
    gen.assets[0]?.type === "video" ? generationListMeta(gen.params ?? {}).duration : null].filter(Boolean).join(" · ") : "");
  const detailOf = (clip: SlotClip | null) => genDetail(clip ? links.get(clipKey(clip))?.gen : null);
  const cutLabel = slot ? slotTitle(slot).replace(/\//g, " / ") : "";
  const firstSolo = slots.find((mode) => typeof mode === "number");
  // 다른 편집 보기의 V0(편집 공유) — 줄·판·메뉴. 못 쓰면 안내 글(판은 타임라인으로 바꾸지 않는다 — 설계 §6)
  const [v0Menu, setV0Menu] = useState<{ x: number; y: number } | null>(null);
  const v0Notice = !share.ui.others ? t("다른 편집 보기가 꺼져 있습니다") : !share.ui.owner ? t("V0 — 작업자 선택")
    : share.readError ? t(SHARE_ERROR_TEXT[share.readError]) : share.v0 ? (share.v0.share ? null : t("V0 을 읽지 못했습니다")) : t("V0 을 받는 중");
  const v0Lane: V0Lane | null = share.ui.others ? {
    name: share.ownerName ?? "", color: share.ui.color, share: v0Share, links: v0Links, capped: list.state === "capped", notice: v0Notice,
    viewing: slots.includes("other"), onMenu: (x, y) => setV0Menu({ x, y }),
    onView: () => setModeAt(1, ui.views[1] === "other" ? "timeline" : "other"), // 오른쪽(싱글이면 그 판)을 V0 ↔ 타임라인
  } : null;
  // 판 하나의 머리·자리 — place = 판 자리(안 보이는 판은 null: 요소는 남고 숨는다). 키를 받는 판은 시계가 둘 이상 보일 때만 표시한다.
  // 비디오 클린 피드(Jay 2026-10-23, 다빈치) — 고른 모니터에 창을 **누른 그 순간** 연다(팝업 차단·전체 화면은 사용자 누름이 있어야 한다).
  //  다른 모니터를 고르면 새 창을 열고 앞 창은 그 화면 부품이 사라지며 닫는다. 기억하지 않는다 — 편집 탭을 다시 열면 '사용 안 함'.
  //  켜 둔 동안 이 앱에 있을 때만 창이 뜨고 전체 화면으로 — useCleanFeed(다빈치처럼, Jay 2026-10-23).
  //  로컬 허브 방식(전용 키오스크 창 — 처음부터 전체 화면·숨김/보임, Jay 'd')이 되는 PC 면 그쪽으로, 아니면 위 팝업 방식(useCleanFeed 가 고른다).
  const cleanFeed = useCleanFeed(() => flash(t("클린 피드 창을 열지 못했습니다 — 이 사이트의 팝업을 허용해 주세요.")), {
    layout, doc, sourceOf, now, playing: view.playing, rate: view.rate, authKey, flash: (message) => flash(t(message)),
    limit: rangeLoop && marks.band ? marks.band.to : playLayout.total,
  });
  const feed = cleanFeed.feed;
  const pane = (place: 0 | 1 | null, mode: ViewMode) => {
    const order = place === null ? -1 : orderOf(place);
    return {
      // 다이나믹 재생 모드 — 이 판이 뷰어 자리 전체다. 판을 고르거나 나눌 것이 없다(끄기는 무대의 ⊗·W·막대의 단추)
      order, mode, options: dynamic ? [{ value: "timeline" as const, label: t("다이나믹 재생 모드") }] : viewOptions, ...(place !== null && { place }),
      onMode: (next: ViewMode) => place !== null && setModeAt(place, next),
      dualButton: !dynamic && order >= 0 && order === slots.length - 1 ? { dual: ui.dual, onToggle: () => patchUi({ dual: !ui.dual }) } : null,
      // 비디오 클린 피드(Jay 2026-10-23) — 싱글/듀얼 단추 왼쪽
      feed: order >= 0 && order === slots.length - 1 ? <EditCleanFeedButton screen={cleanFeed.screen} onPick={cleanFeed.pick} onOpen={cleanFeed.probe} /> : null,
      active: place !== null && multi && keyPlace === place,
      onActivate: () => place !== null && setActivePlace(place),
    };
  };
  // 배속 단추(Jay 2026-10-08) — 누를 때마다 다음 값(모든 판이 같이 쓴다). 소리 크기(Jay 2026-10-14)는 판 자리마다 따로다(오후 — "따로따로
  //  조절이 되어야한다"). 둘 다 이 브라우저에 남는다.
  const speedPane = (place: 0 | 1) => ({
    speed: ui.speed,
    onSpeed: () => patchUi({ speed: EDIT_SPEEDS[(EDIT_SPEEDS.indexOf(ui.speed) + 1) % EDIT_SPEEDS.length] }),
    volume: ui.volumes[place],
    onVolume: (volume: number) => patchUi({ volumes: place === 0 ? [volume, ui.volumes[1]] : [ui.volumes[0], volume] }),
    volumeMemory: volumeMemory[place], // '끄기 전 크기' — 판 자리마다(보는 것을 바꿔 판 부품이 새로 생겨도 남게)
  });
  const clockPane = (place: 0 | 1) => ({ // 타임라인의 시계를 쓰는 판(타임라인·한 트랙만)이 같이 받는 것
    ...speedPane(place),
    playing: view.playing, rate: view.rate, total: playLayout.total, marks: NO_MARKS, io: marks, flags, registerPaint,
    controls: controlsOf(playback, playLayout.total),
    loop: ui.loop, onLoop: () => patchUi({ loop: !ui.loop }), empty,
  });
  const tlPlace = tlShown ? places[tlOrder] : null;
  // 아래 타임라인·막대를 누르면 재생 키는 타임라인의 시계를 쓰는 판의 것이다(그런 판이 있으면)
  const activateClock = () => {
    const place = places.find((item) => !isSourceView(viewAt(item)));
    if (place !== undefined) setActivePlace(place);
  };

  // 왼쪽 폴더 목록 여닫기(Jay 2026-10-13 — 풀 머리줄의 단추, 공유 탭의 '필터 사이드바 닫기'와 같은 것). 닫으면 목록과 그 폭 손잡이가 사라지고
  //  풀·뷰어가 왼쪽으로 붙는다. 편집 문서·재생은 그대로다. **고른 시퀀스가 없으면 닫아 두었어도 연다** — 닫힌 채로는 폴더를 고를 길이 없고,
  //  빈 화면의 안내가 '왼쪽에서 … 고르세요'다. 닫아도 없애지 않고 감춘다 — 펼치고 접어 둔 폴더와 목록의 스크롤 자리가 다시 열 때 그대로다
  //  (Codex 코드 리뷰). 감싸는 칸은 배치에 끼지 않는다(display: contents — styles/edit-tab.css).
  const sideOpen = !ui.sideHidden || !target;

  return (
    <>
      <div className="ed-side-wrap" hidden={!sideOpen}><EditSidebar
        projects={projects}
        projectsState={projectsState}
        openProject={openProject}
        onOpenProject={setOpenProject}
        tree={tree}
        seq={openProject === target?.projectId ? seq : ""}
        cut={openProject === target?.projectId ? cut ?? "" : ""}
        offCuts={openProject === target?.projectId ? offCuts : NO_CUTS}
        freshByProject={freshByProject}
        onPickFolder={pickFolder}
        onReload={reloadTree}
        onGrabFocus={grabFocus}
        onFolderAction={onFolderAction}
        filter={{
          open: ui.filterOpen, onToggle: () => patchUi({ filterOpen: !ui.filterOpen }),
          value: ui.poolFilter, onChange: (poolFilter) => patchUi({ poolFilter }),
          creators: facets.creators, autoTags: facets.autoTags,
        }}
      /></div>
      <main className="main ed-root" ref={rootRef} tabIndex={-1}
        style={tlHeight === null ? undefined : ({ "--ed-tl-h": `${tlHeight}px` } as CSSProperties)} onMouseDownCapture={(event) => {
        grabFocus();
        // 입력칸(풀의 검색·크기)에 초점이 남은 채 타임라인·뷰어를 누르면 키를 편집 화면으로 돌려받는다 — 화면 안의 단추들은 초점을
        //  가져가지 않아(mousedown 을 막는다), 안 돌려받으면 Space·J·K·L 이 계속 그 입력칸으로 갔다(2026-10-10 점검).
        //  같은 태그 편집기 안의 단추(× · 전역 태그)는 입력칸 초점을 지킨 채 눌린다 — 여기서 풀면 편집기가 닫혀 뒤따를 click 이 사라졌다(68회차 Codex)
        const typing = document.activeElement as HTMLElement | null;
        if (typing && typing !== event.target && isTyping(typing) && !isTyping(event.target) &&
          !typing.closest(".tag-editor")?.contains(event.target as Node)) {
          typing.blur();
          rootRef.current?.focus({ preventScroll: true });
        }
        // 아래 타임라인·막대를 누르면 재생 키는 타임라인 것이다(뷰어 판은 판이 스스로 정한다)
        if ((event.target as HTMLElement).closest(".ed-tl, .ed-bar")) activateClock();
      }} onClickCapture={(event) => {
        // 키보드로 실행한 click 도 같다(Tab 으로 닿은 컷 이름·막대 단추의 Enter) — mousedown 에만 걸려 있어 컷은 옮겨 가는데 이어 누른
        //  L·→ 는 앞서 고른 소스를 움직였다(조작 규칙 51). 뷰어 판은 이미 click 에서도 받는다.
        if ((event.target as HTMLElement).closest(".ed-tl, .ed-bar")) activateClock();
      }} onPointerUp={(event) => {
        // 풀의 폭 손잡이는 끌 때 초점을 받는다(방향키로도 폭을 바꾸게) — 놓으면 편집 화면으로 돌려준다. 안 돌려주면
        //  ←·→ 가 프레임 이동이 아니라 풀 폭을 바꾼다(2026-10-08 격리 실측). Tab 으로 손잡이에 간 키보드 조절은 그대로다.
        if ((event.target as HTMLElement).classList.contains("sidebar-resize-handle")) rootRef.current?.focus({ preventScroll: true });
      }}>
        {/* 미디어 풀 — 왼쪽에 위에서 아래까지 한 칸(Jay 2026-10-23, 다빈치). 폭은 프로젝트 칸처럼 끌어서 바꾼다(같은 손잡이 — 저장 키와 범위만 다르다) */}
        <ResizableSidebar className="ed-pool-side" widthKey="ch.editTimeline.poolWidth" min={240} max={720} base={392}>
          <EditPool
            title={slot ? slotTitle(slot).replace(/\//g, " / ") : ""}
            items={poolItems}
            picked={pickedIds}
            ui={ui}
            onUi={patchUi}
            authKey={authKey}
            listState={list.state}
            listStartedAt={list.startedAt}
            listSettledSeq={list.settledSeq}
            notice={poolNotice}
            onPick={pickInPool}
            onPickMany={pickManyInPool}
            onOpen={openGen}
            onCompare={openCompare}
            resolve={resolve}
            onClearPicked={clearPool}
            onMenu={(gen, x, y) => openMenu(gen, cut, x, y)}
            sideOpen={sideOpen}
            onToggleSide={() => patchUi({ sideHidden: sideOpen })}
            onFolder={(gen) => cut && openCut(cut, gen.id)}
            onCardDrag={onCardDrag}
            cardActions={cardActions}
            pass={poolPass}
          />
        </ResizableSidebar>
        {/* 오른쪽 칸 — 뷰어 → 높이 손잡이 → 막대 → 타임라인. 타임라인은 풀 밑으로 들어가지 않는다(다빈치) */}
        <div className="ed-right">
          <div className="ed-top">
            {/* 타임라인 판 — 안 보일 때도 붙어 있다(엔진의 영상 요소를 떼면 안 된다). 안 보이면 소리를 끈다. */}
            <EditViewer
              {...pane(tlPlace, "timeline")}
              {...clockPane(tlPlace ?? 1)}
              // 다이나믹 재생 모드 — 멈춘 동안만 앞 컷 | 뒤 컷 두 칸이 무대를 덮는다. 재생·움직임 동안은 가려 한 화면(Jay 2026-10-26).
              //  모드 동안 떼지 않는다 — 떼고 붙일 때마다 칸의 영상을 새로 받았다(4차 '딜레이')
              over={dynamic && (
                <EditTrimView layout={layout} doc={doc} sourceOf={sourceOf} now={now} playing={view.playing} registerPaint={registerPaint}
                  onClose={toggleDynamic} failedKey={view.failed && view.clip ? clipKey(view.clip) : ""} />
              )}
              shown={view}
              videoRef={tlVideo.front}
              spareRef={tlVideo.spare}
              muted={!!doc.muted || !tlShown}
              label={cutLabel && view.clip ? `${cutLabel} · V${view.clip.track}` : cutLabel}
              detail={detailOf(view.clip)}
              feedChip={cleanFeed.screen ? t("클린 피드 · 모니터 {n}").replace("{n}", String(cleanFeed.screen.index)) : null}
            />
            {/* 소스 판 — 판 자리마다 하나(useSourcePane): 그 판이 고른 것(소스 클립) 또는 이 컷의 풀 목록을 이은 것(소스 테이프). 마찬가지로 붙어 있다. */}
            {([0, 1] as const).map((place) => {
              const pick = srcPanes[place];
              const mode = srcModeOf(place);
              return (
                <EditViewer
                  key={`src${place}`}
                  {...pane(mode ? place : null, mode ?? "source")}
                  {...speedPane(place)}
                  shown={pick.play.view}
                  videoRef={pick.video.front}
                  spareRef={pick.video.spare}
                  muted={false}
                  playing={pick.play.view.playing}
                  rate={pick.play.view.rate}
                  total={pick.src.layout.total}
                  marks={pick.starts}
                  registerPaint={pick.registerPaint}
                  controls={controlsOf(pick.play, pick.src.layout.total)}
                  loop={ui.loopSrc}
                  onLoop={() => patchUi({ loopSrc: !ui.loopSrc })}
                  label={mode === "tape" && pick.shown ? `${cutLabel} · ${pick.gens.indexOf(pick.shown) + 1}/${pick.gens.length}` : ""}
                  detail={genDetail(pick.shown)}
                  empty={pick.gens.length ? null
                    : mode === "tape" ? t("이 컷 폴더에 공유된 생성물이 없습니다.") : t("미디어 풀에서 생성물을 고르면 여기에서 봅니다.")}
                />
              );
            })}
            {/* 한 트랙만 보는 판 — 타임라인의 시계를 따라간다. 타임라인 판이 없으면 첫 번째 것이 소리를 낸다. */}
            {slots.map((mode, order) => typeof mode === "number" && (
              <EditSoloViewer
                key={mode}
                {...pane(places[order], mode)}
                {...clockPane(places[order])}
                track={mode}
                layout={layout}
                sourceOf={sourceOf}
                now={now}
                muted={!!doc.muted || tlShown || mode !== firstSolo}
                labelOf={() => (cutLabel ? `${cutLabel} · V${mode}` : "")}
                detailOf={detailOf}
              />
            ))}
            {/* V0 판(편집 공유 — 다른 편집 보기) — 타임라인의 시계를 따라 그 사람의 '보이는 것 한 줄'을 본다. 소리 없음 */}
            {slots.map((mode, order) => mode === "other" && (
              <EditShareViewer
                key="other"
                {...pane(places[order], mode)}
                {...clockPane(places[order])}
                share={v0Share}
                sourceOf={v0SourceOf}
                now={now}
                name={share.ownerName ?? ""}
                notice={v0Notice}
              />
            ))}
          </div>
          {edit.readError && !edit.restorePending && <div className="ed-warn ed-storage-warning" role="status">
            {t("저장소를 읽지 못해 편집을 멈췄습니다. 유효한 작업본은 파일로 보관할 수 있습니다.")}{" "}
            <button type="button" className="ed-link" onClick={edit.retryRead}>{t("다시 읽기")}</button>
          </div>}
          {edit.restorePending && <div className="ed-warn ed-storage-warning" role="status">
            {t("복원 저장 결과를 확인하지 못해 편집을 멈췄습니다. 확인한 직전 파일을 보관하세요.")}{" "}
            <button type="button" className="ed-link" onClick={() => {
              const result = edit.retryRestore();
              if (result === "saved") flash(t("파일에서 편집을 복원했습니다."));
              else if (result === "failed") flash(t("복원 저장은 반영되지 않았습니다. 기존 작업본을 유지합니다."));
            }}>{t("저장 결과 재확인")}</button>
            {edit.restoreExternal && <>
              {" "}{t("다른 창의 저장값이 있습니다. 수용하면 이 창의 작업본을 그 값으로 바꿉니다. 이전 작업본은 직전 파일에 있습니다.")}{" "}
              <button type="button" className="ed-link" onClick={() => edit.retryRestore(true)}>{t("외부 저장값 수용")}</button>
            </>}
          </div>}
          {/* 뷰어와 타임라인 사이 손잡이 — 끌어 타임라인 칸 높이를 정한다(트랙 높이는 그 안에서 바뀐다, Jay 2026-10-23) */}
          <EditSplit rootRef={rootRef} height={tlHeight} onHeight={onTlHeight} />
          <div className="ed-bar" onMouseDown={(event) => event.preventDefault()} onScroll={closeMenu /* 메뉴는 연 자리 좌표에 뜬다 — 막대가 밀리면 단추에서 떨어진다 */}>
            <span className="ed-seq">
              {target ? (
                <>
                  <b>{project?.name ? `${project.name} / ` : ""}{seq}</b>
                  <i>·</i>{t("컷 {count}").replace("{count}", String(layout.cuts.length))}
                  <i>·</i>{t("넣은 컷 {count}").replace("{count}", String(filled))}
                  <i>·</i>{t("빈 컷 {count}").replace("{count}", String(layout.cuts.length - filled))}
                </>
              ) : null}
            </span>
            {/* 편집 공유(Jay 2026-10-23) — 나만 보는 편집 · 서버에 저장 · 다른 편집 보기. 시퀀스를 고르기 전에는 옛 알약 그대로 */}
            {shareTarget ? <EditShareMenu share={share} onOpenWorkers={(x, y) => setV0Menu({ x, y })} /> : (
              <span className="ed-mine" title={t("이 편집은 이 브라우저(계정)에만 저장됩니다. 팀에 공유되지 않습니다.")}>
                {t("나만 보는 편집")}
              </span>
            )}
            {edit.dirty && <span className="ed-warn" role="status">{t("저장 안 됨")}</span>}
            {/* 인/아웃 구간의 길이(누르면 지운다)와 북마크 — 구간 반복·마크 인·마크 아웃은 다이나믹 트림 단추의 왼쪽(Jay 2026-10-14 — 전엔 뷰어 오른쪽 아래) */}
            {target && (
              <span className="ed-marks">
                {/* 타임라인 Resolve 보내기 — 오른쪽 도구들의 맨 앞(다빈치의 Quick Export 자리). 누르면 확인 창이 뜬다 */}
                <button type="button" className={"ed-mbtn ed-export-btn" + (exportDone ? " ed-export-done" : "")}
                  disabled={resolve.timelineBusy} aria-busy={resolve.timelineBusy || undefined}
                  title={t("지금 타임라인을 DaVinci Resolve 의 새 타임라인으로 보냅니다 — 누르면 확인 창이 뜹니다")}
                  onClick={() => {
                    closeMenu();
                    setExportOpen(true);
                  }}>
                  {!resolve.timelineBusy && !exportDone && (
                    <svg width="13" height="13" viewBox="0 0 13 13" aria-hidden="true"><path d="M6.5 8.5v-7M3.8 3.8 6.5 1.2l2.7 2.6M1.5 8.5v3h10v-3" /></svg>
                  )}
                  {resolve.timelineBusy ? t("보내는 중") : exportDone ? t("✓ Resolve 에 보냄") : t("타임라인 Resolve 보내기")}
                </button>
                <i className="ed-msep" aria-hidden="true" />
                <button type="button" className={"ed-mbtn ed-mbtn-range" + (rangeOn ? " ed-on" : "")} aria-pressed={rangeOn}
                  disabled={!hasBand} onClick={toggleRangeLoop}
                  title={fillKeys(t("구간 반복 재생 ({key}) — 마크 인/아웃 사이를 되풀이합니다"), { key: hintOf("rangeLoop") })}
                  aria-label={fillKeys(t("구간 반복 재생 ({key}) — 마크 인/아웃 사이를 되풀이합니다"), { key: hintOf("rangeLoop") })}>
                  <svg width="20" height="14" viewBox="0 0 20 14" aria-hidden="true">
                    <rect x="1" y="1" width="18" height="12" rx="2.5" /><path d="M10 4v6M7.5 4.8 5 7l2.5 2.2M12.5 4.8 15 7l-2.5 2.2" />
                  </svg>
                </button>
                <button type="button" className="ed-mbtn ed-mbtn-io ed-mbtn-in" onClick={() => markHere("markIn")}
                  title={fillKeys(t("마크 인 ({key})"), { key: hintOf("markIn") })} aria-label={fillKeys(t("마크 인 ({key})"), { key: hintOf("markIn") })}>
                  <svg width="14" height="12" viewBox="0 0 14 12" aria-hidden="true"><path d="M1 1v10l8-5z" /><rect x="11" y="1" width="2" height="10" /></svg>
                </button>
                <button type="button" className="ed-mbtn ed-mbtn-io ed-mbtn-out" onClick={() => markHere("markOut")}
                  title={fillKeys(t("마크 아웃 ({key})"), { key: hintOf("markOut") })} aria-label={fillKeys(t("마크 아웃 ({key})"), { key: hintOf("markOut") })}>
                  <svg width="14" height="12" viewBox="0 0 14 12" aria-hidden="true"><rect x="1" y="1" width="2" height="10" /><path d="M13 1v10L5 6z" /></svg>
                </button>
                {/* 다이나믹 재생 모드 단추(다빈치의 Dynamic Trim Mode 그림) — [ ‹ | › ] */}
                <button type="button" className={"ed-mbtn ed-mbtn-trim" + (dynamic ? " ed-on" : "")} aria-pressed={dynamic} onClick={toggleDynamic}
                  title={dynamicText} aria-label={dynamicText}>
                  <svg width="24" height="14" viewBox="0 0 24 14" aria-hidden="true">
                    <path d="M4.5 1.5h-3v11h3M19.5 1.5h3v11h-3M9 4.2 6.2 7 9 9.8M15 4.2 17.8 7 15 9.8M12 5v8" />
                    <circle cx="12" cy="2.8" r="1.4" />
                  </svg>
                </button>
                {(doc.markIn || doc.markOut) && (
                  <button type="button" className="ed-mclear" onClick={() => clearMarks("markIn", "markOut")}
                    title={fillKeys(t("인/아웃 지우기 ({key})"), { key: hintOf("clearBoth") })} aria-label={fillKeys(t("인/아웃 지우기 ({key})"), { key: hintOf("clearBoth") })}>
                    {marks.band ? timecode(marks.band.to - marks.band.from) : t("인/아웃")}<i>×</i>
                  </button>
                )}
                <button type="button" className="ed-mbtn ed-mbtn-mk" style={{ "--mk": ui.markerColor } as CSSProperties} onClick={bookmarkHere}
                  title={bookmarkText} aria-label={bookmarkText}>
                  <svg width="11" height="14" viewBox="0 0 11 14" aria-hidden="true"><path d="M1.5 1.5h8v11l-4-3.2-4 3.2z" /></svg>
                  {bookmarks.length > 0 && <i>{bookmarks.length}</i>}
                </button>
                {/* 새 북마크의 색 · 모두 지우기(다빈치의 마커 색 메뉴) */}
                <button type="button" ref={colorBtnRef} className={"ed-mbtn ed-mbtn-color" + (colorMenu ? " ed-on" : "")} aria-haspopup="menu" aria-expanded={!!colorMenu}
                  title={t("새 북마크의 색 · 모두 지우기")} aria-label={t("새 북마크의 색 · 모두 지우기")}
                  onPointerDown={closeOnAuxPress}
                  onClick={(event) => {
                    if (colorMenu) return closeMenu();
                    const box = event.currentTarget.getBoundingClientRect();
                    menuBackRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
                    setColorMenu({ x: box.left, top: box.top, bottom: box.bottom, rev });
                  }}>
                  <svg className="ed-caret" width="8" height="5" viewBox="0 0 8 5" aria-hidden="true"><path d="M0 0h8L4 5z" /></svg>
                </button>
              </span>
            )}
            <span className="ed-zoom">
              {/* 목록 단추 — 비활성 숨기기 · 빈 곳 채우기. 숨기기가 켜져 있으면 라임이고 옆에 숨긴 폴더 수가 보인다 */}
              {target && (
                <button type="button" ref={listBtnRef} className={"ed-mbtn ed-listbtn" + (doc.hideOff || listMenu ? " ed-on" : "")}
                  aria-haspopup="menu" aria-expanded={!!listMenu}
                  title={t("타임라인 정리 — 비활성 숨기기 · 빈 곳 채우기")} aria-label={t("타임라인 정리 — 비활성 숨기기 · 빈 곳 채우기")}
                  onPointerDown={closeOnAuxPress}
                  onClick={(event) => {
                    if (listMenu) return closeMenu();
                    const box = event.currentTarget.getBoundingClientRect();
                    menuBackRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
                    setListMenu({ x: box.left, top: box.top, bottom: box.bottom });
                  }}>
                  <svg width="16" height="14" viewBox="0 0 16 14" aria-hidden="true"><path d="M5.5 3h9M5.5 7h9M5.5 11h9M1.8 3h.4M1.8 7h.4M1.8 11h.4" /></svg>
                  {doc.hideOff && offCuts.size > 0 && <i>{offCuts.size}</i>}
                </button>
              )}
              <button type="button" className="ed-link" onClick={fit} title={fillKeys(t("Fit ({key})"), { key: hintOf("fit") })}>{t("Fit")}</button>
              {/* H = 편집 탭 단축키 창(Jay 2026-10-23 — 옛 －·＋ 자리. 확대·축소는 키·Alt+휠로) */}
              <button type="button" className="ed-zbtn ed-hkbtn" aria-haspopup="dialog" aria-expanded={shortcutsOpen}
                onClick={() => setShortcutsOpen((open) => !open)} title={t("편집 탭 단축키")} aria-label={t("편집 탭 단축키")}>H</button>
            </span>
          </div>
          <EditTimeline
            layout={layout}
            doc={doc}
            links={links}
            zoom={zoom}
            rev={rev}
            selected={selected}
            currentCut={cut}
            offCuts={offCuts}
            marks={marks}
            markers={bookmarks}
            scrollRef={scrollRef}
            headRef={headRef}
            getNow={now}
            onSeek={seek}
            onZoom={setZoom}
            onSelect={select}
            onClearSelection={clearSelection}
            onPickMany={pickMany}
            onMoveClip={moveClip}
            order={cuts}
            onMoveClipToSlot={moveClipToSlot}
            onMoveClipIntoSlot={moveClipIntoSlot}
            onPickCut={pickCut}
            onOpenCut={openCut}
            onToggleTrack={toggleTrackList}
            onToggleMute={toggleMute}
            onTrackMenu={openTrackMenu}
            timeRef={tcRef}
            laneRef={laneRef}
            extent={playLayout.total}
            v0={v0Lane}
            onMarkerMenu={openMarkerMenu}
            onClipMenu={openClipMenu}
            onClipTrim={openTrim}
            dropHint={dropHint}
            resolvePicked={resolvePicked}
            resolveScroll={resolveScroll}
            isPlaying={isPlaying}
            viewTrack={view.clip?.track ?? null}
            onMoveCut={moveCutTo}
            retimeKey={retime?.key ?? null}
            onRetime={onRetime}
            onRetimeClose={closeRetime}
          />
        </div>
      </main>
      {/* 비디오 클린 피드 — 고른 모니터의 창에 타임라인에 보이는 클립만(소리 없음). 다른 모니터를 고르면 새 부품(앞 창은 닫힌다) */}
      {feed && (
        <EditCleanFeedWindow key={feed.id} feed={feed} layout={layout} doc={doc} sourceOf={sourceOf} now={now}
          playing={view.playing} rate={view.rate} onClosed={cleanFeed.off} />
      )}
      {/* 풀에서 끄는 카드 — 포인터를 따라간다(자리는 ref 로 직접 옮긴다 — 움직일 때마다 다시 그리지 않는다). 무엇이 될지를 적는다 */}
      {cardDrag && (
        <div className={"ed-ghost" + (cardDrag.hint ? ` ed-ghost-${cardDrag.hint.state}` : cardDrag.view ? " ed-ghost-view" : "")} aria-hidden="true"
          ref={(el) => {
            ghostRef.current = el;
            moveGhost();
          }}>
          {cardDragGen && thumbOf(cardDragGen, 256) && <img src={thumbOf(cardDragGen, 256)!} alt="" draggable={false} />}
          <span>{cardDrag.hint ? dropLabel({ cut: cardDrag.cut, ...cardDrag.hint }, t) : cardDrag.view ? t("놓으면 소스 클립으로 봅니다") : t("트랙 줄 위에 놓으세요")}</span>
        </div>
      )}
      {exported && target && <EditExportConfirm exported={exported} onSend={sendTimeline} onClose={() => setExportOpen(false)} />}
      {backupView === archiveContext && target && docKey && <EditBackupPanel docKey={docKey} target={target} edit={edit} onClose={() => setBackupView(null)} />}
      {shortcutsOpen && <EditShortcutsWindow onClose={() => setShortcutsOpen(false)} />}
      {v0Menu && share.ui.others && (
        <EditV0Menu x={v0Menu.x} y={v0Menu.y} picked={share.ui.owner} color={share.ui.color}
          workers={share.rows.map((row) => ({ key: row.key, name: row.name, at: shareTime(row.updated_at) }))}
          onPick={(key) => {
            share.pickOwner(key);
            setV0Menu(null);
          }}
          onColor={(color) => share.patch({ color })} onClose={() => setV0Menu(null)} />
      )}
      {archiveView?.context === archiveContext && target && (archiveView.snapshot
        ? <EditArchiveExportConfirm snapshot={archiveView.snapshot} target={target} projectName={project?.name} onClose={closeArchive} />
        : <EditImportConfirm edit={edit} target={target} contextKey={archiveContext} projectName={project?.name} onClose={closeArchive} flash={flash} />)}
      {menu && <EditTrackMenu x={menu.x} y={menu.y} rows={menuRows} onPick={placeTo} onClose={closeMenu} />}
      {trimPop && trimClip && (
        <EditTrimPop
          openId={trimPop.group}
          anchor={trimPop.anchor}
          // 창은 원본 단위다(속도 없이 원본 프레임을 본다) — 속도가 있으면 제목 옆에 적고, 길이는 쓰는 원본 구간을 넘긴다(clip.len 아님)
          title={`${nameOf(trimClip)} · V${trimClip.track}` +
            (clipSpeed(trimClip) !== 1 ? ` · ${speedText(clipSpeed(trimClip))}` : "")}
          full={trimClip.full}
          head={trimClip.head}
          value={clipSource(trimClip, trimClip.full)}
          cutEnd={trimClip.trim !== undefined}
          src={trimSrc}
          // 바꿀 것이 없었던 걸음(none)은 조용히 넘긴다. 버린 걸음(stopped — 다른 창의 저장·떠나는 중)에는 창을 닫는다: 그 알림이 이미
          //  떴고, 이 조절은 여기서 끝이다(다시 열어 조절하면 그때는 알고 하는 편집이다).
          onChange={(range) => {
            const done = commit({ type: "setClipRange", args: [trimPop.key, range] }, { group: trimPop.group, rev: trimPop.rev });
            if (done === "stopped") closeTrim();
          }}
          onUndo={edit.undo}
          onRedo={edit.redo}
          onClose={closeTrim}
        />
      )}
      {clipMenu && (
        <EditClipMenu
          x={clipMenu.x}
          y={clipMenu.y}
          title={clipMenuOne ? `${nameOf(clipMenuOne)} · V${clipMenuOne.track}`
            : t("클립 {count}개").replace("{count}", String(clipMenu.keys.length))}
          count={clipMenuGens.length}
          final={clipFinal}
          busy={resolve.busy}
          pendingCount={resolve.pendingCount}
          onSend={() => {
            closeMenu();
            resolve.send(clipMenuGens);
          }}
          // 길이 조절 — 휠 클릭과 같은 창을 메뉴에서도 연다(휠 단추가 없는 마우스·트랙패드). 클립 하나를 눌렀을 때만.
          onTrim={clipMenuOne ? () => {
            closeMenu();
            openTrim(clipKey(clipMenuOne));
          } : undefined}
          onClose={closeMenu}
        />
      )}
      {trackMenu && trackMenu.track <= layout.tracks && (
        <EditTrackHeadMenu
          x={trackMenu.x}
          y={trackMenu.y}
          track={trackMenu.track}
          can={{
            up: trackMenu.track < layout.tracks && !lockedTrack(trackMenu.track) && !lockedTrack(trackMenu.track + 1),
            down: trackMenu.track > 1 && !lockedTrack(trackMenu.track) && !lockedTrack(trackMenu.track - 1),
            remove: layout.tracks > 1 && !lockedTrack(trackMenu.track),
            removeEmpty: deleteEmptyTracks(doc) !== null,
          }}
          clips={doc.clips.filter((clip) => clip.track === trackMenu.track).length}
          color={doc.trackColors?.[trackMenu.track] ?? null}
          onAct={trackAct}
          onClose={closeMenu}
          blank={trackMenu.blank}
        />
      )}
      {markerMenu && editing && (
        <EditMarkerMenu
          key={markerMenu.key}
          x={markerMenu.x}
          y={markerMenu.y}
          time={editing.time}
          marker={editing.marker}
          onName={(name) => commit({ type: "patchMarker", args: [markerMenu.key, { name }] }, { rev: markerMenu.rev })}
          onColor={(color) => commit({ type: "patchMarker", args: [markerMenu.key, { color }] }, { rev: markerMenu.rev })}
          onRemove={() => commit({ type: "removeMarker", args: [markerMenu.key] }, { rev: markerMenu.rev })}
          onClose={closeMenu}
        />
      )}
      {listMenu && (
        <EditListMenu
          x={listMenu.x}
          top={listMenu.top}
          bottom={listMenu.bottom}
          hideOff={!!doc.hideOff}
          offCount={offCuts.size}
          fillCount={fillPicks.length}
          finalAll={finalAll ? { count: listFresh ? finalAll.targets.length : 0, busy: finalBusy, onRun: finalizeAll } : undefined}
          // 배치 순서(Jay 2026-10-26 — 막대의 '폴더 순서' 알약을 여기로) — 내 순서면 누르면 이름순(되돌리기 한 단계)
          order={{ mine: foldersReordered(cuts), onReset: () => { closeMenu(); act({ type: "resetCutOrder", args: [] }); } }}
          archive={target ? {
            canImport: !edit.readError && !edit.restorePending && !edit.conflict,
            onExport: () => {
              closeMenu();
              const snapshot = edit.captureArchiveSnapshot();
              if (snapshot) setArchiveView({ context: archiveContext, snapshot });
            },
            onImport: () => { closeMenu(); setArchiveView({ context: archiveContext, snapshot: null }); },
            onBackup: () => { closeMenu(); setBackupView(archiveContext); },
          } : undefined}
          trigger={listBtnRef}
          onHide={() => {
            closeMenu();
            toggleHideOff();
          }}
          onFill={fillEmpty}
          onClose={closeMenu}
        />
      )}
      {colorMenu && (
        <EditMarkerColorMenu
          x={colorMenu.x}
          top={colorMenu.top}
          bottom={colorMenu.bottom}
          value={ui.markerColor}
          count={doc.markers?.length ?? 0}
          trigger={colorBtnRef}
          onPick={(color) => {
            patchUi({ markerColor: color });
            closeMenu();
          }}
          onClearAll={() => {
            const opened = colorMenu.rev;
            closeMenu();
            commit({ type: "clearMarkers", args: [] }, { rev: opened }); // 안 보이는 것(숨긴 컷)까지 — 되돌리기 한 단계
          }}
          onClose={closeMenu}
        />
      )}
    </>
  );
}
