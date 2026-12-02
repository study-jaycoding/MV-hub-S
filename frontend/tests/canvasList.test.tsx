// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CanvasList } from "../src/components/scene/CanvasList";
import type { Scene } from "../src/lib/scenes";
import { setLang } from "../src/lib/i18n";
import { STORAGE_KEYS } from "../src/lib/storageKeys";
import * as sceneKeep from "../src/lib/sceneKeep";

vi.mock("../src/components/TopBar", () => ({ CanvasFloatIcon: () => <svg data-window /> }));
vi.mock("../src/lib/workspaceOptionsCache", () => ({ cachedWorkspaceOptions: () => [], fetchWorkspaceOptions: async () => [] }));
const scene = (id: string, folder?: string): Scene => ({ id, name: id, created_at: 123, cards: [{ id: `c-${id}`, kind: "text", x: 0, y: 0 }], edges: [],
  ...(folder ? { tabFolder: { id: folder, name: folder } } : {}) });
let host: HTMLDivElement;
let root: Root;
let props: ComponentProps<typeof CanvasList>;
const draw = () => act(() => root.render(<CanvasList {...props} />));
const click = (element: Element) => act(() => { element.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
const button = (label: string, within: ParentNode = document) => [...within.querySelectorAll<HTMLButtonElement>("button")].find(el => el.textContent === label || el.getAttribute("aria-label") === label)!;
const input = (element: HTMLInputElement, value: string) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
});
const key = (element: Element, value: string, extra: KeyboardEventInit = {}) => act(() => { element.dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true, ...extra })); });
const cards = () => [...host.querySelectorAll<HTMLElement>("[data-canvas-id]")].map(el => el.dataset.canvasId);
const more = (id: string) => click(host.querySelector(`[data-canvas-id="${id}"] .canvas-list-more`)!);
const renameInput = () => host.querySelector<HTMLInputElement>(".canvas-list-name-input")!;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear(); setLang("ko");
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
  props = { scenes: [scene("A"), scene("B", "folder"), scene("C"), scene("D", "folder"), scene("E", "other")], activeId: "B", detachedIds: new Set(),
    canEdit: vi.fn(() => true), canAdd: vi.fn(() => true), onOpen: vi.fn(() => true), onAdd: vi.fn(() => null), onRename: vi.fn(() => true),
    onDelete: vi.fn(), onAssignWorkspace: vi.fn(), onDetach: vi.fn(async () => ({ ok: true })), onAction: vi.fn(), allowKeep: true };
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("탭의 폴더 자리를 유지하며 보조 탭은 중복하지 않고 현재 표시·미니맵·카드 수를 그린다", () => {
  props.scenes[0].workspace = { id: "w", name: "Team" }; draw();
  expect(cards()).toEqual(["A", "B", "D", "C", "E"]);
  expect([...host.querySelectorAll(".canvas-list-section")].map(el => el.textContent)).toEqual(["folder2", "other1"]);
  expect(host.querySelectorAll(".canvas-list-current")).toHaveLength(1);
  expect(host.querySelector(".canvas-list-current")?.getAttribute("data-canvas-id")).toBe("B");
  expect(host.querySelectorAll(".scene-minimap-card")).toHaveLength(5);
  expect(host.querySelector(".ws-mark-box.sm")).not.toBeNull();
  expect(host.querySelector(".canvas-list-count")?.textContent).toBe("카드 1개");
  expect(host.querySelector("time")).toBeNull();
  click(button("C")); expect(props.onOpen).toHaveBeenCalledWith("C");
});

