// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { graphNotesApi, type GraphNotesData, type GraphNotesPlace, type GraphNotesRead } from "../src/api";
import { HttpError } from "../src/lib/http";
import { setHubFeatures } from "../src/lib/hubFeatures";
import { getAccountNamespace, setAccountScope } from "../src/lib/accountScope";
import { holdUnload, unloadHeld } from "../src/lib/unloadGuard";
import { makeStore } from "../src/lib/storage";
import { normalizeTableCard } from "../src/lib/sceneTable";
import { GraphNotesSession, openGraphNotes } from "../src/components/assets/graph/assetGraphNotes";
import { AssetGraphView, type AssetGraphViewProps } from "../src/components/assets/graph/AssetGraphView";
import { graphCards } from "../src/components/assets/graph/assetGraphModel";
import { isKeyHandled } from "../src/lib/keyHandled";
import { GraphNotesLayer, type GraphNotesHandle } from "../src/components/assets/graph/GraphNotesLayer";

const renders = vi.hoisted(() => ({ notes: 0, tables: new Map<string, number>() }));
vi.mock("../src/components/scene/cards/MemoCard", async original => {
  const real = await original<typeof import("../src/components/scene/cards/MemoCard")>();
  return { MemoCard: (props: React.ComponentProps<typeof real.MemoCard>) => { renders.notes++; return <real.MemoCard {...props} />; } };
});
vi.mock("../src/components/scene/cards/TableCard", async original => {
  const real = await original<typeof import("../src/components/scene/cards/TableCard")>();
  return { TablePlacementPreview: real.TablePlacementPreview, TableCard: (props: React.ComponentProps<typeof real.TableCard>) => {
    renders.tables.set(props.card.id, (renders.tables.get(props.card.id) ?? 0) + 1); return <real.TableCard {...props} />;
  } };
});
vi.mock("../src/components/MediaThumbnail", () => ({ MediaThumbnail: () => null }));

let serial = 0;
const place = (): GraphNotesPlace => ({ workspace_id: "w", project: "P", dir: `folder-${++serial}`, view: "files" });
const data = (text = "초안"): GraphNotesData => ({ v: 1, items: [{ id: "m", kind: "memo", x: 20, y: 30, text, w: 176, h: 176 }] });
const read = (value: GraphNotesData = { v: 1, items: [] }, revision: number | null = null): GraphNotesRead => ({ data: value, revision, restore_generation: "generation-1" });
const deferred = <T,>() => { let resolve!: (value: T) => void, reject!: (error: unknown) => void; const promise = new Promise<T>((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const conflict = (remote: GraphNotesRead) => new HttpError(409, "conflict", JSON.stringify({ code: "revision_conflict", ...remote }));
const unitSessions: string[] = [];
const unit = () => { const key = `unit-${++serial}`; unitSessions.push(key); return new GraphNotesSession(key, "acct:original", place()); };
let host: HTMLDivElement, root: Root, mounted = false;
let remote: Map<string, GraphNotesRead>;
let observers: Array<{ targets: Set<Element>; callback: () => void; disconnected: boolean }>;
const remoteKey = (p: GraphNotesPlace, account: string) => JSON.stringify([account, p]);

beforeEach(() => {
  vi.useFakeTimers(); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  observers = [];
  vi.stubGlobal("ResizeObserver", class {
    entry: typeof observers[number];
    constructor(callback: () => void) { this.entry = { targets: new Set(), callback, disconnected: false }; observers.push(this.entry); }
    observe(element: Element) { this.entry.targets.add(element); }
    disconnect() { this.entry.disconnected = true; }
  });
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => setTimeout(() => fn(performance.now()), 16));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1200);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function(this: HTMLElement) { return parseFloat(this.style.width) || 100; });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function(this: HTMLElement) { return parseFloat(this.style.minHeight) || 44; });
  localStorage.clear(); setAccountScope(null); setHubFeatures([]); remote = new Map(); renders.notes = 0; renders.tables.clear();
  vi.spyOn(graphNotesApi, "get").mockImplementation(async (p, account) => structuredClone(remote.get(remoteKey(p, account)) ?? read()));
  vi.spyOn(graphNotesApi, "put").mockImplementation(async (body, account) => {
    const { workspace_id, project, dir, view } = body, p = { workspace_id, project, dir, view };
    const old = remote.get(remoteKey(p, account)) ?? read();
    if (old.revision !== body.base_revision) throw conflict(old);
    const revision = (old.revision ?? 0) + 1;
    remote.set(remoteKey(p, account), read(structuredClone(body.data), revision)); return { revision };
  });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host); mounted = true;
});
afterEach(async () => {
  if (mounted) await act(async () => root.unmount());
  await act(async () => vi.advanceTimersByTimeAsync(600));
  host.remove(); for (const key of unitSessions.splice(0)) holdUnload(`캔버스:${key}`, false);
  vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); setHubFeatures([]);
});
const tick = async (ms = 500) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const q = (selector: string) => { const element = host.querySelector<HTMLElement>(selector); expect(element, selector).not.toBeNull(); return element!; };
const mouse = async (element: EventTarget, type: string, init: MouseEventInit = {}) => {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, buttons: 1, clientX: 350, clientY: 250, ...init });
  await act(async () => { element.dispatchEvent(event); }); return event;
};
const click = async (element: HTMLElement) => act(async () => element.click());
const tool = (title: string) => q(`.scene-tool-rail [title="${title}"]`);
const type = async (element: HTMLTextAreaElement, text: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(element, text);
  element.dispatchEvent(new Event("input", { bubbles: true }));
});
const key = async (target: EventTarget, key: string, extra: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...extra });
  await act(async () => { target.dispatchEvent(event); }); return event;
};
const show = async (p = place(), patch: Partial<AssetGraphViewProps> = {}) => {
  const props: AssetGraphViewProps = { project: p.project, place: JSON.stringify(p), notesPlace: p, store: makeStore("notes-test."),
    centerLabel: "P", dirSegments: [p.dir], cards: graphCards(false, [], [], [{ path: "a.png", name: "a.png", type: "image" }]),
    meta: {}, scale: 1, fit: "cover", tagResetSignal: 0, onEnter: vi.fn(), onPreview: vi.fn(), onSetTags: vi.fn(), onAddTags: vi.fn(), onRemoveTags: vi.fn(), ...patch };
  await act(async () => root.render(<AssetGraphView key={`${getAccountNamespace()}:${JSON.stringify(p)}`} {...props} />)); return props;
};
// 표는 누르면 3×3 미리보기, 한 번 더 누르면 만든다(Jay 12-10 시안 v5)
const add = async (title: string) => {
  await click(tool(title)); await mouse(q(".agv"), "pointerdown");
  if (title === "표 놓기") { await mouse(window, "mouseup"); await mouse(window, "pointerup"); await mouse(q(".agv"), "pointerdown"); }
};

