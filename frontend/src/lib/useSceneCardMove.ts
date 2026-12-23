import { captureMoveViewport, type MovePreview } from "../features/canvas/api";
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { immovableSceneCardIds } from "./sceneGroupSelection";
import type { Dispatch, MouseEvent as ReactMouseEvent, MutableRefObject, SetStateAction } from "react";
import type { CanvasGestures, CanvasMoveHandle } from "../features/canvas/api";
import { snapSceneGrid, updateSceneEjectedCards } from "./sceneInteractions";
import { ackDone } from "./sceneRecentDoneStore";
import {
  variantIds,
  type SceneCard,
  type SceneGroup,
} from "./scenes";
import type { BeginSceneDrag } from "./useSceneDragSession";
import type { SceneContentOffset } from "./sceneViewport";
import { flashMsg } from "./flash";
import { nativeDragTraceEnabled, traceNativeDragEdge, traceNativeDragSegment } from "./assetsApi";

let resultNativeDragActive = false;
export const isResultNativeDragActive = () => resultNativeDragActive;

interface GroupFrame {
  id: string;
  frame: { x: number; y: number; w: number; h: number };
}

// 마지막으로 눌린 포인터의 번호 — 끄는 동안 그 포인터를 보드에 쥐여 줄 때 쓴다. 끌기는 mousedown 으로 시작해 번호를 모른다
//  (마우스는 늘 같은 번호지만 펜은 누를 때마다 다르다). 눌린 적이 없으면(null) 쥐지 않는다.
let pressedPointerId: number | null = null;
if (typeof window !== "undefined") {
  window.addEventListener("pointerdown", (event) => { pressedPointerId = event.pointerId; }, true);
}

// 지금 포인터를 쥐고 있는 보드 — 끌기는 한 번에 하나라 하나만 둔다.
let heldPointer: { board: HTMLElement; pointerId: number } | null = null;

/**
 * 카드·그룹을 끄는 동안 그 포인터를 보드가 쥔다(포인터 캡처). 끌기가 끝나면 releaseSceneDragPointer 로 놓는다.
 *
 * 전엔 `.scene-board.dragging .scene-card { pointer-events: none }` 한 줄이 끄는 동안 카드를 마우스에서 떼어 놓았다 — 겹친 뒤 카드가
 * hover 를 받아 포트·강조가 끄는 카드 위로 튀어나오지 않게(2026-07-24). 그 줄은 끌기의 시작과 끝마다 카드와 그 안의 요소 6천여
 * 개의 스타일을 다시 계산했다(pointer-events 는 자식으로 내려간다 — 2026-10-11 격리 실측: 시작·끝에 각 40~55ms).
 * 쥐고 있는 동안 브라우저는 마우스 밑을 찾지 않고 hover·mouseenter·mouseup 을 전부 쥔 요소(보드)로 보낸다 — 스타일은 하나도 안 바뀐다.
 */
export function holdSceneDragPointer(board: HTMLElement | null): void {
  const pointerId = pressedPointerId;
  if (!board || pointerId === null) return;
  heldPointer = { board, pointerId };
  try {
    board.setPointerCapture?.(pointerId);
  } catch {
    // 그 포인터가 이미 떼어졌다 — 쥐지 않고 간다
  }
}

/**
 * 쥔 포인터를 놓는다 — 끌기가 **어느 길로 끝나든** 부른다: 놓기(어느 단추의 mouseup 이든)·창을 떠남·놓친 mouseup·다음 끌기·
 * 씬 전환(SceneBoard)·화면이 내려감. 쥔 것이 없으면 아무 일도 없다.
 * 브라우저가 스스로 놓는 것은 단추를 **전부** 뗐을 때뿐이다 — 왼쪽으로 끄는 중에 오른쪽 단추를 눌렀다 놓으면 끌기는 그 mouseup 으로
 * 끝나는데 캡처는 왼쪽을 뗄 때까지 남았고, 씬 전환·화면 내려감은 끌기를 콜백 없이 버려서 놓지 않았다(Codex 리뷰 P3).
 */
export function releaseSceneDragPointer(): void {
  if (!heldPointer) return;
  const { board, pointerId } = heldPointer;
  heldPointer = null;
  try {
    board.releasePointerCapture?.(pointerId);
  } catch {
    // 이미 놓였다
  }
}

