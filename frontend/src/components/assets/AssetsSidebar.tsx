import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import { api } from "../../api";
import { mainWindowPresent } from "../../lib/popupWindows";
import type { WorkspaceCommandTarget } from "../../lib/workspaceCommand";
import { cachedWorkspaceOptions, fetchWorkspaceOptions } from "../../lib/workspaceOptionsCache";
import { clampMenuPosition, FOLDER_MENU_W, folderMenuHeight, folderTone } from "../../lib/folderContextMenu";
import { useT } from "../../lib/i18n";
import { reportSourceLocationError } from "../../lib/sourceLocationFeedback";
import { useEscapeClose } from "../../lib/useEscapeClose";
import { useOutsideMouseDown } from "../../lib/useOutsideMouseDown";
import type { AssetMeta, AssetNode } from "../../types";
import { SideMark } from "../common/FolderTreeView";
import { WorkspaceMark } from "../common/WorkspaceMark";
import { FolderIcon } from "../FolderIcon";
import { assetFileCount, FolderTree } from "./FolderTree";
import { DRAG_TYPES } from "../../lib/dragTypes";
import { encodeSceneFolderDrag } from "../../lib/sceneSet";
import { FOLDER_KIND_TONE, type AssetFolderKind, type AssetTypeFilter } from "./assetsViewModel";
import { useAssetFolderDrop } from "./useAssetDropImport";
import type { AssetDestinationSelection } from "../../shared/contracts/assets";

