// @vitest-environment jsdom
// 확대 뒤 다시 그리기 — 카메라 층은 will-change: transform 이라 크롬이 스크립트로 바꾼 배율에서 다시 그리지 않는다(흐림).
//  배율이 RERASTER_MS 쉬면 두 프레임만 표식을 떼었다 붙인다(docs/status/캔버스_편집모드흐림_고침_2026-12-11.md). 실제 useSceneViewport 로.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RERASTER_MS, useSceneViewport } from "../src/lib/useSceneViewport";

let api: ReturnType<typeof useSceneViewport>;
let root: Root;
let host: HTMLDivElement;
let renderTick = 0;
let frameId = 0;
const frames = new Map<number, FrameRequestCallback>();
const saveCamera = vi.fn();

function Host({ sceneId, z, shared = false }: { sceneId: string; z: number; tick?: number; shared?: boolean }) {
  api = useSceneViewport({ sceneId, camera: { z, x: 0, y: 0 }, cullingEnabled: false, sharedCamera: () => shared, onCameraChange: saveCamera });
  return <div ref={api.scrollRef}><div ref={api.gridRef} /><div ref={api.canvasRef} /></div>;
}
const canvas = () => api.canvasRef.current!;
const wc = () => canvas().style.willChange;
const wheel = (deltaY: number) =>
  act(() => { api.scrollRef.current!.dispatchEvent(new WheelEvent("wheel", { deltaY, clientX: 500, clientY: 300, bubbles: true, cancelable: true })); });
const show = (props: { sceneId: string; z: number; shared?: boolean }) => act(() => { root.render(<Host {...props} tick={(renderTick += 1)} />); });
const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
const runFrame = () => act(() => {
  const due = [...frames.values()];
  frames.clear();
  for (const cb of due) cb(0);
});

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { frames.set((frameId += 1), cb); return frameId; });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames.delete(id); });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    { x: 0, y: 0, left: 0, top: 0, width: 1000, height: 600, right: 1000, bottom: 600, toJSON: () => ({}) } as DOMRect,
  );
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  frames.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("U2 맞춤 보간·휠·내용 이동은 DOM/GPU/입력에 같은 표시 카메라를 공급한다", async () => {
  await show({ sceneId: "s", z: .5, shared: true });
  const notifications: number[] = [];
  const off = api.cameraSource.subscribe(ms => notifications.push(ms));
  await act(() => api.frameRects([{ x: 1000, y: 500, w: 200, h: 100 }], 1));
  const goal = api.getCamera();
  expect(api.cameraSource.getSnapshot()).toEqual({ x: 0, y: 0, z: .5 });
  await wait(125); await runFrame();
  const shown = api.cameraSource.getSnapshot();
  expect(shown).not.toEqual(goal); expect(shown.z).toBeCloseTo(.75);
  expect(canvas().style.transform).toBe(`translate(${shown.x}px, ${shown.y}px) scale(${shown.z})`);
  expect(api.toCanvas(300, 200)).toEqual({ x: (300 - shown.x) / shown.z, y: (200 - shown.y) / shown.z });
  const grid = api.gridRef.current!.style.transform;
  await act(() => api.contentOffset.set(110, 66));
  expect(canvas().style.translate).toBe(`${110 * shown.z}px ${66 * shown.z}px`);
  expect(api.gridRef.current!.style.transform).toBe(grid);
  await wheel(-100);
  const after = api.cameraSource.getSnapshot();
  expect(after.z).toBeCloseTo(goal.z * 1.1);
  await wait(300); await runFrame();
  expect(api.cameraSource.getSnapshot()).toEqual(after);
  expect(notifications.every(ms => ms <= 0)).toBe(true);
  off();
});

it.each(["pan", "scroll", "navigate"])("U2 맞춤 보간 중 %s 입력은 표시 배율에서 이어지고 옛 보간이 덮지 않는다", async kind => {
  await show({ sceneId: "s", z: .5, shared: true });
  await act(() => api.frameRects([{ x: 1000, y: 500, w: 200, h: 100 }], 1));
  await wait(125); await runFrame();
  const shown = api.cameraSource.getSnapshot();
  if (kind === "pan") {
    let move!: (event: MouseEvent) => void, up!: (event: MouseEvent) => void;
    await act(() => { api.beginPan({ button: 1, clientX: 100, clientY: 100, preventDefault() {} }, (m, u) => { move = m; up = u; });
      move(new MouseEvent("mousemove", { clientX: 120, clientY: 110 })); up(new MouseEvent("mouseup")); });
    expect(api.cameraSource.getSnapshot()).toEqual({ x: shown.x + 20, y: shown.y + 10, z: shown.z });
  } else if (kind === "scroll") {
    await act(() => { api.scrollRef.current!.scrollLeft = 30; api.scrollRef.current!.scrollTop = 20; api.scrollRef.current!.dispatchEvent(new Event("scroll")); });
    expect(api.cameraSource.getSnapshot()).toEqual({ x: shown.x - 30, y: shown.y - 20, z: shown.z });
  } else {
    await act(() => api.navigateTo(0, 0, false));
    expect(api.cameraSource.getSnapshot()).toEqual({ x: 500, y: 300, z: shown.z });
  }
  const after = api.cameraSource.getSnapshot();
  await wait(300); await runFrame();
  expect(api.cameraSource.getSnapshot()).toEqual(after);
});

