import { trashGroups, freezeTrashGroup, hasTrashMark, isSceneTrashed } from "../src/lib/sceneTrash";
import { loadSceneHistory, saveSceneHistory } from "../src/lib/sceneUndoStore";
// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CanvasList } from "../src/components/scene/CanvasList";
import { PageDeleteBlocked } from "../src/components/scene/ScenePagePath";
import { SceneBar } from "../src/components/scene/SceneBar";
import { tabRowItems } from "../src/lib/sceneWorkspace";
import { type Scene } from "../src/lib/scenes";
import { SceneIoButtons } from "../src/components/scene/SceneIoButtons";
import { PAGE_EXPORT_MESSAGE } from "../src/lib/scenePages";
import { useSceneCoordination } from "../src/lib/useSceneCoordination";
import { listScenes, listPersistedScenes, setActiveSceneId, updateScene, deleteScene, createScene } from "../src/lib/scenes";
import { writeScenesStore, settleSceneStoreForTest, failSceneStoreWritesForTest, delaySceneStoreWritesForTest, reloadSceneStoreForTest, initSceneStore, writeSceneStoreAsOtherWindowForTest } from "../src/lib/sceneStore";
import { joinSceneNotebook, syncSceneNotebook, setSceneNotebookTokenProvider } from "../src/lib/sceneNotebook";
import { setHubFeatures } from "../src/lib/hubFeatures";
import * as http from "../src/lib/http";
import { createHash } from "node:crypto";
import { effectiveParent } from "../src/lib/scenePages";
import { PAGE_RELATION_MESSAGE } from "../src/lib/scenePages";
import { useSceneGenerationSubmission } from "../src/lib/useSceneGenerationSubmission";
import { useCanvasGenerationLinks } from "../src/lib/useCanvasGenerationLinks";
import { useGenerationCardActions } from "../src/lib/useGenerationCardActions";
import { canvasSceneTarget, openSceneWindow } from "../src/lib/popupWindows";
import { useSceneComfyExecution } from "../src/lib/useSceneComfyExecution";
import { recoverCanvasComfyRuns } from "../src/lib/useCanvasComfyRuns";
import { comfySceneFingerprints } from "../src/lib/sceneComfyInputs";
import { createCanvasDocumentPort } from "../src/features/canvas/api";
import type { ComfyCanvasResolution } from "../src/lib/comfyRunState";
import type { Generation } from "../src/types";
const ownership = vi.hoisted(() => ({ denied: new Set<string>(), tabs: true }));
vi.mock("../src/lib/popupWindows", async original => ({ ...await original<typeof import("../src/lib/popupWindows")>(), ownsScene: (target: { sceneId: string }) => !ownership.denied.has(target.sceneId), ownsTabList: () => ownership.tabs }));
vi.mock("../src/lib/sceneBackup", async original => ({ ...await original<typeof import("../src/lib/sceneBackup")>(), initSceneBackup: async () => {}, countBackupOnlyScenes: async () => 0 }));
vi.mock("../src/components/TopBar", () => ({ CanvasFloatIcon: () => <svg /> }));
vi.mock("../src/lib/workspaceOptionsCache", () => ({ cachedWorkspaceOptions: () => [], fetchWorkspaceOptions: async () => [] }));
let host: HTMLDivElement, root: Root;
const base: Scene = { id: "root", name: "base01", created_at: 1, cards: [{ id: "entry", kind: "page", pageId: "page", x: 0, y: 0, w: 260, h: 180 }], edges: [] };
const child: Scene = { id: "page", name: "Scene One", created_at: 1, pageOf: { parentId: "root" }, cards: [], edges: [] };
const orphan: Scene = { ...child, id: "orphan", name: "Orphan", pageOf: { parentId: "missing" } };
const copy: Scene = { ...child, id: "copy", name: "Copy", backupForkOf: { id: "page" } };
beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} }); vi.stubGlobal("BroadcastChannel", undefined); localStorage.clear(); host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(async () => { failSceneStoreWritesForTest(false); delaySceneStoreWritesForTest(0); act(() => root.unmount()); await settleSceneStoreForTest(); host.remove(); ownership.denied.clear(); ownership.tabs = true; setHubFeatures([]); setSceneNotebookTokenProvider(() => null); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
it("tabs show only top-level canvases, orphan pages and independent copies", () => {
  expect(tabRowItems([base, child, orphan, copy], child.id).map(item => item.kind === "tab" ? item.scene.id : "folder")).toEqual(["root", "orphan", "copy"]);
});
it("list hides child cards but exposes a navigable page map and matches child names", async () => {
  const open = vi.fn(() => true);
  await act(async () => root.render(<CanvasList scenes={[base, child, orphan, copy]} activeId={child.id} detachedIds={new Set()} canEdit={() => true} canAdd={() => true}
    onOpen={open} onAdd={() => null} onRename={() => true} onDelete={() => {}} onAssignWorkspace={() => {}} onDetach={async () => ({ ok: true })} onAction={() => {}} allowKeep />));
  expect([...host.querySelectorAll("[data-canvas-id]")].map(el => el.getAttribute("data-canvas-id"))).toEqual(["root", "orphan", "copy"]);
  expect(host.querySelector(".canvas-list-current")?.getAttribute("data-canvas-id")).toBe("root");
  await act(async () => host.querySelector<HTMLButtonElement>('.canvas-list-tools button[aria-label="찾기"]')!.click()); // 🔍 로 찾기 칸을 연다
  const input = host.querySelector<HTMLInputElement>('.canvas-list-tools input[type="search"]')!;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Scene One"); input.dispatchEvent(new Event("input", { bubbles: true })); });
  expect(host.querySelectorAll("[data-canvas-id]")).toHaveLength(1);
  await act(async () => host.querySelector<HTMLButtonElement>(".canvas-list-pages-btn")!.click()); // 페이지 판(시안 ④ B)
  await act(async () => document.querySelector<HTMLButtonElement>('[role="menuitem"]')!.click()); expect(open).toHaveBeenCalledWith("page");
});
it("blocked delete shows child navigation, never a destructive confirmation", async () => {
  const open = vi.fn();
  await act(async () => root.render(<PageDeleteBlocked scenes={[base, child]} scene={base} onClose={() => {}} onOpen={open} />));
  expect(document.body.textContent).toContain("base01을 지울 수 없습니다");
  const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === child.name)!;
  await act(async () => button.click()); expect(open).toHaveBeenCalledWith(child.id);
});
it.each(["confirm", "escape", "outside"])("삭제 차단 안내는 확인 단추 하나와 기존 닫기 동작을 유지한다: %s", async method => {
  const close = vi.fn();
  await act(async () => root.render(<PageDeleteBlocked scenes={[base, child]} scene={base} onClose={close} onOpen={() => {}} />));
  const actions = document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] .host-exit-actions button');
  expect(actions).toHaveLength(1); expect(actions[0].textContent).toBe("확인");
  expect(document.activeElement).toBe(actions[0]);
  await act(async () => {
    if (method === "confirm") actions[0].click();
    else if (method === "escape") actions[0].dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    else document.querySelector(".scene-del-catcher")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  });
  expect(close).toHaveBeenCalledOnce();
});
it("keep and export are disabled with a page-specific reason", async () => {
  const run = vi.fn();
  await act(async () => root.render(<SceneIoButtons actions={["keep", "export", "import"]} run={run} blocked={PAGE_EXPORT_MESSAGE} />));
  const buttons = [...host.querySelectorAll("button")];
  expect(buttons.filter(b => b.disabled).map(b => b.textContent)).toEqual(["보관", "Export"]);
  expect(buttons.find(b => b.textContent === "Export")?.title).toBe(PAGE_EXPORT_MESSAGE);
});
it("fixed scene windows retain their child tab", async () => {
  await act(async () => root.render(<SceneBar scenes={[base, child]} activeId={child.id} fixedScene onSelect={() => {}} onAdd={() => {}} onRename={() => {}} onDelete={() => {}} onAssignWorkspace={() => {}} />));
  expect(host.querySelector('[data-scene-tab="page"]')).not.toBeNull(); expect(host.querySelector('[data-scene-tab="root"]')).toBeNull();
});

