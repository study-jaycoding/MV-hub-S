// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PageCard, PagePlacementPreview } from "../src/components/scene/cards/PageCard";
import { ScenePagePath } from "../src/components/scene/ScenePagePath";
import { CANVAS_TOOL_PATHS } from "../src/components/common/ViewIcons";
import { applyCanvasEdit } from "../src/features/canvas/edits";
import { copySceneSelection, pasteSceneClipboard } from "../src/lib/sceneInteractions";
import { canConnect } from "../src/lib/sceneEdges";
import { BOARD_KINDS } from "../src/lib/boardCanvasDraw";
import type { Scene, SceneCard } from "../src/lib/scenes";
import { listScenes, listPersistedScenes, writeSceneSnapshot, deleteScene, updateScene } from "../src/lib/scenes";
import { writeScenesStore, settleSceneStoreForTest, delaySceneStoreWritesForTest, failSceneStoreWritesForTest } from "../src/lib/sceneStore";
import { SceneBoard } from "../src/components/scene/SceneBoard";
import { getAccountNamespace } from "../src/lib/accountScope";
import * as flash from "../src/lib/flash";
import * as popup from "../src/lib/popupWindows";
vi.mock("../src/lib/useSceneGenData", () => ({ useSceneGenData: () => ({ genData: {}, genDataRef: { current: {} }, setGenData: () => {}, missingIds: new Set(), disabledIds: new Set(), refParents: {} }) }));
let host: HTMLDivElement, root: Root;
beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(async () => { failSceneStoreWritesForTest(false); delaySceneStoreWritesForTest(0); act(() => root.unmount()); await settleSceneStoreForTest(); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const page: Scene = { id: "page", name: "Scene 1", created_at: 1, pageOf: { parentId: "root" }, cards: [], edges: [] };
const parent: Scene = { id: "root", name: "base01", created_at: 1, cards: [{ id: "entry", kind: "page", pageId: "page", x: 0, y: 0 }], edges: [] };
it("renders empty, populated, missing pages without making content", async () => {
  // 빈 페이지 = 그림 칸 안 안내 + 아래 이름 + 노드 0·생성 0, 하위 페이지 숫자는 없을 때 숨김(Jay 12-03 시안 ⑤ A)
  await act(async () => root.render(<PageCard page={page} />));
  expect(host.querySelector(".scene-page-preview.scene-page-preview-empty")?.textContent).toBe("더블클릭해 들어가기");
  expect(host.querySelector(".scene-page-preview")?.classList.contains("empty")).toBe(false); // 전역 .empty(56px 여백)에 먹히지 않게
  const stats = () => [...host.querySelectorAll(".scene-page-card-stats > span")].map(s => [s.getAttribute("title"), s.textContent]);
  expect(host.querySelector(".scene-page-card footer strong")?.textContent).toBe("Scene 1"); expect(stats()).toEqual([["노드", "0"], ["Generations", "0"]]);
  await act(async () => root.render(<PageCard page={{ ...page, cards: [{ id: "t", kind: "text", x: 0, y: 0 }, { id: "g", kind: "generation", x: 0, y: 0 }] }} count={1} />));
  // 미리보기 = 회색 상자 그림, 종류마다 한 줄(테두리 색) · 선이 없으면 선 줄도 없음(시안 ⑪ B)
  expect([...host.querySelectorAll(".scene-page-preview > svg.scene-node-preview path")].map(p => p.getAttribute("class"))).toEqual(["k-text", "k-generation"]);
  expect(stats()).toEqual([["노드", "2"], ["Generations", "1"], ["Pages", "1"]]);
  // 위 이름표는 막대의 '페이지 놓기' 아이콘(겹친 장) · 이름 줄 앞엔 아이콘 없음(Jay 12-03 — 이름만)
  expect(host.querySelectorAll(".scene-page-badge svg")).toHaveLength(1); expect(host.querySelector(".scene-page-card footer strong svg")).toBeNull(); expect(host.textContent).not.toContain("▢");
  await act(async () => root.render(<PageCard />)); expect(host.textContent).toContain("페이지를 찾을 수 없습니다");
});
it("페이지 카드 이름 옆 연필 → 그 자리 이름 칸 · Enter 로 저장 · 못 고치는 창엔 연필 없음(Jay 12-03)", async () => {
  const rename = vi.fn();
  await act(async () => root.render(<PageCard page={page} />)); expect(host.querySelector(".scene-page-rename")).toBeNull();
  await act(async () => root.render(<PageCard page={page} onRename={rename} />));
  const pen = host.querySelector<HTMLButtonElement>(".scene-page-card footer strong > .scene-page-rename")!;
  expect(pen.previousElementSibling?.textContent).toBe("Scene 1"); // 연필은 이름 바로 뒤
  await act(async () => pen.click());
  const input = host.querySelector<HTMLInputElement>(".scene-page-card-rename input")!;
  expect(input.value).toBe("Scene 1");
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Shot A"); input.dispatchEvent(new Event("input", { bubbles: true })); });
  await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect(rename).toHaveBeenCalledExactlyOnceWith("page", "Shot A"); expect(host.querySelector(".scene-page-card-rename")).toBeNull();
});
it("page commands reject duplicate entrances and page connections while GPU supports pages", () => {
  const empty = { cards: [], edges: [], groups: [] };
  const cmd = { type: "createPage" as const, id: "p", pageId: "page", position: { x: 13, y: 17 } };
  const first = applyCanvasEdit(empty, cmd, {})!;
  expect(first.snapshot.cards[0]).toMatchObject({ kind: "page", pageId: "page", w: 260, h: 180 });
  expect(applyCanvasEdit(first.snapshot, { ...cmd, id: "p2" }, {})).toBeNull();
  const text: SceneCard = { id: "text", kind: "text", x: 0, y: 0 };
  expect(canConnect(text, first.snapshot.cards[0])).toBe(false); expect(canConnect(first.snapshot.cards[0], text)).toBe(false);
  expect(BOARD_KINDS.has("page")).toBe(true);
});
it("copy and external clipboard paste omit page cards and every edge touching them", () => {
  const cards: SceneCard[] = [...parent.cards, { id: "t", kind: "text", text: "keep", x: 50, y: 20 }];
  const edges = [{ id: "edge", from: "entry", to: "t" }];
  const copied = copySceneSelection(cards, edges, ["entry", "t"]); expect(copied.cards.map(c => c.id)).toEqual(["t"]); expect(copied.edges).toEqual([]);
  let id = 0; const pasted = pasteSceneClipboard([], [], { cards, edges, inEdges: edges }, () => `new${++id}`);
  expect(pasted.cards.map(c => c.kind)).toEqual(["text"]); expect(pasted.edges).toEqual([]);
});
it("path supports keyboard close and returns focus; detached pages can only be placed in their parent", async () => {
  const loose = { ...page, id: "loose", name: "Loose" }, open = vi.fn(), place = vi.fn();
  await act(async () => root.render(<ScenePagePath scenes={[parent, page, loose]} scene={page} canEdit onOpen={open} onPlace={place} />));
  const trigger = host.querySelector<HTMLButtonElement>("[aria-haspopup]")!;
  await act(async () => trigger.click());
  await act(async () => [...host.querySelectorAll("button")].find(b => b.textContent?.startsWith("Detached pages"))!.click()); // 메뉴 글자 = 영어(Jay 12-02 페이지 메뉴 시안)
  expect([...host.querySelectorAll("button")].find(b => b.getAttribute("aria-label") === "Place again")?.disabled).toBe(true);
  await act(async () => host.querySelector(".scene-page-path")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(host.querySelector("[role=menu]")).toBeNull(); expect(document.activeElement).toBe(trigger); expect(place).not.toHaveBeenCalled();
});
it.each([false, true])("현재 판의 떨어진 하위를 다시 놓고 말단만 삭제한다 (중간 층: %s)", async nested => {
  const current = nested ? page : parent;
  const leaf = { ...page, id: "leaf", name: "Leaf", pageOf: { parentId: current.id } };
  const branch = { ...leaf, id: "branch", name: "Branch" };
  const grandchild = { ...leaf, id: "grandchild", pageOf: { parentId: branch.id } };
  const place = vi.fn(), remove = vi.fn();
  await act(async () => root.render(<ScenePagePath scenes={[parent, page, leaf, branch, grandchild]} scene={current} canEdit onOpen={() => {}} onPlace={place} onDelete={remove} />));
  const showDetached = async () => {
    await act(async () => host.querySelector<HTMLButtonElement>("[aria-haspopup]")!.click());
    const label = nested ? "Detached in this page" : "Detached pages";
    const button = [...host.querySelectorAll("button")].find(item => item.querySelector(".scene-page-menu-name")?.textContent === label)!;
    expect(button.querySelector(".scene-page-pill")?.textContent).toBe("2");
    await act(async () => button.click());
  };
  await showDetached();
  const rows = [...host.querySelectorAll(".scene-page-detached-row")];
  expect(rows).toHaveLength(2);
  expect(rows[0].querySelector(".scene-page-detached-why")).toBeNull();
  expect(rows[1].querySelector(".scene-page-detached-why")).toBeNull();
  expect([...rows[1].querySelectorAll("button")].find(button => button.getAttribute("aria-label")?.startsWith("Move to Trash:"))?.disabled).toBe(false);
  const restore = [...rows[0].querySelectorAll("button")].find(button => button.getAttribute("aria-label") === "Place again")!;
  expect(restore.disabled).toBe(false);
  // 다시 놓기 = 굽은 화살표(왼쪽 막대의 실행 취소와 같은 그림), 옆 휴지통 = 마우스 올리면 빨강(.trash)(Jay 12-03 ⑬ ②A·①)
  expect(restore.querySelector("svg path")?.getAttribute("d")).toBe(CANVAS_TOOL_PATHS.undo);
  expect([...rows[0].querySelectorAll("button")].find(button => button.getAttribute("aria-label")?.startsWith("Move to Trash:"))?.classList.contains("trash")).toBe(true);
  await act(async () => restore.click());
  expect(place).toHaveBeenCalledWith("leaf");
  await showDetached();
  await act(async () => [...host.querySelector(".scene-page-detached-row")!.querySelectorAll("button")].find(button => button.getAttribute("aria-label")?.startsWith("Move to Trash:"))!.click());
  await act(async () => document.querySelector<HTMLButtonElement>('[role="alertdialog"] .host-exit-actions button')!.click());
  expect(remove).toHaveBeenCalledWith("leaf");
});
it("맨 위 캔버스 = 숫자 배지 아이콘 단추 하나 — 놓인 수(라임)와 떨어진 수(주황)를 나눠 세고, 떨어진 것만 있어도 보인다(Jay 12-03 시안 ⑥-3)", async () => {
  const loose = { ...page, id: "loose", name: "Loose" }, bare = { ...parent, cards: [] };
  const label = async (scenes: Scene[], scene: Scene) => {
    await act(async () => root.render(<ScenePagePath scenes={scenes} scene={scene} canEdit onOpen={() => {}} onPlace={() => {}} />));
    return host.querySelector("[aria-haspopup]")?.getAttribute("aria-label");
  };
  const nums = () => [...host.querySelectorAll(".scene-page-num")].map(badge => `${badge.className}:${badge.textContent}`);
  const dim = () => host.querySelector(".scene-page-pages-ico")!.classList.contains("dim");
  expect(await label([parent, page, loose], parent)).toBe("Pages 1 · Detached 1");
  expect(nums()).toEqual(["scene-page-num:1", "scene-page-num loose:1"]); expect(dim()).toBe(false);
  // ⑥-9 ③-a — 두 수는 아이콘 옆 같은 줄 한 덩어리(라임 / 주황 차례, 사이에 빗금), 단추엔 ▾ 가 없다
  expect(host.querySelector(".scene-page-pages-btn > .scene-page-pages-in > .scene-page-cap")?.textContent).toBe("1/1");
  expect(host.querySelector(".scene-page-pages-btn .scene-page-path-chev")).toBeNull();
  expect(host.querySelector(".scene-page-path-bar")).toBeNull(); // 경로가 없으니 경로 판도 없다
  // 놓인 것이 0이면 아이콘을 흐리게 + 주황 배지만
  expect(await label([bare, page], bare)).toBe("Pages 0 · Detached 1"); expect(nums()).toEqual(["scene-page-num loose:1"]); expect(dim()).toBe(true);
  expect(host.querySelector(".scene-page-sep")).toBeNull(); // 수가 하나면 빗금 없음
  expect(await label([parent, page], parent)).toBe("Pages 1"); expect(nums()).toEqual(["scene-page-num:1"]);
  expect(host.querySelector(".scene-page-sep")).toBeNull();
  expect(host.querySelector(".scene-page-pages-btn")?.getAttribute("title")).toBe("Pages 1");
});
it("페이지 안에 페이지가 있으면 경로 판 밑 줄에 배지 단추 — 그 ▾ 는 이 페이지 안 목록·새 페이지, 경로 ▾ 는 그대로 같은 층(Jay 12-02 N2 → 12-03 ⑥-3)", async () => {
  const inside = { ...page, cards: [{ id: "e-sub", kind: "page" as const, pageId: "sub", x: 0, y: 0 }] };
  const sub: Scene = { id: "sub", name: "표정 모음", created_at: 1, pageOf: { parentId: "page" }, cards: [], edges: [] };
  const create = vi.fn();
  await act(async () => root.render(<ScenePagePath scenes={[parent, inside, sub]} scene={inside} canEdit onOpen={() => {}} onPlace={() => {}} onCreate={create} />));
  const triggers = () => [...host.querySelectorAll<HTMLButtonElement>("[aria-haspopup]")];
  expect(triggers().map(button => button.getAttribute("aria-label") ?? button.textContent)).toEqual(["Scene 1 ▾", "Pages 1"]);
  // 경로 판(위)과 배지 단추(밑)는 다른 줄 — 배지 단추는 경로 판 안에 없다
  expect(triggers()[0].closest(".scene-page-path-bar")).not.toBeNull(); expect(triggers()[1].closest(".scene-page-path-bar")).toBeNull();
  await act(async () => triggers()[1].click());
  const menu = () => host.querySelector(".scene-page-menu")!;
  expect(menu().closest(".scene-page-pages")).not.toBeNull(); // 메뉴는 연 단추가 든 줄 밑
  expect(menu().querySelector("strong")?.textContent).toBe("Pages in Scene 1");
  expect([...menu().querySelectorAll(".scene-page-menu-name")].map(name => name.textContent)).toEqual(["표정 모음", "New page", "Detached pages"]);
  await act(async () => [...menu().querySelectorAll("button")].find(button => button.textContent?.includes("New page"))!.click());
  expect(create).toHaveBeenCalledExactlyOnceWith("page");
  await act(async () => triggers()[0].click()); // 경로 ▾ = 같은 층(base01 의 페이지)과 이 페이지 고치기
  expect(menu().querySelector("strong")?.textContent).toBe("Pages in base01"); expect(menu().closest(".scene-page-path-bar")).not.toBeNull();
  expect([...menu().querySelectorAll(".scene-page-menu-name")].map(name => name.textContent)).toContain("Rename this page");
  // 안에 페이지가 없으면 그 칸은 없다
  await act(async () => root.render(<ScenePagePath scenes={[parent, page]} scene={page} canEdit onOpen={() => {}} onPlace={() => {}} />));
  expect(triggers()).toHaveLength(1);
});
it("경로는 ↑ 단추 없이 위 층 이름을 눌러 간다 — 이름과 ▾ 는 따로 감싼다(정돈 시안 v2)", async () => {
  const open = vi.fn();
  await act(async () => root.render(<ScenePagePath scenes={[parent, page]} scene={page} canEdit onOpen={open} onPlace={() => {}} />));
  expect(host.querySelector('[aria-label="한 층 위로"]')).toBeNull();
  expect([...host.querySelectorAll(".scene-page-path-bar > button, .scene-page-path-bar > span > button")].map(button => button.textContent)).toEqual(["base01", "Scene 1 ▾"]);
  expect(host.querySelector(".scene-page-path-chev")?.textContent).toBe("▾");
  expect(host.querySelector(".scene-page-path-name")?.getAttribute("data-overflow")).toBe("false");
  await act(async () => host.querySelector<HTMLButtonElement>(".scene-page-path-bar > span > button")!.click());
  expect(open).toHaveBeenCalledExactlyOnceWith("root");
});
it("placement does not subscribe to camera while inactive", async () => {
  const off = vi.fn(), subscribe = vi.fn(() => off), cameraSource = { subscribe, getSnapshot: () => ({ x: 0, y: 0, z: 1 }) };
  const boardRef = { current: host };
  await act(async () => root.render(<PagePlacementPreview enabled={false} boardRef={boardRef} cameraSource={cameraSource} />)); expect(subscribe).not.toHaveBeenCalled();
  await act(async () => root.render(<PagePlacementPreview enabled boardRef={boardRef} cameraSource={cameraSource} />)); expect(subscribe).toHaveBeenCalledOnce();
  await act(async () => root.render(<PagePlacementPreview enabled={false} boardRef={boardRef} cameraSource={cameraSource} />)); expect(off).toHaveBeenCalledOnce();
});
it("같은 층 목록의 새 페이지는 그 목록의 부모를 대상으로 한다", async () => {
  const create = vi.fn();
  await act(async () => root.render(<ScenePagePath scenes={[parent, page]} scene={page} canEdit onOpen={() => {}} onPlace={() => {}} onCreate={create} />));
  await act(async () => host.querySelector<HTMLButtonElement>("[aria-haspopup]")!.click());
  await act(async () => [...host.querySelectorAll("button")].find(button => button.textContent === "New page")!.click());
  expect(create).toHaveBeenCalledWith("root");
});
it("페이지 줄은 안에 하위 페이지가 생기면 노드·생성 다음에 페이지 아이콘 + 하위 수를 보인다 — 없으면 노드·생성만(Jay 12-02)", async () => {
  const withKid = { ...page, cards: [{ id: "e3", kind: "page" as const, pageId: "kid", x: 0, y: 0, w: 260, h: 180 }] };
  const kid = { ...page, id: "kid", name: "Kid", pageOf: { parentId: "page" } }, kid2 = { ...kid, id: "kid2", name: "Kid 2" };
  const other = { ...page, id: "other", name: "Other" };
  const root2 = { ...parent, cards: [...parent.cards, { id: "e4", kind: "page" as const, pageId: "other", x: 0, y: 0, w: 260, h: 180 }] };
  await act(async () => root.render(<ScenePagePath scenes={[root2, withKid, kid, kid2, other]} scene={root2} canEdit onOpen={() => {}} onPlace={() => {}} />));
  await act(async () => host.querySelector<HTMLButtonElement>("[aria-haspopup]")!.click());
  const stats = (name: string) => [...host.querySelectorAll<HTMLButtonElement>(".scene-page-menu > button")]
    .find(button => button.querySelector(".scene-page-menu-name")?.textContent === name)!.querySelectorAll(".scene-page-stats > span");
  expect([...stats("Scene 1")].map(el => [el.getAttribute("title"), el.querySelector("b")!.textContent])).toEqual([["Nodes", "1"], ["Generations", "0"], ["Pages inside", "2"]]);
  expect([...stats("Other")].map(el => el.getAttribute("title"))).toEqual(["Nodes", "Generations"]);
});
it("메뉴는 영어 · 페이지 줄은 이름 + 노드·생성 수(아이콘) · 지금 페이지는 on · 앞에 라임 페이지 아이콘(Jay 12-02 페이지 메뉴 시안)", async () => {
  const shot = { ...page, id: "shot", name: "Shot 1", cards: [{ id: "g", kind: "generation" as const, x: 0, y: 0 }, { id: "c", kind: "comfy" as const, x: 0, y: 0 }, { id: "x", kind: "text" as const, x: 0, y: 0 }] };
  const withShot = { ...parent, cards: [...parent.cards, { id: "e2", kind: "page" as const, pageId: "shot", x: 0, y: 0, w: 260, h: 180 }] };
  await act(async () => root.render(<ScenePagePath scenes={[withShot, page, shot]} scene={shot} canEdit onOpen={() => {}} onPlace={() => {}} onCreate={() => {}} />));
  // 경로 판 맨 앞 아이콘은 뺐다 — 밑 배지 단추와 같은 아이콘이 두 번이면 경로처럼 읽힌다(Jay 12-03 ⑥-2 공통·⑥-3)
  expect(host.querySelector(".scene-page-path-bar > svg, .scene-page-path-icon")).toBeNull();
  await act(async () => host.querySelector<HTMLButtonElement>("[aria-haspopup]")!.click());
  expect(host.querySelector("[role=menu]")!.getAttribute("aria-label")).toBe("Pages");
  expect(host.querySelector(".scene-page-menu > strong")!.textContent).toBe("Pages in base01");
  const rows = [...host.querySelectorAll<HTMLButtonElement>(".scene-page-menu > button")].filter(button => button.querySelector(".scene-page-stats"));
  expect(rows.map(row => [row.querySelector(".scene-page-menu-name")!.textContent, [...row.querySelectorAll(".scene-page-stats b")].map(b => b.textContent), row.classList.contains("on")]))
    .toEqual([["Scene 1", [String(page.cards.length), "0"], false], ["Shot 1", ["3", "2"], true]]);
  expect([...host.querySelectorAll(".scene-page-menu-name")].map(el => el.textContent).slice(2)).toEqual(["New page", "Detached pages", "Detached in this page", "Rename this page", "Delete this page"]);
  expect(host.querySelector(".scene-page-menu")!.textContent).not.toMatch(/[가-힣]/);
});

async function boardFixture() {
  localStorage.clear(); sessionStorage.clear();
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("requestAnimationFrame", () => 0); vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.stubGlobal("fetch", vi.fn(async () => { throw Error("network disabled"); }));
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, width: 1000, height: 700, right: 1000, bottom: 700 } as DOMRect);
  const original = { ...parent, cards: [] };
  await writeScenesStore({ [`${getAccountNamespace()}::_none`]: [original, { ...original, id: "other" }] });
  const open = vi.fn();
  const save = vi.fn((snapshot: Pick<Scene, "cards" | "edges" | "groups">) => {
    for (const card of snapshot.cards.filter(card => card.kind === "page")) expect(listPersistedScenes(null).some(scene => scene.id === card.pageId)).toBe(true);
    return writeSceneSnapshot({ accountNamespace: getAccountNamespace(), sceneId: "root" }, snapshot);
  });
  const show = async (scene = original) => act(async () => root.render(<SceneBoard scene={scene} pageScenes={listScenes(null)} onChange={save} onOpenScene={open} />));
  await show();
  const click = async (title: string) => act(async () => host.querySelector<HTMLButtonElement>(`button[title="${title}"]`)!.click());
  const place = async () => {
    await click("페이지 놓기");
    await act(async () => { host.querySelector(".scene-board")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 300, clientY: 250 })); });
    await act(async () => { await settleSceneStoreForTest(); await Promise.resolve(); });
  };
  return { show, place, click, save, open };
}
it("막대에서 놓으면 하위 씬을 먼저 확정하고 판 명령으로 입구를 만든다; Undo는 입구만 지운다", async () => {
  const fixture = await boardFixture(); await fixture.place();
  const child = listPersistedScenes(null).find(scene => scene.pageOf?.parentId === "root")!;
  expect(child).toBeDefined(); expect(fixture.save).toHaveBeenCalled();
  expect(listScenes(null).find(scene => scene.id === "root")!.cards).toMatchObject([{ kind: "page", pageId: child.id, x: 300, y: 250 }]);
  await fixture.show(listScenes(null).find(scene => scene.id === "root")!);
  await act(async () => host.querySelector('.scene-card-page')!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
  expect(fixture.open).toHaveBeenCalledWith(child.id);
  await fixture.click("되돌리기 (Ctrl+Z)");
  expect(listScenes(null).some(scene => scene.id === child.id)).toBe(true);
  expect(listScenes(null).find(scene => scene.id === "root")!.cards).toEqual([]);
});
it("하위 씬 저장을 기다리는 동안 보드가 바뀌면 다른 보드에 입구를 만들지 않는다", async () => {
  const fixture = await boardFixture(); delaySceneStoreWritesForTest(30);
  await fixture.click("페이지 놓기");
  await act(async () => host.querySelector(".scene-board")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 300, clientY: 250 })));
  await fixture.show({ ...parent, id: "other", cards: [] });
  await act(async () => { await settleSceneStoreForTest(); });
  expect(fixture.save).not.toHaveBeenCalled();
  expect(listScenes(null).find(scene => scene.id === "other")!.cards).toEqual([]);
});
it("하위 씬 저장 실패 후 다시 시도하면 같은 하위 씬을 쓴다", async () => {
  const fixture = await boardFixture();
  const fail = () => { if (listScenes(null).some(scene => scene.pageOf)) failSceneStoreWritesForTest(true); };
  // 하위 씬 생성 직후 목록 통지에서 저장 실패를 주입한다.
  await act(async () => root.render(<SceneBoard scene={{ ...parent, cards: [] }} pageScenes={listScenes(null)} onChange={fixture.save} onPageScenesChanged={fail} />));
  await fixture.place();
  const child = listScenes(null).find(scene => scene.pageOf)!; expect(child).toBeDefined();
  expect(fixture.save).not.toHaveBeenCalled();
  failSceneStoreWritesForTest(false); await act(async () => { await settleSceneStoreForTest(); });
  await fixture.click("페이지 놓기");
  await fixture.place();
  expect(listScenes(null).filter(scene => scene.pageOf)).toHaveLength(1);
  expect(listScenes(null).find(scene => scene.id === "root")!.cards[0]?.pageId).toBe(child.id);
});
it.each(["deleted", "reparented", "workspace"])("저장 실패 뒤 재시도 대상이 %s이면 다음 놓기는 새 페이지를 만든다", async change => {
  const fixture = await boardFixture();
  const fail = () => { if (listScenes(null).some(scene => scene.pageOf)) failSceneStoreWritesForTest(true); };
  await act(async () => root.render(<SceneBoard scene={{ ...parent, cards: [] }} pageScenes={listScenes(null)} onChange={fixture.save} onPageScenesChanged={fail} />));
  await fixture.place();
  const stale = listScenes(null).find(scene => scene.pageOf)!;
  failSceneStoreWritesForTest(false);
  await act(async () => {
    await settleSceneStoreForTest();
    if (change === "deleted") deleteScene(null, stale.id);
    else updateScene(null, stale.id, change === "reparented" ? { pageOf: { parentId: "other" } } : { workspace: { id: "other", name: "other" } });
    await settleSceneStoreForTest();
  });
  await fixture.show();
  await fixture.click("페이지 놓기");
  await fixture.place();
  const entry = listPersistedScenes(null).find(scene => scene.id === "root")!.cards[0];
  expect(entry?.kind).toBe("page"); expect(entry?.pageId).not.toBe(stale.id);
});
it.each([["entry", true], ["t", false]] as const)("%s 카드를 지우면 페이지 카드일 때만 떨어진 페이지에 남는다고 안내한다", async (id, notified) => {
  const fixture = await boardFixture();
  const scene: Scene = { ...parent, cards: [{ ...parent.cards[0], w: 260, h: 180 }, { id: "t", kind: "text", text: "memo", x: 600, y: 400 }] };
  await act(async () => root.render(<></>));
  await writeScenesStore({ [`${getAccountNamespace()}::_none`]: [scene, page] });
  await act(async () => root.render(<SceneBoard scene={scene} pageScenes={listScenes(null)} onChange={fixture.save} />));
  const notice = vi.spyOn(flash, "flashMsg");
  await act(async () => { host.querySelector(`.scene-card[data-id="${id}"]`)!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); window.dispatchEvent(new MouseEvent("mouseup", { button: 0 })); });
  await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", code: "Delete", bubbles: true, cancelable: true })); });
  expect(fixture.save.mock.calls.at(-1)?.[0].cards.map(card => card.id)).toEqual(id === "entry" ? ["t"] : ["entry"]);
  if (notified) expect(notice).toHaveBeenCalledWith("페이지는 떨어진 페이지 목록에 남아 있습니다");
  else expect(notice).not.toHaveBeenCalledWith("페이지는 떨어진 페이지 목록에 남아 있습니다");
});
it.each([["page", "root"], ["root", null]] as const)("%s 판에서 U 를 누르면 한 층 위로 간다(맨 위면 그대로)", async (id, expected) => {
  const fixture = await boardFixture();
  const open = vi.fn(() => true);
  await act(async () => root.render(<SceneBoard scene={id === "page" ? page : parent} pageScenes={[parent, page]} onChange={fixture.save} onOpenScene={open} />));
  await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "u", code: "KeyU", bubbles: true, cancelable: true })); });
  if (expected) expect(open).toHaveBeenCalledExactlyOnceWith(expected);
  else expect(open).not.toHaveBeenCalled();
});
it("노드 메뉴의 Page(P)는 Comfy 바로 위에 있고, 고르면 막대와 같은 관문으로 커서 자리에 페이지를 놓는다(Jay 12-02 시안 2)", async () => {
  const fixture = await boardFixture();
  const board = host.querySelector<HTMLElement>(".scene-board")!;
  await act(async () => board.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 300, clientY: 250 })));
  await act(async () => board.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })));
  const names = [...host.querySelectorAll(".scene-nodepick-name")].map(el => el.textContent);
  expect(names.slice(names.indexOf("Head"), names.indexOf("Head") + 3)).toEqual(["Head", "Page", "Comfy"]);
  expect(host.querySelector(".scene-nodepick-item.dim")).toBeNull();
  await act(async () => board.dispatchEvent(new KeyboardEvent("keydown", { key: "p", bubbles: true, cancelable: true })));
  await act(async () => { await settleSceneStoreForTest(); await Promise.resolve(); });
  expect(host.querySelector(".scene-nodepick")).toBeNull();
  const child = listPersistedScenes(null).find(scene => scene.pageOf?.parentId === "root")!;
  expect(child).toBeDefined(); expect(fixture.save).toHaveBeenCalled();
  const cards = listScenes(null).find(scene => scene.id === "root")!.cards;
  expect(cards).toMatchObject([{ kind: "page", pageId: child.id }]);
  // 자리 = 다른 노드와 같은 피커 자리(커서를 기준으로 카드 가운데를 맞춤) — 커서 왼쪽 위로 당겨진다
  expect(cards[0].x).toBeGreaterThan(150); expect(cards[0].x).toBeLessThan(300);
  expect(cards[0].y).toBeGreaterThan(100); expect(cards[0].y).toBeLessThan(250);
});
it("막대 페이지 칸이 막히는 창(탭 주인 아님)이면 노드 메뉴 Page 도 흐리고, 누르면 안내만 하고 페이지를 만들지 않는다", async () => {
  const fixture = await boardFixture();
  vi.spyOn(popup, "ownsTabList").mockReturnValue(false);
  const notice = vi.spyOn(flash, "flashMsg");
  await fixture.show();
  const board = host.querySelector<HTMLElement>(".scene-board")!;
  await act(async () => board.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 300, clientY: 250 })));
  await act(async () => board.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })));
  const pageItem = [...host.querySelectorAll<HTMLElement>(".scene-nodepick-item")].find(el => el.textContent?.includes("Page"))!;
  expect(pageItem.classList.contains("dim")).toBe(true); expect(pageItem.getAttribute("aria-disabled")).toBe("true");
  await act(async () => pageItem.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })));
  await act(async () => { await settleSceneStoreForTest(); await Promise.resolve(); });
  expect(notice).toHaveBeenCalledWith("페이지는 메인 창에서만 만들 수 있어요");
  expect(listPersistedScenes(null).some(scene => scene.pageOf)).toBe(false);
  expect(fixture.save).not.toHaveBeenCalled();
});
it("하위 씬 확정을 기다리는 동안 삭제되면 떨어진 페이지가 남았다고 안내하지 않는다", async () => {
  const fixture = await boardFixture();
  const notice = vi.spyOn(flash, "flashMsg");
  const remove = vi.fn((id: string) => { deleteScene(null, id); });
  await act(async () => root.render(<SceneBoard scene={{ ...parent, cards: [] }} pageScenes={listScenes(null)} onChange={fixture.save} onPageScenesChanged={remove} />));
  await fixture.place();
  expect(remove).toHaveBeenCalledOnce();
  expect(listScenes(null).some(scene => scene.pageOf)).toBe(false);
  expect(fixture.save).not.toHaveBeenCalled();
  expect(notice).not.toHaveBeenCalledWith("페이지는 떨어진 페이지 목록에 남아 있습니다");
  expect(notice).toHaveBeenCalledWith("페이지를 찾을 수 없습니다");
});
