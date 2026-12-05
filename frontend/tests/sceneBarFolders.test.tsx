// @vitest-environment jsdom
// 탭 폴더(Jay 2026-11-11 시안 v4) — '+' 우클릭 [씬 추가 · 폴더 추가], 탭을 폴더 위에 끌어 넣고, 폴더 목록에서 끌어 탭 줄로 되돌린다.
//  넣고 빼는 단추는 없다(끌기만). 저장은 onTabFolder 연산 하나로 넘긴다 — 여기서는 어떤 연산을 보내는지만 본다.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { SceneBar } from "../src/components/scene/SceneBar";
import type { Scene } from "../src/lib/scenes";
import type { TabFolder } from "../src/lib/sceneWorkspace";
import type { WorkspaceContext } from "../src/types";

const F: TabFolder = { id: "F", name: "Act_01" };
const scene = (id: string, folder?: TabFolder): Scene => ({ id, name: id, cards: [], edges: [], created_at: 0, ...(folder ? { tabFolder: folder } : {}) });
const personal: WorkspaceContext = { scope: "personal", id: null, name: null };
const onTabFolder = vi.fn();
const onReorder = vi.fn();
const onSelect = vi.fn();
const onAdd = vi.fn();
let host: HTMLDivElement;
let root: Root;

const rect = (left: number, top: number, width: number, height: number) =>
  ({ left, right: left + width, top, bottom: top + height, width, height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;

// 탭 줄 칸을 가로 한 줄(폭 100)로 둔다 — jsdom 은 자리를 재 주지 않는다
const layout = () => {
  vi.spyOn(host.querySelector<HTMLElement>(".scene-bar")!, "getBoundingClientRect").mockReturnValue(rect(0, 0, 600, 30));
  [...host.querySelectorAll<HTMLElement>(".scene-bar .scene-tab-wrap, .scene-bar .scene-tab-folder")].forEach((el, index) => {
    vi.spyOn(el, "getBoundingClientRect").mockReturnValue(rect(index * 100, 0, 100, 30));
  });
};

const mount = (scenes: Scene[], activeId: string | null, withFolders = true) => {
  act(() => root.render(
    <SceneBar scenes={scenes} activeId={activeId} workspaceContext={personal} onSelect={onSelect} onAdd={onAdd}
      onRename={vi.fn()} onDelete={vi.fn()} onReorder={onReorder} onAssignWorkspace={vi.fn()} onTabFolder={withFolders ? onTabFolder : undefined} />,
  ));
  layout();
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("Unexpected network in isolated UI test"))));
  [onTabFolder, onReorder, onSelect, onAdd].forEach((fn) => fn.mockClear());
  localStorage.clear(); // 폴더마다 마지막으로 연 탭(STORAGE_KEYS.tabFolderShown)이 시험끼리 섞이지 않게
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

let transfer: DataTransfer;
const sendDrag = (type: string, target: EventTarget, init: MouseEventInit) => {
  if (type === "dragstart") {
    const values = new Map<string, string>();
    transfer = { types: [], effectAllowed: "uninitialized", dropEffect: "none", setDragImage: vi.fn(),
      setData: (key, value) => { values.set(key, value); (transfer.types as string[]).push(key); }, getData: key => values.get(key) ?? "" } as unknown as DataTransfer;
  }
  const event = Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true, ...init }), { dataTransfer: transfer });
  act(() => { target.dispatchEvent(event); });
  if (type === "drop") act(() => target.dispatchEvent(Object.assign(new MouseEvent("dragend", { bubbles: true, ...init }), { dataTransfer: transfer })));
};
const drag = (target: Element, from: [number, number], to: [number, number]) => {
  sendDrag("dragstart", target, { clientX: from[0], clientY: from[1] });
  sendDrag("dragover", target, { clientX: to[0], clientY: to[1] });
  sendDrag("drop", target, { clientX: to[0], clientY: to[1] });
};
const contextMenu = (target: Element) => act(() => {
  target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 40 }));
});
const tab = (id: string) => host.querySelector<HTMLElement>(`[data-scene-tab="${id}"] .scene-tab`);
const folderChip = () => host.querySelector<HTMLElement>(".scene-tab-folder");
const menuItems = () => [...document.querySelectorAll<HTMLElement>(".scene-tab-menu .scene-tab-menu-item")];
const itemNamed = (text: string) => menuItems().find((el) => el.textContent?.includes(text));
const nameInput = () => document.querySelector<HTMLInputElement>('input[aria-label="폴더 이름"]');
const type = (value: string) => act(() => {
  const el = nameInput()!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
});
const enter = () => act(() => { nameInput()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });

it("'+' 우클릭 = [씬 추가 · 폴더 추가] · 씬 추가는 지금 '+' 와 같다 · 폴더 기능이 없으면 메뉴도 없다", () => {
  mount([scene("s1")], "s1");
  contextMenu(host.querySelector(".scene-add")!);
  expect(menuItems().map((el) => el.textContent)).toEqual(["씬 추가", "폴더 추가"]);
  act(() => { itemNamed("씬 추가")!.click(); });
  expect(onAdd).toHaveBeenCalledTimes(1);
  expect(menuItems()).toEqual([]);

  mount([scene("s1")], "s1", false);
  contextMenu(host.querySelector(".scene-add")!);
  expect(menuItems()).toEqual([]);
});

// React 의 마우스 들어감·나감은 mouseover/mouseout 쌍에서 relatedTarget 으로 만든다
const pointerMove = (from: Element | null, to: Element) => act(() => {
  if (from) from.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: to }));
  else to.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: null }));
});

it("'+' 에 마우스를 올리면 '+' 밑에 메뉴(Jay 12-02) · 메뉴로 옮겨 가도 그대로 · 둘 다 벗어나면 잠깐 뒤 닫힘 · 폴더 기능이 없으면 없음", () => {
  vi.useFakeTimers();
  mount([scene("s1")], "s1");
  const add = host.querySelector<HTMLElement>(".scene-add")!;
  vi.spyOn(add, "getBoundingClientRect").mockReturnValue(rect(300, 4, 28, 28));
  pointerMove(null, add);
  expect(menuItems().map((el) => el.textContent)).toEqual(["씬 추가", "폴더 추가"]);
  const menu = document.querySelector<HTMLElement>(".scene-tab-menu")!;
  expect([menu.style.left, menu.style.top]).toEqual(["300px", "36px"]);
  expect(onAdd).not.toHaveBeenCalled();

  pointerMove(add, menu); // '+' → 메뉴: 틈을 지나는 사이 닫히지 않는다
  act(() => { vi.advanceTimersByTime(1000); });
  expect(menuItems()).toHaveLength(2);

  pointerMove(menu, document.body); // 메뉴 밖으로
  act(() => { vi.advanceTimersByTime(200); });
  expect(menuItems()).toHaveLength(2);
  act(() => { vi.advanceTimersByTime(100); });
  expect(menuItems()).toEqual([]);

  mount([scene("s1")], "s1", false);
  pointerMove(null, host.querySelector(".scene-add")!);
  expect(menuItems()).toEqual([]);
  vi.useRealTimers();
});

it("폴더 추가 = 줄 맨 끝에 빈 폴더, 이름이 골라진 채 열린다 · Enter 로 이름 · 빈 폴더는 저장 연산을 보내지 않는다", () => {
  mount([scene("s1")], "s1");
  contextMenu(host.querySelector(".scene-add")!);
  act(() => { itemNamed("폴더 추가")!.click(); });
  expect(nameInput()?.value).toBe("새 폴더");
  expect(document.activeElement).toBe(nameInput());
  type("Act_09");
  enter();
  expect(nameInput()).toBeNull();
  expect(folderChip()?.textContent).toBe("Act_09");
  // 탭·폴더는 도는 칸(.scene-tabscroll, 12-02 넘김) 안, ＋ 는 칸 밖
  const order = [...host.querySelectorAll(".scene-tabscroll > *, .scene-bar > .scene-add")].map((el) => el.className.split(" ")[0]).filter((c) => c.startsWith("scene-tab") || c === "scene-add");
  expect(order).toEqual(["scene-tab-wrap", "scene-tab-folder", "scene-add"]);
  expect(onTabFolder).not.toHaveBeenCalled();
});