/**
 * 끌어 놓은 직후의 click 한 번을 삼킨다 — 옛 규칙이 덤으로 하던 일이다. 브라우저는 누른 요소와 뗀 요소가 같으면 click 을 보내는데
 * 끄는 카드는 마우스를 따라와 늘 같다: 리스트의 행을 잡고 끌면 놓는 순간 그 행의 선택이 뒤집힌다(옛 규칙에서는 뗀 요소가 카드 밑의
 * 것이라 click 이 카드로 가지 않았다). click 은 mouseup 과 같은 작업 안에서 오므로, 오지 않았으면 다음 작업에서 거둔다.
 * **삼키는 것은 그 놓기에 딸린 한 번이다** — 삼켰으면 바로 거두고, 새 누름(mousedown)이 시작돼도 거둔다(그 뒤의 click 은 놓기의 것이
 * 아니다). 타이머만 믿으면 그것이 돌기 전에 온 클릭이 전부 삼켜진다: 입력은 타이머보다 먼저 처리돼, 놓은 직후 화면을 다시 그리느라
 * 바쁜 사이(카드가 많은 씬)에 누른 것이 통째로 사라졌다(2026-10-12 격리 실측: 놓자마자 누른 씬 탭 세 번이 전부 안 먹음 20/20).
 * Esc 로 끌기를 버렸을 때(discarded)는 손이 아직 눌려 있다 — 그 놓기의 click 은 뒤에 온다: 손을 떼는 mouseup 부터 평소처럼 한 작업만 기다린다.
 * 창을 떠나면(blur) 거둔다 — 밖에서 떼어 click 이 안 오면 억제가 남아 뒤의 클릭을 먹는다. 키보드로 누른 단추의 click(detail 0 — Enter·Space)은
 * 놓기의 것이 아니니 삼키지 않는다(Codex 코드 리뷰 P3).
 */
function swallowDropClick(discarded = false, type: "click" | "auxclick" = "click"): void {
  const stop = () => {
    window.removeEventListener(type, swallow, true);
    window.removeEventListener("mousedown", stop, true);
    window.removeEventListener("mouseup", arm, true);
    window.removeEventListener("blur", stop);
  };
  const swallow = (event: Event) => {
    if ((event as MouseEvent).detail === 0) return;
    event.stopPropagation();
    event.preventDefault();
    stop();
  };
  const arm = () => window.setTimeout(stop, 0);
  window.addEventListener(type, swallow, true);
  window.addEventListener("mousedown", stop, true);
  if (discarded) {
    window.addEventListener("mouseup", arm, true);
    window.addEventListener("blur", stop);
  } else {
    arm();
  }
}

/** 휠 버튼으로 판을 끌다 놓은 뒤의 auxclick 한 번을 삼킨다 — 출발한 카드 위에서 놓으면 그 카드의 정보 창이 떴다(66회차 실측). 끌기 끝(mouseup)에서 부른다. */
export function swallowPanAuxClick(): void {
  swallowDropClick(false, "auxclick");
}

/** 카드·그룹 끌기의 끝에서 부른다 — 쥔 포인터를 놓고, 실제로 끌다가 손을 떼어 끝난 것이면 뒤따르는 click 을 삼킨다(Esc 로 버린 끌기도). */
export function endSceneDragPointer(droppedAfterMove: boolean, discarded = false): void {
  releaseSceneDragPointer();
  if (droppedAfterMove) swallowDropClick(discarded);
}

/** 보드를 통째로 끄는 동안(아래 '빠른 길') SceneBoard 가 쥐는 손잡이 — 끌기가 끝나면 비운다. */
export interface SceneLayerMove {
  /** 캔버스 층에만 밀어 둔 이동량을 좌표(ref·상태)에 넣는다. 저장은 하지 않는다 — 부른 쪽이 한다. */
  settle: () => void;
  /** 이동량을 버리고 층을 제자리로 — 씬 전환으로 끌기를 버릴 때. */
  drop: () => void;
}

export interface SceneNativeResultDrag {
  prepare: (cards: SceneCard[]) => { start: () => Promise<void>; cancel: () => void; keepAlive?: () => () => void } | null;
  discard: () => boolean;
  /** GPU visual cleanup runs after the synchronous start request has been sent. */
  finishDiscard?: () => void;
  hint: (ids: string[], active: boolean) => void;
}

export function startSceneResultDrag(native: SceneNativeResultDrag, drag: NonNullable<ReturnType<SceneNativeResultDrag["prepare"]>>, ids: string[]): boolean {
  const tracing = nativeDragTraceEnabled();
  if (tracing) traceNativeDragSegment("discard_begin");
  const discarded = native.discard();
  if (tracing) traceNativeDragSegment("discard_end");
  if (!discarded) return false;
  resultNativeDragActive = true;
  void drag.start().finally(() => {
    resultNativeDragActive = false;
    native.hint([], false);
  });
  native.hint(ids, true);
  native.finishDiscard?.();
  return true;
}

