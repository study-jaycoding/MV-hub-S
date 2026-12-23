// 현재 사용자의 프로젝트 관리 역량 판정 — 관리자 창 프로젝트 탭과 동일 기준.
// AUTH off 면 백엔드가 require_global_cap 을 통과시키므로 UI 도 전부 허용.
// 단 프록시 모드(로컬 AUTH off + 공유 서버 토큰)는 예외 — 서버가 read_all 을 강제하므로
// 서버 역할로 판정해야 한다(전부 허용으로 오판하면 대시보드 API 가 403 으로 전멸).
import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import { sharedApi } from "./sharedApi";
import { findCurrentMember, viewerGlobalRoles } from "./accountIdentity";
import { hasGlobalCap } from "../types";
import { APP_EVENTS } from "./appEvents";
import { getApiPause, getAuthToken, isHttpStatus, setAuthToken } from "./http";
import { loadString } from "./storage";
import { STORAGE_KEYS } from "./storageKeys";

export interface ManageCaps {
  loaded: boolean;
  authOff: boolean;
  system: boolean;
  viewerUid: string | null;
  actorUid?: string | null; // 서버가 담당자를 견줄 때 쓰는 번호 — 생성 계정이 아직 연결되지 않았으면 임시 번호(deps.account_actor_uid 와 같다)
  createProject: boolean; // 생성/편집/폴더/삭제
  grantRole: boolean; // 멤버 프로젝트 역할 부여
  readAll: boolean; // 워크스페이스 전체 통계 열람 — admin/PM/PD
  contextKey?: string; // 계정/권한 변경 시 관리 화면의 이전 미리보기와 요청을 폐기하는 키
  exportSessionKey?: string;
  identityVerified?: boolean;
}

const NONE: ManageCaps = {
  loaded: false,
  authOff: false,
  system: false,
  viewerUid: null,
  createProject: false,
  grantRole: false,
  readAll: false,
};

/** 마지막으로 확인한 공유 서버·계정(이 창). verified = 가장 최근 조회에서도 확인됐는가.
 *  별도 관리 창에는 getConnectionKey() 가 없어, 표를 읽은 곳과 저장할 곳이 같은지 이것으로 견준다. */
export const manageConnection: { identity: string; verified: boolean; check?: Promise<void>; editing?: boolean } = { identity: "", verified: true }; // check = 지금 도는 조회 · editing = 관리 표에 저장하지 않은 입력이나 열어 둔 입력창이 있다
const connectionSubs = new Set<() => void>();
export const subscribeManageConnection = (listener: () => void) => { connectionSubs.add(listener); return () => { connectionSubs.delete(listener); }; };
export const setManageConnection = (patch: { identity?: string; verified?: boolean }) => {
  Object.assign(manageConnection, patch);
  connectionSubs.forEach((listener) => listener());
};

const actorUidOf = (account: { creator_uid?: string | null; email?: string | null } | null | undefined) =>
  account?.creator_uid || (account?.email ? `acct:${account.email.trim().toLowerCase()}` : null);

