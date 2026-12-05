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
// 머리 줄 '⊞ All' = 모든 캔버스 고르기(시안 모음 — 따로 있던 '모든 캔버스' 줄 대신)
const allOn = () => host.querySelector(".canvas-tree-title")!.classList.contains("on");
const pickAll = () => fire(host.querySelector(".canvas-tree-all")!, "click");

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
  expect(labels()).toEqual(["f", "B", "A", "C"]); // 폴더는 기본 펼침, 캔버스는 기본 접힘 · 칸 = 폴더 → 폴더 없음(시안 ⑤)
  // 칸 이름은 한국어 화면에서도 영어(시안 모음)
  expect([...host.querySelectorAll(".canvas-tree-sec-label .canvas-tree-sec-name")].map(el => el.textContent)).toEqual(["Folders", "Canvases"]);
  // 트리엔 숫자를 쓰지 않는다 — 칸 이름·캔버스·폴더·머리 줄 모두(Jay 12-02)
  expect(host.querySelector(".canvas-tree")!.textContent).not.toMatch(/\d/);
  expect(allOn()).toBe(true); expect(host.querySelector(".canvas-tree-all")!.textContent).toBe("All");
  // 머리 줄·띠 아이콘 = 채운 모양 한 벌(선 없음), Canvases 띠 그림은 All 격자와 다르다(Jay 12-02 'b')
  const icons = [host.querySelector(".canvas-tree-all svg")!, ...host.querySelectorAll(".canvas-tree-sec-label svg")];
  expect(icons.map(svg => [svg.getAttribute("fill"), svg.getAttribute("stroke")])).toEqual(icons.map(() => ["currentColor", null]));
  expect(host.querySelector(".canvas-tree-tile.loose path")!.getAttribute("d")).not.toBe(host.querySelector(".canvas-tree-all path")!.getAttribute("d"));
  // 띠 아이콘은 evenodd 로 칠한다 — 조각을 겹치면 구멍이 나서 외곽선 하나(M 하나)로 그린다(노드 셋 E · 묶음 리뷰 7 A2, 20px·모양은 기록의 실제 CSS 그림)
  expect([...host.querySelectorAll(".canvas-tree-sec-label path")].map(path => path.getAttribute("d")!.match(/[Mm]/g)!.length)).toEqual([1, 1]);
  expect(host.querySelector(".canvas-tree hr")).toBeNull();
  unfold("A"); expect(labels()).toEqual(["f", "B", "A", "P1", "P2", "P4", "C"]);
  unfold("P2"); expect(labels()).toContain("P3");
  expect(["P1", "P2", "P3", "P4"].map(label => row(label).classList.contains("loose"))).toEqual([false, true, false, true]);
  expect(row("P2").textContent).toContain("떨어짐"); expect(row("P1").textContent).not.toContain("떨어짐");
  expect(row("C").querySelector("[data-window]")).not.toBeNull(); expect(row("A").querySelector("[data-window]")).toBeNull();
  unfold("f"); expect(labels()).not.toContain("B");
});

it("지금 연 캔버스의 조상은 펼쳐 둔다", () => {
  props.activeId = "P3"; draw();
  expect(labels()).toEqual(["f", "B", "A", "P1", "P2", "P3", "P4", "C"]);
});

it("폴더 줄 앞 사이드바 폴더 아이콘 — 펼치면 열린 모양, 고른 캔버스가 든 폴더만 라임(Jay 12-03 시안 B)", () => {
  props.scenes = [...scenes(), make("Q1", { pageOf: { parentId: "B" } })]; draw();
  const ic = () => row("f").querySelector(".canvas-tree-folder-ic")!;
  const lit = () => ic().classList.contains("lit");
  expect(ic().classList.contains("open")).toBe(true); expect(lit()).toBe(false); // 지금 연 C 는 폴더 밖 · 아무것도 안 고름
  pick("B"); expect(lit()).toBe(true);
  pick("A"); expect(lit()).toBe(false);
  unfold("B"); pick("Q1"); expect(lit()).toBe(true); // 페이지를 고르면 그 맨 위 캔버스(B)의 폴더
  pickAll(); expect(lit()).toBe(false);
  fire(host.querySelector('[data-folder-id="f"] .canvas-list-folder-open')!, "dblclick"); expect(lit()).toBe(true); // 폴더 카드로 들어간 폴더
  unfold("f"); expect(ic().classList.contains("open")).toBe(false);
});

