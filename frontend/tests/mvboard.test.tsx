// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MvboardSettings } from "../src/components/settings/MvboardSettings";
import { TopBar } from "../src/components/TopBar";
import { boardSocket, type MvboardStatus } from "../src/lib/mvboard";
import { useAppToast } from "../src/lib/useAppToast";
import { SettingsFold } from "../src/components/settings/SettingsFold";
import { setLang } from "../src/lib/i18n";

vi.mock("../src/api", () => ({ api: new Proxy({}, { get: () => () => new Promise(() => {}) }) }));
vi.mock("../src/lib/releaseUpdate", () => ({ getReleaseBellStatus: vi.fn(() => Promise.reject(new Error("missing"))) }));
vi.mock("../src/lib/sharedApi", () => ({ sharedApi: { sharedServerRelocation: vi.fn(() => Promise.reject(new Error("missing"))) } }));
vi.mock("../src/lib/updateNoticeApi", () => ({ updateNoticeApi: { list: vi.fn(() => Promise.reject(new Error("missing"))) } }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement, root: Root;
let status: MvboardStatus;
let calls: { url: string; body: unknown }[];
let reads: string[];
let failLaunch = false;
beforeEach(() => {
  vi.stubGlobal("navigator", { userAgent: "Windows NT 10.0" });
  vi.stubGlobal("location", { hostname: "localhost" });
  calls = []; reads = []; failLaunch = false;
  status = { state: "not_installed", server: { version: "1.1.0", manifest_sha256: "a".repeat(64) }, local: null, running: false };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (!url.startsWith("/api/mvboard/")) return new Response("{}", { status: 404 });
    if (url.startsWith("/api/mvboard/status")) { reads.push(url); return new Response(JSON.stringify(url.includes("indicator") ? { window_visible: status.running, ...status, running: null } : status)); }
    calls.push({ url, body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify({ ok: true }), { status: failLaunch ? 409 : 200 });
  }));
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); vi.useRealTimers(); });
const noop = () => {};
const bar = () => <TopBar filters={{ tab: "my" } as never} onTab={noop} onSearch={noop} onWorkspaceSwitched={noop}
  workspaceContext={{ scope: "personal", id: null, name: null } as never} onWorkspaceContextChange={noop} onImported={noop}
  onOpenAssets={noop} onOpenAdmin={noop} hasUnreadComments={false} onOpenNotificationComment={noop} onNotificationsChanged={noop} />;
const button = (label: string) => Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(item => item.textContent?.trim() === label);
async function render(element: React.ReactNode) { await act(async () => { root.render(element); }); }
async function refresh() { await act(async () => { window.dispatchEvent(new Event("mvboard-changed")); }); }
async function click(label: string) { await act(async () => { button(label)!.click(); }); }

it("미설치 상태 줄과 설치 버튼, 본 공개·PC 기준을 전송한다", async () => {
  const summary = vi.fn();
  await render(<MvboardSettings onSummary={summary} />);
  expect(host.textContent).toContain("설치 안 됨");
  expect(button("열기")).toBeUndefined();
  await click("설치");
  expect(calls).toEqual([{ url: "/api/mvboard/install", body: { manifest_sha256: "a".repeat(64), expect_current: null } }]);
  expect(summary).toHaveBeenCalledWith("설치 안 됨 · 서버 판 1.1.0");
});

it("새 판은 업데이트·열기·이전 판으로를 제공한다", async () => {
  status = { ...status, state: "update_available", local: { version: "1.0.0", previous_version: "0.9.0" } };
  await render(<MvboardSettings />);
  await click("업데이트"); await click("이전 판으로"); await click("열기");
  expect(calls).toEqual([
    { url: "/api/mvboard/install", body: { manifest_sha256: "a".repeat(64), expect_current: "1.0.0" } },
    { url: "/api/mvboard/rollback", body: { expect_current: "1.0.0" } },
    { url: "/api/mvboard/launch", body: {} },
  ]);
});

