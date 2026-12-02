// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { groupLabelFactor, groupLabelOpacity, useSceneGroupLabelScale } from "../src/lib/useSceneGroupLabelScale";
import type { SceneCamera } from "../src/lib/sceneViewport";

let root: Root, host: HTMLDivElement, canvas: HTMLDivElement;
let camera: SceneCamera, listener: (ms: number) => void, frames: FrameRequestCallback[], time: number;
const off = vi.fn(), rendered = vi.fn();
const source = { getSnapshot: () => camera, subscribe: (next: typeof listener) => { listener = next; return off; } };
let canvasRef: { current: HTMLDivElement };
type Box = { x: number; y: number; w: number; h: number };
// 이름 입력칸은 편집 중인 이름표에만 든다(SceneBoard 와 같다) — 여기서는 "b" 가 편집 중. pos = 그룹 상자(SceneBoard 처럼 틀·이름표 style left/top 이고
//  훅에도 렌더 값으로 넘긴다 — SceneBoard groupLabelBoxes·editingGroupId)
function Labels({ ids, enabled = true, editing = ["b"], pos = {}, whole = false }: { ids: string[]; enabled?: boolean; editing?: string[]; pos?: Record<string, Box>; whole?: boolean }) {
  rendered();
  const { labels, frames } = useSceneGroupLabelScale(canvasRef, source, enabled, whole, new Map(Object.entries(pos)), editing[0] ?? null);
  return <>{ids.map(id => <div key={id}>
    <div data-frame={id} ref={element => { if (element) frames.current.set(id, element); else frames.current.delete(id); }}
      style={pos[id] && { left: pos[id].x, top: pos[id].y, width: pos[id].w, height: pos[id].h }} />
    <div data-id={id} ref={element => { if (element) labels.current.set(id, element); else labels.current.delete(id); }}
      style={{ height: 24, ...(pos[id] && { left: pos[id].x, top: pos[id].y }) }}>{id}{editing.includes(id) && <input />}</div>
  </div>)}</>;
}
// 보드 크기 알림 — jsdom 엔 ResizeObserver 가 없다(없으면 훅은 전부 쓴다 = 옛 동작)
function stubBoard() {
  let resize: ResizeObserverCallback = () => {};
  const observe = vi.fn(), disconnect = vi.fn();
  vi.stubGlobal("ResizeObserver", class { constructor(callback: ResizeObserverCallback) { resize = callback; } observe = observe; disconnect = disconnect; });
  const board = (width: number, height: number) => act(() => resize([{ contentRect: { width, height } } as ResizeObserverEntry], {} as ResizeObserver));
  return { board, observe, disconnect };
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  camera = { x: 0, y: 0, z: 1 }; frames = []; time = 1000; off.mockClear(); rendered.mockClear();
  vi.spyOn(performance, "now").mockImplementation(() => time);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames[id - 1] = () => {}; });
  host = document.createElement("div"); canvas = document.createElement("div"); host.append(canvas); document.body.append(host);
  canvasRef = { current: canvas }; root = createRoot(canvas);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const draw = (ids = ["a", "b"]) => act(() => root.render(<Labels ids={ids} enabled={ids.length > 0} />));
const label = (id = "a") => canvas.querySelector<HTMLElement>(`[data-id="${id}"]`)!;
const group = (id = "a") => canvas.querySelector<HTMLElement>(`[data-frame="${id}"]`)!;
const edgeHalf = (id = "a") => parseFloat(group(id).style.getPropertyValue("--scene-group-edge-half"));