let coordination: ReturnType<typeof useSceneCoordination>;
const notice = vi.fn();
function Coordination() { coordination = useSceneCoordination(notice); return null; }
async function coordinate(active = "page") {
  await writeScenesStore({ "local::_none": [base, child, { ...base, id: "other", cards: [] }] });
  setActiveSceneId(null, active);
  await act(async () => root.render(<Coordination />));
}
it("삭제 관문은 하위가 있는 캔버스와 다른 창이 가진 부모의 페이지를 막는다", async () => {
  await coordinate();
  await act(async () => coordination.removeSceneById("root"));
  expect(listPersistedScenes(null).map(scene => scene.id)).toContain("root");
  ownership.denied.add("root");
  await act(async () => coordination.removeSceneById("page"));
  expect(listPersistedScenes(null).map(scene => scene.id)).toContain("page");
  ownership.denied.clear(); ownership.tabs = false;
  await act(async () => coordination.removeSceneById("page"));
  expect(listPersistedScenes(null).map(scene => scene.id)).toContain("page");
});
it("지금 페이지 삭제가 확정된 뒤 부모로 이동하고 부모의 입구도 지운다", async () => {
  await coordinate();
  await act(async () => coordination.removeSceneById("page"));
  expect(coordination.activeSceneId).toBe("root");
  expect(listPersistedScenes(null).find(scene => scene.id === "page")?.trashBatch).toBeTruthy();
  expect(coordination.scenes.some(scene => scene.id === "page")).toBe(false);
  expect(listPersistedScenes(null).find(scene => scene.id === "root")!.cards).toEqual([]);
});
it("Jay 12-02 — [Open in canvas] 로 연 탭을 닫으면 맨 앞이 아니라 열 때 보던 캔버스로, 그 캔버스가 없어졌거나 돌아가기를 안 켠 가져오기는 맨 앞", async () => {
  await coordinate("other");
  await settleSceneStoreForTest(); // 준비로 쓴 저장이 정착하기 전에 가져오면 이 틀에선 훅이 다시 안 그려졌다(묶음 리뷰 12-02)
  const open = async (returnOnClose: boolean) => {
    let opened: Scene | null = null;
    await act(async () => { opened = coordination.importSceneSnapshot({ name: "test", cards: [], edges: [] }, undefined, returnOnClose); });
    expect(coordination.activeSceneId).toBe(opened!.id); // 같은 마운트에서 화면 상태가 새 탭으로(저장된 id 만이 아니라)
    expect(coordination.activeScene?.id).toBe(opened!.id);
    return opened!.id;
  };
  let opened = await open(true);
  await act(async () => coordination.removeSceneById(opened));
  expect(coordination.activeSceneId).toBe("other");
  opened = await open(false); // 파일 가져오기 등 — 지금처럼 맨 앞
  await act(async () => coordination.removeSceneById(opened));
  expect(coordination.activeSceneId).toBe("root");
  await act(async () => { coordination.selectScene("other"); });
  opened = await open(true);
  await act(async () => coordination.removeSceneById("other")); // 보던 캔버스가 먼저 지워짐
  await act(async () => coordination.removeSceneById(opened));
  expect(coordination.activeSceneId).toBe("root");
});
it("고리의 두 캔버스는 하위가 있다고 서로 삭제를 막지 않는다", async () => {
  await writeScenesStore({ "local::_none": [{ ...base, pageOf: { parentId: "page" } }, child] });
  setActiveSceneId(null, "root");
  await act(async () => root.render(<Coordination />));
  await act(async () => coordination.removeSceneById("root"));
  expect(listPersistedScenes(null).every(hasTrashMark)).toBe(true);
  expect(coordination.scenes).toEqual([]);
  await act(async () => coordination.deletePagesForever(trashGroups(listScenes(null)).map(freezeTrashGroup)));
  expect(listPersistedScenes(null)).toEqual([]);
});
it.each(["missing", "cycle"])("%s 조상이 있어도 고리 밖 자식이 있는 씬은 삭제할 수 없다", async problem => {
  const target = { ...base, pageOf: { parentId: problem === "missing" ? "missing" : "cycle" } };
  const scenes = [target, child, ...(problem === "cycle" ? [{ ...child, id: "cycle" }] : [])];
  await writeScenesStore({ "local::_none": scenes });
  setActiveSceneId(null, "root");
  await act(async () => root.render(<Coordination />));
  await act(async () => coordination.removeSceneById("root"));
  expect(listPersistedScenes(null).map(scene => scene.id)).toEqual(scenes.map(scene => scene.id));
  await act(async () => root.render(<CanvasList scenes={scenes} activeId="root" detachedIds={new Set()} canEdit={() => true} canAdd={() => true}
    onOpen={() => {}} onAdd={() => null} onRename={() => true} onDelete={() => {}} onAssignWorkspace={() => {}} onDetach={async () => ({ ok: true })} onAction={() => {}} allowKeep />));
  const pagesButton = host.querySelector<HTMLButtonElement>('[data-canvas-id="root"] .canvas-list-pages-btn')!;
  // 조상이 끊긴 트리에선 입구 카드가 있어도 경로 메뉴처럼 떨어진 쪽으로 센다(detachedPages 와 같은 기준)
  expect(pagesButton.textContent).toBe("01▾"); // 페이지 칩 = 판에 있는 수 + 떨어진 수 주황 배지 + ▾(12-02 시안 모음)
  await act(async () => pagesButton.click());
  // 떨어진 페이지만 있어도 'Pages in {이름}'·'Nodes' 머리는 늘 보인다(Codex 리뷰 중간 2)
  expect([...document.querySelectorAll(".canvas-list-menu-head")].map(el => el.textContent)).toEqual([expect.stringMatching(/^Pages in .+Nodes$/), "Detached"]);
  expect([...document.querySelectorAll('[role="menuitem"]')].map(button => [button.querySelector("span")!.textContent, button.classList.contains("loose")])).toEqual([[child.name, true]]);
  await act(async () => root.render(<PageDeleteBlocked scenes={scenes} scene={target} onClose={() => {}} onOpen={() => {}} />));
  expect([...document.querySelectorAll(".scene-page-blocked-row button")].map(button => button.textContent)).toEqual([child.name]);
});
it.each(["root", "page"])("%s 삭제 재생 때 다른 창이 추가한 하위 페이지를 다시 검사한다", async id => {
  await writeScenesStore({ "local::_none": id === "root" ? [base] : [base, child] });
  setActiveSceneId(null, id);
  await act(async () => root.render(<Coordination />));
  delaySceneStoreWritesForTest(20);
  await act(async () => {
    const pending = coordination.removeSceneById(id);
    writeSceneStoreAsOtherWindowForTest(all => {
      all["local::_none"] = [...all["local::_none"], { ...child, id: "late-child", pageOf: { parentId: id } }];
    });
    await pending;
  });
  expect(listPersistedScenes(null).some(scene => scene.id === id)).toBe(true);
  expect(effectiveParent(listPersistedScenes(null), "late-child")?.id).toBe(id);
  expect(coordination.activeSceneId).toBe(id);
});
it("새 페이지는 8층까지 만들고 9층 만들기는 저장 관문에서도 막는다", async () => {
  const chain = Array.from({ length: 8 }, (_, i): Scene => ({ ...child, id: String(i), pageOf: i ? { parentId: String(i - 1) } : undefined }));
  await writeScenesStore({ "local::_none": chain });
  const eighth = createScene(null, "eighth", { pageOf: { parentId: "7" } });
  expect(eighth).not.toBeNull();
  expect(createScene(null, "ninth", { pageOf: { parentId: eighth!.id } })).toBeNull();
  await settleSceneStoreForTest();
  expect(listPersistedScenes(null)).toHaveLength(9);
});
it("삭제 저장 실패 때 현재 페이지를 유지하며 늦은 확정이 사용자가 옮긴 보드를 바꾸지 않는다", async () => {
  await coordinate(); failSceneStoreWritesForTest(true);
  await act(async () => coordination.removeSceneById("page"));
  expect(coordination.activeSceneId).toBe("page");
  expect(listPersistedScenes(null).some(scene => scene.id === "page")).toBe(true);
  await act(async () => { coordination.selectScene("other"); });
  failSceneStoreWritesForTest(false); await act(async () => { await settleSceneStoreForTest(); });
  expect(coordination.activeSceneId).toBe("other");
});
it("트리의 공간 변경을 막고 독립 사본은 공간 변경을 허용한다", async () => {
  await coordinate();
  await act(async () => { coordination.setSceneWorkspace("root", { id: "new", name: "new" }); coordination.setSceneWorkspace("page", { id: "new", name: "new" }); });
  expect(listScenes(null).every(scene => !scene.workspace)).toBe(true);
  updateScene(null, "page", { backupForkOf: { id: "old" } });
  await act(async () => { coordination.setSceneWorkspace("page", { id: "new", name: "new" }); await settleSceneStoreForTest(); });
  expect(listScenes(null).find(scene => scene.id === "page")?.workspace?.id).toBe("new");
});