it("최신 판에는 열기와 되돌리기만, 공개판 확인 불가여도 설치판은 연다", async () => {
  status = { ...status, state: "rollback_available", local: { version: "1.1.0", previous_version: "1.0.0" } };
  await render(<MvboardSettings />);
  expect(button("설치")).toBeUndefined(); expect(button("업데이트")).toBeUndefined();
  status = { ...status, state: "unavailable", server: null };
  await refresh(); await click("열기");
  expect(calls[0]).toEqual({ url: "/api/mvboard/launch", body: {} });
});

it("Board는 설치됐을 때만 캔버스 바로 옆에 생기며 별도 실행만 요청한다", async () => {
  await render(bar());
  expect(button("보드")).toBeUndefined();
  status = { ...status, state: "up_to_date", local: { version: "1.1.0", manifest_sha256: "a".repeat(64), previous_version: null } };
  await refresh();
  expect(button("보드")!.previousElementSibling?.textContent).toBe("캔버스");
  expect(button("보드")!.querySelector("svg")).toBeNull();  // 아이콘 없음(Jay 12-11)
  await click("보드");
  expect(calls).toEqual([{ url: "/api/mvboard/launch", body: {} }]);
});

it("Board 탭 글자 — 한글 화면은 '보드', 영문 화면은 'Board'(Jay 12-11)", async () => {
  status = { ...status, state: "up_to_date", local: { version: "1.1.0", previous_version: null } };
  try {
    setLang("en");
    await render(bar());
    expect(button("Board")).toBeDefined();
    expect(button("보드")).toBeUndefined();
  } finally { setLang("ko"); }
});

it("설치 중에는 버튼을 잠그고 실패를 한국어로 알린다", async () => {
  status = { ...status, state: "installing", local: { version: "1.0.0", previous_version: "0.9.0" } };
  await render(<MvboardSettings />);
  expect(Array.from(host.querySelectorAll("button")).every(item => item.disabled)).toBe(true);
  status = { ...status, state: "restart_required" };
  await refresh(); failLaunch = true;
  await click("열기");
  expect(host.textContent).toContain("작업을 마치지 못했습니다");
  expect(host.textContent).not.toContain("...");
});

it("Board 실행 실패를 알리고 손상된 설치에는 탭을 보이지 않는다", async () => {
  vi.useFakeTimers();
  status = { ...status, state: "up_to_date", local: { version: "1.1.0", manifest_sha256: "a".repeat(64), previous_version: null } };
  function ToastHost() {
    const { toast } = useAppToast();
    return <>{bar()}{toast && <div className="toast">{toast}</div>}</>;
  }
  await render(<ToastHost />); failLaunch = true; await click("보드");
  expect(host.querySelector(".toast")?.textContent).toContain("열지 못했습니다");
  expect(host.querySelector('[role="alert"]')).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(2501); });
  expect(host.querySelector(".toast")).toBeNull();
  status = { ...status, state: "damaged", local: null };
  await refresh(); expect(button("보드")).toBeUndefined();
});

it("Board 탭은 아이콘 없이, MV Board 가 실행 중일 때만 라임 글자", async () => {
  vi.useFakeTimers();
  status = { ...status, state: "installed", server: null, running: false, local: { version: "1.1.0", previous_version: null } };
  await render(bar());
  expect(button("보드")!.querySelector("svg")).toBeNull();
  expect(button("보드")!.classList.contains("board-running")).toBe(false);
  status = { ...status, running: true };
  await refresh();
  expect(button("보드")!.classList.contains("board-running")).toBe(true);
  status = { ...status, running: null };
  await refresh();
  expect(button("보드")!.classList.contains("board-running")).toBe(true);
  status = { ...status, running: false };
  await refresh();
  expect(button("보드")!.classList.contains("board-running")).toBe(false);
});

