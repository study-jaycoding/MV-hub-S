import { Fragment, memo, useEffect, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { createPortal } from "react-dom";
import type { Scene } from "../../lib/scenes";
import { ancestors, childrenOf, descendantsOf, detachedPages, entryOf, hasChildren, hasPageCards, isOrphan, PAGE_EXPORT_MESSAGE, pageParentId, rootOf, topLevelScenes } from "../../lib/scenePages";
import { PageDeleteBlocked } from "./ScenePagePath";
import { buildSceneKeepPreview } from "../../lib/sceneKeep";
import { normalizeSceneWorkspace, normalizeTabFolder, sceneWorkspaceLabel, tabRowItems, type SceneWorkspace } from "../../lib/sceneWorkspace";
import { cachedWorkspaceOptions } from "../../lib/workspaceOptionsCache";
import { STORAGE_KEYS } from "../../lib/storageKeys";
import { useT } from "../../lib/i18n";
import { useModalFocus } from "../../lib/keyGate";
import { useEscapeClose } from "../../lib/useEscapeClose";
import { WorkspaceMark } from "../common/WorkspaceMark";
import { CanvasIcon, CanvasToolIcon, GridIcon, ListIcon } from "../common/ViewIcons";
import { CanvasFloatIcon } from "../TopBar";
import { HostConfirm } from "../common/HostConfirm";
import { SceneWorkspaceMenu, type SceneMenuTarget } from "./SceneWorkspaceMenu";

interface Props {
  scenes: Scene[];
  activeId: string | null;
  detachedIds: ReadonlySet<string>;
  canEdit: (id: string) => boolean;
  canAdd: () => boolean;
  onOpen: (id: string) => boolean;
  onAdd: () => string | null;
  onRename: (id: string, name: string) => boolean;
  onDelete: (id: string) => void;
  onAssignWorkspace: (id: string, workspace: SceneWorkspace | null) => void;
  onDetach: (id: string, x: number, y: number) => Promise<{ ok: boolean }>;
  onAction: (id: string, action: "keep" | "export") => void;
  allowKeep: boolean;
}

const previews = new WeakMap<Scene, ReturnType<typeof buildSceneKeepPreview>>();
const Preview = memo(function Preview({ scene }: { scene: Scene }) {
  const preview = previews.get(scene) ?? buildSceneKeepPreview(scene.cards);
  previews.set(scene, preview);
  return <span className="canvas-list-minimap" aria-hidden="true">{preview.map(([kind, x, y, w, h], i) =>
    <span key={i} className={`scene-minimap-card k-${kind}`} style={{ left: `${x / 10}%`, top: `${y / 10}%`, width: `${w / 10}%`, height: `${h / 10}%` }} />
  )}</span>;
});

function NameInput({ scene, created, onSave, onOpen, onDone, canEdit }: {
  scene: Scene; created: boolean; onSave: Props["onRename"]; onOpen: Props["onOpen"];
  onDone: () => void; canEdit: Props["canEdit"];
}) {
  const t = useT();
  const [name, setName] = useState(scene.name);
  const ref = useRef<HTMLInputElement>(null);
  const finished = useRef(false);
  const composing = useRef(false);
  useLayoutEffect(() => { ref.current?.focus(); ref.current?.select(); }, []);
  const finish = (open: boolean, cancel = false) => {
    if (finished.current) return;
    if (!canEdit(scene.id)) { finished.current = true; onDone(); return; }
    const next = name.trim() || scene.name;
    if (!cancel && next !== scene.name && !onSave(scene.id, next)) return;
    finished.current = true;
    onDone();
    if (open) onOpen(scene.id);
  };
  return <input ref={ref} className="canvas-list-name-input" aria-label={t("캔버스 이름")} value={name}
    onChange={event => setName(event.target.value)} onBlur={() => finish(false)}
    onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }}
    onKeyDown={event => {
      event.stopPropagation();
      if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === "Enter") { event.preventDefault(); finish(created); }
      if (event.key === "Escape") { event.preventDefault(); finish(created, true); }
    }} />;
}

