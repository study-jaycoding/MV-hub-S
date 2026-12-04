// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { graphNotesApi, type GraphNotesData, type GraphNotesPlace, type GraphNotesRead } from "../src/api";
import { HttpError } from "../src/lib/http";
import { setHubFeatures } from "../src/lib/hubFeatures";
import { setAccountScope } from "../src/lib/accountScope";
import { makeStore } from "../src/lib/storage";
import { AssetGraphView, type AssetGraphViewProps } from "../src/components/assets/graph/AssetGraphView";
import { graphCards } from "../src/components/assets/graph/assetGraphModel";

vi.mock("../src/components/MediaThumbnail", () => ({ MediaThumbnail: () => null }));
let host: HTMLDivElement, root: Root, serial = 0, props: AssetGraphViewProps, remote: GraphNotesRead;
const group = (id = "g", name = "주인공") => ({ id, name, color: "#ABCDEF" });
const board = (): GraphNotesData => ({ v: 1, items: [{ id: "memo", kind: "memo", x: 20, y: 30, text: "보존", w: 176, h: 176 }],
  groups: [group(), group("other", "배경"), group("empty", "빈 그룹")], members: { "a.png": "g", gone: "g" } });
const read = (data = board()): GraphNotesRead => ({ data, revision: 1, restore_generation: "gen" });
beforeEach(() => {
  vi.useFakeTimers(); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => setTimeout(() => fn(performance.now()), 16));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1200);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(176);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(176);
  localStorage.clear(); setAccountScope(null); setHubFeatures(["asset_graph_notes_v1", "asset_graph_groups_v1"]);
  remote = read();
  vi.spyOn(graphNotesApi, "get").mockImplementation(async () => structuredClone(remote));
  vi.spyOn(graphNotesApi, "put").mockImplementation(async body => {
    if ((body.data.groups?.length ?? 0) > 50) throw new HttpError(400, "limit", "graph_notes_limit_exceeded");
    expect(body.base_revision).toBe(remote.revision);
    remote = { ...read(structuredClone(body.data)), revision: (remote.revision ?? 0) + 1 };
    return { revision: remote.revision! };
  });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount()); await tick(600); host.remove();
  vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); setHubFeatures([]);
});
const tick = async (ms = 500) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const q = (selector: string) => { const el = document.querySelector<HTMLElement>(selector); expect(el, selector).not.toBeNull(); return el!; };
const click = async (el: HTMLElement) => act(async () => el.click());
const mouse = async (el: EventTarget, type: string, extra: MouseEventInit = {}) => act(async () => {
  el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, buttons: 1, clientX: 350, clientY: 250, ...extra }));
});
const key = async (el: EventTarget, name: string, extra: KeyboardEventInit = {}) => act(async () => {
  el.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...extra }));
});
const input = async (selector: string, value: string) => act(async () => {
  const el = q(selector);
  const prototype = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
});
const button = (text: string, scope = host) => {
  const el = [...scope.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === text || b.title === text);
  expect(el, text).toBeTruthy(); return el!;
};
const show = async (patch: Partial<AssetGraphViewProps> = {}) => {
  const p: GraphNotesPlace = { workspace_id: "w", project: "P", dir: `groups-${++serial}`, view: "files" };
  props = { project: "P", place: p.dir, notesPlace: p, store: makeStore("groups-test."), centerLabel: "P", dirSegments: [p.dir],
    cards: graphCards(false, [], [], ["a.png", "b.png", "c.png"].map(path => ({ path, name: path, type: "image" }))),
    meta: {}, scale: 1, fit: "cover", tagResetSignal: 0, onEnter: vi.fn(), onPreview: vi.fn(), onSetTags: vi.fn(),
    onAddTags: vi.fn(), onRemoveTags: vi.fn(), onColor: vi.fn(), onSource: vi.fn(), onComment: vi.fn(), onToggleDisabled: vi.fn(), ...patch };
  await act(async () => root.render(<AssetGraphView key={props.place} {...props} />));
};
const all = async () => key(q(".agv"), "a", { ctrlKey: true });
const open = async () => click(q('.scene-tool-rail [title="그룹"]'));
const row = (name: string) => [...host.querySelectorAll<HTMLElement>(".agv-group-row")].find(el => el.querySelector("span")?.textContent === name)!;
const undo = async () => { await click(q('.scene-tool-rail [title="되돌리기 (Ctrl+Z)"]')); await tick(); };
const close = async () => key(window, "Escape");
const mode = () => q('.agv-seg button[aria-pressed="true"]').textContent;