it("Jay 12-01 — 이름표 화면 배율 = 줌을 따라 0.75~1.5 로 묶음(가운데는 캔버스와 같이), 0.4 아래로 흐려지다 0.25 이하 숨김", () => {
  draw();
  // [줌, 편집 중 이름표 변형, a 의 변형, 투명도, 숨김] — 숨는 이름표(반올림 0)엔 변형을 쓰지 않아 a 는 처음(100%) 값 그대로다(12-02 휠 비용)
  const cases: Array<[number, string, string, string, string]> = [
    [.125, "translateY(-168px) scale(6)", "translateY(-28px) scale(1)", "0", "hidden"],
    [.375, "translateY(-56px) scale(2)", "translateY(-56px) scale(2)", "0.83", ""],
    [1, "translateY(-28px) scale(1)", "translateY(-28px) scale(1)", "", ""],
    [1.25, "translateY(-28px) scale(1)", "translateY(-28px) scale(1)", "", ""],
    [3, "translateY(-14px) scale(0.5)", "translateY(-14px) scale(0.5)", "", ""],
  ];
  for (const [z, transform, shown, opacity, visibility] of cases) {
    camera = { x: 0, y: 0, z }; act(() => listener(0));
    expect([label().style.transform, label().style.opacity, label().style.visibility], String(z)).toEqual([shown, opacity, visibility]);
    // 이름 편집 중인 이름표는 멀리서도 다 보인다(입력칸이 숨지 않게 — Codex 리뷰)
    expect([label("b").style.transform, label("b").style.opacity, label("b").style.visibility], `b ${z}`).toEqual([transform, "", ""]);
  }
  // 반올림해 0 이면 숨김(투명한데 눌리는 구간 없음 — Codex 리뷰 낮음)
  camera = { x: 0, y: 0, z: .2505 }; act(() => listener(0)); expect([label().style.opacity, label().style.visibility]).toEqual(["0", "hidden"]);
  // 편집이 끝나면(입력칸 빠짐) 다음 그리기에서 다시 맞춘다
  act(() => root.render(<Labels ids={["a", "b"]} editing={[]} />)); expect(label("b").style.visibility).toBe("hidden");
  expect(groupLabelFactor(.5)).toBe(.75); expect(groupLabelFactor(2)).toBe(1.5); expect(groupLabelOpacity(.4)).toBe(1);
});

it("25%·100%·250%에도 입력칸·테두리 띠는 그대로이고 팬·같은 줌은 DOM 쓰기·React 렌더가 없다", () => {
  draw();
  const writes = vi.spyOn(label().style, "transform", "set");
  const edgeWrites = vi.spyOn(group().style, "setProperty");
  for (const z of [.25, .45, 1, 2.5]) {
    camera = { x: 10, y: 20, z }; act(() => listener(0));
    const f = groupLabelFactor(z), expected = `translateY(${-28 * f / z}px) scale(${f / z})`;
    // 25% 는 숨는 배율 — 숨은 a 엔 변형을 쓰지 않고 편집 중인 b 만 맞춘다
    if (z > .25) expect(label().style.transform).toBe(expected); else expect(label().style.visibility).toBe("hidden");
    expect(label("b").style.transform).toBe(expected);
    expect(label("b").querySelector("input")).not.toBeNull();
    expect(edgeHalf() * z).toBeCloseTo(12); expect(edgeHalf("b") * 2 * z).toBeCloseTo(24);
    writes.mockClear(); edgeWrites.mockClear(); camera = { x: 200, y: -300, z }; act(() => listener(0)); act(() => listener(-1));
    expect(writes).not.toHaveBeenCalled(); expect(edgeWrites).not.toHaveBeenCalled();
  }
  expect(rendered).toHaveBeenCalledTimes(1); expect(host.style.cssText).toBe(""); expect(canvas.style.cssText).toBe("");
});

it("카메라가 그대로여도 새 이름표만 보정하고 기존 이름표에는 다시 쓰지 않는다", () => {
  camera.z = .25; draw(["a"]);
  const writes = vi.spyOn(label().style, "transform", "set"), edgeWrites = vi.spyOn(group().style, "setProperty"); draw(["a", "b"]);
  expect(writes).not.toHaveBeenCalled(); expect(label("b").style.transform).toBe("translateY(-84px) scale(3)");
  expect(edgeWrites).not.toHaveBeenCalled(); expect(edgeHalf("b")).toBe(48);
});

