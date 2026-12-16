import { afterEach, describe, expect, it, vi } from "vitest";
import { APP_EVENTS } from "../src/lib/appEvents";
import { dropAuthIfCurrent } from "../src/lib/http";
import { connectProgress, resetProgressSocketForTests, progressReconnectDelayMs } from "../src/lib/progressSocket";

// 1008 분기에서 토큰을 지우는지/지키는지를 관찰하기 위해 http 모듈만 목으로 대체한다. 토큰·멈춤은 시험이 바꾼다.
const auth = vi.hoisted(() => ({ token: "t" as string | null, paused: null as string | null }));
vi.mock("../src/lib/http", () => ({
  dropAuthIfCurrent: vi.fn(() => true),
  getAuthToken: () => auth.token,
  getApiPause: () => auth.paused,
  subscribeAuthToken: () => () => {},
  subscribeApiPause: () => () => {},
}));

class FakeWebSocket {
  static OPEN = 1;
  static instances: FakeWebSocket[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number; reason?: string }) => void) | null = null;
  readyState = FakeWebSocket.OPEN;

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(): void {}
  close(): void {}
}

afterEach(() => {
  resetProgressSocketForTests();
  auth.token = "t";
  auth.paused = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  FakeWebSocket.instances = [];
});

describe("connectProgress", () => {
  it("최초 연결에는 중복 reload를 부르지 않고 실제 재연결에만 보정 콜백을 실행한다", () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    vi.stubGlobal("location", { protocol: "http:", host: "127.0.0.1:5173" });
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const onReconnect = vi.fn();
    const off = connectProgress(() => {}, onReconnect);

    expect(FakeWebSocket.instances).toHaveLength(1);
    FakeWebSocket.instances[0].onopen?.();
    expect(onReconnect).not.toHaveBeenCalled();

    FakeWebSocket.instances[0].onclose?.({ code: 1006 });
    vi.advanceTimersByTime(1000);
    expect(FakeWebSocket.instances).toHaveLength(2);
    FakeWebSocket.instances[1].onopen?.();
    expect(onReconnect).toHaveBeenCalledTimes(1);

    off();
  });

  it("최초 연결 시도부터 실패했다면 첫 성공 시 초기 조회 실패를 보정한다", () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    vi.stubGlobal("location", { protocol: "http:", host: "127.0.0.1:5173" });
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const onReconnect = vi.fn();
    const off = connectProgress(() => {}, onReconnect);

    FakeWebSocket.instances[0].onclose?.({ code: 1006 });
    vi.advanceTimersByTime(1000);
    FakeWebSocket.instances[1].onopen?.();
    expect(onReconnect).toHaveBeenCalledTimes(1);

    off();
  });

  it("인증 정책 종료 1008은 재연결을 멈추고 로그인 만료를 사용자에게 알린다", () => {
    vi.useFakeTimers();
    vi.stubGlobal("location", { protocol: "http:", host: "192.168.1.199:8010" });
    vi.stubGlobal("WebSocket", FakeWebSocket);
    class TestCustomEvent<T> extends Event {
      detail: T | undefined;
      constructor(type: string, init?: { detail?: T }) {
        super(type);
        this.detail = init?.detail;
      }
    }
    const eventTarget = new EventTarget();
    vi.stubGlobal("window", eventTarget);
    vi.stubGlobal("CustomEvent", TestCustomEvent);
    const authRequired = vi.fn();
    const flash = vi.fn();
    window.addEventListener(APP_EVENTS.authRequired, authRequired);
    window.addEventListener(APP_EVENTS.flash, flash);
    const off = connectProgress(() => {});

    FakeWebSocket.instances[0].onclose?.({ code: 1008, reason: "authentication required" });
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(authRequired).toHaveBeenCalledTimes(1);
    expect(flash).toHaveBeenCalledTimes(1);
    expect(dropAuthIfCurrent).toHaveBeenCalledWith("t");

    off();
    window.removeEventListener(APP_EVENTS.authRequired, authRequired);
    window.removeEventListener(APP_EVENTS.flash, flash);
  });

  it("구서버의 reason 없는 1008은 기존 인증 실패 처리로 폴백한다(하위호환)", () => {
    vi.useFakeTimers();
    vi.stubGlobal("location", { protocol: "http:", host: "192.168.1.199:8010" });
    vi.stubGlobal("WebSocket", FakeWebSocket);
    class TestCustomEvent<T> extends Event {
      detail: T | undefined;
      constructor(type: string, init?: { detail?: T }) {
        super(type);
        this.detail = init?.detail;
      }
    }
    const eventTarget = new EventTarget();
    vi.stubGlobal("window", eventTarget);
    vi.stubGlobal("CustomEvent", TestCustomEvent);
    const authRequired = vi.fn();
    window.addEventListener(APP_EVENTS.authRequired, authRequired);
    const off = connectProgress(() => {});

    FakeWebSocket.instances[0].onclose?.({ code: 1008, reason: "" });
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(authRequired).toHaveBeenCalledTimes(1);
    expect(dropAuthIfCurrent).toHaveBeenCalledWith("t");

    off();
    window.removeEventListener(APP_EVENTS.authRequired, authRequired);
  });

  it("AUTH-off 로컬 전용 거부(1008)는 토큰을 지키고 로그인 화면 대신 정책 안내만 띄운다", () => {
    vi.useFakeTimers();
    vi.stubGlobal("location", { protocol: "http:", host: "192.168.1.199:8010" });
    vi.stubGlobal("WebSocket", FakeWebSocket);
    class TestCustomEvent<T> extends Event {
      detail: T | undefined;
      constructor(type: string, init?: { detail?: T }) {
        super(type);
        this.detail = init?.detail;
      }
    }
    const eventTarget = new EventTarget();
    vi.stubGlobal("window", eventTarget);
    vi.stubGlobal("CustomEvent", TestCustomEvent);
    const authRequired = vi.fn();
    const flash = vi.fn();
    window.addEventListener(APP_EVENTS.authRequired, authRequired);
    window.addEventListener(APP_EVENTS.flash, flash);
    const off = connectProgress(() => {});

    FakeWebSocket.instances[0].onclose?.({ code: 1008, reason: "auth-off-local-only" });
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1); // 재연결도 멈춘다(재시도해도 같은 거부)
    expect(authRequired).not.toHaveBeenCalled();
    expect(dropAuthIfCurrent).not.toHaveBeenCalled();
    expect(flash).toHaveBeenCalledTimes(1);
    expect((flash.mock.calls[0][0] as CustomEvent<string>).detail).toContain("로컬에서만");

    off();
    window.removeEventListener(APP_EVENTS.authRequired, authRequired);
    window.removeEventListener(APP_EVENTS.flash, flash);
  });

  it("서버의 계정 범위 flash 메시지를 기존 사용자 토스트 이벤트로 전달한다", () => {
    vi.useFakeTimers();
    vi.stubGlobal("location", { protocol: "http:", host: "127.0.0.1:5173" });
    vi.stubGlobal("WebSocket", FakeWebSocket);
    class TestCustomEvent<T> extends Event {
      detail: T | undefined;
      constructor(type: string, init?: { detail?: T }) {
        super(type);
        this.detail = init?.detail;
      }
    }
    const eventTarget = new EventTarget();
    vi.stubGlobal("window", eventTarget);
    vi.stubGlobal("CustomEvent", TestCustomEvent);
    const flash = vi.fn();
    const onMessage = vi.fn();
    window.addEventListener(APP_EVENTS.flash, flash);
    const off = connectProgress(onMessage);

    FakeWebSocket.instances[0].onmessage?.({
      data: JSON.stringify({
        type: "flash",
        message: "에이전트 업데이트가 필요합니다.",
      }),
    });

    expect(flash).toHaveBeenCalledTimes(1);
    expect((flash.mock.calls[0][0] as CustomEvent<string>).detail).toBe(
      "에이전트 업데이트가 필요합니다.",
    );
    expect(onMessage).toHaveBeenCalledWith({
      type: "flash",
      message: "에이전트 업데이트가 필요합니다.",
    });

    off();
    window.removeEventListener(APP_EVENTS.flash, flash);
  });

  it("100대가 같은 순간 끊겨도 재연결 시각을 jitter로 분산한다", () => {
    const delays = Array.from({ length: 100 }, (_, index) =>
      progressReconnectDelayMs(1000, () => index / 99),
    );

    expect(Math.min(...delays)).toBe(800);
    expect(Math.max(...delays)).toBe(1200);
    expect(new Set(delays).size).toBeGreaterThan(90);
  });

  it.each([
    { generation_id: "legacy" },
    { generation_id: "first", generation_ids: ["first", "second"], selected_count: 2 },
    { generation_id: "", generation_ids: [], selected_count: 0 },
    { generation_id: "first", generation_ids: ["first"], selected_count: 201, truncated: true },
  ])("Resolve 선택 배열·해제·원본 개수와 구형 ID를 이벤트로 전달한다: %j", (selection) => {
    vi.stubGlobal("location", { protocol: "http:", host: "127.0.0.1:5173" });
    vi.stubGlobal("WebSocket", FakeWebSocket);
    class TestCustomEvent<T> extends Event {
      detail: T | undefined;
      constructor(type: string, init?: { detail?: T }) {
        super(type);
        this.detail = init?.detail;
      }
    }
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("CustomEvent", TestCustomEvent);
    const selected = vi.fn();
    const onMessage = vi.fn();
    window.addEventListener(APP_EVENTS.resolveSelection, selected);
    const off = connectProgress(onMessage);
    const message = { type: "resolve_selection", selection_id: "selection", ...selection };
    FakeWebSocket.instances[0].onmessage?.({ data: JSON.stringify(message) });
    expect(selected).toHaveBeenCalledTimes(1);
    expect((selected.mock.calls[0][0] as CustomEvent).detail).toEqual({
      generationId: selection.generation_id,
      generationIds: "generation_ids" in selection ? selection.generation_ids : undefined,
      selectedCount: "selected_count" in selection ? selection.selected_count : undefined,
      truncated: "truncated" in selection ? selection.truncated : undefined,
      selectionId: "selection",
    });
    expect(onMessage).toHaveBeenCalledWith(message);
    off();
  });

  // Jay 결정 4B(Codex 2차): 연결 뒤 다른 탭에서 새로 로그인했다면 옛 자격의 거부다 — 새 로그인을 지우지 않고 새 자격으로 다시 붙는다.
  it("1008 — 연결할 때의 토큰이 지금 토큰이 아니면 로그인을 지우지 않고 다시 붙는다", () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    vi.stubGlobal("location", { protocol: "http:", host: "192.168.1.199:8010" });
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const off = connectProgress(() => {});
    auth.token = "B"; // 그사이 다른 탭의 새 로그인
    FakeWebSocket.instances[0].onclose?.({ code: 1008, reason: "authentication required" });
    vi.advanceTimersByTime(2000);
    expect(dropAuthIfCurrent).not.toHaveBeenCalled();
    expect(FakeWebSocket.instances).toHaveLength(2);
    off();
  });

  it("1008 — 다른 탭 로그아웃으로 멈춘 탭은 로그인을 지우지도 다시 붙지도 않는다", () => {
    vi.useFakeTimers();
    vi.stubGlobal("location", { protocol: "http:", host: "192.168.1.199:8010" });
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const off = connectProgress(() => {});
    auth.paused = "shared";
    FakeWebSocket.instances[0].onclose?.({ code: 1008, reason: "authentication required" });
    vi.advanceTimersByTime(60_000);
    expect(dropAuthIfCurrent).not.toHaveBeenCalled();
    expect(FakeWebSocket.instances).toHaveLength(1);
    off();
  });
});
it("보드 알림은 공유 연결에서 한 번만 처리하고 재연결 때 새 소켓을 건넨다", () => {
  vi.useFakeTimers();
  vi.stubGlobal("location", { protocol: "http:", host: "localhost" });
  vi.stubGlobal("WebSocket", FakeWebSocket);
  const board = { open: vi.fn(), close: vi.fn(), change: vi.fn() };
  const progress = vi.fn();
  const stop = connectProgress(progress, undefined, board);
  const other = connectProgress(progress);
  expect(FakeWebSocket.instances).toHaveLength(1);
  const [first] = FakeWebSocket.instances;
  const message = { type: "mvboard_running_changed", running: true, seq: 1 };
  first.onopen?.();
  first.onmessage?.({ data: JSON.stringify(message) });
  expect(board.open).toHaveBeenCalledOnce();
  expect(board.change).toHaveBeenCalledExactlyOnceWith(first, message);
  expect(progress).not.toHaveBeenCalled();
  first.onclose?.({ code: 1006 });
  expect(board.close).toHaveBeenCalledWith(first);
  vi.advanceTimersByTime(1300);
  FakeWebSocket.instances[1].onopen?.();
  expect(board.open).toHaveBeenLastCalledWith(FakeWebSocket.instances[1]);
  stop();
  other();
});

