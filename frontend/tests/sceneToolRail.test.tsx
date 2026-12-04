// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { SceneBoard } from "../src/components/scene/SceneBoard";
import { SceneToolRail, type SceneRailTool } from "../src/components/scene/SceneToolRail";
import { CARD_W, CARD_H } from "../src/lib/sceneDerive";
import type { Scene, SceneCard } from "../src/lib/scenes";
import type { SceneGenDataApi } from "../src/lib/useSceneGenData";

const fixture = vi.hoisted(() => ({ data: null as unknown as SceneGenDataApi, rendered: vi.fn() }));
vi.mock("../src/lib/useSceneGenData", () => ({ useSceneGenData: () => fixture.data }));
vi.mock("../src/components/scene/SceneToolRail", async original => {
  const real = await original<typeof import("../src/components/scene/SceneToolRail")>();
  return { ...real, SceneToolRail: (props: ComponentProps<typeof real.SceneToolRail>) => { fixture.rendered(); return <real.SceneToolRail {...props} />; } };
});
vi.mock("../src/lib/comfyApi", () => ({ comfyApi: { parse: vi.fn(async () => ({ node_count: 1, candidates: [], node_metadata: {} })) } }));
let host: HTMLDivElement, root: Root, frames: FrameRequestCallback[];
const saved = vi.fn(), rendered = fixture.rendered, notices: string[] = [];
const onFlash = (event: Event) => notices.push(String((event as CustomEvent).detail));
const base = (): Scene => ({ id: "rail", name: "캔버스", created_at: 1, camera: { x: 20, y: 30, z: .5 }, edges: [],
  cards: [{ id: "t", kind: "text", text: "글", x: 100, y: 150 }, { id: "m", kind: "model", x: 400, y: 150 }],
  groups: [{ id: "g", name: "그룹", cardIds: ["t"], rect: { x: 80, y: 120, w: 250, h: 200 } }] });

it("그룹 선택 prop은 표 뒤·되돌리기 앞에 단추를 더하고 잠금·열림을 반영한다", async () => {
  const onGroup = vi.fn();
  const renderRail = (disabled = false) => act(async () => root.render(<SceneToolRail tool="select" page={false}
    onTool={vi.fn()} onUndo={vi.fn()} onRedo={vi.fn()} onGroup={onGroup} groupOpen groupDisabled={disabled} />));
  await renderRail();
  const buttons = [...host.querySelectorAll<HTMLButtonElement>(".scene-tool-rail button")];
  expect(buttons).toHaveLength(9);
  expect(buttons.slice(5, 8).map(button => button.title)).toEqual(["표 놓기", "그룹", "되돌리기 (Ctrl+Z)"]);
  expect(buttons[6].getAttribute("aria-pressed")).toBe("true");
  await act(async () => buttons[6].click()); expect(onGroup).toHaveBeenCalledWith(expect.objectContaining({ left: 100 }));
  await renderRail(true); expect(buttons[6].disabled).toBe(true);
  await act(async () => buttons[6].click()); expect(onGroup).toHaveBeenCalledOnce();
});

it("notesDisabled는 노트 네 도구만 잠그며 기본값은 캔버스 열 단추 동작 그대로", async () => {
  const choose = vi.fn(), undo = vi.fn(), redo = vi.fn(), add = vi.fn();
  const renderRail = (notesDisabled?: boolean, page = true) => act(async () => root.render(<SceneToolRail tool="memo" notesDisabled={notesDisabled}
    page={page} onAdd={page ? add : undefined} onTool={choose} onUndo={undo} onRedo={redo} memoColor="#e2e8f0" onMemoColor={vi.fn()} />));
  await renderRail(true, false);
  expect(host.querySelectorAll(".scene-tool-rail button")).toHaveLength(8);
  for (const name of ["그리기", "메모 놓기", "제목(Head) 놓기", "표 놓기"]) {
    const button = host.querySelector<HTMLButtonElement>(`[title="${name}"]`)!;
    expect(button.disabled).toBe(true); await act(async () => button.click());
  }
  expect(choose).not.toHaveBeenCalled(); expect(host.querySelector(".scene-memo-palette")).toBeNull();
  await renderRail();
  const buttons = [...host.querySelectorAll<HTMLButtonElement>(".scene-tool-rail button")];
  expect(buttons).toHaveLength(10); expect(buttons.every(button => !button.disabled)).toBe(true);
  for (const button of buttons) await act(async () => button.click());
  expect(choose.mock.calls.map(([tool]) => tool)).toEqual(["select", "hand", "draw", "memo", "head", "table", "page"]);
  expect(undo).toHaveBeenCalledOnce(); expect(redo).toHaveBeenCalledOnce(); expect(add).toHaveBeenCalledOnce();
});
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
    const add = this.title === "노드 추가 (Tab)", left = add ? 112 : 100, top = add ? 550 : 50;
    const width = add ? 32 : 1000, height = add ? 32 : 700;
    return { x: left, y: top, left, top, width, height, right: left + width, bottom: top + height, toJSON() {} };
  });
  localStorage.clear(); sessionStorage.clear(); saved.mockClear(); rendered.mockClear(); notices.length = 0;
  fixture.data = { genData: {}, genDataRef: { current: {} }, setGenData: () => {}, missingIds: new Set(), disabledIds: new Set(), refParents: {} } as unknown as SceneGenDataApi;
  window.addEventListener("ch:flash", onFlash);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); window.removeEventListener("ch:flash", onFlash); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const q = (selector: string) => host.querySelector<HTMLElement>(selector)!;
