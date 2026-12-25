import { APP_EVENTS, dispatchAppEvent, type AssetSyncDemand } from "./appEvents";
import { isOperationContextCurrent } from "../app/operationContext";
import { pruneGroups } from "./sceneDerive";
import { deleteTrashGroups, hasTrashMark, isSceneTrashed, liveScenes, matchesTrashSelection, movePagesToTrash, restoreTrashGroup, trashGroups, trashMoveMembers, incompleteTrashMessage, type TrashSelection } from "./sceneTrash";
import { subscribeNotebookSyncResult } from "./sceneNotebook";
import { setSceneWriterFlush } from "./sceneWriter";
import { effectiveParent, hasChildren, pageParentId, pageRelations, topLevelScenes } from "./scenePages";
import { t } from "./i18n";
import type { CanvasInputCommand, CanvasTarget } from "../features/canvas/api";
import { createCanvasDocumentPort, importCanvasSnapshot, restoreCanvasCardLinks } from "../features/canvas/api";
import { getAccountNamespace } from "./accountScope";
import { hubHasFeature, subscribeHubFeatures } from "./hubFeatures";
// Canvas 씬(빈 캔버스) 상태·CRUD 를 App.tsx 에서 추출.
//  · 씬 목록/활성/바인딩/선택 상태 + 씬 CRUD(선택·추가·이름변경·삭제)를 한곳에.
//  · patchSceneById/patchActiveScene: 대상 씬을 갱신하고 목록을 다시 읽는 반복 패턴을 DRY.
// 씬은 프로젝트 무관 전역(S1) — 모든 scenes 호출에 projectId=null. scenes.ts/sceneStore.ts가 IndexedDB 확정본과 미저장 변경을 관리한다.
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { CanvasGenerationTarget } from "./canvasGenerationRecovery";
import type { Scene, SceneRef, SceneSnapshot, SceneWriteResult } from "./scenes";
import {
  createScene,
  uid,
  confirmSceneWrite,
  getActiveSceneId,
  hasSceneConflicts,
  isSceneSaveFailing,
  listScenes,
  listPersistedScenes,
  readSceneCamera,
  recoverSceneConflicts,
  setActiveSceneId as persistActiveScene,
  subscribeSceneSaveState,
  subscribeSceneShapeRefused,
  updateScenesWith,
  updateScene,
  updateSceneCamera,
  writeSceneSnapshot,
} from "./scenes";
import { sameSceneContent } from "./sceneAbsorb";
import {
  findSceneAssetRefs,
  findSummaryText,
  forceSceneRefsAsk,
  relinkSceneAssetRefs,
  syncSceneAssetReferences, assetSyncScope, sceneAssetSyncFingerprint, type HistoryFingerprints,
  sceneRefWorkspaceId,
  type RelinkHooks,
  type RelinkTarget,
} from "./sceneAssetRelink";
import { applySceneMove, applyTabFolderOp, type SceneMove, type SceneWorkspace, type TabFolderOp } from "./sceneWorkspace";
import { clearSceneHistory } from "./sceneUndoStore";
import {
  countBackupOnlyScenes,
  importFromBackup,
  initSceneBackup,
  subscribeSceneBackupForked,
  subscribeSceneBackupSkipped,
  subscribeSceneBackupSkippedIds,
  getSceneBackupSkippedIds,
  subscribeSceneRestore,
} from "./sceneBackup";
import {
  initSceneCardLinks,
  serverCardLinks,
  subscribeCardLinksLoaded,
} from "./sceneCardLinks";
import { subscribeSceneStoreExternal } from "./sceneStore";
import type { CanvasSelection } from "./popupWindows";
import { acceptsSceneHandover, bringSceneForward, canvasSceneTarget, currentSceneWindow, flushCanvasMemoryReturn, isSceneCoordinator, ownsScene, ownsTabList, requestSceneAttach, subscribeSceneWindows, useSceneWindows, type SceneWindowContext } from "./popupWindows";
import { STORAGE_KEYS } from "./storageKeys";
import type { Generation } from "../types";

function withComfyState(memory: Scene, latest: Scene): Scene {
  const sameTrash = memory.trashedAt === latest.trashedAt && memory.trashBatch === latest.trashBatch && memory.trashRoot === latest.trashRoot;
  if (sameTrash && memory.comfyRuns === latest.comfyRuns && memory.comfyCardRuns === latest.comfyCardRuns) return memory;
  const next = { ...memory, comfyRuns: latest.comfyRuns, comfyCardRuns: latest.comfyCardRuns };
  delete next.trashedAt; delete next.trashBatch; delete next.trashRoot;
  if (hasTrashMark(latest)) Object.assign(next, { trashedAt: latest.trashedAt, trashBatch: latest.trashBatch, trashRoot: latest.trashRoot });
  return next;
}

const sameSceneList = (a: Scene[], b: Scene[]) => a.length === b.length && a.every((s, i) => s === b[i]);
/**
 * 저장소가 바깥 변화를 알렸을 때 화면 목록 합치기(applyExternal). 활성 씬은 내 것 유지(편집 보존), 나머지는 최신.
 * 길이·순서·각 씬 객체가 같으면 이전 목록을 그대로 돌려준다 — 같은 목록을 새 배열로 넣어 앱·판 전체가 다시 그려졌다(2026-11-10).
 */
export function mergeExternalSceneList(prev: Scene[], latest: Scene[], activeId: string | null, following: boolean, notify: (msg: string) => void): Scene[] {
  if (following) return sameSceneList(prev, latest) ? prev : latest; // 캔버스가 다른 창에 떠 있다 — 지킬 내 편집이 없다(followStore)
  const myActive = activeId ? prev.find((s) => s.id === activeId) : undefined;
  const latestActive = activeId ? latest.find((s) => s.id === activeId) : undefined;
  if (myActive && !latestActive) {
    // 다른 탭이 내가 보던 씬을 삭제 — 비파괴: 내 상태 전체 유지, 알림만.
    notify("다른 탭에서 이 캔버스가 삭제됐습니다 — 새로고침하면 반영됩니다.");
    return prev;
  }
  const merged = myActive ? latest.map((s) => (s.id === activeId ? withComfyState(myActive, s) : s)) : latest;
  // 같은 객체면 내용 비교(씬 두 벌을 통째로 글자로)를 건너뛴다 — 다르면 지금처럼 비교·안내
  if (myActive && latestActive && latestActive !== myActive && !sameSceneContent(latestActive, myActive)) {
    notify("다른 탭에서 이 캔버스가 변경됐습니다 — 새로고침하면 반영됩니다.");
  }
  return sameSceneList(prev, merged) ? prev : merged;
}

// 백그라운드 씬의 비동기 결과가 도착해도, 현재 씬의 아직 디바운스 저장 전인 입력은 React 메모리에서
// 보존한다. target 씬만 최신 저장본으로 교체하고 나머지는 최신 목록을 사용한다.
// patchedSceneId=null 은 '내용을 고친 씬이 없다'(순서만 바뀜) — 활성 씬을 **항상** 보호한다.
// 재배열이 그 경우다: 활성 씬을 옮겼다고 해서 다른 창이 고친 내용으로 내 화면을 덮으면 안 된다(코덱스 P2).
export function mergePatchedSceneList(
  previous: Scene[],
  latest: Scene[],
  activeSceneId: string | null,
  patchedSceneId: string | null,
): Scene[] {
  if (!activeSceneId || activeSceneId === patchedSceneId) return latest;
  const inMemoryActive = previous.find((scene) => scene.id === activeSceneId);
  if (!inMemoryActive) return latest;
  let found = false;
  const merged = latest.map((scene) => {
    if (scene.id !== activeSceneId) return scene;
    found = true;
    return withComfyState(inMemoryActive, scene);
  });
  if (found) return merged;
  // 다른 탭이 활성 씬을 삭제한 순간 백그라운드 결과가 도착해도, 기존 비파괴 정책처럼 화면은 유지한다.
  const previousIndex = previous.findIndex((scene) => scene.id === activeSceneId);
  merged.splice(Math.min(Math.max(previousIndex, 0), merged.length), 0, inMemoryActive);
  return merged;
}

