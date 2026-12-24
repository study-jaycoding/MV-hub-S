import { clearRemoteKtSaving, ktSaveProgress } from "./ktResult";
import { signalSceneWriter } from "./sceneWriter";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import { boardSocket } from "./mvboard";
import { api, connectProgress } from "../api";
import { APP_EVENTS, dispatchAppEvent } from "./appEvents";
import { postAssetsUpdated } from "./assetBroadcast";
import type { ColorEditLedger } from "./generationColorState";
import {
  decideLibrarySync,
  trackBareSyncedForReload,
  trackOwnSyncedForReload,
  type LibraryMutationOrigin,
} from "./librarySync";
import { isKnownGen, observeStatus } from "./sceneRecentDoneStore";
import { mergeFreshGeneration } from "./stateReconciliation";
import type { Generation, ProgressMessage } from "../types";

/** progress 한 건을 카드에 반영한다. **서버가 말한 것만** 바꾸고, error 를 담지 않은
 *  메시지(단순 running 통지)는 기존 사유를 그대로 둔다.
 *
 *  ★running 이라고 error 를 지우면 안 된다 — generations.py 가 '확인중 — 실제 상태 재확인
 *  대기' 를 running 상태로 DB 에 직접 써 두고, 카드는 그 문구로 '확인 중' 배지를 띄운다
 *  (isVerifying). 지우면 배지가 '생성중' 으로 되돌아간다. */
export function applyProgressToGen(g: Generation, m: ProgressMessage): Generation {
  const next: Generation = { ...g, status: m.status! };
  if ("error" in m) next.error = m.error ?? null;
  // 실패가 확정되면 실행 단계도 함께 맞춘다. WS 는 단계를 싣지 않고, 실패한 카드는 폴링 대상에서
  // 빠진다(useGenerationAutoRefresh 는 활성 잡이 있을 때만 돈다) — 그냥 두면 툴팁에 '단계: 생성 중',
  // '다음 확인: ...' 같은 옛 정보가 남는다. 서버도 이때 요청을 failed 로 둔다(코덱스 리뷰).
  if (m.status === "failed" || m.status === "nsfw") next.execution_phase = "failed";
  return next;
}

interface UseGenerationProgressArgs {
  enabled: boolean;
  gens: Generation[];
  scopeKey: string;
  connectionKey?: string;
  teamTab?: boolean;
  badgePoll?: boolean;
  setGens: Dispatch<SetStateAction<Generation[]>>;
  reload: (silent?: boolean, light?: boolean) => void | Promise<void>;
  bumpBoard: () => void;
  setSyncTick: Dispatch<SetStateAction<number>>;
  historyBoardVisible: boolean;
  commentsVisible: boolean;
  // 색 편집 장부(목록 훅의 것) — 완료 뒤 상세 조회의 응답이 그사이 칠한 색을 덮지 않게, 조회가 출발할 때 도장을 찍는다.
  colorLedger?: ColorEditLedger;
  // 지금 화면의 주인이 걸러 보는 컷 화면인가(83회차) — 그 화면의 자료(걸러진 목록)는 이 setGens 로 고칠 수 없다. 참이면 완료 뒤 상세 보정 대신
  //  실제 변경으로 다시 받게 한다(reload — 그쪽 invalidate).
  cutOwned?: () => boolean;
}

const ACTIVE_PROGRESS_STATUSES = new Set(["pending", "queued", "running", "processing"]);
const SYNC_DEBOUNCE_MS = 400;
const SYNC_WAIT_POLL_MS = 100;
const SYNC_WAIT_MAX_MS = 5000;

type DetailToken = { valid: boolean; inFlight: boolean };
type DetailBook = { onCommit: (gens: Generation[], changedScope: boolean) => void };

export function shouldObserveProgressStatus(
  generationId: string | null | undefined,
  status: string | null | undefined,
  known: (id: string) => boolean = isKnownGen,
): boolean {
  return Boolean(
    generationId && status && (ACTIVE_PROGRESS_STATUSES.has(status) || known(generationId)),
  );
}

export function refreshVisibleSyncConsumers({
  historyBoardVisible,
  commentsVisible,
  bumpBoard,
  bumpComments,
}: {
  historyBoardVisible: boolean;
  commentsVisible: boolean;
  bumpBoard: () => void;
  bumpComments: () => void;
}): void {
  // 숨은 보드는 열릴 때 mount 조회하고, 닫힌 코멘트 패널도 genId mount 조회를 한다.
  // 보이지 않는 소비자의 카운터까지 올리면 App 전체와 큰 SceneBoard가 의미 없이 다시 렌더된다.
  if (historyBoardVisible) bumpBoard();
  if (commentsVisible) bumpComments();
}

