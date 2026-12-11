// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SceneBoard } from "../src/components/scene/SceneBoard";
import { applyCanvasEdit, type CanvasSnapshot } from "../src/features/canvas/edits";
import { lockedSceneCardIds, selectableSceneCards } from "../src/lib/sceneGroupSelection";
import { readStoredScene, type Scene, type SceneGroup } from "../src/lib/scenes";
import type { SceneGenDataApi } from "../src/lib/useSceneGenData";

const fixture = vi.hoisted(() => ({ data: null as unknown as SceneGenDataApi }));
vi.mock("../src/lib/useSceneGenData", () => ({ useSceneGenData: () => fixture.data }));
let host: HTMLDivElement, root: Root;
let frames: FrameRequestCallback[];
const changed = vi.fn(), generate = vi.fn(), colorBegin = vi.fn(() => null);
const rect = { x: 60, y: 80, w: 300, h: 240 };
const group = (locked = false): SceneGroup => ({ id: "g", name: "그룹", cardIds: ["a"], rect, locked });
const scene = (locked = false): Scene => ({ id: "lock", name: "캔버스", created_at: 1,
  cards: [{ id: "a", kind: "generation", x: 100, y: 120 }, { id: "b", kind: "text", text: "바깥", x: 500, y: 120 }],
  edges: [], groups: [group(locked)] });
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("격리 시험 네트워크 금지"))));
  vi.stubGlobal("WebSocket", class { constructor() { throw new Error("격리 시험 소켓 금지"); } });
  frames = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames[id - 1] = () => {}; });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const positioned = this.matches(".scene-card, .scene-group");
    const x = positioned ? parseFloat(this.style.left) || 0 : 0, y = positioned ? parseFloat(this.style.top) || 0 : 0;
    const width = positioned ? parseFloat(this.style.width) || 180 : 1000, height = positioned ? parseFloat(this.style.height) || 150 : 700;
    return { x, y, left: x, top: y, width, height, right: x + width, bottom: y + height, toJSON: () => ({}) };
  });
  localStorage.clear(); sessionStorage.clear(); changed.mockClear(); generate.mockClear(); colorBegin.mockClear();
  fixture.data = { genData: {}, genDataRef: { current: {} }, setGenData: () => {}, missingIds: new Set(), disabledIds: new Set(), refParents: {},
    colors: { begin: colorBegin, end: () => {}, currentIds: () => ["head-result"] } } as unknown as SceneGenDataApi;
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const show = (value = scene()) => act(async () => { root.render(<SceneBoard scene={value} onChange={changed} onGenerateCard={generate} />); });
const q = (selector: string) => host.querySelector<HTMLElement>(selector)!;
const mouse = (el: EventTarget, type: string, options: MouseEventInit = {}) => act(async () => {
  el.dispatchEvent(new MouseEvent(type, { button: 0, bubbles: true, cancelable: true, ...options }));
});
const tap = async (el: HTMLElement, options: MouseEventInit = {}) => { await mouse(el, "mousedown", options); await mouse(window, "mouseup", options); await mouse(el, "click", options); };
const key = (name: string, options: KeyboardEventInit = {}) => act(async () => {
  q(".scene-board").dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...options }));
});
const selectedCards = () => [...host.querySelectorAll<HTMLElement>(".scene-card.sel")].map(el => el.dataset.id);
const latest = () => changed.mock.calls.at(-1)?.[0] as CanvasSnapshot;

it("잠긴 멤버는 겹친 그룹·없는 ID·분리 창 인계 선택에서도 정제하고 옛 씬은 잠기지 않는다", () => {
  const cards = scene().cards, groups = [group(true), { id: "other", name: "겹침", cardIds: ["a", "b"] }];
  expect([...lockedSceneCardIds(groups)]).toEqual(["a"]);
  expect([...selectableSceneCards(new Set(["a", "b", "missing"]), cards, groups)]).toEqual(["b"]);
  const old = readStoredScene({ ...scene(), groups: [{ id: "g", name: "옛 그룹", cardIds: ["a"] }] });
  expect(old.groups![0].locked).toBeUndefined();
  expect(readStoredScene(JSON.parse(JSON.stringify(scene(true)))).groups![0].locked).toBe(true);
  expect(readStoredScene({ ...scene(), groups: [{ ...group(), locked: "true" }] }).groups![0].locked).toBeUndefined();
});