export function AssetsSidebar({
  project,
  projectId,
  folderKind,
  typeFilter,
  dir,
  meta,
  sourceOnly,
  onRoot,
  loading,
  tree,
  expanded,
  onToggleDir,
  onSelectDir,
  onOpenTab,
  onDropFiles,
  onDropGenerations,
  onDropDestinations,
  workspaceId,
  onPickWorkspace,
}: {
  project: string;
  projectId?: string; // PM 프로젝트 id — 마크 색이 메인과 같아진다. 수동 등록 폴더에는 없다
  folderKind: AssetFolderKind;
  typeFilter: AssetTypeFilter;
  dir: string;
  meta: Record<string, AssetMeta>;
  sourceOnly: boolean;
  onRoot: () => void;
  loading: boolean;
  tree: AssetNode[];
  expanded: Set<string>;
  onToggleDir: (path: string) => void;
  onSelectDir: (path: string) => void;
  onOpenTab?: (path: string) => void;
  onDropFiles?: (files: File[], dir: string) => void;
  onDropGenerations?: (ids: string[], dir: string) => void;
  onDropDestinations?: (context: string, items: AssetDestinationSelection[], dir: string) => void;
  workspaceId?: string; // 지금 고른 팀 워크스페이스
  onPickWorkspace?: (workspace: WorkspaceCommandTarget) => void; // 있으면 본창이 없을 때 맨 윗줄이 워크스페이스 목록을 연다
}) {
  // 타입 필터 행(All/Image/Video/Audio)은 하단 바의 4점 슬라이더로 대체됐고(Jay 요청),
  // 프로젝트 선택 드롭다운은 헤더 경로 첫 자리로 갔다. typeFilter 는 트리 배지 계산용.
  const count = useMemo(() => assetFileCount(tree, typeFilter, meta, sourceOnly), [tree, typeFilter, meta, sourceOnly]);
  const missing = folderKind === "missing";
  const atRoot = dir === "" && !missing;
  const t = useT();
  const folderDrop = useAssetFolderDrop(missing ? undefined : onDropFiles, missing ? undefined : onDropGenerations, missing ? undefined : onDropDestinations, workspaceId);
  // 폴더 줄 우클릭 → '원본 위치 열기'. 모양은 워크스페이스·공유 탭의 폴더 메뉴와 같다(Jay 2026-11-20 맞춤 2) — 이름 + 깊이별 색 알약.
  //  원격 접속에서는 서버 PC 의 탐색기를 열지 않으므로 메뉴 없이 브라우저 기본 메뉴 그대로 둔다(같은 기준 — 최종 판정은 백엔드 로컬 가드).
  //  닫기: Esc(초점은 연 줄로 — 안 그러면 body 로 빠져 전역 단축키로 샌다), 바깥 누름, Tab 으로 빠져나감.
  const [folderMenu, setFolderMenu] = useState<{ path: string; name: string; depth: number; x: number; y: number } | null>(null);
  const folderMenuRef = useRef<HTMLDivElement>(null);
  const menuAnchorRef = useRef<HTMLElement | null>(null);
  const closeFolderMenu = (restoreFocus: boolean) => {
    setFolderMenu(null);
    if (restoreFocus) menuAnchorRef.current?.focus();
  };
  useEscapeClose(() => closeFolderMenu(true), !!folderMenu, true, true);
  useOutsideMouseDown(folderMenuRef, () => closeFolderMenu(false), !!folderMenu, undefined, true);
  // 본창 없이 이 창만 떠 있으면(트레이 MV Assets) 맨 윗줄을 눌러 워크스페이스를 고른다(Jay 2026-12-16). 본창이 있으면 지금처럼 맨 위 폴더로 —
  //  공간은 본창에서 바꾸고 이 창이 따라간다. 본창이 뜨고 지는 것은 이 창이 모르므로 열 때·초점·줄에 손이 갈 때 다시 본다.
  const [standalone, setStandalone] = useState(false);
  const checkStandalone = useCallback(() => {
    if (!onPickWorkspace) return;
    void mainWindowPresent().then((main) => setStandalone(!main));
  }, [onPickWorkspace]);
  useEffect(() => {
    checkStandalone();
    window.addEventListener("focus", checkStandalone);
    return () => window.removeEventListener("focus", checkStandalone);
  }, [checkStandalone]);
  const [wsMenu, setWsMenu] = useState<{ x: number; y: number } | null>(null);
  const [wsOptions, setWsOptions] = useState(() => cachedWorkspaceOptions() ?? []);
  const [wsLoading, setWsLoading] = useState(() => !cachedWorkspaceOptions());
  const wsMenuRef = useRef<HTMLDivElement>(null);
  const rootRowRef = useRef<HTMLButtonElement>(null);
  useEscapeClose(() => setWsMenu(null), !!wsMenu, true, true);
  useOutsideMouseDown(wsMenuRef, () => setWsMenu(null), !!wsMenu, rootRowRef, true); // 줄을 다시 누르면 닫기는 줄의 클릭이 한다
  const canOpenFolder = ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname);
  const openFolderMenu = canOpenFolder
    ? (path: string, name: string, depth: number, e: MouseEvent) => {
        menuAnchorRef.current = e.currentTarget as HTMLElement;
        setFolderMenu({ path, name, depth, x: e.clientX, y: e.clientY });
      }
    : undefined;
  return (
    <aside className="assets-tree">
      <div className="proj-tree-wrap">
        {/* 맨 윗줄 = 메인 프로젝트 줄과 같은 모양 — 마크·이름·개수(Jay 2026-11-02). 개수는 어셋 파일 수다.
            프로젝트가 아닌 폴더는 프로젝트 마크 대신 폴더 아이콘을 쓰고, 찾을 수 없으면 셀 파일이 없어 개수도 뺀다. */}
        <button
          type="button"
          className={"proj-row open assets-root-row" + (missing ? " missing" : atRoot ? " state st-see" : "")}
          title={project}
          {...folderDrop("", project)}
          draggable={!missing && !!project && project !== "imp/cap"}
          onDragStart={(e) => {
            const payload = encodeSceneFolderDrag({ kind: "asset", project, projectId, path: "" });
            if (!payload) { e.preventDefault(); return; }
            e.dataTransfer.effectAllowed = "copy";
            e.dataTransfer.setData(DRAG_TYPES.assetFolder, payload);
          }}
          ref={rootRowRef}
          aria-haspopup={standalone ? "menu" : undefined}
          onPointerEnter={checkStandalone}
          onFocus={checkStandalone}
          onClick={(e) => {
            if (!standalone) return onRoot();
            if (wsMenu) return setWsMenu(null);
            const at = e.currentTarget.getBoundingClientRect();
            setWsMenu({ x: at.left, y: at.bottom + 4 });
            fetchWorkspaceOptions().then(setWsOptions, () => {}).finally(() => setWsLoading(false));
          }}
          onMouseDown={(e) => { if (e.button === 1 && onOpenTab) e.preventDefault(); }}
          onAuxClick={(e) => { if (e.button === 1 && onOpenTab) { e.preventDefault(); onOpenTab(""); } }}
        >
          {folderKind === "manual" || missing
            ? <FolderIcon width={18} height={15} tone={FOLDER_KIND_TONE[folderKind]} />
            : project && <WorkspaceMark label={project} id={projectId || project} />}
          <span className="proj-name">{project || "…"}</span>
          {standalone && <span className="assets-ws-caret" aria-hidden="true">▾</span>}
          {atRoot && <SideMark kind="see" />}
          {!loading && !missing && <span className="proj-count">{count}</span>}
        </button>
        {loading ? (
          <div className="assets-loading">로딩</div>
        ) : (
          <FolderTree
            nodes={tree}
            current={dir}
            onSelect={onSelectDir}
            onOpenTab={onOpenTab}
            expanded={expanded}
            onToggle={onToggleDir}
            typeFilter={typeFilter}
            meta={meta}
            sourceOnly={sourceOnly}
            project={project}
            projectId={projectId}
            onContextMenu={openFolderMenu}
            fileDropProps={onDropFiles || onDropGenerations || onDropDestinations ? folderDrop : undefined}
          />
        )}
      </div>
      {folderMenu &&
        createPortal(
          <div
            ref={folderMenuRef}
            className="folder-ctx-menu assets-tree-menu"
            role="menu"
            style={clampMenuPosition(folderMenu.x, folderMenu.y, window.innerWidth, window.innerHeight, FOLDER_MENU_W, folderMenuHeight(1))}
            onKeyDown={(e) => e.stopPropagation()}
            onContextMenu={(e) => e.preventDefault()}
          >
            <div className="folder-ctx-head">
              <div className="folder-ctx-name" title={folderMenu.path}>{folderMenu.name}</div>
            </div>
            <button
              type="button"
              role="menuitem"
              autoFocus
              className={"folder-ctx-btn tone-" + folderTone(folderMenu.depth)}
              title={t("원본 위치 열기 — 연결된 실제 폴더를 탐색기에서 엽니다")}
              onClick={() => {
                const path = folderMenu.path;
                closeFolderMenu(true);
                api.revealAsset(project, path).catch(reportSourceLocationError);
              }}
            >
              📂 {t("원본 위치 열기")}
            </button>
          </div>,
          document.body,
        )}
      {wsMenu &&
        createPortal(
          <div ref={wsMenuRef} className="scene-ws-menu" role="menu" style={{ left: wsMenu.x, top: wsMenu.y }}>
            {wsLoading && !wsOptions.length ? <div className="scene-ws-empty">불러오는 중</div> : null}
            {!wsLoading && !wsOptions.length ? <div className="scene-ws-empty">고를 수 있는 워크스페이스가 없습니다.</div> : null}
            {wsOptions.map((option) => (
              <button
                type="button"
                role="menuitem"
                key={option.id}
                className={"scene-ws-item" + (option.id === workspaceId ? " on" : "")}
                onClick={() => {
                  setWsMenu(null);
                  if (option.id !== workspaceId) onPickWorkspace?.(option);
                }}
              >
                <WorkspaceMark label={option.name} id={option.id} />
                <span className="scene-ws-item-name">{option.name}</span>
              </button>
            ))}
          </div>,
          document.body,
        )}
    </aside>
  );
}
