import { useEffect, useRef } from "react";
import { api } from "../api";
import { APP_EVENTS, dispatchAppEvent, LIBRARY_POLL_TICK } from "./appEvents";
import { hasActiveGenerationJob } from "./generationDisplay";
import type { Filters, Generation } from "../types";
import type { LibraryIntent } from "./useGenerationLibraryData";

// 처리 중 카드에서 화면에 보이는 진행 필드 — 확인 시각(last_checked_at·next_check_at)은 15초 안전망이 맞춘다.
const PROGRESS_FIELDS = ["status", "error", "execution_phase", "provider_status", "recovery_probe_status", "check_failures"] as const;
const ACTIVE_CHECK_MS = 3_000;
const ACTIVE_FULL_MS = 15_000;
const TEAM_LEGACY_MS = 15_000;
const TEAM_IDLE_MS = 60_000;
// 처리 중 카드 확인의 제한 시간 — 넘으면 실제로 끊고 '바뀜'으로 보아 목록을 받는다(목록 쪽은 자기 30초 제한이 있다).
export const ACTIVE_CHECK_TIMEOUT_MS = 8_000;

function isActive(g: Generation): boolean {
  return g.status === "pending" || g.status === "running";
}

// 처리 중 카드가 바뀌었나 — 바뀌었거나 확인할 수 없으면(오류·시간 초과·끊김) true. 실패를 '바뀜 없음'으로 보지 않는다.
export async function activeGenerationsChanged(generations: Generation[], tab: Filters["tab"], stop?: AbortSignal): Promise<boolean> {
  const active = generations.filter(isActive);
  if (!active.length || active.some((g) => g._comfyPending || g._ktPending)) return true; // 임시 Comfy 카드는 서버에 없다 — 목록으로 맞춘다
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, ACTIVE_CHECK_TIMEOUT_MS);
  stop?.addEventListener("abort", abort);
  try {
    const batch = await api.getGenerationsBatch(active.map((g) => g.id), undefined,
      { ...(tab === "team" ? { authority: "team" as const } : {}), signal: controller.signal });
    return active.some((g) => {
      const fresh = Object.prototype.hasOwnProperty.call(batch.items, g.id) ? batch.items[g.id] : undefined;
      if (!fresh) return true;
      return PROGRESS_FIELDS.some((field) => field in fresh && fresh[field] !== g[field]);
    });
  } catch {
    return true;
  } finally {
    clearTimeout(timer);
    stop?.removeEventListener("abort", abort);
  }
}

interface UseGenerationAutoRefreshArgs {
  generations: Generation[];
  tab: Filters["tab"];
  // 주기 폴링·창 복귀는 "check" 로 부른다 — 실제 변경이 아니라 확인이다(걸러 보는 컷 화면은 받는 중이면 합류하고 첫 쪽만 본다, 83회차)
  reload: (silent?: boolean, light?: boolean, intent?: LibraryIntent) => void | Promise<void | boolean>;
  teamReady?: boolean;
  scopeKey?: string;
  loadError?: string | null;
  // 지금은 자동으로 다시 받지 않는다 — 폴더 창을 닫은 직후 옛 첫 쪽을 보이며 새 첫 쪽을 기다리는 동안(목록 훅의 staleList).
  //  그 사이에 자동 조회가 끼면 받던 첫 쪽이 seq 로 버려지고 한 번 더 받느라 조작 잠금이 한 왕복 더 간다(2026-10-07 실측:
  //  0.63초 → 1.2초). 막는 것은 **여기서 시작하는 조회**(주기 폴링·창 복귀)뿐이다 — 실제 변경 통보(WS 동기화·알림)의 조회는
  //  그대로 두어 낡은 응답을 무효화하게 한다. 풀린 뒤 따로 한 번 더 받지 않는다(다음 틱은 원래 주기대로 온다).
  paused?: boolean;
}