it("즐겨찾기한 폴더 캔버스(와 그 페이지)를 골라도 그 폴더 아이콘이 라임이다(묶음 리뷰 7 A1)", () => {
  // 폴더 줄 members 는 즐겨찾기를 뺀 표시 목록 — 소속은 캔버스의 폴더로 본다
  props.scenes = [...scenes(), make("D", { tabFolder: { id: "f", name: "f" } }), make("Q1", { pageOf: { parentId: "B" } })]; draw();
  more("B"); fire(item("Add to favorites"), "click");
  const lit = () => row("f").querySelector(".canvas-tree-folder-ic")!.classList.contains("lit");
  expect(labels().slice(0, 3)).toEqual(["B", "f", "D"]); expect(lit()).toBe(false);
  pick("B"); expect(lit()).toBe(true);
  unfold("B"); pick("Q1"); expect(lit()).toBe(true);
  pick("C"); expect(lit()).toBe(false);
});

it("줄을 누르면 고르고(오른쪽에 페이지·떨어진 페이지를 나눔) 두 번 누르면 연다", () => {
  draw(); pick("A");
  expect(row("A").querySelector("[aria-current]")).not.toBeNull(); expect(props.onOpen).not.toHaveBeenCalled();
  expect(host.querySelector("[data-canvas-id]")).toBeNull(); expect(host.querySelector(".canvas-tree-head h2")?.textContent).toBe("A");
  expect([...host.querySelectorAll(".canvas-tree-sec")].map(el => el.firstChild?.textContent)).toEqual(["페이지", "떨어진 페이지"]);
  const pages = [...host.querySelectorAll<HTMLElement>("[data-page-id]")];
  expect(pages.map(el => [el.dataset.pageId, el.classList.contains("loose")])).toEqual([["P1", false], ["P2", true], ["P4", true]]);
  // 페이지 카드도 캔버스 카드처럼 — 한 번 누름(초점) = 고르기(라임 테두리)만, 두 번 누름·Enter = 열기(묶음 리뷰 6 A2)
  const p1 = host.querySelector<HTMLElement>('[data-page-id="P1"] .canvas-list-open')!;
  fire(p1, "click"); act(() => p1.focus()); expect(props.onOpen).not.toHaveBeenCalled();
  expect([...host.querySelectorAll<HTMLElement>(".canvas-list-sel")].map(el => el.dataset.pageId)).toEqual(["P1"]);
  fire(p1, "dblclick"); expect(props.onOpen).toHaveBeenLastCalledWith("P1");
  act(() => { host.querySelector('[data-page-id="P4"] .canvas-list-open')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  expect(props.onOpen).toHaveBeenLastCalledWith("P4");
  fire([...host.querySelectorAll("button")].find(el => el.textContent === "캔버스 열기")!, "click"); expect(props.onOpen).toHaveBeenLastCalledWith("A");
  fire(row("C").querySelector(".canvas-tree-name")!, "dblclick"); expect(props.onOpen).toHaveBeenLastCalledWith("C");
  pickAll(); expect(host.querySelector("[data-canvas-id]")).not.toBeNull(); expect(allOn()).toBe(true);
  // 페이지 화면에서 고른 것은 All 로 오면 내려놓는다 — 지금 캔버스(C)가 다시 밝다(묶음 리뷰 6 재확인 R1)
  expect([...host.querySelectorAll<HTMLElement>(".canvas-list-sel")].map(el => el.dataset.canvasId)).toEqual(["C"]);
  // 이름 뒤 남은 자리(gap)도 누르면 고르고 두 번 누르면 연다 — 이름 단추가 줄을 다 채우지 않는다(시안 모음)
  fire(row("C").querySelector(".canvas-tree-gap")!, "click"); expect(host.querySelector(".canvas-tree-head h2")?.textContent).toBe("C"); expect(allOn()).toBe(false);
  fire(row("A").querySelector(".canvas-tree-gap")!, "dblclick"); expect(props.onOpen).toHaveBeenLastCalledWith("A");
});

it("떨어진 페이지는 하위가 있어도 휴지통으로 옮길 수 있고 확인을 받는다", () => {
  draw(); pick("A");
  const blocked = host.querySelector('[data-page-id="P2"] .canvas-tree-page-acts')!;
  expect(blocked.querySelector("button")!.disabled).toBe(false); expect(blocked.querySelector(".canvas-tree-why")).toBeNull();
  expect(host.querySelector('[data-page-id="P1"] .canvas-tree-page-acts')).toBeNull(); // 판에 카드가 있는 페이지는 경로 ▾ 에서
  fire(host.querySelector('[data-page-id="P4"] .canvas-tree-page-acts button')!, "click"); expect(props.onDelete).not.toHaveBeenCalled();
  const dialog = document.querySelector('[role="alertdialog"]')!; expect(dialog.textContent).toContain("goes to Trash. You can restore it from Trash.");
  fire([...dialog.querySelectorAll("button")].find(el => el.textContent === "Move to Trash")!, "click"); expect(props.onDelete).toHaveBeenCalledExactlyOnceWith("P4");
});

it("경로를 누르면 위 층을 고르고, 고른 것이 사라지면 모든 캔버스로 돌아간다", () => {
  draw(); unfold("A"); pick("P2");
  const crumb = [...host.querySelectorAll<HTMLButtonElement>(".canvas-tree-crumb button")];
  expect(crumb.map(el => el.textContent)).toEqual(["All", "A"]); // 경로 맨 앞 = 트리 머리 줄과 같은 'All'
  fire(crumb[1], "click"); expect(host.querySelector(".canvas-tree-head h2")?.textContent).toBe("A");
  pick("C"); expect(host.querySelector(".canvas-list-message")?.textContent).toBe("이 캔버스에는 페이지가 없습니다");
  props.scenes = scenes().filter(scene => scene.id !== "C"); draw();
  expect(host.querySelector("[data-canvas-id]")).not.toBeNull(); expect(allOn()).toBe(true);
});

it("영어 화면의 트리와 고른 캔버스 보기에 한국어가 남지 않는다", () => {
  setLang("en"); draw(); unfold("A"); pick("A");
  expect(host.textContent).not.toMatch(/[가-힣]/);
});

// ── 시안 A·메뉴(Jay 12-02 '구현해') — › 펼침·층·'페이지 N' · 머리 정렬·찾기·새 캔버스 · 줄마다 ⋮
const type = (element: HTMLInputElement, value: string) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
});
const key = (element: Element, value: string) => act(() => { element.dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true })); });
const tool = (label: string) => host.querySelector<HTMLButtonElement>(`.canvas-tree-tool[aria-label="${label}"]`)!;
const more = (label: string) => fire(row(label).querySelector(".canvas-tree-more")!, "click");
const items = () => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
const item = (label: string) => items().find(el => el.querySelector("span")?.textContent === label)!;
const treeInput = () => host.querySelector<HTMLInputElement>(".canvas-tree .canvas-list-name-input");

