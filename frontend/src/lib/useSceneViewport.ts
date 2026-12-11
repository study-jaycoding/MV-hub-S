import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { BeginSceneDrag } from "./useSceneDragSession";
import {
  centerSceneCamera,
  createSceneContentOffset,
  clampSceneZoom,
  clientToScenePoint,
  frameSceneRects,
  panSceneCamera,
  sameSceneViewRect,
  SCENE_LOD_PCT,
  sceneViewRect,
  zoomSceneCameraAt,
  type SceneCamera,
  type SceneViewRect,
  type SceneWorldRect,
} from "./sceneViewport";
import { setSceneZoomPct } from "./sceneZoomStore";
import { subscribeDevicePixelRatio } from "./devicePixelRatio";
import { swallowPanAuxClick } from "./useSceneCardMove";
import { cameraAt, centerOf, sameCamera, type QuickmarkArea, type QuickmarkCenter } from "./quickmarks";

/** 다른 페이지 퀵마크로 가는 일회성 요청 — 그 씬이 열려 카메라를 설치할 때 이 화면으로(SceneBoard 가 만든다, lib/quickmarks) */
export interface ScenePageJump { seq: number; sceneId: string; center: QuickmarkCenter }
const PAGE_JUMP_WAIT_FRAMES = 60; // 보드 크기를 못 재면(숨김·0 크기) 이만큼 프레임을 기다렸다가 버린다

// 카메라 기록은 마지막 조작 뒤 이만큼 쉬었을 때 한 번 — 조작 도중의 기록이 씬 저장·공책 동기화를 거듭 일으켰다
//  (2026-11-11 2,000장 CPU 4배 프로파일, docs/status/캔버스_카메라저장묶기_2026-11-11.md). 떠날 때(leaveCamera)는 바로.
//  500ms = 조작 직후 쉬는 틈에 끝나게 — 3초는 멈춘 뒤 기록이 다음 조작 시작과 겹쳐 412장 1배가 후퇴했다(같은 기록 '공식 미달 뒤').
export const CAMERA_IDLE_SAVE_MS = 500;
const FRAME_TRANSITION_MS = 250;
const FRAME_TRANSITION_CLEAR_MS = 300;
const SETTLE_MS = 150; // 줌을 건너뛴 뒤 휠을 이만큼 쉬면 컬링을 한 번 정리한다
const LOD_SHOW_DELAY_MS = 150; // 25% 를 넘게 확대한 뒤 배율이 이만큼 쉬면 작은 조각(포트·이름표…)을 다시 보인다 — 아래 applyTransform
export const RERASTER_MS = 200; // 배율이 이만큼 쉬면 카메라 층을 지금 배율로 다시 그린다 — 아래 reraster
/** 보드 안에 뜨는 창의 바탕 — 모델·Comfy 설정·글·복구(`.scene-modelmodal-backdrop`) · 생성 결과(`.scene-varpop-backdrop`) · 타임라인 재생(`.vtl-backdrop`).
 *  창 위의 휠·끌어 놓기는 창의 것이다 — 뒤 보드가 받지 않는다(휠은 여기, 놓기는 useSceneClipboardDrop). 창이 늘면 여기에 더한다. */
export const SCENE_WINDOW_SELECTOR = ".scene-varpop-backdrop, .scene-modelmodal-backdrop, .vtl-backdrop";
const WHEEL_OVERLAY_SELECTOR = `${SCENE_WINDOW_SELECTOR}, .sl-dropdown, .sl-dockbar`;

interface ScenePanStartEvent {
  button: number;
  clientX: number;
  clientY: number;
  preventDefault: () => void;
}

interface UseSceneViewportOptions<O> {
  sharedCamera?: () => boolean;
  sceneId: string;
  camera?: SceneCamera;
  /** 카메라 기록 — 마지막 조작 뒤 CAMERA_IDLE_SAVE_MS 쉬었을 때·떠날 때(leaveCamera) 한 번. owner = 그 카메라를 잴 때 설치돼 있던 대상.
   *  false = 접수 거절(다시 시도할 수 있음). 그 밖(접수·버림)은 처리 끝이다. */
  onCameraChange?: (camera: SceneCamera, owner: O) => boolean | void;
  /** 기록 대상 연결 — 렌더에서 채운다. viewport 는 씬이 바뀔 때(첫 마운트 포함)에만 읽어 설치한다. 없으면 sceneId 가 대상이다. */
  cameraOwnerRef?: { readonly current: O | null };
  cullingEnabled: boolean;
  gridSize?: number;
  /** 가운데 버튼으로 끄는 동안(과 손 뗀 직후 정리)·줌(범위 크기 변경) 때 컬링 범위를 다시 확정할지 — 거짓이면 확정값(viewRect)을
   *  그대로 두어 SceneBoard 를 다시 그리지 않는다. 최신 범위(liveView)는 늘 갱신한다. 화면 맞춤 이동·씬 전환 등은 묻지 않고 확정한다. */
  shouldCommitView?: (committed: SceneViewRect | null, next: SceneViewRect) => boolean;
  /** 줌을 건너뛴 뒤 쉬었을 때(SETTLE_MS) 한 번 정리할지 — 컬링 대상 집합이 달라졌으면(들어옴·빠짐) 참. 없으면 범위가 다르면 정리. */
  cullSetChanged?: (committed: SceneViewRect | null, next: SceneViewRect) => boolean;
  /** 지금 카드·그룹을 쥐고 있나 — 참이면 쉼 정리를 미룬다(끄는 중에 판을 다시 그리지 않게). 휠 직후 화면이 갱신되기 전에 끌기를
   *  시작하면 정리 예약이 끌기 시작보다 늦게 걸려 취소로는 못 막는다(독립 리뷰 P2). */
  isInteracting?: () => boolean;
  /** 다른 페이지 퀵마크 요청(위 ScenePageJump). 씬이 바뀔 때 대상이 이 씬이면 들어온 카메라 대신 그 화면을 설치한다. */
  pageJumpRef?: { current: ScenePageJump | null };
  /** 설치 직전 다시 확인 — 대상이 아직 있고 관계가 정상인가(계정·맨 위 캔버스). 거짓이면 요청을 버린다. */
  pageJumpValid?: (jump: ScenePageJump) => boolean;
}

/** 점 격자 층을 미는 양 — 한 칸 안(음수 팬도 0..cell), 화면 픽셀로 반올림. */
const gridShift = (v: number, cell: number) => {
  const dpr = window.devicePixelRatio || 1;
  return Math.round((((v % cell) + cell) % cell) * dpr) / dpr;
};

const normalizedCamera = (camera?: SceneCamera): SceneCamera => ({
  z: clampSceneZoom(camera?.z),
  x: camera?.x ?? 0,
  y: camera?.y ?? 0,
});

