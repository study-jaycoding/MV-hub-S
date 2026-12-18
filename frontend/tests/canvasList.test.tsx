// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CanvasList } from "../src/components/scene/CanvasList";
import type { Scene } from "../src/lib/scenes";
import { setLang } from "../src/lib/i18n";
import { STORAGE_KEYS } from "../src/lib/storageKeys";
import { getAccountNamespace } from "../src/lib/accountScope";
import * as sceneKeep from "../src/lib/sceneKeep";
import * as scenePages from "../src/lib/scenePages";

vi.mock("../src/components/TopBar", () => ({ CanvasFloatIcon: () => <svg data-window /> }));
vi.mock("../src/lib/workspaceOptionsCache", () => ({ cachedWorkspaceOptions: () => [], fetchWorkspaceOptions: async () => [] }));
const scene = (id: string, folder?: string): Scene => ({ id, name: id, created_at: 123, cards: [{ id: `c-${id}`, kind: "text", x: 0, y: 0 }], edges: [],
  ...(folder ? { tabFolder: { id: folder, name: folder } } : {}) });
let host: HTMLDivElement;
let root: Root;
let props: ComponentProps<typeof CanvasList>;
const draw = () => act(() => root.render(<CanvasList {...props} />));
const click = (element: Element) => act(() => { element.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
const dbl = (element: Element) => act(() => { element.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); }); // 카드·폴더는 두 번 눌러 연다(Jay 12-03)
// 트리 줄 단추는 뺀다 — 트리엔 숫자가 없어 이름만으로 카드와 겹친다(트리는 canvasListTree 에서)
const button = (label: string, within: ParentNode = document) => [...within.querySelectorAll<HTMLButtonElement>("button:not(.canvas-tree-name)")].find(el => el.textContent === label || el.getAttribute("aria-label") === label)!;
const input = (element: HTMLInputElement, value: string) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
});
const key = (element: Element, value: string, extra: KeyboardEventInit = {}) => act(() => { element.dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true, ...extra })); });
const cards = () => [...host.querySelectorAll<HTMLElement>("[data-canvas-id]")].map(el => el.dataset.canvasId);
const more = (id: string) => click(host.querySelector(`[data-canvas-id="${id}"] .canvas-list-more`)!);
const renameInput = () => host.querySelector<HTMLInputElement>(".canvas-list-name-input")!;
// 머리 막대(시안 ⑥) — 🔍 로 찾기 칸을 펼치고, [레이아웃]·[필터] 메뉴에서 고른다
const openSearch = () => click(host.querySelector('.canvas-list-tools button[aria-label="찾기"]')!);
const search = () => host.querySelector<HTMLInputElement>('.canvas-list-tools input[type="search"]')!;
const tool = (kind: "layout" | "filter") => click(host.querySelectorAll(".canvas-list-tool")[kind === "layout" ? 0 : 1]);
// Workspace 줄은 이름 뒤에 캔버스 수(kbd)가 붙어 이름 칸(.canvas-ws-name)으로 찾는다(Jay 12-02)
const itemName = (el: Element) => el.querySelector(".canvas-ws-name")?.textContent ?? el.textContent;
const radio = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"], [role="menuitemcheckbox"]')].find(el => itemName(el) === label)!;
// 폴더 카드(Jay 12-02) — [이름, 수] · 누르면 그 폴더 안
const folderCards = () => [...host.querySelectorAll<HTMLElement>(".canvas-list-folder-card")].map(el => [el.querySelector("b")?.textContent, el.querySelector("small")?.textContent]);
const openFolderCard = (id: string) => dbl(host.querySelector(`[data-folder-id="${id}"] .canvas-list-folder-open`)!);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear(); setLang("ko");
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
  props = { scenes: [scene("A"), scene("B", "folder"), scene("C"), scene("D", "folder"), scene("E", "other")], activeId: "B", detachedIds: new Set(),
    canEdit: vi.fn(() => true), canAdd: vi.fn(() => true), onOpen: vi.fn(() => true), onAdd: vi.fn(() => null), onRename: vi.fn(() => true),
    onDelete: vi.fn(), onAssignWorkspace: vi.fn(), onDetach: vi.fn(async () => ({ ok: true })), onAction: vi.fn(), allowKeep: true };
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("reuses_page_summaries_for_unchanged_scenes", () => {
  props.scenes = [scene("parent"), { ...scene("child"), pageOf: { parentId: "parent" } }];
  const entry = vi.spyOn(scenePages, "entryOf");
  draw(); expect(entry).toHaveBeenCalled(); entry.mockClear();
  props = { ...props, activeId: "parent" }; draw();
  expect(entry).not.toHaveBeenCalled();
  props = { ...props, scenes: [...props.scenes] }; draw();
  expect(entry).toHaveBeenCalled();
});

it("탭 순서는 '폴더 (N)' 폴더 카드 → 폴더 없음 칸, 폴더 카드를 누르면 그 폴더 캔버스만 보이고 경로로 돌아간다(Jay 12-02 폴더 카드)", () => {
  props.scenes[0].workspace = { id: "w", name: "Team" }; draw();
  expect(cards()).toEqual(["A", "C"]); // 폴더 안 캔버스는 폴더 카드 뒤에 — 모든 캔버스 보기에 펼치지 않는다
  // 칸 이름은 한국어 화면에서도 영어(시안 모음) — 'Folders (2)' · 'Canvases (2)'
  expect([...host.querySelectorAll(".canvas-list-section b")].map(el => el.textContent)).toEqual(["Folders", "Canvases"]);
  expect([...host.querySelectorAll(".canvas-list-section .canvas-list-section-count")].map(el => el.textContent)).toEqual(["(2)", "(2)"]);
  expect(host.querySelector(".canvas-list-header h2")!.textContent).toBe("Canvas"); expect(host.querySelector(".canvas-list-add")).toBeNull(); // [추가하기] 없음
  expect(folderCards()).toEqual([["folder", "캔버스 2개"], ["other", "캔버스 1개"]]);
  expect(host.querySelector(".canvas-list-folder-card.current")?.getAttribute("data-folder-id")).toBe("folder"); // 지금 연 B 가 든 폴더 = 라임 아이콘
  // 새 캔버스 = Canvases 줄 맨 앞 둥근 ＋ · 폴더 연산이 없으면 Folders 줄 맨 앞은 빈 칸(줄만 맞춤)
  expect(host.querySelector(".canvas-list-lane.loose .canvas-list-slot .canvas-list-plus")!.getAttribute("aria-label")).toBe("새 캔버스");
  expect(host.querySelector(".canvas-list-lane.folders .canvas-list-slot")!.childElementCount).toBe(0); expect(host.querySelector(".canvas-list-new")).toBeNull();
  expect(host.querySelectorAll(".canvas-list-minimap > svg.scene-node-preview")).toHaveLength(2); // 미리보기 그림(시안 ⑪ B)
  expect(host.querySelector(".ws-mark-box.sm")).not.toBeNull();
  expect([...host.querySelectorAll('[data-canvas-id="A"] .canvas-list-stat b')].map(el => el.textContent)).toEqual(["1", "0"]);
  expect(host.querySelector("time")).toBeNull();
  dbl(button("C")); expect(props.onOpen).toHaveBeenCalledWith("C");
  openFolderCard("folder");
  expect(cards()).toEqual(["B", "D"]); expect(host.querySelector(".canvas-list-header h2")!.textContent).toBe("folder");
  expect(host.querySelector(".canvas-list-header > span")!.textContent).toBe("2개");
  expect(host.querySelector(".canvas-list-current")?.getAttribute("data-canvas-id")).toBe("B");
  expect(host.querySelector('[data-canvas-id="B"] .canvas-list-current-badge')!.textContent).toBe("Current"); // 지금 연 캔버스 = 'Current'(시안 모음)
  expect(host.querySelector(".canvas-list-folder-card")).toBeNull();
  expect([...host.querySelectorAll(".canvas-list-plus")].map(el => el.getAttribute("aria-label"))).toEqual(["새 캔버스"]); // 폴더 안 = 새 캔버스 ＋ 하나
  expect([...host.querySelectorAll(".canvas-tree-crumb button")].map(el => el.textContent)).toEqual(["All"]); // 경로 맨 앞 = 트리 머리 줄과 같은 'All'
  expect(host.querySelector(".canvas-tree-row.folder.on .canvas-tree-label")?.textContent).toBe("folder"); // 트리의 그 폴더 줄이 켜진다
  click(host.querySelector(".canvas-tree-crumb button")!); expect(cards()).toEqual(["A", "C"]); expect(host.querySelector(".canvas-tree-row.folder.on")).toBeNull();
});

