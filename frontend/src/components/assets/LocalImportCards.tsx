import { CONFIRM_STALE, useScopedConfirm } from "../../lib/useScopedConfirm";
import { askNotice } from "../../lib/askConfirm";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactElement } from "react";
import { createPortal } from "react-dom";
import { api } from "../../api";
import { DRAG_TYPES } from "../../lib/dragTypes";
import { downloadOne } from "../../lib/download";
import { loadString, removeStorage, saveString } from "../../lib/storage";
import { STORAGE_KEYS } from "../../lib/storageKeys";
import type { AssetNode, InfoTarget, PreviewTarget } from "../../types";
import type { AssetDestinationResult, AssetDestinationSelection, AssetDestinationTarget } from "../../shared/contracts/assets";
import { MediaThumbnail } from "../MediaThumbnail";
import { FolderIcon } from "../FolderIcon";
import { assetFolderKind, assetPreviewTarget, FOLDER_KIND_TONE } from "./assetsViewModel";
import type { LocalAssetImport } from "./useAssetDropImport";
import { captureSubmissionScope, OperationContextChangedError } from "../../app/operationContext";
import { flashMsg } from "../../lib/flash";
import { useT } from "../../lib/i18n";
import { useEscapeClose } from "../../lib/useEscapeClose";
import { useOutsideMouseDown } from "../../lib/useOutsideMouseDown";
import { useKeyOwner } from "../../lib/keyGate";
import { markKeyHandled } from "../../lib/keyHandled";
import { clampMenuPosition } from "../../lib/folderContextMenu";
import { reportSourceLocationError } from "../../lib/sourceLocationFeedback";

type Control = (action: "approve" | "retarget" | "remove", items: AssetDestinationSelection[], target?: AssetDestinationTarget, context?: string) => Promise<AssetDestinationResult | undefined>;
// "a/b/c" → ["a", "a/b"] — 그 폴더가 보이게 펼쳐 둘 윗 갈래들.
const ancestors = (dir: string) => dir.split("/").slice(0, -1).map((_, index, parts) => parts.slice(0, index + 1).join("/"));
const NO_LINKED = new Set<string>();
const sourceProject = (item: LocalAssetImport) => item.sourceProject ?? "imports";
const selection = (items: LocalAssetImport[]) => items.flatMap(item => item.syncId && item.revision ? [{ sync_id: item.syncId, revision: item.revision }] : []);
const editable = (item: LocalAssetImport) => item.state === "held" || item.state === "retrying";