const show = (scene = base()) => act(async () => root.render(<SceneBoard scene={scene} onChange={saved} />));
const mouse = (target: EventTarget, type: string, extra: MouseEventInit = {}) => act(async () => target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...extra })));
const tool = (title: string) => q(`.scene-tool-rail button[title="${title}"]`);
const click = async (target: HTMLElement) => { await mouse(target, "mousedown"); await mouse(window, "mouseup"); await mouse(target, "click"); };
const key = (key: string, extra: KeyboardEventInit = {}) => act(async () => q(".scene-board").dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...extra })));
const flush = () => act(async () => frames.splice(0).forEach(callback => callback(0)));
const latest = () => saved.mock.calls.at(-1)![0].cards as SceneCard[];

it("메모 색 펼침만 열릴 때 재고 보드 크기 변경은 다시 그리지 않고 위치만 고친다", async () => {
  const reads = vi.fn(); let top = 150, right = 144, resized = () => {};
  const observe = vi.fn(), disconnect = vi.fn();
  vi.stubGlobal("ResizeObserver", class { constructor(callback: () => void) { resized = callback; } observe = observe; disconnect = disconnect; });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    reads(this);
    return this.title === "메모 놓기"
      ? { left: right - 32, top, right, bottom: top + 32, width: 32, height: 32 } as DOMRect
      : { left: 100, top: 50, right: 1100, bottom: 750, width: 1000, height: 700 } as DOMRect;
  });
  const noop = () => {};
  const draw = (tool: SceneRailTool, memoColor = "#e2e8f0") => act(async () => root.render(<SceneToolRail tool={tool} drawSettings={{ tool: "pen", width: 2, color: "#ffffff" }} onDrawSettings={noop} memoColor={memoColor} onTool={noop} onMemoColor={noop} onUndo={noop} onRedo={noop} onAdd={noop} onSoon={noop} />));
  await draw("select"); await draw("head"); expect(reads).not.toHaveBeenCalled(); expect(observe).not.toHaveBeenCalled();
  await draw("memo"); const palette = q(".scene-memo-palette");
  expect(palette.style.left).toBe("52px"); expect(palette.style.top).toBe("100px"); expect(reads).toHaveBeenCalledTimes(2); expect(observe).toHaveBeenCalledWith(host);
  reads.mockClear(); await draw("memo", "#fde68a"); expect(reads).not.toHaveBeenCalled();
  rendered.mockClear(); top = 210; right = 164; await act(async () => resized());
  expect(palette.style.left).toBe("72px"); expect(palette.style.top).toBe("160px"); expect(rendered).not.toHaveBeenCalled();
  await draw("select"); reads.mockClear(); await act(async () => window.dispatchEvent(new Event("resize")));
  expect(reads).not.toHaveBeenCalled(); expect(disconnect).toHaveBeenCalledOnce(); expect(host.querySelector(".scene-memo-palette")).toBeNull();
});