/** SceneBoard의 팬·줌·좌표 변환과 카메라 저장 생명주기를 관리한다. */
export function useSceneViewport<O = string>({
  sceneId,
  camera,
  onCameraChange,
  cameraOwnerRef,
  cullingEnabled,
  gridSize = 22,
  shouldCommitView,
  cullSetChanged,
  isInteracting,
  pageJumpRef,
  pageJumpValid,
  sharedCamera,
}: UseSceneViewportOptions<O>) {
  const initialCamera = normalizedCamera(camera);
  const scrollRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const zoomRef = useRef(initialCamera.z);
  const panRef = useRef({ x: initialCamera.x, y: initialCamera.y });
  const sharedRef = useRef(sharedCamera); sharedRef.current = sharedCamera;
  const displayRef = useRef<SceneCamera | null>(null);
  const glideRef = useRef<{ from: SceneCamera; to: SceneCamera; start: number; raf: number } | null>(null);
  const contentOffset = useMemo(createSceneContentOffset, []);
  const minimapUpdateRef = useRef<((slide?: boolean) => void) | null>(null);
  // 캔버스 transform 에 지금 들어 있는 팬 — 가운데 버튼으로 끄는 동안은 여기서부터 translate 로만 민다(slidePan)
  const shownPanRef = useRef({ x: initialCamera.x, y: initialCamera.y });
  const slidingRef = useRef(false);
  // viewRect = 컬링에 쓰는 '확정' 범위(바뀌면 SceneBoard 를 다시 그린다) · liveView = 문턱을 넘을 때마다의 최신 범위(무선 짝 꼬리표 등)
  const [viewRect, setViewRect] = useState<SceneViewRect | null>(null);
  const viewRectRef = useRef<SceneViewRect | null>(null);
  const liveViewRef = useRef<SceneViewRect | null>(null);
  const liveListenersRef = useRef(new Set<() => void>());
  const panEndRef = useRef(false); // 가운데 버튼을 뗐다 — 다음 범위 계산에서 확정이 필요한지만 본다
  const shouldCommitRef = useRef(shouldCommitView);
  shouldCommitRef.current = shouldCommitView;
  const cullSetChangedRef = useRef(cullSetChanged);
  cullSetChangedRef.current = cullSetChanged;
  const isInteractingRef = useRef(isInteracting);
  isInteractingRef.current = isInteracting;
  // 보드 크기 — ResizeObserver 가 배치가 끝난 뒤 적어 둔다. 매 프레임 getBoundingClientRect 로 읽으면 방금 옮긴 화면의 배치를
  //  그 자리에서 강제로 다시 계산했다(2026-11-10 실측: 휠 한 칸·끄는 한 걸음마다 한 번).
  const boardSizeRef = useRef<{ width: number; height: number } | null>(null);
  const settleTimerRef = useRef<number | undefined>(undefined);
  const cullFrameRef = useRef<number | null>(null);
  const cameraSaveTimerRef = useRef<number | undefined>(undefined);
  const transitionTimerRef = useRef<number | undefined>(undefined);
  const lodShowTimerRef = useRef<number | undefined>(undefined); // 작은 조각 다시 보이기 예약(위 LOD_SHOW_DELAY_MS)
  const lodShowZoomRef = useRef(0); // 그 예약을 건 배율 — 같은 배율의 다시 그리기는 예약을 늘이지 않는다
  // 카메라 층 다시 그리기(아래 reraster) — 층이 다시 그려진 배율(표식을 되돌린 때) · applyTransform 이 마지막으로 쓴 배율 · 예약 · 표식을 뗀 동안의 프레임
  const rasterZoomRef = useRef(initialCamera.z);
  const appliedZoomRef = useRef(initialCamera.z);
  const zoomSeqRef = useRef(0); // 배율이 바뀐 횟수 — 표식을 뗀 사이에 바뀌었는지 본다
  const rasterTimerRef = useRef<number | undefined>(undefined);
  const rasterFrameRef = useRef<number | null>(null);
  const incomingCameraRef = useRef(camera);
  incomingCameraRef.current = camera;
  const onCameraChangeRef = useRef(onCameraChange);
  onCameraChangeRef.current = onCameraChange;
  const cameraOwnerSourceRef = useRef(cameraOwnerRef);
  cameraOwnerSourceRef.current = cameraOwnerRef;
  // 카메라 기록 대기 — 대기가 있는 동안 카메라 refs 는 그 owner 씬의 카메라다(owner 는 refs 를 갈아 끼우는 씬 바뀜 effect 에서만 바뀐다).
  const ownerRef = useRef<O | null>(null);
  const pendingCameraRef = useRef<{ owner: O } | null>(null);
  const panningRef = useRef(false); // 가운데 버튼을 누르고 있다 — 그동안 기록 타이머를 걸지 않는다
  const panSettleRef = useRef<(() => void) | null>(null); // 도는 팬을 끝내는 손잡이(밀린 걸음 반영 + finish) — 떠날 때
  const activeRef = useRef(false);
  // 카메라 출처 — GPU 판이 듣는다(features/canvas/gpu). 화면을 옮기는 모든 길(applyTransform·slidePan)이 알리고, 기록(markCameraDirty)과는 따로다.
  //  듣는 쪽이 없으면(GPU 판 꺼짐) 하는 일이 없다 — SceneBoard 를 다시 그리지 않는다. transitionMs = 화면 맞춤의 미끄러짐 시간(없으면 바로).
  const cameraListenersRef = useRef(new Set<(transitionMs: number) => void>());
  const cameraTransitionRef = useRef(0);
  const pageJumpSourceRef = useRef(pageJumpRef);
  pageJumpSourceRef.current = pageJumpRef;
  const pageJumpValidRef = useRef(pageJumpValid);
  pageJumpValidRef.current = pageJumpValid;
  const pageJumpWaitRef = useRef<number | null>(null); // 보드 크기를 기다리는 프레임(위 PAGE_JUMP_WAIT_FRAMES)

  const getCamera = useCallback(
    (): SceneCamera => ({ z: zoomRef.current, x: panRef.current.x, y: panRef.current.y }),
    [],
  );
  const getDisplayCamera = useCallback(() => displayRef.current ?? getCamera(), [getCamera]);
  const paintContentOffset = useCallback(() => {
    const offset = contentOffset.getSnapshot(), canvas = canvasRef.current;
    if (canvas) canvas.style.translate = offset.x || offset.y ? `${offset.x * getDisplayCamera().z}px ${offset.y * getDisplayCamera().z}px` : "";
  }, [contentOffset, getDisplayCamera]);
  useLayoutEffect(() => contentOffset.subscribe(paintContentOffset), [contentOffset, paintContentOffset]);
  const stopGlide = useCallback(() => {
    if (glideRef.current) cancelAnimationFrame(glideRef.current.raf);
    glideRef.current = null; displayRef.current = null;
  }, []);
  useEffect(() => () => { stopGlide(); contentOffset.set(0, 0); }, [sceneId, stopGlide, contentOffset]);

  // 마지막으로 알린 카메라 — 렌더마다 다시 적용하는 길(아래 useLayoutEffect)도 여기를 지난다. 그대로면 알리지 않는다:
  //  알리면 GPU 판이 그때마다 '조작 중'으로 보고 굽기를 멈추고, 무거운 React 렌더 프레임을 느린 GPU 로 셌다(11-11 리뷰·CPU 4배 잠금).
  const notifiedCameraRef = useRef<SceneCamera | null>(null);
  const notifyCamera = useCallback((transitionMs: number, force = false) => {
    const c = getDisplayCamera();
    const n = notifiedCameraRef.current;
    if (!force && !transitionMs && n && n.x === c.x && n.y === c.y && n.z === c.z) return;
    notifiedCameraRef.current = c;
    for (const listener of cameraListenersRef.current) listener(transitionMs);
  }, [getDisplayCamera]);

  const replaceCamera = useCallback((next: SceneCamera) => {
    stopGlide();
    zoomRef.current = next.z;
    panRef.current = { x: next.x, y: next.y };
  }, [stopGlide]);

  // 대기를 접수에 넘긴다. leaving = 떠남(결과와 무관하게 대기를 지운다). 유휴 타이머의 거절은 같은 owner 일 때만 대기를 남기고 다시 걸지 않는다 —
  //  다음 조작·떠남에서 한 번 더(쓰기 권한 없는 창에서 시도 고리가 돌지 않게).
  const flushCamera = useCallback((leaving: boolean): "none" | "queued" | "refused" => {
    if (cameraSaveTimerRef.current !== undefined) clearTimeout(cameraSaveTimerRef.current);
    cameraSaveTimerRef.current = undefined;
    const pending = pendingCameraRef.current;
    if (!pending || !activeRef.current) return "none";
    pendingCameraRef.current = null; // 먼저 비운다 — 접수 도중 새 조작이 남긴 대기를 덮지 않게
    const ok = onCameraChangeRef.current?.(getCamera(), pending.owner) !== false;
    if (!ok && !leaving && pending.owner === ownerRef.current && !pendingCameraRef.current) pendingCameraRef.current = pending;
    return ok ? "queued" : "refused";
  }, [getCamera]);
  const armCameraSave = useCallback(() => {
    if (cameraSaveTimerRef.current !== undefined) clearTimeout(cameraSaveTimerRef.current);
    cameraSaveTimerRef.current = undefined;
    if (panningRef.current) return; // 팬이 끝날 때 건다
    cameraSaveTimerRef.current = window.setTimeout(() => {
      cameraSaveTimerRef.current = undefined;
      if (!panningRef.current) flushCamera(false);
    }, CAMERA_IDLE_SAVE_MS);
  }, [flushCamera]);
  // 실제로 카메라가 바뀐 자리마다 — 대기 표시 + 유휴 타이머 다시 걸기. 대상 설치 전(첫 effect 전)·비활성이면 무시.
  const markCameraDirty = useCallback(() => {
    // 다른 페이지 퀵마크가 보드 크기를 기다리는 중에 화면이 움직였다 — 나중에 사용자의 화면을 되돌리지 않게 그 요청을 버린다
    if (pageJumpWaitRef.current !== null) {
      cancelAnimationFrame(pageJumpWaitRef.current);
      pageJumpWaitRef.current = null;
      if (pageJumpSourceRef.current) pageJumpSourceRef.current.current = null;
    }
    if (!activeRef.current || ownerRef.current === null) return;
    pendingCameraRef.current = { owner: ownerRef.current };
    armCameraSave();
  }, [armCameraSave]);
  // 떠날 때 하나의 길 — 팬이면 밀린 걸음까지 반영해 끝내고(그 finish 가 표시한다) 대기를 바로 넘긴 뒤 타이머·팬 상태를 비운다.
  //  씬 전환·허브 넘기기·분리 창·숨김·언마운트가 모두 여기를 지난다.
  const leaveCamera = useCallback((): "none" | "queued" | "refused" => {
    // shortcut: beginPan 에 settleDrag 를 안 넘긴 단독 사용(시험)은 팬 끌기 자체를 끝내지 못하고 표시만 지운다 — SceneBoard 는 늘 넘긴다
    if (panningRef.current) panSettleRef.current?.();
    const result = flushCamera(true);
    panningRef.current = false;
    panSettleRef.current = null;
    return result;
  }, [flushCamera]);

  // 지금 카메라·보드 크기의 범위 — 크기는 ResizeObserver 가 적어 둔 값(없으면 한 번 직접 읽는다)
  const measureView = useCallback((): SceneViewRect | null => {
    let size = boardSizeRef.current;
    if (!size) {
      const viewport = scrollRef.current?.getBoundingClientRect();
      if (!viewport) return null;
      size = { width: viewport.width, height: viewport.height };
    }
    return sceneViewRect(sharedRef.current?.() ? getDisplayCamera() : getCamera(), size);
  }, [getCamera, getDisplayCamera]);
  const publishLive = useCallback((view: SceneViewRect) => {
    liveViewRef.current = view;
    for (const listener of liveListenersRef.current) listener();
  }, []);
  const cancelSettle = useCallback(() => {
    if (settleTimerRef.current === undefined) return;
    clearTimeout(settleTimerRef.current);
    settleTimerRef.current = undefined;
  }, []);
  // 줌을 건너뛴 뒤의 쉼 정리 — 예약 때가 아니라 **지금의** 카메라·크기·판정 자료로 범위를 새로 재서, 컬링 대상이 달라졌을 때만 확정한다
  const settleNow = useCallback(() => {
    settleTimerRef.current = undefined;
    if (slidingRef.current) return; // 끄는 중이면 손 뗄 때의 정리가 맡는다
    if (isInteractingRef.current?.()) {
      // 카드·그룹을 쥐고 있다 — 놓은 뒤로 미룬다(놓을 때까지 다시 확인)
      settleTimerRef.current = window.setTimeout(settleNow, SETTLE_MS);
      return;
    }
    const next = measureView();
    if (!next) return;
    const changed = cullSetChangedRef.current
      ? cullSetChangedRef.current(viewRectRef.current, next)
      : !sameSceneViewRect(viewRectRef.current, next);
    if (!changed) {
      if (!sameSceneViewRect(liveViewRef.current, next)) publishLive(next);
      return;
    }
    publishLive(next);
    viewRectRef.current = next;
    setViewRect(next);
  }, [measureView, publishLive]);

  const scheduleCull = useCallback(() => {
    if (!cullingEnabled || cullFrameRef.current !== null) return;
    cullFrameRef.current = requestAnimationFrame(() => {
      cullFrameRef.current = null;
      const next = measureView();
      if (!next) return;
      const panEnd = panEndRef.current;
      panEndRef.current = false;
      const prevLive = liveViewRef.current;
      // 크기가 바뀐 범위 = 줌·창 크기 변경이다(끌어 옮기기는 크기가 그대로) — 끄는 중이거나 막 뗐어도 그 변화는 끄기로 보지 않는다
      const resized = !!prevLive && (Math.abs(next.r - next.l - (prevLive.r - prevLive.l)) > 1 || Math.abs(next.b - next.t - (prevLive.b - prevLive.t)) > 1);
      const panning = (slidingRef.current || panEnd) && !resized;
      const publish = publishLive;
      const liveMoved = !sameSceneViewRect(prevLive, next);
      if (liveMoved) publish(next);
      if (!panning) {
        // 줌·화면 맞춤·창 크기·씬 전환·그 밖의 이동 — **확정값**과 비교한다(끄는 동안 건너뛴 뒤의 줌이 최신 범위와만 비교되어
        //  확정이 낡은 채 남지 않게 — Codex 독립 리뷰 P2)
        const committed = viewRectRef.current;
        if (sameSceneViewRect(committed, next)) return;
        // 줌(크기 변경)도 새로 붙일 카드·선이 없으면 확정하지 않는다 — 휠 한 칸마다 판 전체를 다시 그렸다(2026-11-10 실측).
        //  확대는 빠지기만 하니 대개 건너뛰고, 쉬면 한 번 정리한다(settleNow — 빠진 카드를 떼어 낸다).
        //  크기 변경은 최신 범위뿐 아니라 **확정값**과도 견준다 — 건너뛴 뒤 다른 까닭(선택 등)으로 다시 그려지면 최신 범위와는 크기가
        //  같아 판정 없이 확정됐다(독립 리뷰 P2). 그 다시 그리기는 걸린 예약을 늘이지 않는다(휠 한 칸만 예약을 다시 건다).
        const zoomedSinceCommit = !!committed && (Math.abs(next.r - next.l - (committed.r - committed.l)) > 1 || Math.abs(next.b - next.t - (committed.b - committed.t)) > 1);
        if ((resized || zoomedSinceCommit) && shouldCommitRef.current && !shouldCommitRef.current(committed, next)) {
          if (!liveMoved) publish(next);
          if (resized || settleTimerRef.current === undefined) {
            cancelSettle();
            settleTimerRef.current = window.setTimeout(settleNow, SETTLE_MS);
          }
          return;
        }
        cancelSettle();
        if (!liveMoved) publish(next);
        viewRectRef.current = next;
        setViewRect(next);
        return;
      }
      // 가운데 버튼으로 끄는 동안·손 뗀 직후 — 문턱 비교는 최신 범위와 한다(확정값과 비교하면 건너뛴 뒤 매 걸음 문턱을 넘은 것으로 셌다).
      //  새로 붙일 카드·선이 없으면 확정하지 않는다(다시 그리기 생략, 2026-11-10)
      if (!liveMoved && !panEnd) return;
      const live = liveViewRef.current;
      if (!live || live === viewRectRef.current) return;
      if (shouldCommitRef.current && !shouldCommitRef.current(viewRectRef.current, live)) return;
      viewRectRef.current = live;
      setViewRect(live);
    });
  }, [cullingEnabled, measureView, publishLive, cancelSettle, settleNow]);

  // 최신 범위로 확정한다 — 확정값이 낡은 채 내용이 바뀌어(선택 해제·높이 측정·카드 추가 …) 새로 그려야 할 것이 생겼을 때 SceneBoard 가 부른다
  const commitLiveView = useCallback(() => {
    const live = liveViewRef.current;
    if (!live || live === viewRectRef.current) return;
    viewRectRef.current = live;
    setViewRect(live);
  }, []);
  // 최신 범위 저장소 — 보드마다 하나, 값은 바뀔 때까지 같은 객체다(useSyncExternalStore)
  const liveView = useMemo(
    () => ({
      subscribe: (listener: () => void) => {
        liveListenersRef.current.add(listener);
        return () => {
          liveListenersRef.current.delete(listener);
        };
      },
      getSnapshot: () => liveViewRef.current,
    }),
    [],
  );

  // 배율이 쉰 뒤 다시 그리기 — 카메라 층(.scene-canvas)은 will-change: transform 이라 크롬이 스크립트로 바꾼 배율에서 다시 그리지 않고 처음
  //  그린 그림을 늘려 보였다(2026-12-11 격리 실측: 50%→130% 글자 선명도 0.73 · 표식을 빼면 1.00, docs/status/캔버스_편집모드흐림_고침_2026-12-11.md).
  //  두 프레임만 표식을 떼었다 붙여 지금 배율로 다시 그리게 한다(크롬 공식 권장). 늘 빼 두지 않는다 — 끌기 빠른 길·레이어 합치기(scene.css)가
  //  이 층의 합성에 기댄다. 미끄러짐(화면 맞춤·퀵마크)·가운데 버튼 끌기·카드 전부 끌기·카드 쥐기 중이면 끝난 뒤로 미룬다.
  const reraster = useCallback(() => {
    rasterTimerRef.current = undefined;
    const canvas = canvasRef.current;
    if (!canvas || rasterZoomRef.current === zoomRef.current) return;
    if (transitionTimerRef.current !== undefined || slidingRef.current || canvas.hasAttribute("data-layer-move") || isInteractingRef.current?.()) {
      rasterTimerRef.current = window.setTimeout(reraster, RERASTER_MS);
      return;
    }
    if (rasterFrameRef.current !== null) cancelAnimationFrame(rasterFrameRef.current);
    const seq = zoomSeqRef.current;
    canvas.style.willChange = "auto";
    rasterFrameRef.current = requestAnimationFrame(() => {
      rasterFrameRef.current = requestAnimationFrame(() => {
        rasterFrameRef.current = null;
        canvas.style.willChange = "";
        // 뗀 두 프레임 사이에 배율이 바뀌었으면 새 배율로 다 그렸다고 볼 수 없다(크롬이 옛 래스터 배율을 이어 쓰는 길이 있다) — 다시 그린
        //  것으로 치지 않고 쉰 뒤 한 번 더 한다 — 그 배율 변경이 건 예약이 이 프레임보다 먼저 돌아 '같은 배율'로 끝났으면 다시 건다(Codex 리뷰).
        if (seq === zoomSeqRef.current) rasterZoomRef.current = zoomRef.current;
        else {
          rasterZoomRef.current = Number.NaN;
          rasterTimerRef.current ??= window.setTimeout(reraster, RERASTER_MS);
        }
      });
    });
  }, []);

  const applyTransform = useCallback(() => {
    const current = getDisplayCamera();
    const pct = Math.round(current.z * 100);
    setSceneZoomPct(pct); // 툴바 % — 반올림 % 가 바뀔 때만 알린다
    const canvas = canvasRef.current;
    if (canvas) {
      canvas.style.transform = `translate(${current.x}px, ${current.y}px) scale(${current.z})`;
      // 배율이 바뀔 때마다 쉼을 처음부터 센다 — 쉬면 지금 배율로 다시 그린다(위 reraster, 필요 없으면 그냥 끝). 같은 배율로 다시 그려지기만
      //  하면 예약을 늘이지 않는다. 다시 그린 배율로 되돌아와도 센다 — 왕복 줌에서 남은 예약이 마지막 입력 직후 돌지 않게(Codex 리뷰).
      if (current.z !== appliedZoomRef.current) {
        appliedZoomRef.current = current.z;
        zoomSeqRef.current += 1;
        if (rasterTimerRef.current !== undefined) clearTimeout(rasterTimerRef.current);
        rasterTimerRef.current = window.setTimeout(reraster, RERASTER_MS);
      }
    }
    shownPanRef.current = { x: current.x, y: current.y };

    const grid = gridRef.current;
    if (grid) {
      // 점 격자는 따로 둔 층을 한 칸 안에서만 민다(음수 팬도 0..cell) — 보드 배경 위치를 바꾸면 보드 전체를
      //  다시 칠했다. 크기는 확대 때만 바꾼다. 층이 사방 64px 넘쳐 있어(scene.css) 미는 동안 빈틈이 없다.
      //  미는 양은 화면 픽셀로 반올림한다 — 소수 픽셀만큼 옮긴 층은 GPU 가 보간해 점이 번진다(0.5px 이하 오차).
      const cell = gridSize * current.z;
      const size = `${cell}px ${cell}px`;
      if (grid.style.backgroundSize !== size) grid.style.backgroundSize = size;
      grid.style.transform = `translate(${gridShift(current.x, cell)}px, ${gridShift(current.y, cell)}px)`;
    }
    if (slidingRef.current) {
      // 가운데 버튼으로 끄는 동안 밀어 둔 translate 를 방금 쓴 transform 으로 접는다 — 같은 프레임이라 화면은 그대로다(slidePan).
      //  끄는 중이 아닐 때는 건드리지 않는다 — 카드 전부 끌기도 캔버스 층을 같은 표식·translate 로 민다(useSceneCardMove).
      slidingRef.current = false;
      for (const layer of [canvas, grid]) {
        if (!layer) continue;
        layer.style.translate = "";
        layer.toggleAttribute("data-layer-move", false);
      }
    }
    const board = scrollRef.current;
    if (board) {
      // 멀리서 볼 때 단순화 — React 가 쓰지 않는 속성이라 className 이 다시 그려져도 남는다.
      //  숨기기(25% 이하로 내려감)는 바로, 다시 보이기(25% 넘게 올라감)는 배율이 LOD_SHOW_DELAY_MS 쉰 뒤 한 번 — 확대 도중 경계를 넘자마자 카드 수백 장의
      //  포트·이름표가 붙어 남은 확대 프레임마다 그만큼 더 칠했다(2026-11-10 격리 실측: 25% 넘는 확대 메인 −22%·33ms 초과 6 → 3).
      //  축소는 바로 숨겨야 칠할 것이 준다(숨기기까지 미루면 축소가 +15% — 같은 실측).
      const low = pct <= SCENE_LOD_PCT;
      if (low || !board.hasAttribute("data-lod-low")) {
        if (lodShowTimerRef.current !== undefined) clearTimeout(lodShowTimerRef.current);
        lodShowTimerRef.current = undefined;
        board.toggleAttribute("data-lod-low", low);
      } else if (lodShowTimerRef.current === undefined || lodShowZoomRef.current !== current.z) {
        if (lodShowTimerRef.current !== undefined) clearTimeout(lodShowTimerRef.current);
        lodShowZoomRef.current = current.z;
        lodShowTimerRef.current = window.setTimeout(() => {
          lodShowTimerRef.current = undefined;
          scrollRef.current?.toggleAttribute("data-lod-low", Math.round(zoomRef.current * 100) <= SCENE_LOD_PCT);
        }, LOD_SHOW_DELAY_MS);
      }
    }
    minimapUpdateRef.current?.();
    if (sharedRef.current?.()) paintContentOffset();
    scheduleCull();
    notifyCamera(cameraTransitionRef.current);
  }, [getDisplayCamera, gridSize, scheduleCull, notifyCamera, reraster, paintContentOffset]);

  // 가운데 버튼으로 끄는 한 걸음 — 화면 전체 레이어를 다시 합치지 않고 합성기만으로 민다. 걸음마다 transform 을 바꾸면 크롬이 그때마다
  //  레이어를 다시 합쳐(Layerize) 느린 PC 에서 끊겼다(2026-11-10 격리 실측, CPU 4배·400장 60걸음: 1.3~1.9초 → 주입 0.24~0.34초).
  //  카드 전부 끌기의 빠른 길과 같은 표식(data-layer-move — 값 0 애니메이션, scene.css)과 translate 를 캔버스·점 격자·미니맵 상자
  //  **셋 다**에 쓴다 — 하나라도 transform 으로 옮기면 합치기가 되살아났다. 카메라 값(panRef)은 걸음마다 맞으므로 toCanvas 는 그대로다.
  //  접는 것은 applyTransform 이다(손 뗌·휠·창 크기·화면 맞춤·씬 전환·보드 스크롤 접기가 모두 그 길).
  const slidePan = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    slidingRef.current = true;
    const pan = panRef.current;
    const shown = shownPanRef.current;
    canvas.toggleAttribute("data-layer-move", true);
    canvas.style.translate = `${pan.x - shown.x}px ${pan.y - shown.y}px`;
    const grid = gridRef.current;
    if (grid) {
      // 칸 나머지의 차이만 민다 — 층이 사방 64px 만 넘쳐 있어 끈 거리만큼 밀면 가장자리가 빈다
      const cell = gridSize * zoomRef.current;
      grid.toggleAttribute("data-layer-move", true);
      grid.style.translate = `${gridShift(pan.x, cell) - gridShift(shown.x, cell)}px ${gridShift(pan.y, cell) - gridShift(shown.y, cell)}px`;
    }
    minimapUpdateRef.current?.(true);
    scheduleCull();
    notifyCamera(0);
  }, [gridSize, scheduleCull, notifyCamera]);

  // 렌더마다 카메라를 다시 적용한다 — 가운데 버튼으로 끄는 중이면 접지 않고 민 채로 둔다. 보이는 범위가 바뀌어 다시 그릴 때마다 접으면
  //  표식이 떨어졌다 붙으며 그 프레임에 화면 전체 정리(PrePaint·레이어 합치기)가 다시 돌았다(2026-11-10 격리 실측).
  useLayoutEffect(() => {
    if (slidingRef.current) slidePan();
    else applyTransform();
  });

  useEffect(() => {
    if (!cullingEnabled) return;
    const board = scrollRef.current;
    if (!board) return;
    // 크기는 지금처럼 getBoundingClientRect 의 폭·높이(같은 기준) — ResizeObserver 콜백은 배치가 끝난 뒤라 강제 계산이 아니다
    const remember = () => {
      const rect = board.getBoundingClientRect();
      boardSizeRef.current = { width: rect.width, height: rect.height };
    };
    const observer = new ResizeObserver(() => {
      remember();
      applyTransform();
    });
    observer.observe(board);
    remember();
    applyTransform();
    return () => {
      observer.disconnect();
      boardSizeRef.current = null;
      cancelSettle();
      if (cullFrameRef.current !== null) {
        cancelAnimationFrame(cullFrameRef.current);
        cullFrameRef.current = null;
      }
    };
  }, [applyTransform, cancelSettle, cullingEnabled]);

  const toCanvas = useCallback(
    (clientX: number, clientY: number) => {
      const viewport = scrollRef.current!.getBoundingClientRect();
      return clientToScenePoint(
        clientX,
        clientY,
        viewport.left,
        viewport.top,
        sharedRef.current?.() ? getDisplayCamera() : getCamera(),
      );
    },
    [getCamera, getDisplayCamera],
  );

  // 상대 끌기 거리는 DOM과 같이 목표 카메라로 잰다. F의 표시 이동은 포인터 이동이 아니다.
  const toMoveCanvas = useCallback((clientX: number, clientY: number) => {
    const viewport = scrollRef.current!.getBoundingClientRect();
    return clientToScenePoint(clientX, clientY, viewport.left, viewport.top, getCamera());
  }, [getCamera]);

  const navigateTo = useCallback(
    (worldX: number, worldY: number, commit: boolean) => {
      const viewport = scrollRef.current?.getBoundingClientRect();
      if (!viewport) return;
      replaceCamera(
        centerSceneCamera(
          sharedRef.current?.() ? getDisplayCamera() : getCamera(),
          { width: viewport.width, height: viewport.height },
          worldX,
          worldY,
        ),
      );
      applyTransform();
      if (commit) markCameraDirty();
    },
    [applyTransform, getCamera, getDisplayCamera, markCameraDirty, replaceCamera],
  );

  // 맞춤·퀵마크가 쓰는 보드 영역 — 하단 프롬프트 도크가 보드를 덮은 만큼은 뺀다: 안 빼면 보드 한가운데에 맞춘 카드의 아래쪽이 프롬프트 뒤에 놓인다.
  //  도크의 높이를 그대로 빼지 않고 **보드의 위 끝에서 도크의 위 끝까지**를 쓴다(도크가 보드와 겹치지 않으면 보드 전체, 도크
  //  아래의 여백은 맞출 수 없는 띠라 같이 빠진다). 영역이 위쪽으로 줄 뿐이라 가운데 맞춤 계산은 그대로다.
  //  프롬프트를 접었을 때(.sl-hidden)는 줄이지 않는다 — 오른쪽 아래의 상태 줄 하나만 남아 보드 폭의 한 귀퉁이만 가리는데, 그
  //  높이만큼 전체 폭을 줄이면 잃는 쪽이 더 크다.
  const clearArea = useCallback((): QuickmarkArea | null => {
    const viewport = scrollRef.current?.getBoundingClientRect();
    if (!viewport) return null;
    const dockTop = document.querySelector(".sl-dockbar:not(.sl-hidden) .sl-dock")?.getBoundingClientRect().top;
    // 0 이하(도크가 그려지지 않아 자리가 0 이거나 보드를 다 덮었다)면 줄일 영역이 없다 — 보드 전체에 맞춘다
    const clear = dockTop === undefined ? viewport.height : dockTop - viewport.top;
    return { width: viewport.width, height: clear > 0 ? Math.min(viewport.height, clear) : viewport.height };
  }, []);

  // 맞춤(F)·퀵마크 이동이 함께 쓰는 미끄러짐 — next 로 250ms 미끄러지고(GPU 판도 같은 시간) 카메라 저장을 예약한다.
  const glideTo = useCallback(
    (next: SceneCamera) => {
      cancelSettle(); // 휠 줌 뒤의 쉼 정리는 이 맞춤의 범위로 다시 판정한다
      // 가운데 버튼으로 끄는 도중이면 지금 보이는 자리를 먼저 전환 없이 접고 그 스타일을 확정한 뒤 미끄러진다 — 밀어 둔 translate 를
      //  지운 채 미끄러지면 끌기 시작 자리로 튀었다가 맞춤 자리로 갔다. CSS 전환은 마지막으로 확정된 스타일에서 출발하므로 접은 뒤
      //  계산된 값을 한 번 읽어 확정해야 그 자리가 출발점이 된다(Codex 묶음 리뷰 P2 두 번, 2026-11-10)
      if (slidingRef.current) {
        const canvas = canvasRef.current;
        if (canvas) canvas.style.transition = "";
        applyTransform();
        if (canvas) void getComputedStyle(canvas).transform;
      }
      const from = getDisplayCamera();
      replaceCamera(next);

      if (sharedRef.current?.()) {
        if (canvasRef.current) canvasRef.current.style.transition = "";
        const glide = { from, to: next, start: performance.now(), raf: 0 };
        glideRef.current = glide; displayRef.current = from;
        const step = () => {
          if (glideRef.current !== glide) return;
          const k = Math.max(0, Math.min(1, (performance.now() - glide.start) / FRAME_TRANSITION_MS));
          const e = k * k * (3 - 2 * k);
          displayRef.current = { x: from.x + (next.x - from.x) * e, y: from.y + (next.y - from.y) * e, z: from.z + (next.z - from.z) * e };
          if (k === 1) { glideRef.current = null; displayRef.current = null; }
          applyTransform();
          if (k < 1) glide.raf = requestAnimationFrame(step);
        };
        applyTransform(); glide.raf = requestAnimationFrame(step); markCameraDirty();
        return;
      }

      const canvas = canvasRef.current;
      if (canvas) {
        // 점 격자는 따라 미끄러지지 않고 끝 위치로 바로 간다 — 한 칸 안에서만 미는 층이라 전환이 엉뚱한 쪽으로 돈다.
        canvas.style.transition = `transform ${FRAME_TRANSITION_MS / 1000}s ease`;
        if (transitionTimerRef.current) clearTimeout(transitionTimerRef.current);
        transitionTimerRef.current = window.setTimeout(() => {
          transitionTimerRef.current = undefined;
          if (canvasRef.current) canvasRef.current.style.transition = "";
        }, FRAME_TRANSITION_CLEAR_MS);
      }

      cameraTransitionRef.current = FRAME_TRANSITION_MS; // GPU 판도 같은 시간 동안 미끄러진다
      applyTransform();
      cameraTransitionRef.current = 0;
      markCameraDirty();
    },
    [applyTransform, cancelSettle, getDisplayCamera, markCameraDirty, replaceCamera],
  );

  const frameRects = useCallback(
    (rects: readonly SceneWorldRect[], maxZoom: number) => {
      const area = clearArea();
      if (!area) return;
      const next = frameSceneRects(rects, area, maxZoom);
      if (next) glideTo(next);
    },
    [clearArea, glideTo],
  );

  // 퀵마크 — 지금 화면(도크 뺀 영역 가운데의 월드 좌표·배율) / 그 화면으로 미끄러지기. 영역을 못 재면 null·"none", 이미 그 화면이면 "same".
  const getQuickmarkCenter = useCallback((): QuickmarkCenter | null => {
    const area = clearArea();
    return area && area.width > 0 && area.height > 0 ? centerOf(getCamera(), area) : null;
  }, [clearArea, getCamera]);
  const jumpToCenter = useCallback((center: QuickmarkCenter): "moved" | "same" | "none" => {
    const area = clearArea();
    if (!area || area.width <= 0 || area.height <= 0) return "none";
    const next = cameraAt(center, area, clampSceneZoom);
    if (sameCamera(next, getCamera())) return "same";
    glideTo(next);
    return "moved";
  }, [clearArea, getCamera, glideTo]);
  const isPanning = useCallback(() => panningRef.current, []);

  // 툴바 −/+ — 휠 줌과 같은 한 단계(×1.1) 규칙을 화면 중앙 기준으로 적용.
  const stepZoom = useCallback(
    (dir: 1 | -1) => {
      const viewport = scrollRef.current?.getBoundingClientRect();
      if (!viewport) return;
      const current = sharedRef.current?.() ? getDisplayCamera() : getCamera();
      const next = zoomSceneCameraAt(
        current,
        viewport.width / 2,
        viewport.height / 2,
        dir > 0 ? -1 : 1, // deltaY<0 = 확대
      );
      if (next.z === current.z) return;
      cancelSettle(); // 새 조작 — 지난 휠 줌의 쉼 정리를 거둔다(이 줌이 필요하면 다시 건다)
      replaceCamera(next);
      applyTransform();
      markCameraDirty();
    },
    [applyTransform, cancelSettle, getCamera, getDisplayCamera, markCameraDirty, replaceCamera],
  );

  const beginPan = useCallback(
    (event: ScenePanStartEvent, beginDrag: BeginSceneDrag, settleDrag?: () => void, leftButton = false) => {
      if (event.button !== 1 && !(leftButton && event.button === 0)) return false;
      event.preventDefault();
      cancelSettle(); // 누르는 순간 — 휠 줌 뒤의 쉼 정리가 끄는 중에 판을 다시 그리지 않게(손 뗄 때의 정리가 맡는다)
      const startX = event.clientX;
      const startY = event.clientY;
      let lastX = startX;
      let lastY = startY;
      let moved = false; // 정지 휠 클릭은 카드 정보(auxclick)다 — 실제로 끌었을 때만 놓는 순간의 auxclick 을 삼킨다
      const move = (moveEvent: MouseEvent) => {
        if (!moved && Math.abs(moveEvent.clientX - startX) + Math.abs(moveEvent.clientY - startY) > 3) {
          moved = true;
          // 끄는 표시(보드 위 덮개 — scene.css)는 실제로 움직였을 때만 — 누를 때 붙이면 덮개가 정지 휠 클릭(카드 정보)을 가로챈다(계보 보드와 같다).
          //  클래스가 아니라 속성이다 — 보드의 className 은 React 가 그려서(가위 Y·연결선) 끄는 도중 바뀌면 손으로 붙인 클래스가 지워졌다(Codex 리뷰 P2)
          scrollRef.current?.setAttribute("data-panning", "");
        }
        // 지난 걸음에서 움직인 만큼만 지금 카메라에 더한다 — 끄는 도중 다른 길(보드 스크롤 접기·휠 줌·화면 맞춤)이 바꾼 카메라를
        //  덮지 않게. 시작 카메라 + 끈 거리로 다시 셈하면 그 변화만큼 화면이 되튀었다(Codex 묶음 리뷰 P2·P3, 2026-11-10).
        const dx = moveEvent.clientX - lastX;
        const dy = moveEvent.clientY - lastY;
        const next = panSceneCamera(sharedRef.current?.() ? getDisplayCamera() : getCamera(), dx, dy);
        lastX = moveEvent.clientX;
        lastY = moveEvent.clientY;
        if (sharedRef.current?.()) replaceCamera(next);
        else panRef.current = { x: next.x, y: next.y };
        slidePan();
        if (dx || dy) markCameraDirty(); // 표시만 — 팬 중이라 타이머는 놓을 때 건다
      };
      const finish = () => {
        scrollRef.current?.removeAttribute("data-panning");
        panEndRef.current = true; // 끄는 동안 건너뛴 확정을 정리 — 새로 그릴 것이 없으면 그대로 둔다
        applyTransform(); // 밀어 둔 화면을 transform 으로 접는다
        panningRef.current = false;
        panSettleRef.current = null;
        if (pendingCameraRef.current) armCameraSave(); // 움직였거나 앞 조작의 대기가 있으면 — 놓은 뒤 유휴 시간에 한 번
      };
      // 놓는 순간(up)에만 삼킨다 — 놓친 끌기를 다음 누름이 정리할 때(onCancel)는 그 놓기의 auxclick 이 이미 지나갔다(Codex 66회차 리뷰)
      beginDrag(move, () => {
        finish();
        if (moved && event.button === 1) swallowPanAuxClick();
      }, finish);
      // 끌기를 연 뒤에 표시한다 — beginDrag 가 놓친 앞 끌기를 끝내며 그 finish 가 팬 표시를 지우므로. 새 조작이 걸린 기록 예약을 미룬다.
      panningRef.current = true;
      panSettleRef.current = settleDrag ?? null;
      if (cameraSaveTimerRef.current !== undefined) clearTimeout(cameraSaveTimerRef.current);
      cameraSaveTimerRef.current = undefined;
      return true;
    },
    [applyTransform, armCameraSave, cancelSettle, getCamera, getDisplayCamera, replaceCamera, markCameraDirty, slidePan],
  );

  useEffect(() => {
    const board = scrollRef.current;
    if (!board) return;
    const onWheel = (event: WheelEvent) => {
      const target = event.target as HTMLElement;
      if (target?.closest?.(WHEEL_OVERLAY_SELECTOR)) return;
      for (
        let node: HTMLElement | null = target;
        node && node !== board;
        node = node.parentElement
      ) {
        const style = getComputedStyle(node);
        const scrollY =
          (style.overflowY === "auto" || style.overflowY === "scroll") &&
          node.scrollHeight > node.clientHeight;
        const scrollX =
          (style.overflowX === "auto" || style.overflowX === "scroll") &&
          node.scrollWidth > node.clientWidth;
        if (scrollY || scrollX) return;
      }

      event.preventDefault();
      const viewport = board.getBoundingClientRect();
      const current = sharedRef.current?.() ? getDisplayCamera() : getCamera();
      const next = zoomSceneCameraAt(
        current,
        event.clientX - viewport.left,
        event.clientY - viewport.top,
        event.deltaY,
      );
      if (next.z === current.z) return;
      replaceCamera(next);
      applyTransform();
      markCameraDirty();
    };
    board.addEventListener("wheel", onWheel, { passive: false });
    return () => board.removeEventListener("wheel", onWheel);
  }, [applyTransform, getCamera, getDisplayCamera, markCameraDirty, replaceCamera]);

  // 보드는 overflow:hidden 이라 손으로는 안 굴러가지만 브라우저는 초점·캐럿을 보이려고 스스로 스크롤한다(화면 아래쪽 글 카드에서 줄을 칠 때 등).
  //  toCanvas 는 그 스크롤을 빼지 않아 붙여넣기·새 노드가 그만큼 위에 놓였다(2026-11-10 격리 실측 121px). 스크롤 양을 팬으로 옮기고 0 으로 되돌린다 —
  //  보이는 자리는 브라우저가 옮긴 그대로(캐럿이 보인다)이고 좌표는 늘 맞다. 기록은 휠처럼 유휴 뒤 한 번.
  useEffect(() => {
    const board = scrollRef.current;
    if (!board) return;
    const onScroll = () => {
      const dx = board.scrollLeft;
      const dy = board.scrollTop;
      if (!dx && !dy) return;
      board.scrollLeft = 0;
      board.scrollTop = 0;
      if (sharedRef.current?.()) { const shown = getDisplayCamera(); replaceCamera({ ...shown, x: shown.x - dx, y: shown.y - dy }); }
      else panRef.current = { x: panRef.current.x - dx, y: panRef.current.y - dy };
      applyTransform();
      markCameraDirty();
    };
    board.addEventListener("scroll", onScroll);
    return () => board.removeEventListener("scroll", onScroll);
  }, [applyTransform, getDisplayCamera, replaceCamera, markCameraDirty]);

  // 수명 — 비활성이면 타이머·표시·접수가 아무것도 하지 않는다. StrictMode 의 설정→정리→재설정에서 다시 켜진다.
  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
      if (cameraSaveTimerRef.current !== undefined) clearTimeout(cameraSaveTimerRef.current);
      cameraSaveTimerRef.current = undefined;
      pendingCameraRef.current = null;
    };
  }, []);
  // 씬이 바뀔 때·언마운트 때의 떠남 — 레이아웃 정리라 아래 passive 씬 바뀜 effect(새 카메라 설치)·SceneBoard 의 끌기 버리기·끌기 세션 dispose
  //  (모두 passive)보다 먼저, 옛 owner·옛 refs·살아 있는 팬으로 돈다. unmounted 표시는 하지 않는다(위 수명 effect 가 맡는다).
  useLayoutEffect(() => () => {
    leaveCamera();
  }, [sceneId, leaveCamera]);
  // 숨김·페이지 떠남(최선 — 문서 반영만). blur 는 기록 신호가 아니다(팬의 blur 종료는 finish → 유휴 타이머).
  useEffect(() => {
    const hide = () => {
      leaveCamera();
    };
    const visibility = () => {
      if (document.visibilityState === "hidden") hide();
    };
    window.addEventListener("pagehide", hide);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      window.removeEventListener("pagehide", hide);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [leaveCamera]);

  useEffect(() => {
    // 옛 씬의 대기·팬 상태는 위 레이아웃 정리가 이미 넘겼다 — 그 사이(그림 뒤 이 effect 전)에 남은 표시는 옛 대상의 것이라 버린다
    if (cameraSaveTimerRef.current !== undefined) clearTimeout(cameraSaveTimerRef.current);
    cameraSaveTimerRef.current = undefined;
    pendingCameraRef.current = null;
    panningRef.current = false;
    panSettleRef.current = null;
    replaceCamera(normalizedCamera(incomingCameraRef.current));
    ownerRef.current = cameraOwnerSourceRef.current ? cameraOwnerSourceRef.current.current : (sceneId as unknown as O); // 단독 사용 = 씬 ID
    // 씬이 바뀌면 옛 씬의 범위를 버린다 — 카메라가 같은 씬끼리 바꿔도 새로 재서 확정한다(끄는 동안 건너뛴 낡은 확정값이 남지 않게)
    viewRectRef.current = null;
    liveViewRef.current = null;
    panEndRef.current = false;
    cancelSettle();
    // 씬이 바뀌면 작은 조각 표시는 새 씬의 배율로 바로 정한다(다시 보이기 예약을 남기지 않는다)
    if (lodShowTimerRef.current !== undefined) clearTimeout(lodShowTimerRef.current);
    lodShowTimerRef.current = undefined;
    scrollRef.current?.removeAttribute("data-lod-low");
    applyTransform();
    // 다른 페이지 퀵마크(SceneBoard)가 이 씬을 연 것이면 들어온 카메라 대신 그 화면 — 새 owner 를 설치한 뒤라 기록도 이 씬으로 간다.
    //  요청은 다음 작업에서 지운다: StrictMode 는 같은 커밋에서 이 효과를 한 번 더 돌리는데, 그때도 같은 화면을 다시 설치해야 한다(Codex 4차).
    const source = pageJumpSourceRef.current;
    const jump = source?.current;
    if (source && jump) {
      if (jump.sceneId !== sceneId) source.current = null; // 다른 씬이 열렸다 — 그 요청은 끝났다
      else {
        const install = (frames: number) => {
          pageJumpWaitRef.current = null;
          if (source.current !== jump) return;
          if (pageJumpValidRef.current && !pageJumpValidRef.current(jump)) { source.current = null; return; }
          const area = clearArea();
          if (!area || area.width <= 0 || area.height <= 0) {
            // 보드 크기를 아직 못 잰다 — 몇 프레임 기다린다(그사이 화면이 움직이면 markCameraDirty 가 요청을 버린다)
            if (frames < PAGE_JUMP_WAIT_FRAMES) pageJumpWaitRef.current = requestAnimationFrame(() => install(frames + 1));
            else source.current = null;
            return;
          }
          replaceCamera(cameraAt(jump.center, area, clampSceneZoom));
          applyTransform();
          markCameraDirty();
          window.setTimeout(() => { if (source.current === jump) source.current = null; }, 0);
        };
        install(0);
      }
    }
    return () => {
      if (pageJumpWaitRef.current === null) return;
      cancelAnimationFrame(pageJumpWaitRef.current);
      pageJumpWaitRef.current = null;
    };
  }, [sceneId, applyTransform, cancelSettle, replaceCamera, clearArea, markCameraDirty]);

  useEffect(
    () => () => {
      if (cameraSaveTimerRef.current) clearTimeout(cameraSaveTimerRef.current);
      if (transitionTimerRef.current) clearTimeout(transitionTimerRef.current);
      if (cullFrameRef.current !== null) cancelAnimationFrame(cullFrameRef.current);
      if (settleTimerRef.current !== undefined) clearTimeout(settleTimerRef.current);
      if (lodShowTimerRef.current !== undefined) clearTimeout(lodShowTimerRef.current);
      if (rasterTimerRef.current !== undefined) clearTimeout(rasterTimerRef.current);
      rasterTimerRef.current = undefined;
      if (rasterFrameRef.current !== null) {
        // 뗀 표식을 되돌린다 — StrictMode 의 정리→재설정처럼 층이 남는 경우 'auto' 로 남지 않게
        cancelAnimationFrame(rasterFrameRef.current);
        rasterFrameRef.current = null;
        if (canvasRef.current) canvasRef.current.style.willChange = "";
      }
    },
    [],
  );

  // 기기 배율이 바뀌면(다른 배율 모니터로 창을 옮김) 카메라 값은 그대로라도 알린다 — GPU 판의 해상도·배율 상한·굽기 단계가 따라온다.
  //  transitionMs = -1 은 '움직임 아님'(받는 쪽이 조작 시각을 갱신하지 않는다). 듣는 쪽이 있을 때만 배율을 듣는다 — 표식 끔에서 듣기를 늘리지 않게.
  const dprOffRef = useRef<(() => void) | null>(null);
  const cameraSource = useMemo(
    () => ({
      subscribe: (listener: (transitionMs: number) => void) => {
        cameraListenersRef.current.add(listener);
        if (!dprOffRef.current) dprOffRef.current = subscribeDevicePixelRatio(() => notifyCamera(-1, true));
        return () => {
          cameraListenersRef.current.delete(listener);
          if (!cameraListenersRef.current.size) {
            dprOffRef.current?.();
            dprOffRef.current = null;
          }
        };
      },
      getSnapshot: getDisplayCamera,
    }),
    [getDisplayCamera, notifyCamera],
  );

  return {
    scrollRef,
    canvasRef,
    gridRef,
    zoomRef,
    panRef,
    minimapUpdateRef,
    viewRect,
    liveView,
    cameraSource,
    contentOffset,
    commitLiveView,
    cancelSettle,
    getCamera,
    toCanvas,
    toMoveCanvas,
    navigateTo,
    frameRects,
    stepZoom,
    beginPan,
    leaveCamera,
    getQuickmarkCenter,
    jumpToCenter,
    isPanning,
  };
}
