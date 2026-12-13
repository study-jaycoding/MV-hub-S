import type { MovePreviewSource } from "../movePreview";
// GPU 판 — 보드 크기 canvas 하나에 판을 WebGL2 로 그린다(docs/status/캔버스_GPU판설계_2026-11-11.md).
//  SceneBoard 가 그릴 모델(gpuScene)·모드 단계(gpuMode)를 주고, 여기서는 렌더러·아틀라스 수명, 프레임마다 굽기(예산 안)·그리기,
//  준비 끝·켤 때 30번 검사·조작 중 긴 프레임·실패를 모드에 알리고, 마우스가 머문 카드를 덧판으로 고른다.
//  카메라는 쓰지 않는다(읽기만) — useSceneViewport 의 카메라 출처가 화면을 옮길 때마다 알린다.
import { useEffect, useLayoutEffect, useRef, useMemo, useSyncExternalStore } from "react";
import type { UnifiedBoardStore } from "../../../lib/unifiedBoardStore";
import type { RefObject } from "react";
import { SCENE_LOD_PCT, type SceneCamera } from "../../../lib/sceneViewport";
import { atlasTier, createCardAtlas, type CardAtlas, type AtlasRequest } from "./cardAtlas";
import { buildHitIndex, refreshHitIndex, updateHitIndex, hitPositionChanges, hitTop, isOccluded, type HitIndex, type HitBox } from "./gpuHit";
import type { CameraSource, GpuModeEvent, GpuPhase } from "./gpuMode";
import { createGpuRenderer, type GpuCamera, type GpuRenderer } from "./gpuRenderer";
import { gpuScenePatch, type GpuSceneModel } from "./gpuScene";

const OVERLAY_DWELL_MS = 120; // 마우스가 이만큼 머문 카드에만 덧판(빠른 지나감엔 안 띄움)
const REST_MS = 150; // 카메라가 이만큼 쉬어야 준비 끝을 알린다(입력 중 교체 금지)
const LONG_FRAME_MS = 50;
const LONG_FRAME_WINDOW_MS = 10_000; // 이 창 안에
const LONG_FRAME_LIMIT = 3; // 이만큼이면 느린 GPU(계약 mode — gpuMode 의 frame 판정과 같은 수)
const INTERACT_WINDOW_MS = 300; // 마지막 카메라 변화 뒤 이만큼은 '조작 중'으로 보고 긴 프레임을 센다
const PROBE_FRAMES = 30;
// 긴 프레임 후보는 그 구간을 덮는 LoAF 보고가 도착한 뒤(받은 보고의 끝 ≥ 후보 끝) 판정한다. 실행 기회가 생겼을 때 후보 뒤 이만큼이 지났으면
//  더 기다리지 않고 받은 것만으로 판정한다(보장 시간이 아니다 — 긴 작업·숨김이면 더 늦다). 120ms 만 기다리던 때는 뒤에 긴 저장 프레임이 이어지면
//  관찰자 콜백이 아직 안 와 저장 시간을 GPU 탓으로 셌다(2026-11-11 2,000장 4배 잠금 진단 — docs/status/캔버스_카메라저장묶기_2026-11-11.md).
const LOAF_WAIT_MAX_MS = 1000;
// 긴 애니메이션 프레임(LoAF) 기록 — scripts 는 그 프레임에 돈 스크립트(이벤트·약속·React 렌더·rAF …)
type LoafEntry = PerformanceEntry & { scripts?: ReadonlyArray<{ invoker?: string; invokerType?: string; startTime: number; duration: number }> };
// 옛 보기 판의 귀속은 유지한다. 하나의 판은 아래에서 공통 편집 CPU 시간을 추가로 덜되 실제 renderer.draw 구간은 보존한다.
const UNRELATED_INVOKER = /^(IDB|Response\.|XMLHttpRequest|FileReader|WebSocket|BroadcastChannel)/;
const loafSupported = () => typeof PerformanceObserver !== "undefined" && !!PerformanceObserver.supportedEntryTypes?.includes("long-animation-frame");

export type { CameraSource } from "./gpuMode";

export interface GpuBoardProps {
  moveDrawing?: MovePreviewSource<{ changedPositions?: NonNullable<GpuBoardProps["positions"]>; positions: NonNullable<GpuBoardProps["positions"]>; geometry: NonNullable<GpuBoardProps["geometry"]> }>;
  contentOffset?: import("../../../lib/sceneViewport").SceneContentOffset;
  resultExportIds?: ReadonlySet<string>;
  erasedIds?: ReadonlySet<string>;
  selectionPreviewRef?: { current: ((cards: ReadonlySet<string> | null, groups: ReadonlySet<string> | null, order: readonly string[]) => void) | null };
  phase: Exclude<GpuPhase, "dom">;
  token: number;
  sceneId: string;
  model: GpuSceneModel;
  positions?: ReadonlyMap<string, { x: number; y: number }>;
  geometry?: { groups: ReadonlyMap<string, { x: number; y: number; w: number; h: number }>; lines: GpuSceneModel["lines"]; dots: GpuSceneModel["dots"] };
  bodyMoving?: () => boolean;
  interacting?: () => boolean;
  activationPending?: boolean;
  /** 덧판이 덮는 카드 — 그 카드의 GPU 그림을 감춘다(덧판이 준비된 같은 프레임) */
  hiddenId: string | null;
  hiddenIds?: ReadonlySet<string>;
  unifiedStore?: UnifiedBoardStore;
  unified?: boolean;
  hoverColor?: (id: string) => [number, number, number, number];
  onAtlasFrame?: (sceneId: string, model: GpuSceneModel, ready: (id: string) => boolean) => void;
  cameraSource: CameraSource;
  boardRef: RefObject<HTMLDivElement | null>;
  dispatch: (e: GpuModeEvent) => void;
  /** 덧판으로 띄울 카드(마우스 아래 맨 앞 카드가 120ms 머묾·앞 카드에 안 가림) 또는 null(카드 밖) */
  onHover: (cardId: string | null) => void;
  /** 덧판 안에 초점·덧판에서 연 창이 있다 — 마우스가 떠나도 덧판을 두고 새 덧판도 안 띄운다 */
  overlayPinned: boolean;
  /** 그 카드의 그림을 GPU 판이 그릴 수 없다(원본 크기를 디코드 없이 알 수 없음) — 그 카드가 있는 동안 DOM 판에 둔다 */
  onUndrawable?: (cardId: string, sceneId: string) => void;
}