interface UseSceneCardMoveOptions {
  getMovePreview?: () => MovePreview | undefined;
  onMoveStart?: () => boolean;
  contentOffset?: SceneContentOffset;
  nativeResultDrag?: SceneNativeResultDrag;
  canvasRef: { readonly current: HTMLDivElement | null };
  layerMoveRef: MutableRefObject<SceneLayerMove | null>;
  cardsRef: { readonly current: SceneCard[] };
  groupsRef: { readonly current: SceneGroup[] };
  selectedRef: MutableRefObject<Set<string>>;
  selectedGroupIdsRef: MutableRefObject<Set<string>>;
  /** **지금**의 그룹 틀(카드·그룹 ref 에서 계산) — 렌더가 잡아 둔 값이 아니다. 남은 끌기를 끝낸 바로 그 누름(SceneBoard settleDrag)에서는
   *  방금 확정된 카드·그룹이 아직 안 그려져, 렌더의 틀로 재배정하면 옮겨 간 그룹의 옛 자리에 놓은 카드가 그 그룹에 들어간다(Codex 코드 리뷰). */
  groupFrames: () => GroupFrame[];
  zoomRef: MutableRefObject<number>;
  /** 화면 좌표 → 캔버스 좌표(지금의 팬·줌으로). 끈 거리는 캔버스 좌표로 잰다. */
  toCanvas: (clientX: number, clientY: number, cachedRect?: DOMRect) => { x: number; y: number };
  scrollRef: MutableRefObject<HTMLDivElement | null>;
  setSelected: Dispatch<SetStateAction<Set<string>>>;
  setDraggingIds: Dispatch<SetStateAction<readonly string[]>>;
  /** 일부만 끄는 동안 보드가 끄는 카드의 바깥 틀을 translate 로 그릴 수 있게 한다(SceneBoard 의 moveOrigins) — 첫 걸음에 끌기 전
   *  자리 표를 올리고, 끝나면 null. 실제로 그렇게 그릴지는 보드가 정한다(고른 카드 40장 이상·화면 배율 등 — 조건이 안 맞으면 전처럼
   *  left/top 으로 그린다). 좌표는 어느 쪽이든 걸음마다 넣는다. 보드를 통째로 끄는 빠른 길에서는 올리지 않는다(캔버스 층 하나를 민다). */
  setMoveOrigins: (origins: Readonly<Record<string, { x: number; y: number }>> | null) => void;
  setEjectedIds: Dispatch<SetStateAction<Set<string>>>;
  beginDrag: BeginSceneDrag;
  cardSize: (card: SceneCard) => { w: number; h: number };
  collectRecipe: (cardId: string) => Set<string>;
  gestures: CanvasGestures;
  onEnd: () => void;
  ejectSpeed: number;
}

/** 누른 카드가 선택 밖이면 그 한 장만 — GPU 후보 판정과 실제 끌기가 같이 쓴다. */
export function sceneCardMoveTargets(cardId: string, selected: ReadonlySet<string>, locked: ReadonlySet<string>, movingMembers: Iterable<string> = []): string[] {
  return (selected.has(cardId) ? [...new Set([...selected, ...movingMembers])] : [cardId]).filter(id => !locked.has(id));
}