it("찾기·특정 폴더 필터 중에는 폴더 카드 대신 맞는 캔버스를 바로 보이고, 들어가 있던 폴더가 사라지면 모든 캔버스로 돌아간다", () => {
  draw(); openSearch(); input(search(), "d"); expect(cards()).toEqual(["D"]); expect(host.querySelector(".canvas-list-folder-card")).toBeNull();
  input(search(), ""); expect(folderCards()).toHaveLength(2);
  openFolderCard("other"); expect(cards()).toEqual(["E"]);
  props.scenes = props.scenes.map(item => item.id === "E" ? { ...item, tabFolder: undefined } : item); draw(); // 다른 곳(탭 줄)에서 폴더를 풀었다
  expect(host.querySelector(".canvas-list-header h2")!.textContent).toBe("Canvas"); expect(cards()).toEqual(["A", "C", "E"]);
});

it("대소문자 무시 포함 찾기와 이름순은 저장 순서를 바꾸지 않는다", () => {
  props.scenes = [scene("Zebra"), scene("alpha", "folder"), scene("Beta")]; draw();
  const original = props.scenes.map(item => item.id);
  tool("layout"); click(radio("Name"));
  expect(cards()).toEqual(["alpha", "Beta", "Zebra"]); expect(host.querySelector(".canvas-list-section")).toBeNull();
  openSearch(); input(search(), "ALP"); expect(cards()).toEqual(["alpha"]);
  expect(props.scenes.map(item => item.id)).toEqual(original);
  input(search(), "missing"); expect(host.textContent).toContain("찾는 캔버스가 없습니다");
  expect(host.textContent).not.toContain("캔버스가 없습니다 —"); expect(button("새 캔버스")).toBeTruthy();
});

it("빈 상태에도 새 캔버스를 만들 수 있고 이미지/리스트 보기만 기억한다", () => {
  props.scenes = []; draw(); expect(host.textContent).toContain("캔버스가 없습니다 — 새 캔버스를 만들면 탭 줄에도 생깁니다");
  tool("layout"); click(radio("List")); expect(localStorage.getItem(STORAGE_KEYS.canvasListView)).toBe("list");
  tool("layout"); expect(radio("List").getAttribute("aria-checked")).toBe("true"); key(document.querySelector('[role="menu"]')!, "Escape");
  act(() => root.unmount()); root = createRoot(host); draw(); expect(host.querySelector(".canvas-list-list")).not.toBeNull();
});

it("떼어낸 캔버스는 열기만 있고 기존 앞으로 가져오기 관문으로 보낸다", () => {
  props.detachedIds = new Set(["B"]); props.onOpen = vi.fn(() => false); draw();
  openFolderCard("folder"); more("B"); expect([...document.querySelectorAll('[role="menuitem"]')].map(el => el.textContent)).toEqual(["Open"]);
  click(button("Open")); expect(props.onOpen).toHaveBeenCalledWith("B"); expect(host.querySelector(".canvas-list")).not.toBeNull();
});

it("메뉴 키보드·방향키·Esc와 기존 보관/Export/새 창 관문", async () => {
  draw(); key(button("A"), "F10", { shiftKey: true });
  const menu = document.querySelector('[role="menu"]')!; expect(menu).not.toBeNull();
  // 메뉴 글자는 한국어 화면에서도 영어(Jay 12-02 '영어로 변경')
  expect([...menu.querySelectorAll('[role="menuitem"]')].map(el => el.textContent)).toEqual(["Open", "Open in new window", "Rename", "Assign workspace", "Add to favorites", "Keep", "Export", "Delete"]);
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
  draw(); openSearch(); input(search(), "missing"); click(button("새 캔버스"));
  expect(renameInput()).toBeNull(); expect(search().value).toBe("missing");
  expect(props.onOpen).not.toHaveBeenCalled();
});

function addNew() {
  props.onAdd = vi.fn(() => { props = { ...props, scenes: [...props.scenes, scene("New")] }; return "New"; });
  draw(); openSearch(); input(search(), "missing"); click(button("새 캔버스")); draw();
  expect(search().value).toBe("");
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
  setLang("en"); props.scenes = []; draw(); expect(host.querySelector(".canvas-list-header h2")!.textContent).toBe("Canvas");
  expect(host.querySelector(".canvas-tree-all")!.textContent).toBe("All"); expect(button("New canvas")).toBeTruthy(); expect(host.textContent).not.toMatch(/[가-힣]/);
  props.scenes = [scene("A"), scene("B", "folder")]; draw(); expect(host.textContent).toContain("Nodes"); expect(host.textContent).not.toMatch(/[가-힣]/);
  more("A"); expect(document.querySelector('[role="menu"]')!.textContent).not.toMatch(/[가-힣]/); key(document.querySelector('[role="menu"]')!, "Escape");
  for (const kind of ["layout", "filter"] as const) {
    tool(kind); expect(document.querySelector('[role="menu"]')!.textContent).not.toMatch(/[가-힣]/); key(document.querySelector('[role="menu"]')!, "Escape");
  }
  expect([...host.querySelectorAll(".canvas-list-tool")].map(el => el.textContent)).toEqual(["Layout▾", "Filter▾", ""]);
});
it("같은 씬 객체의 미니맵은 찾기·보기 변경 때 다시 계산하지 않는다", () => {
  // 모든 캔버스 보기는 폴더 없는 A·C 만 카드(폴더 안은 폴더 카드 뒤에)
  const preview = vi.spyOn(sceneKeep, "buildSceneNodePreview"); draw(); expect(preview).toHaveBeenCalledTimes(2);
  openSearch(); input(search(), "A"); expect(preview).toHaveBeenCalledTimes(2);
  tool("layout"); click(radio("List")); expect(preview).toHaveBeenCalledTimes(2);
  input(search(), ""); expect(preview).toHaveBeenCalledTimes(2);
});
// ── 목록 화면 다듬기(Jay 12-02 시안 ①~⑥, ④=B) ──
const favKey = () => `${STORAGE_KEYS.canvasFavorites}:${getAccountNamespace()}`;
// ⋮ 메뉴 항목 — 카드 별 단추도 같은 이름('Add to favorites')이라 메뉴 안에서만 찾는다
const menuItem = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(el => el.textContent === label)!;
const favStars = () => [...host.querySelectorAll<HTMLElement>('.canvas-list-star-btn[aria-pressed="true"]')].map(el => el.closest<HTMLElement>("[data-canvas-id]")!.dataset.canvasId);
it("즐겨찾기는 ⋮ 메뉴로 넣고 빼며 맨 위 칸·★ 로 보이고, 폴더 칸에 겹치지 않으며 계정별로 기억한다", () => {
  localStorage.setItem(`${STORAGE_KEYS.canvasFavorites}:다른계정`, JSON.stringify(["C"])); draw();
  expect(favStars()).toEqual([]); // 다른 계정의 즐겨찾기는 섞이지 않는다
  more("A"); click(menuItem("Add to favorites")); openFolderCard("folder"); more("B"); click(menuItem("Add to favorites"));
  click(host.querySelector(".canvas-tree-crumb button")!);
  expect(cards()).toEqual(["A", "B", "C"]);
  expect([...host.querySelectorAll(".canvas-list-section b")].map(el => el.textContent)).toEqual(["Favorites", "Folders", "Canvases"]);
  expect([...host.querySelectorAll(".canvas-list-section .canvas-list-section-count")].map(el => el.textContent)).toEqual(["(2)", "(2)", "(1)"]);
  expect(folderCards()).toEqual([["folder", "캔버스 2개"], ["other", "캔버스 1개"]]); // 폴더 수엔 즐겨찾기한 B 도 센다(즐겨찾기 칸은 지름길)
  expect(favStars()).toEqual(["A", "B"]);
  expect(JSON.parse(localStorage.getItem(favKey())!)).toEqual(["A", "B"]);
  act(() => root.unmount()); root = createRoot(host); draw(); expect(cards().slice(0, 2)).toEqual(["A", "B"]); // 다시 열어도 남는다
  more("A"); click(menuItem("Remove from favorites")); expect(JSON.parse(localStorage.getItem(favKey())!)).toEqual(["B"]);
  expect(cards()).toEqual(["B", "A", "C"]);
});

