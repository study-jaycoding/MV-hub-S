// Comfy 카드 '대기' → 워크플로 미니 그림 · 결과 그림 폭(Jay 11-27 '둘 다 넣기') — 실제 SceneBoard 로 본다.
// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SceneBoard } from "../src/components/scene/SceneBoard";
import type { Scene, SceneCard } from "../src/lib/scenes";
import { requestComfyInside, takeComfyInside } from "../src/lib/sceneComfyLibrary";
import type { SceneGenDataApi } from "../src/lib/useSceneGenData";
import type { Generation } from "../src/types";

const fixture = vi.hoisted(() => ({ data: null as unknown as SceneGenDataApi }));
vi.mock("../src/lib/useSceneGenData", () => ({ useSceneGenData: () => fixture.data }));

let host: HTMLDivElement;
let root: Root;
const noop = () => {};
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("requestAnimationFrame", () => 0); vi.stubGlobal("cancelAnimationFrame", noop);
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("Unexpected network"))));
  localStorage.clear(); sessionStorage.clear();
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const genData = (gens: Record<string, Generation> = {}) => ({ genData: gens, genDataRef: { current: gens }, setGenData: noop, missingIds: new Set(),
  disabledIds: new Set(), refParents: {}, colors: { begin: () => null, end: noop, isLive: () => false, currentIds: () => [], applyRecovered: () => [] } }) as unknown as SceneGenDataApi;
// 노드 셋: 그림 둘 → 영상 노드 하나(받는 쪽 없음 = 출력)
const content = JSON.stringify({
  "1": { class_type: "LoadImage", inputs: { image: "a.png" } },
  "2": { class_type: "LoadImage", inputs: { image: "b.png" } },
  "7": { class_type: "Video", inputs: { first: ["1", 0], second: ["2", 0], prompt: "글" } },
});
const comfy = (extra: Partial<SceneCard> = {}, cfg: Partial<NonNullable<SceneCard["comfyCfg"]>> = {}): SceneCard =>
  ({ id: "c", kind: "comfy", x: 0, y: 0, w: 200, h: 180, comfyCfg: { name: "test", content, ...cfg }, ...extra });
const open = async (card: SceneCard, gens?: Record<string, Generation>) => {
  fixture.data = genData(gens);
  await act(async () => { root.render(<SceneBoard scene={{ id: "m", name: "S", created_at: 0, edges: [], cards: [card] } as Scene} onChange={noop} />); });
};
const cardEl = () => host.querySelector<HTMLElement>('.scene-card[data-id="c"]')!;

const mini = () => cardEl().querySelector<SVGSVGElement>("svg.scene-comfynode-mini")!;
const rects = () => [...mini().querySelectorAll("rect")].map(rect => ({ x: Number(rect.getAttribute("x")), y: Number(rect.getAttribute("y")),
  w: Number(rect.getAttribute("width")), h: Number(rect.getAttribute("height")), out: rect.classList.contains("out") }));

it("API 있고 결과·실행·완료·실패가 없으면 '대기' 대신 고정형 미니 그림 — 노드·연결 수 그대로, 출력 노드만 크게·라임, 글자 없음", async () => {
  await open(comfy());
  expect(mini()).not.toBeNull();
  expect(mini().querySelectorAll("rect")).toHaveLength(3);
  expect(mini().querySelectorAll("path:not(.tail)")).toHaveLength(2);
  expect(mini().querySelectorAll("path.tail")).toHaveLength(1); // 출력에서 나가는 짧은 선
  const [a, b, out] = rects();
  expect([a.out, b.out, out.out]).toEqual([false, false, true]);
  expect([a.w, a.h]).toEqual([b.w, b.h]); // 같은 크기 상자
  expect(out.x).toBeGreaterThan(a.x + a.w); // 연결 순서 = 왼쪽 입력 → 오른쪽 출력
  expect(out.h).toBeGreaterThan(a.h);
  expect(mini().textContent).toBe("");
  expect(cardEl().querySelector(".scene-comfynode-status")).toBeNull();
});