export function useManageCaps(reloadSignal = 0): ManageCaps {
  const [caps, setCaps] = useState<ManageCaps>(NONE);
  const [accountRevision, setAccountRevision] = useState(0);
  const sequence = useRef(0);
  // 별도 관리 창은 본창의 연결 키가 없다. 주소·이메일은 화면 키에 넣지 않고 변경 횟수만 전달한다.
  const connection = useRef({ identity: "", revision: 0 });
  // 완료 탭의 결과는 권한 재조회가 실패해도 마지막으로 확인한 계정에 귀속된다.
  const verifiedSession = useRef<string | null>(null);
  useEffect(() => {
    const invalidate = () => {
      if (getApiPause()) return; // 멈춘 중(Jay 결정 4B) — 권한·화면을 그대로 둔다(작업표가 다시 그려져 초안을 잃지 않게, Codex 4B 2차)
      sequence.current += 1;
      verifiedSession.current = null;
      setCaps(NONE);
      setAccountRevision((revision) => revision + 1);
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== STORAGE_KEYS.authToken &&
          event.key !== STORAGE_KEYS.activeAccount) return;
      // 다른 탭 로그아웃 뒤 멈춘 중(저장 못 한 설명이 있다 — Jay 결정 4B)이면 화면을 내리지 않는다. 띠의 [새로 고침]이 정한다
      if (getApiPause()) return;
      // 별도 관리 창에는 메인 App의 인증 훅이 없다. 저장된 새 자격으로 다시 확인한다.
      setAuthToken(loadString(STORAGE_KEYS.authToken) || null);
      invalidate();
    };
    const onAuthRequired = () => {
      if (getApiPause()) return;
      sequence.current += 1;
      verifiedSession.current = null;
      setCaps(NONE);
      // 실패한 권한 조회가 다시 401을 내면서 즉시 재시도 루프를 만들지 않는다.
      // 새 로그인/기존 관리 갱신 신호가 도착할 때만 다시 확인한다.
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener(APP_EVENTS.accountUpdated, invalidate);
    window.addEventListener(APP_EVENTS.authRequired, onAuthRequired);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(APP_EVENTS.accountUpdated, invalidate);
      window.removeEventListener(APP_EVENTS.authRequired, onAuthRequired);
    };
  }, []);
  useEffect(() => {
    let alive = true;
    const request = ++sequence.current;
    const token = getAuthToken();
    const account = loadString(STORAGE_KEYS.activeAccount);
    const current = () => alive && request === sequence.current && token === getAuthToken() &&
      account === loadString(STORAGE_KEYS.activeAccount);
    let identity: string | undefined;
    const accept = (next: ManageCaps, check: "verified" | "unavailable" | "logged-out" = "verified") => {
      if (!current() || getApiPause()) return; // 멈춘 중의 재조회(막힌 요청의 실패 포함)는 권한을 바꾸지 않는다
      if (identity !== undefined && connection.current.identity !== identity) {
        connection.current = { identity, revision: connection.current.revision + 1 };
        verifiedSession.current = null;
      }
      setManageConnection({ ...(identity !== undefined ? { identity } : {}), verified: check === "verified" });
      if (check === "verified") verifiedSession.current = JSON.stringify([next.authOff, next.viewerUid]);
      else if (check === "logged-out") verifiedSession.current = null;
      const contextKey = JSON.stringify([accountRevision, connection.current.revision, next.viewerUid, next.authOff,
        next.system, next.readAll, next.createProject, next.grantRole]);
      const exportSessionKey = JSON.stringify([accountRevision, connection.current.revision, verifiedSession.current]);
      const identityVerified = check === "verified";
      setCaps((previous) => previous.contextKey === contextKey && previous.loaded
        && previous.exportSessionKey === exportSessionKey && previous.identityVerified === identityVerified
        ? previous : { ...next, contextKey, exportSessionKey, identityVerified });
    };
    // 다른 서버·계정인 것을 안 순간부터 막는다 — 권한 응답까지 기다리면 그사이의 저장이 새 서버로 간다
    const seen = (next: string) => {
      identity = next;
      if (next !== manageConnection.identity && current() && !getApiPause()) setManageConnection({ verified: false });
    };
    const check = (async () => {
      try {
        const cfg = await api.authConfig();
        if (!cfg.auth_enabled) {
          // 프록시 모드면 서버 역할로 판정 — read_all 전용 API 를 자격 없이 부르지 않게.
          const status = await sharedApi.sharedServerStatus();
          seen(status.configured ? JSON.stringify([status.url, status.email]) : "");
          if (status.configured && !status.has_token) {
            accept({ ...NONE, loaded: true }, "logged-out");
            return;
          }
          if (status?.configured && status?.has_token) {
            const account = await api.me();
            const roles = account?.global_roles || status.roles || []; // status 는 로그인 때의 역할이라 그 뒤의 회수를 모른다
            if (current())
              accept({
                loaded: true,
                authOff: false,
                system: hasGlobalCap(roles, "system"),
                viewerUid: account?.creator_uid || null,
                actorUid: actorUidOf(account),
                createProject: hasGlobalCap(roles, "create_project"),
                grantRole: hasGlobalCap(roles, "grant_project_role"),
                readAll: hasGlobalCap(roles, "read_all"),
              });
            return;
          }
          // 인증 off — 단독/로컬 모드는 누구나(백엔드도 통과).
          if (current())
            accept({
              loaded: true,
              authOff: true,
              system: true,
              viewerUid: null,
              createProject: true,
              grantRole: true,
              readAll: true,
            });
          return;
        }
        seen("");
        const [account, members] = await Promise.all([
          api.me(),
          api.members().catch(() => []),
        ]);
        const roles = viewerGlobalRoles(account, members);
        const currentMember = findCurrentMember(account, members);
        if (current())
          accept({
            loaded: true,
            authOff: false,
            system: hasGlobalCap(roles, "system"),
            viewerUid: account?.creator_uid || currentMember?.uid || null,
            actorUid: actorUidOf(account),
            createProject: hasGlobalCap(roles, "create_project"),
            grantRole: hasGlobalCap(roles, "grant_project_role"),
            readAll: hasGlobalCap(roles, "read_all"),
          });
      } catch (error) {
        if (!current() || getApiPause()) return;
        if (isHttpStatus(error, 401)) {
          sequence.current += 1;
          verifiedSession.current = null;
          setCaps(NONE);
        } else if (manageConnection.editing && (identity === undefined || identity === connection.current.identity)) {
          // 확인을 못 했을 뿐 회수된 것이 아니다 — 여기서 권한을 끄면 관리 표가 내려가 저장하지 않은 입력이 사라진다.
          // 다시 확인될 때까지 저장은 막는다(manageConnection) — 그사이 허브의 연결이 다른 서버로 바뀌었을 수 있다.
          setManageConnection({ verified: false });
          setCaps((previous) => (previous.identityVerified === false ? previous : { ...previous, identityVerified: false }));
        } else {
          accept({ ...NONE, loaded: true }, "unavailable");
        }
      }
    })();
    manageConnection.check = check;
    void check.finally(() => { if (manageConnection.check === check) manageConnection.check = undefined; });
    return () => {
      alive = false;
    };
  }, [reloadSignal, accountRevision]);
  return caps;
}
