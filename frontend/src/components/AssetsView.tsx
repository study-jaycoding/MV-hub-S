import { useScopedConfirm } from "../lib/useScopedConfirm";
// Assets(구성) 뷰 — Higgsfield 자산 라이브러리 풍으로:
//  · 메이슨리(핀터레스트형) 그리드 + 리스트 토글, 크기 조절 슬라이더
//  · 영상 호버 자동재생 + 미디어 호버 오버레이(정보·미리보기·다운로드)
//  · 좌측 폴더 트리는 유지. 셀 휠클릭=정보, 클릭=미리보기.
import { isKeyHandled, markKeyHandled } from "../lib/keyHandled";
import { activationKeyOwned, backgroundKeysBlocked, isTypingTarget, useLooseKeys } from "../lib/keyGate";
import { inOutKey } from "../lib/useLibraryInOut";
import { cloneElement, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type SetStateAction } from "react";
import { createPortal } from "react-dom";
import { Virtualizer, type VirtualizerHandle } from "virtua";
import { api } from "../api";
import { DRAG_TYPES } from "../lib/dragTypes";
import { computeGridColumns, gridContentWidth, masonryCellCropped, masonryCellRatio, masonryNeedsContain, navigateGrid } from "../lib/gridVirtualRows";
import { buildAssetRows, type AssetVirtualRow } from "../lib/assetVirtualRows";
import { useT } from "../lib/i18n";
import { computeMarquee, marqueeHits } from "../lib/marquee";
import { makeStore, saveString } from "../lib/storage";
import { usePlaceView } from "../lib/usePlaceView";
import { PLACE_VIEWS_KEY, parsePlaceViews } from "../lib/placeViews";
import { loadManageWorkspaceScope } from "../lib/manageWorkspaceScope";
import { saveStoredWorkspaceContext } from "../lib/workspaceContext";
import { STORAGE_KEYS } from "../lib/storageKeys";
import { flashMsg } from "../lib/flash";
import { downloadOne } from "../lib/download";
import { reportSourceLocationError } from "../lib/sourceLocationFeedback";
import { CardMenu, CARD_MENU_ICON, type CardMenuRow } from "./common/CardMenu";
import { useFloatingPanel } from "../lib/useFloatingPanel";
import { addWindowMouseDrag, dragLost, removeWindowMouseDrag } from "../lib/windowDrag";
import type { AssetComment, AssetNode, CommentDrawingView, InfoTarget, PreviewTarget } from "../types";
import { AssetCell } from "./assets/AssetCell";
import { assetFileUrl, assetThumbUrl } from "../lib/assetUrls";
import { useAssetDrawingSupport, type CommentWriteContext } from "../lib/commentTarget";
import { registerAssetPreviewCard } from "./MediaPreview";
import { CommentDrawModal } from "./comment/CommentDrawModal";
import { CommentDrawingStrip, openDrawingInPreview } from "./GenCommentPanel";
import { FolderIcon } from "./FolderIcon";
import { SidebarEdgeToggle } from "./common/SidebarEdgeToggle";
import { loadDisabledAssets, toggleDisabledAssets } from "../lib/deactivated";
import { AssetsCrumbBar } from "./assets/AssetsCrumbBar";
import type { GraphCardShape } from "./common/ViewControls";
import { AssetsSidebar } from "./assets/AssetsSidebar";
import { AssetFolderGrid } from "./assets/AssetFolderGrid";
import { AssetFolderPeek } from "./assets/AssetFolderPeek";
import { AssetFolderTabs } from "./assets/AssetFolderTabs";
import { AssetGraphView } from "./assets/graph/AssetGraphView";
import type { Quickmark, QuickmarkCenter } from "../lib/quickmarks";

// 퀵마크가 가리키는 폴더가 지금 트리에 있나(빈 폴더도 있는 것) — 없는 폴더로 들어가 빈 화면을 보이지 않게
const folderExists = (nodes: AssetNode[], path: string): boolean =>
  !path || nodes.some((n) => n.type === "dir" && (n.path === path || (path.startsWith(n.path + "/") && !!n.children && folderExists(n.children, path))));
import { graphCards } from "./assets/graph/assetGraphModel";
import { assetFolderGroups, FOLDER_SORT_FIELDS } from "./assets/assetFolderGroups";
import { useAssetFolderTabs, type AssetFolderLayout } from "./assets/useAssetFolderTabs";
import { MountManager } from "./assets/MountManager";
import { beginNativeAssetDrag, nativeDragBrowserSupported, setSingleFileDrag, startNativeAssetDrag } from "./assets/exportDrag";
import type { SpotlightAssetDragItem } from "../lib/spotlightAssetRefs";
import {
  EMPTY_ASSET_META,
  FOLDER_KIND_TONE,
  assetDragItemsForPath,
  assetFolderKind,
  assetCellThumbPx,
  assetPreviewTarget,
  copyAssetFiles,
  filterAssetFiles,
  toggleAssetDateSelection,
  type AssetSortDir,
  type AssetSortField,
  type AssetTypeFilter,
} from "./assets/assetsViewModel";
import { ASSET_COLOR_BY_KEY } from "./common/ColorFilterDots";
import { CommentPanel } from "./common/CommentPanel";
import { useAssetBroadcastSync } from "./assets/useAssetBroadcastSync";
import { useAssetCommentActions } from "./assets/useAssetCommentActions";
import { useAssetDropImport } from "./assets/useAssetDropImport";
import { LocalImportCards } from "./assets/LocalImportCards";
import { useAssetFilterActions } from "./assets/useAssetFilterActions";
import { ASSET_META_NOT_READY, useAssetMetaActions } from "./assets/useAssetMetaActions";
import { useAssetProjectData } from "./assets/useAssetProjectData";
import { assetDrawingForProject, assetProjectScope } from "../lib/assetProjectNames";
import { useAssetSelectionPersistence } from "./assets/useAssetSelectionPersistence";
import { useAssetViewData } from "./assets/useAssetViewData";
import { useAssetViewPersistence } from "./assets/useAssetViewPersistence";
import { useAssetViewerIdentity } from "./assets/useAssetViewerIdentity";
import { ResolveProjectBrowser } from "./assets/ResolveProjectBrowser";
import { assetFolderLabel, isAssetFolderHidden, visibleAssetTree } from "./assets/treeUtils";
import { useOutsideDragSelect } from "../lib/useOutsideDragSelect";

interface Props {
  onInfo: (t: InfoTarget) => void;
  onPreview: (t: PreviewTarget) => void;
  // 계정·연결 문맥(분리 창이 읽는다) — 코멘트 그림의 [편집] 표시·저장 대상·비공개 허용. null = 준비 안 됨
  writeContext?: CommentWriteContext | null;
  onResolveAssets?: (project: string, paths: string[]) => void; // 파일 메뉴의 ◆ 다빈치로 보내기(Jay 12-14) — 안 주면 줄 없음
}

