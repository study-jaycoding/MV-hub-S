// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 열린 알림 패널의 **상세 재조회**가 미읽음 수가 바뀌어도 계속 돈다.
//
// ★왜(2026-09-12, C-16): 그 효과의 의존성이 `[open, loadComments]` 였는데 `loadComments` 는
//  `[commentUnreadCount, t]` 에 매인다. 미읽음 수가 바뀌면 함수 식별자가 바뀌고, 효과가 다시 돌아
//  **60초 타이머가 처음부터 다시 시작**했다. 그 수를 바꾸는 배지 폴은 **10초 주기**다
//  (`useCommentBadgePoll` 기본값) — 수가 60초보다 자주 바뀌면 재갱신은 **한 번도 일어나지 않는다.**
//
// ★이 시험을 쓰려고 `jsdom` 을 devDependency 로 더했다(빌드 산출물에는 안 들어간다).
//  React 18.3 의 `act` 와 이미 있던 `react-dom/client` 로 충분해 다른 도구는 안 넣었다.

const notificationComments = vi.fn();
const generationStats = vi.fn();

vi.mock("../src/api", () => ({
  api: {
    notificationComments: (...args: unknown[]) => notificationComments(...args),
    markGenCommentSeen: vi.fn().mockResolvedValue(undefined),
    markAllNotificationCommentsSeen: vi.fn().mockResolvedValue(undefined),
    generationStats: (...args: unknown[]) => generationStats(...args),
  },
}));
vi.mock("../src/lib/releaseUpdate", () => ({ getReleaseBellStatus: vi.fn(() => Promise.reject(new Error("없음"))) }));
vi.mock("../src/lib/sharedApi", () => ({ sharedApi: { sharedServerRelocation: vi.fn(() => Promise.reject(new Error("없음"))) } }));
vi.mock("../src/lib/updateNotices", () => ({ updateNoticeApi: { list: vi.fn(() => Promise.reject(new Error("없음"))) } }));

const { NotificationCenter } = await import("../src/components/NotificationCenter");
const { markLibraryStatsApplied } = await import("../src/lib/statsFreshness");

let container: HTMLDivElement;
let root: Root;

function render(props: { commentUnreadCount?: number }) {
  act(() => {
    root.render(
      <NotificationCenter
        commentUnreadCount={props.commentUnreadCount}
        hasUnreadComments={false}
        onOpenComment={() => {}}
        onChanged={() => {}}
      />,
    );
  });
}