export function LocalImportCards({ items, workspaceId, onPreview, onInfo, onControl, project = "", projectId, tree = [], projects = [], linkedProjects = NO_LINKED, missingProjects = [] }: {
  items: LocalAssetImport[]; onPreview: (target: PreviewTarget) => void; onInfo?: (target: InfoTarget) => void;
  workspaceId?: string; onControl?: Control; project?: string; projectId?: string; tree?: AssetNode[]; projects?: string[];
  linkedProjects?: Set<string>; missingProjects?: string[];
}) {
  const t = useT();
  const box = useRef<HTMLElement>(null);
  const [focused, setFocused] = useState(false);
  useKeyOwner(focused && items.some(item => item.current()));
  const [picked, setPicked] = useState(new Map<string, LocalAssetImport>());
  const anchor = useRef<string>();
  const [menu, setMenu] = useState<{ id: string; rows: LocalAssetImport[]; x: number; y: number } | null>(null);
  const [sub, setSub] = useState(false);
  // 폴더 바꾸기(Jay 시안 v3 B): 프로젝트 고르기 칸 + 그 프로젝트의 폴더 트리.
  const [pickProject, setPickProject] = useState("");
  const [pickTree, setPickTree] = useState<AssetNode[] | null>(null);
  const [projectList, setProjectList] = useState(false);
  const [openDirs, setOpenDirs] = useState(new Set<string>());
  const pickerEpoch = useRef(0);
  const [recent, setRecent] = useState<AssetDestinationTarget[]>([]);
  const [busy, setBusy] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  // 폴더 바꾸기를 펼치면 메뉴가 길어진다 — 실제 높이로 다시 맞춰 화면 아래로 나가지 않게(묶음 리뷰 R5)
  const [menuHeight, setMenuHeight] = useState(350);
  useLayoutEffect(() => {
    const height = menuRef.current?.offsetHeight;
    if (height && height !== menuHeight) setMenuHeight(height);
  });
  const closeMenu = (refocus: boolean) => {
    pickerEpoch.current++;
    setMenu(null); setSub(false); setPickProject(""); setPickTree(null); setProjectList(false);
    if (refocus) box.current?.focus({ preventScroll: true });
  };
  useEscapeClose(() => closeMenu(true), !!menu, true, true);
  useOutsideMouseDown(menuRef, () => closeMenu(false), !!menu, undefined, true);
  const visible = items.filter(item => item.current());
  const context = visible.find(item => item.context)?.context;
  useLayoutEffect(() => { setPicked(new Map()); closeMenu(false); setRecent([]); anchor.current = undefined; }, [context]);
  // 목록이 갱신돼도 선택한 당시의 목적지와 버전만 사용한다.
  const live = new Map(visible.map(item => [item.id, item]));
  const unchanged = (row: LocalAssetImport) => {
    const next = live.get(row.id);
    return row.current() && next && !next.doneAt && row.syncId === next.syncId && row.context === next.context
      && row.revision === next.revision && row.project === next.project && row.dir === next.dir
      && row.destinationValid === next.destinationValid && row.state === next.state;
  };
  const unchangedRef = useRef(unchanged);
  unchangedRef.current = unchanged;
  useLayoutEffect(() => {
    if (menu && !menu.rows.every(unchanged)) closeMenu(false);
    if (![...picked.values()].every(unchanged)) {
      setPicked(new Map([...picked].filter(([, row]) => unchanged(row))));
      anchor.current = undefined;
    }
  }, [items, picked, menu]);
  const dragPayload = useRef<string | null>(null);
  const clearDrag = useCallback(() => {
    if (dragPayload.current && loadString(STORAGE_KEYS.assetsDrag) === dragPayload.current) removeStorage(STORAGE_KEYS.assetsDrag);
    dragPayload.current = null;
  }, []);
  useEffect(() => clearDrag, [clearDrag]);
  useEffect(() => { clearDrag(); }, [context, clearDrag]);
  useEffect(() => { if (!visible.length) clearDrag(); }, [items, clearDrag]);
  const ask = useScopedConfirm(context, workspaceId, project, projectId, picked, busy);
  if (!visible.length) return null;
  const chosen = visible.flatMap(item => picked.has(item.id) && !item.doneAt ? [picked.get(item.id)!] : []);
  const menuItems = menu?.rows ?? chosen;
  const focusItem = visible.find(item => item.id === menu?.id) ?? chosen[0];
  const preview = (item: LocalAssetImport) => {
    if (!item.current()) return;
    const nodes: AssetNode[] = visible.filter(row => sourceProject(row) === sourceProject(item)).map(row => ({ path: row.localPath, name: row.name, type: row.type }));
    const target = assetPreviewTarget(sourceProject(item), nodes, { path: item.localPath, name: item.name, type: item.type });
    if (target) onPreview(target);
  };
  const control = async (action: "approve" | "retarget" | "remove", selected: LocalAssetImport[], target?: AssetDestinationTarget) => {
    const missing = action === 'approve' ? selected.filter(item => editable(item) && item.destinationValid === false).length : 0;
    if (action === 'approve') selected = selected.filter(item => editable(item) && item.destinationValid !== false);
    if (missing && !selected.length) flashMsg(t("{n}장은 폴더를 정하세요").replace("{n}", String(missing)));
    if (busy || !onControl || !selection(selected).length || !selected.every(item => item.current())) return;
    if (action === "remove" && !await ask(t("보관 대기에서 삭제합니다. 이 PC 파일과 이미 복사된 파일은 남습니다."), { confirmLabel: "삭제", danger: true })) return;
    if (action === "remove" && !selected.every(unchangedRef.current)) return void askNotice(CONFIRM_STALE);
    closeMenu(true); setBusy(true);
    try {
      const result = await onControl(action, selection(selected), target, selected[0]?.context);
      if (missing && result && selected.every(item => item.current())) flashMsg(t("{n}장은 폴더를 정하세요").replace("{n}", String(missing)));
      if (target && result?.results.some(item => item.result === "retargeted") && selected.every(item => item.current()))
        setRecent(previous => [target, ...previous.filter(row => JSON.stringify(row) !== JSON.stringify(target))].slice(0, 8));
    } finally { setBusy(false); }
  };
  const approveItems = menuItems.filter(item => editable(item) && item.destinationValid !== false);
  const retargetItems = menuItems.filter(editable);
  const removeItems = menuItems.filter(item => ["held", "queued", "retrying"].includes(item.state));
  const copy = async () => {
    closeMenu(true);
    try {
      if (!menuItems.every(item => item.current())) return;
      const projects = new Set(menuItems.map(sourceProject));
      if (projects.size !== 1) { flashMsg(t("원본은 프로젝트별로 나눠 복사하세요")); return; }
      const { count } = await api.clipboardCopyFiles(sourceProject(menuItems[0]), menuItems.map(item => item.localPath));
      if (menuItems.every(item => item.current())) flashMsg(t("{n}개 복사 · {m}개 제외")
        .replace("{n}", String(count)).replace("{m}", String(menuItems.length - count)));
    } catch (error) { if (menuItems.every(item => item.current())) flashMsg(String(error)); }
  };
  const download = async () => {
    closeMenu(true);
    const scope = captureSubmissionScope({ scope: "unknown", id: null, name: null });
    const assertCurrent = () => { if (!scope.isCurrent?.() || !menuItems.every(item => item.current())) throw new OperationContextChangedError(); };
    try {
      for (const item of menuItems) {
        assertCurrent();
        await downloadOne(api.assetFileUrl(sourceProject(item), item.localPath), item.name, undefined, false, { context: scope.operation!, assertCurrent });
      }
    } catch (error) { try { assertCurrent(); flashMsg(String(error)); } catch { /* Previous account. */ } }
  };
  const count = (label: string, n: number) => `${t(label)} · ${t("{n}장").replace("{n}", String(n))}`;
  // 폴더 바꾸기 목록 = 위쪽 프로젝트 칸과 같은 목록(직접 추가 + 이 워크스페이스 프로젝트 설정). 보관 대상이 아닌 imp/cap·찾을 수 없는 폴더는 뺀다.
  const kind = (name: string) => assetFolderKind(name, linkedProjects, missingProjects);
  const choices = projects.filter(name => name !== "imp/cap" && kind(name) !== "missing");
  const here = new Set(retargetItems.map(item => `${item.project}\u0000${item.dir}`));
  const showProject = (name: string) => {
    const epoch = ++pickerEpoch.current;
    setProjectList(false); setPickProject(name); setPickTree(null);
    setOpenDirs(new Set(retargetItems.filter(item => item.project === name).flatMap(item => ancestors(item.dir))));
    if (!name || name === project) return;
    const scope = captureSubmissionScope({ scope: "unknown", id: null, name: null });
    void api.assetTree(name).then(result => { if (scope.isCurrent?.() && pickerEpoch.current === epoch) setPickTree(result.children); })
      .catch(() => { if (scope.isCurrent?.() && pickerEpoch.current === epoch) flashMsg(t("폴더 목록을 읽지 못했어요")); });
  };
  // 처음 보이는 프로젝트 = 카드가 지금 들어갈 프로젝트 → 지금 보는 프로젝트 → 목록 첫 항목.
  const toggleSub = () => {
    if (sub) { pickerEpoch.current++; setSub(false); setProjectList(false); return; }
    setSub(true);
    showProject([focusItem?.project, project].find(name => !!name && choices.includes(name)) ?? choices[0] ?? "");
  };
  const targetFor = (dir: string): AssetDestinationTarget => pickProject === project ? { project, project_id: projectId, dir } : { project: pickProject, dir };
  const retargetTo = (target: AssetDestinationTarget) => void control("retarget", retargetItems, target);
  const treeRow = (dir: string, label: string, depth: number, kids: boolean) => {
    const open = openDirs.has(dir), current = here.has(`${pickProject}\u0000${dir}`);
    return <div key={`dir-${dir}`} className={`asset-local-tree-row${current ? " current" : ""}`} style={{ paddingLeft: 4 + depth * 16 }}>
      {Array.from({ length: depth }, (_, index) => <span key={index} className="asset-local-tree-guide" style={{ left: 10 + index * 16 }} />)}
      {kids ? <button type="button" className="asset-local-tree-chev" aria-expanded={open} aria-label={t(open ? "하위 폴더 접기" : "하위 폴더 펼치기")}
        onClick={() => setOpenDirs(previous => { const next = new Set(previous); if (next.has(dir)) next.delete(dir); else next.add(dir); return next; })}>{open ? "▾" : "▸"}</button>
        : <span className="asset-local-tree-chev" />}
      <button type="button" role="menuitem" className="preview-menu-item asset-local-tree-name" disabled={busy || !retargetItems.length} onClick={() => retargetTo(targetFor(dir))}>
        <FolderIcon width={15} height={12} /><span>{label}</span>{current && <span className="asset-local-now">{t("지금")}</span>}
      </button>
    </div>;
  };
  const dirRows = (nodes: AssetNode[], depth: number): ReactElement[] => nodes.flatMap(node => {
    if (node.type !== "dir") return [];
    const kids = (node.children ?? []).some(child => child.type === "dir");
    return [treeRow(node.path, node.name, depth, kids), ...(kids && openDirs.has(node.path) ? dirRows(node.children ?? [], depth + 1) : [])];
  });
  const shownTree = pickProject === project ? tree : pickTree ?? [];
  return <section ref={box} className="asset-local-imports" tabIndex={0} aria-label={t("로컬 보관 중인 파일")}
    onFocus={() => setFocused(true)} onBlur={event => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setFocused(false); }}
    onPointerDown={event => event.stopPropagation()} onMouseDown={event => event.stopPropagation()}
    onDoubleClick={event => event.stopPropagation()} onDragStart={event => event.stopPropagation()}
    onKeyDown={event => {
      event.stopPropagation();
      if (event.target instanceof HTMLElement && event.target.closest("input,select,textarea,[role=menu]")) return;
      const key = event.key.toLowerCase();
      if (!["escape", "a", "enter", "delete", "i"].includes(key)) return;
      markKeyHandled(event.nativeEvent);
      if (key === "a" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); setPicked(new Map(visible.filter(item => !item.doneAt).map(item => [item.id, item]))); }
      else if (key === "escape") { event.preventDefault(); setPicked(new Map()); }
      else if (key === "enter") { event.preventDefault(); void control("approve", chosen.filter(editable)); }
      else if (key === "delete") { event.preventDefault(); void control("remove", chosen.filter(item => ["held", "queued", "retrying"].includes(item.state))); }
      else if (key === "i" && chosen[0]) { event.preventDefault(); preview(chosen[0]); }
    }}>
    <header>{t("로컬 사용 가능 · 폴더 보관 대기 {n}건 · {m}개 고름").replace("{n}", String(visible.length)).replace("{m}", String(chosen.length))}</header>
    <div className="asset-local-cards" role="listbox" aria-label={t("로컬 보관 중인 파일")} aria-multiselectable>{visible.map(item => {
      const missing = item.destinationValid === false;
      const connection = ["asset_root_unreachable", "asset_root_check_busy"].includes(item.errorCode ?? "");
      const label = item.state === "held" ? t(item.errorCode === "asset_content_changed" ? "보관한 파일이 바뀌어 멈춤" : "올리기 대기") : item.state === "ready" ? t("보냄 ✓") : item.state === "removed" ? t("삭제")
        : connection ? t("폴더 연결을 확인하세요") : item.state === "retrying" ? t("올리기 실패 · 다시 올리기")
        : item.state === "registration_failed" ? t("보관 등록 실패 · 다시 놓으세요") : t("올리는 중");
      return <article key={item.id} role="option" tabIndex={-1} aria-selected={picked.has(item.id)} aria-disabled={!!item.doneAt} aria-label={item.name}
        className={`asset-local-card ${picked.has(item.id) ? "selected" : ""} ${missing ? "missing" : ""}`}
        draggable={!item.doneAt} onDragEnd={clearDrag}
        onClick={event => {
          event.currentTarget.focus();
          if (item.doneAt) return;
          if (event.shiftKey && anchor.current) {
            const start = visible.findIndex(row => row.id === anchor.current), end = visible.indexOf(item);
            const range = visible.slice(Math.max(0, Math.min(start, end)), Math.max(start, end) + 1).filter(row => !row.doneAt).map(row => [row.id, row] as const);
            setPicked(previous => new Map(event.ctrlKey || event.metaKey ? [...previous, ...range] : range));
          } else if (event.ctrlKey || event.metaKey) setPicked(previous => { const next = new Map(previous); if (next.has(item.id)) next.delete(item.id); else next.set(item.id, item); return next; });
          else setPicked(new Map([[item.id, item]]));
          if (!event.shiftKey) anchor.current = item.id;
        }}
        onDoubleClick={() => preview(item)} onContextMenu={event => {
          event.preventDefault(); event.stopPropagation();
          if (item.doneAt) return;
          const rows = picked.has(item.id) ? chosen : [item];
          setPicked(new Map(rows.map(row => [row.id, row]))); setMenu({ id: item.id, rows, x: event.clientX, y: event.clientY });
        }} onDragStart={event => {
          event.stopPropagation();
          if (!item.current()) { event.preventDefault(); return; }
          clearDrag();
          const dragging = picked.has(item.id) ? chosen : [item];
          const payload = JSON.stringify(dragging.map(row => ({ project: sourceProject(row), path: row.localPath, name: row.name,
            type: row.type, file_path: `asset:${sourceProject(row)}|${row.localPath}`, asset_content_id: row.assetContentId })));
          event.dataTransfer.effectAllowed = "copyMove";
          event.dataTransfer.setData(DRAG_TYPES.asset, payload);
          if (item.context && selection(dragging).length) event.dataTransfer.setData(DRAG_TYPES.assetDestination, JSON.stringify({ context: item.context, workspaceId, items: selection(dragging) }));
          try { saveString(STORAGE_KEYS.assetsDrag, payload); dragPayload.current = payload; } catch { /* Custom drag still works. */ }
        }}>
        <div className="asset-local-thumb">
          <MediaThumbnail thumb={item.type === "audio" ? null : api.assetThumbUrl(sourceProject(item), item.localPath, 256)}
            isVideo={item.type === "video"} src={api.assetFileUrl(sourceProject(item), item.localPath)} alt={item.name} retrySrcOnThumbError fallback={<span>{item.type === "audio" ? t("오디오") : item.name}</span>} />
          {["queued", "copying"].includes(item.state) && <span className="asset-local-progress" role="progressbar" aria-label={t("올리는 중")} />}
        </div>
        <div className="asset-local-line">
          <strong title={item.name}>{item.name}</strong>
          <span className={`asset-local-pill state-${item.state}`} title={connection ? label : undefined}>{label}</span>
        </div>
        <span className={missing ? "asset-local-error" : "asset-local-destination"}>{missing ? t("폴더를 정하세요") : `→ ${item.project} / ${item.dir || t("최상위 폴더")}`}</span>
      </article>;
    })}</div>
    {menu && focusItem && createPortal(<div ref={menuRef} className="preview-menu agv-card-menu asset-local-menu" role="menu"
      style={clampMenuPosition(menu.x, menu.y, window.innerWidth, window.innerHeight, 320, menuHeight)}
      onPointerDown={event => event.stopPropagation()} onPointerUp={event => event.stopPropagation()} onMouseDown={event => event.stopPropagation()}
      onDoubleClick={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}
      onContextMenu={event => { event.preventDefault(); event.stopPropagation(); }}>
      <div className="folder-ctx-name">{focusItem.name}</div>
      <button type="button" role="menuitem" autoFocus className="preview-menu-item" onClick={() => { closeMenu(true); preview(focusItem); }}>{t("크게 보기")}<kbd>I</kbd></button>
      <button type="button" role="menuitem" className="preview-menu-item" disabled={!onInfo} onClick={() => { closeMenu(true); if (focusItem.current()) onInfo?.({ kind: "file", project: sourceProject(focusItem), node: { path: focusItem.localPath, name: focusItem.name, type: focusItem.type }, x: menu.x, y: menu.y }); }}>{t("정보")}</button>
      <button type="button" role="menuitem" className="preview-menu-item" onClick={() => void copy()}>{menuItems.length > 1 ? count("원본 복사", menuItems.length) : t("원본 복사")} · {t("최대 20개")}<kbd>{t("붙이기 Ctrl+V")}</kbd></button>
      {menuItems.length === 1 && <button type="button" role="menuitem" className="preview-menu-item" onClick={() => { closeMenu(true); if (focusItem.current()) api.revealAsset(sourceProject(focusItem), focusItem.localPath).catch(reportSourceLocationError); }}>{t("원본 위치 열기")}</button>}
      <button type="button" role="menuitem" className="preview-menu-item" onClick={() => void download()}>{menuItems.length > 1 ? count("다운로드", menuItems.length) : t("다운로드")}</button>
      <hr />
      <button type="button" role="menuitem" className="preview-menu-item" disabled={busy || !onControl || !selection(approveItems).length} onClick={() => void control("approve", menuItems.filter(editable))}>{count("폴더에 넣기", approveItems.length)}<kbd>Enter</kbd></button>
      <button type="button" role="menuitem" className="preview-menu-item" aria-haspopup="menu" aria-expanded={sub} disabled={busy || !onControl || !selection(retargetItems).length} onClick={toggleSub}>{count("폴더 바꾸기", retargetItems.length)}<kbd>›</kbd></button>
      {sub && <div className="asset-local-submenu" role="menu" aria-label={t("폴더 바꾸기")}>
        {recent.length > 0 && <>
          <div className="folder-ctx-name">{t("최근")}</div>
          {recent.map((target, index) => <button key={`recent-${index}`} type="button" role="menuitem" className="preview-menu-item asset-local-recent"
            disabled={busy || !retargetItems.length} onClick={() => retargetTo(target)}>
            <FolderIcon width={15} height={12} tone={FOLDER_KIND_TONE[kind(target.project)]} />
            <span><span className="asset-local-crumb">{target.project} › </span>{target.dir ? target.dir.split("/").join(" › ") : t("최상위 폴더")}</span>
          </button>)}
          <hr />
        </>}
        {pickProject && <>
          <button type="button" className="asset-local-project" aria-haspopup="listbox" aria-expanded={projectList} onClick={() => setProjectList(value => !value)}>
            <span className="asset-local-project-label">{t("프로젝트")}</span>
            <FolderIcon width={15} height={12} tone={FOLDER_KIND_TONE[kind(pickProject)]} />
            <span className={`asset-local-project-name kind-${kind(pickProject)}`}>{pickProject}</span>
            <span aria-hidden="true">{projectList ? "▴" : "▾"}</span>
          </button>
          {projectList && <div className="asset-local-project-list" role="listbox" aria-label={t("프로젝트")}>
            {choices.map(name => <button key={name} type="button" role="option" aria-selected={name === pickProject}
              className={`asset-local-project-option${name === pickProject ? " selected" : ""}`} onClick={() => showProject(name)}>
              <FolderIcon width={15} height={12} tone={FOLDER_KIND_TONE[kind(name)]} />
              <span className={`asset-local-project-name kind-${kind(name)}`}>{name}</span>
              <span className="asset-local-kind-note">{t(kind(name) === "linked" ? "프로젝트 설정" : "직접 추가")}</span>
            </button>)}
          </div>}
          {treeRow("", t("최상위 폴더"), 0, false)}
          {dirRows(shownTree, 0)}
        </>}
      </div>}
      <button type="button" role="menuitem" className="preview-menu-item asset-local-delete" disabled={busy || !onControl || !selection(removeItems).length} onClick={() => void control("remove", removeItems)}>{count("삭제", removeItems.length)}<kbd>Del</kbd></button>
    </div>, document.body)}
  </section>;
}
