import { useScopedConfirm } from "../../lib/useScopedConfirm";
import { matchShortcut } from "../../lib/shortcuts";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { createPortal } from "react-dom";
import { api } from "../../api";
import { isHttpStatus } from "../../lib/http";
import { backgroundKeysBlocked } from "../../lib/keyGate";
import type { TeamFreshItem } from "../../lib/projectApi";
import {
  ackAllLabel,
  clampMenuPosition,
  folderConfirmText,
  folderMenuHeight,
  folderMenuLabel,
  folderTone,
  FOLDER_MENU_W,
  freshItemsInScope,
  type FolderMenuKind,
} from "../../lib/folderContextMenu";
import { useFolderSaveKinds } from "../../lib/useFolderSaveKinds";
import { useEscapeClose } from "../../lib/useEscapeClose";
import { useOutsideMouseDown } from "../../lib/useOutsideMouseDown";
import { isFolderDisabled, toggleDisabledFolder } from "../../lib/deactivated";
import { buildFolderCountTree, hasMoreThanFolderNodes, normalizeFolderPath } from "../../lib/folderTreeModel";
import { useDisabledFolders } from "../../lib/useDisabledFolders";
import { APP_EVENTS, isCurrentGenerationEvent } from "../../lib/appEvents";
import { DRAG_TYPES } from "../../lib/dragTypes";
import { encodeSceneFolderDrag } from "../../lib/sceneSet";
import { onLibraryChanged } from "../../lib/libraryBroadcast";
import { useCustomEvent } from "../../lib/useCustomEvent";
import { useDragEndReset, useHandleRelease } from "../../lib/useDragEndReset";
import { useT } from "../../lib/i18n";
import { flashMsg } from "../../lib/flash";
import { loadJSON, mergeOwnSetChanges, saveJSON } from "../../lib/storage";
import { reconcileArrayState, reconcileValueState } from "../../lib/stateReconciliation";
import {
  ackTeamFreshKeys,
  getTeamBase,
  getTeamSeenVersion,
  isAckedFor,
  subscribeTeamSeen,
} from "../../lib/teamSeen";
import {
  cachedProjectFolderEntries,
  initialProjectFolderExpansion,
  loadProjectFolderExpansion,
  rememberProjectFolderEntry,
  rememberProjectFolderLink,
  saveProjectFolderExpansion,
  visibleProjectFolderRoots,
  type ProjectFolderEntry,
} from "../../lib/projectFolderTree";
import type { FolderReviewCounts, Project, ProjectFolderState } from "../../types";
import { FolderTreeView, SideMark, type FolderTreeItem } from "../common/FolderTreeView";
import { LibraryIcon, TrashIcon, UnsortedIcon } from "../common/ViewIcons";
import { WorkspaceMark } from "../common/WorkspaceMark";

function SidebarFolderTree({
  state,
  loading,
  counts,
  newCounts,
  reviewCounts,
  selectedPath,
  viewedPath,
  seePath,
  expanded,
  onToggle,
  onSelect,
  onOpenTab,
  onDropFolder,
  onDragFolder,
  isDisabled,
  onRowKeyDown,
  onContextMenu,
}: {
  state?: ProjectFolderEntry;
  loading?: boolean;
  counts?: Record<string, number>;
  newCounts?: Record<string, number>; // 마지막 방문 이후 새로 공유된 개수(팀 탭) — 라임 배지
  reviewCounts?: Record<string, FolderReviewCounts> | null;
  // 빨간 하이라이트 = 실제 생성 목적지(armedFolder). 서버 저장 selected_path 가 아니라 이걸 쓴다
  // — 무장이 풀리면(기본 라이브러리로 감) 하이라이트도 사라져 '어디로 생성되는지'와 정확히 일치.
  selectedPath?: string;
  viewedPath?: string;
  seePath?: string;
  expanded: Set<string>;
  onToggle: (path: string) => void;
  onSelect: (path: string) => void;
  onOpenTab?: (path: string) => void;
  onDropFolder?: (path: string, e: DragEvent) => void;
  onDragFolder?: (path: string, e: DragEvent) => void;
  isDisabled?: (path: string) => boolean;
  onRowKeyDown?: (path: string, e: KeyboardEvent) => void;
  onContextMenu?: (path: string, name: string, depth: number, e: ReactMouseEvent) => void;
}) {
  const tr = useT();
  // 트리 파생(정규화→가상폴더 합성→카운트 누적)은 입력이 바뀔 때만 계산한다.
  // (훅 규칙상 아래 early return 들보다 먼저 호출)
  const roots = useMemo(() => {
    if (!state?.tree) return [] as FolderTreeItem[];
    return buildFolderCountTree(visibleProjectFolderRoots(state.tree), counts, newCounts, reviewCounts, state.tree.incomplete);
  }, [state?.tree, counts, newCounts, reviewCounts]);
  const viewedInTree = useMemo(() => {
    if (!viewedPath) return false;
    const pending = [...roots];
    while (pending.length) {
      const node = pending.pop()!;
      if (node.path === viewedPath) return true;
      if (node.children) pending.push(...node.children);
    }
    return false;
  }, [roots, viewedPath]);
  // 다른 PC의 폴더/아직 안 온 트리 때문에 확인 결과까지 숨기지 않는다.
  const viewedFallback = viewedPath && (!viewedInTree || !!state?.error || !state?.root_path) ? (
    <div className="side-folder-note resolve-viewed-path" data-resolve-viewed="true"
      title="다빈치 확인 위치 — 생성 목적지는 변경하지 않습니다">
      📁 {viewedPath}
    </div>
  ) : null;
  if (!state?.root_path) return viewedFallback;
  if (loading && !state.tree) return <>{viewedFallback}<div className="side-folder-note">폴더 로딩</div></>;
  if (state.error) return <>{viewedFallback}<div className="side-folder-note error">{state.error}</div></>;
  if (state.incomplete && !roots.length) return <>{viewedFallback}<div className="side-folder-note">{tr("폴더 파일 수 확인하지 못함")}</div></>;
  if (!state.tree || !roots.length) return viewedFallback;
  // 폴더가 15개를 넘을 때만 스크롤(max-height) 적용 — 적을 땐 스크롤바가 깜빡이지 않게.
  const scroll = hasMoreThanFolderNodes(roots, 15);
  return (
    <div title={state.render_path || state.root_path}>
      <FolderTreeView
        nodes={roots}
        selectedPath={selectedPath || ""}
        viewedPath={viewedPath}
        seePath={seePath}
        genRows
        expanded={expanded}
        onToggle={onToggle}
        onSelect={onSelect}
        onOpenTab={onOpenTab}
        onDropFolder={onDropFolder}
        onDragFolder={onDragFolder}
        isDisabled={isDisabled}
        onRowKeyDown={onRowKeyDown}
        onContextMenu={onContextMenu}
        scroll={scroll}
        className="sidebar-folder-tree"
      />
      {viewedFallback}
      {state.incomplete && <div className="side-folder-note">{tr("폴더 파일 수 확인하지 못함")}</div>}
      {state.truncated && <div className="side-folder-note">일부만 표시</div>}
    </div>
  );
}