export function useGenerationAutoRefresh({
  generations,
  tab,
  reload,
  paused = false,
  teamReady = false,
  scopeKey,
  loadError,
}: UseGenerationAutoRefreshArgs) {
  const hasActiveJob = hasActiveGenerationJob(generations);
  // 최신 값을 ref 로 읽어 진입만 막는다 — paused 로 아래 effect 를 다시 만들면 주기가 처음부터 다시 돌고, 진행 중 표시
  //  (inflight)가 지워져 아직 안 끝난 폴링 위에 다음 폴링이 겹친다.
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const generationsRef = useRef(generations);
  generationsRef.current = generations;
  const policy = useRef({ teamReady, loadError });
  policy.current = { teamReady, loadError };
  const reschedule = useRef<() => void>(() => {});
  const teamChangePending = useRef<() => boolean>(() => false);

  useEffect(() => {
    let alive = true;
    let busy = false;
    let pending = false;
    teamChangePending.current = () => pending;
    let merge: ReturnType<typeof setTimeout> | undefined;
    let checking: AbortController | null = null;
    let lastFullAt = Date.now();
    let lastSuccess = lastFullAt;
    let timer: ReturnType<typeof setInterval> | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const hidden = () => document.visibilityState === "hidden";
    const idleTeam = tab === "team" && !hasActiveJob;
    const interval = () => hasActiveJob ? ACTIVE_CHECK_MS
      : policy.current.teamReady && !policy.current.loadError ? TEAM_IDLE_MS : TEAM_LEGACY_MS;

    const refresh = async (source: "poll" | "visible" | "change" | "retry") => {
      if (!alive || hidden() || (source !== "change" && pausedRef.current)) return;
      const now = Date.now();
      if (busy) {
        if (checking && (pending || now - lastFullAt >= ACTIVE_FULL_MS)) checking.abort();
        return;
      }
      if (source === "visible" && !pending && now - lastSuccess < 5000) return;
      if (source === "poll" && (merge || (!pending && (retry || now - lastSuccess < interval() / 2)))) return;
      clearTimeout(merge);
      merge = undefined;
      busy = true;
      try {
        if (!pending && source === "poll" && hasActiveJob && now - lastFullAt < ACTIVE_FULL_MS) {
          checking = new AbortController();
          const changed = await activeGenerationsChanged(generationsRef.current, tab, checking.signal);
          checking = null;
          if (!alive || hidden() || (!pending && (!changed || pausedRef.current))) return;
        }
        const invalidate = pending;
        pending = false;
        clearTimeout(retry);
        retry = undefined;
        const started = Date.now();
        if (idleTeam && interval() === TEAM_IDLE_MS) schedule();
        if (invalidate) dispatchAppEvent(APP_EVENTS.libraryChanged);
        const applied = await reload(true, !invalidate, invalidate ? "invalidate" : "check");
        if (!alive) return;
        if (applied !== false) lastSuccess = lastFullAt = started;
        else scheduleRetry();
        if (idleTeam && !invalidate && !hidden()) dispatchAppEvent(APP_EVENTS.libraryChanged, LIBRARY_POLL_TICK);
      } catch {
        if (alive) scheduleRetry();
      } finally {
        busy = false;
        if (alive && pending && !hidden()) void refresh("change");
      }
    };
    function scheduleRetry() {
      if (!idleTeam) return;
      clearTimeout(retry);
      retry = setTimeout(() => {
        retry = undefined;
        void refresh("retry");
      }, TEAM_LEGACY_MS);
    }
    const schedule = () => {
      clearInterval(timer);
      if (tab !== "compose" && (idleTeam || hasActiveJob)) {
        timer = setInterval(() => { void refresh("poll"); }, interval());
      }
    };
    reschedule.current = schedule;
    const changed = (event: Event) => {
      pending = true;
      if (hidden()) return;
      if (busy || !(event as CustomEvent).detail?.merge) {
        void refresh("change");
      } else if (!merge) {
        // 첫 신호부터 400ms. 진행 중인 요청에는 타이머를 남기지 않고 finally에서 한 번만 이어받는다.
        merge = setTimeout(() => {
          merge = undefined;
          void refresh("change");
        }, 400);
      }
    };
    const visible = () => {
      if (document.visibilityState === "visible") void refresh(pending ? "change" : "visible");
    };
    if (tab === "team") window.addEventListener(APP_EVENTS.teamChanged, changed);
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("focus", visible);
    return () => {
      alive = false;
      teamChangePending.current = () => false;
      checking?.abort();
      clearInterval(timer);
      clearTimeout(retry);
      clearTimeout(merge);
      window.removeEventListener(APP_EVENTS.teamChanged, changed);
      document.removeEventListener("visibilitychange", visible);
      window.removeEventListener("focus", visible);
    };
  }, [hasActiveJob, reload, tab, scopeKey]);

  // 지원 확인만 바뀌어도 기존 요청·보류는 보존한다.
  const fast = hasActiveJob || !teamReady || !!loadError;
  useEffect(() => { reschedule.current(); }, [fast, hasActiveJob, reload, tab, scopeKey]);
  return teamChangePending;
}
