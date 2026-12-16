// @vitest-environment jsdom
// 미디어 비교 새 디자인(Jay 2026-12-11 시안 v2) — 창 안 시계 하나로 영상을 맞춘다: 공용 재생바 탐색·동시 재생/정지,
//  짧은 영상은 끝나면 마지막 장면에서 멈춤, 반복·A–B 시계, 나란히/겹쳐 비교 전환.
import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VideoCompareModal, advanceClock, insertAt, mediaTimeAt, moveOrder, paintChangedPixels, type CompareVideo } from "../src/components/VideoCompareModal";
import { timecode } from "../src/lib/viewTiming";

describe("시계", () => {
  it("짧은 영상은 시계가 길이를 넘으면 마지막 장면(길이 바로 앞)에 머문다", () => {
    expect(mediaTimeAt(3, 6)).toBe(3);
    expect(mediaTimeAt(7, 6)).toBeCloseTo(5.995, 4);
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
/** 재생바(눈금 줄) 폭 800px = 가장 긴 길이. */
function stubRuler() {
  q(".mcmp-tl .vtl-ruler").getBoundingClientRect = () => ({ left: 0, width: 800, top: 0, height: 28, right: 800, bottom: 28, x: 0, y: 0, toJSON() {} });
}
const pointer = (type: string, target: Element, x: number) =>
  act(() => { target.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, clientX: x })); });
/** x 자리를 눌러 그 시각으로. */
function pressBar(x: number) {
  stubRuler();
  pointer("pointerdown", q(".mcmp-tl"), x);
  pointer("pointerup", q(".mcmp-tl"), x);
}
const band = () => { const s = q<HTMLElement>(".mcmp-abband").style; return [s.left, s.width]; };

describe("미디어 비교 창 — 공용 재생바", () => {
  it("영상 위 기본 재생 막대 없이 번호·이름을 보이고, 재생바에 영상마다 줄 · 전체 길이 = 가장 긴 영상", () => {
    const [a, b] = open([clip("a"), clip("b")], [8, 6]);
    expect([a.controls, b.controls]).toEqual([false, false]);
    expect([...host.querySelectorAll(".mcmp-num")].map((n) => n.textContent)).toEqual(["1", "2"]);
    expect(host.querySelectorAll(".mcmp-clip")).toHaveLength(2);
    expect(q(".vtl-time.total").textContent).toBe(timecode(8));
    expect(q(".mcmp-title").textContent).toBe("COMPARE2");
    // View 와 같은 눈금 줄 — 큰 눈금마다 타임코드, 짧은 영상 뒤 '멈춤'
    expect([...host.querySelectorAll(".mcmp-tl .vtl-ruler-label")].map((n) => n.textContent)).toEqual([0, 1, 2, 3, 4, 5, 6, 7].map(timecode)); // 8초 = View 와 같은 1초 간격
    expect(q(".mcmp-hold").textContent).toContain("멈춤 2.0s");
    expect(q(".vtl-now").textContent).toBe(timecode(0));
  });

  it("재생바를 누르면 모든 영상이 그 시각으로 — 짧은 영상은 마지막 장면에서 멈춰 '끝'을 보인다", () => {
    const [a, b] = open([clip("a"), clip("b")], [8, 6]);
    pressBar(700); // 7초
    expect(a.fake.time).toBeCloseTo(7);
    expect(b.fake.time).toBeCloseTo(5.995, 4);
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

  it("소리는 고른 영상 하나만 — 기본은 모두 끔 · 칸 단추와 재생 줄 목록이 같은 값", () => {
    const [a, b] = open([clip("a"), clip("b")], [8, 6]);
    expect([a.muted, b.muted]).toEqual([true, true]);
    expect(q(".mcmp-sndbtn").textContent).toContain("끔");
    act(() => { [...host.querySelectorAll<HTMLButtonElement>(".mcmp-snd")][1].click(); });
    expect([a.muted, b.muted]).toEqual([true, false]);
    expect(q(".mcmp-sndbtn").textContent).toContain("2번");
    act(() => q<HTMLButtonElement>(".mcmp-sndbtn").click());
    const items = [...host.querySelectorAll<HTMLButtonElement>(".mcmp-sndmenu button")];
    expect(items.map((x) => x.textContent)).toEqual(["끔", "1번", "2번"]);
    act(() => items[1].click());
    expect([a.muted, b.muted]).toEqual([false, true]);
    expect(host.querySelector(".mcmp-sndmenu")).toBeNull();
    expect(host.textContent).not.toMatch(/🔊|🔇/);
  });

  it("A–B 를 누르면 지금 위치부터 4초 깃발 · 깃발을 끌면 그 끝만 · 눈금 줄 누름은 탐색(구간 그대로) · 다시 누르면 끔", () => {
    const [a] = open([clip("a"), clip("b")], [8, 6]);
    pressBar(200); // 2초
    const abBtn = [...host.querySelectorAll<HTMLButtonElement>(".vtl-pb")].find((x) => x.textContent === "A–B")!;
    act(() => abBtn.click());
    expect(band()).toEqual(["25%", "50%"]); // 2s ~ 6s
    expect([...host.querySelectorAll(".mcmp-flag")].map((f) => f.textContent?.trim())).toEqual(["A", "B"]);
    stubRuler();
    pointer("pointerdown", q(".mcmp-flag.b"), 600);
    pointer("pointermove", q(".mcmp-tl"), 700); // B → 7초
    pointer("pointerup", q(".mcmp-tl"), 700);
    expect(band()).toEqual(["25%", "62.5%"]);
    expect(a.fake.time).toBeCloseTo(2); // 깃발 끌기는 탐색하지 않는다
    pressBar(100); // 1초 — 그 시각으로, 구간은 그대로
    expect(a.fake.time).toBeCloseTo(1);
    expect(band()).toEqual(["25%", "62.5%"]);
    act(() => abBtn.click());
    expect(host.querySelector(".mcmp-flag")).toBeNull();
  });

  it("I·O 는 지금 위치를 구간 시작·끝으로", () => {
    open([clip("a"), clip("b")], [8, 6]);
    pressBar(300); // 3초
    key("i");
    expect(band()).toEqual(["37.5%", "62.5%"]); // 3s ~ 끝(8s)
    pressBar(500); // 5초
    key("o");
    expect(band()).toEqual(["37.5%", "25%"]); // 3s ~ 5s
    pressBar(200); // 2초 — 끝(5s)보다 앞이니 시작만 옮긴다
    key("i");
    expect(band()).toEqual(["25%", "37.5%"]);
  });

  it("같은 종류 2개면 겹쳐 비교 — 영상 두 층에 시계 자리가 이어지고 머리 줄 가운데에 이름표·A/B·push 단추", () => {
    open([clip("a"), clip("b")], [8, 6]);
    pressBar(400); // 4초
    const overlay = [...host.querySelectorAll("button")].find((b) => b.textContent === "겹쳐 비교")!;
    expect(overlay.disabled).toBe(false);
    act(() => overlay.click());
    expect(host.querySelector(".cmp-imgwipe")).not.toBeNull();
    const [b, a] = [...host.querySelectorAll(".cmp-imgwipe video")].map((v, i) => load(v as HTMLVideoElement, i === 0 ? 6 : 8));
    expect([a.fake.time, b.fake.time].map((t) => +t.toFixed(2))).toEqual([4, 4]);
    expect([...host.querySelectorAll(".mcmp-head .mcmp-ovbtn")].map((x) => x.getAttribute("aria-label"))).toEqual(["비교 A/B", "비교 push"]);
    expect(q(".mcmp-ovchip").textContent).toBe("A 1번 · 2번 B"); // 분할선이 켜진 채 시작(Jay 12-15)
    expect(host.querySelector(".cmp-abline")).not.toBeNull();
    expect(host.querySelector(".cmp-imgwipe button")).toBeNull(); // 그림 위에는 단추가 없다
    act(() => q<HTMLButtonElement>('[aria-label="비교 A/B"]').click());
    expect(q(".mcmp-ovchip").textContent).toBe("A 1번");
    // 겹쳐 비교에서는 꽉 채우기가 뜻이 없어 전체화면만 — 보기 단추는 머리 줄 [나란히] 왼쪽(Jay 12-11), 재생 줄에는 없다
    expect(host.querySelector('.mcmp-view [aria-label="꽉 채우기"], .mcmp-view [aria-label="전체 보기"]')).toBeNull();
    expect(host.querySelector('.mcmp-head .mcmp-view [aria-label="전체화면"]')).not.toBeNull();
    expect(host.querySelector('.mcmp-controls [aria-label="전체화면"]')).toBeNull();
  });

  it("이미지와 영상이 섞이면 겹쳐 비교는 꺼지고, 재생바는 영상만 따른다", () => {
    act(() => root.render(<VideoCompareModal onClose={() => {}} videos={[{ url: "/media/p.png", name: "p", type: "image" }, clip("v")]} />));
    const overlay = [...host.querySelectorAll("button")].find((b) => b.textContent === "겹쳐 비교")!;
    expect(overlay.disabled).toBe(true);
    load(q<HTMLVideoElement>("video"), 5);
    expect(host.querySelectorAll(".mcmp-clip")).toHaveLength(1);
    expect(q(".mcmp-clip-n").textContent).toBe("2");
  });

  it("이미지뿐이면 재생 줄·재생바 없음 — 꽉 채우기·전체화면은 머리 줄, 칸 아래 이름·크기", () => {
    act(() => root.render(<VideoCompareModal onClose={() => {}} videos={[{ url: "/a.png", name: "a", type: "image" }, { url: "/b.png", name: "b", type: "image" }, { url: "/c.png", name: "c", type: "image" }]} />));
    expect(host.querySelector(".vtl-timeline")).toBeNull();
    expect(host.querySelector(".vtl-play")).toBeNull();
    expect(host.querySelector('.mcmp-head .mcmp-view [aria-label="전체화면"]')).not.toBeNull();
    expect(host.querySelector('.mcmp-head .mcmp-view [aria-label="꽉 채우기"], .mcmp-head .mcmp-view [aria-label="전체 보기"]')).not.toBeNull();
    expect(host.querySelector(".mcmp-controls")).toBeNull(); // 나란히 그림 셋 — 아래 줄에 둘 단추가 없다
    const img = q<HTMLImageElement>(".mcmp-tile img");
    Object.defineProperties(img, { naturalWidth: { value: 1920 }, naturalHeight: { value: 1080 } });
    act(() => { img.dispatchEvent(new Event("load")); });
    expect(q(".mcmp-res").textContent).toBe("1920×1080");
    expect(q(".vtl-hint").textContent).toContain("그림을 누르면 크게 보기");
    // 그림만 3장이면 겹쳐 비교를 누를 수 있다 — 누르면 2장을 고른다(Jay 12-11 시안 v9)
    expect(q(".vtl-hint").textContent).toContain("겹쳐 비교를 누르면 2장을 골라 겹쳐 본다");
    expect(([...host.querySelectorAll("button")].find((b) => b.textContent === "겹쳐 비교") as HTMLButtonElement).disabled).toBe(false);
    expect(host.querySelector(".mcmp-pxbtn")).toBeNull(); // 바뀐 픽셀은 그림 2장 겹쳐 비교에서만
  });
});

describe("이미지 비교 — Show Changed Pixels(Jay 12-11 시안 v12)", () => {
  it("채널 차이 최댓값이 민감도를 넘는 픽셀만 라임, 나머지는 2번 그대로 · 바뀐 비율", () => {
    const a = new Uint8ClampedArray([10, 10, 10, 255, 100, 100, 100, 255, 0, 0, 0, 255]);
    const b = new Uint8ClampedArray([10, 10, 10, 255, 100, 100, 130, 255, 0, 0, 24, 255]); // 둘째 = 파랑만 30 차이, 셋째 = 24 차이(문턱과 같음)
    const out = new Uint8ClampedArray(b.length);
    expect(paintChangedPixels(a, b, 24, out)).toBeCloseTo(1 / 3);
    expect([...out]).toEqual([10, 10, 10, 255, 196, 232, 74, 255, 0, 0, 24, 255]);
    expect(paintChangedPixels(a, b, 30, out)).toBe(0); // 30 은 넘지 않는다 — 민감도를 올리면 큰 변화만
    expect(paintChangedPixels(a, b, 1, out)).toBeCloseTo(2 / 3); // 내리면 작은 차이도
    paintChangedPixels(a, b, 24, out, [255, 61, 242]); // 칠하는 색을 고르면 그 색(Jay 12-11 C안)
    expect([...out.slice(4, 8)]).toEqual([255, 61, 242, 255]);
  });

  /** jsdom 은 그림을 읽지도 그리지도 못한다 — 그림은 2×1 로 읽힌 셈 치고, 캔버스는 1번·2번 픽셀을 돌려주는 가짜. */
  let corsSeen: (string | null)[] = []; // 픽셀 읽기 그림의 crossOrigin(src 를 넣는 순간 값)
  function fakePixels() {
    const A = [0, 0, 0, 255, 100, 100, 100, 255];
    const B = [0, 0, 0, 255, 130, 100, 100, 255]; // 오른쪽 픽셀만 빨강 30 차이 — 민감도 3칸(24)이면 칠하고 4칸(48)이면 안 칠한다
    corsSeen = [];
    vi.stubGlobal("Image", class {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      crossOrigin: string | null = null;
      naturalWidth = 2;
      naturalHeight = 1;
      url = "";
      set src(v: string) { corsSeen.push(this.crossOrigin); this.url = v; setTimeout(() => (v.includes("bad") ? this.onerror?.() : this.onload?.())); }
      get src() { return this.url; }
    });
    let last = "";
    const put: number[][] = [];
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation((() => ({
      drawImage: (img: { url: string }) => { last = img.url; },
      clearRect: () => {},
      getImageData: (_x: number, _y: number, w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(last.includes("a.png") ? A : B) }),
      createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
      putImageData: (d: { data: Uint8ClampedArray }) => { put.push([...d.data]); },
    })) as never);
    return put;
  }
  const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); await new Promise((r) => setTimeout(r, 0)); });
  const two = (bUrl = "/b.png") => act(() => root.render(<VideoCompareModal onClose={() => {}} videos={[{ url: "/a.png", name: "a", type: "image" }, { url: bUrl, name: "b", type: "image" }]} />));
  const overlayOn = () => act(() => ([...host.querySelectorAll("button")].find((b) => b.textContent === "겹쳐 비교") as HTMLButtonElement).click());

  const steps = () => [...host.querySelectorAll<HTMLButtonElement>('.mcmp-sens[role="radiogroup"] [role="radio"]')];
  const checked = () => steps().map((s) => s.getAttribute("aria-checked") === "true");

  it("그림 2장 겹쳐 비교에서만 아래 줄 왼쪽에 단추·민감도 — 켜면 2번 위에 라임, 이름표에 비율, 분할선·꾹은 쉼", async () => {
    const put = fakePixels();
    two();
    expect(host.querySelector(".mcmp-pxbtn")).toBeNull(); // 나란히 보기에는 없다
    overlayOn();
    const btn = q<HTMLButtonElement>(".mcmp-controls.slim .vtl-tot .mcmp-pxsplit .mcmp-pxbtn");
    // 민감도 = 5칸(8·16·24·48·80, Jay 12-11 시안 v14 2번) — 처음 3칸. 꺼져 있으면 흐리고 못 누름
    expect([btn.textContent, steps().map((s) => s.textContent).join(""), checked(), steps()[2].disabled]).toEqual(["Show Changed Pixels", "12345", [false, false, true, false, false], true]);
    expect(btn.parentElement!.nextElementSibling?.classList.contains("mcmp-sens")).toBe(true); // 민감도 바로 왼쪽
    expect(host.querySelector(".cmp-abline")).not.toBeNull(); // 켜기 전 = 분할선(기본)
    act(() => btn.click());
    expect(q(".mcmp-ovchip").textContent).toBe("다른 곳 찾는 중");
    await flush();
    expect(q(".mcmp-ovchip").textContent).toBe("2번이 1번과 다른 곳 50.0%");
    expect(put.at(-1)).toEqual([0, 0, 0, 255, 196, 232, 74, 255]);
    expect(host.querySelector(".cmp-imgwipe canvas.mcmp-diff")).not.toBeNull();
    expect(host.querySelector(".cmp-abline")).toBeNull(); // 흰 선은 숨는다
    expect([...host.querySelectorAll<HTMLButtonElement>(".mcmp-ovbtn")].map((b) => b.disabled)).toEqual([true, true]);
    expect([btn.getAttribute("aria-pressed"), steps()[2].disabled]).toEqual(["true", false]);
    expect(steps().map((s) => s.className)).toEqual(["past", "past", "on", "", ""]); // 고른 칸까지 옅게, 고른 칸은 꽉
    act(() => steps()[3].click());
    expect(q(".mcmp-ovchip").textContent).toBe("2번이 1번과 다른 곳 0.0%"); // 4칸 = 48 — 30 차이는 넘지 않는다
    act(() => steps()[3].focus());
    key("ArrowLeft", steps()[3]); // ←→ 로도 고른다 — 초점도 따라간다
    expect([checked(), document.activeElement === steps()[2], q(".mcmp-ovchip").textContent]).toEqual([[false, false, true, false, false], true, "2번이 1번과 다른 곳 50.0%"]);
    act(() => btn.click()); // 다시 누르면 흰 선 비교로
    expect(host.querySelector("canvas.mcmp-diff")).toBeNull();
    expect(q(".mcmp-ovchip").textContent).toBe("A 1번 · 2번 B");
    expect(host.querySelector(".cmp-abline")).not.toBeNull();
    expect(corsSeen.length > 0 && corsSeen.every((c) => c === "anonymous")).toBe(true); // 인터넷 저장소 그림도 픽셀을 읽게(Jay 12-15)
    expect([...host.querySelectorAll<HTMLButtonElement>(".mcmp-ovbtn")].map((b) => b.disabled)).toEqual([false, false]);
  });

  it("끝 동그라미 → 색 판(Jay 12-11 C안·시안 v16 D) — 고르면 다시 읽지 않고 바로 그 색 · 이 PC 에 기억 · 바깥 누름·Esc 로 닫힘(Esc 는 창보다 먼저)", async () => {
    const put = fakePixels();
    const onClose = vi.fn();
    act(() => root.render(<VideoCompareModal onClose={onClose} videos={[{ url: "/a.png", name: "a", type: "image" }, { url: "/b.png", name: "b", type: "image" }]} />));
    overlayOn();
    const tot = () => q(".mcmp-controls .vtl-tot");
    const more = () => q<HTMLButtonElement>('.mcmp-pxmore[aria-label="칠하는 색"]');
    // 글자 옆 색 점은 없다 — 고른 색은 끝 칸의 동그라미(끔·켬 모두, 시안 v16 D). 동그라미는 --px(.vtl-tot) 를 칠한다
    const dotIsPicked = () => [!!host.querySelector(".mcmp-pxbtn .mcmp-pxdot"), !!more().querySelector("i.mcmp-pxdot"), more().querySelector("svg")];
    expect([tot().style.getPropertyValue("--px"), ...dotIsPicked()]).toEqual(["#c4e84a", false, true, null]); // 기본 라임 · 끔
    act(() => q<HTMLButtonElement>(".mcmp-pxbtn").click());
    await flush();
    expect(dotIsPicked()).toEqual([false, true, null]); // 켜도 동그라미 그대로
    // 동그라미 = 고른 색 · 켜면 본체만 고른 색, 동그라미 칸은 어두운 바탕 + 고른 색 테(같은 색에 묻히지 않게)
    const css = readFileSync(new NodeURL("../src/styles/admin-auth-compare.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(css).toMatch(/\.mcmp-pxdot \{[^}]*background: var\(--px\)/);
    expect(css).toMatch(/\.mcmp-pxsplit\.on \.mcmp-pxmore \{ background: #24262c; border-color: var\(--px\)/);
    act(() => more().click());
    expect(more().getAttribute("aria-expanded")).toBe("true");
    expect([...host.querySelectorAll(".mcmp-pxpal .mcmp-sw")].map((s) => s.getAttribute("aria-label") ?? s.getAttribute("title"))).toEqual(["라임", "자홍", "빨강", "하늘", "노랑", "흰색", "직접 고르기"]);
    act(() => q<HTMLButtonElement>('.mcmp-pxpal [aria-label="자홍"]').click());
    // 같은 act 안에서 바로 — 그림을 다시 읽으면(비동기) 여기서 아직 '찾는 중'이다
    expect([put.at(-1), q(".mcmp-ovchip").textContent]).toEqual([[0, 0, 0, 255, 255, 61, 242, 255], "2번이 1번과 다른 곳 50.0%"]);
    expect([host.querySelector(".mcmp-pxpal"), localStorage.getItem("cmpDiffColor"), tot().style.getPropertyValue("--px")]).toEqual([null, "#ff3df2", "#ff3df2"]);
    act(() => more().click());
    const custom = q<HTMLInputElement>('.mcmp-pxpal input[type="color"][aria-label="직접 고르기"]');
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(custom, "#123456");
      custom.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect([put.at(-1), localStorage.getItem("cmpDiffColor")]).toEqual([[0, 0, 0, 255, 0x12, 0x34, 0x56, 255], "#123456"]);
    act(() => { q(".mcmp-pxpal-t").dispatchEvent(new Event("pointerdown", { bubbles: true })); });
    expect(host.querySelector(".mcmp-pxpal")).not.toBeNull(); // 판 안을 누르면 그대로
    act(() => { document.body.dispatchEvent(new Event("pointerdown", { bubbles: true })); });
    expect(host.querySelector(".mcmp-pxpal")).toBeNull(); // 바깥을 누르면 닫힘
    act(() => more().click());
    key("Escape");
    expect([host.querySelector(".mcmp-pxpal"), onClose.mock.calls.length]).toEqual([null, 0]); // Esc 는 색 판부터
    key("Escape");
    expect(onClose).toHaveBeenCalledTimes(1);
    act(() => steps()[4].click());
    // 다시 열면 색은 그대로(이 PC 에 기억), 민감도는 늘 3칸
    act(() => root.render(<div />));
    two();
    overlayOn();
    expect([tot().style.getPropertyValue("--px"), checked()]).toEqual(["#123456", [false, false, true, false, false]]);
  });

  // 12-15 묶음 리뷰 R8 — 한쪽만 원본을 못 읽어 썸네일로 떨어지면 다른 쪽도 썸네일로 맞추고 그렇다고 알린다(섞으면 크기·압축 차이까지 셈)
  it("한쪽 원본만 못 읽으면 두 쪽 모두 썸네일로 비교하고 이름표에 알린다 · 맞출 썸네일이 없으면 비교하지 않는다", async () => {
    fakePixels();
    const loaded: string[] = [];
    const Base = (globalThis as unknown as { Image: new () => { src: string } }).Image;
    vi.stubGlobal("Image", class extends (Base as unknown as new () => object) {
      set src(v: string) { loaded.push(v); super.src = v; }
      get src() { return super.src; }
    } as never);
    const pair = (bThumb?: string) => act(() => root.render(<VideoCompareModal onClose={() => {}} videos={[
      { url: "/a.png", name: "a", type: "image", fallback: "/a-thumb.png" }, { url: "/bad-b.png", name: "b", type: "image", fallback: bThumb }]} />));
    pair("/b-thumb.png");
    overlayOn();
    act(() => q<HTMLButtonElement>(".mcmp-pxbtn").click());
    await flush();
    await flush();
    expect(loaded.filter((u) => u.includes("thumb"))).toEqual(["/b-thumb.png", "/a-thumb.png"]);
    expect(q(".mcmp-ovchip").textContent).toMatch(/다른 곳 .*% · 썸네일로 비교$/);
    act(() => root.render(<div />));
    pair(undefined);
    overlayOn();
    act(() => q<HTMLButtonElement>(".mcmp-pxbtn").click());
    await flush();
    await flush();
    expect(q(".mcmp-ovchip").textContent).toBe("이 그림은 비교할 수 없습니다");
  });

  // 12-15 재확인 지적 5 — 캔버스 레퍼런스처럼 처음부터 줄인 그림이면 원본 쪽을 썸네일로 맞추고, 맞출 썸네일이 없으면(한쪽만 떨어진 갈래도) 비교하지 않는다
  it("처음부터 썸네일인 그림(thumb)과 비교하면 원본 쪽도 썸네일로 맞춘다 · 상대에 썸네일이 없으면 비교하지 않는다", async () => {
    fakePixels();
    const loaded: string[] = [];
    const Base = (globalThis as unknown as { Image: new () => { src: string } }).Image;
    vi.stubGlobal("Image", class extends (Base as unknown as new () => object) {
      set src(v: string) { loaded.push(v); super.src = v; }
      get src() { return super.src; }
    } as never);
    const show = (videos: { url: string; name: string; type: "image"; fallback?: string; thumb?: boolean }[]) => {
      act(() => root.render(<VideoCompareModal onClose={() => {}} videos={videos} />));
      overlayOn();
      act(() => q<HTMLButtonElement>(".mcmp-pxbtn").click());
    };
    show([{ url: "/ref-1024.png", name: "ref", type: "image", thumb: true }, { url: "/gen.png", name: "gen", type: "image", fallback: "/gen-thumb.png" }]);
    await flush();
    await flush();
    expect(loaded).toContain("/gen-thumb.png");
    expect(q(".mcmp-ovchip").textContent).toMatch(/다른 곳 .*% · 썸네일로 비교$/);
    act(() => root.render(<div />));
    // 한쪽(a)만 썸네일로 떨어지고 b 는 원본을 읽었지만 맞출 썸네일이 없다
    show([{ url: "/bad-a.png", name: "a", type: "image", fallback: "/a-thumb.png" }, { url: "/b.png", name: "b", type: "image" }]);
    await flush();
    await flush();
    expect(q(".mcmp-ovchip").textContent).toBe("이 그림은 비교할 수 없습니다");
    act(() => root.render(<div />));
    // 관리 어셋 — 대체 주소가 원본과 같아 맞출 썸네일이 없다(재확인 2 지적 4)
    show([{ url: "/ref-1024.png", name: "ref", type: "image", thumb: true }, { url: "/managed.png", name: "m", type: "image", fallback: "/managed.png" }]);
    await flush();
    await flush();
    expect(q(".mcmp-ovchip").textContent).toBe("이 그림은 비교할 수 없습니다");
  });

  it("관리 어셋 원본을 처음에 못 읽고 같은 주소로 다시 읽으면 썸네일로 세지 않는다(재확인 3 지적 3)", async () => {
    fakePixels();
    const Base = (globalThis as unknown as { Image: new () => object }).Image;
    let first = true;
    vi.stubGlobal("Image", class extends (Base as unknown as new () => { url: string; onerror: (() => void) | null }) {
      set src(v: string) {
        if (v === "/managed.png" && first) { first = false; this.url = v; setTimeout(() => this.onerror?.()); return; }
        super.src = v;
      }
      get src() { return super.src; }
    } as never);
    act(() => root.render(<VideoCompareModal onClose={() => {}} videos={[
      { url: "/ref-1024.png", name: "ref", type: "image", thumb: true }, { url: "/managed.png", name: "m", type: "image", fallback: "/managed.png" }]} />));
    overlayOn();
    act(() => q<HTMLButtonElement>(".mcmp-pxbtn").click());
    await flush();
    await flush();
    expect(q(".mcmp-ovchip").textContent).toBe("이 그림은 비교할 수 없습니다");
  });
  it("못 읽는 그림이면 안내하고, 나란히로 가면 꺼진다 · 영상 겹쳐 비교에는 없다", async () => {
    fakePixels();
    two("/bad.png");
    overlayOn();
    act(() => q<HTMLButtonElement>(".mcmp-pxbtn").click());
    await flush();
    expect(q(".mcmp-ovchip").textContent).toBe("이 그림은 비교할 수 없습니다");
    act(() => ([...host.querySelectorAll("button")].find((b) => b.textContent === "나란히") as HTMLButtonElement).click());
    overlayOn();
    expect(q(".mcmp-pxbtn").getAttribute("aria-pressed")).toBe("false");
    act(() => root.render(<VideoCompareModal videos={[clip("a"), clip("b")]} onClose={() => {}} />));
    overlayOn();
    expect(host.querySelector(".mcmp-pxbtn")).toBeNull();
  });
});

describe("순서 바꾸기(Jay 12-11 시안 v8)", () => {
  it("끼울 자리·옮기기 — 제자리면 그대로", () => {
    expect(insertAt([140, 440, 740], 700)).toBe(2);
    expect(moveOrder([0, 1, 2], 0, 2)).toEqual([1, 0, 2]);
    expect(moveOrder([0, 1, 2], 2, 0)).toEqual([2, 0, 1]);
    expect(moveOrder([0, 1, 2], 0, 3)).toEqual([1, 2, 0]);
    const same = [0, 1, 2];
    expect(moveOrder(same, 1, 1)).toBe(same);
    expect(moveOrder(same, 1, 2)).toBe(same);
  });

  const rect = (left: number, width: number, top = 0, height = 200) =>
    ({ left, width, top, height, right: left + width, bottom: top + height, x: left, y: top, toJSON() {} }) as DOMRect;

  it("칸 번호표 ⠿ 를 끌면 놓일 자리에 라임 선, 놓으면 그 자리로 — 번호는 자리 번호, 칸 누름은 안 일어남", () => {
    act(() => root.render(<VideoCompareModal onClose={() => {}} videos={[{ url: "/a.png", name: "a", type: "image" }, { url: "/b.png", name: "b", type: "image" }, { url: "/c.png", name: "c", type: "image" }]} />));
    q(".mcmp-cols").getBoundingClientRect = () => rect(0, 900);
    host.querySelectorAll<HTMLElement>(".mcmp-tile").forEach((el, k) => { el.getBoundingClientRect = () => rect(k * 300, 280); });
    const names = () => [...host.querySelectorAll(".mcmp-tile .mcmp-name")].map((n) => n.textContent);
    const grips = () => [...host.querySelectorAll<HTMLElement>(".mcmp-tile .mcmp-grip")];
    expect(grips().map((g) => g.textContent)).toEqual(["1", "2", "3"]);
    const g = grips()[0];
    pointer("pointerdown", g, 10);
    pointer("pointermove", g, 700); // 셋째 칸 가운데(740) 앞 = 둘째·셋째 사이
    expect(q<HTMLElement>(".mcmp-dropline").style.left).toBe("590px");
    expect(host.querySelector(".mcmp-tile.dragging .mcmp-name")?.textContent).toBe("a");
    pointer("pointerup", g, 700);
    act(() => g.click());
    expect(names()).toEqual(["b", "a", "c"]);
    expect(grips().map((x) => x.textContent)).toEqual(["1", "2", "3"]);
    expect(host.querySelector(".mcmp-dropline")).toBeNull();
    expect(document.querySelector(".cmp-lightbox, [role='dialog'][aria-label*='크게']")).toBeNull(); // 크게 보기가 열리지 않았다
  });

  it("재생바 영상 줄 ⠿ 를 위로 끌면 그 영상이 1번 — 소리는 그 영상을 따라가고 번호는 자리, 재생바 탐색은 안 일어남", () => {
    open([clip("a"), clip("b")], [8, 6]);
    act(() => [...host.querySelectorAll<HTMLButtonElement>(".mcmp-snd")][1].click()); // b 소리
    expect(q(".mcmp-sndbtn").textContent).toContain("2번");
    q(".mcmp-lanes").getBoundingClientRect = () => rect(0, 800, 0, 82);
    const g = [...host.querySelectorAll<HTMLElement>(".mcmp-lane-grip")][1];
    const at = (type: string, y: number) => act(() => { g.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, clientY: y })); });
    at("pointerdown", 60);
    at("pointermove", 5);
    expect(q<HTMLElement>(".mcmp-lane-drop").style.top).toBe("-1px");
    at("pointerup", 5);
    expect([...host.querySelectorAll(".mcmp-clip-nm")].map((n) => n.textContent)).toEqual(["b", "a"]);
    expect([...host.querySelectorAll(".mcmp-clip-n")].map((n) => n.textContent)).toEqual(["1", "2"]);
    expect([...host.querySelectorAll(".mcmp-tile .mcmp-name")].map((n) => n.textContent?.split(" · ")[0])).toEqual(["b", "a"]);
    expect(q(".mcmp-sndbtn").textContent).toContain("1번"); // b 가 1번 자리로
    expect(q(".vtl-time.cur").textContent).toBe(timecode(0)); // 줄 누름이 탐색으로 가지 않았다
  });

  it("겹쳐 비교 ⇄ — 1번·2번 층이 바뀌고 가운데 두 단추는 그대로", () => {
    act(() => root.render(<VideoCompareModal onClose={() => {}} videos={[{ url: "/a.png", name: "a", type: "image" }, { url: "/b.png", name: "b", type: "image" }]} />));
    act(() => ([...host.querySelectorAll("button")].find((b) => b.textContent === "겹쳐 비교") as HTMLButtonElement).click());
    const top = () => q<HTMLImageElement>(".cmp-wipetop img").getAttribute("src");
    expect(top()).toBe("/a.png");
    act(() => q<HTMLButtonElement>('[aria-label="1번·2번 바꾸기"]').click());
    expect(top()).toBe("/b.png");
    expect(q<HTMLImageElement>(".cmp-imgwipe > img").getAttribute("src")).toBe("/a.png");
    expect([...host.querySelectorAll(".mcmp-ovgrp .mcmp-ovbtn")].map((x) => x.getAttribute("aria-label"))).toEqual(["비교 A/B", "비교 push"]);
    expect(q(".vtl-hint").textContent).toContain("⇄ = 1번·2번 바꾸기");
  });
});