it.each(["root", "page"])("%s의 로컬 저장 실패는 작업본을 남기며 재시도·재시작 뒤 편집이 보존된다", async id => {
  await writeScenesStore({ "local::_none": [base, child] });
  failSceneStoreWritesForTest(true); updateScene(null, id, { name: "edited" });
  expect(await settleSceneStoreForTest()).toBe(false);
  expect(listScenes(null).find(scene => scene.id === id)?.name).toBe("edited");
  expect(listPersistedScenes(null).find(scene => scene.id === id)?.name).not.toBe("edited");
  failSceneStoreWritesForTest(false); expect(await settleSceneStoreForTest()).toBe(true);
  await reloadSceneStoreForTest(); await initSceneStore(() => ({}), null, () => true);
  expect(listScenes(null).find(scene => scene.id === id)?.name).toBe("edited");
  expect(effectiveParent(listScenes(null), "page")?.id).toBe("root");
});

it.each(["root", "page"].flatMap(id => ["too_big", "copied"].map(status => [id, status])))("공책 %s의 %s 부분 성공은 원문·다른 페이지 편집·사본을 재시작까지 지킨다", async (id, status) => {
  const book = await notebookFixture();
  updateScene(null, "root", { name: "parent edited" }); updateScene(null, "page", { name: "child edited" });
  book.result = { id, status };
  expect((await syncSceneNotebook()).status).toBe("ready");
  const all = listScenes(null), edited = id === "root" ? "parent edited" : "child edited";
  expect(all.find(scene => scene.id === id)?.name).toBe(id === "root" ? base.name : child.name);
  const copy = all.find(scene => scene.id !== id && scene.name.includes(edited))!;
  expect(copy).toBeDefined(); expect(effectiveParent(all, copy.id)).toBeNull();
  expect(all.find(scene => scene.id === (id === "root" ? "page" : "root"))?.name).toBe(id === "root" ? "child edited" : "parent edited");
  book.result = null; await syncSceneNotebook();
  await reloadSceneStoreForTest(); await initSceneStore(() => ({}), null, () => true); await syncSceneNotebook();
  expect(listScenes(null).some(scene => scene.name.includes(edited) && scene.id !== id)).toBe(true);
});
it("공책 삭제 kept는 페이지 원문을 살리고 반복 동기화에서 중복을 만들지 않는다", async () => {
  const book = await notebookFixture(); book.keep = true;
  expect(deleteScene(null, "page")).toBe(true);
  await syncSceneNotebook(); await syncSceneNotebook();
  expect(listScenes(null).filter(scene => scene.id === "page")).toHaveLength(1);
  expect(effectiveParent(listScenes(null), "page")?.id).toBe("root");
});