// 위에서 고른 워크스페이스(열쇠)가 바뀌면 relink 를 한 번 부른다 — 탭에 공간이 없는 씬은 그 공간으로 묻는다(2026-10-01
//  점검 R2-2: 카드 안내 "워크스페이스를 고르면 이어짐"이 세션 안에서 안 됐다). 첫 mount 는 앱 시작 복구가 따로 있고, 이름만
//  보완된 같은 공간은 열쇠가 같아 건너뛴다. relink 는 매 렌더 새 함수라 ref 로 부른다.
export function useRelinkOnWorkspaceChange(workspaceKey: string, relink: () => void): void {
  const relinkRef = useRef(relink);
  relinkRef.current = relink;
  const previous = useRef<string | null>(null);
  useEffect(() => {
    const before = previous.current;
    previous.current = workspaceKey;
    if (before !== null && before !== workspaceKey) relinkRef.current();
  }, [workspaceKey]);
}

// [Open in canvas] 로 연 탭 → 열 때 보던 캔버스. 그 탭을 닫으면 맨 앞 대신 거기로 돌아간다(Jay 12-02). 이 창 메모리만(새로 고침하면 잊음).
const closeReturnTo = new Map<string, string>();

// followStore — 캔버스가 다른 창에 떠 있다(lib/popupWindows.useCanvasFloating). 이 창은 그동안 캔버스를 그리지도 고치지도 않으므로
//  활성 씬도 저장본을 따른다: 지킬 편집이 없고, 지키면 떠 있는 창이 고칠 때마다 '다른 탭에서 변경' 알림이 뜨고 돌아왔을 때 낡은 씬을 그려
//  다음 편집이 그 창의 작업을 덮는다(2026-10-30, docs/status/캔버스_떠있는창_2026-10-30.md).
export function useSceneCoordination(flash?: (msg: string) => void, followStore = false, beforeSelect?: () => void) {
  const notebookEnabled = useSyncExternalStore(subscribeHubFeatures, () => hubHasFeature("scene_writer_confirm_v1"));
  const [allScenes, setScenes] = useState<Scene[]>(() => listScenes(null));
  const scenes = useMemo(() => liveScenes(allScenes), [allScenes]);
  const trashedScenes = useMemo(() => allScenes.filter(scene => isSceneTrashed(allScenes, scene.id)), [allScenes]);
  const [activeSceneId, setActiveSceneId] = useState<string | null>(() => getActiveSceneId(null));
  const beforeSelectRef = useRef(beforeSelect); beforeSelectRef.current = beforeSelect;
  const windows = useSceneWindows();
  const detachedIds = useMemo(() => new Set(windows.filter(state => state.context.account === getAccountNamespace()
    && state.context.bucket === canvasSceneTarget(state.context.sceneId).bucket && state.phase !== "preparing").map(state => state.context.sceneId)), [windows]);
  const sceneAway = !currentSceneWindow() && (!!activeSceneId && detachedIds.has(activeSceneId)
    || scenes.length > 0 && scenes.every(scene => detachedIds.has(scene.id)));
  const followStoreRef = useRef(followStore);
  followStoreRef.current = followStore;
  const followedRef = useRef(followStore);
  const retryCardLinksRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (followStore) setScenes(listScenes(null)); // 따르기 시작 — 비키며 내보낸 입력까지 든 저장본으로
    else if (followedRef.current) {
      // 공책 맞추기 중 받은 소속은 loaded 알림을 건너뛰었다. 서버 목록이 같으면
      // 다음 조회는 다시 알리지 않으므로, 입력을 다시 열 때 현재 목록으로 한 번 적용한다.
      if (hubHasFeature("scene_writer_confirm_v1")) retryCardLinksRef.current?.();
      // 떠 있던 창이 닫혔다 — 저장본과 그 창이 마지막으로 연 씬으로 돌아온다(씬을 고를 때마다 '마지막 연 씬'에 적는다, selectScene)
      setScenes(listScenes(null));
      setActiveSceneId(getActiveSceneId(null));
      recoverConflicts(); // 떠 있는 동안 미룬 정리(아래)
    }
    followedRef.current = followStore;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- recoverConflicts 는 아래에서 만드는 안정 콜백이다
  }, [followStore]);
  // DB 백업에만 있고 이 브라우저엔 없는 씬 수 — 0 이면 '가져오기'를 아예 노출하지 않는다.
  const [backupOnly, setBackupOnly] = useState(0);
  const activeScene = (!sceneAway && scenes.find((s) => s.id === activeSceneId)) || null;
  // 멀티탭 보호(C4) — 다른 탭이 씬을 저장하면(storage 이벤트) 마지막 저장이 조용히 덮어써서 이 탭이
  //  스테일해지는 걸 막는다. ★비파괴만: '내가 보고 있는 활성 씬'은 내 in-memory 를 유지(편집 보존)하고,
  //  나머지(비활성) 씬만 최신으로 반영한다. 활성 씬이 외부에서 바뀌거나 삭제되면 알림만 한다(자동 병합
  //  금지 — 자동 병합은 삭제한 카드가 되살아나는 위험이 있어 배제).
  const activeSceneIdRef = useRef(activeSceneId);
  activeSceneIdRef.current = activeSceneId;
  const recentTrashIds = useRef(new Set<string>());
  const trashAccount = useRef(getAccountNamespace());
  if (trashAccount.current !== getAccountNamespace()) { recentTrashIds.current.clear(); trashAccount.current = getAccountNamespace(); }
  trashedScenes.forEach(scene => recentTrashIds.current.add(scene.id));
  const flashRef = useRef(flash);
  flashRef.current = flash;
  useEffect(() => subscribeNotebookSyncResult((result, account) => {
    if (account !== getAccountNamespace()) return;
    const latest = listScenes(null);
    const ids = result.unmatchedSceneIds?.filter(id => recentTrashIds.current.has(id) || isSceneTrashed(latest, id)) ?? [];
    if (ids.length) flashRef.current?.(`Trash changes for ${ids.length} pages did not reach the hub. Other PCs may still show them.`);
  }), []);
  // '대상 씬 없음'을 알린 씬 id — 같은 씬에 연달아 쓸 때 알림이 폭주하지 않게.
  const missingNotifiedRef = useRef<string | null>(null);
  // '받지 못한 편집' 알림을 마지막으로 띄운 시각 — 연달아 거절될 때 폭주하지 않게.
  const refusedNotifiedAtRef = useRef(0);
  // 저장 실패를 사람이 알게 한다. ★종전에는 저장이 실패해도 아무 말 없이 저장본으로 화면을 되돌렸다 —
  //  "편집이 사라지는 것이 실패 신호" 라는 설계였는데, 실제로는 **연결이 안 되는 버그**로 읽혔다
  //  (2026-10-07 신고: 캔버스에서 레퍼런스를 생성 카드에 연결해도 선이 사라짐 = localStorage 꽉 참).
  //  저장 관문 한 곳이 상태 변화만 알려주므로 경로를 빠뜨릴 수 없고 알림이 폭주하지도 않는다.
  //  이제는 화면을 되돌리지 않는다 — 편집은 화면에 남고 저장소가 계속 다시 시도한다. 그래서 알림 한 줄로
  //  끝내지 않고, 실패하는 동안 탭 줄에 '저장 안 됨'을 **계속** 띄운다(알림은 다른 알림에 덮인다).
  const [sceneSaveFailing, setSceneSaveFailing] = useState(isSceneSaveFailing);
  const sceneBackupSkippedIds = useSyncExternalStore(subscribeSceneBackupSkippedIds, getSceneBackupSkippedIds); // 씬 탭의 '백업 안 됨'(Jay 결정 7A)
  useEffect(
    () =>
      subscribeSceneSaveState((failed) => {
        setSceneSaveFailing(failed);
        flashRef.current?.(
          failed
            ? "캔버스를 저장하지 못하고 있습니다 — 작업은 화면에 그대로 있고 계속 다시 시도합니다. 탭 줄의 '저장 안 됨'을 눌러 파일로 내려받아 두세요."
            : "캔버스 저장이 다시 정상입니다.",
        );
      }),
    [],
  );
  // 옛 판 창과 엇갈린 씬을 새 탭으로 살린다(scenes.recoverSceneConflicts). 저장소가 충돌을 보관하면
  // 통지가 오고(아래 applyExternal), 앱을 켤 때 이미 보관돼 있던 것은 첫 effect 가 한다.
  const recoveringConflictsRef = useRef(false);
  const recoverConflicts = useCallback(() => {
    if (!ownsTabList() || followStoreRef.current || recoveringConflictsRef.current || !hasSceneConflicts()) return;
    recoveringConflictsRef.current = true;
    void recoverSceneConflicts()
      .then((out) => {
        if (!out) return; // 저장소가 막혔다 — 충돌은 그대로 남아 있고, 다음 통지·다음 실행 때 다시 한다
        // 있던 사본 탭을 최신으로 갈아 끼운 것(refreshed)은 알리지 않는다 — 옛 창이 그 씬을 고칠 때마다 온다.
        const parts: string[] = [];
        if (out.copied) parts.push(`옛 창에서 따로 고친 캔버스 ${out.copied}개를 새 탭("[옛 창] 이름")으로 살려 두었습니다`);
        if (out.keptMine) parts.push(`옛 창에서 지운 캔버스 ${out.keptMine}개는 이 창에서 고친 내용이 있어 그대로 두었습니다`);
        if (parts.length) flashRef.current?.(`${parts.join(" · ")}.`);
      })
      .finally(() => {
        recoveringConflictsRef.current = false;
      });
  }, []);
  useEffect(recoverConflicts, [recoverConflicts]);
  // DB 백업 미러 — 저장 관문에 디바운스 푸시 배선 + 초기 reconcile + 로컬 버킷이 통째로 없을 때만
  //  DB 에서 복구(브라우저 캐시 삭제 대비. 로컬이 항상 정답 — 빈 배열 버킷(정상 삭제)은 복구 안 함).
  //  ★구독 방식: 최초 복구뿐 아니라 백그라운드 복구(미로그인 401 → 로그인 후 백오프 재시도 성공)도
  //   같은 탭 화면에 즉시 반영돼야 한다 — storage 이벤트는 같은 탭엔 오지 않는다(코덱스 P1).
  useEffect(() => {
    const unsubscribe = subscribeSceneRestore(() => {
      setScenes(listScenes(null));
      flashRef.current?.("캔버스를 DB 백업에서 복구했습니다.");
    });
    // ★순서: 씬 복구 판정(initSceneBackup)이 먼저다. 카드 소속 백필이 앞서면 아직 복구 안 된
    //  빈 로컬을 기준으로 "올릴 게 없다"고 판단한다(멱등이라 사고는 아니지만 한 사이클 헛돈다).
    // 카드 소속 합치기 — DB 가 아는 소속을 화면 씬에 반영한다(다른 브라우저에서 담은 결과가 보이게).
    //  바뀐 게 없으면 merge 가 null 을 주므로 저장→알림 고리가 돌지 않는다.
    const applyCardLinks = () => {
      if (followStoreRef.current) return; // 캔버스가 다른 창에 떠 있다 — 씬은 그 창만 쓴다(그 창도 같은 합치기를 한다)
      // ★병합 전에 활성 캔버스의 디바운스 저장을 먼저 확정한다 — listScenes()는 저장본이라,
      //  막 입력한 텍스트/파라미터가 아직 디바운스 중이면 그걸 지운 옛 상태로 병합·저장해
      //  입력이 유실된다(적대 리뷰 P2). flush 가 저장본을 최신으로 만든 뒤 병합한다.
      sceneActionRef.current?.flushPending();
      // 합치기는 연산으로 넘긴다 — 저장소 내용 위에서 다시 계산되므로 다른 창이 그사이 더한 씬을
      // 덮지 않는다. 소속 목록은 지금 것으로 고정해 넣는다(연산은 바깥 상태를 읽지 않는다).
      const links = [...serverCardLinks()];
      if (!restoreCanvasCardLinks(getAccountNamespace(), links)) return;
      setScenes(listScenes(null));
    };
    retryCardLinksRef.current = applyCardLinks;
    const unsubscribeLinks = subscribeCardLinksLoaded(applyCardLinks);
    const offOwnership = subscribeSceneWindows(() => { applyCardLinks(); void relinkAssets(false); recoverConflicts(); });
    void initSceneBackup()
      .catch(() => false)
      .then(() => initSceneCardLinks())
      // 옛 씬의 '이 PC 안 사본' 참조를 프로젝트 폴더 원본으로 되돌린다(2026-09-28) — 찾은 것만 조용히.
      //  씬 복구·카드 소속 합치기가 끝난 뒤에 돈다(그 둘이 씬을 다시 쓰므로 순서가 중요).
      .then(() => relinkAssets(true))
      // 자동 복구가 닿지 못한 씬(다른 브라우저 프로필이 올려 둔 것)이 있으면 개수를 알아 둔다.
      .then(() => countBackupOnlyScenes().then(setBackupOnly, () => setBackupOnly(0)));
    // 서버 상한을 넘는 씬은 DB 백업에서 빠진다 — 조용히 빠지면 "백업이 있다"고 믿게 되므로 알린다.
    const unsubscribeSkipped = subscribeSceneBackupSkipped((names) => {
      flashRef.current?.(
        `캔버스 ${names.map((name) => `'${name}'`).join(", ")}: 너무 커서(5MB 초과) 이 PC 의 DB 백업에 올리지 못했습니다 — ` +
          "작업은 이 브라우저에 그대로 저장돼 있습니다. 설정의 [전체 내보내기]로 따로 받아 두세요.",
      );
    });
    // 다른 창이 더 새로 올린 백업을 덮지 않았다(Jay 결정 1A) — 이 창의 내용은 DB 백업에 사본으로 따로 남는다. 빈 목록 = 판을 몰라 미룸.
    const unsubscribeForked = subscribeSceneBackupForked((names) => {
      flashRef.current?.(
        names.length
          ? `캔버스 ${names.map((name) => `'${name}'`).join(", ")}: 다른 창에서 더 새로 백업한 내용이 있어 덮지 않았습니다 — ` +
              "이 창의 내용은 DB 백업에 '(옛 창 사본)'으로 따로 올립니다. 작업은 이 화면에 그대로 있습니다."
          : "일부 캔버스는 DB 백업의 판을 확인하지 못해 올리기를 미뤘습니다 — 다른 창의 새 백업을 덮지 않기 위해서입니다. 작업은 이 화면에 그대로 있습니다.",
      );
    });
    return () => {
      retryCardLinksRef.current = null;
      offOwnership();
      unsubscribe();
      unsubscribeLinks();
      unsubscribeSkipped();
      unsubscribeForked();
    };
  }, []);
  const lastNotifyRef = useRef(0);
  useEffect(() => {
    const notify = (msg: string) => {
      const now = Date.now();
      if (now - lastNotifyRef.current < 5000) return; // 다른 탭 연속 편집 시 알림 폭주 방지
      lastNotifyRef.current = now;
      flashRef.current?.(msg);
    };
    // ★씬은 이제 IndexedDB 에 있고, IDB 는 다른 창에 아무 신호도 보내지 않는다. 그래서 저장소가
    //  확정될 때마다 보내는 통지(subscribeSceneStoreExternal)를 받아 같은 일을 한다. localStorage
    //  `storage` 이벤트는 **옛 판 창**이 쓴 것을 알아채려고 그대로 둔다(흡수는 sceneBoot 가 한다).
    const applyExternal = () => {
      dispatchAppEvent(APP_EVENTS.assetSyncWake, "check");
      recoverConflicts(); // 방금 보관된 충돌이 있으면 새 탭으로 살린다(끝나면 통지가 다시 와 목록에 나타난다)
      const latest = listScenes(null);
      const following = followStoreRef.current || !!activeSceneIdRef.current && !ownsScene(canvasSceneTarget(activeSceneIdRef.current));
      setScenes((prev) => mergeExternalSceneList(prev, latest, activeSceneIdRef.current, following, notify));
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key !== STORAGE_KEYS.scenes) return; // 내 창 저장은 안 옴 — 옛 판 창이 쓴 것만
      applyExternal();
    };
    const unsubscribe = subscribeSceneStoreExternal(applyExternal);
    window.addEventListener("storage", onStorage);
    return () => {
      unsubscribe();
      window.removeEventListener("storage", onStorage);
    };
  }, [recoverConflicts]);
  // 모양 지킴이 거절(scenes.subscribeSceneShapeRefused — 10초에 한 번만 온다). 재시도 없는 단건 거절이라 '저장 안 됨' 상태와 따로 알린다.
  //  재생 거절은 화면 값을 다시 계산해 바깥 변화 통지를 함께 내고, 그 합치기는 그릴 때 '다른 탭에서 변경됐습니다'를 띄운다 —
  //  그 알림 묶음(5초) 시계를 찍어 거절 경고가 덮이지 않게 한다(Codex 리뷰 P2).
  useEffect(
    () =>
      subscribeSceneShapeRefused(({ name }) => {
        lastNotifyRef.current = Date.now();
        flashRef.current?.(
          t("'{name}' 캔버스의 이번 편집은 저장하지 않았습니다 — 연결선·묶음 칸에 모양이 틀린 값이 들어왔습니다. 저장본은 그대로이고, 방금 편집은 새로 고치면 사라집니다.").replace("{name}", () => name),
        );
      }),
    [],
  );
  // 씬 생성 카드 1개 선택 시 그 카드(id+레퍼런스)를 하단 프롬프트에 바인딩. SceneBoard 가 통지.
  //  묶임은 **그 카드의 씬**과 함께 든다(sceneId) — 활성 씬과 다르면 없는 것으로 본다(아래 sceneBinding). 씬을 바꾼 직후(보드가 선택
  //  해제를 그리기 전)의 도크는 '새 씬 + 떠난 씬의 카드 id' 로 묶여 있었다: 두 씬에 같은 id 의 카드가 있으면(가져온 씬은 카드 id 를
  //  보존한다) 그 틈의 프롬프트 입력·생성이 새 씬의 카드로 갔다(2026-10-11 Codex 코드 리뷰). 씬을 바꿀 때 값을 비우지는 않는다 —
  //  곧바로 돌아오면(X → Y → X) 보드의 선택은 그대로인데 묶임만 사라진다(보드는 같은 카드를 다시 알리지 않는다).
  const [boundCard, setSceneBinding] = useState<{ sceneId: string; cardId: string; refs: SceneRef[] } | null>(null);
  const sceneBinding = boundCard && boundCard.sceneId === activeSceneId ? boundCard : null;
  // 씬 캔버스에서 선택된 결과 카드들 → 프롬프트 위 선택바. 삭제는 명령형 핸들로.
  const [selection, setSelection] = useState<{ gens: Generation[]; target?: CanvasGenerationTarget }>({ gens: [] });
  const setSceneSelGens = useCallback((gens: Generation[], target?: CanvasGenerationTarget) => {
    setSelection({ gens, target });
  }, []);
  const sceneActionRef = useRef<{
    commitDocument: (command: CanvasInputCommand) => boolean;
    sceneId: string; // 이 캔버스가 보고 있는 씬 — 비동기 결과를 입히기 전에 활성 씬과 같은지 본다
    deleteSelected: () => void;
    setCardRefs: (cardId: string, refs: SceneRef[]) => SceneRef[];
    flushPending: () => void; // 밀린 입력 저장 확정 — 씬 전환 직전 호출
    flushCamera: () => void; // 밀린 카메라 기록을 지금 넘긴다 — 씬 전환 직전(입력 확정과 따로, 커밋 안에서 다시 불리지 않는다)
    applyAssetRelink: (found: Map<string, RelinkTarget>) => number; // 자산 자동 복구 답을 메모리 카드에 입힘
    zoomFit: () => void; // 툴바 '맞춤'(f 키 프레이밍과 동일)
    zoomStep: (dir: 1 | -1) => void; // 툴바 −/+ 한 단계 확대/축소
    closeVariants: () => void; // '생성 결과' 창 닫기 — '폴더 보기' 창을 열 때
    selection: () => CanvasSelection; // 지금 고른 카드·그룹 — 휠 클릭으로 여는 캔버스 창에 넘긴다(lib/popupWindows)
    comfyPlanRunning: () => boolean; // Comfy 를 앞세운 연결 생성이 도는 중 — 캔버스를 다른 창으로 못 넘긴다
  } | null>(null);
  // 비동기 결과가 현재 씬에 합쳐지기 직전, 아직 SceneBoard 메모리에만 있는 입력을 먼저 저장한다.
  // patchSceneById 안에서 자동 호출하면 flush→onChange→patch 재귀가 되므로 명시 관문으로 분리한다.
  // ★참조 안정성(useCallback deps []): useCanvasGenerationLinks의 복구 이펙트가 이 두 함수를 의존성으로
  //  갖는다. 매 렌더 새 함수를 만들면 이펙트가 렌더마다 재실행돼 2.5초 백오프 폴링이
  //  '렌더 주기 폴링'으로 변질된다(생성 중 초당 수 건의 복구 API 폭주). 내부는 ref/모듈
  //  함수만 쓰므로 빈 deps 가 안전하다.
  const flushScenePending = useCallback((sceneId: string) => {
    if (activeSceneIdRef.current === sceneId) sceneActionRef.current?.flushPending();
  }, []);
  useEffect(() => setSceneWriterFlush(() => {
    flushCanvasMemoryReturn(); // 손을 놓지 않은 끌기도 저장소에 확정한 뒤 넘긴다.
    sceneActionRef.current?.flushPending();
  }), []);

  const refreshScenes = () => setScenes(listScenes(null));
  // 자산 복구 답을 화면에 입히는 두 관문 — 자동 복구와 '레퍼런스 찾기' 단추가 같이 쓴다.
  //  답을 받은 그 순간 열린 캔버스의 최신 메모리 카드에 참조만 바꿔 끼우고, 나머지 씬은 저장 직후 화면에 맞춘다.
  //  끝난 뒤 목록을 통째로 다시 읽지 않는다 — 그 사이 친 글이 지워지거나, 옮긴 카드가 옛 참조를 도로 저장했다.
  const relinkHooks: RelinkHooks = {
    applyToBoard: (found) => {
      const board = sceneActionRef.current;
      // 캔버스가 **지금 활성 씬**을 보고 있을 때만 — 씬 전환 중 낡은 핸들이 다른 씬에 쓰지 않게(Codex).
      return board && board.sceneId === activeSceneIdRef.current && ownsScene(canvasSceneTarget(board.sceneId)) ? board.applyAssetRelink(found) : null;
    },
    onSaved: (next, boardApplied) => {
      const activeId = activeSceneIdRef.current;
      // 캔버스가 받았으면 활성 씬은 캔버스가 저장한 값을 지킨다(null = 활성 씬 보호). 안 열렸으면 통째로 받는다.
      setScenes((prev) => mergePatchedSceneList(prev, next, activeId, boardApplied ? null : activeId));
    },
  };
  // 자산 자동 복구 — 네 계기(앱 시작·씬 불러오기·드롭 뒤·백업 가져오기)가 모두 이 하나로 부른다(2026-09-29).
  //  판정이 저장되지 않은 참조와 방금 들어온 것만 묻는다(Jay "2 새 안") — 켤 때마다 NAS 를 다시 훑지 않는다.
  const relinkAssets = (announce: boolean): Promise<void> => followStoreRef.current
    ? Promise.resolve() // 캔버스가 다른 창에 떠 있다 — 씬은 그 창만 쓴다(그 창도 같은 복구를 한다)
    : relinkSceneAssetRefs(relinkHooks).then((changed) => {
      if (announce && changed) flashRef.current?.(t("캔버스 그림 {count}개를 프로젝트 폴더의 원본으로 다시 이었습니다.").replace("{count}", String(changed)));
    }).finally(() => dispatchAppEvent(APP_EVENTS.assetSyncWake, "check"));
  const syncHooksRef = useRef(relinkHooks);
  syncHooksRef.current = relinkHooks;
  useEffect(() => startAssetSyncSchedule(() => syncHooksRef.current, () => followStoreRef.current), []);
  useEffect(() => { dispatchAppEvent(APP_EVENTS.assetSyncWake, "scope"); }, [followStore]);
  // '레퍼런스 찾기' 단추(씬 패널) — 이 씬만, 저장된 판정과 무관하게 render 폴더까지 다시 찾고 결과를 한 줄로 알린다.
  const findSceneRefs = (sceneId: string, signal: AbortSignal): Promise<void> =>
    findSceneAssetRefs(sceneId, relinkHooks, signal).then(
      (summary) => flashRef.current?.(findSummaryText(summary)),
      () => flashRef.current?.("레퍼런스를 찾지 못했습니다 — 서버에 닿지 않습니다. 잠시 뒤 다시 눌러 주세요."),
    );
  const flushBeforeSceneLeave = useCallback(() => {
    beforeSelectRef.current?.();
    // ★씬을 바꾸기 전에 SceneBoard 의 밀린 입력 저장을 확정 — 그때는 activeScene 이 아직 옛 씬이라 정확히
    //  저장된다. add/import/delete 도 모두 이 selectScene 을 거치므로 전환 경로 전체가 여기서 커버된다.
    //  밀린 카메라 기록도 옛 보드가 유효한 지금 옛 씬에 넘긴다(lib/useSceneViewport leaveCamera).
    sceneActionRef.current?.flushCamera();
    sceneActionRef.current?.flushPending();
  }, []);
  const selectScene = useCallback((id: string | null): boolean => {
    const own = currentSceneWindow();
    if (own && id !== own.sceneId) return false;
    if (id && !ownsScene(canvasSceneTarget(id))) { bringSceneForward(canvasSceneTarget(id)); return false; }
    if (followStoreRef.current || (id && (!listScenes(null).some(scene => scene.id === id) || isSceneTrashed(listScenes(null), id)))) return false;
    flushBeforeSceneLeave();
    setActiveSceneId(id);
    persistActiveScene(null, id);
    return true;
  }, [flushBeforeSceneLeave]);
  useEffect(() => {
    if (!activeSceneId || currentSceneWindow() || followStore) return;
    const stored = listPersistedScenes(null);
    if (!isSceneTrashed(stored, activeSceneId)) return;
    const live = liveScenes(stored), parent = effectiveParent(stored, activeSceneId);
    const next = (parent && live.find(scene => scene.id === parent.id && ownsScene(canvasSceneTarget(scene.id))))
      || topLevelScenes(live).find(scene => ownsScene(canvasSceneTarget(scene.id)));
    selectScene(next?.id ?? null);
  }, [allScenes, activeSceneId, followStore, selectScene]);
  const emptyForWindows = useRef(false);
  useEffect(() => {
    if (currentSceneWindow() || followStore) return;
    if (activeSceneId && detachedIds.has(activeSceneId)) {
      const index = scenes.findIndex(scene => scene.id === activeSceneId);
      const editable = (scene: Scene) => !effectiveParent(scenes, scene.id) && ownsScene(canvasSceneTarget(scene.id));
      const next = scenes.slice(index + 1).find(editable) ?? scenes.slice(0, index).reverse().find(editable);
      emptyForWindows.current = !next;
      selectScene(next?.id ?? null);
    } else if (!activeSceneId && emptyForWindows.current) {
      const next = topLevelScenes(scenes).find(scene => ownsScene(canvasSceneTarget(scene.id)));
      if (next) { emptyForWindows.current = false; selectScene(next.id); }
    }
  }, [windows, detachedIds, scenes, activeSceneId, followStore, selectScene]);
  const addScene = () => {
    if (!ownsTabList() || followStoreRef.current) return null;
    // 저장 실패면 새 탭으로 옮기지 않는다 — 목록에 없는 씬을 활성으로 잡으면 빈 화면에 갇힌다.
    //  (알림은 저장 관문 구독이 이미 띄웠다.)
    const s = createScene(null);
    refreshScenes();
    if (s) selectScene(s.id);
    return s?.id ?? null;
  };
  // 파일에서 불러온 스냅샷을 새 씬 탭으로 만들고 그 탭으로 전환(현재 캔버스는 보존).
  const importSceneSnapshot = (snap: SceneSnapshot, scope = getAccountNamespace(), returnOnClose = false): Scene | null => {
    const from = activeSceneIdRef.current;
    const s = importCanvasSnapshot(scope, snap);
    if (!s || scope !== getAccountNamespace()) return null;
    refreshScenes();
    if (selectScene(s.id) && returnOnClose && from) closeReturnTo.set(s.id, from);
    // 남이 준 씬 파일에 '그 사람 PC 안 사본'을 가리키는 그림이 있으면, 내 프로젝트 폴더의
    // 같은 파일로 조용히 이어 준다(2026-09-28). 못 찾으면 지금처럼 빈칸이다. 이 씬의 참조는 저장된
    // 판정과 무관하게 한 번 묻는다 — 우연히 같은 토큰의 옛 판정으로 건너뛰지 않게(2026-09-29).
    forceSceneRefsAsk([s]);
    void relinkAssets(true);
    return s;
  };
  // 로컬 파일을 캔버스에 넣은 직후(끌어다 놓기·붙여넣기) — 자동 복구를 한 번 더 돌려 서버 판정을 받는다.
  //  같은 내용이 서버에 있으면 원본으로 잇고(씬 갱신), 없으면 '이 PC에만' 표시가 켜진다(Jay 2026-09-29).
  const relinkSceneRefsNow = () => {
    dispatchAppEvent(APP_EVENTS.assetSyncWake);
    void relinkAssets(false);
  };
  const renameScene = (id: string, name: string) => {
    if (!ownsScene(canvasSceneTarget(id))) return false;
    // 저장 실패·대상 없음이면 refreshScenes 가 저장본을 다시 읽어 옛 이름으로 되돌린다(알림은 관문 구독).
    const result = updateScene(null, id, { name });
    refreshScenes();
    return result.ok;
  };
  const removeSceneById = async (id: string) => {
    if (!ownsTabList() || !ownsScene(canvasSceneTarget(id))) return;
    flushBeforeSceneLeave();
    const account = getAccountNamespace(), before = listScenes(null), target = before.find(scene => scene.id === id);
    if (!target || isSceneTrashed(before, id)) return;
    const isPage = !!pageParentId(target), parent = effectiveParent(before, id);
    if (!isPage && hasChildren(liveScenes(before), id)) { flashRef.current?.(t("하위 페이지를 먼저 삭제해 주세요")); return; }
    const members = isPage ? trashMoveMembers(before, id) : [target], ids = members.map(scene => scene.id);
    if (members.some(scene => !ownsScene(canvasSceneTarget(scene.id))) || parent && !ownsScene(canvasSceneTarget(parent.id))) {
      flashRef.current?.("A page in this group is open in another window."); return;
    }
    const batch = uid(), time = Date.now(), board = sceneActionRef.current;
    const openParent = parent && board?.sceneId === parent.id;
    let cardRemoved = false;
    const write = confirmSceneWrite(() => {
      if (openParent) {
        const cardIds = listScenes(null).find(scene => scene.id === parent.id)?.cards.filter(card => card.kind === "page" && card.pageId === id).map(card => card.id) ?? [];
        if (cardIds.length) {
          if (!board.commitDocument({ type: "removeCards", cardIds })) return false;
          board.flushPending();
          if (listScenes(null).find(scene => scene.id === parent.id)?.cards.some(card => cardIds.includes(card.id))) return false;
          cardRemoved = true;
        }
      }
      return updateScenesWith(null, current => {
        if (isSceneTrashed(current, id) || effectiveParent(current, id)?.id !== parent?.id) return null;
        const nowMembers = isPage ? trashMoveMembers(current, id) : current.filter(scene => scene.id === id);
        if (nowMembers.length !== ids.length || nowMembers.some(scene => !ids.includes(scene.id) || !ownsScene(canvasSceneTarget(scene.id)))) return null;
        if (!isPage && hasChildren(liveScenes(current), id)) return null;
        let next = isPage ? movePagesToTrash(current, id, batch, time) : current.filter(scene => scene.id !== id);
        if (!next) return null;
        if (parent && !openParent) {
          const storedParent = current.find(scene => scene.id === parent.id)!;
          const cardIds = storedParent.cards.filter(card => card.kind === "page" && card.pageId === id).map(card => card.id);
          if (cardIds.length) {
            const removed = new Set(cardIds);
            const cards = storedParent.cards.filter(card => !removed.has(card.id)).map(card =>
              card.kind === "input" && card.channel && removed.has(card.channel) ? { ...card, channel: undefined } : card);
            const edges = storedParent.edges.filter(edge => !removed.has(edge.from) && !removed.has(edge.to));
            const groups = pruneGroups(storedParent.groups ?? [], removed, new Set(cards.map(card => card.id)));
            next = next.map(scene => scene.id === parent.id ? { ...scene, cards, edges, groups } : scene);
          }
        }
        return next;
      });
    });
    ids.forEach(member => recentTrashIds.current.add(member));
    const confirmed = write.value && await write.confirmed;
    if (account !== getAccountNamespace()) return;
    const latest = listScenes(null);
    const saved = isPage ? ids.every(member => latest.find(scene => scene.id === member)?.trashBatch === batch) : !latest.some(scene => scene.id === id);
    refreshScenes();
    if (!confirmed || !saved) {
      flashRef.current?.(cardRemoved ? "The page card was removed, but the page could not be moved to Trash. It is in Detached pages." : "The Trash change could not be saved. Please try again.");
      return;
    }
    const back = closeReturnTo.get(id);
    if (!isPage) { clearSceneHistory(id); closeReturnTo.delete(id); }
    else flashRef.current?.(`Moved ${ids.length} pages to Trash`);
    if (activeSceneIdRef.current && ids.includes(activeSceneIdRef.current)) {
      const live = liveScenes(latest), editable = (scene: Scene) => ownsScene(canvasSceneTarget(scene.id));
      const next = (parent && live.find(scene => scene.id === parent.id && editable(scene)))
        || (back && live.find(scene => scene.id === back && editable(scene))) || topLevelScenes(live).find(editable);
      selectScene(next ? next.id : null);
    }
  };
  const restorePages = async (selection: TrashSelection) => {
    if (!ownsTabList()) return;
    flushBeforeSceneLeave();
    const account = getAccountNamespace();
    let error = "", promoted = 0;
    const write = confirmSceneWrite(() => updateScenesWith(null, current => {
      if (selection.ids.some(id => !ownsScene(canvasSceneTarget(id)))) { error = "A page in this group is open in another window."; return null; }
      const result = restoreTrashGroup(current, selection);
      if ("error" in result) { error = result.error; return null; }
      promoted = result.promoted;
      return result.scenes;
    }));
    selection.ids.forEach(id => recentTrashIds.current.add(id));
    const confirmed = write.value && await write.confirmed;
    if (account !== getAccountNamespace()) return;
    refreshScenes();
    const latest = listScenes(null);
    if (!confirmed || !selection.ids.every(id => { const scene = latest.find(item => item.id === id); return scene && !hasTrashMark(scene); })) {
      flashRef.current?.(error || "The Trash change could not be saved. Please try again."); return;
    }
    flashRef.current?.(promoted ? `Restored ${selection.ids.length} pages. Pages without a parent are now top-level canvases.` : `Restored ${selection.ids.length} pages`);
  };
  const deletePagesForever = async (selections: TrashSelection[], empty = false) => {
    if (!ownsTabList()) return;
    flushBeforeSceneLeave();
    const account = getAccountNamespace(), before = listScenes(null);
    if (!selections.every(selection => matchesTrashSelection(before, selection))) { flashRef.current?.("Trash has changed. Please try again."); return; }
    const groups = trashGroups(before), complete = selections.filter(selection => !groups.find(group => group.batch === selection.batch)?.incomplete.length);
    if (!empty && complete.length !== selections.length) { flashRef.current?.(incompleteTrashMessage(groups.find(group => group.batch === selections[0]?.batch)?.incomplete.length ?? 0)); return; }
    const ids = complete.flatMap(selection => selection.ids), skipped = selections.length - complete.length;
    const write = confirmSceneWrite(() => updateScenesWith(null, current => {
      if (!selections.every(selection => matchesTrashSelection(current, selection)) || ids.some(id => !ownsScene(canvasSceneTarget(id)))) return null;
      return deleteTrashGroups(current, complete);
    }));
    ids.forEach(id => recentTrashIds.current.add(id));
    const confirmed = write.value && await write.confirmed;
    if (account !== getAccountNamespace()) return;
    refreshScenes();
    if (!confirmed || listScenes(null).some(scene => ids.includes(scene.id))) { flashRef.current?.("Trash has changed or could not be saved. Please try again."); return; }
    ids.forEach(id => { clearSceneHistory(id); closeReturnTo.delete(id); });
    flashRef.current?.(`Deleted ${ids.length} pages forever${skipped ? `. ${skipped} incomplete groups were kept in Trash.` : ""}`);
  };
  // DB 백업에만 있는 씬을 이 브라우저로 가져온다(로컬은 덮지 않는다 — 같은 id 는 로컬 유지).
  const importBackupScenes = async () => {
    if (hubHasFeature("scene_writer_confirm_v1")) return;
    try {
      const before = new Set(listScenes(null).map((s) => s.id));
      const added = await importFromBackup();
      // 가져온 씬에도 '카드에서 뺀 생성물' 표시를 입힌다 — 이미 로드된 소속 목록은 바뀌지 않아
      // 구독 통지가 오지 않으므로, 여기서 한 번 직접 병합한다(코덱스 P2).
      if (added) {
        const links = [...serverCardLinks()];
        restoreCanvasCardLinks(getAccountNamespace(), links);
      }
      refreshScenes();
      flashRef.current?.(
        added ? t("DB 백업에서 캔버스 {count}개를 가져왔습니다.").replace("{count}", String(added)) : "가져올 캔버스가 없습니다.",
      );
      // 가져온 씬의 '다른 PC 사본' 그림도 내 프로젝트 폴더의 같은 파일로 이어 준다(2026-09-28).
      //  새로 들어온 씬의 참조만 저장된 판정과 무관하게 한 번 묻는다 — 원래 있던 씬은 그대로(2026-09-29).
      if (added) {
        forceSceneRefsAsk(listScenes(null).filter((s) => !before.has(s.id)));
        void relinkAssets(false);
      }
    } catch (e) {
      flashRef.current?.(e instanceof Error ? e.message : "캔버스를 가져오지 못했습니다.");
    }
    // 성공·실패와 무관하게 남은 개수를 다시 센다(부분 실패·다른 프로필의 새 백업 반영).
    countBackupOnlyScenes().then(setBackupOnly, () => setBackupOnly(0));
  };
  // 명시한 씬 patch + 목록 재읽기. 비동기 작업은 완료 시 활성 씬이 바뀔 수 있으므로 반드시 시작할 때
  // 캡처한 sceneId 로 이 관문을 호출한다. 삭제된 씬은 updateScene 이 재생성하지 않는다.
  // ★반환 = 이 편집이 **화면 값에 반영됐나**(대상 씬이 있었나). 저장소 확정은 뒤따른다 — 확정까지
  //  필요한 호출부(생성 제출 전 복구 표식)는 confirmSceneWrite 로 따로 기다린다.
  const patchSceneById = useCallback((sceneId: string, patch: Partial<Scene>): boolean => {
    // 성공하면 갱신된 목록을 그대로 받는다(재파싱 제거). 대상이 없으면 지금 목록으로 화면을 맞춘다.
    // 저장소 **확정** 실패는 여기서 알 수 없다 — 그건 저장 관문 구독(subscribeSceneSaveState)이 알리고,
    // 화면은 그대로 둔다(작업을 빼앗지 않는다).
    // 카메라 하나만 든 쓰기(recordCamera)는 카메라 전용 관문으로 — 쓰기 뒤 목록(바뀐 큰 씬의 읽기 사본)을 만들지 않는다(2026-11-11).
    const cameraPatch = Object.keys(patch).length === 1 && "camera" in patch;
    const result = cameraPatch ? updateSceneCamera(null, sceneId, patch.camera) : updateScene(null, sceneId, patch);
    // 대상 씬이 사라진 경우는 저장 실패가 아니라 관문이 알리지 않는다 — 여기서 따로 알린다. 같은 씬에
    // 연달아 쓰면 매번 띄우게 되므로 씬이 바뀔 때만(적대 리뷰 P2).
    if (!result.ok && result.reason === "missing" && missingNotifiedRef.current !== sceneId) {
      missingNotifiedRef.current = sceneId;
      flashRef.current?.("이 캔버스가 더 이상 없습니다 — 다른 창에서 지웠을 수 있습니다.");
    }
    if (result.ok) missingNotifiedRef.current = null;
    // 저장소가 받지 않았다 — 오래 막혀 밀린 편집이 상한에 닿은 경우다. 이 편집은 남지 않으므로 숨기지 않는다
    // (여기까지의 작업은 화면 값에 있고, 탭 줄의 '저장 안 됨'으로 내려받을 수 있다).
    if (!result.ok && result.reason === "storage") {
      const now = Date.now();
      if (now - refusedNotifiedAtRef.current > 5000) {
        refusedNotifiedAtRef.current = now;
        flashRef.current?.(
          "저장이 너무 오래 막혀 이 편집은 받지 못했습니다 — 탭 줄의 '저장 안 됨'을 눌러 지금까지의 작업을 파일로 내려받으세요.",
        );
      }
    }
    // 카메라 기록이 접수되면 화면 목록에서 그 씬의 카메라만 바꾼다 — 저장소 사본으로 갈아 끼우면 카드·연결 배열이 새것이 돼
    //  판이 카드 전부를 다시 그렸다(2026-11-10 R6). 거절이면 문서 카메라를 저장된 것처럼 바꾸지 않는다(아래 실패 길로 지금 목록에 맞춤).
    if (cameraPatch && result.ok) {
      setScenes((previous) => previous.map((s) => (s.id === sceneId && s.camera !== patch.camera ? { ...s, camera: patch.camera } : s)));
      return true;
    }
    const latest = !cameraPatch && result.ok ? (result as Extract<SceneWriteResult, { ok: true }>).scenes : listScenes(null);
    setScenes((previous) => mergePatchedSceneList(previous, latest, activeSceneIdRef.current, sceneId));
    return result.ok;
  }, []);
  const canvasDocument = useMemo(() => createCanvasDocumentPort({ flushPending: flushScenePending, write: patchSceneById,
    readCamera: (sceneId) => readSceneCamera(null, sceneId),
    changed: (sceneId, executionOnly) => setScenes(previous =>
      mergePatchedSceneList(previous, listScenes(null), activeSceneIdRef.current, executionOnly ? null : sceneId)),
    editPrompt: (sceneId, cardId, prompt) => sceneActionRef.current?.sceneId === sceneId
      ? sceneActionRef.current.commitDocument({ type: "editCardPrompt", cardId, prompt }) : false,
  }), [flushScenePending, patchSceneById]);
  // captureSceneOps는 중첩된 capture에도 같은 연산의 완료를 전달한다.
  const writeBoardSnapshot = useCallback((target: CanvasTarget, snapshot: Pick<Scene, "cards" | "edges" | "groups">) =>
    writeSceneSnapshot(target, snapshot, patchSceneById), [patchSceneById]);
  const refreshSceneById = useCallback((sceneId: string) => {
    setScenes((previous) => mergePatchedSceneList(previous, listScenes(null), activeSceneIdRef.current, sceneId));
  }, []);

  // 탭 순서 바꾸기 관문 — 드래그 결과를 **'이 씬을 저 씬 앞으로'라는 연산**으로 받는다.
  //  ★목록 스냅샷을 받으면 안 된다: 끌고 있는 동안 다른 창·DB 백업 복구가 추가한 씬이 그 스냅샷에는
  //   없어서, 그대로 저장하면 조용히 사라진다(코덱스 P0). 적용 직전에 최신 목록을 다시 읽고,
  //   ID 집합·씬 내용은 그대로 둔 채 순서만 바꾼다. 대상이 사라졌으면 취소한다.
  //  탭 폴더 연산(changeTabFolder)도 같은 길이다 — 순서와 폴더 소속만 바꾼다.
  const applySceneListOp = (apply: (current: readonly Scene[]) => Scene[] | null, failMessage: string): boolean => {
    sceneActionRef.current?.flushPending(); // 밀린 입력을 먼저 확정(저장본을 읽기 때문)
    // 대상이 지금도 있는지는 화면 값으로 먼저 본다. 실제 순서 바꾸기는 **연산**으로 넘긴다 —
    // 저장소 내용 위에서 다시 계산되므로, 다른 창이 그사이 더한 씬을 순서 저장이 지우지 않는다.
    const next = apply(listScenes(null));
    const ok = next ? updateScenesWith(null, apply) : false;
    if (!next) {
      // 대상·기준이 사라짐(다른 창에서 삭제) — 최신 목록을 반영하되 활성 씬 화면은 지킨다.
      setScenes((previous) =>
        mergePatchedSceneList(previous, listScenes(null), activeSceneIdRef.current, null),
      );
      return false;
    }
    if (!ok) {
      // 저장 실패 — 화면을 저장본으로 되돌리되 활성 씬의 화면은 유지한다(기존 비파괴 정책).
      setScenes((previous) =>
        mergePatchedSceneList(previous, listScenes(null), activeSceneIdRef.current, null),
      );
      flashRef.current?.(failMessage);
      return false;
    }
    // 순서는 저장본을 따르되, 활성 씬의 화면 내용은 내 메모리 것을 유지한다 —
    // 다른 창이 활성 씬을 고치거나 지운 상태에서 재배열하면 그 변경이 내 캔버스를 덮어 버린다(코덱스 P2).
    setScenes((previous) =>
      mergePatchedSceneList(previous, listScenes(null), activeSceneIdRef.current, null),
    );
    return true;
  };
  const reorderScenes = (move: SceneMove): boolean =>
    applySceneListOp((current) => applySceneMove(current, move), "탭 순서를 저장하지 못했습니다(저장 공간 부족).");
  const attachScene = async (context: SceneWindowContext, beforeId?: string | null): Promise<boolean> => {
    if (!isSceneCoordinator() || !ownsTabList() || !acceptsSceneHandover(context)) return false;
    if (!await requestSceneAttach(context)) return false;
    if (getAccountNamespace() !== context.account || !isSceneCoordinator() || !ownsTabList() || !ownsScene(context)) return false;
    if (beforeId !== undefined && (!beforeId || listScenes(null).some(scene => scene.id === beforeId))) {
      const move = { id: context.sceneId, beforeId };
      if (applySceneMove(listScenes(null), move) && !reorderScenes(move)) return false;
    }
    refreshScenes();
    selectScene(context.sceneId);
    return true;
  };
  // 탭 폴더 넣기·빼기·이름·풀기(Jay 2026-11-11). 활성 씬은 위에서 화면 사본을 지키므로 **폴더 값만** 저장본 것으로 맞춘다 —
  //  안 맞추면 보고 있는 탭을 폴더에 넣어도 줄에는 폴더 밖으로 보인다. 카드·연결 배열은 그대로라 판이 다시 그려지지 않는다.
  const changeTabFolder = (op: TabFolderOp): boolean => {
    const ok = applySceneListOp((current) => applyTabFolderOp(current, op), "탭 폴더를 저장하지 못했습니다(저장 공간 부족).");
    const stored = listScenes(null).find((s) => s.id === activeSceneIdRef.current);
    if (stored) {
      setScenes((previous) => previous.map((s) => {
        if (s.id !== stored.id || (s.tabFolder?.id === stored.tabFolder?.id && s.tabFolder?.name === stored.tabFolder?.name)) return s;
        const next = { ...s, tabFolder: stored.tabFolder };
        if (!stored.tabFolder) delete next.tabFolder;
        return next;
      }));
    }
    return ok;
  };

  // 씬의 워크스페이스 지정/해제 — 최신 씬의 workspace 만 바꾼다(patchSceneById 가 저장 실패도 처리).
  //  공간이 바뀌면 판정 열쇠도 바뀐다 → 그 씬의 참조를 새 공간으로 한 번 묻는다. 강제로 묻는 까닭: 세션 안에서 이미 물은 공간으로
  //  되돌리면(해제, W0→W1→W0) '물어봤다' 기억이 막고 옛 판정은 정리돼 '확인 중'에 멈췄다(2026-10-01 점검 R2-2). 실제로 바뀌어
  //  저장됐을 때만 — 판정 열쇠의 공간(탭 공간, 없으면 씬 파일의 공간 힌트)이 그대로거나 저장이 실패했거나(옛 값 그대로) 다른
  //  탭이 씬을 지웠으면 묻지 않는다(Codex 코드 리뷰).
  const setSceneWorkspace = (sceneId: string, workspace: SceneWorkspace | null) => {
    if (!ownsScene(canvasSceneTarget(sceneId))) return;
    const all = listScenes(null);
    const inTree = (current: Scene[]) => { const scene = current.find(item => item.id === sceneId); return !!scene && (!!pageParentId(scene) || hasChildren(current, sceneId)); };
    if (inTree(all)) {
      const trashInside = all.some(scene => isSceneTrashed(all, scene.id) && pageRelations(all).rawPaths.get(scene.id)?.some(parent => parent.id === sceneId));
      flashRef.current?.(trashInside ? "There are pages from this canvas in Trash." : t("페이지가 연결된 캔버스는 공간을 바꿀 수 없습니다")); return;
    }
    const wanted = workspace?.id ?? "";
    const previous = listScenes(null).find((s) => s.id === sceneId);
    if (!updateScenesWith(null, current => inTree(current) ? null : current.map(scene => scene.id === sceneId ? { ...scene, workspace: workspace ?? undefined } : scene))) return;
    refreshSceneById(sceneId);
    const scene = listScenes(null).find((s) => s.id === sceneId);
    if (!scene || (scene.workspace?.id ?? "") !== wanted) return;
    if (previous && sceneRefWorkspaceId(previous) === sceneRefWorkspaceId(scene)) return;
    forceSceneRefsAsk([scene]);
    void relinkAssets(false);
  };

  // setScenes/refreshScenes 는 내부 전용(반환 안 함) — 외부는 CRUD·두 patch 관문으로만 씬을 바꾼다.
  return {
    scenes,
    allScenes,
    trashedScenes,
    restorePages,
    deletePagesForever,
    activeSceneId,
    activeScene,
    detachedIds,
    sceneAway,
    sceneBinding,
    setSceneBinding,
    sceneSelGens: selection.gens,
    sceneSelTarget: selection.target,
    setSceneSelGens,
    sceneActionRef,
    flushScenePending,
    flushBeforeSceneLeave,
    canvasDocument,
    writeBoardSnapshot,
    selectScene,
    addScene,
    importSceneSnapshot,
    relinkSceneRefsNow,
    findSceneRefs,
    renameScene,
    removeSceneById,
    refreshSceneById,
    reorderScenes,
    attachScene,
    changeTabFolder,
    setSceneWorkspace,
    backupOnly: notebookEnabled ? 0 : backupOnly,
    importBackupScenes,
    sceneSaveFailing,
    sceneBackupSkippedIds,
  };
}