describe("그림 3장 이상 — 겹쳐 비교 2장 고르기(Jay 12-11 시안 v9)", () => {
  const three = () =>
    act(() => root.render(<VideoCompareModal onClose={() => {}} videos={[{ url: "/a.png", name: "a", type: "image" }, { url: "/b.png", name: "b", type: "image" }, { url: "/c.png", name: "c", type: "image" }]} />));
  const btn = (text: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === text)!;
  const tileImg = (k: number) => [...host.querySelectorAll<HTMLImageElement>(".mcmp-tile img")][k];
  const top = () => q<HTMLImageElement>(".cmp-wipetop img").getAttribute("src");
  const bottom = () => q<HTMLImageElement>(".cmp-imgwipe > img").getAttribute("src");

  it("[겹쳐 비교] = 고르기 — 칸을 누르면 A·B 로 고르고 다시 누르면 풀림, 2장째에 겹쳐 비교(이름표 = 실제 번호)", () => {
    three();
    act(() => btn("겹쳐 비교").click());
    expect(q(".mcmp-pickmsg").textContent).toBe("겹쳐 볼 그림 2장을 고르세요 · 0/2");
    expect(btn("겹쳐 비교").getAttribute("aria-pressed")).toBe("true");
    expect(host.querySelector(".cmp-imgwipe")).toBeNull(); // 아직 나란히
    act(() => tileImg(2).click());
    expect([q(".mcmp-tile.picked .mcmp-name").textContent, q(".mcmp-pickmark").textContent, q(".mcmp-pickn").textContent]).toEqual(["c", "A", "1/2"]);
    act(() => tileImg(2).click()); // 다시 누르면 풀림
    expect(host.querySelectorAll(".mcmp-tile.picked")).toHaveLength(0);
    expect(document.querySelector(".cmp-lightbox, [role='dialog'][aria-label*='크게']")).toBeNull(); // 크게 보기가 열리지 않았다
    act(() => tileImg(2).click());
    act(() => tileImg(0).click());
    expect(host.querySelector(".mcmp-pickbar")).toBeNull();
    expect([top(), bottom()]).toEqual(["/c.png", "/a.png"]); // 첫 장 = A(위층)
    expect(q(".mcmp-ovchip").textContent).toBe("A 3번 · 1번 B"); // 분할선이 켜진 채(Jay 12-15)
    expect([...host.querySelectorAll(".cmp-imgwipe .mcmp-num")].map((n) => n.textContent)).toEqual(["A · 3번", "1번 · B"]);
    act(() => q<HTMLButtonElement>('[aria-label="A·B 바꾸기"]').click());
    expect([top(), bottom(), q(".mcmp-ovchip").textContent]).toEqual(["/a.png", "/c.png", "A 1번 · 3번 B"]);
  });

  it("아래 '비교할 그림' 줄 — 고른 두 장은 A·B 표시, 다른 그림은 'A 로 / B 로' 로 바로 바꾼다 · 2장이면 줄 없음", () => {
    three();
    act(() => btn("겹쳐 비교").click());
    act(() => tileImg(0).click());
    act(() => tileImg(1).click());
    const items = () => [...host.querySelectorAll(".mcmp-strip .mcmp-strip-it")];
    expect(items().map((it) => it.querySelector(".mcmp-strip-role")?.textContent ?? "-")).toEqual(["A", "B", "-"]);
    act(() => (items()[2].querySelector(".mcmp-strip-put button:last-child") as HTMLButtonElement).click()); // c 를 B 로
    expect([top(), bottom(), q(".mcmp-ovchip").textContent]).toEqual(["/a.png", "/c.png", "A 1번 · 3번 B"]);
    act(() => (items()[1].querySelector(".mcmp-strip-put button:first-child") as HTMLButtonElement).click()); // b 를 A 로
    expect([top(), bottom()]).toEqual(["/b.png", "/c.png"]);
    act(() => root.render(<VideoCompareModal onClose={() => {}} videos={[{ url: "/a.png", name: "a", type: "image" }, { url: "/b.png", name: "b", type: "image" }]} />));
    act(() => btn("겹쳐 비교").click());
    expect([host.querySelector(".mcmp-strip"), host.querySelector(".mcmp-pickbar"), top()]).toEqual([null, null, "/a.png"]); // 2장은 고르기 없이 바로
  });

  it("취소·Esc·나란히 = 고르기를 끝내고 나란히로 · 창은 닫지 않는다", () => {
    const onClose = vi.fn();
    act(() => root.render(<VideoCompareModal onClose={onClose} videos={[{ url: "/a.png", name: "a", type: "image" }, { url: "/b.png", name: "b", type: "image" }, { url: "/c.png", name: "c", type: "image" }]} />));
    act(() => btn("겹쳐 비교").click());
    act(() => tileImg(1).click());
    act(() => btn("취소").click());
    expect([host.querySelector(".mcmp-pickbar"), host.querySelectorAll(".mcmp-tile.picked").length, btn("나란히").getAttribute("aria-pressed")]).toEqual([null, 0, "true"]);
    act(() => btn("겹쳐 비교").click());
    key("Escape");
    expect(host.querySelector(".mcmp-pickbar")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    act(() => btn("겹쳐 비교").click());
    act(() => btn("나란히").click());
    expect(host.querySelector(".mcmp-pickbar")).toBeNull();
    key("Escape"); // 고르기가 아니면 Esc = 창 닫기(그대로)
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("바뀐 픽셀은 고른 두 장으로 — 이름표도 고른 번호", async () => {
    const A = [0, 0, 0, 255, 100, 100, 100, 255];
    const B = [0, 0, 0, 255, 200, 100, 100, 255];
    vi.stubGlobal("Image", class {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      naturalWidth = 2;
      naturalHeight = 1;
      url = "";
      set src(v: string) { this.url = v; setTimeout(() => this.onload?.()); }
      get src() { return this.url; }
    });
    let last = "";
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation((() => ({
      drawImage: (img: { url: string }) => { last = img.url; },
      clearRect: () => {},
      getImageData: (_x: number, _y: number, w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(last.includes("a.png") ? A : B) }),
      createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
      putImageData: () => {},
    })) as never);
    three();
    act(() => btn("겹쳐 비교").click());
    act(() => tileImg(2).click()); // A = c
    act(() => tileImg(0).click()); // B = a
    act(() => q<HTMLButtonElement>(".mcmp-pxbtn").click());
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); await new Promise((r) => setTimeout(r, 0)); });
    expect(q(".mcmp-ovchip").textContent).toBe("1번이 3번과 다른 곳 50.0%");
    expect(q(".cmp-imgwipe .mcmp-num.right").textContent).toBe("1번 · 바뀐 곳");
  });
});

