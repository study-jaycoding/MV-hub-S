// @vitest-environment jsdom
import { act, createRef } from "react";
import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { SceneBoard } from "../src/components/scene/SceneBoard";
import { SceneObjectToolbar } from "../src/components/scene/SceneObjectToolbar";
import { HeadCard } from "../src/components/scene/cards/HeadCard";
import { applyCanvasEdit, type CanvasSnapshot } from "../src/features/canvas/edits";
import { readStoredScene, type Scene, type SceneCard } from "../src/lib/scenes";
import { headTextStyle } from "../src/lib/sceneHead";
import { refTypeLabel } from "../src/lib/sceneMedia";
import { inkOn } from "../src/components/scene/sceneColors";
import { comfyApi } from "../src/lib/comfyApi";
import type { SceneGenDataApi } from "../src/lib/useSceneGenData";

const fixture = vi.hoisted(() => ({ data: null as unknown as SceneGenDataApi, probing: false }));
vi.mock("../src/lib/useSceneGenData", () => ({ useSceneGenData: () => fixture.data }));
// DOM 카드·포털은 실제로 두고 검사 단계만 고정해, 검사 전 선택이 남은 틈을 확인한다.
vi.mock("../src/features/canvas/api", async (original) => {
  const real = await original<typeof import("../src/features/canvas/api")>();
  return { ...real, GpuBoard: () => null, useGpuBoardMode: (...args: Parameters<typeof real.useGpuBoardMode>) => {
    const gpu = real.useGpuBoardMode(...args);
    return fixture.probing ? { ...gpu, mode: { ...gpu.mode, phase: "probing" as const }, editAllowed: false } : gpu;
  } };
});
vi.mock("../src/lib/comfyApi", () => ({ comfyApi: { parse: vi.fn(async () => ({ node_count: 1, candidates: [], node_metadata: {} })) } }));
let host: HTMLDivElement, root: Root, frames: FrameRequestCallback[];
const saved = vi.fn();
const head: SceneCard = { id: "h", kind: "head", text: "제목\n둘째 줄", x: 100, y: 150 };
const comfy: SceneCard = { id: "c", kind: "comfy", x: 100, y: 150, comfyCfg: { name: "아주_긴_파일_이름_그대로", content: '{"1":{"class_type":"KSampler","inputs":{"seed":7}}}', paramValues: { "1|seed": 9 }, params: [], paramExposed: [], status: "idle" } };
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
    const width = positioned ? parseFloat(this.style.width) || 180 : 1000, height = positioned ? parseFloat(this.style.height) || 100 : 700;
    return { x, y, left: x, top: y, width, height, right: x + width, bottom: y + height, toJSON: () => ({}) };
  });
  localStorage.clear(); sessionStorage.clear(); saved.mockClear(); vi.mocked(comfyApi.parse).mockClear(); fixture.probing = false;
  fixture.data = { genData: {}, genDataRef: { current: {} }, setGenData: () => {}, missingIds: new Set(), disabledIds: new Set(), refParents: {} } as unknown as SceneGenDataApi;
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const q = (selector: string) => host.querySelector<HTMLElement>(selector)!;
const mouse = (target: EventTarget, type: string, options: MouseEventInit = {}) => act(async () => { target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...options })); });
const click = async (selector: string) => { await mouse(q(selector), "mousedown"); await mouse(q(selector), "click"); };
const pick = async (id: string) => { await mouse(q(`.scene-card[data-id="${id}"]`), "mousedown"); await mouse(window, "mouseup"); };
const show = (cards: SceneCard[], groups: Scene["groups"] = []) => act(async () => { root.render(<SceneBoard scene={{ id: "node-tools", name: "캔버스", created_at: 1, cards, edges: [], groups }} onChange={saved} />); });
const key = (key: string, extra: KeyboardEventInit = {}) => act(async () => q(".scene-board").dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...extra })));
const currentHead = () => (saved.mock.calls.at(-1)![0] as CanvasSnapshot).cards.find(card => card.id === "h")!;

