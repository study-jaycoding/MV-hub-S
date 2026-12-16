import { captureOperationContext } from "../app/operationContext";
import type { AuthConfig } from "../types";
import { subscribeAccountContext } from "./accountScope";
import { jsonBody, jsonFetch, subscribeApiPause, subscribeAuthToken } from "./http";
import { pathPart } from "./url";

// 조회 사이에 계정·연결·인증이 A→B→A로 돌아와도 이전 요청을 공유하지 않는다.
let revision = 0;
export function authContextRevision(): number {
  if (!revision) {
    const changed = () => { revision++; };
    subscribeAccountContext(changed);
    subscribeAuthToken(changed);
    subscribeApiPause(changed);
    changed();
  }
  return revision;
}

let configRead: { revision: number; sessionEpoch: number; promise: Promise<AuthConfig> } | undefined;
function authConfig(): Promise<AuthConfig> {
  // 어셋 창은 이 조회로 연결을 준비하므로 ready 전에도 같은 세대의 요청을 공유한다.
  const revision = authContextRevision();
  const { sessionEpoch } = captureOperationContext({ scope: "unknown", id: null, name: null });
  if (configRead?.revision === revision && configRead.sessionEpoch === sessionEpoch) return configRead.promise;
  const promise = jsonFetch<AuthConfig>("/api/auth/config").finally(() => {
    if (configRead?.promise === promise) configRead = undefined;
  });
  configRead = { revision, sessionEpoch, promise };
  return promise;
}

export const authApi = {
  // 인증/계정(보안)
  authConfig,
  access: (email: string, password: string) =>
    jsonFetch<{ account: import("../types").Account; token: string | null; pending: boolean }>(
      "/api/auth/access",
      { method: "POST", body: jsonBody({ email, password }) },
    ),
  me: () => jsonFetch<import("../types").Account>("/api/auth/me"),
  setMyName: (name: string) =>
    jsonFetch<import("../types").Account>("/api/auth/me/name", {
      method: "POST",
      body: jsonBody({ name }),
    }),
  logout: () => jsonFetch<{ ok: boolean }>("/api/auth/logout", { method: "POST" }),
  listAccounts: (status?: string, includeHidden?: boolean) => {
    const p = new URLSearchParams();
    if (status) p.set("status", status);
    if (includeHidden) p.set("include_hidden", "true");
    const qs = p.toString();
    return jsonFetch<import("../types").Account[]>(
      `/api/auth/accounts${qs ? `?${qs}` : ""}`,
    );
  },
  setAccountStatus: (email: string, status: string) =>
    jsonFetch<import("../types").Account>(
      `/api/auth/accounts/${pathPart(email)}/status`,
      { method: "PATCH", body: jsonBody({ status }) },
    ),
  setMyPassword: (current: string, password: string) =>
    jsonFetch<{ ok: boolean }>("/api/auth/me/password", {
      method: "POST",
      body: jsonBody({ current, password }),
    }),
  adminResetPassword: (email: string) =>
    jsonFetch<{ ok: boolean }>(`/api/auth/accounts/${pathPart(email)}/reset-password`, {
      method: "POST",
    }),
  adminSetHidden: (email: string, hidden: boolean) =>
    jsonFetch<import("../types").Account>(`/api/auth/accounts/${pathPart(email)}/hidden`, {
      method: "PATCH",
      body: jsonBody({ hidden }),
    }),
};
