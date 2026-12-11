// @vitest-environment jsdom
// 미디어 비교 새 디자인(Jay 2026-12-11 시안 v2) — 창 안 시계 하나로 영상을 맞춘다: 공용 재생바 탐색·동시 재생/정지,
//  짧은 영상은 끝나면 마지막 장면에서 멈춤, 반복·A–B 시계, 나란히/겹쳐 비교 전환.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VideoCompareModal, advanceClock, mediaTimeAt, type CompareVideo } from "../src/components/VideoCompareModal";
import { timecode } from "../src/lib/viewTiming";

describe("시계", () => {
  it("짧은 영상은 시계가 길이를 넘으면 마지막 장면(길이 바로 앞)에 머문다", () => {
    expect(mediaTimeAt(3, 6)).toBe(3);
    expect(mediaTimeAt(7, 6)).toBeCloseTo(5.95);
    expect(mediaTimeAt(-1, 6)).toBe(0);
  });
  it("끝에 닿으면 반복은 시작으로, 아니면 끝에서 멈춘다 — A–B 구간도 같은 규칙", () => {
    expect(advanceClock(1, 0.5, { start: 0, end: 8, loop: true })).toEqual({ t: 1.5, stop: false, wrapped: false });
    expect(advanceClock(7.9, 0.2, { start: 0, end: 8, loop: true })).toEqual({ t: 0, stop: false, wrapped: true });
    expect(advanceClock(7.9, 0.2, { start: 0, end: 8, loop: false })).toEqual({ t: 8, stop: true, wrapped: false });
    expect(advanceClock(4.95, 0.1, { start: 2, end: 5, loop: true })).toEqual({ t: 2, stop: false, wrapped: true });
  });
});

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", () => 1); // 프레임은 진행하지 않는다 — 시계 진행은 위 순수 시험이 본다
  vi.stubGlobal("cancelAnimationFrame", () => {});
  localStorage.clear();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

type FakeVideo = HTMLVideoElement & { fake: { time: number; paused: boolean } };
/** jsdom 의 영상은 재생·길이가 없다 — 길이·자리·재생 상태를 흉내 내고 길이를 읽힌 것으로 알린다. */
function load(video: HTMLVideoElement, duration: number) {
  const fake = { time: 0, paused: true };
  Object.defineProperties(video, {
    duration: { configurable: true, get: () => duration },
    currentTime: { configurable: true, get: () => fake.time, set: (v: number) => { fake.time = v; } },
    paused: { configurable: true, get: () => fake.paused },
    play: { configurable: true, value: () => { fake.paused = false; return Promise.resolve(); } },
    pause: { configurable: true, value: () => { fake.paused = true; } },
  });
  (video as FakeVideo).fake = fake;
  act(() => { video.dispatchEvent(new Event("loadedmetadata")); });
  return video as FakeVideo;
}
const clip = (name: string): CompareVideo => ({ url: `/media/${name}.mp4`, name, type: "video" });
function open(items: CompareVideo[], durations: number[]) {
  act(() => root.render(<VideoCompareModal videos={items} onClose={() => {}} />));
  return [...host.querySelectorAll("video")].map((v, i) => load(v, durations[i]));
}
const q = <T extends Element = HTMLElement>(sel: string) => host.querySelector<T>(sel)!;
const key = (k: string, target: EventTarget = document.body) => act(() => { target.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })); });
/** 재생바 폭 800px = 가장 긴 길이 — x 자리를 눌러 그 시각으로. */
function pressBar(x: number) {
  q(".mcmp-ruler").getBoundingClientRect = () => ({ left: 0, width: 800, top: 0, height: 18, right: 800, bottom: 18, x: 0, y: 0, toJSON() {} });
  act(() => { q(".mcmp-bar").dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: x })); });
  act(() => { q(".mcmp-bar").dispatchEvent(new MouseEvent("pointerup", { bubbles: true, button: 0, clientX: x })); });
}