it("막대는 보드 직계·정해진 순서·17px 아이콘이며 페이지는 저장된 캔버스에서만 놓는다", async () => {
  await show(); const rail = q(".scene-tool-rail"); expect(rail.parentElement).toBe(q(".scene-board"));
  expect([...rail.querySelectorAll("button")].map(button => button.title)).toEqual(["선택", "손 — 끌어서 화면 이동", "그리기", "메모 놓기", "제목(Head) 놓기", "표 놓기", "페이지 놓기", "되돌리기 (Ctrl+Z)", "다시 (Ctrl+Shift+Z)", "노드 추가 (Tab)"]);
  expect(rail.querySelectorAll('svg[width="17"]')).toHaveLength(10); expect(tool("선택").getAttribute("aria-pressed")).toBe("true");
  expect([...rail.querySelectorAll("button")].every(button => button.getAttribute("aria-label") === button.title)).toBe(true);
  await click(tool("그리기")); expect(tool("그리기").getAttribute("aria-pressed")).toBe("true");
  await click(tool("페이지 놓기"));
  expect(notices).toEqual(["페이지의 부모 관계나 공간이 달라 생성할 수 없습니다. 페이지 관계를 확인하세요"]); expect(saved).not.toHaveBeenCalled(); expect(host.querySelector(".scene-marquee:not([hidden])")).toBeNull();
  const css = readFileSync("src/styles/scene.css", "utf8"), rule = (selector: string) => css.slice(css.indexOf(`\n${selector} {`) + 1).split("}")[0];
  for (const token of ["left: 12px", "top: 50%", "width: 42px", "border-radius: 21px", "background: #1c1e21"]) expect(rule(".scene-tool-rail")).toContain(token);
  expect(rule(".scene-tool-rail button.on")).toContain("background: #fff; color: #131416");
  expect(rule(".scene-tool-rail button")).toContain("color: #e9ecf1"); expect(rule(".scene-tool-rail button:hover")).not.toContain("color:");
  await click(tool("손 — 끌어서 화면 이동")); await click(tool("메모 놓기")); expect(tool("메모 놓기").getAttribute("aria-pressed")).toBe("true");
});

it("막대는 평소 70%·흐리게, 마우스·초점·메모/그리기 칸이 열려 있으면 지금 크기(Jay 12-02)", async () => {
  const css = readFileSync("src/styles/scene.css", "utf8"), rule = (selector: string) => css.slice(css.indexOf(`\n${selector} {`) + 1).split("}")[0];
  for (const token of ["transform: translateY(-50%) scale(0.7)", "transform-origin: left center", "opacity: 0.45"]) expect(rule(".scene-tool-rail")).toContain(token);
  const full = rule(".scene-tool-rail:hover, .scene-tool-rail:focus-within, .scene-tool-rail.open");
  expect(full).toContain("transform: translateY(-50%);"); expect(full).toContain("opacity: 1");
  const noop = () => {};
  const draw = (tool: SceneRailTool) => act(async () => root.render(<SceneToolRail tool={tool} drawSettings={{ tool: "pen", width: 2, color: "#ffffff" }} onDrawSettings={noop} memoColor="#e2e8f0" onTool={noop} onMemoColor={noop} onUndo={noop} onRedo={noop} onAdd={noop} />));
  for (const [kind, open] of [["select", false], ["hand", false], ["head", false], ["table", false], ["page", false], ["memo", true], ["draw", true]] as const) {
    await draw(kind); expect(q(".scene-tool-rail").classList.contains("open")).toBe(open);
  }
});

it("어셋 그래프용 4단추 — 노드 도구·페이지·＋ 없이 선택·손·되돌리기·다시, 이름은 받은 대로(설계 v3 §5)", async () => {
  const onTool = vi.fn(), onUndo = vi.fn(), onRedo = vi.fn();
  await act(async () => root.render(<SceneToolRail tool="hand" notes={false} page={false} label="그래프 도구" onTool={onTool} onUndo={onUndo} onRedo={onRedo} />));
  const rail = q(".scene-tool-rail");
  expect(rail.getAttribute("aria-label")).toBe("그래프 도구");
  expect([...rail.querySelectorAll("button")].map(button => button.title)).toEqual(["선택", "손 — 끌어서 화면 이동", "되돌리기 (Ctrl+Z)", "다시 (Ctrl+Shift+Z)"]);
  expect(rail.querySelectorAll(".scene-tool-rail-sep")).toHaveLength(1); expect(tool("손 — 끌어서 화면 이동").getAttribute("aria-pressed")).toBe("true");
  await click(tool("선택")); await click(tool("되돌리기 (Ctrl+Z)")); await click(tool("다시 (Ctrl+Shift+Z)"));
  expect(onTool).toHaveBeenCalledWith("select"); expect(onUndo).toHaveBeenCalledOnce(); expect(onRedo).toHaveBeenCalledOnce();
  await act(async () => root.render(<SceneToolRail tool="memo" page={false} onTool={onTool} onUndo={onUndo} onRedo={onRedo} />));
  expect([...q(".scene-tool-rail").querySelectorAll("button")].map(button => button.title)).toEqual(["선택", "손 — 끌어서 화면 이동", "그리기", "메모 놓기", "제목(Head) 놓기", "표 놓기", "되돌리기 (Ctrl+Z)", "다시 (Ctrl+Shift+Z)"]);
  expect(q(".scene-tool-rail").querySelectorAll(".scene-tool-rail-sep")).toHaveLength(2); expect(q(".scene-tool-rail").getAttribute("aria-label")).toBe("캔버스 도구");
  expect(host.querySelector(".scene-memo-palette")).toBeNull(); // 색 콜백이 없으면 칸을 열지 않는다
});