it("카드 별 단추로 바로 즐겨찾기 — 누르면 체크(꽉 찬 별·Favorites 칸·기억), 다시 누르면 풀림, 캔버스는 열지 않는다(Jay 12-02)", () => {
  draw();
  const star = (id: string) => host.querySelector<HTMLButtonElement>(`[data-canvas-id="${id}"] .canvas-list-star-btn`)!;
  // 여는 단추 밖 단추 · 즐겨찾기 아님 = 빈 별 + 'Add to favorites'(말풍선 글자 = data-tip)
  expect(star("A").closest(".canvas-list-open")).toBeNull();
  expect([star("A").getAttribute("aria-pressed"), star("A").getAttribute("aria-label"), star("A").dataset.tip]).toEqual(["false", "Add to favorites", "Add to favorites"]);
  expect(star("A").querySelector("svg")!.getAttribute("fill")).toBe("none");
  click(star("A"));
  expect(props.onOpen).not.toHaveBeenCalled(); expect(JSON.parse(localStorage.getItem(favKey())!)).toEqual(["A"]);
  expect([...host.querySelectorAll(".canvas-list-section b")].map(el => el.textContent)).toEqual(["Favorites", "Folders", "Canvases"]);
  expect([star("A").getAttribute("aria-pressed"), star("A").dataset.tip, star("A").classList.contains("on")]).toEqual(["true", "Remove from favorites", true]);
  expect(star("A").querySelector("svg")!.getAttribute("fill")).toBe("currentColor");
  click(star("A")); expect(JSON.parse(localStorage.getItem(favKey())!)).toEqual([]); expect(star("A").getAttribute("aria-pressed")).toBe("false");
  expect(props.onOpen).not.toHaveBeenCalled();
});

it("빨간 휴지통 칩(Jay 12-18 G2) — 지운 페이지 수가 있는 카드만, 999+, 누르면 그 캔버스로 휴지통 열기 · 리스트 보기는 넷째 '휴지통' 칸(L1)", () => {
  const onOpenTrash = vi.fn();
  props = { ...props, scenes: [scene("A"), scene("C"), scene("D"), scene("E")], trashCounts: new Map([["A", 1], ["C", 1200], ["E", 0]]), onOpenTrash }; draw();
  const chip = (id: string) => host.querySelector<HTMLButtonElement>(`[data-canvas-id="${id}"] .canvas-list-trash-btn`);
  expect(chip("A")!.textContent).toBe("1▾"); expect(chip("A")!.getAttribute("aria-label")).toBe("Trash · 1 page");
  expect(chip("A")!.querySelector("svg")).not.toBeNull();
  expect(chip("C")!.querySelector("b")!.textContent).toBe("999+"); expect(chip("C")!.title).toBe("Trash · 1200 pages");
  expect(host.querySelector('[data-canvas-id="E"]')).not.toBeNull(); expect(chip("D")).toBeNull(); expect(chip("E")).toBeNull(); // 0·없음 = 칩 없음
  expect(host.querySelector('[data-canvas-id="A"]')!.classList.contains("has-trash")).toBe(true);
  expect(host.querySelector('[data-canvas-id="D"]')!.classList.contains("has-trash")).toBe(false);
  click(chip("A")!); expect(onOpenTrash).toHaveBeenCalledExactlyOnceWith("A"); expect(props.onOpen).not.toHaveBeenCalled();
  expect(host.querySelector('[data-canvas-id="A"] .canvas-list-stat-trash')!.textContent).toBe(""); // 격자는 칸 자리를 안 그린다
  tool("layout"); click(radio("List"));
  // 리스트 = 노드·생성·페이지·휴지통 네 칸 — 수가 있으면 단추(큰 수 + '휴지통'), 없으면 흐린 '—휴지통' 자리
  expect(chip("A")!.textContent).toBe("1휴지통▾"); expect(chip("C")!.querySelector("b")!.textContent).toBe("999+");
  expect(chip("D")).toBeNull(); expect(host.querySelector('[data-canvas-id="D"] .canvas-list-stat-trash')!.textContent).toBe("—휴지통");
  expect(host.querySelector('[data-canvas-id="A"] .canvas-list-stat-trash')!.textContent).toBe("");
  vi.mocked(onOpenTrash).mockClear(); click(chip("C")!); expect(onOpenTrash).toHaveBeenCalledExactlyOnceWith("C");
});