it("상단 탭은 로컬 조회만 하고 focus가 반복돼도 250ms 안에는 다시 조회하지 않는다", async () => {
  vi.useFakeTimers();
  await render(bar());
  expect(reads).toEqual(["/api/mvboard/status?scope=local&indicator=true"]);
  await act(async () => { for (let index = 0; index < 10; index++) window.dispatchEvent(new Event("focus")); });
  expect(reads).toHaveLength(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(249); window.dispatchEvent(new Event("focus")); });
  expect(reads).toHaveLength(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); window.dispatchEvent(new Event("focus")); });
  expect(reads).toHaveLength(2);
  await refresh();
  expect(reads).toHaveLength(3);
  expect(reads.every(url => url.endsWith("scope=local&indicator=true"))).toBe(true);
});

it("손상된 현재 판에는 다시 설치를 보이고 손상된 exe는 열지 않는다", async () => {
  status = { ...status, state: "damaged", local: { version: "1.1.0", previous_version: null, damaged: true } };
  await render(<MvboardSettings />);
  expect(button("열기")).toBeUndefined();
  await click("다시 설치");
  expect(calls[0]).toEqual({ url: "/api/mvboard/install", body: { manifest_sha256: "a".repeat(64), expect_current: "1.1.0" } });
  await render(bar());
  expect(button("보드")).toBeUndefined();
});

it("공개판이 없어도 설치 판 요약과 열기·이전 판으로를 유지한다", async () => {
  status = { ...status, state: "unpublished", server: null, running: null, local: { version: "1.0.0", previous_version: "0.9.0" } };
  const summary = vi.fn();
  await render(<MvboardSettings onSummary={summary} />);
  expect(summary).toHaveBeenCalledWith("이 PC 1.0.0 · 설치됨 · 아직 팀에 공개된 판이 없습니다");
  expect(host.textContent).toContain("실행 여부 모름");
  expect(button("설치")).toBeUndefined();
  await click("열기"); await click("이전 판으로");
  expect(calls).toEqual([{ url: "/api/mvboard/launch", body: {} }, { url: "/api/mvboard/rollback", body: { expect_current: "1.0.0" } }]);
});

it("설치 요청이 진행되는 동안 1초 간격으로 복사 진행률을 표시한다", async () => {
  vi.useFakeTimers();
  let finish!: (response: Response) => void;
  const original = globalThis.fetch;
  vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => url.endsWith("install")
    ? new Promise<Response>(resolve => { finish = resolve; }) : original(url, init)));
  await render(<MvboardSettings />);
  expect(reads).toContain("/api/mvboard/status?scope=full");
  await click("설치");
  status = { ...status, state: "installing", progress: { stage: "copying", percent: 63 } };
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(host.textContent).toContain("복사 63%");
  expect(Array.from(host.querySelectorAll("button")).every(item => item.disabled)).toBe(true);
  status = { ...status, state: "up_to_date", progress: undefined, local: { version: "1.1.0", previous_version: null } };
  await act(async () => { finish(new Response(JSON.stringify({ ok: true }))); });
  expect(host.textContent).not.toContain("복사 63%");
  expect(button("열기")).toBeDefined();
});

it("LAN에서는 설정을 펼치고 다시 활성화해도 상태 조회나 재예약이 없다", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("location", { hostname: "hub.lan" });
  await render(<SettingsFold title="MV Board"><MvboardSettings /></SettingsFold>);
  await act(async () => { host.querySelector<HTMLButtonElement>(".settings-fold-head")!.click(); });
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(61000);
  });
  expect(reads).toEqual([]);
  expect(host.textContent).not.toContain("확인 중");
});