describe("미디어 비교 창 — 공용 재생바", () => {
  it("영상 위 기본 재생 막대 없이 번호·이름을 보이고, 재생바에 영상마다 줄 · 전체 길이 = 가장 긴 영상", () => {
    const [a, b] = open([clip("a"), clip("b")], [8, 6]);
    expect([a.controls, b.controls]).toEqual([false, false]);
    expect([...host.querySelectorAll(".mcmp-num")].map((n) => n.textContent)).toEqual(["1", "2"]);
    expect(host.querySelectorAll(".mcmp-lane")).toHaveLength(2);
    expect(q(".vtl-time.total").textContent).toBe(timecode(8));
    expect(q(".mcmp-title").textContent).toBe("COMPARE2");
  });

  it("재생바를 누르면 모든 영상이 그 시각으로 — 짧은 영상은 마지막 장면에서 멈춰 '끝'을 보인다", () => {
    const [a, b] = open([clip("a"), clip("b")], [8, 6]);
    pressBar(700); // 7초
    expect(a.fake.time).toBeCloseTo(7);
    expect(b.fake.time).toBeCloseTo(5.95);
    expect(q(".vtl-time.cur").textContent).toBe(timecode(7));
    expect(host.querySelectorAll(".mcmp-ended")).toHaveLength(1);
    pressBar(200); // 2초 — 둘 다 그 자리, '끝' 사라짐
    expect([a.fake.time, b.fake.time].map((t) => +t.toFixed(2))).toEqual([2, 2]);
    expect(host.querySelectorAll(".mcmp-ended")).toHaveLength(0);
  });

  it("Space 로 모두 재생·정지 — 이미 끝난 짧은 영상은 멈춘 채 · Home 은 처음으로 · ←→ 는 멈추고 한 프레임", () => {
    const [a, b] = open([clip("a"), clip("b")], [8, 6]);
    pressBar(700);
    key(" ");
    expect(q(".vtl-play").getAttribute("aria-label")).toBe("정지");
    expect([a.fake.paused, b.fake.paused]).toEqual([false, true]);
    key(" ");
    expect(q(".vtl-play").getAttribute("aria-label")).toBe("재생");
    expect([a.fake.paused, b.fake.paused]).toEqual([true, true]);
    key("Home");
    expect([a.fake.time, b.fake.time]).toEqual([0, 0]);
    key(" "); // 처음부터 재생 → 둘 다 재생
    expect([a.fake.paused, b.fake.paused]).toEqual([false, false]);
    key("ArrowRight");
    expect(q(".vtl-play").getAttribute("aria-label")).toBe("재생");
    expect(a.fake.time).toBeCloseTo(1 / 24);
  });

  it("소리는 고른 영상 하나만 — 기본은 모두 끔", () => {
    const [a, b] = open([clip("a"), clip("b")], [8, 6]);
    expect([a.muted, b.muted]).toEqual([true, true]);
    act(() => { [...host.querySelectorAll<HTMLButtonElement>(".mcmp-snd")][1].click(); });
    expect([a.muted, b.muted]).toEqual([true, false]);
    expect(q<HTMLSelectElement>(".mcmp-sound").value).toBe("1");
  });

  it("같은 종류 2개면 겹쳐 비교 — 영상 두 층에 시계 자리가 이어지고 push·A/B 단추가 나온다", () => {
    open([clip("a"), clip("b")], [8, 6]);
    pressBar(400); // 4초
    const overlay = [...host.querySelectorAll("button")].find((b) => b.textContent === "겹쳐 비교")!;
    expect(overlay.disabled).toBe(false);
    act(() => overlay.click());
    expect(host.querySelector(".cmp-imgwipe")).not.toBeNull();
    const [b, a] = [...host.querySelectorAll(".cmp-imgwipe video")].map((v, i) => load(v as HTMLVideoElement, i === 0 ? 6 : 8));
    expect([a.fake.time, b.fake.time].map((t) => +t.toFixed(2))).toEqual([4, 4]);
    expect([...host.querySelectorAll(".cmp-abbtns button")].map((x) => x.textContent)).toEqual(["비교 push", "비교 A/B"]);
    expect(q(".cmp-ablabel").textContent).toBe("A 1번");
  });

  it("이미지와 영상이 섞이면 겹쳐 비교는 꺼지고, 재생바는 영상만 따른다", () => {
    act(() => root.render(<VideoCompareModal onClose={() => {}} videos={[{ url: "/media/p.png", name: "p", type: "image" }, clip("v")]} />));
    const overlay = [...host.querySelectorAll("button")].find((b) => b.textContent === "겹쳐 비교")!;
    expect(overlay.disabled).toBe(true);
    load(q<HTMLVideoElement>("video"), 5);
    expect(host.querySelectorAll(".mcmp-lane")).toHaveLength(1);
    expect(q(".mcmp-lane b").textContent).toBe("2");
  });

  it("이미지뿐이면 재생 줄·재생바가 없다", () => {
    act(() => root.render(<VideoCompareModal onClose={() => {}} videos={[{ url: "/a.png", name: "a", type: "image" }, { url: "/b.png", name: "b", type: "image" }]} />));
    expect(host.querySelector(".mcmp-controls")).toBeNull();
    expect(host.querySelector(".mcmp-bar")).toBeNull();
  });
});
