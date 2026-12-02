// @vitest-environment jsdom
// 목록 화면 왼쪽 구조 트리(Jay 12-02 시안 v3 C1·C2) — 탭 순서·폴더·페이지·떨어짐, 고르기/열기, 고른 캔버스의 페이지 보기
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CanvasList } from "../src/components/scene/CanvasList";
import type { Scene } from "../src/lib/scenes";
import { setLang } from "../src/lib/i18n";

vi.mock("../src/components/TopBar", () => ({ CanvasFloatIcon: () => <svg data-window /> }));
vi.mock("../src/lib/workspaceOptionsCache", () => ({ cachedWorkspaceOptions: () => [], fetchWorkspaceOptions: async () => [] }));
const make = (id: string, extra: Partial<Scene> = {}): Scene => ({ id, name: id, created_at: 1, cards: [], edges: [], ...extra });
const entry = (pageId: string) => ({ id: `e-${pageId}`, kind: "page" as const, pageId, x: 0, y: 0, w: 260, h: 180 });
// A 밑: P1(판에 카드 있음) · P2(떨어짐, 안에 P3) · P4(떨어짐) / 폴더 f 의 B / C
const scenes = (): Scene[] => [
  make("A", { cards: [entry("P1")] }), make("B", { tabFolder: { id: "f", name: "f" } }), make("C"),
  make("P1", { pageOf: { parentId: "A" } }), make("P2", { pageOf: { parentId: "A" }, cards: [entry("P3")] }),
  make("P3", { pageOf: { parentId: "P2" } }), make("P4", { pageOf: { parentId: "A" } }),
];
let host: HTMLDivElement, root: Root, props: ComponentProps<typeof CanvasList>;
const draw = () => act(() => root.render(<CanvasList {...props} />));
const fire = (element: Element, type: string) => act(() => { element.dispatchEvent(new MouseEvent(type, { bubbles: true })); });
const labels = () => [...host.querySelectorAll(".canvas-tree-label")].map(el => el.textContent);
const row = (label: string) => [...host.querySelectorAll<HTMLElement>(".canvas-tree-row")].find(el => el.querySelector(".canvas-tree-label")?.textContent === label)!;
const pick = (label: string) => fire(row(label).querySelector(".canvas-tree-name")!, "click");
const unfold = (label: string) => fire(row(label).querySelector("button.canvas-tree-fold")!, "click");

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear(); setLang("ko");
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
  props = { scenes: scenes(), activeId: "C", detachedIds: new Set(), canEdit: vi.fn(() => true), canAdd: vi.fn(() => true), onOpen: vi.fn(() => true),
    onAdd: vi.fn(() => null), onRename: vi.fn(() => true), onDelete: vi.fn(), onAssignWorkspace: vi.fn(), onDetach: vi.fn(async () => ({ ok: true })), onAction: vi.fn(), allowKeep: true };
});
afterEach(() => { act(() => root.unmount()); host.remove(); setLang("ko"); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("트리는 탭 순서대로 캔버스·폴더를 보이고 페이지는 펼쳐야 보이며 떨어진 페이지와 다른 창을 표시한다", () => {
  props.detachedIds = new Set(["C"]); draw();
  expect(labels()).toEqual(["모든 캔버스", "A", "f", "B", "C"]); // 폴더는 기본 펼침, 캔버스는 기본 접힘
  expect(row("모든 캔버스").classList.contains("on")).toBe(true);
  unfold("A"); expect(labels()).toEqual(["모든 캔버스", "A", "P1", "P2", "P4", "f", "B", "C"]);
  unfold("P2"); expect(labels()).toContain("P3");
  expect(["P1", "P2", "P3", "P4"].map(label => row(label).classList.contains("loose"))).toEqual([false, true, false, true]);
  expect(row("P2").textContent).toContain("떨어짐"); expect(row("P1").textContent).not.toContain("떨어짐");
  expect(row("C").querySelector("[data-window]")).not.toBeNull(); expect(row("A").querySelector("[data-window]")).toBeNull();
  unfold("f"); expect(labels()).not.toContain("B");
});

it("지금 연 캔버스의 조상은 펼쳐 둔다", () => {
  props.activeId = "P3"; draw();
  expect(labels()).toEqual(["모든 캔버스", "A", "P1", "P2", "P3", "P4", "f", "B", "C"]);
});

it("줄을 누르면 고르고(오른쪽에 페이지·떨어진 페이지를 나눔) 두 번 누르면 연다", () => {
  draw(); pick("A");
  expect(row("A").querySelector("[aria-current]")).not.toBeNull(); expect(props.onOpen).not.toHaveBeenCalled();
  expect(host.querySelector("[data-canvas-id]")).toBeNull(); expect(host.querySelector(".canvas-tree-head h2")?.textContent).toBe("A");
  expect([...host.querySelectorAll(".canvas-tree-sec")].map(el => el.firstChild?.textContent)).toEqual(["페이지", "떨어진 페이지"]);
  const pages = [...host.querySelectorAll<HTMLElement>("[data-page-id]")];
  expect(pages.map(el => [el.dataset.pageId, el.classList.contains("loose")])).toEqual([["P1", false], ["P2", true], ["P4", true]]);
  fire(host.querySelector('[data-page-id="P1"] .canvas-list-open')!, "click"); expect(props.onOpen).toHaveBeenLastCalledWith("P1");
  fire([...host.querySelectorAll("button")].find(el => el.textContent === "캔버스 열기")!, "click"); expect(props.onOpen).toHaveBeenLastCalledWith("A");
  fire(row("C").querySelector(".canvas-tree-name")!, "dblclick"); expect(props.onOpen).toHaveBeenLastCalledWith("C");
  pick("모든 캔버스"); expect(host.querySelector("[data-canvas-id]")).not.toBeNull();
});

it("떨어진 페이지 삭제는 안에 페이지가 있으면 막고 까닭을 보이며, 없으면 확인 뒤 지운다", () => {
  draw(); pick("A");
  const blocked = host.querySelector('[data-page-id="P2"] .canvas-tree-page-acts')!;
  expect(blocked.querySelector("button")!.disabled).toBe(true); expect(blocked.textContent).toContain("안에 있는 페이지(P3)를 먼저 지워 주세요");
  expect(host.querySelector('[data-page-id="P1"] .canvas-tree-page-acts')).toBeNull(); // 판에 카드가 있는 페이지는 경로 ▾ 에서
  fire(host.querySelector('[data-page-id="P4"] .canvas-tree-page-acts button')!, "click"); expect(props.onDelete).not.toHaveBeenCalled();
  const dialog = document.querySelector('[role="alertdialog"]')!; expect(dialog.textContent).toContain("페이지 내용을 삭제할까요?");
  fire([...dialog.querySelectorAll("button")].find(el => el.textContent === "삭제")!, "click"); expect(props.onDelete).toHaveBeenCalledExactlyOnceWith("P4");
});

it("경로를 누르면 위 층을 고르고, 고른 것이 사라지면 모든 캔버스로 돌아간다", () => {
  draw(); unfold("A"); pick("P2");
  const crumb = [...host.querySelectorAll<HTMLButtonElement>(".canvas-tree-crumb button")];
  expect(crumb.map(el => el.textContent)).toEqual(["모든 캔버스", "A"]);
  fire(crumb[1], "click"); expect(host.querySelector(".canvas-tree-head h2")?.textContent).toBe("A");
  pick("C"); expect(host.querySelector(".canvas-list-message")?.textContent).toBe("이 캔버스에는 페이지가 없습니다");
  props.scenes = scenes().filter(scene => scene.id !== "C"); draw();
  expect(host.querySelector("[data-canvas-id]")).not.toBeNull(); expect(row("모든 캔버스").classList.contains("on")).toBe(true);
});

it("영어 화면의 트리와 고른 캔버스 보기에 한국어가 남지 않는다", () => {
  setLang("en"); draw(); unfold("A"); pick("A");
  expect(host.textContent).not.toMatch(/[가-힣]/);
});