it("접힌 항목은 local·source를 조회하고 펼친 동안에는 full만 조회해 NAS 읽기가 겹치지 않는다", async () => {
  vi.useFakeTimers();
  await render(<SettingsFold title="MV Board"><MvboardSettings /></SettingsFold>);
  expect(reads).toEqual(["/api/mvboard/status?scope=local&indicator=true", "/api/mvboard/status?scope=source"]);
  await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
  expect(reads.every(url => !url.endsWith("scope=full"))).toBe(true);
  await act(async () => { host.querySelector<HTMLButtonElement>(".settings-fold-head")!.click(); });
  expect(reads.at(-1)).toBe("/api/mvboard/status?scope=full");
  const opened = reads.length;
  await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
  expect(reads.slice(opened)).toEqual(["/api/mvboard/status?scope=full"]);
  const changed = reads.length;
  await refresh();
  expect(reads.slice(changed)).toEqual(["/api/mvboard/status?scope=full"]);
  const closing = reads.length;
  await act(async () => { host.querySelector<HTMLButtonElement>(".settings-fold-head")!.click(); });
  expect(reads.slice(closing)).toEqual(["/api/mvboard/status?scope=local&indicator=true", "/api/mvboard/status?scope=source"]);
  const closed = reads.length;
  await act(async () => { await vi.advanceTimersByTimeAsync(60000); window.dispatchEvent(new Event("focus")); });
  expect(reads.slice(closed).every(url => !url.endsWith("scope=full"))).toBe(true);
});

it("NAS가 늦어도 접힌 줄에 로컬 요약이 먼저 보이고 서버 판은 따로 표시한다", async () => {
  status = { ...status, state: "installed", server: null, local: { version: "1.0.0", previous_version: null } };
  let resolveSource!: (response: Response) => void;
  const original = globalThis.fetch;
  vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => url.endsWith("scope=source")
    ? new Promise<Response>(resolve => { resolveSource = resolve; }) : original(url, init)));
  function Panel() {
    const [summary, setSummary] = useState("");
    return <SettingsFold title="MV Board" summary={summary}><MvboardSettings onSummary={setSummary} /></SettingsFold>;
  }
  await render(<Panel />);
  const summary = () => host.querySelector(".settings-fold-summary")!.textContent;
  expect(summary()).toContain("이 PC 1.0.0");
  expect(summary()).toContain("서버 판 확인 중");
  await act(async () => { resolveSource(new Response(JSON.stringify({ ...status, state: "not_installed", local: null,
    server: { version: "1.1.0", manifest_sha256: "b".repeat(64) } }))); });
  expect(summary()).toContain("서버 판 1.1.0 · 새 판 있음");
});

it("접힌 줄의 서버 확인은 제한 시간이 지나면 로컬 요약을 남기고 확인 불가로 바뀐다", async () => {
  vi.useFakeTimers();
  status = { ...status, state: "installed", server: null, local: { version: "1.0.0", previous_version: null } };
  const original = globalThis.fetch;
  let signal!: AbortSignal;
  vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
    if (!url.endsWith("scope=source")) return original(url, init);
    signal = init!.signal!;
    return new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }));
  }));
  const summary = vi.fn();
  await render(<SettingsFold title="MV Board"><MvboardSettings onSummary={summary} /></SettingsFold>);
  expect(summary).toHaveBeenLastCalledWith("이 PC 1.0.0 · 설치됨 · 서버 판 확인 중");
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(signal.aborted).toBe(true);
  expect(summary).toHaveBeenLastCalledWith("이 PC 1.0.0 · 설치됨 · 서버 판 확인 불가");
});

it("설정 항목이 사라지면 진행 중인 서버 확인 요청을 취소한다", async () => {
  const original = globalThis.fetch;
  let signal!: AbortSignal;
  vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
    if (!url.endsWith("scope=source")) return original(url, init);
    signal = init!.signal!;
    return new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }));
  }));
  await render(<SettingsFold title="MV Board"><MvboardSettings /></SettingsFold>);
  expect(signal.aborted).toBe(false);
  await render(<div />);
  expect(signal.aborted).toBe(true);
});