it("뒤쪽 영상부터 길이를 읽고 첫 영상을 교체해도 나머지 길이가 유지된다", () => {
  const render = (name: string) => act(() => root.render(
    <VideoCompareModal videos={[clip(name), clip("b"), clip("c")]} onClose={() => {}} />));
  render("a");
  const videos = host.querySelectorAll("video");
  load(videos[2], 8);
  load(videos[1], 4);
  render("new");
  expect(q(".vtl-time.total").textContent).toBe(timecode(8));
});

it("길이 변경·오류·교체 때 유한한 길이만 눈금에 반영한다", () => {
  const [a] = open([clip("a"), clip("b")], [NaN, 2]);
  const change = (value: number) => {
    Object.defineProperty(a, "duration", { configurable: true, value });
    act(() => { a.dispatchEvent(new Event("durationchange")); });
  };
  const total = () => q(".vtl-time.total").textContent;
  change(8); expect(total()).toBe(timecode(8));
  change(Infinity); expect(total()).toBe(timecode(2));
  change(6); expect(total()).toBe(timecode(6));
  act(() => { a.dispatchEvent(new Event("error")); });
  expect(total()).toBe(timecode(2));
  change(9);
  pressBar(700);
  act(() => root.render(<VideoCompareModal videos={[clip("new"), clip("b")]} onClose={() => {}} />));
  expect(total()).toBe(timecode(2));
  expect(q(".vtl-time.cur").textContent).toBe(timecode(2));
});

