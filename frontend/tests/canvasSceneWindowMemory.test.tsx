// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CanvasHandoff, SceneWindowContext } from "../src/lib/popupWindows";

const bucket = "local::_none";
const context = (sceneId: string): SceneWindowContext => ({ account: "local", bucket, sceneId, windowId: `window-${sceneId}`, documentId: `document-${sceneId}`, handoffId: `handoff-${sceneId}` });
const view = (id: string, count: number): CanvasHandoff => ({ promptVisible: count === 2, batchCount: count,
  prompt: { type: "image", model: `model-${id}`, params: { seed: count } },
  promptDraft: { key: `${id}:none`, draft: `draft-${id}` }, selection: { sceneId: id, cardIds: [id], groupIds: [] } });
function storage(): Storage {
  const values = new Map<string, string>();
  return { get length() { return values.size; }, key: i => [...values.keys()][i] ?? null, getItem: key => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value); }, removeItem: key => { values.delete(key); }, clear: () => values.clear() };
}
async function documentFor(ctx: SceneWindowContext, session = storage()) {
  if (!session.getItem("mvhub.canvasSceneContext")) session.setItem("mvhub.canvasSceneContext", JSON.stringify({ ...ctx, documentSequence: 0 }));
  vi.stubGlobal("sessionStorage", session);
  window.name = `contenthub-scene-${encodeURIComponent(JSON.stringify([ctx.account, ctx.bucket, ctx.sceneId]))}`;
  window.history.replaceState(null, "", `/?${new URLSearchParams({ account: ctx.account, bucket: ctx.bucket, scene: ctx.sceneId, windowId: ctx.windowId, handoffId: ctx.handoffId })}`);
  vi.resetModules();
  return { popup: await import("../src/lib/popupWindows"), session };
}
beforeEach(() => { window.name = ""; window.history.replaceState(null, "", "/"); localStorage.clear(); sessionStorage.clear(); vi.resetModules(); vi.stubGlobal("BroadcastChannel", undefined); });
async function claimMain(popup: typeof import("../src/lib/popupWindows")) {
  if (navigator.locks) vi.spyOn(navigator.locks, "request").mockImplementationOnce(((_name: string, run: () => unknown) => Promise.resolve().then(run)) as never);
  await popup.claimSceneWriter();
}
afterEach(() => { window.name = ""; window.history.replaceState(null, "", "/"); Reflect.deleteProperty(navigator, "locks"); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("씬·창·인계 번호별 화면 값과 메모리", () => {
  it("B와 A를 반대 순서로 읽어도 서로의 초안·모델·선택을 소비하지 않는다", async () => {
    const main = await import("../src/lib/popupWindows");
    main.leaveCanvasHandoff(view("a", 2), context("a")); main.leaveCanvasHandoff(view("b", 3), context("b"));
    const b = await documentFor(context("b")); expect(b.popup.takeCanvasHandoff()).toEqual(view("b", 3));
    const a = await documentFor(context("a")); expect(a.popup.takeCanvasHandoff()).toEqual(view("a", 2));
    expect(a.session).not.toBe(b.session); expect(a.popup).not.toBe(b.popup);
    expect(a.popup.canvasHandoffId()).toBe("handoff-a");
  });
  it("새로 고침은 같은 windowId·handoffId와 새 documentId를 쓴다", async () => {
    const first = await documentFor(context("a"));
    const old = first.popup.currentSceneWindow()!;
    const next = await documentFor(context("a"), first.session);
    expect(next.popup.currentSceneWindow()).toMatchObject({ windowId: old.windowId, handoffId: old.handoffId, sceneId: "a" });
    expect(next.popup.currentSceneWindow()!.documentId).not.toBe(old.documentId);
  });
  it("다른 계정·다른 회차·창 이름이 섞인 문맥은 읽거나 지우지 않는다", async () => {
    const main = await import("../src/lib/popupWindows"); main.leaveCanvasHandoff(view("a", 2), context("a"));
    const wrongSession = storage(); wrongSession.setItem("ch.accountScope", "other");
    const wrong = await documentFor(context("a"), wrongSession);
    expect(wrong.popup.currentSceneWindow()).toBeNull(); expect(wrong.popup.takeCanvasHandoff()).toBeNull();
    const right = await documentFor(context("a")); expect(right.popup.takeCanvasHandoff()).toEqual(view("a", 2));
  });
  it("씬 창은 자기 씬에 고정되고 메인의 scenesActive를 덮지 않는다", async () => {
    const keys = await import("../src/lib/storageKeys");
    localStorage.setItem(keys.STORAGE_KEYS.scenesActive, JSON.stringify({ [bucket]: "main-active" }));
    await documentFor(context("a"));
    const data = await import("../src/lib/scenes");
    expect(data.getActiveSceneId(null)).toBe("a"); data.setActiveSceneId(null, "b");
    expect(JSON.parse(localStorage.getItem(keys.STORAGE_KEYS.scenesActive)!)[bucket]).toBe("main-active");
  });
  it("클립보드 반환 후보를 marker별로 보존하고 표식 없는 후보·다른 계정을 거절한다", async () => {
    const popup = await import("../src/lib/popupWindows");
    const clipboard = await import("../src/lib/useSceneClipboardDrop");
    await claimMain(popup);
    popup.shareCanvasMemory();
    const port = (window as unknown as Record<string, { load: (memory: Record<string, unknown>) => void }>).__mvhubCanvasMemory;
    const snapshot = (id: string) => ({ cards: [{ id, kind: "text", x: 0, y: 0 }], edges: [] });
    port.load({ sceneClipboard: { account: "local", marker: "marker-a", snapshot: snapshot("a") } });
    port.load({ sceneClipboard: { account: "local", marker: "marker-b", snapshot: snapshot("b") } });
    port.load({ sceneClipboard: { account: "acct:other", marker: "foreign", snapshot: snapshot("foreign") } });
    port.load({ sceneClipboard: { account: "local", marker: null, snapshot: snapshot("no-marker") } });
    expect(clipboard.sceneClipboardForMarker("marker-a")?.cards[0].id).toBe("a");
    expect(clipboard.sceneClipboardForMarker("marker-b")?.cards[0].id).toBe("b");
    expect(clipboard.sceneClipboardForMarker("foreign")).toBeNull(); expect(clipboard.sceneClipboardForMarker("")).toBeNull();
  });
  it("기록과 기준은 대상별로 보내고 B→A 반환도 해당 씬의 Undo에만 채택한다", async () => {
    Object.defineProperty(navigator, "locks", { configurable: true, value: { request: () => new Promise(() => {}), query: async () => ({ held: [] }) } });
    const store = await import("../src/lib/sceneStore");
    await store.initSceneStore(() => ({ [bucket]: ["a", "b"].map(id => ({ id, name: id, cards: [], edges: [], created_at: 1 })) }), null, () => true);
    const popup = await import("../src/lib/popupWindows"), undo = await import("../src/lib/sceneUndoStore");
    await claimMain(popup);
    const history = (id: string) => ({ undo: [{ cards: [], edges: [], groups: [] }], redo: [], lastCommit: { cards: [{ id, kind: "text" as const, x: 0, y: 0 }], edges: [], groups: [] } });
    undo.saveSceneHistory("a", history("original-a")); undo.saveSceneHistory("b", history("original-b"));
    popup.shareCanvasMemory();
    vi.spyOn(window, "open").mockImplementation(() => ({ closed: false, sessionStorage: storage(), location: { href: "about:blank" }, addEventListener: vi.fn(), close: vi.fn(), focus: vi.fn() }) as unknown as Window);
    const a = await popup.openSceneWindow({ account: "local", bucket, sceneId: "a" });
    const b = await popup.openSceneWindow({ account: "local", bucket, sceneId: "b" });
    expect(a.ok && b.ok).toBe(true); if (!a.ok || !b.ok) throw new Error("open failed");
    const port = (window as unknown as Record<string, { save: (ctx: SceneWindowContext) => Record<string, { entries: unknown[]; handoffId: string }>; load: (memory: Record<string, unknown>, ctx: SceneWindowContext) => void }>).__mvhubCanvasMemory;
    expect(port.save(a.context).sceneHistories.entries).toHaveLength(1);
    expect(port.save(a.context).sceneHistories.handoffId).toBe(a.context.handoffId);
    expect(port.save(b.context).sceneHistories.handoffId).toBe(b.context.handoffId);
    for (const item of [b, a]) port.load({ sceneHistories: { account: "local", handoffId: item.context.handoffId, entries: [[item.context.sceneId, history(`returned-${item.context.sceneId}`)]] } }, item.context);
    expect(undo.takePendingHandoff("a", history("returned-a").lastCommit)?.lastCommit.cards[0].id).toBe("returned-a");
    expect(undo.takePendingHandoff("b", history("returned-b").lastCommit)?.lastCommit.cards[0].id).toBe("returned-b");
    store.resetSceneStoreForTest(); Reflect.deleteProperty(navigator, "locks");
  });
  it("프롬프트 반환은 재읽기 뒤 해당 씬을 볼 때만 적용하고 다른 활성 씬을 바꾸지 않는다", async () => {
    vi.useFakeTimers(); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    Object.defineProperty(navigator, "locks", { configurable: true, value: { request: () => new Promise(() => {}), query: async () => ({ held: [] }) } });
    const store = await import("../src/lib/sceneStore"), popup = await import("../src/lib/popupWindows");
    await claimMain(popup);
    await store.initSceneStore(() => ({ [bucket]: ["a", "b", "c"].map(id => ({ id, name: id, cards: [], edges: [], created_at: 1 })) }), null, () => true);
    popup.shareCanvasMemory(); popup.setCanvasReturnRead(async () => true);
    vi.spyOn(window, "open").mockImplementation(() => {
      let closed = false;
      return { get closed() { return closed; }, sessionStorage: storage(), close: () => { closed = true; }, location: { href: "about:blank" }, addEventListener: vi.fn(),
        __mvhubCanvasMemory: { prepare: async () => true } } as unknown as Window;
    });
    const a = await popup.openSceneWindow({ account: "local", bucket, sceneId: "a" });
    const b = await popup.openSceneWindow({ account: "local", bucket, sceneId: "b" });
    if (!a.ok || !b.ok) throw new Error("open failed");
    const { createElement, act } = await import("react"), { createRoot } = await import("react-dom/client");
    const { useCanvasPromptReturn } = await import("../src/lib/useCanvasPromptReturn");
    const adopt = vi.fn(), setCount = vi.fn(), setVisible = vi.fn();
    const prompt = { current: { shownModel: () => null, canvasDraft: () => "", adoptCanvasPrompt: adopt } };
    function Consumer({ id }: { id: string }) {
      useCanvasPromptReturn({ floating: false, atCanvas: true, sceneId: id, promptVisible: true, batchCount: 1,
        setPromptVisible: setVisible, setBatchCount: setCount, prompt });
      return null;
    }
    const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
    const port = (window as unknown as Record<string, { load: (memory: Record<string, unknown>, ctx: SceneWindowContext) => void;
      save: () => { __sceneCoordinator: { parts: { promptView: { account: string; entries: Array<[string, CanvasHandoff]> } } } } }>).__mvhubCanvasMemory;
    try {
      await act(async () => root.render(createElement(Consumer, { id: "c" })));
      for (const item of [b, a]) port.load({ promptView: view(item.context.sceneId, item.context.sceneId === "a" ? 2 : 3) }, item.context);
      expect(port.save().__sceneCoordinator.parts.promptView).toEqual({ account: "local", entries: [["b", view("b", 3)], ["a", view("a", 2)]] });
      const attachB = popup.requestSceneAttach(b.context);
      await act(async () => { await vi.advanceTimersByTimeAsync(340); }); expect(await attachB).toBe(true);
      expect(adopt).not.toHaveBeenCalled();
      await act(async () => root.render(createElement(Consumer, { id: "b" })));
      expect(adopt).toHaveBeenLastCalledWith({ key: "b:none", draft: "draft-b", model: view("b", 3).prompt });
      const attachA = popup.requestSceneAttach(a.context);
      await act(async () => { await vi.advanceTimersByTimeAsync(340); }); expect(await attachA).toBe(true);
      expect(adopt).toHaveBeenCalledTimes(1);
      await act(async () => root.render(createElement(Consumer, { id: "a" })));
      expect(adopt).toHaveBeenLastCalledWith({ key: "a:none", draft: "draft-a", model: view("a", 2).prompt });
    } finally { await act(async () => root.unmount()); host.remove(); store.resetSceneStoreForTest(); }
  });
});

it.each(["trashedAt", "trashBatch", "trashRoot"])("detached scene windows cannot directly change Trash metadata: %s", async field => {
  const { popup } = await documentFor(context("a"));
  const before = { id: "a", name: "a", cards: [], edges: [], created_at: 1 };
  const after = { ...before, [field]: field === "trashedAt" ? 123 : "a" };
  const changes = { created: [], removed: [], orders: [], buckets: [], changed: [{ target: { account: "local", bucket, sceneId: "a" }, before, after }] };
  expect(popup.allowsSceneChanges(changes, false, false, true)).toBe(false);
});
