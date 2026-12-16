// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLang } from "../src/lib/i18n";
import * as timing from "../src/lib/viewTiming";
import { ViewTimeline } from "../src/components/scene/ViewTimeline";
import { flashMsg } from "../src/lib/flash";
import { HttpError } from "../src/lib/http";

vi.mock("../src/lib/flash", () => ({ flashMsg: vi.fn() }));
let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.clearAllMocks(); vi.unstubAllGlobals();
});
it.each([
  [new HttpError(400, "400: missing", "불러올 수 없는 항목이 있습니다(3번째)."), "불러올 수 없는 항목이 있습니다(3번째)."],
  [Object.assign(new Error(), { name: "MergeTimingUnsupportedError" }), "편집한 길이로 저장하려면 MV Hub를 업데이트해 주세요"],
  [new Error("private internal path"), "영상 병합에 실패했습니다"],
])("병합 실패는 안내 1회와 버튼 복구", async (error, message) => {
  const download = vi.fn().mockRejectedValue(error);
  act(() => root.render(<ViewTimeline clips={[]} onClose={() => {}} onDownload={download} />));
  await act(async () => host.querySelector<HTMLButtonElement>(".vtl-dl")!.click());
  expect(download).toHaveBeenCalledTimes(1);
  expect(flashMsg).toHaveBeenCalledExactlyOnceWith(message);
  expect(host.querySelector<HTMLButtonElement>(".vtl-dl")!.disabled).toBe(false);
});
it("성공은 순서 유지, 중복 요청 금지, 실패 안내 없음", async () => {
  let finish!: () => void;
  const download = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
  const clips = [{ url: "/media/2.png", type: "image" as const }, { url: "/media/1.png", type: "image" as const }];
  act(() => root.render(<ViewTimeline clips={clips} onClose={() => {}} onDownload={download} />));
  act(() => host.querySelector<HTMLButtonElement>(".vtl-dl")!.click());
  const button = host.querySelector<HTMLButtonElement>(".vtl-dl")!;
  expect(button.disabled).toBe(true);
  act(() => button.click());
  expect(download).toHaveBeenCalledExactlyOnceWith(["/media/2.png", "/media/1.png"], "timeline");
  await act(async () => finish());
  expect(button.disabled).toBe(false);
  expect(flashMsg).not.toHaveBeenCalled();
});

// 2026-12-10 길이 조절: 길이를 건드린 View 만 길이를 싣는다(클립 열쇠로 찾은 저장 길이 · Time · 반복)
it("길이를 건드린 View 는 클립 길이·Time·반복을 함께 보낸다", async () => {
  const download = vi.fn().mockResolvedValue(undefined);
  const clips = [{ url: "/media/2.png", type: "image" as const, key: "g2" }, { url: "/media/1.png", type: "image" as const, key: "g1" }];
  act(() => root.render(<ViewTimeline clips={clips} onClose={() => {}} onDownload={download} timing={{ total: 8, loop: true, durs: { g1: 1.5 } }} />));
  expect(host.querySelector(".vtl-chip")!.textContent).toBe("빈 칸 3.5s");
  await act(async () => host.querySelector<HTMLButtonElement>(".vtl-dl")!.click());
  expect(download).toHaveBeenCalledExactlyOnceWith(["/media/2.png", "/media/1.png"], "timeline", { durs: [3, 1.5], total: 8, loop: true });
});

it("[맞추기]는 모든 클립을 같은 비율로 늘여 Time 에 맞추고 카드에 남긴다", () => {
  vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1);
  const save = vi.fn();
  const clips = [{ url: "/media/1.png", type: "image" as const }, { url: "/media/2.png", type: "image" as const }];
  act(() => root.render(<ViewTimeline clips={clips} onClose={() => {}} timing={{ total: 9 }} onTimingChange={save} />));
  act(() => host.querySelector<HTMLButtonElement>(".vtl-fit")!.click());
  expect(save).toHaveBeenCalledExactlyOnceWith({ total: 9, durs: { "/media/1.png": 4.5, "/media/2.png": 4.5 } });
  expect(host.querySelector(".vtl-chip")).toBeNull(); // 맞으면 칩·[맞추기]가 사라진다
  expect(host.querySelector(".vtl-fit")).toBeNull();
});