it("펼침은 › 이고 층마다 깊이를 주며, 접힌 줄에는 숫자 없이 페이지 아이콘만 보인다", () => {
  draw();
  expect(row("A").querySelector("button.canvas-tree-fold svg")).not.toBeNull(); expect(row("A").style.getPropertyValue("--depth")).toBe("0");
  // › 는 이름(과 라임 페이지 아이콘) 뒤 — 줄 맨 앞이 아니다(시안 모음) · 하위 없는 줄엔 › 자리도 없다
  expect(row("A").querySelector(".canvas-tree-name")!.nextElementSibling!.classList.contains("canvas-tree-fold")).toBe(true);
  expect(row("A").firstElementChild!.classList.contains("canvas-tree-name")).toBe(true);
  expect(row("f").querySelector(".canvas-tree-name")!.nextElementSibling!.classList.contains("canvas-tree-fold")).toBe(true);
  expect(row("f").querySelector(".canvas-tree-name")!.firstElementChild!.classList.contains("canvas-tree-folder-ic")).toBe(true); // 폴더 줄 앞 = 사이드바 폴더 아이콘(Jay 12-03 시안 B — 12-02 '없음'을 바꿈)
  expect(row("C").querySelector(".canvas-tree-fold")).toBeNull();
  // 워크스페이스 안 정한 캔버스 = 아이콘 없음 · 같은 묶음에 표 있는 캔버스가 없으면 빈 자리도 없다(Jay 12-03 ⑦-3, 아래 시험)
  expect(row("C").querySelector(".canvas-tree-noicon")).toBeNull(); expect(row("C").querySelector(".canvas-tree-name > svg")).toBeNull();
  const pages = (label: string) => row(label).querySelector(".canvas-tree-pages");
  expect(pages("A")?.querySelector("svg")).not.toBeNull(); expect(pages("A")?.textContent).toBe(""); expect(pages("A")?.getAttribute("title")).toBe("페이지");
  unfold("A"); expect(pages("A")).toBeNull();
  expect(pages("P2")?.querySelector("svg")).not.toBeNull(); expect(pages("P1")).toBeNull();
  unfold("P2"); expect(["A", "P2", "P3"].map(label => row(label).style.getPropertyValue("--depth"))).toEqual(["0", "1", "2"]);
  expect(row("B").style.getPropertyValue("--depth")).toBe("1"); // 폴더 안
});