/** 카드 클릭 선택과 단일·복수 카드 이동 수명주기를 관리한다. */
export function useSceneCardMove(options: UseSceneCardMoveOptions) {
  const optionsRef = useRef(options);
  optionsRef.current = options;
  // 보드를 통째로 끄는 빠른 길(아래)의 층 맞춤 — 다시 그릴 때마다(커밋 직후, 화면에 칠하기 전) 캔버스 층의 translate 를 '보여야 할
  //  이동량 − 지금 좌표에 들어 있는 이동량'으로 맞춘다. 좌표가 어느 길로 바뀌든(놓기·단축키 앞·저장 앞의 확정) 같은 프레임에 층이
  //  따라와 깜박이지 않는다.
  const layerSyncRef = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    layerSyncRef.current?.();
  });
  // 끄는 중에 화면이 내려가면 끌기 세션은 콜백 없이 버려진다 — 쥔 포인터는 여기서 놓는다(그룹 끌기의 것도 같은 하나다)
  useEffect(() => releaseSceneDragPointer, []);

  return useCallback((event: ReactMouseEvent, cardId: string) => {
    const current = optionsRef.current;
    const cardsById = new Map(
      current.cardsRef.current.map((card) => [card.id, card] as const),
    );
    const clickedCard = cardsById.get(cardId);
    const locked = immovableSceneCardIds(current.cardsRef.current, current.groupsRef.current);
    if (!clickedCard || locked.has(cardId)) return;
    if (clickedCard.kind === "generation" || clickedCard.kind === "comfy" || clickedCard.kind === "kt") {
      ackDone(variantIds(clickedCard));
    }

    const fromRow = !!(event.target as HTMLElement | null)?.closest?.(
      ".scene-listrow, .scene-listthumb",
    );
    const chainSelection = event.shiftKey;
    const accumulate = event.ctrlKey || event.metaKey;
    const start = { x: event.clientX, y: event.clientY };
    let lastMove: MouseEvent | null = null;
    let moved = false;

    const selected = current.selectedRef.current;
    // 함께 끌 그룹 — 선택된 그룹 중 '수동 rect'를 가진 것만이다. 자동 그룹은 프레임을 멤버
    // 카드에서 계산하므로 카드가 움직이면 알아서 따라온다(여기서 건드리면 이중으로 움직인다).
    const movingRects = new Map<string, { x: number; y: number; w: number; h: number }>();
    const pickedGroups = selected.has(cardId)
      ? current.groupsRef.current.filter((group) => !group.locked && current.selectedGroupIdsRef.current.has(group.id))
      : [];
    for (const group of pickedGroups) if (group.rect) movingRects.set(group.id, { ...group.rect });
    // 고른 그룹의 멤버는 선택 여부와 상관없이 같이 옮긴다 — 네모가 없는 자동 그룹도. 프레임은 rect ∪ 멤버 카드라
    // (sceneDerive.groupFrame) 멤버 하나만 제자리에 남아도 프레임이 그쪽으로 늘어나고, 접힌 자동 그룹은 숨은 멤버를
    // 고를 길이 없어 막대가 제자리에 남았다(12-11 Codex 진단).
    const movingMemberIds = pickedGroups.flatMap((group) => group.cardIds);
    const targetIds = sceneCardMoveTargets(cardId, selected, locked, movingMemberIds);
    // 통째로 옮기는 그룹 — 위의 '고른 rect 그룹'에 더해, 여러 장을 끌 때 살아 있는 멤버가 **전부** 끄는 대상에 든 그룹.
    //  그런 그룹은 프레임이 카드와 같이 가는 것이 맞다: rect 를 같이 옮기고, 멤버는 '빠른 이탈'과 놓을 때의 재배정에서 뺀다.
    //  안 그러면 Ctrl+A 로 전부 끌어 놓을 때 ① 카드가 같이 옮겨 온 옆 그룹의 **옛 자리**(시작 때 프레임)에 떨어져 그 그룹으로
    //  넘어가거나(속도와 무관) ② 빠르게 끌면 전부 이탈해, 비게 된 그룹이 지워졌다(2026-10-10 캔버스 실측: 그룹 32 → 31,
    //  되풀이하면 20 → 9. Ctrl+Z 로만 돌아왔다). 헤더를 잡고 그룹을 끄는 길(useSceneGroupMove — 재배정 없음)과 같아진다.
    //  한 장만 끌 때의 편입·이탈은 그대로다.
    const wholeGroupIds = new Set(movingRects.keys());
    const liveTargets = new Set(targetIds.filter((id) => cardsById.has(id)));
    if (liveTargets.size > 1) {
      for (const group of current.groupsRef.current) {
        if (group.locked) continue;
        const live = group.cardIds.filter((id) => cardsById.has(id));
        if (!live.length || !live.every((id) => liveTargets.has(id))) continue;
        wholeGroupIds.add(group.id);
        if (group.rect) {
          movingRects.set(group.id, { ...group.rect });
        }
      }
    }
    const wholeMemberIds = new Set(
      current.groupsRef.current.filter((group) => wholeGroupIds.has(group.id)).flatMap((group) => group.cardIds),
    );
    const origins: Record<string, { x: number; y: number }> = Object.create(null);
    for (const targetId of targetIds) {
      const card = cardsById.get(targetId);
      if (card) origins[targetId] = { x: card.x, y: card.y };
    }
    const anchor = origins[cardId];
    if (!anchor) return;
    let handle: CanvasMoveHandle;
    let preview: MovePreview | undefined;
    const previewMove = (dx: number, dy: number) => handle.preview({
      positions: Object.fromEntries(Object.entries(origins).map(([id, point]) => [id, { x: point.x + dx, y: point.y + dy }])),
      rects: Object.fromEntries([...movingRects].map(([id, rect]) => [id, { ...rect, x: rect.x + dx, y: rect.y + dy }])),
    });
    const snappedMove = (dx: number, dy: number) => {
      const x = snapSceneGrid(anchor.x + dx) - anchor.x;
      const y = snapSceneGrid(anchor.y + dy) - anchor.y;
      const liveAnchor = preview?.getSnapshot()?.positions[cardId] ?? optionsRef.current.cardsRef.current.find((card) => card.id === cardId);
      return { dx: x, dy: y, changed: !liveAnchor || liveAnchor.x !== anchor.x + x || liveAnchor.y !== anchor.y + y };
    };

    // ── 보드를 통째로 끄는 빠른 길 ──
    // 모든 카드가 끄는 대상이고 rect 가 있는 그룹도 전부 같이 가면, 보드 안의 것이 전부 같은 만큼 움직인다. 그때는 걸음마다 카드 N장과
    //  연결선을 다시 그리지 않고 캔버스 층(.scene-canvas — 그룹 틀·카드·연결선이 다 들어 있다)을 CSS translate 로 통째로 민다.
    //  합성만 다시 하면 된다(2026-10-10 격리 실측: 412장을 전부 끌 때 걸음마다 다시 그려 화면 갱신이 초당 약 6번이었다).
    //  좌표(ref·상태)는 놓을 때 한 번 넣는다. translate 는 팬·줌이 쓰는 transform 과 다른 속성이다(useSceneViewport.applyTransform).
    //  끄는 중에 좌표가 필요한 일(단축키·저장 확정)이 생기면 SceneBoard 가 layerMoveRef.settle 로 먼저 넣게 한다.
    //  알고 두는 것: 끄는 중 미니맵은 놓을 때 따라온다 · 끄는 중 줌을 바꾸면 다음 마우스 이동까지 층이 옛 배율만큼 밀려 있다 ·
    //  끄는 중 새로 생긴 카드는 층과 같이 밀려 보이다가 놓을 때 제자리로 간다.
    const canvas = current.canvasRef.current;
    const wholeBoard =
      !!canvas &&
      (!!current.contentOffset || !current.scrollRef.current?.hasAttribute("data-unified-board")) &&
      liveTargets.size > 1 &&
      current.cardsRef.current.every((card) => !!origins[card.id]) &&
      current.groupsRef.current.every((group) => !group.rect || movingRects.has(group.id));
    preview = wholeBoard ? undefined : current.getMovePreview?.();
    const viewport = preview && current.scrollRef.current ? captureMoveViewport(current.scrollRef.current, () => optionsRef.current.zoomRef.current) : undefined;
    // 잡은 자리도 이동용 경계를 재사용한다. 줌이 바뀌어도 누른 순간의 캔버스 좌표를 기준으로 움직인다.
    const startCanvas = current.toCanvas(start.x, start.y, viewport?.read());
    let lastPoint = startCanvas;
    let want = { x: 0, y: 0 }; // 보여야 할 이동량(격자에 맞춘 값)
    let rawWant = { x: 0, y: 0 }; // 그 값을 낳은 마우스 이동량 — 좌표에 넣을 때 그대로 쓴다
    let shown = { x: 0, y: 0 }; // 지금 화면의 좌표(커밋된 상태)에 들어 있는 이동량 — 커밋 때만 다시 읽는다
    let settled = { x: 0, y: 0 }; // 좌표(ref)에 이미 넣은 이동량
    let closing = false; // 손을 뗐다 — 다음 커밋에서 층을 제자리로
    const paintLayer = () => {
      if (!canvas) return;
      canvas.toggleAttribute("data-layer-move", true); // 합성기만으로 밀리게 하는 표시(scene.css) — 끌기가 끝나면 뗀다
      const zoom = optionsRef.current.zoomRef.current;
      const scale = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
      const lagX = want.x - shown.x;
      const lagY = want.y - shown.y;
      if (current.contentOffset) current.contentOffset.set(lagX, lagY);
      else canvas.style.translate = lagX || lagY ? `${lagX * scale}px ${lagY * scale}px` : "";
    };
    const syncLayer = () => {
      // 쥔 카드 하나로 잰다(전부 같은 만큼 간다) — 기준 카드가 사라졌으면(밖에서 지워짐) 남은 카드로. 전엔 기준 카드만 봐서, 그것만
      //  사라지면 남은 카드가 놓을 때까지 끌기 전 자리로 돌아가 보였다(Codex 코드 리뷰).
      const cards = optionsRef.current.cardsRef.current;
      const held = cards.find((card) => card.id === cardId) ?? cards.find((card) => !!origins[card.id]);
      // 쥔 카드가 하나도 안 남았으면(끄는 중 전부 삭제) 맞은 것으로 본다 — 층을 밀린 채로 남기지 않는다
      shown = held ? { x: held.x - origins[held.id].x, y: held.y - origins[held.id].y } : want;
      if (closing) endLayer(); // 놓은 뒤의 첫 커밋 — 좌표가 들어왔다
      else paintLayer();
    };
    const endLayer = () => {
      current.contentOffset?.set(0, 0);
      if (canvas) {
        canvas.style.translate = "";
        canvas.toggleAttribute("data-layer-move", false);
      }
      if (layerSyncRef.current === syncLayer) layerSyncRef.current = null;
    };
    const settleLayerMove = () => {
      // 넣을 것이 없다 — 아직 움직이지 않았거나 이미 넣었다. 좌표를 다시 계산해 덮지 않는다: 움직이지 않았는데 격자 밖 카드가
      //  격자로 끌려가거나, 넣은 뒤 다른 코드가 바꾼 좌표를 놓는 순간 되돌리게 된다(Codex 코드 리뷰).
      if (want.x === settled.x && want.y === settled.y) return;
      settled = want;
      const result = snappedMove(rawWant.x, rawWant.y);
      if (!result.changed) return;
      previewMove(result.dx, result.dy);
    };
    const layerMove: SceneLayerMove = {
      settle: settleLayerMove,
      drop: () => {
        endLayer();
        if (optionsRef.current.layerMoveRef.current === layerMove) optionsRef.current.layerMoveRef.current = null;
      },
    };

    const startFrames = current.groupFrames().map((item) => ({
      id: item.id,
      frame: { ...item.frame },
    }));
    const groupByCard = new Map<string, SceneGroup>();
    for (const group of current.groupsRef.current) {
      for (const memberId of group.cardIds) groupByCard.set(memberId, group);
    }
    const frameByGroup = new Map(startFrames.map((item) => [item.id, item.frame] as const));
    const memberFrames = new Map<string, GroupFrame["frame"]>();
    for (const targetId of targetIds) {
      const group = groupByCard.get(targetId);
      // 프레임이 카드와 같이 움직이는 그룹은 이탈 판정에서 뺀다 — 프레임을 벗어날 수가 없다.
      if (!group || wholeMemberIds.has(targetId)) continue;
      const frame = frameByGroup.get(group.id);
      if (frame) memberFrames.set(targetId, frame);
    }

    let ejected = new Set<string>();
    let velocityWindow = {
      time: performance.now(),
      x: start.x,
      y: start.y,
      speed: 0,
    };
    let relocated = false;
    let resultDrag: ReturnType<NonNullable<UseSceneCardMoveOptions["nativeResultDrag"]>["prepare"]> = null;
    let stopKeepingResultDrag: (() => void) | undefined;
    let exporting = false;
    let edgeTried = false;
    let pointer = start;
    const exportableBody = !!current.nativeResultDrag && targetIds.some(id => {
      const card = cardsById.get(id);
      return !!card && ((card.kind === "generation" || card.kind === "comfy" || card.kind === "kt") && !!card.genId
        || card.kind === "reference" && !!card.refs?.some(ref => ["image", "video", "audio"].includes(ref.type)
          && !!ref.file_path && (ref.source_gen_id || /^https?:\/\//.test(ref.file_path) || /^asset:[^|]+\|.+/.test(ref.file_path))));
    });
    const outside = (point: { x: number; y: number }) => {
      const box = viewport?.read() ?? optionsRef.current.scrollRef.current?.getBoundingClientRect();
      return !!box && (point.x < box.left || point.x > box.right || point.y < box.top || point.y > box.bottom);
    };
    const latestTargetCards = () => {
      const byId = new Map(optionsRef.current.cardsRef.current.map(card => [card.id, card]));
      return targetIds.flatMap(id => {
        const card = liveTargets.has(id) ? byId.get(id) : undefined;
        return card ? [card] : [];
      });
    };
    const beginMove = () => {
      if (moved) return true;
      const latest = optionsRef.current;
      if (latest.onMoveStart?.() === false) return false;
      resultDrag = latest.nativeResultDrag?.prepare(latestTargetCards()) ?? null;
      stopKeepingResultDrag = resultDrag?.keepAlive?.();
      latest.setDraggingIds(targetIds);
      if (!wholeBoard) latest.setMoveOrigins(origins);
      holdSceneDragPointer(latest.scrollRef.current);
      moved = true;
      latest.scrollRef.current?.classList.add("dragging");
      return true;
    };
    let finishExportDiscard: (() => void) | null = null;
    const rawMove = (event: MouseEvent) => {
      const tracing = nativeDragTraceEnabled();
      const edgeAt = tracing ? performance.now() : 0;
      pointer = { x: event.clientX, y: event.clientY };
      if (exporting || edgeTried || !exportableBody) return;
      const boundaryAt = tracing ? performance.now() : 0;
      const beyond = outside(pointer);
      const boundaryDone = tracing ? performance.now() : 0;
      if (!beyond || Math.hypot(pointer.x - start.x, pointer.y - start.y) < 4) return;
      const finishTrace = tracing ? traceNativeDragEdge(edgeAt, targetIds.length, event.timeStamp) : undefined;
      try {
        if (tracing) {
          traceNativeDragSegment("boundary_begin", boundaryAt);
          traceNativeDragSegment("boundary_end", boundaryDone);
          traceNativeDragSegment("reprepare_begin");
        }
        const began = beginMove();
        const native = optionsRef.current.nativeResultDrag;
        if (began) {
          edgeTried = true;
          if (!resultDrag) resultDrag = native?.prepare(latestTargetCards()) ?? null;
        }
        if (tracing) traceNativeDragSegment("reprepare_end");
        if (!began) return;
        if (!resultDrag || !native) { flashMsg("내보낼 파일을 아직 불러오지 못했습니다. 잠시 후 다시 끌어 주세요."); return; }
        exporting = true;
        if (!startSceneResultDrag(native, resultDrag, targetIds)) exporting = false;
      } finally {
        finishTrace?.();
        // Session ownership/listeners are already released by discard. Repaint/rollback
        // can now run without delaying the synchronous fetch in drag.start().
        const finish = finishExportDiscard;
        finishExportDiscard = null;
        finish?.();
      }
    };

    const move = (moveEvent: MouseEvent) => {
      if (exporting) return;
      if (!moved && Math.hypot(moveEvent.clientX - start.x, moveEvent.clientY - start.y) < 4) {
        return;
      }
      const latest = optionsRef.current;
      if (!beginMove()) return;

      const now = performance.now();
      const elapsed = now - velocityWindow.time;
      if (elapsed >= 30) {
        velocityWindow = {
          time: now,
          x: moveEvent.clientX,
          y: moveEvent.clientY,
          speed:
            Math.hypot(
              moveEvent.clientX - velocityWindow.x,
              moveEvent.clientY - velocityWindow.y,
            ) / elapsed,
        };
      }

      const point = latest.toCanvas(moveEvent.clientX, moveEvent.clientY, viewport?.read());
      lastMove = moveEvent; lastPoint = point;
      const dragged = { x: point.x - startCanvas.x, y: point.y - startCanvas.y };
      if (wholeBoard) {
        rawWant = dragged;
        const next = {
          x: snapSceneGrid(anchor.x + rawWant.x) - anchor.x,
          y: snapSceneGrid(anchor.y + rawWant.y) - anchor.y,
        };
        if (next.x === want.x && next.y === want.y) return;
        want = next; // 시작 자리로 되돌아온 0 도 그대로 반영한다
        relocated = true;
        paintLayer();
        return;
      }
      const result = snappedMove(dragged.x, dragged.y);
      if (!result.changed) {
        if (preview && !preview.getSnapshot()) previewMove(result.dx, result.dy);
        return;
      }

      relocated = true;
      if (!preview) previewMove(result.dx, result.dy);

      if (memberFrames.size) {
        const movedById = new Map(latest.cardsRef.current.map((card) => [card.id, card] as const));
        const centers = new Map<string, { x: number; y: number }>();
        for (const memberId of memberFrames.keys()) {
          const card = movedById.get(memberId);
          if (!card) continue;
          const size = latest.cardSize(card);
          centers.set(memberId, {
            x: (preview ? origins[memberId].x + result.dx : card.x) + size.w / 2,
            y: (preview ? origins[memberId].y + result.dy : card.y) + size.h / 2,
          });
        }
        const ejection = updateSceneEjectedCards(
          ejected,
          memberFrames,
          centers,
          velocityWindow.speed,
          latest.ejectSpeed,
        );
        ejected = ejection.ejected;
        if (ejection.changed && !preview) latest.setEjectedIds(new Set(ejected));
      }
      if (preview) handle.preview({
        positions: Object.fromEntries(Object.entries(origins).map(([id, point]) => [id, { x: point.x + result.dx, y: point.y + result.dy }])),
        rects: Object.fromEntries([...movingRects].map(([id, rect]) => [id, { ...rect, x: rect.x + result.dx, y: rect.y + result.dy }])),
        ejected,
      });
    };

    const previewLayer: SceneLayerMove = { settle: () => handle.materialize?.(), drop: () => preview?.clear() };
    const commitMovedCards = () => {
      if (wholeBoard) settleLayerMove(); // 층에만 있던 이동량을 좌표에 넣고 나서 확정한다
      handle.finish({ startFrames, ejected });
    };

    const cleanupDrag = (dropped: boolean, discarded = false, pointerEnded = false) => {
      if (!exporting) { resultDrag?.cancel(); optionsRef.current.nativeResultDrag?.hint([], false); }
      const latest = optionsRef.current;
      latest.scrollRef.current?.classList.remove("dragging");
      if (!pointerEnded) endSceneDragPointer((dropped || discarded) && moved, discarded);
      latest.setDraggingIds([]);
      latest.setMoveOrigins(null); // 놓을 때의 좌표 확정과 같은 커밋에서 바깥 틀이 left/top 으로 돌아온다
      if (ejected.size && !preview) latest.setEjectedIds(new Set());
      if (latest.layerMoveRef.current === previewLayer) latest.layerMoveRef.current = null;
      if (wholeBoard) {
        closing = true;
        if (latest.layerMoveRef.current === layerMove) latest.layerMoveRef.current = null;
      }
    };
    // 놓은 뒤 — 좌표에 넣을 것이 남았으면 그 커밋(syncLayer)이 층을 되돌린다. 남은 것이 없으면 지금 되돌린다.
    const closeLayer = () => {
      if (wholeBoard && want.x === shown.x && want.y === shown.y) endLayer();
    };

    const discardMove = (pointerEnded = false) => {
      cleanupDrag(false, true, pointerEnded);
      handle.cancel();
      if (wholeBoard) endLayer();
      optionsRef.current.onEnd();
    };
    const up = (event: MouseEvent) => {
      pointer = { x: event.clientX, y: event.clientY };
      if (moved && exportableBody && outside(pointer)) { discardMove(); return; }
      if (current.contentOffset && lastMove) {
        const point = optionsRef.current.toCanvas(lastMove.clientX, lastMove.clientY, viewport?.read());
        if (point.x !== lastPoint.x || point.y !== lastPoint.y) move(lastMove);
      }
      cleanupDrag(true);
      const latest = optionsRef.current;
      if (relocated) {
        commitMovedCards();
      } else if (fromRow) {
        // 리스트/렌더 행 클릭은 행 자체의 onClick이 처리한다.
      } else if (chainSelection) {
        const recipe = latest.collectRecipe(cardId);
        latest.setSelected((previous) =>
          accumulate ? new Set([...previous, ...recipe]) : recipe,
        );
      } else {
        latest.setSelected((previous) => {
          if (accumulate) {
            const next = new Set(previous);
            next.has(cardId) ? next.delete(cardId) : next.add(cardId);
            return next;
          }
          return new Set([cardId]);
        });
      }
      closeLayer();
      handle.finish();
      latest.onEnd();
    };

    if (wholeBoard) {
      layerSyncRef.current = syncLayer;
      current.layerMoveRef.current = layerMove;
    }
    if (preview) current.layerMoveRef.current = previewLayer;
    current.beginDrag(move, up, (event?: MouseEvent) => {
      const endedOutside = outside(pointer) || !!event && outside({ x: event.clientX, y: event.clientY });
      if (moved && exportableBody && endedOutside) { discardMove(); return; }
      cleanupDrag(false);
      if (relocated) commitMovedCards();
      closeLayer();
      handle.finish();
      optionsRef.current.onEnd();
    }, () => {
      // 끄는 중에 밖에서 씬이 갱신됐다(생성 결과 도착 등) — 받은 카드에는 저장 전인 이 끌기의 좌표가 없다. 그대로 두면 끌던 카드가
      //  끌기 전 자리로 돌아가 보이고, 더 움직이지 않고 놓으면 그 자리가 저장됐다(2026-10-11 캔버스 실측 3/3). 좌표에 넣어 둔 만큼을
      //  다시 얹는다: 일부만 끌 때는 마지막 걸음, 판을 밀 때는 좌표에 확정해 둔 만큼(0 이어도 — 층이 나머지를 보여 준다).
      //  놓을 때의 '이미 넣었으면 다시 계산하지 않는다'(settleLayerMove)는 그대로다 — 좌표를 끌기가 쥐는 것은 밖에서 갈렸을 때뿐이다.
      if (!moved) return;
      handle.rebase();
    }, () => {
      // Esc — 이동만 버린다(29회차 제안, Jay 안 A): 카드·네모는 끌기 전 자리로 돌아가고, 끄는 중에 한 다른 일(색·삭제·붙여넣기)은 남는다.
      //  좌표에 넣은 적이 있을 때만 되돌려 저장한다 — 일부만 끌 때는 첫 걸음부터 좌표에 들어가고(relocated), 판을 밀 때는 키 앞의 확정
      //  (SceneBoard)·밖 갱신이 넣은 만큼이다(settled — 없으면 층만 되돌린다). 저장은 '버리는 저장'(lib/useSceneHistory 의 discard) —
      //  되돌리기 단계를 새로 쌓지 않는다. 놓기가 아니므로 재배정·이탈 확정(commitMovedCards)은 하지 않는다 — 끌기 전 소속 그대로다.
      //  손은 아직 눌려 있다 — 뒤따르는 click 은 삼킨다(cleanupDrag 의 discarded). 선택은 건드리지 않는다.
      if (exporting) {
        // Release browser input ownership before handing the same press to OLE.
        endSceneDragPointer(moved, true);
        finishExportDiscard = () => discardMove(true);
      } else discardMove();
    }, rawMove, () => { stopKeepingResultDrag?.(); viewport?.dispose(); });
    // 묶음은 여기서 연다 — 손을 뗀 것을 놓친 앞 끌기가 남아 있었다면 위 beginDrag 가 그것을 먼저 확정하고 닫는다(앞 끌기의 묶음으로).
    //  되돌리기의 시작점은 이 끌기가 옮기는 카드·네모의 끌기 전 자리다.
    handle = current.gestures.beginCardMove(targetIds, [...wholeGroupIds], preview);
  }, []);
}