it("짧은 영상 끝에서 반올림된 위치를 매 틱 다시 탐색하지 않는다", () => {
  let tick!: FrameRequestCallback;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { tick = cb; return 1; });
  const [a] = open([clip("short"), clip("long")], [1, 4]);
  pressBar(400);
  const seek = vi.spyOn(a, "currentTime", "set").mockImplementation(t => { a.fake.time = t + 0.000001; });
  a.fake.time += 0.000001;
  key(" ");
  const now = performance.now();
  act(() => { tick(now + 16); tick(now + 32); });
  expect(seek).not.toHaveBeenCalled();
});

it("재생 시계가 조금 늦어도 끝난 짧은 영상은 play로 처음부터 돌리지 않는다", () => {
  let tick!: FrameRequestCallback;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { tick = cb; return 1; });
  const [a] = open([clip("short"), clip("long")], [1, 4]);
  pressBar(190);
  key(" ");
  a.fake.paused = true;
  a.fake.time = 1;
  Object.defineProperty(a, "ended", { get: () => a.fake.time >= 1 });
  const play = vi.spyOn(a, "play");
  const now = performance.now();
  act(() => { tick(now + 10); tick(now + 20); });
  expect(play).not.toHaveBeenCalled();
  expect(a.fake.time).toBeLessThan(1);
});

