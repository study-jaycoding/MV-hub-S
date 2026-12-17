// @vitest-environment jsdom
// 머리줄 아이콘 단추(Jay 2026-10-26) — 편집을 가운데 탭 줄에서 빼서 Assets 왼쪽에 두고, 편집·Assets·관리는 글자 없는 아이콘 단추.
//  켜짐(.lit — 선 그림 대신 투톤 그림): 편집 = 편집 탭이 열린 동안 · Assets·관리 = 그 별도 창이 떠 있는 동안. 라임 테두리(.on)는 없다.
//  켜진 단추를 다시 누르면: 편집 = 밑의 탭을 누른 것과 같게 떠남 · 관리 창 = 닫음 · Assets 창 = 닫지 않고 앞으로(12-16).
import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 가짜는 바깥 경계(서버 호출)에만 — 응답은 전부 '아직 안 옴'(머리줄의 틀과 단추는 응답 없이도 그려진다).
vi.mock("../src/api", () => {
  const pending = () => new Promise(() => {});
  return { api: new Proxy({}, { get: () => pending }) };
});
// 알림 종을 눌러 패널을 열 때 부르는 곳들 — 실패로 돌려준다(알림 시험과 같은 가짜)
vi.mock("../src/lib/releaseUpdate", () => ({ getReleaseBellStatus: vi.fn(() => Promise.reject(new Error("없음"))) }));
vi.mock("../src/lib/sharedApi", () => ({ sharedApi: { sharedServerRelocation: vi.fn(() => Promise.reject(new Error("없음"))) } }));
vi.mock("../src/lib/updateNoticeApi", () => ({ updateNoticeApi: { list: vi.fn(() => Promise.reject(new Error("없음"))) } }));

import { TopBar } from "../src/components/TopBar";
import { setLang, t } from "../src/lib/i18n";
import { bringCanvasForward, EMBED_MODES, isCanvasFloating, openEmbedWindow, setHubCanvasPaused } from "../src/lib/popupWindows";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const noop = () => {};

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function bar(props: Partial<Parameters<typeof TopBar>[0]> = {}) {
  return (
    <TopBar filters={{ tab: "my" } as never} onTab={noop} onSearch={noop} onWorkspaceSwitched={noop}
      workspaceContext={{ scope: "personal", id: null, name: null } as never} onWorkspaceContextChange={noop} onImported={noop}
      onOpenAssets={noop} onOpenAdmin={noop} hasUnreadComments={false} onOpenNotificationComment={noop} onNotificationsChanged={noop}
      {...props} />
  );
}
// 편집·Assets·관리(캡슐의 바로 아래 단추) — 알림 종은 .notification-center 안이라 따로 본다
const iconButtons = () => [...host.querySelectorAll<HTMLButtonElement>(".topbar .top-ic-group > .top-ic-btn")];
const bell = () => host.querySelector<HTMLButtonElement>(".topbar .top-ic-group > .notification-center > .top-ic-btn.notification-bell")!;
const lit = () => iconButtons().map((b) => b.classList.contains("lit"));