const median = (xs: number[]) => {
  if (!xs.length) return Infinity;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

// 받은 썸네일 파일(압축된 그대로) — 해상도 단계가 바뀌어 다시 구울 때 같은 주소를 다시 받지 않는다. 최근 것 400개(썸네일 수십 KB 라 수십 MB 아래).
//  shortcut: 개수로만 자른다(크기 합계는 안 본다) — 큰 원본을 썸네일로 쓰는 카드가 많아지면 바이트 합계로 자를 것
const BLOB_CACHE_MAX = 400;
const blobCache = new Map<string, Promise<Blob | null>>();
function blobOf(src: string): Promise<Blob | null> {
  const hit = blobCache.get(src);
  if (hit) {
    blobCache.delete(src);
    blobCache.set(src, hit); // 최근에 쓴 것을 뒤로(오래된 것부터 버린다)
    return hit;
  }
  const p = fetch(src).then((res) => (res.ok ? res.blob() : null)).catch(() => null);
  blobCache.set(src, p);
  void p.then((b) => { if (!b) blobCache.delete(src); }); // 실패는 기억하지 않는다(다음에 다시 받는다)
  while (blobCache.size > BLOB_CACHE_MAX) blobCache.delete(blobCache.keys().next().value!);
  return p;
}

/** 그림 파일 머리 → 보이는 크기(PNG·GIF·JPEG·WebP). JPEG 의 EXIF 회전(5~8)은 가로세로를 바꾼다 — createImageBitmap 이 회전한 그림을 내기 때문.
 *  모르는 형식·잘린 머리면 null. */
export function imageSizeOf(b: Uint8Array): { w: number; h: number } | null {
  const u16 = (i: number, le = false) => (le ? b[i] | (b[i + 1] << 8) : (b[i] << 8) | b[i + 1]);
  const u32 = (i: number, le = false) => (le ? (u16(i, true) | (u16(i + 2, true) << 16)) >>> 0 : ((u16(i) << 16) | u16(i + 2)) >>> 0);
  const ascii = (i: number, n: number) => String.fromCharCode(...b.subarray(i, i + n));
  if (b.length >= 24 && b[0] === 0x89 && ascii(1, 3) === "PNG") return { w: u32(16), h: u32(20) };
  if (b.length >= 10 && ascii(0, 4) === "GIF8") return { w: u16(6, true), h: u16(8, true) };
  if (b.length >= 26 && ascii(0, 2) === "BM") return { w: Math.abs(u32(18, true) | 0), h: Math.abs(u32(22, true) | 0) };
  if (b.length >= 30 && ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") {
    const kind = ascii(12, 4);
    if (kind === "VP8 ") return { w: u16(26, true) & 0x3fff, h: u16(28, true) & 0x3fff };
    if (kind === "VP8L") return { w: 1 + (((b[22] & 0x3f) << 8) | b[21]), h: 1 + (((b[24] & 0x0f) << 10) | (b[23] << 2) | ((b[22] & 0xc0) >> 6)) };
    if (kind === "VP8X") return { w: 1 + (b[24] | (b[25] << 8) | (b[26] << 16)), h: 1 + (b[27] | (b[28] << 8) | (b[29] << 16)) };
    return null;
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let turned = false;
    for (let i = 2; i + 9 < b.length; ) {
      if (b[i] !== 0xff) return null;
      const m = b[i + 1];
      if (m === 0xff) { i += 1; continue; } // 채움 바이트
      const len = u16(i + 2);
      if (m === 0xe1 && ascii(i + 4, 6) === "Exif\0\0") {
        // EXIF 방향(0x0112) — TIFF 머리의 바이트 순서·IFD0 항목에서 찾는다
        const t = i + 10, le = ascii(t, 2) === "II";
        const ifd = t + u32(t + 4, le);
        const n = ifd + 2 <= b.length ? u16(ifd, le) : 0;
        for (let k = 0; k < n && ifd + 2 + k * 12 + 10 <= b.length; k++) {
          const e = ifd + 2 + k * 12;
          if (u16(e, le) === 0x0112) turned = u16(e + 8, le) >= 5;
        }
      }
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
        const h = u16(i + 5), w = u16(i + 7);
        return turned ? { w: h, h: w } : { w, h };
      }
      i += 2 + len;
    }
  }
  return null;
}

const JPEG_FULL_SCAN_MAX = 64 * 1024 * 1024;
/** 원본 크기를 디코드 없이 알 수 없는 그림 — GPU 판이 예산 안에서 그릴 수 없다(그 카드가 있는 동안 DOM 판에 둔다, 계약 mode '그릴 수 없는 카드') */
export const UNDRAWABLE = "undrawable" as const;

/** 이미지 주소 → maxW×maxH 상자 안에 비율을 지켜 맞춘 비트맵(아틀라스가 예약한 크기를 넘으면 그 굽기가 실패한다). 받지 못하면 null(빗금 자리 —
 *  DOM 판도 깨진 그림), 원본 크기를 디코드 없이 알 수 없으면 UNDRAWABLE. */
export async function decodeImage(src: string, maxW: number, maxH: number): Promise<ImageBitmap | null | typeof UNDRAWABLE> {
  try {
    const blob = await blobOf(src);
    if (!blob) return null;
    const W = Math.max(1, Math.floor(maxW)), H = Math.max(1, Math.floor(maxH));
    if (blob.type === "image/svg+xml") {
      // SVG 는 createImageBitmap(blob) 이 못 읽는다(크롬) — 그림 요소로 읽어 크기를 안 뒤 상자까지 맞춘다(생성 중·빈 생성 카드의 로고).
      //  shortcut: 그림 요소가 SVG 를 원본 크기로 그려 둘 수 있다 — 지금 쓰는 SVG 는 앱 로고뿐이라 작다, 큰 SVG 레퍼런스가 생기면 width·height 속성을 먼저 읽을 것
      const url = URL.createObjectURL(blob);
      try {
        const img = new Image();
        img.src = url;
        await img.decode();
        const nw = img.naturalWidth || W, nh = img.naturalHeight || H;
        const k = Math.min(W / nw, H / nh);
        return await createImageBitmap(img, { resizeWidth: Math.max(1, Math.floor(nw * k)), resizeHeight: Math.max(1, Math.floor(nh * k)), resizeQuality: "high" });
      } finally {
        URL.revokeObjectURL(url);
      }
    }
    // 파일 머리에서 원본 크기(회전 반영)를 먼저 읽어 처음 디코드부터 두 변을 상자 안으로 — 폭만 주거나 원본을 먼저 디코드하면 긴 그림은 상자를 넘는
    //  비트맵이 예산 밖에서 생겼다(2048×16384 = 128MiB, Codex 리뷰 2~4차). 크게 늘리지는 않는다(그릴 때 늘린다).
    let size = imageSizeOf(new Uint8Array(await blob.slice(0, 1024 * 1024).arrayBuffer()));
    if (!size && blob.size > 1024 * 1024 && blob.size <= JPEG_FULL_SCAN_MAX && blob.type !== "image/png")
      size = imageSizeOf(new Uint8Array(await blob.arrayBuffer())); // 메타데이터가 길어 크기 정보가 1MiB 뒤에 있는 JPEG — 압축된 파일만 읽는다(디코드 아님)
    // 크기를 모르면 디코드하지 않는다 — 원본 디코드는 예산 밖 메모리를 썼다(Codex 리뷰 4차). 빗금으로 그리면 정보가 빠진 채 보기 모드에
    //  들어가므로(리뷰 6차) '그릴 수 없음'으로 돌려 그 카드가 있는 동안 DOM 판에 둔다. GPU 판이 읽는 주소는 대개 서버 JPEG 썸네일이라 드물다.
    if (!size || !(size.w > 0) || !(size.h > 0)) return UNDRAWABLE;
    const k = Math.min(1, W / size.w, H / size.h);
    return await createImageBitmap(blob, { resizeWidth: Math.max(1, Math.floor(size.w * k)), resizeHeight: Math.max(1, Math.floor(size.h * k)), resizeQuality: "high" });
  } catch {
    return null;
  }
}

const makeCanvas = (w: number, h: number): HTMLCanvasElement | OffscreenCanvas => {
  if (typeof OffscreenCanvas !== "undefined") return new OffscreenCanvas(w, h);
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
};