it("잠금 명령은 바뀜 없으면 Undo 걸음을 만들지 않고 삭제는 카드·선·채널·그룹을 한 번에 정리한다", () => {
  const current: CanvasSnapshot = { cards: [...scene().cards, { id: "i", kind: "input", x: 0, y: 0, channel: "a" }],
    edges: [{ id: "e", from: "a", to: "b" }], groups: [group()] };
  const locked = applyCanvasEdit(current, { type: "lockGroups", groupIds: ["g"], locked: true }, {})!;
  expect(locked.policy).toBe("user");
  expect(applyCanvasEdit(locked.snapshot, { type: "lockGroups", groupIds: ["g"], locked: true }, {})).toBeNull();
  const deleted = applyCanvasEdit(current, { type: "deleteGroups", groupIds: ["g"] }, {})!;
  expect(deleted.snapshot.cards.map(card => card.id)).toEqual(["b", "i"]);
  expect(deleted.snapshot.cards[1].channel).toBeUndefined();
  expect(deleted.snapshot.edges).toEqual([]); expect(deleted.snapshot.groups).toEqual([]);
  expect(applyCanvasEdit(current, { type: "removeGroups", groupIds: ["g"] }, {})!.snapshot.cards).toBe(current.cards);
});

it("잠긴 카드 누름은 그룹 선택·토글만 하고 직접 보낸 실행 click도 막는다", async () => {
  await show(scene(true));
  expect(q('.scene-card[data-id="a"]').hasAttribute("inert")).toBe(true);
  expect(host.querySelector(".scene-group-resize")).toBeNull();
  const shield = q(".scene-group-lock-shield");
  await tap(shield);
  expect(selectedCards()).toEqual([]);
  expect(q(".scene-group").dataset.selected).toBe("true");
  expect(q(".scene-group-toolbar").querySelectorAll("button")).toHaveLength(1);
  await tap(shield, { ctrlKey: true }); expect(q(".scene-group").dataset.selected).toBe("false");
  const button = document.createElement("button"); button.textContent = "생성"; button.addEventListener("click", generate);
  q('.scene-card[data-id="a"]').append(button);
  await mouse(button, "click"); expect(generate).not.toHaveBeenCalled();
  await mouse(q('.scene-card[data-id="a"]'), "dblclick");
  expect(selectedCards()).toEqual([]);
});

it("색 단축키는 잠긴 그룹·Head를 건너뛰고 함께 고른 열린 그룹만 바꾼다", async () => {
  const value = scene(true);
  value.groups!.push({ id: "open", name: "열림", cardIds: ["b"], rect: { ...rect, x: 450 } });
  await show(value); await tap(q('.scene-group-hd[data-group-id="g"]')); await key("r");
  expect(changed).not.toHaveBeenCalled();
  await tap(q('.scene-group-hd[data-group-id="open"]'), { ctrlKey: true }); await key("r");
  expect(latest().groups.find(group => group.id === "g")!.color).toBeUndefined();
  expect(latest().groups.find(group => group.id === "open")!.color).toBeTruthy();
  const result = { id: "head-result", color: null };
  fixture.data.genData = { "head-result": result } as never;
  fixture.data.genDataRef.current = fixture.data.genData;
  await show({ ...value, groups: [], cards: [{ id: "h", kind: "head", text: "잠김", locked: true, color: "#e8c341", genId: "head-result", x: 100, y: 120 }] });
  await tap(q('.scene-card[data-id="h"]')); changed.mockClear(); await key("r");
  expect(changed).not.toHaveBeenCalled(); expect(colorBegin).not.toHaveBeenCalled();
  expect(q(".scene-headnode-text").style.color).toBe("rgb(232, 195, 65)");
});

it("그룹 삭제는 다른 잠긴 그룹과 겹친 카드·연결·채널을 보존한다", () => {
  const current: CanvasSnapshot = { cards: [...scene().cards, { id: "i", kind: "input", x: 0, y: 0, channel: "a" }],
    edges: [{ id: "e", from: "a", to: "i" }], groups: [group(), { id: "locked", name: "겹친 잠김", locked: true, cardIds: ["a"] }] };
  const deleted = applyCanvasEdit(current, { type: "deleteGroups", groupIds: ["g"] }, {})!;
  expect(deleted.snapshot.cards.map(card => card.id)).toEqual(["a", "b", "i"]);
  expect(deleted.snapshot.cards[2].channel).toBe("a"); expect(deleted.snapshot.edges).toEqual(current.edges);
  expect(deleted.snapshot.groups).toEqual([current.groups[1]]);
});