async function notebookFixture() {
  const bucket = "local::_none", hash = (text: string) => createHash("sha256").update(text).digest("hex");
  type Row = { id: string; data: string; deleted_at: null; base: { history_id: string; rev: number; hash: string } };
  const rows = new Map<string, Row>(), state = { result: null as { id: string; status: string } | null, keep: false };
  const save = (scene: Scene) => { const data = JSON.stringify(scene), row = { id: scene.id, data, deleted_at: null, base: { history_id: "history", rev: (rows.get(scene.id)?.base.rev ?? 0) + 1, hash: hash(data) } }; rows.set(scene.id, row); return row; };
  [base, child].forEach(save);
  const order = () => ({ ids: [...rows.keys()], rev: 1, history_id: "history" });
  const view = () => ({ restore_generation: "restore", notebook_id: "book", history_id: "history", items: [...rows.values()], order: order() });
  vi.spyOn(http, "jsonFetch").mockImplementation(async (path, init) => {
    if (String(path).includes("notebook?")) return structuredClone(view());
    if (String(path).endsWith("/writer")) return { ok: true };
    if (!String(path).endsWith("/backup")) throw Error("unexpected network boundary");
    const body = JSON.parse(String(init?.body));
    const results = body.upserts.map((up: { id: string; data: string }) => {
      const status = state.result?.id === up.id ? state.result.status : "saved";
      if (status === "too_big") return { id: up.id, status, target_id: null };
      const scene = JSON.parse(up.data), saved = save(status === "copied" ? { ...scene, id: `copy-${up.id}`, backupForkOf: { id: up.id } } : scene);
      return { id: up.id, status, target_id: saved.id, base: saved.base };
    });
    const deletes = body.deletes.map((item: { id: string; intent_id: string }) => ({ ...item, status: state.keep ? "kept" : "deleted", base: rows.get(item.id)!.base }));
    return { restore_generation: "restore", history_id: "history", results, deletes, order: order(), mcp_done: [] };
  });
  setHubFeatures(["scene_writer_confirm_v1"]); setSceneNotebookTokenProvider(() => ({ account: "local", token: "token", generation: "generation" }));
  await writeScenesStore({ [bucket]: [] });
  await joinSceneNotebook("local", "book", "history", { [bucket]: { scenes: [base, child], bases: Object.fromEntries([...rows.values()].map(row => [row.id, { history: "history", rev: row.base.rev, hash: row.base.hash }])), order: { history: "history", rev: 1 } } }, undefined, "restore");
  return state;
}