// 8회차(2026-10-11 Codex 통합 검토): 창의 Space 처리가 무조건 재생/정지로 가져가, Tab 으로 찾아간 닫기·음소거 단추를 키보드로 못 눌렀다.
it("Tab 으로 찾아간 단추의 Space 는 그 단추의 키다 — 마우스로 누른 단추·음량 막대에 초점이 남아 있을 때는 여전히 재생/정지", () => {
  const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1);
  const clips = [{ url: "/media/1.png", type: "image" as const }, { url: "/media/2.png", type: "image" as const }];
  act(() => root.render(<ViewTimeline clips={clips} onClose={() => {}} />));
  const shown = () => host.querySelector(".vtl-play")!.getAttribute("aria-label"); // 아이콘은 SVG — 상태는 이름표로
  const space = (target: EventTarget) => {
    const event = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });
    act(() => { target.dispatchEvent(event); });
    return event.defaultPrevented;
  };
  const mute = host.querySelector<HTMLButtonElement>(".vtl-mute")!;
  const before = shown();
  act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true })); mute.focus(); }); // Tab 으로 옮겨 온 초점
  expect(space(mute)).toBe(false); // 가져가지 않는다 — 브라우저가 그 단추를 누른다
  expect(shown()).toBe(before);
  act(() => { mute.dispatchEvent(new Event("pointerdown", { bubbles: true })); }); // 마우스로 눌러 남은 초점
  expect(space(mute)).toBe(true);
  expect(shown()).not.toBe(before);
  const volume = host.querySelector<HTMLInputElement>('input[type="range"]')!;
  const paused = shown();
  act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true })); volume.focus(); });
  expect(space(volume)).toBe(true); // 막대는 Space 로 하는 일이 없다 — 재생/정지
  expect(shown()).not.toBe(paused);
  // 길게 눌린 Space(반복 keydown)는 막기만 한다 — 재생/정지가 반복마다 뒤집히지 않는다(조작 규칙 38)
  const now = shown();
  const held = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true, repeat: true });
  act(() => { volume.dispatchEvent(held); });
  expect([held.defaultPrevented, shown()]).toEqual([true, now]);
  raf.mockRestore();
});

// 55회차(Codex): 숨긴 탭에서는 rAF 가 멈춘다 — 돌아온 첫 틱이 숨어 있던 시간을 한 번에 더해 이미지 클립이 곧바로 넘어갔다.
it("탭을 숨겼다 돌아온 첫 틱은 숨어 있던 시간을 더하지 않는다(이미지 클립이 넘어가지 않는다)", () => {
  const ticks: FrameRequestCallback[] = [];
  const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => ticks.push(callback));
  const clips = [{ url: "/media/1.png", type: "image" as const }, { url: "/media/2.png", type: "image" as const }];
  act(() => root.render(<ViewTimeline clips={clips} onClose={() => {}} />));
  act(() => { ticks[ticks.length - 1](performance.now() + 10 * 60_000); }); // 10분 숨겼다 돌아온 첫 틱
  expect(parseFloat(host.querySelector<HTMLElement>(".vtl-playhead")!.style.left)).toBeLessThan(10); // 둘째 클립(50%)으로 넘어가지 않았다
  raf.mockRestore();
});

it("상자 오른쪽 끝을 끌면 그 클립 길이 — 놓을 때 한 번만 카드에 남긴다", () => {
  vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1);
  const save = vi.fn();
  const clips = [{ url: "/media/1.png", type: "image" as const, key: "g1" }, { url: "/media/2.png", type: "image" as const, key: "g2" }];
  act(() => root.render(<ViewTimeline clips={clips} onClose={() => {}} onTimingChange={save} />));
  const track = host.querySelector<HTMLElement>(".vtl-track")!;
  vi.spyOn(track, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, right: 600, bottom: 40, width: 600, height: 40, x: 0, y: 0, toJSON: () => ({}) } as DOMRect); // 6초 = 600px
  const handle = host.querySelectorAll<HTMLElement>(".vtl-clip-hdl")[0];
  act(() => { handle.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, clientX: 300 })); });
  act(() => { window.dispatchEvent(new MouseEvent("mousemove", { clientX: 400, buttons: 1 })); });
  act(() => { window.dispatchEvent(new MouseEvent("mousemove", { clientX: 450, buttons: 1 })); });
  expect(save).not.toHaveBeenCalled(); // 끄는 동안은 화면만
  expect(host.querySelectorAll(".vtl-clip-du")[0].textContent).toBe("4.5s");
  act(() => { window.dispatchEvent(new MouseEvent("mouseup")); });
  expect(save).toHaveBeenCalledExactlyOnceWith({ durs: { g1: 4.5 } });
  expect(host.querySelector<HTMLElement>(".vtl-playhead")!.style.left).toBe("0%"); // 끌기는 재생 위치를 옮기지 않는다
});