it("페이지 칩(아이콘·수·떨어진 수 주황·▾)이 Pages 목록을 열어 페이지·떨어진 페이지를 나눠 보이고, 기본 이름 페이지는 Empty, 줄을 누르면 그 페이지를 연다", () => {
  const page = (id: string, parentId: string, extra: Partial<Scene> = {}): Scene => ({ id, name: id, created_at: 1, cards: [], edges: [], pageOf: { parentId }, ...extra });
  props.scenes = [{ ...scene("A"), cards: [{ id: "e1", kind: "page", pageId: "P1", x: 0, y: 0, w: 260, h: 180 }] },
    page("P1", "A", { cards: [{ id: "t1", kind: "text", x: 0, y: 0 }, { id: "t2", kind: "text", x: 0, y: 0 }] }), page("P2", "A", { name: "빈 페이지" }), scene("B")];
  draw();
  const toggle = host.querySelector<HTMLButtonElement>('[data-canvas-id="A"] .canvas-list-pages-btn')!;
  expect(toggle.textContent).toBe("11▾"); expect(toggle.getAttribute("aria-label")).toBe("페이지 2"); expect(host.querySelector('[data-canvas-id="B"] .canvas-list-pages-btn')).toBeNull();
  // 판에 있는 수 = 굵은 숫자 · 떨어진 수 = 주황 배지 — 정보 줄의 페이지 수는 칩이 맡는다(시안 모음)
  expect(toggle.querySelector("b")!.textContent).toBe("1"); expect(toggle.querySelector("svg")).not.toBeNull();
  expect([...toggle.querySelectorAll(".canvas-list-count-badge")].map(el => `${el.className}:${el.textContent}`)).toEqual(["canvas-list-count-badge loose:1"]);
  expect(host.querySelector(".canvas-list-stat.pages")).toBeNull();
  // 떨어진 페이지가 있는 카드만 has-loose — 격자에선 '+N' 알약이 칩 왼쪽 바깥이라 정보 줄 자리를 더 비운다(Jay 12-18 P2)
  expect(host.querySelector('[data-canvas-id="A"]')!.classList.contains("has-loose")).toBe(true);
  expect(host.querySelector('[data-canvas-id="B"]')!.classList.contains("has-loose")).toBe(false);
  expect(host.querySelector("details")).toBeNull(); // 펼쳐서 격자를 밀던 방식은 없다
  click(toggle); expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect([...document.querySelectorAll(".canvas-list-menu-head")].map(el => el.textContent)).toEqual(["Pages in ANodes", "Detached"]);
  expect([...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].map(el => [el.querySelector("span")!.textContent, el.querySelector("kbd")!.textContent, el.classList.contains("loose")]))
    .toEqual([["P1", "2", false], ["Empty", "0", true]]);
  expect(document.querySelectorAll('[role="menuitem"]')[1].querySelector("span")!.classList.contains("blank")).toBe(true);
  click(document.querySelector('[role="menuitem"]')!); expect(props.onOpen).toHaveBeenCalledExactlyOnceWith("P1"); expect(document.querySelector('[role="menu"]')).toBeNull();
  // 줄의 연필 = 그 줄이 이름 칸(Jay 12-03) — 페이지는 열지 않고, Esc 는 이름 칸만 닫는다(메뉴는 그대로) · Enter = 저장
  click(toggle); vi.mocked(props.onOpen).mockClear();
  click(document.querySelectorAll('[role="menuitem"]')[1].querySelector(".canvas-list-rename")!);
  const pageName = () => document.querySelector<HTMLInputElement>(".canvas-list-page-rename .canvas-list-name-input")!;
  expect(pageName().value).toBe("빈 페이지"); expect(document.activeElement).toBe(pageName()); expect(props.onOpen).not.toHaveBeenCalled();
  key(pageName(), "Escape"); expect(pageName()).toBeNull(); expect(document.querySelector('[role="menu"]')).not.toBeNull(); expect(props.onRename).not.toHaveBeenCalled();
  key(document.querySelectorAll<HTMLElement>('[role="menuitem"]')[0], "F2"); input(pageName(), "1막"); key(pageName(), "Enter");
  expect(props.onRename).toHaveBeenCalledExactlyOnceWith("P1", "1막"); expect(pageName()).toBeNull(); expect(props.onOpen).not.toHaveBeenCalled();
  // 부모 캔버스가 다른 창에 떠 있으면 연필 없음
  key(document.querySelector('[role="menu"]')!, "Escape"); props.detachedIds = new Set(["A"]); draw(); click(toggle);
  expect(document.querySelector('[role="menu"] .canvas-list-rename')).toBeNull();
});

it("레이아웃 메뉴 = View 그림 칸 두 개 + Sort 아이콘 줄, 고른 정렬 줄만 오른쪽 ✓(시안 ④ B, Jay 12-03)", () => {
  draw(); tool("layout");
  const menu = document.querySelector('[role="menu"]')!;
  expect([...menu.querySelectorAll(".canvas-list-menu-head")].map(el => el.textContent)).toEqual(["View", "Sort"]);
  expect([...menu.querySelectorAll(".canvas-list-view-tiles > button")].map(el => [el.textContent, el.getAttribute("aria-checked")])).toEqual([["Grid", "true"], ["List", "false"]]);
  const sorts = () => [...document.querySelectorAll<HTMLButtonElement>('[role="menu"] button.sort')].map(el => [el.textContent, el.getAttribute("aria-checked"), el.querySelectorAll("svg").length]);
  expect(sorts()).toEqual([["Tab order", "true", 2], ["Name", "false", 1]]); // 아이콘 + 고른 줄만 ✓
  click(radio("Name")); tool("layout"); expect(sorts()).toEqual([["Tab order", "false", 1], ["Name", "true", 2]]);
});

it("격자/리스트 보기를 App 이 들면 그 값을 쓰고, 고르면 알린다(저장은 그대로 — 리스트면 App 이 Card size 를 막는다, Jay 12-03)", () => {
  props.view = "list"; props.onViewChange = vi.fn(); draw();
  expect(host.querySelector(".canvas-list-list")).not.toBeNull();
  tool("layout"); click(radio("Grid"));
  expect(props.onViewChange).toHaveBeenCalledExactlyOnceWith("grid"); expect(localStorage.getItem(STORAGE_KEYS.canvasListView)).toBe("grid");
  expect(host.querySelector(".canvas-list-list")).not.toBeNull(); // App 이 값을 바꿔 줄 때까지 그대로
});

it("두 번 눌러 연다 — 한 번 누름은 열지 않고, Enter = 열기 · F2·이름 옆 연필 = 이름 칸(Jay 12-03)", () => {
  props.detachedIds = new Set(["C"]); draw();
  const open = (id: string) => host.querySelector<HTMLElement>(`[data-canvas-id="${id}"] .canvas-list-open`)!;
  const pen = (id: string) => host.querySelector(`[data-canvas-id="${id}"] .canvas-list-name > .canvas-list-rename`);
  click(open("A")); expect(props.onOpen).not.toHaveBeenCalled();
  dbl(open("A")); expect(props.onOpen).toHaveBeenCalledExactlyOnceWith("A");
  key(open("A"), "Enter"); expect(props.onOpen).toHaveBeenCalledTimes(2);
  // 연필 = 메뉴 Rename 과 같은 조건(다른 창에 떠 있는 C 는 없음) · 누르면 이름 칸, 캔버스는 열지 않는다
  expect(pen("C")).toBeNull();
  dbl(pen("A")!); expect(props.onOpen).toHaveBeenCalledTimes(2); // 연필을 빨리 두 번 눌러도 열지 않는다
  click(pen("A")!); expect(renameInput()).not.toBeNull(); expect(props.onOpen).toHaveBeenCalledTimes(2);
  input(renameInput(), "새 A"); key(renameInput(), "Enter"); expect(props.onRename).toHaveBeenCalledExactlyOnceWith("A", "새 A"); expect(props.onOpen).toHaveBeenCalledTimes(2);
  key(open("A"), "F2"); expect(renameInput()).not.toBeNull(); key(renameInput(), "Escape");
  vi.mocked(props.canEdit).mockReturnValue(false); draw(); expect(pen("A")).toBeNull();
});

