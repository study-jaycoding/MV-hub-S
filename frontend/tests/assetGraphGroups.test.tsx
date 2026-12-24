// @vitest-environment jsdom
// 어셋 그래프 그룹(Jay 12-04 ⑯-2) — 고른 그룹 위 막대·알약 이름 칸·조절판 [그룹] 칸·카드 끌어 넣기/빼기
import * as dialogs from "../src/lib/askConfirm";
import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url"; // jsdom 이 전역 URL 을 바꿔 둔다 — 파일 주소는 node 의 URL 로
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
import { readGraphPlace } from "../src/components/assets/graph/assetGraphStore";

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
type Point = { x: number; y: number };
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
const show = async (patch: Partial<AssetGraphViewProps> = {}) => {
  const p: GraphNotesPlace = { workspace_id: "w", project: "P", dir: `groups-${++serial}`, view: "files" };
  props = { project: "P", place: p.dir, notesPlace: p, store: makeStore("groups-test."), centerLabel: "P", dirSegments: [p.dir],
    cards: graphCards(false, [], [], ["a.png", "b.png", "c.png"].map(path => ({ path, name: path, type: "image" }))),
    meta: {}, scale: 1, fit: "cover", tagResetSignal: 0, onEnter: vi.fn(), onPreview: vi.fn(), onSetTags: vi.fn(),
    onAddTags: vi.fn(), onRemoveTags: vi.fn(), onColor: vi.fn(), onSource: vi.fn(), onComment: vi.fn(), onToggleDisabled: vi.fn(), ...patch };
  await act(async () => root.render(<AssetGraphView key={props.place} {...props} />));
};
const showAs = async (groupBy: string, patch: Partial<AssetGraphViewProps> = {}) => {
  const store = makeStore("groups-test."); store.setJSON("graph.settings", { groupBy }); await show({ store, ...patch });
};
const showGroups = (patch: Partial<AssetGraphViewProps> = {}) => showAs("group", patch);
const all = async () => key(q(".agv"), "a", { ctrlKey: true });
const undo = async () => { await click(q('.scene-tool-rail [title="되돌리기 (Ctrl+Z)"]')); await tick(); };
const mode = () => q('.agv-seg button[aria-pressed="true"]').textContent;
const bar = () => host.querySelector<HTMLElement>(".agv-groupbar");
const pill = (id: string) => q(`[data-graph-anchor="${id}"]`);
const pick = async (id: string) => { await mouse(pill(id), "pointerdown"); await mouse(pill(id), "pointerup"); };
const outside = async () => { await mouse(q(".agv"), "pointerdown"); await mouse(q(".agv"), "pointerup"); };
const makeBtn = () => q(".agv-groups-make button") as HTMLButtonElement;
// 알약 가운데의 화면 좌표 — 판 위치(jsdom 은 0)·판 이동·배율로 판 좌표를 옮긴다
const clientOf = (anchorId: string): Point => {
  const m = q(".agv-world").style.transform.match(/translate\(([^p]+)px, ([^p]+)px\) scale\(([^)]+)\)/)!, el = pill(anchorId);
  return { x: +m[1] + parseFloat(el.style.left) * +m[3], y: +m[2] + parseFloat(el.style.top) * +m[3] };
};
const drag = async (cardId: string, to: Point) => {
  const el = q(`[data-graph-card="${cardId}"]`);
  await mouse(el, "pointerdown", { clientX: to.x + 120, clientY: to.y + 120 });
  await mouse(el, "pointermove", { clientX: to.x, clientY: to.y });
};
const drop = async (at: Point) => mouse(q(".agv"), "pointerup", { clientX: at.x, clientY: at.y });