it("공간 표 빈 자리는 같은 묶음(칸·폴더·이름순 전체)에 표 있는 캔버스가 보일 때만 둔다(Jay 12-03 시안 ⑦-3)", () => {
  props.scenes = scenes().map(scene => scene.id === "A" ? { ...scene, workspace: { id: "w", name: "Team" } } : scene); draw();
  const slot = (label: string) => !!row(label).querySelector(".canvas-tree-name > .canvas-tree-noicon");
  // Canvases 칸엔 표 있는 A 가 있어 C 에 자리 · 폴더 f 엔 표가 없어 B 는 자리 없이 폴더 이름과 같은 줄
  expect(slot("A")).toBe(false); expect(slot("C")).toBe(true); expect(slot("B")).toBe(false);
  unfold("A"); expect(row("P1").querySelector(".canvas-tree-noicon")).toBeNull(); // 페이지 줄은 페이지 아이콘 그대로
  fire(tool("필터"), "click");
  fire([...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].find(el => el.textContent === "Name")!, "click");
  expect(slot("B")).toBe(true); expect(slot("C")).toBe(true); // 이름순 = 트리 전체가 한 묶음
  const menu = document.querySelector('[role="menu"]'); if (menu) key(menu, "Escape");
  fire(tool("찾기"), "click"); type(host.querySelector<HTMLInputElement>(".canvas-tree-search input")!, "c");
  expect(labels()).toEqual(["C"]); expect(slot("C")).toBe(false); // 찾기로 A 가 숨으면 표 있는 캔버스가 안 보여 자리도 없다
});