it("라임 테두리는 누른(초점) 카드로 옮겨 간다 — 고른 게 없으면 지금 캔버스, 폴더를 드나들면 다시 지금 캔버스(Jay 12-03)", () => {
  props.scenes = [scene("A"), scene("B"), scene("C", "folder"), scene("D", "folder")]; draw();
  const lit = () => [...host.querySelectorAll<HTMLElement>(".canvas-list-sel")].map(el => el.dataset.canvasId ?? el.dataset.folderId);
  const focus = (selector: string) => act(() => host.querySelector<HTMLElement>(selector)!.focus());
  expect(lit()).toEqual(["B"]); // 지금 캔버스(B)
  focus('[data-canvas-id="A"] .canvas-list-open'); expect(lit()).toEqual(["A"]);
  expect(host.querySelector('[data-canvas-id="B"]')!.classList.contains("canvas-list-current")).toBe(true); // Current 표는 그대로
  focus('[data-folder-id="folder"] .canvas-list-folder-open'); expect(lit()).toEqual([]);
  expect(host.querySelector('[data-folder-id="folder"]')!.classList.contains("sel")).toBe(true);
  openFolderCard("folder"); expect(cards()).toEqual(["C", "D"]); expect(lit()).toEqual([]); // B 는 이 폴더에 없다
  focus('[data-canvas-id="D"] .canvas-list-open'); expect(lit()).toEqual(["D"]);
  click(button("All")); expect(lit()).toEqual(["B"]); // 밖으로 나오면 다시 지금 캔버스
});

it("폴더 카드도 두 번 눌러(Enter) 들어가고, 폴더 이름 옆 연필 = 폴더 이름 칸 — 안의 캔버스가 다른 창에 떠 있으면 연필 없음(Jay 12-03)", () => {
  const onTabFolder = vi.fn(() => true); props.onTabFolder = onTabFolder; draw();
  const openBtn = (id: string) => host.querySelector<HTMLElement>(`[data-folder-id="${id}"] .canvas-list-folder-open`)!;
  const pen = (id: string) => host.querySelector(`[data-folder-id="${id}"] .canvas-list-rename`);
  click(openBtn("folder")); expect(cards()).toEqual(["A", "C"]); // 한 번 누름 = 그대로
  click(pen("folder")!); const name = host.querySelector<HTMLInputElement>(".canvas-list-folder-input")!; expect(cards()).toEqual(["A", "C"]);
  input(name, "묶음"); key(name, "Enter"); expect(onTabFolder).toHaveBeenCalledExactlyOnceWith({ type: "rename", folderId: "folder", name: "묶음" });
  key(openBtn("other"), "Enter"); expect(host.querySelector(".canvas-list-header h2")!.textContent).toBe("other");
  click(button("All")); props.detachedIds = new Set(["B"]); draw();
  expect([pen("folder"), !!pen("other")]).toEqual([null, true]);
});

it("리스트 줄의 공간 이름을 누르면 Assign workspace 창 — 다른 창 캔버스는 못 바꾸고, 두 번 눌러도 캔버스는 안 열린다(Jay 12-03)", () => {
  localStorage.setItem(STORAGE_KEYS.canvasListView, "list");
  props.scenes = [{ ...scene("A"), workspace: { id: "w", name: "Team" } }, scene("B"), scene("C")]; props.detachedIds = new Set(["C"]); draw();
  const ws = (id: string) => host.querySelector<HTMLElement>(`[data-canvas-id="${id}"] .canvas-list-workspace`)!;
  expect(["A", "B", "C"].map(id => ws(id).classList.contains("can-pick"))).toEqual([true, true, false]);
  dbl(ws("B")); expect(props.onOpen).not.toHaveBeenCalled(); expect(document.querySelector(".scene-ws-menu")).toBeNull();
  click(ws("B")); expect(document.querySelector(".scene-ws-menu")).not.toBeNull(); expect(props.onOpen).not.toHaveBeenCalled();
});

it("연필·공간 이름에서 시작한 휠 클릭은 새 창을 안 열고 끌기도 시작하지 않는다 — 카드 몸통에서는 그대로(묶음 리뷰 6 A3)", async () => {
  localStorage.setItem(STORAGE_KEYS.canvasListView, "list");
  props.onTabFolder = vi.fn(() => true); // 카드 끌기 = 폴더 연산이 될 때
  props.scenes = [{ ...scene("A"), workspace: { id: "w", name: "Team" } }, scene("B")]; draw();
  const open = host.querySelector<HTMLElement>('[data-canvas-id="A"] .canvas-list-open')!;
  const pen = open.querySelector(".canvas-list-name > .canvas-list-rename")!, ws = open.querySelector(".canvas-list-workspace.can-pick")!;
  const body = open.querySelector(".canvas-list-preview")!;
  const wheel = async (el: Element) => {
    await act(async () => { el.dispatchEvent(new MouseEvent("auxclick", { bubbles: true, button: 1 })); await new Promise(resolve => setTimeout(resolve, 0)); });
  };
  // 실제 순서 = 누름(mousedown) 뒤 카드 단추에서 dragstart — 대상은 늘 카드 단추라 누른 자리로 가린다
  const drag = (from: Element) => {
    act(() => { from.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); });
    const setData = vi.fn(), event = new Event("dragstart", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: { setData, effectAllowed: "" } });
    act(() => { open.dispatchEvent(event); });
    return [event.defaultPrevented, setData.mock.calls.length];
  };
  await wheel(pen); await wheel(ws); expect(props.onDetach).not.toHaveBeenCalled();
  expect([drag(pen), drag(ws)]).toEqual([[true, 0], [true, 0]]);
  expect(drag(body)).toEqual([false, 1]);
  await wheel(body); expect(props.onDetach).toHaveBeenCalledTimes(1);
});