function Menu({ x, y, label, onClose, children }: { x: number; y: number; label?: string; onClose: () => void; children: React.ReactNode }) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });
  useModalFocus(ref);
  useEscapeClose(onClose, true, true, true);
  useLayoutEffect(() => {
    const place = () => {
      const rect = ref.current?.getBoundingClientRect();
      setPos({ left: Math.max(8, Math.min(x, innerWidth - (rect?.width ?? 240) - 8)),
        top: Math.max(8, Math.min(y, innerHeight - (rect?.height ?? 300) - 8)) });
    };
    place(); window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [x, y]);
  useEffect(() => {
    const outside = (event: MouseEvent) => { if (!ref.current?.contains(event.target as Node)) onClose(); };
    document.addEventListener("mousedown", outside);
    return () => document.removeEventListener("mousedown", outside);
  }, [onClose]);
  return createPortal(<div ref={ref} className="preview-menu canvas-list-menu" style={pos} role="menu" aria-label={label ?? t("캔버스 메뉴")}
    onKeyDown={event => {
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      event.preventDefault();
      const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
      const index = items.indexOf(document.activeElement as HTMLButtonElement);
      items[(index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
    }}>{children}</div>, document.body);
}

const FolderGlyph = () => <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
  <path d="M1.75 4.25a1 1 0 0 1 1-1h3.1l1.5 1.6h5.9a1 1 0 0 1 1 1v6.4a1 1 0 0 1-1 1H2.75a1 1 0 0 1-1-1z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
</svg>;

// 메뉴·트리 머리 아이콘(16px 선 그림, Jay 12-02 시안)
const ICON = {
  open: "M9 3h4v4M13 3 7.5 8.5M12 9.5V13H3V4h3.5", win: "M5.5 3h7.5v6.5H5.5zM3 6v7h7", rename: "M3 13h3l7-7-3-3-7 7zM9 4l3 3",
  ws: "M2.5 4.5h11v7h-11zM5 8h6", keep: "M2.5 3.5h11v3h-11zM3.5 6.5v6h9v-6M6.5 9h3", export: "M8 2.5v7.5M4.5 6.5 8 10l3.5-3.5M3 13.5h10",
  trash: "M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.7 9h5.6l.7-9", sort: "M2.5 4.5h11M4.5 8h7M6.5 11.5h3",
  search: "M7 11.5a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9zM10.4 10.4 14 14", plus: "M8 3v10M3 8h10", check: "M3.5 8.5l3 3 6-7", chev: "M6 4l4 4-4 4",
};
const Icon = ({ d }: { d: string }) => <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"
  strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>;

// 왼쪽 구조 트리(Jay 12-02 시안 v3 C1 → 시안 A·메뉴) — 탭 줄 순서의 캔버스·폴더와 그 밑의 페이지. 누르면 고르고(오른쪽에 보임), 두 번 누르면 연다.
//  트리 줄 단추 글자에는 카드 수가 붙어 캔버스 이름과 같지 않다 — 이름으로 찾는 카드 단추(접근 이름 = 이름)와 겹치지 않게.
function CanvasTree({ scenes, activeId, detachedIds, picked, onPick, onOpen, sort, onSort, canAdd, onAdd, menuId, onMenu, renaming, renameInput }: {
  scenes: Scene[]; activeId: string | null; detachedIds: ReadonlySet<string>; picked: string | null;
  onPick: (id: string | null) => void; onOpen: (id: string) => boolean;
  sort: string; onSort: (sort: string) => void; canAdd: () => boolean; onAdd: () => void;
  menuId: string | null; onMenu: (scene: Scene, x: number, y: number) => void;
  renaming: string | null; renameInput: (scene: Scene) => React.ReactNode;
}) {
  const t = useT();
  const options = cachedWorkspaceOptions();
  const ref = useRef<HTMLElement>(null);
  // 캔버스·페이지는 기본 접힘(지금 연 캔버스의 조상만 펼침), 폴더는 기본 펼침
  const [open, setOpen] = useState(() => new Set(activeId ? ancestors(scenes, activeId).map(scene => scene.id) : []));
  const [closedFolders, setClosedFolders] = useState(() => new Set<string>());
  const [find, setFind] = useState<string | null>(null); // null = 찾기 칸 닫힘
  const [sortMenu, setSortMenu] = useState<{ x: number; y: number } | null>(null);
  // 찾는 동안은 맞는 것과 그 위 층만 남기고 다 펼친다
  const q = (find ?? "").trim().toLocaleLowerCase();
  const hit = (scene: Scene) => scene.name.toLocaleLowerCase().includes(q);
  const shows = (scene: Scene) => !q || hit(scene) || descendantsOf(scenes, scene.id).some(hit);
  const ordered = (list: readonly Scene[]) => sort === "name" ? [...list].sort((a, b) => a.name.localeCompare(b.name)) : list;
  // 넘치는 이름만 끝을 흐린다 — 그릴 때마다 잰다
  useLayoutEffect(() => {
    ref.current?.querySelectorAll<HTMLElement>(".canvas-tree-label").forEach(el => { el.dataset.overflow = String(el.scrollWidth > el.clientWidth); });
  });
  // shortcut: 소문자로 바꿔 길이가 달라지는 글자(İ 등)는 칠하는 자리가 어긋날 수 있다 — 그런 이름이 쓰이면 원문 기준으로 다시 찾을 것
  const marked = (name: string) => {
    const at = q ? name.toLocaleLowerCase().indexOf(q) : -1;
    return at < 0 ? name : <>{name.slice(0, at)}<mark>{name.slice(at, at + q.length)}</mark>{name.slice(at + q.length)}</>;
  };
  const flip = (setter: Dispatch<SetStateAction<Set<string>>>, id: string) =>
    setter(prev => { const next = new Set(prev); if (!next.delete(id)) next.add(id); return next; });
  const fold = (expanded: boolean, toggle: () => void) => <button type="button" className="canvas-tree-fold" aria-expanded={expanded}
    aria-label={t(expanded ? "하위 접기" : "하위 펼치기")} onClick={toggle}><Icon d={ICON.chev} /></button>;
  const row = (scene: Scene, depth: number): React.ReactNode => {
    if (!shows(scene)) return null;
    const kids = ordered(childrenOf(scenes, scene.id)).filter(shows);
    const parentId = pageParentId(scene);
    // 경로 메뉴의 '떨어진 페이지'(detachedPages)와 같은 기준
    const loose = !!parentId && !entryOf(scenes, parentId, scene.id);
    const expanded = !!q || open.has(scene.id);
    const workspace = parentId ? undefined : normalizeSceneWorkspace(scene.workspace);
    const icon = parentId ? <CanvasToolIcon kind="page" />
      : workspace ? <WorkspaceMark id={workspace.id} label={sceneWorkspaceLabel(scene, options ?? []) || workspace.name || workspace.id} className="sm" /> : <CanvasIcon />;
    const editingHere = renaming === scene.id;
    const menuAt = (event: { preventDefault(): void }, x: number, y: number) => { event.preventDefault(); onMenu(scene, x, y); };
    return <Fragment key={scene.id}>
      <div className={`canvas-tree-row${parentId ? "" : " top"}${loose ? " loose" : ""}${picked === scene.id ? " on" : ""}${editingHere ? "" : " has-more"}${menuId === scene.id ? " menu" : ""}`}
        style={{ "--depth": depth } as React.CSSProperties} onContextMenu={editingHere ? undefined : event => menuAt(event, event.clientX, event.clientY)}>
        {kids.length ? fold(expanded, () => flip(setOpen, scene.id)) : <span className="canvas-tree-fold" aria-hidden="true" />}
        {editingHere ? <div className="canvas-tree-name editing">{icon}{renameInput(scene)}</div> : <>
          <button type="button" className="canvas-tree-name" aria-current={picked === scene.id ? "true" : undefined}
            title={t("누르면 고르기 · 두 번 누르면 열기")} onClick={() => onPick(scene.id)} onDoubleClick={() => onOpen(scene.id)}
            onKeyDown={event => {
              if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
              const rect = event.currentTarget.getBoundingClientRect(); menuAt(event, rect.left, rect.bottom);
            }}>
            {icon}
            <span className="canvas-tree-label">{marked(scene.name)}</span>
            {!expanded && !!kids.length && <span className="canvas-tree-pages">{t("페이지 {n}").replace("{n}", String(kids.length))}</span>}
            {loose && <small className="scene-page-loose-chip">{t("떨어짐")}</small>}
            {detachedIds.has(scene.id) && <CanvasFloatIcon />}
            <span className="canvas-tree-count">{scene.cards.length}</span>
          </button>
          <button type="button" className="canvas-tree-more" aria-label={t("캔버스 메뉴")} aria-haspopup="menu" aria-expanded={menuId === scene.id}
            onClick={event => { const rect = event.currentTarget.getBoundingClientRect(); onMenu(scene, rect.left, rect.bottom); }}>⋮</button>
        </>}
      </div>
      {expanded && kids.map(kid => row(kid, depth + 1))}
    </Fragment>;
  };
  const rows = sort === "name" ? ordered(topLevelScenes(scenes)).map(scene => row(scene, 0))
    : tabRowItems(scenes, activeId).map(item => item.kind === "folder" ? item.members.some(shows) && <Fragment key={item.key}>
      <div className="canvas-tree-row top folder">
        {fold(!!q || !closedFolders.has(item.folder.id), () => flip(setClosedFolders, item.folder.id))}
        <button type="button" className="canvas-tree-name" onClick={() => flip(setClosedFolders, item.folder.id)}>
          <FolderGlyph /><span className="canvas-tree-label">{item.folder.name}</span><span className="canvas-tree-count">{item.members.length}</span>
        </button>
      </div>
      {(!!q || !closedFolders.has(item.folder.id)) && item.members.map(member => row(member, 1))}
    </Fragment> : item.inFolder ? null : row(item.scene, 0));
  return <nav ref={ref} className="canvas-tree" aria-label={t("캔버스 구조")}>
    <div className="canvas-tree-title">
      <span>{t("캔버스")}</span>
      <button type="button" className={`canvas-tree-tool${sortMenu ? " on" : ""}`} aria-label={t("정렬")} title={t("정렬")} aria-haspopup="menu" aria-expanded={!!sortMenu}
        onMouseDown={event => { if (sortMenu) event.stopPropagation(); /* 열린 메뉴의 바깥 누르기 닫힘과 겹쳐 다시 열리지 않게 */ }}
        onClick={event => { const rect = event.currentTarget.getBoundingClientRect(); setSortMenu(sortMenu ? null : { x: rect.left, y: rect.bottom + 4 }); }}><Icon d={ICON.sort} /></button>
      <button type="button" className={`canvas-tree-tool${find === null ? "" : " on"}`} aria-label={t("찾기")} title={t("찾기")} aria-pressed={find !== null}
        onClick={() => setFind(find === null ? "" : null)}><Icon d={ICON.search} /></button>
      <button type="button" className="canvas-tree-tool" aria-label={t("새 캔버스")} title={t("새 캔버스")} disabled={!canAdd()}
        onClick={() => { setFind(null); onAdd(); }}><Icon d={ICON.plus} /></button>
    </div>
    {find !== null && <label className="canvas-tree-search"><Icon d={ICON.search} />
      <input type="search" autoFocus aria-label={t("캔버스·페이지 찾기")} placeholder={t("캔버스·페이지 찾기")} value={find}
        onChange={event => setFind(event.target.value)}
        onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setFind(null); } }} /></label>}
    <div className={`canvas-tree-row top${picked ? "" : " on"}`}>
      <span className="canvas-tree-fold" aria-hidden="true" />
      <button type="button" className="canvas-tree-name" aria-current={picked ? undefined : "true"} onClick={() => onPick(null)}>
        <GridIcon /><span className="canvas-tree-label">{t("모든 캔버스")}</span><span className="canvas-tree-count">{topLevelScenes(scenes).length}</span>
      </button>
    </div>
    <hr />
    {rows}
    {!!q && !topLevelScenes(scenes).some(shows) && <p className="canvas-tree-empty">{t("찾는 캔버스가 없습니다")}</p>}
    {sortMenu && <Menu x={sortMenu.x} y={sortMenu.y} label={t("정렬")} onClose={() => setSortMenu(null)}>
      {/* 오른쪽 목록과 같은 정렬 상태 — 메뉴 글자는 카드 메뉴처럼 영어 */}
      {(["tabs", "name"] as const).map(key => <button key={key} type="button" role="menuitemradio" aria-checked={sort === key}
        onClick={() => { setSortMenu(null); onSort(key); }}><Icon d={sort === key ? ICON.check : ""} /><span>{key === "tabs" ? "Tab order" : "Name"}</span></button>)}
    </Menu>}
  </nav>;
}