describe("노트 상태·그리기·측정 회귀", () => {
  beforeEach(() => setHubFeatures(["asset_graph_notes_v1"]));
  it("undo_removed_table_releases_graph_shortcuts", async () => {
    const props = await show(); await add("표 놓기"); await click(q('[role="cell"]'));
    await click(tool("되돌리기 (Ctrl+Z)")); expect(host.querySelector('[role="table"]')).toBeNull();
    q(".agv").focus(); await key(q(".agv"), "u"); expect(props.onEnter).toHaveBeenCalledWith("");
    await key(q(".agv"), "a", { ctrlKey: true }); expect(q('[data-graph-card]').classList.contains("sel")).toBe(true);
    expect((await key(q(".agv"), "z", { ctrlKey: true })).defaultPrevented).toBe(false);
    await click(tool("다시 (Ctrl+Shift+Z)")); expect(q('[role="table"]')).toBeTruthy();
  });
  it("removed_note_cleanup_preserves_live_selection", async () => {
    const ref = createRef<GraphNotesHandle>(), onChange = vi.fn(), onBreakChain = vi.fn(), session = unit();
    const memo = data().items[0], table = normalizeTableCard({ id: "t", kind: "table", x: 300, y: 0 });
    const props = { session, disabled: false, reset: 0, tool: "select" as const, drawSettings: { tool: "pen" as const, width: 2 as const, color: "#ffffff" },
      memoColor: "#ffffff", onTool: vi.fn(), onChange, onSelect: vi.fn(), onBounds: vi.fn(), onBreakChain, isGraphKey: () => true,
      toWorld: (x: number, y: number) => ({ x, y }), zoom: () => 1, board: { current: host },
      camera: { subscribe: () => () => {}, getSnapshot: () => ({ x: 0, y: 0, z: 1 }) }, grouped: () => false };
    const render = (items: GraphNotesData["items"]) => act(async () => root.render(<div className="agv"><GraphNotesLayer ref={ref} data={{ v: 1, items }} {...props} /></div>));
    await render([memo, table]); await act(async () => ref.current!.pick({ x0: -1, y0: -1, x1: 1000, y1: 1000 }, false));
    onChange.mockClear(); onBreakChain.mockClear(); await render([memo]);
    expect(ref.current!.selection()).toEqual([memo.id]); expect(onChange).not.toHaveBeenCalled(); expect(onBreakChain).not.toHaveBeenCalled();
    await mouse(q('.scene-memonode'), "dblclick"); expect(ref.current!.blocksKeys()).toBe(true);
    await render([]); expect(ref.current!.blocksKeys()).toBe(false); expect(ref.current!.selection()).toEqual([]);
    expect(onChange).not.toHaveBeenCalled();
  });
  it("escape_discards_pen_before_tool_change", async () => {
    await show(); await click(tool("그리기")); await mouse(q(".agv"), "pointerdown");
    await mouse(window, "mousemove", { clientX: 420, clientY: 290 }); await tick(16);
    expect(q('.agv-note-drawing path').getAttribute("d")).toBeTruthy();
    await key(document.body, "Escape"); await mouse(window, "mouseup", { clientX: 440, clientY: 300 }); await tick();
    expect(q('.agv-note-drawing path').getAttribute("d")).toBeNull(); expect(host.querySelector('[data-graph-note]')).toBeNull();
    expect(graphNotesApi.put).not.toHaveBeenCalled(); expect((await key(q(".agv"), "z", { ctrlKey: true })).defaultPrevented).toBe(false);
  });
  it("escape_restores_eraser_preview_without_history", async () => {
    await show(); await click(tool("그리기")); await mouse(q(".agv"), "pointerdown");
    await mouse(window, "mouseup", { clientX: 440, clientY: 300 }); await tick();
    const line = q('[data-graph-note]'), before = line.style.opacity; vi.mocked(graphNotesApi.put).mockClear();
    await click(tool("그리기")); await click(q('[aria-label="지우개"]')); await mouse(q(".agv"), "pointerdown");
    expect(line.style.opacity).toBe("0.2"); await key(document.body, "Escape");
    expect(line.style.opacity).toBe(before); await mouse(window, "mouseup", { clientX: 440, clientY: 300 }); await tick();
    expect(q('[data-graph-note]')).toBe(line); expect(graphNotesApi.put).not.toHaveBeenCalled();
    await click(tool("되돌리기 (Ctrl+Z)")); expect(host.querySelector('[data-graph-note]')).toBeNull();
  });
  it("memo_edit_does_not_render_unrelated_tables", async () => {
    const p = place(); remote.set(remoteKey(p, "local"), read({ v: 1, items: [data().items[0],
      normalizeTableCard({ id: "t", kind: "table", x: 300, y: 0 }), normalizeTableCard({ id: "u", kind: "table", x: 700, y: 0 })] }));
    await show(p); await mouse(q('.scene-memonode'), "dblclick");
    const before = new Map(renders.tables), observed = observers.length;
    await type(q("textarea") as HTMLTextAreaElement, "one letter");
    expect(renders.tables).toEqual(before); expect(observers).toHaveLength(observed);
  });
  it("note_observer_tracks_membership_and_real_size_changes", async () => {
    const ref = createRef<GraphNotesHandle>(), session = unit(), onBounds = vi.fn();
    const props = { session, disabled: false, reset: 0, tool: "select" as const, drawSettings: { tool: "pen" as const, width: 2 as const, color: "#ffffff" },
      memoColor: "#ffffff", onTool: vi.fn(), onChange: vi.fn(), onSelect: vi.fn(), onBounds, onBreakChain: vi.fn(), isGraphKey: () => true,
      toWorld: (x: number, y: number) => ({ x, y }), zoom: () => 1, board: { current: host },
      camera: { subscribe: () => () => {}, getSnapshot: () => ({ x: 0, y: 0, z: 1 }) }, grouped: () => false };
    const render = (items: GraphNotesData["items"], current = session) => act(async () => root.render(<div className="agv"><GraphNotesLayer ref={ref} data={{ v: 1, items }} {...props} session={current} /></div>));
    const active = () => observers.filter(o => !o.disconnected && [...o.targets].some(el => el.hasAttribute("data-graph-note"))).at(-1)!;
    const memo = data().items[0]; await render([memo]);
    const observer = active(), node = q('[data-graph-note]'); onBounds.mockClear();
    await render([{ ...memo, text: "changed" }]); expect(active()).toBe(observer); expect(onBounds).not.toHaveBeenCalled();
    node.style.width = "230px"; await act(async () => observer.callback());
    expect(onBounds).toHaveBeenCalledWith([{ id: memo.id, w: 230, h: memo.h }]);
    onBounds.mockClear(); await act(async () => observer.callback()); expect(onBounds).not.toHaveBeenCalled();
    await render([memo, { ...memo, id: "second" }]); expect(observer.disconnected).toBe(true); expect(active().targets.size).toBe(2);
    await render([memo]); expect(active().targets.size).toBe(1);
    const beforeSwitch = active(); await render([memo], unit()); expect(beforeSwitch.disconnected).toBe(true); expect(active().targets.size).toBe(1);
  });
});

describe("노트 세션 보관 한도", () => {
  it("evicts_oldest_clean_sessions_after_thirty_folders", async () => {
    const opened = [];
    for (let i = 0; i < 30; i++) { const p = place(), session = openGraphNotes("lru", p); await session.load(); opened.push({ p, session }); }
    expect(openGraphNotes("lru", opened[10].p)).toBe(opened[10].session);
    const first = openGraphNotes("lru", opened[0].p); expect(first).not.toBe(opened[0].session);
    const count = vi.mocked(graphNotesApi.get).mock.calls.length; await first.load(); expect(graphNotesApi.get).toHaveBeenCalledTimes(count + 1);
    expect(opened.slice(0, 10).filter(({ p, session }) => openGraphNotes("lru", p) === session)).toHaveLength(0);
  });
  it("keeps_dirty_saving_loading_conflicted_and_mounted_sessions", async () => {
    const opened = [];
    for (let i = 0; i < 7; i++) { const p = place(), session = openGraphNotes("protected", p); await session.load(); opened.push({ p, session }); }
    const [dirty, saving, loading, conflicted, mounted, corrupt, overLimit] = opened.map(item => item.session);
    dirty.edit(data("dirty")); const put = deferred<{ revision: number }>(), get = deferred<GraphNotesRead>();
    vi.mocked(graphNotesApi.put).mockReturnValueOnce(put.promise); saving.edit(data("saving")); const flushing = saving.flush();
    vi.mocked(graphNotesApi.get).mockReturnValueOnce(get.promise); const fetching = loading.load();
    vi.mocked(graphNotesApi.put).mockRejectedValueOnce(conflict(read(data("remote"), 9))); conflicted.edit(data("conflict")); await conflicted.flush();
    const unmount = mounted.subscribe(() => {});
    vi.mocked(graphNotesApi.get).mockResolvedValueOnce({ ...read(), corrupt: true }); await corrupt.load();
    vi.mocked(graphNotesApi.get).mockResolvedValueOnce({ ...read(), over_limit: true }); await overLimit.load();
    try {
      for (let i = 0; i < 30; i++) await openGraphNotes("protected", place()).load();
      for (const { p, session } of opened) expect(openGraphNotes("protected", p)).toBe(session);
    } finally { put.resolve({ revision: 1 }); get.resolve(read()); await flushing; await fetching; unmount(); await dirty.flush(); }
  });
  it("prunes_after_background_save_finishes", async () => {
    const p = place(), old = openGraphNotes("saved-lru", p); await old.load(); old.edit(data());
    const pending = deferred<{ revision: number }>(); vi.mocked(graphNotesApi.put).mockReturnValueOnce(pending.promise); const saving = old.flush();
    try { for (let i = 0; i < 20; i++) await openGraphNotes("saved-lru", place()).load(); }
    finally { pending.resolve({ revision: 1 }); await saving; }
    expect(old.snapshot().dirty).toBe(false); expect(openGraphNotes("saved-lru", p)).not.toBe(old);
  });
});