it("손/T는 보드 덮개 하나로 카드 위·안내와 막대 아래를 덮고 끄는 동안은 grabbing이 우선한다", () => {
  const css = readFileSync("src/styles/scene.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)];
  const declarations = (selector: string) => rules.filter(match => match[1].split(",").some(part => part.trim() === selector)).map(match => match[2]).join(";");
  for (const tool of ["hand", "head", "memo", "table", "draw"]) {
    const overlay = declarations(`.scene-board.tool-${tool}::after`);
    for (const token of ['content: ""', "position: absolute", "inset: 0", "z-index: 9", `cursor: ${tool === "hand" ? "grab" : "crosshair"}`]) expect(overlay).toContain(token);
    expect(css.lastIndexOf(".scene-board[data-panning]::after")).toBeGreaterThan(css.lastIndexOf(`.scene-board.tool-${tool}::after`));
  }
  expect(declarations(".scene-board[data-panning]::after")).toContain("cursor: grabbing");
  expect(declarations(".scene-tool-rail")).toContain("z-index: 71"); expect(declarations(".scene-cut-hint")).toContain("z-index: 12");
});

it("손 도구는 카드·연결점·그룹 위에서 같은 팬으로 이동하고 선택·연결·단추 실행·React 렌더를 늘리지 않는다", async () => {
  await show(); await flush(); await click(tool("손 — 끌어서 화면 이동"));
  for (const selector of [".scene-board", '.scene-card[data-id="t"]', '.scene-card[data-id="m"] .scene-port.out', ".scene-group-edge"]) {
    const previous = q(".scene-canvas").style.transform; rendered.mockClear();
    await mouse(q(selector), "mousedown", { clientX: 200, clientY: 150 });
    await mouse(window, "mousemove", { clientX: 300, clientY: 250, buttons: 1 }); await flush();
    expect(rendered).not.toHaveBeenCalled();
    await mouse(window, "mouseup", { clientX: 300, clientY: 250 }); await mouse(q(selector), "click");
    expect(q(".scene-canvas").style.transform).not.toBe(previous); expect(host.querySelector(".scene-card.sel, .scene-group.selected, .scene-edge.temp")).toBeNull();
  }
  const button = document.createElement("button"), run = vi.fn(); button.addEventListener("click", run); q('.scene-card[data-id="t"]').append(button);
  await click(button); expect(run).not.toHaveBeenCalled();
  await mouse(q(".scene-board"), "mousemove", { clientX: 200, clientY: 150 }); await key("Tab"); await key("Escape"); expect(host.querySelector(".scene-nodepick")).toBeNull(); expect(tool("손 — 끌어서 화면 이동").getAttribute("aria-pressed")).toBe("true");
  await key("Escape"); expect(tool("선택").getAttribute("aria-pressed")).toBe("true"); await click(q('.scene-card[data-id="t"]')); expect(q('.scene-card[data-id="t"]').classList.contains("sel")).toBe(true);
});

it("손 도구에서도 휠 줌은 유지되고 잠금 덮개 위에서는 그룹 선택 없이 팬한다", async () => {
  const scene = base(); scene.groups![0].locked = true; await show(scene); await flush(); await click(tool("손 — 끌어서 화면 이동"));
  const canvas = q(".scene-canvas"), previous = canvas.style.transform;
  await mouse(q(".scene-group-lock-shield"), "mousedown", { clientX: 200, clientY: 150 }); await mouse(window, "mousemove", { clientX: 300, clientY: 250, buttons: 1 }); await mouse(window, "mouseup");
  expect(canvas.style.transform).not.toBe(previous); expect(host.querySelector(".scene-group.selected")).toBeNull();
  const beforeZoom = canvas.style.transform;
  rendered.mockClear();
  await act(async () => q(".scene-board").dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -100, clientX: 500, clientY: 300 })));
  expect(canvas.style.transform).not.toBe(beforeZoom);
  expect(rendered).not.toHaveBeenCalled();
});