export function useGenerationProgress({
  enabled,
  gens,
  scopeKey,
  connectionKey,
  teamTab = false,
  badgePoll = false,
  setGens,
  reload,
  bumpBoard,
  setSyncTick,
  historyBoardVisible,
  commentsVisible,
  colorLedger,
  cutOwned,
}: UseGenerationProgressArgs) {
  const [readyKey, setReadyKey] = useState<string | undefined | null>(null);
  const teamTabRef = useRef(teamTab);
  teamTabRef.current = teamTab;
  const committedRef = useRef({ scopeKey, gens });
  const bookRef = useRef<DetailBook | null>(null);
  useLayoutEffect(() => {
    const changedScope = committedRef.current.scopeKey !== scopeKey;
    // 중단된 렌더는 요청 기준/계정을 바꾸지 않는다. 새 committed 목록을 먼저 공개한다.
    committedRef.current = { scopeKey, gens };
    bookRef.current?.onCommit(gens, changedScope);
  });
  // 표시 상태 변화만으로 WebSocket 연결을 다시 만들지 않도록 최신값은 ref로 읽는다.
  const visibleConsumersRef = useRef({ historyBoardVisible, commentsVisible });
  visibleConsumersRef.current = { historyBoardVisible, commentsVisible };
  const cutOwnedRef = useRef(cutOwned);
  cutOwnedRef.current = cutOwned;
  useEffect(() => {
    // 로그인 화면·승인 대기 화면에서는 서버가 거절할 연결 자체를 만들지 않는다.
    setReadyKey(null);
    if (!enabled) return;
    let alive = true;
    const pendingByGen = new Map<string, DetailToken>();
    const book: DetailBook = {
      onCommit(list, changedScope) {
        if (!pendingByGen.size) return;
        if (changedScope) {
          for (const token of pendingByGen.values()) token.valid = false;
          pendingByGen.clear();
          return;
        }
        const liveIds = new Set(list.map((g) => g.id));
        // Map 순회 중 현재 항목 삭제는 안전하다. 진행 중 요청에는 크기 기반 축출을 하지 않는다.
        for (const [id, token] of pendingByGen) {
          if (!token.inFlight && !liveIds.has(id)) {
            // 불변식: 장부에서 사라진 token은 반드시 valid=false. queued updater도 이를 읽는다.
            token.valid = false;
            pendingByGen.delete(id);
          }
        }
      },
    };
    bookRef.current = book;
    let syncedTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingSyncOrigins: LibraryMutationOrigin[] | undefined;
    let forceFullSync = false;
    let pendingSyncSince = 0;
    // 이 묶음에 재연결 보정이 들었다 — 메아리 억제(방금 끝난 조회의 보호 구간)로 건너뛰지 않는다. 끊긴 동안의 변경은 그 조회 뒤에
    //  일어났을 수 있다(53회차 — Codex 검토). 일반 synced 의 억제는 그대로다.
    let reconnectCatchUp = false;
    let teamPending = false;

    const flushSynced = () => {
      syncedTimer = null;
      const team = teamPending && teamTabRef.current;
      teamPending = false;
      if (pendingSyncOrigins === undefined) return;
      const wasBareSync = forceFullSync;
      const decision = team || reconnectCatchUp ? "reload" : decideLibrarySync(wasBareSync ? undefined : pendingSyncOrigins);
      // 내 변경을 포함한 목록 요청이 아직 진행 중이면 끝날 때까지 짧게 기다린다. 실패하면 inflight
      // 표식이 사라져 reload로 전환한다. 비정상적으로 오래 걸리면 5초 뒤 안전하게 한 번 더 읽는다.
      if (decision === "wait" && Date.now() - pendingSyncSince < SYNC_WAIT_MAX_MS) {
        syncedTimer = setTimeout(flushSynced, SYNC_WAIT_POLL_MS);
        return;
      }
      const flushedOrigins = pendingSyncOrigins;
      pendingSyncOrigins = undefined;
      forceFullSync = false;
      reconnectCatchUp = false;
      pendingSyncSince = 0;
      if (decision !== "skip") {
        if (wasBareSync) trackBareSyncedForReload();
        // bare와 요청 출처가 같은 debounce 묶음에 섞여도, HTTP 응답보다 먼저 온 내 mutation id를
        // 곧 시작할 reload가 함께 덮도록 별도로 추적한다. 순수 bare에서는 빈 배열이라 no-op이다.
        trackOwnSyncedForReload(flushedOrigins);
        // 외부 기기·다른 창 변경은 현재 SceneBoard의 완료 카드 데이터와 사이드바 카운트도
        // 갱신해야 한다. 전체 목록 reload만으로는 compose 탭의 useSceneGenData가 깨어나지 않는다.
        if (teamTabRef.current) {
          if (!team) dispatchAppEvent(APP_EVENTS.teamChanged);
        } else {
          dispatchAppEvent(APP_EVENTS.libraryChanged);
          void reload(true);
        }
      }
      // 목록 reload를 생략해도 현재 보이는 코멘트와 히스토리 보드는 가벼운 자기 갱신 신호를 받는다.
      refreshVisibleSyncConsumers({
        ...visibleConsumersRef.current,
        bumpBoard,
        bumpComments: () => { if (!badgePoll) setSyncTick((t) => t + 1); },
      });
    };

    const queueSynced = (origins: LibraryMutationOrigin[] | undefined) => {
      if (pendingSyncOrigins === undefined) {
        pendingSyncOrigins = [];
        pendingSyncSince = Date.now();
      }
      if (!origins?.length) forceFullSync = true;
      else pendingSyncOrigins.push(...origins);
      if (!teamTabRef.current && syncedTimer) {
        clearTimeout(syncedTimer);
        syncedTimer = null;
      }
      if (!syncedTimer) syncedTimer = setTimeout(flushSynced, SYNC_DEBOUNCE_MS);
    };

    const off = connectProgress(
      (m) => {
        if (!alive) return;
        if (m.type === "scene_writer_want" || m.type === "scene_writer_changed") {
          signalSceneWriter();
          return;
        }
        if (m.type === "assets_changed") {
          // 어셋 파일 실시간 변경(watchdog) → BroadcastChannel 로 재전파해 어셋 창·캔버스가 각자 갱신.
          postAssetsUpdated(Array.isArray(m.projects) ? m.projects : [], m.origins);
          return;
        }
        if (m.type === "kt_result_save") {
          ktSaveProgress(m);
          return;
        }
        if (m.type === "asset_sync_changed") {
          dispatchAppEvent(APP_EVENTS.assetSyncWake);
          return;
        }
        if (m.type === "team_comments_changed") {
          dispatchAppEvent(APP_EVENTS.teamCommentsChanged);
          return;
        }
        if (m.type === "team_changed") {
          // 목록 훅이 요청 중이면 즉시 보류한다. 같은 묶음의 synced는 두 번째 조회를 만들지 않는다.
          if (teamTabRef.current) {
            teamPending = true;
            if (!syncedTimer) syncedTimer = setTimeout(flushSynced, SYNC_DEBOUNCE_MS);
            dispatchAppEvent(APP_EVENTS.teamChanged, { merge: true });
          }
          return;
        }
        if (m.type === "synced") {
          queueSynced(m.origins);
          if (badgePoll) dispatchAppEvent(APP_EVENTS.teamCommentsChanged);
          return;
        }
        if (!m.status) return;
        if (m.generation_id) dispatchAppEvent(APP_EVENTS.editHistoryChanged, m.generation_id);
        // 서버가 확정 상태를 push한 즉시 캔버스 glow 전환도 반영한다. 다만 create 응답(seedPending)보다
        // 초고속 done이 먼저 온 미확정 id를 settled로 박으면 glow를 잃으므로, active이거나 이미 아는 id만.
        // 배치 폴링은 WS 누락·재연결의 안전망으로 남는다.
        if (m.generation_id && shouldObserveProgressStatus(m.generation_id, m.status)) {
          observeStatus(m.generation_id, m.status);
        }
        const generationId = m.generation_id;
        const prior = generationId ? pendingByGen.get(generationId) : undefined;
        if (prior) prior.valid = false;
        const token: DetailToken | null = m.status === "done" && generationId
          ? { valid: true, inFlight: true } : null;
        if (generationId && token) pendingByGen.set(generationId, token);
        else if (generationId && prior) {
          prior.valid = false;
          pendingByGen.delete(generationId);
        }
        // updater 밖에서 immutable 기준 둘을 잡는다. 진행 WS가 아직 commit되지 않아도 안전하다.
        const requestScope = committedRef.current.scopeKey;
        const base = token ? committedRef.current.gens.find((g) => g.id === generationId) : undefined;
        const expected = base ? applyProgressToGen(base, m) : undefined;
        setGens((prev) =>
          prev.map((g) => (g.id === m.generation_id ? applyProgressToGen(g, m) : g)),
        );
        // 실패·NSFW 는 상세 재조회를 걸지 않는다. 사유는 위에서 WS 가 이미 실어 왔고, 재조회를
        // 걸면 그 답이 늦게 도착해 그사이 완료된 카드를 옛 실패로 되돌릴 수 있다(코덱스 리뷰).
        if (token && generationId) {
          const guarded = () => alive && requestScope === committedRef.current.scopeKey && token.valid;
          const reloadIfCurrent = () => Promise.resolve()
            .then(() => { if (guarded()) return reload(true, true); })
            .catch(() => {}); // 동기 throw도 한 번만 처리하고 finally까지 연결한다.
          if (cutOwnedRef.current?.()) {
            // 걸러 보는 컷 화면이 주인이다 — 목록 setter 로 고친 값은 그 화면에 닿지 않는다. 다시 받기(그쪽 invalidate) 한 번만 — 상세 보정 뒤의
            //  다시 받기와 겹치면 끝까지 받기가 두 번 돈다.
            void reloadIfCurrent().finally(() => { token.inFlight = false; }); // 상세 보정과 같이 — 확인 전에 장부가 이 표식을 지우지 않게
            bumpBoard();
            return;
          }
          // 출발 시점을 찍는다 — 아래 병합의 값 비교는 '지웠다 다시 칠해 출발 때의 색으로 돌아온 것'을 편집으로 보지 못한다
          //  (색은 장부에 편집 번호가 있다 — 출발 뒤에 칠했거나 저장이 대기 중이면 응답의 색 대신 칠한 색을 쓴다).
          const keepPainted = colorLedger?.stamp();
          api
            .getGeneration(generationId)
            .then((fresh) => {
              if (!guarded()) return;
              if (!base || !expected) {
                // 기준 없는 경로의 token 보유는 안전 필수가 아니라 settle 단일화 목적이다.
                return reloadIfCurrent();
              }
              setGens((prev) => {
                if (!guarded()) return prev;
                let changed = false;
                const next = prev.map((current) => {
                  if (current.id !== generationId || fresh.id !== generationId) return current;
                  const settled = mergeFreshGeneration(base, current, fresh, expected);
                  // 장부는 화면에 실제로 들어가는 값에 태운다 — 받아들인 색을 장부가 기억하므로, 병합이 버릴 수도 있는 응답의 색을 보이면 안 된다.
                  const merged = keepPainted ? keepPainted([settled])[0] : settled;
                  changed ||= merged !== current;
                  return merged;
                });
                return changed ? next : prev; // append하지 않아 삭제/화면 이탈 카드를 되살리지 않는다.
              });
            })
            .catch(() => { if (guarded()) return reloadIfCurrent(); })
            .finally(() => { token.inFlight = false; });
          // 응답 settle은 updater의 commit이 아니다. live ID token은 다음 메시지까지 남겨 둔다.
          bumpBoard();
        }
      },
      // 다시 붙었다 — 출처 없는 synced 와 같은 전체 보정으로 보낸다: 목록 reload 만으로는 캔버스의 완료 카드·사이드바(libraryChanged)와
      //  열린 히스토리·코멘트(refreshVisibleSyncConsumers)가 끊긴 동안의 변경을 못 따라잡았다(53회차). 첫 연결에는 불리지 않는다.
      () => {
        dispatchAppEvent(APP_EVENTS.editHistoryChanged);
        dispatchAppEvent(APP_EVENTS.assetSyncWake);
        clearRemoteKtSaving();
        reconnectCatchUp = true;
        queueSynced(undefined);
        if (badgePoll) dispatchAppEvent(APP_EVENTS.teamCommentsChanged, { reconnect: true });
      },
      boardSocket,
      ready => { if (alive) setReadyKey(ready ? connectionKey : null); },
    );
    return () => {
      alive = false;
      for (const token of pendingByGen.values()) token.valid = false;
      pendingByGen.clear();
      if (bookRef.current === book) bookRef.current = null;
      if (syncedTimer) clearTimeout(syncedTimer);
      off();
    };
  }, [badgePoll, bumpBoard, colorLedger, connectionKey, enabled, reload, setGens, setSyncTick]);
  return enabled && readyKey === connectionKey;
}