it("그룹 알약 누르기·우클릭 = 위 막대, 알약을 끄는 동안 숨김 · 색 고르기·직접 고르기는 저장하고 되돌리기 한 칸", async () => {
  const original = board(); await showGroups();
  await pick("@none"); expect(bar()).toBeNull();
  await pick("grp:g");
  expect([...bar()!.querySelectorAll("button")].map(b => b.getAttribute("aria-label"))).toEqual(["색 바꾸기", "이름 바꾸기", "그룹 지우기 · 카드는 그대로"]);
  await pick("grp:g"); expect(bar()).toBeNull(); // 다시 누르기 = 풀기
  await mouse(pill("grp:g"), "contextmenu", { button: 2 }); expect(bar()).not.toBeNull();
  await mouse(pill("grp:g"), "pointerdown"); await mouse(pill("grp:g"), "pointermove", { clientX: 450, clientY: 350 }); expect(bar()).toBeNull();
  await mouse(q(".agv"), "pointerup", { clientX: 450, clientY: 350 }); expect(bar()).not.toBeNull();
  await click(q('.agv-groupbar [aria-label="색 바꾸기"]')); expect(document.querySelector(".agv-groupbar .scene-palette")).not.toBeNull();
  await click(q('.agv-groupbar [aria-label="그룹 #0a84ff"]')); expect(document.querySelector(".agv-groupbar .scene-palette")).toBeNull();
  await tick(); expect(remote.data?.groups?.[0].color).toBe("#0a84ff");
  await undo(); expect(remote.data?.groups).toEqual(original.groups);
  // 직접 고르기 — 끄는 동안 여러 번 바뀌어도, 고르기 창을 연 채 1초 넘게 멈춰도(묶음 리뷰 8 B2) 되돌리기 한 칸
  await click(q('.agv-groupbar [aria-label="색 바꾸기"]'));
  for (const color of ["#111111", "#222222"]) { await input('.agv-groupbar input[type="color"]', color); await tick(1500); }
  await act(async () => q('.agv-groupbar input[type="color"]').dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
  await tick(); expect(remote.data?.groups?.[0].color).toBe("#222222");
  await undo(); expect(remote.data?.groups).toEqual(original.groups); expect(remote.data?.items).toEqual(original.items);
});

it("✎·두 번 클릭 = 알약 안 이름 칸 — Enter 저장(틀리면 남음)·바깥 누름 저장(틀리면 취소)·Esc 취소·되돌리기", async () => {
  const original = board(); await showGroups();
  const sel = '[data-graph-anchor="grp:g"] .agv-name-edit input', field = () => host.querySelector<HTMLInputElement>(sel);
  const name = () => remote.data?.groups?.find(g => g.id === "g")?.name;
  await pick("grp:g"); await click(q('.agv-groupbar [aria-label="이름 바꾸기"]'));
  expect(document.activeElement).toBe(field()); expect([field()!.selectionStart, field()!.selectionEnd]).toEqual([0, 3]);
  expect(q('.agv-groupbar [aria-label="이름 바꾸기"]').classList.contains("on")).toBe(true);
  // 빈칸·같은 이름·41자·제어 문자(L1)는 Enter 로도 저장하지 않고 칸을 남긴다
  for (const value of [" ", "배경", "a".repeat(41), "가\u0007나"]) {
    await input(sel, value); await key(field()!, "Enter");
    expect(field()).not.toBeNull(); expect(field()!.getAttribute("aria-invalid")).toBe("true");
  }
  expect(graphNotesApi.put).not.toHaveBeenCalled();
  await input(sel, " 주연 "); await key(field()!, "Enter"); await tick();
  expect(field()).toBeNull(); expect(name()).toBe("주연"); expect(document.activeElement).toBe(q(".agv"));
  await undo(); expect(remote.data?.groups).toEqual(original.groups); // 이름 고치기도 되돌리기 한 칸(L3)
  await mouse(pill("grp:g"), "dblclick"); await input(sel, "새이름"); await outside(); await tick();
  expect(field()).toBeNull(); expect(name()).toBe("새이름");
  await mouse(pill("grp:g"), "dblclick"); await input(sel, "배경"); await outside(); await tick();
  expect(field()).toBeNull(); expect(name()).toBe("새이름");
  await mouse(pill("grp:g"), "dblclick"); await input(sel, "취소"); await key(field()!, "Escape"); await tick();
  expect(field()).toBeNull(); expect(name()).toBe("새이름");
});

it("막대 🗑 = 그룹만 지우고 카드는 그대로 · 묻지 않음 · 되돌리기", async () => {
  const original = board(); await showGroups(); const confirm = vi.spyOn(dialogs, "askConfirm");
  await pick("grp:g"); await click(q('.agv-groupbar [aria-label="그룹 지우기 · 카드는 그대로"]')); await tick();
  expect(confirm).not.toHaveBeenCalled(); expect(remote.data?.groups?.map(g => g.id)).toEqual(["other", "empty"]); expect(remote.data?.members).toEqual({});
  expect(remote.data?.items).toEqual(original.items); expect(host.querySelectorAll("[data-graph-card]")).toHaveLength(3);
  expect(bar()).toBeNull(); expect(host.querySelector('[data-graph-anchor="grp:g"]')).toBeNull();
  await undo(); expect(remote.data).toEqual(original);
});

it.each([false, true])("조절판 만들기/Enter(%s) — 고른 카드로 새 그룹(고른 것 없으면 빈 그룹), 색은 안 쓴 색부터 아무거나, 다시 열어도 같다", async enter => {
  await showGroups();
  expect(q(".agv-groups-head").textContent).toBe("그룹 3"); expect(makeBtn().disabled).toBe(true);
  for (const value of [" 주인공 ", "a".repeat(41), "가\u0001나"]) { await input(".agv-groups-make input", value); expect(makeBtn().disabled).toBe(true); }
  const make = async (name: string) => {
    await input(".agv-groups-make input", name);
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    if (enter) await act(async () => q(".agv-groups-make").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    else await click(makeBtn());
    random.mockRestore(); await tick();
    return remote.data!.groups!.find(g => g.name === name.trim())!;
  };
  await all(); const added = await make(" 소품 ");
  expect(added.color).toBe("#ef4444");
  expect(remote.data?.members).toEqual({ "a.png": added.id, "b.png": added.id, "c.png": added.id, gone: "g" });
  expect((q(".agv-groups-make input") as HTMLInputElement).value).toBe("");
  expect(bar()).not.toBeNull(); expect(q(`[data-group-row="${added.id}"] em`).textContent).toBe("3"); // 만든 그룹을 고른다
  await outside(); const empty = await make("빈 칸");
  expect(empty.color).toBe("#f97316"); // 이미 쓴 #ef4444 다음
  expect(remote.data?.members).toEqual({ "a.png": added.id, "b.png": added.id, "c.png": added.id, gone: "g" });
  expect(q(`[data-graph-anchor="grp:${empty.id}"] b`).textContent).toBe("0"); // 빈 그룹도 알약
  await undo(); expect(remote.data?.groups?.some(g => g.id === empty.id)).toBe(false); // 만들기 = 되돌리기 한 칸
  const saved = structuredClone(remote.data); await act(async () => root.render(null));
  await act(async () => root.render(<AssetGraphView key={props.place} {...props} />));
  expect(q(".agv-groups-head").textContent).toBe("그룹 4"); expect(q(`[data-group-row="${added.id}"] em`).textContent).toBe("3"); expect(remote.data).toEqual(saved);
});

it("조절판 그룹 줄 — 누르면 그 알약 고르기·✎/이름 두 번 클릭·점 = 판 밖 색 펼침·🗑", async () => {
  await showGroups();
  expect([...host.querySelectorAll<HTMLElement>(".agv-grow")].map(row => [row.querySelector(".nm")?.textContent, row.querySelector("em")?.textContent]))
    .toEqual([["주인공", "1"], ["배경", "0"], ["빈 그룹", "0"]]);
  expect(host.querySelector(".agv-grow button")?.textContent).toBe(""); // 넣기·빼기 단추 없음
  expect(host.textContent).not.toContain("넣기");
  await click(q('[data-group-row="other"]')); expect(bar()).not.toBeNull();
  await click(q('[data-group-row="other"] [aria-label="이름 바꾸기"]'));
  const field = '[data-group-row="other"] .agv-name-edit input';
  await input(field, "뒷배경"); await key(q(field), "Enter"); await tick();
  expect(remote.data?.groups?.find(g => g.id === "other")?.name).toBe("뒷배경"); expect(host.querySelector(field)).toBeNull();
  await mouse(q('[data-group-row="empty"] .nm'), "dblclick"); await key(q('[data-group-row="empty"] .agv-name-edit input'), "Escape");
  expect(host.querySelector('[data-group-row="empty"] .agv-name-edit')).toBeNull();
  await click(q('[data-group-row="other"] .gd')); expect(q(".agv-group-palette").parentElement).toBe(document.body);
  await click(q('.agv-group-palette [aria-label="그룹 #22c55e"]')); expect(document.querySelector(".agv-group-palette")).toBeNull();
  await tick(); expect(remote.data?.groups?.find(g => g.id === "other")?.color).toBe("#22c55e");
  await click(q('[data-group-row="empty"] [aria-label="그룹 지우기 · 카드는 그대로"]')); await tick();
  expect(remote.data?.groups?.map(g => g.id)).toEqual(["g", "other"]); expect(q(".agv-groups-head").textContent).toBe("그룹 2");
});

it("카드를 그룹 알약에 놓으면 넣고(옮기고) '그룹 없음'에 놓으면 빼며, 고정 풀기와 자료가 되돌리기 한 칸 · 같이 끈 노트는 제자리", async () => {
  const original = board(); await showGroups();
  const pins = () => readGraphPlace(props.store, props.place).pins;
  const far = { x: -3000, y: -3000 }; // 빈 곳에 놓기 = 지금처럼 옮겨 고정
  await drag("b.png", far); expect(host.querySelector(".agv-droptip")).toBeNull(); await drop(far); await tick();
  expect(pins()["b.png"]).toBeTruthy(); expect(graphNotesApi.put).not.toHaveBeenCalled();
  const at = clientOf("grp:other");
  await drag("b.png", at);
  expect(q(".agv-droptip").textContent).toBe("놓으면 '배경'에 넣기"); expect(pill("grp:other").classList.contains("drop")).toBe(true);
  expect(parseFloat(q(".agv-droptip").style.left)).toBeCloseTo(at.x + 16);
  await mouse(q('[data-graph-card="b.png"]'), "pointermove", { clientX: at.x + 2, clientY: at.y }); // 안내는 커서를 따라간다
  expect(parseFloat(q(".agv-droptip").style.left)).toBeCloseTo(at.x + 18);
  await drop({ x: at.x + 2, y: at.y }); await tick();
  expect(host.querySelector(".agv-droptip")).toBeNull(); expect(pill("grp:other").classList.contains("drop")).toBe(false);
  expect(remote.data?.members).toEqual({ ...original.members, "b.png": "other" }); expect(pins()["b.png"]).toBeUndefined();
  await undo(); expect(remote.data).toEqual(original); expect(pins()["b.png"]).toBeTruthy();
  await all(); const none = clientOf("@none");
  await drag("a.png", none); expect(q(".agv-droptip").textContent).toBe("놓으면 그룹에서 빼기");
  await drop(none); await tick();
  expect(remote.data?.members).toEqual({ gone: "g" }); expect(remote.data?.items).toEqual(original.items); expect(pins()["b.png"]).toBeUndefined();
});

// 묶음 리뷰 8 B1 — 마지막 이동 때 올라섰던 알약을 벗어나 놓았으면(놓기 직전 이동이 안 왔어도) 그 그룹에 넣지 않는다
it("넣을 그룹은 놓는 순간의 자리로 다시 잰다 — 알약 위를 지나 먼 곳에 놓으면 그룹은 그대로, 카드는 옮겨 고정", async () => {
  const original = board(); await showGroups();
  const at = clientOf("grp:other"), far = { x: -3000, y: -3000 };
  await drag("b.png", at); expect(pill("grp:other").classList.contains("drop")).toBe(true);
  await drop(far); await tick();
  expect(graphNotesApi.put).not.toHaveBeenCalled(); expect(remote.data?.members).toEqual(original.members);
  expect(readGraphPlace(props.store, props.place).pins["b.png"]).toBeTruthy();
});

// 묶음 리뷰 8 B3 — 텍스트 표시 끔은 알약 글자를 투명하게 한다. 이름 칸 글자는 물려받지 않고 보여야 한다(jsdom 은 바깥 CSS 를 계산하지 않아 규칙으로 본다)
it("텍스트 표시를 꺼도 알약 안 이름 칸의 글자는 보인다", () => {
  const css = readFileSync(new NodeURL("../src/styles/asset-graph.css", import.meta.url), "utf8");
  expect(css).toContain(".agv.agv-nolabel .agv-tag .agv-name-edit input { color: #f0f2f5; }");
  // 재확인 BR1 — 고른 알약은 바탕이 그룹 색이라 켰을 때(.agv-tag.sel)처럼 #111(흰색 그룹이면 흰 글자가 안 보임)
  expect(css).toContain(".agv.agv-nolabel .agv-tag.sel .agv-name-edit input { color: #111; }");
});

it("경로가 1000자를 넘는 카드는 넣지 않고 알리며 나머지만 넣는다", async () => {
  const long = "x".repeat(1001);
  await showGroups({ cards: graphCards(false, [], [], [long, "ok"].map(path => ({ path, name: "파일", type: "image" }))) });
  await all(); const at = clientOf("grp:other"); await drag("ok", at); await drop(at); await tick();
  expect(q(".agv-group-notice").textContent).toContain("1000자");
  expect(remote.data?.members?.ok).toBe("other"); expect(remote.data?.members?.[long]).toBeUndefined();
  await tick(2600); expect(host.querySelector(".agv-group-notice")).toBeNull();
});

it("50개면 만들기가 잠기고 51개 판도 줄 🗑 로 지워 저장할 수 있다", async () => {
  remote = { ...read({ v: 1, items: [], groups: Array.from({ length: 51 }, (_, i) => group(String(i), `그룹${i}`)), members: {} }), over_limit: true };
  await showGroups(); await input(".agv-groups-make input", "추가"); expect(makeBtn().disabled).toBe(true);
  await click(q('[data-group-row="50"] [aria-label="그룹 지우기 · 카드는 그대로"]')); await tick();
  expect(remote.data?.groups).toHaveLength(50); expect(host.querySelector(".agv-notes-status")).toBeNull();
  expect(makeBtn().disabled).toBe(true);
});

it("그룹 표식 없는 허브는 저장된 그룹 설정을 보존하며 키워드로 표시한다", async () => {
  setHubFeatures(["asset_graph_notes_v1"]); const store = makeStore("groups-test."); store.setJSON("graph.settings", { groupBy: "group" });
  await show({ store }); expect(mode()).toBe("키워드");
  expect(host.querySelector(".agv-groups")).toBeNull();
  expect([...host.querySelectorAll(".agv-seg button")].map(el => el.textContent)).toEqual(["키워드", "태그"]);
  expect(store.loadJSON<{ groupBy: string }>("graph.settings")?.groupBy).toBe("group");
  expect(host.querySelectorAll(".scene-tool-rail button")).toHaveLength(8);
  await click(q('[aria-label="파일명 표시"]')); await undo();
  expect(store.loadJSON<{ groupBy: string }>("graph.settings")?.groupBy).toBe("group");
});

it("받기 전·손상 판은 그룹 칸·막대·끌어 넣기가 없고 손상된 그룹 모드에도 안내가 있다", async () => {
  let resolve!: (value: GraphNotesRead) => void;
  vi.mocked(graphNotesApi.get).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  await showGroups(); expect(host.querySelector(".agv-groups")).toBeNull();
  await act(async () => resolve({ revision: 1, restore_generation: "gen", corrupt: true }));
  expect(q(".agv-notes-status").textContent).toContain("읽을 수 없어"); expect(mode()).toBe("그룹");
  expect(host.querySelector(".agv-groups")).toBeNull();
  await mouse(pill("@none"), "contextmenu", { button: 2 }); await pick("@none"); expect(bar()).toBeNull();
  const none = clientOf("@none"); await drag("a.png", none); expect(host.querySelector(".agv-droptip")).toBeNull();
});

it.each(["keyword", "tag"])("%s 모드는 그룹 막대·끌어 넣기가 없다", async groupBy => {
  await showAs(groupBy);
  await mouse(pill("@none"), "contextmenu", { button: 2 }); await pick("@none"); expect(bar()).toBeNull();
  const none = clientOf("@none"); await drag("a.png", none); expect(host.querySelector(".agv-droptip")).toBeNull();
  await drop(none); await tick(); expect(graphNotesApi.put).not.toHaveBeenCalled();
});

it("이름 칸 입력은 그래프·폴더 키를 막고, 막대 누름·휠은 판으로 가지 않는다", async () => {
  await showGroups();
  const keys = ["a", "h", "i", "u", "r", "g", "b", "d", "s", "c", "#", "Delete", "Backspace"];
  const bubble = vi.fn(); document.addEventListener("keydown", bubble);
  try {
    for (const name of keys) await key(q(".agv-groups-make input"), name);
    await key(q(".agv-groups-make input"), "a", { ctrlKey: true });
    await pick("grp:g"); await click(q('.agv-groupbar [aria-label="이름 바꾸기"]'));
    for (const name of keys) await key(q(".agv-name-edit input"), name);
    await key(q(".agv-name-edit input"), "z", { ctrlKey: true });
    expect(bubble).not.toHaveBeenCalled();
  } finally { document.removeEventListener("keydown", bubble); }
  await mouse(q(".agv-name-edit input"), "pointerdown"); expect(document.querySelector(".agv-name-edit input")).not.toBeNull();
  const world = q(".agv-world").style.transform;
  await act(async () => q(".agv-groupbar").dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 50 })));
  expect(q(".agv-world").style.transform).toBe(world);
  expect(graphNotesApi.put).not.toHaveBeenCalled();
  for (const fn of [props.onEnter, props.onPreview, props.onColor, props.onToggleDisabled, props.onSource, props.onComment]) expect(fn).not.toHaveBeenCalled();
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

it("지도 = 그룹 상자(그룹 색 옅은 면·테두리)와 그룹 점 색 · '그룹 없음'은 상자 없이 회색 점 · 키워드 모드는 상자 없음(Jay 12-04 ⑰ A)", async () => {
  const showMap = async (groupBy: string) => { const store = makeStore("groups-test."); store.setJSON("graph.settings", { groupBy, mapOpen: true }); await show({ store }); };
  await showMap("group");
  const boxes = [...host.querySelectorAll<HTMLElement>(".agv-map .agv-map-box")];
  expect(boxes.map(box => box.style.getPropertyValue("--gc"))).toEqual(["#ABCDEF"]); // 카드 든 그룹만(빈 그룹은 판에도 상자 없음), '그룹 없음' 상자 없음
  expect([parseFloat(boxes[0].style.width) > 2, parseFloat(boxes[0].style.height) > 2]).toEqual([true, true]);
  expect(host.querySelectorAll(".agv-map .agv-map-dot.c")).toHaveLength(3); // 그룹 점 셋(빈 그룹 포함) = 그룹 색
  expect(host.querySelectorAll(".agv-map .agv-map-dot:not(.c)")).toHaveLength(1); // 그룹 없음 = 회색 그대로
  expect(q(".agv-map").firstElementChild!.classList.contains("agv-map-box")).toBe(true); // 이음선·카드 밑
  await showMap("keyword");
  expect([host.querySelectorAll(".agv-map .agv-map-box").length, host.querySelectorAll(".agv-map .agv-map-dot.c").length]).toEqual([0, 0]);
});