it("mouseup 을 놓친 타임라인 끌기는 단추를 뗀 마우스를 따라오지 않는다", () => {
  const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1);
  const clips = [{ url: "/media/1.png", type: "image" as const }, { url: "/media/2.png", type: "image" as const }];
  act(() => root.render(<ViewTimeline clips={clips} onClose={() => {}} />));
  const track = host.querySelector<HTMLElement>(".vtl-track")!;
  vi.spyOn(track, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, right: 1000, bottom: 40, width: 1000, height: 40, x: 0, y: 0, toJSON: () => ({}) } as DOMRect);
  const at = () => host.querySelector<HTMLElement>(".vtl-playhead")!.style.left;
  const move = (clientX: number, buttons: number) => act(() => { window.dispatchEvent(new MouseEvent("mousemove", { clientX, buttons })); });
  act(() => { track.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, clientX: 100 })); });
  move(300, 1);
  const kept = at();
  expect(kept).toBe("30%");
  move(800, 0); // mouseup 을 놓쳤다
  move(900, 0);
  move(700, 1); // 다른 것을 누른 채의 움직임도
  expect(at()).toBe(kept);
  raf.mockRestore();
});

// Jay 12-11 시안 v6 — 미디어 비교 창과 같은 자리: 전체화면은 재생 줄 오른쪽 끝, 소리는 선 아이콘, 가운데 처음으로·한 프레임.
it("재생 줄 단추 자리가 미디어 비교 창과 같다", () => {
  vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1);
  const clips = [{ url: "/media/1.png", type: "image" as const }, { url: "/media/2.png", type: "image" as const }];
  act(() => root.render(<ViewTimeline clips={clips} onClose={() => {}} />));
  expect(host.querySelector('.vtl-hd [aria-label="전체화면"]')).toBeNull();
  const right = host.querySelector(".vtl-controls .vtl-vol")!;
  expect(right.lastElementChild!.getAttribute("aria-label")).toBe("전체화면");
  expect(host.querySelector(".vtl-mute svg")).not.toBeNull();
  expect(host.textContent).not.toMatch(/🔊|🔇/);
  const center = [...host.querySelectorAll(".vtl-center [aria-label]")].map((b) => b.getAttribute("aria-label"));
  expect(center).toEqual(["처음으로", "한 프레임 뒤", "재생", "한 프레임 앞"].map((x) => (x === "재생" ? center[2] : x)));
  // 한 프레임 앞 = 멈추고 1/24초
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="한 프레임 앞"]')!.click());
  expect(host.querySelector(".vtl-play")!.getAttribute("aria-label")).toBe("재생");
  expect(host.querySelector(".vtl-now")!.textContent).toBe("00:00:00:01");
});
const movie = [{ url: "/movie.mp4", type: "video" as const }];
const button = () => host.querySelector<HTMLButtonElement>(".vtl-dl")!;
function watchMetadata() {
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  const create = vi.spyOn(document, "createElement");
  return () => create.mock.results.map(r => r.value).filter(el => el instanceof HTMLVideoElement && el !== host.querySelector("video")).at(-1) as HTMLVideoElement;
}
it("영어 설정에서 길이 확인과 재시도 버튼을 번역한다", () => {
  const probe = watchMetadata();
  act(() => root.render(<ViewTimeline clips={movie} onClose={vi.fn()} onDownload={vi.fn()} timing={{ total: 8 }} />));
  act(() => setLang("en"));
  try {
    expect.soft(button().textContent).toBe("Checking duration");
    act(() => { probe().dispatchEvent(new Event("error")); });
    expect(host.querySelector(".vtl-retry")?.textContent).toBe("Could not read duration · Retry");
  } finally { act(() => setLang("ko")); }
});