it("T는 놓은 자리에 Head와 글쓰기만 열고 선택으로 돌아가며 생성 Undo·Redo는 기존 경로 한 걸음이다", async () => {
  await show(); await click(tool("제목(Head) 놓기")); expect(q(".scene-board").classList.contains("tool-head")).toBe(true);
  await mouse(q(".scene-board"), "mousedown", { clientX: 300, clientY: 200 }); await mouse(window, "mouseup");
  expect(latest().find(card => card.kind === "head")).toMatchObject({ x: 360, y: 240 });
  expect(q(".scene-headnode-edit")).not.toBeNull(); expect(document.activeElement).toBe(q(".scene-headnode-edit")); expect(tool("선택").getAttribute("aria-pressed")).toBe("true");
  await click(tool("되돌리기 (Ctrl+Z)")); expect(host.querySelector(".scene-card-head")).toBeNull();
  await click(tool("다시 (Ctrl+Shift+Z)")); expect(host.querySelectorAll(".scene-card-head")).toHaveLength(1);
  await key("z", { ctrlKey: true }); expect(host.querySelector(".scene-card-head")).toBeNull();
});

it("T 놓기 전 Esc·선택 단추는 생성 없이 취소하고 씬을 바꾸면 도구도 초기화된다", async () => {
  await show(); await click(tool("제목(Head) 놓기")); await key("Escape"); expect(saved).not.toHaveBeenCalled(); expect(tool("선택").getAttribute("aria-pressed")).toBe("true");
  await click(tool("손 — 끌어서 화면 이동")); await click(tool("선택")); expect(q(".scene-board").classList.contains("tool-hand")).toBe(false);
  await click(tool("손 — 끌어서 화면 이동")); await show({ ...base(), id: "next" }); expect(tool("선택").getAttribute("aria-pressed")).toBe("true");
});

it("＋는 마우스 위치 없이 막대 옆에서 열고 고른 노드는 화면 가운데에 만들며 다시 누름·Esc·바깥 누름으로 닫힌다", async () => {
  await show(); await click(tool("노드 추가 (Tab)")); expect(q(".scene-nodepick").style.left).toBe("52px");
  expect(document.activeElement).not.toBe(q('[aria-label="노드 찾기"]'));
  await click(tool("노드 추가 (Tab)")); expect(host.querySelector(".scene-nodepick")).toBeNull();
  await click(tool("노드 추가 (Tab)")); await key("Escape"); expect(host.querySelector(".scene-nodepick")).toBeNull();
  await click(tool("노드 추가 (Tab)")); await mouse(q(".scene-nodepick-backdrop"), "mousedown"); expect(host.querySelector(".scene-nodepick")).toBeNull();
  await mouse(q(".scene-board"), "mousemove", { clientX: 120, clientY: 80 }); await click(tool("노드 추가 (Tab)"));
  await key("l"); expect(latest().find(card => card.kind === "list")).toMatchObject({ x: 960 - CARD_W / 2, y: 640 - CARD_H / 2 });
});

it("글을 쓰다가 ＋를 누르면 입력을 확정하고 키로 고를 수 있으며 선택 순간의 화면 가운데를 쓴다", async () => {
  await show(); await flush(); await click(tool("제목(Head) 놓기")); await mouse(q(".scene-board"), "mousedown", { clientX: 300, clientY: 200 }); await mouse(window, "mouseup");
  const area = q(".scene-headnode-edit");
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, "제목 입력"); area.dispatchEvent(new Event("input", { bubbles: true })); });
  await click(tool("노드 추가 (Tab)")); expect(document.activeElement).toBe(q(".scene-board")); expect(latest().find(card => card.kind === "head")?.text).toBe("제목 입력");
  await mouse(q(".scene-board"), "mousedown", { button: 1, clientX: 300, clientY: 200 }); await mouse(window, "mousemove", { clientX: 400, clientY: 300, buttons: 4 }); await mouse(window, "mouseup");
  await key("l"); expect(latest().find(card => card.kind === "list")).toMatchObject({ x: 760 - CARD_W / 2, y: 440 - CARD_H / 2 });
});

it("Comfy 안쪽 보기에서는 막대를 숨기고 나가면 같은 막대를 다시 쓴다", async () => {
  const scene = base(); scene.cards = [{ id: "c", kind: "comfy", x: 100, y: 150, comfyCfg: { content: '{"1":{"class_type":"KSampler","inputs":{"seed":7}}}', name: "시험", params: [] } }]; scene.groups = [];
  await show(scene); await click(q('.scene-card[data-id="c"]')); await key("i");
  expect(host.querySelector(".comfy-inside")).not.toBeNull(); expect(host.querySelector(".scene-tool-rail")).toBeNull();
  await click(q(".comfy-inside-path > button")); expect(host.querySelector(".comfy-inside")).toBeNull(); expect(tool("선택").getAttribute("aria-pressed")).toBe("true");
});