it("그룹 삭제 뒤 Undo해도 지운 카드의 리스트 행 선택이 되살아나지 않는다", async () => {
  const value = scene(); value.cards[1] = { id: "b", kind: "generation", x: 500, y: 120 };
  value.cards.push({ id: "L", kind: "list", x: 100, y: 450 });
  value.edges = [{ id: "e1", from: "a", to: "L" }, { id: "e2", from: "b", to: "L" }];
  await show(value);
  await mouse(q('.scene-listrow[data-reid="a"]'), "click"); expect(host.querySelector(".scene-listrow.selrow")).not.toBeNull();
  await tap(q(".scene-group-hd")); await tap(q('[title="그룹과 카드 삭제"]'));
  await key("z", { ctrlKey: true });
  expect(q('.scene-listrow[data-reid="a"]')).not.toBeNull(); expect(host.querySelector(".scene-listrow.selrow")).toBeNull();
});

it("Ctrl+A·범위 선택은 잠긴 카드를 빼고 Delete도 바깥 카드만 지운다", async () => {
  await show(scene(true)); await key("a", { ctrlKey: true }); expect(selectedCards()).toEqual(["b"]);
  await key("Escape");
  await mouse(q(".scene-board"), "mousedown", { clientX: 0, clientY: 0 });
  await mouse(window, "mousemove", { clientX: 900, clientY: 600, buttons: 1 });
  await act(async () => { frames.splice(0).forEach(callback => callback(0)); });
  expect(q('.scene-card[data-id="a"]').classList.contains("sel")).toBe(false);
  await mouse(window, "mouseup", { clientX: 900, clientY: 600 });
  expect(selectedCards()).toEqual(["b"]);
  await key("Delete"); expect(latest().cards.map(card => card.id)).toEqual(["a"]);
});

it("선택된 멤버는 잠그는 즉시 빠지고 잠금·풀기·그룹 삭제를 각각 Undo 한 번으로 되돌린다", async () => {
  await show();
  await mouse(q(".scene-board"), "mousedown", { clientX: 0, clientY: 0 });
  await mouse(window, "mousemove", { clientX: 900, clientY: 600, buttons: 1 });
  await act(async () => { frames.splice(0).forEach(callback => callback(0)); });
  await mouse(window, "mouseup", { clientX: 900, clientY: 600 });
  expect(selectedCards()).toEqual(["a", "b"]);
  await tap(q('[title="잠그기"]'));
  expect(selectedCards()).toEqual(["b"]); expect(latest().groups[0].locked).toBe(true);
  await key("z", { ctrlKey: true }); expect(latest().groups[0].locked).toBeFalsy(); expect(selectedCards()).toEqual([]);
  await tap(q(".scene-group-hd")); await tap(q('[title="잠그기"]')); await tap(q('[title="잠금 풀기"]'));
  expect(latest().groups[0].locked).toBe(false);
  await key("z", { ctrlKey: true }); expect(latest().groups[0].locked).toBe(true);
  await tap(q(".scene-group-hd")); await tap(q('[title="잠금 풀기"]')); await tap(q('[title="그룹과 카드 삭제"]'));
  expect(host.querySelector(".scene-group")).toBeNull(); expect(host.querySelector('.scene-card[data-id="a"]')).toBeNull();
  await key("z", { ctrlKey: true }); expect(host.querySelector(".scene-group")).not.toBeNull(); expect(host.querySelector('.scene-card[data-id="a"]')).not.toBeNull();
});

it("잠긴 알약·테두리는 이동하지 않고 알약 더블클릭 이름 변경은 된다", async () => {
  await show(scene(true));
  for (const selector of [".scene-group-hd", ".scene-group-edge"]) {
    await mouse(q(selector), "mousedown", { clientX: 80, clientY: 60 });
    await mouse(window, "mousemove", { clientX: 300, clientY: 300, buttons: 1 });
    await act(async () => { frames.splice(0).forEach(callback => callback(0)); });
    await mouse(window, "mouseup"); expect(q(".scene-group").style.left).toBe("60px");
  }
  await mouse(q(".scene-group-hd"), "dblclick"); expect(host.querySelector(".scene-group-name-input")).not.toBeNull();
});

it("테두리 안쪽 끝의 누름은 그룹을 고르고 카드 위 누름은 카드를 고른다", async () => {
  const value = scene();
  value.cards[0] = { id: "a", kind: "text", text: "테두리에 걸친 카드", x: 60, y: 85 };
  await show(value);
  const group = q(".scene-group"), edge = q(".scene-group-edge.edge-top");
  expect(group.style.getPropertyValue("--scene-group-edge-half")).toBe("12px");
  await mouse(edge, "mousedown", { clientX: 200, clientY: 91.9 }); await mouse(window, "mouseup", { clientX: 200, clientY: 91.9 });
  expect(group.classList.contains("selected")).toBe(true); expect(selectedCards()).toEqual([]);
  await mouse(q('.scene-card[data-id="a"]'), "mousedown", { clientX: 100, clientY: 90 }); await mouse(window, "mouseup", { clientX: 100, clientY: 90 });
  expect(selectedCards()).toEqual(["a"]); expect(group.classList.contains("selected")).toBe(false);
  await key("Escape");
  await mouse(q(".scene-board"), "mousedown", { clientX: 300, clientY: 250 }); await mouse(window, "mouseup", { clientX: 300, clientY: 250 });
  expect(group.classList.contains("selected")).toBe(false); expect(selectedCards()).toEqual([]);
});

