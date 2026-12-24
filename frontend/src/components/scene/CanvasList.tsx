import { Fragment, memo, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type Dispatch, type SetStateAction } from "react";
import { createPortal } from "react-dom";
import type { Scene } from "../../lib/scenes";
import { ancestors, childrenOf, descendantsOf, detachedPages, entryOf, hasChildren, hasPageCards, isOrphan, PAGE_EXPORT_MESSAGE, pageParentId, rootOf, topLevelScenes } from "../../lib/scenePages";
import { PageDeleteBlocked, PageTrashConfirm } from "./ScenePagePath";
import { buildSceneNodePreview } from "../../lib/sceneKeep";
import { SceneNodePreview } from "./SceneMinimap";
import { normalizeSceneWorkspace, normalizeTabFolder, sceneWorkspaceLabel, tabRowItems, type SceneWorkspace, type TabFolder, type TabFolderOp, type TabRowItem } from "../../lib/sceneWorkspace";
import { cachedWorkspaceOptions } from "../../lib/workspaceOptionsCache";
import { STORAGE_KEYS } from "../../lib/storageKeys";
import { getAccountNamespace } from "../../lib/accountScope";
import { getLang, useT } from "../../lib/i18n";
import { useModalFocus } from "../../lib/keyGate";
import { useEscapeClose } from "../../lib/useEscapeClose";
import { WorkspaceMark, workspaceMarkHue } from "../common/WorkspaceMark";
import { CanvasToolIcon, GenCountIcon, GridIcon, ListIcon, NodeCountIcon, TrashIcon } from "../common/ViewIcons";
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
  onDetach: (id: string, x: number, y: number) => Promise<{ ok: boolean; reason?: string }>;
  onAction: (id: string, action: "keep" | "export") => void;
  allowKeep: boolean;
  // 탭 폴더 연산(탭 줄과 같은 것) — 카드를 폴더 상자에 끌어 넣기. 없으면(고정 캔버스 창) 새 폴더·끌어 넣기를 안 보인다
  onTabFolder?: (op: TabFolderOp) => boolean | void;
  // 트리를 그릴 앱 왼쪽 사이드바 칸(Jay 12-02 '목록 볼 때만') — 안 주면 목록 안 왼쪽 칸, null 이면(사이드바 접힘·칸 아직 없음) 안 그린다
  treeSlot?: Element | null;
  // 들어간 폴더를 App 이 들 때(뒤로가기 기록, Jay 12-02) — 주지 않으면 이 화면 안 상태. replace = 폴더가 사라져 저절로 닫힘(기록을 쌓지 않음)
  openFolder?: string | null;
  onOpenFolder?: (id: string | null, replace?: boolean) => void;
  // 격자 카드 크기 배율(보기 창 Card size 0.7~1.7, Jay 12-03) — 리스트 보기는 안 듣는다
  cardScale?: number;
  // 격자/리스트 보기를 App 이 들 때(리스트면 보기 창 Card size 를 막는다, Jay 12-03) — 주지 않으면 이 화면 안 상태. 저장은 늘 이 화면이
  view?: "grid" | "list";
  onViewChange?: (view: "grid" | "list") => void;
  // 카드 빨간 칩(Jay 12-18 G2) — 이 캔버스 밑에서 지워 휴지통에 있는 페이지 수(App 이 전체 목록으로 셈) · 누르면 휴지통 창
  trashCounts?: ReadonlyMap<string, number>;
  onOpenTrash?: (id: string) => void;
}
// 칩 숫자는 세 자리까지 같은 폭 — 넘으면 999+(Jay 12-18 G2)
const chipCount = (n: number) => n > 999 ? "999+" : String(n);