it("접수 복구가 필요한 재생성은 예약한 자리를 걷고 창 이동 잠금을 푼다", async () => {
  const scene: Scene = { ...base, cards: [{ id: "g", kind: "generation", genId: "gen", x: 0, y: 0 }] };
  await writeScenesStore({ "local::_none": [scene] });
  const workspace = { scope: "personal", id: null, name: null } as const;
  const canvasDocument = createCanvasDocumentPort({ flushPending: vi.fn() });
  const send = vi.spyOn(http, "jsonFetch").mockRejectedValue(Error("unexpected request"));
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  const discard = vi.fn();
  const common = { armedAutoTags: new Set<string>(), flash: vi.fn(), reload: async () => {}, bumpBoard: vi.fn() };
  let submission!: ReturnType<typeof useSceneGenerationSubmission>;
  function Submit() {
    const links = useCanvasGenerationLinks({ authReady: false, scenes: [scene], canvasDocument, setGens: vi.fn(), filtersRef: { current: { tab: "compose" } } });
    const { onRegenerate } = useGenerationCardActions({ ...common, workspace, canFinalize: () => true, navTab: vi.fn() });
    submission = useSceneGenerationSubmission({ ...common, ...links, onRegenerate, activeScene: scene, workspaceContext: workspace,
      sceneWorkspaceBlock: null, batchCount: 1, armedFolder: null, flushScenePending: vi.fn(), reportPromptError: vi.fn(),
      mergeFacetTags: vi.fn(), discardCanvasGeneration: discard.mockImplementation(links.discardCanvasGeneration) });
    return null;
  }
  Object.defineProperty(navigator, "locks", { configurable: true, value: { query: async () => ({ held: [] }), request: vi.fn() } });
  try {
    await act(async () => root.render(<Submit />));
    await act(async () => submission.onSceneRegenerate({ id: "gen", model: "test", execution_phase: "recovery_required" } as Generation));
    expect(send).not.toHaveBeenCalled();
    expect(discard).toHaveBeenCalledOnce();
    expect(listScenes(null)[0].cards[0].pendingGenerationAttempts).toBeUndefined();
    expect(await openSceneWindow(canvasSceneTarget(scene.id))).toEqual({ ok: false, reason: "blocked" });
    expect(open).toHaveBeenCalledOnce(); // 창 열기 대역까지 도달했다. 잠겨 있으면 busy로 먼저 반환한다.
  } finally { Reflect.deleteProperty(navigator, "locks"); }
});