it.each(["wheel", "step"])("U3 %s zoom uses the fit target instead of a displayed value landing on it", async kind => {
  await show({ sceneId: "s", z: 1 / 1.1, shared: true });
  await act(() => api.frameRects([{ x: 1000, y: 500, w: 200, h: 100 }], 1));
  expect(api.getCamera().z).toBe(1);
  if (kind === "wheel") await wheel(-100);
  else await act(() => api.stepZoom(1));
  const after = api.cameraSource.getSnapshot();
  expect(after.z).toBe(1.1);
  await wait(300); await runFrame();
  expect(api.cameraSource.getSnapshot()).toEqual(after);
});

it.each(["wheel", "step+", "step-"])("U3 measured %s during fit matches the DOM camera and zoom anchor", async kind => {
  const results = [];
  for (const shared of [false, true]) {
    await show({ sceneId: `target-${shared}`, z: .796443, shared });
    saveCamera.mockClear();
    await wheel(480);
    await act(() => api.frameRects([{ x: 198, y: 176, w: 800, h: 400 }], .796443));
    await wait(16); await runFrame(); await wait(16); await runFrame();
    const goal = api.getCamera();
    const point = { x: 289, y: 249.5 };
    if (kind === "wheel") await act(() => api.scrollRef.current!.dispatchEvent(new WheelEvent("wheel", { deltaY: -240, clientX: point.x, clientY: point.y, bubbles: true, cancelable: true })));
    else await act(() => api.stepZoom(kind === "step+" ? 1 : -1));
    const next = api.getCamera(), center = kind === "wheel" ? point : { x: 500, y: 300 };
    expect((center.x - next.x) / next.z).toBeCloseTo((center.x - goal.x) / goal.z);
    expect((center.y - next.y) / next.z).toBeCloseTo((center.y - goal.y) / goal.z);
    await wait(1500); await runFrame(); results.push(api.getCamera());
    expect(saveCamera).toHaveBeenCalledTimes(1);
    expect(saveCamera).toHaveBeenLastCalledWith(next, `target-${shared}`);
    expect(api.cameraSource.getSnapshot()).toEqual(next);
  }
  expect(results[1]).toEqual(results[0]);
  expect(results[1].z).toBeCloseTo(kind === "step-" ? .796443 / 1.1 : .796443 * 1.1);
});

it("U2 measured fit glide keeps relative movement independent of the displayed camera", async () => {
  await show({ sceneId: "s", z: .825, shared: true });
  await act(() => api.frameRects([{ x: 1000, y: 500, w: 200, h: 100 }], .75));
  await wait(32); await runFrame();
  const start = api.toMoveCanvas(289, 249.5), display = api.cameraSource.getSnapshot();
  for (let i = 1; i <= 8; i++) { await wait(16); await runFrame(); }
  const end = api.toMoveCanvas(339, 249.5);
  expect(end.x - start.x).toBeCloseTo(50 / .75); expect(end.y - start.y).toBe(0);
  expect(api.cameraSource.getSnapshot()).not.toEqual(display);
  expect(api.toCanvas(339, 249.5)).not.toEqual(end);
});

it("배율이 쉬면 두 프레임만 will-change 를 떼었다 붙이고, 처음 연 배율은 건드리지 않는다", async () => {
  await show({ sceneId: "s", z: 0.5 });
  await wait(RERASTER_MS * 3);
  expect(wc()).toBe(""); // 연 배율 그대로 — 다시 그릴 것 없음
  await wheel(-100);
  await wait(RERASTER_MS - 1);
  expect(wc()).toBe("");
  await wait(1);
  expect(wc()).toBe("auto");
  await runFrame();
  expect(wc()).toBe("auto");
  await runFrame();
  expect(wc()).toBe(""); // 스타일시트의 will-change: transform 으로 돌아간다
  await wait(RERASTER_MS * 3);
  expect(wc()).toBe(""); // 같은 배율 — 다시 하지 않는다
});

it("줌을 이어 가면 예약이 밀리고, 같은 배율로 다시 그려지기만 하면 예약이 늘지 않는다", async () => {
  await show({ sceneId: "s", z: 0.5 });
  await wheel(-100);
  await wait(RERASTER_MS - 50);
  await wheel(-100); // 이어서 확대
  await wait(RERASTER_MS - 50);
  expect(wc()).toBe(""); // 마지막 휠부터 다시 센다
  await wait(50);
  expect(wc()).toBe("auto");
  await runFrame();
  await runFrame();

  await wheel(100); // 축소도 다시 그린다
  await wait(RERASTER_MS - 50);
  await show({ sceneId: "s", z: 0.5 }); // 같은 씬·같은 카메라 — 보드만 다시 그려진다(applyTransform 이 다시 돈다)
  await wait(50);
  expect(wc()).toBe("auto"); // 다시 그리기가 예약을 새로 세지 않았다
});