it("탭을 폴더 가운데에 놓으면 그 폴더 마지막 탭 뒤로 넣는다 · 폴더 가장자리는 지금처럼 순서만 바꾼다", () => {
  mount([scene("s1"), scene("s2", F), scene("s3"), scene("s4")], "s1"); // 줄: s1 | 폴더(s2) | s3 | s4
  sendDrag("dragstart", tab("s4")!, { clientX: 350, clientY: 15 });
  sendDrag("dragover", tab("s4")!, { clientX: 150, clientY: 15, buttons: 1 });
  expect(folderChip()!.classList.contains("drop")).toBe(true);
  expect(host.querySelector(".scene-drop-line")).toBeNull();
  sendDrag("drop", tab("s4")!, { clientX: 150, clientY: 15 });
  expect(onTabFolder).toHaveBeenCalledExactlyOnceWith({ type: "put", id: "s4", folder: F, beforeId: "s3" });
  expect(onReorder).not.toHaveBeenCalled();

  drag(tab("s4")!, [350, 15], [105, 15]); // 폴더 왼쪽 끝 = 폴더 앞(첫 탭 s2 앞)
  expect(onReorder).toHaveBeenCalledExactlyOnceWith({ id: "s4", beforeId: "s2" });
  expect(onTabFolder).toHaveBeenCalledTimes(1);
});

it("끄는 동안 탭 줄이 옆으로 돌면 지금 자리로 다시 잰다 — 옛 자리의 폴더에 넣지 않는다(묶음 리뷰 4 C2)", () => {
  mount([scene("s1"), scene("s2", F), scene("s3"), scene("s4")], "s1"); // 줄: s1 | 폴더(s2) | s3 | s4
  sendDrag("dragstart", tab("s4")!, { clientX: 350, clientY: 15 });
  sendDrag("dragover", tab("s4")!, { clientX: 140, clientY: 15, buttons: 1 });
  expect(folderChip()!.classList.contains("drop")).toBe(true); // 140 = 폴더 가운데
  // 휠로 줄이 100px 돌아 140 자리에 s3 가 온다
  [...host.querySelectorAll<HTMLElement>(".scene-bar .scene-tab-wrap, .scene-bar .scene-tab-folder")].forEach((el, index) => {
    vi.spyOn(el, "getBoundingClientRect").mockReturnValue(rect(index * 100 - 100, 0, 100, 30));
  });
  act(() => { host.querySelector(".scene-tabscroll")!.dispatchEvent(new Event("scroll")); });
  sendDrag("drop", tab("s4")!, { clientX: 140, clientY: 15 });
  expect(onTabFolder).not.toHaveBeenCalled();
  expect(onReorder).toHaveBeenCalledExactlyOnceWith({ id: "s4", beforeId: "s3" });
});

it("폴더를 누르면 안의 탭 목록 · 줄을 누르면 그 탭이 열리고 목록은 닫힌다", () => {
  mount([scene("s1"), scene("s2", F), scene("s3", F)], "s1");
  expect(host.querySelectorAll(".scene-tabscroll > .scene-tab-wrap")).toHaveLength(1); // 폴더 안 탭은 줄에 없다
  expect(folderChip()!.textContent).toBe("Act_012");
  act(() => { folderChip()!.click(); });
  expect(menuItems().map((el) => el.textContent)).toEqual(["s2", "s3"]);
  act(() => { itemNamed("s3")!.click(); });
  expect(onSelect).toHaveBeenCalledExactlyOnceWith("s3");
  expect(menuItems()).toEqual([]);
});