it("카드 정보는 노드·생성(New+Comfy) 수와 풀이를 보이고, 리스트 보기(A4)는 머리 줄 없이 줄마다 공간·폴더 줄과 큰 숫자 칸 셋을 둔다", () => {
  props.scenes = [{ ...scene("A"), workspace: { id: "w", name: "Team" }, cards: [{ id: "g1", kind: "generation", x: 0, y: 0 }, { id: "g2", kind: "generation", x: 0, y: 0 },
    { id: "c1", kind: "comfy", x: 0, y: 0 }, { id: "t1", kind: "text", x: 0, y: 0 }] }, { ...scene("B"), cards: [] }, scene("C", "mv")];
  props.activeId = "A"; props.detachedIds = new Set(["B"]);
  draw();
  const stats = [...host.querySelectorAll<HTMLElement>('[data-canvas-id="A"] .canvas-list-stat')];
  expect(stats.map(el => el.querySelector("b")!.textContent)).toEqual(["4", "3"]); expect(stats[1].title).toBe("생성 = New 2 + Comfy 1");
  expect(host.querySelector(".canvas-list-plus svg")).not.toBeNull(); expect(host.querySelector(".canvas-list-more svg")).not.toBeNull(); // ＋·⋮ = 그림
  expect(host.querySelector(".canvas-list-meta, .canvas-list-chip")).toBeNull(); // 격자는 그대로 — 공간 줄·칩 없음
  tool("layout"); click(radio("List"));
  expect(host.querySelector(".canvas-list-columns")).toBeNull(); // 칸 머리 줄 없음
  const row = (id: string) => host.querySelector<HTMLElement>(`[data-canvas-id="${id}"]`)!;
  const cells = (id: string) => [...row(id).querySelectorAll(".canvas-list-stat, .canvas-list-stat-pages")].map(el => el.textContent);
  expect(cells("A")).toEqual(["노드4", "생성3", "—페이지"]); expect(cells("B")).toEqual(["노드0", "생성0", "—페이지"]);
  expect([...row("B").querySelectorAll(".canvas-list-stat b.zero")]).toHaveLength(2); // 0 은 흐리게
  // 이름 줄 = 이름 + Current / 다른 창 칩 · 그 밑 = 공간 이름(없으면 '워크스페이스 없음') · 폴더 · 왼쪽 띠 색 = 공간 표식과 같은 각도
  expect([...row("A").querySelectorAll(".canvas-list-chip")].map(el => el.textContent)).toEqual(["Current"]);
  expect([...row("B").querySelectorAll(".canvas-list-chip")].map(el => el.textContent)).toEqual(["다른 창에 열림"]);
  // 공간 = 글자 표 + 이름(Jay 12-03 — 워크스페이스 고르기 목록 모양) · 공간 없으면 표 없이 글만
  expect([row("A").querySelector(".canvas-list-meta")!.textContent, row("B").querySelector(".canvas-list-meta")!.textContent]).toEqual(["TTeam", "워크스페이스 없음"]);
  expect([row("A").querySelector(".canvas-list-workspace > .ws-mark-box")?.textContent, row("B").querySelector(".canvas-list-meta .ws-mark-box")]).toEqual(["T", null]);
  expect([row("A").classList.contains("has-ws"), row("A").style.getPropertyValue("--ws-h") !== "", row("B").classList.contains("has-ws")]).toEqual([true, true, false]);
  // 새 캔버스 ＋ 는 칸 줄 맨 앞 대신 제목 옆에 작게
  expect(host.querySelector('.canvas-list-section .canvas-list-plus[aria-label="새 캔버스"]')).not.toBeNull();
  expect(host.querySelector(".canvas-list-slot .canvas-list-plus")).toBeNull();
  tool("layout"); click(radio("Name")); // 이름순 = 평평한 줄 — 폴더 안 C 도 보인다
  expect(row("C").querySelector(".canvas-list-meta")!.textContent).toBe("워크스페이스 없음mv");
});

it("격자 카드 크기 = 보기 창 Card size 배율을 목록 CSS 변수로 넘긴다(Jay 12-03)", () => {
  draw(); expect(host.querySelector<HTMLElement>(".canvas-list")!.style.getPropertyValue("--canvas-card-scale")).toBe("1");
  props.cardScale = 1.45; draw(); expect(host.querySelector<HTMLElement>(".canvas-list")!.style.getPropertyValue("--canvas-card-scale")).toBe("1.45");
});

it("필터는 공간·폴더·페이지 있는 것으로 거르고, 🔍 찾기 칸은 Esc 로 닫고 비운다", () => {
  props.scenes[0].workspace = { id: "w", name: "Team" }; draw();
  tool("filter");
  // Workspace 줄 = 표 · 이름 · 캔버스 수 — 트리 Workspace 메뉴와 같은 줄(맨 위 캔버스 5개 중 A 만 Team)
  const wsRows = () => [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"].ws')];
  expect(wsRows().map(el => [itemName(el), el.querySelector("kbd")!.textContent])).toEqual([["All", "5"], ["Team", "1"], ["Unassigned", "4"]]);
  expect([wsRows()[0].querySelector(".canvas-ws-all"), wsRows()[1].querySelector(".ws-mark-box"), wsRows()[2].querySelector(".canvas-ws-none")].every(Boolean)).toBe(true);
  click(radio("Team")); expect(cards()).toEqual(["A"]); expect(document.querySelector('[role="menu"]')).not.toBeNull(); // 필터 메뉴는 고른 뒤에도 열린 채
  expect(host.querySelectorAll(".canvas-list-tool")[1].classList.contains("on")).toBe(true);
  click(radio("All")); click(radio("folder")); expect(cards()).toEqual(["B", "D"]);
  click(radio("No folder")); expect(cards()).toEqual(["A", "C"]);
  click(radio("With pages")); expect(cards()).toEqual([]); expect(host.textContent).toContain("찾는 캔버스가 없습니다");
  key(document.querySelector('[role="menu"]')!, "Escape"); expect(document.querySelector('[role="menu"]')).toBeNull();
  const all = () => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].filter(el => itemName(el) === "All");
  tool("filter"); click(radio("With pages")); click(all()[1]); key(document.querySelector('[role="menu"]')!, "Escape"); // 폴더도 전체로
  expect(host.querySelectorAll(".canvas-list-tool")[1].classList.contains("on")).toBe(false);
  expect(search()).toBeNull(); openSearch(); expect(document.activeElement).toBe(search());
  input(search(), "c"); expect(cards()).toEqual(["C"]);
  key(search(), "Escape"); expect(search()).toBeNull(); expect(cards()).toEqual(["A", "C"]); expect(folderCards()).toHaveLength(2);
  openSearch(); expect(search().value).toBe("");
});

it("필터를 켠 채 새 캔버스를 만들면 필터를 풀어 새 카드·이름 칸을 보이고 다른 카드 열기를 막지 않는다(묶음 리뷰 지적 1)", () => {
  props.onAdd = vi.fn(() => { props = { ...props, scenes: [...props.scenes, scene("New")] }; return "New"; });
  draw(); tool("filter"); click(radio("folder")); click(radio("With pages")); key(document.querySelector('[role="menu"]')!, "Escape");
  expect(cards()).toEqual([]);
  click(host.querySelector('.canvas-list-plus[aria-label="새 캔버스"]')!); draw(); // 둥근 ＋ → 새 캔버스(필터 중엔 평평한 줄 맨 앞, 시안 모음)
  expect(cards()).toContain("New"); expect(document.activeElement).toBe(renameInput());
  expect(host.querySelectorAll(".canvas-list-tool")[1].classList.contains("on")).toBe(false);
  key(renameInput(), "Escape"); vi.mocked(props.onOpen).mockClear();
  dbl(button("A")); expect(props.onOpen).toHaveBeenCalledExactlyOnceWith("A");
});

// ── 시안 v2(Jay 12-02 '②-1로 만들어') — [추가하기 ▾] 새 캔버스/새 폴더 · 카드를 폴더 상자에 끌어 넣기 · 띠 제목·폴더 탭 · 페이지 겹친 종이·작은 그림
const drag = (target: Element, id: string, type: "dragover" | "drop") => act(() => {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: { types: ["application/x-mvhub-canvas-id"], getData: () => id, dropEffect: "" } });
  target.dispatchEvent(event);
});
const dragOn = (id: string) => host.querySelector(`[data-canvas-id="${id}"] .canvas-list-open`)!.getAttribute("draggable");