describe("머리줄 아이콘 단추", () => {
  it("캔버스 도움말은 두 언어에서 캔버스와 히스토리를 안내한다", () => {
    act(() => root.render(bar()));
    const tab = host.querySelector<HTMLButtonElement>(".tabs button:nth-child(3)")!;
    try {
      expect(tab.title).toBe("캔버스 · 히스토리 뷰");
      act(() => setLang("en"));
      expect(tab.title).toBe("Canvas & History view");
    } finally { act(() => setLang("ko")); }
  });

  it("다른 브라우저가 편집 중이거나 창이 닫히면 탭 이동, 이 창이 연 살아 있는 창만 앞으로", () => {
    const onTab = vi.fn();
    const popup = { closed: false, focus: vi.fn(), addEventListener: vi.fn() };
    vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window);
    Object.defineProperty(navigator, "locks", { configurable: true, value: {} });
    try {
      setHubCanvasPaused(true);
      act(() => root.render(bar({ canvasFloating: isCanvasFloating(), onRaiseCanvas: bringCanvasForward, onTab })));
      const tab = host.querySelector<HTMLButtonElement>(".tabs button:nth-child(3)")!;
      act(() => tab.click());
      expect(onTab.mock.calls).toEqual([["compose"]]);
      expect(isCanvasFloating()).toBe(true);
      setHubCanvasPaused(false);
      act(() => openEmbedWindow(EMBED_MODES.canvas));
      popup.focus.mockClear();
      act(() => tab.click());
      expect(popup.focus).toHaveBeenCalledOnce();
      popup.closed = true;
      act(() => tab.click());
      expect(onTab.mock.calls).toEqual([["compose"], ["compose"]]);
      expect(popup.focus).toHaveBeenCalledOnce();
    } finally {
      popup.closed = true;
      setHubCanvasPaused(false);
      Reflect.deleteProperty(navigator, "locks");
    }
  });

  it("선 그림 색은 탭 글자와 같다 — 평소 회색(--muted) · 마우스를 올리면 밝게(--text), 따로 흐리게 하지 않는다", () => {
    const css = readFileSync(new NodeURL("../src/styles/app-shell.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.tabs button \{[^}]*color: var\(--muted\)/);
    expect(css).toContain(".tabs button:hover { color: var(--text); }");
    expect(css).toMatch(/\.top-ic-btn \{[^}]*\n {2}color: var\(--muted\)/);
    expect(css).toMatch(/\.top-ic-btn:hover \{[^}]*[ ]color: var\(--text\)/);
    expect(css).not.toMatch(/\.top-ic-line \{[^}]*opacity/);
  });

  it("가운데 탭 줄에 편집이 없고, 검색 뒤에 편집·Assets·관리 순서의 글자 없는 아이콘 단추가 있다 — 누르면 제 일을 한다", () => {
    const onOpenEdit = vi.fn(), onOpenAssets = vi.fn(), onOpenManage = vi.fn();
    act(() => root.render(bar({ onOpenEdit, onOpenAssets, onOpenManage })));
    const tabs = [...host.querySelectorAll(".tabs button")].map((b) => b.textContent);
    expect(tabs).toEqual([t("워크스페이스"), t("공유 & 리뷰"), t("캔버스")]);
    const buttons = iconButtons();
    expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual([t("편집"), "Assets", t("프로젝트 관리 — 별도 창")]);
    expect(buttons.map((b) => b.textContent)).toEqual(["", "", ""]); // 글자 없음 — 이름은 title·aria-label
    expect(buttons.every((b) => b.title)).toBe(true);
    // 한 캡슐(.top-ic-group — 시안 G3) 안에: 첫 칸 검색칸(B′) · 편집·Assets·관리 · 끝 칸 알림 종(B안)
    const group = host.querySelector(".topbar .top-ic-group")!;
    expect([...group.children]).toEqual([host.querySelector(".topbar .topbar-search"), ...buttons, host.querySelector(".topbar .notification-center")]);
    expect(bell()).toBeTruthy();
    // 단추마다(종 포함) 평소(선)·켜짐(투톤) 그림을 둘 다 갖고 있다
    for (const b of [...buttons, bell()]) expect([b.querySelectorAll(".top-ic-line").length, b.querySelectorAll(".top-ic-lit").length]).toEqual([1, 1]);
    // 투톤 앞면 그라데이션 id 가 단추마다 다르다(같은 문서에서 겹치면 엉뚱한 색이 칠해진다)
    const gradIds = [...buttons, bell()].flatMap((b) => [...b.querySelectorAll("linearGradient")].map((g) => g.id));
    expect(gradIds).toHaveLength(4);
    expect(new Set(gradIds).size).toBe(4);
    act(() => buttons[0].click());
    act(() => buttons[1].click());
    act(() => buttons[2].click());
    expect([onOpenEdit.mock.calls.length, onOpenAssets.mock.calls.length, onOpenManage.mock.calls.length]).toEqual([1, 1, 1]);
  });

  it("편집·관리 연결이 없으면(관리 플래그 꺼짐 등) 그 단추는 없다 — 캡슐엔 검색칸·Assets·끝 칸 알림 종만 남는다", () => {
    act(() => root.render(bar()));
    expect(iconButtons().map((b) => b.getAttribute("aria-label"))).toEqual(["Assets"]);
    const group = host.querySelector(".topbar .top-ic-group")!;
    expect([...group.children].map((el) => el.className.trim())).toEqual(["assets-search topbar-search", "top-ic-btn assets-btn", "notification-center"]);
  });

  it("릴리스 빌드(개발 서버 아님)에서는 편집 단추를 숨긴다 — Assets·관리는 그대로(Jay 12-17)", () => {
    vi.stubEnv("DEV", false);
    try {
      act(() => root.render(bar({ onOpenEdit: noop, onOpenManage: noop })));
      expect(iconButtons().map((b) => b.getAttribute("aria-label"))).toEqual(["Assets", t("프로젝트 관리 — 별도 창")]);
    } finally { vi.unstubAllEnvs(); }
  });

  it("캡슐 첫 칸 검색칸에 치면 검색한다(0.3초 뒤 · Enter 는 바로)", () => {
    vi.useFakeTimers();
    const onSearch = vi.fn();
    act(() => root.render(bar({ onSearch })));
    const input = host.querySelector<HTMLInputElement>(".top-ic-group > .topbar-search input")!;
    const type = (value: string) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    act(() => type("e001"));
    expect(onSearch).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(300); });
    expect(onSearch).toHaveBeenLastCalledWith("e001");
    act(() => type("e001 c0010"));
    act(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(onSearch).toHaveBeenLastCalledWith("e001 c0010");
  });

  it("알림 종은 캡슐 끝 칸 — 알림 창이 열린 동안만 켜지고(투톤), 다시 누르면 꺼진다 · 다른 단추는 그대로", () => {
    act(() => root.render(bar({ onOpenEdit: noop, onOpenManage: noop })));
    expect([bell().classList.contains("lit"), bell().getAttribute("aria-expanded")]).toEqual([false, "false"]);
    act(() => bell().click());
    expect([bell().classList.contains("lit"), bell().getAttribute("aria-expanded")]).toEqual([true, "true"]);
    expect(lit()).toEqual([false, false, false]);
    act(() => bell().click());
    expect([bell().classList.contains("lit"), bell().getAttribute("aria-expanded")]).toEqual([false, "false"]);
  });

  it("편집 탭이 열린 동안만 편집 단추가 켜진다 — 라임 테두리(.on)는 붙지 않는다", () => {
    act(() => root.render(bar({ onOpenEdit: noop, onOpenManage: noop })));
    expect(lit()).toEqual([false, false, false]);
    act(() => root.render(bar({ onOpenEdit: noop, onOpenManage: noop, editOpen: true })));
    expect(lit()).toEqual([true, false, false]);
    expect(iconButtons()[0].getAttribute("aria-pressed")).toBe("true");
    expect(host.querySelector(".topbar .top-ic-btn.on")).toBeNull();
    expect(host.querySelector(".tabs button.on")).toBeNull(); // 편집 중엔 아래 탭 단추도 켜지 않는다(지금 동작)
  });

  it("Assets·관리는 연 별도 창이 떠 있는 동안 켜지고, 창을 닫으면 1초 안에 꺼진다 — 창 열기가 막히면 켜지지 않는다", () => {
    vi.useFakeTimers();
    const windows: Record<string, { closed: boolean; focus: () => void } | null> = {
      "contenthub-assets": { closed: false, focus: vi.fn() },
      "contenthub-manage": null, // 팝업 차단 — 창이 없다
    };
    vi.spyOn(window, "open").mockImplementation(((_url: string, name: string) => windows[name]) as never);
    act(() => root.render(bar({
      onOpenEdit: noop,
      onOpenAssets: () => openEmbedWindow(EMBED_MODES.assets),
      onOpenManage: () => openEmbedWindow(EMBED_MODES.manage),
    })));
    const [, assets, manage] = iconButtons();
    act(() => assets.click());
    expect(lit()).toEqual([false, true, false]);
    act(() => manage.click()); // 막힘
    expect(lit()).toEqual([false, true, false]);
    windows["contenthub-assets"]!.closed = true; // 사용자가 창의 X 로 닫음
    act(() => { vi.advanceTimersByTime(1000); });
    expect(lit()).toEqual([false, false, false]);
    // 닫힌 뒤 다시 누르면 새로 열고 다시 켜진다
    windows["contenthub-assets"] = { closed: false, focus: vi.fn() };
    act(() => assets.click());
    expect(lit()).toEqual([false, true, false]);
    windows["contenthub-assets"]!.closed = true; // 다음 시험에 남기지 않는다
    act(() => { vi.advanceTimersByTime(1000); });
    expect(lit()).toEqual([false, false, false]);
  });

  it("켜진 단추를 다시 누르면 — 편집은 밑의 탭으로 떠나고, 관리는 그 창만 닫고, Assets 는 닫지 않고 그 창을 앞으로(Jay 2026-12-16)", () => {
    vi.useFakeTimers();
    const fake = () => {
      const w = { closed: false, focus: vi.fn(), close: vi.fn(() => { w.closed = true; }) };
      return w;
    };
    const windows: Record<string, ReturnType<typeof fake>> = { "contenthub-assets": fake(), "contenthub-manage": fake() };
    vi.spyOn(window, "open").mockImplementation(((_url: string, name: string) => windows[name]) as never);
    const onTab = vi.fn(), onOpenEdit = vi.fn();
    const onOpenAssets = vi.fn(() => openEmbedWindow(EMBED_MODES.assets));
    const onOpenManage = vi.fn(() => openEmbedWindow(EMBED_MODES.manage));
    act(() => root.render(bar({ filters: { tab: "team" } as never, onTab, onOpenEdit, onOpenAssets, onOpenManage, editOpen: true })));
    const [edit, assets, manage] = iconButtons();
    act(() => edit.click()); // 켜진 편집 → 밑의 탭(공유 & 리뷰)을 누른 것과 같다
    expect(onTab).toHaveBeenCalledWith("team");
    expect(onOpenEdit).not.toHaveBeenCalled();
    act(() => { assets.click(); manage.click(); });
    expect(lit()).toEqual([true, true, true]);
    act(() => assets.click()); // 켜진 Assets → 닫지 않고 그 창을 앞으로(새로 열지 않는다)
    expect(windows["contenthub-assets"].close).not.toHaveBeenCalled();
    expect(windows["contenthub-assets"].focus).toHaveBeenCalledTimes(2); // 열 때 한 번 + 다시 누름
    expect(window.open).toHaveBeenCalledTimes(2); // Assets·관리를 처음 열 때뿐
    expect(onOpenAssets).toHaveBeenCalledTimes(2);
    expect(lit()).toEqual([true, true, true]);
    act(() => manage.click());
    expect(windows["contenthub-manage"].close).toHaveBeenCalledTimes(1);
    expect(onOpenManage).toHaveBeenCalledTimes(1);
    expect(lit()).toEqual([true, true, false]);
    act(() => { vi.advanceTimersByTime(1000); }); // 닫힌 창이 다시 켜지지 않는다
    expect(lit()).toEqual([true, true, false]);
    act(() => windows["contenthub-assets"].close()); // 어셋 창의 X — 다음 시험에 남기지 않는다
    act(() => { vi.advanceTimersByTime(1000); });
    expect(lit()).toEqual([true, false, false]);
  });

  it("트레이로 먼저 띄운 어셋 창(이 창이 연 창이 아님)이 알리면 켜지고, 누르면 새로 열지 않고 허브에 그 창을 펼쳐 올려 달라고 한다(12-16)", async () => {
    const open = vi.spyOn(window, "open");
    const fetched = vi.spyOn(globalThis, "fetch").mockImplementation(((input: RequestInfo) => String(input).includes("/api/app-windows/raise")
      ? Promise.resolve(new Response("{\"raised\":1}", { headers: { "content-type": "application/json" } }))
      : new Promise(() => {})) as never); // 나머지(알림 등)는 응답 없음
    const trayAssets = new BroadcastChannel("mvhub-assets-window");
    trayAssets.onmessage = event => { if (event.data === "ping") trayAssets.postMessage("open"); };
    try {
      act(() => root.render(bar({ onOpenAssets: () => openEmbedWindow(EMBED_MODES.assets) })));
      expect(lit()).toEqual([false]);
      trayAssets.postMessage("open");
      await vi.waitFor(() => expect(lit()).toEqual([true]));
      act(() => iconButtons()[0].click());
      const raised = () => fetched.mock.calls.filter(([url]) => String(url).includes("/api/app-windows/raise"));
      await vi.waitFor(() => expect(raised()).toHaveLength(1));
      const [, init] = raised()[0] as [string, RequestInit];
      expect(JSON.parse(String(init.body))).toMatchObject({ titles: ["Millionvolt Hub — Assets (구성)"], restore: true });
      expect(open).not.toHaveBeenCalled();
      trayAssets.postMessage("closed"); // 어셋 창을 닫았다
      await vi.waitFor(() => expect(lit()).toEqual([false]));
    } finally {
      trayAssets.close();
    }
  });

  it("닫힘 알림 없이 끝나도 어셋 창이 쥔 잠금이 풀리면 꺼진다(12-16 실측: 탭 닫기에서 'closed' 가 안 왔다)", async () => {
    const waiting: Array<() => void> = [];
    let held = true; // 트레이로 띄운 어셋 창이 쥐고 있다
    Object.defineProperty(navigator, "locks", { configurable: true, value: {
      query: async () => ({ held: held ? [{ name: "mvhub-assets-window" }] : [] }),
      request: (_name: string, run: () => unknown) => new Promise((done) => {
        const go = () => done(run());
        if (held) waiting.push(go);
        else go();
      }),
    } });
    const trayAssets = new BroadcastChannel("mvhub-assets-window");
    try {
      act(() => root.render(bar({ onOpenAssets: () => openEmbedWindow(EMBED_MODES.assets) })));
      trayAssets.postMessage("open");
      await vi.waitFor(() => expect(lit()).toEqual([true]));
      expect(waiting).toHaveLength(1); // 본창이 그 잠금을 기다린다
      held = false; // 어셋 창이 끝났다 — 'closed' 는 오지 않는다
      act(() => waiting.splice(0).forEach((go) => go()));
      await vi.waitFor(() => expect(lit()).toEqual([false]));
    } finally {
      trayAssets.close();
      Reflect.deleteProperty(navigator, "locks");
    }
  });
});