it("여러 그룹을 고르면 첫 그룹 위 막대 하나로 접기·색·Fit·잠금·풀기·해제를 함께 적용한다", async () => {
  const value = scene();
  value.groups!.push({ id: "second", name: "둘째", cardIds: ["b"], rect: { ...rect, x: 450 } });
  await show(value);
  await tap(q('.scene-group-hd[data-group-id="second"]'));
  await tap(q('.scene-group-hd[data-group-id="g"]'), { ctrlKey: true });
  expect(host.querySelectorAll(".scene-group-toolbar")).toHaveLength(1);
  const toolbar = q(".scene-group-toolbar"); expect(toolbar.parentElement).toBe(q(".scene-board"));
  expect(toolbar.style.transform).toContain("translate(210px,");
  expect(toolbar.querySelectorAll("button")).toHaveLength(6);
  // 순서 = 색 ▾ │ 접기(글자) Ungroup Fit │ 지우기 잠금 (Jay 12-11 시안 A)
  const labels = () => [...q(".scene-group-toolbar").querySelectorAll("button")].map(button => button.textContent);
  expect(labels()).toEqual(["▾", "Collapse", "Ungroup", "Fit", "", ""]);
  await tap(q('[title="선택 그룹 2개 접기"]')); expect(latest().groups.every(group => group.collapsed)).toBe(true);
  expect(labels()[1]).toBe("Expand");
  await tap(q('[title="선택 그룹 2개 펼치기"]')); expect(latest().groups.every(group => !group.collapsed)).toBe(true);
  await tap(q('[title="선택 그룹 2개 그룹 색"]'));
  // 그룹 색 펼침 = 캔버스 색 펼침 한 모양(진한 11 + 옅은 10 + 직접 고르기 + 색 없음, Jay 12-01)
  expect([...host.querySelectorAll(".scene-palette .scene-palette-row")].map(row => row.querySelectorAll("button.scene-palette-dot").length)).toEqual([11, 11]);
  expect(q(".scene-palette button.scene-palette-dot.none").getAttribute("aria-label")).toBe("색 없음");
  const color = q(".scene-palette-dot").title; await tap(q(".scene-palette-dot")); expect(latest().groups.every(group => group.color === color)).toBe(true);
  expect(q('.scene-group-hd[data-group-id="g"]').style.color).toBe("rgb(19, 20, 22)"); // 흰 바탕 = 검정 글자
  const canvas = q(".scene-canvas"), previous = canvas.style.transform;
  await tap(q(".scene-group-fit")); expect(canvas.style.transform).toBe(previous);
  expect(latest().groups.every(group => !group.rect)).toBe(true);
  expect(q(".scene-group-fit").textContent).toBe("Fit"); expect(q(".scene-group-fit svg")).not.toBeNull();
  expect(q(".scene-group-ungroup").textContent).toBe("Ungroup"); expect(q(".scene-group-ungroup svg")).not.toBeNull();
  await tap(q('[title="선택 그룹 2개 잠그기"]')); expect(latest().groups.every(group => group.locked)).toBe(true);
  expect(q(".scene-group-toolbar").querySelectorAll("button")).toHaveLength(1);
  await tap(q('[title="선택 그룹 2개 잠금 풀기"]')); expect(latest().groups.every(group => !group.locked)).toBe(true);
  await tap(q('[title="선택 그룹 2개 그룹 해제(카드는 유지)"]')); expect(latest().groups).toEqual([]);
  expect(host.querySelectorAll(".scene-card")).toHaveLength(2);
});

it("Fit은 자동 틀로 돌아가고 한 번의 Undo로 수동 틀을 되살리며 이미 자동이면 걸음이 없다", async () => {
  await show(); await tap(q(".scene-group-hd"));
  expect(host.querySelector(".scene-group-count")).toBeNull();
  const canvas = q(".scene-canvas"), camera = canvas.style.transform;
  await tap(q(".scene-group-fit"));
  expect(latest().groups[0].rect).toBeUndefined(); expect(q(".scene-group").style.left).toBe("84px");
  expect(canvas.style.transform).toBe(camera);
  changed.mockClear(); await tap(q(".scene-group-fit")); expect(changed).not.toHaveBeenCalled();
  await key("z", { ctrlKey: true }); expect(latest().groups[0].rect).toEqual(rect); expect(canvas.style.transform).toBe(camera);
});