it("그룹이 없는 판에는 카메라 구독을 붙이지 않고 마지막 그룹을 지우면 구독을 닫는다", () => {
  const subscribe = vi.spyOn(source, "subscribe"); draw([]); expect(subscribe).not.toHaveBeenCalled();
  draw(["a"]); expect(subscribe).toHaveBeenCalledTimes(1); draw([]); expect(off).toHaveBeenCalledTimes(1);
});

it("화면 맞춤 250ms 동안 목표 대신 실제 CSS 배율을 따르고 해제 때 구독·프레임을 닫는다", () => {
  draw(); camera.z = 2.5; canvas.style.transform = "matrix(0.25, 0, 0, 0.25, 10, 20)";
  act(() => listener(250)); expect(label("b").style.transform).toBe("translateY(-84px) scale(3)"); // 25% = 숨는 배율이라 편집 중인 b 로 본다
  expect(edgeHalf()).toBe(48);
  time += 100; canvas.style.transform = "matrix(0.5, 0, 0, 0.5, 30, 40)";
  act(() => frames.splice(0).forEach(callback => callback(time))); expect(label().style.transform).toBe("translateY(-42px) scale(1.5)");
  expect(edgeHalf()).toBe(24);
  time += 200; act(() => frames.splice(0).forEach(callback => callback(time)));
  expect(label().style.transform).toBe(`translateY(${-28 * 1.5 / 2.5}px) scale(${1.5 / 2.5})`); expect(rendered).toHaveBeenCalledTimes(1);
  expect(edgeHalf()).toBe(4.8);
  act(() => listener(250));
  act(() => root.render(null)); expect(off).toHaveBeenCalledTimes(1);
  act(() => frames.splice(0).forEach(callback => callback(time)));
  act(() => root.render(<Labels ids={["new"]} />));
  expect(label("new").style.transform).toBe(`translateY(${-28 * 1.5 / 2.5}px) scale(${1.5 / 2.5})`);
});

it("12-02 — 화면(사방 반 화면 여유) 밖 이름표·틀은 줌에 쓰지 않고, 팬·보드 크기로 들어오면 그 알림에서 맞춘다", () => {
  const { board, observe, disconnect } = stubBoard();
  const pos: Record<string, Box> = {
    a: { x: 100, y: 100, w: 400, h: 200 }, far: { x: 5000, y: 100, w: 400, h: 200 }, east: { x: 7000, y: 100, w: 400, h: 200 },
    west: { x: -100000, y: 100, w: 400, h: 200 }, edit: { x: 20000, y: 100, w: 400, h: 200 },
  };
  act(() => root.render(<Labels ids={Object.keys(pos)} editing={["edit"]} pos={pos} />));
  expect(observe).toHaveBeenCalledWith(host);
  board(1000, 500); // 100% — 보이는 세계 x 0~1000, 여유 포함 -500~1500
  const farWrites = vi.spyOn(label("far").style, "transform", "set"), farEdges = vi.spyOn(group("far").style, "setProperty");
  camera = { x: 0, y: 0, z: 2 }; act(() => listener(0));
  const at2 = "translateY(-21px) scale(0.75)";
  expect(label("a").style.transform).toBe(at2); expect(edgeHalf("a")).toBe(6);
  // 오른쪽 멀리(5000) — 옛 값 그대로
  expect(farWrites).not.toHaveBeenCalled(); expect(farEdges).not.toHaveBeenCalled();
  expect(label("far").style.transform).toBe("translateY(-28px) scale(1)"); expect(edgeHalf("far")).toBe(12);
  // 이름표는 왼쪽으로는 빼지 않는다(폭 상한 없음) · 편집 중은 어디 있든 맞춘다
  expect(label("west").style.transform).toBe(at2); expect(label("edit").style.transform).toBe(at2);
  // 팬으로 5000 이 화면에 들어오면 그 알림 안에서 맞춘다
  camera = { x: 100 - 5000 * 2, y: 0, z: 2 }; act(() => listener(0));
  expect(label("far").style.transform).toBe(at2); expect(edgeHalf("far")).toBe(6);
  // 400% — 보이는 x 4975~5225(여유 4850~5350): 왼쪽 밖 틀 'a' 는 옛 띠, 이름표 'a' 는 맞춤, 오른쪽 밖 'east' 는 옛 값
  const aEdges = vi.spyOn(group("a").style, "setProperty");
  camera = { x: 100 - 5000 * 4, y: 0, z: 4 }; act(() => listener(0));
  const at4 = "translateY(-10.5px) scale(0.375)";
  expect(label("far").style.transform).toBe(at4); expect(label("a").style.transform).toBe(at4);
  expect(aEdges).not.toHaveBeenCalled(); expect(edgeHalf("a")).toBe(6); expect(label("east").style.transform).toBe("translateY(-28px) scale(1)");
  // 보드가 넓어지면(창 크기) 들어온 것을 맞춘다
  board(10000, 500); expect(label("east").style.transform).toBe(at4); expect(edgeHalf("east")).toBe(3);
  act(() => root.render(null)); expect(disconnect).toHaveBeenCalledTimes(1);
});