it("트리 ＋ = 새 캔버스 / 새 폴더 · Folders 줄 맨 앞 둥근 ＋ = 새 폴더(이름 칸이 열린 빈 폴더 카드), 캔버스 카드를 끌어 놓으면 탭 줄과 같은 put(자기 자리) 한 번", () => {
  const onTabFolder = vi.fn(() => true); props.onTabFolder = onTabFolder; draw();
  click(host.querySelector('.canvas-tree-tool[aria-label="추가하기"]')!);
  const menuItems = () => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
  expect(menuItems().map(el => el.querySelector("span")!.firstChild!.textContent)).toEqual(["새 캔버스", "새 폴더"]);
  key(document.querySelector('[role="menu"]')!, "Escape");
  // 둥근 ＋ 는 글자 없이(마우스를 올리면 이름) — Folders 줄 = 새 폴더, Canvases 줄 = 새 캔버스(시안 모음)
  const plus = [...host.querySelectorAll<HTMLButtonElement>(".canvas-list-slot .canvas-list-plus")];
  expect(plus.map(el => [el.getAttribute("aria-label"), el.title, el.textContent])).toEqual([["새 폴더", "새 폴더", ""], ["새 캔버스", "새 캔버스", ""]]);
  click(plus[0]);
  const card = host.querySelector<HTMLElement>(".canvas-list-folder-card.canvas-list-folder-empty")!;
  expect(host.querySelector(".canvas-list-folder-card")).toBe(card); // 폴더 카드 맨 앞
  expect(card.classList.contains("empty")).toBe(false); // 전역 .empty(56px 여백)에 먹히면 이름 칸이 사라진다
  const name = card.querySelector<HTMLInputElement>(".canvas-list-folder-input")!; expect(document.activeElement).toBe(name);
  input(name, "내 폴더"); key(name, "Enter");
  expect([card.querySelector("b")!.textContent, card.querySelector("small")!.textContent]).toEqual(["내 폴더", "비어 있음"]);
  expect(card.querySelector<HTMLButtonElement>(".canvas-list-folder-open")!.disabled).toBe(true); // 빈 폴더는 들어갈 것이 없다
  expect(card.querySelector(".canvas-list-more")).toBeNull();
  expect(dragOn("A")).toBe("true");
  drag(card, "A", "dragover"); expect(card.classList.contains("drop")).toBe(true);
  drag(card, "A", "drop");
  expect(onTabFolder).toHaveBeenCalledExactlyOnceWith({ type: "put", id: "A", folder: { id: card.dataset.folderId, name: "내 폴더" }, beforeId: "A" });
  expect(host.querySelector(".canvas-list-folder-card.canvas-list-folder-empty")).toBeNull(); // 진짜 폴더가 되면 빈 카드는 사라진다
  drag(host.querySelector('[data-folder-id="folder"]')!, "B", "drop"); expect(onTabFolder).toHaveBeenCalledOnce(); // 이미 그 폴더면 그대로
});

it("폴더 카드 ⋮ = Open · Rename(카드 안 이름 칸) · Ungroup — 탭 줄과 같은 rename·ungroup, 안의 캔버스가 다른 창에 떠 있으면 막는다", () => {
  const onTabFolder = vi.fn(() => true); props.onTabFolder = onTabFolder; draw();
  const folderMore = () => click(host.querySelector('[data-folder-id="folder"] .canvas-list-more')!);
  const items = () => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
  folderMore(); expect(items().map(el => el.textContent)).toEqual(["Open", "Rename", "Ungroup"]);
  click(button("Rename"));
  const name = host.querySelector<HTMLInputElement>('[data-folder-id="folder"] .canvas-list-folder-input')!; expect(document.activeElement).toBe(name);
  input(name, "새 이름"); key(name, "Enter");
  expect(onTabFolder).toHaveBeenLastCalledWith({ type: "rename", folderId: "folder", name: "새 이름" });
  folderMore(); click(button("Ungroup")); expect(onTabFolder).toHaveBeenLastCalledWith({ type: "ungroup", folderId: "folder" });
  folderMore(); click(button("Open")); expect(cards()).toEqual(["B", "D"]);
  click(host.querySelector(".canvas-tree-crumb button")!);
  props.detachedIds = new Set(["D"]); draw(); folderMore();
  expect(items().map(el => el.disabled)).toEqual([false, true, true]);
});

it("폴더 연산이 없거나(고정 캔버스 창) 탭 목록을 못 다루면 새 폴더·끌기를 안 보인다", () => {
  draw(); expect(host.querySelector(".canvas-list-folder-card .canvas-list-more")).toBeNull(); // 폴더 카드 ⋮ 도 없다
  expect(host.querySelector('.canvas-list-plus[aria-label="새 폴더"]')).toBeNull(); // Folders 줄 맨 앞 ＋ 도 없다
  click(host.querySelector('.canvas-tree-tool[aria-label="추가하기"]')!);
  expect(document.querySelectorAll('[role="menuitem"]')).toHaveLength(1); expect(dragOn("A")).toBeNull();
  key(document.querySelector('[role="menu"]')!, "Escape");
  props.onTabFolder = vi.fn(() => true); props.canAdd = vi.fn(() => false); draw(); expect(dragOn("A")).toBeNull();
  expect(host.querySelector('.canvas-list-plus[aria-label="새 폴더"]')).toBeNull(); expect(host.querySelector<HTMLButtonElement>('.canvas-list-plus[aria-label="새 캔버스"]')!.disabled).toBe(true);
});

it("트리를 숨긴(사이드바 접힘) 폴더 안에서도 맨 앞 둥근 ＋ 로 새 캔버스를 만든다(Codex 리뷰 중간 1)", () => {
  props.treeSlot = null; props.onAdd = vi.fn(() => { props = { ...props, scenes: [...props.scenes, scene("New")] }; return "New"; });
  draw(); expect(host.querySelector(".canvas-tree")).toBeNull();
  openFolderCard("folder"); expect(cards()).toEqual(["B", "D"]);
  click(host.querySelector('.canvas-list-lane.inside .canvas-list-plus[aria-label="새 캔버스"]')!); draw();
  expect(props.onAdd).toHaveBeenCalledOnce(); expect(cards()).toContain("New"); expect(document.activeElement).toBe(renameInput());
});

it("사이드바를 접은 평평한 목록(이름순)도 폴더 연산이 되면 맨 앞 ＋ = [추가하기] 메뉴 — 새 폴더 길이 남는다(묶음 리뷰 3 B3)", () => {
  props.treeSlot = null; props.onTabFolder = vi.fn(() => true); draw();
  tool("layout"); click(radio("Name"));
  const plus = host.querySelector<HTMLButtonElement>(".canvas-list-lane.flat .canvas-list-plus")!;
  expect([plus.getAttribute("aria-label"), plus.getAttribute("aria-haspopup")]).toEqual(["추가하기", "menu"]);
  click(plus);
  const items = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
  expect(items.map(el => el.querySelector("span")!.firstChild!.textContent)).toEqual(["새 캔버스", "새 폴더"]);
  click(items[1]);
  expect(host.querySelector(".canvas-list-lane.flat")).toBeNull(); // 새 폴더는 탭 순서로 돌아가 폴더 칸을 보인다
  expect(document.activeElement).toBe(host.querySelector(".canvas-list-folder-card.canvas-list-folder-empty .canvas-list-folder-input"));
});

it("폴더가 없어도 폴더 연산이 되면 'Folders (0)' 줄에 둥근 ＋(새 폴더)를 둔다 — 머리 [추가하기]가 없어도 새 폴더 길이 남는다(시안 모음)", () => {
  props.scenes = [scene("A"), scene("C")]; draw();
  expect([...host.querySelectorAll(".canvas-list-section")].map(el => el.textContent)).toEqual(["Canvases(2)"]); // 폴더 연산이 없으면 폴더 줄도 없다
  props.onTabFolder = vi.fn(() => true); draw();
  expect([...host.querySelectorAll(".canvas-list-section")].map(el => el.textContent)).toEqual(["Folders(0)", "Canvases(2)"]);
  click(host.querySelector('.canvas-list-lane.folders .canvas-list-plus')!);
  expect(host.querySelector(".canvas-list-folder-card.canvas-list-folder-empty")).not.toBeNull(); expect(document.activeElement).toBe(host.querySelector(".canvas-list-folder-input"));
});