it("D·E: 카드 안은 결과·상태만, 아이콘 이름표·파일 설명은 위 줄, 한 장 선택의 공통 막대만 보드 직계에 뜬다", async () => {
  await show([comfy, { id: "n", kind: "generation", x: 500, y: 150 }]);
  expect(q('.scene-card[data-id="c"]').querySelector(".scene-comfynode-name, .scene-comfynode-inputs, .scene-comfynode-apiout")).toBeNull();
  const label = q('.scene-node-icon-label[aria-label="Comfy"]');
  expect(label.querySelector("svg")!.getAttribute("width")).toBe("16"); expect(label.querySelector('[role="tooltip"]')!.textContent).toBe(comfy.comfyCfg!.name);
  const newLabel = q('.scene-node-icon-label[aria-label="New"]'); expect(newLabel.textContent).toBe(""); expect(newLabel.querySelector<HTMLElement>(".scene-node-logo")!.style.width).toBe("22px"); // 그림 속 여백 탓에 16 은 작아 보였다(Jay 12-01)
  expect(host.querySelector(".scene-comfy-toolbar")).toBeNull(); await pick("c");
  const toolbar = q(".scene-comfy-toolbar"); expect(toolbar.parentElement).toBe(q(".scene-board"));
  expect([...toolbar.querySelectorAll("button")].map(button => button.textContent)).toEqual(["IN", "P", "⚙", "↻", "📂 API"]);
  await key("a", { ctrlKey: true }); expect(host.querySelector(".scene-comfy-toolbar")).toBeNull();
});

it("선택한 Comfy의 결과 창을 연 동안 선택 막대만 숨기고 닫으면 다시 보인다", async () => {
  await show([{ ...comfy, genIds: ["result"] }]); await pick("c");
  expect(q(".scene-comfy-toolbar")).not.toBeNull();
  await click(".scene-multi-badge-comfy");
  expect(q(".scene-varwin")).not.toBeNull();
  expect(q('.scene-card.sel[data-id="c"]')).not.toBeNull();
  expect(q(".scene-tool-rail")).not.toBeNull();
  expect(q(".scene-comfy-toolbar")).toBeNull();
  await click(".scene-varwin .folder-peek-x");
  expect(q(".scene-varwin")).toBeNull();
  expect(q('.scene-card.sel[data-id="c"]')).not.toBeNull();
  expect(q(".scene-comfy-toolbar")).not.toBeNull();
});

it("D: ⚙ 임시 열림·고정과 카드 올림은 상태 하나를 쓰고 고친 값만 있어도 창 머리의 칩을 누를 수 있다", async () => {
  await show([comfy]); await pick("c"); vi.useFakeTimers();
  const gear = () => q(".scene-comfy-toolbar .scene-comfynode-gear");
  await mouse(gear(), "mouseover", { relatedTarget: document.body }); await act(async () => { await vi.advanceTimersByTimeAsync(160); });
  expect(gear().getAttribute("aria-pressed")).toBe("false"); expect(q(".scene-comfynode-pop").getAttribute("aria-label")).toBe("파라미터");
  expect(q(".scene-comfynode-pophd > b").textContent).toBe("파라미터");
  expect(q(".scene-comfynode-pophd .scene-comfynode-inside-changes").textContent).toBe("1");
  await click(".scene-comfy-toolbar .scene-comfynode-gear"); expect(gear().getAttribute("aria-pressed")).toBe("true");
  await mouse(gear(), "mouseout", { relatedTarget: document.body }); await act(async () => { await vi.advanceTimersByTimeAsync(320); });
  expect(q(".scene-comfynode-pop").classList.contains("pinned")).toBe(true); expect(saved).not.toHaveBeenCalled();
  await click(".scene-comfynode-pophd .scene-comfynode-inside-changes"); expect(host.querySelector(".comfy-inside")).not.toBeNull();
});

it("D: 빈 Comfy는 API만, 그룹 선택 때 Comfy 막대는 없고 이름 없는 파일 설명도 없다", async () => {
  await show([{ ...comfy, comfyCfg: undefined }], [{ id: "g", name: "그룹", cardIds: ["c"] }]); await pick("c");
  expect(q(".scene-comfy-toolbar").querySelectorAll("button")).toHaveLength(1); expect(host.querySelector(".scene-comfy-name-tip")).toBeNull();
  await mouse(q(".scene-group-hd"), "mousedown"); await mouse(window, "mouseup");
  expect(host.querySelector(".scene-comfy-toolbar")).toBeNull(); expect(host.querySelector(".scene-group-toolbar")).not.toBeNull();
});