it("지정·이동·빼기는 저장하고 모드와 함께 한 번에 되돌리며 노트는 보존한다", async () => {
  const original = board(); await show(); await all(); await open();
  expect(row("주인공").querySelector("em")?.textContent).toBe("1");
  await click(row("배경")); await tick();
  expect(remote.data?.members).toEqual({ "a.png": "other", "b.png": "other", "c.png": "other", gone: "g" });
  expect(remote.data?.items).toEqual(original.items); expect(mode()).toBe("그룹");
  expect(host.querySelector('[data-graph-anchor="grp:other"]')).not.toBeNull();
  await close(); await undo(); expect(remote.data).toEqual(original); expect(mode()).toBe("키워드");
  await open(); await click(row("주인공")); await tick();
  await click(button("그룹에서 빼기")); await tick(); expect(remote.data?.members).toEqual({ gone: "g" });
  expect(remote.data?.items).toEqual(original.items);
  await undo(); expect(remote.data?.members?.["b.png"]).toBe("g");
});

it.each([false, true])("새 그룹 이름·색과 만들기/Enter(%s)는 저장되고 다시 열어도 같다", async enter => {
  await show(); await all(); await open();
  expect(button("새 그룹 만들고 넣기").disabled).toBe(true);
  await input('.agv-grouppop input', " 주인공 "); expect(button("새 그룹 만들고 넣기").disabled).toBe(true);
  await input('.agv-grouppop input', "a".repeat(41)); expect(button("새 그룹 만들고 넣기").disabled).toBe(true);
  await input('.agv-grouppop input', " 소품 "); await click(q('.agv-grouppop [aria-label="#f472b6"]'));
  if (enter) await act(async () => q(".agv-grouppop form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  else await click(button("새 그룹 만들고 넣기"));
  await tick(); const added = remote.data!.groups!.find(g => g.name === "소품")!;
  expect(added.color).toBe("#f472b6"); expect(remote.data?.members?.["b.png"]).toBe(added.id);
  expect(mode()).toBe("그룹");
  const saved = structuredClone(remote.data); await act(async () => root.render(null));
  await act(async () => root.render(<AssetGraphView key={props.place} {...props} />));
  await open(); expect(row("소품").querySelector("em")?.textContent).toBe("3"); expect(remote.data).toEqual(saved);
});

it("0장도 칸이 열리고 넣기·만들기·빼기만 잠기며 빈 그룹을 메뉴로 고친다", async () => {
  await show(); await open();
  expect(q(".agv-grouppop").textContent).toContain("카드를 고르면 그룹에 넣을 수 있습니다");
  await input(".agv-grouppop input", "새 그룹"); expect(button("새 그룹 만들고 넣기").disabled).toBe(true);
  expect(button("그룹에서 빼기").disabled).toBe(true); await click(row("배경")); await tick(); expect(graphNotesApi.put).not.toHaveBeenCalled();
  await mouse(row("빈 그룹"), "contextmenu", { button: 2 });
  await click(button("이름 바꾸기", document.body)); await input(".agv-groupmenu input", "빈 칸");
  await act(async () => q(".agv-groupmenu form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  await tick(); expect(remote.data?.groups?.find(g => g.id === "empty")?.name).toBe("빈 칸");
});

it("그룹 알약 메뉴 이름 검사·Esc 취소·색·삭제·되돌리기를 저장한다", async () => {
  const original = board(); await show();
  await click([...host.querySelectorAll<HTMLButtonElement>(".agv-seg button")].find(b => b.textContent === "그룹")!);
  const menu = async () => mouse(q('[data-graph-anchor="grp:g"]'), "contextmenu", { button: 2 });
  await menu(); await click(button("이름 바꾸기", document.body));
  for (const value of [" ", "배경"]) { await input(".agv-groupmenu input", value); expect(button("이름 바꾸기", document.body).disabled).toBe(true); }
  await input(".agv-groupmenu input", "취소"); await close(); expect(document.querySelector(".agv-groupmenu input")).toBeNull();
  expect(remote.data?.groups).toEqual(original.groups); await close();
  await menu(); await click(q('.agv-groupmenu [aria-label="#7aa2f7"]')); await tick();
  expect(remote.data?.groups?.[0].color).toBe("#7aa2f7"); await undo(); expect(remote.data?.groups).toEqual(original.groups);
  const confirm = vi.spyOn(window, "confirm"); await menu(); await click(button("그룹 지우기", document.body)); await tick();
  expect(confirm).not.toHaveBeenCalled(); expect(remote.data?.members).toEqual({}); expect(remote.data?.groups).toHaveLength(2);
  expect(remote.data?.items).toEqual(original.items); expect(host.querySelectorAll("[data-graph-card]")).toHaveLength(3);
  await undo(); expect(remote.data).toEqual(original);
});

it("긴 경로는 건너뛰고 안내하며 나머지 카드만 저장한다", async () => {
  const long = "x".repeat(1001);
  await show({ cards: graphCards(false, [], [], [long, "ok"].map(path => ({ path, name: "파일", type: "image" }))) });
  await all(); await open(); await click(row("배경")); await tick();
  expect(q(".agv-grouppop [role=status]").textContent).toContain("1000자");
  expect(remote.data?.members?.ok).toBe("other"); expect(remote.data?.members?.[long]).toBeUndefined();
});

it("50개는 만들기만 잠기고 51개 판도 빈 그룹을 지워 저장할 수 있다", async () => {
  remote = { ...read({ v: 1, items: [], groups: Array.from({ length: 51 }, (_, i) => group(String(i), `그룹${i}`)), members: {} }), over_limit: true };
  await show(); await all(); await open(); await input(".agv-grouppop input", "추가");
  expect(button("새 그룹 만들고 넣기").disabled).toBe(true);
  await mouse(row("그룹50"), "contextmenu", { button: 2 }); await click(button("그룹 지우기", document.body)); await tick();
  expect(remote.data?.groups).toHaveLength(50); expect(host.querySelector(".agv-notes-status")).toBeNull();
  expect(button("새 그룹 만들고 넣기").disabled).toBe(true);
});

it("그룹 표식 없는 허브는 저장된 그룹 설정을 보존하며 키워드로 표시한다", async () => {
  setHubFeatures(["asset_graph_notes_v1"]); const store = makeStore("groups-test."); store.setJSON("graph.settings", { groupBy: "group" });
  await show({ store }); expect(mode()).toBe("키워드");
  expect(host.querySelector('.scene-tool-rail [title="그룹"]')).toBeNull();
  expect([...host.querySelectorAll(".agv-seg button")].map(el => el.textContent)).toEqual(["키워드", "태그"]);
  expect(store.loadJSON<{ groupBy: string }>("graph.settings")?.groupBy).toBe("group");
  expect(host.querySelectorAll(".scene-tool-rail button")).toHaveLength(8);
  await click(q('[aria-label="파일명 표시"]')); await undo();
  expect(store.loadJSON<{ groupBy: string }>("graph.settings")?.groupBy).toBe("group");
});

it("받기 전·손상 판은 막대가 잠기고 손상된 그룹 모드에도 안내가 있다", async () => {
  let resolve!: (value: GraphNotesRead) => void;
  vi.mocked(graphNotesApi.get).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  const store = makeStore("groups-test."); store.setJSON("graph.settings", { groupBy: "group" });
  await show({ store }); expect((q('.scene-tool-rail [title="그룹"]') as HTMLButtonElement).disabled).toBe(true);
  await act(async () => resolve({ revision: 1, restore_generation: "gen", corrupt: true }));
  expect(q(".agv-notes-status").textContent).toContain("읽을 수 없어"); expect(mode()).toBe("그룹");
  expect((q('.scene-tool-rail [title="그룹"]') as HTMLButtonElement).disabled).toBe(true);
  await mouse(q('[data-graph-anchor="@none"]'), "contextmenu", { button: 2 }); expect(document.querySelector(".agv-groupmenu")).toBeNull();
});

it("칸 입력의 그래프·폴더 키와 누름·휠을 막고 Esc·바깥 누름·태그 칸 전환을 처리한다", async () => {
  await show(); await all(); await key(q(".agv"), "#"); expect(host.querySelector(".agv-tagpop")).not.toBeNull();
  await open(); expect(host.querySelector(".agv-tagpop")).toBeNull();
  const bubble = vi.fn(); document.addEventListener("keydown", bubble);
  try {
    for (const name of ["a", "h", "i", "u", "r", "g", "b", "d", "s", "c", "#", "Delete", "Backspace"])
      await key(q(".agv-grouppop input"), name);
    await key(q(".agv-grouppop input"), "a", { ctrlKey: true }); expect(bubble).not.toHaveBeenCalled();
  } finally { document.removeEventListener("keydown", bubble); }
  await mouse(q(".agv-grouppop input"), "pointerdown");
  const world = q(".agv-world").style.transform;
  await act(async () => q(".agv-grouppop").dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 50 })));
  expect(q(".agv-world").style.transform).toBe(world);
  expect(q(".agv-grouppop header").textContent).toContain("3장");
  for (const fn of [props.onEnter, props.onPreview, props.onColor, props.onToggleDisabled, props.onSource, props.onComment]) expect(fn).not.toHaveBeenCalled();
  await close(); expect(host.querySelector(".agv-grouppop")).toBeNull();
  await open(); await mouse(q(".agv"), "pointerdown"); expect(host.querySelector(".agv-grouppop")).toBeNull();
});

it("그룹 단추를 다시 누르면 칸이 닫히고 태그 단추도 그룹 칸을 닫는다", async () => {
  await show(); await all(); await open();
  const toggle = q('[data-graph-group-toggle]');
  await mouse(toggle, "pointerdown"); await mouse(toggle, "mousedown"); await click(toggle);
  expect(host.querySelector(".agv-grouppop")).toBeNull();
  await open();
  await click(q('[data-graph-card="a.png"] [title="태그 입력 (#)"]'));
  expect(host.querySelector(".agv-grouppop")).toBeNull(); expect(host.querySelector(".agv-tagpop")).not.toBeNull();
});

it.each(["keyword", "tag", "group"])("%s 모드의 그룹 아닌 알약은 그룹 메뉴를 열지 않는다", async groupBy => {
  const store = makeStore("groups-test."); store.setJSON("graph.settings", { groupBy }); await show({ store });
  await mouse(q('[data-graph-anchor="@none"]'), "contextmenu", { button: 2 });
  expect(document.querySelector(".agv-groupmenu")).toBeNull();
});

it("노트 만들기·고침·되돌리기도 그룹과 members를 보존한다", async () => {
  const original = board(); await show();
  await click(q('.scene-tool-rail [title="메모 놓기"]')); await mouse(q(".agv"), "pointerdown"); await tick();
  expect(remote.data?.items).toHaveLength(2); expect(remote.data?.groups).toEqual(original.groups); expect(remote.data?.members).toEqual(original.members);
  const editor = host.querySelector<HTMLTextAreaElement>("textarea"); expect(editor).not.toBeNull();
  await input("textarea", "새 노트"); await act(async () => editor!.blur()); await tick();
  expect(remote.data?.groups).toEqual(original.groups); expect(remote.data?.members).toEqual(original.members);
  await undo(); expect(remote.data?.groups).toEqual(original.groups); expect(remote.data?.members).toEqual(original.members);
  expect(vi.mocked(graphNotesApi.put).mock.calls.every(([body]) => JSON.stringify(body.data.groups) === JSON.stringify(original.groups))).toBe(true);
});
