// @vitest-environment jsdom
// 앱을 열 때 카드가 떴다가 사라졌다 다시 나오던 것(2026-12-26 설치본 실측, 32번 중 2번).
// 로컬 허브는 이메일(공유 서버 상태)을 먼저 알고 같은 계정의 세부 정보(me)를 뒤에 받는다 — 그 첫 확인을 계정이 바뀐 것으로 보면 안 된다.
// App 의 배선은 resolveSelectionRender 의 "같은 계정이 뒤늦게 확인돼도" 가 본다.
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useLibraryAuthKey } from "../src/lib/accountIdentity";
import { setAccountScope } from "../src/lib/accountScope";
import { APP_EVENTS, dispatchAppEvent } from "../src/lib/appEvents";
import { useGenerationLibraryData } from "../src/lib/useGenerationLibraryData";
import { useHubAuth } from "../src/lib/useHubAuth";
import type { Account } from "../src/types";

const reload = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/unloadGuard", async (original) => ({ ...await original<object>(), reloadNow: reload }));

const SERVER = "http://127.0.0.1:9";
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const MY = { tab: "my" as const };
const flash = () => {};
let root: Root;
let host: HTMLDivElement;
let shown: number[]; // 그릴 때마다의 카드 수
let lists: number;
let status: () => Promise<Response>;
let me: (account: { email: string; creator_uid: string }) => void;

function Host() {
  const { account, authReady, hubAccount, sharedSrv } = useHubAuth();
  const authKey = useLibraryAuthKey(hubAccount, account, sharedSrv?.url);
  const data = useGenerationLibraryData({ authReady, authKey, filters: MY, genQuery: MY, flash });
  useEffect(() => { void data.reloadIfStale(); }, [authReady, authKey, data.reloadIfStale]);
  shown.push(data.gens.length);
  return null;
}
const settle = () => act(async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); });
const arrive = async (email: string, creator_uid: string) => { await act(async () => me({ email, creator_uid })); await settle(); };

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  setAccountScope("me@example.test"); // 앱은 지난번 계정과 번호를 기억한 채 열린다
  localStorage.setItem("mvhub.confirmedUid", JSON.stringify([JSON.stringify(["me@example.test", SERVER]), "user_1"]));
  shown = []; lists = 0; reload.mockClear();
  status = () => Promise.resolve(json({ configured: true, has_token: true, url: SERVER, email: "me@example.test", name: "me", roles: [] }));
  vi.stubGlobal("fetch", vi.fn((input: string) => {
    const path = String(input).split("?")[0];
    if (path === "/api/auth/config") return Promise.resolve(json({ auth_enabled: false, has_accounts: true, features: [] }));
    if (path === "/api/shared-server/status") return status();
    if (path === "/api/auth/me") return new Promise<Response>((yes) => { me = (account) => yes(json(account)); });
    if (path === "/api/projects/my-finalize-roles") return Promise.resolve(json({ project_ids: [] }));
    if (path === "/api/generations") {
      lists += 1;
      return Promise.resolve(json([{ id: `card-${lists}`, status: "done", sort_ts: 1, assets: [], tags: [], auto_tags: [], references: [] }]));
    }
    return Promise.resolve(json(path === "/api/projects" ? { projects: [] } : {}));
  }));
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root.render(<Host />));
  await settle();
  expect(shown.at(-1)).toBe(1); // me 보다 목록이 먼저 왔다
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); localStorage.clear(); setAccountScope(""); });

it("같은 계정의 me 가 목록보다 늦게 와도 카드가 사라지지 않고, 목록은 한 번만 받는다", async () => {
  const before = shown.length;
  await arrive("me@example.test", "user_1");
  expect(shown.length).toBeGreaterThan(before); // me 는 화면에 닿았다
  expect(shown.slice(before)).not.toContain(0);
  expect(lists).toBe(1);
});

it("me 가 다른 계정이면 앞 계정의 카드를 치우고 새로 받는다", async () => {
  const before = shown.length;
  await arrive("other@example.test", "user_2");
  expect(shown.slice(before)).toContain(0);
  expect(lists).toBeGreaterThan(1);
  expect(reload).toHaveBeenCalled(); // 계정이 바뀌면 화면도 새로 고친다(실제 앱에서는 여기서 끝난다)
});

it("인증이 끊기면 상태를 다시 확인하는 동안에도 앞 카드를 치운다", async () => {
  await arrive("me@example.test", "user_1");
  const before = shown.length;
  status = () => new Promise<Response>(() => {}); // 상태 응답이 오지 않는다
  await act(async () => dispatchAppEvent(APP_EVENTS.authRequired));
  await settle();
  expect(shown.slice(before)).toContain(0);
});

it("지난번과 번호가 다르면(힉스필드 첫 연결) 옛 번호의 목록을 치우고 새로 받는다", async () => {
  const before = shown.length;
  await arrive("me@example.test", "user_2");
  expect(shown.slice(before)).toContain(0);
  expect(lists).toBe(2);
});

it("열쇠는 지난번 번호로 채워 첫 확인에 그대로고, 번호·풀림·이메일·서버가 바뀌면 바뀐다. 새로 연 창도 같은 열쇠다", () => {
  const keys: string[] = [];
  const Key = ({ hub, confirmed, url }: { hub: Account | null; confirmed: Account | null; url: string }) => { keys.push(useLibraryAuthKey(hub, confirmed, url)); return null; };
  let own = createRoot(document.createElement("div"));
  const newWindow = () => { act(() => own.unmount()); own = createRoot(document.createElement("div")); };
  const key = (hub: Account | null, confirmed: Account | null, url = SERVER) => { act(() => own.render(<Key hub={hub} confirmed={confirmed} url={url} />)); return keys.at(-1); };
  const known = { email: "me@example.test", creator_uid: "user_1" } as Account;
  const renumbered = { ...known, creator_uid: "user_2" }, other = { ...known, email: "other@example.test" };
  const hub = { ...known, creator_uid: null };
  const opened = key(hub, null);
  expect(key(known, known)).toBe(opened);
  const others = [key(hub, null), key(renumbered, renumbered), key(null, null), key(other, other), key(known, known, "http://127.0.0.1:10")];
  expect(new Set([opened, ...others]).size).toBe(6);
  expect(key(known, known)).toBe(opened);
  // 번호가 바뀐 창과 그 뒤에 새로 연 창(확인 전·후)의 열쇠가 같다 — 창끼리 견준다
  const changed = key(renumbered, renumbered);
  newWindow();
  expect(key(hub, null)).toBe(changed);
  // 확인을 기다리는 동안 다른 창이 고쳐 적어도 이 창의 열쇠는 흔들리지 않는다
  localStorage.setItem("mvhub.confirmedUid", JSON.stringify([JSON.stringify([known.email, SERVER]), "user_9"]));
  expect([key({ ...hub }, null), key(renumbered, renumbered)]).toEqual([changed, changed]);
  for (const broken of ["{깨진 값", JSON.stringify([JSON.stringify([known.email, SERVER]), { uid: 1 }])]) {
    localStorage.setItem("mvhub.confirmedUid", broken);
    newWindow();
    expect(key(hub, null)).toBe(JSON.stringify([known.email, SERVER, null])); // 읽지 못하면 모르는 것으로 본다
  }
  act(() => own.unmount());
});
