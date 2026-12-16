// @vitest-environment jsdom
// 캔버스 로딩 화면(D-1)·GPU 준비 알약 — Jay 12-16 시안 D.
//  기록: docs/status/캔버스_GPU준비_로딩표시_2026-12-16.md
//  · 숫자 = 화면에 보이는 카드 중 구워진 수 · 같은 값은 알리지 않음 · 0.3초 안에 끝나면 안 띄움
//  · probing 은 막대 가득·숫자 없음 · 로딩 화면은 글자 없이 로고+막대(글자는 읽기 도구용)
import { existsSync } from "node:fs";
import { URL as NodeURL } from "node:url"; // jsdom 의 URL 은 파일 경로로 안 읽힌다
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { countPrepared, createGpuPrepStore } from "../src/features/canvas/gpu/gpuPrepProgress";
import { GpuPrepPill, GPU_PREP_SHOW_DELAY_MS } from "../src/components/scene/GpuPrepPill";
import { CanvasLoading } from "../src/components/scene/CanvasLoading";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it("보이는 카드 중 구워진 것만 센다", () => {
  const requests = [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "off" }];
  const baked = new Set(["a", "off"]);
  expect(countPrepared(requests, new Set(["a", "b", "c"]), id => baked.has(id))).toEqual([1, 3]);
  expect(countPrepared(requests, new Set(), id => baked.has(id))).toEqual([0, 0]);
});

it("저장소는 값이 바뀔 때만 알린다", () => {
  const store = createGpuPrepStore();
  const heard = vi.fn();
  const off = store.subscribe(heard);
  store.set(1, 0, 10);
  store.set(1, 0, 10);
  store.set(1, 4, 10);
  expect(heard).toHaveBeenCalledTimes(2);
  expect(store.get()).toEqual({ token: 1, done: 4, total: 10 });
  off();
  store.set(2, 0, 10);
  expect(heard).toHaveBeenCalledTimes(2);
});

const pill = () => host.querySelector<HTMLElement>(".scene-gpu-prep");
const bar = () => pill()!.querySelector<HTMLElement>(".scene-gpu-prep-bar")!.style.transform;

it("알약은 0.3초 뒤에 뜨고, 숫자와 막대가 진행을 따른다", () => {
  const store = createGpuPrepStore();
  act(() => root.render(<GpuPrepPill store={store} token={7} probing={false} />));
  act(() => { store.set(7, 120, 357); });
  expect(pill()).toBeNull();
  act(() => { vi.advanceTimersByTime(GPU_PREP_SHOW_DELAY_MS); });
  expect(pill()!.textContent).toBe("GPU 준비 중120/357");
  expect(bar()).toBe(`scaleX(${120 / 357})`);
  act(() => { store.set(7, 357, 357); });
  expect(bar()).toBe("scaleX(1)");
});

it("0.3초 안에 끝나면(알약이 빠지면) 한 번도 안 뜬다", () => {
  const store = createGpuPrepStore();
  act(() => root.render(<GpuPrepPill store={store} token={1} probing={false} />));
  act(() => { vi.advanceTimersByTime(GPU_PREP_SHOW_DELAY_MS - 50); });
  act(() => root.render(<></>));
  act(() => { vi.advanceTimersByTime(500); });
  expect(pill()).toBeNull();
});

it("다른 준비 차례의 숫자는 쓰지 않고, probing 은 막대 가득·숫자 없음", () => {
  const store = createGpuPrepStore();
  store.set(3, 50, 100); // 앞 차례 값
  act(() => root.render(<GpuPrepPill store={store} token={4} probing={false} />));
  act(() => { vi.advanceTimersByTime(GPU_PREP_SHOW_DELAY_MS); });
  expect(pill()!.textContent).toBe("GPU 준비 중");
  expect(bar()).toBe("scaleX(0)");
  act(() => root.render(<GpuPrepPill store={store} token={4} probing />));
  expect(pill()!.textContent).toBe("GPU 준비 중");
  expect(bar()).toBe("scaleX(1)");
});

it("로딩 화면은 로고+막대이고 글자는 읽기 도구용으로만 남는다", () => {
  act(() => root.render(<CanvasLoading label="캔버스를 불러오는 중" />));
  const status = host.querySelector<HTMLElement>('[role="status"]')!;
  expect(status.textContent).toBe("캔버스를 불러오는 중");
  expect(status.querySelector(".canvas-loading-label")).not.toBeNull();
  const logo = status.querySelector<HTMLImageElement>("img.canvas-loading-logo")!;
  expect(logo.getAttribute("alt")).toBe("");
  const file = logo.getAttribute("src")!.split("/").pop()!;
  expect(existsSync(new NodeURL(`../public/${file}`, import.meta.url))).toBe(true);
  expect(status.querySelector(".canvas-loading-track > i")).not.toBeNull();
});