describe("저장 세션", () => {
  it("GET·PUT·keepalive 헤더는 세션을 연 계정이며 복구 세대도 초안 값", async () => {
    vi.mocked(graphNotesApi.get).mockRestore(); vi.mocked(graphNotesApi.put).mockRestore();
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify(read()), { status: 200 }))
      .mockImplementation(async () => new Response(JSON.stringify({ revision: 1 }), { status: 200 })); vi.stubGlobal("fetch", fetcher);
    const session = unit(); await session.load(); setAccountScope("other"); session.edit(data()); await session.flush(); session.edit(data("close")); session.close(); await Promise.resolve();
    expect(fetcher).toHaveBeenCalledTimes(3);
    for (const [, init] of fetcher.mock.calls) expect(init.headers["X-MVHub-Expect-Account"]).toBe("acct:original");
    expect(fetcher.mock.calls[1][1].keepalive).toBe(false);
    const init = fetcher.mock.calls[2][1]; expect(init.keepalive).toBe(true); expect(JSON.parse(init.body).restore_generation).toBe("generation-1");
  });
  it("500ms 대기·한 번에 하나·저장 중 바뀐 초안을 다음 revision으로 이어 보냄", async () => {
    const session = unit(), pending = deferred<{ revision: number }>(); await session.load();
    vi.mocked(graphNotesApi.put).mockImplementationOnce(() => pending.promise).mockResolvedValue({ revision: 2 });
    session.edit(data("one")); await tick(499); expect(graphNotesApi.put).not.toHaveBeenCalled(); await tick(1);
    session.edit(data("two")); await tick(); expect(graphNotesApi.put).toHaveBeenCalledTimes(1);
    pending.resolve({ revision: 1 }); await tick(0);
    expect(graphNotesApi.put).toHaveBeenCalledTimes(2); expect(vi.mocked(graphNotesApi.put).mock.calls[1][0]).toMatchObject({ base_revision: 1, data: data("two") });
    expect(session.snapshot().dirty).toBe(false);
  });
  it("A→B→A는 같은 초안을 잇고 계정·공간·프로젝트·폴더·보기는 분리", async () => {
    const p = place(), session = openGraphNotes("local", p); await session.load(); session.edit(data());
    const before = vi.mocked(graphNotesApi.get).mock.calls.length;
    for (const field of ["workspace_id", "project", "dir", "view"] as const) expect(openGraphNotes("local", { ...p, [field]: field === "view" ? "folders" : "different" })).not.toBe(session);
    expect(openGraphNotes("acct:other", p)).not.toBe(session);
    const back = openGraphNotes("local", p); await back.load(); expect(back).toBe(session); expect(back.snapshot().data).toEqual(data());
    expect(graphNotesApi.get).toHaveBeenCalledTimes(before); await tick();
  });
  it("늦은 GET은 새 초안을 덮지 않으며 깨끗한 재진입은 서버 판을 읽음", async () => {
    const session = unit(); await session.load(); const pending = deferred<GraphNotesRead>();
    vi.mocked(graphNotesApi.get).mockReturnValueOnce(pending.promise); const loading = session.load();
    session.edit(data()); pending.resolve(read(data("old"), 7)); await loading; expect(session.snapshot().data).toEqual(data()); await tick();
    vi.mocked(graphNotesApi.get).mockResolvedValueOnce(read(data("remote"), 9)); await session.load(); expect(session.snapshot().data).toEqual(data("remote"));
  });
  it("편집·저장까지 끝난 뒤 도착한 이전 GET도 저장된 새 판을 덮지 않음", async () => {
    const session = unit(); await session.load(); const pending = deferred<GraphNotesRead>();
    vi.mocked(graphNotesApi.get).mockReturnValueOnce(pending.promise); const loading = session.load();
    session.edit(data("saved")); await tick(); expect(session.snapshot().dirty).toBe(false);
    pending.resolve(read(data("old"), null)); await loading; expect(session.snapshot().data).toEqual(data("saved"));
    session.edit(data("next")); await tick(); expect(vi.mocked(graphNotesApi.put).mock.calls[1][0].base_revision).toBe(1);
  });
  it("서로 다른 판·계정의 늦은 PUT은 원래 세션에만 적용", async () => {
    const a = unit(), b = unit(), pending = deferred<{ revision: number }>(); await a.load(); await b.load();
    vi.mocked(graphNotesApi.put).mockImplementationOnce(() => pending.promise); a.edit(data("a")); await tick();
    b.edit(data("b")); await tick(); pending.resolve({ revision: 11 }); await tick(0);
    expect(a.snapshot().data).toEqual(data("a")); expect(b.snapshot().data).toEqual(data("b"));
    a.edit(data("a2")); vi.mocked(graphNotesApi.put).mockResolvedValueOnce({ revision: 12 }); await tick();
    expect(vi.mocked(graphNotesApi.put).mock.calls.at(-1)?.[0].base_revision).toBe(11);
  });
  it("준비된 세션의 재조회 실패 후 [다시]는 GET 한 번으로 새 판을 읽는다", async () => {
    const session = unit(); await session.load();
    vi.mocked(graphNotesApi.get).mockRejectedValueOnce(new Error("offline"));
    await session.load();
    expect(session.snapshot()).toMatchObject({ ready: true, dirty: false, error: "network" });
    vi.mocked(graphNotesApi.get).mockResolvedValueOnce(read(data("remote"), 2));
    session.retry(); await tick(0);
    expect(graphNotesApi.get).toHaveBeenCalledTimes(3);
    expect(graphNotesApi.put).not.toHaveBeenCalled();
    expect(session.snapshot()).toMatchObject({ data: data("remote"), error: null });
  });
  it("실패 후 추가 편집도 [다시]에 함께 저장", async () => {
    const session = unit(); await session.load(); vi.mocked(graphNotesApi.put).mockRejectedValueOnce(new Error("offline"));
    session.edit(data("first")); await tick(); expect(session.snapshot().error).toBe("network"); session.edit(data("last")); await tick();
    expect(graphNotesApi.put).toHaveBeenCalledTimes(1); session.retry(); await tick(0);
    expect(vi.mocked(graphNotesApi.put).mock.calls[1][0].data).toEqual(data("last")); expect(session.snapshot().dirty).toBe(false);
  });
  it.each(["overwrite", "reload"] as const)("409는 초안 보존 후 사용자 선택 %s", async action => {
    const session = unit(); await session.load(); const remote = read(data("other"), 4);
    vi.mocked(graphNotesApi.put).mockRejectedValueOnce(conflict(remote)).mockResolvedValue({ revision: 5 });
    session.edit(data("mine")); await tick(); expect(session.snapshot()).toMatchObject({ data: data("mine"), error: "revision", dirty: true });
    await tick(2000); expect(graphNotesApi.put).toHaveBeenCalledTimes(1); const reset = session.snapshot().reset;
    session[action](); await tick(0);
    if (action === "overwrite") expect(vi.mocked(graphNotesApi.put).mock.calls[1][0]).toMatchObject({ base_revision: 4, data: data("mine") });
    else { expect(session.snapshot().data).toEqual(data("other")); expect(session.snapshot().reset).toBe(reset + 1); }
    expect(session.snapshot().dirty).toBe(false);
  });
  it.each(["account_changed", "restore_generation_changed", "restore_generation_missing"])("%s 자동 재전송 없음", async code => {
    const session = unit(); await session.load(); vi.mocked(graphNotesApi.put).mockRejectedValueOnce(new HttpError(409, code, code));
    session.edit(data()); await tick(); session.retry(); session.close(); await tick(2000);
    expect(graphNotesApi.put).toHaveBeenCalledTimes(1); expect(session.snapshot().dirty).toBe(true);
  });
  it("손상 판은 빈 판으로 저장하지 않고 상한 초과 판은 전부 보존", async () => {
    const session = unit(); vi.mocked(graphNotesApi.get).mockResolvedValueOnce({ revision: 3, restore_generation: "generation-1", corrupt: true });
    await session.load(); session.edit(data()); await tick(); expect(graphNotesApi.put).not.toHaveBeenCalled();
    const big = { v: 1 as const, items: Array.from({ length: 501 }, (_, i) => ({ ...data().items[0], id: String(i) })) };
    const other = unit(); vi.mocked(graphNotesApi.get).mockResolvedValueOnce({ ...read(big, 3), over_limit: true }); await other.load();
    expect(other.snapshot().data.items).toHaveLength(501); expect(other.snapshot().overLimit).toBe(true);
  });
  it("못 보냄·보내는 중은 닫기 경고, 진행 중 keepalive 없음", async () => {
    const session = unit(), pending = deferred<{ revision: number }>(); await session.load();
    vi.mocked(graphNotesApi.put).mockReturnValueOnce(pending.promise); session.edit(data());
    expect(unloadHeld()).toBe(true); await tick();
    const event = new Event("beforeunload", { cancelable: true }) as BeforeUnloadEvent; session.close(event);
    expect(event.defaultPrevented).toBe(true); expect(graphNotesApi.put).toHaveBeenCalledTimes(1);
    pending.resolve({ revision: 1 }); await tick(0); expect(session.snapshot().saving).toBe(false);
  });
  it("64KiB 초과로 닫기를 취소해도 원래 500ms 시점에 일반 PUT을 한 번 보낸다", async () => {
    const session = unit(); await session.load();
    session.edit(data("한".repeat(30000))); await tick(300);
    const event = new Event("beforeunload", { cancelable: true }) as BeforeUnloadEvent;
    session.close(event); expect(event.defaultPrevented).toBe(true);
    await tick(199); expect(graphNotesApi.put).not.toHaveBeenCalled();
    await tick(1); expect(graphNotesApi.put).toHaveBeenCalledTimes(1);
    expect(vi.mocked(graphNotesApi.put).mock.calls[0][2]).toBe(false);
    expect(session.snapshot().dirty).toBe(false);
  });
  it("keepalive 도중 편집한 초안의 저장 예약은 하나만 남는다", async () => {
    const session = unit(), pending = deferred<{ revision: number }>(); await session.load();
    vi.mocked(graphNotesApi.put).mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ revision: 2 });
    session.edit(data()); session.close();
    session.edit(data("next")); await tick(200);
    pending.resolve({ revision: 1 }); await tick(0);
    expect(vi.getTimerCount()).toBe(1);
    await tick(300);
    expect(graphNotesApi.put).toHaveBeenCalledTimes(2);
    expect(graphNotesApi.put).toHaveBeenLastCalledWith(expect.objectContaining({ data: data("next"), base_revision: 1 }), session.account, false);
  });
  it("64KiB 초과도 경고하며 keepalive는 작은 본문만 한 번", async () => {
    const large = unit(); await large.load(); large.edit(data("한".repeat(30000)));
    const event = new Event("beforeunload", { cancelable: true }) as BeforeUnloadEvent; large.close(event);
    expect(event.defaultPrevented).toBe(true); expect(graphNotesApi.put).not.toHaveBeenCalled();
    const small = unit(); await small.load(); small.edit(data()); small.close(); small.close(); await tick(0);
    expect(graphNotesApi.put).toHaveBeenCalledTimes(1); expect(vi.mocked(graphNotesApi.put).mock.calls[0][2]).toBe(true);
    small.edit(data("next")); small.close(); await tick(0);
    expect(graphNotesApi.put).toHaveBeenCalledTimes(2);
    expect(graphNotesApi.put).toHaveBeenLastCalledWith(expect.objectContaining({ data: data("next") }), small.account, true);
  });
});