it("접힌 줄은 서버 판의 최신·새 판 여부를 반복 없이 focus 때 갱신한다", async () => {
  vi.useFakeTimers();
  status = { ...status, state: "installed", local: { version: "1.1.0", manifest_sha256: "a".repeat(64), previous_version: null } };
  const summary = vi.fn();
  await render(<SettingsFold title="MV Board"><MvboardSettings onSummary={summary} /></SettingsFold>);
  expect(summary).toHaveBeenLastCalledWith("이 PC 1.1.0 · 설치됨 · 서버 판 1.1.0 · 최신");
  const sourceReads = () => reads.filter(url => url.endsWith("scope=source")).length;
  expect(sourceReads()).toBe(1);
  status = { ...status, server: { version: "1.2.0", manifest_sha256: "b".repeat(64) } };
  await act(async () => { await vi.advanceTimersByTimeAsync(29999); });
  expect(sourceReads()).toBe(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(sourceReads()).toBe(1);
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(sourceReads()).toBe(2);
  expect(summary).toHaveBeenLastCalledWith("이 PC 1.1.0 · 설치됨 · 서버 판 1.2.0 · 새 판 있음");
});

it("처음부터 펼쳐도 NAS 전체 조회보다 로컬 요약을 먼저 표시한다", async () => {
  status = { ...status, state: "installed", server: null, local: { version: "1.0.0", previous_version: null } };
  const original = globalThis.fetch;
  const scopes: string[] = [];
  vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
    const scope = new URL(url, "http://127.0.0.1").searchParams.get("scope") || "";
    scopes.push(scope);
    if (scope === "local") return original(url, init);
    return new Promise<Response>((_, reject) => init!.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }));
  }));
  const summary = vi.fn();
  await render(<MvboardSettings onSummary={summary} />);
  expect(scopes.indexOf("local")).toBeLessThan(scopes.indexOf("full"));
  expect(scopes).toEqual(["local", "full"]);
  expect(summary).toHaveBeenLastCalledWith("이 PC 1.0.0 · 설치됨 · 서버 판 확인 중");
  expect(button("열기")).toBeDefined();
  await render(<div />);
});

it("접힌 줄은 같은 버전이라도 manifest가 다르면 새 판 있음으로 표시한다", async () => {
  status = { ...status, state: "installed", local: { version: "1.1.0", manifest_sha256: "b".repeat(64), previous_version: null } };
  const summary = vi.fn();
  await render(<SettingsFold title="MV Board"><MvboardSettings onSummary={summary} /></SettingsFold>);
  expect(summary).toHaveBeenLastCalledWith("이 PC 1.1.0 · 설치됨 · 서버 판 1.1.0 · 새 판 있음");
  status = { ...status, local: { ...status.local!, manifest_sha256: "a".repeat(64) } };
  await refresh();
  expect(summary).toHaveBeenLastCalledWith("이 PC 1.1.0 · 설치됨 · 서버 판 1.1.0 · 최신");
});

it("펼치면 접힌 줄의 진행 중인 source 요청을 취소하고 full의 서버 정보를 쓴다", async () => {
  const original = globalThis.fetch;
  let signal!: AbortSignal;
  vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
    if (!url.endsWith("scope=source")) return original(url, init);
    signal = init!.signal!;
    return new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }));
  }));
  const summary = vi.fn();
  await render(<SettingsFold title="MV Board"><MvboardSettings onSummary={summary} /></SettingsFold>);
  expect(signal.aborted).toBe(false);
  await act(async () => { host.querySelector<HTMLButtonElement>(".settings-fold-head")!.click(); });
  expect(signal.aborted).toBe(true);
  expect(summary).toHaveBeenLastCalledWith("설치 안 됨 · 서버 판 1.1.0");
});

