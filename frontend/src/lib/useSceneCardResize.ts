import { useCallback, useRef } from "react";
import type { MouseEvent as ReactMouseEvent, MutableRefObject } from "react";
import type { CanvasCardResizeHandle, CanvasGestures } from "../features/canvas/api";
import { resizeSceneCard } from "./sceneInteractions";
import type { SceneCard } from "./scenes";
import type { BeginSceneDrag } from "./useSceneDragSession";
import { MEMO_MIN_SIZE, MEMO_SIZE } from "./sceneMemo";
import { PAGE_MIN_SIZE, normalizePageCard } from "./scenePages";

interface UseSceneCardResizeOptions {
  toCanvas?: (x: number, y: number) => { x: number; y: number };
  onStart?: (id: string) => void;
  cardsRef: { readonly current: SceneCard[] };
  zoomRef: MutableRefObject<number>;
  gestures: CanvasGestures;
  onEnd: () => void;
  beginDrag: BeginSceneDrag;
  /** 누르고 있는 동안 되돌리기·묶기·정렬을 받지 않게 한다(카드·그룹 끌기와 같다 — SceneBoard 의 holdMove). */
  hold: () => void;
  defaultSize: { w: number; h: number };
  minSize: { w: number; h: number };
  cardSize?: (card: SceneCard) => { w: number; h: number };
  /** 카드가 줌 말고도 더 커 보이는 배율(스포트라이트 등) — 손잡이가 마우스를 따라가게 크기 계산에 곱한다. */
  visualScale?: (cardId: string) => number;
}

/** 카드 우하단 핸들의 좌표 계산·드래그 수명주기를 관리한다. */
export function useSceneCardResize(options: UseSceneCardResizeOptions) {
  const optionsRef = useRef(options);
  optionsRef.current = options;

  return useCallback((event: ReactMouseEvent, cardId: string) => {
    event.stopPropagation();
    event.preventDefault();
    const current = optionsRef.current;
    const card = current.cardsRef.current.find((item) => item.id === cardId);
    if (!card) return;

    // 생성 카드도 보이는 크기에서 시작 — 보기 창 Layout · Card size 를 따르면 저장된 w·h 와 다르다(Jay 12-10)
    const sizeOf = (item: SceneCard) => item.kind === "page" ? { w: normalizePageCard(item).w!, h: normalizePageCard(item).h! } : item.kind === "memo" ? optionsRef.current.cardSize?.(item) ?? { w: item.w ?? MEMO_SIZE, h: item.h ?? MEMO_SIZE } : item.kind === "generation" && optionsRef.current.cardSize ? optionsRef.current.cardSize(item) : ({
      w: item.w ?? optionsRef.current.defaultSize.w,
      h: item.h ?? optionsRef.current.defaultSize.h,
    });
    let startSize = sizeOf(card);
    const start = { x: event.clientX, y: event.clientY };
    const startPoint = current.toCanvas?.(start.x, start.y);
    let lastMove: MouseEvent | null = null;
    let resized = false;
    let handle: CanvasCardResizeHandle;

    const move = (moveEvent: MouseEvent) => {
      const latest = optionsRef.current;
      lastMove = moveEvent;
      const point = latest.toCanvas?.(moveEvent.clientX, moveEvent.clientY);
      const result = resizeSceneCard({
        cards: latest.cardsRef.current,
        cardId,
        startSize,
        clientDelta: {
          x: point && startPoint ? point.x - startPoint.x : moveEvent.clientX - start.x,
          y: point && startPoint ? point.y - startPoint.y : moveEvent.clientY - start.y,
        },
        zoom: (point ? 1 : latest.zoomRef.current) * (latest.visualScale?.(cardId) ?? 1),
        minSize: card.kind === "page" ? PAGE_MIN_SIZE : card.kind === "memo" ? MEMO_MIN_SIZE : latest.minSize,
      });
      if (!result.changed) return;
      resized = true;
      handle.preview(result.size);
    };

    const commit = () => {
      handle.finish();
      optionsRef.current.onEnd();
    };

    current.beginDrag(move, () => { if (current.toCanvas && lastMove) move(lastMove); commit(); }, commit, () => {
      const latest = optionsRef.current;
      if (!resized) {
        const fresh = latest.cardsRef.current.find((item) => item.id === cardId);
        if (fresh) startSize = sizeOf(fresh);
      }
      handle.rebase();
    }, () => {
      handle.cancel();
      optionsRef.current.onEnd();
    });
    // 앞 끌기를 beginDrag가 확정한 뒤, 이 문서와 대상에 묶인 손잡이를 연다.
    handle = current.gestures.beginCardResize(cardId);
    current.onStart?.(cardId);
    current.hold();
  }, []);
}