describe("그래프 노트 화면", () => {
  beforeEach(() => setHubFeatures(["asset_graph_notes_v1"]));
  it("표 칸·줄 삭제 뒤 Undo/Redo는 복원·저장하고 기본 키는 통과", async () => {
    const p = place(), table = normalizeTableCard({ id: "t", kind: "table", x: 0, y: 0 }); table.table.cells[0][0] = "글";
    remote.set(remoteKey(p, "local"), read({ v: 1, items: [table] }, 1)); await show(p);
    await click(q('[role="cell"]')); await key(document.body, "Delete");
    await key(document.body, "z", { ctrlKey: true }); expect(q('[role="cell"]').textContent).toContain("글"); await tick();
    expect(remote.get(remoteKey(p, "local"))?.data?.items[0].table?.cells[0][0]).toBe("글");
    await key(q(".agv"), "z", { ctrlKey: true, shiftKey: true }); expect(q('[role="cell"]').textContent).not.toContain("글");
    await key(q(".agv"), "z", { ctrlKey: true }); await key(q(".agv"), "y", { ctrlKey: true }); expect(q('[role="cell"]').textContent).not.toContain("글");
    await mouse(q('[aria-label="1줄 잡기"]'), "mousedown"); await mouse(window, "mouseup"); await key(document.body, "Delete");
    expect(host.querySelectorAll('[role="row"]')).toHaveLength(2); await key(q(".agv"), "z", { ctrlKey: true });
    expect(host.querySelectorAll('[role="row"]')).toHaveLength(3); await tick();
    expect(remote.get(remoteKey(p, "local"))?.data?.items[0].table?.rows).toHaveLength(3);
    for (const letter of ["F5", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Tab"]) {
      const event = await key(q(".agv"), letter); expect(event.defaultPrevented, letter).toBe(false); expect(isKeyHandled(event), letter).toBe(false);
    }
    for (const letter of ["H", "A"]) { const event = await key(q(".agv"), letter); expect(event.defaultPrevented).toBe(true); }
    expect(q(".agv").classList.contains("agv-align")).toBe(false);
  });
  it.each(["메모 놓기", "제목(Head) 놓기"])("%s 편집을 끝내고 다시 쓰면 되돌리기 두 칸", async title => {
    await show(); await add(title); await type(q("textarea") as HTMLTextAreaElement, "첫 편집");
    await act(async () => (q("textarea") as HTMLTextAreaElement).blur());
    await mouse(q(title === "메모 놓기" ? ".scene-memonode" : ".scene-headnode-text"), "dblclick");
    await type(q("textarea") as HTMLTextAreaElement, "둘째 편집"); await act(async () => (q("textarea") as HTMLTextAreaElement).blur());
    await click(tool("되돌리기 (Ctrl+Z)")); expect(q('[data-graph-note]').textContent).toContain("첫 편집");
    await click(tool("되돌리기 (Ctrl+Z)")); expect(q('[data-graph-note]').textContent).not.toContain("첫 편집");
  });
  it("되돌린 뒤 같은 노트에 새 글을 쓰면 옛 redo를 비움", async () => {
    await show(); await add("메모 놓기"); await type(q("textarea") as HTMLTextAreaElement, "옛 글");
    await click(tool("되돌리기 (Ctrl+Z)")); await type(q("textarea") as HTMLTextAreaElement, "새 글");
    await click(tool("다시 (Ctrl+Shift+Z)")); expect((q("textarea") as HTMLTextAreaElement).value).toBe("새 글");
    await click(tool("되돌리기 (Ctrl+Z)")); expect((q("textarea") as HTMLTextAreaElement).value).toBe("");
    // A still-composing value is committed by the redo button before history is read.
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(q("textarea"), "조합 새 글");
    await click(tool("다시 (Ctrl+Shift+Z)")); expect((q("textarea") as HTMLTextAreaElement).value).toBe("조합 새 글");
  });
  it.each([
    [400, "graph_notes_limit_exceeded"],
    [400, JSON.stringify({ code: "graph_notes_limit_exceeded" })],
    [413, "업로드 요청 전체가 너무 큽니다"],
  ])("저장 한도 %s/%s는 초안·안내만 남기고 줄인 편집을 저장", async (status, detail) => {
    const p = place(); await show(p); await add("메모 놓기"); await type(q("textarea") as HTMLTextAreaElement, "큰 초안");
    vi.mocked(graphNotesApi.put).mockRejectedValueOnce(new HttpError(Number(status), String(detail), String(detail)));
    await tick(); expect(q('[role="status"]').textContent).toContain("저장 한도"); expect(host.querySelector('[role="status"] button')).toBeNull();
    expect((q("textarea") as HTMLTextAreaElement).value).toBe("큰 초안");
    await tick(2000); await act(async () => window.dispatchEvent(new Event("beforeunload", { cancelable: true })));
    expect(graphNotesApi.put).toHaveBeenCalledTimes(1);
    await type(q("textarea") as HTMLTextAreaElement, "작음"); await tick();
    expect(remote.get(remoteKey(p, "local"))?.data?.items[0].text).toBe("작음"); expect(host.querySelector('[role="status"]')).toBeNull();
  });
  it.each(["메모 놓기", "그리기"])("%s 막대·색 설정 pointerdown은 카드 고름을 유지", async title => {
    await show(); await mouse(q('[data-graph-card]'), "pointerdown"); await mouse(q('.agv'), "pointerup");
    const card = q('[data-graph-card]'); expect(card.classList.contains("sel")).toBe(true);
    await mouse(tool(title), "pointerdown"); await click(tool(title)); expect(card.classList.contains("sel")).toBe(true);
    const palette = q(title === "메모 놓기" ? ".scene-memo-palette" : ".scene-draw-palette");
    await mouse(palette, "pointerdown"); await mouse(palette.querySelector("button")!, "pointerdown");
    expect(card.classList.contains("sel")).toBe(true); expect(host.querySelector(".agv-marquee")).toBeNull();
  });
  it.each(["network", "revision"])("판을 떠난 동안의 %s 실패는 돌아오면 안내", async kind => {
    const p = place(), pending = deferred<{ revision: number }>(); await show(p); await add("메모 놓기"); await type(q("textarea") as HTMLTextAreaElement, "보관 초안");
    vi.mocked(graphNotesApi.put).mockReturnValueOnce(pending.promise); await tick(); await show(place());
    await act(async () => pending.reject(kind === "network" ? new Error("offline") : conflict(read(data("other"), 5))));
    expect(host.querySelector('[role="status"]')).toBeNull(); await show(p);
    expect(q('[data-graph-note]').textContent).toContain("보관 초안");
    expect(q('[role="status"]').textContent).toContain(kind === "network" ? "저장하지 못했습니다" : "다른 창에서");
    if (kind === "network") await click(q('[role="status"] button'));
    else await click([...q('[role="status"]').querySelectorAll("button")].find(button => button.textContent === "다른 창 것 불러오기")!);
    await tick();
  });
  it("표식 없으면 네 단추, 첫 수신까지 여덟 단추 중 노트만 잠금", async () => {
    setHubFeatures([]); await show(); expect(q(".scene-tool-rail").querySelectorAll("button")).toHaveLength(4); expect(graphNotesApi.get).not.toHaveBeenCalled();
    const pending = deferred<GraphNotesRead>(); vi.mocked(graphNotesApi.get).mockReturnValueOnce(pending.promise);
    await act(async () => setHubFeatures(["asset_graph_notes_v1"]));
    expect(q(".scene-tool-rail").querySelectorAll("button")).toHaveLength(8); expect((tool("메모 놓기") as HTMLButtonElement).disabled).toBe(true);
    await act(async () => pending.resolve(read())); expect((tool("메모 놓기") as HTMLButtonElement).disabled).toBe(false);
  });
  it.each(["메모 놓기", "제목(Head) 놓기"])("%s 만들기·한글 초안·떠나기·왕복·글 편집 한 칸 되돌리기", async title => {
    const p = place(); await show(p); await add(title);
    const input = q("textarea") as HTMLTextAreaElement; await type(input, "첫"); await tick(1500); await type(input, "마지막 한글");
    await act(async () => input.blur()); await click(tool("되돌리기 (Ctrl+Z)")); expect(q("[data-graph-note]").textContent).not.toContain("마지막 한글");
    await click(tool("다시 (Ctrl+Shift+Z)")); expect(q("[data-graph-note]").textContent).toContain("마지막 한글");
    await show(place()); await tick(); await show(p); expect(q("[data-graph-note]").textContent).toContain("마지막 한글");
  });
  it("첫 GET은 수신 전 조절판의 되돌리기 기록을 비움", async () => {
    const pending = deferred<GraphNotesRead>(); vi.mocked(graphNotesApi.get).mockReturnValueOnce(pending.promise); await show();
    await click(q('[aria-label="파일명 표시"]')); await act(async () => pending.resolve(read(data(), 2)));
    await click(tool("되돌리기 (Ctrl+Z)")); expect(q("[data-graph-note]").textContent).toContain("초안"); expect(graphNotesApi.put).not.toHaveBeenCalled();
  });
  it.each(["Delete", "Backspace"])("선택한 노트 %s는 BODY에서도 처리 표시·상위 폴더 차단", async letter => {
    await show(); await add("메모 놓기"); await act(async () => (q("textarea") as HTMLTextAreaElement).blur());
    const event = await key(document.body, letter); expect(event.defaultPrevented).toBe(true); expect(isKeyHandled(event)).toBe(true);
    expect(host.querySelector("[data-graph-note]")).toBeNull();
    const next = await key(document.body, "Backspace"); expect(next.defaultPrevented).toBe(false); expect(isKeyHandled(next)).toBe(false);
  });
  it("입력·크기 손잡이 pointerdown은 판 선택·초점 이동을 시작하지 않음", async () => {
    await show(); await add("메모 놓기"); const input = q("textarea");
    await mouse(input, "pointerdown"); expect(document.activeElement).toBe(input); expect(host.querySelector(".agv-marquee")).toBeNull();
    await mouse(q(".scene-resize"), "pointerdown"); expect(document.activeElement).toBe(input); expect(host.querySelector(".agv-marquee")).toBeNull();
  });
  it("글쓰기·한글 조합 중 그래프 글자 키·Ctrl+A가 안 먹음", async () => {
    const props = await show(); await add("메모 놓기");
    for (const letter of ["A", "H", "I", "U", "R", "G", "B", "D", "S", "C", "#"]) await key(q("textarea"), letter, { isComposing: true });
    await key(q("textarea"), "a", { ctrlKey: true }); expect(props.onEnter).not.toHaveBeenCalled(); expect(props.onPreview).not.toHaveBeenCalled();
    expect(q("textarea")).toBe(document.activeElement);
  });
  it("메모 이동·크기 변경·저장·맞추기 범위", async () => {
    const p = place(); await show(p); await add("메모 놓기"); await act(async () => (q("textarea") as HTMLTextAreaElement).blur());
    const note = q("[data-graph-note]"), startX = parseFloat(note.style.left);
    await mouse(note, "mousedown"); await mouse(window, "mousemove", { clientX: 850, clientY: 350 }); await mouse(window, "mouseup", { clientX: 850, clientY: 350 });
    expect(parseFloat(note.style.left)).toBeGreaterThan(startX);
    await mouse(q(".scene-resize"), "mousedown"); await mouse(window, "mouseup", { clientX: 450, clientY: 350 }); expect(parseFloat(note.style.width)).toBeGreaterThan(176);
    await click(q('[title="화면에 맞추기"]')); const transform = q(".agv-world").style.transform;
    expect(transform).not.toContain("NaN"); await tick(); await show(place()); await show(p);
    expect(parseFloat(q("[data-graph-note]").style.width)).toBeGreaterThan(176);
  });
  it("펜 굵기·색과 지우개는 캔버스 그리기 경로 사용", async () => {
    await show(); await click(tool("그리기")); await click(q('[aria-label="굵게"]'));
    // 실제 크롬은 pointerdown 을 막으면 mousemove·mouseup 을 안 보낸다(12-04 실측) — 막는 것은 같은 누름의 mousedown
    expect((await mouse(q(".agv"), "pointerdown")).defaultPrevented).toBe(false);
    expect(host.querySelector(".scene-draw-palette")).toBeNull(); expect(tool("그리기").getAttribute("aria-pressed")).toBe("true"); // 누르는 순간 옵션 줄만 숨는다
    expect((await mouse(q(".agv"), "mousedown")).defaultPrevented).toBe(true);
    await mouse(window, "mousemove", { clientX: 420, clientY: 290 }); await mouse(window, "mouseup", { clientX: 440, clientY: 300 });
    await mouse(window, "pointerup"); expect((await mouse(q(".agv"), "mousedown")).defaultPrevented).toBe(false);
    expect(q(".scene-stroke-svg path").getAttribute("stroke-width")).toBe("6"); expect(q(".scene-stroke-svg path").getAttribute("stroke")).toBe("#ffffff");
    await click(tool("그리기")); await click(q('[aria-label="지우개"]')); expect(host.querySelector(".scene-draw-palette")).not.toBeNull();
    await mouse(q(".agv"), "pointerdown"); expect(host.querySelector(".scene-draw-palette")).toBeNull(); await mouse(window, "mouseup", { clientX: 440, clientY: 300 });
    expect(host.querySelector(".scene-stroke-svg")).toBeNull();
  });
  it("펜 선 = 화면 10px 잡는 띠로 고름·캔버스 선 막대(굵게·잠금·삭제)·Delete 로 지움", async () => {
    const p = place(), line = (id: string, x: number) => ({ id, kind: "stroke" as const, x, y: 300, w: 40, h: 20, color: "#ff0000", stroke: { points: [0, 0, 40, 20], width: 2 as const } });
    remote.set(remoteKey(p, "local"), read({ v: 1, items: [line("s", 400), line("t", 500)] }, 1));
    await show(p);
    // 잡는 띠 굵기 = 10 / 배율(캔버스 DrawOverlay 와 같음) — 없으면 SVG 기본 1px 이라 못 잡았다
    const z = Number(q(".agv-world").style.transform.match(/scale\(([^)]+)\)/)![1]);
    expect(q(".agv-notes").style.getPropertyValue("--agv-stroke-hit")).toBe(`${10 / z}px`);
    const css = readFileSync(new NodeURL("../src/styles/asset-graph.css", import.meta.url), "utf8");
    expect(css).toContain(".agv-notes .scene-stroke-hit { stroke-width: max(var(--scene-stroke-width), var(--agv-stroke-hit, 10px)); }");
    const hit = (id: string) => q(`[data-graph-note="${id}"] .scene-stroke-hit`);
    const press = async (id: string) => { await mouse(hit(id), "pointerdown"); await mouse(hit(id), "mousedown"); await mouse(window, "mouseup"); };
    await press("s");
    expect(q('[data-graph-note="s"]').classList.contains("sel")).toBe(true); q(".agv > .agv-note-toolbar .scene-stroke-toolbar");
    const item = (id: string) => remote.get(remoteKey(p, "local"))?.data?.items.find(note => note.id === id);
    await click(q('.scene-stroke-toolbar [aria-label="굵게"]')); await tick(); expect(item("s")?.stroke?.width).toBe(6);
    await click(q('.scene-stroke-toolbar [title="선 잠그기"]')); await tick(); expect(item("s")?.locked).toBe(true);
    expect(host.querySelectorAll(".scene-stroke-toolbar button")).toHaveLength(1); q('.scene-stroke-toolbar [title="선 잠금 풀기"]');
    await click(tool("되돌리기 (Ctrl+Z)")); q('.scene-stroke-toolbar [title="선 잠그기"]');
    await click(q('.scene-stroke-toolbar [title="선 삭제"]')); expect(host.querySelector('[data-graph-note="s"]')).toBeNull(); expect(host.querySelector(".agv-note-toolbar")).toBeNull();
    await press("t"); expect((await key(document.body, "Delete")).defaultPrevented).toBe(true);
    expect(host.querySelector('[data-graph-note="t"]')).toBeNull(); await tick(); expect(remote.get(remoteKey(p, "local"))?.data?.items).toEqual([]);
  });
  it("노트 층은 카드 끌기·휠에 다시 그리지 않음", async () => {
    await show(); await add("메모 놓기"); await act(async () => (q("textarea") as HTMLTextAreaElement).blur());
    await mouse(q(".agv"), "pointerdown"); await mouse(q(".agv"), "pointerup"); const count = renders.notes;
    const notePosition = q("[data-graph-note]").getAttribute("style");
    await act(async () => q(".agv").dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -50, clientX: 450, clientY: 300 })));
    await mouse(q("[data-graph-card]"), "pointerdown"); await mouse(q(".agv"), "pointermove", { clientX: 440, clientY: 300 });
    expect(renders.notes).toBe(count); expect(q("[data-graph-note]").getAttribute("style")).toBe(notePosition);
    await mouse(q(".agv"), "pointerup", { clientX: 440, clientY: 300 }); expect(renders.notes).toBe(count);
  });
  it("손상 응답은 선택 도구로 복귀하고 펜·메모 색 칸을 닫음", async () => {
    const p = place(); await show(p); await add("메모 놓기"); await type(q("textarea") as HTMLTextAreaElement, "mine");
    vi.mocked(graphNotesApi.put).mockRejectedValueOnce(conflict({ revision: 7, restore_generation: "generation-1", corrupt: true }));
    await click(tool("그리기")); expect(host.querySelector(".scene-draw-palette")).not.toBeNull(); await tick();
    expect(tool("선택").getAttribute("aria-pressed")).toBe("true"); expect(host.querySelector(".scene-draw-palette")).toBeNull();
    expect((tool("표 놓기") as HTMLButtonElement).disabled).toBe(true);
    await tick(2000); expect(graphNotesApi.put).toHaveBeenCalledTimes(1);
  });
  it("표 칸 편집·한글 조합 중 떠나기·줄열 더하기가 저장됨", async () => {
    const p = place(); await show(p); await add("표 놓기"); await click(q('[aria-label="줄 더하기"]')); await click(q('[aria-label="열 더하기"]'));
    expect(host.querySelectorAll('[role="row"]')).toHaveLength(4); expect(host.querySelectorAll('[role="cell"]')).toHaveLength(16);
    await mouse(q('[role="cell"]'), "dblclick"); const input = q("textarea") as HTMLTextAreaElement;
    await act(async () => input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }))); await type(input, "조합 중 한글");
    await show(place()); await tick(); await show(p); expect(q('[role="table"]').textContent).toContain("조합 중 한글");
    expect(host.querySelectorAll('[role="cell"]')).toHaveLength(16);
  });
  it.each(["줄", "열"])("표 %s 잡기 + Delete/Backspace는 그 축만 삭제·마지막 축 보존", async axis => {
    await show(); await add("표 놓기");
    for (let n = 0; n < 3; n++) {
      await mouse(q(`[aria-label="1${axis} 잡기"]`), "mousedown"); await mouse(window, "mouseup");
      const event = await key(document.body, n % 2 ? "Delete" : "Backspace"); expect(event.defaultPrevented).toBe(true); expect(isKeyHandled(event)).toBe(true);
    }
    expect(host.querySelectorAll(axis === "줄" ? '[role="row"]' : '.scene-table-column-tools')).toHaveLength(1);
    expect(host.querySelectorAll('[role="table"]')).toHaveLength(1); await tick(); expect(graphNotesApi.put).toHaveBeenCalled();
  });
  it("표 칸 선택·0칸 Delete는 표를 남기고 글만 비우며 그래프 키 차단", async () => {
    const p = place(), table = normalizeTableCard({ id: "t", kind: "table", x: 0, y: 0 }); table.table.cells[0][0] = "글";
    remote.set(remoteKey(p, "local"), read({ v: 1, items: [table] }, 1)); const props = await show(p);
    await click(q('[role="cell"]')); const event = await key(document.body, "Delete"); expect(event.defaultPrevented).toBe(true);
    expect(q('[role="cell"]').textContent).not.toContain("글"); expect(q('[role="table"]')).toBeTruthy();
    await mouse(q('[role="cell"]'), "click", { ctrlKey: true }); await key(document.body, "Backspace"); expect(q('[role="table"]')).toBeTruthy();
    for (const letter of ["A", "H", "I", "U", "R", "G", "B", "D", "S", "C", "#"]) expect((await key(q(".agv"), letter)).defaultPrevented).toBe(true);
    await key(q(".agv"), "a", { ctrlKey: true }); expect(props.onEnter).not.toHaveBeenCalled(); await tick(); expect(graphNotesApi.put).toHaveBeenCalled();
  });
  it("창 닫기 전에 표 조합 중 초안을 확정하여 keepalive에 포함", async () => {
    await show(); await add("표 놓기"); await mouse(q('[role="cell"]'), "dblclick"); const input = q("textarea") as HTMLTextAreaElement;
    await act(async () => input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }))); await type(input, "닫기 직전");
    await act(async () => window.dispatchEvent(new Event("beforeunload", { cancelable: true })));
    const body = vi.mocked(graphNotesApi.put).mock.calls.find(([body]) => body.data.items.some(item => item.table?.cells[0][0] === "닫기 직전"));
    expect(body).toBeDefined(); expect(body![2]).toBe(true);
  });
  it("통신 실패 안내의 [다시]는 추가로 쓴 글까지 저장", async () => {
    const p = place(); await show(p); await add("메모 놓기"); await type(q("textarea") as HTMLTextAreaElement, "처음");
    vi.mocked(graphNotesApi.put).mockRejectedValueOnce(new Error("offline")); await tick();
    expect(q('[role="status"]').textContent).toContain("초안"); await type(q("textarea") as HTMLTextAreaElement, "다시 전 추가");
    await click(q('[role="status"] button')); await tick(0);
    expect(remote.get(remoteKey(p, "local"))?.data?.items[0].text).toBe("다시 전 추가"); expect(host.querySelector('[role="status"]')).toBeNull();
  });
  it("다른 창 것 불러오기 뒤에는 이전 노트·조절판 기록을 되돌리지 않음", async () => {
    await show(); await add("메모 놓기"); await type(q("textarea") as HTMLTextAreaElement, "mine"); await act(async () => (q("textarea") as HTMLTextAreaElement).blur());
    vi.mocked(graphNotesApi.put).mockRejectedValueOnce(conflict(read(data("other"), 9))); await tick();
    await click([...q('[role="status"]').querySelectorAll("button")].find(button => button.textContent === "다른 창 것 불러오기")!);
    await click(tool("되돌리기 (Ctrl+Z)")); expect(q("[data-graph-note]").textContent).toContain("other");
    expect(graphNotesApi.put).toHaveBeenCalledTimes(1);
  });
  it("노트·조절판·카드 이동은 같은 Ctrl+Z/Shift+Z 기록", async () => {
    await show(); const board = q(".agv"), card = q("[data-graph-card]");
    const original = card.style.left; await mouse(card, "pointerdown"); await mouse(board, "pointermove", { clientX: 400, clientY: 280 }); await mouse(board, "pointerup", { clientX: 400, clientY: 280 });
    const moved = card.style.left; expect(moved).not.toBe(original);
    await click(q('[aria-label="파일명 표시"]')); await add("메모 놓기"); await act(async () => (q("textarea") as HTMLTextAreaElement).blur()); board.focus();
    await key(board, "z", { ctrlKey: true }); expect(host.querySelector("[data-graph-note]")).toBeNull();
    await key(board, "z", { ctrlKey: true }); expect(board.classList.contains("agv-noname")).toBe(false);
    await key(board, "z", { ctrlKey: true }); expect(card.style.left).toBe(original);
    for (let i = 0; i < 3; i++) await key(board, "z", { ctrlKey: true, shiftKey: true });
    expect(card.style.left).toBe(moved); expect(board.classList.contains("agv-noname")).toBe(true); expect(q("[data-graph-note]")).toBeTruthy(); await tick();
  });
  it("맞추기는 노트의 실제 폭·높이를 화면 안에 포함", async () => {
    const p = place(), note = { ...data().items[0], x: 1200, y: 700, w: 240, h: 300 };
    remote.set(remoteKey(p, "local"), read({ v: 1, items: [note] }, 1)); await show(p); await click(q('[title="화면에 맞추기"]'));
    const [x, y, z] = q(".agv-world").style.transform.match(/-?[\d.]+/g)!.map(Number);
    expect(x + note.x * z).toBeGreaterThanOrEqual(54); expect(x + (note.x + note.w) * z).toBeLessThanOrEqual(1200 - 258);
    expect(y + note.y * z).toBeGreaterThanOrEqual(0); expect(y + (note.y + note.h) * z).toBeLessThanOrEqual(800);
  });
  it("표를 통째 고르면 Delete로 표 삭제, 표 칸 pointerdown은 판 초점을 뺏지 않음", async () => {
    await show(); await add("표 놓기");
    expect((await key(q(".agv"), "Delete")).defaultPrevented).toBe(true); expect(host.querySelector('[role="table"]')).toBeNull();
    await add("표 놓기"); await mouse(q('[role="cell"]'), "dblclick"); const input = q("textarea");
    await mouse(q('[role="cell"]'), "pointerdown"); expect(document.activeElement).toBe(input); expect(host.querySelector(".agv-marquee")).toBeNull();
  });
  it("상한 초과 판도 전체 노트를 그리고 안내", async () => {
    const p = place(), big = { v: 1 as const, items: Array.from({ length: 501 }, (_, i) => ({ ...data().items[0], id: String(i) })) };
    remote.set(remoteKey(p, "local"), { ...read(big, 1), over_limit: true }); await show(p);
    expect(host.querySelectorAll('[data-graph-note]')).toHaveLength(501); expect(q('[role="status"]').textContent).toContain("저장 한도");
    expect((tool("메모 놓기") as HTMLButtonElement).disabled).toBe(false); expect(graphNotesApi.put).not.toHaveBeenCalled();
  });
  it.each(["메모 놓기", "제목(Head) 놓기"])("%s 조합 중 DOM의 마지막 글을 떠나기 전에 확정", async title => {
    const p = place(); await show(p); await add(title); const input = q("textarea") as HTMLTextAreaElement;
    await act(async () => input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "아직 조합 중");
    await show({ ...p, view: "folders" }); await tick();
    expect(remote.get(remoteKey(p, "local"))?.data?.items[0].text).toBe("아직 조합 중");
    expect(host.querySelector('[data-graph-note]')).toBeNull(); await show(p); expect(q('[data-graph-note]').textContent).toContain("아직 조합 중");
  });
  const saved = (p: GraphNotesPlace) => remote.get(remoteKey(p, "local"))?.data?.items[0];
  it("고른 메모 = 캔버스 서식 막대 — 굵게·글씨 크기·잠금이 저장, 막대 누름은 고름을 유지", async () => {
    const p = place(); await show(p); await add("메모 놓기"); await act(async () => (q("textarea") as HTMLTextAreaElement).blur());
    const bar = q(".agv > .agv-note-toolbar .scene-memo-toolbar");
    await mouse(bar, "pointerdown"); expect(q("[data-graph-note]").classList.contains("sel")).toBe(true); expect(host.querySelector(".agv-marquee")).toBeNull();
    await click(q('.scene-memo-toolbar [title="굵게"]')); await click(q('.scene-memo-toolbar [title="글씨 크기"]'));
    await click([...host.querySelectorAll<HTMLElement>(".scene-head-size button")].find(button => button.textContent === "Large40")!);
    await click(q('.scene-memo-toolbar [title="메모 잠그기"]')); await tick();
    expect(saved(p)).toMatchObject({ bold: true, fontSize: 40, locked: true });
    expect(host.querySelectorAll(".scene-memo-toolbar button")).toHaveLength(1); expect(q('.scene-memo-toolbar [title="메모 잠금 풀기"]')).toBeTruthy();
    await click(tool("되돌리기 (Ctrl+Z)")); expect(q('.scene-memo-toolbar [title="메모 잠그기"]')).toBeTruthy();
    await key(document.body, "Escape"); expect(host.querySelector(".agv-note-toolbar")).toBeNull();
  });
  it("고른 제목 막대 = 기울임·지우기, 고른 표 칸 막대 = 그 칸 서식", async () => {
    const p = place(); await show(p); await add("제목(Head) 놓기"); await act(async () => (q("textarea") as HTMLTextAreaElement).blur());
    await click(q('.scene-head-toolbar [title="기울임"]')); await tick(); expect(saved(p)).toMatchObject({ kind: "head", italic: true });
    await click(q('.scene-head-toolbar [title="제목 삭제"]')); expect(host.querySelector("[data-graph-note]")).toBeNull(); expect(host.querySelector(".agv-note-toolbar")).toBeNull();
    await add("표 놓기"); expect(q(".scene-table-toolbar")).toBeTruthy();
    await click(q('[role="cell"]')); await click(q('.scene-table-toolbar [title="굵게"]'));
    const cells = host.querySelectorAll<HTMLElement>('[role="cell"]');
    expect(cells[0].style.fontWeight).toBe("700"); expect(cells[1].style.fontWeight).toBe("500");
  });
  it("표는 칸 위에서 끌어도 옮겨지고, 움직이지 않은 칸 누름은 그 칸을 고름", async () => {
    await show(); await add("표 놓기"); const note = q("[data-graph-note]"), startX = parseFloat(note.style.left);
    await mouse(q('[role="cell"]'), "mousedown"); await mouse(window, "mousemove", { clientX: 650, clientY: 350 }); await mouse(window, "mouseup", { clientX: 650, clientY: 350 });
    expect(parseFloat(note.style.left)).toBeGreaterThan(startX);
    const cell = host.querySelectorAll<HTMLElement>('[role="cell"]')[1];
    await mouse(cell, "mousedown"); await mouse(window, "mouseup"); await click(cell);
    expect(cell.classList.contains("chosen")).toBe(true);
  });
  // 표 도구 = 끌어서 행·열 정하기·놓으면 미리보기·한 번 더 누르면 만들기(캔버스와 같음, Jay 12-10 시안 v5)
  it("표 도구: 끌어 칸 수 미리보기 → Esc 는 미리보기만 → 왼쪽 위로 끌어 한 번 더 누르면 그 칸 수로 표, 노트 위 누름도 판이 받는다", async () => {
    await show(); await click(tool("표 놓기"));
    const [, X, Y, Z] = q(".agv-world").style.transform.match(/translate\((.+?)px, (.+?)px\) scale\((.+?)\)/)!.map(Number);
    const board = q(".agv"), label = () => host.querySelector(".scene-table-ghost-label")?.textContent ?? null;
    const release = async () => { await mouse(window, "mouseup"); await mouse(window, "pointerup"); };
    await mouse(board, "pointerdown"); expect(label()).toBe("3행 × 3열");
    await mouse(window, "mousemove", { clientX: 350 + 401 * Z, clientY: 250 + 109 * Z }); await tick(20);
    expect(label()).toBe("4행 × 5열"); expect(host.querySelectorAll(".scene-table-ghost:not(.placed) i")).toHaveLength(20);
    await release(); expect(q(".scene-table-ghost.placed")).toBeTruthy(); expect(label()).toContain("한 번 더 누르면 만들기");
    await key(document.body, "Escape");
    expect(host.querySelector(".scene-table-ghost")).toBeNull(); expect(tool("표 놓기").getAttribute("aria-pressed")).toBe("true");
    expect(host.querySelector("[data-graph-note]")).toBeNull();
    await mouse(board, "pointerdown"); await mouse(window, "mousemove", { clientX: 350 - 210 * Z, clientY: 250 - 50 * Z }); await tick(20);
    await release(); expect(label()).toContain("2행 × 3열");
    await mouse(board, "pointerdown", { clientX: 900, clientY: 700 });
    const note = q("[data-graph-note]");
    expect(host.querySelectorAll('[role="row"]')).toHaveLength(2); expect(host.querySelectorAll('[role="cell"]')).toHaveLength(6);
    expect(parseFloat(note.style.left)).toBe(Math.round((350 - X) / Z - 300)); expect(parseFloat(note.style.top)).toBe(Math.round((250 - Y) / Z - 72));
    expect(host.querySelector(".scene-table-ghost")).toBeNull(); expect(tool("선택").getAttribute("aria-pressed")).toBe("true");
    // 점선 미리보기가 노트와 겹쳐도 — 노트 위 누름이 노트를 고르지 않고 판으로 가서 표를 만든다
    await click(tool("표 놓기")); await mouse(note, "pointerdown"); expect(label()).toBe("3행 × 3열");
    await release(); await mouse(note, "pointerdown");
    expect(host.querySelectorAll("[data-graph-note]")).toHaveLength(2); expect(host.querySelector(".scene-table-ghost")).toBeNull();
  });
  // 실제 크롬의 한 번 누르기 순서 — pointerdown·mousedown·pointerup·mouseup·click
  const tap = async (element: HTMLElement, extra: MouseEventInit = {}) => {
    await mouse(element, "pointerdown", extra); await mouse(element, "mousedown", extra);
    await mouse(element, "pointerup", extra); await mouse(window, "mouseup", extra); await mouse(element, "click", extra);
  };
  const chosenCells = () => host.querySelectorAll(".scene-table-cell.chosen").length;
  it("안 골라진 표 첫 누름 = 표 통째(칸 안 고름) → 다시 누르면 그 칸 → 두 번 누르면 글쓰기 (Jay 12-04)", async () => {
    const p = place(); remote.set(remoteKey(p, "local"), read({ v: 1, items: [normalizeTableCard({ id: "t", kind: "table", x: 0, y: 0 })] }, 1)); await show(p);
    const cell = () => host.querySelectorAll<HTMLElement>('[role="cell"]')[3];
    await tap(cell());
    expect(q('[data-graph-note="t"]').classList.contains("sel")).toBe(true); expect(chosenCells()).toBe(0);
    q(".agv > .agv-note-toolbar .scene-table-toolbar"); q('[aria-label="1줄 잡기"]');
    await tap(cell()); expect(cell().classList.contains("chosen")).toBe(true); expect(chosenCells()).toBe(1);
    await mouse(cell(), "dblclick"); expect(cell().classList.contains("editing")).toBe(true); expect(q("textarea")).toBe(cell().querySelector("textarea"));
  });
  it("다른 표 칸을 고른 채 새 표를 누르면 칸 고름이 비고 Delete = 새 표 삭제", async () => {
    const p = place(), a = normalizeTableCard({ id: "a", kind: "table", x: 0, y: 0 }), b = normalizeTableCard({ id: "b", kind: "table", x: 0, y: 400 });
    b.table.cells[0][0] = "남김"; remote.set(remoteKey(p, "local"), read({ v: 1, items: [a, b] }, 1)); await show(p);
    const cellOf = (id: string) => q(`[data-graph-note="${id}"] [role="cell"]`);
    await tap(cellOf("a")); await tap(cellOf("a")); expect(chosenCells()).toBe(1);
    await tap(cellOf("b")); expect(chosenCells()).toBe(0); expect(q('[data-graph-note="b"]').classList.contains("sel")).toBe(true);
    expect((await key(document.body, "Delete")).defaultPrevented).toBe(true);
    expect(host.querySelector('[data-graph-note="b"]')).toBeNull(); expect(q('[data-graph-note="a"]')).toBeTruthy();
  });
  it("여러 개와 함께 골라 둔 표는 첫 누름 아님 — 칸 누름 = 그 칸, Ctrl 칸 = 그 표로 좁혀 칸 (캔버스와 같은 기준)", async () => {
    const p = place(), memo = data().items[0];
    remote.set(remoteKey(p, "local"), read({ v: 1, items: [memo, normalizeTableCard({ id: "t", kind: "table", x: 0, y: 400 })] }, 1)); await show(p);
    const sweep = async () => { const board = q(".agv"); await mouse(board, "pointerdown", { clientX: -5000, clientY: -5000 }); await mouse(board, "pointermove", { clientX: 5000, clientY: 5000 }); await mouse(board, "pointerup", { clientX: 5000, clientY: 5000 }); };
    const cells = () => host.querySelectorAll<HTMLElement>('[role="cell"]'), sel = (id: string) => q(`[data-graph-note="${id}"]`).classList.contains("sel");
    await sweep(); expect(sel("m") && sel("t")).toBe(true);
    await tap(cells()[4]); expect(sel("t")).toBe(true); expect(sel("m")).toBe(false); expect(chosenCells()).toBe(1);
    await sweep(); await tap(cells()[2], { ctrlKey: true });
    expect(sel("t")).toBe(true); expect(sel("m")).toBe(false); expect(cells()[2].classList.contains("chosen")).toBe(true);
  });
  it("혼자 고른 표의 Ctrl 칸 누르기 = 표 고름 유지·칸 더하기", async () => {
    const p = place(); remote.set(remoteKey(p, "local"), read({ v: 1, items: [normalizeTableCard({ id: "t", kind: "table", x: 0, y: 0 })] }, 1)); await show(p);
    const cells = () => host.querySelectorAll<HTMLElement>('[role="cell"]');
    await tap(cells()[0]); await tap(cells()[0]); expect(chosenCells()).toBe(1);
    await tap(cells()[4], { ctrlKey: true });
    expect(q('[data-graph-note="t"]').classList.contains("sel")).toBe(true); expect(chosenCells()).toBe(2);
  });
  // 묶음 리뷰 8 D1 — 지우기 전에 글쓰기를 확정한다(지운 뒤엔 확정할 표가 없어 되살린 표에 마지막 글이 빠졌다)
  it("표 칸 글쓰기(조합 중) → 표 설정 Delete table → 되돌리기면 마지막 글까지 살아난다", async () => {
    await show(); await add("표 놓기");
    await mouse(q('[role="cell"]'), "dblclick"); const input = q("textarea") as HTMLTextAreaElement;
    await act(async () => input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }))); await type(input, "지우기 전 글");
    await click(q('.scene-table-toolbar [aria-label="표 설정"]'));
    await click([...host.querySelectorAll<HTMLElement>(".scene-table-toolbar button.danger")].find(button => button.textContent === "Delete table")!);
    expect(host.querySelector('[role="table"]')).toBeNull();
    await click(tool("되돌리기 (Ctrl+Z)"));
    expect(q('[role="table"]').textContent).toContain("지우기 전 글");
  });
  // 묶음 리뷰 8 D2 — 서식 막대 입력칸에 초점이 남으면 값이 확정 안 되고 Delete·Ctrl+Z 가 그 칸으로 갔다
  it("서식 막대 크기 입력칸에 쓴 채 노트를 누르면 판으로 초점이 와 크기가 확정된다", async () => {
    const p = place(); await show(p); await add("메모 놓기"); await act(async () => (q("textarea") as HTMLTextAreaElement).blur());
    await click(q('.scene-memo-toolbar [title="글씨 크기"]'));
    const size = q('[aria-label="글씨 크기 직접 입력"]') as HTMLInputElement;
    await act(async () => {
      size.focus(); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(size, "40");
      size.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(document.activeElement).toBe(size);
    const note = q("[data-graph-note]");
    await mouse(note, "pointerdown"); await mouse(note, "mousedown"); await mouse(window, "mouseup");
    expect(document.activeElement).toBe(q(".agv"));
    await tick(); expect(saved(p)).toMatchObject({ fontSize: 40 });
  });
  // 묶음 리뷰 8 D3 — 사용자 색 고르기는 고르기가 끝날 때까지 한 칸(1초 제한 없음)
  it("펜 선 색 직접 고르기 — 고르기 창을 연 채 1초 넘게 멈춰도 되돌리기 한 칸", async () => {
    const p = place(), line = { id: "s", kind: "stroke" as const, x: 400, y: 300, w: 40, h: 20, color: "#ff0000", stroke: { points: [0, 0, 40, 20], width: 2 as const } };
    remote.set(remoteKey(p, "local"), read({ v: 1, items: [line] }, 1)); await show(p);
    const hit = q('[data-graph-note="s"] .scene-stroke-hit');
    await mouse(hit, "pointerdown"); await mouse(hit, "mousedown"); await mouse(window, "mouseup");
    await click(q('.scene-stroke-toolbar [title="선 색"]'));
    const color = () => q('.scene-stroke-toolbar input[type="color"]') as HTMLInputElement;
    for (const value of ["#111111", "#222222"]) {
      await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(color(), value); color().dispatchEvent(new Event("input", { bubbles: true })); });
      await tick(1500);
    }
    await act(async () => color().dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
    const item = () => remote.get(remoteKey(p, "local"))?.data?.items[0];
    await tick(); expect(item()?.color).toBe("#222222");
    await click(tool("되돌리기 (Ctrl+Z)")); await tick(); expect(item()?.color).toBe("#ff0000");
  });
  // 재확인 DR1 — 초점이 남은 채 고르기 창을 닫고(브라우저 change) 1초 넘게 뒤 다시 열어 고른 것은 다른 칸
  it("펜 선 색 직접 고르기 — 창을 닫았다 다시 열면 되돌리기 두 칸", async () => {
    const p = place(), line = { id: "s", kind: "stroke" as const, x: 400, y: 300, w: 40, h: 20, color: "#ff0000", stroke: { points: [0, 0, 40, 20], width: 2 as const } };
    remote.set(remoteKey(p, "local"), read({ v: 1, items: [line] }, 1)); await show(p);
    const hit = q('[data-graph-note="s"] .scene-stroke-hit');
    await mouse(hit, "pointerdown"); await mouse(hit, "mousedown"); await mouse(window, "mouseup");
    await click(q('.scene-stroke-toolbar [title="선 색"]'));
    const color = () => q('.scene-stroke-toolbar input[type="color"]') as HTMLInputElement;
    for (const value of ["#111111", "#222222"]) {
      await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(color(), value); color().dispatchEvent(new Event("input", { bubbles: true })); });
      await act(async () => color().dispatchEvent(new Event("change", { bubbles: true })));
      await tick(1500);
    }
    const item = () => remote.get(remoteKey(p, "local"))?.data?.items[0];
    expect(item()?.color).toBe("#222222");
    await click(tool("되돌리기 (Ctrl+Z)")); await tick(); expect(item()?.color).toBe("#111111");
    await click(tool("되돌리기 (Ctrl+Z)")); await tick(); expect(item()?.color).toBe("#ff0000");
  });
  it("지도에 노트 상자(종류 색)·그린 선", async () => {
    const p = place(), stroke = { id: "s", kind: "stroke" as const, x: 400, y: 300, w: 40, h: 20, color: "#ff0000", stroke: { points: [0, 0, 40, 20], width: 3 } };
    remote.set(remoteKey(p, "local"), read({ v: 1, items: [data().items[0], { id: "h", kind: "head", x: -300, y: -200, text: "제목" }, stroke] }, 1));
    await show(p); await click(q('[aria-label="지도 열기"]'));
    expect(host.querySelectorAll(".agv-map .agv-map-card.k-memo")).toHaveLength(1); expect(host.querySelectorAll(".agv-map .agv-map-card.k-head")).toHaveLength(1);
    const line = q(".agv-map path.stroke"); expect(line.getAttribute("d")).toMatch(/^M [\d.]+ [\d.]+ L/); expect(line.style.stroke).toBe("#ff0000");
  });
});