it.each(["error", "infinite"])("Time 측정 대기·실패·재시도 후 확정값으로 병합 %s", async mode => {
  const probe = watchMetadata(), download = vi.fn();
  act(() => root.render(<ViewTimeline clips={movie} onClose={vi.fn()} onDownload={download} timing={{ total: 8 }} />));
  act(() => button().click());
  expect(download).not.toHaveBeenCalled();
  expect(button().disabled).toBe(true);
  Object.defineProperty(probe(), "duration", { value: Infinity });
  act(() => { probe().dispatchEvent(new Event(mode === "error" ? "error" : "loadedmetadata")); });
  expect(button().disabled).toBe(true);
  expect(host.textContent).toContain("길이 확인 실패");
  act(() => host.querySelector<HTMLButtonElement>(".vtl-retry")!.click());
  Object.defineProperty(probe(), "duration", { value: 4 });
  act(() => { probe().dispatchEvent(new Event("loadedmetadata")); });
  await act(async () => button().click());
  expect(download).toHaveBeenCalledExactlyOnceWith(["/movie.mp4"], "timeline", { durs: [4], total: 8, loop: false });
});
it("저장 길이와 일반 병합은 영상 측정을 기다리지 않는다", async () => {
  const probe = watchMetadata(), download = vi.fn();
  act(() => root.render(<ViewTimeline clips={movie} onClose={vi.fn()} onDownload={download} timing={{ total: 8, durs: { "/movie.mp4": 6 } }} />));
  act(() => { probe().dispatchEvent(new Event("error")); });
  await act(async () => button().click());
  expect(download).toHaveBeenCalledWith(["/movie.mp4"], "timeline", { durs: [6], total: 8, loop: false });
  act(() => root.render(<ViewTimeline key="plain" clips={movie} onClose={vi.fn()} onDownload={download} />));
  await act(async () => button().click());
  expect(download).toHaveBeenLastCalledWith(["/movie.mp4"], "timeline");
});
it("불가능한 맞추기는 안내만 하고 저장하지 않는다", () => {
  const save = vi.fn();
  act(() => root.render(<ViewTimeline clips={["a", "b"].map(url => ({ url, type: "image" }))} onClose={vi.fn()} timing={{ total: 0.1 }} onTimingChange={save} />));
  act(() => host.querySelector<HTMLButtonElement>(".vtl-fit")!.click());
  expect(save).not.toHaveBeenCalled();
  expect(flashMsg).toHaveBeenCalledTimes(1);
});
it.each(["", "2"])("빈 칸 4초에서 Time 변경 후 유효 구간으로 복귀 '%s'", value => {
  act(() => root.render(<ViewTimeline clips={[{ url: "a", type: "image" }]} onClose={vi.fn()} timing={{ total: 5 }} />));
  const track = host.querySelector<HTMLElement>(".vtl-track")!;
  vi.spyOn(track, "getBoundingClientRect").mockReturnValue({ left: 0, width: 500 } as DOMRect);
  act(() => { track.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: 400 })); window.dispatchEvent(new MouseEvent("mouseup")); });
  expect(host.querySelector(".vtl-now")!.textContent).toBe("00:00:04:00");
  if (value) act(() => host.querySelector<HTMLButtonElement>(".vtl-play")!.click());
  changeTotal(value);
  expect(host.querySelector(".vtl-stage img")).toBeTruthy();
  expect(host.querySelector(".vtl-now")!.textContent).toBe(value ? "00:00:02:00" : "00:00:03:00");
  expect(host.querySelector(".vtl-play")!.getAttribute("aria-label")).toBe(value ? "재생" : "정지");
});
it("재생 틱은 시작 위치를 다시 계산하지 않는다", () => {
  const plan = vi.spyOn(timing, "playPlan");
  let tick!: FrameRequestCallback;
  vi.spyOn(window, "requestAnimationFrame").mockImplementation(cb => { tick = cb; return 1; });
  const thumb = vi.fn(() => null);
  act(() => root.render(<ViewTimeline clips={[{ url: "a", type: "image", get thumb() { return thumb(); } }]} onClose={vi.fn()} />));
  thumb.mockClear();
  act(() => tick(performance.now() + 120));
  expect(thumb).not.toHaveBeenCalled();
  expect(plan).toHaveBeenCalledTimes(1);
});

function changeTotal(value: string) {
  const input = host.querySelector<HTMLInputElement>(".vtl-tot-in")!;
  act(() => {
    input.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  act(() => input.blur());
}
it("반복 영상에서 Time이 줄어 잘린 다음 클립은 건너뛰고 영상 시계도 맞춘다", () => {
  const probe = watchMetadata();
  const clips = [...movie, { type: "image" as const, url: "b" }];
  act(() => root.render(<ViewTimeline clips={clips} onClose={vi.fn()} timing={{ total: 9, loop: true, durs: { "/movie.mp4": 6 } }} />));
  Object.defineProperty(probe(), "duration", { value: 2 });
  act(() => { probe().dispatchEvent(new Event("loadedmetadata")); });
  const track = host.querySelector<HTMLElement>(".vtl-track")!;
  vi.spyOn(track, "getBoundingClientRect").mockReturnValue({ left: 0, width: 900 } as DOMRect);
  act(() => { track.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: 700 })); window.dispatchEvent(new MouseEvent("mouseup")); });
  act(() => host.querySelector<HTMLButtonElement>(".vtl-play")!.click());
  changeTotal("3");
  const video = host.querySelector("video")!;
  act(() => { video.dispatchEvent(new Event("loadedmetadata")); video.dispatchEvent(new Event("timeupdate")); });
  expect(video.currentTime).toBe(1);
  expect(host.querySelector(".vtl-now")!.textContent).toBe("00:00:03:00");
});
