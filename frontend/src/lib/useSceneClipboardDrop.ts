import { backgroundKeysBlocked } from "./keyGate";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Dispatch, DragEvent as ReactDragEvent, MutableRefObject, SetStateAction } from "react";
import { api } from "../api";
import { DRAG_TYPES } from "./dragTypes";
import { flashMsg } from "./flash";
import { t } from "./i18n";
import { dataTransferHasFiles, filesFromDataTransfer } from "./media";
import { SCENE_WINDOW_SELECTOR } from "./useSceneViewport";
import {
  copySceneSelection,
  partitionSceneDropFiles,
  scenePasteIntent,
  type SceneClipboard,
} from "./sceneInteractions";
import { isSceneTextEntryTarget, scenePasteShortcut } from "./sceneKeyboard";
import {
  notifySpotlightAssetsChanged,
  parseSpotlightAssetItems,
  readSpotlightAssetPayload,
  referenceDropTypeFromFile,
  spotlightAssetRefBase,
  type SpotlightAssetDragItem,
} from "./spotlightAssetRefs";
import { uid, type SceneCard, type SceneEdge, type SceneRef } from "./scenes";
import type { useCanvasSession } from "../features/canvas/api";
import { assetIdentityForProject, type AssetImportTarget } from "../shared/contracts/assets";
import { captureOperationContext, isOperationContextCurrent } from "../app/operationContext";
import { beginSceneWork, bringSceneForward, canvasSceneTarget, ownsScene, registerCanvasMemory } from "./popupWindows";
import { getAccountNamespace, getConnectionKey } from "./accountScope";
import { isResultNativeDragActive } from "./useSceneCardMove";
import { hasHubDrop, readHubDrop, type HubDropItem } from "./mvhubDrop";
import { nativeDragTraceEnabled, beginNativeDropTrace, traceNativeDropSegment, type NativeDropTrace } from "./assetsApi";
import { useMvboardDropIdentity } from "./mvboard";
import { APP_EVENTS } from "./appEvents";

type ClipboardDocument = Pick<ReturnType<typeof useCanvasSession>, "target" | "addReferences" | "pasteNodes">;
export type SceneHubDropItem = Extract<HubDropItem, { kind: "generation" }> | { kind: "reference"; ref: SceneRef };

interface UseSceneClipboardDropOptions {
  importTarget?: AssetImportTarget;
  // 씬을 바꾸는 틈(SceneBoard 의 switchingRef) — 그때 시작한 붙여넣기는 받지 않는다. 끝날 때의 검사(씬이 그대로인가)로는 못 거른다:
  //  틈에는 sceneIdRef 가 이미 새 씬이라, 0.18초 뒤의 폴백·업로드 응답이 틈이 끝난 뒤 새 씬에 붙는다(Codex 코드 리뷰).
  frozenRef: MutableRefObject<boolean>;
  sceneIdRef: MutableRefObject<string>;
  cardsRef: MutableRefObject<SceneCard[]>;
  edgesRef: MutableRefObject<SceneEdge[]>;
  selectedRef: MutableRefObject<Set<string>>;
  lastMouseRef: MutableRefObject<{ x: number; y: number; over: boolean }>;
  scrollRef: MutableRefObject<HTMLDivElement | null>;
  document: ClipboardDocument;
  setSelected: Dispatch<SetStateAction<Set<string>>>;
  toCanvas: (clientX: number, clientY: number) => { x: number; y: number };
  onLoadSceneFile?: (file: File) => void;
  // 파일을 끄는 동안 놓을 자리(점선)와 안내 알약을 그릴 보드 안 상자 — 위치·크기·글을 여기서 직접 옮긴다(아래 showDropHint).
  //  판에 놓은 파일은 각인이 있어도 늘 레퍼런스다 — '어떻게 만들었나'(히스토리)는 캔버스 위 탭 줄에 놓아 연다(Jay 2026-11-23).
  dropHintRef?: MutableRefObject<HTMLDivElement | null>;
  // 로컬 파일(끌어다 놓기·붙여넣기)로 레퍼런스 카드를 만든 직후 — 새 참조 토큰을 넘긴다.
  //  이 PC 설치 폴더에만 있으므로 부르는 쪽이 서버에 없음을 표시하고 자동 복구를 부른다(2026-09-29).
  onLocalRefsAdded?: (tokens: string[]) => void;
  // 복사해 둔 노드를 붙인 직후 — 붙인 카드들의 참조를 넘긴다. 다른 공간의 탭에서 온 카드면 이 공간의 옛 판정을 지우고 다시 묻게(2026-10-22).
  onNodesPasted?: (refs: SceneRef[]) => void;
  // 생성물 카드 끌기(폴더 창 등)를 놓았다 — 놓은 자리(캔버스 좌표)에 그 생성물의 생성물 카드를 만든다(Jay 2026-10-22).
  onDropGenerations?: (generationIds: string[], point: { x: number; y: number }, picks?: Extract<HubDropItem, { kind: "generation" }>[],
    positions?: { x: number; y: number }[]) => void | Promise<void>;
  /** Already validated D items; one ordered document operation, including references. */
  onDropHubItems?: (items: SceneHubDropItem[], point: { x: number; y: number }, positions: { x: number; y: number }[], skipped?: number, trace?: NativeDropTrace) => void | Promise<void>;
  cardWidth: number;
  cardHeight: number;
  // GPU 보기 모드(features/canvas/gpu) — 붙여넣기·끌어 놓기를 입구에서 거절한다. 세션에서 거절하면 늦다: 그 전에 파일이 서버에 올라갔다(11-11 리뷰).
  isViewMode?: () => boolean;
  onViewRefuse?: () => void;
}

/** 올리는 중인 파일(놓기·붙여넣기)의 자리 표시 — 보드가 놓은 자리에 점선 카드로 그린다(28회차, Jay 결정). 응답이 오면 사라지고(성공·씬 바뀜·
 *  보드 떠남 모두 — 표시는 올리기의 것이다), 실패하면 `error` 글을 든 채 남아 ✕ 로 치운다. */