it("정렬은 트리와 오른쪽 목록이 같은 상태 하나를 쓴다", () => {
  props.scenes = scenes().map(scene => scene.id === "C" ? { ...scene, name: "AA" } : scene); draw();
  expect(labels()).toEqual(["f", "B", "A", "AA"]);
  fire(tool("필터"), "click"); // 시안 v2 — 정렬 단추 → 필터 단추, 메뉴 맨 위가 Sort
  const radios = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].slice(0, 2);
  expect(radios.map(el => [el.textContent, el.getAttribute("aria-checked")])).toEqual([["Tab order", "true"], ["Name", "false"]]);
  fire(radios[1], "click");
  expect(labels()).toEqual(["A", "AA", "B"]); // 이름순엔 폴더·칸 없이
  expect(host.querySelector(".canvas-tree-sec-label")).toBeNull();
  expect([...host.querySelectorAll<HTMLElement>("[data-canvas-id]")].map(el => el.dataset.canvasId)).toEqual(["A", "C", "B"]); // 오른쪽 목록도 이름순
  fire(host.querySelectorAll(".canvas-list-tool")[0], "click"); // 오른쪽 [레이아웃] 메뉴의 정렬 = 같은 상태
  fire([...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].find(el => el.textContent === "Tab order")!, "click");
  expect(labels()).toEqual(["f", "B", "A", "AA"]);
});

it("이름순 트리도 필터대로 — 부모가 없어진 페이지(맨 위로 셈)가 필터를 뚫지 않는다(묶음 리뷰 3 B2)", () => {
  props.scenes = [...scenes().map(scene => scene.id === "C" ? { ...scene, workspace: { id: "w", name: "Team" } } : scene), make("P9", { pageOf: { parentId: "GONE" } })];
  draw(); fire(tool("필터"), "click");
  const radios = () => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')];
  fire(radios().find(el => el.textContent === "Name")!, "click");
  expect(labels()).toContain("P9"); // 필터 전엔 맨 위 줄로 보인다
  fire(radios().find(el => el.querySelector(".canvas-ws-name")?.textContent === "Team")!, "click");
  expect(labels()).toEqual(["C"]);
  expect([...host.querySelectorAll<HTMLElement>("[data-canvas-id]")].map(el => el.dataset.canvasId)).toEqual(["C"]); // 오른쪽 목록과 같다
});

it("필터 단추 = Sort·Workspace·Folder·With pages(오른쪽과 같은 값) · 걸리면 라임 점 · 트리도 필터대로 · Workspace 칸도 같은 값(시안 v2)", () => {
  props.scenes = scenes().map(scene => scene.id === "C" ? { ...scene, workspace: { id: "w", name: "Team" } } : scene); draw();
  expect(host.querySelector(".canvas-tree-ws b")!.textContent).toBe("All"); expect(tool("필터").querySelector(".canvas-tree-dot")).toBeNull();
  fire(tool("필터"), "click");
  expect([...document.querySelectorAll(".canvas-list-menu-head")].map(el => el.textContent)).toEqual(["Sort", "Workspace", "Folder"]);
  fire([...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].find(el => el.textContent === "f")!, "click");
  expect(labels()).toEqual(["f", "B"]); expect(tool("필터").querySelector(".canvas-tree-dot")).not.toBeNull();
  expect([...host.querySelectorAll<HTMLElement>("[data-canvas-id]")].map(el => el.dataset.canvasId)).toEqual(["B"]); // 오른쪽 목록도 같은 값
  key(document.querySelector('[role="menu"]')!, "Escape");
  act(() => root.unmount()); root = createRoot(host); draw(); // 필터는 화면 상태 — 다시 열면 전체
  expect(host.querySelector(".canvas-tree-ws .canvas-ws-all")).not.toBeNull(); // 위 칸에도 고른 것의 표(All = 네 칸)
  fire(host.querySelector(".canvas-tree-ws")!, "click");
  // 줄 = 표 · 이름 · 캔버스 수(맨 위 캔버스 A·B·C 중 C 만 Team) — Jay 12-02
  const wsItems = () => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')];
  expect(wsItems().map(el => [el.querySelector(".canvas-ws-name")!.textContent, el.querySelector("kbd")!.textContent])).toEqual([["All workspaces", "3"], ["Team", "1"], ["Unassigned", "2"]]);
  expect([wsItems()[0].querySelector(".canvas-ws-all"), wsItems()[2].querySelector(".canvas-ws-none")].every(Boolean)).toBe(true);
  expect(wsItems()[1].querySelector(".ws-mark-box")!.textContent).toBe("T");
  fire(wsItems().find(el => el.querySelector(".canvas-ws-name")!.textContent === "Team")!, "click");
  expect(document.querySelector('[role="menu"]')).toBeNull(); expect(host.querySelector(".canvas-tree-ws b")!.textContent).toBe("Team");
  expect(host.querySelector(".canvas-tree-ws .ws-mark-box")!.textContent).toBe("T");
  expect(labels()).toEqual(["C"]);
});