it("the shared socket negotiates readiness, scoped to its connection and token", () => {
  vi.useFakeTimers();
  vi.stubGlobal("location", { protocol: "https:", host: "hub.test" });
  vi.stubGlobal("WebSocket", FakeWebSocket);
  const ready = vi.fn(), progress = vi.fn();
  const stop = connectProgress(progress, undefined, undefined, ready);
  const other = connectProgress(progress);
  expect(FakeWebSocket.instances).toHaveLength(1);
  const [first] = FakeWebSocket.instances;
  const send = vi.spyOn(first, "send");
  first.onopen?.();
  expect(send).toHaveBeenCalledWith(JSON.stringify({ type: "team_watch", version: 1 }));
  expect(send).toHaveBeenCalledOnce();
  expect(ready).not.toHaveBeenCalled();
  const status = { data: JSON.stringify({ type: "team_watch_status", version: 1, ready: true }) };
  first.onmessage?.(status);
  expect(ready).toHaveBeenLastCalledWith(true);
  first.onclose?.({ code: 1006 });
  expect(ready).toHaveBeenLastCalledWith(false);
  vi.advanceTimersByTime(1500);
  const next = FakeWebSocket.instances[1];
  next.onopen?.();
  first.onmessage?.(status);
  expect(ready).toHaveBeenLastCalledWith(false);
  next.onmessage?.(status);
  expect(ready).toHaveBeenLastCalledWith(true);
  auth.token = "other";
  next.onmessage?.(status);
  vi.advanceTimersByTime(0);
  expect(ready).toHaveBeenLastCalledWith(false);
  expect(progress).not.toHaveBeenCalled();
  stop();
  other();
});
