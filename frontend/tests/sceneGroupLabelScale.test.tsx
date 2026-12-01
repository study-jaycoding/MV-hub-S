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
// 이름 입력칸은 편집 중인 이름표에만 든다(SceneBoard 와 같다) — 여기서는 "b" 가 편집 중
function Labels({ ids, enabled = true, editing = ["b"] }: { ids: string[]; enabled?: boolean; editing?: string[] }) {
  rendered();
  const { labels, frames } = useSceneGroupLabelScale(canvasRef, source, enabled);
  return <>{ids.map(id => <div key={id}>
    <div data-frame={id} ref={element => { if (element) frames.current.set(id, element); else frames.current.delete(id); }} />
    <div data-id={id} ref={element => { if (element) labels.current.set(id, element); else labels.current.delete(id); }} style={{ height: 24 }}>{id}{editing.includes(id) && <input />}</div>
  </div>)}</>;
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
  const cases: Array<[number, string, string, string]> = [
    [.125, "translateY(-168px) scale(6)", "0", "hidden"],
    [.375, "translateY(-56px) scale(2)", "0.83", ""],
    [1, "translateY(-28px) scale(1)", "", ""],
    [1.25, "translateY(-28px) scale(1)", "", ""],
    [3, "translateY(-14px) scale(0.5)", "", ""],
  ];
  for (const [z, transform, opacity, visibility] of cases) {
    camera = { x: 0, y: 0, z }; act(() => listener(0));
    expect([label().style.transform, label().style.opacity, label().style.visibility], String(z)).toEqual([transform, opacity, visibility]);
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
    const f = groupLabelFactor(z);
    expect(label().style.transform).toBe(`translateY(${-28 * f / z}px) scale(${f / z})`);
    expect(label("b").style.transform).toBe(label().style.transform);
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
  act(() => listener(250)); expect(label().style.transform).toBe("translateY(-84px) scale(3)");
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
