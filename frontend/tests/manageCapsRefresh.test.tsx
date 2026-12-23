// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { manageConnection, useManageCaps } from "../src/lib/useManageCaps";
import { api } from "../src/api";
import { sharedApi } from "../src/lib/sharedApi";
import { APP_EVENTS, dispatchAppEvent } from "../src/lib/appEvents";
import { STORAGE_KEYS } from "../src/lib/storageKeys";
import { getAuthToken, setAuthToken } from "../src/lib/http";

vi.mock("../src/api", () => ({ api: { authConfig: vi.fn(), me: vi.fn(), members: vi.fn() } }));
vi.mock("../src/lib/sharedApi", () => ({ sharedApi: { sharedServerStatus: vi.fn() } }));
let host: HTMLDivElement;
let root: Root;
function Harness({ signal }: { signal: number }) {
  const caps = useManageCaps(signal);
  return <div data-key={caps.contextKey} data-export-session={caps.exportSessionKey} data-actor={caps.actorUid} data-manage={String(caps.createProject)}>
    {caps.loaded ? `${caps.viewerUid}:${caps.readAll}:${caps.authOff}` : "loading"}
  </div>;
}
function render(signal = 0) { act(() => root.render(<Harness signal={signal} />)); }
async function settle() { await act(async () => { for (let i = 0; i < 15; i++) await Promise.resolve(); }); }
function deferred<T>() { let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; }); return { promise, resolve }; }
function proxyStatus(roles: string[] = []) { return { configured: true, has_token: true, roles } as never; }
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear(); vi.clearAllMocks(); setAuthToken(null);
  vi.mocked(api.authConfig).mockResolvedValue({ auth_enabled: false } as never);
  vi.mocked(api.me).mockResolvedValue({ creator_uid: "me" } as never);
  vi.mocked(sharedApi.sharedServerStatus).mockResolvedValue(proxyStatus(["admin"]));
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); });

it("refreshes permissions using the existing manage reload signal without changing an identical context", async () => {
  render(); await settle(); expect(host.textContent).toBe("me:true:false");
  const firstKey = host.firstElementChild?.getAttribute("data-key");
  const exportSession = host.firstElementChild?.getAttribute("data-export-session");
  expect(exportSession).toBeTruthy();
  render(1); await settle(); expect(host.firstElementChild?.getAttribute("data-key")).toBe(firstKey);
  vi.mocked(sharedApi.sharedServerStatus).mockResolvedValue(proxyStatus([]));
  render(2); await settle(); expect(host.textContent).toBe("me:false:false");
  expect(host.firstElementChild?.getAttribute("data-key")).not.toBe(firstKey);
  expect(host.firstElementChild?.getAttribute("data-export-session")).toBe(exportSession);
  vi.mocked(api.me).mockResolvedValue({ creator_uid: "other" } as never);
  render(3); await settle();
  expect(host.firstElementChild?.getAttribute("data-export-session")).not.toBe(exportSession);
});

it("로그인 때의 역할이 아니라 지금 계정의 역할을 쓰고, 연결 전 계정은 서버와 같은 임시 번호로 견준다", async () => {
  vi.mocked(sharedApi.sharedServerStatus).mockResolvedValue(proxyStatus(["product_manager"]));
  vi.mocked(api.me).mockResolvedValue({ creator_uid: null, email: " Test@Example.invalid ", global_roles: ["member"] } as never);
  render(); await settle();
  const box = host.firstElementChild!;
  expect(box.getAttribute("data-manage")).toBe("false");
  expect(box.getAttribute("data-actor")).toBe("acct:test@example.invalid");
  expect(host.textContent).toBe("null:false:false");
});

it("invalidates immediately on account change and ignores the older account response", async () => {
  const old = deferred<Awaited<ReturnType<typeof api.me>>>();
  vi.mocked(api.me).mockReturnValueOnce(old.promise);
  render(); await settle();
  vi.mocked(api.me).mockResolvedValue({ creator_uid: "new" } as never);
  act(() => dispatchAppEvent(APP_EVENTS.accountUpdated)); await settle();
  expect(host.textContent).toBe("new:true:false");
  old.resolve({ creator_uid: "old" } as never); await settle();
  expect(host.textContent).toBe("new:true:false");
});

it("clears the old capabilities while a replacement account is being verified", async () => {
  render(); await settle();
  const next = deferred<Awaited<ReturnType<typeof api.me>>>();
  vi.mocked(api.me).mockReturnValue(next.promise);
  act(() => dispatchAppEvent(APP_EVENTS.accountUpdated));
  expect(host.textContent).toBe("loading");
  next.resolve({ creator_uid: "new" } as never); await settle();
  expect(host.textContent).toBe("new:true:false");
});

it("uses newly stored credentials in the independent manage window", async () => {
  render(); await settle();
  localStorage.setItem(STORAGE_KEYS.authToken, "new-test-token");
  localStorage.setItem(STORAGE_KEYS.activeAccount, "synthetic-new-account");
  act(() => window.dispatchEvent(new StorageEvent("storage", { key: STORAGE_KEYS.activeAccount })));
  expect(host.textContent).toBe("loading"); expect(getAuthToken()).toBe("new-test-token");
  await settle(); expect(host.textContent).toBe("me:true:false");
});

