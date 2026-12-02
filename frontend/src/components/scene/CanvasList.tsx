import { Fragment, memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Scene } from "../../lib/scenes";
import { ancestors, descendantsOf, entryOf, hasChildren, hasPageCards, isOrphan, PAGE_EXPORT_MESSAGE, pageParentId, rootOf, topLevelScenes } from "../../lib/scenePages";
import { PageDeleteBlocked } from "./ScenePagePath";
import { buildSceneKeepPreview } from "../../lib/sceneKeep";
import { normalizeSceneWorkspace, normalizeTabFolder, sceneWorkspaceLabel, tabRowItems, type SceneWorkspace } from "../../lib/sceneWorkspace";
import { cachedWorkspaceOptions } from "../../lib/workspaceOptionsCache";
import { STORAGE_KEYS } from "../../lib/storageKeys";
import { useT } from "../../lib/i18n";
import { useModalFocus } from "../../lib/keyGate";
import { useEscapeClose } from "../../lib/useEscapeClose";
import { WorkspaceMark } from "../common/WorkspaceMark";
import { GridIcon, ListIcon } from "../common/ViewIcons";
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

function Menu({ x, y, onClose, children }: { x: number; y: number; onClose: () => void; children: React.ReactNode }) {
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
  return createPortal(<div ref={ref} className="preview-menu canvas-list-menu" style={pos} role="menu" aria-label={t("캔버스 메뉴")}
    onKeyDown={event => {
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      event.preventDefault();
      const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
      const index = items.indexOf(document.activeElement as HTMLButtonElement);
      items[(index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
    }}>{children}</div>, document.body);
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
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [workspaceMenu, setWorkspaceMenu] = useState<SceneMenuTarget | null>(null);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [mapId, setMapId] = useState<string | null>(null);
  const [error, setError] = useState("");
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
  return <section className={`canvas-list canvas-list-${view}`} aria-label={t("모든 캔버스")}>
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
        <h3 className="canvas-list-section"><svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M1.75 4.25a1 1 0 0 1 1-1h3.1l1.5 1.6h5.9a1 1 0 0 1 1 1v6.4a1 1 0 0 1-1 1H2.75a1 1 0 0 1-1-1z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
        </svg>{item.folder.name}<span>{item.members.length}</span></h3>
        {item.members.filter(matches).map(renderCard)}
        <div className="canvas-list-section-end" />
      </Fragment>)}
    </div>
    {!scenes.length ? <p className="canvas-list-message">{t("캔버스가 없습니다 — 새 캔버스를 만들면 탭 줄에도 생깁니다")}</p>
      : !shown.length && <p className="canvas-list-message">{t("찾는 캔버스가 없습니다")}</p>}
    {menu && menuScene && <Menu x={menu.x} y={menu.y} onClose={() => setMenu(null)}>
      <button role="menuitem" onClick={() => { setMenu(null); onOpen(menuScene.id); }}>{t("열기")}</button>
      {!detachedIds.has(menuScene.id) && canEdit(menuScene.id) && <>
        <button role="menuitem" onClick={() => {
          setMenu(null); if (!canEdit(menuScene.id)) return;
          void onDetach(menuScene.id, window.screenX + menu.x, window.screenY + menu.y).then(result => {
            if (!result.ok) setError(t("창을 열지 못했습니다"));
          }, () => setError(t("창을 열지 못했습니다")));
        }}>{t("새 창으로 열기")}</button>
        <hr />
        <button role="menuitem" onClick={() => { setMenu(null); if (canEdit(menuScene.id)) setEditing({ id: menuScene.id, created: false }); }}>{t("이름 바꾸기")}</button>
        <button role="menuitem" onClick={() => { setMenu(null); if (canEdit(menuScene.id)) setWorkspaceMenu({ sceneId: menuScene.id, sceneName: menuScene.name,
          current: normalizeSceneWorkspace(menuScene.workspace), x: menu.x, y: menu.y }); }}>{t("워크스페이스 지정")}</button>
        {allowKeep && <button role="menuitem" disabled={hasPageCards(menuScene)} title={hasPageCards(menuScene) ? t(PAGE_EXPORT_MESSAGE) : undefined} onClick={() => { setMenu(null); if (canEdit(menuScene.id)) onAction(menuScene.id, "keep"); }}>{t("보관")}</button>}
        <button role="menuitem" disabled={hasPageCards(menuScene)} title={hasPageCards(menuScene) ? t(PAGE_EXPORT_MESSAGE) : undefined} onClick={() => { setMenu(null); if (canEdit(menuScene.id)) onAction(menuScene.id, "export"); }}>{t("Export")}</button>
        <hr />
        <button role="menuitem" className="danger" disabled={!canAdd()} onClick={() => { setMenu(null); if (canEdit(menuScene.id) && canAdd()) setDeleteId(menuScene.id); }}>{t("삭제")}</button>
      </>}
    </Menu>}
    {workspaceMenu && scenes.some(scene => scene.id === workspaceMenu.sceneId) && !detachedIds.has(workspaceMenu.sceneId) && canEdit(workspaceMenu.sceneId) &&
      <SceneWorkspaceMenu key={workspaceMenu.sceneId} target={workspaceMenu} onClose={() => setWorkspaceMenu(null)}
        onRename={(id, name) => { if (canEdit(id)) onRename(id, name); }}
        onAssign={(id, workspace) => { if (canEdit(id)) onAssignWorkspace(id, workspace); }} />}
    {deleting && hasChildren(scenes, deleting.id) ? <PageDeleteBlocked scenes={scenes} scene={deleting} onClose={() => setDeleteId(null)} onOpen={onOpen} /> : deleting && !detachedIds.has(deleting.id) && <HostConfirm label={t("캔버스 삭제")} title={t("캔버스 삭제")} confirmLabel={t("삭제")} cancelLabel={t("취소")}
      onCancel={() => setDeleteId(null)} onConfirm={() => { setDeleteId(null); if (canAdd() && canEdit(deleting.id)) onDelete(deleting.id); }}>
      {t("'{name}' 캔버스를 삭제할까요?").replace("{name}", deleting.name)}<br />{t("이 캔버스의 카드·연결이 모두 사라집니다.")}
    </HostConfirm>}
  </section>;
}