const noSubscribe = () => () => {};
const noHidden = () => undefined;

export function GpuBoard(props: GpuBoardProps) {
  const hidden = useSyncExternalStore(props.unifiedStore?.subscribe ?? noSubscribe, props.unifiedStore?.getSnapshot ?? noHidden);
  if (hidden) props = { ...props, hiddenIds: hidden };
  const preparedCache = useRef<{ model: GpuSceneModel; requests: AtlasRequest[]; byId: Map<string, AtlasRequest>;
    owned: Map<string, string[]>; cards: Map<string, GpuSceneModel["cards"][number]> } | null>(null);
  const prepared = useMemo(() => {
    const delta = props.unified ? gpuScenePatch(props.model) : undefined, before = preparedCache.current;
    if (delta && before?.model.cards === delta.base) {
      const byId = new Map(before.byId), owned = new Map(before.owned), cards = new Map(before.cards);
      for (const card of delta.cards) { cards.set(card.id, card); owned.delete(card.id); }
      for (const quad of delta.quads) if (quad.owner) { const ids = owned.get(quad.owner) ?? []; ids.push(quad.id); owned.set(quad.owner, ids); }
      const sizes = new Map([...delta.cards, ...delta.quads].map(item => [item.id, item.w]));
      for (const id of delta.removed) byId.delete(id);
      const patchRequests = delta.requests.map(r => ({ ...r, scale: (sizes.get(r.id) ?? r.w) / r.w }));
      for (const request of patchRequests) byId.set(request.id, request);
      return { requests: props.model.requests.map(r => byId.get(r.id)!), byId, owned, cards, patchRequests };
    }
    const sizes = new Map([...props.model.cards, ...props.model.quads].map(card => [card.id, card.w]));
    const requests = props.unified ? props.model.requests.map(r => ({ ...r, scale: (sizes.get(r.id) ?? r.w) / r.w })) : props.model.requests;
    const byId = new Map(requests.map(r => [r.id, r]));
    const owned = new Map<string, string[]>();
    for (const quad of props.model.quads) if (quad.owner) {
      const ids = owned.get(quad.owner) ?? [];
      ids.push(quad.id); owned.set(quad.owner, ids);
    }
    return { requests, byId, owned, cards: new Map(props.model.cards.map(c => [c.id, c])), patchRequests: undefined as AtlasRequest[] | undefined };
  }, [props.model, props.unified]);
  preparedCache.current = { model: props.model, ...prepared };
  const preparedRef = useRef(prepared); preparedRef.current = prepared;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const live = useRef(props);
  live.current = props;
  const st = useRef({
    renderer: null as GpuRenderer | null,
    atlas: null as CardAtlas | null,
    failed: false,
    raf: 0,
    dirty: true,
    size: { width: 0, height: 0 },
    // 보이는 카메라(화면 맞춤 미끄러짐 중엔 사이 값) · 미끄러짐
    shown: null as SceneCamera | null,
    drawn: null as SceneCamera | null, // 마지막으로 그린 카메라(미끄러짐 출발점)
    slide: null as { from: SceneCamera; start: number; ms: number } | null,
    lastCameraAt: -Infinity,
    lastFrameAt: 0,
    synced: { z: 0, x: 0, y: 0, scale: 0, model: null as GpuSceneModel | null, w: 0, h: 0 },
    generation: 0,
    sceneId: "",
    preparedSent: -1,
    probeSent: -1,
    probe: null as { token: number; medianMs: number } | null, // 끝난 검사 — 카메라가 쉴 때 알린다
    hit: null as HitIndex | null,
    hover: { id: null as string | null, timer: 0 },
    // 25% 이하 단순화 — 판 안에서 정한다(React 상태로 두면 경계를 넘을 때마다 SceneBoard 가 통째로 다시 그려졌다: 11-11 실측 83ms 프레임)
    lowLod: false,
    lodTimer: 0,
    geometryTimer: 0,
    geometryPending: false,
    sceneDirty: false, // 단순화가 바뀌어 버퍼를 다시 채울 것
    bakedPrev: false, // 바로 앞 프레임에 구웠다 — 그 프레임 간격은 GPU 느림 판정에 세지 않는다
    texPeak: 0,
    cpuPeak: 0,
    longFrames: [] as number[],
    slowDrawFrames: [] as number[],
    slowCheck: null as object | null,
    slowCheckUntil: 0,
    longCandidates: [] as Array<{ from: number; to: number }>,
    loafOn: false,
    loafObs: null as PerformanceObserver | null,
    loaf: [] as Array<{ start: number; end: number }>, // GPU 판과 무관한 일(저장·네트워크 응답 해석) 스크립트가 돈 구간
    drawSpans: [] as Array<{ start: number; end: number }>, // 이벤트/React 안에서 직접 그린 구간은 CPU 공제에 섞지 않는다.
    loafSeenUntil: 0, // 받은 LoAF 보고의 가장 늦은 끝 — 이보다 앞에서 끝난 긴 프레임의 보고는 도착했다
    timedOut: [] as Array<{ from: number; to: number; unrelated: number; late: number }>, // 보고 없이 상한으로 센 후보(판정 때 던 시간·늦게 온 덜 시간) — 늦은 보고로 50ms 이하가 되면 진단에 센다
    loafLate: 0, // 위 늦은 보고 오판 수(진단 — canvas 의 data-loaf-late)
  });

  const fail = (reason: "creation" | "memory" | "context-lost" | "slow-frames") => {
    const s = st.current;
    if (s.failed) return;
    s.failed = true;
    live.current.dispatch({ type: "failure", reason });
  };

  const camera = (): GpuCamera => {
    const s = st.current;
    const c = s.shown ?? live.current.cameraSource.getSnapshot();
    const offset = live.current.contentOffset?.getSnapshot();
    return { z: c.z, x: c.x + (offset?.x ?? 0) * c.z, y: c.y + (offset?.y ?? 0) * c.z, dpr: window.devicePixelRatio || 1, width: s.size.width, height: s.size.height };
  };

  // 모습 자료는 제자리에 두고 판정·가시성은 지금 자리를 본다.
  const positioned = <T extends { x: number; y: number }>(box: T, owner: string | undefined): T => {
    const positions = live.current.moveDrawing?.getSnapshot()?.positions ?? live.current.positions;
    const point = owner && positions?.get(owner), base = owner && preparedRef.current.cards.get(owner);
    return point && base ? { ...box, x: box.x + point.x - base.x, y: box.y + point.y - base.y } : box;
  };
  const currentHit = (x: number, y: number): HitBox | null => st.current.hit ? hitTop(st.current.hit, x, y) : null;
  /** 보이는 카드 id — 화면 범위의 반만큼 더 넓게(곧 보일 카드를 먼저 굽는다) */
  const visibleIds = (c: GpuCamera, model: GpuSceneModel): Set<string> => {
    const mx = c.width / c.z / 2, my = c.height / c.z / 2;
    const l = -c.x / c.z - mx, t = -c.y / c.z - my, r = (c.width - c.x) / c.z + mx, b = (c.height - c.y) / c.z + my;
    const ids = new Set<string>();
    for (const base of model.cards) { const card = positioned(base, base.id); if (card.x <= r && card.x + card.w >= l && card.y <= b && card.y + card.h >= t) ids.add(card.id); }
    const geometry = live.current.moveDrawing?.getSnapshot()?.geometry ?? live.current.geometry;
    for (const base of model.quads) { const group = base.group && geometry?.groups.get(base.group);
      const origin = base.group && model.rects.find(r => r.group === base.group);
      const q = group && origin ? { ...base, x: base.x + group.x - origin.x, y: base.y + group.y - origin.y } : positioned(base, base.owner); if (q.x <= r && q.x + q.w >= l && q.y <= b && q.y + q.h >= t) ids.add(q.id); }
    return ids;
  };

  /** 아틀라스에 지금 요청·보이는 카드·배율을 알린다 — 모델이 바뀌었거나 화면이 꽤 움직였을 때만(매 프레임 아님).
   *  해상도 단계는 카메라가 쉰 뒤(150ms)에만 바꾼다 — 줌 도중 단계가 바뀔 때마다 보이는 카드를 모두 다시 구우면 그 굽기가 줌 프레임을 먹었다
   *  (11-11 격리 실측: 메인 2~3배). 줌 도중엔 옛 그림을 늘리거나 줄여 그린다. */
  const syncAtlas = (force: boolean) => {
    const s = st.current;
    const { model } = live.current;
    if (!s.atlas) return;
    const c = camera();
    const resting = performance.now() - s.lastCameraAt >= REST_MS;
    const scale = resting || !s.synced.scale ? c.z * c.dpr : s.synced.scale;
    const moved = Math.abs(c.x - s.synced.x) + Math.abs(c.y - s.synced.y) > Math.max(c.width, c.height) * 0.25;
    const zoomed = !s.synced.z || Math.abs(Math.log(c.z / s.synced.z)) > 0.1;
    const retier = atlasTier(scale, live.current.unified) !== atlasTier(s.synced.scale, live.current.unified);
    if (!force && s.synced.model === model && !moved && !zoomed && !retier && s.synced.w === c.width && s.synced.h === c.height) return;
    const before = s.synced;
    s.synced = { z: c.z, x: c.x, y: c.y, scale, model, w: c.width, h: c.height };
    try {
      const delta = live.current.unified ? gpuScenePatch(model) : undefined;
      const patchRequests = preparedRef.current.patchRequests;
      if (delta && before.model?.cards === delta.base && patchRequests && before.x === c.x && before.y === c.y && before.z === c.z
        && before.w === c.width && before.h === c.height && before.scale === scale) {
        const visible = visibleIds(c, { ...model, cards: delta.cards, quads: delta.quads });
        live.current.hiddenIds?.forEach(id => { visible.add(id); preparedRef.current.owned.get(id)?.forEach(key => visible.add(key)); });
        if (s.atlas.patch?.(patchRequests, delta.removed, visible, scale, s.generation, c.dpr)) return;
      }
      const visible = visibleIds(c, model);
      live.current.hiddenIds?.forEach(id => visible.add(id)); // 교체 대기 카드는 화면 밖이어도 최신 해상도로 굽는다
      live.current.hiddenIds?.forEach(id => preparedRef.current.owned.get(id)?.forEach(key => visible.add(key)));
      s.atlas.sync(preparedRef.current.requests, visible, scale, s.generation, c.dpr);
    } catch {
      fail("memory");
    }
  };

  const scheduleGeometryAtlas = () => {
    const s = st.current;
    if (!s.geometryPending) return;
    clearTimeout(s.geometryTimer);
    s.geometryTimer = window.setTimeout(() => {
      if (s.failed || !s.renderer || !s.atlas) return;
      if (live.current.bodyMoving?.() || live.current.boardRef.current?.classList.contains("dragging") || performance.now() - s.lastCameraAt < REST_MS) {
        scheduleGeometryAtlas(); return;
      }
      s.geometryPending = false;
      syncAtlas(true); kick();
    }, REST_MS);
  };

  const cardReady = (id: string): boolean => {
    const { byId, owned } = preparedRef.current;
    const ready = (key: string) => { const request = byId.get(key); return !!request && !!st.current.atlas?.isReady(request); };
    return ready(id) && (owned.get(id) ?? []).every(ready);
  };
  const notifyReady = () => {
    const p = live.current;
    p.onAtlasFrame?.(p.sceneId, p.model, cardReady);
  };

  const allVisibleBaked = (): boolean => {
    const s = st.current;
    if (!s.atlas) return false;
    const ids = visibleIds(camera(), live.current.model);
    for (const r of live.current.model.requests) if (ids.has(r.id) && !s.atlas.lookup(r.id)) return false;
    return true;
  };

  const kick = () => {
    const s = st.current;
    if (!s.raf && !s.failed) s.raf = requestAnimationFrame(frame);
  };

  /** 긴 프레임 후보를 판정해 센다 — 간격에서 GPU 판과 무관한 일(저장·네트워크 응답 해석)의 시간을 덜고도 50ms 를 넘으면 센다(섞인 프레임의
   *  판 지연도 놓치지 않게). 2,060장 실측에서 이동 직후의 씬 저장(IndexedDB·응답 JSON 80~150ms)을 GPU 탓으로 세어 1배에서도 잠겼다(11-11 LoAF 진단).
   *  하나의 판은 LoAF가 누락하는 GC/작은 스크립트와 GPU 대기를 구별할 수 없어, draw 또는 GPU 재검사 근거도 요구한다. */
  const overlap = (c: { from: number; to: number }, e: { start: number; end: number }) => Math.max(0, Math.min(e.end, c.to) - Math.max(e.start, c.from));
  /** LoAF 보고 받기 — 관찰자 콜백과 판정 직전 takeRecords 가 같이 쓴다 */
  const collectLoaf = (entries: readonly PerformanceEntry[]) => {
    const s = st.current;
    for (const e of entries as LoafEntry[]) {
      s.loafSeenUntil = Math.max(s.loafSeenUntil, e.startTime + e.duration);
      for (const x of e.scripts ?? []) {
        const sharedCpu = live.current.unified && (x.invokerType === "event-listener" || x.invoker === "MessagePort.onmessage");
        if (!UNRELATED_INVOKER.test(x.invoker ?? "") && !sharedCpu) continue;
        let segments = [{ start: x.startTime, end: x.startTime + x.duration }];
        if (sharedCpu) for (const draw of s.drawSpans) {
          if (draw.start >= x.startTime + x.duration) break;
          if (draw.end <= x.startTime) continue;
          segments = segments.flatMap(seg => {
            if (draw.end <= seg.start || draw.start >= seg.end) return [seg];
            return [
              ...(draw.start > seg.start ? [{ start: seg.start, end: draw.start }] : []),
              ...(draw.end < seg.end ? [{ start: draw.end, end: seg.end }] : []),
            ];
          });
        }
        for (const seg of segments) {
          s.loaf.push(seg);
          // 상한으로 세었던 후보에 덜 일이 늦게 왔다 — 덜고 나니 50ms 이하로 떨어지면(판정이 뒤집힘) 한 번 센다(판이 잠겨 내려간 뒤의 보고는 여기서 못 센다 — 진단 사본의 바깥 관찰자 몫)
          for (let i = 0; i < s.timedOut.length; i++) {
            const c = s.timedOut[i];
            c.late += overlap(c, seg);
            if (c.to - c.from - c.unrelated - c.late > LONG_FRAME_MS) continue;
            s.timedOut.splice(i--, 1);
            s.loafLate += 1;
            canvasRef.current?.setAttribute("data-loaf-late", String(s.loafLate));
          }
        }
      }
    }
    const now = performance.now();
    // 판정을 기다리는 후보와 겹칠 수 있는 기록은 오래돼도 남긴다 — 숨었다 오래 뒤 돌아와도 받은 저장 시간을 덜고 판정하게(Codex 독립 리뷰 P2)
    const keepFrom = Math.min(now - 15_000, ...s.longCandidates.map((c) => c.from));
    s.loaf = s.loaf.filter((x) => x.end >= keepFrom);
    s.timedOut = s.timedOut.filter((c) => now - c.to < 15_000);
  };
  const confirmSlowGpu = (at: number) => {
    const s = st.current, renderer = s.renderer;
    if (!renderer || s.slowCheck) return;
    const ticket = {}, generation = s.generation, { sceneId, token } = live.current;
    s.slowCheck = ticket; s.longFrames = [];
    const complete = (samples: number[]) => {
      if (s.slowCheck !== ticket) return;
      s.slowCheck = null; s.slowCheckUntil = performance.now();
      const p = live.current;
      if (s.failed || s.renderer !== renderer || s.generation !== generation || p.sceneId !== sceneId || p.token !== token || !p.unified || p.phase !== "gpu") return;
      // 완료 통보 지연/질의 실패는 CPU 부하일 수도 있다. 유효한 GPU 표본 세 개가 모두 기준을 넘을 때만 잠근다.
      if (s.slowCheckUntil - at <= LONG_FRAME_WINDOW_MS && samples.length === LONG_FRAME_LIMIT
        && samples.every(ms => Number.isFinite(ms) && ms > LONG_FRAME_MS)) fail("slow-frames");
    };
    void renderer.timeGpu(LONG_FRAME_LIMIT).then(complete, () => complete([]));
  };
  const judgeLongFrames = (now: number): boolean => {
    const s = st.current;
    if (live.current.unified && live.current.phase !== "gpu") {
      s.longCandidates = []; s.longFrames = []; s.slowDrawFrames = []; s.slowCheck = null;
      return false;
    }
    if (!s.longCandidates.length) return false;
    if (s.loafObs) {
      try { collectLoaf(s.loafObs.takeRecords()); } catch { /* 관찰자가 끊겼다 — 받은 것만으로 */ }
    }
    // 발생 순서대로 한 번씩 — 앞 후보가 아직 보고를 기다리면 뒤 후보도 기다린다
    while (s.longCandidates.length) {
      const c = s.longCandidates[0];
      const arrived = !s.loafOn || s.loafSeenUntil >= c.to;
      if (!arrived && now - c.to < LOAF_WAIT_MAX_MS) break;
      s.longCandidates.shift();
      // 그 간격과 실제로 겹친 시간만 던다(스크립트 구간 단위 — 두 간격에 걸친 일을 두 번 덜지 않는다, Codex 리뷰 2차)
      const unrelated = s.loaf.reduce((sum, e) => sum + overlap(c, e), 0);
      if (c.to - c.from - unrelated <= LONG_FRAME_MS) continue;
      if (live.current.unified) {
        if (s.drawSpans.reduce((sum, span) => sum + overlap(c, span), 0) > LONG_FRAME_MS) {
          s.slowDrawFrames = s.slowDrawFrames.filter(t => c.to - t <= LONG_FRAME_WINDOW_MS);
          s.slowDrawFrames.push(c.to);
          if (s.slowDrawFrames.length >= LONG_FRAME_LIMIT) { fail("slow-frames"); return true; }
        }
        // 진단용 그리기/결과를 기다린 간격으로 재검사를 연쇄 실행하지 않는다.
        if (s.slowCheck || c.from < s.slowCheckUntil) continue;
      }
      if (!arrived) s.timedOut.push({ ...c, unrelated, late: 0 }); // 보고 없이 상한으로 센 후보 — 늦은 보고가 판정을 뒤집는지 본다
      s.longFrames = s.longFrames.filter((t) => c.to - t <= LONG_FRAME_WINDOW_MS);
      s.longFrames.push(c.to);
      if (s.longFrames.length >= LONG_FRAME_LIMIT) {
        if (live.current.unified) { confirmSlowGpu(c.to); continue; }
        fail("slow-frames");
        return true;
      }
    }
    return false;
  };

  /** 버퍼를 다시 채운다 — 덧판이 덮는 카드는 감추고, 25% 이하면 hideLow 조각(결과 수 배지·폴더 이름표·회색 끝 점)을 뺀다 */
  const applyScene = () => {
    const s = st.current;
    if (!s.renderer) return;
    const { model, hiddenId } = live.current;
    const display = live.current.moveDrawing?.getSnapshot();
    const currentGeometry = display?.geometry ?? live.current.geometry;
    const geometry = live.current.unified ? currentGeometry : undefined;
    const positions = display?.positions ?? live.current.positions;
    const full = s.renderer.setScene({
      cards: model.cards, lines: geometry?.lines ?? model.lines, rects: model.rects, dots: geometry?.dots ?? model.dots, quads: model.quads,
      gridColor: [0, 0, 0, 0], // 점 격자는 DOM 층 그대로(.scene-grid)
    }, live.current.unified, live.current.unified ? gpuScenePatch(model) : undefined);
    if (full !== false && live.current.unified && window.__mvhubUnifiedProbe) window.__mvhubUnifiedProbe.sceneUploads = (window.__mvhubUnifiedProbe.sceneUploads ?? 0) + 1;
    if (positions) s.renderer.setPositions(positions);
    if (currentGeometry) {
      s.renderer.setGroups(currentGeometry.groups);
      if (!live.current.unified) s.renderer.setConnections(currentGeometry.lines, currentGeometry.dots, false);
    }
    s.renderer.setHidden(live.current.hiddenIds ?? hiddenId);
    s.renderer.setResultExport(live.current.resultExportIds);
    s.renderer.setErasing(live.current.erasedIds);
    if (live.current.unified && s.hover.id) s.renderer.setHovered(s.hover.id, live.current.hoverColor?.(s.hover.id));
    s.renderer.setLowLod(s.lowLod);
  };

  const drawNow = () => {
    const s = st.current;
    if (!s.renderer || !s.atlas || s.failed || live.current.phase === "preparing") {
      st.current.dirty = true;
      return;
    }
    const c = camera();
    const start = live.current.unified ? performance.now() : null;
    s.renderer.draw(c, s.atlas.lookup);
    if (start !== null) {
      const end = performance.now();
      if (end > start) s.drawSpans.push({ start, end });
      const keepFrom = Math.min(end - 15_000, ...s.longCandidates.map(candidate => candidate.from));
      while (s.drawSpans.length && s.drawSpans[0].end < keepFrom) s.drawSpans.shift();
    }
    s.drawn = { z: c.z, x: c.x, y: c.y };
    s.dirty = false;
  };

  function frame(now: number) {
    const s = st.current;
    s.raf = 0;
    if (s.failed || !s.renderer || !s.atlas) return;
    const p = live.current;
    const gap = s.lastFrameAt ? now - s.lastFrameAt : 0;
    s.lastFrameAt = now;
    // 미끄러짐(화면 맞춤) — 보이는 카메라를 목표로 이끈다
    if (s.slide) {
      const target = p.cameraSource.getSnapshot();
      const k = Math.min(1, (now - s.slide.start) / s.slide.ms);
      const e = k * k * (3 - 2 * k);
      const f = s.slide.from;
      s.shown = { z: f.z + (target.z - f.z) * e, x: f.x + (target.x - f.x) * e, y: f.y + (target.y - f.y) * e };
      if (k >= 1) {
        s.slide = null;
        s.shown = null;
      }
      s.dirty = true;
    }
    if (s.sceneDirty) {
      // 단순화 경계를 넘었다 — 유니폼 하나만 바꾼다(버퍼 전체를 다시 채우면 축소 도중 그 프레임이 34~83ms 였다: 11-11 실측)
      s.sceneDirty = false;
      s.renderer.setLowLod(s.lowLod);
      s.dirty = true;
    }
    // 조작 중(카메라가 움직인 뒤 150ms 안)에는 굽지 않는다 — 이미 구운 그림을 늘리거나 줄여 그리고, 쉬면 또렷하게 다시 굽는다.
    //  굽기는 프레임 예산(4ms) 안이라도 느린 PC 에서는 그만큼 길어져 움직이는 프레임을 먹었다(11-11 격리 실측: CPU 4배에서 느린 GPU 잠금).
    const interacting = now - s.lastCameraAt < REST_MS || !!p.interacting?.();
    let uploaded = 0, pending = 0, baked = 0;
    if (!interacting) {
      syncAtlas(false);
      try {
        const r = s.atlas.tick();
        uploaded = r.uploadedPx;
        pending = r.pending;
        baked = r.baked;
      } catch {
        fail("memory");
        return;
      }
    } else pending = 1; // 쉬면 다시 돈다
    if (p.unified && (baked > 0 || uploaded > 0)) notifyReady();
    // 실제 할당 최고점(계약 gpu-env ④) — 텍스처 합계·CPU 굽기 버퍼(비트맵 포함). 아틀라스·렌더러가 할당하는 순간마다 적어 둔 값을 읽는다
    //  (tick 이 끝난 뒤의 합계는 그 사이 잡았다 놓은 굽기 캔버스를 놓친다 — 11-11 리뷰). 늘 때만 canvas 속성에 적는다(실측 도구가 읽는다)
    const tex = s.renderer.texturePeak(), cpu = s.atlas.cpuPeak();
    if (tex > s.texPeak || cpu > s.cpuPeak) {
      s.texPeak = Math.max(s.texPeak, tex);
      s.cpuPeak = Math.max(s.cpuPeak, cpu);
      canvasRef.current?.setAttribute("data-tex-peak", String(s.texPeak));
      canvasRef.current?.setAttribute("data-cpu-peak", String(s.cpuPeak));
    }
    if ((s.dirty || uploaded > 0) && p.phase !== "preparing") {
      drawNow();
    }
    const resting = now - s.lastCameraAt >= REST_MS;
    if (p.phase === "preparing" && s.preparedSent !== p.token && resting && allVisibleBaked()) {
      s.preparedSent = p.token;
      p.dispatch({ type: "prepared", token: p.token });
    }
    if (p.phase === "probing" && s.probeSent !== p.token) {
      s.probeSent = p.token;
      const token = p.token;
      s.renderer.draw(camera(), s.atlas.lookup); // 검사는 마지막 그린 카메라로 30번
      // 표본이 정확히 30개·모두 유한해야 중앙값을 믿는다 — 몇 개 뒤 끊긴 짧은 배열([1, 1, ∞] → 중앙값 1)이 검사를 통과했다(11-11 리뷰). 거부·모자람 = 느린 GPU.
      void s.renderer.timeGpu(PROBE_FRAMES)
        .then((ms) => (ms.length === PROBE_FRAMES && ms.every(Number.isFinite) ? median(ms) : Infinity), () => Infinity)
        .then((medianMs) => {
          if (st.current.failed) return;
          st.current.probe = { token, medianMs };
          kick();
        });
    }
    // 검사 결과는 카메라가 쉬고(150ms) 화면을 끌고 있지 않을 때 알린다 — 검사 도중 시작한 이동·줌 사이에 판을 바꾸지 않는다(계약 transition)
    if (s.probe && (s.probe.token !== p.token || p.phase !== "probing")) s.probe = null;
    const transitionReady = resting && !s.slide && !p.boardRef.current?.hasAttribute("data-panning") && (!p.unified || !p.interacting?.());
    if (s.probe && transitionReady) {
      p.dispatch({ type: "probe", token: s.probe.token, medianMs: s.probe.medianMs });
      s.probe = null;
    }
    if (p.unified && p.phase === "probing" && p.activationPending && transitionReady)
      p.dispatch({ type: "activate", token: p.token });
    // 조작 중 긴 프레임(최근 10초 3번이면 잠근다 — 느린 GPU 판정). 판 안에서 세고, 기준에 닿을 때 한 번만 모드에 알린다 —
    //  긴 프레임마다 모드 상태를 바꾸면 SceneBoard 가 그때마다 다시 그려져 그것이 또 긴 프레임을 만들었다(11-11 CPU 4배 이동 중 잠금 연쇄).
    //  바로 앞 프레임에 구웠으면 세지 않는다: 그 간격은 CPU 굽기(쉰 뒤 다시 굽기)라 GPU 가 느린 것이 아니다.
    if (p.phase === "gpu" && gap > LONG_FRAME_MS && now - s.lastCameraAt < INTERACT_WINDOW_MS && !s.bakedPrev) s.longCandidates.push({ from: now - gap, to: now });
    if (judgeLongFrames(now)) return;
    s.bakedPrev = baked > 0 || uploaded > 0;
    const busy = pending > 0 || s.dirty || !!s.slide || !!s.probe || (p.phase === "probing" && p.activationPending) || s.longCandidates.length > 0 || (p.phase === "preparing" && s.preparedSent !== p.token) || now - s.lastCameraAt < INTERACT_WINDOW_MS;
    if (busy) kick();
    else s.lastFrameAt = 0; // 쉬는 동안의 간격을 다음 프레임의 긴 프레임으로 세지 않게
  }

  // 렌더러·아틀라스 — 마운트 동안 하나(모드가 dom 으로 가면 SceneBoard 가 이 칸을 내려 모두 놓는다)
  useLayoutEffect(() => {
    const s = st.current;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const renderer = createGpuRenderer(canvas, { onContextLost: () => fail("context-lost") });
    if (!renderer) {
      fail("creation");
      return;
    }
    s.renderer = renderer;
    // 그릴 수 없는 그림 — 아틀라스가 지금 작업(취소·세대 검사 통과)일 때만 알린다. 어느 카드인지는 SceneBoard 가 카드 단위로 기억한다(그 카드가 바뀌면 풀림)
    s.atlas = createCardAtlas({ uploader: renderer, now: () => performance.now(), makeCanvas, decode: decodeImage, physicalScale: props.unified,
      onUndrawable: (id) => { if (!s.failed) live.current.onUndrawable?.(id, s.sceneId); } });
    s.lowLod = Math.round(live.current.cameraSource.getSnapshot().z * 100) <= SCENE_LOD_PCT;
    const board = live.current.boardRef.current;
    const measure = () => {
      const rect = board?.getBoundingClientRect();
      s.size = { width: rect?.width ?? 0, height: rect?.height ?? 0 };
      s.dirty = true;
      kick();
    };
    measure();
    const ro = board ? new ResizeObserver(measure) : null;
    if (board) ro!.observe(board);
    // 긴 프레임의 까닭 — GPU 판과 무관한 일(저장·네트워크 응답 해석)의 스크립트 시간을 프레임마다 적어 둔다(최근 15초).
    //  다시 설정될 때(StrictMode) 앞 관찰자의 기록이 섞이지 않게 비우고, 만들거나 observe 하다 실패하면 덜지 않고 판정하는 길로 간다.
    s.loaf = [];
    s.drawSpans = [];
    s.loafSeenUntil = 0;
    s.timedOut = [];
    s.loafOn = false;
    s.loafObs = null;
    if (loafSupported()) {
      try {
        const obs = new PerformanceObserver((list) => {
          collectLoaf(list.getEntries());
          if (s.longCandidates.length) kick();
        });
        obs.observe({ type: "long-animation-frame" });
        s.loafObs = obs;
        s.loafOn = true;
      } catch {
        s.loafObs = null;
        s.loafOn = false;
      }
    }
    // 숨었다 돌아오면 프레임 간격 기준을 새로 잡는다 — 숨은 동안 멈춘 시간을 긴 프레임으로 세지 않게(숨기 전 후보는 돌아온 뒤 차례대로 판정)
    const onVisibility = () => {
      if (document.visibilityState === "visible") s.lastFrameAt = 0;
    };
    document.addEventListener("visibilitychange", onVisibility);
    // 마지막 걸음 뒤 오래 잡고 있어도 놓는 프레임에는 굽지 않는다.
    window.addEventListener("mouseup", scheduleGeometryAtlas);
    window.addEventListener("blur", scheduleGeometryAtlas);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("mouseup", scheduleGeometryAtlas);
      window.removeEventListener("blur", scheduleGeometryAtlas);
      s.loafObs?.disconnect();
      s.loafObs = null;
      s.loafOn = false;
      ro?.disconnect();
      if (s.raf) cancelAnimationFrame(s.raf);
      s.raf = 0;
      clearTimeout(s.hover.timer);
      clearTimeout(s.lodTimer);
      clearTimeout(s.geometryTimer);
      s.atlas?.dispose();
      s.slowCheck = null;
      renderer.destroy();
      s.atlas = null;
      s.renderer = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 카메라 — 바뀔 때마다 한 번 그린다(화면 맞춤이면 마지막으로 그린 카메라에서 같은 시간 동안 미끄러진다)
  useLayoutEffect(() => props.contentOffset?.subscribe(() => { st.current.dirty = true; drawNow(); }), [props.contentOffset]);
  useEffect(() => {
    return props.cameraSource.subscribe((transitionMs) => {
      const s = st.current;
      const now = performance.now();
      s.dirty = true;
      if (transitionMs < 0) {
        // 기기 배율만 바뀌었다 — 다시 그리고(해상도) 굽기 단계를 맞추되 조작으로 세지 않는다
        kick();
        return;
      }
      if (live.current.unified) { s.slide = null; s.shown = null; }
      else if (transitionMs > 0) s.slide = { from: s.drawn ?? props.cameraSource.getSnapshot(), start: now, ms: transitionMs };
      s.lastCameraAt = now;
      // 머무는 중이던 덧판 예약을 버린다 — 포인터 아래에서 카드가 떠나도 120ms 뒤에 그 카드 덧판이 떴다(Codex 리뷰 2차)
      clearTimeout(s.hover.timer);
      s.hover.id = null;
      if (live.current.unified) s.renderer?.setHovered(null);
      // 25% 이하 단순화 — 숨기기는 바로, 다시 보이기는 배율이 150ms 쉰 뒤(useSceneViewport 의 data-lod-low 와 같은 규칙)
      const low = Math.round(props.cameraSource.getSnapshot().z * 100) <= SCENE_LOD_PCT;
      if (low) {
        clearTimeout(s.lodTimer);
        if (!s.lowLod) { s.lowLod = true; s.sceneDirty = true; }
      } else if (s.lowLod) {
        clearTimeout(s.lodTimer);
        s.lodTimer = window.setTimeout(() => { s.lowLod = false; s.sceneDirty = true; kick(); }, LOD_SHOW_MS);
      }
      if (live.current.unified) drawNow();
      kick();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.cameraSource]);

  // 씬이 바뀌면 세대를 올려 늦게 온 디코드·굽기를 버린다
  useEffect(() => {
    const s = st.current;
    if (s.sceneId === props.sceneId) return;
    s.sceneId = props.sceneId;
    s.generation += 1;
    if (props.unified) {
      s.slowCheck = null; s.slowCheckUntil = 0;
      s.longFrames = []; s.slowDrawFrames = []; s.longCandidates = []; s.drawSpans = [];
    }
    clearTimeout(s.geometryTimer); s.geometryPending = false;
    s.atlas?.reset(s.generation);
    s.synced.model = null;
  }, [props.sceneId, props.unified]);

  // 그릴 모델 — 버퍼를 다시 채우고 아틀라스에 알린다(위치·선택이 바뀔 때만 불린다 — 카메라는 아니다). layout 단계에서 바로 그린다.
  useLayoutEffect(() => {
    const s = st.current;
    if (!s.renderer || !s.atlas) return;
    const { model } = props;
    clearTimeout(s.geometryTimer); s.geometryPending = false;
    s.sceneDirty = false;
    applyScene();
    s.hit = props.unified ? refreshHitIndex(s.hit, model.cards, props.moveDrawing?.getSnapshot()?.positions ?? props.positions, gpuScenePatch(model)) : buildHitIndex(model.cards.map(box => ({ ...box })));
    clearTimeout(s.hover.timer); // 카드 자리가 바뀌었다 — 옛 판정으로 건 덧판 예약은 버린다(다음 움직임에 다시 고른다)
    s.hover.id = null;
    syncAtlas(true);
    if (props.unified) notifyReady();
    drawNow();
    kick();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.model]);
  // 덧판 — 그 카드 한 장만 감추고 되살린다(버퍼 전체를 다시 채우면 느린 PC 에서 50ms 를 넘었다: 11-11 CPU 4배 이동 중 잠금).
  //  layout 단계에서 바로 그린다 — 덧판 DOM 이 붙거나 떨어지는 같은 프레임에 GPU 그림을 감추고 되살린다(깜박임 없음).
  useLayoutEffect(() => {
    const s = st.current;
    if (!s.renderer) return;
    s.renderer.setHidden(props.hiddenIds ?? props.hiddenId);
    // 이미 준비된 카드의 교체는 숨김 표식만 쓴다. 화면 밖에서 바뀐 카드는 최신 굽기를 예약한다.
    if (props.unified && [...(props.hiddenIds ?? [])].some(id => preparedRef.current.byId.has(id) && !cardReady(id))) { syncAtlas(true); kick(); }
    drawNow();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.hiddenId, props.hiddenIds]);

  // preview·finish·cancel·외부 갱신이 쓴 실제 좌표를 같은 커밋에서 그린다. 놓을 때 이동량을 다시 더하지 않는다.
  useLayoutEffect(() => {
    const ref = props.selectionPreviewRef;
    if (!ref) return;
    ref.current = (cards, groups, order) => {
      const writes = st.current.renderer?.setSelectionPreview(cards, groups, order) ?? 0;
      if (writes && live.current.unified && window.__mvhubUnifiedProbe) {
        window.__mvhubUnifiedProbe.selectionPreviewWrites = (window.__mvhubUnifiedProbe.selectionPreviewWrites ?? 0) + writes;
      }
      if (writes) drawNow();
    };
    return () => { ref.current = null; };
  }, [props.selectionPreviewRef]);

  useLayoutEffect(() => {
    if (st.current.renderer?.setResultExport(props.resultExportIds)) drawNow();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.resultExportIds]);

  useLayoutEffect(() => {
    if (st.current.renderer?.setErasing(props.erasedIds)) drawNow();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.erasedIds]);

  useLayoutEffect(() => {
    const update = (notification = false) => {
      const s = st.current;
      const display = props.moveDrawing?.getSnapshot();
      const positions = (notification ? display?.changedPositions ?? display?.positions : display?.positions) ?? props.positions, geometry = display?.geometry ?? props.geometry;
      if (s.hit) updateHitIndex(s.hit, props.unified ? hitPositionChanges(s.hit, positions) : props.model.cards.map(base => {
        const point = positions?.get(base.id);
        return point ? { ...base, ...point, hitExtras: base.hitExtras?.map(extra => ({ ...extra,
          x: extra.x + point.x - base.x, y: extra.y + point.y - base.y })) } : base;
      }));
      if (!s.renderer) return;
      const changed = positions ? s.renderer.setPositions(positions) : 0;
      const groups = geometry ? s.renderer.setGroups(geometry.groups) : 0;
      const connections = geometry ? s.renderer.setConnections(geometry.lines, geometry.dots, props.unified) : null;
      const bodyPreview = display && props.bodyMoving?.();
      if (bodyPreview) clearInteractionHover(false);
      const probe = props.unified && window.__mvhubUnifiedProbe;
      if (probe) {
        probe.gpuMoves = (probe.gpuMoves ?? 0) + changed;
        probe.groupWrites = (probe.groupWrites ?? 0) + groups;
        if (connections) for (const key of ["lineUploads", "lineUploadBytes", "dotUploads", "dotUploadBytes"] as const)
          probe[key] = (probe[key] ?? 0) + connections[key];
      }
      if (changed || groups || connections?.lineUploads || connections?.dotUploads || (bodyPreview && s.dirty)) drawNow();
      if (changed || groups) { s.geometryPending = true; scheduleGeometryAtlas(); }
    };
    update();
    return props.moveDrawing?.subscribe(() => update(true));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.model, props.positions, props.geometry, props.moveDrawing]);

  // 단계가 바뀌면(준비 → 검사 → 그리기) 다시 돈다
  useEffect(() => {
    st.current.dirty = true;
    if (props.unified && props.phase === "gpu") notifyReady(); // 준비 단계에 끝난 굽기도 처음 켤 때 전달한다
    kick();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.phase, props.token, props.activationPending]);

  const interactionWasActive = useRef(false);
  const clearInteractionHover = (paint = true) => {
    const p = live.current, s = st.current;
    const active = !!(p.unified && p.phase === "gpu" && p.interacting?.());
    if (active && !interactionWasActive.current) {
      clearTimeout(s.hover.timer);
      s.hover.id = null;
      if (s.renderer?.setHovered(null)) { if (paint) drawNow(); else s.dirty = true; }
      p.onHover(null); // 누름·끌기·초점의 DOM 유지 이유는 올림과 별개다.
    }
    interactionWasActive.current = active;
    return active;
  };
  useLayoutEffect(() => { clearInteractionHover(); });

  // 마우스 올림 → 덧판(GPU 단계에서만). 덧판 DOM 위의 움직임도 보드로 올라온다 — 같은 카드면 그대로.
  useEffect(() => {
    const board = props.boardRef.current;
    if (!board || props.phase !== "gpu") return;
    const s = st.current;
    const clear = () => {
      clearTimeout(s.hover.timer);
      s.hover.id = null;
      if (live.current.unified && s.renderer?.setHovered(null)) drawNow();
      if (live.current.unified || !live.current.overlayPinned) live.current.onHover(null);
    };
    const hoverUnified = (id: string) => {
      if (s.hover.id === id) return;
      if (s.renderer?.setHovered(id, live.current.hoverColor?.(id))) drawNow();
      s.hover.id = id; live.current.onHover(id);
    };
    const onMove = (e: MouseEvent) => {
      // GPU 몸통은 첫 미리보기와 hover 해제를 한 번에 그린다. 옛 위치를 먼저 그리지 않는다.
      if (live.current.bodyMoving?.() || clearInteractionHover() || !s.hit) return;
      // 화면을 옮기는 동안(가운데 버튼 끌기·휠 직후)엔 덧판을 고르지 않는다 — 지나가는 카드마다 덧판이 뜨고 내려가 프레임을 먹었다
      //  화면 맞춤 미끄러짐 중도 같다 — 덧판 DOM 은 이미 목표 카메라에 있어 그림과 어긋난다
      if (!live.current.unified && (performance.now() - s.lastCameraAt < REST_MS || s.slide || board.hasAttribute("data-panning"))) {
        clearTimeout(s.hover.timer);
        s.hover.id = null;
        return;
      }
      const rect = board.getBoundingClientRect();
      const c = camera(); // 그림과 같은 카메라(미끄러짐 중엔 사이 값)
      const x = (e.clientX - rect.left - c.x) / c.z, y = (e.clientY - rect.top - c.y) / c.z;
      if (live.current.unified && e.target instanceof Element) {
        const id = e.target.closest<HTMLElement>(".scene-card[data-id]")?.dataset.id;
        if (id) { hoverUnified(id); return; }
      }
      const top = currentHit(x, y);
      if (!top && live.current.unified && s.hover.id) {
        // 몸통과 바깥 단추·포트 사이의 작은 틈에서도 유지한다. 앞 카드가 있으면 그 카드가 우선이다.
        const base = preparedRef.current.cards.get(s.hover.id);
        const previous = base && positioned(base, base.id);
        if (previous && x >= previous.x - 40 && x <= previous.x + previous.w + 40 && y >= previous.y - 40 && y <= previous.y + previous.h + 40) return;
      }
      if (!top) return clear();
      if (live.current.unified) { hoverUnified(top.id); return; }
      if (top.id === s.hover.id) return;
      clearTimeout(s.hover.timer);
      s.hover.id = top.id;
      if (live.current.overlayPinned) return;
      s.hover.timer = window.setTimeout(() => {
        if (s.hover.id !== top.id || live.current.overlayPinned || !s.hit) return;
        if (performance.now() - s.lastCameraAt < REST_MS || s.slide || board.hasAttribute("data-panning")) return;
        live.current.onHover(isOccluded(s.hit, top) ? null : top.id);
      }, OVERLAY_DWELL_MS);
    };
    board.addEventListener("mousemove", onMove, { passive: true });
    board.addEventListener("mouseleave", clear);
    return () => {
      board.removeEventListener("mousemove", onMove);
      board.removeEventListener("mouseleave", clear);
      clearTimeout(s.hover.timer);
    };
  }, [props.boardRef, props.phase]);

  return (
    <canvas
      ref={canvasRef}
      className="scene-gpu-board"
      data-phase={props.phase}
      aria-hidden="true"
    />
  );
}

const LOD_SHOW_MS = 150; // 25% 를 넘어 확대한 뒤 이만큼 쉬면 작은 조각을 다시 보인다(useSceneViewport 와 같은 값)

// 모드 훅은 gpuMode.ts 로 옮겼다(canvas api 가 이 본체를 켤 때만 불러오게) — 옛 경로로 쓰던 시험을 위해 다시 내보낸다
export { useGpuBoardMode } from "./gpuMode";