it("화면 맞춤 미끄러짐·카드 전부 끌기 중이면 끝난 뒤로 미룬다", async () => {
  await show({ sceneId: "s", z: 0.5 });
  await act(async () => api.frameRects([{ x: 0, y: 0, w: 100, h: 100 }], 1)); // 250ms 미끄러짐(전환 정리 300ms)
  expect(api.zoomRef.current).not.toBe(0.5);
  await wait(RERASTER_MS);
  expect(wc()).toBe(""); // 미끄러지는 중
  await wait(RERASTER_MS);
  expect(wc()).toBe("auto"); // 전환이 끝난 뒤 다음 예약에서
  await runFrame();
  await runFrame();

  canvas().setAttribute("data-layer-move", ""); // 카드 전부 끌기의 빠른 길(useSceneCardMove)
  await wheel(-100);
  await wait(RERASTER_MS * 2);
  expect(wc()).toBe("");
  canvas().removeAttribute("data-layer-move");
  await wait(RERASTER_MS);
  expect(wc()).toBe("auto");
});

it("왕복 줌(키움 → 원래 배율 → 다시 키움)도 마지막 입력부터 쉼을 다시 센다", async () => {
  await show({ sceneId: "s", z: 0.5 });
  await wheel(-100);
  await wait(150);
  await wheel(100); // 다시 그린 배율(0.5)로 돌아옴
  await wait(40);
  await wheel(-100); // 다시 키움
  await wait(RERASTER_MS - 1);
  expect(wc()).toBe(""); // 처음 예약(0ms)이 마지막 입력 10ms 뒤에 돌지 않는다
  await wait(1);
  expect(wc()).toBe("auto");
});

it("표식을 뗀 두 프레임 사이에 배율이 바뀌면 다시 그린 것으로 치지 않고 쉰 뒤 한 번 더 한다", async () => {
  await show({ sceneId: "s", z: 0.5 });
  await wheel(-100); // 0.55
  await wait(RERASTER_MS);
  expect(wc()).toBe("auto");
  await runFrame();
  await wheel(100); // 뗀 사이에 0.5 로
  await runFrame();
  expect(wc()).toBe(""); // 표식은 되돌린다
  await wait(RERASTER_MS - 1);
  expect(wc()).toBe("");
  await wait(1);
  expect(wc()).toBe("auto"); // 0.5 로 다 그렸는지 모른다 — 한 번 더
  await runFrame();
  await runFrame();
  await wait(RERASTER_MS * 2);
  expect(wc()).toBe(""); // 이번엔 도중 변경 없음 — 끝

  await wheel(-100); // 0.55
  await wait(RERASTER_MS);
  await runFrame();
  await wheel(100); // 뗀 사이에 0.5 로 갔다가
  await wheel(-100); // 되돌리기 전에 0.55 로 돌아옴(뗄 때와 같은 배율)
  await runFrame();
  await wait(RERASTER_MS);
  expect(wc()).toBe("auto"); // 배율이 같아 보여도 도중에 바뀌었으니 한 번 더
});

it("뗀 사이 처음 배율로 돌아가 예약이 두 번째 프레임보다 먼저 돌아도 다시 하기를 잃지 않는다", async () => {
  await show({ sceneId: "s", z: 0.5 }); // 층은 0.5 로 그려져 있다
  await wheel(-100); // 0.55
  await wait(RERASTER_MS);
  expect(wc()).toBe("auto");
  await runFrame(); // 첫 프레임
  await wheel(100); // 0.5 로 — 예약이 걸린다
  await wait(RERASTER_MS); // 프레임이 밀려 예약이 먼저 돈다: 0.5 = 마지막으로 그린 배율이라 그냥 끝
  await runFrame(); // 표식을 되돌림 — 도중에 바뀌었으니 다시 건다
  expect(wc()).toBe("");
  await wait(RERASTER_MS);
  expect(wc()).toBe("auto");
});

it("예약이 걸린 채 씬을 바꾸면 새 씬의 배율로 판단하고, 프레임 도중 언마운트하면 프레임을 남기지 않는다", async () => {
  await show({ sceneId: "a", z: 0.5 });
  await wheel(-100);
  await wait(100);
  await show({ sceneId: "b", z: 0.8 }); // 새 씬의 카메라
  await wait(RERASTER_MS);
  expect(wc()).toBe("auto");
  await runFrame();
  await runFrame();

  await show({ sceneId: "c", z: 0.8 }); // 같은 배율의 씬 — 층은 이미 그 배율로 그려져 있다
  await wait(RERASTER_MS * 2);
  expect(wc()).toBe("");

  await wheel(-100);
  await wait(RERASTER_MS);
  expect(wc()).toBe("auto");
  act(() => root.unmount());
  expect(frames.size).toBe(0);
  root = createRoot(host);
});

it("언마운트하면 예약을 남기지 않는다", async () => {
  await show({ sceneId: "s", z: 0.5 });
  await wheel(-100);
  const before = vi.getTimerCount();
  expect(before).toBeGreaterThan(0);
  act(() => root.unmount());
  expect(vi.getTimerCount()).toBeLessThan(before);
  root = createRoot(host);
});