export function CanvasList({ scenes, activeId, detachedIds, canEdit, canAdd, onOpen, onAdd, onRename, onDelete, onAssignWorkspace, onDetach, onAction, allowKeep }: Props) {
  const t = useT();
  const options = cachedWorkspaceOptions();
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState("tabs");
  const [view, setView] = useState<"grid" | "list">(() => {
    try { return localStorage.getItem(STORAGE_KEYS.canvasListView) === "list" ? "list" : "grid"; } catch { return "grid"; }
  });
  const [editing, setEditing] = useState<{ id: string; created: boolean } | null>(null);
  // tree = 트리 줄의 ⋮·우클릭에서 연 메뉴(Rename 을 트리 줄 안 이름 칸으로)
  const [menu, setMenu] = useState<{ id: string; x: number; y: number; tree?: boolean } | null>(null);
  const [treeRenaming, setTreeRenaming] = useState<string | null>(null);
  const [workspaceMenu, setWorkspaceMenu] = useState<SceneMenuTarget | null>(null);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [mapId, setMapId] = useState<string | null>(null);
  const [error, setError] = useState("");
  // 트리에서 고른 캔버스·페이지(null = 모든 캔버스). 지워지면 모든 캔버스로 돌아간다.
  const [picked, setPicked] = useState<string | null>(null);
  const pickedScene = picked ? scenes.find(scene => scene.id === picked) : undefined;
  useEffect(() => { if (picked && !pickedScene) setPicked(null); }, [picked, pickedScene]);
  const menuScene = scenes.find(scene => scene.id === menu?.id);
  const deleting = scenes.find(scene => scene.id === deleteId);
  const matchesName = (scene: Scene) => scene.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());
  const matches = (scene: Scene) => matchesName(scene) || descendantsOf(scenes, scene.id).some(matchesName);
  const shown = topLevelScenes(scenes).filter(matches);
  const items = sort === "name"
    ? [...shown].sort((a, b) => a.name.localeCompare(b.name)).map(scene => ({ kind: "tab" as const, key: `t:${scene.id}`, scene }))
    : tabRowItems(scenes, activeId).filter(item => item.kind === "folder" ? item.members.some(matches) : !item.inFolder && matches(item.scene));
  const add = () => {
    if (!canAdd()) return;
    const id = onAdd();
    if (!id) return;
    setQuery(""); setEditing({ id, created: true });
  };
  const openMenu = (scene: Scene, x: number, y: number) => setMenu({ id: scene.id, x, y });
  const renderCard = (scene: Scene) => {
    const pages = descendantsOf(scenes, scene.id);
    // 경로 메뉴의 '떨어진 페이지'(detachedPages)와 같은 기준 — entryOf 가 입구를 못 찾는 페이지
    const loose = new Set(pages.filter(page => !entryOf(scenes, pageParentId(page) ?? "", page.id)).map(page => page.id));
    const away = detachedIds.has(scene.id);
    const current = scene.id === (activeId ? rootOf(scenes, activeId)?.id : activeId);
    const editingHere = editing?.id === scene.id && !away;
    const CardBody = editingHere ? "div" : "button";
    const workspace = normalizeSceneWorkspace(scene.workspace);
    const label = sceneWorkspaceLabel(scene, options ?? []) || workspace?.name || workspace?.id;
    return <article key={scene.id} className={`canvas-list-card${current ? " canvas-list-current" : ""}`} data-canvas-id={scene.id}
      onContextMenu={event => { event.preventDefault(); openMenu(scene, event.clientX, event.clientY); }}>
      <CardBody type={editingHere ? undefined : "button"} className="canvas-list-open" aria-label={scene.name} aria-current={current ? "page" : undefined}
        title={away ? t("다른 창에 열려 있습니다 — 누르면 그 창으로") : scene.name}
        onClick={() => { if (!editing) onOpen(scene.id); }} onKeyDown={event => {
          if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
            event.preventDefault(); const rect = event.currentTarget.getBoundingClientRect(); openMenu(scene, rect.left, rect.bottom);
          }
        }}>
        <span className="canvas-list-preview"><Preview scene={scene} />
          {!scene.cards.length && <span className="canvas-list-empty-preview">{t("빈 캔버스")}</span>}
          {current && <span className="canvas-list-current-badge">{t("지금 연 캔버스")}</span>}
        </span>
        <span className="canvas-list-name">
          {editingHere ? <NameInput key={scene.id} scene={scene} created={editing.created}
            canEdit={canEdit} onSave={onRename} onOpen={onOpen} onDone={() => setEditing(null)} /> : <>
            {away && <CanvasFloatIcon />}
            {workspace && <WorkspaceMark id={workspace.id} label={label ?? workspace.id} className="sm" />}
            <span>{scene.name}</span>
          </>}
        </span>
        <span className="canvas-list-workspace">{label || t("지정 없음")}</span>
        <span className="canvas-list-folder">{normalizeTabFolder(scene.tabFolder)?.name}</span>
        <span className="canvas-list-count">{t("카드 {n}개").replace("{n}", String(scene.cards.length))}</span>
      </CardBody>
      {isOrphan(scenes, scene.id) && <span>{t("부모 없음")}</span>}
      {hasChildren(scenes, scene.id) && <details className="scene-page-list-map" open={mapId === scene.id} onToggle={event => { if (event.currentTarget.open) setMapId(scene.id); else if (mapId === scene.id) setMapId(null); }}>
        <summary>{(loose.size
          ? t("페이지 {n} · 떨어진 {m}").replace("{n}", String(pages.length - loose.size)).replace("{m}", String(loose.size))
          : t("페이지 {n}").replace("{n}", String(pages.length)))} ▾</summary>
        {pages.map(page => <button key={page.id} style={{ paddingLeft: Math.max(1, ancestors(scenes, page.id).length) * 12 }} onClick={() => onOpen(page.id)}>
          {page.name}{loose.has(page.id) && <small className="scene-page-loose-chip">{t("떨어짐")}</small>}</button>)}
      </details>}
      <button type="button" className="canvas-list-more" aria-label={t("캔버스 메뉴")} aria-haspopup="menu"
        onClick={event => { const rect = event.currentTarget.getBoundingClientRect(); openMenu(scene, rect.left, rect.bottom); }}>⋮</button>
    </article>;
  };
  // 트리에서 고른 캔버스·페이지 — 판에 카드가 있는 하위('페이지')와 카드를 지워 빠진 하위('떨어진 페이지')를 나눠 보인다(시안 v3 C2)
  const renderPicked = (scene: Scene) => {
    const kids = childrenOf(scenes, scene.id);
    const loose = new Set(detachedPages(scenes, scene.id).map(page => page.id));
    const placed = kids.filter(page => !loose.has(page.id)), detached = kids.filter(page => loose.has(page.id));
    const workspace = normalizeSceneWorkspace(scene.workspace);
    const pageCard = (page: Scene, isLoose: boolean) => {
      const inner = childrenOf(scenes, page.id);
      return <article key={page.id} className={`canvas-list-card canvas-tree-page${isLoose ? " loose" : ""}`} data-page-id={page.id}>
        <button type="button" className="canvas-list-open" title={page.name} onClick={() => onOpen(page.id)}>
          <span className="canvas-list-preview"><Preview scene={page} />{!page.cards.length && <span className="canvas-list-empty-preview">{t("빈 페이지")}</span>}</span>
          <span className="canvas-list-name"><CanvasToolIcon kind="page" /><span>{page.name}</span></span>
          <span className="canvas-list-count">{t("카드 {n}개").replace("{n}", String(page.cards.length))}{inner.length ? ` · ${t("페이지 {n}").replace("{n}", String(inner.length))}` : ""}</span>
        </button>
        {isLoose && canEdit(page.id) && <div className="canvas-tree-page-acts">
          <button type="button" disabled={!!inner.length || !canAdd()} onClick={() => { if (canEdit(page.id) && canAdd()) setDeleteId(page.id); }}>{t("삭제")}</button>
          {!!inner.length && <span className="canvas-tree-why">{t("안에 있는 페이지({names})를 먼저 지워 주세요").replace("{names}", inner.map(child => child.name).join(", "))}</span>}
        </div>}
      </article>;
    };
    return <>
      <header className="canvas-list-header canvas-tree-head">
        <h2>{workspace && <WorkspaceMark id={workspace.id} label={sceneWorkspaceLabel(scene, options ?? []) || workspace.name || workspace.id} className="sm" />}{scene.name}</h2>
        <span>{t("카드 {n}개").replace("{n}", String(scene.cards.length))}</span>
        <button type="button" className="canvas-tree-open" onClick={() => onOpen(scene.id)}>{t("캔버스 열기")}</button>
      </header>
      <nav className="canvas-tree-crumb" aria-label={t("캔버스 경로")}>
        <button type="button" onClick={() => setPicked(null)}>{t("모든 캔버스")}</button>
        {ancestors(scenes, scene.id).map(item => <Fragment key={item.id}><span aria-hidden="true">›</span><button type="button" onClick={() => setPicked(item.id)}>{item.name}</button></Fragment>)}
        <span aria-hidden="true">›</span><b>{scene.name}</b>
      </nav>
      {kids.length ? <div className="canvas-list-items">
        <h3 className="canvas-tree-sec">{t("페이지")}<span>{placed.length}</span><small>{t("판에 카드가 있는 페이지")}</small></h3>
        {placed.map(page => pageCard(page, false))}
        {!!detached.length && <h3 className="canvas-tree-sec">{t("떨어진 페이지")}<span>{detached.length}</span><small>{t("카드를 지워 판에서 빠진 페이지 — 내용은 남아 있어요")}</small></h3>}
        {detached.map(page => pageCard(page, true))}
      </div> : <p className="canvas-list-message">{t("이 캔버스에는 페이지가 없습니다")}</p>}
    </>;
  };
  return <section className={`canvas-list canvas-list-${view}`} aria-label={t("모든 캔버스")}>
    <CanvasTree scenes={scenes} activeId={activeId} detachedIds={detachedIds} picked={pickedScene?.id ?? null} onPick={setPicked} onOpen={onOpen}
      sort={sort} onSort={setSort} canAdd={canAdd} onAdd={() => { setPicked(null); add(); }}
      menuId={menu?.tree ? menu.id : null} onMenu={(scene, x, y) => setMenu({ id: scene.id, x, y, tree: true })}
      renaming={treeRenaming} renameInput={scene => <NameInput key={scene.id} scene={scene} created={false}
        canEdit={canEdit} onSave={onRename} onOpen={onOpen} onDone={() => setTreeRenaming(null)} />} />
    <div className="canvas-list-main">{pickedScene ? renderPicked(pickedScene) : <>
    <header className="canvas-list-header"><h2>{t("모든 캔버스")}</h2><span>{t("{n}개").replace("{n}", String(topLevelScenes(scenes).length))}</span>
      <input type="search" aria-label={t("캔버스 이름 찾기")} placeholder={t("캔버스 이름 찾기")} value={query} onChange={event => setQuery(event.target.value)} />
      <select aria-label={t("캔버스 정렬")} value={sort} onChange={event => setSort(event.target.value)}>
        <option value="tabs">{t("탭 순서")}</option><option value="name">{t("이름순")}</option>
      </select>
      <div className="layout-toggle">{(["grid", "list"] as const).map(mode => <button key={mode} type="button"
        className={view === mode ? "on" : ""} aria-pressed={view === mode} aria-label={t(mode === "grid" ? "이미지 보기" : "리스트 보기")}
        onClick={() => { setView(mode); try { localStorage.setItem(STORAGE_KEYS.canvasListView, mode); } catch { /* 보기만 기억한다. */ } }}>
        {mode === "grid" ? <GridIcon /> : <ListIcon />}</button>)}</div>
    </header>
    {error && <p role="status">{error}</p>}
    <div className={`canvas-list-items${!scenes.length ? " canvas-list-empty" : ""}`}>
      <button type="button" className="canvas-list-new" aria-label={t("새 캔버스")} onClick={add} disabled={!canAdd()}><span aria-hidden="true"><i>＋</i></span><strong>{t("새 캔버스")}</strong></button>
      {view === "list" && !!shown.length && <div className="canvas-list-columns" aria-hidden="true"><span />
        <span>{t("이름")}</span><span>{t("워크스페이스")}</span><span>{t("폴더")}</span><span>{t("카드")}</span></div>}
      {items.map(item => item.kind === "tab" ? renderCard(item.scene) : <Fragment key={item.key}>
        <h3 className="canvas-list-section"><FolderGlyph />{item.folder.name}<span>{item.members.length}</span></h3>
        {item.members.filter(matches).map(renderCard)}
        <div className="canvas-list-section-end" />
      </Fragment>)}
    </div>
    {!scenes.length ? <p className="canvas-list-message">{t("캔버스가 없습니다 — 새 캔버스를 만들면 탭 줄에도 생깁니다")}</p>
      : !shown.length && <p className="canvas-list-message">{t("찾는 캔버스가 없습니다")}</p>}
    </>}</div>
    {/* 메뉴 글자는 한국어 화면에서도 영어(Jay 12-02 '영어로 변경') — 영어 화면 번역과 같은 낱말.
        페이지(트리에서만 열림)는 Open · Rename · Delete 만 — 새 창·공간 지정·보관/Export 는 페이지에 아직 없다 */}
    {menu && menuScene && <Menu x={menu.x} y={menu.y} onClose={() => setMenu(null)}>
      <button role="menuitem" onClick={() => { setMenu(null); onOpen(menuScene.id); }}><Icon d={ICON.open} /><span>Open</span></button>
      {!detachedIds.has(menuScene.id) && canEdit(menuScene.id) && (pageParentId(menuScene) ? <>
        <button role="menuitem" onClick={() => {
          setMenu(null); if (!canEdit(menuScene.id)) return;
          if (menu.tree) setTreeRenaming(menuScene.id); else setEditing({ id: menuScene.id, created: false }); // 부모 잃은 페이지는 카드로도 보인다
        }}><Icon d={ICON.rename} /><span>Rename</span></button>
        <hr />
        <button role="menuitem" className="danger" disabled={hasChildren(scenes, menuScene.id) || !canAdd()}
          onClick={() => { setMenu(null); if (canEdit(menuScene.id) && canAdd()) setDeleteId(menuScene.id); }}><Icon d={ICON.trash} /><span>Delete</span>
          {hasChildren(scenes, menuScene.id) && <kbd>{t("안에 페이지 {n}").replace("{n}", String(childrenOf(scenes, menuScene.id).length))}</kbd>}</button>
      </> : <>
        <button role="menuitem" onClick={() => {
          setMenu(null); if (!canEdit(menuScene.id)) return;
          void onDetach(menuScene.id, window.screenX + menu.x, window.screenY + menu.y).then(result => {
            if (!result.ok) setError(t("창을 열지 못했습니다"));
          }, () => setError(t("창을 열지 못했습니다")));
        }}><Icon d={ICON.win} /><span>Open in new window</span></button>
        <hr />
        <button role="menuitem" onClick={() => {
          setMenu(null); if (!canEdit(menuScene.id)) return;
          if (menu.tree) setTreeRenaming(menuScene.id); else setEditing({ id: menuScene.id, created: false });
        }}><Icon d={ICON.rename} /><span>Rename</span></button>
        <button role="menuitem" onClick={() => { setMenu(null); if (canEdit(menuScene.id)) setWorkspaceMenu({ sceneId: menuScene.id, sceneName: menuScene.name,
          current: normalizeSceneWorkspace(menuScene.workspace), x: menu.x, y: menu.y }); }}><Icon d={ICON.ws} /><span>Assign workspace</span></button>
        <hr />
        {allowKeep && <button role="menuitem" disabled={hasPageCards(menuScene)} title={hasPageCards(menuScene) ? t(PAGE_EXPORT_MESSAGE) : undefined} onClick={() => { setMenu(null); if (canEdit(menuScene.id)) onAction(menuScene.id, "keep"); }}><Icon d={ICON.keep} /><span>Keep</span></button>}
        <button role="menuitem" disabled={hasPageCards(menuScene)} title={hasPageCards(menuScene) ? t(PAGE_EXPORT_MESSAGE) : undefined} onClick={() => { setMenu(null); if (canEdit(menuScene.id)) onAction(menuScene.id, "export"); }}><Icon d={ICON.export} /><span>Export</span></button>
        <hr />
        <button role="menuitem" className="danger" disabled={!canAdd()} onClick={() => { setMenu(null); if (canEdit(menuScene.id) && canAdd()) setDeleteId(menuScene.id); }}><Icon d={ICON.trash} /><span>Delete</span></button>
      </>)}
    </Menu>}
    {workspaceMenu && scenes.some(scene => scene.id === workspaceMenu.sceneId) && !detachedIds.has(workspaceMenu.sceneId) && canEdit(workspaceMenu.sceneId) &&
      <SceneWorkspaceMenu key={workspaceMenu.sceneId} target={workspaceMenu} onClose={() => setWorkspaceMenu(null)}
        onRename={(id, name) => { if (canEdit(id)) onRename(id, name); }}
        onAssign={(id, workspace) => { if (canEdit(id)) onAssignWorkspace(id, workspace); }} />}
    {deleting && hasChildren(scenes, deleting.id) ? <PageDeleteBlocked scenes={scenes} scene={deleting} onClose={() => setDeleteId(null)} onOpen={onOpen} />
      : deleting && !detachedIds.has(deleting.id) && pageParentId(deleting) ? <HostConfirm label={t("페이지 삭제")} title={deleting.name} confirmLabel={t("삭제")} cancelLabel={t("취소")}
        onCancel={() => setDeleteId(null)} onConfirm={() => { setDeleteId(null); if (canAdd() && canEdit(deleting.id)) onDelete(deleting.id); }}>{t("페이지 내용을 삭제할까요?")}</HostConfirm>
      : deleting && !detachedIds.has(deleting.id) && <HostConfirm label={t("캔버스 삭제")} title={t("캔버스 삭제")} confirmLabel={t("삭제")} cancelLabel={t("취소")}
      onCancel={() => setDeleteId(null)} onConfirm={() => { setDeleteId(null); if (canAdd() && canEdit(deleting.id)) onDelete(deleting.id); }}>
      {t("'{name}' 캔버스를 삭제할까요?").replace("{name}", deleting.name)}<br />{t("이 캔버스의 카드·연결이 모두 사라집니다.")}
    </HostConfirm>}
  </section>;
}