it("does not start an immediate authentication retry loop after auth-required", async () => {
  render(); await settle(); const calls = vi.mocked(api.authConfig).mock.calls.length;
  act(() => dispatchAppEvent(APP_EVENTS.authRequired)); await settle();
  expect(host.textContent).toBe("loading"); expect(api.authConfig).toHaveBeenCalledTimes(calls);
});

it("does not mistake a failed or logged-out shared connection for unrestricted local mode", async () => {
  vi.mocked(sharedApi.sharedServerStatus).mockRejectedValueOnce(new Error("offline"));
  render(); await settle(); expect(host.textContent).toBe("null:false:false");
  vi.mocked(sharedApi.sharedServerStatus).mockResolvedValue({ configured: true, has_token: false } as never);
  render(1); await settle(); expect(host.textContent).toBe("null:false:false");
});

it("관리 표에 저장하지 않은 입력이 있으면 권한 확인이 잠깐 실패해도 화면을 내리지 않고, 회수·연결 변경은 그대로 따른다", async () => {
  const status = (email: string, roles = ["admin"]) => ({ configured: true, has_token: true, roles, url: "https://one.invalid", email }) as never;
  vi.mocked(sharedApi.sharedServerStatus).mockResolvedValue(status("a@example.test"));
  render(); await settle();
  manageConnection.editing = true;
  try {
    const session = host.firstElementChild!.getAttribute("data-export-session"), from = manageConnection.identity;
    vi.mocked(api.me).mockRejectedValueOnce(new Error("offline"));
    render(1); await settle(); expect(host.textContent).toBe("me:true:false");
    expect(manageConnection.verified).toBe(false); // 화면은 두되 저장은 막는다
    vi.mocked(sharedApi.sharedServerStatus).mockRejectedValueOnce(new Error("offline")); // 어느 서버인지도 모른다
    render(11); await settle(); expect(host.textContent).toBe("me:true:false");
    expect(manageConnection).toMatchObject({ identity: from, verified: false });
    render(12); await settle();
    expect(manageConnection).toMatchObject({ identity: from, verified: true });
    expect(host.firstElementChild!.getAttribute("data-export-session")).toBe(session);
    vi.mocked(sharedApi.sharedServerStatus).mockResolvedValue(status("a@example.test", []));
    render(2); await settle(); expect(host.textContent).toBe("me:false:false");
    vi.mocked(sharedApi.sharedServerStatus).mockResolvedValue(status("a@example.test"));
    render(3); await settle(); expect(host.textContent).toBe("me:true:false");
    vi.mocked(sharedApi.sharedServerStatus).mockResolvedValue(status("b@example.test"));
    vi.mocked(api.me).mockRejectedValueOnce(new Error("offline"));
    render(4); await settle(); expect(host.textContent).toBe("null:false:false");
    expect(manageConnection.identity).not.toBe(from);
    render(5); await settle();
    expect(host.firstElementChild!.getAttribute("data-export-session")).not.toBe(session); // 관리 표의 key — 다른 서버로 초안을 옮기지 않는다
  } finally { manageConnection.editing = false; }
});

it("다른 서버인 것을 안 순간부터, 계정 확인이 끝날 때까지 저장을 막는다", async () => {
  const status = (url: string) => ({ configured: true, has_token: true, roles: ["admin"], url, email: "a@example.test" }) as never;
  vi.mocked(sharedApi.sharedServerStatus).mockResolvedValue(status("https://one.invalid"));
  render(); await settle();
  const from = manageConnection.identity;
  const account = deferred<never>();
  vi.mocked(sharedApi.sharedServerStatus).mockResolvedValue(status("https://two.invalid"));
  vi.mocked(api.me).mockReturnValueOnce(account.promise);
  render(1); await settle();
  expect(manageConnection).toMatchObject({ identity: from, verified: false });
  expect(manageConnection.check).toBeDefined(); // 함께 떠난 표 조회가 기다린다
  account.resolve({ creator_uid: "me" } as never); await settle();
  expect(manageConnection.verified).toBe(true);
  expect(manageConnection.identity).not.toBe(from);
  expect(manageConnection.check).toBeUndefined();
});

it("별도 창에서 같은 권한·사용자 ID라도 중계 서버나 계정이 바뀌면 표시 문맥을 바꾼다", async () => {
  let previous: string | null = null;
  for (const [i, [url, email]] of [
    ["https://one.invalid", "a@example.test"],
    ["https://two.invalid", "a@example.test"],
    ["https://two.invalid", "b@example.test"],
  ].entries()) {
    vi.mocked(sharedApi.sharedServerStatus).mockResolvedValue({ configured: true, has_token: true, roles: ["admin"], url, email } as never);
    render(i); await settle();
    const key = host.firstElementChild!.getAttribute("data-key");
    expect(key).not.toBe(previous);
    expect(key).not.toContain(url);
    expect(key).not.toContain(email);
    previous = key;
  }
});
