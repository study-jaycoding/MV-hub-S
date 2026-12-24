import { useScopedConfirm } from "./useScopedConfirm";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { api, getAuthToken, setAuthToken } from "../api";
import { APP_EVENTS } from "./appEvents";
import { flashMsg } from "./flash";
import { clearPersonalSettings } from "./personalSettings";
import { loadString, saveString } from "./storage";
import { STORAGE_KEYS } from "./storageKeys";
import { setAccountScope } from "./accountScope";
import { useCustomEvent } from "./useCustomEvent";
// 계정이 바뀌는 길의 새로고침은 반드시 일어나야 한다 — 저장 못 한 편집이 있어도 그 자리에서는 묻지 않는다(머무르면 계정 범위만 바뀐
//  화면이 남는다). 묻는 것은 그 전, 로그아웃을 누른 순간이다(아래 logout).
import { confirmLeaveUnsaved, reloadNow, setLeaving, unloadHeld } from "./unloadGuard";
import { loggedOutKind } from "./otherTabLogout";
import type { Account, AuthConfig } from "../types";
import { forgetAuthToken, getApiPause, HttpError, jsonFetch, setApiPause, subscribeApiPause, withRequestTimeout } from "./http";
import { hubFeaturesKnown, setHubFeatures, subscribeHubFeatures } from "./hubFeatures";
import { sceneWriterAccountChanged } from "./sceneWriter";

const FINALIZE_ROLES_RETRY_MS = 30_000;
const LOGOUT_WAIT_MS = 10_000;
const TIMED_OUT = Symbol("timed out");

// 요청 하나를 제한 시간까지만 기다린다 — 넘으면 끊고 TIMED_OUT.
function within<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T | typeof TIMED_OUT> {
  const control = new AbortController();
  let timer = 0;
  const late = new Promise<typeof TIMED_OUT>((yes) => {
    timer = window.setTimeout(() => {
      control.abort();
      yes(TIMED_OUT);
    }, LOGOUT_WAIT_MS);
  });
  const run = work(control.signal);
  run.catch(() => {}); // 끊긴 뒤에 오는 거부를 떠돌게 두지 않는다
  return Promise.race([run, late]).finally(() => window.clearTimeout(timer));
}

/** 허브(AUTH-off)의 로그아웃. 돌려주는 값 = 로그아웃됐는가. 응답이 끝나지 않으면 끊고, **됐는지를 허브에 물어** 정한다 —
 *  기다리는 동안 편집이 잠겨 있어(setLeaving) 끝나지 않는 요청이 화면을 영영 묶지 않게(Codex 재검토 4회째). 묻지도 못하면 안 된 것으로
 *  본다: 그 뒤에 허브가 실제로는 로그아웃돼 있었다면 다음 요청의 401 이 로그인 화면으로 보낸다(전부터 있는 길). */
async function hubLogout(): Promise<boolean> {
  try {
    if ((await within((signal) => api.sharedServerLogout(signal))) !== TIMED_OUT) return true;
  } catch {
    return false; // 허브가 실패를 답했다
  }
  try {
    const status = await within((signal) => api.sharedServerStatus(signal));
    return status !== TIMED_OUT && !status.has_token;
  } catch {
    return false;
  }
}

export interface SharedServerState {
  configured: boolean;
  has_token: boolean;
  proxying?: boolean;
  url: string | null;
  display_url?: string | null;
  transport_error?: string | null;
  // 관리자가 등록한 '서버' 표시 이름 — 작업자 화면은 주소 대신 이걸 보여준다(없으면 주소).
  // 아래 name 은 로그인한 '사람' 이름이다(다른 값).
  server_name: string | null;
  // 예전에 쓰던 공유 서버 주소(최신순) — 로그인 화면에서 주소를 되돌릴 때 쓴다.
  url_history: string[];
  email: string | null;
  name: string | null;
  roles: string[];
}

export function shouldLoadSharedServer(authEnabled: boolean | null | undefined): boolean {
  return authEnabled === false;
}

// 부팅 인증 검증(me)의 늦은 응답을 반영해도 되는지 — 요청 시점 토큰과 현재 토큰이 같을 때만.
// 다르면 그 사이 사용자가 다른 계정으로 로그인(또는 로그아웃)한 것이므로, 늦은 성공이
// 옛 계정으로 덮거나 늦은 실패가 새 토큰을 지우면 안 된다.
export function isAuthResponseCurrent(
  tokenAtRequest: string | null,
  currentToken: string | null,
): boolean {
  return tokenAtRequest === currentToken;
}