it("E: 영어 이름표와 레퍼런스 개수 표시는 같은 함수를 쓴다", async () => {
  expect([refTypeLabel(), refTypeLabel([{ file_path: "a", type: "image" }]), refTypeLabel([{ file_path: "a", type: "video" }]), refTypeLabel([{ file_path: "a", type: "audio" }])]).toEqual(["Reference", "Image", "Video", "Audio"]);
  expect(refTypeLabel([{ file_path: "a", type: "image" }, { file_path: "b", type: "image" }])).toBe("Image 2");
  await show((["model", "text", "list", "view", "render"] as const).map((kind, index) => ({ id: kind, kind, x: index * 200, y: 0 })));
  expect([...host.querySelectorAll(".scene-card-hd-float")].map(label => label.textContent)).toEqual(["Model", "Text", "List", "View", "Render"]);
});

it("F: 글꼴·크기·정렬·B/I/U/S는 위 막대에서 바꾸고 본문·편집·읽기가 같은 모양을 쓴다", async () => {
  await show([head]); await pick("h"); expect(q(".scene-head-toolbar").parentElement).toBe(q(".scene-board")); expect(host.querySelector(".scene-headnode-ctrls")).toBeNull();
  await click('[title="글꼴"]'); await click('.scene-head-menu button:nth-child(2)');
  await click('[title="글씨 크기"]'); await click('.scene-head-menu button:nth-child(4)');
  await click('[title="글씨 정렬"]'); await click('.scene-head-menu button:nth-child(2)');
  for (const title of ["굵게", "기울임", "밑줄", "취소선"]) await click(`[title="${title}"]`);
  expect(currentHead()).toMatchObject({ fontFamily: "serif", fontSize: 64, align: "center", bold: false, italic: true, underline: true, strike: true });
  const shown = q(".scene-headnode-text").style.cssText;
  await mouse(q(".scene-headnode-text"), "dblclick"); expect(q(".scene-headnode-edit").style.cssText).toBe(shown);
  const value = currentHead(); await act(async () => root.render(<HeadCard mode="read" card={value} />)); expect(q(".scene-headnode-text").style.cssText).toBe(shown);
});

it("F: 정렬 단추 = 아이콘 + ▾, 펼침 = 아이콘 + Left·Center·Right·Justify(고른 것 표시) · B/I/U/S 는 아이콘(Jay 12-01 — 힉스필드 막대처럼)", async () => {
  await show([head]); await pick("h");
  const alignButton = () => q('.scene-head-toolbar [title="글씨 정렬"]');
  expect(alignButton().querySelector("svg")).not.toBeNull(); expect(alignButton().textContent!.trim()).toBe("▾"); expect(alignButton().getAttribute("aria-label")).toBe("글씨 정렬 Left");
  await click('[title="글씨 정렬"]');
  const items = [...host.querySelectorAll<HTMLButtonElement>(".scene-head-menu button")];
  expect(items.map(item => item.textContent)).toEqual(["Left", "Center", "Right", "Justify"]);
  expect(items.every(item => item.querySelector("svg"))).toBe(true);
  expect(items.map(item => item.getAttribute("aria-pressed"))).toEqual(["true", "false", "false", "false"]);
  await click('.scene-head-menu button:nth-child(4)');
  expect(currentHead().align).toBe("justify"); expect(q(".scene-headnode-text").style.textAlign).toBe("justify");
  expect(alignButton().getAttribute("aria-label")).toBe("글씨 정렬 Justify");
  for (const title of ["굵게", "기울임", "밑줄", "취소선"]) {
    const button = q(`.scene-head-toolbar [title="${title}"]`);
    expect([button.textContent, !!button.querySelector("svg")]).toEqual(["", true]);
  }
  const css = readFileSync(new NodeURL("../src/styles/scene.css", import.meta.url), "utf8");
  expect(css).toContain('.scene-head-menu button[aria-pressed="true"] { color: var(--accent); background: rgba(var(--accent-rgb), 0.12); }');
});

it("F: 크기 펼침 = 힉스필드 이름·값(Small 16…Huge 96, 숫자는 오른쪽 칸) · 지금 크기 표시 · 직접 입력 그대로(Jay 12-01)", async () => {
  await show([{ ...head, fontSize: 40 }]); await pick("h");
  await click('[title="글씨 크기"]');
  const items = [...host.querySelectorAll<HTMLButtonElement>(".scene-head-size button")];
  expect(items.map(item => [item.firstChild?.textContent, item.querySelector("span")?.textContent])).toEqual([["Small", "16"], ["Medium", "24"], ["Large", "40"], ["Extra large", "64"], ["Huge", "96"]]);
  expect(items.map(item => item.getAttribute("aria-pressed"))).toEqual(["false", "false", "true", "false", "false"]);
  expect(host.querySelector(".scene-head-size .scene-head-menu-sep + input")).not.toBeNull();
  await click('.scene-head-size button:nth-child(5)'); expect(currentHead().fontSize).toBe(96);
});