// ── Board 탭: 누르면 새 판으로 열기 · 끄면 색 되돌림(Jay 12-11) ──
const installed = (local: Partial<NonNullable<MvboardStatus["local"]>>, running: boolean | null = false): MvboardStatus => ({
  state: "update_available", server: { version: "1.1.0", manifest_sha256: "a".repeat(64) }, running,
  local: { version: "1.0.0", manifest_sha256: "b".repeat(64), previous_version: "0.9.0", ...local },
});

it("Board 탭 — 공개판이 다르면 그 판으로 바꾸는 동안 '보드 업데이트 중', 끝나면 연다", async () => {
  status = installed({});
  let finish = () => {};
  const base = vi.mocked(fetch).getMockImplementation()!;
  vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => url === "/api/mvboard/install"
    ? new Promise<Response>(done => { finish = () => { calls.push({ url, body: JSON.parse(String(init?.body)) }); done(new Response("{}")); }; })
    : base(url, init)));
  await render(bar()); await click("보드");
  expect(reads).toContain("/api/mvboard/status?scope=source");
  expect(button("보드 업데이트 중")).toBeDefined();
  await click("보드 업데이트 중"); // 바꾸는 중에 또 눌러도 한 번만
  await act(async () => { finish(); });
  expect(calls).toEqual([
    { url: "/api/mvboard/install", body: { manifest_sha256: "a".repeat(64), expect_current: "1.0.0" } },
    { url: "/api/mvboard/launch", body: {} },
  ]);
  expect(button("보드")).toBeDefined();
});

it("Board 탭 — 같은 판·되돌린 판·공개판 없음·실행 중이면 설치 없이 바로 연다", async () => {
  for (const next of [installed({ manifest_sha256: "a".repeat(64) }), installed({ previous_version: "1.1.0" }),
    { ...installed({}), server: null }, installed({}, true), installed({}, null)]) {
    calls = []; status = next;
    await render(bar()); await refresh(); await click("보드");
    expect(calls).toEqual([{ url: "/api/mvboard/launch", body: {} }]);
  }
});

it("Board 탭 — 새 판 설치가 실패하면 지금 판으로 열고 알린다", async () => {
  status = installed({});
  const base = vi.mocked(fetch).getMockImplementation()!;
  vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => url === "/api/mvboard/install"
    ? Promise.resolve(new Response("{}", { status: 409 })) : base(url, init)));
  function ToastHost() {
    const { toast } = useAppToast();
    return <>{bar()}{toast && <div className="toast">{toast}</div>}</>;
  }
  await render(<ToastHost />); await click("보드");
  expect(calls).toEqual([{ url: "/api/mvboard/launch", body: {} }]);
  expect(host.querySelector(".toast")?.textContent).toContain("지금 판으로 열었습니다");
});

it.each(["localhost", "127.0.0.1", "[::1]"])("Windows 로컬 %s 에서만 상태 조회·감시", async hostname => {
  vi.stubGlobal("location", { hostname });
  const socket = { readyState: WebSocket.OPEN, send: vi.fn() } as unknown as WebSocket;
  boardSocket.open(socket);
  try {
    await render(bar());
    expect(reads).toHaveLength(1);
    expect(socket.send).toHaveBeenCalledOnce();
  } finally { boardSocket.close(socket); }
});

it.each([["hub.lan", "Windows"], ["localhost", "Linux"]])("%s %s 에서는 보드 조회·재예약·감시 없음", async (hostname, userAgent) => {
  vi.useFakeTimers();
  vi.stubGlobal("location", { hostname });
  vi.stubGlobal("navigator", { userAgent });
  const socket = { readyState: WebSocket.OPEN, send: vi.fn() } as unknown as WebSocket;
  await render(bar());
  await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
  boardSocket.open(socket);
  try {
    await refresh();
    window.dispatchEvent(new Event("focus"));
    await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
    expect(reads).toEqual([]);
    expect(socket.send).not.toHaveBeenCalled();
  } finally { boardSocket.close(socket); }
});