export interface PendingSceneImport {
  id: string;
  sceneId: string; // 놓은 순간의 씬 — 보드는 지금 씬의 것만 그린다
  x: number; // 놓은(붙인) 자리의 가운데(캔버스 좌표)
  y: number;
  count: number; // 올리는 파일 수(한 요청 — 파일별 진행은 모른다)
  names: string[];
  error: string | null;
  loading?: boolean;
}

interface SceneClipboardDropHandlers {
  copySelectedNodes: () => void;
  onDragOver: (event: ReactDragEvent) => void;
  onDrop: (event: ReactDragEvent) => void;
  pendingImports: PendingSceneImport[];
  dismissPendingImport: (id: string) => void;
}

// 캔버스가 탭 전환 등으로 다시 마운트돼도 방금 복사한 노드는 유지한다. 시스템 클립보드에는
// 안내 문구만 쓰므로, 실제 노드 구조는 이 메모리 스냅샷이 유일한 원본이다.
let sceneClipboardSnapshot: SceneClipboard | null = null;
// 복사 때 시스템 클립보드에 심는 고유 표식 — 붙여넣기 시 클립보드 텍스트가 이 표식과 다르면
// 사용자가 그 사이 외부에서 다른 것을 복사한 것이므로 옛 노드 스냅샷을 붙이지 않는다.
// null = 표식 기록 실패(클립보드 권한 등) — 그땐 기존 이미지 지문 휴리스틱만 쓴다.
let sceneClipboardMarker: string | null = null;
const returnedClipboards = new Map<string, SceneClipboard>();
export function sceneClipboardForMarker(marker: string): SceneClipboard | null {
  return marker && marker === sceneClipboardMarker ? sceneClipboardSnapshot : returnedClipboards.get(marker) ?? null;
}
// 휠 클릭으로 띄운 캔버스 창과 메인 창이 복사한 노드를 주고받는다(lib/popupWindows — 켤 때 받고 닫을 때 돌려준다). 표식도 함께 —
//  시스템 클립보드는 두 창이 같이 쓰므로, 받은 창에서도 '그 사이 다른 것을 복사했나' 판정이 그대로 맞는다.
registerCanvasMemory("sceneClipboard", {
  save: () => ({ account: getAccountNamespace(), snapshot: sceneClipboardSnapshot, marker: sceneClipboardMarker, candidates: [...returnedClipboards] }),
  load: (value) => {
    const handed = value as { account?: string; snapshot?: SceneClipboard | null; marker?: unknown; candidates?: unknown } | null;
    if (!handed || handed.account !== getAccountNamespace()) return;
    if (typeof handed.marker === "string" && handed.marker && Array.isArray(handed.snapshot?.cards)) returnedClipboards.set(handed.marker, handed.snapshot!);
    if (Array.isArray(handed.candidates)) for (const item of handed.candidates) {
      if (Array.isArray(item) && typeof item[0] === "string" && item[0] && Array.isArray(item[1]?.cards)) returnedClipboards.set(item[0], item[1]);
    }
  },
});

// 올리기에 실패한 자리 표시의 글 — 카드 자리에 남는다(토스트는 곧 사라진다).
const IMPORT_FAILED = "넣지 못했습니다 — 다시 놓아 주세요";

const hasAssetDrag = (dataTransfer: DataTransfer) =>
  Array.from(dataTransfer.types).includes(DRAG_TYPES.asset);
// 생성물 카드 끌기 — 끄는 동안(dragover)은 종류만 보이고 값은 놓을 때 읽힌다.
const hasGenerationDrag = (dataTransfer: DataTransfer) =>
  Array.from(dataTransfer.types).some((type) => type === DRAG_TYPES.generationList || type === DRAG_TYPES.generation);
const droppedGenerationIds = (dataTransfer: DataTransfer): string[] =>
  [...new Set((dataTransfer.getData(DRAG_TYPES.generationList) || dataTransfer.getData(DRAG_TYPES.generation))
    .split(",").map((id) => id.trim()).filter(Boolean))];

const assetItemToRef = (item: SpotlightAssetDragItem, target?: AssetImportTarget): SceneRef => {
  const base = spotlightAssetRefBase(item);
  return {
    ...base,
    ...assetIdentityForProject(item, target?.target_project_id),
    // 지문을 함께 남긴다 — 나중에 원본이 옮겨져도 내용으로 다시 찾을 수 있다(2026-09-28).
    ...(item.sha256 ? { content_sha: item.sha256 } : {}),
    ...(item.bytes ? { bytes: item.bytes } : {}),
  };
};

const clipboardImage = (event: ClipboardEvent): File | null => {
  const items = event.clipboardData?.items;
  if (!items) return null;
  for (let index = 0; index < items.length; index++) {
    if (items[index].type.startsWith("image/")) return items[index].getAsFile();
  }
  return null;
};

// 폴더 창·'생성 결과' 창이 떠 있나 — 그동안 보드는 가려져 있다. 붙여넣기는 초점과 무관하게(Ctrl+V 는 창 안에서 눌러도 여기까지 온다)
//  가려진 보드에 노드를 붙였다(Codex 상의에서 코드로 확인). 창이 떠 있으면 보드에 붙이지 않는다. 노드 고르기 창(.scene-nodepick)도 같다.
const gridWindowOpen = (): boolean => !!document.querySelector(".folder-peek, .scene-varwin, .scene-nodepick");
// 보드 안에 뜬 창(모델·Comfy 설정·생성 결과·타임라인 재생·글·복구) 위의 끌기는 보드의 것이 아니다 — 창은 보드의 자식이라 놓기가 보드까지
//  올라오고, 받으면 창 뒤의 씬에 카드가 생겨 저장된다. 받지 않으면 전역 지킴이(lib/media installFileDropGuard)가 '놓을 수 없음'으로 돌린다.
//  창 안에서 따로 받는 자리(Comfy 설정 창의 파일 칸)는 거기서 전파를 멈춘다.
//  창이 body 로 띄운 것(포털 — '생성 결과' 창의 태그 패널)도 같다: 화면에서는 보드 밖인데 React 의 이벤트는 부모인 보드까지 올라온다.
//  그래서 '보드의 DOM 안에서 난 것인가'도 같이 본다(Codex 코드 리뷰).
const overSceneWindow = (event: ReactDragEvent): boolean => {
  const target = event.target as Element | null;
  const board = event.currentTarget as Element | null;
  return !!target?.closest && (!!target.closest(SCENE_WINDOW_SELECTOR) || (!!board?.contains && !board.contains(target)));
};