it("Fit 명령은 잠긴 그룹·빈 그룹·없는 멤버를 건너뛰고 접힌 그룹은 rect만 지운다", () => {
  const value = scene();
  const groups = [group(true), { ...group(), id: "fold", collapsed: true }, { ...group(), id: "empty", cardIds: [] }, { ...group(), id: "gone", cardIds: ["missing"] }];
  const current = { cards: value.cards, edges: [], groups };
  const result = applyCanvasEdit(current, { type: "fitGroups", groupIds: groups.map(group => group.id) }, {})!;
  expect(result.snapshot.groups[0]).toEqual(groups[0]);
  expect(result.snapshot.groups[1]).toMatchObject({ id: "fold", collapsed: true, cardIds: ["a"] }); expect(result.snapshot.groups[1].rect).toBeUndefined();
  expect(result.snapshot.groups.slice(2)).toEqual(groups.slice(2)); expect(result.snapshot.cards).toBe(current.cards);
  expect(applyCanvasEdit(result.snapshot, { type: "fitGroups", groupIds: groups.map(group => group.id) }, {})).toBeNull();
});

it("잠긴 카드의 포트 시작·새 연결 놓기를 거절하고 가운데 누름·휠은 보드로 보낸다", async () => {
  const value = scene(true); value.cards[1] = { id: "b", kind: "model", x: 500, y: 120 };
  await show(value);
  await mouse(q('.scene-card[data-id="a"] .scene-port.out'), "mousedown");
  expect(host.querySelector(".scene-edge.temp")).toBeNull();
  await mouse(q('.scene-card[data-id="b"] .scene-port.out'), "mousedown");
  expect(host.querySelector(".scene-edge.temp")).not.toBeNull();
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => q('.scene-card[data-id="a"]') });
  try { await mouse(window, "mouseup"); } finally { delete (document as unknown as { elementFromPoint?: unknown }).elementFromPoint; }
  expect(host.querySelector(".scene-edge.temp")).toBeNull(); expect(changed).not.toHaveBeenCalled();
  const middle = new MouseEvent("mousedown", { button: 1, bubbles: true, cancelable: true });
  const bubbled = vi.fn(); q(".scene-board").addEventListener("mousedown", bubbled);
  await act(async () => q(".scene-group-lock-shield").dispatchEvent(middle)); expect(bubbled).toHaveBeenCalledTimes(1);
  await mouse(window, "mouseup", { button: 1 });
  const wheeled = vi.fn(); q(".scene-board").addEventListener("wheel", wheeled);
  await act(async () => q(".scene-group-lock-shield").dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 40 })));
  expect(wheeled).toHaveBeenCalledTimes(1);
});

it("선택 그룹 중 하나만 잠겨 있어도 풀기 단추 하나만 보이고 모두 풀린다", async () => {
  const value = scene(true); value.groups!.push({ id: "open", name: "열림", cardIds: ["b"], rect: { ...rect, x: 450 } });
  await show(value); await tap(q(".scene-group-lock-shield")); await tap(q('.scene-group-hd[data-group-id="open"]'), { ctrlKey: true });
  expect(q(".scene-group-toolbar").querySelectorAll("button")).toHaveLength(1);
  await tap(q('[title="선택 그룹 2개 잠금 풀기"]')); expect(latest().groups.every(group => !group.locked)).toBe(true);
});

it("막대는 보드 capture에서도 초점을 옮기지 않고 받은 잠금은 카드 안 편집·초점을 끝낸다", async () => {
  const value = scene(); value.cards[0] = { id: "a", kind: "text", text: "편집", x: 100, y: 120 };
  await show(value); await tap(q(".scene-group-hd"));
  const input = document.createElement("input"); host.append(input); input.focus();
  await mouse(q('[title="접기"]'), "mousedown"); expect(document.activeElement).toBe(input);
  await mouse(q('.scene-card[data-id="a"] .scene-textview-inline'), "dblclick");
  expect(host.querySelector(".scene-textfloat")).not.toBeNull();
  const editor = q('[contenteditable="plaintext-only"]'); expect(document.activeElement).toBe(editor);
  await show({ ...value, groups: [group(true)] });
  expect(document.activeElement).not.toBe(editor); expect(host.querySelector(".scene-textfloat")).toBeNull();
});
