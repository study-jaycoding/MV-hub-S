import { useEffect, useLayoutEffect, useRef } from "react";
import type { Dispatch, SetStateAction } from "react";
import { api } from "../api";
import type { Generation } from "../types";
import { APP_EVENTS } from "./appEvents";
import { commentBadgeTargets, decideCommentBadgeUpdate, type CommentCount, type PanelSeen } from "./commentBadgeTargets";

interface UseCommentBadgePollArgs {
  generations: Generation[];
  setGens: Dispatch<SetStateAction<Generation[]>>;
  onRefreshPanel?: () => void;
  onRefreshStats?: () => void;
  captureCoverage?: () => () => Promise<Set<string> | null>;
  teamReady?: boolean;
  scopeKey?: string;
  intervalMs?: number;
  gridVisible?: boolean;
  openCommentGenId?: string | null;
}

const IDLE_MS = 60_000;
const MERGE_MS = 400;

export function useCommentBadgePoll(args: UseCommentBadgePollArgs) {
  const { scopeKey, teamReady, intervalMs = 10_000, gridVisible = true, openCommentGenId = null } = args;
  const latest = useRef(args);
  const schedule = useRef<() => void>(() => {});
  const panelEpoch = useRef({ openedAt: 0, checked: false });
  useLayoutEffect(() => { latest.current = args; });
  useLayoutEffect(() => { panelEpoch.current = { openedAt: Date.now(), checked: false }; }, [openCommentGenId]);

  useLayoutEffect(() => {
    let alive = true;
    let busy = false;
    let retry = false;
    let pending = false;
    let deferredBadge = false;
    let canRetryBadge = false;
    let waitingForList = false;
    let coverage: ReturnType<NonNullable<UseCommentBadgePollArgs["captureCoverage"]>> | undefined;
    let panelSeen: PanelSeen | null = null;
    let request: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastGrid = Date.now(), lastPanel = lastGrid;
    let lastFocus = -Infinity;
    const hidden = () => document.visibilityState === "hidden";
    const period = () => latest.current.teamReady && !retry ? IDLE_MS : intervalMs;

    function plan() {
      clearTimeout(timer);
      if (!alive || busy || hidden()) return;
      const { gridVisible = true, openCommentGenId } = latest.current;
      if (!pending && !gridVisible && !openCommentGenId) return;
      const due = Math.min(gridVisible ? lastGrid + period() : Infinity,
        openCommentGenId ? lastPanel + intervalMs : Infinity);
      timer = setTimeout(tick, pending || deferredBadge ? MERGE_MS : Math.max(0, due - Date.now()));
    }
    schedule.current = plan;

    async function tick() {
      if (!alive || busy || hidden()) return;
      clearTimeout(timer);
      const refreshStats = pending;
      const signaled = pending || deferredBadge;
      const retryOnReplacement = canRetryBadge;
      canRetryBadge = false;
      deferredBadge = false;
      pending = false;
      waitingForList = false;
      const covered = coverage;
      coverage = undefined;
      const started = Date.now();
      const full = signaled || started >= lastGrid + period();
      busy = true;
      const controller = new AbortController();
      request = controller;
      const epoch = panelEpoch.current;
      const active = () => alive && !controller.signal.aborted && !hidden();
      try {
        const confirmed = await covered?.();
        if (!active()) return;
        const { generations, gridVisible = true, openCommentGenId: panel = null } = latest.current;
        const grid = full && gridVisible ? generations : [];
        const targets = commentBadgeTargets(grid, panel);
        if (full) lastGrid = started;
        lastPanel = started;
        if (refreshStats) latest.current.onRefreshStats?.();
        // 격자와 패널이 모두 닫혔으면 통계만 받고, 다시 열릴 때 배지를 확인한다.
        deferredBadge = signaled && !gridVisible && !panel;
        if (deferredBadge && retryOnReplacement) canRetryBadge = true;
        if (!targets.length) return;

        const ids = confirmed ? targets.filter(id => !confirmed.has(id)) : targets;
        const counts: Record<string, CommentCount> = ids.length ? await api.commentCounts(ids, controller.signal) : {};
        if (!active()) return;
        if (full) retry = false;

        const decision = decideCommentBadgeUpdate(generations, counts, panel, panelSeen);
        if (panel && epoch === panelEpoch.current && latest.current.openCommentGenId === panel) {
          panelSeen = decision.nextPanelSeen;
          // 열면서 본문을 읽으므로 밀린 첫 확인만 걸러낸다. 동기화 신호와 10초 주기는 같은 개수의 수정도 반영한다.
          const opening = !epoch.checked && !signaled && started < epoch.openedAt + intervalMs;
          epoch.checked = true;
          const countChanged = opening && counts[panel] &&
            generations.some(g => g.id === panel && g.comment_count !== counts[panel].comment_count);
          if (!opening || decision.notifyPanel || countChanged) latest.current.onRefreshPanel?.();
        }
        if (latest.current.generations !== generations) {
          // 조회 중 새 알림이 왔다면 그 알림의 기회는 남긴다. 목록 교체만으로 통계를 다시 받지 않는다.
          if (retryOnReplacement && !pending && gridVisible && ids.length) {
            deferredBadge = true;
          }
          return;
        }
        if (!signaled && (decision.anyChange || decision.notifyPanel)) {
          api.invalidateGenerationStats();
          latest.current.onRefreshStats?.();
        }
        if (!gridVisible || !decision.anyChange) return;
        const requested = new Set(ids);
        latest.current.setGens(prev => {
          if (!alive || prev !== generations) return prev;
          return prev.map(g => {
            const c = requested.has(g.id) && counts[g.id];
            return c ? { ...g, has_unread: c.has_unread, comment_count: c.comment_count } : g;
          });
        });
      } catch {
        if (active()) {
          retry = true;
          lastGrid = lastPanel = Date.now();
        }
      } finally {
        request = null;
        busy = false;
        plan();
      }
    }

    const changed = (event: Event) => {
      const first = !pending;
      pending = true;
      canRetryBadge = true;
      coverage = latest.current.captureCoverage?.();
      api.invalidateGenerationStats();
      if ((event as CustomEvent).detail?.reconnect) void tick();
      else if (first) plan();
    };
    const listChanged = (event: Event) => {
      // 코멘트가 먼저 온 묶음도 목록 타이머 직후에 확인한다. 연속 신호가 조회를 계속 미루지는 않는다.
      if (!pending || !coverage || waitingForList || !(event as CustomEvent).detail?.merge) return;
      waitingForList = true;
      queueMicrotask(() => { if (alive && waitingForList) plan(); });
    };
    const resume = () => {
      if (hidden()) {
        clearTimeout(timer);
        request?.abort();
        lastFocus = -Infinity;
        return;
      }
      if (Date.now() - lastFocus < 5000) return;
      lastFocus = Date.now();
      pending = true;
      canRetryBadge = true;
      void tick();
    };
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("focus", resume);
    window.addEventListener(APP_EVENTS.teamCommentsChanged, changed);
    window.addEventListener(APP_EVENTS.teamChanged, listChanged);
    return () => {
      alive = false;
      clearTimeout(timer);
      request?.abort();
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("focus", resume);
      window.removeEventListener(APP_EVENTS.teamCommentsChanged, changed);
      window.removeEventListener(APP_EVENTS.teamChanged, listChanged);
    };
  }, [intervalMs, scopeKey]);

  useEffect(() => { schedule.current(); }, [intervalMs, scopeKey, teamReady, gridVisible, openCommentGenId]);
}