it("대소문자 무시 포함 찾기와 이름순은 저장 순서를 바꾸지 않는다", () => {
  props.scenes = [scene("Zebra"), scene("alpha", "folder"), scene("Beta")]; draw();
  const original = props.scenes.map(item => item.id);
  const select = host.querySelector("select")!;
  act(() => { select.value = "name"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(cards()).toEqual(["alpha", "Beta", "Zebra"]); expect(host.querySelector(".canvas-list-section")).toBeNull();
  input(host.querySelector('input[type="search"]')!, "ALP"); expect(cards()).toEqual(["alpha"]);
  expect(props.scenes.map(item => item.id)).toEqual(original);
  input(host.querySelector('input[type="search"]')!, "missing"); expect(host.textContent).toContain("찾는 캔버스가 없습니다");
  expect(host.textContent).not.toContain("캔버스가 없습니다 —"); expect(button("새 캔버스")).toBeTruthy();
});

it("빈 상태에도 새 캔버스를 만들 수 있고 이미지/리스트 보기만 기억한다", () => {
  props.scenes = []; draw(); expect(host.textContent).toContain("캔버스가 없습니다 — 새 캔버스를 만들면 탭 줄에도 생깁니다");
  click(button("리스트 보기")); expect(localStorage.getItem(STORAGE_KEYS.canvasListView)).toBe("list");
  expect(button("리스트 보기").getAttribute("aria-pressed")).toBe("true");
  act(() => root.unmount()); root = createRoot(host); draw(); expect(host.querySelector(".canvas-list-list")).not.toBeNull();
});

it("떼어낸 캔버스는 열기만 있고 기존 앞으로 가져오기 관문으로 보낸다", () => {
  props.detachedIds = new Set(["B"]); props.onOpen = vi.fn(() => false); draw();
  more("B"); expect([...document.querySelectorAll('[role="menuitem"]')].map(el => el.textContent)).toEqual(["Open"]);
  click(button("Open")); expect(props.onOpen).toHaveBeenCalledWith("B"); expect(host.querySelector(".canvas-list")).not.toBeNull();
});

it("메뉴 키보드·방향키·Esc와 기존 보관/Export/새 창 관문", async () => {
  draw(); key(button("A"), "F10", { shiftKey: true });
  const menu = document.querySelector('[role="menu"]')!; expect(menu).not.toBeNull();
  // 메뉴 글자는 한국어 화면에서도 영어(Jay 12-02 '영어로 변경')
  expect([...menu.querySelectorAll('[role="menuitem"]')].map(el => el.textContent)).toEqual(["Open", "Open in new window", "Rename", "Assign workspace", "Keep", "Export", "Delete"]);
  button("Open").focus(); key(menu, "ArrowDown"); expect(document.activeElement).toBe(button("Open in new window"));
  key(menu, "Escape"); expect(document.querySelector('[role="menu"]')).toBeNull();
  more("A"); click(button("Keep")); expect(props.onAction).toHaveBeenLastCalledWith("A", "keep");
  more("C"); click(button("Export")); expect(props.onAction).toHaveBeenLastCalledWith("C", "export");
  more("A"); await act(async () => { button("Open in new window").click(); }); expect(props.onDetach).toHaveBeenCalledTimes(1);
  props.allowKeep = false; draw(); more("A"); expect(button("Keep")).toBeUndefined();
});

it("삭제는 HostConfirm 뒤 실행하고 확인 직전 소유권을 다시 검사한다", () => {
  draw(); more("A"); click(button("Delete")); expect(props.onDelete).not.toHaveBeenCalled();
  const dialog = document.querySelector('[role="alertdialog"]')!; expect(dialog.textContent).toContain("카드·연결이 모두 사라집니다");
  vi.mocked(props.canEdit).mockReturnValue(false); click(button("삭제", dialog)); expect(props.onDelete).not.toHaveBeenCalled();
  vi.mocked(props.canEdit).mockReturnValue(true); more("A"); click(button("Delete")); click(button("삭제", document.querySelector('[role="alertdialog"]')!));
  expect(props.onDelete).toHaveBeenCalledExactlyOnceWith("A");
});

it("생성 실패는 이름칸을 열거나 찾기를 풀지 않는다", () => {
  draw(); input(host.querySelector('input[type="search"]')!, "missing"); click(button("새 캔버스"));
  expect(renameInput()).toBeNull(); expect(host.querySelector<HTMLInputElement>('input[type="search"]')!.value).toBe("missing");
  expect(props.onOpen).not.toHaveBeenCalled();
});

function addNew() {
  props.onAdd = vi.fn(() => { props = { ...props, scenes: [...props.scenes, scene("New")] }; return "New"; });
  draw(); input(host.querySelector('input[type="search"]')!, "missing"); click(button("새 캔버스")); draw();
  expect(host.querySelector<HTMLInputElement>('input[type="search"]')!.value).toBe("");
  expect(cards().at(-1)).toBe("New"); expect(document.activeElement).toBe(renameInput());
}
it.each([
  ["grid", false], ["grid", true], ["list", false], ["list", true],
] as const)("%s 보기의 이름 편집 created=%s는 이름 줄을 입력칸 하나로 대체한다", (view, created) => {
  localStorage.setItem(STORAGE_KEYS.canvasListView, view);
  if (created) addNew();
  else { draw(); more("A"); click(button("Rename")); }
  const id = created ? "New" : "A";
  const name = host.querySelector(`[data-canvas-id="${id}"] .canvas-list-name`)!;
  expect(name.children).toHaveLength(1);
  expect(name.firstElementChild).toBe(renameInput());
  expect(name.textContent).toBe("");
  expect(renameInput().closest("button")).toBeNull();
  expect(renameInput().value).toBe(id);
  input(renameInput(), "수정 이름"); key(renameInput(), "Enter");
  expect(props.onRename).toHaveBeenCalledExactlyOnceWith(id, "수정 이름");
  expect(renameInput()).toBeNull();
  expect(button(id)).toBeTruthy();
});
it("만든 id에만 초점을 주고 Enter 뒤 blur는 저장을 중복하지 않는다", () => {
  addNew(); const element = renameInput(); input(element, "새 이름"); key(element, "Enter");
  act(() => element.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
  expect(props.onRename).toHaveBeenCalledExactlyOnceWith("New", "새 이름"); expect(props.onOpen).toHaveBeenCalledExactlyOnceWith("New");
});
it("Esc는 기본 이름으로 열고 바깥 누름은 이름만 저장하며 목록에 남는다", () => {
  addNew(); input(renameInput(), "버림"); key(renameInput(), "Escape"); expect(props.onRename).not.toHaveBeenCalled(); expect(props.onOpen).toHaveBeenCalledWith("New");
  vi.mocked(props.onOpen).mockClear(); more("A"); click(button("Rename")); input(renameInput(), "바깥 저장");
  act(() => renameInput().blur()); expect(props.onRename).toHaveBeenCalledExactlyOnceWith("A", "바깥 저장"); expect(props.onOpen).not.toHaveBeenCalled();
});
it("한글 조합 중 Enter는 확정하지 않으며 저장 실패 때 화면을 옮기지 않는다", () => {
  addNew(); input(renameInput(), "한글");
  act(() => renameInput().dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
  key(renameInput(), "Enter"); expect(props.onRename).not.toHaveBeenCalled();
  act(() => renameInput().dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })));
  vi.mocked(props.onRename).mockReturnValue(false); key(renameInput(), "Enter"); expect(props.onOpen).not.toHaveBeenCalled(); expect(renameInput()).not.toBeNull();
  vi.mocked(props.onRename).mockReturnValue(true); key(renameInput(), "Enter"); expect(props.onOpen).toHaveBeenCalledWith("New");
});
it.each(["delete", "handoff"])("이름 입력 중 %s이면 성공한 것처럼 열지 않는다", kind => {
  addNew(); input(renameInput(), "변경");
  if (kind === "delete") { props.scenes = props.scenes.filter(item => item.id !== "New"); draw(); }
  else { vi.mocked(props.canEdit).mockReturnValue(false); key(renameInput(), "Enter"); }
  expect(props.onRename).not.toHaveBeenCalled(); expect(props.onOpen).not.toHaveBeenCalled();
});
it("영어 화면에도 새 문구와 접근성 이름을 번역한다", () => {
  setLang("en"); props.scenes = []; draw(); expect(host.textContent).toContain("All canvases");
  expect(button("Grid view")).toBeTruthy(); expect(button("New canvas")).toBeTruthy(); expect(host.textContent).not.toMatch(/[가-힣]/);
  props.scenes = [scene("A")]; draw(); more("A");
  expect(document.querySelector('[role="menu"]')!.textContent).not.toMatch(/[가-힣]/);
});
it("같은 씬 객체의 미니맵은 찾기·보기 변경 때 다시 계산하지 않는다", () => {
  const preview = vi.spyOn(sceneKeep, "buildSceneKeepPreview"); draw(); expect(preview).toHaveBeenCalledTimes(5);
  input(host.querySelector('input[type="search"]')!, "A"); expect(preview).toHaveBeenCalledTimes(5);
  click(button("리스트 보기")); expect(preview).toHaveBeenCalledTimes(5);
  input(host.querySelector('input[type="search"]')!, ""); expect(preview).toHaveBeenCalledTimes(5);
});
it("이름 저장이 거절된 뒤 같은 카드를 눌러도 실패한 이름을 남기고 판으로 넘어가지 않는다", () => {
  addNew(); input(renameInput(), "거절될 이름"); vi.mocked(props.onRename).mockReturnValue(false);
  act(() => renameInput().blur()); click(host.querySelector('[data-canvas-id="New"] .canvas-list-preview')!);
  expect(props.onOpen).not.toHaveBeenCalled(); expect(renameInput()).not.toBeNull();
});