it("목록의 탭을 탭 줄에 끌어 놓으면 폴더에서 빼서 그 자리로 · 줄 밖에 놓으면 취소", async () => {
  mount([scene("s1"), scene("s2", F), scene("s3", F)], "s1"); // 줄: s1 | 폴더
  act(() => { folderChip()!.click(); });
  drag(itemNamed("s3")!, [150, 60], [20, 15]); // s1 앞
  expect(onTabFolder).toHaveBeenCalledExactlyOnceWith({ type: "put", id: "s3", folder: null, beforeId: "s1" });
  expect(menuItems()).toEqual([]); // 끈 뒤 목록은 닫힌다

  await act(async () => { await new Promise((done) => setTimeout(done, 0)); }); // 끌기에 딸린 click 삼키기가 풀릴 때까지
  act(() => { folderChip()!.click(); });
  drag(itemNamed("s2")!, [150, 60], [150, 300]); // 캔버스 위 — 놓을 곳 없음
  expect(onTabFolder).toHaveBeenCalledTimes(1);
  expect(menuItems().map((el) => el.textContent)).toEqual(["s2", "s3"]); // 취소면 목록은 그대로 열려 있다
});

it("보는 탭이 폴더 안이면 폴더 칸과 붙은 한 덩어리(A안) · 그 탭을 줄의 다른 자리에 놓으면 폴더에서 빠진다", () => {
  mount([scene("s1"), scene("s2", F), scene("s3", F)], "s2");
  const row = [...host.querySelectorAll<HTMLElement>(".scene-bar .scene-tab-wrap, .scene-bar .scene-tab-folder")];
  expect(row.map((el) => el.dataset.sceneTab ?? `f:${el.dataset.tabFolder}`)).toEqual(["s1", "f:F", "s2"]);
  const join = host.querySelector(".scene-tab-folder-join")!;
  expect([...join.children].map((el) => el.className.split(" ")[0])).toEqual(["scene-tab-folder", "scene-tab-wrap"]);
  expect(join.querySelector('[data-scene-tab="s2"]')?.classList.contains("on")).toBe(true);
  expect(folderChip()!.classList.contains("has-cur")).toBe(true);
  drag(tab("s2")!, [250, 15], [20, 15]);
  expect(onTabFolder).toHaveBeenCalledExactlyOnceWith({ type: "put", id: "s2", folder: null, beforeId: "s1" });
});

it("폴더 밖 탭을 골라도 그 폴더에서 마지막으로 연 탭은 폴더 칸 옆에 회색 알약으로 남는다 · 새로 그려도(이 브라우저 저장)", () => {
  const scenes = [scene("s1"), scene("s2", F), scene("s3", F)];
  mount(scenes, "s2");
  expect(host.querySelector(".scene-tab-folder-join")!.classList.contains("cur")).toBe(true);
  mount(scenes, "s1"); // 폴더 밖 탭을 골랐다
  const join = host.querySelector(".scene-tab-folder-join")!;
  expect(join.classList.contains("cur")).toBe(false);
  expect(join.querySelector("[data-scene-tab]")?.getAttribute("data-scene-tab")).toBe("s2");
  expect(join.querySelector('[data-scene-tab="s2"]')?.classList.contains("on")).toBe(false);
  expect(folderChip()!.classList.contains("has-cur")).toBe(false);

  act(() => root.unmount()); // 앱을 새로 연 것처럼
  root = createRoot(host);
  mount(scenes, "s1");
  expect(host.querySelector(".scene-tab-folder-join [data-scene-tab]")?.getAttribute("data-scene-tab")).toBe("s2");
  act(() => { tab("s2")!.click(); }); // 회색 알약의 탭을 누르면 그 씬이 열린다
  expect(onSelect).toHaveBeenCalledExactlyOnceWith("s2");
});