it("두 탭 표시가 하나의 조회를 공유하고 WS 알림은 즉시 반영한다", async () => {
  vi.useFakeTimers();
  status = installed({}, true);
  const socket = { readyState: WebSocket.OPEN, send: vi.fn() } as unknown as WebSocket;
  boardSocket.open(socket);
  try {
    await render(<>{bar()}{bar()}</>);
    expect(reads).toHaveLength(1);
    expect(socket.send).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(29999); });
    expect(reads).toHaveLength(1);
    act(() => boardSocket.change(socket, { seq: 8, running: false }));
    act(() => boardSocket.change(socket, { seq: 7, running: true }));
    expect(host.querySelector(".board-running")).toBeNull();
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(socket.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "mvboard_watch", enabled: false }));
    await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
    expect(reads).toHaveLength(1);
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(reads).toHaveLength(2);
    expect(host.querySelector(".board-running")).not.toBeNull();
    const watches = () => vi.mocked(socket.send).mock.calls.map(([data]) => JSON.parse(String(data)).enabled);
    expect(watches()).toEqual([true, false, true]);
    boardSocket.close(socket);
    boardSocket.open(socket);
    expect(watches()).toEqual([true, false, true, false, true]);
    act(() => boardSocket.change(socket, { seq: 1, running: false }));
    expect(host.querySelector(".board-running")).not.toBeNull();
    const next = { readyState: WebSocket.OPEN, send: vi.fn() } as unknown as WebSocket;
    boardSocket.open(next);
    act(() => boardSocket.change(next, { seq: 1, running: false }));
    act(() => boardSocket.change(socket, { seq: 9, running: true }));
    expect(host.querySelector(".board-running")).toBeNull();
    Object.assign(next, { readyState: WebSocket.CLOSED });
    boardSocket.close(next);
    expect(next.send).toHaveBeenCalledOnce();
  } finally { boardSocket.close(socket); }
});

it("창이 사라져도 프로세스가 남아 있으면 실행 전에 설치하지 않는다", async () => {
  status = { ...installed({}, true), window_visible: false };
  await render(bar());
  await click("보드");
  expect(reads).toContain("/api/mvboard/status?scope=local");
  expect(calls.map(c => c.url)).toEqual(["/api/mvboard/launch"]);
});

it("Board 탭 — 켜져 있을 때 창이 다시 앞으로 오거나 보이면 바로 본다(보드를 닫으면 그렇다)", async () => {
  vi.useFakeTimers();
  status = installed({}, true);
  await render(bar());
  status = installed({}, false);
  await act(async () => { await vi.advanceTimersByTimeAsync(250); window.dispatchEvent(new Event("focus")); });
  expect(button("보드")!.classList.contains("board-running")).toBe(false);
  status = installed({}, true);
  await refresh();
  expect(button("보드")!.classList.contains("board-running")).toBe(true);
  status = installed({}, false);
  await act(async () => { await vi.advanceTimersByTimeAsync(250); document.dispatchEvent(new Event("visibilitychange")); });
  expect(button("보드")!.classList.contains("board-running")).toBe(false);
});