it("새 캔버스는 접어 둔 '폴더 없음' 칸을 펼쳐 이름 칸을 보이고, 캔버스가 없으면 새 폴더는 누를 수 없다(시안 v2 Codex 리뷰 중간 1·2)", () => {
  props.onTabFolder = vi.fn(() => true);
  props.onAdd = vi.fn(() => { props = { ...props, scenes: [...props.scenes, scene("New")] }; return "New"; });
  draw(); click([...host.querySelectorAll(".canvas-list-section .canvas-list-fold")].at(-1)!); expect(cards()).not.toContain("A"); // Canvases 칸 접기
  expect(host.querySelector('.canvas-list-plus[aria-label="새 캔버스"]')).toBeNull(); // 접으면 그 칸 ＋ 도 숨는다 — 트리 ＋ 로 만든다
  click(host.querySelector('.canvas-tree-tool[aria-label="추가하기"]')!); click(document.querySelector('[role="menuitem"].desc')!); draw();
  expect(cards()).toContain("New"); expect(document.activeElement).toBe(renameInput());
  key(renameInput(), "Escape");
  props.scenes = []; draw(); click(host.querySelector('.canvas-tree-tool[aria-label="추가하기"]')!);
  expect([...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].map(el => el.disabled)).toEqual([false, true]);
});

it("칸 제목 = 세 칸 같은 모양 '이름 (N) ⌄'(띠·색 칸 없음) · 접으면 그 칸 카드와 ＋ 가 숨는다(시안 모음)", () => {
  draw();
  expect([...host.querySelectorAll(".canvas-list-section")].map(el => el.textContent)).toEqual(["Folders(2)", "Canvases(2)"]);
  expect(host.querySelector(".canvas-list-section.band, .canvas-list-tile, .canvas-list-pill")).toBeNull(); expect(folderCards()).toHaveLength(2);
  click([...host.querySelectorAll(".canvas-list-section .canvas-list-fold")].at(-1)!);
  expect(cards()).toEqual([]); expect(host.querySelector(".canvas-list-lane.loose")).toBeNull(); expect(folderCards()).toHaveLength(2);
});

it("페이지 있는 카드 = has-pages · 작은 그림 줄은 없고 페이지 칩 목록에 모든 페이지(떨어진 것 포함)가 있으며 줄을 누르면 그 페이지를 연다(시안 모음)", () => {
  const page = (id: string, extra: Partial<Scene> = {}): Scene => ({ id, name: id, created_at: 1, cards: [], edges: [], pageOf: { parentId: "A" }, ...extra });
  const entries = ["P1", "P2", "P3", "P4"].map(id => ({ id: `e-${id}`, kind: "page" as const, pageId: id, x: 0, y: 0, w: 260, h: 180 }));
  props.scenes = [{ ...scene("A"), cards: entries }, page("P1", { cards: [{ id: "t", kind: "text", x: 0, y: 0 }] }), page("P2"), page("P3"), page("P4"), page("P5"), scene("B")];
  draw();
  expect(host.querySelector('[data-canvas-id="A"]')!.classList.contains("has-pages")).toBe(true);
  expect(host.querySelector('[data-canvas-id="B"]')!.classList.contains("has-pages")).toBe(false);
  expect(host.querySelector(".canvas-list-thumbs, .canvas-list-thumb")).toBeNull();
  const chip = host.querySelector<HTMLButtonElement>('[data-canvas-id="A"] .canvas-list-pages-btn')!;
  expect(chip.textContent).toBe("41▾"); // 판에 있는 P1~P4 + 떨어진 P5
  click(chip); expect([...document.querySelectorAll('[role="menuitem"]')].map(el => el.querySelector("span")!.textContent)).toEqual(["P1", "P2", "P3", "P4", "P5"]);
  click([...document.querySelectorAll('[role="menuitem"]')][1]); expect(props.onOpen).toHaveBeenCalledExactlyOnceWith("P2");
});

it("폴더 칸은 개수 옆 ⌄/› 단추로 접고 펼친다", () => {
  draw(); const fold = host.querySelector<HTMLButtonElement>(".canvas-list-section .canvas-list-fold")!; // 즐겨찾기가 없으면 첫 칸 = Folders
  // 글자 없이 아이콘만 — 이름은 aria-label·title(Jay 12-02 에셋 화면 모양)
  expect([fold.textContent, fold.getAttribute("aria-label"), fold.title, fold.getAttribute("aria-expanded")]).toEqual(["", "접기", "접기", "true"]);
  expect(fold.querySelector("svg")).not.toBeNull(); click(fold);
  expect([fold.getAttribute("aria-label"), fold.getAttribute("aria-expanded")]).toEqual(["펼치기", "false"]); expect(folderCards()).toHaveLength(0);
  expect(cards()).toEqual(["A", "C"]);
  click(fold); expect(folderCards()).toHaveLength(2);
});

it("이름 저장이 거절된 뒤 같은 카드를 눌러도 실패한 이름을 남기고 판으로 넘어가지 않는다", () => {
  addNew(); input(renameInput(), "거절될 이름"); vi.mocked(props.onRename).mockReturnValue(false);
  act(() => renameInput().blur()); click(host.querySelector('[data-canvas-id="New"] .canvas-list-preview')!);
  expect(props.onOpen).not.toHaveBeenCalled(); expect(renameInput()).not.toBeNull();
});

it("U14 content-only commits keep the preview but update names/counts and geometry changes", () => {
  const build = vi.spyOn(sceneKeep, "buildSceneNodePreview");
  props.scenes = [{ ...scene("A"), cards: [scene("A").cards[0], { ...scene("B").cards[0], x: 400 }],
    edges: [{ id: "e", from: "c-A", to: "c-B" }] }];
  draw(); expect(build).toHaveBeenCalled(); build.mockClear();
  const preview = host.querySelector(".canvas-list-minimap")!.innerHTML;
  props.scenes = props.scenes.map(s => ({ ...s, name: "renamed", cards: s.cards.map(c => ({ ...c, text: "new text" })) }));
  draw(); expect(build).not.toHaveBeenCalled();
  expect(host.querySelector(".canvas-list-minimap")!.innerHTML).toBe(preview);
  expect(host.textContent).toContain("renamed");
  props.scenes = props.scenes.map(s => ({ ...s, cards: s.cards.map((c, i) => i ? c : { ...c, w: 350 }) }));
  draw(); expect(build).toHaveBeenCalledTimes(1); build.mockClear();
  expect(host.querySelector(".canvas-list-minimap")!.innerHTML).not.toBe(preview);
  props.scenes = props.scenes.map(s => ({ ...s, edges: [] }));
  draw(); expect(build).toHaveBeenCalledTimes(1); build.mockClear();
  expect(host.querySelector(".canvas-list-minimap .link")).toBeNull();
  props.scenes = props.scenes.map(s => ({ ...s, cards: [...s.cards].reverse() }));
  draw(); expect(build).toHaveBeenCalledTimes(1); build.mockClear();
  props.scenes = props.scenes.map(s => ({ ...s, cards: [...s.cards, scene("C").cards[0]] }));
  draw(); expect(build).toHaveBeenCalledTimes(1);
  expect(host.querySelector('.canvas-list-stat[title="노드"] b')!.textContent).toBe("3");
});