beforeEach(() => {
  notificationComments.mockReset();
  notificationComments.mockResolvedValue([]);
  generationStats.mockReset();
  generationStats.mockResolvedValue({ comment_unread: 0, failed: 0 });
  vi.useFakeTimers();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

function openPanel() {
  const bell = container.querySelector("button");
  if (!bell) throw new Error("종 버튼을 못 찾았다 — 컴포넌트가 안 그려졌다");
  act(() => {
    bell.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

describe("열린 알림 패널의 상세 폴", () => {
  it("패널을 열면 상세를 한 번 받는다", () => {
    render({ commentUnreadCount: 0 });
    expect(notificationComments).not.toHaveBeenCalled(); // 닫혀 있으면 안 받는다
    openPanel();
    expect(notificationComments).toHaveBeenCalledTimes(1);
  });

  it("열어 둔 채 60초가 지나면 다시 받는다", () => {
    render({ commentUnreadCount: 0 });
    openPanel();
    notificationComments.mockClear();
    act(() => vi.advanceTimersByTime(60_000));
    expect(notificationComments).toHaveBeenCalledTimes(1);
  });

  it("★미읽음 수가 10초마다 바뀌어도 60초 재갱신이 살아 있다", () => {
    // 종전 코드는 여기서 타이머가 매번 초기화돼 **한 번도** 재조회하지 않았다.
    render({ commentUnreadCount: 0 });
    openPanel();
    notificationComments.mockClear();

    for (let i = 1; i <= 6; i++) {
      act(() => vi.advanceTimersByTime(10_000));
      render({ commentUnreadCount: i }); // 배지 폴이 새 값을 내려 준 것과 같은 렌더
    }
    // 60초를 지났으니 최소 한 번은 돌았어야 한다
    expect(notificationComments.mock.calls.length).toBeGreaterThanOrEqual(1);
  });

  it("숨은 창에서는 재갱신하지 않는다(기존 계약)", () => {
    render({ commentUnreadCount: 0 });
    openPanel();
    notificationComments.mockClear();
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    act(() => vi.advanceTimersByTime(180_000));
    expect(notificationComments).not.toHaveBeenCalled();
  });

  // 70회차 격리 실측 — 닫힌 벨의 60초 배지 폴링이 라이브러리가 방금(0.4~1.5초 전) 받은 통계를 또 물었다. 벨 숫자는 그것을 props 로 받는다.
  it("badge poll skips the stats request when the library applied stats within 10 seconds — asks again once they are older", () => {
    render({ commentUnreadCount: 0 });
    expect(generationStats).toHaveBeenCalledTimes(1); // 처음 열 때는 묻는다(라이브러리가 아직 안 받았다)
    act(() => vi.advanceTimersByTime(55_000));
    markLibraryStatsApplied(); // 라이브러리가 5초 전에 받았다
    act(() => vi.advanceTimersByTime(5_000)); // 60초 폴링
    expect(generationStats).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(60_000)); // 라이브러리 것이 65초 묵었다
    expect(generationStats).toHaveBeenCalledTimes(2);
  });

  // Codex 70회차 리뷰 P2 — 라이브러리 0 → 벨이 스스로 받은 1 → 다른 곳에서 읽음 → 라이브러리는 새 0 을 받았지만 props 도 0 이라 동기화가 안 돈다.
  //  그때 '라이브러리가 방금 받았다'만 보고 건너뛰면 벨은 1 인 채 남았다.
  it("does not skip while the bell shows a different number than the library's stats", async () => {
    generationStats.mockResolvedValueOnce({ unread_count: 1, failed: 0 });
    render({ commentUnreadCount: 0 });
    await act(async () => {}); // 벨 스스로 받은 1
    expect(container.textContent).toContain("1");
    act(() => vi.advanceTimersByTime(55_000));
    markLibraryStatsApplied(); // 라이브러리는 새 0 을 받았다(props 0 그대로)
    await act(async () => { vi.advanceTimersByTime(5_000); }); // 60초 폴링 — 다르니 묻는다
    expect(generationStats).toHaveBeenCalledTimes(2);
  });

  it("패널을 닫으면 폴이 멈춘다", () => {
    render({ commentUnreadCount: 0 });
    openPanel();
    openPanel(); // 다시 눌러 닫는다
    notificationComments.mockClear();
    act(() => vi.advanceTimersByTime(180_000));
    expect(notificationComments).not.toHaveBeenCalled();
  });
});

it("버전은 300초, 공지는 60초마다 확인하고 숨김 복귀 때 한 번 갱신한다", async () => {
  const { getReleaseBellStatus } = await import("../src/lib/releaseUpdate");
  const { updateNoticeApi } = await import("../src/lib/updateNotices");
  vi.clearAllMocks();
  render({});
  act(() => vi.advanceTimersByTime(60_000));
  expect(getReleaseBellStatus).toHaveBeenCalledTimes(1);
  expect(updateNoticeApi.list).toHaveBeenCalledTimes(2);
  act(() => vi.advanceTimersByTime(240_000));
  expect(getReleaseBellStatus).toHaveBeenCalledTimes(2);
  function visibility(value: string) {
    Object.defineProperty(document, "visibilityState", { value, configurable: true });
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
  }
  visibility("hidden");
  act(() => vi.advanceTimersByTime(300_000));
  expect(updateNoticeApi.list).toHaveBeenCalledTimes(6);
  visibility("visible");
  expect(getReleaseBellStatus).toHaveBeenCalledTimes(3);
  expect(updateNoticeApi.list).toHaveBeenCalledTimes(7);
});

it("늦게 도착한 이전 버전은 로컬 읽음 기록을 쓰지 않는다", async () => {
  const { getReleaseBellStatus } = await import("../src/lib/releaseUpdate");
  const { STORAGE_KEYS } = await import("../src/lib/storageKeys");
  let finish!: (status: { current_version: string; updated_at: string }) => void;
  vi.mocked(getReleaseBellStatus)
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce({ current_version: "new", updated_at: "now" });
  render({});
  await act(async () => { await vi.advanceTimersByTimeAsync(300000); });
  await act(async () => { finish({ current_version: "old", updated_at: "before" }); });
  expect(localStorage.getItem(STORAGE_KEYS.notificationCurrentVersion)).toBe("new");
  localStorage.removeItem(STORAGE_KEYS.notificationCurrentVersion);
});