it("12-02 — 위아래 범위는 지금 크기와 마지막으로 쓴 크기 중 큰 쪽으로 본다(옛 크기로 남은 이름표가 화면에 걸치지 않게)", () => {
  const { board } = stubBoard();
  camera = { x: 0, y: 0, z: .375 }; // 이름표 위쪽 키 28·0.75/0.375 = 56
  const pos: Record<string, Box> = { near: { x: 100, y: 230, w: 100, h: 100 }, away: { x: 100, y: 260, w: 100, h: 100 } };
  act(() => root.render(<Labels ids={Object.keys(pos)} editing={[]} pos={pos} />));
  board(1000, 500);
  // 400% — 아래 끝(여유 포함) 500/4 + 62.5 = 187.5, 지금 키 10.5: near 는 지금 키로는 밖(219.5)이나 옛 키로 걸쳐(174) 맞춘다
  camera = { x: 0, y: 0, z: 4 }; act(() => listener(0));
  expect(label("near").style.transform).toBe("translateY(-10.5px) scale(0.375)");
  expect(label("away").style.transform).toBe("translateY(-56px) scale(2)");
});

it("12-02 — 화면 맞춤 전환 중 범위는 목표가 아니라 지금 그려진 x·y·z(CSS 행렬)로 보고, 끝나면 목표로 맞춘다", () => {
  const { board } = stubBoard();
  act(() => root.render(<Labels ids={["far"]} editing={[]} pos={{ far: { x: 5000, y: 100, w: 400, h: 200 } }} />)); board(1000, 500);
  camera = { x: 100 - 5000 * 2, y: 0, z: 2 }; canvas.style.transform = "matrix(2, 0, 0, 2, 0, 0)"; // 목표엔 보이나 아직 그려진 화면엔 없다
  act(() => listener(250)); expect(label("far").style.transform).toBe("translateY(-28px) scale(1)");
  time += 300; act(() => frames.splice(0).forEach(callback => callback(time)));
  expect(label("far").style.transform).toBe("translateY(-21px) scale(0.75)");
});

