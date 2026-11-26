// @vitest-environment jsdom
// 통째 캔버스 분리 창도 실제 main.tsx 부팅에서 회수 손잡이(prepare)를 단다. 허브 공책 임대 넘기기의 회수가 이 손잡이로 창을 거둔다 —
//  메인 창에만 달면 회수가 매번 시간 초과로 끝난다(docs/status/캔버스_통째창_회수손잡이_재현_2026-11-27.md).
import { afterEach, beforeEach, expect, it, vi } from "vitest";

type Port = { prepare?: (context: undefined, request: string, deadline: number) => Promise<boolean> };
class FakeChannel {
  static open: FakeChannel[] = [];
  onmessage: ((event: { data: unknown }) => void) | null = null;
  constructor(public name: string) { FakeChannel.open.push(this); }
  postMessage() {}
  close() {}
}
const portOf = () => (window as unknown as { __mvhubCanvasMemory?: Port }).__mvhubCanvasMemory;

beforeEach(() => {
  FakeChannel.open = [];
  vi.stubGlobal("BroadcastChannel", FakeChannel);
  vi.spyOn(window, "close").mockImplementation(() => {});
  window.name = "contenthub-canvas";
  window.history.replaceState(null, "", "/?embed=canvas");
  document.body.innerHTML = '<div id="root"></div>';
  vi.resetModules();
  vi.doMock("react-dom/client", () => ({ createRoot: () => ({ render: vi.fn() }) }));
  vi.doMock("../src/lib/sceneWriter", () => ({ flushSceneWriterInput: vi.fn(), startSceneWriter: vi.fn() }));
  vi.doMock("../src/lib/sceneBoot", async original => ({ ...await original<typeof import("../src/lib/sceneBoot")>(), bootSceneStore: () => new Promise(() => {}) }));
});
afterEach(() => {
  window.name = "";
  window.history.replaceState(null, "", "/");
  Reflect.deleteProperty(navigator, "locks");
  Reflect.deleteProperty(window, "__mvhubCanvasMemory");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.doUnmock("react-dom/client");
  vi.doUnmock("../src/lib/sceneWriter");
  vi.doUnmock("../src/lib/sceneBoot");
});

it("통째 캔버스 창의 실제 부팅도 회수 손잡이를 달고, writer-collect 방송이 그 prepare 를 같은 요청·마감으로 부른다", async () => {
  Object.defineProperty(navigator, "locks", { configurable: true, value: {
    query: async () => ({ held: [], pending: [] }),
    request: (_name: string, second: unknown, third?: () => unknown) => Promise.resolve().then(third ?? (second as () => unknown)),
  } });
  await import("../src/main");
  const port = portOf();
  expect(typeof port?.prepare).toBe("function");
  // 잠금을 받은 뒤 announceCanvasWindow 가 캔버스 채널을 연다
  await vi.waitFor(() => expect(FakeChannel.open.some(channel => channel.name === "mvhub-canvas-window" && channel.onmessage)).toBe(true));
  const prepare = vi.fn(async () => false);
  port!.prepare = prepare;
  const deadline = Date.now() + 4500;
  FakeChannel.open.find(channel => channel.name === "mvhub-canvas-window")!.onmessage!({ data: { type: "writer-collect", request: "collect-1", deadline } });
  expect(prepare).toHaveBeenCalledExactlyOnceWith(undefined, "collect-1", deadline);
});

it("대조: 잠금 없는 주소의 캔버스 창은 부팅 전에 물러나 손잡이가 없다 — 위 시험이 손잡이 없음을 잡을 수 있다", async () => {
  await import("../src/main");
  expect(window.close).toHaveBeenCalled();
  expect(portOf()).toBeUndefined();
});