it("고정형 — 안쪽 자리(insideLayout)·값 칸 수와 무관, 아무것도 안 이은 노드는 왼쪽 칸·라임 아님", async () => {
  await open(comfy());
  const before = { box: mini().getAttribute("viewBox"), rects: rects() };
  await open(comfy({}, { insideLayout: { v: 1, contentKey: "x", source: "manual", nodes: { "7": { x: 900, y: -400 } } } }));
  expect({ box: mini().getAttribute("viewBox"), rects: rects() }).toEqual(before);
  const lone = JSON.stringify({ ...JSON.parse(content), "9": { class_type: "Note", inputs: { text: "a", b: 1, c: 2, d: 3 } } });
  await open(comfy({}, { content: lone }));
  const [one, two, isolated, out] = rects(); // 칸 순서(0칸 = 1·2·9, 1칸 = 7)
  expect([one.out, two.out, isolated.out, out.out]).toEqual([false, false, false, true]);
  expect(isolated.x).toBe(one.x);
  expect([isolated.w, isolated.h]).toEqual([one.w, one.h]); // 값 칸이 많아도 같은 크기
});

it("Jay 11-27 시안 A — 생성 중이면 물결·'생성 중' 글자·상태 줄 없이 본문을 채우는 큰 로고만", async () => {
  const { setComfyRunning, comfyRunningScope } = await import("../src/lib/sceneComfyRunningStore");
  const { getAccountNamespace } = await import("../src/lib/accountScope");
  const scope = comfyRunningScope(getAccountNamespace(), "m");
  setComfyRunning(["c"], true, scope); // 앱이 실행을 시작할 때와 같은 표시
  try {
    await open(comfy());
    expect(cardEl().querySelector(".gen-wave, .gen-generating, .scene-comfynode-status")).toBeNull();
    expect(cardEl().textContent).not.toContain("생성 중");
    const box = cardEl().querySelector(".scene-comfynode-outputs.running")!;
    expect(box.querySelectorAll("img.scene-comfynode-loading-logo")).toHaveLength(1);
    expect(cardEl().querySelector("svg.scene-comfynode-mini")).toBeNull();
  } finally {
    act(() => setComfyRunning(["c"], false, scope));
  }
});

it("완료·실패·API 없음이면 미니 그림이 없고, 완료는 상태 글자도 없다(Jay 11-27 '완료되어도 밑에 글씨 나오지 않고')", async () => {
  await open(comfy({}, { status: "done" }));
  expect(cardEl().querySelector("svg.scene-comfynode-mini")).toBeNull();
  expect(cardEl().querySelector(".scene-comfynode-status")).toBeNull();
  expect(cardEl().textContent).not.toContain("완료");
  await open(comfy({}, { status: "failed", error: "x" }));
  expect(cardEl().querySelector("svg.scene-comfynode-mini")).toBeNull();
  await open(comfy({}, { content: undefined }));
  expect(cardEl().querySelector("svg.scene-comfynode-mini")).toBeNull();
});