export function ProjectSection({
  pageTrash,
  projects,
  unassignedCount,
  archivedCount,
  activeId,
  tab = "my",
  showReviewCounts = false,
  creatorUid,
  countContextKey = "",
  countQueryReady = true,
  deletedOnly,
  viewPath,
  generationScope,
  armedFolder,
  viewedFolder,
  onFilter,
  onViewDeleted,
  onArmFolder,
  onOpenFolderTab,
  onDropToFolder,
  onDropToUnassigned,
  enableFolderDrag = false,
  onFolderAction,
}: {
  pageTrash?: { open: boolean; count: number; onToggle: () => void };
  projects: Project[];
  unassignedCount: number;
  archivedCount: number;
  activeId?: string;
  tab?: "my" | "team"; // 폴더 개수 뱃지를 현재 라이브러리 탭 기준으로 조회
  showReviewCounts?: boolean; // 공유&리뷰에서만 상태별 숫자 표시. 캔버스는 기존 합계 유지.
  creatorUid?: string; // 카드와 같은 생성자 필터. 선택하지 않으면 기존 전체 수량.
  countContextKey?: string; // 계정/서버/공간 문맥이 바뀌면 이전 배지를 즉시 숨긴다.
  countQueryReady?: boolean;
  deletedOnly: boolean;
  viewPath?: string; // 목록이 보는 폴더(filters.folder_path) — activeId 와 합쳐 '보는 자리'
  // 생성 요청이 쓰는 프로젝트(App 의 generationScope) — 생성 표시를 여기에 맞춘다. 없으면 보는 자리를 따르고 보기 표시를 그리지 않는다.
  generationScope?: { project_id?: string };
  // 실제 생성 목적지(무장 폴더). 폴더 트리의 라임 줄을 이것에 연동 — 서버 selected_path 아님.
  armedFolder?: { projectId: string; path: string } | null;
  viewedFolder?: { projectId: string; projectName?: string; path: string; nonce: number } | null;
  onFilter: (projectId?: string) => void;
  onViewDeleted: () => void;
  // 폴더 선택 시 무장(전역변수) — 그 프로젝트로 생성 시 folder_path 로 자동 라벨링
  onOpenFolderTab?: (projectId: string, path: string, projectName?: string) => void;
  onArmFolder?: (projectId: string, path: string) => void;
  // 카드를 폴더로 드래그해 담기 — 그 프로젝트+폴더로 귀속
  onDropToFolder?: (projectId: string, path: string, genId: string) => void;
  // 카드를 '미분류'로 드래그 — 귀속 해제
  onDropToUnassigned?: (genId: string) => void;
  // 캔버스에서만 폴더 → Set 드래그를 켠다. 일반 작업공간에서는 기존 클릭 UX 유지.
  enableFolderDrag?: boolean;
  // 폴더 우클릭 실행 — 팀 공유 / 공유 저장 · 최종 저장 / 로컬 원본 위치 열기. 없으면 메뉴 없음.
  onFolderAction?: (kind: FolderMenuKind, projectId: string, path: string, name: string) => void | Promise<void>;
}) {
  const tr = useT();
  // 보는 자리(목록 필터)와 생성 위치가 갈렸나(Jay 2026-10-15 8A) — 앱을 새로 켜면 둘이 다를 수 있다. 갈렸을 때만 보는 줄에 파랑 '보기'가 따로 뜨고,
  //  같으면 생성 줄 하나다. 생성 위치는 고치지 않는다(켤 때 맞추기 = B안, 고르지 않음).
  //  목적지는 생성 요청과 같은 규칙으로 정한다(프로젝트 = generationScope, 폴더 = 그 프로젝트의 무장 폴더만 — App·useSpotlightSubmit).
  //  라임은 이 목적지에만 뜬다(Jay 2026-10-31) — 다빈치 따라가기로 다른 프로젝트를 봐도 옮겨 가지 않는다. 휴지통 보기는 생성 목적지가 아니다.
  const seeFolder = activeId && activeId !== "none" ? viewPath || undefined : undefined;
  const genProject = generationScope?.project_id;
  const genFolder = armedFolder && armedFolder.projectId === genProject ? armedFolder.path : undefined;
  const split = !!generationScope && !deletedOnly && (genProject !== activeId || genFolder !== seeFolder);
  // 목적지를 모르는 호출자는 옛 규칙 — 무장 폴더, 없으면 보는 프로젝트.
  const genFolderIn = (projectId: string) =>
    generationScope ? (genProject === projectId ? genFolder : undefined)
    : armedFolder?.projectId === projectId ? armedFolder.path : undefined;
  const disabledFolders = useDisabledFolders(); // 폴더 단위 비활성(생략) — d 로 토글, 회색 표시
  // 폴더 우클릭 메뉴 — body 포털·고정 위치(사이드바 overflow 에 잘리지 않게). 행 밖에 그려 드래그·클릭과 분리.
  //  닫기: Esc(캡처·소비 — 폴더 행이 keydown 전파를 막아 기본 훅엔 안 닿는다), 바깥 mousedown, 드래그 시작, 탭 전환.
  //  열리면 버튼에 초점 — 행에 초점이 남아 'd'(생략 토글)가 먹는 일 방지(코덱스 설계 검토 P2).
  const [folderMenu, setFolderMenu] = useState<{
    projectId: string;
    path: string;
    name: string;
    depth: number;
    x: number;
    y: number;
  } | null>(null);
  const ask = useScopedConfirm(tab, activeId, viewPath, genProject, genFolder);
  const folderMenuRef = useRef<HTMLDivElement>(null);
  // 원격 서버 접속에서 서버 PC의 탐색기를 열지 않는다. 최종 판정은 백엔드 로컬 가드가 맡는다.
  const save = useFolderSaveKinds(tab, folderMenu && folderMenu.depth >= 0 ? folderMenu.projectId : null, folderMenu);
  const canOpenFolder = !!folderMenu && folderMenu.depth >= 0 &&
    ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname);
  // 메뉴를 연 폴더 행 — Esc·확인창 닫힘 뒤 초점을 그 행으로 되돌린다. 안 하면 초점이 body 로 빠져 'd' 가 전역
  //  카드 단축키(선택 카드 비활성)로 새어 나간다(코덱스 코드 리뷰 P2). 바깥 클릭은 사용자가 고른 곳이 초점을 가지므로 복귀 안 함.
  const folderMenuAnchorRef = useRef<HTMLElement | null>(null);
  const closeFolderMenu = (restoreFocus: boolean) => {
    setFolderMenu(null);
    if (restoreFocus) folderMenuAnchorRef.current?.focus();
  };
  useEscapeClose(() => closeFolderMenu(true), !!folderMenu, true, true);
  // Tab 으로 빠져나가도 닫는다(규칙 58). Esc 의 초점 복귀(앵커 줄)는 밖이라 한 번 더 닫히지만 restoreFocus 없는 닫기라 같은 결과다.
  useOutsideMouseDown(folderMenuRef, () => closeFolderMenu(false), !!folderMenu, undefined, true);
  // 저장 권한을 기다리는 메뉴에는 초점을 받을 단추가 없다 — 메뉴 자신이 받는다(뒤 화면의 단축키가 눌리지 않게).
  useEffect(() => {
    const menu = folderMenuRef.current;
    if (folderMenu && menu && !menu.contains(document.activeElement)) menu.focus({ preventScroll: true });
  }, [folderMenu]);
  useEffect(() => {
    setFolderMenu(null);
  }, [tab]);
  // 팀 탭 +N 배지 — 카드 클릭(확인)마다 스토어가 bump → 아래 fresh 재계산으로 배지가 하나씩 줄어든다.
  const teamSeenVer = useSyncExternalStore(subscribeTeamSeen, getTeamSeenVersion);
  const [order, setOrder] = useState<Project[]>(projects);
  useEffect(
    () => setOrder((previous) => reconcileArrayState(previous, projects)),
    [projects],
  );
  // 프로젝트 순서 드래그(⠿) — 손잡이를 잡았을 때만 행이 draggable(행 클릭·카드 드롭과 충돌 방지).
  const [dragArmed, setDragArmed] = useState(false);
  useHandleRelease(dragArmed, () => setDragArmed(false)); // 손잡이 밖에서 떼거나 누른 채 창을 떠나도 내린다
  // 끄는 프로젝트는 번호가 아니라 id 로 든다 — 끄는 사이에도 목록은 바뀐다(다른 창이 순서를 바꿈·프로젝트가 생김). 번호로 들면 놓는 순간
  //  그 번호 자리에 온 다른 프로젝트가 옮겨져 저장된다(조작 규칙 45).
  const [dragId, setDragId] = useState<string | null>(null);
  const [overIdx, setOverIdx] = useState<number | null>(null);
  // 순서 저장이 도는 동안에는 다음 끌기를 받지 않는다(조작 규칙 39) — 겹친 두 저장이 다 실패하면 둘째는 '저장 안 된 첫째의 순서'로 되돌린다.
  const orderSavingRef = useRef(false);
  const dropAt = (toIdx: number) => {
    const from = order.findIndex((project) => project.id === dragId); // 끄는 사이 사라졌으면 -1 — 아무것도 옮기지 않는다
    setDragArmed(false);
    setDragId(null);
    setOverIdx(null);
    if (from < 0 || from === toIdx || orderSavingRef.current) return;
    const next = order.slice();
    const [moved] = next.splice(from, 1);
    next.splice(toIdx, 0, moved);
    const previous = order;
    setOrder(next);
    orderSavingRef.current = true;
    // 저장에 실패하면 끌기 전 순서로 되돌리고 알린다(조작 규칙 41) — 전엔 실패를 삼켜, 새로 고칠 때까지 저장 안 된 순서가 보였다.
    //  그사이 목록이 다시 그려졌으면(프로젝트가 생기거나 지워짐) 그것을 둔다.
    api.reorderProjects(next.map((project) => project.id)).catch(() => {
      setOrder((current) => (current === next ? previous : current));
      flashMsg(tr("프로젝트 순서를 저장하지 못했습니다 — 원래 순서로 되돌렸습니다."));
    }).finally(() => { orderSavingRef.current = false; });
  };
  // 프로젝트 접기(▾/▸) — 상시 폴더 트리를 프로젝트 단위로 접었다 펼 수 있게. 영속.
  const [collapsed, setCollapsed] = useState<Set<string>>(
    () => new Set(loadJSON<string[]>("ch.collapsedProjects") || []),
  );
  // 다빈치가 잠시 펴 준 곳 — 저장하는 펼침과 따로 둔다. 다빈치가 옮기거나 끝나면 지워져 원래대로 접힌다(Jay 2026-10-31). 그사이 내가 접으면 여기서 뺀다.
  const [viewedOpen, setViewedOpen] = useState<{ projectId: string; project: boolean; folders: Set<string> } | null>(null);
  const toggleCollapsed = (pid: string) => {
    const auto = viewedOpen?.projectId === pid && viewedOpen.project;
    if (auto) setViewedOpen((cur) => cur && { ...cur, project: false });
    if (auto && collapsed.has(pid)) return; // 저장된 접힘 그대로다
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(pid)) next.delete(pid);
      else next.add(pid);
      // 저장은 저장소의 최신 집합에 **이 프로젝트만** 반영한다 — 통째로 쓰면 다른 창이 그사이 접은 프로젝트가 지워진다(조작 규칙 48)
      saveJSON("ch.collapsedProjects", [...mergeOwnSetChanges(new Set(loadJSON<string[]>("ch.collapsedProjects") || []), prev, next)]);
      return next;
    });
  };
  const [folders, setFolders] = useState<Record<string, ProjectFolderEntry>>(() =>
    cachedProjectFolderEntries(projects.map((project) => project.id)),
  );
  const [folderLoading, setFolderLoading] = useState<Record<string, boolean>>({});
  // 링크 목록과 실제 디스크 트리를 분리한다. 링크는 전 프로젝트를 가볍게 받고,
  // 트리는 현재 선택/고정된 프로젝트만 지연 로드한다.
  const [linkedFolderIds, setLinkedFolderIds] = useState<string[]>([]);
  const [archived, setArchived] = useState<Project[]>([]);
  const [showArchived, setShowArchived] = useState(false);
  const [archivedLoaded, setArchivedLoaded] = useState(false);
  const countProjectIds = [...new Set([...projects, ...(creatorUid && showArchived ? archived : [])].map(p => p.id))];
  const countScopeKey = JSON.stringify([tab, countContextKey, countQueryReady, showReviewCounts, creatorUid, countProjectIds]);
  const countScopeRef = useRef(countScopeKey);
  countScopeRef.current = countScopeKey;
  const [folderCountSnapshot, setFolderCountSnapshot] = useState<{
    scopeKey: string;
    counts: Record<string, Record<string, number>>;
    reviewCounts?: Record<string, Record<string, FolderReviewCounts>>;
    projectCounts?: Record<string, number>;
    unassignedCount?: number;
    error?: "update" | "failed";
  }>({ scopeKey: "", counts: {} });
  const currentCountSnapshot = countQueryReady && folderCountSnapshot.scopeKey === countScopeKey ? folderCountSnapshot : undefined;
  const folderCounts = currentCountSnapshot?.error ? undefined : currentCountSnapshot?.counts;
  const folderReviewCounts = folderCounts ? folderCountSnapshot.reviewCounts : undefined;
  // 팀 탭: 기준선 이후 공유된 항목 목록(서버) — 확인(클릭)분을 제외하고 +N 을 만든다.
  const [teamFreshSnapshot, setTeamFreshSnapshot] = useState<{ scopeKey: string; items: TeamFreshItem[] }>(
    { scopeKey: "", items: [] },
  );
  const teamFreshItems = useMemo(() => {
    if (!countQueryReady || teamFreshSnapshot.scopeKey !== countScopeKey) return [];
    const items = teamFreshSnapshot.items;
    if (!creatorUid) return items;
    // 구서버 필드 누락이면 전체 +N을 선택 생성자의 숫자인 것처럼 보여주지 않는다.
    if (items.some(item => item.creator_uid === undefined)) return [];
    return items.filter(item => item.creator_uid === creatorUid);
  }, [countQueryReady, countScopeKey, teamFreshSnapshot, creatorUid]);
  const [expandedFolders, setExpandedFolders] =
    useState<Record<string, Set<string>>>(loadProjectFolderExpansion);
  const projectTreeRef = useRef<HTMLDivElement>(null);
  const viewedScrollRef = useRef<{ key: string; kind: "row" | "fallback" | "project" } | null>(null);
  const viewedProjectId = viewedFolder?.projectId;
  const viewedPath = viewedFolder ? normalizeFolderPath(viewedFolder.path) : undefined;
  useEffect(() => {
    if (!viewedProjectId) {
      setViewedOpen(null);
      return;
    }
    // 확인 위치를 열어도 다음 생성 폴더와 서버 selected_path는 절대 변경하지 않는다.
    const segments = (viewedPath || "").split("/").filter(Boolean);
    // 숨겨지지 않는 루트 노드(path="")도 조상일 수 있다.
    const folders = new Set([""]);
    for (let depth = 1; depth < segments.length; depth += 1) folders.add(segments.slice(0, depth).join("/"));
    setViewedOpen({ projectId: viewedProjectId, project: true, folders });
  }, [viewedProjectId, viewedPath, viewedFolder?.nonce]);
  useEffect(() => {
    if (!viewedProjectId) return;
    const frame = requestAnimationFrame(() => {
      const container = projectTreeRef.current;
      const project = [...(container?.querySelectorAll<HTMLElement>("[data-project-id]") || [])]
        .find((element) => element.dataset.projectId === viewedProjectId);
      const matched = project?.querySelector<HTMLElement>('[data-resolve-viewed="true"]');
      const target = matched || project?.querySelector<HTMLElement>(".proj-row");
      if (!target || !container) return;
      const key = JSON.stringify([viewedProjectId, viewedPath, viewedFolder?.nonce]);
      const kind = matched?.classList.contains("resolve-viewed-path") ? "fallback"
        : matched || !viewedPath ? "row" : "project";
      const previous = viewedScrollRef.current;
      // 최초 표시 또는 늦게 도착한 실제 폴더 행에만 이동한다. 배지 갱신이 사용자의 스크롤을 뺏지 않는다.
      if (previous?.key === key && (previous.kind === "row" || previous.kind === kind)) return;
      viewedScrollRef.current = { key, kind };
      const bounds = container.getBoundingClientRect();
      const row = target.getBoundingClientRect();
      if (row.top < bounds.top) container.scrollTop += row.top - bounds.top;
      else if (row.bottom > bounds.bottom) container.scrollTop += row.bottom - bounds.bottom;
    });
    return () => cancelAnimationFrame(frame);
  }, [viewedProjectId, viewedPath, viewedFolder?.nonce, folders, collapsed, expandedFolders, viewedOpen, folderCounts]);
  const projectKey = projects.map((project) => project.id).join("|");

  const seedProjectExpansion = (pid: string, state: ProjectFolderState) => {
    const tree = state.tree;
    if (!tree) return;
    setExpandedFolders((prev) => {
      if (Object.prototype.hasOwnProperty.call(prev, pid)) return prev;
      const next = {
        ...prev,
        [pid]: initialProjectFolderExpansion(
          visibleProjectFolderRoots(tree),
          state.selected_path || "",
        ),
      };
      saveProjectFolderExpansion(next);
      return next;
    });
  };

  useEffect(() => {
    let alive = true;
    const visibleIds = new Set(projects.map((project) => project.id));
    api
      .projectFolderLinks()
      .then((res) => {
        if (!alive) return;
        const links = res.links || {};
        const linkedIds = Object.keys(links).filter(
          (pid) => visibleIds.has(pid) && !!links[pid]?.root_path,
        );
        setLinkedFolderIds(linkedIds);
        setFolders((prev) => {
          const next: Record<string, ProjectFolderEntry> = {};
          for (const pid of linkedIds) {
            const current = prev[pid];
            const link = links[pid];
            // 현재 인스턴스가 가진 트리가 캐시보다 최신일 수도 있다(폴더 선택 직후 등).
            if (current) rememberProjectFolderEntry(current);
            next[pid] = rememberProjectFolderLink(link);
          }
          return next;
        });
      })
      .catch(() => {
        if (alive) setLinkedFolderIds([]);
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectKey]);

  // 폴더 트리는 항상 보이므로, 폴더가 연결된 프로젝트는 전부 읽는다.
  useEffect(() => {
    let alive = true;
    linkedFolderIds.forEach((pid) => {
      setFolderLoading((prev) => ({ ...prev, [pid]: true }));
      api
        .projectFolder(pid)
        .then((state) => {
          if (!alive) return;
          seedProjectExpansion(pid, state);
          rememberProjectFolderEntry(state);
          setFolders((prev) => ({ ...prev, [pid]: state }));
        })
        .catch(() => {
          if (!alive) return;
          setFolders((prev) => {
            const failed = {
              ...prev[pid],
              error: "폴더 정보를 불러오지 못했습니다",
            } as ProjectFolderEntry;
            rememberProjectFolderEntry(failed);
            return { ...prev, [pid]: failed };
          });
        })
        .finally(() => {
          if (alive) setFolderLoading((prev) => ({ ...prev, [pid]: false }));
        });
    });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linkedFolderIds]);

  // 활성 + 고정핀 프로젝트의 폴더별 생성물 개수 로드(트리 뱃지). state 카운터를 먼저 올리지
  // 않고 요청을 직접 시작해, 데이터가 도착하기 전의 ProjectSection 선렌더를 없앤다.
  const countRequestSeqRef = useRef(0);
  const refreshCountsRef = useRef<() => void>(() => {});
  const refreshCounts = () => {
    const requestSeq = ++countRequestSeqRef.current;
    const isLatest = () => requestSeq === countRequestSeqRef.current && countScopeKey === countScopeRef.current;
    if (!countQueryReady) return;
    const wanted = countProjectIds;
    if (wanted.length || creatorUid) {
      api
        .projectFolderCountsBatch(wanted, tab, creatorUid)
        .then((r) => {
          if (!isLatest()) return;
          const counts = Object.fromEntries(wanted.map((pid) => [pid, r.counts?.[pid] || {}]));
          const reviewCounts = tab === "team" && showReviewCounts ? r.review_counts : undefined;
          setFolderCountSnapshot((prev) => reconcileValueState(prev, { scopeKey: countScopeKey, counts, reviewCounts,
            projectCounts: r.project_counts, unassignedCount: r.unassigned_count }));
        })
        .catch((error) => {
          if (creatorUid && isLatest()) setFolderCountSnapshot({ scopeKey: countScopeKey, counts: {},
            error: isHttpStatus(error, 409) ? "update" : "failed" });
        });
    }
    // 팀 탭: 기준선 이후 공유된 항목 목록(+N 원천)도 갱신 — 폴더뿐 아니라 미분류·프로젝트 행에도 배지.
    // 구버전 서버(라우트 없음 404)는 빈 목록 폴백 = 배지만 숨김.
    const since = tab === "team" ? getTeamBase() : null;
    if (since) {
      api
        .teamFreshAll(since, countContextKey)
        .then((items) => {
          if (isLatest()) {
            setTeamFreshSnapshot((previous) => reconcileValueState(previous, { scopeKey: countScopeKey, items }));
          }
        })
        .catch(() => {
          if (isLatest()) {
            setTeamFreshSnapshot((previous) => reconcileValueState(previous, { scopeKey: countScopeKey, items: [] }));
          }
        });
    }
  };
  refreshCountsRef.current = refreshCounts;

  // 생성물 변경 브로드캐스트(담기/폴더이동/미분류/생성)를 구독한다. 캔버스 탭에서는
  // 프로젝트 목록 reload가 생략되므로 이 채널이 폴더 배지를 즉시 최신화한다.
  useEffect(() => onLibraryChanged(() => refreshCountsRef.current()), []); // 다른 창의 변경
  useCustomEvent(APP_EVENTS.libraryChanged, event => { if (isCurrentGenerationEvent(event)) refreshCountsRef.current(); });

  useEffect(() => {
    refreshCountsRef.current();
    return () => {
      // 의존값 변경·언마운트 뒤 도착한 이전 응답은 현재 탭/프로젝트 상태에 반영하지 않는다.
      countRequestSeqRef.current += 1;
    };
    // 프로젝트 구성·탭·핀·활성 프로젝트가 바뀌면 조회 범위가 달라진다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId, countScopeKey]);

  // +N 계산 — 서버 신규 목록(teamFreshItems)에서 '확인(클릭)한 항목'을 제외해 폴더/프로젝트/미분류별 집계.
  // teamSeenVer 의존 — 카드 클릭 순간 스토어가 bump 되어 배지가 즉시 하나 줄어든다.
  const fresh = useMemo(() => {
    if (tab !== "team" || !teamFreshItems.length) return null;
    void teamSeenVer;
    const byProject: Record<string, number> = {};
    const folderByProject: Record<string, Record<string, number>> = {};
    let unassigned = 0;
    for (const it of teamFreshItems) {
      // 앵커 키(job_id 우선)로 대조 — 작업 공간(로컬 id)에서 클릭한 확인도 맞는다. 구서버는 id 폴백.
      if (isAckedFor(it.ack_key || it.id, it.shared_at)) continue; // 재공유(더 새 shared_at)면 다시 센다
      if (!it.project_id) {
        unassigned += 1;
        continue;
      }
      byProject[it.project_id] = (byProject[it.project_id] || 0) + 1;
      if (it.folder_path) {
        const m = (folderByProject[it.project_id] ||= {});
        m[it.folder_path] = (m[it.folder_path] || 0) + 1;
      }
    }
    return { byProject, folderByProject, unassigned };
  }, [tab, teamFreshItems, teamSeenVer]);

  // 우클릭 메뉴 '모두 확인' 대상 — 그 행 범위(프로젝트 행=전체, 폴더=하위 포함)의 미확인 신규 항목.
  // teamSeenVer 의존 — 확인 직후 메뉴가 남아 있어도 개수가 즉시 맞는다.
  const menuFresh = useMemo(() => {
    if (!folderMenu || tab !== "team") return [];
    void teamSeenVer;
    return freshItemsInScope(teamFreshItems, folderMenu.projectId, folderMenu.path, isAckedFor);
  }, [folderMenu, tab, teamFreshItems, teamSeenVer]);

  const selectFolder = async (pid: string, path: string) => {
    const cur = folders[pid];
    if (!cur?.root_path) return;
    onFilter(pid);
    onArmFolder?.(pid, path); // 무장: 이 폴더로 생성하면 folder_path 자동 라벨링
    const selected = rememberProjectFolderEntry({ ...cur, selected_path: path });
    setFolders((prev) => ({ ...prev, [pid]: selected }));
    try {
      const link = await api.setProjectFolderSelection(pid, path);
      setFolders((prev) => {
        const state = rememberProjectFolderEntry({ ...(prev[pid] ?? cur), ...link });
        return { ...prev, [pid]: state };
      });
    } catch {
      /* 권한이 없는 사용자는 화면 선택만 반영한다. */
    }
  };

  const toggleProjectFolderNode = (pid: string, path: string) => {
    const auto = viewedOpen?.projectId === pid && viewedOpen.folders.has(path);
    if (auto) setViewedOpen((cur) => cur && { ...cur, folders: new Set([...cur.folders].filter((item) => item !== path)) });
    setExpandedFolders((prev) => {
      const cur = new Set(prev[pid] || []);
      if (cur.has(path)) cur.delete(path);
      else if (auto) return prev; // 잠시 펴진 것을 접었을 뿐 — 저장할 것이 없다
      else cur.add(path);
      const next = { ...prev, [pid]: cur };
      saveProjectFolderExpansion(next);
      return next;
    });
  };

  // 프로젝트 줄의 표시 — 폴더 없이 프로젝트가 그 자리일 때만. 색은 다빈치 → 생성 → 보기 순, 아이콘은 이름 뒤다(Jay 2026-10-31).
  const projectMarks = (projectId: string, seeing: boolean) => {
    const gen = generationScope ? genProject === projectId && !genFolder : seeing && armedFolder?.projectId !== projectId;
    const see = split && seeing && !seeFolder;
    const viewed = viewedProjectId === projectId && !viewedPath;
    const tone = viewed ? "dv" : gen ? "gen" : see ? "see" : undefined;
    return {
      className: tone ? ` state st-${tone}` : "",
      marks: <>
        {gen && <SideMark kind="gen" />}
        {see && <SideMark kind="see" />}
        {viewed && <SideMark kind="dv" />}
      </>,
    };
  };

  const [unassignOver, setUnassignOver] = useState(false); // 카드를 '미분류'로 드래그 중 강조
  useDragEndReset(unassignOver, () => setUnassignOver(false)); // 이 줄 위에서 끌기를 취소하면 dragleave 가 오지 않는다

  const loadArchived = () =>
    api
      .projects("my", true)
      .then((res) => {
        setArchived(res.projects.filter((project) => project.archived));
        setArchivedLoaded(true);
      })
      .catch(() => {});
  const toggleArchived = () => {
    const next = !showArchived;
    setShowArchived(next);
    if (next && !archivedLoaded) loadArchived();
  };
  useEffect(() => {
    if (showArchived) loadArchived();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projects]);

  return (
    <div className="project-section">
      <section className="project-shortcuts">
        <div className="proj-list">
          <button
            className={"proj-row" + (!activeId && !deletedOnly ? " on sel-target" : "")}
            onClick={() => onFilter(undefined)}
          >
            <span className="proj-ico"><LibraryIcon /></span>
            <span className="proj-name">{tr("라이브러리")}</span>
            {split && !activeId && <SideMark kind="see" />}
            {split && !genProject && <SideMark kind="gen" />}
          </button>
          <button
            className={
              "proj-row proj-unassigned" +
              (activeId === "none" && !deletedOnly ? " on sel-target" : "") +
              (unassignOver ? " drop-over" : "")
            }
            onClick={() => onFilter("none")} // 다시 눌러도 미분류(프로젝트 줄과 같다 — 해제는 '라이브러리' 줄)
            title="아직 프로젝트에 담기지 않은 결과물 — 카드를 여기로 끌어놓으면 귀속 해제"
            onDragOver={
              onDropToUnassigned
                ? (e) => {
                    if (e.dataTransfer.types.includes(DRAG_TYPES.generation)) {
                      e.preventDefault();
                      if (!unassignOver) setUnassignOver(true);
                    }
                  }
                : undefined
            }
            onDragLeave={() => setUnassignOver(false)}
            onDrop={
              onDropToUnassigned
                ? (e) => {
                    e.preventDefault();
                    setUnassignOver(false);
                    // 복수 드래그(genlist, 쉼표구분)를 우선 — 없으면 단일(generation).
                    const genId =
                      e.dataTransfer.getData(DRAG_TYPES.generationList) ||
                      e.dataTransfer.getData(DRAG_TYPES.generation);
                    if (genId) onDropToUnassigned(genId);
                  }
                : undefined
            }
          >
            <span className="proj-ico"><UnsortedIcon /></span>
            <span className="proj-name">{tr("미분류")}</span>
            {split && activeId === "none" && <SideMark kind="see" />}
            {split && genProject === "none" && <SideMark kind="gen" />}
            {(fresh?.unassigned || 0) > 0 && (
              <span className="proj-newcount" title="마지막 확인 이후 새로 공유됨">
                +{fresh!.unassigned}
              </span>
            )}
            <span className="proj-count">{creatorUid ? currentCountSnapshot?.unassignedCount ?? "—" : unassignedCount}</span>
          </button>
          <button
            className={"proj-row proj-trash" + ((pageTrash ? pageTrash.open : deletedOnly) ? " on sel-target" : "")}
            onClick={pageTrash?.onToggle ?? onViewDeleted}
            title={pageTrash ? "Deleted pages stay here until you empty the trash." : "지운 것만 보기 — 힉스필드 원본엔 영향 없음(우리 카탈로그 휴지통)"}
          >
            <span className="proj-ico"><TrashIcon /></span>
            <span className="proj-name">{tr("휴지통")}</span>
            {pageTrash && <span className="proj-count">{pageTrash.count}</span>}
          </button>
        </div>
      </section>

      <section className="project-tree-section">
        <h4 className="auto-tag-head">{tr("프로젝트")}</h4>
        {creatorUid && currentCountSnapshot?.error && <div className="side-folder-note" role="status">
          {tr(currentCountSnapshot.error === "update"
            ? "생성자별 개수 표시에는 앱과 공유 서버 업데이트가 필요합니다."
            : "생성자별 개수를 불러오지 못했습니다.")}
          <button onClick={() => refreshCountsRef.current()}>{tr("다시 조회")}</button>
        </div>}
        <div
          className="proj-list project-tree-scroll"
          ref={projectTreeRef}
          onWheelCapture={(event) => {
            // Windows/Chromium에서 버튼으로 만든 폴더 행 위의 기본 휠이 누락되는 경우가 있다.
            // 스크롤바 자체는 브라우저 기본 동작을 쓰고, 자식 행 위의 휠만 목록으로 직접 전달한다.
            if (
              event.target === event.currentTarget ||
              event.deltaY === 0 ||
              event.currentTarget.scrollHeight <= event.currentTarget.clientHeight
            ) {
              return;
            }
            event.currentTarget.scrollTop += event.deltaY;
            event.preventDefault();
            event.stopPropagation();
          }}
        >
          {order.length === 0 && !viewedFolder && <span className="muted">{tr("없음")}</span>}
          {order.map((project, index) => {
            const projectActive = activeId === project.id && !deletedOnly;
            // 트리는 캐시로 즉시 그려지는데 링크 목록은 비동기라, 링크 기준으로만 판정하면
            // 로딩 초반에 토글이 ghost 로 렌더돼 정렬·기능이 흔들린다 — 실제 트리 존재를 함께 본다.
            const hasTree =
              !!folders[project.id]?.tree || linkedFolderIds.includes(project.id);
            const autoOpen = viewedOpen?.projectId === project.id ? viewedOpen : undefined;
            const isCollapsed = collapsed.has(project.id) && !autoOpen?.project;
            const { className: markClass, marks } = projectMarks(project.id, projectActive);
            return (
              <div key={project.id} data-project-id={project.id} className={"proj-tree-wrap" + (projectActive ? " on" : "")}>
                <div
                  role="button"
                  tabIndex={0}
                  className={
                    "proj-row" +
                    (hasTree ? (isCollapsed ? " closed" : " open") : " flat") +
                    (projectActive ? " on" : "") +
                    (viewedProjectId === project.id && !viewedPath ? " viewed-resolve" : "") +
                    markClass +
                    (dragId === project.id ? " row-dragging" : "") +
                    (overIdx === index && dragId !== project.id ? " row-dragover" : "")
                  }
                  // 다시 눌러도 **그 프로젝트**(맨 위) — 전엔 해제(라이브러리)로 튀었다(Jay 2026-10-13: 고른 프로젝트를 다시 누르면 라이브러리로 가는 버그).
                  //  폴더 안에 있었으면 맨 위로 올라온다(onFilter 가 folder_path 를 지운다). 해제는 '라이브러리' 줄.
                  onMouseDown={(event) => { if (onOpenFolderTab && event.button === 1) event.preventDefault(); }}
                  onAuxClick={(event) => { if (onOpenFolderTab && event.button === 1) { event.preventDefault(); onOpenFolderTab(project.id, "", project.name); } }}
                  onClick={() => onFilter(project.id)}
                  onKeyDown={(e) => {
                    // 줄 안의 단추(접기·끌기 손잡이)에서 올라온 키는 그 단추의 것이다
                    if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
                    e.preventDefault(); // Space 의 기본 동작(목록 스크롤)을 막는다 — 길게 눌린 반복도 같다
                    // 길게 눌린 Enter·Space 는 받지 않는다(조작 규칙 38)
                    if (!e.repeat) onFilter(project.id);
                  }}
                  title={project.name}
                  onContextMenu={
                    // 팀 탭에서 새로 들어온 항목(+N)이 있을 때만 '모두 확인' 메뉴(프로젝트 전체 범위 = path "").
                    // 그 외엔 브라우저 기본 메뉴 그대로.
                    onFolderAction && tab === "team" && (fresh?.byProject[project.id] || 0) > 0
                      ? (e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          folderMenuAnchorRef.current = e.currentTarget as HTMLElement;
                          setFolderMenu({
                            projectId: project.id,
                            path: "",
                            name: project.name,
                            depth: -1,
                            x: e.clientX,
                            y: e.clientY,
                          });
                        }
                      : undefined
                  }
                  draggable={dragArmed}
                  onDragStart={(e) => {
                    setDragId(project.id);
                    e.dataTransfer.effectAllowed = "move";
                  }}
                  onDragOver={(e) => {
                    if (dragId === null) return;
                    e.preventDefault();
                    if (overIdx !== index) setOverIdx(index);
                  }}
                  onDrop={(e) => {
                    if (dragId === null) return;
                    e.preventDefault();
                    dropAt(index);
                  }}
                  onDragEnd={() => {
                    setDragArmed(false);
                    setDragId(null);
                    setOverIdx(null);
                  }}
                >
                  {/* 글자 마크 하나가 두 일을 맡는다(Jay 2026-10-30 — 화살표·⠿ 자리가 없다): 누르면 폴더 접기, 누른 채 끌면 순서 바꾸기.
                      폴더 트리가 없는 프로젝트는 접을 것이 없어 누르면 줄을 누른 것과 같다. */}
                  <button
                    type="button"
                    className="proj-mark"
                    title={hasTree ? `${isCollapsed ? "누르면 폴더 펼치기" : "누르면 폴더 접기"} · 끌면 순서 변경` : "끌면 순서 변경"}
                    aria-label={hasTree ? (isCollapsed ? "폴더 펼치기" : "폴더 접기") : project.name}
                    aria-expanded={hasTree ? !isCollapsed : undefined}
                    onMouseDown={() => setDragArmed(true)}
                    onMouseUp={() => setDragArmed(false)}
                    onClick={(e) => {
                      if (!hasTree) return;
                      e.stopPropagation();
                      toggleCollapsed(project.id);
                    }}
                  >
                    <WorkspaceMark label={project.name} id={project.id} />
                  </button>
                  <span className="proj-name">{project.name}</span>
                  {marks}
                  {(fresh?.byProject[project.id] || 0) > 0 && (
                    <span className="proj-newcount" title="마지막 확인 이후 새로 공유됨">
                      +{fresh!.byProject[project.id]}
                    </span>
                  )}
                  <span className="proj-count">{creatorUid ? currentCountSnapshot?.projectCounts?.[project.id] ?? "—" : project.count}</span>
                </div>
                {/* 폴더 트리는 기본 상시 표시 — 프로젝트 단위 접기(▸)로만 숨긴다. */}
                {!isCollapsed && <SidebarFolderTree
                    state={folders[project.id]}
                    loading={folderLoading[project.id]}
                    counts={folderCounts?.[project.id]}
                    reviewCounts={showReviewCounts && tab === "team" ? folderReviewCounts?.[project.id] ?? null : undefined}
                    newCounts={fresh?.folderByProject[project.id]}
                    // 생성 폴더가 이 프로젝트일 때만 라임 줄. 아니면 없음.
                    selectedPath={genFolderIn(project.id) || ""}
                    viewedPath={viewedProjectId === project.id ? viewedPath : undefined}
                    seePath={split && projectActive ? seeFolder : undefined}
                    expanded={autoOpen
                      ? new Set([...(expandedFolders[project.id] || []), ...autoOpen.folders])
                      : expandedFolders[project.id] || new Set()}
                    onToggle={(path) => toggleProjectFolderNode(project.id, path)}
                    onSelect={(path) => selectFolder(project.id, path)}
                    onOpenTab={onOpenFolderTab ? (path) => onOpenFolderTab(project.id, path, project.name) : undefined}
                    onDropFolder={
                      onDropToFolder
                        ? (path, e) => {
                            // 복수 드래그(genlist, 쉼표구분)를 우선 — 없으면 단일(generation).
                            const genId =
                              e.dataTransfer.getData(DRAG_TYPES.generationList) ||
                              e.dataTransfer.getData(DRAG_TYPES.generation);
                            if (genId) onDropToFolder(project.id, path, genId);
                          }
                        : undefined
                    }
                    onContextMenu={
                      onFolderAction
                        ? (path, name, depth, e) => {
                            folderMenuAnchorRef.current = e.currentTarget as HTMLElement;
                            setFolderMenu({ projectId: project.id, path, name, depth, x: e.clientX, y: e.clientY });
                          }
                        : undefined
                    }
                    onDragFolder={
                      enableFolderDrag
                        ? (path, e) => {
                            setFolderMenu(null);
                            const payload = encodeSceneFolderDrag({
                              projectId: project.id,
                              projectName: project.name,
                              path,
                            });
                            if (!payload) return;
                            e.dataTransfer.setData(DRAG_TYPES.folder, payload);
                            e.dataTransfer.effectAllowed = "copy";
                          }
                        : undefined
                    }
                    isDisabled={(path) => isFolderDisabled(disabledFolders, project.id, path)}
                    onRowKeyDown={(path, e) => {
                      // d = 이 폴더(및 하위) 비활성(생략) 토글. 그 폴더 생성물이 회색·관리창 생략 연동.
                      //  길게 눌린 d 는 한 번만(켰다 껐다 하지 않게), 위에 창·메뉴가 떠 있으면 쉰다(lib/keyGate).
                      if (matchShortcut(e, "boardDisable") && !e.repeat && !backgroundKeysBlocked()) {
                        e.preventDefault();
                        toggleDisabledFolder(project.id, path);
                      }
                    }}
                />}
              </div>
            );
          })}
          {viewedFolder && !order.some((project) => project.id === viewedFolder.projectId) && (
            <div className="proj-tree-wrap" data-project-id={viewedFolder.projectId}
              title="다빈치 확인 위치 — 생성 워크스페이스와 목적지는 변경하지 않습니다">
              <div className="proj-row viewed-resolve state st-dv">
                <WorkspaceMark label={viewedFolder.projectName || "다빈치 확인 프로젝트"} id={viewedFolder.projectId} />
                <span className="proj-name">{viewedFolder.projectName || "다빈치 확인 프로젝트"}</span>
                <SideMark kind="dv" />
              </div>
              {viewedPath && <div className="side-folder-note resolve-viewed-path" data-resolve-viewed="true">📁 {viewedPath}</div>}
            </div>
          )}
          {archivedCount > 0 && (
            <div className="proj-archived">
              <button
                className="proj-archived-head"
                onClick={toggleArchived}
                title="보관한 프로젝트 — 펼칠 때만 불러옴(평소 로드 가벼움)"
              >
                {showArchived ? "▾" : "▸"} {tr("보관함")} ({archivedCount})
              </button>
              {showArchived &&
                archived.map((project) => {
                  const { className: markClass, marks } = projectMarks(project.id, activeId === project.id);
                  return (
                  <button
                    key={project.id}
                    className={"proj-row archived" + (activeId === project.id ? " on" : "") + markClass}
                    onMouseDown={(event) => { if (onOpenFolderTab && event.button === 1) event.preventDefault(); }}
                  onAuxClick={(event) => { if (onOpenFolderTab && event.button === 1) { event.preventDefault(); onOpenFolderTab(project.id, "", project.name); } }}
                  onClick={() => onFilter(project.id)} // 다시 눌러도 그 프로젝트(일반 줄과 같다 — Codex 코드 리뷰)
                    title={project.name}
                  >
                    <WorkspaceMark label={project.name} id={project.id} />
                    <span className="proj-name">{project.name}</span>
                    {marks}
                    <span className="proj-count">{creatorUid ? currentCountSnapshot?.projectCounts?.[project.id] ?? "—" : project.count}</span>
                  </button>
                  );
                })}
            </div>
          )}
        </div>
      </section>
      {folderMenu &&
        onFolderAction &&
        createPortal(
          <div
            ref={folderMenuRef}
            className="folder-ctx-menu"
            role="menu"
            tabIndex={-1}
            style={clampMenuPosition(
              folderMenu.x,
              folderMenu.y,
              window.innerWidth,
              window.innerHeight,
              FOLDER_MENU_W,
              folderMenuHeight((folderMenu.depth >= 0 ? save.kinds.length : 0) + (menuFresh.length ? 1 : 0)),
            )}
            onKeyDown={(e) => e.stopPropagation()}
            onContextMenu={(e) => e.preventDefault()}
          >
            <div className="folder-ctx-head">
              <div className="folder-ctx-name" title={folderMenu.path || folderMenu.name}>
                {folderMenu.name}
              </div>
              {canOpenFolder && (
                <button
                  type="button"
                  className="folder-ctx-open"
                  aria-label="원본 위치 열기"
                  title="원본 위치 열기 — 연결된 실제 폴더를 탐색기에서 엽니다"
                  onClick={async () => {
                    const m = folderMenu;
                    closeFolderMenu(true);
                    void onFolderAction("open-folder", m.projectId, m.path, m.name);
                  }}
                >
                  <span aria-hidden="true">📂</span>
                </button>
              )}
            </div>
            {/* 폴더 행(depth>=0)만 탭별 동작 단추. 프로젝트 행(depth -1)은 '모두 확인'만. */}
            {folderMenu.depth >= 0 &&
              save.kinds.map((kind, i) => (
                <button
                  key={kind}
                  disabled={!save.ready}
                  type="button"
                  autoFocus={i === 0}
                  className={"folder-ctx-btn tone-" + (kind === "save-finals" ? "final" : folderTone(folderMenu.depth))}
                  onClick={async () => {
                    const m = folderMenu;
                    closeFolderMenu(true);
                    if (!await ask(folderConfirmText(kind, m.name), { confirmLabel: folderMenuLabel(kind) })) return;
                    void onFolderAction(kind, m.projectId, m.path, m.name);
                  }}
                >
                  {folderMenuLabel(kind)}
                </button>
              ))}
            {menuFresh.length > 0 && (
              <button
                type="button"
                autoFocus={folderMenu.depth < 0}
                className="folder-ctx-btn tone-ack"
                title="이 범위에 새로 들어온 항목을 모두 확인한 것으로 표시합니다(카드 글로우·+N 배지 해제). 되돌릴 수 없지만 재공유되면 다시 새것이 됩니다."
                onClick={() => {
                  // 확인 기록은 로컬(계정별) — 서버 호출 없음. 한 번에 저장해 배지가 즉시 사라진다.
                  ackTeamFreshKeys(
                    menuFresh.map((it) => ({ ackKey: it.ack_key || it.id, sharedAt: it.shared_at })),
                  );
                  closeFolderMenu(true);
                }}
              >
                {ackAllLabel(menuFresh.length)}
              </button>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}