it("Board 탭 — 누르는 순간 하늘색, 열리면 그대로(늦게 온 옛 '꺼짐' 결과는 버린다), 못 열면 되돌린다", async () => {
  vi.useFakeTimers();
  status = installed({ manifest_sha256: "a".repeat(64) }, false); // 같은 판 — 설치 없이 연다
  const base = vi.mocked(fetch).getMockImplementation()!;
  let openLaunch = () => {};
  let late: ((r: Response) => void) | null = null;
  let hangNext = false;
  vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
    if (url === "/api/mvboard/launch") return new Promise<Response>(done => { openLaunch = () => { calls.push({ url, body: {} }); done(new Response("{}")); }; });
    if (url === "/api/mvboard/status?scope=local&indicator=true" && hangNext) { // 열기 전에 나간 조회 — 끊겨도 모른 척 늦게 '꺼짐' 을 돌려준다
      hangNext = false; reads.push(url);
      return new Promise<Response>(done => { late = done; });
    }
    return base(url, init);
  }));
  const running = () => button("보드")!.classList.contains("board-running");
  await render(bar());
  hangNext = true;
  await click("보드");
  expect(running()).toBe(true); // 누른 순간
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); }); // 그사이 정기 조회가 나가 멈춰 있다
  expect(late).not.toBeNull();
  status = installed({ manifest_sha256: "a".repeat(64) }, true);
  await act(async () => { openLaunch(); });
  expect(calls).toEqual([{ url: "/api/mvboard/launch", body: {} }]);
  expect(running()).toBe(true);
  await act(async () => { late!(new Response(JSON.stringify(installed({ manifest_sha256: "a".repeat(64) }, false)))); });
  expect(running()).toBe(true); // 옛 결과가 덮지 않는다
  status = installed({ manifest_sha256: "a".repeat(64) }, false);
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(running()).toBe(false); // WS 단절 중 임시 조회

  vi.stubGlobal("fetch", vi.fn(base)); failLaunch = true;
  await click("보드");
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(running()).toBe(false); // 못 열면 되돌린다
});

it("Board 탭 — 멈춘 상태 조회는 4초에 끊고 다음 조회가 나간다(색이 굳지 않게)", async () => {
  vi.useFakeTimers();
  status = installed({}, true);
  const base = vi.mocked(fetch).getMockImplementation()!;
  let hang = true;
  vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
    if (url.startsWith("/api/mvboard/status") && hang) {
      hang = false; reads.push(url);
      return new Promise<Response>((_, fail) => init?.signal?.addEventListener("abort", () => fail(new DOMException("aborted", "AbortError"))));
    }
    return base(url, init);
  }));
  await render(bar());
  expect(button("보드")).toBeUndefined(); // 첫 조회가 멈춰 있다
  await act(async () => { await vi.advanceTimersByTimeAsync(4000); }); // 끊김
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); }); // 다음 조회
  expect(reads.length).toBeGreaterThanOrEqual(2);
  expect(button("보드")!.classList.contains("board-running")).toBe(true);
});

it("늦은 표시용 HTTP 응답이 주 연결의 창 알림을 되돌리지 않는다", async () => {
  vi.useFakeTimers();
  const socket = { readyState: WebSocket.OPEN, send: vi.fn() } as unknown as WebSocket;
  const original = fetch;
  let finish!: (result: Response) => void;
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => url.includes("indicator=true")
    ? new Promise<Response>(resolve => { finish = resolve; }) : original(url, init));
  boardSocket.open(socket);
  try {
    await render(bar());
    act(() => boardSocket.change(socket, { running: true, seq: 2 }));
    await act(async () => { finish(new Response(JSON.stringify({ ...installed({}, null), window_visible: false }))); });
    expect(button("보드")!.classList.contains("board-running")).toBe(true);
    act(() => boardSocket.change(socket, { running: false, seq: 3 }));
    expect(button("보드")!.classList.contains("board-running")).toBe(false);
  } finally { boardSocket.close(socket); }
});

it("프로세스 확인이 실패하면 설치 없이 열고 5초 동안 창이 없으면 표시를 거둔다", async () => {
  vi.useFakeTimers();
  status = installed({});
  const original = fetch;
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => url.endsWith("scope=local")
    ? Promise.reject(new Error("unknown")) : original(url, init));
  await render(bar());
  await click("보드");
  expect(calls.map(c => c.url)).toEqual(["/api/mvboard/launch"]);
  await act(async () => { await vi.advanceTimersByTimeAsync(4999); });
  expect(host.querySelector(".board-running")).not.toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(host.querySelector(".board-running")).toBeNull();
});