it("Jay 11-27 — 실패는 New 카드처럼 빨간 판(⚠·실패·원인 한 줄) + '상세 정보' → 카드 밑 상세 창(원인·노드·원문·복사), 다시 누르거나 ✕·Esc 로 닫힘", async () => {
  const error = "Prompt outputs failed validation:\nLoadImage 1:\n  - Invalid image file: a.png\nUnknown 99: 없는 노드";
  await open(comfy({}, { status: "failed", error }));
  const panel = cardEl().querySelector<HTMLElement>(".scene-comfynode-fail")!;
  expect(panel.querySelector(".warn")?.textContent).toBe("⚠");
  expect(panel.querySelector(".why")?.textContent).toBe("Prompt outputs failed validation:");
  expect(cardEl().querySelector(".scene-comfynode-status, .scene-comfynode-errwrap")).toBeNull();
  const more = panel.querySelector<HTMLButtonElement>("button.more")!;
  expect(more.getAttribute("aria-expanded")).toBe("false");
  await act(async () => { more.click(); });
  const dialog = () => cardEl().querySelector<HTMLElement>('[role="dialog"][aria-label="실패 상세"]');
  expect(dialog()).not.toBeNull();
  expect(more.getAttribute("aria-expanded")).toBe("true");
  const rows = [...dialog()!.querySelectorAll(".scene-comfynode-failrow")].map(row => row.textContent);
  expect(rows).toEqual(["원인Prompt outputs failed validation:", "노드#1 LoadImage"]); // 워크플로에 없는 'Unknown 99' 는 안 보임
  expect(dialog()!.querySelector("pre.scene-comfynode-failraw")?.textContent).toBe(error);
  expect([...dialog()!.querySelectorAll("button")].map(button => button.textContent)).toContain("⧉ 원문 복사");
  await act(async () => { more.click(); });
  expect(dialog()).toBeNull();
  await act(async () => { more.click(); });
  await act(async () => { dialog()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(dialog()).toBeNull();
  await act(async () => { more.click(); });
  await act(async () => { dialog()!.querySelector<HTMLButtonElement>('[aria-label="실패 상세 닫기"]')!.click(); });
  expect(dialog()).toBeNull();
});

it("Jay 11-27 — 결과를 더블클릭하면 안으로 들어가지 않고(크게 보기는 결과 몫), 결과 밖 본문 더블클릭은 지금처럼 안으로", async () => {
  const gen = { id: "g1", status: "done", created_at: 1, prompt: "", model: "comfy", assets: [{ type: "image", file_path: "/media/a.png" }] } as unknown as Generation;
  await open(comfy({ genId: "g1", genIds: ["g1"] }), { g1: gen });
  const result = cardEl().querySelector<HTMLElement>(".scene-comfynode-genwrap > [style]")!;
  await act(async () => { result.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
  expect(host.querySelector(".comfy-inside")).toBeNull();
  await act(async () => { cardEl().querySelector<HTMLElement>(".scene-comfy-topline .scene-card-hd")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
  expect(host.querySelector(".comfy-inside")).not.toBeNull();
});

it("Jay 11-27 — 결과가 생기는 순간 본문이 넘친 만큼 카드를 늘리고(줄이지 않음), 씬을 열기만 해서는 안 늘린다", async () => {
  const px = (el: Element) => parseFloat((el as HTMLElement).style.height) || 0;
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) { return this.matches(".scene-card") ? px(this) : 0; });
  vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(function (this: Element) {
    return this.matches(".scene-comfynode-body") ? px(this.closest(".scene-card")!) - 4 : 0;
  });
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) {
    return this.matches(".scene-comfynode-body") ? (this.querySelector(".scene-comfynode-genwrap") ? 300 : 100) : 0;
  });
  const changes: SceneCard[][] = [];
  const gen = { id: "g1", status: "done", created_at: 1, prompt: "", model: "comfy", assets: [{ type: "image", file_path: "/media/a.png" }] } as unknown as Generation;
  const render = async (card: SceneCard) => {
    fixture.data = genData({ g1: gen });
    await act(async () => { root.render(<SceneBoard scene={{ id: "m", name: "S", created_at: 0, edges: [], cards: [card] } as Scene}
      onChange={(patch) => { if (patch.cards) changes.push(patch.cards); }} />); });
  };
  await render(comfy({ genId: "g1", genIds: ["g1"] })); // 이미 결과가 있는 씬을 열기만 함
  expect(changes.some(cards => cards.find(card => card.id === "c")?.h !== 180)).toBe(false);
  await act(async () => root.unmount()); root = createRoot(host);
  await render(comfy()); // 결과 없음(대기)
  await render(comfy({ genId: "g1", genIds: ["g1"] })); // 결과가 생김
  expect(changes.at(-1)?.find(card => card.id === "c")?.h).toBe(180 + (300 - 176));
});

it("결과가 대표 생성 하나면 한 겹(Jay 12-01) — 본문 여백 없이 결과 그림 폭 = 카드 폭 − 4(테두리 2×2), 안쪽 테두리는 CSS 가 뺀다", async () => {
  const gen = { id: "g1", status: "done", created_at: 1, prompt: "", model: "comfy", assets: [{ type: "image", file_path: "/media/a.png" }] } as unknown as Generation;
  await open(comfy({ genId: "g1", genIds: ["g1"] }), { g1: gen });
  expect(cardEl().querySelector("svg.scene-comfynode-mini")).toBeNull();
  expect(cardEl().querySelector(".scene-comfynode-body")!.classList.contains("full")).toBe(true);
  const node = cardEl().querySelector<HTMLElement>(".scene-comfynode-genwrap > [style]")!;
  expect(node.style.width).toBe("196px");
  // 높이도 카드 − 4 로 꽉 채운다 — 전엔 150 고정이라 카드 아래가 검게 비었다(Jay 12-01 5173). 상태 줄('대기')도 없다
  expect([node.style.height, cardEl().querySelector<HTMLElement>(".scene-comfynode-genwrap")!.style.height]).toEqual(["176px", "176px"]);
  expect(cardEl().querySelector(".scene-comfynode-status")).toBeNull();
  const css = readFileSync(new NodeURL("../src/styles/scene.css", import.meta.url), "utf8");
  expect(css).toContain(".scene-comfynode-body.full { padding: 0; }");
  expect(css).toMatch(/\.scene-comfynode-body\.full \.linb-node,\s*\.scene-comfynode-body\.full \.linb-node\.sel \{ border: 0; box-shadow: none;/);
});

it("Jay 12-01 — 생성 정보 [캔버스에서 열기] 로 만든 씬은 처음 그릴 때 그 Comfy 카드 안으로 바로 들어간다(요청은 한 번만)", async () => {
  requestComfyInside("m", "c");
  await open(comfy());
  expect(host.querySelector(".comfy-inside")).not.toBeNull();
  expect(takeComfyInside("m")).toBeNull(); // 한 번 쓰고 지움
  requestComfyInside("other-scene", "c");
  act(() => root.unmount()); root = createRoot(host);
  await open(comfy());
  expect(host.querySelector(".comfy-inside")).toBeNull(); // 다른 씬의 요청은 쓰지 않는다
  expect(takeComfyInside("other-scene")).toBe("c");
});

it("Jay 12-02 — 판이 다른 씬으로 떠 있다가 [Open in canvas] 의 새 씬으로 바뀌어도 그 카드 안으로 들어간다(씬 전환 틈에 요청을 지우지 않음)", async () => {
  fixture.data = genData();
  const board = (scene: Partial<Scene>) => act(async () => { root.render(<SceneBoard scene={{ name: "S", created_at: 0, edges: [], ...scene } as Scene} onChange={noop} />); });
  await board({ id: "a", cards: [] });
  requestComfyInside("m", "c");
  await board({ id: "m", cards: [comfy()] });
  expect(host.querySelector(".comfy-inside")).not.toBeNull();
  // 요청한 카드가 새 씬에 없으면(지워짐 등) 들어가지 않고 판에 남는다
  requestComfyInside("n", "gone");
  await board({ id: "n", cards: [comfy()] });
  expect(host.querySelector(".comfy-inside")).toBeNull();
});

it("Jay 12-02 — [Open in canvas] 로 들어간 카드는 U 로 나오면 판 가운데(배율 1)에 둔다 · 평소 들어갔다 나오면 카메라 그대로", async () => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const [width, height] = this.matches(".scene-board") ? [1000, 800] : [0, 0];
    return { x: 0, y: 0, left: 0, top: 0, width, height, right: width, bottom: height, toJSON: () => ({}) } as DOMRect;
  });
  const camera = () => host.querySelector<HTMLElement>(".scene-canvas")!.style.transform;
  const pressU = () => act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "u", code: "KeyU", bubbles: true })); });
  requestComfyInside("m", "c");
  fixture.data = genData();
  // 개발 화면(5173)과 같은 StrictMode — 처음 띄울 때 effect 가 두 번 돌아도 '나오면 가운데' 기억이 남아야 한다(묶음 리뷰 12-02 높음)
  await act(async () => { root.render(<StrictMode><SceneBoard scene={{ id: "m", name: "S", created_at: 0, edges: [], cards: [comfy()] } as Scene} onChange={noop} /></StrictMode>); });
  expect(host.querySelector(".comfy-inside")).not.toBeNull();
  await pressU();
  expect(host.querySelector(".comfy-inside")).toBeNull();
  const [x, y, zoom] = /translate[(]([-0-9.]+)px, ([-0-9.]+)px[)] scale[(]([-0-9.]+)[)]/.exec(camera())!.slice(1).map(Number);
  expect([x + 100 * zoom, y + 90 * zoom, zoom]).toEqual([500, 400, 1]); // 카드(200×180) 가운데 = 판 가운데
  const centered = camera();
  await act(async () => { cardEl().querySelector<HTMLElement>(".scene-comfy-topline .scene-card-hd")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
  expect(host.querySelector(".comfy-inside")).not.toBeNull();
  await pressU();
  expect(camera()).toBe(centered); // 평소 나오기 — 한 번만 맞추고 그 뒤로는 보던 자리 그대로
});