it.each([false, true])("재생성은 부모 관계 이상을 준비 전·최종 제출 전에 검사한다(준비 중 변경=%s)", async late => {
  const discard = vi.fn();
  const scene: Scene = { ...child, cards: [{ id: "g", kind: "generation", genId: "generation", x: 0, y: 0 }] };
  await writeScenesStore({ "local::_none": late ? [base, scene] : [scene] });
  const submitted = vi.fn(), flash = vi.fn(), prepare = vi.fn(async () => {
    updateScene(null, "root", { workspace: { id: "changed", name: "changed" } });
    return [{ attempt_id: "attempt", generation_id: "next", scene_id: "page", card_id: "g" }];
  });
  let submission!: ReturnType<typeof useSceneGenerationSubmission>;
  function Submit() {
    submission = useSceneGenerationSubmission({ activeScene: scene, workspaceContext: { scope: "personal", id: null, name: null }, sceneWorkspaceBlock: null,
      batchCount: 1, armedFolder: null, armedAutoTags: new Set(), flushScenePending: () => {}, prepareCanvasGenerationBatch: prepare, confirmCanvasGeneration: async () => true,
      settleCanvasGeneration: () => true, discardCanvasGeneration: discard, onRegenerate: submitted, flash, reportPromptError: () => {}, mergeFacetTags: () => {}, reload: () => {}, bumpBoard: () => {} });
    return null;
  }
  await act(async () => root.render(<Submit />));
  await act(async () => submission.onSceneRegenerate({ id: "generation", model: "test" } as Generation));
  expect(prepare).toHaveBeenCalledTimes(late ? 1 : 0); expect(submitted).not.toHaveBeenCalled(); expect(flash).toHaveBeenCalledWith(PAGE_RELATION_MESSAGE);
  expect(discard).toHaveBeenCalledTimes(late ? 1 : 0);
  if (late) expect(discard).toHaveBeenCalledWith(expect.objectContaining({ generation_id: "next" }));
});
it("관계가 깨진 페이지는 Comfy 단독 실행도 외부 요청 없이 막는다", async () => {
  const scene: Scene = { ...child, cards: [{ id: "comfy", kind: "comfy", x: 0, y: 0, comfyCfg: { content: '{"1":{"class_type":"Node","inputs":{}}}' } }] };
  await writeScenesStore({ "local::_none": [scene] });
  const send = vi.spyOn(http, "jsonFetch").mockRejectedValue(Error("external request forbidden"));
  let execution!: ReturnType<typeof useSceneComfyExecution>;
  function Execute() {
    execution = useSceneComfyExecution({ sceneIdRef: { current: scene.id }, cardsRef: { current: scene.cards }, edgesRef: { current: [] }, genDataRef: { current: {} }, refParents: {},
      workspace: { scope: "personal", id: null, name: null }, flushPending: () => {}, commitDocument: () => true, isDocumentCurrent: () => true,
      saveComfyToLibrary: async () => ({ saved: 0, failed: 0 }) });
    return null;
  }
  await act(async () => root.render(<Execute />));
  let result = true; await act(async () => { result = await execution.runComfy("comfy"); });
  expect(result).toBe(false); expect(send).not.toHaveBeenCalled();
});
it("페이지 삭제 뒤 도착한 Comfy 결과는 씬을 되살리거나 다른 판에 붙이지 않는다", async () => {
  const page: Scene = { ...child, cards: [{ id: "c", kind: "comfy", x: 0, y: 0, comfyCfg: { content: "{}" } }], comfyCardRuns: { c: { groupId: "group", groupSeq: 1 } } };
  page.comfyRuns = [{ version: 1, attemptId: "late", cardId: "c", copyIndex: 0, runGroupId: "group", groupSeq: 1,
    originHubId: "hub", originDeviceId: "pc", localState: "submitted", ...comfySceneFingerprints(page, "c")! }];
  await writeScenesStore({ "local::_none": [base, page] });
  let deliver!: (result: { runs: ComfyCanvasResolution[] }) => void;
  const origin = { hub_id: "hub", device_id: "pc" };
  const api = { canvasOrigin: vi.fn(async () => origin),
    resolveCanvasRuns: vi.fn(() => new Promise<{ runs: ComfyCanvasResolution[] }>(resolve => { deliver = resolve; })),
    ackCanvasRun: vi.fn() };
  const options = { canvasDocument: createCanvasDocumentPort({ flushPending: () => {} }), canWrite: () => true, api };
  const pending = recoverCanvasComfyRuns(options);
  await Promise.resolve(); expect(api.resolveCanvasRuns).toHaveBeenCalledOnce();
  expect(deleteScene(null, "page")).toBe(true); await settleSceneStoreForTest();
  deliver({ runs: [{ attempt_id: "late", state: "saved", result_revision: 1, origin,
    outputs: [{ output_key: "out", kind: "image", generation_id: "late-generation", state: "saved" }] }] });
  await pending; await recoverCanvasComfyRuns(options);
  expect(listPersistedScenes(null)).toEqual([base]);
  expect(api.ackCanvasRun).not.toHaveBeenCalled(); expect(api.resolveCanvasRuns).toHaveBeenCalledOnce();
});
it("목록 페이지 판은 떨어진 페이지를 따로 세고 '떨어진 페이지' 칸에 둔다", async () => {
  const loose = { ...child, id: "loose", name: "Loose" };
  await act(async () => root.render(<CanvasList scenes={[base, child, loose]} activeId="root" detachedIds={new Set()} canEdit={() => true} canAdd={() => true}
    onOpen={() => {}} onAdd={() => null} onRename={() => true} onDelete={() => {}} onAssignWorkspace={() => {}} onDetach={async () => ({ ok: true })} onAction={() => {}} allowKeep />));
  const pagesButton = host.querySelector<HTMLButtonElement>('[data-canvas-id="root"] .canvas-list-pages-btn')!;
  expect(pagesButton.textContent).toBe("11▾"); // 페이지 칩 = 판에 있는 수 + 떨어진 수 주황 배지 + ▾(12-02 시안 모음)
  await act(async () => pagesButton.click());
  expect([...document.querySelectorAll('[role="menuitem"]')].map(button => [button.querySelector("span")!.textContent, button.classList.contains("loose")]))
    .toEqual([[child.name, false], ["Loose", true]]);
  // 메뉴 글자는 한국어 화면에서도 영어 — 'Pages in {이름}' · 'Nodes' · 'Detached'
  expect([...document.querySelectorAll(".canvas-list-menu-head")].map(el => el.textContent)).toEqual([`Pages in ${base.name}Nodes`, "Detached"]);
});