const isTextEntryTarget = (target: EventTarget | null): boolean => {
  const element = target as HTMLElement | null;
  const active = document.activeElement as HTMLElement | null;
  // ClipboardEvent.target 이 브라우저에 따라 document/body 로 잡혀도 실제 포커스가 입력창이면
  // 캔버스 붙여넣기를 실행하지 않는다. dockbar 포함 여부도 공용 판정 함수가 함께 처리한다.
  return isSceneTextEntryTarget(element) || isSceneTextEntryTarget(active);
};

/** SceneBoard의 노드 복사, 캡처 붙여넣기, 에셋/파일 드롭 수명주기를 관리한다. */
export function useSceneClipboardDrop(
  options: UseSceneClipboardDropOptions,
): SceneClipboardDropHandlers {
  const optionsRef = useRef(options);
  const readIdentity = useMvboardDropIdentity();
  optionsRef.current = options;
  const clipboardRef = useRef<SceneClipboard | null>(sceneClipboardSnapshot);
  const lastImageKeyRef = useRef<string | null>(null);
  const pasteFallbackTimerRef = useRef<number | null>(null);
  const fallbackPasteAtRef = useRef(0);
  // 이 보드가 아직 떠 있는가 — 올리는 사이 캔버스를 떠나면(다른 탭) 보드는 내려가는데, 늦게 끝난 올리기가 **내려간 보드의 카드 목록**에
  //  카드를 더해 씬을 통째로 저장했다. 그사이 돌아와 한 편집(새 보드)이 그 낡은 목록에 덮였다(조작 규칙 48). 씬 id 만 봐서는 못 거른다 —
  //  같은 씬으로 돌아와 있다. 내려간 보드의 올리기는 파일만 가져오고(Assets 에 있다) 캔버스에는 넣지 않는다.
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);
  // 올리는 중인 파일의 자리 표시 — 함수형 갱신 없이 ref 사본으로 새 배열을 만든다(규칙 54). 내려간 보드에는 쓰지 않는다. 조작은 ref 에 담아
  //  둔 고정 함수들(아래 콜백들의 deps 에 들지 않게 — 셋 다 ref 와 setState 만 쓴다).
  const pendingRef = useRef<PendingSceneImport[]>([]);
  const [pendingImports, setPendingImports] = useState<PendingSceneImport[]>(pendingRef.current);
  const pendingOpsRef = useRef<{
    add: (entry: PendingSceneImport) => void;
    patch: (id: string, patch: Partial<PendingSceneImport>) => void;
    dismiss: (id: string) => void;
  } | null>(null);
  if (!pendingOpsRef.current) {
    const set = (next: PendingSceneImport[]) => {
      pendingRef.current = next;
      if (aliveRef.current) setPendingImports(next);
    };
    pendingOpsRef.current = {
      add: (entry) => set([...pendingRef.current, entry]),
      patch: (id, patch) => set(pendingRef.current.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry))),
      dismiss: (id) => set(pendingRef.current.filter((entry) => entry.id !== id)),
    };
  }

  const dropScene = options.sceneIdRef.current;
  const dropAccount = getAccountNamespace();
  const dropConnection = getConnectionKey();
  useEffect(() => {
    const clear = () => {
      for (const entry of pendingRef.current) if (entry.loading) pendingOpsRef.current!.dismiss(entry.id);
    };
    window.addEventListener(APP_EVENTS.accountUpdated, clear);
    window.addEventListener(APP_EVENTS.authRequired, clear);
    return () => {
      clear();
      window.removeEventListener(APP_EVENTS.accountUpdated, clear);
      window.removeEventListener(APP_EVENTS.authRequired, clear);
    };
  }, [dropScene, dropAccount, dropConnection, options.document.target]);

  const watchDropCompletion = useCallback((completion: void | Promise<void>, point: { x: number; y: number }, count: number) => {
    if (!completion) return;
    const id = uid();
    pendingOpsRef.current!.add({ id, sceneId: optionsRef.current.sceneIdRef.current, ...point, count, names: [], error: null, loading: true });
    void completion.catch(() => flashMsg("생성물을 불러오지 못했습니다.")).finally(() => pendingOpsRef.current!.dismiss(id));
  }, []);
  const dropGenerationCards = useCallback((ids: string[], point: { x: number; y: number }, picks?: Extract<HubDropItem, { kind: "generation" }>[], positions?: { x: number; y: number }[]) => {
    const current = optionsRef.current;
    const completion = positions ? current.onDropGenerations?.(ids, point, picks, positions)
      : picks ? current.onDropGenerations?.(ids, point, picks) : current.onDropGenerations?.(ids, point);
    watchDropCompletion(completion, point, ids.length);
  }, [watchDropCompletion]);

  const addReferenceCards = useCallback(
    (refs: SceneRef[], centerX: number, centerY: number, connectToGenerationIds?: string[], documentAtStart = optionsRef.current.document) => {
      if (!refs.length) return false;
      const current = optionsRef.current;
      const appended = documentAtStart.addReferences(refs, { x: centerX, y: centerY },
        { w: current.cardWidth, h: current.cardHeight }, connectToGenerationIds);
      if (!appended) return false;
      if (!appended.connectedTargetIds.length) {
        current.setSelected(new Set(appended.createdCardIds));
      }
      return true;
    },
    [],
  );

  const importExternalFiles = useCallback(
    async (files: File[], centerX: number, centerY: number, sceneAtDrop?: string, documentAtDrop = optionsRef.current.document) => {
      const accepted = files.filter((file) => referenceDropTypeFromFile(file));
      // 놓은 것 가운데 들어가지 않은 파일은 알린다(조작 규칙 42) — 전엔 일부만 들어가도, 하나도 안 들어가도 아무 말이 없었다
      //  (미디어가 아닌 파일은 여기서, 빈 파일·너무 큰 파일은 서버가 건너뛴다 — backend reference-import 의 skipped).
      const left = files.filter((file) => !accepted.includes(file)).map((file) => file.name);
      // 안내는 **한 번에** 낸다 — 토스트는 마지막 문구만 남긴다(lib/useAppToast). 둘로 내면 앞의 것이 곧바로 덮인다(Codex 코드 리뷰).
      const tell = (first = "") => {
        const names = left.slice(0, 3).join(", ") + (left.length > 3 ? t(" 외 {count}개").replace("{count}", String(left.length - 3)) : "");
        const leftNote = left.length
          ? t("{count}개 파일은 캔버스에 넣지 못했습니다(이미지·영상·오디오가 아니거나, 비었거나, 너무 큽니다) — {names}")
            .replace("{count}", String(left.length)).replace("{names}", () => names)
          : "";
        const text = [first, leftNote].filter(Boolean).join(" · ");
        if (text) flashMsg(text);
      };
      if (!accepted.length) return tell();
      const sceneId = sceneAtDrop ?? optionsRef.current.sceneIdRef.current;
      const release = beginSceneWork(canvasSceneTarget(sceneId));
      if (!release) { flashMsg("이 캔버스가 열린 창에서 파일을 넣어 주세요."); return; }
      const pendingId = uid();
      pendingOpsRef.current!.add({ id: pendingId, sceneId, x: centerX, y: centerY, count: accepted.length, names: accepted.map((file) => file.name), error: null });
      try {
        const target = { ...optionsRef.current.importTarget };
        const operation = captureOperationContext({ scope: "team", id: target.target_workspace_id || null, name: null });
        const response = await api.uploadReferenceFiles(accepted, target);
        if (!isOperationContextCurrent(operation)) { pendingOpsRef.current!.dismiss(pendingId); return; }
        pendingOpsRef.current!.dismiss(pendingId); // 카드를 넣는 것과 같은 묶음(React 가 한 번에 그린다) — 자리 표시가 카드로 바뀐다
        const items = response.saved || [];
        left.push(...(response.skipped || []));
        let switched = "";
        if (items.length) {
          if (!aliveRef.current) {
            switched = t("{count}개 파일을 가져왔지만, 그사이 캔버스를 떠나 넣지 않았습니다 — Assets 에서 끌어 넣으세요.").replace("{count}", String(items.length));
          } else if (ownsScene(canvasSceneTarget(sceneId)) && optionsRef.current.document.target === documentAtDrop.target && optionsRef.current.sceneIdRef.current === sceneId) {
            const refs = items.map((item) => ({ ...assetItemToRef(item), origin: "upload" as const }));
            if (addReferenceCards(refs, centerX, centerY, undefined, documentAtDrop))
              optionsRef.current.onLocalRefsAdded?.(refs.map((ref) => ref.file_path));
          } else {
            // 올리는 사이 씬을 바꿨다 — 파일은 가져왔지만 떠난 씬에도 지금 씬에도 넣지 않는다. 그 사실을 알린다.
            switched = t("{count}개 파일을 가져왔지만, 그사이 캔버스가 바뀌어 레퍼런스에는 넣지 않았습니다 — Assets 에서 끌어 넣으세요.").replace("{count}", String(items.length));
          }
          notifySpotlightAssetsChanged(items);
        }
        tell(switched);
      } catch (error) {
        console.warn("[scene] 외부 파일 레퍼런스 추가 실패", error);
        // 알린다(조작 규칙 41) — 전엔 콘솔에만 남아, 놓은 파일이 들어오는 중인지·못 쓰는 파일인지·실패했는지 화면으로는 알 수 없었다
        pendingOpsRef.current!.patch(pendingId, { error: IMPORT_FAILED }); // 자리 표시가 빨갛게 남는다(✕ 로 치움) — 토스트는 곧 사라지므로
        flashMsg("파일을 캔버스에 넣지 못했습니다 — 다시 놓아 주세요.");
      } finally { release(); }
    },
    [addReferenceCards],
  );

  // 파일을 끄는 동안의 놓을 자리·알약(Jay 2026-11-23 시안) — dragover 마다 보드를 다시 그리지 않게 React 상태 없이 상자 DOM 을 직접 옮긴다.
  //  화면 좌표로 그린다(캔버스 층 안이면 멀리서 볼 때 알약 글이 같이 작아진다). dragover 는 마우스가 멈춰 있어도 계속 오므로
  //  끊기고 잠깐 지나면(보드를 떠남·끌기 취소) 숨긴다.
  const hintTimerRef = useRef<number | null>(null);
  const hideDropHint = useCallback(() => {
    if (hintTimerRef.current !== null) window.clearTimeout(hintTimerRef.current);
    hintTimerRef.current = null;
    const hint = optionsRef.current.dropHintRef?.current;
    if (hint) hint.hidden = true;
  }, []);
  useEffect(() => hideDropHint, [hideDropHint]);
  const showDropHint = useCallback((event: ReactDragEvent) => {
    const current = optionsRef.current;
    const hint = current.dropHintRef?.current;
    const board = event.currentTarget as HTMLElement | null;
    if (!hint || !board?.getBoundingClientRect) return;
    const files = Array.from(event.dataTransfer.items || []).filter((item) => item.kind === "file");
    const generation = hasGenerationDrag(event.dataTransfer) && !!current.onDropGenerations;
    if (!generation && files.length && files.every((item) => item.type === "application/json")) return hideDropHint(); // 씬 파일 — 새 탭으로 열린다
    const count = Math.max(1, files.length);
    const kind = files[0]?.type.split("/")[0];
    const label = generation ? t("생성 카드로 넣기") : count > 1 ? `레퍼런스 ${count}개로 넣기`
      : `${kind === "image" ? "이미지 " : kind === "video" ? "영상 " : kind === "audio" ? "오디오 " : ""}레퍼런스로 넣기`;
    // 놓으면 카드가 생길 크기 — 올리는 중 자리(SceneBoard pendingImports)와 같은 폭을 지금 배율로
    const from = current.toCanvas(event.clientX, event.clientY), to = current.toCanvas(event.clientX + 100, event.clientY);
    const zoom = to.x > from.x ? 100 / (to.x - from.x) : 1;
    const width = (current.cardWidth + (count - 1) * (current.cardWidth + 20)) * zoom, height = current.cardHeight * zoom;
    const rect = board.getBoundingClientRect();
    // 보드가 몰래 스크롤돼 있을 수 있다(overflow:hidden 이어도) — 스크롤 양을 더해 자리를 맞춘다
    hint.style.left = `${event.clientX - rect.left + board.scrollLeft - width / 2}px`;
    hint.style.top = `${event.clientY - rect.top + board.scrollTop - height / 2}px`;
    hint.style.width = `${width}px`;
    hint.style.height = `${height}px`;
    hint.classList.toggle("tiny", width < 110 || height < 60); // 멀리서 볼 때 — 상자 안 글이 잘리면 빼고 알약만
    const pill = hint.querySelector(".scene-drop-hint-pill");
    if (pill && pill.textContent !== label) pill.textContent = label;
    hint.hidden = false;
    if (hintTimerRef.current !== null) window.clearTimeout(hintTimerRef.current);
    hintTimerRef.current = window.setTimeout(hideDropHint, 160);
  }, [hideDropHint]);

  const onDragOver = useCallback((event: ReactDragEvent) => {
    const hub = hasHubDrop(event.dataTransfer);
    if (hub) { event.preventDefault(); event.dataTransfer.dropEffect = "copy"; }
    if (overSceneWindow(event)) {
      if (hub) event.dataTransfer.dropEffect = "none";
      return hideDropHint();
    }
    const accepted = hasAssetDrag(event.dataTransfer) || dataTransferHasFiles(event.dataTransfer)
      || (hasGenerationDrag(event.dataTransfer) && !!optionsRef.current.onDropGenerations);
    if (accepted) { event.preventDefault(); event.dataTransfer.dropEffect = "copy"; }
    event.preventDefault();
    event.stopPropagation();
    if (isResultNativeDragActive()) { event.dataTransfer.dropEffect = "none"; hideDropHint(); return; }
    if (optionsRef.current.isViewMode?.()) {
      event.dataTransfer.dropEffect = "none";
      return;
    }
    const hubGeneration = hub && event.dataTransfer.types.includes(DRAG_TYPES.hubOrigin)
      && hasGenerationDrag(event.dataTransfer) && !!optionsRef.current.onDropGenerations;
    if (hubGeneration || (dataTransferHasFiles(event.dataTransfer) && !hasAssetDrag(event.dataTransfer) && !hub)) showDropHint(event);
  }, [hideDropHint, showDropHint]);

  const onDrop = useCallback(
    (event: ReactDragEvent) => {
      const trace = nativeDragTraceEnabled() && hasHubDrop(event.dataTransfer) ? beginNativeDropTrace(event.timeStamp) : undefined;
      hideDropHint();
      if (overSceneWindow(event)) return;
      event.preventDefault();
      event.stopPropagation();
      if (isResultNativeDragActive()) { event.dataTransfer.dropEffect = "none"; return; }
      const current = optionsRef.current;
      if (current.frozenRef.current) return;
      if (!ownsScene(canvasSceneTarget(current.sceneIdRef.current))) { bringSceneForward(canvasSceneTarget(current.sceneIdRef.current)); flashMsg("이 캔버스가 열린 창에서 넣어 주세요."); return; }
      if (current.isViewMode?.()) {
        current.onViewRefuse?.();
        return;
      }
      if (hasHubDrop(event.dataTransfer)) {
        try {
          const identity = readIdentity();
          const legacyTypes = current.onDropGenerations ? [DRAG_TYPES.asset, DRAG_TYPES.generationList, DRAG_TYPES.generation] : [DRAG_TYPES.asset];
          if (trace) traceNativeDropSegment(trace, "envelope_check_begin");
          const { items, localFiles, skipped, fromHub } = readHubDrop(event.dataTransfer, identity, legacyTypes);
          if (trace) traceNativeDropSegment(trace, "envelope_check_end", { count: items.length });
          if (!fromHub) {
            const point = current.toCanvas(event.clientX, event.clientY);
            if (current.onDropHubItems && items.length) {
              const placed: SceneHubDropItem[] = items.map(item => item.kind === "generation" ? item : {
                kind: "reference", ref: item.kind === "asset"
                  ? { ...assetItemToRef(item, current.importTarget), origin: "asset" }
                  : { file_path: item.url, type: item.type, name: item.name, thumb: item.type === "image" ? item.url : "", origin: "asset" },
              });
              if (trace) traceNativeDropSegment(trace, "receiver_dispatch_begin", { count: placed.length });
              watchDropCompletion(current.onDropHubItems(placed, point,
                items.map((_, index) => ({ x: point.x + index * (current.cardWidth + 20), y: point.y })), skipped, trace), point, items.length);
              if (trace) traceNativeDropSegment(trace, "receiver_dispatch_end");
            } else if (items.length > 1 && items.every(item => item.kind === "generation")) {
              // Keep D's original per-item centers, including repeated generations
              // with different selected outputs, while committing one user operation.
              dropGenerationCards(items.map(item => item.generation_id), point, items,
                items.map((_, index) => ({ x: point.x + index * (current.cardWidth + 20), y: point.y })));
            } else items.forEach((item, index) => {
              const at = { x: point.x + index * (current.cardWidth + 20), y: point.y };
              if (item.kind === "generation") dropGenerationCards([item.generation_id], at, [item]);
              else {
                const ref: SceneRef = item.kind === "asset"
                  ? { ...assetItemToRef(item, current.importTarget), origin: "asset" }
                  : { file_path: item.url, type: item.type, name: item.name, thumb: item.type === "image" ? item.url : "", origin: "asset" };
                if (addReferenceCards([ref], at.x, at.y)) current.onLocalRefsAdded?.([ref.file_path]);
              }
            });
            if (localFiles.length) void importExternalFiles(localFiles, point.x + items.length * (current.cardWidth + 20), point.y, current.sceneIdRef.current, current.document);
            // The batch reports all skipped D items after its generation reads and command validation.
            if (skipped && !(current.onDropHubItems && items.length)) flashMsg(t("{count}개는 이미지·영상·오디오가 아니라 넣지 않았어요.").replace("{count}", String(skipped)));
            if (trace) traceNativeDropSegment(trace, "drop_handler_end");
            return;
          }
          // Origin selects Hub's old gesture; D validation above still guards every drop.
        } catch (error) {
          if (trace) traceNativeDropSegment(trace, "drop_error");
          flashMsg(error instanceof Error ? error.message : "Hub 항목을 넣지 못했습니다."); return;
        }
      }
      if (hasAssetDrag(event.dataTransfer)) {
        const items = parseSpotlightAssetItems(readSpotlightAssetPayload(event.dataTransfer));
        if (!items.length) return;
        const point = current.toCanvas(event.clientX, event.clientY);
        const refs = items.map((item) => ({ ...assetItemToRef(item, current.importTarget), origin: "asset" as const }));
        addReferenceCards(refs, point.x, point.y);
        // 한 번 물어 에셋 대장 번호(open_ids)를 받아 둔다 — 나중에 NAS 에서 이름을 바꾸거나 옮겨도 따라가게(2026-09-30).
        current.onLocalRefsAdded?.(refs.map((ref) => ref.file_path));
        return;
      }
      if (hasGenerationDrag(event.dataTransfer) && current.onDropGenerations) {
        const ids = droppedGenerationIds(event.dataTransfer);
        if (ids.length) dropGenerationCards(ids, current.toCanvas(event.clientX, event.clientY));
        return;
      }

      const { sceneFile, mediaFiles } = partitionSceneDropFiles(
        filesFromDataTransfer(event.dataTransfer),
      );
      if (sceneFile && current.onLoadSceneFile) {
        current.onLoadSceneFile(sceneFile);
        return;
      }
      if (mediaFiles.length) {
        // 판에 놓은 파일은 늘 레퍼런스다 — 우리가 내보낸 파일(각인)도 그렇다. '어떻게 만들었나'는 탭 줄에 놓아 연다(SceneBar, Jay 2026-11-23).
        const point = current.toCanvas(event.clientX, event.clientY);
        void importExternalFiles(mediaFiles, point.x, point.y);
      }
    },
    [addReferenceCards, hideDropHint, importExternalFiles, readIdentity, dropGenerationCards, watchDropCompletion],
  );

  const copySelectedNodes = useCallback(() => {
    const current = optionsRef.current;
    clipboardRef.current = copySceneSelection(
      current.cardsRef.current,
      current.edgesRef.current,
      new Set(current.selectedRef.current),
    );
    sceneClipboardSnapshot = clipboardRef.current;
    if (current.cardsRef.current.some(card => card.kind === "page" && current.selectedRef.current.has(card.id))) flashMsg(t("페이지 카드는 복사하지 않았습니다 — 다른 카드만 복사했어요"));

    sceneClipboardMarker = null; // 새 복사 시작 — 이전 표식은 즉시 무효(쓰기 완료 전 오판 방지)
    void (async () => {
      const marker = `[MV-hub#${uid()}] 노드 복사됨 — 캔버스에서 Ctrl+V 로 붙여넣기`;
      try {
        // 쓰기 함수가 없으면 '썼다'고 적지 않는다 — 표식이 클립보드에 실제로 들어갔을 때만 아래 붙여넣기 판정이 그것을 믿는다.
        if (typeof navigator.clipboard?.writeText !== "function") throw new Error("clipboard write unsupported");
        await navigator.clipboard.writeText(marker);
        sceneClipboardMarker = marker;
        lastImageKeyRef.current = null;
        return;
      } catch {
        // write 미지원/실패 시 이미지 지문 읽기로 폴백한다.
      }
      try {
        const clipboardItems = await navigator.clipboard?.read?.();
        if (!clipboardItems) return;
        for (const item of clipboardItems) {
          const imageType = item.types.find((type) => type.startsWith("image/"));
          if (!imageType) continue;
          const blob = await item.getType(imageType);
          lastImageKeyRef.current = `${blob.size}:${blob.type}`;
          return;
        }
      } catch {
        // 권한 없음/미지원이면 기존 이미지 지문 휴리스틱을 유지한다.
      }
    })();
  }, []);

  const pasteCopiedNodes = useCallback((documentAtStart = optionsRef.current.document): boolean => {
    if (!ownsScene(canvasSceneTarget(optionsRef.current.sceneIdRef.current))) return false;
    const clipboard = clipboardRef.current;
    if (!clipboard?.cards.length) return false;
    const current = optionsRef.current;
    // 마우스가 캔버스 위에 있으면 그 지점에 붙인다(캡처 붙여넣기와 같은 규칙).
    // 캔버스 밖(단축키만 캔버스로 온 경우)이면 기존처럼 원본 자리에서 어긋나게 붙인다.
    const mouse = current.lastMouseRef.current;
    const pasteAt = mouse.over
      ? {
          ...current.toCanvas(mouse.x, mouse.y),
          cardWidth: current.cardWidth,
          cardHeight: current.cardHeight,
        }
      : undefined;
    const pasted = documentAtStart.pasteNodes(clipboard, pasteAt);
    if (clipboard.cards.some(card => card.kind === "page")) flashMsg(t("페이지 카드는 붙여넣지 않았습니다 — 다른 카드만 붙였어요"));
    if (!pasted) return false;
    current.setSelected(pasted.pastedCardIds);
    clipboardRef.current = pasted.nextClipboard;
    sceneClipboardSnapshot = pasted.nextClipboard;
    current.onNodesPasted?.(clipboard.cards.flatMap((card) => card.refs || []));
    return true;
  }, []);

  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      if (pasteFallbackTimerRef.current !== null) {
        window.clearTimeout(pasteFallbackTimerRef.current);
        pasteFallbackTimerRef.current = null;
      }
      // ★입력창 판정이 폴백 중복 방지보다 먼저 — 캔버스 폴백 직후 0.5초 안에 입력창에서
      //   Ctrl+V 하면 정상 텍스트 붙여넣기가 preventDefault 로 막히던 문제(합의 C-3b).
      if (isTextEntryTarget(event.target)) return;
      if (backgroundKeysBlocked() || gridWindowOpen()) return; // 위에 뜬 창·메뉴의 붙여넣기 — 가려진 보드에 붙이지 않는다
      if (optionsRef.current.frozenRef.current) return; // 씬을 바꾸는 틈 — 화면은 아직 떠난 씬이다
      if (!ownsScene(canvasSceneTarget(optionsRef.current.sceneIdRef.current))) return;
      if (optionsRef.current.isViewMode?.()) {
        event.preventDefault();
        optionsRef.current.onViewRefuse?.();
        return;
      }
      // 일부 브라우저가 keydown 뒤 paste 이벤트를 늦게 보내는 경우, 이미 실행한 안전 폴백과
      // 같은 키 입력을 중복 처리하지 않는다.
      if (fallbackPasteAtRef.current && performance.now() - fallbackPasteAtRef.current < 500) {
        event.preventDefault();
        fallbackPasteAtRef.current = 0;
        return;
      }

      const image = clipboardImage(event);
      // 밖에서 복사한 그림 아닌 파일(영상·PDF …) — 글자가 비어 아래 노드 표식 검사를 통과해, 예전에 복사해 둔 카드가 대신 붙었다(59회차).
      //  붙여 넣기로는 그림만 받는다. 파일은 끌어 놓기가 받는다.
      if (!image && event.clipboardData?.files?.length) {
        event.preventDefault();
        flashMsg("붙여 넣기는 그림만 됩니다 — 이 파일은 캔버스에 끌어 놓아 주세요.");
        return;
      }
      const imageKey = image ? `${image.size}:${image.type}` : null;
      const marker = event.clipboardData?.getData("text/plain") || "";
      const candidate = sceneClipboardForMarker(marker);
      if (candidate) { clipboardRef.current = candidate; sceneClipboardMarker = marker; sceneClipboardSnapshot = candidate; }
      const clipboard = clipboardRef.current;
      // 표식을 클립보드에 써 넣은 뒤라면, 지금 클립보드의 그림은 **그 뒤에 밖에서 새로 복사한 것**이다 — 방금 붙인 그림과 같아도 그림이다.
      //  (전엔 같은 그림을 두 번 붙이면 두 번째에 예전에 복사해 둔 노드가 붙었다.) 표식을 못 쓴 환경만 '방금 붙인 그림과 같은가'로 가린다.
      const intent = scenePasteIntent(
        imageKey,
        sceneClipboardMarker ? null : lastImageKeyRef.current,
        clipboard?.cards.length || 0,
      );

      if (intent === "image" && image) {
        event.preventDefault();
        lastImageKeyRef.current = imageKey;
        const current = optionsRef.current;
        const selected = current.selectedRef.current;
        const selectedId = selected.size === 1 ? [...selected][0] : null;
        const selectedCard = selectedId
          ? current.cardsRef.current.find((card) => card.id === selectedId)
          : undefined;
        const connectTo =
          selectedCard?.kind === "generation" ? [selectedCard.id] : undefined;

        let centerX: number;
        let centerY: number;
        const mouse = current.lastMouseRef.current;
        const bounds = current.scrollRef.current?.getBoundingClientRect();
        if (mouse.over) {
          const point = current.toCanvas(mouse.x, mouse.y);
          centerX = point.x;
          centerY = point.y;
        } else if (bounds) {
          const point = current.toCanvas(
            bounds.left + bounds.width / 2,
            bounds.top + bounds.height / 2,
          );
          centerX = point.x;
          centerY = point.y;
        } else if (connectTo) {
          centerX = 0;
          centerY = 0;
        } else {
          return;
        }

        const sceneId = current.sceneIdRef.current;
        const release = beginSceneWork(canvasSceneTarget(sceneId));
        if (!release) return;
        const documentAtPaste = current.document;
        const pendingId = uid();
        pendingOpsRef.current!.add({ id: pendingId, sceneId, x: centerX, y: centerY, count: 1, names: ["붙여 넣은 그림"], error: null });
        const target = { ...current.importTarget };
        const operation = captureOperationContext({ scope: "team", id: target.target_workspace_id || null, name: null });
        void api
          .uploadCapture(image, target)
          .then((result) => {
            pendingOpsRef.current!.dismiss(pendingId);
            if (!isOperationContextCurrent(operation)) return;
            if (!aliveRef.current) {
              flashMsg("붙여 넣은 그림을 가져왔지만, 그사이 캔버스를 떠나 넣지 않았습니다 — Assets 에서 끌어 넣으세요.");
            } else if (ownsScene(canvasSceneTarget(sceneId)) && optionsRef.current.document.target === documentAtPaste.target && optionsRef.current.sceneIdRef.current === sceneId) {
              const ref = {
                ...assetItemToRef({
                  ...result,
                  project: result.project,
                  path: result.path,
                  name: result.name,
                  type: result.type || "image",
                  sha256: result.sha256,
                  bytes: result.bytes,
                }),
                origin: "upload" as const,
              };
              if (addReferenceCards([ref], centerX, centerY, connectTo, documentAtPaste))
                optionsRef.current.onLocalRefsAdded?.([ref.file_path]);
            }
            notifySpotlightAssetsChanged([
              {
                project: result.project,
                path: result.path,
                name: result.name,
                type: result.type || "image",
              },
            ]);
          })
          .catch((error) => {
            console.warn("[scene] 캡쳐 붙여넣기 실패", error);
            pendingOpsRef.current!.patch(pendingId, { error: IMPORT_FAILED });
            flashMsg("붙여 넣은 그림을 캔버스에 넣지 못했습니다 — 다시 붙여 넣어 주세요.");
          }).finally(release);
        return;
      }

      if (intent === "nodes" && clipboard) {
        // 복사 때 심은 고유 표식과 클립보드 텍스트가 다르면, 그 사이 외부에서 다른 것을
        // 복사한 것 — 옛 노드 스냅샷을 붙이지 않는다(합의 FE-P3-1). 표식 기록에 실패했거나
        // 브라우저가 텍스트를 안 주면(빈 값) 기존 동작을 유지한다.
        const clipText = event.clipboardData?.getData("text/plain") || "";
        if (sceneClipboardMarker && clipText && clipText !== sceneClipboardMarker) return;
        event.preventDefault();
        pasteCopiedNodes();
      }
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (isTextEntryTarget(event.target) || backgroundKeysBlocked() || gridWindowOpen()) return;
      if (event.repeat) {
        // 길게 눌린 Ctrl+V — 브라우저는 반복 keydown 마다 paste 를 또 보낸다(카드가 반복 횟수만큼 붙고, 그림이면 그만큼 올라간다).
        //  보드가 받을 붙여넣기면 반복의 기본 동작(paste)을 막는다. 입력칸·위에 뜬 창의 붙여넣기는 위에서 이미 양보했다(조작 규칙 38).
        if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "v") event.preventDefault();
        return;
      }
      if (optionsRef.current.frozenRef.current) return; // 씬을 바꾸는 틈 — 예약(0.18초 뒤의 폴백)도 걸지 않는다
      if (optionsRef.current.isViewMode?.()) return; // 보기 모드 — 거절 안내는 뒤따르는 paste 가 한 번 한다
      if (!ownsScene(canvasSceneTarget(optionsRef.current.sceneIdRef.current)) || !scenePasteShortcut(event, clipboardRef.current?.cards.length || returnedClipboards.size)) return;
      // 직전 폴백 직후 사용자가 빠르게 Ctrl+V를 한 번 더 누른 것은 새로운 명령이다. 뒤늦게 도착한
      // 이전 paste 이벤트와 구분할 수 있도록 새 keydown에서 중복 방지 표식을 해제한다.
      fallbackPasteAtRef.current = 0;

      // 정상 브라우저에서는 곧바로 paste 이벤트가 와서 이 타이머를 취소한다. 브라우저·확장·포커스
      // 문제로 paste 이벤트 자체가 빠진 경우에만 내부 노드 복사본을 직접 붙인다.
      if (pasteFallbackTimerRef.current !== null) {
        window.clearTimeout(pasteFallbackTimerRef.current);
      }
      const sceneAtKey = optionsRef.current.sceneIdRef.current;
      const documentAtKey = optionsRef.current.document;
      // 예약한 뒤(0.18초)·클립보드를 읽은 뒤에 창이 떴거나 씬이 바뀌었으면 붙이지 않는다 — 그 키는 이미 지나간 화면의 것이다.
      //  보드가 내려갔어도(캔버스를 떠남) 같다 — 이미 시작한 클립보드 읽기는 타이머를 지워도 끝까지 간다(Codex 코드 리뷰).
      const stale = () => !aliveRef.current || !ownsScene(canvasSceneTarget(sceneAtKey)) || backgroundKeysBlocked() || gridWindowOpen() || optionsRef.current.document.target !== documentAtKey.target || optionsRef.current.sceneIdRef.current !== sceneAtKey;
      pasteFallbackTimerRef.current = window.setTimeout(() => {
        pasteFallbackTimerRef.current = null;
        void (async () => {
          if (stale()) return;
          // 폴백도 표식을 검사한다(검증 P3) — 노드 복사 후 외부에서 다른 것을 복사했다면
          // 옛 노드 스냅샷을 붙이면 안 된다. readText 미지원/권한 거부면 기존 동작 유지.
          if (sceneClipboardMarker || returnedClipboards.size) {
            try {
              const text = await navigator.clipboard?.readText?.();
              const candidate = text ? sceneClipboardForMarker(text) : null;
              if (text && candidate) { clipboardRef.current = candidate; sceneClipboardMarker = text; sceneClipboardSnapshot = candidate; }
              if (text && text !== sceneClipboardMarker) return;
            } catch {
              /* 권한 없음 — 표식 검사 생략(폴백은 최후 수단) */
            }
          }
          if (stale()) return;
          if (pasteCopiedNodes(documentAtKey)) fallbackPasteAtRef.current = performance.now();
        })();
      }, 180);
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("paste", onPaste);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("paste", onPaste);
      if (pasteFallbackTimerRef.current !== null) {
        window.clearTimeout(pasteFallbackTimerRef.current);
        pasteFallbackTimerRef.current = null;
      }
    };
  }, [addReferenceCards, pasteCopiedNodes]);

  return { copySelectedNodes, onDragOver, onDrop, pendingImports, dismissPendingImport: pendingOpsRef.current.dismiss };
}