function fallbackSharedServer(): SharedServerState {
  return {
    configured: false,
    has_token: false,
    url: null,
    server_name: null,
    url_history: [],
    email: null,
    name: null,
    roles: [],
  };
}

function sharedServerAccount(
  authConfig: AuthConfig | null,
  sharedSrv: SharedServerState | null,
): Account | null {
  if (authConfig?.auth_enabled || !sharedSrv?.has_token || !sharedSrv.email) return null;
  return {
    email: sharedSrv.email,
    name: sharedSrv.name,
    status: "approved",
    global_roles: sharedSrv.roles,
    creator_uid: null,
    created_at: "",
    approved_at: null,
  };
}

/** 허브 서버 로그인을 마친 뒤 — 계정 범위를 맞추고 새로 고친다(본창·트레이로 연 어셋 창 공통). */
export async function finishHubLogin(): Promise<void> {
  const st = await api.sharedServerStatus().catch(() => null);
  const newEmail = st?.email || "";
  const prev = loadString(STORAGE_KEYS.activeAccount);
  if (newEmail && prev && prev !== newEmail) clearPersonalSettings();
  if (newEmail) {
    setAccountScope(newEmail);
    sceneWriterAccountChanged();
    saveString(STORAGE_KEYS.activeAccount, newEmail);
  }
  reloadNow();
}