// 새 폴더 id — 탭 줄(SceneBar newFolderId)과 같은 방식
const newFolderId = () => typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
  ? crypto.randomUUID() : `f${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
// 카드 끌기 자료 종류 — 이 화면의 폴더 상자만 받는다
const CANVAS_DRAG = "application/x-mvhub-canvas-id";
type ToolKind = "layout" | "filter" | "add" | "treeFilter" | "workspace";

const previews = new WeakMap<Scene, ReturnType<typeof buildSceneNodePreview>>();
const Preview = memo(function Preview({ scene }: { scene: Scene }) {
  let preview = previews.get(scene);
  if (preview === undefined) { preview = buildSceneNodePreview(scene.cards, scene.edges); previews.set(scene, preview); }
  return <span className="canvas-list-minimap" aria-hidden="true">{preview && <SceneNodePreview preview={preview} />}</span>;
}, ({ scene: a }, { scene: b }) => {
  // buildSceneNodePreview는 앞 200장의 배치/종류와 선 양 끝만 읽는다. 이름·내용·개수 표시는 부모가 갱신한다.
  const aa = a.cards.slice(0, 200), bb = b.cards.slice(0, 200);
  return aa.length === bb.length && aa.every((c, i) => {
    const next = bb[i];
    return c === next || c.id === next.id && c.kind === next.kind && c.x === next.x && c.y === next.y && c.w === next.w && c.h === next.h;
  }) && (a.edges === b.edges || a.edges.length === b.edges.length && a.edges.every((e, i) => e.from === b.edges[i].from && e.to === b.edges[i].to));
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

// 새 폴더 이름 칸(탭 줄 새 폴더와 같은 규칙) — Enter·바깥 = 저장, Esc = 지금 이름 그대로(null)
function FolderNameInput({ name, onDone }: { name: string; onDone: (name: string | null) => void }) {
  const t = useT();
  const [value, setValue] = useState(name);
  const ref = useRef<HTMLInputElement>(null);
  const finished = useRef(false);
  const composing = useRef(false);
  useLayoutEffect(() => { ref.current?.focus(); ref.current?.select(); }, []);
  const finish = (save: boolean) => { if (finished.current) return; finished.current = true; onDone(save ? value.trim() || name : null); };
  return <input ref={ref} className="canvas-list-name-input canvas-list-folder-input" aria-label={t("폴더 이름")} value={value}
    onChange={event => setValue(event.target.value)} onBlur={() => finish(true)}
    onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }}
    onKeyDown={event => {
      event.stopPropagation();
      if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === "Enter") { event.preventDefault(); finish(true); }
      if (event.key === "Escape") { event.preventDefault(); finish(false); }
    }} />;
}

// hold = 메뉴 안 이름 칸을 쓰는 동안 — Esc·바깥 누름은 이름 칸이 먼저 받는다(Esc = 이름 칸만 닫기, 바깥 = 저장, Jay 12-03 페이지 이름)
function Menu({ x, y, label, onClose, children, hold = false }: { x: number; y: number; label?: string; onClose: () => void; children: React.ReactNode; hold?: boolean }) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });
  useModalFocus(ref);
  useEscapeClose(onClose, !hold, true, true);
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
    if (hold) return;
    const outside = (event: MouseEvent) => { if (!ref.current?.contains(event.target as Node)) onClose(); };
    document.addEventListener("mousedown", outside);
    return () => document.removeEventListener("mousedown", outside);
  }, [onClose, hold]);
  return createPortal(<div ref={ref} className="preview-menu canvas-list-menu" style={pos} role="menu" aria-label={label ?? t("캔버스 메뉴")}
    onKeyDown={event => {
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      event.preventDefault();
      const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
      const index = items.indexOf(document.activeElement as HTMLButtonElement);
      items[(index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
    }}>{children}</div>, document.body);
}

// 폴더 카드의 채운 폴더(Jay 12-02 폴더 카드 시안)
const FolderFill = () => <svg viewBox="0 0 24 24" aria-hidden="true">
  <path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4.6l2 2.2h8.4A1.5 1.5 0 0 1 21 8.7v9.8a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5z" fill="currentColor" />
</svg>;

// 메뉴·트리 머리 아이콘(16px 선 그림, Jay 12-02 시안)
const ICON = {
  open: "M9 3h4v4M13 3 7.5 8.5M12 9.5V13H3V4h3.5", win: "M5.5 3h7.5v6.5H5.5zM3 6v7h7", rename: "M3 13h3l7-7-3-3-7 7zM9 4l3 3",
  ws: "M2.5 4.5h11v7h-11zM5 8h6", keep: "M2.5 3.5h11v3h-11zM3.5 6.5v6h9v-6M6.5 9h3", export: "M8 2.5v7.5M4.5 6.5 8 10l3.5-3.5M3 13.5h10",
  trash: "M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.7 9h5.6l.7-9", sort: "M2.5 4.5h11M4.5 8h7M6.5 11.5h3",
  search: "M7 11.5a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9zM10.4 10.4 14 14", plus: "M8 3v10M3 8h10", check: "M3.5 8.5l3 3 6-7", chev: "M6 4l4 4-4 4",
  // 정렬 줄 아이콘(레이아웃 메뉴 시안 ④ B) — 탭 순서 = 탭 줄 · 이름순 = A·Z + 아래 화살표
  tabs: "M1.5 6.5h13v7h-13zM2.5 6.5V4a1 1 0 0 1 1-1h2.5a1 1 0 0 1 1 1v2.5M7.5 6.5V4.5a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v2",
  az: "M1.8 7.5 4 2l2.2 5.5M2.6 5.8h2.8M1.8 9.5h4.4l-4.4 4.5h4.4M11.5 2.5v11M9 11l2.5 2.5L14 11",
  star: "M8 2.4l1.7 3.5 3.9.6-2.8 2.7.7 3.9L8 11.3l-3.5 1.8.7-3.9-2.8-2.7 3.9-.6z",
  folder: "M1.75 4.25a1 1 0 0 1 1-1h3.1l1.5 1.6h5.9a1 1 0 0 1 1 1v6.4a1 1 0 0 1-1 1H2.75a1 1 0 0 1-1-1z", canvas: "M2.5 3.5h11v9h-11zM5 7h2.5M5 9.5h4.5",
  grid: "M2.75 2.75h4.5v4.5h-4.5zM8.75 2.75h4.5v4.5h-4.5zM2.75 8.75h4.5v4.5h-4.5zM8.75 8.75h4.5v4.5h-4.5z",
};
// 트리 머리 줄·칸 띠 아이콘 = 채운 모양 한 벌(Jay 12-02 'b') — 선 없이 면만, 구멍은 evenodd
const FILL = {
  star: ICON.star, folder: ICON.folder,
  grid: "M2.2 3.5a1.3 1.3 0 0 1 1.3-1.3h2.6a1.3 1.3 0 0 1 1.3 1.3v2.6a1.3 1.3 0 0 1-1.3 1.3H3.5a1.3 1.3 0 0 1-1.3-1.3zM8.6 3.5a1.3 1.3 0 0 1 1.3-1.3h2.6a1.3 1.3 0 0 1 1.3 1.3v2.6a1.3 1.3 0 0 1-1.3 1.3H9.9a1.3 1.3 0 0 1-1.3-1.3zM2.2 9.9a1.3 1.3 0 0 1 1.3-1.3h2.6a1.3 1.3 0 0 1 1.3 1.3v2.6a1.3 1.3 0 0 1-1.3 1.3H3.5a1.3 1.3 0 0 1-1.3-1.3zM8.6 9.9a1.3 1.3 0 0 1 1.3-1.3h2.6a1.3 1.3 0 0 1 1.3 1.3v2.6a1.3 1.3 0 0 1-1.3 1.3H9.9a1.3 1.3 0 0 1-1.3-1.3z",
  // 캔버스 = 노드 셋(왼쪽 하나 → 줄기 → 오른쪽 위·아래 — 도구 줄 '캔버스' 단추와 같은 모양, Jay 12-03 시안 E). All 의 격자와 구분.
  //  evenodd 라 조각을 겹치면 구멍이 난다 → 노드·줄기를 겹치지 않는 외곽선 하나로
  canvas: "M1.8 5.8H4.8A1.2 1.2 0 0 1 6 7V7.3H7.5V2.7H10V2.4A1.2 1.2 0 0 1 11.2 1.2H14.2A1.2 1.2 0 0 1 15.4 2.4V4.4A1.2 1.2 0 0 1 14.2 5.6H11.2A1.2 1.2 0 0 1 10 4.4V4.1H8.9V11.9H10V11.6A1.2 1.2 0 0 1 11.2 10.4H14.2A1.2 1.2 0 0 1 15.4 11.6V13.6A1.2 1.2 0 0 1 14.2 14.8H11.2A1.2 1.2 0 0 1 10 13.6V13.3H7.5V8.7H6V9A1.2 1.2 0 0 1 4.8 10.2H1.8A1.2 1.2 0 0 1 .6 9V7A1.2 1.2 0 0 1 1.8 5.8Z",
};
const FillIcon = ({ d }: { d: string }) => <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path fillRule="evenodd" d={d} /></svg>;
// 트리 Workspace 칸·메뉴의 표(Jay 12-02) — null = 모든 공간(채운 네 칸) · "" = 공간 없음(점선 빈 칸) · 그 밖 = 공용 WorkspaceMark
const wsMarkOf = (id: string | null, name: string) => id === null ? <span className="canvas-ws-all" aria-hidden="true"><FillIcon d={FILL.grid} /></span>
  : id === "" ? <span className="canvas-ws-none" aria-hidden="true" /> : <WorkspaceMark id={id} label={name} />;
const Icon = ({ d, fill }: { d: string; fill?: boolean }) => <svg width="16" height="16" viewBox="0 0 16 16" fill={fill ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.5"
  strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>;
// ⋮ — 글꼴 '⋮' 은 점이 왼쪽 아래로 쏠려(시안 ②) 점 셋을 그려 단추 정가운데에 둔다
const Dots = () => <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
  <circle cx="8" cy="3.5" r="1.5" /><circle cx="8" cy="8" r="1.5" /><circle cx="8" cy="12.5" r="1.5" /></svg>;
// 이름 옆 연필(Jay 12-03 — 이름에 마우스를 올리면). 여는 단추 안의 표시라(단추 안에 단추 불가) 누름·두 번 누름을 위로 보내지 않는다 — 키보드는 F2·메뉴 Rename
const RenamePen = ({ onRename }: { onRename: () => void }) => <span className="canvas-list-rename" title="Rename" aria-hidden="true"
  onClick={event => { event.stopPropagation(); onRename(); }} onDoubleClick={event => event.stopPropagation()}><Icon d={ICON.rename} /></span>;
// 카드 단추 안의 조작 칸(연필·공간 이름) — 거기서 시작한 휠 클릭(새 창)·끌기(폴더로)는 카드 동작이 아니다(묶음 리뷰 6 A3).
//  끌기는 dragstart 의 대상이 늘 카드 단추라 누른 자리(mousedown)로 가린다
const fromCardControl = (target: EventTarget | null) => target instanceof Element && !!target.closest(".canvas-list-rename, .canvas-list-workspace.can-pick");
// 공용 사전에 같은 한국어가 다른 뜻으로 이미 있는 낱말('필터'·'생성'·'접기')만 이 화면의 한·영 짝으로(기록 문서 결정)
const pick = (ko: string, en: string) => getLang() === "en" ? en : ko;
// 옛 새 페이지 기본 이름(12-03 전 SceneBoard 가 t("빈 페이지") 로 지었다 — 화면 언어에 따라 둘 중 하나로 저장됨). 지금 새 페이지는 'Page N'(scenePages.nextPageName)
const DEFAULT_PAGE_NAMES = new Set(["빈 페이지", "Empty page"]);

// 즐겨찾기(Jay 12-02 시안 ⑤) — 이 브라우저·계정별 캔버스 id 목록. 캔버스 저장 모양은 건드리지 않는다(기록 문서 결정).
const favoritesKey = () => `${STORAGE_KEYS.canvasFavorites}:${getAccountNamespace()}`;
function readFavorites(): Set<string> {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(favoritesKey()) ?? "[]");
    return new Set(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : []);
  } catch { return new Set(); }
}

// 탭 순서의 칸 나눔(시안 ⑤) — 즐겨찾기 → 폴더 → 폴더 없음. 즐겨찾기 캔버스는 다른 칸에 다시 넣지 않는다.
function tabSections(scenes: Scene[], activeId: string | null, favorites: ReadonlySet<string>) {
  const favs: Scene[] = [], loose: Scene[] = [], folders: Extract<TabRowItem, { kind: "folder" }>[] = [];
  for (const item of tabRowItems(scenes, activeId)) {
    if (item.kind === "folder") {
      favs.push(...item.members.filter(scene => favorites.has(scene.id)));
      folders.push({ ...item, members: item.members.filter(scene => !favorites.has(scene.id)) });
    } else if (!item.inFolder) (favorites.has(item.scene.id) ? favs : loose).push(item.scene);
  }
  return { favs, folders, loose };
}

// 하위 페이지와 그중 '떨어진 페이지'(경로 메뉴의 detachedPages 와 같은 기준 — entryOf 가 입구를 못 찾는 페이지)
const pageSummaries = new WeakMap<readonly Scene[], Map<string, { pages: Scene[]; loose: Set<string> }>>();
function pagesOf(scenes: Scene[], id: string) {
  let summaries = pageSummaries.get(scenes);
  if (!summaries) { summaries = new Map(); pageSummaries.set(scenes, summaries); }
  const cached = summaries.get(id);
  if (cached) return cached;
  const pages = descendantsOf(scenes, id);
  const summary = { pages, loose: new Set(pages.filter(page => !entryOf(scenes, pageParentId(page) ?? "", page.id)).map(page => page.id)) };
  summaries.set(id, summary);
  return summary;
}

// 왼쪽 구조 트리(Jay 12-02 시안 v3 C1 → 시안 A·메뉴) — 탭 줄 순서의 캔버스·폴더와 그 밑의 페이지. 누르면 고르고(오른쪽에 보임), 두 번 누르면 연다.
//  트리엔 숫자가 없어(Jay 12-02) 줄 단추 글자 = 캔버스 이름 — 이름으로 카드 단추를 찾는 시험은 .canvas-tree-name 을 뺀다.
//  폴더 카드로 들어간 폴더(openFolder)는 그 폴더 줄을 켠다.
//  시안 v2(Jay 12-02 '②-1로 만들어') — ＋ = 새 캔버스/새 폴더 메뉴 · 정렬 단추 → 필터 단추(오른쪽 목록과 같은 값) · 제목 밑 Workspace 칸 · 필터대로만 보임.
//   메뉴는 오른쪽 목록(CanvasList)이 그린다 — 필터·정렬 상태가 하나라서.
function CanvasTree({ scenes, activeId, detachedIds, favorites, picked, openFolder, onPick, onOpen, sort, canAdd, filtering, visible, wsLabel, wsMark, toolKind, onToolMenu, menuId, onMenu, renaming, renameInput }: {
  scenes: Scene[]; activeId: string | null; detachedIds: ReadonlySet<string>; favorites: ReadonlySet<string>; picked: string | null; openFolder: string | null;
  onPick: (id: string | null) => void; onOpen: (id: string) => boolean;
  sort: string; canAdd: () => boolean; filtering: boolean; visible: (scene: Scene) => boolean; wsLabel: string; wsMark: React.ReactNode;
  toolKind: ToolKind | null; onToolMenu: (kind: ToolKind, x: number, y: number) => void;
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
  // 찾는 동안은 맞는 것과 그 위 층만 남기고 다 펼친다
  const q = (find ?? "").trim().toLocaleLowerCase();
  const hit = (scene: Scene) => scene.name.toLocaleLowerCase().includes(q);
  const shows = (scene: Scene) => !q || hit(scene) || descendantsOf(scenes, scene.id).some(hit);
  // 맨 위 캔버스는 필터(공간·폴더·페이지)도 맞아야 보인다 — 페이지 줄은 부모를 따른다
  const showsTop = (scene: Scene) => shows(scene) && visible(scene);
  const menuButton = (kind: ToolKind) => ({
    "aria-haspopup": "menu" as const, "aria-expanded": toolKind === kind,
    onMouseDown: (event: React.MouseEvent) => { if (toolKind === kind) event.stopPropagation(); /* 바깥 누르기 닫힘과 겹쳐 다시 열리지 않게 */ },
    onClick: (event: React.MouseEvent<HTMLButtonElement>) => { const rect = event.currentTarget.getBoundingClientRect(); onToolMenu(kind, rect.left, rect.bottom + 4); },
  });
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
  // 공간 표 빈 자리는 같은 묶음(칸·폴더·이름순 전체)에 표 있는 캔버스가 보일 때만(Jay 12-03 시안 ⑦-3) — 없으면 이름이 폴더 이름과 같은 줄
  const hasWs = (list: readonly Scene[]) => list.some(scene => !pageParentId(scene) && !!normalizeSceneWorkspace(scene.workspace));
  const row = (scene: Scene, depth: number, slot = false): React.ReactNode => {
    if (!shows(scene) || (!pageParentId(scene) && !visible(scene))) return null;
    const kids = ordered(childrenOf(scenes, scene.id)).filter(shows);
    const parentId = pageParentId(scene);
    // 경로 메뉴의 '떨어진 페이지'(detachedPages)와 같은 기준
    const loose = !!parentId && !entryOf(scenes, parentId, scene.id);
    const expanded = !!q || open.has(scene.id);
    const workspace = parentId ? undefined : normalizeSceneWorkspace(scene.workspace);
    // 워크스페이스를 안 정한 캔버스는 묶음에 표가 있을 때만 아이콘 없이 자리(이름 줄 맞춤) · 칸 제목 밑 줄엔 ★ 같은 칸 아이콘을 다시 달지 않는다(Jay 12-02)
    const icon = parentId ? <CanvasToolIcon kind="page" />
      : workspace ? <WorkspaceMark id={workspace.id} label={sceneWorkspaceLabel(scene, options ?? []) || workspace.name || workspace.id} className="sm" />
      : slot ? <span className="canvas-tree-noicon" aria-hidden="true" /> : null;
    const editingHere = renaming === scene.id;
    const menuAt = (event: { preventDefault(): void }, x: number, y: number) => { event.preventDefault(); onMenu(scene, x, y); };
    return <Fragment key={scene.id}>
      <div className={`canvas-tree-row${parentId ? "" : " top"}${loose ? " loose" : ""}${picked === scene.id ? " on" : ""}${editingHere ? "" : " has-more"}${menuId === scene.id ? " menu" : ""}`}
        style={{ "--depth": depth } as React.CSSProperties} onContextMenu={editingHere ? undefined : event => menuAt(event, event.clientX, event.clientY)}>
        {/* › 는 이름(과 라임 페이지 아이콘) 뒤(시안 모음) — 이름 단추가 줄을 다 채우지 않아 남은 자리(gap)도 누르면 고르고 두 번이면 연다 */}
        {editingHere ? <div className="canvas-tree-name editing">{icon}{renameInput(scene)}</div> : <>
          <button type="button" className="canvas-tree-name" aria-current={picked === scene.id ? "true" : undefined}
            title={t("누르면 고르기 · 두 번 누르면 열기")} onClick={() => onPick(scene.id)} onDoubleClick={() => onOpen(scene.id)}
            onKeyDown={event => {
              if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
              const rect = event.currentTarget.getBoundingClientRect(); menuAt(event, rect.left, rect.bottom);
            }}>
            {icon}
            <span className="canvas-tree-label">{marked(scene.name)}</span>
            {/* 트리엔 숫자를 쓰지 않는다 — 접혀서 안이 안 보일 때 페이지가 있다는 표시만(Jay 12-02) */}
            {!expanded && !!kids.length && <span className="canvas-tree-pages" title={t("페이지")}><CanvasToolIcon kind="page" /></span>}
            {loose && <small className="scene-page-loose-chip">{t("떨어짐")}</small>}
            {detachedIds.has(scene.id) && <CanvasFloatIcon />}
          </button>
          {!!kids.length && fold(expanded, () => flip(setOpen, scene.id))}
          <span className="canvas-tree-gap" aria-hidden="true" onClick={() => onPick(scene.id)} onDoubleClick={() => onOpen(scene.id)} />
          <button type="button" className="canvas-tree-more" aria-label={t("캔버스 메뉴")} aria-haspopup="menu" aria-expanded={menuId === scene.id}
            onClick={event => { const rect = event.currentTarget.getBoundingClientRect(); onMenu(scene, rect.left, rect.bottom); }}><Dots /></button>
        </>}
      </div>
      {expanded && kids.map(kid => row(kid, depth + 1))}
    </Fragment>;
  };
  // 트리에서 고른 것(페이지면 그 맨 위 캔버스)이 든 폴더 — 그 폴더 줄 아이콘만 라임
  //  폴더 줄 members 는 즐겨찾기를 뺀 표시 목록이라 캔버스의 폴더로 본다(묶음 리뷰 7 A1)
  const pickedFolder = picked ? normalizeTabFolder(rootOf(scenes, picked)?.tabFolder)?.id : undefined;
  const folderRows = (item: Extract<TabRowItem, { kind: "folder" }>) => {
    const folderOpen = !!q || !closedFolders.has(item.folder.id);
    // 왼쪽 사이드바 폴더 아이콘 모양 — 펼침 = 열린 폴더 · 고른 캔버스가 든 폴더(또는 들어간 폴더)만 라임, 나머지 회색(Jay 12-03 시안 B)
    const lit = openFolder === item.folder.id || pickedFolder === item.folder.id;
    return <Fragment key={item.key}>
      <div className={`canvas-tree-row top folder${openFolder === item.folder.id ? " on" : ""}`}>
        <button type="button" className="canvas-tree-name" onClick={() => flip(setClosedFolders, item.folder.id)}>
          <span className={`canvas-tree-folder-ic${folderOpen ? " open" : ""}${lit ? " lit" : ""}`} aria-hidden="true" />
          <span className="canvas-tree-label">{item.folder.name}</span>
        </button>
        {fold(folderOpen, () => flip(setClosedFolders, item.folder.id))}
        <span className="canvas-tree-gap" aria-hidden="true" onClick={() => flip(setClosedFolders, item.folder.id)} />
      </div>
      {folderOpen && item.members.map(member => row(member, 1, hasWs(item.members.filter(showsTop))))}
    </Fragment>;
  };
  // 탭 순서는 오른쪽 목록과 같은 칸(즐겨찾기 → 폴더 → 폴더 없음, 시안 ⑤), 이름순은 칸 없이 · 칸 이름 = 띠 + 색 칸(시안 v2)
  //  칸 이름은 한국어 화면에서도 영어 — Favorites · Folders · Canvases(옛 '폴더 없음', Jay 12-02 시안 모음)
  const section = (kind: "fav" | "folder" | "loose", title: string, nodes: React.ReactNode[]) => nodes.length ? <>
    <div className="canvas-tree-sec-label"><span className={`canvas-tree-tile ${kind}`}><FillIcon d={kind === "fav" ? FILL.star : kind === "folder" ? FILL.folder : FILL.canvas} /></span>
      <span className="canvas-tree-sec-name">{title}</span></div>{nodes}</> : null;
  const sections = sort === "name" ? null : tabSections(scenes, activeId, favorites);
  // 이름순 맨 위 줄도 칸과 같은 showsTop — 부모가 없어진 페이지는 맨 위로 세지만 row 는 '페이지 = 필터 건너뜀'이라 필터를 뚫었다(묶음 리뷰 3 B2)
  const group = (list: readonly Scene[]) => { const shown = list.filter(showsTop), slot = hasWs(shown); return shown.map(scene => row(scene, 0, slot)); };
  const rows = !sections ? group(ordered(topLevelScenes(scenes))) : <>
    {section("fav", "Favorites", group(sections.favs))}
    {section("folder", "Folders", sections.folders.filter(item => item.members.some(showsTop)).map(folderRows))}
    {section("loose", "Canvases", group(sections.loose))}
  </>;
  // 머리 줄 = '⊞ All'(모든 캔버스 고르기, 고르면 라임 바탕) + 찾기·필터·＋(찾기·필터 자리 바꿈, Jay 12-03) — 따로 있던 '모든 캔버스' 줄은 없앴다(시안 모음)
  // 위아래 = Workspace 칸이 맨 위, 그 밑 All 줄(Jay 12-03 — '순서 위아래 바꾸기')
  const allOn = !picked && !openFolder;
  return <nav ref={ref} className="canvas-tree" aria-label={t("캔버스 구조")}>
    {/* 작업 공간 고르기 — 필터의 Workspace 와 같은 값(시안 v2) */}
    <button type="button" className={`canvas-tree-ws${toolKind === "workspace" ? " on" : ""}`} {...menuButton("workspace")}>
      <span>Workspace</span>{wsMark}<b>{wsLabel}</b><span aria-hidden="true">{toolKind === "workspace" ? "▴" : "▾"}</span></button>
    <div className={`canvas-tree-title${allOn ? " on" : ""}`}>
      <button type="button" className="canvas-tree-all" aria-current={allOn ? "true" : undefined} onClick={() => onPick(null)}><FillIcon d={FILL.grid} /><span>All</span></button>
      <button type="button" className={`canvas-tree-tool${find === null ? "" : " on"}`} aria-label={t("찾기")} title={t("찾기")} aria-pressed={find !== null}
        onClick={() => setFind(find === null ? "" : null)}><Icon d={ICON.search} /></button>
      <button type="button" className={`canvas-tree-tool${toolKind === "treeFilter" ? " on" : ""}`} aria-label={pick("필터", "Filter")} title={pick("필터", "Filter")} {...menuButton("treeFilter")}>
        <Icon d={ICON.sort} />{filtering && <span className="canvas-tree-dot" aria-hidden="true" />}</button>
      <button type="button" className={`canvas-tree-tool${toolKind === "add" ? " on" : ""}`} aria-label={t("추가하기")} title={t("추가하기")} disabled={!canAdd()}
        {...menuButton("add")}><Icon d={ICON.plus} /></button>
    </div>
    {find !== null && <label className="canvas-tree-search"><Icon d={ICON.search} />
      <input type="search" autoFocus aria-label={t("캔버스·페이지 찾기")} placeholder={t("캔버스·페이지 찾기")} value={find}
        onChange={event => setFind(event.target.value)}
        onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setFind(null); } }} /></label>}
    {rows}
    {(!!q || filtering) && !topLevelScenes(scenes).some(showsTop) && <p className="canvas-tree-empty">{t("찾는 캔버스가 없습니다")}</p>}
  </nav>;
}

export function CanvasList({ scenes, activeId, detachedIds, canEdit, canAdd, onOpen, onAdd, onRename, onDelete, onAssignWorkspace, onDetach, onAction, allowKeep, onTabFolder, treeSlot,
  openFolder: openFolderProp, onOpenFolder, cardScale = 1, view: viewProp, onViewChange, trashCounts, onOpenTrash }: Props) {
  const t = useT();
  const options = cachedWorkspaceOptions();
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState("tabs");
  const [localView, setLocalView] = useState<"grid" | "list">(() => {
    try { return localStorage.getItem(STORAGE_KEYS.canvasListView) === "list" ? "list" : "grid"; } catch { return "grid"; }
  });
  const view = viewProp ?? localView;
  const changeView = (mode: "grid" | "list") => {
    if (onViewChange) onViewChange(mode); else setLocalView(mode);
    try { localStorage.setItem(STORAGE_KEYS.canvasListView, mode); } catch { /* 보기만 기억한다. */ }
  };
  const [pageRenaming, setPageRenaming] = useState<string | null>(null); // 페이지 메뉴 안에서 이름을 바꾸는 페이지(Jay 12-03)
  const [editing, setEditing] = useState<{ id: string; created: boolean } | null>(null);
  // tree = 트리 줄의 ⋮·우클릭에서 연 메뉴(Rename 을 트리 줄 안 이름 칸으로)
  const [menu, setMenu] = useState<{ id: string; x: number; y: number; tree?: boolean } | null>(null);
  const [treeRenaming, setTreeRenaming] = useState<string | null>(null);
  const [workspaceMenu, setWorkspaceMenu] = useState<SceneMenuTarget | null>(null);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  // 고른 카드(한 번 누름·Tab 초점) = 라임 테두리. 아무것도 안 골랐으면 지금 캔버스(Jay 12-03 — 테두리가 고른 카드로 넘어가야) · 폴더는 "folder:" + id
  //  고른 자리(들어가 있는 폴더·트리에서 고른 캔버스)를 함께 적어, 폴더나 페이지 화면을 드나들면 다시 지금 캔버스가 밝다(아래 selected · 묶음 리뷰 6 재확인 R1)
  const [selectedAt, setSelectedAt] = useState<{ id: string; folder: string | null; picked: string | null } | null>(null);
  const [error, setError] = useState("");
  // 머리 막대(시안 ⑥) — 🔍 로 펼치는 찾기 칸 · [레이아웃]·[필터] 메뉴 · 필터(null = 전체, "" = 지정 없음/폴더 없음)
  const [searchOpen, setSearchOpen] = useState(false);
  const [toolMenu, setToolMenu] = useState<{ kind: ToolKind; x: number; y: number } | null>(null);
  // 새 폴더(시안 v2) — 탭 줄처럼 빈 폴더는 이 화면 안에만 있다가 캔버스가 들어가면 씬의 tabFolder 로 남는다
  const [emptyFolders, setEmptyFolders] = useState<TabFolder[]>([]);
  const [folderEditing, setFolderEditing] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [filter, setFilter] = useState<{ ws: string | null; folder: string | null; pages: boolean }>({ ws: null, folder: null, pages: false });
  const [closedFolders, setClosedFolders] = useState(() => new Set<string>());
  const list = view === "list"; // 리스트 보기(A4)에만 그리는 칩·공간 줄·큰 숫자 칸 글자
  // 리스트 보기(A4) 이름은 한 줄 — 넘치는 이름만 끝을 흐린다('…' 금지). 트리 이름처럼 그릴 때마다 잰다
  const mainRef = useRef<HTMLDivElement>(null);
  const pressAt = useRef<EventTarget | null>(null); // 카드 단추를 누른 자리(fromCardControl)
  useLayoutEffect(() => {
    if (!list) return;
    mainRef.current?.querySelectorAll<HTMLElement>(".canvas-list-name-text").forEach(el => { el.dataset.overflow = String(el.scrollWidth > el.clientWidth); });
  });
  const [pagesMenu, setPagesMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  // shortcut: 처음 그릴 때 한 번 읽는다 — 다른 창에서 바꾼 즐겨찾기는 목록을 다시 열 때 보인다. 바로 맞춰야 하면 storage 이벤트를 들을 것
  const [favorites, setFavorites] = useState(readFavorites);
  const toggleFavorite = (id: string) => {
    const next = new Set(favorites);
    if (!next.delete(id)) next.add(id);
    setFavorites(next);
    try { localStorage.setItem(favoritesKey(), JSON.stringify([...next])); } catch { /* 이 화면에서만 보인다. */ }
  };
  // 트리에서 고른 캔버스·페이지(null = 모든 캔버스). 지워지면 모든 캔버스로 돌아간다.
  const [picked, setPicked] = useState<string | null>(null);
  const pickedScene = picked ? scenes.find(scene => scene.id === picked) : undefined;
  useEffect(() => { if (picked && !pickedScene) setPicked(null); }, [picked, pickedScene]);
  // 폴더 카드로 들어간 폴더(Jay 12-02 폴더 카드) — 그 폴더 캔버스만 보인다. 폴더가 사라지면(풀기·다 빼기) 모든 캔버스로.
  //  App 이 넘기면(뒤로가기 기록에 실림) 그 값을 쓰고, 아니면 이 화면 안 상태
  const [localFolder, setLocalFolder] = useState<string | null>(null);
  const openFolder = openFolderProp !== undefined ? openFolderProp : localFolder;
  const setOpenFolder = (id: string | null, replace = false) => { if (onOpenFolder) onOpenFolder(id, replace); else setLocalFolder(id); };
  const pickedId = pickedScene?.id ?? null;
  const selected = selectedAt && selectedAt.folder === openFolder && selectedAt.picked === pickedId ? selectedAt.id : null;
  const setSelected = (id: string) => setSelectedAt({ id, folder: openFolder, picked: pickedId });
  const [folderMenu, setFolderMenu] = useState<{ folder: TabFolder; x: number; y: number } | null>(null);
  const folderMembers = (id: string) => topLevelScenes(scenes).filter(scene => normalizeTabFolder(scene.tabFolder)?.id === id);
  const openFolderInfo = openFolder ? normalizeTabFolder(folderMembers(openFolder)[0]?.tabFolder) : undefined;
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 폴더가 사라져 저절로 닫힘 = 기록을 쌓지 않는다(replace)
  useEffect(() => { if (openFolder && !openFolderInfo) setOpenFolder(null, true); }, [openFolder, openFolderInfo]);
  // 폴더가 열리면(폴더 카드·메뉴 Open·뒤로가기 되살림) 트리에서 고른 캔버스를 내려놓는다 — 남으면 그 화면이 폴더를 가렸다(묶음 리뷰 3 B1)
  useEffect(() => { if (openFolder) setPicked(null); }, [openFolder]);
  const menuScene = scenes.find(scene => scene.id === menu?.id);
  const deleting = scenes.find(scene => scene.id === deleteId);
  const matchesName = (scene: Scene) => scene.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());
  const matches = (scene: Scene) => matchesName(scene) || descendantsOf(scenes, scene.id).some(matchesName);
  // 필터(공간·폴더·페이지) — 왼쪽 트리도 같은 것으로 거른다(시안 v2)
  const visible = (scene: Scene) => (filter.ws === null || (normalizeSceneWorkspace(scene.workspace)?.id ?? "") === filter.ws)
    && (filter.folder === null || (normalizeTabFolder(scene.tabFolder)?.id ?? "") === filter.folder)
    && (!filter.pages || hasChildren(scenes, scene.id));
  const passes = (scene: Scene) => matches(scene) && visible(scene);
  const spaces = new Map(topLevelScenes(scenes).flatMap(scene => { const ws = normalizeSceneWorkspace(scene.workspace);
    return ws ? [[ws.id, sceneWorkspaceLabel(scene, options ?? []) || ws.name || ws.id] as const] : []; }));
  const wsLabel = filter.ws === null ? "All" : filter.ws === "" ? "Unassigned" : spaces.get(filter.ws) ?? filter.ws;
  const canFolder = !!onTabFolder && canAdd();
  const openTool = (kind: ToolKind, x: number, y: number) => setToolMenu(toolMenu?.kind === kind ? null : { kind, x, y });
  const newFolder = () => {
    if (!onTabFolder || !canAdd() || !topLevelScenes(scenes).length) return;
    const folder = { id: newFolderId(), name: "새 폴더" }; // 저장되는 이름 — 탭 줄 새 폴더와 같은 글자
    // 폴더 칸은 탭 순서에서만 보인다 — 새 폴더가 가려지지 않게 정렬·찾기·필터를 푼다
    setPicked(null); setOpenFolder(null); setSort("tabs"); setQuery(""); setFilter({ ws: null, folder: null, pages: false });
    setClosedFolders(prev => { if (!prev.has("@folders")) return prev; const next = new Set(prev); next.delete("@folders"); return next; });
    setEmptyFolders(prev => [folder, ...prev]); setFolderEditing(folder.id);
  };
  // 폴더 카드 이름 칸 — 빈 새 폴더는 이 화면 안에서만, 진짜 폴더는 탭 줄과 같은 rename
  const renameFolder = (folder: TabFolder, name: string | null) => {
    setFolderEditing(null);
    if (!name || name === folder.name) return;
    if (emptyFolders.some(item => item.id === folder.id)) setEmptyFolders(prev => prev.map(item => item.id === folder.id ? { ...item, name } : item));
    else onTabFolder?.({ type: "rename", folderId: folder.id, name });
  };
  // 카드를 폴더 상자에 놓으면 그 폴더로 — 탭 줄과 같은 put, beforeId = 자기 id 라 탭 순서는 그대로
  const putIntoFolder = (id: string, folder: TabFolder) => {
    setDropTarget(null);
    const scene = scenes.find(item => item.id === id);
    if (!scene || pageParentId(scene) || !onTabFolder || !canAdd() || normalizeTabFolder(scene.tabFolder)?.id === folder.id) return;
    if (onTabFolder({ type: "put", id, folder: { id: folder.id, name: folder.name }, beforeId: id }) === false) { setError(t("폴더에 넣지 못했습니다")); return; }
    setEmptyFolders(prev => prev.filter(item => item.id !== folder.id));
  };
  const dropProps = (folder: TabFolder) => canFolder ? {
    onDragOver: (event: React.DragEvent) => {
      if (!event.dataTransfer.types.includes(CANVAS_DRAG)) return;
      event.preventDefault(); event.dataTransfer.dropEffect = "move";
      if (dropTarget !== folder.id) setDropTarget(folder.id);
    },
    onDragLeave: (event: React.DragEvent) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropTarget(current => current === folder.id ? null : current);
    },
    onDrop: (event: React.DragEvent) => {
      const id = event.dataTransfer.getData(CANVAS_DRAG);
      if (!id) return;
      event.preventDefault(); putIntoFolder(id, folder);
    },
  } : {};
  const shown = topLevelScenes(scenes).filter(passes);
  // 찾기·특정 폴더 필터 중에는 폴더 카드 대신 맞는 캔버스를 이름순으로 바로(폴더 안 결과가 카드 뒤에 숨지 않게)
  const flat = sort === "name" || !!query.trim() || (filter.folder !== null && filter.folder !== "");
  const sections = flat ? null : tabSections(scenes, activeId, favorites);
  const favShown = sections?.favs.filter(passes) ?? [], looseShown = sections?.loose.filter(passes) ?? [];
  // 폴더 카드 = 막 만든 빈 폴더(맨 앞) + 거른 뒤 캔버스가 남는 폴더. 수·폴더 안은 즐겨찾기한 캔버스도 센다(즐겨찾기 칸은 지름길)
  const folderCards = sections ? [
    ...emptyFolders.filter(folder => !sections.folders.some(item => item.folder.id === folder.id)).map(folder => ({ folder, members: [] as Scene[] })),
    ...sections.folders.map(item => ({ folder: item.folder, members: folderMembers(item.folder.id).filter(passes) })).filter(item => item.members.length),
  ] : [];
  const folderShown = openFolderInfo ? folderMembers(openFolderInfo.id).filter(passes) : [];
  const add = () => {
    if (!canAdd()) return;
    const id = onAdd();
    if (!id) return;
    // 새 캔버스(폴더·공간·페이지 없음)를 가리는 찾기·필터를 푼다 — 가려지면 이름 칸이 안 뜨고 editing 이 남아 다른 카드 열기까지 막혔다(12-02 묶음 리뷰 지적 1)
    setQuery(""); setFilter({ ws: null, folder: null, pages: false }); setOpenFolder(null); setEditing({ id, created: true });
    // 새 카드가 들어가는 '폴더 없음' 칸을 접어 뒀으면 펼친다 — 접힌 채면 이름 칸이 안 보였다(시안 v2 Codex 리뷰 중간 2)
    setClosedFolders(prev => { if (!prev.has("@loose")) return prev; const next = new Set(prev); next.delete("@loose"); return next; });
  };
  const openMenu = (scene: Scene, x: number, y: number) => setMenu({ id: scene.id, x, y });
  const openPagesMenu = (scene: Scene, anchor: HTMLElement) => { const rect = anchor.getBoundingClientRect(); setPagesMenu({ id: scene.id, x: rect.left, y: rect.bottom + 4 }); };
  const renderCard = (scene: Scene) => {
    const { pages, loose } = pagesOf(scenes, scene.id);
    const kt = scene.cards.filter(card => card.kind === "kt").length;
    const news = scene.cards.filter(card => card.kind === "generation").length, comfy = scene.cards.filter(card => card.kind === "comfy").length;
    const away = detachedIds.has(scene.id);
    const current = scene.id === (activeId ? rootOf(scenes, activeId)?.id : activeId);
    const editingHere = editing?.id === scene.id && !away;
    const CardBody = editingHere ? "div" : "button";
    const workspace = normalizeSceneWorkspace(scene.workspace);
    const label = sceneWorkspaceLabel(scene, options ?? []) || workspace?.name || workspace?.id;
    const placedPages = pages.filter(page => !loose.has(page.id));
    const trashed = trashCounts?.get(scene.id) ?? 0;
    const folderName = normalizeTabFolder(scene.tabFolder)?.name;
    const fav = favorites.has(scene.id);
    // 이름 연필·공간 바꾸기 = 메뉴 Rename·Assign workspace 와 같은 조건(Jay 12-03)
    const canRename = !away && canEdit(scene.id), canAssign = canRename && !pageParentId(scene);
    const draggable = !editingHere && canFolder && !pageParentId(scene);
    // 카드 휠 클릭 = 그 캔버스를 별도 창으로(Jay 12-02 — 탭 휠 클릭·메뉴 'Open in new window' 와 같은 관문, 창 자리 = 카드 밑). 떠 있는 캔버스면 관문이
    //  그 창을 앞으로. 크롬은 휠 클릭 처리 안의 창 열기를 같은 창의 새 탭으로 열어 한 박자 미룬다. 페이지(부모 잃어 카드로 보이는 것)·이름 편집 중은 빼고,
    //  페이지 칩은 이 단추 밖이라 휠 클릭이 닿지 않는다
    const wheelOpens = !editingHere && !pageParentId(scene) && (away || canEdit(scene.id));
    const openByWheel = (event: React.MouseEvent<HTMLElement>) => {
      if (event.button !== 1 || editing || fromCardControl(event.target)) return;
      event.preventDefault();
      const rect = event.currentTarget.getBoundingClientRect(), x = window.screenX + rect.left, y = window.screenY + rect.bottom;
      window.setTimeout(() => void onDetach(scene.id, x, y).then(result => {
        if (!result.ok && result.reason !== "busy" && result.reason !== "elsewhere") setError(t("창을 열지 못했습니다")); // busy = App 이 안내 · elsewhere = 떠 있는 창을 앞으로
      }, () => setError(t("창을 열지 못했습니다"))), 0);
    };
    // 리스트 보기 A4(Jay 12-03) — 왼쪽 띠·공간 이름 색 = 워크스페이스 표식과 같은 색상환 각도(--ws-h)
    const lit = selected === null ? current : selected === scene.id;
    return <article key={scene.id} className={`canvas-list-card${current ? " canvas-list-current" : ""}${lit ? " canvas-list-sel" : ""}${pages.length ? " has-pages" : ""}${loose.size ? " has-loose" : ""}${trashed ? " has-trash" : ""}${workspace ? " has-ws" : ""}`}
      data-canvas-id={scene.id} style={workspace ? { "--ws-h": workspaceMarkHue(workspace.id) } as CSSProperties : undefined} onFocus={() => setSelected(scene.id)}
      onContextMenu={event => { event.preventDefault(); openMenu(scene, event.clientX, event.clientY); }}>
      {/* 두 번 눌러 연다(Jay 12-03 — 한 번 누름 = 카드에 초점·테두리만) · 키보드 Enter = 열기 · F2 = 이름 바꾸기 */}
      <CardBody type={editingHere ? undefined : "button"} className="canvas-list-open" aria-label={scene.name} aria-current={current ? "page" : undefined}
        title={away ? pick("다른 창에 열려 있습니다 — 두 번 누르면 그 창으로", "Open in another window — double-click to go there") : scene.name}
        draggable={draggable || undefined} onDragEnd={draggable ? () => setDropTarget(null) : undefined}
        onMouseDownCapture={(event: React.MouseEvent) => { pressAt.current = event.target; }}
        onDragStart={draggable ? (event: React.DragEvent) => {
          if (fromCardControl(pressAt.current)) { event.preventDefault(); return; }
          event.dataTransfer.setData(CANVAS_DRAG, scene.id); event.dataTransfer.effectAllowed = "move";
        } : undefined}
        onDoubleClick={() => { if (!editing) onOpen(scene.id); }}
        onMouseDown={wheelOpens ? (event: React.MouseEvent) => { if (event.button === 1) event.preventDefault(); } : undefined} // 휠 누름의 자동 스크롤 막기
        onAuxClick={wheelOpens ? openByWheel : undefined} onKeyDown={event => {
          if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
            event.preventDefault(); const rect = event.currentTarget.getBoundingClientRect(); openMenu(scene, rect.left, rect.bottom);
          } else if (editingHere || editing) return;
          else if (event.key === "Enter") { event.preventDefault(); onOpen(scene.id); }
          else if (event.key === "F2" && canRename) { event.preventDefault(); setEditing({ id: scene.id, created: false }); }
        }}>
        <span className="canvas-list-preview"><Preview scene={scene} />
          {!scene.cards.length && <span className="canvas-list-empty-preview">{t("빈 캔버스")}</span>}
          {current && <span className="canvas-list-current-badge">Current</span>}
        </span>
        {/* 이름 칸 — 격자는 칸을 풀어(display: contents) 지금 그대로, 리스트는 이름 줄 + 그 밑 공간·폴더 줄(A4) */}
        <span className="canvas-list-info">
          <span className="canvas-list-name">
            {editingHere ? <NameInput key={scene.id} scene={scene} created={editing.created}
              canEdit={canEdit} onSave={onRename} onOpen={onOpen} onDone={() => setEditing(null)} /> : <>
              {away && <CanvasFloatIcon />}
              {workspace && <WorkspaceMark id={workspace.id} label={label ?? workspace.id} className="sm" />}
              <span className="canvas-list-name-text">{scene.name}</span>
              {canRename && <RenamePen onRename={() => setEditing({ id: scene.id, created: false })} />}
              {list && current && <span className="canvas-list-chip current">Current</span>}
              {list && away && <span className="canvas-list-chip away"><CanvasFloatIcon />{pick("다른 창에 열림", "Open in another window")}</span>}
            </>}
          </span>
          {list && <span className="canvas-list-meta">
            {/* 공간 = 글자 표 + 이름(Jay 12-03 — 워크스페이스 고르기 목록과 같은 모양). 마우스를 올리면 ▾, 누르면 Assign workspace 와 같은 창(Jay 12-03) */}
            <span className={`canvas-list-workspace${canAssign ? " can-pick" : ""}`} title={canAssign ? pick("워크스페이스 바꾸기", "Change workspace") : undefined}
              onDoubleClick={canAssign ? event => event.stopPropagation() : undefined}
              onClick={canAssign ? event => {
                event.stopPropagation(); const rect = event.currentTarget.getBoundingClientRect();
                setWorkspaceMenu({ sceneId: scene.id, sceneName: scene.name, current: workspace, x: rect.left, y: rect.bottom + 4 });
              } : undefined}>
              {workspace && <WorkspaceMark id={workspace.id} label={label ?? workspace.id} className="sm" />}{label || pick("워크스페이스 없음", "No workspace")}
              {canAssign && <Icon d={ICON.chev} />}</span>
            {folderName && <span className="canvas-list-folder"><FolderFill />{folderName}</span>}
          </span>}
        </span>
        {/* 카드 정보(시안 ③) — 노드 = 카드 전체 수 · 생성 = New + Comfy 카드 수. 격자는 아이콘 + 숫자만(이름은 마우스를 올리면, Jay 12-02 A안 +
            아이콘·숫자 줄). 리스트 보기(A4)는 큰 숫자 칸 넷 — 페이지·휴지통 칸은 수가 있으면 칩 단추가 그 자리에 얹힌다 */}
        <span className="canvas-list-stats">
          <span className="canvas-list-stat" title={t("노드")}><NodeCountIcon /><span className="canvas-list-stat-label">{t("노드")}</span><b className={scene.cards.length ? undefined : "zero"}>{scene.cards.length}</b></span>
          <span className="canvas-list-stat" title={t("생성 = New {a} + Comfy {b}").replace("{a}", String(news)).replace("{b}", String(comfy)) + (kt ? " + KT " + kt : "")}>
            <GenCountIcon /><span className="canvas-list-stat-label">{pick("생성", "Generations")}</span><b className={news + comfy + kt ? undefined : "zero"}>{news + comfy + kt}</b></span>
          <span className="canvas-list-stat-pages" aria-hidden="true">{list && !pages.length && <><b>—</b><span>{t("페이지")}</span></>}</span>
          {/* 리스트 보기 넷째 칸 '휴지통'(Jay 12-18 L1) — 수가 있으면 빨간 칩 단추가 이 자리에 얹힌다 */}
          <span className="canvas-list-stat-trash" aria-hidden="true">{list && !trashed && <><b>—</b><span>{t("휴지통")}</span></>}</span>
        </span>
      </CardBody>
      {isOrphan(scenes, scene.id) && <span>{t("부모 없음")}</span>}
      {/* 별(Jay 12-02) — 미리보기 왼쪽 아래, 여는 단추 밖 단추. 즐겨찾기면 늘 꽉 찬 노란 별, 아니면 카드에 마우스·초점일 때 빈 별.
          별에 마우스 = 노란 별 + 말풍선(Add/Remove from favorites) · 누르면 ⋮ 메뉴의 즐겨찾기와 같은 토글(캔버스는 열지 않는다) */}
      {!pageParentId(scene) && <button type="button" className={`canvas-list-star-btn${fav ? " on" : ""}`} aria-pressed={fav}
        aria-label={fav ? "Remove from favorites" : "Add to favorites"} data-tip={fav ? "Remove from favorites" : "Add to favorites"}
        onClick={() => toggleFavorite(scene.id)}><Icon d={ICON.star} fill={fav} /></button>}
      {/* 페이지 칩(시안 모음) — 라임 아이콘 + 판에 있는 수(떨어진 수는 주황 배지) + ▾, 누르면 Pages 목록. 여는 단추 밖이라(단추 안 단추 불가)
          격자 보기에선 정보 줄 오른쪽 끝에 얹는다 */}
      {!!pages.length && <button type="button" className="canvas-list-pages-btn" aria-haspopup="menu" aria-expanded={pagesMenu?.id === scene.id}
        aria-label={t("페이지 {n}").replace("{n}", String(pages.length))} title={t("페이지")} onClick={event => openPagesMenu(scene, event.currentTarget)}>
        <CanvasToolIcon kind="page" /><span className="canvas-list-pages-num"><b>{chipCount(placedPages.length)}</b>
        {!!loose.size && <span className="canvas-list-count-badge loose" title={t("떨어진 페이지")}>{loose.size}</span>}</span>
        <span className="canvas-list-pages-label">{list && <span className="canvas-list-pages-word">{t("페이지")}</span>}<span aria-hidden="true">▾</span></span></button>}
      {/* 빨간 휴지통 칩(Jay 12-18 G2) — 늘 라임 칩 위 칸(라임 칩이 없어도 내려오지 않는다)·같은 폭, ▾ 자리는 비워 숫자 끝을 맞춘다.
          빨강은 이 칩만 Jay 지시로 예외(휴지통 창 안은 '빨강 = 영영 지우기' 그대로) */}
      {!!trashed && <button type="button" className="canvas-list-trash-btn" aria-label={`Trash · ${trashed} ${trashed === 1 ? "page" : "pages"}`}
        title={`Trash · ${trashed} ${trashed === 1 ? "page" : "pages"}`} onClick={() => onOpenTrash?.(scene.id)}>
        <TrashIcon /><b>{chipCount(trashed)}</b>{list && <span className="canvas-list-trash-word">{t("휴지통")}</span>}<span aria-hidden="true">▾</span></button>}
      <button type="button" className="canvas-list-more" aria-label={t("캔버스 메뉴")} aria-haspopup="menu"
        onClick={event => { const rect = event.currentTarget.getBoundingClientRect(); openMenu(scene, rect.left, rect.bottom); }}><Dots /></button>
    </article>;
  };
  const renderPagesMenu = (scene: Scene, x: number, y: number) => {
    const { pages, loose } = pagesOf(scenes, scene.id);
    const placed = pages.filter(page => !loose.has(page.id)), detached = pages.filter(page => loose.has(page.id));
    // 기본 이름 그대로인 페이지('빈 페이지' — 영어 화면에서 만들었으면 'Empty page')는 흐린 'Empty'(Jay 12-02 시안 모음)
    // 줄의 연필(마우스를 올리면)·F2 = 그 줄이 이름 칸으로(Jay 12-03 — 페이지 편집 가능 + 부모 캔버스가 다른 창에 없을 때)
    const item = (page: Scene) => { const blank = DEFAULT_PAGE_NAMES.has(page.name);
      const indent = { paddingLeft: 10 + Math.max(0, ancestors(scenes, page.id).length - 1) * 14 };
      if (pageRenaming === page.id) return <div key={page.id} className="canvas-list-page-rename" style={indent}><CanvasToolIcon kind="page" />
        <NameInput scene={page} created={false} canEdit={canEdit} onSave={onRename} onOpen={onOpen} onDone={() => setPageRenaming(null)} /></div>;
      const renamable = !detachedIds.has(scene.id) && !detachedIds.has(page.id) && canEdit(page.id);
      return <button key={page.id} role="menuitem" className={loose.has(page.id) ? "loose" : undefined}
        style={indent} onClick={() => { setPagesMenu(null); onOpen(page.id); }}
        onKeyDown={renamable ? event => { if (event.key === "F2") { event.preventDefault(); setPageRenaming(page.id); } } : undefined}>
        <CanvasToolIcon kind="page" /><span className={blank ? "blank" : undefined}>{blank ? "Empty" : page.name}</span>
        {renamable && <RenamePen onRename={() => setPageRenaming(page.id)} />}<kbd>{page.cards.length}</kbd></button>; };
    // 메뉴 글자는 한국어 화면에서도 영어(다른 메뉴와 같게) — 'Pages in {이름}' · 'Nodes' 는 늘(떨어진 페이지만 있어도, Codex 리뷰 중간 2) · 'Detached'
    return <Menu x={x} y={y} label={t("페이지")} hold={!!pageRenaming} onClose={() => { setPagesMenu(null); setPageRenaming(null); }}>
      <div className="canvas-list-menu-head"><span>Pages in <b>{scene.name}</b></span><span>Nodes</span></div>
      {placed.map(item)}
      {!!detached.length && <>{!!placed.length && <hr />}<div className="canvas-list-menu-head"><span>Detached</span></div>{detached.map(item)}</>}
    </Menu>;
  };
  // 칸 제목(시안 v2 ②-1) — 즐겨찾기·폴더 없음 = 띠(색 칸 + 이름 + 개수 + 접기) · 폴더 = '폴더 (N)' 글자 + 폴더 카드(Jay 12-02). 목록 보기는 CSS 로 지금 제목 줄 그대로
  const foldButton = (key: string) => {
    const closed = closedFolders.has(key);
    const label = closed ? pick("펼치기", "Expand") : pick("접기", "Collapse");
    // 개수 옆 작은 ⌄(펼침)/›(접힘) — 에셋 화면과 같은 모양(Jay 12-02)
    return <button type="button" className="canvas-list-fold" aria-expanded={!closed} aria-label={label} title={label} onClick={() => setClosedFolders(prev => {
      const next = new Set(prev); if (!next.delete(key)) next.add(key); return next;
    })}><Icon d={ICON.chev} /></button>;
  };
  // 칸 제목 = 'Favorites (N) ⌄' · 'Folders (N) ⌄' · 'Canvases (N) ⌄' — 띠 없이 세 칸 같은 모양, 한국어 화면에서도 영어(Jay 12-02 시안 모음)
  //  리스트 보기(A4)는 둥근 ＋ 를 칸 줄 맨 앞 대신 제목 옆에 작게(add)
  const sectionHead = (key: "@fav" | "@folders" | "@loose", title: string, count: number, add: React.ReactNode = null) =>
    <h3 className="canvas-list-section"><b>{title}</b><span className="canvas-list-section-count">({count})</span>{foldButton(key)}{add}</h3>;
  // 칸 줄 = 맨 앞 46px 칸(둥근 ＋ 또는 빈 칸 — 세 칸이 같은 세로줄) + 카드 격자. 목록 보기에선 CSS 로 풀어 지금 열 그대로
  const lane = (kind: string, slot: React.ReactNode, items: React.ReactNode) =>
    <div className={`canvas-list-lane ${kind}`}><div className="canvas-list-slot">{slot}</div><div className="canvas-list-cells">{items}</div></div>;
  // 둥근 ＋ — 글자 없이(마우스를 올리면 이름)
  const roundAdd = (label: string, onClick: () => void, disabled: boolean) => <button type="button" className="canvas-list-plus" aria-label={label} title={label}
    onClick={onClick} disabled={disabled}><Icon d={ICON.plus} /></button>;
  // 폴더 카드(Jay 12-02 '만들어') — 채운 폴더 · 이름 · 캔버스 수. 누르면 그 폴더 안, 캔버스 카드를 끌어 놓으면 그 폴더로(put).
  //  막 만든 빈 폴더 = '비어 있음'(누를 수 없음, 끌어 넣으면 진짜 폴더) · 지금 연 캔버스가 든 폴더는 라임 아이콘(탭 줄 폴더와 같은 규칙)
  const currentRoot = activeId ? rootOf(scenes, activeId)?.id : null;
  const folderCard = (folder: TabFolder, members: Scene[]) => {
    const empty = !members.length;
    const enter = () => { setOpenFolder(folder.id); setPicked(null); };
    // 폴더 이름 연필·F2 = 폴더 메뉴 Rename 과 같은 조건(안의 캔버스가 다른 창에 떠 있으면 막음)
    const renamable = canFolder && !folderMembers(folder.id).some(scene => detachedIds.has(scene.id));
    // 빈 표시는 접두사 붙은 이름으로 — 맨 이름 'empty' 는 app-shell.css 의 전역 .empty(사방 56px 여백)에 먹혀 이름 칸이 사라진다
    return <article key={folder.id} className={`canvas-list-folder-card${empty ? " canvas-list-folder-empty" : ""}${members.some(scene => scene.id === currentRoot) ? " current" : ""}${dropTarget === folder.id ? " drop" : ""}${selected === `folder:${folder.id}` ? " sel" : ""}`}
      data-folder-id={folder.id} {...dropProps(folder)} onFocus={() => setSelected(`folder:${folder.id}`)}>
      {/* 두 번 눌러 들어간다(Jay 12-03) · Enter = 들어가기 · F2 = 이름 바꾸기 */}
      {folderEditing === folder.id ? <div className="canvas-list-folder-open editing"><FolderFill /><FolderNameInput name={folder.name} onDone={name => renameFolder(folder, name)} /></div>
        : <button type="button" className="canvas-list-folder-open" disabled={empty} onDoubleClick={enter} onKeyDown={event => {
          if (event.key === "Enter") { event.preventDefault(); enter(); }
          else if (event.key === "F2" && renamable) { event.preventDefault(); setFolderEditing(folder.id); }
        }}>
          <FolderFill /><span><b><span className="canvas-list-folder-name">{folder.name}</span>{renamable && <RenamePen onRename={() => setFolderEditing(folder.id)} />}</b>
            <small>{empty ? t("비어 있음") : t("캔버스 {n}개").replace("{n}", String(members.length))}</small></span>
          {/* 리스트 보기(A4) — 끌어 놓는 중 안내 · 큰 수 + '캔버스' · › */}
          {list && <>
            {dropTarget === folder.id && <span className="canvas-list-chip drop">{pick("놓으면 이 폴더로 옮김", "Drop to move into this folder")}</span>}
            <span className="canvas-list-folder-count"><b>{members.length}</b><span>{pick("캔버스", "Canvases")}</span></span>
            <span className="canvas-list-folder-chev" aria-hidden="true"><Icon d={ICON.chev} /></span>
          </>}</button>}
      {!empty && canFolder && folderEditing !== folder.id && <button type="button" className="canvas-list-more" aria-label={t("폴더 메뉴")} aria-haspopup="menu"
        aria-expanded={folderMenu?.folder.id === folder.id}
        onClick={event => { const rect = event.currentTarget.getBoundingClientRect(); setFolderMenu({ folder, x: rect.left, y: rect.bottom }); }}><Dots /></button>}
    </article>;
  };
  const folderAdd = canFolder ? roundAdd(t("새 폴더"), newFolder, !topLevelScenes(scenes).length) : null;
  const looseAdd = roundAdd(t("새 캔버스"), add, !canAdd());
  const newCard = <button type="button" className="canvas-list-new" aria-label={t("새 캔버스")} onClick={add} disabled={!canAdd()}>
    <span aria-hidden="true"><i><Icon d={ICON.plus} /></i></span><strong>{t("새 캔버스")}</strong></button>;
  const radio = (on: boolean, label: string, choose: () => void, key = label) => <button key={key} type="button" role="menuitemradio" aria-checked={on}
    onClick={choose}><Icon d={on ? ICON.check : ""} /><span>{label}</span></button>;
  const tool = (kind: ToolKind) => ({
    "aria-haspopup": "menu" as const, "aria-expanded": toolMenu?.kind === kind,
    onMouseDown: (event: React.MouseEvent) => { if (toolMenu?.kind === kind) event.stopPropagation(); /* 바깥 누르기 닫힘과 겹쳐 다시 열리지 않게 */ },
    onClick: (event: React.MouseEvent<HTMLButtonElement>) => {
      const rect = event.currentTarget.getBoundingClientRect();
      openTool(kind, rect.left, rect.bottom + 4);
    },
  });
  const filtering = filter.ws !== null || filter.folder !== null || filter.pages;
  // Workspace 줄 = 체크 · 표 · 이름 · 흐린 캔버스 수(Jay 12-02) — 트리 Workspace 메뉴(고르면 닫힘)와 필터 메뉴(열린 채)가 같이 쓴다.
  //  수 = 맨 위 캔버스 중 그 공간(null = 전체, "" = 공간 없음)
  const wsCount = (id: string | null) => topLevelScenes(scenes).filter(scene => id === null || (normalizeSceneWorkspace(scene.workspace)?.id ?? "") === id).length;
  const wsItem = (id: string | null, name: string, key: string, close: boolean) => <button key={key} type="button" role="menuitemradio" aria-checked={filter.ws === id} className="ws"
    onClick={() => { if (close) setToolMenu(null); setFilter({ ...filter, ws: id }); }}>
    <Icon d={filter.ws === id ? ICON.check : ""} />{wsMarkOf(id, name)}<span className="canvas-ws-name">{name}</span><kbd>{wsCount(id)}</kbd></button>;
  // 필터 항목 — 오른쪽 [필터 ▾] 와 트리 필터 단추가 같은 값을 쓴다. 고를 때마다 닫지 않는다(공간·폴더·페이지를 한 번에 고르게)
  const filterItems = () => {
    const folders = new Map(topLevelScenes(scenes).flatMap(scene => { const folder = normalizeTabFolder(scene.tabFolder); return folder ? [[folder.id, folder.name] as const] : []; }));
    return <>
      <div className="canvas-list-menu-head"><span>Workspace</span></div>
      {wsItem(null, "All", "ws:all", false)}
      {[...spaces].map(([id, name]) => wsItem(id, name, `ws:${id}`, false))}
      {wsItem("", "Unassigned", "ws:none", false)}
      <hr /><div className="canvas-list-menu-head"><span>Folder</span></div>
      {radio(filter.folder === null, "All", () => setFilter({ ...filter, folder: null }), "f:all")}
      {[...folders].map(([id, name]) => radio(filter.folder === id, name, () => setFilter({ ...filter, folder: id }), `f:${id}`))}
      {radio(filter.folder === "", "No folder", () => setFilter({ ...filter, folder: "" }), "f:none")}
      <hr />
      <button type="button" role="menuitemcheckbox" aria-checked={filter.pages} onClick={() => setFilter({ ...filter, pages: !filter.pages })}>
        <Icon d={filter.pages ? ICON.check : ""} /><span>With pages</span></button>
    </>;
  };
  const renderToolMenu = (kind: ToolKind, x: number, y: number) => {
    // 추가하기(머리 막대·트리 ＋) — 새 캔버스 / 새 폴더(시안 v2 ①)
    if (kind === "add") return <Menu x={x} y={y} label={t("추가하기")} onClose={() => setToolMenu(null)}>
      <button type="button" role="menuitem" className="desc" disabled={!canAdd()} onClick={() => { setToolMenu(null); setPicked(null); add(); }}>
        <Icon d={ICON.canvas} /><span>{t("새 캔버스")}<small>{t("빈 캔버스를 만들고 이름 정하기")}</small></span></button>
      {/* 넣을 캔버스가 없으면 새 폴더도 없다 — 빈 폴더는 캔버스가 들어가야 남는다(Codex 리뷰 중간 1: 빈 목록에선 상자가 안 그려졌다) */}
      {onTabFolder && <button type="button" role="menuitem" className="desc" disabled={!canAdd() || !topLevelScenes(scenes).length} onClick={() => { setToolMenu(null); newFolder(); }}>
        <Icon d={ICON.folder} /><span>{t("새 폴더")}<small>{t("캔버스를 묶는 폴더 · 카드를 끌어 넣기")}</small></span></button>}
    </Menu>;
    // 트리 필터 단추 — 맨 위 정렬 + 오른쪽 필터와 같은 항목
    if (kind === "treeFilter") return <Menu x={x} y={y} label={pick("필터", "Filter")} onClose={() => setToolMenu(null)}>
      <div className="canvas-list-menu-head"><span>Sort</span></div>
      {(["tabs", "name"] as const).map(key => radio(sort === key, key === "tabs" ? "Tab order" : "Name", () => setSort(key)))}
      <hr />{filterItems()}
    </Menu>;
    // 트리 제목 밑 Workspace 칸 — 필터의 Workspace 와 같은 값·같은 줄(wsItem), 고르면 닫힘
    if (kind === "workspace") return <Menu x={x} y={y} label="Workspace" onClose={() => setToolMenu(null)}>
      {wsItem(null, "All workspaces", "ws:all", true)}<hr />
      {[...spaces].map(([id, name]) => wsItem(id, name, `ws:${id}`, true))}{!!spaces.size && <hr />}
      {wsItem("", "Unassigned", "ws:none", true)}
    </Menu>;
    // 시안 ④ B(Jay 12-03) — 보기 = 위 그림 칸 두 개, 정렬 = 앞 아이콘 줄(고른 줄 = 라임 아이콘·굵게·오른쪽 ✓)
    if (kind === "layout") return <Menu x={x} y={y} label={t("레이아웃")} onClose={() => setToolMenu(null)}>
      <div className="canvas-list-menu-head"><span>View</span></div>
      <div className="canvas-list-view-tiles">
        {(["grid", "list"] as const).map(mode => <button key={mode} type="button" role="menuitemradio" aria-checked={view === mode} className={view === mode ? "on" : undefined}
          onClick={() => { setToolMenu(null); changeView(mode); }}>{mode === "grid" ? <GridIcon /> : <ListIcon />}<span>{mode === "grid" ? "Grid" : "List"}</span></button>)}
      </div>
      <hr />
      {/* 정렬은 왼쪽 트리와 같은 상태 하나 */}
      <div className="canvas-list-menu-head"><span>Sort</span></div>
      {(["tabs", "name"] as const).map(key => <button key={key} type="button" role="menuitemradio" aria-checked={sort === key} className={`sort${sort === key ? " on" : ""}`}
        onClick={() => { setToolMenu(null); setSort(key); }}><Icon d={key === "tabs" ? ICON.tabs : ICON.az} /><span>{key === "tabs" ? "Tab order" : "Name"}</span>
        {sort === key && <Icon d={ICON.check} />}</button>)}
    </Menu>;
    return <Menu x={x} y={y} label={pick("필터", "Filter")} onClose={() => setToolMenu(null)}>{filterItems()}</Menu>;
  };
  // 트리에서 고른 캔버스·페이지 — 판에 카드가 있는 하위('페이지')와 카드를 지워 빠진 하위('떨어진 페이지')를 나눠 보인다(시안 v3 C2)
  const renderPicked = (scene: Scene) => {
    const kids = childrenOf(scenes, scene.id);
    const loose = new Set(detachedPages(scenes, scene.id).map(page => page.id));
    const placed = kids.filter(page => !loose.has(page.id)), detached = kids.filter(page => loose.has(page.id));
    const workspace = normalizeSceneWorkspace(scene.workspace);
    const pageCard = (page: Scene, isLoose: boolean) => {
      const inner = childrenOf(scenes, page.id);
      // 캔버스 카드처럼 두 번 눌러 연다 — 한 번 누름 = 고르기(라임 테두리) · Enter = 열기(묶음 리뷰 6 A2)
      return <article key={page.id} className={`canvas-list-card canvas-tree-page${isLoose ? " loose" : ""}${selected === page.id ? " canvas-list-sel" : ""}`} data-page-id={page.id}
        onFocus={() => setSelected(page.id)}>
        <button type="button" className="canvas-list-open" title={page.name} onDoubleClick={() => onOpen(page.id)}
          onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); onOpen(page.id); } }}>
          <span className="canvas-list-preview"><Preview scene={page} />{!page.cards.length && <span className="canvas-list-empty-preview">{t("빈 페이지")}</span>}</span>
          <span className="canvas-list-name"><CanvasToolIcon kind="page" /><span>{page.name}</span></span>
          <span className="canvas-list-count">{t("카드 {n}개").replace("{n}", String(page.cards.length))}{inner.length ? ` · ${t("페이지 {n}").replace("{n}", String(inner.length))}` : ""}</span>
        </button>
        {isLoose && canEdit(page.id) && <div className="canvas-tree-page-acts">
          <button type="button" disabled={!canAdd()} onClick={() => { if (canEdit(page.id) && canAdd()) setDeleteId(page.id); }}>Move to Trash</button>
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
        <button type="button" onClick={() => setPicked(null)}>All</button>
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
  const tree = <CanvasTree scenes={scenes} activeId={activeId} detachedIds={detachedIds} favorites={favorites} picked={pickedScene?.id ?? null}
    openFolder={pickedScene ? null : openFolderInfo?.id ?? null} onPick={id => { setPicked(id); setOpenFolder(null); }} onOpen={onOpen}
    sort={sort} canAdd={canAdd} filtering={filtering} visible={visible} wsLabel={wsLabel} wsMark={wsMarkOf(filter.ws, wsLabel)} toolKind={toolMenu?.kind ?? null} onToolMenu={openTool}
    menuId={menu?.tree ? menu.id : null} onMenu={(scene, x, y) => setMenu({ id: scene.id, x, y, tree: true })}
    renaming={treeRenaming} renameInput={scene => <NameInput key={scene.id} scene={scene} created={false}
      canEdit={canEdit} onSave={onRename} onOpen={onOpen} onDone={() => setTreeRenaming(null)} />} />;
  return <section className={`canvas-list canvas-list-${view}${treeSlot === undefined ? "" : " side-tree"}`} aria-label={t("모든 캔버스")}
    style={{ "--canvas-card-scale": cardScale } as CSSProperties}>
    {treeSlot === undefined ? tree : treeSlot && createPortal(tree, treeSlot)}
    <div className="canvas-list-main" ref={mainRef}>{pickedScene ? renderPicked(pickedScene) : <>
    {/* 머리 막대(시안 ⑥) — [레이아웃 ▾] · [필터 ▾] · 🔍(누르면 찾기 칸). 제목 = 'Canvas'(폴더 안이면 폴더 이름) · [추가하기]는 없앴다 —
        추가는 트리 ＋ 와 칸 맨 앞 둥근 ＋(Jay 12-02 시안 모음) */}
    <header className="canvas-list-header"><h2>{openFolderInfo ? openFolderInfo.name : "Canvas"}</h2>
      <span>{t("{n}개").replace("{n}", String(openFolderInfo ? folderShown.length : topLevelScenes(scenes).length))}</span>
      <div className="canvas-list-tools">
        {searchOpen && <input type="search" autoFocus aria-label={t("캔버스 이름 찾기")} placeholder={t("캔버스 이름 찾기")} value={query}
          onChange={event => setQuery(event.target.value)}
          onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setQuery(""); setSearchOpen(false); } }} />}
        <button type="button" className={`canvas-list-tool${toolMenu?.kind === "layout" ? " on" : ""}`} {...tool("layout")}>
          {view === "grid" ? <GridIcon /> : <ListIcon />}<span>{t("레이아웃")}</span><span aria-hidden="true">▾</span></button>
        <button type="button" className={`canvas-list-tool${toolMenu?.kind === "filter" || filtering ? " on" : ""}`} {...tool("filter")}>
          <Icon d={ICON.sort} /><span>{pick("필터", "Filter")}</span><span aria-hidden="true">▾</span></button>
        <button type="button" className={`canvas-list-tool icon${searchOpen ? " on" : ""}`} aria-label={t("찾기")} title={t("찾기")} aria-pressed={searchOpen}
          onClick={() => { if (searchOpen) setQuery(""); setSearchOpen(!searchOpen); }}><Icon d={ICON.search} /></button>
      </div>
    </header>
    {/* 폴더 안 — 경로로 모든 캔버스에 돌아간다(트리에서 고른 캔버스 보기와 같은 경로 줄) */}
    {openFolderInfo && <nav className="canvas-tree-crumb" aria-label={t("캔버스 경로")}>
      <button type="button" onClick={() => setOpenFolder(null)}>All</button><span aria-hidden="true">›</span><b>{openFolderInfo.name}</b></nav>}
    {error && <p role="status">{error}</p>}
    <div className={`canvas-list-items${!scenes.length ? " canvas-list-empty" : ""}`}>
      {/* 이름순·찾기·특정 폴더 필터 = 칸 없이 평평 · 탭 순서 = Favorites → Folders(폴더 카드) → Canvases — 시안 ⑤·폴더 카드·시안 모음.
          둥근 ＋ = Folders 줄 맨 앞(새 폴더)·Canvases 줄 맨 앞(새 캔버스). 머리 [추가하기]가 없어 새 폴더 길이 사라지지 않게 폴더가 없어도
          폴더 연산이 되면 'Folders (0)' 줄을 둔다. 캔버스가 하나도 없으면 큰 새 캔버스 카드(처음 만들기) */}
      {/* 폴더 안에도 맨 앞 둥근 ＋(새 캔버스) — 트리를 접으면(사이드바) 만들 길이 없었다(Codex 리뷰 중간 1). 만들면 옛 [추가하기]처럼 모든 캔버스로 */}
      {openFolderInfo ? lane("inside", roundAdd(t("새 캔버스"), add, !canAdd()), folderShown.map(renderCard)) : !scenes.length ? newCard
        // 평평한 목록엔 Folders 줄이 없다 — 폴더 연산이 되면 맨 앞 ＋ = 트리 ＋ 와 같은 [추가하기] 메뉴(새 캔버스/새 폴더). 사이드바를 접으면 새 폴더 길이 없었다(묶음 리뷰 3 B3)
        : !sections ? lane("flat", canFolder ? <button type="button" className="canvas-list-plus" aria-label={t("추가하기")} title={t("추가하기")} {...tool("add")}><Icon d={ICON.plus} /></button>
          : roundAdd(t("새 캔버스"), add, !canAdd()), [...shown].sort((a, b) => a.name.localeCompare(b.name)).map(renderCard)) : <>
        {!!favShown.length && <>{sectionHead("@fav", "Favorites", favShown.length)}{!closedFolders.has("@fav") && lane("favs", null, favShown.map(renderCard))}</>}
        {(!!folderCards.length || canFolder) && <>{sectionHead("@folders", "Folders", folderCards.length, list && folderAdd)}
          {!closedFolders.has("@folders") && lane("folders", list ? null : folderAdd, folderCards.map(item => folderCard(item.folder, item.members)))}</>}
        {sectionHead("@loose", "Canvases", looseShown.length, list && looseAdd)}
        {!closedFolders.has("@loose") && lane("loose", list ? null : looseAdd, looseShown.map(renderCard))}
      </>}
    </div>
    {!scenes.length ? <p className="canvas-list-message">{t("캔버스가 없습니다 — 새 캔버스를 만들면 탭 줄에도 생깁니다")}</p>
      : !(openFolderInfo ? folderShown : shown).length && <p className="canvas-list-message">{t("찾는 캔버스가 없습니다")}</p>}
    </>}</div>
    {/* 메뉴 글자는 한국어 화면에서도 영어(Jay 12-02 '영어로 변경') — 영어 화면 번역과 같은 낱말.
        페이지(트리에서만 열림)는 Open · Rename · Delete 만 — 새 창·공간 지정·보관/Export 는 페이지에 아직 없다 */}
    {toolMenu && renderToolMenu(toolMenu.kind, toolMenu.x, toolMenu.y)}
    {pagesMenu && (() => { const scene = scenes.find(item => item.id === pagesMenu.id); return scene && renderPagesMenu(scene, pagesMenu.x, pagesMenu.y); })()}
    {/* 폴더 카드 ⋮ — 탭 줄 폴더 메뉴와 같은 연산(rename·ungroup). 안의 캔버스가 다른 창에 떠 있으면 탭 줄처럼 막는다 */}
    {folderMenu && (() => {
      const { folder } = folderMenu;
      const busy = folderMembers(folder.id).some(scene => detachedIds.has(scene.id));
      return <Menu x={folderMenu.x} y={folderMenu.y} label={t("폴더 메뉴")} onClose={() => setFolderMenu(null)}>
        <button type="button" role="menuitem" onClick={() => { setFolderMenu(null); setOpenFolder(folder.id); setPicked(null); }}><Icon d={ICON.open} /><span>Open</span></button>
        <button type="button" role="menuitem" disabled={busy} onClick={() => { setFolderMenu(null); setFolderEditing(folder.id); }}><Icon d={ICON.rename} /><span>Rename</span></button>
        <hr />
        <button type="button" role="menuitem" disabled={busy} onClick={() => {
          setFolderMenu(null); if (openFolder === folder.id) setOpenFolder(null);
          onTabFolder?.({ type: "ungroup", folderId: folder.id });
        }}><Icon d={ICON.folder} /><span>Ungroup</span></button>
      </Menu>;
    })()}
    {menu && menuScene && <Menu x={menu.x} y={menu.y} onClose={() => setMenu(null)}>
      <button role="menuitem" onClick={() => { setMenu(null); onOpen(menuScene.id); }}><Icon d={ICON.open} /><span>Open</span></button>
      {!detachedIds.has(menuScene.id) && canEdit(menuScene.id) && (pageParentId(menuScene) ? <>
        <button role="menuitem" onClick={() => {
          setMenu(null); if (!canEdit(menuScene.id)) return;
          if (menu.tree) setTreeRenaming(menuScene.id); else setEditing({ id: menuScene.id, created: false }); // 부모 잃은 페이지는 카드로도 보인다
        }}><Icon d={ICON.rename} /><span>Rename</span></button>
        <hr />
        <button role="menuitem" className="danger" disabled={!canAdd()}
          onClick={() => { setMenu(null); if (canEdit(menuScene.id) && canAdd()) setDeleteId(menuScene.id); }}><Icon d={ICON.trash} /><span>Delete</span></button>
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
        <button role="menuitem" onClick={() => { setMenu(null); toggleFavorite(menuScene.id); }}><Icon d={ICON.star} fill={favorites.has(menuScene.id)} />
          <span>{favorites.has(menuScene.id) ? "Remove from favorites" : "Add to favorites"}</span></button>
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
    {deleting && !pageParentId(deleting) && hasChildren(scenes, deleting.id) ? <PageDeleteBlocked scenes={scenes} scene={deleting} onClose={() => setDeleteId(null)} onOpen={onOpen} />
      : deleting && !detachedIds.has(deleting.id) && pageParentId(deleting) ? <PageTrashConfirm scenes={scenes} scene={deleting}
        onCancel={() => setDeleteId(null)} onConfirm={() => { setDeleteId(null); if (canAdd() && canEdit(deleting.id)) onDelete(deleting.id); }} />
      : deleting && !detachedIds.has(deleting.id) && <HostConfirm label={t("캔버스 삭제")} title={t("캔버스 삭제")} confirmLabel={t("삭제")} cancelLabel={t("취소")}
      onCancel={() => setDeleteId(null)} onConfirm={() => { setDeleteId(null); if (canAdd() && canEdit(deleting.id)) onDelete(deleting.id); }}>
      {t("'{name}' 캔버스를 삭제할까요?").replace("{name}", deleting.name)}<br />{t("이 캔버스의 카드·연결이 모두 사라집니다.")}
    </HostConfirm>}
  </section>;
}
