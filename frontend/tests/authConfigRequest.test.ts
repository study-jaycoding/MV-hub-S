// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { configureOperationContext } from "../src/app/operationContext";
import { setAccountScope } from "../src/lib/accountScope";
import { authApi } from "../src/lib/authApi";
import { setAuthToken } from "../src/lib/http";

const reply = { ok: true, json: async () => ({ auth_enabled: false, has_accounts: false }) };
const connect = (key: string) => configureOperationContext({ key, ready: false, serverOrigin: key, authority: "team" });

afterEach(() => {
  setAuthToken(null);
  setAccountScope(null);
  vi.unstubAllGlobals();
});

it("shares only in-flight config reads while the assets window initializes", async () => {
  connect("start");
  const fetch = vi.fn().mockResolvedValue(reply);
  vi.stubGlobal("fetch", fetch);
  const results = await Promise.all([authApi.authConfig(), authApi.authConfig()]);
  expect(results).toEqual([await reply.json(), await reply.json()]);
  expect(fetch).toHaveBeenCalledTimes(1);
  await authApi.authConfig();
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("retries after a shared config failure", async () => {
  const fetch = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(reply);
  vi.stubGlobal("fetch", fetch);
  const results = await Promise.allSettled([authApi.authConfig(), authApi.authConfig()]);
  expect(results.map(r => r.status)).toEqual(["rejected", "rejected"]);
  await expect(authApi.authConfig()).resolves.toEqual(await reply.json());
  expect(fetch).toHaveBeenCalledTimes(2);
});

it.each(["account", "token", "connection"])("separates a %s round trip and preserves the newer request", async kind => {
  connect("a");
  let finish!: (response: typeof reply) => void;
  const fetch = vi.fn().mockResolvedValueOnce(reply)
    .mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  vi.stubGlobal("fetch", fetch);
  const old = authApi.authConfig();
  if (kind === "account") { setAccountScope("other"); setAccountScope(null); }
  if (kind === "token") { setAuthToken("test"); setAuthToken(null); }
  if (kind === "connection") { connect("b"); connect("a"); }
  const next = authApi.authConfig();
  await old;
  expect(fetch).toHaveBeenCalledTimes(2);
  const shared = authApi.authConfig();
  expect(fetch).toHaveBeenCalledTimes(2);
  finish(reply);
  await Promise.all([next, shared]);
});