it("찾기는 맞는 것과 그 위 층만 남겨 펼치고 맞는 글자를 칠하며, Esc 로 닫고 비운다", () => {
  draw(); expect(host.querySelector(".canvas-tree-search")).toBeNull();
  fire(tool("찾기"), "click");
  const box = host.querySelector<HTMLInputElement>('.canvas-tree-search input')!; expect(document.activeElement).toBe(box);
  type(box, "p3"); expect(labels()).toEqual(["A", "P2", "P3"]);
  expect(row("P3").querySelector("mark")?.textContent).toBe("P3"); expect(row("A").querySelector("mark")).toBeNull();
  type(box, "f"); expect(labels()).toEqual([]); expect(host.querySelector(".canvas-tree-empty")?.textContent).toBe("찾는 캔버스가 없습니다");
  type(box, "b"); expect(labels()).toEqual(["f", "B"]);
  key(box, "Escape"); expect(host.querySelector(".canvas-tree-search")).toBeNull();
  expect(labels()).toEqual(["f", "B", "A", "C"]);
  fire(tool("찾기"), "click"); expect(host.querySelector<HTMLInputElement>('.canvas-tree-search input')!.value).toBe("");
});

it("머리의 새 캔버스는 목록의 새 캔버스와 같이 만들고 모든 캔버스 보기에서 이름 칸을 연다", () => {
  props.onAdd = vi.fn(() => { props = { ...props, scenes: [...props.scenes, make("New")] }; return "New"; });
  draw(); pick("A"); fire(tool("추가하기"), "click"); fire(document.querySelector('[role="menuitem"].desc')!, "click"); draw(); // ＋ → 새 캔버스(시안 v2)
  expect(props.onAdd).toHaveBeenCalledOnce(); expect(allOn()).toBe(true);
  expect(host.querySelector('[data-canvas-id="New"] .canvas-list-name-input')).not.toBeNull();
  props.canAdd = vi.fn(() => false); draw(); expect(tool("추가하기").disabled).toBe(true);
});

it("캔버스 ⋮ 은 카드 메뉴와 같은 항목·관문이고, 다른 창에 열린 캔버스는 Open 만", () => {
  props.detachedIds = new Set(["C"]); draw();
  more("A"); expect(row("A").classList.contains("menu")).toBe(true);
  expect(items().map(el => el.textContent)).toEqual(["Open", "Open in new window", "Rename", "Assign workspace", "Add to favorites", "Keep", "Export", "Delete"]);
  expect(items().every(el => el.querySelector("svg"))).toBe(true);
  fire(item("Open in new window"), "click"); expect(props.onDetach).toHaveBeenCalledWith("A", expect.any(Number), expect.any(Number));
  more("A"); fire(item("Open"), "click"); expect(props.onOpen).toHaveBeenLastCalledWith("A");
  more("C"); expect(items().map(el => el.textContent)).toEqual(["Open"]);
});