it("E: 아이콘만 있는 이름표(New·Comfy)는 좌우 여백 6px — 알약이 아이콘에 맞는다(Jay 12-01)", () => {
  const css = readFileSync(new NodeURL("../src/styles/scene.css", import.meta.url), "utf8");
  expect(css).toContain(".scene-card-hd.scene-node-icon-label { display: inline-flex; align-items: center; line-height: 16px; padding-left: 6px; padding-right: 6px; }");
  // 떠 있는 이름표 공통(11px)보다 뒤에 있어야 이긴다
  expect(css.indexOf(".scene-card-hd.scene-node-icon-label {")).toBeGreaterThan(css.indexOf(".scene-card-hd.scene-card-hd-float {"));
});

it("F: 스타일·잠금은 Undo 한 걸음이고 잠겨도 직접 선택은 되며 이동·편집·삭제·범위 선택은 막는다", async () => {
  await show([head, { id: "t", kind: "text", x: 500, y: 150 }]); await pick("h"); await click('[title="기울임"]'); await key("z", { ctrlKey: true }); expect(currentHead().italic).toBeUndefined();
  await pick("h"); await click('[title="제목 잠그기"]'); expect(q(".scene-head-toolbar").querySelectorAll("button")).toHaveLength(1);
  await key("Delete"); expect(host.querySelector('.scene-card[data-id="h"]')).not.toBeNull();
  await mouse(q(".scene-headnode-text"), "dblclick"); expect(host.querySelector(".scene-headnode-edit")).toBeNull();
  await mouse(q('.scene-card[data-id="h"]'), "mousedown", { clientX: 110, clientY: 160 }); await mouse(window, "mousemove", { clientX: 300, clientY: 300, buttons: 1 }); await act(async () => frames.splice(0).forEach(callback => callback(0))); await mouse(window, "mouseup");
  expect(q('.scene-card[data-id="h"]').style.left).toBe("100px");
  await key("a", { ctrlKey: true }); expect([...host.querySelectorAll<HTMLElement>(".scene-card.sel")].map(card => card.dataset.id)).toEqual(["t"]);
  await key("Escape"); await mouse(q(".scene-board"), "mousedown", { clientX: 0, clientY: 0 }); await mouse(window, "mousemove", { clientX: 900, clientY: 600, buttons: 1 }); await act(async () => frames.splice(0).forEach(callback => callback(0))); await mouse(window, "mouseup");
  expect(q('.scene-card[data-id="h"]').classList.contains("sel")).toBe(false); await pick("h"); expect(q(".scene-head-toolbar").querySelector('[title="제목 잠금 풀기"]')).not.toBeNull();
  await click('[title="제목 잠금 풀기"]'); await key("z", { ctrlKey: true }); expect(currentHead().locked).toBe(true);
});

it("F: 저장 검사는 옛 씬 기본값과 잘못된 스타일을 다루고 잠긴 Head의 우회 편집·삭제도 거절한다", () => {
  const value = { id: "shape", name: "캔버스", created_at: 1, cards: [head], edges: [] };
  expect(headTextStyle(readStoredScene(value).cards[0]).fontWeight).toBe(900);
  const style = { fontFamily: "hand" as const, align: "right" as const, bold: false, italic: true, underline: true, strike: true, locked: true };
  expect(readStoredScene(JSON.parse(JSON.stringify({ ...value, cards: [{ ...head, ...style }] }))).cards[0]).toMatchObject(style);
  expect(readStoredScene({ ...value, cards: [{ ...head, align: "justify" }] }).cards[0].align).toBe("justify"); // 양쪽 정렬(Jay 12-01)
  const invalid = readStoredScene({ ...value, cards: [{ ...head, fontFamily: "unknown", align: "bad", italic: "true" }] }).cards[0]; expect(invalid.fontFamily).toBeUndefined(); expect(invalid.align).toBeUndefined(); expect(invalid.italic).toBeUndefined();
  const snapshot: CanvasSnapshot = { cards: [head], edges: [], groups: [] };
  expect(applyCanvasEdit(snapshot, { type: "styleHead", cardId: "h", style: { bold: true, fontFamily: "sans" } }, {})).toBeNull();
  const locked = { ...snapshot, cards: [{ ...head, locked: true }] };
  for (const command of [{ type: "editNodeText", cardId: "h", text: "바꾸기" }, { type: "styleHead", cardId: "h", style: { italic: true } }, { type: "removeCards", cardIds: ["h"] }] as const) expect(applyCanvasEdit(locked, command as never, {})).toBeNull();
});