export function useHubAuth() {
  const [sharedSrv, setSharedSrv] = useState<SharedServerState | null>(null);
  const [authConfig, setAuthConfig] = useState<AuthConfig | null>(null);
  const [account, setAccount] = useState<Account | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [finalizeProjects, setFinalizeProjects] = useState<Set<string>>(new Set());
  const sharedSrvLoadingRef = useRef(false);

  const loadSharedSrv = useCallback(() => {
    if (sharedSrvLoadingRef.current) return;
    sharedSrvLoadingRef.current = true;
    api
      .sharedServerStatus()
      .then((s) =>
        // 멈춤 동안의 인증 응답은 계정·화면을 바꾸지 못한다(4B·E8) — 아래 catch 의 '미연결'도 같다
        getApiPause() ? undefined : setSharedSrv({
          configured: s.configured,
          has_token: s.has_token,
          proxying: s.proxying,
          url: s.url,
          display_url: s.display_url,
          transport_error: s.transport_error,
          server_name: s.server_name || null,
          url_history: s.url_history || [],
          email: s.email,
          name: s.name,
          roles: s.roles || [],
        }),
      )
      .catch(() => {
        if (!getApiPause()) setSharedSrv(fallbackSharedServer());
      })
      .finally(() => {
        sharedSrvLoadingRef.current = false;
      });
  }, []);

  const onProxyConnected = useCallback(finishHubLogin, []);

  useEffect(() => {
    let stopped = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let active: AbortController | null = null;
    let retryDelay = 5000;
    const stopRetry = () => {
      if (retryTimer !== null) clearTimeout(retryTimer);
      retryTimer = null;
      active?.abort();
    };
    const offFeatures = subscribeHubFeatures(() => { if (hubFeaturesKnown()) stopRetry(); });
    function scheduleFeatureRetry() {
      if (stopped || hubFeaturesKnown() || retryTimer !== null || active) return;
      retryTimer = setTimeout(() => { retryTimer = null; void retryFeatures(); }, retryDelay);
    }
    async function retryFeatures() {
      if (stopped || hubFeaturesKnown()) return;
      const controller = new AbortController();
      active = controller;
      try {
        const cfg = await withRequestTimeout((signal) => {
          const abort = () => controller.abort();
          signal.addEventListener("abort", abort, { once: true });
          return jsonFetch<AuthConfig>("/api/auth/config", { signal: controller.signal })
            .finally(() => signal.removeEventListener("abort", abort));
        }, 10000, "허브 기능 확인 시간이 초과됐습니다");
        // 재조회는 기능만 복구한다. 이미 진행한 로그인·계정 상태를 다시 바꾸지 않는다.
        if (!stopped && !hubFeaturesKnown() && !controller.signal.aborted) setHubFeatures(cfg.features);
      } catch { /* 미확인 상태를 유지하고 다음 간격에 다시 확인한다. */ }
      finally {
        active = null;
        retryDelay = Math.min(retryDelay * 2, 30000);
        scheduleFeatureRetry();
      }
    }
    api
      .authConfig()
      .then((cfg) => {
        if (stopped) return;
        setAuthConfig(cfg);
        setHubFeatures(cfg.features); // 허브 기능 표식 — 생성·Comfy 재전송 여부(Jay 결정 2A)
        if (cfg.auth_enabled && getAuthToken()) {
          // ★늦은 응답 무효화: 이 검증이 오래 걸려 부팅 워치독이 화면을 풀면 사용자가
          //  그 사이 다른 계정으로 로그인할 수 있다. 그때 뒤늦게 도착한 이 응답이
          //  성공이면 옛 계정으로 덮고, 실패면 새 토큰까지 지운다 — 요청 시점 토큰과
          //  현재 토큰이 같을 때만 결과를 반영한다.
          const tokenAtRequest = getAuthToken();
          api
            .me()
            .then((acc) => {
              if (isAuthResponseCurrent(tokenAtRequest, getAuthToken())) setAccount(acc);
            })
            .catch(() => {
              if (isAuthResponseCurrent(tokenAtRequest, getAuthToken())) setAuthToken(null);
            })
            .finally(() => setAuthChecked(true));
        } else {
          setAuthChecked(true);
        }
      })
      .catch(() => {
        if (stopped) return;
        setAuthConfig({ auth_enabled: false, has_accounts: false });
        setAuthChecked(true);
        scheduleFeatureRetry();
      });
    // 화면은 진행시키되, 미확인을 옛 허브로 취급해 백업 미러를 열지 않는다.
    const timer = window.setTimeout(() => {
      setAuthConfig((cfg) => cfg ?? { auth_enabled: false, has_accounts: false });
      setAuthChecked(true);
      scheduleFeatureRetry();
    }, 10000);
    return () => { stopped = true; window.clearTimeout(timer); stopRetry(); offFeatures(); };
  }, []);

  useEffect(() => {
    if (shouldLoadSharedServer(authConfig?.auth_enabled)) loadSharedSrv();
  }, [authConfig?.auth_enabled, loadSharedSrv]);

  // 같은 이유의 두 번째 관문 — 공유 서버 상태 조회가 settle 되지 않으면 App 이
  // `sharedSrv === null → return null` 에 갇힌다. 폴백(미연결)로 진행시키면 최소한
  // 서버 로그인 화면이 떠서 사용자가 상황을 보고 재시도할 수 있다.
  useEffect(() => {
    if (!shouldLoadSharedServer(authConfig?.auth_enabled) || sharedSrv !== null) return;
    const timer = window.setTimeout(() => {
      setSharedSrv((prev) => prev ?? fallbackSharedServer());
    }, 10000);
    return () => window.clearTimeout(timer);
  }, [authConfig?.auth_enabled, sharedSrv]);

  useCustomEvent(APP_EVENTS.authRequired, () => {
    if (getApiPause()) return; // 멈춤 동안 뒤늦게 온 401 은 화면을 내리지 않는다 — 띠의 단추가 정한다(4B·E8)
    setAccount(null);
    if (shouldLoadSharedServer(authConfig?.auth_enabled)) loadSharedSrv();
  });

  // ── 다른 탭의 로그아웃(Jay 결정 4B) ── 지킬 것(저장하지 못한 것)이 없으면 지금처럼 로그인 화면(공유 서버)·새로 고침(로컬 허브).
  //  있으면 화면은 두고 이 탭의 토큰을 비운 채 /api 요청을 멈춘다(http 관문) — 띠의 단추(leavePause)를 누를 때까지.
  const apiPause = useSyncExternalStore(subscribeApiPause, getApiPause);
  const [loggedOutElsewhere, setLoggedOutElsewhere] = useState(false);
  const hubSignedIn = !!sharedSrv?.has_token;
  useEffect(() => {
    if (!authConfig) return;
    const shared = authConfig.auth_enabled;
    const onStorage = (event: StorageEvent) => {
      if (getApiPause()) return;
      const kind = loggedOutKind(event);
      if (!kind || (kind === "shared") !== shared || (kind === "hub" && !hubSignedIn)) return;
      if (kind === "shared") forgetAuthToken(); // 이 탭만 — 다른 탭이 곧바로 저장한 새 로그인은 그대로 둔다
      if (unloadHeld()) setApiPause(kind);
      else if (kind === "hub") reloadNow();
      else {
        setLoggedOutElsewhere(true);
        setAccount(null);
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [authConfig, hubSignedIn]);
  useEffect(() => {
    if (account) setLoggedOutElsewhere(false);
  }, [account]);
  // 멈춤을 끝낸다 — 공유 서버는 로그인 화면으로(토큰은 이미 비웠다 — 저장소의 새 로그인은 건드리지 않는다), 로컬 허브는 새로 고침.
  const finishPause = useCallback((): boolean => {
    if (getApiPause() === "hub") {
      reloadNow();
      return true;
    }
    setApiPause(null);
    setLoggedOutElsewhere(true);
    setAccount(null);
    return true;
  }, []);
  /** 띠의 단추 — 저장하지 못한 것이 아직 있으면 묻고 멈춤을 끝낸다. */
  const ask = useScopedConfirm(account?.email, sharedSrv?.email, sharedSrv?.url, authConfig?.auth_enabled, apiPause);
  const leavePause = useCallback(async () => {
    const pause = getApiPause();
    if (pause && await confirmLeaveUnsaved(ask) && pause === getApiPause()) finishPause();
  }, [ask, finishPause]);

  useCustomEvent(APP_EVENTS.accountUpdated, () => {
    // 요청 당시의 로그인이 그대로일 때만 반영한다 — 그사이 다른 탭 로그아웃으로 로그인 화면이 됐으면 옛 계정 화면을 되살리지 않는다(Codex 4B P2)
    const token = getAuthToken();
    api.me().then((acc) => {
      if (!getApiPause() && isAuthResponseCurrent(token, getAuthToken())) setAccount(acc);
    }).catch(() => {});
  });

  useEffect(() => {
    if (authConfig?.auth_enabled) return;
    if (sharedSrv?.has_token) {
      api.me().then((acc) => {
        if (!getApiPause()) setAccount(acc);
      }).catch(() => {
        if (getApiPause()) return; // 멈춤 동안의 실패(막힌 요청 포함)는 화면을 내리지 않는다(4B·E8)
        setAccount(null);
        loadSharedSrv();
      });
    } else if (sharedSrv && !sharedSrv.has_token) {
      setAccount(null);
    }
  }, [authConfig?.auth_enabled, loadSharedSrv, sharedSrv?.has_token]);

  useEffect(() => {
    if (!account?.email) return;
    const prev = loadString(STORAGE_KEYS.activeAccount);
    const accountScopeChanged = setAccountScope(account.email);
    if (accountScopeChanged) sceneWriterAccountChanged();
    if (prev && prev !== account.email && authConfig?.auth_enabled) {
      clearPersonalSettings();
      saveString(STORAGE_KEYS.activeAccount, account.email);
      reloadNow();
      return;
    }
    saveString(STORAGE_KEYS.activeAccount, account.email);
    // 첫 로그인처럼 이전 activeAccount 가 없던 경우에도 App 의 씬 상태는 이미 local 범위로
    // 초기화됐을 수 있다. 인증 범위가 달라졌다면 한 번만 다시 열어 정확한 계정 버킷을 읽는다.
    if (accountScopeChanged) reloadNow();
  }, [account?.email, authConfig?.auth_enabled]);

  useEffect(() => {
    if (!authConfig) return; // 설정을 받기 전에는 최종 권한을 묻지 않는다(받은 뒤 한 번 — S1)
    if (authConfig.auth_enabled && !account) {
      setFinalizeProjects(new Set());
      return;
    }
    let ignore = false;
    let retry: number | undefined;
    let latest = 0; // 가장 나중에 낸 조회만 반영한다 — 다시 읽기 전에 낸 조회가 늦게 와 '회수 전 권한'으로 덮지 않게(49회차 — Codex 검토)
    const load = () => {
      const asked = ++latest;
      api
        .myFinalizeRoles()
        .then((r) => {
          if (!ignore && asked === latest) setFinalizeProjects(new Set(r.project_ids));
        })
        .catch((error) => {
          if (ignore || asked !== latest) return;
          setFinalizeProjects(new Set());
          // 서버가 잠깐 안 될 때의 실패가 새로고침 전까지 '권한 없음'으로 굳지 않게 30초 뒤 다시 묻는다
          // (2026-10-03). 확정 거부(401·403)는 다시 묻지 않는다.
          if (error instanceof HttpError && (error.status === 401 || error.status === 403)) return;
          retry = window.setTimeout(load, FINALIZE_ROLES_RETRY_MS);
        });
    };
    load();
    // 최종 조작이 403 으로 거절되면 다시 읽는다 — 역할이 회수된 뒤에도 단추가 남아 같은 실패를 되풀이하지 않게(49회차).
    //  걸려 있던 재시도는 지우고 묻는다(두 줄로 돌지 않게).
    const reread = () => {
      if (retry !== undefined) window.clearTimeout(retry);
      retry = undefined;
      load();
    };
    window.addEventListener(APP_EVENTS.finalizeRolesStale, reread);
    return () => {
      ignore = true;
      if (retry !== undefined) window.clearTimeout(retry);
      window.removeEventListener(APP_EVENTS.finalizeRolesStale, reread);
    };
  }, [account, authConfig?.auth_enabled]);

  const loggingOut = useRef<Promise<boolean> | null>(null); // 진행 중인 허브 로그아웃(하나뿐)
  /** 로그아웃한다. 돌려주는 값 = 로그아웃됐는가(부르는 쪽이 먼저 비운 화면을 실패 때 되살린다). */
  const logout = useCallback(async (): Promise<boolean> => {
    // 이미 로그아웃하는 중이면 그 요청의 결과를 같이 기다린다 — 요청은 하나뿐이다. 둘이 따로 돌면 하나의 실패가 편집 잠금을 풀고,
    //  아직 기다리던 다른 하나의 성공이 그사이의 편집을 새로고침으로 지운다(Codex 재검토 4회째).
    if (loggingOut.current) return loggingOut.current;
    // 저장하지 못한 편집이 있으면 먼저 묻는다 — 로그아웃(그리고 이어지는 계정 전환)은 새로고침으로 끝나 메모리에만 남은 그 편집이 사라진다.
    //  계정·서버의 상태를 바꾸기 **전에** 묻는다: 바꾼 뒤에 새로고침만 막으면 화면이 옛 계정의 것으로 남는다(Codex 배포 전 재검토).
    if (unloadHeld() && !await confirmLeaveUnsaved(ask, true)) return false;
    // 다른 탭 로그아웃으로 멈춘 중 — 이미 로그아웃됐다. 띠의 단추와 같은 길로 끝낸다(멈춤이 남아 로그인 요청까지 막히지 않게, Codex 4B P2)
    if (getApiPause()) return finishPause();
    if (!authConfig?.auth_enabled) {
      // 응답을 기다리는 동안의 편집은 받지 않는다 — 위의 확인 뒤에 '저장 안 됨'이 새로 생기면 묻지 못한 채 아래 새로고침에 사라진다.
      setLeaving(true);
      const done = await (loggingOut.current = hubLogout());
      loggingOut.current = null;
      if (!done) {
        // 실패했으면 새로 고치지 않고 알린다(조작 규칙 41) — 전엔 실패를 삼키고 새로 고쳐, 허브에 세션이 남아 있어 로그인 화면 없이
        //  같은 계정으로 말없이 돌아왔다(로그아웃된 줄 안다).
        setLeaving(false);
        flashMsg("로그아웃하지 못했습니다 — 잠시 뒤 다시 시도하세요.");
        return false;
      }
      saveString(STORAGE_KEYS.hubLogoutAt, String(Date.now())); // 같은 브라우저의 다른 탭이 듣는다(4B) — 허브의 활성 계정이 풀렸다
      reloadNow();
      return true;
    }
    api.logout().catch(() => {});
    setAuthToken(null);
    setAccount(null);
    return true;
  }, [ask, authConfig?.auth_enabled, finishPause]);

  // 설정을 받기 전에는 준비 안 됨 — 전에는 그때도 참이라 목록(3.38MB 급)·통계·패싯·프로젝트를 한 번 먼저 받았다가 계정이 정해지면
  // 버리고 다시 받았다(2026-10-03 점검 S1, 새로고침마다). AUTH-off 는 화면 게이트와 같은 시점(공유 서버 상태를 받은 뒤 — 실패해도
  // 폴백 상태가 들어오고, 설정·상태 모두 10초 워치독이 있다).
  const authReady = !!authConfig && (authConfig.auth_enabled ? !!account : sharedSrv !== null);
  const authPending = !authChecked && (authConfig === null || getAuthToken());
  const hubAccount = useMemo(
    () => account || sharedServerAccount(authConfig, sharedSrv),
    [account, authConfig, sharedSrv],
  );

  return {
    account,
    apiPause,
    authChecked,
    authConfig,
    authPending,
    authReady,
    finalizeProjects,
    hubAccount,
    leavePause,
    loggedOutElsewhere,
    logout,
    onProxyConnected,
    // 분리 창과 같이 실제 중계 주소만 쓴다. 옛 허브에서만 토큰 유무로 판정한다.
    operationServerOrigin: (sharedSrv?.proxying ?? sharedSrv?.has_token) && sharedSrv?.url ? sharedSrv.url : window.location.origin,
    setAccount,
    sharedSrv,
  };
}