it("페이지 ⋮ 은 Open·Rename·Delete 만 — 하위가 있어도 휴지통 확인창을 연다", () => {
  draw(); unfold("A");
  more("P2"); expect(items().map(el => el.querySelector("span")?.textContent)).toEqual(["Open", "Rename", "Delete"]);
  expect(item("Delete").disabled).toBe(false); expect(item("Delete").querySelector("kbd")).toBeNull();
  fire(item("Open"), "click"); expect(props.onOpen).toHaveBeenLastCalledWith("P2");
  more("P4"); expect(item("Delete").disabled).toBe(false); fire(item("Delete"), "click"); expect(props.onDelete).not.toHaveBeenCalled();
  const dialog = document.querySelector('[role="alertdialog"]')!; expect(dialog.textContent).toContain("goes to Trash. You can restore it from Trash.");
  fire([...dialog.querySelectorAll("button")].find(el => el.textContent === "Move to Trash")!, "click"); expect(props.onDelete).toHaveBeenCalledExactlyOnceWith("P4");
});

it("우클릭도 ⋮ 메뉴를 열고, 트리에서 고른 Rename 은 트리 줄 안 이름 칸에서 바꾼다", () => {
  draw(); unfold("A");
  act(() => { row("P1").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 50 })); });
  expect(items().map(el => el.textContent)).toEqual(["Open", "Rename", "Delete"]);
  fire(item("Rename"), "click"); expect(document.activeElement).toBe(treeInput());
  type(treeInput()!, "새 이름"); key(treeInput()!, "Enter");
  expect(props.onRename).toHaveBeenCalledExactlyOnceWith("P1", "새 이름"); expect(treeInput()).toBeNull();
  more("A"); fire(item("Rename"), "click");
  expect(treeInput()).not.toBeNull(); expect(host.querySelector(".canvas-list-main .canvas-list-name-input")).toBeNull();
  key(treeInput()!, "Escape"); expect(treeInput()).toBeNull(); expect(props.onRename).toHaveBeenCalledOnce();
  vi.mocked(props.canEdit).mockReturnValue(false); draw(); more("A"); expect(items().map(el => el.textContent)).toEqual(["Open"]);
});

it("트리 ⋮ 의 즐겨찾기는 트리에도 맨 위 '즐겨찾기' 칸(★)으로 보이고, 폴더 안 캔버스는 폴더에서 빠진다", () => {
  draw(); more("A"); fire(item("Add to favorites"), "click"); more("B"); fire(item("Add to favorites"), "click");
  expect([...host.querySelectorAll(".canvas-tree-sec-label .canvas-tree-sec-name")].map(el => el.textContent)).toEqual(["Favorites", "Canvases"]); // 폴더 f 는 비어 사라짐
  expect(labels()).toEqual(["A", "B", "C"]);
  // 칸 제목 밑 줄엔 ★ 를 다시 달지 않는다(Jay 12-02) — 칸에 표 있는 캔버스가 없으니 빈 자리도 없다(Jay 12-03 ⑦-3)
  expect(row("A").querySelector(".canvas-tree-name > svg")).toBeNull(); expect(row("A").querySelector(".canvas-tree-noicon")).toBeNull();
  more("B"); fire(item("Remove from favorites"), "click"); expect(labels()).toEqual(["A", "f", "B", "C"]);
});

it("사이드바 칸을 주면 트리를 그 칸에 그리고(목록은 한 칸) 고르기는 목록에 닿으며, null 이면 트리를 안 그린다", () => {
  const slot = document.createElement("div"); document.body.appendChild(slot);
  props.treeSlot = slot; draw();
  expect(slot.querySelector(".canvas-tree")).not.toBeNull(); expect(host.querySelector(".canvas-tree")).toBeNull();
  expect(host.querySelector(".canvas-list.side-tree")).not.toBeNull();
  const a = [...slot.querySelectorAll<HTMLElement>(".canvas-tree-row")].find(el => el.querySelector(".canvas-tree-label")?.textContent === "A")!;
  fire(a.querySelector(".canvas-tree-name")!, "click"); expect(host.querySelector(".canvas-tree-head h2")?.textContent).toBe("A");
  props.treeSlot = null; draw(); expect(slot.querySelector(".canvas-tree")).toBeNull(); expect(host.querySelector(".canvas-tree")).toBeNull();
  slot.remove();
});
