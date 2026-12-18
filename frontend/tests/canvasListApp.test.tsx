// @vitest-environment jsdom
import { act, StrictMode, useEffect, useRef, useState, type ComponentProps } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Scene } from "../src/lib/scenes";
import type { Filters, Generation } from "../src/types";
import { createRenderRoot, installPromptBoundaryMocks, settle } from "./seedanceRenderHarness";

type BoardProps = ComponentProps<typeof import("../src/components/scene/SceneBoard").SceneBoard>;
type ScreenArgs = Parameters<typeof import("../src/lib/useMcpScreenActions").useMcpScreenActions>[0];
type PromptProps = ComponentProps<typeof import("../src/components/SpotlightPrompt").SpotlightPrompt>;
let view: ReturnType<typeof createRenderRoot>;
let rows: Scene[];
let trashRows: Scene[]; // 휴지통 페이지(코디네이션의 allScenes·trashedScenes 에만 — Jay 12-18 G2 칩)
let away: Set<string>;
let whole: boolean;
let canvasFloating: boolean;
let fixed: boolean;
let running: boolean;
let rejectSelect: boolean;
let deferIo: boolean;
let authEmail: string;
let board: BoardProps | null;
let screen: ScreenArgs;
let prompt: PromptProps;
let covered: readonly string[];
let refresh: () => void;
let select: (id: string) => void;
let receivePageOpen: ((id: string, sourceId: string) => boolean) | undefined;
let topBarProps: { onOpenCanvas?: () => void } | null = null;
const flushes: string[] = [];
const forwarded = vi.fn();
const ioRuns = vi.fn();
const sceneWindowOpen = vi.fn(async (..._args: unknown[]) => ({ ok: true }) as { ok: boolean; reason?: string });
const makeScene = (id: string): Scene => ({ id, name: id, created_at: 1, cards: [{ id: "g", kind: "generation", x: 0, y: 0, genId: `gen-${id}` }], edges: [] });
const click = (element: Element) => act(() => { element.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
const dbl = (element: Element) => act(() => { element.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
// 트리 줄 단추는 뺀다 — 트리엔 숫자가 없어 이름만으로 카드와 겹친다
const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>("button:not(.canvas-tree-name)")].find(el => el.textContent === name || el.getAttribute("aria-label") === name)!;
// 목록 전환 = 탭 줄 맨 앞 단추 하나(누르면 목록, 목록에서 누르면 보던 캔버스로 — Jay 12-02 'B 탭 줄만')
const listButton = () => button("모든 캔버스 목록");
const list = () => click(listButton());
const backToCanvas = () => click(listButton());
const menu = (id: string) => click(view.container.querySelector(`[data-canvas-id="${id}"] .canvas-list-more`)!);

beforeEach(async () => {
  vi.resetModules(); localStorage.clear(); sessionStorage.clear(); window.name = "";
  window.history.replaceState(null, ""); // 앞 시험의 기록이 새로 고침처럼 이어지지 않게(App 이 처음에 지금 기록의 캔버스 보기를 읽는다)
  rows = [makeScene("A"), { ...makeScene("B"), workspace: { id: "team-b", name: "Team B" } }];
  trashRows = [];
  away = new Set(); whole = false; canvasFloating = false; fixed = false; running = false; rejectSelect = false; deferIo = false; authEmail = "fixture@example.invalid";
  board = null; flushes.length = 0; forwarded.mockClear(); ioRuns.mockClear(); sceneWindowOpen.mockClear();
  installPromptBoundaryMocks();
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} unobserve() {} });
  Object.defineProperty(Element.prototype, "scrollTo", { configurable: true, value: vi.fn() });
  Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  vi.doMock("../src/lib/popupWindows", async original => ({
    ...await original<typeof import("../src/lib/popupWindows")>(),
    currentSceneWindow: () => fixed ? { sceneId: "A", account: "", bucket: "::_none" } : null,
    isSceneWindow: () => fixed, isCanvasWindow: () => whole || fixed,
    ownsScene: ({ sceneId }: { sceneId: string }) => !away.has(sceneId), ownsTabList: () => !fixed,
    bringSceneForward: forwarded, useCanvasFloating: () => canvasFloating, openSceneWindow: sceneWindowOpen,
    onPageOpenRequest: (handler: typeof receivePageOpen) => { receivePageOpen = handler; return () => { receivePageOpen = undefined; }; },
  }));
  vi.doMock("../src/lib/scenes", async original => ({ ...await original<typeof import("../src/lib/scenes")>(), listScenes: () => rows }));
  vi.doMock("../src/lib/useSceneCoordination", async () => {
    const { createCanvasDocumentPort } = await import("../src/features/canvas/api");
    const noop = () => {};
    return { useRelinkOnWorkspaceChange: noop, useSceneCoordination: (_flash: unknown, _floating: unknown, beforeSelect: () => void) => {
      const [id, setId] = useState<string | null>("A");
      const [, bump] = useState(0); refresh = () => bump(v => v + 1); select = setId;
      const actionRef = useRef(null);
      const flush = () => { beforeSelect(); flushes.push("before", "camera", "pending"); };
      return { scenes: rows, allScenes: [...rows, ...trashRows], trashedScenes: trashRows, activeSceneId: id, activeScene: rows.find(row => row.id === id), detachedIds: away, sceneAway: !!id && away.has(id),
        sceneBinding: null, setSceneBinding: noop, sceneSelGens: [], setSceneSelGens: noop, sceneActionRef: actionRef,
        flushScenePending: noop, flushBeforeSceneLeave: flush, canvasDocument: createCanvasDocumentPort({ flushPending: noop, write: () => true }),
        selectScene: (next: string | null) => { if (rejectSelect) return false; flush(); setId(next); return true; },
        addScene: () => { const row = makeScene("New"); rows = [...rows, row]; setId(row.id); return row.id; },
        renameScene: () => true, removeSceneById: noop, setSceneWorkspace: noop, importSceneSnapshot: noop,
        relinkSceneRefsNow: noop, reorderScenes: noop, changeTabFolder: noop, backupOnly: 0, importBackupScenes: noop };
    } };
  });
  vi.doMock("../src/components/scene/SceneBoard", () => ({ SceneBoard: (props: BoardProps) => {
    board = props;
    useEffect(() => {
      board = props;
      if (props.actionRef) props.actionRef.current = { sceneId: props.scene.id, comfyPlanRunning: () => running,
        flushCamera: () => flushes.push("camera"), flushPending: () => flushes.push("pending"), selection: () => null } as never;
      return () => { if (props.actionRef) props.actionRef.current = null; board = null; };
    }, [props.scene.id, props.actionRef]);
    const done = useRef<BoardProps["ioRequest"]>(null);
    useEffect(() => {
      if (!deferIo && props.ioRequest && props.ioRequest.sceneId === props.scene.id && done.current !== props.ioRequest) {
        done.current = props.ioRequest; ioRuns(props.scene.id, props.ioRequest.action); props.onIoRequestDone?.();
      }
    }, [props]);
    return <div data-board={props.scene.id} />;
  } }));
  for (const [path, names] of [
    ["../src/components/app/SelectionActionBar", ["BoardSelectionActionBar", "LibrarySelectionActionBar"]],
    ["../src/components/edit/PartialEditHost", ["PartialEditHost"]],
    ["../src/components/FilterSidebar", ["FilterSidebar"]],
    ["../src/components/sidebar/CanvasFolderSidebar", ["CanvasFolderSidebar"]],
    ["../src/components/ThumbnailGrid", ["ThumbnailGrid"]],
  ] as const) vi.doMock(path, () => Object.fromEntries(names.map(name => [name, () => null])));
  vi.doMock("../src/components/app/AppOverlays", () => ({ AppOverlays: ({ toast }: { toast: React.ReactNode }) => <div role="status">{toast}</div> }));
  vi.doMock("../src/components/SpotlightPrompt", () => ({ SpotlightPrompt: (props: PromptProps) => { prompt = props; return null; } }));
  vi.doMock("../src/components/TopBar", () => ({ TopBar: (props: { onOpenCanvas?: () => void }) => { topBarProps = props; return null; }, CanvasFloatIcon: () => <svg /> }));
  vi.doMock("../src/lib/useHubAuth", () => ({ useHubAuth: () => ({ authPending: false, authReady: true, authConfig: { auth_enabled: true },
    account: { email: authEmail }, hubAccount: null, finalizeProjects: new Set(), sharedSrv: null, logout: vi.fn(), setAccount: vi.fn() }) }));
  for (const name of ["useGenerationProgress", "useCommentBadgePoll", "useGenerationAutoRefresh", "useMcpCanvasTasks", "useCanvasComfyRuns"])
    vi.doMock(`../src/lib/${name}`, () => ({ [name]: () => {} }));
  vi.doMock("../src/lib/useSceneCompletionWatcher", () => ({ useSceneCompletionWatcher: (_ids: string[], options: { coveredIds: string[] }) => { covered = options.coveredIds; } }));
  vi.doMock("../src/lib/useMcpScreenActions", () => ({ useMcpScreenActions: (args: ScreenArgs) => { screen = args; return { notices: [], undo: () => {}, dismiss: () => {} }; } }));
  vi.doMock("../src/lib/useWorkspaceFilterOptions", () => ({ useWorkspaceFilterOptions: () => ({ options: [], loading: false, failed: false, reload: vi.fn() }) }));
  vi.doMock("../src/lib/useGenerationLibraryData", () => ({ useGenerationLibraryData: (args: { filters: Filters }) => {
    const [gens, setGens] = useState<Generation[]>([]); const gensRef = useRef(gens); gensRef.current = gens;
    const filtersRef = useRef(args.filters); filtersRef.current = args.filters;
    return { gens, setGens, gensRef, filtersRef, facets: { tags: [], auto_tags: [], models: [] }, setFacets: () => {},
      projects: [], projectsLoadedRef: useRef(true), stats: { has_unread: false, failed_count: 0, unread_count: 0 },
      loading: false, loadingMore: false, hasMore: false, archivedCount: 0, unassignedCount: 0, loadMore: () => {},
      reload: () => {}, reloadIfStale: () => {}, beginComposeList: () => {}, staleList: false, shownStaleCopy: false, listBehind: false, listRevision: 0 };
  } }));
  localStorage.setItem("ch.lib.filtersV2", JSON.stringify({ tab: "compose", __v: "2" }));
  view = createRenderRoot();
});
afterEach(() => { view?.dispose(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
async function mount() {
  const { default: App } = await import("../src/App");
  act(() => view.root.render(<StrictMode><App /></StrictMode>)); await settle();
}

it("영어 설정에서 실제 앱 알림을 번역하고 사전에 없는 문자열은 그대로 표시한다", async () => {
  await mount();
  const { setLang } = await import("../src/lib/i18n");
  const { flashMsg } = await import("../src/lib/flash");
  const toast = () => view.container.querySelector('[role="status"]')?.textContent;
  act(() => setLang("en"));
  act(() => flashMsg("캔버스를 DB 백업에서 복구했습니다."));
  expect(toast()).toBe("Restored the canvas from a database backup.");
  act(() => flashMsg("서버 상세 123"));
  expect(toast()).toBe("서버 상세 123");
  act(() => flashMsg("constructor"));
  expect(toast()).toBe("constructor");
});

it.each([false, true])("메인/통째 창 whole=%s: 목록 전환은 판을 내리고 감시·프롬프트·화면 명령 문맥을 바꾼다", async floating => {
  whole = floating; await mount(); expect(view.container.querySelector("[data-board]")).not.toBeNull();
  const priorView = screen.viewKey; flushes.length = 0; list();
  expect(flushes).toEqual(["before", "camera", "pending"]); expect(view.container.querySelector("[data-board]")).toBeNull();
  expect(covered).toEqual([]); expect(screen.boardVisible).toBe(false); expect(screen.viewKey).not.toBe(priorView); expect(prompt.visible).toBe(false); expect(prompt.topSlot).toBeFalsy();
  expect(listButton().getAttribute("aria-pressed")).toBe("true");
  // 목록을 볼 때도 윗줄은 캔버스 화면 그대로, 탭 줄은 ⊞ 만(listing — 탭·＋ 는 CSS 로 숨김) · 트리는 앱 왼쪽 사이드바에 하나만(Jay 12-02 '그대로 두기'·'목록 볼 때만')
  expect(view.container.querySelector(".lib-toolbar .lib-hist-slider")).not.toBeNull(); expect(listButton().closest(".scene-tabstrip")!.classList.contains("listing")).toBe(true);
  expect(view.container.querySelectorAll(".canvas-tree")).toHaveLength(1);
  expect(view.container.querySelector(".canvas-tree")!.closest(".sidebar.canvas-list-side")).not.toBeNull();
  expect(view.container.querySelector(".canvas-list.side-tree > .canvas-tree")).toBeNull();
  backToCanvas(); await settle(); expect(view.container.querySelector("[data-board]")).not.toBeNull(); expect(covered).toEqual(["gen-A"]);
  expect(listButton().getAttribute("aria-pressed")).toBe("false"); expect(listButton().closest(".scene-tabstrip")!.classList.contains("listing")).toBe(false);
  expect(view.container.querySelector(".lib-toolbar")).not.toBeNull(); expect(view.container.querySelector(".canvas-list-side, .canvas-tree")).toBeNull();
});
it("목록에서 윗줄 끝 손잡이로 사이드바를 접으면 트리도 숨고, 펴면 돌아온다", async () => {
  await mount(); list();
  const edge = () => view.container.querySelector<HTMLButtonElement>(".lib-toolbar > .side-edge-toggle")!;
  click(edge()); await settle();
  expect(view.container.querySelector(".canvas-list-side, .canvas-tree")).toBeNull(); expect(view.container.querySelector(".canvas-list.side-tree")).not.toBeNull();
  click(edge()); await settle();
  expect(view.container.querySelector(".canvas-list-side .canvas-tree")).not.toBeNull();
});
it("폴더 카드로 들어갔다가 뒤로가기 = 폴더 카드(모든 캔버스) 화면 — 다른 탭으로 가지 않고, 앞으로가기 = 다시 그 폴더(Jay 12-02)", async () => {
  rows = [{ ...makeScene("A"), tabFolder: { id: "f", name: "Folder" } }, { ...makeScene("B"), tabFolder: { id: "f", name: "Folder" } }, makeScene("C")];
  await mount(); list(); await settle();
  const title = () => view.container.querySelector(".canvas-list-header h2")?.textContent;
  const listEntry = window.history.state; expect(listEntry.chv.cv).toEqual({ list: true, scene: "A" });
  dbl(view.container.querySelector(".canvas-list-folder-open")!); await settle();
  const folderEntry = window.history.state;
  expect(title()).toBe("Folder"); expect(folderEntry.chv.cv).toEqual({ list: true, scene: "A", folder: "f" }); expect(folderEntry).not.toBe(listEntry);
  act(() => { window.dispatchEvent(new PopStateEvent("popstate", { state: listEntry })); }); await settle(); // 뒤로가기
  expect(title()).toBe("Canvas"); expect(view.container.querySelector("[data-board]")).toBeNull(); expect(listButton().getAttribute("aria-pressed")).toBe("true"); // 모든 캔버스 제목 = 'Canvas'(시안 모음)
  act(() => { window.dispatchEvent(new PopStateEvent("popstate", { state: folderEntry })); }); await settle(); // 앞으로가기
  expect(title()).toBe("Folder");
  backToCanvas(); await settle(); list(); await settle(); expect(title()).toBe("Canvas"); // ⊞ 로 새로 열면 모든 캔버스부터
});
it("폴더 안에서 트리로 캔버스를 고른 뒤 뒤로가기 = 다시 그 폴더 화면 — 고른 캔버스 화면이 남지 않는다(묶음 리뷰 3 B1)", async () => {
  rows = [{ ...makeScene("A"), tabFolder: { id: "f", name: "Folder" } }, { ...makeScene("B"), tabFolder: { id: "f", name: "Folder" } }, makeScene("C")];
  await mount(); list(); await settle();
  dbl(view.container.querySelector(".canvas-list-folder-open")!); await settle();
  const folderEntry = window.history.state; expect(folderEntry.chv.cv.folder).toBe("f");
  const treeRow = [...view.container.querySelectorAll<HTMLElement>(".canvas-tree-row")].find(el => el.querySelector(".canvas-tree-label")?.textContent === "C")!;
  click(treeRow.querySelector(".canvas-tree-name")!); await settle();
  expect(view.container.querySelector(".canvas-tree-head h2")?.textContent).toBe("C"); expect(window.history.state).not.toBe(folderEntry); // 폴더를 닫으며 한 칸 쌓음
  act(() => { window.dispatchEvent(new PopStateEvent("popstate", { state: folderEntry })); }); await settle(); // 뒤로가기
  expect(view.container.querySelector(".canvas-tree-head")).toBeNull();
  expect(view.container.querySelector(".canvas-list-header h2")?.textContent).toBe("Folder");
});
it("툴바에는 [목록 | 캔버스]가 없고 단추는 탭 줄의 첫 탭보다 앞에 있다", async () => {
  await mount();
  expect(view.container.querySelector('.lib-toolbar [aria-label="캔버스 보기"]')).toBeNull();
  expect(button("목록")).toBeUndefined(); expect(button("캔버스")).toBeUndefined();
  const bar = listButton().closest(".scene-bar")!;
  const firstTab = bar.querySelector(".scene-tab-wrap, .scene-tab-folder")!;
  expect(listButton().compareDocumentPosition(firstTab) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});
it("목록 카드 빨간 휴지통 칩을 누르면 목록 화면에서 휴지통 창이 열리고 × 로 닫힌다(Jay 12-18 G2)", async () => {
  trashRows = [{ ...makeScene("P"), name: "Page 3", pageOf: { parentId: "A" }, trashedAt: 5, trashBatch: "b1", trashRoot: "P" }];
  await mount(); list(); await settle();
  expect(view.container.querySelector(".page-trash-panel")).toBeNull();
  const chip = view.container.querySelector<HTMLButtonElement>('[data-canvas-id="A"] .canvas-list-trash-btn')!;
  expect(chip.getAttribute("aria-label")).toBe("Trash · 1 page"); expect(view.container.querySelector('[data-canvas-id="B"] .canvas-list-trash-btn')).toBeNull();
  click(chip); await settle();
  const panel = view.container.querySelector(".page-trash-panel")!;
  expect(panel.textContent).toContain("Trash · Pages 1"); expect(panel.querySelector(".page-trash-detail > strong")!.textContent).toBe("Page 3");
  click(button("Close Trash")); await settle(); expect(view.container.querySelector(".page-trash-panel")).toBeNull();
});

it("씬별 창에는 목록 전환을 제공하지 않는다", async () => { fixed = true; await mount(); expect(listButton()).toBeUndefined(); });
// 새로 고침(F5) — 브라우저는 지금 기록의 state 를 지킨다. 목록에서 F5 하면 열려 있던 캔버스로 가 버렸다(Jay 12-03)
const reloadFrom = (cv: object) => window.history.replaceState({ chv: { tab: "compose", focusId: null, ov: null, key: 0, cv } }, "");
it("목록 화면에서 새로 고침 = 목록·들어간 폴더 그대로 — 판으로 가지 않는다(Jay 12-03)", async () => {
  rows = [{ ...makeScene("A"), tabFolder: { id: "f", name: "Folder" } }, makeScene("C")];
  reloadFrom({ list: true, scene: "A", folder: "f" }); await mount();
  expect(view.container.querySelector("[data-board]")).toBeNull(); expect(listButton().getAttribute("aria-pressed")).toBe("true");
  expect(view.container.querySelector(".canvas-list-header h2")?.textContent).toBe("Folder");
  expect(window.history.state.chv.cv).toEqual({ list: true, scene: "A", folder: "f" });
  backToCanvas(); await settle(); expect(view.container.querySelector("[data-board]")).not.toBeNull(); // 판으로 가는 길은 그대로
});
it.each([[false, false], [true, true]])("새로 고침 전 목록=%s · 캔버스 창=%s — 판으로 시작한다(캔버스 창엔 목록이 없다)", async (wasList, isFixed) => {
  fixed = isFixed; reloadFrom({ list: wasList, scene: "A" }); await mount();
  expect(view.container.querySelector("[data-board]")).not.toBeNull(); expect(view.container.querySelector(".canvas-list")).toBeNull();
});
it.each(["scene", "canvas"])("%s 창의 판이 감시하는 id는 메인 App에서 중복 조회하지 않는다", async kind => {
  if (kind === "scene") away.add("A");
  else canvasFloating = true;
  await mount(); expect(covered).toEqual(["gen-A"]);
});
it("다른 창 안내에서도 목록에 들어가고 떼어낸 카드는 그 창만 앞으로 보낸다", async () => {
  away.add("A"); await mount(); expect(view.container.querySelector(".canvas-away")).not.toBeNull(); list();
  click(button("A")); expect(forwarded).toHaveBeenCalledTimes(1); expect(view.container.querySelector(".canvas-list")).not.toBeNull();
  dbl(button("B")); await settle(); expect(view.container.querySelector("[data-board]")?.getAttribute("data-board")).toBe("B"); // B = 목록 카드(두 번 눌러 열기, Jay 12-03) · 위 A = 떠 있는 탭
  expect(screen.workspace).toMatchObject({ scope: "team", id: "team-b" });
});
it("Comfy 연결 실행 중에는 거절하고 끝난 뒤 같은 전환이 성공한다", async () => {
  await mount(); running = true; list(); expect(view.container.querySelector(".canvas-list")).toBeNull(); expect(document.body.textContent).toContain("연결 생성이 끝난 뒤");
  running = false; list(); expect(view.container.querySelector(".canvas-list")).not.toBeNull();
});
it.each(["page", "tab"])("공통 탐색 관문은 Comfy 실행 중 %s 전환을 막고 종료 뒤 허용한다", async via => {
  await mount(); running = true;
  const navigate = () => {
    if (via === "page") return act(() => board!.onOpenScene!("B"));
    click([...view.container.querySelectorAll<HTMLButtonElement>(".scene-tab")].find(el => el.textContent?.includes("B"))!);
  };
  navigate(); await settle();
  expect(screen.sceneId).toBe("A");
  expect(document.body.textContent).toContain("Comfy 연결 실행 중에는 캔버스를 바꿀 수 없습니다");
  running = false; navigate(); await settle(); expect(screen.sceneId).toBe("B");
});

// 캔버스 안 이동의 뒤로가기(Jay 12-02 — 목록에서 페이지에 들어갔다 뒤로 가면 보던 목록으로, 라이브러리로 건너뛰지 않게)
const popState = (state: unknown) => act(() => { window.dispatchEvent(new PopStateEvent("popstate", { state })); });
const boardId = () => view.container.querySelector("[data-board]")?.getAttribute("data-board");
it("캔버스 안 이동은 뒤로가기 기록에 한 칸씩 쌓이고 뒤로·앞으로 가면 그 보기로 돌아간다", async () => {
  pageTree(); await mount();
  // 쌓기는 pushState 횟수로 직접 센다 — 저장한 상태로 되살리기만 보면 이동마다 고쳐 적기(replace)만 해도 통과한다(12-02 묶음 리뷰 지적 2)
  const push = vi.spyOn(window.history, "pushState");
  const atA = window.history.state; expect(atA.chv).toMatchObject({ tab: "compose", cv: { list: false, scene: "A" } });
  list(); await settle(); const atList = window.history.state; expect(atList.chv.cv).toEqual({ list: true, scene: "A" }); expect(push).toHaveBeenCalledTimes(1);
  // 목록의 페이지(빈 페이지 칩과 같은 관문 = onOpen) — 카드의 페이지 칩 → Pages 목록의 'C' 줄(작은 그림 줄은 시안 모음에서 없앰)
  click(view.container.querySelector('[data-canvas-id="A"] .canvas-list-pages-btn')!);
  click([...document.querySelectorAll('[role="menuitem"]')].find(el => el.querySelector("span")?.textContent === "C")!); await settle(); const atPage = window.history.state;
  expect(atPage.chv.cv).toEqual({ list: false, scene: "C" }); expect(boardId()).toBe("C"); expect(push).toHaveBeenCalledTimes(2);
  act(() => { board!.onOpenScene!("E"); }); await settle(); const inner = window.history.state; // 판 안에서 하위 페이지로(경로·페이지 이동 = 같은 관문)
  expect(inner.chv.cv).toEqual({ list: false, scene: "E" }); expect(boardId()).toBe("E"); expect(push).toHaveBeenCalledTimes(3);
  popState(atPage); await settle(); expect(boardId()).toBe("C");
  popState(atList); await settle(); expect(view.container.querySelector(".canvas-list")).not.toBeNull(); expect(boardId()).toBeUndefined();
  popState(atA); await settle(); expect(boardId()).toBe("A");
  popState(atPage); await settle(); expect(boardId()).toBe("C"); // 앞으로
  expect(window.history.state).toBe(inner); // 되살림은 기록을 쌓지도 고쳐 적지도 않는다(같은 보기)
  expect(push).toHaveBeenCalledTimes(3);
});
it("탭 줄의 다른 캔버스 고르기도 쌓이고, 되살릴 캔버스가 다른 창에 있으면 끌어오지 않고 그 기록을 지금 화면으로 고쳐 적는다", async () => {
  await mount(); const atA = window.history.state; const push = vi.spyOn(window.history, "pushState");
  click([...view.container.querySelectorAll<HTMLButtonElement>(".scene-tab")].find(el => el.textContent?.includes("B"))!); await settle();
  expect(push).toHaveBeenCalledTimes(1); expect(window.history.state.chv.cv).toEqual({ list: false, scene: "B" });
  popState(atA); await settle(); expect(boardId()).toBe("A"); expect(push).toHaveBeenCalledTimes(1);
  click([...view.container.querySelectorAll<HTMLButtonElement>(".scene-tab")].find(el => el.textContent?.includes("B"))!); await settle();
  away.add("A"); act(() => refresh()); await settle(); forwarded.mockClear();
  popState(atA); await settle();
  expect(boardId()).toBe("B"); expect(forwarded).not.toHaveBeenCalled(); expect(window.history.state.chv.cv).toEqual({ list: false, scene: "B" });
});
it("열린 캔버스 없는 기록(히스토리 보기)으로 뒤로 가면 고른 캔버스를 내려놓고, Comfy 실행 중이면 지금 화면으로 고쳐 적는다(12-02 묶음 리뷰 지적 1)", async () => {
  await mount(); act(() => select(null as unknown as string)); await settle(); // '구성에서 보기'처럼 열린 캔버스 없이
  const atHistory = window.history.state; expect(atHistory.chv.cv).toEqual({ list: false, scene: null }); expect(boardId()).toBeUndefined();
  const push = vi.spyOn(window.history, "pushState");
  click([...view.container.querySelectorAll<HTMLButtonElement>(".scene-tab")].find(el => el.textContent?.includes("A"))!); await settle();
  expect(boardId()).toBe("A"); expect(push).toHaveBeenCalledTimes(1); const atA = window.history.state;
  popState(atHistory); await settle(); expect(boardId()).toBeUndefined(); expect(screen.sceneId).toBeNull(); expect(push).toHaveBeenCalledTimes(1);
  popState(atA); await settle(); expect(boardId()).toBe("A");
  // Comfy 실행 중엔 거절하고 그 기록을 지금 화면(A)으로 고쳐 적는다 — 브라우저처럼 기록 위치를 히스토리 보기로 옮긴 뒤 보내야
  //  고쳐 적기가 없을 때 이미 남은 A 상태로 통과하지 않는다(묶음 리뷰 2 낮음 3)
  running = true; window.history.replaceState(atHistory, "");
  const replace = vi.spyOn(window.history, "replaceState");
  popState(atHistory); await settle();
  expect(boardId()).toBe("A"); expect(replace).toHaveBeenCalled(); expect(replace.mock.calls.at(-1)![0]).toMatchObject({ chv: { cv: { list: false, scene: "A" } } });
  expect(window.history.state.chv.cv).toEqual({ list: false, scene: "A" }); expect(push).toHaveBeenCalledTimes(1);
});

// 탭 휠 클릭 = 그 캔버스를 별도 창으로(Jay 12-02 — 11-02 의 '탭 밑 씬 패널'을 바꿈)
const wheelTab = (name: string) => act(() => {
  [...view.container.querySelectorAll<HTMLButtonElement>(".scene-tab")].find(el => el.textContent?.includes(name))!
    .dispatchEvent(new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }));
});
const nextTick = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
it("탭 휠 클릭은 한 박자 뒤 그 캔버스를 별도 창으로 열고(크롬이 auxclick 안의 창을 탭으로 열어서) 씬 패널·탭 바꾸기는 하지 않는다", async () => {
  await mount();
  wheelTab("B"); expect(sceneWindowOpen).not.toHaveBeenCalled(); // 같은 처리 안에서는 열지 않는다
  await nextTick(); await settle();
  expect(sceneWindowOpen).toHaveBeenCalledTimes(1); expect(sceneWindowOpen.mock.calls[0][0]).toMatchObject({ sceneId: "B" });
  expect(boardId()).toBe("A"); expect(board?.ioPanelScene ?? null).toBeNull();
  sceneWindowOpen.mockResolvedValueOnce({ ok: false, reason: "blocked" });
  wheelTab("A"); await nextTick(); await settle(); expect(document.body.textContent).toContain("창을 열지 못했습니다");
});
it("씬별 창에서는 탭 휠 클릭으로 창을 열지 않는다", async () => {
  fixed = true; await mount(); wheelTab("A"); await nextTick(); await settle(); expect(sceneWindowOpen).not.toHaveBeenCalled();
});
// 머리줄 '캔버스' 휠 클릭 = 캔버스 통째 창(Jay 12-02 한때 막았다가 '다시 살리자') — TopBar 는 여는 함수가 있어야 휠 클릭에 창을 띄운다(TopBar 의 `onOpenCanvas &&`)
it("App 은 머리줄에 통째 창을 여는 함수를 넘긴다", async () => {
  topBarProps = null; await mount(); expect(topBarProps).not.toBeNull(); expect(topBarProps!.onOpenCanvas).toBeTypeOf("function");
});
const wheelOn = (selector: string, type = "auxclick") => {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 1 });
  act(() => { view.container.querySelector(selector)!.dispatchEvent(event); }); return event;
};
it("목록 카드 휠 클릭은 한 박자 뒤 그 캔버스를 별도 창으로 열고 목록은 그대로, 페이지 칩은 열지 않는다(Jay 12-02)", async () => {
  pageTree(); await mount(); list(); await settle();
  expect(wheelOn('[data-canvas-id="B"] .canvas-list-open', "mousedown").defaultPrevented).toBe(true); // 자동 스크롤 막기
  wheelOn('[data-canvas-id="B"] .canvas-list-open'); expect(sceneWindowOpen).not.toHaveBeenCalled(); // 같은 처리 안에서는 열지 않는다
  await nextTick(); await settle();
  expect(sceneWindowOpen).toHaveBeenCalledTimes(1); expect(sceneWindowOpen.mock.calls[0][0]).toMatchObject({ sceneId: "B" });
  expect(view.container.querySelector(".canvas-list")).not.toBeNull(); expect(boardId()).toBeUndefined();
  wheelOn('[data-canvas-id="A"] .canvas-list-pages-btn'); await nextTick(); await settle(); expect(sceneWindowOpen).toHaveBeenCalledTimes(1);
  sceneWindowOpen.mockResolvedValueOnce({ ok: false, reason: "blocked" });
  wheelOn('[data-canvas-id="A"] .canvas-list-open'); await nextTick(); await settle(); expect(document.body.textContent).toContain("창을 열지 못했습니다");
});