describe("노트 여러 개 고르기·같이 옮기기 (Jay 12-04)", () => {
  beforeEach(() => setHubFeatures(["asset_graph_notes_v1"]));
  const line = { id: "s", kind: "stroke" as const, x: 400, y: 300, w: 40, h: 20, color: "#ff0000", stroke: { points: [0, 0, 40, 20], width: 2 as const } };
  const lock = { ...data().items[0], id: "k", x: -300, y: -200, locked: true };
  const open = async (withLock = false) => {
    const p = place(); remote.set(remoteKey(p, "local"), read({ v: 1, items: [data().items[0], line, ...(withLock ? [lock] : [])] }, 1)); await show(p); return p;
  };
  const items = (p: GraphNotesPlace) => remote.get(remoteKey(p, "local"))?.data?.items ?? [];
  const note = (id: string) => q(`[data-graph-note="${id}"]`), card = () => q("[data-graph-card]");
  const left = (element: HTMLElement) => parseFloat(element.style.left);
  const sel = (element: HTMLElement) => element.classList.contains("sel");
  const sweep = async (extra: MouseEventInit = {}) => {
    const board = q(".agv"); await mouse(board, "pointerdown", { clientX: -5000, clientY: -5000, ...extra });
    await mouse(board, "pointermove", { clientX: 5000, clientY: 5000 }); await mouse(board, "pointerup", { clientX: 5000, clientY: 5000 });
  };
  // 실제 크롬 순서 — pointerdown·mousedown·pointermove·mousemove·pointerup·mouseup (노트층 혼자 끌기가 같이 돌면 두 번 움직인다)
  const drag = async (element: HTMLElement, dx: number) => {
    const to = { clientX: 350 + dx, clientY: 250 };
    await mouse(element, "pointerdown"); await mouse(element, "mousedown");
    await mouse(q(".agv"), "pointermove", to); await mouse(window, "mousemove", to);
    await mouse(q(".agv"), "pointerup", to); await mouse(window, "mouseup", to);
  };
  const press = async (element: HTMLElement, extra: MouseEventInit = {}) => {
    await mouse(element, "pointerdown", extra); await mouse(element, "mousedown", extra); await mouse(q(".agv"), "pointerup", extra); await mouse(window, "mouseup", extra);
  };

  it("범위 선택이 메모·펜 선·카드를 함께 고르고, 둘 이상이면 서식 막대가 없음", async () => {
    await open(); await sweep();
    expect(sel(note("m"))).toBe(true); expect(sel(note("s"))).toBe(true); expect(sel(card())).toBe(true);
    expect(host.querySelector(".agv-note-toolbar")).toBeNull();
    // 빈 곳 범위가 아무것도 안 잡으면 노트 고름도 풀린다
    await mouse(q(".agv"), "pointerdown", { clientX: 5000, clientY: 5000 }); await mouse(q(".agv"), "pointermove", { clientX: 5100, clientY: 5100 });
    await mouse(q(".agv"), "pointerup", { clientX: 5100, clientY: 5100 });
    expect(sel(note("m"))).toBe(false); expect(sel(note("s"))).toBe(false);
  });
  it("고른 노트를 끌면 다른 고른 노트·카드도 같은 만큼 — 잠긴 노트는 제자리, 저장, Ctrl+Z 한 번에 모두 제자리", async () => {
    const p = await open(true); await sweep();
    expect(sel(note("k"))).toBe(true);
    const start = { m: left(note("m")), s: left(note("s")), k: left(note("k")), card: left(card()) };
    await drag(note("m"), 120);
    const moved = left(note("m")) - start.m; expect(moved).toBeGreaterThan(0);
    expect(left(note("s")) - start.s).toBeCloseTo(moved); expect(left(card()) - start.card).toBeCloseTo(moved); expect(left(note("k"))).toBe(start.k);
    await tick();
    const after = Object.fromEntries(items(p).map(item => [item.id, item.x]));
    expect(after.m - 20).toBeCloseTo(moved); expect(after.s - 400).toBeCloseTo(moved); expect(after.k).toBe(-300);
    const board = q(".agv"); board.focus(); await key(board, "z", { ctrlKey: true });
    expect(left(note("m"))).toBe(start.m); expect(left(note("s"))).toBe(start.s); expect(left(card())).toBe(start.card);
  });
  it("고른 카드를 끌면 고른 노트도 같이", async () => {
    const p = await open(); await sweep();
    const start = { m: left(note("m")), s: left(note("s")), card: left(card()) };
    await drag(card(), 120);
    const moved = left(card()) - start.card; expect(moved).toBeGreaterThan(0);
    expect(left(note("m")) - start.m).toBeCloseTo(moved); expect(left(note("s")) - start.s).toBeCloseTo(moved);
    await tick(); expect(items(p).find(item => item.id === "s")!.x - 400).toBeCloseTo(moved);
  });
  it("끌지 않은 누르기 = 그것 하나만(노트면 막대가 뜸, 카드면 노트 고름이 풀림)", async () => {
    await open(); await sweep(); await press(note("m"));
    expect(sel(note("m"))).toBe(true); expect(sel(note("s"))).toBe(false); expect(sel(card())).toBe(false);
    q(".agv > .agv-note-toolbar .scene-memo-toolbar");
    await sweep(); await press(card());
    expect(sel(card())).toBe(true); expect(sel(note("m"))).toBe(false); expect(sel(note("s"))).toBe(false);
  });
  it("Ctrl 누르기 = 노트 넣고 빼기(카드 고름 유지)", async () => {
    await open(); await press(card()); expect(sel(card())).toBe(true);
    await press(note("m"), { ctrlKey: true }); await press(q('[data-graph-note="s"] .scene-stroke-hit'), { ctrlKey: true });
    expect(sel(note("m"))).toBe(true); expect(sel(note("s"))).toBe(true); expect(sel(card())).toBe(true);
    expect(host.querySelector(".agv-note-toolbar")).toBeNull();
    await press(note("m"), { ctrlKey: true });
    expect(sel(note("m"))).toBe(false); expect(sel(note("s"))).toBe(true); expect(sel(card())).toBe(true);
  });
  it("Delete = 고른 노트 전부(잠긴 노트·카드는 남음), 되돌리기 한 번에 복구", async () => {
    const p = await open(true); await sweep();
    expect((await key(document.body, "Delete")).defaultPrevented).toBe(true);
    expect(host.querySelector('[data-graph-note="m"]')).toBeNull(); expect(host.querySelector('[data-graph-note="s"]')).toBeNull();
    expect(note("k")).toBeTruthy(); expect(card()).toBeTruthy();
    await tick(); expect(items(p).map(item => item.id)).toEqual(["k"]);
    await click(tool("되돌리기 (Ctrl+Z)")); expect(note("m")).toBeTruthy(); expect(note("s")).toBeTruthy();
  });
});