export function AssetsView({ onInfo, onPreview, writeContext = null, onResolveAssets }: Props) {
  const t = useT();
  // 내 신원(로그인 계정 creator_uid, 단독이면 'me') — 코멘트 '내 것' 판별용. 독립 창이라 자체 조회.
  const myId = useAssetViewerIdentity();
  // 선택 워크스페이스 — 프로젝트 유래 폴더를 생성 탭과 같은 범위로 좁힌다(수동 등록 폴더는 무관).
  // 분리 창이라 메인 창의 상태를 직접 못 받는다. 관리 창과 같은 방식으로 저장된 필터를 읽고
  // storage 이벤트로 따라간다(메인에서 팀을 바꾸면 이 창도 즉시 반영).
  const [workspaceId, setWorkspaceId] = useState<string | undefined>(
    () => loadManageWorkspaceScope().workspaceId,
  );
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== STORAGE_KEYS.workspaceContext && event.key !== null) return;
      setWorkspaceId(loadManageWorkspaceScope().workspaceId);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);
  // 마지막으로 보던 상태를 기억(localStorage) → 다음에 열 때 그대로 복원
  const [dir, setDir] = useState<string>(() => LS.get("dir", ""));
  const gridRef = useRef<HTMLDivElement>(null);
  const pendingTabScroll = useRef<number | null>(null);
  const [folderModePath, setFolderModePath] = useState<string | undefined>(() => LS.get("folderModePath", "") || undefined);
  useEffect(() => LS.set("folderModePath", folderModePath ?? ""), [folderModePath]);
  // 타입별 필터(이미지/영상/오디오) — 클릭하면 프로젝트 전체에서 그 타입만
  const [typeFilter, setTypeFilter] = useState<AssetTypeFilter>(
    () => {
      const t = LS.get("typeFilter", "");
      return t === "image" || t === "video" || t === "audio" ? t : null;
    },
  );
  // 좌측 폴더 트리에서 펼쳐둔 폴더 경로(마지막 구조 복원)
  const [expanded, setExpanded] = useState<Set<string>>(() => LS.loadSet("expanded"));
  // 저장된 값이 있으면 시드 완료로 간주(처음 한 번만 최상위 폴더 자동 펼침)
  const expandedSeeded = useRef(LS.get("expanded", "") !== "");
  const seedInitialExpandedDirs = useCallback((children: AssetNode[]) => {
    if (expandedSeeded.current) return;
    expandedSeeded.current = true;
    setExpanded(new Set(children.filter((node) => node.type === "dir").map((node) => node.path)));
  }, []);
  // 왼쪽 폴더 트리 여닫기(Jay 2026-10-26 — 워크스페이스 사이드바와 같은 끝선 손잡이). 이 창만의 기억, 처음엔 열림.
  const [treeOpen, setTreeOpen] = useState(() => LS.get("treeOpen", "1") !== "0");
  useEffect(() => LS.set("treeOpen", treeOpen ? "1" : "0"), [treeOpen]);
  const canLeaveCommentRef = useRef<() => Promise<boolean>>(async () => true); // 아래 canLeaveComment — 코멘트 창보다 먼저 만드는 훅이 쓴다(Jay 결정 5A)
  const {
    error,
    loading,
    meta,
    metaReady,
    project,
    projects,
    projectIds,
    aliases,
    linkedProjects,
    missingProjects,
    refreshProjectData,
    reloadFolderInfo,
    reloadMeta,
    reloadProjects,
    reloadTree,
    setMeta,
    onMetaSave,
    setProject,
    tree,
  } = useAssetProjectData({ onTreeLoaded: seedInitialExpandedDirs, workspaceId, canLeaveProject: () => canLeaveCommentRef.current() });
  const displayTree = useMemo(() => visibleAssetTree(project, tree), [project, tree]);
  const folderKind = assetFolderKind(project, linkedProjects, missingProjects);
  // 기본 자리 = 맨 위의 'assets' 폴더(Jay 2026-10-26 — 그 위 폴더들은 프로젝트 이름을 일부러 눌렀을 때만). 기억한 폴더가 없을 때
  //  (처음 열기 · 프로젝트를 바꿈 · 숨긴 폴더였음)만 켠다 — 사용자가 맨 위로 간 것(트리 머리·Backspace·탭)은 그대로 둔다.
  const wantDefaultDir = useRef(LS.get("dir", "") === "");
  useEffect(() => {
    if (!wantDefaultDir.current || !displayTree.length) return;
    wantDefaultDir.current = false;
    const assets = dir ? null : displayTree.find((node) => node.type === "dir" && node.name.trim().toLowerCase() === "assets");
    if (assets) setDir(assets.path);
  }, [dir, displayTree]);
  useEffect(() => {
    if (isAssetFolderHidden(project, dir)) {
      const davinci = dir.replace(/\\/g, "/").toLowerCase().startsWith("@davinci/");
      if (!davinci) wantDefaultDir.current = true;
      setDir(davinci ? "@davinci" : "");
    }
  }, [dir, project]);
  const toggleDir = useCallback((path: string) => {
    setExpanded((prev) => {
      const n = new Set(prev);
      if (n.has(path)) n.delete(path);
      else n.add(path);
      return n;
    });
  }, []);
  const placeDir = dir.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/+|\/+$/g, "");
  const place = JSON.stringify([myId, workspaceId ?? "", project, placeDir]);
  const fileView = usePlaceView(LS, place, {
    layout: LS.get("layout", "grid") === "list" ? "list" : "grid",
    group: LS.get("groupByDate", "0") === "1",
    scale: Number(LS.get("scale", "1")) || 1,
    fill: LS.get("fit", "cover") !== "contain",
    ...(LS.get("folderMode", "1") === "0" ? { folders: false } : {}),
  });
  const folderView = usePlaceView(FOLDER_LS, place, {
    layout: ["list", "table"].includes(LS.get("folderLayout", "grid")) ? "list" : "grid",
    group: LS.get("folderLayout", "grid") === "table",
    scale: Number(LS.get("folderScale", "1")) || 1,
    fill: LS.get("folderFit", "cover") !== "contain",
  });
  const { layout, setLayout, groupByDate, setGroupByDate, scale, setScale, folders: folderMode, setFolders: setFolderMode, masonry, setMasonry,
    graph: graphView, setGraph: setGraphView } = fileView;
  const { scale: folderScale, setScale: setFolderScale } = folderView;
  const fit = fileView.fill ? "cover" : "contain";
  const folderFit = folderView.fill ? "cover" : "contain";
  const setFit = (action: SetStateAction<"cover" | "contain">) => fileView.setFill((fill) =>
    (typeof action === "function" ? action(fill ? "cover" : "contain") : action) === "cover");
  const setFolderFit = (action: SetStateAction<"cover" | "contain">) => folderView.setFill((fill) =>
    (typeof action === "function" ? action(fill ? "cover" : "contain") : action) === "cover");
  const folderLayout: AssetFolderLayout = folderView.layout === "grid" ? "grid" : folderView.groupByDate ? "table" : "list";
  const setFolderLayout = (action: SetStateAction<AssetFolderLayout>) => {
    const next = typeof action === "function" ? action(folderLayout) : action;
    folderView.setLayout(next === "grid" ? "grid" : "list");
    folderView.setGroupByDate(next === "table");
  };
  const [lastViewed, setLastViewed] = useState(() => LS.get("lastViewed", ""));
  useEffect(() => LS.set("folderMode", folderMode ? "1" : "0"), [folderMode]);
  useEffect(() => LS.set("folderScale", String(folderScale)), [folderScale]);
  // 그래프 카드 크기 — 모음·전체 격자 크기와 따로 기억한다. 같이 쓰면 그래프에서 막대를 올린 만큼 격자도 커져 모음으로 돌아오면
  //  폴더 카드가 340 × 1.7 ≈ 578px 로 한 줄에 한 장이 됐다(Jay 11-27).
  const [graphScale, setGraphScale] = useState(() => Number(LS.get("graphScale", "1")) || 1);
  useEffect(() => LS.set("graphScale", String(graphScale)), [graphScale]);
  // 그래프 카드 모양(Jay 12-09 — Square · Masonry · Wide, 처음 Wide) — 격자 Layout 과 따로 기억한다
  const [graphLayout, setGraphLayout] = useState<GraphCardShape>(() => {
    const saved = LS.get("graphLayout", "wide");
    return saved === "square" || saved === "masonry" ? saved : "wide";
  });
  useEffect(() => LS.set("graphLayout", graphLayout), [graphLayout]);
  useEffect(() => LS.set("folderLayout", folderLayout), [folderLayout]);
  useEffect(() => LS.set("folderFit", folderFit), [folderFit]);
  useEffect(() => LS.set("lastViewed", lastViewed), [lastViewed]);
  // 정렬 기준·방향(정렬 버튼) — 기본은 날짜 내림차순(최신 먼저), 마지막 선택 복원.
  const [sortField, setSortField] = useState<AssetSortField>(() => {
    const v = LS.get("sortField", "date");
    return v === "name" || v === "type" ? v : "date";
  });
  const [sortDir, setSortDir] = useState<AssetSortDir>(() =>
    LS.get("sortDir", "desc") === "asc" ? "asc" : "desc",
  );
  // 폴더 카드 정렬은 파일 정렬과 따로 기억한다 — 기본이 이름순이라 고르기 전엔 폴더 자리가 그대로다(Jay 2026-10-30)
  const [folderSortField, setFolderSortField] = useState<AssetSortField>(() => LS.get("folderSortField", "name") === "date" ? "date" : "name");
  const [folderSortDir, setFolderSortDir] = useState<AssetSortDir>(() => LS.get("folderSortDir", "asc") === "desc" ? "desc" : "asc");
  useEffect(() => LS.set("folderSortField", folderSortField), [folderSortField]);
  useEffect(() => LS.set("folderSortDir", folderSortDir), [folderSortDir]);
  const metaRef = useRef(meta);
  metaRef.current = meta;
  const [tagEditPath, setTagEditPath] = useState<string | null>(null); // 인라인 태그 입력 중인 파일
  // 폴더가 바뀌면 열려 있던 태그 입력을 닫는다(그리기 전에 — 조작 규칙 45). 경로만 들고 있어, 새 폴더에 같은 경로의 파일이 있으면 그
  //  파일에 입력이 저절로 열린다(코멘트 패널을 닫는 것과 같은 까닭 — useAssetCommentActions).
  useLayoutEffect(() => {
    setTagEditPath(null);
  }, [project]);
  // 태그 입력은 이 폴더의 메타를 받은 뒤에만 연다 — 편집기는 열 때의 태그를 사본으로 쥐므로, 메타가 오기 전에 열면 빈 칩으로 시작해
  //  다음 Enter 가 기존 태그를 지운 목록을 저장한다(Codex 코드 리뷰).
  const metaReadyRef = useRef(metaReady);
  metaReadyRef.current = metaReady;
  const startTagEdit = useCallback((path: string) => {
    if (metaReadyRef.current) setTagEditPath(path);
    else flashMsg(ASSET_META_NOT_READY);
  }, []);
  // 아래 검색/필터들도 마지막 상태로 복원 → 다음에 열 때 보던 화면 그대로
  const [query, setQuery] = useState(() => LS.get("query", "")); // 검색어 (#로 시작하면 태그 검색)
  // 좌측 필터: 컬러(다중)·소스만·태그
  const [activeColors, setActiveColors] = useState<Set<string>>(() => LS.loadSet("colors"));
  const [sourceOnly, setSourceOnly] = useState(() => LS.get("sourceOnly", "0") === "1");
  // 회색(비활성) — 에셋은 path 기준. grayOn=ON 이면 비활성 카드 숨김(다른 dot 과 반대).
  const [disabledAssets, setDisabledAssets] = useState<Set<string>>(loadDisabledAssets);
  const [grayOn, setGrayOn] = useState(() => LS.get("grayOn", "0") === "1");
  // C 필터: 새(미확인) 코멘트가 있는 파일만 보기
  const [commentOnly, setCommentOnly] = useState(() => LS.get("commentOnly", "0") === "1");
  // 태그 필터(다중 — Shift/Ctrl+클릭으로 중복 선택, 합집합). 구버전 단일 키에서 마이그레이션.
  const [activeTags, setActiveTags] = useState<Set<string>>(() => {
    const current = LS.loadSet("activeTags");
    if (current.size > 0) return current;
    const old = LS.get("activeTag", "");
    return old ? new Set<string>([old]) : current;
  });
  // 그리드/리스트 스크롤 위치(보던 위치) — 폴더·레이아웃·검색별로 복원. 스크롤 컨테이너는 gridRef 재사용.
  const [tagPanelOpen, setTagPanelOpen] = useState(false);
  // 태그창 위치·크기를 마지막 상태로 기억(localStorage)
  const {
    pos: tagPanelPos,
    size: tagPanelSize,
    panelRef: tagPanelRef,
    onHeadMouseDown: onTagHeadDown,
  } = useFloatingPanel(LS, "tagPos", "tagSize", tagPanelOpen);

  // 코멘트 창(공유 스레드 + 내 비공개 — 비공개 작성·같이 보기는 CommentPanel 이 자체 관리)
  const [commentPath, setCommentPath] = useState<string | null>(null);
  const [comments, setComments] = useState<AssetComment[]>([]);
  const {
    pos: cmtPos,
    size: cmtSize,
    panelRef: cmtPanelRef,
    onHeadMouseDown: onCmtHeadDown,
  } = useFloatingPanel(LS, "cmtPos", "cmtSizeMedia", !!commentPath); // 크기 열쇠 새로 — 왼쪽 썸네일 칸(11-09 시안 C-2)

  // 등록 폴더(마운트) 관리 창
  const [mountOpen, setMountOpen] = useState(false);
  const isResolveLibraryRoot = dir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").toLowerCase() === "@davinci";

  const folderTabs = useAssetFolderTabs({
    scope: `${myId}\u0000${workspaceId ?? ""}\u0000${assetProjectScope(project, projectIds, linkedProjects, aliases)}`,
    read: () => ({ dir, query, typeFilter, activeColors, activeTags, sourceOnly, commentOnly, grayOn,
      sortField, sortDir, scale, fit, layout, folderScale, folderFit, folderLayout, groupByDate, folderMode, folderModePath, scrollTop: gridRef.current?.scrollTop ?? 0 }),
    canLeave: () => canLeaveCommentRef.current(),
    apply: (view) => {
      pendingTabScroll.current = view.scrollTop;
      setDir(view.dir); setTypeFilter(view.typeFilter); // 검색어는 탭마다가 아니라 한 값(지우기 전까지 남김, Jay 12-04)
      setActiveColors(view.activeColors); setActiveTags(view.activeTags);
      setSourceOnly(view.sourceOnly); setCommentOnly(view.commentOnly); setGrayOn(view.grayOn);
      setSortField(view.sortField); setSortDir(view.sortDir);
      setFolderModePath(view.folderModePath);
      setCommentPath(null); setTagEditPath(null); setTagPanelOpen(false);
      setSelected(new Set()); setFocusIdx(-1);
    },
  });
  const scrollKey = `${place}|${folderMode}|${folderModePath ?? ""}|${folderMode ? folderLayout : layout}|${query}|${typeFilter ?? ""}|${sortField}|${sortDir}|${folderSortField}|${folderSortDir}`;

  useAssetViewPersistence({
    activeColors,
    activeTags,
    commentOnly,
    dir,
    expanded,
    expandedSeeded,
    fit,
    grayOn,
    groupByDate,
    layout,
    project,
    query,
    scale,
    setDisabledAssets,
    sortDir,
    sortField,
    sourceOnly,
    store: LS,
    typeFilter,
  });

  // 스크롤 위치(보던 위치) 저장 — 폴더/레이아웃/검색 조합별. 스크롤 멈춤 후 150ms 저장(throttle).
  const scrollSaveTimer = useRef<number | null>(null);
  const onContentScroll = useCallback(() => {
    if (scrollSaveTimer.current) return;
    scrollSaveTimer.current = window.setTimeout(() => {
      scrollSaveTimer.current = null;
      const el = gridRef.current;
      if (el) LS.setJSON("scroll", { key: scrollKey, top: el.scrollTop });
    }, 150);
  }, [scrollKey]);

  const { allTags, breadcrumb, files, hasAnyUnread, searchActive } =
    useAssetViewData({
      activeColors,
      activeTags,
      commentOnly,
      dir,
      disabledAssets,
      grayOn,
      groupByDate,
      meta,
      query,
      sortDir,
      sortField,
      sourceOnly,
      tree: displayTree,
      typeFilter,
    });

  const folderGroups = useMemo(() => assetFolderGroups(displayTree, dir, files, project, { field: folderSortField, dir: folderSortDir }),
    [displayTree, dir, files, project, folderSortField, folderSortDir]);
  // 우클릭 폴더 창(Jay 12-04 시안 ⑱ ④) — path = 창의 폴더, here = 창을 연 파일('방금 누른 카드'). 창 안 = 그 폴더 아래 파일 전부(지금 필터 그대로)
  const [folderPeek, setFolderPeek] = useState<{ path: string; here: string | null } | null>(null);
  // 더 들어갈 곳이 없는 파일 카드의 우클릭 메뉴(Jay 12-14 시안 deepest_menu_v1) — paths = 원본 복사 대상(고른 것에 들었으면 고른 것 전체)
  const [fileMenu, setFileMenu] = useState<{ node: AssetNode; paths: string[]; x: number; y: number } | null>(null);
  const peekFiles = useMemo(() => folderPeek ? filterAssetFiles({
    tree: displayTree, dir: folderPeek.path, query, meta, searchActive, activeColors, sourceOnly, commentOnly, activeTags, typeFilter,
    grayOn, disabledAssets, groupByDate, sortField, sortDir,
  }) : [], [folderPeek, displayTree, query, meta, searchActive, activeColors, sourceOnly, commentOnly, activeTags, typeFilter,
    grayOn, disabledAssets, groupByDate, sortField, sortDir]);
  useLayoutEffect(() => { setFolderPeek(null); setFileMenu(null); }, [project]);
  const canShowFolders =folderGroups.groups.length > 0 && !isResolveLibraryRoot;
  const rememberedFolderMode = parsePlaceViews(LS.loadJSON(PLACE_VIEWS_KEY))[place]?.folders;
  // 혼합 폴더의 기본은 전체지만, 사용자가 누른 폴더 보기는 현재 경로에서 우선한다.
  const showFolders = folderMode && canShowFolders
    && (!folderGroups.hasDirectFiles || rememberedFolderMode === true
      || folderModePath === `${project}|${dir}`);
  // 트리가 온 뒤 첫 실제 보기를 기억한다. 암묵 폴더 보기를 비워두면 다른 폴더의
  // '전체'를 다시 물려받고, 트리 도착 전에 true를 적으면 혼합 폴더의 기본이 바뀐다.
  useEffect(() => {
    if (project && !loading && canShowFolders && rememberedFolderMode === undefined) setFolderMode(showFolders);
  }, [project, loading, canShowFolders, rememberedFolderMode, showFolders, setFolderMode]);
  const visibleGroups = searchActive || typeFilter || grayOn
    ? folderGroups.groups.filter((group) => group.files.length > 0) : folderGroups.groups;
  // 어셋 [그래프](Jay 2026-11-25) — 보던 카드 그대로: 그래프 직전의 [모음]이면 폴더 카드 + 직접 파일, [전체]면 파일(필터·검색이 이미 먹은 목록).
  //  [그래프] 단추는 모음/전체 값을 그대로 두므로 showFolders 가 그 선택이다(Jay 11-26 "모음/전체를 따르게" — 전엔 하위 폴더만 있으면 폴더 카드였다)
  const graphMode = graphView && !isResolveLibraryRoot;
  const graphCardList = useMemo(() => graphMode ? graphCards(showFolders, visibleGroups, folderGroups.directFiles, files) : [],
    [graphMode, showFolders, visibleGroups, folderGroups.directFiles, files]);
  const dirSegments = useMemo(() => dir.replace(/\\/g, "/").split("/").filter(Boolean), [dir]);

  // 콘텐츠가 렌더된 뒤 보던 스크롤 위치 복원(같은 폴더/레이아웃/검색일 때만). 고정 높이라 이미지 로드 무관.
  // files.length 에만 의존 → 태그/소스/컬러 등 메타 편집(개수 불변)으로는 스크롤이 튀지 않음.
  //  **화면이 바뀌었을 때(scrollKey)와 그 화면의 파일이 처음 도착했을 때만** 맞춘다 — 같은 화면에서 파일 수만 바뀐 것(비활성 숨기기·자동 새로
  //  고침)에 저장된 자리로 되돌리면, 방금 스크롤한 것(저장은 150ms 뒤다)이 옛 자리로 튄다.
  //  격자가 내려갔다 다시 그려지면(빈 폴더를 거쳐 돌아옴) 새 격자는 맨 위다 — 그때는 다시 맞춘다.
  const scrollRestored = useRef({ key: "", filled: false });
  // Backspace 로 돌아온 폴더(Jay 2026-10-30) — 그 자리의 폴더 격자가 이 카드를 고른 채 서고, 아래 복원 뒤에 보이게 한 다음 비운다.
  const [backTo, setBackTo] = useState<{ key: string; path: string } | null>(null);
  const folderGridKey = `${project}|${dir}`;
  // 그래프를 보고 돌아오면 그래프를 열기 직전 자리로(Jay 11-27) — 돌아오는 [전체]·[모음] 단추가 scrollKey(folderModePath)를 바꿔 저장된 자리가
  //  안 맞을 수 있다. [그래프]를 누를 때 적고, 같은 폴더(place)·같은 보기(모음/전체)로 돌아올 때만 쓴다. 한 번 쓰면 버린다.
  const graphBack = useRef<{ place: string; folders: boolean; top: number } | null>(null);
  useEffect(() => {
    const el = gridRef.current;
    if (!el) {
      scrollRestored.current = { key: "", filled: false };
      pendingTabScroll.current = null;
      return;
    }
    const back = graphBack.current;
    graphBack.current = null;
    const backTop = back && back.place === place && back.folders === showFolders ? back.top : null;
    if (backTop === null && pendingTabScroll.current === null && scrollRestored.current.key === scrollKey && scrollRestored.current.filled) return;
    scrollRestored.current = { key: scrollKey, filled: files.length > 0 };
    const s = LS.loadJSON<{ key: string; top: number }>("scroll");
    el.scrollTop = pendingTabScroll.current ?? backTop ?? (s && s.key === scrollKey ? s.top || 0 : 0);
    pendingTabScroll.current = null;
    if (backTo?.key === folderGridKey) { // 폴더 카드, 또는 I·U 로 고른 파일 카드(폴더 보기의 직접 파일)
      [...el.querySelectorAll<HTMLElement>("[data-folder-path], [data-file-path]")]
        .find((card) => (card.getAttribute("data-folder-path") ?? card.getAttribute("data-file-path")) === backTo.path)?.scrollIntoView?.({ block: "nearest" });
      setBackTo(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollKey, folderTabs.active, files.length, graphMode]); // graphMode — 그래프에서 돌아온 새 격자도 맞춘다

  // scrollKey 가 바뀌면(폴더·레이아웃·검색·정렬 변경) 아직 안 터진 스크롤 저장 타이머를 취소한다.
  // 안 그러면 옛 클로저 타이머가 150ms 뒤 '옛 key + 변경 후 위치'를 저장해 복원이 어긋난다.
  useEffect(() => {
    return () => {
      if (scrollSaveTimer.current) {
        clearTimeout(scrollSaveTimer.current);
        scrollSaveTimer.current = null;
      }
    };
  }, [scrollKey, folderTabs.active]);

  // ── 선택 시스템(클릭/마퀴/키보드) ──
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [focusIdx, setFocusIdx] = useState(-1);
  const [marquee, setMarquee] = useState<{ l: number; t: number; w: number; h: number } | null>(null);
  // 누른 순간의 선택·기준·누른 칸은 번호가 아니라 **파일 경로**로 든다(조작 규칙 45): 누르고 있는 사이 목록이 바뀌면(누른 채 d 로 숨김·
  //  자동 새로 고침) 번호는 다른 파일을 가리킨다. 쓸 때마다 지금 목록의 번호로 바꾼다(indexOfPath).
  const dragRef = useRef<{
    x: number; y: number; basePaths: Set<string>; additive: boolean; range: boolean;
    anchorPath: string | null; moved: boolean; cellPath: string | null; onCell: boolean;
    hitPaths?: string[]; // 끌어 고른(마퀴) 마지막 결과 — 끝낼 때 초점을 여기에 맞춘다
    applied?: boolean; // 누를 때 이미 골랐다 — 뗄 때 다시 고르지 않는다(Ctrl 이 두 번 뒤집히지 않게)
    madePaths?: string[]; // 누름이 만든 선택 — 그사이 사용자가 바꿨으면 놓친 끝에서 되돌리지 않는다(Codex 검토 2)
  } | null>(null);
  const filesRef = useRef(files);
  filesRef.current = files;

  // ── 가상 스크롤(virtua) — 화면에 보이는 셀만 마운트(메모리). 생성 그리드와 동일 패턴. ──
  const isList = layout === "list";
  const masonryOn = masonry && !isList && !showFolders; // Masonry(그림 비율 줄, Jay 2026-10-30) — 파일 격자만(폴더 카드·리스트는 그대로)
  const vRef = useRef<VirtualizerHandle>(null);
  const [columns, setColumns] = useState(1);
  const [contentWidth, setContentWidth] = useState(0); // Masonry 줄 폭 — Masonry 일 때만 잰다
  useLayoutEffect(() => {
    const el = gridRef.current;
    if (!el || isList) {
      setColumns(1);
      return;
    }
    const measure = () => {
      setColumns(computeGridColumns(el, Math.round(180 * scale), 12)); // gap 12 = .asset-vrow-grid
      if (masonryOn) setContentWidth(gridContentWidth(el));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
    // graphMode — 그래프에 있는 동안엔 격자가 없어(el 없음) 1칸이 된다. 돌아온 새 격자를 다시 재야 한다(Jay 11-27 — 카드 한 장이 한 줄을 다 차지했다)
  }, [scale, isList, files.length, showFolders, masonryOn, graphMode]);
  // 썸네일이 뜨면 그림 비율을 잰다(Masonry 만 — 어셋 파일에는 비율 정보가 없다). 여러 장이 떠도 한 프레임에 한 번 다시 짠다.
  const [ratioVersion, setRatioVersion] = useState(0);
  useEffect(() => {
    const el = gridRef.current;
    if (!masonryOn || !el) return;
    let frame = 0;
    const take = (media: EventTarget | null) => {
      const [w, h] = media instanceof HTMLImageElement ? [media.naturalWidth, media.naturalHeight]
        : media instanceof HTMLVideoElement ? [media.videoWidth, media.videoHeight] : [0, 0];
      const idx = w && h ? Number((media as Element).closest(".asset-cell")?.getAttribute("data-idx")) : NaN;
      const file = Number.isInteger(idx) ? files[idx] : undefined;
      if (!file) return;
      const key = `${project}|${file.path}`;
      if (Math.abs((measuredAssetRatios.get(key) ?? 0) - w / h) < 0.01) return;
      measuredAssetRatios.set(key, w / h);
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; setRatioVersion((v) => v + 1); });
    };
    const onLoad = (e: Event) => take(e.target);
    el.querySelectorAll("img, video").forEach(take); // 이 효과보다 먼저 뜬 것(캐시)
    el.addEventListener("load", onLoad, true); // load·loadedmetadata 는 올라오지 않는다 — 잡기 단계로
    el.addEventListener("loadedmetadata", onLoad, true);
    return () => {
      el.removeEventListener("load", onLoad, true);
      el.removeEventListener("loadedmetadata", onLoad, true);
      cancelAnimationFrame(frame);
    };
  }, [masonryOn, files, project, graphMode]); // graphMode — 그래프에서 돌아온 새 격자에 다시 붙인다(위 칸 수 재기와 같은 이유)
  const masonryRowHeight = Math.round(MASONRY_ROW_HEIGHT * scale);
  const rowModel = useMemo(
    () => buildAssetRows(files, isList ? 1 : columns, groupByDate,
      masonryOn && contentWidth > 0 ? {
        width: contentWidth, targetHeight: masonryRowHeight, gap: MASONRY_GAP,
        // 오디오는 음표 칸(정사각) · 재기 전 1 · 9:16~4 로 묶는다(더 좁은 그림은 칸 안에 전체 — renderAssetCell)
        ratioOf: (file) => file.type === "audio" ? 1 : masonryCellRatio(measuredAssetRatios.get(`${project}|${file.path}`) ?? 1),
      } : undefined),
    // ratioVersion = 잰 비율이 늘었다(모듈 값)
    [files, isList, columns, groupByDate, masonryOn, contentWidth, masonryRowHeight, project, ratioVersion],
  );

  useAssetSelectionPersistence({
    activeColors,
    activeTags,
    commentOnly,
    dir,
    files,
    groupByDate,
    project,
    query,
    selected,
    setFocusIdx,
    setSelected,
    sortDir,
    sortField,
    sourceOnly,
    typeFilter,
  });

  const onDragMove = useCallback((e: MouseEvent) => {
    const d = dragRef.current;
    if (!d) return;
    if (!d.moved && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 5) return;
    d.moved = true;
    // 카드 위에서 시작한 드래그는 마퀴를 만들지 않고 현재 선택을 그대로 유지(이동 기능 없음).
    // → 빈 공간에서 시작한 드래그만 러버밴드 선택. moved=true 라 mouseup 시 클릭선택도 안 함.
    if (d.onCell) return;
    const grid = gridRef.current;
    if (!grid) return;
    const { rect, b } = computeMarquee(grid, d, e);
    setMarquee(rect);
    const live = filesRef.current;
    const base = d.additive || d.range ? live.flatMap((file, idx) => (d.basePaths.has(file.path) ? [idx] : [])) : [];
    const hits = marqueeHits<number>(grid, ".asset-cell", b, base, (el) => Number(el.dataset.idx));
    d.hitPaths = [...hits].map((idx) => live[idx]?.path).filter((path): path is string => !!path);
    setSelected(hits);
  }, []);

  // 누른 파일 고르기 — 고르지 않은 파일은 누를 때(onGridMouseDown), 이미 고른 파일은 움직이지 않고 뗄 때(onDragUp) 부른다. 만든 선택을 돌려준다.
  const pickCell = useCallback((d: NonNullable<typeof dragRef.current>): Set<number> | undefined => {
    const cellIdx = indexOfPath(filesRef.current, d.cellPath);
    const anchor = indexOfPath(filesRef.current, d.anchorPath);
    if (cellIdx < 0) return; // 누른 파일이 그사이 목록에서 사라졌다 — 그 자리에 온 다른 파일을 고르지 않는다
    if (d.range && anchor >= 0) {
      // Shift-클릭 = 앵커~클릭 사이 전부 선택(앵커 유지 → 연속 Shift-클릭으로 범위 조정).
      const lo = Math.min(anchor, cellIdx), hi = Math.max(anchor, cellIdx);
      const r = new Set<number>();
      for (let i = lo; i <= hi; i++) r.add(i);
      setSelected(r);
      return r;
    }
    if (d.additive) {
      setFocusIdx(cellIdx);
      const n = new Set(selectedRef.current);
      if (n.has(cellIdx)) n.delete(cellIdx);
      else n.add(cellIdx);
      setSelected(n);
      return n;
    }
    setFocusIdx(cellIdx);
    const one = new Set([cellIdx]);
    setSelected(one);
    return one;
  }, []);

  const onDragUp = useCallback((e?: Event) => {
    const d = dragRef.current;
    dragRef.current = null;
    removeWindowMouseDrag(onDragMove, onDragUp);
    setMarquee(null);
    // 놓친 끌기(창을 떠남·단추를 뗀 채 온 움직임 — lib/windowDrag)는 정리만 한다 — 누른 채 Alt+Tab 한 것이 클릭으로 확정되지 않게
    if (!d) return;
    // 끌어 고른 뒤의 초점은 고른 것 중 목록의 마지막 파일이다(컷 카드·라이브러리 격자와 같은 규칙 — 조작 규칙 45). 그대로 두면 초점이
    //  끌기 전에 누른 파일에 남아, Enter 가 고르지 않은 그 파일을 열고 Shift 클릭이 거기서 범위를 잡았다. 아무것도 안 걸렸으면 초점도 없다.
    //  놓친 끌기(창을 떠남)에서도 맞춘다 — 선택은 끄는 동안 이미 바뀌어 있다. 번호는 **지금 목록**에서 다시 찾는다.
    if (d.hitPaths) {
      const picked = new Set(d.hitPaths);
      setFocusIdx(filesRef.current.reduce((last, file, idx) => (picked.has(file.path) ? idx : last), -1));
    }
    if (dragLost(e)) {
      // 놓친 끝·Esc 는 클릭이 아니다 — 누를 때 고른 것을 누르기 전으로 되돌린다(번호는 지금 목록에서 다시 찾는다). 지금 선택이 그 누름이
      //  만든 것 그대로일 때만 — 누르는 사이 Ctrl+A·방향키로 바꾼 선택은 덮지 않는다(Codex 검토 2 R1).
      const now = new Set([...selectedRef.current].map((idx) => filesRef.current[idx]?.path));
      if (d.applied && d.madePaths && d.madePaths.length === now.size && d.madePaths.every((path) => now.has(path))) {
        setSelected(new Set(filesRef.current.flatMap((file, idx) => (d.basePaths.has(file.path) ? [idx] : []))));
        setFocusIdx(indexOfPath(filesRef.current, d.anchorPath));
      }
      return;
    }
    if (!d.moved) {
      // 드래그 없이 클릭만 → 선택 처리(누를 때 이미 고른 파일은 그대로)
      if (d.onCell) {
        if (!d.applied) pickCell(d);
      } else if (!d.additive && !d.range) {
        // 빈 공간 클릭 → 선택 + 포커스 링 모두 해제(생성탭과 동일)
        setFocusIdx(-1);
        setSelected(new Set());
      }
    }
  }, [onDragMove, pickCell]);

  // 최신 선택/프로젝트를 ref 로 — exportDrag 를 안정 참조로 유지(React.memo 동작 보존).
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const projectRef = useRef(project);
  projectRef.current = project;

  // 네이티브 파일 드래그(OS/외부로 내보내기) 시작:
  //  · 진행 중이던 선택 드래그(마퀴)만 정리(선택 상태는 유지)
  //  · 고른 카드에서 시작하면 선택 전체를 Windows 원본 파일 목록으로 전달한다.
  const [nativeDragAvailable, setNativeDragAvailable] = useState(false);
  const cancelNativeDragRef = useRef<(() => void) | null>(null);
  useEffect(() => () => {
    cancelNativeDragRef.current?.();
    cancelNativeDragRef.current = null;
  }, []);
  useEffect(() => {
    if (!nativeDragBrowserSupported()) return;
    let alive = true;
    void api.nativeAssetDragCapabilities()
      .then((result) => { if (alive) setNativeDragAvailable(result.supported); })
      .catch(() => { /* old/non-local hubs keep internal HTML dragging */ });
    return () => { alive = false; };
  }, []);

  const exportDrag = useCallback((path: string, event: React.DragEvent) => {
    dragRef.current = null;
    removeWindowMouseDrag(onDragMove, onDragUp);
    setMarquee(null);

    const proj = projectRef.current;
    const { items, multi } = assetDragItemsForPath({
      project: proj,
      files: filesRef.current,
      selected: selectedRef.current,
      path,
    });
    if (nativeDragAvailable) {
      const cancel = startNativeAssetDrag(event, proj, items);
      if (cancel) cancelNativeDragRef.current = cancel;
      return;
    }
    const dt = event.dataTransfer;
    if (multi) {
      flashMsg("이 허브에서는 앱 내부 다중 드래그만 지원합니다. 외부 첨부는 원본 복사(📋) 후 붙여넣기를 사용해주세요.");
    } else {
      const file = filesRef.current.find((f) => f.path === path);
      const name = file?.name || path.split("/").pop() || path;
      // ★단일 이미지는 dataTransfer 를 건드리지 않는다 — img 가 draggable 이라 크롬이 '네이티브
      //  이미지 드래그'로 로컬 이미지를 직접 실어 외부 웹앱(클로드 대화창)이 파일로 받는다. 여기서
      //  DownloadURL/html 을 setData 하면 그 네이티브 이미지가 깨져 대화창이 아무것도 못 받는다.
      //  (아래 커스텀 타입 DRAG_TYPES.asset 은 내부 캔버스/트레이 감지용 '플래그'라 native 와 공존.)
      //  영상·오디오는 네이티브 이미지가 없으므로 기존대로 DownloadURL/URL 을 심는다.
      if (file?.type !== "image") setSingleFileDrag(dt, proj, path, name);
    }
    // 본창 프롬프트 레퍼런스 트레이로 드래그(같은 오리진 팝업↔본창)에서 읽을 커스텀 타입.
    // 다중선택에 포함되면 선택 전체를(그리드 순서 보존), 아니면 그 파일 하나만 배열로 싣는다 →
    // 트레이가 한 번에 여러 개를 번호순으로 추가한다.
    const payload = JSON.stringify(items);
    // dataTransfer 커스텀 타입은 '드롭 허용 플래그'로만 둔다 — 일부 브라우저가 팝업↔본창
    // 크로스윈도우 드래그에서 커스텀 배열을 한 건만 전달하는 문제가 있어, 전체 선택은 같은 오리진이
    // 공유하는 localStorage 로 넘긴다(본창 드롭이 이 키를 우선 읽는다). dragstart 마다 덮어써 항상 최신.
    dt.setData(DRAG_TYPES.asset, payload);
    try {
      saveString(STORAGE_KEYS.assetsDrag, payload);
    } catch {
      /* localStorage 불가 시 dataTransfer 폴백 */
    }
  }, [onDragMove, onDragUp, nativeDragAvailable]);

  // 복사: 선택한 원본 미디어(이미지·영상·오디오) 파일들을 OS 클립보드(파일 목록)에 올린다 → 대화창에서
  //  Ctrl+V 로 한 번에. (브라우저 클립보드는 이미지 1장 한계 → 로컬 백엔드가 CF_HDROP 을 채운다.
  //  단건이면 그 파일 하나, 다중선택이면 선택 전체를 올린다 — assetDragItemsForPath 가 선택-인지 처리.)
  const copyFilesToClipboard = useCallback(
    (path: string) =>
      copyAssetFiles(
        { project: projectRef.current, files: filesRef.current, selected: selectedRef.current, path },
        api.clipboardCopyFiles,
      ),
    [],
  );

  // 그래프 카드에서 격자와 같은 것(Jay 11-27) — 판 밖으로 끌기 = 같은 원본 끌기(고른 것·폴더 빼기는 그래프가 정해 넘긴다) · 우클릭 원본 복사·정보
  const exportGraphDrag = useCallback((items: SpotlightAssetDragItem[]) => {
    const cancel = beginNativeAssetDrag(projectRef.current, items);
    if (cancel) cancelNativeDragRef.current = cancel;
  }, []);
  const copyGraphFiles = useCallback((paths: string[]) => {
    void api.clipboardCopyFiles(projectRef.current, paths)
      .then(({ count }) => flashMsg(count < paths.length
        ? `${paths.length}개 중 ${count}개만 복사했습니다 — 한 번에 올릴 수 있는 수를 넘었거나, 올릴 수 없는 파일이 섞였습니다.`
        : `원본 ${count}개를 복사했습니다 — 붙일 곳에서 Ctrl+V`))
      .catch((err) => flashMsg(`클립보드 복사 실패: ${err?.message || err}`));
  }, []);
  const graphInfo = useCallback((node: AssetNode, x: number, y: number) =>
    onInfo({ kind: "file", project: projectRef.current, node, meta: metaRef.current[node.path], x, y }), [onInfo]);
  const openFileMenu = useCallback((node: AssetNode, x: number, y: number) => setFileMenu({ node, paths: [node.path], x, y }), []);

  const onAssetsImported = useCallback((targetProject: string) => refreshProjectData(targetProject, true), [refreshProjectData]);
  const {
    dropActive,
    importing,
    localImports,
    importFiles,
    importGenerations,
    controlDestinations,
    onZoneDragEnter,
    onZoneDragLeave,
    onZoneDragOver,
    onZoneDrop,
  } = useAssetDropImport({
    dir,
    project,
    workspaceId,
    onImported: onAssetsImported,
  });

  const onGridMouseDown = (e: React.MouseEvent) => {
    if (e.button === 1) {
      e.preventDefault(); // 미들클릭 자동스크롤 방지(정보는 auxclick 에서)
      return;
    }
    if (e.button !== 0) return;
    // 오버레이 버튼·날짜 헤더(label/체크박스) 위에서는 마퀴 시작 안 함
    if ((e.target as HTMLElement).closest("button, label, input")) return;
    gridRef.current?.focus();
    const cellEl = (e.target as HTMLElement).closest(".asset-cell") as HTMLElement | null;
    const cellIdx = cellEl ? Number(cellEl.dataset.idx) : -1;
    const pathAt = (idx: number) => filesRef.current[idx]?.path ?? null;
    dragRef.current = {
      x: e.clientX,
      y: e.clientY,
      basePaths: new Set([...selected].map(pathAt).filter((path): path is string => path !== null)),
      additive: e.ctrlKey || e.metaKey, // Ctrl/Cmd = 개별 토글
      range: e.shiftKey, // Shift = 앵커~클릭 범위 선택
      anchorPath: pathAt(focusIdx), // mousedown 시점 앵커 캡처(stale 클로저 회피)
      moved: false,
      cellPath: pathAt(cellIdx),
      onCell: cellIdx >= 0,
    };
    addWindowMouseDrag(onDragMove, onDragUp);
    // 고르지 않은 파일은 누르는 순간 고른다 — 뗄 때만 고르면 빠르게 이어 누르는 동안 손이 움직여(5px 문턱·파일의 브라우저 끌기) 클릭이
    //  버려졌다(Jay 10-22). 이미 고른 파일은 뗄 때 정한다 — 누를 때 줄이면 여러 장 끌어 내보내기가 깨진다.
    if (cellIdx >= 0 && !selected.has(cellIdx)) {
      dragRef.current.applied = true;
      const made = pickCell(dragRef.current);
      dragRef.current.madePaths = made ? [...made].map(pathAt).filter((path): path is string => path !== null) : [];
    }
  };

  const onGridAux = (e: React.MouseEvent) => {
    if (e.button !== 1) return; // 미들클릭 = 파일 정보
    const cellEl = (e.target as HTMLElement).closest(".asset-cell") as HTMLElement | null;
    if (!cellEl) return;
    e.preventDefault();
    const f = filesRef.current[Number(cellEl.dataset.idx)];
    if (f) onInfo({ kind: "file", project, node: f, x: e.clientX, y: e.clientY });
  };

  const openPreview = useCallback(
    (f: AssetNode) => {
      // 셀과 같은 썸네일 폭 — 원본이 오는 동안 크게 보기가 셀이 이미 받은 썸네일을 자리 표시로 깐다(2026-11-10)
      const target = assetPreviewTarget(project, filesRef.current, f, assetCellThumbPx(scale, isList, masonryOn));
      if (target) { setLastViewed(`${project}|${f.path}`); onPreview(target); }
    },
    [project, onPreview, scale, isList, masonryOn],
  );

  const onGridDblClick = (e: React.MouseEvent) => {
    // 버튼(S·T·C 등)·입력 위 더블클릭은 그 요소의 몫 — 클릭 2번이 미리보기로 승격되면 안 된다.
    if ((e.target as HTMLElement).closest("button, input, a, [contenteditable]")) return;
    const cellEl = (e.target as HTMLElement).closest(".asset-cell") as HTMLElement | null;
    if (!cellEl) return;
    const f = filesRef.current[Number(cellEl.dataset.idx)];
    if (f) openPreview(f);
  };

  // 격자의 키 — 격자에 초점이 있을 때(onKeyDown)와 초점 잃은 키(useLooseKeys, 아래)가 같이 쓴다. 그래서 원래 이벤트를 받는다(워크스페이스 격자와 같다).
  const onGridKey = (e: KeyboardEvent) => {
    if (isTypingTarget(e.target)) return; // 인라인 입력 중엔 단축키 무시
    if (backgroundKeysBlocked()) return; // 위에 뜬 창·메뉴의 키(lib/keyGate)
    if (activationKeyOwned(e)) return; // Tab 으로 찾아간 카드 단추(S·T·C)의 Enter·Space 는 그 단추를 누르는 키
    if (!filesRef.current.length) return;
    // 길게 눌러 반복된 keydown — 반복이 뜻인 것은 방향키(이동)뿐이다. 나머지(Space 선택·s·r/g/b·d·Enter·#·c)는 토글·열기라 반복마다
    //  뒤집힌다: 기본 동작(Space 의 스크롤)만 막고 다시 하지 않는다(조작 규칙 38).
    if (e.repeat && !e.key.startsWith("Arrow")) {
      if (e.key === " ") e.preventDefault();
      return;
    }
    if (e.altKey && e.key.startsWith("Arrow")) return; // Alt+←/→ 는 브라우저의 뒤로/앞으로(생성물·컷 격자와 같다 — 56회차)
    if (e.key.startsWith("Arrow")) {
      e.preventDefault();
      const cur = focusIdx < 0 ? 0 : focusIdx;
      const nxt =
        focusIdx < 0
          ? 0
          : navigateGrid({ navGrid: rowModel.navGrid, posByGen: rowModel.posByIdx, navCenters: rowModel.navCenters }, cur, e.key);
      if (nxt == null) return;
      setFocusIdx(nxt);
      if (e.shiftKey) setSelected((prev) => new Set([...prev, cur, nxt]));
      else setSelected(new Set([nxt]));
      // 가상 스크롤: 대상 셀의 행으로 스크롤(예전 scrollIntoView 는 오프스크린이면 DOM 이 없어 무효).
      const pos = rowModel.posByIdx[nxt];
      if (pos) vRef.current?.scrollToIndex(rowModel.rowIndexOfNavRow[pos.navRow], { align: "nearest" });
    } else if (e.key === "Enter") {
      e.preventDefault();
      const f = filesRef.current[focusIdx];
      if (f) openPreview(f);
    } else if (e.key === "Escape") {
      if (isKeyHandled(e)) return; // 위에 떠 있던 창이 이미 쓴 Esc
      onDragUp(e); // Esc는 끌기만 취소한다. 선택과 뒤늦은 mouseup의 클릭 판정을 분리한다.
    } else if (e.key === " ") {
      e.preventDefault();
      if (focusIdx >= 0)
        setSelected((prev) => {
          const s = new Set(prev);
          if (s.has(focusIdx)) s.delete(focusIdx);
          else s.add(focusIdx);
          return s;
        });
    } else if ((e.key === "a" || e.key === "A") && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      setSelected(new Set(filesRef.current.map((_, i) => i)));
    } else if (!e.ctrlKey && !e.metaKey && !e.altKey) {
      const paths = selPaths();
      if (!paths.length) return;
      const k = e.key.toLowerCase();
      if (k === "s") { e.preventDefault(); sourceAssets(paths); }
      else if (e.key === "#") {
        e.preventDefault();
        startTagEdit(filesRef.current[focusIdx]?.path || paths[0]); // 포커스 카드에서 인라인 입력
      }
      else if (k === "c") { e.preventDefault(); openComments(filesRef.current[focusIdx]?.path || paths[0]); }
      else if (ASSET_COLOR_BY_KEY[k]) { e.preventDefault(); colorAssets(paths, ASSET_COLOR_BY_KEY[k]); }
      else if (k === "d") { e.preventDefault(); toggleDisabledAssets(paths); } // 비활성(회색) 토글
    }
  };

  // ── 메타 작업(선택 파일 대상): s=소스 #=태그 c=코멘트 r/g/b=컬러 ──
  const {
    selPaths,
    reconcile,
    colorAssets,
    sourceAssets,
    toggleSource,
    removeAssetTag,
    setAssetTagsReplace,
    bulkTagAdd,
    bulkTagRemove,
    deleteTag,
    restoreEpoch,
  } = useAssetMetaActions({
    project,
    filesRef,
    metaRef,
    selected,
    activeTags,
    setMeta,
    onMetaSave,
    setActiveTags,
    reloadMeta,
    ready: metaReady,
  });

  const { selectActiveTag, toggleColor, toggleTagPanel } = useAssetFilterActions({
    setActiveColors,
    setActiveTags,
    setTagPanelOpen,
    tagPanelOpen,
  });

  // 코멘트 창에 보내지 않은 글이 있으면 다른 파일·프로젝트로 가기 전에 묻는다(Jay 결정 5A) — 창은 파일마다 다시 그려져, 묻지 않고
  //  옮기면 쓰던 글이 사라졌다(65회차 실측). 창 닫기·새로 고침은 6A(holdUnload)가 묻는다.
  const commentUnsentRef = useRef(false);
  const onCommentUnsent = useCallback((unsent: boolean) => { commentUnsentRef.current = unsent; }, []);
  // 탭 번호는 넣지 않는다 — 목록만 새로 와도(연결 해제) 새로 매겨져 답이 버려진다. 창이 떠 있는 동안 탭은 바꿀 수 없다
  const ask = useScopedConfirm(place, project, commentPath, dir);
  const canLeaveComment = async () => !commentUnsentRef.current || ask(
    t("보내지 않은 코멘트가 있습니다 — '{name}' 에 쓰던 글이 사라집니다. 버리고 옮길까요?").replace("{name}", commentPath?.split("/").pop() || ""),
    { confirmLabel: "버리고 이동" },
  );
  canLeaveCommentRef.current = canLeaveComment; // 프로젝트 목록 조회(위 useAssetProjectData)가 저절로 옮기기 전에도 같은 물음
  const { openComments, refreshComments, sendComment, editComment, delComment } = useAssetCommentActions({
    project, workspaceId,
    commentPath,
    setCommentPath,
    setComments,
    reconcile,
    canLeaveComment,
  });
  // 코멘트 그림(설계 어셋코멘트그림 §4) — 작은 창의 [편집] 은 허브 표식 + (중계 중이면) 서버 표식이 있고 이미지·영상이며 문맥이 준비됐을 때만.
  //  누르면 쓰던 글을 넘기고 그림 창을 연다. 닫으면 떠 있던 작은 창으로 돌아와 목록을 새로 읽는다.
  const drawSupported = useAssetDrawingSupport(writeContext, commentPath); // 작은 창을 열 때마다 다시 확인(그사이 서버 업데이트)
  const [drawFor, setDrawFor] = useState<{ path: string; text: string } | null>(null);
  const commentNode = commentPath ? files.find((f) => f.path === commentPath) ?? null : null;
  const commentKind = commentNode?.type === "image" || commentNode?.type === "video" ? commentNode.type : null;
  const canDraw = drawSupported && !!writeContext && !!commentKind;
  useLayoutEffect(() => setDrawFor(null), [project]);
  // 지난 그림을 누르면 크게 보기에서 겹쳐 본다 — 그 파일을 보고 있는 크게 보기가 받고, 없으면 그 파일의 크게 보기를 그림과 함께 연다
  const openAssetDrawing = (view: CommentDrawingView) => {
    const current = assetDrawingForProject(view, project, aliases);
    if (!current || openDrawingInPreview(current)) return;
    const assetPath = current.target.path;
    const f = filesRef.current.find((x) => x.path === assetPath);
    const target = f && assetPreviewTarget(project, filesRef.current, f, assetCellThumbPx(scale, isList, masonryOn));
    if (target) onPreview({ ...target, drawing: current });
  };
  useAssetBroadcastSync({
    project,
    aliases,
    refreshProjectData: async (...args) => { await refreshProjectData(...args); },
    refreshTree: async (...args) => { await reloadTree(...args); },
    reloadProjects,
    refreshComments,
  });
  // 격자 밖(사이드바 여백·툴바 줄)에서 시작한 드래그도 선택으로 — 생성 탭과 같은 규칙.
  useOutsideDragSelect(".assets-grid-wrap", (e) => {
    e.preventDefault(); // 글자 선택·네이티브 드래그 방지(격자 안 경로는 자체 처리)
    onGridMouseDown(e as unknown as React.MouseEvent);
  }, !showFolders && !graphMode);

  // onLeave = 떠나기로 정해진 순간, 이동과 같은 갱신에 넣을 것(온 길·나온 카드). 이동을 기다린 뒤에 적으면 새 폴더가 먼저 그려져 표식이 빠진다.
  const enterFolder = useCallback(async (path: string, onLeave?: () => void) => {
    if (!await canLeaveCommentRef.current()) return false;
    onLeave?.();
    setCommentPath(null); setTagEditPath(null); setDir(path); // 검색어는 남긴다 — 옮긴 폴더 안에서 같은 값을 찾는다(Jay 12-04)
    return true;
  }, []);

  // 어셋 그래프 퀵마크(Jay 12-02, docs/status/캔버스_퀵마크_2026-12-02.md) — 프로젝트마다 번호 5개. 다른 폴더 번호면 그 폴더로 들어가고 새 그래프가 그 화면으로
  //  시작한다. 미리 그 폴더의 기록을 고쳐 쓰지 않고 일회성 요청으로 들고 있다가 실제로 들어갔을 때만 쓴다(못 떠나면 버림 — Codex 3차).
  const quickmarkScope = `graph:${JSON.stringify([myId, workspaceId ?? "", project])}`;
  const [graphQuickmark, setGraphQuickmark] = useState<{ seq: number; from: string; place: string; folders: boolean; n: number; center: QuickmarkCenter; sub?: string } | null>(null);
  const graphQuickmarkSeq = useRef(0);
  const onGraphQuickmarkFolder = async (n: number, mark: Quickmark): Promise<"moved" | "missing" | "refused"> => {
    if (!folderExists(displayTree, mark.at)) return "missing";
    const request = { seq: ++graphQuickmarkSeq.current, from: place, place: JSON.stringify([myId, workspaceId ?? "", project, mark.at]),
      folders: showFolders, n, center: mark, sub: mark.at.split("/").pop() || project };
    return await enterFolder(mark.at, () => setGraphQuickmark(request)) ? "moved" : "refused";
  };
  // 들어간 자리에서 그래프를 켜고 모음/전체는 떠날 때 값으로 — 그 자리에 적힌 보기가 앞서면 격자로 열리거나 카드 종류가 바뀐다(Codex 3차).
  //  칠하기 전에 맞춘다(격자가 한 번 번쩍이지 않게). 다른 자리로 또 옮겨 가면 요청은 끝난 것이다.
  useLayoutEffect(() => {
    const request = graphQuickmark;
    if (!request) return;
    if (request.place !== place) {
      if (place !== request.from) setGraphQuickmark(null);
      return;
    }
    if (!graphView) setGraphView(true);
    setFolderMode(request.folders);
    setFolderModePath(`${project}|${dir}`);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [place, graphQuickmark]);

  useEffect(() => {
    const onBackspace = (e: KeyboardEvent) => {
      if (e.key !== "Backspace" || e.defaultPrevented || isKeyHandled(e)
        || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.repeat || e.isComposing
        || isTypingTarget(e.target) || backgroundKeysBlocked() || !dir || folderPeek) return;
      e.preventDefault();
      const parts = dir.replace(/\\/g, "/").split("/").filter(Boolean);
      const up = parts.slice(0, -1).join("/");
      void enterFolder(up, () => setBackTo({ key: `${project}|${up}`, path: parts.join("/") }));
    };
    // 폴더 카드가 사라져 초점이 BODY에 남거나 빈 폴더여도 같은 이동 키를 받는다.
    window.addEventListener("keydown", onBackspace);
    return () => window.removeEventListener("keydown", onBackspace);
  }, [dir, enterFolder, project, folderPeek]);

  // I(안으로)·U(밖으로)(Jay 12-04 시안 ⑱ 추천 기본값) — I = 폴더 보기에서 고른 폴더 카드 안으로(고른 카드는 그 격자가 쥔다 → onIn) ·
  //  '전체'에서 고른 파일 하나가 하위 폴더 것이면 그 폴더로(그 파일 고른 채). 그 파일의 폴더를 이미 보고 있으면 아무 일 없음(맨 안쪽).
  //  U = I 로 온 자리면 직전 폴더(나온 카드·파일을 고른 채) · 아니면 위 폴더(지나온 카드 고름 — Backspace 와 같다) · 맨 위 한 층(assets)이면
  //  아무 일 없음. 쌓아 둔 I 는 자리 열쇠로 맞춰 보고, 다른 길(트리·Backspace·탭)로 옮겨 온 자리에서 U 를 누르면 버린다.
  //  고르기: 폴더 보기면 backTo(새 격자가 고른 채 선다), 파일 격자면 filePick(아래 효과가 번호로 고르고 보이게).
  const inOutStack = useRef<{ to: string; back: string; pick: string }[]>([]);
  const inOutPend = useRef<{ from: string; to: string } | null>(null); // I·U 로 옮기는 중(아직 그 자리에 닿지 않음)
  // 쌓아 둔 I 는 I·U 로 닿은 자리에 머무는 동안만 산다 — 다른 길(트리·Backspace·탭·그래프)로 자리가 바뀌면 버린다. 트리로 다른 데 갔다가 I 로
  //  왔던 폴더에 다시 와도 U 는 위 폴더다(Codex 묶음 리뷰 10 [2] — 전엔 옛 출발지로 건너뛰었다).
  useEffect(() => {
    const pend = inOutPend.current;
    inOutPend.current = null;
    if (pend?.to === folderGridKey) return;
    const top = inOutStack.current[inOutStack.current.length - 1];
    if (top && top.to !== folderGridKey) inOutStack.current = [];
  }, [folderGridKey]);
  const [filePick, setFilePick] = useState<{ key: string; from: string; path: string } | null>(null);
  const moveTo = (path: string, pick: string | null, onLeave?: () => void) => {
    const key = `${project}|${path}`;
    void enterFolder(path, () => {
      if (pick) {
        setBackTo({ key, path: pick });
        setFilePick({ key, from: folderGridKey, path: pick });
      }
      onLeave?.();
    });
  };
  const enterFolderIn = (path: string) => moveTo(path, null, () => {
    inOutStack.current.push({ to: `${project}|${path}`, back: dir, pick: path });
    inOutPend.current = { from: folderGridKey, to: `${project}|${path}` };
  });
  const inOutKeyRef = useRef<(e: KeyboardEvent) => void>(() => {});
  inOutKeyRef.current = (e) => {
    const way = folderPeek || graphMode || isResolveLibraryRoot ? null : inOutKey(e);
    if (!way) return;
    const here = folderGridKey;
    const cur = placeDir;
    if (way === "in") {
      if (showFolders) return; // 폴더 보기의 I 는 격자 몫(onIn)
      const [idx] = selected.size === 1 ? [...selected] : [];
      const file = idx === undefined ? undefined : files[idx];
      if (!file) return;
      const parent = file.path.replace(/\\/g, "/").split("/").slice(0, -1).join("/");
      if (parent === cur) return; // 맨 안쪽(추천 2)
      e.preventDefault();
      markKeyHandled(e);
      moveTo(parent, file.path, () => {
        inOutStack.current.push({ to: `${project}|${parent}`, back: dir, pick: file.path });
        inOutPend.current = { from: here, to: `${project}|${parent}` };
      });
      return;
    }
    const top = inOutStack.current[inOutStack.current.length - 1];
    if (top && top.to === here) {
      e.preventDefault();
      markKeyHandled(e);
      moveTo(top.back, top.pick, () => {
        inOutStack.current.pop();
        inOutPend.current = { from: here, to: `${project}|${top.back}` };
      });
      return;
    }
    inOutStack.current = [];
    const parts = cur.split("/").filter(Boolean);
    if (parts.length <= 1) return; // 맨 위 한 층(추천 4 — 어셋 = assets 까지)
    e.preventDefault();
    markKeyHandled(e);
    moveTo(parts.slice(0, -1).join("/"), cur);
  };
  // 붙잡기(capture) — 격자의 초점 잃은 키 처리(useLooseKeys)가 받은 키를 모두 '처리됨'으로 적기 전에 본다.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => inOutKeyRef.current(e);
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  useEffect(() => {
    if (!filePick) return;
    if (filePick.key !== folderGridKey) {
      if (folderGridKey !== filePick.from) setFilePick(null); // 다른 자리로 가 버렸다
      return;
    }
    setFilePick(null);
    if (showFolders || graphMode) return; // 폴더 보기는 backTo 가 골랐다
    const idx = files.findIndex((file) => file.path === filePick.path);
    if (idx < 0) return;
    setSelected(new Set([idx]));
    setFocusIdx(idx);
    const pos = rowModel.posByIdx[idx];
    if (pos) requestAnimationFrame(() => vRef.current?.scrollToIndex(rowModel.rowIndexOfNavRow[pos.navRow], { align: "center" }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filePick, folderGridKey]);

  // 초점 잃은 키(BODY·툴바 단추)도 파일 격자가 받는다(Jay 10-22 — 워크스페이스·공유처럼). 받은 키는 '처리됨'으로 표시되므로 거르는 것이 중요하다:
  //  같은 ref 를 폴더 보기(AssetFolderGrid — 자기 키 처리)도 쓰므로 파일 격자일 때만, Backspace 는 위의 window 처리(상위 폴더로) 몫이라 뺀다.
  useLooseKeys(gridRef, onGridKey, (e) => assetGridTakesKey(e) && !!gridRef.current?.classList.contains("assets-virtual"));

  const gridHandlers = {
    ref: gridRef,
    tabIndex: 0,
    onMouseDown: onGridMouseDown,
    onAuxClick: onGridAux,
    onDoubleClick: onGridDblClick,
    onKeyDown: (e: React.KeyboardEvent) => onGridKey(e.nativeEvent),
    onContextMenu: (e: React.MouseEvent) => { // 우클릭 = 파일 메뉴 — 파일은 더 들어갈 곳이 없다(Jay 12-14 시안 deepest_menu_v1)
      if (isTypingTarget(e.target)) return; // 셀 안 글 쓰는 칸(태그·코멘트)은 기본 메뉴(붙여넣기) 그대로(Codex 묶음 리뷰 10 [5])
      const cellEl = (e.target as HTMLElement).closest(".asset-cell") as HTMLElement | null;
      const f = cellEl ? filesRef.current[Number(cellEl.dataset.idx)] : undefined;
      if (!f) return;
      e.preventDefault();
      const { items } = assetDragItemsForPath({ project: projectRef.current, files: filesRef.current, selected: selectedRef.current, path: f.path });
      setFileMenu({ node: f, paths: items.map((item) => item.path), x: e.clientX, y: e.clientY });
    },
  };

  // 셀에 넘기는 핸들러를 안정 참조로 고정(React.memo 가 변화 없는 셀을 건너뛰게).
  // ref 로 항상 최신 클로저를 가리켜 stale selection/meta(특히 다중선택 태그)를 방지.
  const cellOpsRef = useRef({ toggleSource, openComments, setAssetTagsReplace, bulkTagAdd, bulkTagRemove, removeAssetTag });
  cellOpsRef.current = { toggleSource, openComments, setAssetTagsReplace, bulkTagAdd, bulkTagRemove, removeAssetTag };
  const cellOnS = useCallback((p: string) => cellOpsRef.current.toggleSource(p), []);
  const cellOnT = startTagEdit; // 카드 T 클릭 = 인라인 태그 편집(키보드 #와 동일)
  const cellOnC = useCallback((p: string) => cellOpsRef.current.openComments(p), []);
  const cellOnTagsReplace = useCallback(
    (p: string, tags: string[], previous: string[]) => cellOpsRef.current.setAssetTagsReplace(p, tags, previous),
    [],
  );
  const cellOnBulkTagAdd = useCallback(
    (p: string, names: string[]) => cellOpsRef.current.bulkTagAdd(p, names),
    [],
  );
  const cellOnBulkTagRemove = useCallback(
    (p: string, names: string[]) => cellOpsRef.current.bulkTagRemove(p, names),
    [],
  );
  // 태그모드 종료 시 그리드로 포커스 복원 — 안 그러면 사라진 input 에 포커스가 남아 바로 이어지는
  // r/g/b(컬러)·s 등 단축키가 그리드 keydown 에 안 들어간다(재선택해야 먹던 버그).
  //  초점이 **갈 곳을 잃었을 때만**(BODY) 돌려받는다 — 태그 입력을 다른 입력칸(검색 등)을 눌러 끝냈으면 그 초점을 둔다. 무조건 가져오면
  //  검색칸에 치려던 글자가 격자로 가 r·g·b 가 고른 파일의 색을 바꾼다(Codex 검토 — 생성물 격자 ThumbnailGrid 와 같은 구분).
  const cellOnTagCancel = useCallback(() => {
    setTagEditPath(null);
    requestAnimationFrame(() => {
      const lost = !document.activeElement || document.activeElement === document.body;
      if (lost) gridRef.current?.focus({ preventScroll: true });
    });
  }, []);

  // 그리드/리스트가 공유하는 셀 목록(중복 제거). layout 한 값으로 둘 중 하나만 렌더된다.
  // 다중선택 태그 편집 활성(편집 카드가 선택에 포함 + 2개 이상) — 선택된 비포커스 카드에 스트립 표시.
  const tagEditingMulti = tagEditPath != null && selected.size > 1 && selPaths().includes(tagEditPath);
  // 카드 셀은 virtua 가 렌더하는 '보이는 행' 안에서만 생성한다(오프스크린은 마운트 안 됨=메모리 절감).
  const renderAssetCell = (idx: number, boxW?: number, boxH?: number) => {
    const f = files[idx];
    if (!f) return null;
    // Masonry 칸(9:16)보다 좁은 그림 · 한 장짜리 줄에서 줄 폭까지로 줄인 칸은 그 칸만 전체 보기 — 잘리지 않게(Jay 12-10 안 B · Codex 12-10)
    const ratio = measuredAssetRatios.get(`${project}|${f.path}`) ?? 1;
    const inside = boxW !== undefined && boxH !== undefined && f.type !== "audio"
      && (masonryNeedsContain(ratio) || masonryCellCropped(boxW, boxH, masonryCellRatio(ratio)));
    return (
      <AssetCell
        key={f.path}
        boxW={boxW}
        boxH={boxH}
        project={project}
        node={f}
        folderLabel={assetFolderLabel(f.path, dir)}
        idx={idx}
        layout={layout}
        scale={scale}
        fit={inside ? "contain" : fit}
        selected={selected.has(idx)}
        focused={focusIdx === idx}
        lastViewed={lastViewed === `${project}|${f.path}`}
        deactivated={disabledAssets.has(f.path)}
        selectedCount={selected.has(idx) && selected.size > 1 ? selected.size : 1}
        tagEditing={tagEditingMulti}
        meta={meta[f.path] || EMPTY_ASSET_META}
        editingTag={tagEditPath === f.path}
        tagResetSignal={tagEditPath === f.path ? restoreEpoch : undefined} // 편집 중인 칸에만 — 다른 칸은 다시 그리지 않는다
        onS={cellOnS}
        onT={cellOnT}
        onC={cellOnC}
        onTagsReplace={cellOnTagsReplace}
        onBulkTagAdd={cellOnBulkTagAdd}
        onBulkTagRemove={cellOnBulkTagRemove}
        onTagCancel={cellOnTagCancel}
        onInfo={onInfo}
        onExportDrag={exportDrag}
        onCopyFiles={copyFilesToClipboard}
      />
    );
  };
  // 크게 보기 Ctrl 카드 단추(Jay 2026-11-05 시안 ⑪) — 이 화면이 연 어셋이면 그 칸을 크게 보기 위에 겹쳐 그린다. 렌더마다 다시 등록해
  //  칸의 상태(소스·태그)가 따라간다. C·정보는 크게 보기를 둔 채 그 위에 뜬다(CommentPanel·InfoPopup over-preview — 11-09 Jay).
  //  태그 입력은 크게 보기의 것이다(격자 칸의 tagEditPath 와 따로 — 같으면 두 칸에 입력이 같이 열려 둘 다 닫혔다).
  //  shortcut: 같은 프로젝트를 연 어셋 화면이 둘 떠 있으면 나중에 그린 것이 칸을 그린다 — 둘을 함께 쓰게 되면 화면별로 가른다.
  useEffect(() => registerAssetPreviewCard((item, box, tagging, onTagging) => {
    const idx = item.assetPath ? files.findIndex((f) => f.path === item.assetPath) : -1;
    const cell = idx >= 0 && item.url === assetFileUrl(project, files[idx].path) ? renderAssetCell(idx, box.width, box.height) : null;
    return cell && cloneElement(cell, {
      layout: "grid", selected: false, focused: false, lastViewed: false,
      editingTag: tagging,
      onT: () => (metaReadyRef.current ? onTagging(true) : flashMsg(ASSET_META_NOT_READY)), // 격자의 startTagEdit 와 같은 조건
      onTagCancel: () => onTagging(false),
    });
  }, (item) => {
    // 크게 보기 어셋 c 키 = Ctrl 카드 C 와 같은 작은 코멘트 창(이 화면이 연 그 파일일 때만)
    const f = item.assetPath ? files.find((x) => x.path === item.assetPath) : undefined;
    if (!f || item.url !== assetFileUrl(project, f.path)) return false;
    cellOnC(f.path);
    return true;
  }));
  const marqueeEl = marquee && (
    <div
      className="assets-marquee"
      style={{ left: marquee.l, top: marquee.t, width: marquee.w, height: marquee.h }}
    />
  );

  // 날짜 헤더 체크박스 — 그 날짜의 모든 파일(인덱스)을 한 번에 선택/해제.
  const toggleDate = (idxs: number[], allSel: boolean) =>
    setSelected((prev) => toggleAssetDateSelection(prev, idxs, allSel));
  const renderDateHeader = (dayKey: string, label: string) => {
    const idxs = rowModel.dateGroups.get(dayKey)?.idxs ?? [];
    const allSel = idxs.length > 0 && idxs.every((idx) => selected.has(idx));
    return (
      <label className="gen-date-header" key={"h-" + dayKey}>
        <input type="checkbox" checked={allSel} onChange={() => toggleDate(idxs, allSel)} />
        <span className="gen-date-label">{label}</span>
        <span className="gen-date-count">{idxs.length}</span>
      </label>
    );
  };
  const renderVirtualRow = (row: AssetVirtualRow) => {
    if (row.type === "header") return renderDateHeader(row.dayKey, row.label);
    return (
      <div
        key={row.key}
        className={isList ? "asset-vrow-list" : row.widths ? "asset-vrow-masonry" : "asset-vrow-grid"}
        style={isList || row.widths ? undefined : { gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
      >
        {/* Masonry — 칸 = 그 줄 높이 × 그림 비율(lib/assetVirtualRows) */}
        {row.idxs.map((idx, index) => renderAssetCell(idx, row.widths?.[index], row.widths ? row.height : undefined))}
      </div>
    );
  };
  // 태그 인라인 편집 중인 셀의 행은 스크롤 밖이어도 마운트 유지(포커스·입력 보존) — 생성 그리드와 동일.
  const keepMounted = useMemo(() => {
    if (!tagEditPath) return undefined;
    const idx = files.findIndex((f) => f.path === tagEditPath);
    const navRow = idx >= 0 ? rowModel.posByIdx[idx]?.navRow : undefined;
    const rowIdx = navRow == null ? undefined : rowModel.rowIndexOfNavRow[navRow];
    return rowIdx == null ? undefined : [rowIdx];
  }, [tagEditPath, files, rowModel]);

  const fileMenuRows: CardMenuRow[] = [];
  if (fileMenu) {
    const { node, paths, x, y } = fileMenu;
    fileMenuRows.push({ key: "preview", label: t("크게 보기"), icon: CARD_MENU_ICON.open, run: () => openPreview(node) });
    fileMenuRows.push({ key: "info", label: t("정보"), icon: CARD_MENU_ICON.info, run: () => graphInfo(node, x, y) });
    fileMenuRows.push({ key: "copy", label: paths.length > 1 ? t("원본 복사 · {n}장").replace("{n}", String(paths.length)) : t("원본 복사"),
      icon: CARD_MENU_ICON.copy, kbd: t("붙이기 Ctrl+V"), run: () => copyGraphFiles(paths) });
    if (["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname)) fileMenuRows.push({ key: "reveal", label: t("원본 위치 열기"),
      icon: CARD_MENU_ICON.folder, run: () => { api.revealAsset(project, node.path).catch(reportSourceLocationError); } });
    fileMenuRows.push({ key: "download", label: t("다운로드"), icon: CARD_MENU_ICON.download, run: () => { void downloadOne(assetFileUrl(project, node.path), node.name); } });
    if (onResolveAssets) fileMenuRows.push({ key: "resolve", resolve: true, icon: CARD_MENU_ICON.resolve,
      label: paths.length > 1 ? t("다빈치로 보내기 · {n}장").replace("{n}", String(paths.length)) : t("다빈치로 보내기"),
      run: () => onResolveAssets(project, paths) });
  }

  return (
    // 우클릭 폴더 창이 떠 있는 동안 뒤 화면은 inert — 마우스는 창의 막이, Tab·초점 잃은 키는 이것이 막는다(메인 폴더 창과 같다)
    <div className="assets-view" {...(folderPeek ? { inert: "" } : {})}>
      {folderPeek && <AssetFolderPeek key={`${folderPeek.path}|${folderPeek.here ?? ""}`} project={project} path={folderPeek.path}
        files={peekFiles} here={folderPeek.here} scale={folderScale} fit={folderFit}
        lastViewedPath={lastViewed.startsWith(`${project}|`) ? lastViewed.slice(project.length + 1) : undefined}
        onPreview={openPreview} onFileMenu={openFileMenu} onClose={() => setFolderPeek(null)} />}
      {fileMenu && <CardMenu x={fileMenu.x} y={fileMenu.y}
        rows={fileMenuRows} onClose={() => setFileMenu(null)} onBlocked={flashMsg} />}
      <div className="assets-view-head">
        <button
          className="assets-title"
          title={t("어셋 폴더 등록")}
          onClick={() => setMountOpen(true)}
        >
          <FolderIcon width={20} height={16} tone={FOLDER_KIND_TONE[folderKind]} /> Assets
        </button>
        {/* 하단 crumb 바에서 올라온 경로 정보 — 타입 슬라이더와 자리 교환(Jay 요청).
            프로젝트 선택은 사이드바(폴더 트리 위)로, 건수는 하단 슬라이더 옆으로 이동.
            색 규칙은 프로젝트 select 와 동일: PM 연결=라임 · 직접 등록=파랑 · 찾을 수 없음=빨강 · 합본=회색. */}
        <div className={"assets-head-crumb " + folderKind}>
          {/* 경로 첫 자리 = 프로젝트 선택 드롭다운(사이드바에서 이동, Jay 요청) */}
          <select
            className={"assets-project " + folderKind}
            value={project}
            onChange={async (e) => {
              const next = e.target.value;
              if (!await canLeaveComment()) return; // 머무르면 선택 상자는 지금 프로젝트로 돌아간다(제어되는 값)
              setProject(next);
              wantDefaultDir.current = true; // 사용자가 프로젝트를 바꾸면 그 프로젝트의 assets 폴더로(없으면 맨 위)
              setDir("");
            }}
          >
            {projects.map((p) => (
              <option key={p} value={p} className={assetFolderKind(p, linkedProjects, missingProjects)}>
                {p}
              </option>
            ))}
            {/* 목록에 없는 지금 프로젝트(다른 팀 목록이 왔는데 쓰던 코멘트 때문에 머물렀다 — Jay 결정 5A) — 상자가 엉뚱한 이름을 보이지 않고,
                새 목록의 프로젝트를 고르면 바뀌게 그대로 둔다(Codex 5A 재검토) */}
            {project && !projects.includes(project) && <option value={project}>{project}</option>}
          </select>
          {searchActive ? (
            <span className="crumb-search">
              {activeTags.size
                ? [...activeTags].map((tag) => `#${tag}`).join(" ")
                : sourceOnly
                  ? "소스"
                  : activeColors.size
                    ? "컬러"
                    : query.trim().startsWith("#")
                      ? "태그"
                      : "이름"}{" "}
              필터{query.trim() && !query.trim().startsWith("#") ? `: ${query.trim()}` : ""}
            </span>
          ) : (
            breadcrumb.map((segment, index) => (
              <span key={index}>
                <span className="crumb-sep">/</span>
                <button onClick={() => setDir(breadcrumb.slice(0, index + 1).join("/"))}>
                  {segment}
                </button>
              </span>
            ))
          )}
        </div>
        {/* 현재 선택 폴더(및 하위) 안에서 파일명 검색 — 폴더 미선택이면 프로젝트 전체. 우측 상단 배치 */}
        <div className="assets-search" title="선택한 폴더 안에서 파일명 검색 (#로 시작하면 태그)">
          <span className="as-icon">⌕</span>
          <input
            value={query}
            placeholder="Search · Tag"
            onChange={(e) => setQuery(e.target.value)}
          />
          {query && (
            <button className="as-clear" title={t("지우기")} onClick={() => setQuery("")}>
              ✕
            </button>
          )}
        </div>
      </div>

      {mountOpen && (
        <MountManager
          onClose={() => setMountOpen(false)}
          onChanged={() => { reloadProjects(true); reloadFolderInfo(); }}
          workspaceId={workspaceId}
        />
      )}

      <div className="assets-body">
        {treeOpen && <AssetsSidebar
          project={project}
          projectId={projectIds[project]}
          folderKind={folderKind}
          typeFilter={typeFilter}
          dir={dir}
          meta={meta}
          sourceOnly={sourceOnly}
          onRoot={() => enterFolder("")}
          loading={loading}
          tree={displayTree}
          expanded={expanded}
          onToggleDir={toggleDir}
          onSelectDir={enterFolder}
          onDropFiles={(files, folder) => { void importFiles(files, folder); }}
          onDropGenerations={(ids, folder) => { void importGenerations(ids, folder); }}
          onDropDestinations={(context, items, folder) => {
            const current = new Map(localImports.map(item => [item.syncId, item]));
            if (!items.every(({ sync_id, revision }) => {
              const row = current.get(sync_id);
              return row?.current() && row.context === context && row.revision === revision && !row.doneAt;
            })) { flashMsg(t("보관 대기를 바꾸지 못했어요. 목록을 다시 확인하세요")); return; }
            void controlDestinations("retarget", items, { project, project_id: projectIds[project], dir: folder }, context);
          }}
          onOpenTab={folderTabs.open}
          workspaceId={workspaceId}
          onPickWorkspace={(workspace) => {
            // 본창의 전환과 같은 저장값 — 나중에 켠 본창도 이 공간으로 연다. 같은 창에는 storage 이벤트가 안 오니 직접 바꾼다
            saveStoredWorkspaceContext({ scope: "team", id: workspace.id, name: workspace.name });
            setWorkspaceId(workspace.id);
          }}
        />}

        <main
          className="assets-grid-wrap"
          onDragEnter={isResolveLibraryRoot ? undefined : onZoneDragEnter}
          onDragOver={isResolveLibraryRoot ? undefined : onZoneDragOver}
          onDragLeave={isResolveLibraryRoot ? undefined : onZoneDragLeave}
          onDrop={isResolveLibraryRoot ? undefined : onZoneDrop}
        >
          <SidebarEdgeToggle open={treeOpen} onToggle={() => setTreeOpen((v) => !v)}
            title={treeOpen ? t("폴더 사이드바 닫기") : t("폴더 사이드바 열기")} />
          {!isResolveLibraryRoot && dropActive && (
            <div className="assets-dropzone">
              <div className="assets-dropzone-card">
                <span className="adz-icon">⤓</span>
                <span className="adz-title">현재 폴더로 가져오기</span>
                <span className="adz-sub">{dir ? `${project} / ${dir}` : project || "…"}</span>
              </div>
            </div>
          )}
          {!isResolveLibraryRoot && importing && <div className="assets-importing">가져오는 중</div>}
          {!isResolveLibraryRoot && <AssetsCrumbBar
            tagPanelOpen={tagPanelOpen}
            allTags={allTags}
            activeTags={activeTags}
            tagPanelRef={tagPanelRef}
            tagPanelPos={tagPanelPos}
            tagPanelSize={tagPanelSize}
            onTagHeadMouseDown={onTagHeadDown}
            onClearTags={() => setActiveTags(new Set())}
            onSelectTag={selectActiveTag}
            onDeleteTag={deleteTag}
            sourceOnly={sourceOnly}
            activeColors={activeColors}
            typeFilter={typeFilter}
            onTypeFilterChange={setTypeFilter}
            fileCount={files.length}
            folderMode={showFolders}
            canShowFolders={canShowFolders}
            onFolderModeChange={(value) => { setGraphView(false); setFolderMode(value); setFolderModePath(`${project}|${dir}`); setSelected(new Set()); setFocusIdx(-1); }}
            graphMode={graphMode}
            onGraphModeChange={isResolveLibraryRoot ? undefined : (value) => {
              if (value && !graphMode) graphBack.current = gridRef.current ? { place, folders: showFolders, top: gridRef.current.scrollTop } : null;
              setGraphView(value); setSelected(new Set()); setFocusIdx(-1);
            }}
            onToggleColor={toggleColor}
            grayOn={grayOn}
            onToggleGray={() => setGrayOn((v) => !v)}
            onToggleSourceOnly={() => setSourceOnly((v) => !v)} // 보던 폴더 안의 소스만(Jay 2026-10-26 — 예전엔 맨 위로 보냈다)
            tagFilterActive={tagPanelOpen || activeTags.size > 0}
            onToggleTagPanel={toggleTagPanel}
            commentOnly={commentOnly}
            hasAnyUnread={hasAnyUnread}
            onToggleCommentOnly={() => setCommentOnly((v) => !v)}
            fit={showFolders ? folderFit : fit}
            onToggleFit={() => (showFolders ? setFolderFit : setFit)((f) => (f === "cover" ? "contain" : "cover"))}
            scale={graphMode ? graphScale : showFolders ? folderScale : scale}
            onScale={graphMode ? setGraphScale : showFolders ? setFolderScale : setScale}
            layout={showFolders ? (folderLayout === "table" ? "list" : folderLayout) : layout}
            groupByDate={showFolders ? folderLayout === "table" : groupByDate}
            onSelectLayout={showFolders ? setFolderLayout : setLayout}
            // Masonry 는 파일 격자만 — 폴더 카드 보기 창에는 없다
            masonry={masonry}
            onSetMasonry={showFolders ? undefined : setMasonry}
            graphLayout={graphLayout}
            onGraphLayout={setGraphLayout}
            onToggleGroupByDate={() => showFolders
              ? setFolderLayout((value) => value === "list" ? "table" : value === "table" ? "list" : value)
              : setGroupByDate((v) => !v)}
            sortField={showFolders ? folderSortField : sortField}
            sortDir={showFolders ? folderSortDir : sortDir}
            sortFields={showFolders ? FOLDER_SORT_FIELDS : undefined}
            onSortField={showFolders ? setFolderSortField : setSortField}
            onSortDir={showFolders ? setFolderSortDir : setSortDir}
          />}

          <AssetFolderTabs tabs={folderTabs.tabs} active={folderTabs.active} project={project}
            onSelect={folderTabs.select} onClose={folderTabs.close} onReorder={folderTabs.reorder} />

          {commentPath && (
            <CommentPanel
              key={commentPath}
              comments={comments}
              label={commentPath.split("/").pop() || ""}
              myId={myId}
              panelRef={cmtPanelRef}
              pos={cmtPos}
              size={cmtSize}
              onHeadMouseDown={onCmtHeadDown}
              onClose={() => setCommentPath(null)}
              onUnsentChange={onCommentUnsent}
              onSend={sendComment}
              onEdit={editComment}
              onDelete={delComment}
              allowPrivate={writeContext ? writeContext.allowPrivate : true}
              onEditDraw={canDraw ? (text) => { setDrawFor({ path: commentPath, text }); return true; } : undefined}
              media={commentNode && (commentNode.type === "image" || commentNode.type === "video" || commentNode.type === "audio") ? {
                thumb: commentNode.type === "audio" ? null : assetThumbUrl(project, commentPath, 512, commentNode.version),
                type: commentNode.type, title: commentNode.name, onOpen: () => openPreview(commentNode),
                videoUrl: commentNode.type === "video" ? assetFileUrl(project, commentPath) : undefined,
              } : null}
              pipId="asset"
              renderExtra={(c) => (
                <CommentDrawingStrip target={{ kind: "asset", project, path: commentPath }} comment={c}
                  bg={commentKind === "image" ? assetThumbUrl(project, commentPath, 512, commentNode?.version) : null}
                  onOpen={(drawing) => openAssetDrawing({ target: { kind: "asset", project, path: commentPath }, commentId: c.id, drawing, author: c.author_name })} />
              )}
            />
          )}
          {drawFor && drawFor.path === commentPath && commentKind && createPortal(
            <CommentDrawModal
              target={{ kind: "asset", project, path: drawFor.path }}
              type={commentKind}
              url={assetFileUrl(project, drawFor.path)}
              name={drawFor.path.split("/").pop() || ""}
              myId={myId}
              allowPrivate={writeContext ? writeContext.allowPrivate : false}
              initialText={drawFor.text}
              writeContext={writeContext}
              assetSide={{
                comments, onSend: sendComment, onEdit: editComment, onDelete: delComment,
                refresh: () => void refreshComments().then(reconcile).catch(() => {}),
              }}
              onClose={() => {
                setDrawFor(null);
                void refreshComments().catch(() => {});
              }}
              onSaved={() => {}}
            />,
            document.body,
          )}

          {error && <div className="error" style={{ padding: 12 }}>{error}</div>}
          <LocalImportCards key={workspaceId ?? ""} workspaceId={workspaceId} items={localImports} onPreview={onPreview} onInfo={onInfo}
            onControl={controlDestinations} project={project} projectId={projectIds[project]} tree={displayTree} projects={projects}
          linkedProjects={linkedProjects} missingProjects={missingProjects} />

          {isResolveLibraryRoot && !loading ? (
            <ResolveProjectBrowser key={`${project}\u0000${dir}`} project={project} dir={dir} aliases={aliases} />
          ) : graphMode ? (
            <AssetGraphView key={`${place}:${showFolders ? "folders" : "files"}`} project={project} place={place} store={LS}
              notesPlace={{ workspace_id: workspaceId ?? "", project, dir: placeDir, view: showFolders ? "folders" : "files" }}
              quickmark={{ scope: quickmarkScope, at: placeDir }} onQuickmarkFolder={onGraphQuickmarkFolder}
              quickmarkStart={graphQuickmark?.place === place ? graphQuickmark : null}
              onQuickmarkStarted={(seq) => setGraphQuickmark((request) => (request?.seq === seq ? null : request))}
              centerLabel={dirSegments[dirSegments.length - 1] || project} dirSegments={dirSegments}
              cards={graphCardList} meta={meta} scale={graphScale} fit={showFolders ? folderFit : fit} cardShape={graphLayout}
              tagResetSignal={restoreEpoch} onEnter={enterFolder} onPreview={openPreview}
              onSetTags={setAssetTagsReplace}
              onAddTags={(paths, names) => { if (paths.length) bulkTagAdd(paths[0], names, paths); }}
              onRemoveTags={(paths, names) => { if (paths.length) bulkTagRemove(paths[0], names, paths); }}
              disabled={disabledAssets} onColor={colorAssets} onToggleDisabled={toggleDisabledAssets} onSource={sourceAssets}
              onToggleSource={cellOnS} onComment={cellOnC} treeKey={displayTree}
              onExportDrag={nativeDragAvailable ? exportGraphDrag : undefined} onInfo={graphInfo} onCopyFiles={copyGraphFiles}
              onResolveFiles={onResolveAssets ? (paths) => onResolveAssets(project, paths) : undefined}
              onImportFiles={importFiles} importDir={dir}
              onImportGenerations={importGenerations}
              // 썸네일 폭 = 그 자리 격자와 같게(Jay 11-27 A안) — 모음 = AssetFolderGrid 표지·직접 파일의 512, 전체 = 격자 칸(AssetCell)과 같은 계산
              thumbPx={showFolders ? 512 : assetCellThumbPx(scale, isList, masonryOn)} />
          ) : showFolders ? (
            <AssetFolderGrid key={folderGridKey} project={project} groups={visibleGroups}
              onDropFiles={(files, folder) => { void importFiles(files, folder); }}
              onDropGenerations={(ids, folder) => { void importGenerations(ids, folder); }}
              directFiles={folderGroups.directFiles} initialSelected={backTo?.key === folderGridKey ? backTo.path : null}
              scale={folderScale} fit={folderFit} layout={folderLayout} lastViewedPath={lastViewed.startsWith(`${project}|`) ? lastViewed.slice(project.length + 1) : undefined} scrollRef={gridRef} onScroll={onContentScroll}
              onEnter={enterFolder} onOpenTab={folderTabs.open} onPreview={openPreview}
              onIn={enterFolderIn} onOpenWindow={(path, here) => setFolderPeek({ path, here })} onFileMenu={openFileMenu} />
          ) : files.length === 0 && !loading ? (
            isResolveLibraryRoot || localImports.some(item => item.project === project && item.dir === placeDir) ? null : (
              <div className="assets-empty">{t("이 폴더에 미디어가 없습니다.")}</div>
            )
          ) : (
            <div
              className={
                (isList ? "assets-list" : "assets-masonry") +
                " assets-virtual" +
                (!isList && fit === "contain" ? " fit-contain" : "")
              }
              onScroll={onContentScroll}
              {...gridHandlers}
            >
              <div className="asset-grid-head" />
              <Virtualizer
                ref={vRef}
                scrollRef={gridRef}
                data={rowModel.rows}
                bufferSize={400}
                startMargin={isList ? 10 : 14}
                keepMounted={keepMounted}
              >
                {(row: AssetVirtualRow) => renderVirtualRow(row)}
              </Virtualizer>
              <div className="asset-grid-tail" />
              {marqueeEl}
            </div>
          )}
        </main>
      </div>
    </div>
  );
}

// Masonry 줄 — 목표 높이(배율 1) · 칸 사이(워크스페이스 ThumbnailGrid 와 같은 값)
const MASONRY_ROW_HEIGHT = 170;
const MASONRY_GAP = 4;
// 썸네일이 뜰 때 잰 그림 비율(`프로젝트|경로` → 가로 ÷ 세로) — 폴더를 옮겨 다녀도 다시 재지 않게 모듈에 둔다.
//  shortcut: 지우지 않고 쌓인다(경로 하나에 숫자 하나 — 수천 장이어도 작다). 수십만 장을 다루게 되면 그때 덜어 낸다.
const measuredAssetRatios = new Map<string, number>();

/** 그 경로의 파일이 지금 목록의 몇 번째인가(없으면 -1). */
/** 파일 격자가 초점 잃은 키로 받는 키 — Backspace 는 창의 '상위 폴더로' 처리 몫이다(폴더 보기 AssetFolderGrid 도 같은 규칙). */
const assetGridTakesKey = (e: KeyboardEvent) => e.key !== "Backspace";

const indexOfPath = (files: AssetNode[], path: string | null) =>
  path === null ? -1 : files.findIndex((file) => file.path === path);

// 마지막으로 보던 Assets 상태 영속화(프로젝트·폴더·크기·레이아웃)
const LS = makeStore("ch.assets.");
const FOLDER_LS = makeStore("ch.assets.folder.");