it("덩어리 안(폴더 칸과 보는 탭 사이)에는 삽입선을 긋지 않는다 — 다른 탭을 거기 놓으면 덩어리 뒤로", () => {
  mount([scene("s1"), scene("s2", F), scene("s3"), scene("s4")], "s2"); // 줄: s1 | [폴더 s2] | s3 | s4
  sendDrag("dragstart", tab("s4")!, { clientX: 450, clientY: 15 });
  sendDrag("dragover", tab("s4")!, { clientX: 210, clientY: 15, buttons: 1 }); // 보는 탭 s2 왼쪽 반
  expect(host.querySelector(".scene-tab-folder-join .scene-drop-line")).toBeNull();
  expect(host.querySelector(".scene-drop-line")?.nextElementSibling?.getAttribute("data-scene-tab")).toBe("s3");
  sendDrag("drop", tab("s4")!, { clientX: 210, clientY: 15 });
  expect(onReorder).toHaveBeenCalledExactlyOnceWith({ id: "s4", beforeId: "s3" });
});

it("폴더 목록 안에서 위아래로 끌면 폴더 안 순서(order) · 삽입선은 줄 테두리로 · 맨 아래 줄 밑 = 폴더 맨 끝", async () => {
  mount([scene("s1"), scene("s2", F), scene("s3", F), scene("s4", F)], "s1");
  // 목록 줄 셋을 세로로 둔다(s2 40~70 · s3 70~100 · s4 100~130)
  const openList = () => {
    act(() => { folderChip()!.click(); });
    menuItems().forEach((el, index) => vi.spyOn(el, "getBoundingClientRect").mockReturnValue(rect(100, 40 + index * 30, 180, 30)));
  };
  openList();
  sendDrag("dragstart", itemNamed("s4")!, { clientX: 150, clientY: 115 });
  sendDrag("dragover", itemNamed("s4")!, { clientX: 150, clientY: 45, buttons: 1 }); // s2 줄 위쪽 반
  expect(itemNamed("s2")!.classList.contains("drop-before")).toBe(true);
  expect(host.querySelector(".scene-drop-line")).toBeNull(); // 탭 줄 삽입선은 아니다
  sendDrag("drop", itemNamed("s4")!, { clientX: 150, clientY: 45 });
  expect(onTabFolder).toHaveBeenCalledExactlyOnceWith({ type: "order", folderId: "F", id: "s4", beforeId: "s2" });
  expect(menuItems().map((el) => el.textContent)).toEqual(["s2", "s3", "s4"]); // 순서를 바꾼 뒤에도 목록은 열린 채(Jay)

  sendDrag("dragstart", itemNamed("s2")!, { clientX: 150, clientY: 55 });
  sendDrag("dragover", itemNamed("s2")!, { clientX: 150, clientY: 128, buttons: 1 }); // s4 줄 아래쪽 반
  expect(itemNamed("s4")!.classList.contains("drop-after")).toBe(true);
  sendDrag("drop", itemNamed("s2")!, { clientX: 150, clientY: 128 });
  expect(onTabFolder).toHaveBeenLastCalledWith({ type: "order", folderId: "F", id: "s2", beforeId: null });
  expect(menuItems()).toHaveLength(3);
});

it("폴더를 끌면 폴더째 옮긴다 · 폴더 우클릭 '폴더 풀기'", () => {
  mount([scene("s1"), scene("s2", F), scene("s3", F)], "s1");
  drag(folderChip()!, [150, 15], [20, 15]);
  expect(onTabFolder).toHaveBeenLastCalledWith({ type: "moveFolder", folderId: "F", beforeId: "s1" });
  act(() => { folderChip()!.click(); }); // 끈 뒤 딸려 오는 click 은 목록을 열지 않는다
  expect(menuItems()).toEqual([]);

  contextMenu(folderChip()!);
  expect(nameInput()?.value).toBe("Act_01");
  act(() => { itemNamed("폴더 풀기")!.click(); });
  expect(onTabFolder).toHaveBeenLastCalledWith({ type: "ungroup", folderId: "F" });
});