it("F: 배경 색 → 글씨 색(힉스필드 순서) · 글씨 색 펼침 = 동그라미 2줄 11+10+직접 고르기 · 배경 = 없음+8, 24% 판·여백 · 없음은 칸 삭제 · Undo 한 걸음(Jay 12-01)", async () => {
  await show([head]); await pick("h");
  const controls = [...q(".scene-head-toolbar").querySelectorAll<HTMLElement>(".scene-toolbar-control > button")].map(button => button.title);
  expect(controls.slice(0, 2)).toEqual(["배경 색", "글씨 색"]);
  expect(q('[title="배경 색"]').getAttribute("aria-label")).toBe("배경 색 없음");
  await click('[title="글씨 색"]');
  const rows = [...host.querySelectorAll(".scene-palette .scene-palette-row")];
  expect(rows.map(row => row.querySelectorAll("button.scene-palette-dot").length)).toEqual([11, 10]);
  expect(rows[1].querySelector("label.scene-palette-dot.custom input[type=color]")).not.toBeNull();
  await click('.scene-palette button[title="#ef4444"]'); expect(currentHead().color).toBe("#ef4444");
  await click('[title="배경 색"]');
  const bgDots = [...host.querySelectorAll<HTMLButtonElement>(".scene-palette button.scene-palette-dot")];
  expect(bgDots.map(dot => dot.title)).toEqual(["배경 없음", "#e2e8f0", "#86efac", "#fde68a", "#fca5a5", "#99f6e4", "#93c5fd", "#f9a8d4", "#9ca3af"]);
  expect(bgDots[0].getAttribute("aria-pressed")).toBe("true");
  await click('.scene-palette button[title="#fca5a5"]');
  expect(currentHead().bg).toBe("#fca5a5");
  const text = q(".scene-headnode-text");
  expect([text.style.background, text.style.padding, text.style.borderRadius, text.style.textShadow]).toEqual(["rgba(252, 165, 165, 0.24)", "0.45em 0.7em", "8px", "none"]);
  const shown = text.style.cssText;
  await mouse(text, "dblclick"); expect(q(".scene-headnode-edit").style.cssText).toBe(shown); // 편집 = 읽기(배경 있을 때도)
  await key("Escape");
  await pick("h"); await click('[title="배경 색"]'); await click('.scene-palette button[title="배경 없음"]');
  expect("bg" in currentHead()).toBe(false); expect(q(".scene-headnode-text").style.background).toBe("");
  await key("z", { ctrlKey: true }); expect(currentHead().bg).toBe("#fca5a5");
});

it("F: 배경 저장 검사 — 문자열 아닌 bg 는 불러오기에서 버리고, #rrggbb 아닌 값은 명령이 거절, 같은 값이면 명령 없음", () => {
  const value = { id: "shape", name: "캔버스", created_at: 1, cards: [head], edges: [] };
  expect(readStoredScene({ ...value, cards: [{ ...head, bg: 7 }] }).cards[0].bg).toBeUndefined();
  expect(readStoredScene({ ...value, cards: [{ ...head, bg: "#93c5fd" }] }).cards[0].bg).toBe("#93c5fd");
  const snapshot: CanvasSnapshot = { cards: [head], edges: [], groups: [] };
  expect(applyCanvasEdit(snapshot, { type: "styleHead", cardId: "h", style: { bg: "red" } }, {})).toBeNull();
  expect(applyCanvasEdit(snapshot, { type: "styleHead", cardId: "h", style: { bg: undefined } }, {})).toBeNull();
  expect(headTextStyle({ bg: "nope" })).not.toHaveProperty("background");
});

