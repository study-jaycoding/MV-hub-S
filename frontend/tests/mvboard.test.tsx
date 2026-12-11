// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MvboardSettings } from "../src/components/settings/MvboardSettings";
import { TopBar } from "../src/components/TopBar";
import type { MvboardStatus } from "../src/lib/mvboard";
import { useAppToast } from "../src/lib/useAppToast";
import { SettingsFold } from "../src/components/settings/SettingsFold";
import { setLang } from "../src/lib/i18n";

vi.mock("../src/api", () => ({ api: new Proxy({}, { get: () => () => new Promise(() => {}) }) }));
vi.mock("../src/lib/releaseUpdate", () => ({ getReleaseUpdateStatus: vi.fn(() => Promise.reject(new Error("missing"))) }));
vi.mock("../src/lib/sharedApi", () => ({ sharedApi: { sharedServerRelocation: vi.fn(() => Promise.reject(new Error("missing"))) } }));
vi.mock("../src/lib/updateNoticeApi", () => ({ updateNoticeApi: { list: vi.fn(() => Promise.reject(new Error("missing"))) } }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement, root: Root;
let status: MvboardStatus;
let calls: { url: string; body: unknown }[];
let reads: string[];
let failLaunch = false;
beforeEach(() => {
  calls = []; reads = []; failLaunch = false;
  status = { state: "not_installed", server: { version: "1.1.0", manifest_sha256: "a".repeat(64) }, local: null, running: false };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (!url.startsWith("/api/mvboard/")) return new Response("{}", { status: 404 });
    if (url.startsWith("/api/mvboard/status")) { reads.push(url); return new Response(JSON.stringify(status)); }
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
  status = { ...status, state: "up_to_date", local: { version: "1.1.0", previous_version: null } };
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
  status = { ...status, state: "up_to_date", local: { version: "1.1.0", previous_version: null } };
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
  expect(button("보드")!.classList.contains("board-running")).toBe(false);
});

it("상단 탭은 로컬 조회만 하고 focus가 반복돼도 5초 안에는 다시 조회하지 않는다", async () => {
  vi.useFakeTimers();
  await render(bar());
  expect(reads).toEqual(["/api/mvboard/status?scope=local"]);
  await act(async () => { for (let index = 0; index < 10; index++) window.dispatchEvent(new Event("focus")); });
  expect(reads).toHaveLength(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(4999); window.dispatchEvent(new Event("focus")); });
  expect(reads).toHaveLength(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(reads).toHaveLength(2);
  await refresh();
  expect(reads).toHaveLength(3);
  expect(reads.every(url => url.endsWith("scope=local"))).toBe(true);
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

it("접힌 항목은 local·source를 조회하고 펼친 동안에는 full만 조회해 NAS 읽기가 겹치지 않는다", async () => {
  vi.useFakeTimers();
  await render(<SettingsFold title="MV Board"><MvboardSettings /></SettingsFold>);
  expect(reads).toEqual(["/api/mvboard/status?scope=local", "/api/mvboard/status?scope=source"]);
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
  expect(reads.slice(closing)).toEqual(["/api/mvboard/status?scope=local", "/api/mvboard/status?scope=source"]);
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

it("접힌 줄은 서버 판의 최신·새 판 여부를 30초마다 갱신한다", async () => {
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