it("12-02 — 휠(카메라 알림)마다 이름표 DOM 을 읽지 않는다(querySelector 0) · 상자가 바뀐 렌더에선 새 위치로 판정", () => {
  const { board } = stubBoard();
  const pos: Record<string, Box> = { a: { x: 100, y: 100, w: 400, h: 200 }, far: { x: 5000, y: 100, w: 400, h: 200 } };
  act(() => root.render(<Labels ids={Object.keys(pos)} editing={[]} pos={pos} />)); board(1000, 500);
  const queries = vi.spyOn(Element.prototype, "querySelector");
  for (const z of [.1, .2, .3, .5, 1, 2]) { camera = { x: 0, y: 0, z }; act(() => listener(0)); }
  expect(queries).not.toHaveBeenCalled(); // 이름표 160개 × 휠마다 하던 편집칸 찾기가 4배 2,000장 휠 프레임을 문턱 위로 밀었다(프로파일)
  queries.mockRestore();
  expect(label("a").style.transform).toBe("translateY(-21px) scale(0.75)");
  expect(label("far").style.transform).not.toBe("translateY(-21px) scale(0.75)"); // 200% 에선 화면 밖
  const moved = { ...pos, far: { x: 200, y: 100, w: 400, h: 200 } }; // 그룹을 화면 안으로 옮긴 렌더
  act(() => root.render(<Labels ids={Object.keys(moved)} editing={[]} pos={moved} />));
  expect(label("far").style.transform).toBe("translateY(-21px) scale(0.75)");
});

it("12-02 — 팬(카메라 알림)에선 이름표·틀의 스타일 값을 읽지 않고 기억과 견준다(Codex 리뷰 — querySelector 만 보던 단언 보강)", () => {
  const { board } = stubBoard();
  const pos: Record<string, Box> = { a: { x: 100, y: 100, w: 400, h: 200 }, b: { x: 900, y: 300, w: 400, h: 200 } };
  act(() => root.render(<Labels ids={Object.keys(pos)} editing={[]} pos={pos} />)); board(10000, 10000); // 모두 늘 범위 안
  camera = { x: 0, y: 0, z: 2 }; act(() => listener(0)); // 여기서 맞춘다(쓰기)
  const proto = Object.getPrototypeOf(label().style) as object;
  const getters = ["transform", "opacity", "visibility"].filter(key => typeof Object.getOwnPropertyDescriptor(proto, key)?.get === "function")
    .map(key => vi.spyOn(proto as Record<string, string>, key, "get"));
  expect(getters.length).toBeGreaterThan(0); // 이 환경에서 엿볼 수 있음을 먼저 확인(헛통과 막기)
  const values = vi.spyOn(proto as CSSStyleDeclaration, "getPropertyValue");
  for (const x of [10, 50, 120]) { camera = { x, y: 5, z: 2 }; act(() => listener(0)); }
  for (const spy of getters) expect(spy).not.toHaveBeenCalled();
  expect(values).not.toHaveBeenCalled();
});

it("12-02 — whole(보드 전부 끌기: 층만 밀려 렌더·카메라 알림 없이 화면 밖 그룹이 들어옴) 동안은 범위를 따지지 않고 전부 맞춘다", () => {
  const { board } = stubBoard();
  const pos: Record<string, Box> = { a: { x: 100, y: 100, w: 400, h: 200 }, far: { x: 5000, y: 100, w: 400, h: 200 } };
  const show = (whole: boolean) => act(() => root.render(<Labels ids={Object.keys(pos)} editing={[]} pos={pos} whole={whole} />));
  show(false); board(1000, 500);
  camera = { x: 0, y: 0, z: 2 }; act(() => listener(0));
  expect(label("far").style.transform).toBe("translateY(-28px) scale(1)"); expect(edgeHalf("far")).toBe(12);
  // 끌기가 시작되는 렌더에서 전부 맞춘다
  show(true);
  expect(label("far").style.transform).toBe("translateY(-21px) scale(0.75)"); expect(edgeHalf("far")).toBe(6);
  // 끄는 중 줌(카메라 알림)도 전부
  camera = { x: 0, y: 0, z: 4 }; act(() => listener(0));
  expect(label("far").style.transform).toBe("translateY(-10.5px) scale(0.375)"); expect(edgeHalf("far")).toBe(3);
  // 놓으면 다시 화면 안 것만
  show(false); camera = { x: 0, y: 0, z: 1 }; act(() => listener(0));
  expect(label("far").style.transform).toBe("translateY(-10.5px) scale(0.375)"); expect(label("a").style.transform).toBe("translateY(-28px) scale(1)");
});