it("Trash moves a live subtree, prunes the parent groups and keeps undo until permanent deletion", async () => {
  const grandchild = { ...child, id: "grandchild", pageOf: { parentId: "page" } };
  await writeScenesStore({ "local::_none": [{ ...base, groups: [{ id: "group", name: "group", cardIds: ["entry"] }], edges: [{ id: "edge", from: "entry", to: "other" }] }, child, grandchild] });
  setActiveSceneId(null, "grandchild"); await act(async () => root.render(<Coordination />));
  const history = { undo: [], redo: [], lastCommit: { cards: [], edges: [], groups: [] } };
  saveSceneHistory("grandchild", history);
  await act(async () => coordination.removeSceneById("page"));
  expect(coordination.activeSceneId).toBe("root");
  expect(coordination.trashedScenes.map(s => s.id)).toEqual(["page", "grandchild"]);
  expect(listPersistedScenes(null)[0]).toMatchObject({ cards: [], edges: [], groups: [] });
  expect(loadSceneHistory("grandchild")).toBeDefined();
  await act(async () => coordination.deletePagesForever(trashGroups(listScenes(null)).map(freezeTrashGroup), true));
  expect(listPersistedScenes(null).map(s => s.id)).toEqual(["root"]);
  expect(loadSceneHistory("grandchild")).toBeUndefined();
});
it("a detached descendant owned by another window blocks the whole move", async () => {
  await coordinate();
  updateScene(null, "other", { pageOf: { parentId: "page" } }); await settleSceneStoreForTest();
  ownership.denied.add("other");
  await act(async () => coordination.removeSceneById("page"));
  expect(listPersistedScenes(null).some(hasTrashMark)).toBe(false);
  expect(listPersistedScenes(null)[0].cards).toHaveLength(1);
});
it.each([false, true])("open parent removes its entry before marking; failed marking keeps a detached page (%s)", fail => {
  return (async () => {
    await coordinate("root");
    const commit = vi.fn(() => {
      updateScene(null, "root", { cards: [] });
      if (fail) ownership.denied.add("page");
      return true;
    });
    coordination.sceneActionRef.current = { sceneId: "root", commitDocument: commit, flushPending: () => {}, flushCamera: () => {} } as any;
    await act(async () => coordination.removeSceneById("page"));
    expect(commit).toHaveBeenCalledWith({ type: "removeCards", cardIds: ["entry"] });
    expect(listScenes(null)[0].cards).toEqual([]);
    expect(hasTrashMark(listScenes(null).find(s => s.id === "page")!)).toBe(!fail);
    if (fail) expect(notice).toHaveBeenCalledWith(expect.stringContaining("Detached pages"));
    coordination.sceneActionRef.current = null;
  })();
});
it.each([false, true])("restores a detached or undo-placed page without changing the parent's card (%s)", placed => {
  return (async () => {
    await coordinate(); await act(async () => coordination.removeSceneById("page"));
    const selected = freezeTrashGroup(trashGroups(listScenes(null))[0]);
    if (placed) { updateScene(null, "root", { cards: base.cards }); await settleSceneStoreForTest(); }
    await act(async () => coordination.restorePages(selected));
    expect(coordination.scenes.some(s => s.id === "page")).toBe(true);
    expect(listPersistedScenes(null)[0].cards).toHaveLength(placed ? 1 : 0);
    await act(async () => coordination.removeSceneById("page"));
    const newer = listPersistedScenes(null).find(s => s.id === "page")!.trashBatch;
    await act(async () => { await coordination.restorePages(selected); await coordination.deletePagesForever([selected]); });
    expect(listPersistedScenes(null).find(s => s.id === "page")?.trashBatch).toBe(newer);
  })();
});
it("empty keeps incomplete groups, removes complete groups only, and reports the count", async () => {
  await coordinate(); await act(async () => coordination.removeSceneById("page"));
  updateScene(null, "other", { pageOf: { parentId: "page" } });
  const complete = createScene(null, "Complete", { pageOf: { parentId: "root" } })!; await settleSceneStoreForTest();
  await act(async () => coordination.removeSceneById(complete.id));
  await act(async () => coordination.deletePagesForever(trashGroups(listScenes(null)).map(freezeTrashGroup), true));
  expect(listPersistedScenes(null).some(s => s.id === "page")).toBe(true);
  expect(listPersistedScenes(null).some(s => s.id === complete.id)).toBe(false);
  expect(notice).toHaveBeenCalledWith(expect.stringContaining("1 incomplete groups were kept"));
  await act(async () => coordination.restorePages(freezeTrashGroup(trashGroups(listScenes(null))[0])));
  expect(coordination.scenes.map(s => s.id)).toContain("other");
});
it("a canvas with only trashed children can be deleted, but cannot change workspace", async () => {
  await coordinate(); await act(async () => coordination.removeSceneById("page"));
  await act(async () => coordination.setSceneWorkspace("root", { id: "new", name: "new" }));
  expect(listScenes(null)[0].workspace).toBeUndefined();
  await act(async () => coordination.removeSceneById("root"));
  expect(listPersistedScenes(null).map(s => s.id)).toEqual(["page", "other"]);
  await act(async () => coordination.restorePages(freezeTrashGroup(trashGroups(listScenes(null))[0])));
  expect(listPersistedScenes(null).find(s => s.id === "page")?.pageOf).toBeUndefined();
});
it.each(["copied", "too_big"])("Trash %s disagreement identifies the original id and shows the separate hub warning", async status => {
  const book = await notebookFixture(); setActiveSceneId(null, "page");
  await act(async () => root.render(<Coordination />));
  await act(async () => coordination.removeSceneById("page"));
  book.result = { id: "page", status }; notice.mockClear();
  let result: Awaited<ReturnType<typeof syncSceneNotebook>>;
  await act(async () => { result = await syncSceneNotebook(); });
  expect(result!.unmatchedSceneIds).toContain("page");
  expect(notice).toHaveBeenCalledWith("Trash changes for 1 pages did not reach the hub. Other PCs may still show them.");
});
it("permanent deletion kept by the hub warns even though the scene is already absent locally", async () => {
  const book = await notebookFixture(); setActiveSceneId(null, "page");
  await act(async () => root.render(<Coordination />));
  await act(async () => coordination.removeSceneById("page"));
  await act(async () => { await syncSceneNotebook(); });
  await act(async () => coordination.deletePagesForever(trashGroups(listScenes(null)).map(freezeTrashGroup)));
  book.keep = true; notice.mockClear();
  await act(async () => { const result = await syncSceneNotebook(); expect(result.unmatchedSceneIds).toContain("page"); });
  expect(notice).toHaveBeenCalledWith("Trash changes for 1 pages did not reach the hub. Other PCs may still show them.");
});