it.each([.3, 1, 2.5])("막대 간격: 배율 %s에서 제목·메모 70px, 그룹·Comfy 46px, 표는 열 손잡이 높이도 띄운다", async z => {
  const boardRef = createRef<HTMLDivElement>(), canvasRef = createRef<HTMLDivElement>();
  const camera = { x: 20, y: 30, z }, box = { x: 100, y: 1000, w: 300, h: 108 };
  const source = { subscribe: () => () => {}, getSnapshot: () => camera };
  for (const [target, gap] of [["head", 70], ["memo", 70], ["group", 46], ["comfy", 46], ["table", 46 + 21 * z]] as const) {
    await act(async () => root.render(<div ref={boardRef}><div ref={canvasRef} /><SceneObjectToolbar box={box} boardRef={boardRef} canvasRef={canvasRef} cameraSource={source} target={target} headerHeight={0}><button>도구</button></SceneObjectToolbar></div>));
    const toolbarY = Number(q(`.scene-${target}-toolbar`).style.transform.match(/,\s*([-\d.]+)px\)/)![1]);
    expect(camera.y + box.y * z - toolbarY, target).toBeCloseTo(gap);
  }
});

it("E: 이름표 글자 색 = 그룹 색 밝기 대비(라임·흰색 위 검정, 진한 파랑·빨강·검정 위 흰색) · 이름표 600·줄 높이 1·아래 여백 2px(Jay 12-01)", () => {
  expect(["#c4e84a", "#ffffff", "#facc15", "#fecaca", undefined, "var(--accent)"].map(inkOn)).toEqual(Array(6).fill("#131416"));
  expect(["#0a84ff", "#ef4444", "#000000", "#bf5af2"].map(inkOn)).toEqual(Array(4).fill("#fff"));
  const css = readFileSync(new NodeURL("../src/styles/scene.css", import.meta.url), "utf8");
  expect(css).toMatch(/\.scene-group-hd \{[^}]*padding: 0 8px 2px;[^}]*font-weight: 600; line-height: 1;/);
});

it("F: 직접 크기 입력은 기존 한도로 저장·Undo 되고 삭제 단추도 한 번에 되돌린다", async () => {
  await show([head]); await pick("h"); await click('[title="글씨 크기"]');
  const input = q('input[aria-label="글씨 크기 직접 입력"]') as HTMLInputElement;
  await act(async () => { input.focus(); input.value = "999"; input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  expect(currentHead().fontSize).toBe(200);
  await key("z", { ctrlKey: true }); expect(currentHead().fontSize).toBeUndefined();
  await pick("h"); await click('[title="제목 삭제"]'); expect(host.querySelector('.scene-card[data-id="h"]')).toBeNull();
  await key("z", { ctrlKey: true }); expect(q('.scene-card[data-id="h"]')).not.toBeNull();
});

it("D: 이름표를 누르고 끌어도 카드 선택·이동을 그대로 시작한다", async () => {
  await show([comfy]);
  await mouse(q('[aria-label="Comfy"]'), "mousedown"); await mouse(window, "mouseup");
  expect(q('.scene-card[data-id="c"]').classList.contains("sel")).toBe(true);
  await mouse(q('[aria-label="Comfy"]'), "mousedown", { clientX: 110, clientY: 140 });
  await mouse(window, "mousemove", { clientX: 210, clientY: 240, buttons: 1 });
  await act(async () => frames.splice(0).forEach(callback => callback(0))); await mouse(window, "mouseup");
  expect(q('.scene-card[data-id="c"]').classList.contains("sel")).toBe(true);
  expect(q('.scene-card[data-id="c"]').style.left).not.toBe("100px");
  expect(q(".scene-comfy-toolbar")).not.toBeNull();
});

it.each(["group", "comfy", "head"] as const)("GPU 검사 중 %s 막대는 선택을 유지한 채 숨기고 편집으로 돌아오면 다시 보인다", async target => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1");
  const cards = target === "comfy" ? [comfy] : [head];
  const groups = target === "group" ? [{ id: "g", name: "그룹", cardIds: ["h"] }] : [];
  await show(cards, groups);
  if (target === "group") { await mouse(q(".scene-group-hd"), "mousedown"); await mouse(window, "mouseup"); }
  else await pick(cards[0].id);
  expect(host.querySelector(`.scene-${target}-toolbar`)).not.toBeNull();
  fixture.probing = true; await show(cards, groups);
  expect(q(".scene-board").dataset.gpu).toBe("probing"); expect(host.querySelector(".scene-object-toolbar")).toBeNull();
  fixture.probing = false; await show(cards, groups);
  expect(host.querySelector(`.scene-${target}-toolbar`)).not.toBeNull(); expect(saved).not.toHaveBeenCalled();
});