it.each([24, 60])("%ifps 짧은 영상은 오차 범위 안에서도 끝 프레임으로 이동하고 다시 돌아온다", fps => {
  const [a, b] = open([clip("short"), clip("long")], [1, 4]);
  a.fake.time = 0.981;
  pressBar(400);
  expect(a.fake.time).toBeGreaterThan(1 - 1 / fps);
  expect(a.fake.time).toBeLessThan(1);
  expect(b.fake.time).toBe(2);
  pressBar(197);
  expect(a.fake.time).toBeCloseTo(0.985);
  expect(q(".mcmp-ended")).toBeNull();
});

it("겹친 그림을 바꿔도 주소마다 대체 그림으로 한 번만 전환한다", () => {
  const items = ["a", "b"].map(name => ({ url: "/" + name, name, type: "image" as const, fallback: "/thumb-" + name }));
  open(items, []);
  act(() => [...host.querySelectorAll("button")].find(b => b.textContent === "겹쳐 비교")!.click());
  for (const name of ["a", "b"]) {
    const img = q<HTMLImageElement>(".cmp-wipetop img");
    const setter = vi.spyOn(img, "src", "set");
    act(() => { img.dispatchEvent(new Event("error")); img.dispatchEvent(new Event("error")); });
    expect(img.getAttribute("src")).toBe("/thumb-" + name);
    expect(setter).toHaveBeenCalledTimes(1);
    setter.mockRestore();
    act(() => q<HTMLButtonElement>('[aria-label="1번·2번 바꾸기"]').click());
  }
});