it("결과 배지 줌 크기(Jay 12-01) — 결과가 하나라도 있는 카드가 있으면('1' 배지 포함) 배율 줄을 쓰고, 결과가 없는 판은 카메라를 듣지 않는다", async () => {
  const badgeStyle = () => document.head.querySelector("style[data-scene-badge-scale]");
  await open(comfy());
  expect(badgeStyle()).toBeNull(); // 결과 없음 — 듣지 않음
  const gen = { id: "g1", status: "done", created_at: 1, prompt: "", model: "comfy", assets: [{ type: "image", file_path: "/media/a.png" }] } as unknown as Generation;
  await open(comfy({ genId: "g1", genIds: ["g1"] }), { g1: gen });
  expect(badgeStyle()?.textContent).toMatch(/^\[data-badge-scope="b\d+"\] \.scene-multi-badge\{--scene-badge-scale:[^}]+\}\[data-badge-scope="b\d+"\] \.scene-page-badge\{--scene-badge-scale:/); // 결과 하나 — 대표가 휴지통에 가면 '1' 배지가 될 수 있다
});

it("페이지 카드만 있어도 배율 줄을 쓴다 — 페이지 이름표도 같은 배율(Jay 12-02)", async () => {
  const badgeStyle = () => document.head.querySelector("style[data-scene-badge-scale]");
  await open({ id: "p", kind: "page", pageId: "child", x: 0, y: 0 } as SceneCard);
  expect(host.querySelector(".scene-page-badge")).not.toBeNull();
  expect(badgeStyle()?.textContent).toMatch(/^\[data-badge-scope="b\d+"\] \.scene-multi-badge\{--scene-badge-scale:[^}]+\}\[data-badge-scope="b\d+"\] \.scene-page-badge\{--scene-badge-scale:/);
});

it("결과가 있어도 실패면 한 겹이 아니다 — 실패 판이 본문 여백 안에 그대로(Jay 12-01 범위)", async () => {
  const gen = { id: "g1", status: "done", created_at: 1, prompt: "", model: "comfy", assets: [{ type: "image", file_path: "/media/a.png" }] } as unknown as Generation;
  await open(comfy({ genId: "g1", genIds: ["g1"] }, { status: "failed", error: "boom" }), { g1: gen });
  expect(cardEl().querySelector(".scene-comfynode-body")!.classList.contains("full")).toBe(false);
  expect(cardEl().querySelector<HTMLElement>(".scene-comfynode-genwrap")!.style.height).toBe(""); // 한 겹이 아니면 CSS 150 그대로
  expect(cardEl().querySelector<HTMLElement>(".scene-comfynode-genwrap > [style]")!.style.height).toBe("150px");
});