/** HTTP와 별도로 5초마다 로컬 참조만 확인한다. 실행 중 도착한 신호는 한 번만 보류한다. */
export function startAssetSyncSchedule(hooks: () => RelinkHooks, following: () => boolean) {
  const history: HistoryFingerprints = new Map();
  let stopped = false, running = false, forced = false, recheck = false;
  let generation = 0, promptRevision = 0, delay = 0, due = 0;
  let scope = "", baseline = "", previousKey = "";
  let prompt: AssetSyncDemand | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wakeTimer: ReturnType<typeof setTimeout> | undefined;
  const visible = () => !stopped && !document.hidden;
  const fingerprint = () => sceneAssetSyncFingerprint(history, promptRevision, following());
  const schedule = () => {
    clearTimeout(timer);
    if (visible()) timer = setTimeout(() => void check(), Math.min(5000, Math.max(0, due - Date.now())));
  };
  const check = async () => {
    if (!visible()) return;
    if (running) { recheck = true; return; }
    clearTimeout(timer);
    const promptOnly = following();
    const { operation, key } = assetSyncScope(promptOnly);
    if (key !== scope) {
      scope = key;
      history.clear();
      previousKey = baseline = "";
      delay = due = 0;
    }
    if (prompt && !isOperationContextCurrent(prompt.operation)) prompt = undefined;
    if (!isOperationContextCurrent(operation) || (promptOnly && !prompt)) {
      due = Date.now() + 5000;
      schedule();
      return;
    }
    let start = fingerprint();
    if (!forced && start === baseline && Date.now() < due) { schedule(); return; }
    clearTimeout(wakeTimer);
    wakeTimer = undefined;
    running = true;
    forced = recheck = false;
    const turn = generation;
    const current = () => visible() && generation === turn && following() === promptOnly;
    let edited = false;
    if (prompt) prompt = { ...prompt, progress: false };
    try {
      const result = await syncSceneAssetReferences(hooks(), current, {
        previousKey, promptOnly, promptDemand: !!prompt,
        beforeApply: () => { edited ||= fingerprint() !== start; },
        afterApply: () => { if (!edited) start = fingerprint(); },
      });
      if (!current() || result.stale) {
        forced = true;
        return;
      }
      baseline = start;
      const pending = !result.saved || result.pendingRegistration || result.pendingResolve || result.transferring || prompt?.pending;
      const progress = result.progress || prompt?.progress || result.pendingKey !== previousKey;
      delay = !pending ? 0 : result.transferring || progress || !delay ? 5000 : Math.min(60000, delay * 2);
      previousKey = result.pendingKey;
      due = Date.now() + (delay || 120000);
    } catch {
      delay = 0;
      due = Date.now() + 5000;
    } finally {
      running = false;
      if (visible()) {
        if (forced || recheck || edited || fingerprint() !== start) void check();
        else schedule();
      }
    }
  };
  const wake = (event: Event) => {
    const reason = (event as CustomEvent).detail;
    if (reason === "workspace") forced = true;
    if (reason === "scope" || reason === "workspace") {
      if (scope !== assetSyncScope(following()).key || forced) {
        generation++;
        forced = true;
        void check();
      }
      return;
    }
    if (!visible()) return;
    if (reason !== "check") forced = true;
    if (running) { recheck = true; return; }
    if (wakeTimer === undefined) wakeTimer = setTimeout(() => {
      wakeTimer = undefined;
      void check();
    }, 250);
  };
  const demand = (event: Event) => {
    const next = (event as CustomEvent<AssetSyncDemand>).detail;
    if (!isOperationContextCurrent(next.operation)) return;
    const previous = prompt?.fingerprint ?? "";
    prompt = next.fingerprint ? next : undefined;
    if (previous !== next.fingerprint) {
      promptRevision++;
      delay = 0;
      wake(event);
    }
  };
  const visibility = (event: Event) => {
    generation++;
    clearTimeout(timer);
    clearTimeout(wakeTimer);
    wakeTimer = undefined;
    if (visible()) wake(event);
  };
  const storage = (event: StorageEvent) => {
    if (event.key === STORAGE_KEYS.workspaceContext || event.key === null)
      wake(new CustomEvent(APP_EVENTS.assetSyncWake, { detail: "workspace" }));
  };
  const off = subscribeSceneWindows(() => wake(new CustomEvent(APP_EVENTS.assetSyncWake, { detail: "scope" })));
  window.addEventListener(APP_EVENTS.assetSyncWake, wake);
  window.addEventListener(APP_EVENTS.assetSyncDemand, demand);
  window.addEventListener("focus", wake);
  window.addEventListener("storage", storage);
  document.addEventListener("visibilitychange", visibility);
  void check();
  return () => {
    stopped = true;
    off();
    clearTimeout(timer);
    clearTimeout(wakeTimer);
    window.removeEventListener(APP_EVENTS.assetSyncWake, wake);
    window.removeEventListener(APP_EVENTS.assetSyncDemand, demand);
    window.removeEventListener("focus", wake);
    window.removeEventListener("storage", storage);
    document.removeEventListener("visibilitychange", visibility);
  };
}