it.each([false, true])("재생성은 휴지통을 준비 전·최종 제출 전에 검사한다(준비 중 변경=%s)", async late => {
  const scene: Scene = { ...child, cards: [{ id: "g", kind: "generation", genId: "generation", x: 0, y: 0 }] };
  await writeScenesStore({ "local::_none": late ? [base, scene] : [{ ...base, trashedAt: 123, trashBatch: "batch", trashRoot: "root" }, scene] });
  const submitted = vi.fn(), flash = vi.fn(), prepare = vi.fn(async () => {
    updateScene(null, "root", { trashedAt: 123, trashBatch: "batch", trashRoot: "root" });
    return [{ attempt_id: "attempt", generation_id: "next", scene_id: "page", card_id: "g" }];
  });
  let submission!: ReturnType<typeof useSceneGenerationSubmission>;
  function Submit() {
    submission = useSceneGenerationSubmission({ activeScene: scene, workspaceContext: { scope: "personal", id: null, name: null }, sceneWorkspaceBlock: null,
      batchCount: 1, armedFolder: null, armedAutoTags: new Set(), flushScenePending: () => {}, prepareCanvasGenerationBatch: prepare, confirmCanvasGeneration: async () => true,
      settleCanvasGeneration: () => true, discardCanvasGeneration: () => {}, onRegenerate: submitted, flash, reportPromptError: () => {}, mergeFacetTags: () => {}, reload: () => {}, bumpBoard: () => {} });
    return null;
  }
  await act(async () => root.render(<Submit />));
  await act(async () => submission.onSceneRegenerate({ id: "generation", model: "test" } as Generation));
  expect(prepare).toHaveBeenCalledTimes(late ? 1 : 0); expect(submitted).not.toHaveBeenCalled(); expect(flash).toHaveBeenCalledWith(PAGE_RELATION_MESSAGE);
});
it("휴지통 뒤 도착한 Comfy 결과는 숨긴 씬에 연결하고 표시를 보존한다", async () => {
  const page: Scene = { ...child, cards: [{ id: "c", kind: "comfy", x: 0, y: 0, comfyCfg: { content: "{}" } }], comfyCardRuns: { c: { groupId: "group", groupSeq: 1 } } };
  page.comfyRuns = [{ version: 1, attemptId: "late", cardId: "c", copyIndex: 0, runGroupId: "group", groupSeq: 1,
    originHubId: "hub", originDeviceId: "pc", localState: "submitted", ...comfySceneFingerprints(page, "c")! }];
  await writeScenesStore({ "local::_none": [base, page] });
  let deliver!: (result: { runs: ComfyCanvasResolution[] }) => void;
  const origin = { hub_id: "hub", device_id: "pc" };
  const api = { canvasOrigin: vi.fn(async () => origin),
    resolveCanvasRuns: vi.fn(() => new Promise<{ runs: ComfyCanvasResolution[] }>(resolve => { deliver = resolve; })),
    ackCanvasRun: vi.fn() };
  const options = { canvasDocument: createCanvasDocumentPort({ flushPending: () => {} }), canWrite: () => true, api };
  const pending = recoverCanvasComfyRuns(options);
  await Promise.resolve(); expect(api.resolveCanvasRuns).toHaveBeenCalledOnce();
  updateScene(null, "page", { trashedAt: 123, trashBatch: "batch", trashRoot: "page" }); await settleSceneStoreForTest();
  deliver({ runs: [{ attempt_id: "late", state: "saved", result_revision: 1, origin,
    outputs: [{ output_key: "out", kind: "image", generation_id: "late-generation", state: "saved" }] }] });
  await pending;
  expect(listPersistedScenes(null).find(s => s.id === "page")).toMatchObject({ trashBatch: "batch" });
  expect(isSceneTrashed(listPersistedScenes(null), "page")).toBe(true);
  expect(api.ackCanvasRun).toHaveBeenCalled();
});
it.each(["restore", "delete"])("T3 cancels %s during storage replay after a different batch arrives", async action => {
  await coordinate(); await act(async () => coordination.removeSceneById("page"));
  const selected = freezeTrashGroup(trashGroups(listScenes(null))[0]);
  delaySceneStoreWritesForTest(20);
  await act(async () => {
    const pending = action === "restore" ? coordination.restorePages(selected) : coordination.deletePagesForever([selected]);
    writeSceneStoreAsOtherWindowForTest(all => { all["local::_none"] = all["local::_none"].map(s => s.id === "page" ? { ...s, trashBatch: "newer" } : s); });
    await pending;
  });
  expect(listPersistedScenes(null).find(s => s.id === "page")?.trashBatch).toBe("newer");
});
it("failed permanent deletion keeps the stored scene and its undo", async () => {
  await coordinate(); await act(async () => coordination.removeSceneById("page"));
  const history = { undo: [], redo: [], lastCommit: { cards: [], edges: [], groups: [] } };
  saveSceneHistory("page", history); saveSceneHistory("page", history);
  failSceneStoreWritesForTest(true);
  await act(async () => coordination.deletePagesForever(trashGroups(listScenes(null)).map(freezeTrashGroup)));
  expect(listPersistedScenes(null).some(s => s.id === "page")).toBe(true);
  expect(loadSceneHistory("page")).toBeDefined();
});