function pageTree() {
  rows = [
    { ...makeScene("A"), cards: [{ id: "entry", kind: "page", pageId: "C", x: 0, y: 0 }] }, makeScene("B"),
    { ...makeScene("C"), pageOf: { parentId: "A" } }, { ...makeScene("D"), pageOf: { parentId: "A" } },
    { ...makeScene("E"), pageOf: { parentId: "C" } },
  ];
}
it.each([
  ["A", "C", true], ["E", "A", true], ["E", "C", true], ["C", "D", true],
  ["A", "D", false], ["C", "B", false], ["A", "missing", false], ["missing", "C", false],
] as const)("App 수신 검사 %s → %s = %s: 실제 입구·조상·형제만 연다", async (source, target, allowed) => {
  pageTree(); await mount();
  let result: boolean | undefined;
  act(() => { result = receivePageOpen!(target, source); }); await settle();
  expect(result).toBe(allowed); expect(screen.sceneId).toBe(allowed ? target : "A");
});
it("App 수신 검사는 Comfy 실행·창 소유권·요청 도착 전 삭제도 확인한다", async () => {
  pageTree(); await mount(); running = true;
  let result: boolean | undefined;
  act(() => { result = receivePageOpen!("C", "A"); }); expect(result).toBe(false);
  running = false; away.add("C");
  act(() => { result = receivePageOpen!("C", "A"); }); expect(result).toBe(true);
  expect(forwarded).toHaveBeenCalledOnce(); expect(screen.sceneId).toBe("A");
  away.clear(); rows = rows.filter(row => row.id !== "C");
  act(() => { result = receivePageOpen!("C", "A"); }); expect(result).toBe(false);
});
it("씬 창이 보낸 페이지 열기를 라이브러리에서 받으면 캔버스 탭으로 넘어가 그 페이지를 보이고, 뒤로가기는 라이브러리로(Jay 12-02)", async () => {
  localStorage.setItem("ch.lib.filtersV2", JSON.stringify({ tab: "my", __v: "2" }));
  pageTree(); await mount(); expect(boardId()).toBeUndefined(); const atLibrary = window.history.state;
  const push = vi.spyOn(window.history, "pushState");
  let result: boolean | undefined;
  act(() => { result = receivePageOpen!("B", "A"); }); await settle(); // 거절(입구·조상·형제 아님) — 탭·기록 그대로
  expect(result).toBe(false); expect(boardId()).toBeUndefined(); expect(push).not.toHaveBeenCalled();
  act(() => { result = receivePageOpen!("C", "A"); }); await settle();
  expect(result).toBe(true); expect(boardId()).toBe("C"); expect(push).toHaveBeenCalledTimes(1);
  const atC = window.history.state; expect(atC).not.toBe(atLibrary);
  expect(atC.chv).toMatchObject({ tab: "compose", cv: { list: false, scene: "C" } }); // 탭 넘김 한 칸 = 그 페이지 보기
  act(() => { result = receivePageOpen!("D", "C"); }); await settle(); // 형제 페이지 — 이미 캔버스 탭이면 페이지만 한 칸
  expect(result).toBe(true); expect(boardId()).toBe("D"); expect(window.history.state.chv.cv).toEqual({ list: false, scene: "D" }); expect(push).toHaveBeenCalledTimes(2);
  popState(atC); await settle(); expect(boardId()).toBe("C");
  popState(atLibrary); await settle(); expect(boardId()).toBeUndefined(); expect(push).toHaveBeenCalledTimes(2);
});
it("씬 창이 보낸 페이지 열기를 편집 화면에서 받으면 편집을 닫고 그 페이지를 한 칸으로 보이고, 거절이면 편집 그대로(12-02 묶음 리뷰 지적 2)", async () => {
  vi.doMock("../src/components/timeline/EditTab", () => ({ EditTab: () => <div data-edit-tab /> }));
  window.history.replaceState({ chv: { tab: "compose", focusId: null, ov: null, key: 0, edit: true } }, "");
  pageTree(); await mount(); expect(view.container.querySelector("[data-edit-tab]")).not.toBeNull();
  const push = vi.spyOn(window.history, "pushState");
  let result: boolean | undefined;
  act(() => { result = receivePageOpen!("B", "A"); }); await settle();
  expect(result).toBe(false); expect(view.container.querySelector("[data-edit-tab]")).not.toBeNull(); expect(push).not.toHaveBeenCalled();
  act(() => { result = receivePageOpen!("C", "A"); }); await settle();
  expect(result).toBe(true); expect(view.container.querySelector("[data-edit-tab]")).toBeNull(); expect(boardId()).toBe("C");
  expect(push).toHaveBeenCalledTimes(1); expect(window.history.state.chv.edit).toBeFalsy();
  expect(window.history.state.chv.cv).toEqual({ list: false, scene: "C" });
});
it("빠른 목록 왕복은 이전 화면 명령의 viewKey를 폐기하고 탭 선택도 판으로 돌아온다", async () => {
  await mount(); const before = screen.viewKey;
  list(); const inList = screen.viewKey; expect(inList).not.toBe(before); expect(screen.boardVisible).toBe(false);
  backToCanvas(); await settle(); list();
  const tab =[...view.container.querySelectorAll<HTMLButtonElement>(".scene-tab")].find(el => el.textContent?.includes("B"))!;
  click(tab); await settle(); expect(view.container.querySelector(".canvas-list")).toBeNull(); expect(screen.sceneId).toBe("B");
});
it.each(["keep", "export"] as const)("%s는 요청한 판에서 한 번만 실행한다", async action => {
  const { setHubFeatures } = await import("../src/lib/hubFeatures"); setHubFeatures(["scene_keep_v1"]);
  await mount(); list(); menu("B"); click(button(action === "keep" ? "Keep" : "Export")); await settle();
  expect(ioRuns).toHaveBeenCalledExactlyOnceWith("B", action);
  list(); dbl(button("B")); await settle(); expect(ioRuns).toHaveBeenCalledTimes(1);
  expect(view.container.querySelector("[data-board]")?.getAttribute("data-board")).toBe("B"); // 정말 열었는지(두 번 눌러 열기)
});
it.each(["select", "delete", "handoff", "account", "list"])("대기 Export가 %s로 무효가 되면 나중에 같은 판을 열어도 실행하지 않는다", async reason => {
  await mount(); list(); deferIo = true; if (reason === "select") rejectSelect = true;
  menu("B"); click(button("Export")); await settle();
  if (reason === "delete") rows = rows.filter(row => row.id !== "B");
  if (reason === "handoff") away.add("B");
  if (reason === "account") authEmail = "other@example.invalid";
  if (reason === "list") list();
  act(() => refresh()); await settle(); expect(ioRuns).not.toHaveBeenCalled();
  away.clear(); rows = [makeScene("A"), makeScene("B")]; rejectSelect = false; deferIo = false;
  act(() => { select("A"); refresh(); }); await settle();
  act(() => select("B")); await settle();
  if (listButton()?.getAttribute("aria-pressed") === "true") backToCanvas(); await settle(); expect(ioRuns).not.toHaveBeenCalled();
});

it("손상 선의 파일 내보내기는 항목을 알리고 다운로드하지 않는다", async () => {
  rows[0].cards.push({ id: "bad", kind: "stroke", x: 0, y: 0, stroke: { points: [100, 100, 200], width: 2 } });
  const original = JSON.stringify(rows[0]);
  const downloads = await import("../src/lib/download"), download = vi.spyOn(downloads, "downloadText");
  await mount();
  act(() => refresh()); await settle();
  act(() => { board!.onSaveScene!(); });
  expect(document.body.textContent).toContain("2번째 항목에 있는 선이 손상되어 내보내지 못했습니다");
  expect(download).not.toHaveBeenCalled(); expect(JSON.stringify(rows[0])).toBe(original);
});
