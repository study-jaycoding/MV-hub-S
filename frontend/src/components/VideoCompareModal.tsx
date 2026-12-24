// 단순 미디어 비교 — 생성정보(프롬프트·파라미터) 없이 이미지·영상 2개+를 나란히(같은 종류 2개면 겹쳐서도) 본다. 보기 전용.
// (생성카드끼리 비교하는 버전 비교(CompareModal)도 이 틀을 쓰고 아래에 생성 정보 서랍을 붙인다 — extras, Jay 12-11 B안.)
// 영상은 창 안 시계 하나로 맞춘다(Jay 12-11 시안 v2): 재생바 하나로 동시 재생·멈춤·탐색, 짧은 영상은 끝나면 마지막 장면에서 멈춤,
//  반복·배속·A–B 구간·프레임 이동·소리 고르기·전체화면.
// 틀은 View 재생 창과 같다(Jay 12-11 시안 v6·v7): 같은 눈금 줄·빨간 재생 머리, 재생 줄 가운데·오른쪽 단추 자리,
//  겹쳐 비교 단추는 머리 줄 가운데, A–B 는 눈금 줄의 깃발을 끌어 정한다. 그림만 고르면 재생 줄·재생바 없이 보기 단추만.
import { useWindowEscape } from "../lib/useEscapeClose";
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode, type SyntheticEvent } from "react";
import { rulerTicks, timecode as tc } from "../lib/viewTiming";
import { useFrameSeconds } from "../lib/videoDuration";
import {
  CloseIcon, CompareIcon, ExpandIcon, FitBandsIcon, FrameStepIcon, LoopIcon, OverlayCompareIcon, PlayPauseIcon, PushSecondIcon,
  SideBySideIcon, SpeakerIcon, ToStartIcon,
} from "./common/ViewIcons";
import {
  CompareSourceLightbox,
  type CompareSourcePreview,
} from "./compare/CompareSourceLightbox";

export interface CompareVideo {
  url: string;
  name: string;
  type: "image" | "video";
  fallback?: string; // 이미지 로드 실패 시 대체 URL(검증된 썸네일 등)
  thumb?: boolean; // url 자체가 줄인 표시본(캔버스 레퍼런스 등) — 바뀐 픽셀은 원본과 섞지 않는다(재확인 지적 5)
  full?: string; // 클릭해 크게 볼 때 쓸 원본(고해상도) URL — 없으면 url 사용
  final?: boolean; // 버전 비교 — 칸에 ★ 최종
}

/** 버전 비교(CompareModal)가 이 틀을 쓸 때만 — 제목 표시·안내·서랍·글만 크게·창 끌기(Jay 12-11 B안). 보기 단추는 머리 줄 [나란히] 왼쪽. */
export interface CompareExtras {
  label: string; // 창 이름(aria-label)
  kind: string; // 제목 옆 작은 표시
  hints: string[]; // 안내 줄 앞에 붙일 글
  hideMedia: boolean; // 글만 크게 — 그림 띠·재생 줄을 숨긴다(영상 요소는 남겨 재생 자리를 지킨다)
  drawer: (order: number[]) => ReactNode; // 재생 줄 아래 서랍 — 칸 순서 = 보이는 순서
  frameClass: string;
  frameStyle?: CSSProperties; // 끌어 옮긴 자리·크기 — 전체화면에서는 쓰지 않는다
  onHeadPointerDown: (e: ReactPointerEvent<HTMLElement>) => void;
  frameExtra: ReactNode; // 창 안 맨 끝(크기 손잡이)
}

// push 단추를 누르는 키 — 단추의 표준 누름 키 둘(CompareModal 과 같다).
const isPushKey = (key: string) => key === " " || key === "Enter";
const SPEEDS = [0.25, 0.5, 1, 1.5, 2];
// 끝 장면 = 길이보다 조금 앞 — 길이 그 자리로 보내면 검은 화면을 그리는 브라우저가 있다.
const LAST_FRAME_OFFSET = 0.005;
const SEEK_TOLERANCE = 0.005;
const END_EPS = 0.0001;
const validDuration = (duration: number) => Number.isFinite(duration) && duration > 0 ? duration : 0;
// 재생 중 이만큼 어긋날 때만 시계 자리로 다시 맞춘다(작게 잡으면 자꾸 되감겨 끊겨 보인다).
const DRIFT = 0.25;
const AB_FIRST = 4; // A–B 를 켜면 지금 위치부터 이만큼(초)
const AB_MIN = 0.1; // 구간 최소 길이
const LANE_H = 38; // 재생바 영상 한 줄 높이(px)

// 바뀐 곳 칠하는 색(Jay 12-11 C안) — 기본 = 앱 라임(--accent). 고른 색은 이 PC 에 기억(DIFF_COLOR_KEY).
const DIFF_LIME = "#c4e84a";
const DIFF_COLORS = [["라임", DIFF_LIME], ["자홍", "#ff3df2"], ["빨강", "#ff4d4f"], ["하늘", "#3dd9ff"], ["노랑", "#ffd43b"], ["흰색", "#ffffff"]] as const;
const DIFF_COLOR_KEY = "cmpDiffColor";
// 민감도 5칸(Jay 12-11 시안 v14 2번) — 기본 3칸 = 24: 생성 그림의 눈에 안 보이는 압축·노이즈 차이는 칠하지 않는다. 열 때마다 3칸.
const SENS_STEPS = [8, 16, 24, 48, 80];
const SENS_DEFAULT = 2;
// shortcut: 4K(긴 변 3840px)까지 원본 크기로 비교한다(칠하기 약 54ms) — 더 큰 그림은 줄인다. 8K 를 비교하게 되면 작업자 스레드로.
const DIFF_MAX_SIDE = 3840;
const hexRgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

/** 같은 크기 RGBA 두 장 — 채널 차이 최댓값이 threshold 를 넘는 픽셀만 rgb 로, 나머지는 b 그대로 out 에 칠하고 바뀐 비율(0~1)을 돌려준다. */
export function paintChangedPixels(a: Uint8ClampedArray, b: Uint8ClampedArray, threshold: number, out: Uint8ClampedArray, rgb: readonly number[] = hexRgb(DIFF_LIME)): number {
  let changed = 0;
  for (let i = 0; i < b.length; i += 4) {
    const d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
    const hit = d > threshold;
    if (hit) changed++;
    out[i] = hit ? rgb[0] : b[i];
    out[i + 1] = hit ? rgb[1] : b[i + 1];
    out[i + 2] = hit ? rgb[2] : b[i + 2];
    out[i + 3] = 255;
  }
  return b.length ? changed / (b.length / 4) : 0;
}

/** 그림 하나를 읽는다 — 실패하면 대체 주소(썸네일)로 한 번 더. thumb = 대체 주소로 읽었다. */
function loadImage(url: string, fallback?: string): Promise<{ img: HTMLImageElement; thumb: boolean }> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    // 인터넷 저장소(CloudFront) 그림도 픽셀을 읽게 — 없으면 캔버스가 막혀 '비교할 수 없음'(Jay 12-15). 허용 안 하면 onerror → 썸네일
    img.crossOrigin = "anonymous";
    let triedFallback = false;
    img.onload = () => resolve({ img, thumb: triedFallback });
    img.onerror = () => {
      if (fallback && !triedFallback) {
        triedFallback = true;
        img.src = fallback;
      } else reject(new Error("load"));
    };
    img.src = url;
  });
}

/** 순서 배열에서 from 자리를 빼 to(옮기기 전 기준 끼울 자리, 0..길이) 앞에 끼운다. 제자리면 같은 배열. */
export function moveOrder(order: number[], from: number, to: number): number[] {
  if (from < 0 || to === from || to === from + 1) return order;
  const next = order.slice();
  const [item] = next.splice(from, 1);
  next.splice(to > from ? to - 1 : to, 0, item);
  return next;
}

/** 칸·줄 가운데 좌표 중 at 보다 앞에 있는 개수 = 끼울 자리. */
export const insertAt = (centers: number[], at: number) => centers.filter((c) => c < at).length;

/** 순서 끌기 손잡이 — 점 여섯 개(⠿). */
const GripIcon = () => (
  <svg width="8" height="12" viewBox="0 0 8 12" fill="currentColor" aria-hidden="true">
    {[0, 1, 2].flatMap((r) => [0, 1].map((c) => <circle key={r * 2 + c} cx={2 + c * 4} cy={2 + r * 4} r="1.1" />))}
  </svg>
);

/** 바뀐 픽셀 단추 아이콘 — 짙고 옅은 칸이 섞인 3×3 픽셀 격자(시안 v12). */
const ChangedPixelsIcon = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    {[0, 1, 2].flatMap((r) => [0, 1, 2].map((c) => (
      <rect key={r * 3 + c} x={3 + c * 7} y={3 + r * 7} width="5" height="5" rx="1" opacity={(r + c) % 2 ? 0.45 : 1} />
    )))}
  </svg>
);

/** 시계 t 에서 길이 dur 인 영상이 보일 자리 — 끝난 영상은 마지막 장면에 멈춰 있다. */
export function mediaTimeAt(t: number, dur: number): number {
  return Math.max(0, Math.min(t, validDuration(dur) - LAST_FRAME_OFFSET));
}

/** 시계를 dt 초 진행 — 끝(end)에 닿으면 반복이면 start 로 돌아가고, 아니면 끝에서 멈춘다. */
export function advanceClock(t: number, dt: number, range: { start: number; end: number; loop: boolean }) {
  const next = t + dt;
  if (next < range.end) return { t: next, stop: false, wrapped: false };
  if (range.loop) return { t: range.start, stop: false, wrapped: true };
  return { t: range.end, stop: true, wrapped: false };
}

export function VideoCompareModal({
  videos,
  onClose,
  extras,
}: {
  videos: CompareVideo[];
  onClose: () => void;
  extras?: CompareExtras;
}) {
  const winRef = useRef<HTMLDivElement>(null);
  const videoRefs = useRef<(HTMLVideoElement | null)[]>([]);
  const rulerRef = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState<CompareSourcePreview | null>(null); // 클릭해 크게 보기(라이트박스)
  // 겹쳐 비교 — 같은 종류 2개일 때만. A/B 분할선(토글) + push(꾹). 이미지 2장은 예전 '이미지 비교' 그대로, 영상 2개도 같은 조작.
  const [overlay, setOverlay] = useState(false);
  const [abOn, setAbOn] = useState(false); // 겹쳐 비교에 들어갈 때 켠다(pickOverlay) — 분할선이 기본(Jay 12-15)
  const [pushHeld, setPushHeld] = useState(false);
  const pushRef = useRef<HTMLButtonElement>(null);
  const [splitX, setSplitX] = useState(0.5);
  // 그림만 3장 이상이면 [겹쳐 비교]를 누른 뒤 2장을 골라 겹친다(Jay 12-11 시안 v9). 2장이면 고르기 없이 바로.
  const multiPick = videos.length > 2 && videos.every((v) => v.type === "image");
  const canOverlay = (videos.length === 2 && videos[0].type === videos[1].type) || multiPick;
  // 보이는 순서(Jay 12-11 시안 v8) — 원래 순번을 자리 순으로. 길이·크기·소리·영상 요소는 원래 순번에 묶여 있어 순서만 바뀐다.
  //  저장하지 않는다(창을 다시 열면 처음 순서). 고른 미디어가 바뀌면 처음 순서로.
  const srcKey = JSON.stringify(videos.map(v => [v.type, v.url]));
  const [orderState, setOrderState] = useState(() => ({ key: srcKey, order: videos.map((_, i) => i) }));
  const order = orderState.key === srcKey && orderState.order.length === videos.length ? orderState.order : videos.map((_, i) => i);
  const setOrder = (next: number[]) => setOrderState({ key: srcKey, order: next });
  const slot = (i: number) => order.indexOf(i) + 1; // 자리 번호(왼쪽·위층 = 1번)
  // 3장 이상 — 고른 두 장(원래 순번, a = 위층 A)과 고르기 단계(고른 차례). 나란히 순서와는 따로 둔다. 미디어가 바뀌면 버린다.
  const [pairState, setPairState] = useState<{ key: string; a: number; b: number } | null>(null);
  const [pickState, setPickState] = useState<{ key: string; picked: number[] } | null>(null);
  const pair = multiPick && pairState?.key === srcKey ? pairState : null;
  const picking = multiPick && pickState?.key === srcKey ? pickState.picked : null;
  const showOverlay = overlay && canOverlay && (!multiPick || !!pair);
  const ovA = pair ? pair.a : order[0]; // 위층(A)
  const ovB = pair ? pair.b : order[1]; // 아래층(B)
  const setPair = (a: number, b: number) => setPairState({ key: srcKey, a, b });
  const colsRef = useRef<HTMLDivElement>(null);
  const lanesRef = useRef<HTMLDivElement>(null);
  const [tileDrag, setTileDrag] = useState<{ from: number; to: number; x: number } | null>(null); // from·to = 자리, x = 놓일 선(칸 줄 기준 px)
  const [laneDrag, setLaneDrag] = useState<{ i: number; k: number } | null>(null); // i = 끄는 영상(원래 순번), k = 끼울 줄 자리
  // Show Changed Pixels — 그림 2장 겹쳐 비교에서만(Jay 12-11 시안 v12). 켜면 2번 위에 1번과 다른 픽셀만 고른 색으로.
  const [diffOn, setDiffOn] = useState(false);
  const [sensStep, setSensStep] = useState(SENS_DEFAULT);
  const sens = SENS_STEPS[sensStep];
  const [diffColor, setDiffColor] = useState(() => {
    try {
      const c = localStorage.getItem(DIFF_COLOR_KEY);
      return c && /^#[0-9a-f]{6}$/i.test(c) ? c : DIFF_LIME;
    } catch {
      return DIFF_LIME;
    }
  });
  const pickColor = (c: string) => {
    setDiffColor(c);
    try {
      localStorage.setItem(DIFF_COLOR_KEY, c);
    } catch {
      /* 스토리지 차단 환경 — 기억만 건너뛴다 */
    }
  };
  const [colorOpen, setColorOpen] = useState(false); // ▾ 색 판
  const pxSplitRef = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!colorOpen) return;
    const away = (e: PointerEvent) => {
      if (!pxSplitRef.current?.contains(e.target as Node)) setColorOpen(false);
    };
    document.addEventListener("pointerdown", away, true);
    return () => document.removeEventListener("pointerdown", away, true);
  }, [colorOpen]);
  // thumb = 두 그림을 모두 썸네일로 비교했다(한쪽 원본을 못 읽었을 때 — 묶음 리뷰 R8)
  const [diff, setDiff] = useState<{ state: "busy" | "ready" | "fail"; ratio: number; thumb?: boolean }>({ state: "busy", ratio: 0 });
  const diffCanvasRef = useRef<HTMLCanvasElement>(null);
  const diffPixelsRef = useRef<{ a: ImageData; b: ImageData } | null>(null);
  const canDiff = showOverlay && videos[ovA].type === "image";
  const showDiff = diffOn && canDiff;
  // 이미지 표시 방식 — CompareModal 과 동일 키(cmpFit) 공유: 전체보기(contain, 블랙바) ↔ 꽉 채우기(cover, 크롭).
  const [fitContain, setFitContain] = useState<boolean>(() => {
    try {
      return localStorage.getItem("cmpFit") === "1";
    } catch {
      return false;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem("cmpFit", fitContain ? "1" : "0");
    } catch {
      /* 스토리지 차단 환경 — 유지 저장만 건너뛴다 */
    }
  }, [fitContain]);
  const [dims, setDims] = useState<Record<number, string>>({}); // 그림 칸 아래 크기(가로×세로)

  // 재생 — 창 안 시계(t) 하나. 모든 영상은 이 시계를 따라간다(이미지는 그대로 보인다).
  const videoIdx = order.filter((i) => videos[i].type === "video"); // 재생바 줄·소리 목록 = 보이는 순서
  const hasVideo = videoIdx.length > 0;
  const oneFrame = useFrameSeconds(videoIdx.map((i) => videos[i].url));
  const [measured, setMeasured] = useState<{ url: string; duration: number }[]>([]);
  const durs = videos.map((video, i) => measured[i]?.url === video.url ? measured[i].duration : 0);
  useLayoutEffect(() => {
    setMeasured(previous => previous.length ? previous.map((entry, i) =>
      videos[i]?.type === "video" && entry?.url === videos[i].url ? entry : { url: "", duration: 0 }) : previous);
  }, [srcKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const maxDur = Math.max(0, ...videoIdx.map((i) => durs[i] || 0));
  const [t, setT] = useState(0);
  const tRef = useRef(0);
  const [playing, setPlaying] = useState(false);
  const [loop, setLoop] = useState(true);
  const [speed, setSpeed] = useState(1);
  const [speedMenu, setSpeedMenu] = useState(false);
  const [ab, setAb] = useState<{ a: number; b: number } | null>(null); // A–B 구간 반복
  const dragRef = useRef<"seek" | "a" | "b" | null>(null); // 재생바 끌기 — 탐색 또는 A·B 깃발
  const [sound, setSound] = useState<number | null>(null); // 소리 낼 영상 — 한 번에 하나, 기본 끔
  const [soundMenu, setSoundMenu] = useState(false);
  const [volume, setVolume] = useState(0.8);
  const [isFs, setIsFs] = useState(false);
  const range = { start: ab ? ab.a : 0, end: ab ? ab.b : maxDur };

  useLayoutEffect(() => {
    if (ab && ab.b > maxDur) setAb(null);
    if (tRef.current > maxDur) {
      tRef.current = maxDur;
      setT(maxDur);
    }
    if (!maxDur) setPlaying(false);
  }, [maxDur, ab]);

  /** 모든 영상을 시계 time 에 맞춘다. run = 재생 중(아직 안 끝난 영상은 재생), hard = 어긋남이 작아도 자리를 맞춘다. */
  const syncVideos = (time: number, run: boolean, hard: boolean) => {
    videoRefs.current.forEach((v, i) => {
      // 길이를 아직 모르면 건너뛴다 — 읽히면 onLoadedMetadata 가 시계 자리로 보낸다
      if (!v || videos[i]?.type !== "video" || v.error || !validDuration(v.duration)) return;
      // 영상이 공용 시계보다 먼저 끝나도 다음 틱의 play()로 처음부터 돌지 않게 한다.
      const hold = run && !hard && v.paused && (v.ended || v.currentTime >= v.duration - LAST_FRAME_OFFSET - SEEK_TOLERANCE);
      const target = mediaTimeAt(hold ? v.duration : time, v.duration);
      const live = run && !hold && time < v.duration - END_EPS;
      const tolerance = live && !hard ? DRIFT : SEEK_TOLERANCE;
      if ((v.ended && !v.seeking) || Math.abs(v.currentTime - target) > tolerance) v.currentTime = target;
      if (live && !v.ended) {
        if (v.paused) void Promise.resolve(v.play()).catch(() => {}); // 막히면(자동 재생 정책 등) 그 영상만 멈춘 채로 둔다
      } else if (!v.paused) v.pause();
    });
  };
  const seek = (time: number, run = playing) => {
    const next = Math.max(0, Math.min(time, maxDur));
    tRef.current = next;
    setT(next);
    syncVideos(next, run, true);
  };
  const togglePlay = () => {
    if (!hasVideo) return;
    if (playing) {
      setPlaying(false);
      return;
    }
    // 끝(또는 구간 밖)에서 누르면 처음(구간 시작)부터
    if (range.end > 0 && (tRef.current >= range.end - END_EPS || tRef.current < range.start)) seek(range.start, false);
    setPlaying(true);
  };
  const stepFrame = (dir: 1 | -1) => {
    setPlaying(false);
    seek(tRef.current + dir * oneFrame, false);
  };

  // A–B — 켜면 지금 위치부터 4초(끝에 가까우면 끝에서 4초 앞부터). 깃발을 끌거나 I·O 로 바꾼다.
  const toggleAb = () => {
    if (ab) {
      setAb(null);
      return;
    }
    if (!(maxDur > 0)) return;
    const a = Math.min(tRef.current, Math.max(0, maxDur - AB_FIRST));
    setAb({ a, b: Math.min(maxDur, a + AB_FIRST) });
  };
  /** 지금 위치를 A(시작) 또는 B(끝)로 — 구간이 없으면 반대쪽은 처음·끝. 너무 짧아지면 그대로 둔다. */
  const setPoint = (which: "a" | "b") => {
    if (!(maxDur > 0)) return;
    const now = tRef.current;
    setAb((prev) => {
      const cur = prev ?? { a: 0, b: maxDur };
      const next = which === "a" ? { a: now, b: cur.b > now + AB_MIN ? cur.b : maxDur } : { a: cur.a < now - AB_MIN ? cur.a : 0, b: now };
      return next.b - next.a >= AB_MIN ? next : prev;
    });
  };
  const moveFlag = (which: "a" | "b", time: number) =>
    setAb((prev) =>
      !prev
        ? prev
        : which === "a"
          ? { a: Math.max(0, Math.min(time, prev.b - AB_MIN)), b: prev.b }
          : { a: prev.a, b: Math.min(maxDur, Math.max(time, prev.a + AB_MIN)) },
    );

  // 재생 중 — 매 프레임 시계를 진행하고 영상을 맞춘다. 멈추면 모든 영상을 시계 자리에 세운다.
  useEffect(() => {
    if (!playing) {
      syncVideos(tRef.current, false, false);
      return;
    }
    let last = performance.now();
    let frame = 0;
    const step = (now: number) => {
      const dt = (Math.max(0, now - last) / 1000) * speed;
      last = now;
      if (range.end > 0) {
        const r = advanceClock(tRef.current, dt, { ...range, loop: loop || !!ab });
        tRef.current = r.t;
        setT(r.t);
        if (r.stop) {
          setPlaying(false);
          return;
        }
        syncVideos(r.t, true, r.wrapped);
      }
      frame = requestAnimationFrame(step);
    };
    syncVideos(tRef.current, true, true);
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [playing, speed, loop, ab, maxDur, srcKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // 배속·소리 — 보기를 바꾸면 영상 요소가 새로 생기므로 그때도 다시 건다.
  useEffect(() => {
    videoRefs.current.forEach((v, i) => {
      if (!v || videos[i]?.type !== "video") return;
      v.playbackRate = speed;
      v.muted = sound !== i;
      v.volume = volume;
    });
  }, [speed, sound, volume, showOverlay, videos]);
  const onMeta = (i: number) => (e: SyntheticEvent<HTMLVideoElement>) => {
    const v = e.currentTarget;
    const d = e.type === "error" || v.error ? 0 : validDuration(v.duration);
    const url = videos[i].url;
    setMeasured((prev) => {
      if (prev[i]?.url === url && prev[i].duration === d) return prev;
      // 뒤쪽 영상의 길이가 먼저 도착해도 앞자리를 비워 두지 않는다.
      return videos.map((_, index) => index === i ? { url, duration: d } : prev[index] ?? { url: "", duration: 0 });
    });
    v.playbackRate = speed;
    v.muted = sound !== i;
    v.volume = volume;
    if (d > 0) v.currentTime = mediaTimeAt(tRef.current, d); // 재생 중이면 다음 프레임에 시계가 재생까지 건다
  };

  // 배속·소리 목록 — 바깥을 누르면 닫는다(View 재생 창과 같다).
  useEffect(() => {
    if (!speedMenu && !soundMenu) return;
    const close = (e: MouseEvent) => {
      const el = e.target as HTMLElement | null;
      if (!el?.closest?.(".vtl-speed")) setSpeedMenu(false);
      if (!el?.closest?.(".mcmp-sound")) setSoundMenu(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [speedMenu, soundMenu]);

  // 전체화면 — 비교 창 자체를 화면에 꽉(재생 줄·재생바도 그대로 아래).
  useEffect(() => {
    const onFs = () => setIsFs(!!winRef.current && document.fullscreenElement === winRef.current);
    document.addEventListener("fullscreenchange", onFs);
    return () => document.removeEventListener("fullscreenchange", onFs);
  }, []);
  const toggleFs = () => {
    if (document.fullscreenElement) void document.exitFullscreen?.()?.catch(() => {});
    else void winRef.current?.requestFullscreen?.()?.catch(() => {});
  };

  // 단축키 — Space 재생/정지 · Home 처음으로 · ←→ 한 프레임 · L 반복 · I·O 구간 시작·끝 · F 전체화면. 아래 키 가로채기가 최신 상태로 부른다.
  const shortcutRef = useRef<(e: KeyboardEvent) => boolean>(() => false);
  useEffect(() => {
    shortcutRef.current = (e) => {
      if (zoom || e.ctrlKey || e.metaKey || e.altKey) return false;
      const k = e.key;
      if (k === "f" || k === "F") {
        toggleFs();
        return true;
      }
      if (!hasVideo) return false;
      if (k === " ") togglePlay();
      else if (k === "Home") seek(range.start);
      else if (k === "ArrowLeft" || k === "ArrowRight") stepFrame(k === "ArrowLeft" ? -1 : 1);
      else if (k === "l" || k === "L") setLoop((v) => !v);
      else if (k === "i" || k === "I") setPoint("a");
      else if (k === "o" || k === "O") setPoint("b");
      else return false;
      return true;
    };
  });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // 모달이 키를 소유 — 폼 컨트롤 밖의 키는 배경(캔버스 Delete 등)으로 새지 않게 막는다.
      //  capture 단계라 먼저 등록된 SceneBoard bubble 리스너보다 앞서 stopPropagation 이 걸린다.
      const t = e.target as HTMLElement | null;
      const formEl = !!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable);
      // push 단추의 누름 키는 지나가게 둔다 — 여기서 멈추면 단추에 닿지 않는다. 그 단추가 받아 거기서 멈춘다(아래 onKeyDown).
      if (t && t === pushRef.current && isPushKey(e.key)) return;
      // 민감도 칸의 ←→ 도 지나가게 — 칸 묶음(radiogroup)이 받아 거기서 멈춘다(아래 onKeyDown).
      if (t?.closest?.(".mcmp-sens") && (e.key === "ArrowLeft" || e.key === "ArrowRight")) return;
      // Esc 는 막지 않는다 — 아래 useWindowEscape(겹)가 겹 순서대로 맡는다.
      if (formEl || e.key === "Escape") return;
      // 단추에 초점이 있으면 Space·Enter 는 그 단추를 누른다(브라우저 기본) — 단축키로 가로채지 않는다.
      const onButton = t?.tagName === "BUTTON";
      if (!(onButton && isPushKey(e.key)) && shortcutRef.current(e)) e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  // 라이트박스 먼저 닫기. 맨 위일 때 Esc 를 삼킨다. 겹은 앱의 틀(LazyModalShell)이 연 순간에 쥔 것을 쓴다(lib/useEscapeClose).
  //  고르기 단계면 Esc = 고르기 취소(나란히로). 색 판이 떠 있으면 색 판부터.
  useWindowEscape(() => (zoom ? setZoom(null) : colorOpen && canDiff ? setColorOpen(false) : picking ? setPickState(null) : onClose()), true, true);

  // 와이프용 이미지 로드 실패 → 검증된 대체(썸네일)로 1회만 교체(컬럼 표시와 동일 규칙).
  const imageKey = (v: CompareVideo) => JSON.stringify([v.url, v.fallback]);
  const wipeFallback = (v: CompareVideo) => (e: SyntheticEvent<HTMLImageElement>) => {
    const img = e.currentTarget;
    if (v.fallback && !img.dataset.fellback) {
      img.dataset.fellback = "1";
      img.src = v.fallback;
    }
  };
  // 누른 채 Alt+Tab 등으로 창 포커스를 잃으면 pointerup 이 안 와 push 가 고착된다(코덱스 WARN).
  useEffect(() => {
    const reset = () => setPushHeld(false);
    window.addEventListener("blur", reset);
    return () => window.removeEventListener("blur", reset);
  }, []);

  const pickOverlay = (next: boolean) => {
    setOverlay(next);
    setAbOn(next);
    setSplitX(0.5);
    setPushHeld(false);
    setDiffOn(false);
    setColorOpen(false);
    setPickState(null);
  };
  // 3장 이상 — [겹쳐 비교] = 고르기 단계. 칸을 누를 때마다 고르거나 풀고, 2장째를 고르는 순간 겹쳐 비교(첫 장 = A).
  const startPick = () => {
    pickOverlay(false);
    setPickState({ key: srcKey, picked: [] });
  };
  const togglePick = (i: number) => {
    const cur = picking ?? [];
    const next = cur.includes(i) ? cur.filter((x) => x !== i) : [...cur, i];
    if (next.length < 2) return setPickState({ key: srcKey, picked: next });
    setPair(next[0], next[1]);
    pickOverlay(true);
  };

  // 바뀐 픽셀 — 켜면 두 그림을 2번 크기(긴 변 DIFF_MAX_SIDE 까지)로 읽어 둔다. 다른 주소에서 온 그림은 브라우저가 픽셀을 막아 '비교할 수 없음'.
  const diffA = canDiff ? videos[ovA] : null;
  const diffB = canDiff ? videos[ovB] : null;
  useEffect(() => {
    diffPixelsRef.current = null;
    if (!showDiff || !diffA || !diffB) return;
    let live = true;
    setDiff({ state: "busy", ratio: 0 });
    // 대체 주소가 원본과 같으면(관리 어셋) 다시 읽어도 원본이다 — 썸네일로 세지 않는다(재확인 3 지적 3)
    const load = (v: CompareVideo) => loadImage(v.url, v.fallback)
      .then((r) => ({ ...r, thumb: (r.thumb && v.fallback !== v.url) || !!v.thumb }));
    Promise.all([load(diffA), load(diffB)])
      .then(async ([la, lb]) => {
        // 한쪽만 썸네일로 떨어지면 다른 쪽도 썸네일로 — 원본과 썸네일을 섞으면 크기·압축 차이까지 '바뀐 곳'으로 센다(묶음 리뷰 R8)
        if (la.thumb !== lb.thumb) {
          const other = la.thumb ? diffB : diffA;
          // 대체 주소가 원본과 같으면(관리 어셋) 맞출 썸네일이 없는 것이다 — 원본을 다시 읽고 '썸네일'이라 하지 않는다(재확인 2 지적 4)
          if (!other.fallback || other.fallback === other.url) throw new Error("mixed");
          const matched = await loadImage(other.fallback);
          if (la.thumb) lb = matched; else la = matched;
        }
        const thumb = la.thumb || lb.thumb;
        const ia = la.img;
        const ib = lb.img;
        if (!live) return;
        const scale = Math.min(1, DIFF_MAX_SIDE / Math.max(ib.naturalWidth, ib.naturalHeight, 1));
        const w = Math.max(1, Math.round(ib.naturalWidth * scale));
        const h = Math.max(1, Math.round(ib.naturalHeight * scale));
        const work = document.createElement("canvas");
        work.width = w;
        work.height = h;
        const ctx = work.getContext("2d", { willReadFrequently: true });
        if (!ctx) throw new Error("no canvas");
        ctx.drawImage(ia, 0, 0, w, h); // 크기가 다르면 1번을 2번 크기로 늘려 비교
        const a = ctx.getImageData(0, 0, w, h);
        ctx.clearRect(0, 0, w, h);
        ctx.drawImage(ib, 0, 0, w, h);
        diffPixelsRef.current = { a, b: ctx.getImageData(0, 0, w, h) };
        setDiff({ state: "ready", ratio: 0, thumb });
      })
      .catch(() => { if (live) setDiff({ state: "fail", ratio: 0 }); });
    return () => { live = false; };
  }, [showDiff, diffA?.url, diffB?.url]); // eslint-disable-line react-hooks/exhaustive-deps -- 주소가 같으면 다시 읽지 않는다
  // 읽어 둔 픽셀을 민감도·고른 색으로 칠한다 — 칸·색을 바꿀 때마다 다시(읽기는 위에서 한 번).
  useEffect(() => {
    const px = diffPixelsRef.current;
    const cv = diffCanvasRef.current;
    if (!showDiff || diff.state !== "ready" || !px || !cv) return;
    cv.width = px.b.width;
    cv.height = px.b.height;
    const ctx = cv.getContext("2d");
    if (!ctx) return setDiff({ state: "fail", ratio: 0 });
    const out = ctx.createImageData(px.b.width, px.b.height);
    const ratio = paintChangedPixels(px.a.data, px.b.data, sens, out.data, hexRgb(diffColor));
    ctx.putImageData(out, 0, 0);
    setDiff((d) => (d.state === "ready" && d.ratio === ratio ? d : { ...d, state: "ready", ratio }));
  }, [showDiff, diff.state, sens, diffColor]);
  const toggleDiff = () => {
    setDiffOn(!diffOn);
    setAbOn(diffOn); // 켜면 분할선은 쉬고, 끄면 분할선 비교로 돌아온다
    setPushHeld(false);
  };
  // 이름표 = 실제 자리 번호(3장 중 1·3번을 고르면 'A 1번 · 3번 B'). 2장이면 늘 1·2번.
  const na = slot(ovA);
  const nb = slot(ovB);
  const ovChip = showDiff
    ? diff.state === "fail" ? "이 그림은 비교할 수 없습니다" : diff.state === "busy" ? "다른 곳 찾는 중" : null
    : pushHeld ? `B ${nb}번` : abOn ? `A ${na}번 · ${nb}번 B` : `A ${na}번`;

  // 순서 끌기 ① 칸 번호표 ⠿ — 좌우로 끌면 놓일 자리에 라임 세로선, 놓으면 그 자리로.
  const tileDropAt = (clientX: number) => {
    const box = colsRef.current;
    const rects = box ? [...box.querySelectorAll<HTMLElement>(":scope > .mcmp-tile")].map((el) => el.getBoundingClientRect()) : [];
    if (!box || !rects.length) return null;
    const to = insertAt(rects.map((r) => r.left + r.width / 2), clientX);
    const left = box.getBoundingClientRect().left;
    const x = to === 0 ? rects[0].left - left - 4 : to >= rects.length ? rects[rects.length - 1].right - left + 4 : (rects[to - 1].right + rects[to].left) / 2 - left;
    return { to, x };
  };
  const tileGrip = (p: number) => ({
    onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation(); // 칸 누름(크게 보기·재생)으로 가지 않게
      e.currentTarget.setPointerCapture?.(e.pointerId);
      const d = tileDropAt(e.clientX);
      setTileDrag(d && { from: p, ...d });
    },
    onPointerMove: (e: ReactPointerEvent<HTMLElement>) => {
      const d = tileDrag && tileDropAt(e.clientX);
      if (d) setTileDrag((cur) => cur && { ...cur, ...d });
    },
    onPointerUp: () => {
      if (tileDrag) setOrder(moveOrder(order, tileDrag.from, tileDrag.to));
      setTileDrag(null);
    },
    onPointerCancel: () => setTileDrag(null),
    onClick: (e: { stopPropagation(): void }) => e.stopPropagation(),
  });
  // 순서 끌기 ② 재생바 영상 줄 ⠿ — 위아래로 끌면 놓일 자리에 라임 가로선. 재생바 탐색으로 가지 않는다.
  const laneAt = (clientY: number) => {
    const top = lanesRef.current?.getBoundingClientRect().top ?? 0;
    return insertAt(videoIdx.map((_, k) => 3 + k * LANE_H + LANE_H / 2), clientY - top);
  };
  const laneGrip = (i: number) => ({
    onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      e.currentTarget.setPointerCapture?.(e.pointerId);
      setLaneDrag({ i, k: laneAt(e.clientY) });
    },
    onPointerMove: (e: ReactPointerEvent<HTMLElement>) => {
      if (laneDrag) setLaneDrag({ i: laneDrag.i, k: laneAt(e.clientY) });
    },
    onPointerUp: (e: ReactPointerEvent<HTMLElement>) => {
      e.stopPropagation();
      if (laneDrag) {
        const { i: from, k } = laneDrag;
        const to = k < videoIdx.length ? order.indexOf(videoIdx[k]) : order.indexOf(videoIdx[videoIdx.length - 1]) + 1;
        setOrder(moveOrder(order, order.indexOf(from), to));
      }
      setLaneDrag(null);
    },
    onPointerCancel: () => setLaneDrag(null),
  });

  // 재생바 — 눈금 줄·영상 줄을 누르거나 끌면 모든 영상이 그 시각으로(구간은 그대로). A·B 깃발을 잡으면 그 끝을 옮긴다.
  const timeAt = (clientX: number) => {
    const r = rulerRef.current?.getBoundingClientRect();
    if (!r || !r.width || !(maxDur > 0)) return 0;
    return Math.min(1, Math.max(0, (clientX - r.left) / r.width)) * maxDur;
  };
  const onTlDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !(maxDur > 0)) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    const flag = (e.target as HTMLElement).closest<HTMLElement>("[data-flag]")?.dataset.flag;
    if (ab && (flag === "a" || flag === "b")) {
      dragRef.current = flag;
      return;
    }
    dragRef.current = "seek";
    seek(timeAt(e.clientX));
  };
  const onTlMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d) return;
    if (d === "seek") seek(timeAt(e.clientX));
    else moveFlag(d, timeAt(e.clientX));
  };
  const endTlDrag = () => {
    dragRef.current = null;
  };

  const frac = (x: number) => (maxDur > 0 ? Math.min(1, Math.max(0, x / maxDur)) : 0);
  const pct = (x: number) => `${frac(x) * 100}%`;
  const ticks = rulerTicks(maxDur);
  // 아래 안내 줄 — 지금 보기에서 되는 조작만.
  const hints: string[] = [];
  if (hasVideo) hints.push("눈금 줄을 누르거나 끌면 그 시각으로", ab ? "A·B 깃발을 끌면 구간 · I O = 지금 위치를 A·B 로" : "A–B 를 누르면 구간 반복(I O 로도)");
  if (picking) hints.push("그림을 눌러 A·B 로 고르기", "2장째를 고르면 바로 겹쳐 비교", "Esc 또는 취소 = 나란히로");
  else if (showDiff) hints.push(`칠한 곳 = ${na}번과 다른 픽셀`, "민감도 칸을 낮추면 작은 차이도 칠한다 · 끝 동그라미 = 칠하는 색", "단추를 다시 누르면 흰 선 비교로");
  else if (showOverlay) hints.push("분할선 단추를 켜고 마우스를 좌우로 움직여 비교", `꾹 단추를 누르는 동안 ${nb}번만`);
  if (showOverlay) hints.push(pair ? "⇄ = A·B 바꾸기" : "⇄ = 1번·2번 바꾸기");
  if (showOverlay && pair) hints.push("아래 그림에 마우스를 올려 A 로 / B 로");
  else if (!showOverlay && !picking && videos.length > 1) hints.push(hasVideo ? "번호표·재생바 줄의 ⠿ 를 끌어 순서 바꾸기" : "번호표 ⠿ 를 끌어 순서 바꾸기");
  if (canDiff && !showDiff) hints.push(`Show Changed Pixels = ${na}번과 다른 곳을 고른 색으로`);
  else if (!picking && videos.some((v) => v.type === "image")) hints.push("그림을 누르면 크게 보기");
  if (!canOverlay && !hasVideo) hints.push("겹쳐 비교는 같은 종류 2개를 골랐을 때");
  else if (multiPick && !showOverlay && !picking) hints.push("겹쳐 비교를 누르면 2장을 골라 겹쳐 본다");
  hints.push("F 전체화면");
  // 버전 비교 — 서랍 안내를 앞에, 글만 크게면 그림 조작 안내는 뺀다
  const footHints = extras ? (extras.hideMedia ? [...extras.hints, "F 전체화면"] : [...extras.hints, ...hints]) : hints;
  const hide: CSSProperties | undefined = extras?.hideMedia ? { display: "none" } : undefined;

  const videoEl = (v: CompareVideo, i: number, onClick?: () => void) => (
    <video
      key={v.url}
      ref={(el) => {
        videoRefs.current[i] = el;
      }}
      src={v.url}
      muted
      playsInline
      preload="metadata"
      onLoadedMetadata={onMeta(i)}
      onDurationChange={onMeta(i)}
      onError={onMeta(i)}
      onClick={onClick}
    />
  );
  const wipeMedia = (v: CompareVideo, i: number) =>
    v.type === "video" ? videoEl(v, i) : <img key={imageKey(v)} src={v.url} alt="" draggable={false} onError={wipeFallback(v)} />;
  const clip = pushHeld ? "inset(0 100% 0 0)" : abOn ? `inset(0 ${(100 - splitX * 100).toFixed(2)}% 0 0)` : "none";
  // 재생 줄 오른쪽 끝 보기 단추 — 영상이 없어도 같은 자리(겹쳐 비교에서는 꽉 채우기가 뜻이 없어 전체화면만).
  const viewButtons = (
    <>
      {!showOverlay && (
        <button
          className="vtl-pb"
          aria-label={fitContain ? "꽉 채우기" : "전체 보기"}
          title={fitContain ? "전체 보기(블랙바) — 클릭 시 꽉 채우기" : "꽉 채우기(크롭) — 클릭 시 전체 보기"}
          onClick={() => setFitContain((v) => !v)}
        >
          <FitBandsIcon contain={fitContain} />
        </button>
      )}
      <button className="vtl-pb" onClick={toggleFs} title={isFs ? "창 모드 (F)" : "전체화면 (F)"} aria-label={isFs ? "창 모드" : "전체화면"}>
        <ExpandIcon inward={isFs} />
      </button>
    </>
  );

  return (
    <>
      <div className="cmp-backdrop" onMouseDown={onClose} />
      <div
        ref={winRef}
        className={"cmp-modal mcmp" + (extras ? " " + extras.frameClass : "")}
        role="dialog"
        aria-label={extras?.label ?? "미디어 비교"}
        style={isFs ? undefined : extras?.frameStyle}
      >
        <header className="admin-head mcmp-head" onPointerDown={extras?.onHeadPointerDown}>
          <span className="admin-title mcmp-title">
            COMPARE<span className="mcmp-count">{videos.length}</span>
            {extras && <span className="cmp-dr-kind">{extras.kind}</span>}
          </span>
          {showOverlay && (
            // 겹쳐 비교 조작 — 머리 줄 가운데(그림을 가리지 않는다). push 는 키보드로도 누르고 있을 수 있다 — Space·Enter 를 누르는 동안만.
            <div className="mcmp-ovbar">
              {/* 이름표 + ⇄ 는 묶음 왼쪽에 함께 띄운다 — 글자가 바뀌어도 가운데 두 단추는 그 자리 */}
              <span className="mcmp-ovlead">
                <span className="mcmp-ovchip">
                  {ovChip ?? (
                    <>
                      {nb}번이 {na}번과 다른 곳 <b>{(diff.ratio * 100).toFixed(1)}%</b>{diff.thumb && " · 썸네일로 비교"}
                    </>
                  )}
                </span>
                <button
                  className="mcmp-swap"
                  aria-label={pair ? "A·B 바꾸기" : "1번·2번 바꾸기"}
                  title={pair ? "A·B 자리 바꾸기" : "1번·2번 자리 바꾸기"}
                  onClick={() => (pair ? setPair(pair.b, pair.a) : setOrder([order[1], order[0]]))}
                >
                  ⇄
                </button>
              </span>
              <div className="mcmp-ovgrp">
                <button
                  className={"mcmp-ovbtn" + (abOn ? " on" : "")}
                  disabled={showDiff}
                  aria-pressed={abOn}
                  aria-label="비교 A/B"
                  title="분할선 비교 — 마우스를 좌우로 움직여 왼쪽 1번 / 오른쪽 2번"
                  onClick={() => {
                    setAbOn((v) => !v);
                    setSplitX(0.5);
                  }}
                >
                  <CompareIcon />
                </button>
                <button
                  ref={pushRef}
                  className={"mcmp-ovbtn" + (pushHeld ? " on" : "")}
                  disabled={showDiff}
                  aria-label="비교 push"
                  title="누르고 있는 동안 2번(B) 표시"
                  onPointerDown={() => setPushHeld(true)}
                  onPointerUp={() => setPushHeld(false)}
                  onPointerLeave={() => setPushHeld(false)}
                  onPointerCancel={() => setPushHeld(false)}
                  onKeyDown={(e) => {
                    if (!isPushKey(e.key)) return;
                    e.stopPropagation(); // 창의 키 가로채기가 이 키만 지나가게 뒀다 — 뒤 화면까지는 가지 않게 여기서 멈춘다
                    setPushHeld(true);
                  }}
                  onKeyUp={(e) => { if (isPushKey(e.key)) setPushHeld(false); }}
                  onBlur={() => setPushHeld(false)}
                >
                  <PushSecondIcon />
                </button>
              </div>
            </div>
          )}
          {picking && (
            // 고르기 단계 안내 — 머리 줄 가운데(겹쳐 비교 단추 묶음과 같은 자리)
            <div className="mcmp-ovbar mcmp-pickbar">
              <span className="mcmp-pickmsg">
                겹쳐 볼 그림 <b>2장</b>을 고르세요 · <span className="mcmp-pickn">{picking.length}/2</span>
              </span>
              <button className="mcmp-pickcancel" onClick={() => setPickState(null)}>
                취소
              </button>
            </div>
          )}
          <div className="cmp-toggles">
            {/* 보기 단추(꽉 채우기·전체화면)는 머리 줄 [나란히] 바로 왼쪽 — 두 비교 창 같이(Jay 12-11 "캔버스에서도 이미지1 버튼 위로") */}
            {!extras?.hideMedia && <span className="mcmp-view">{viewButtons}</span>}
            <div className="mcmp-seg" role="group" aria-label="보기" style={hide}>
              <button className={showOverlay || picking ? "" : "on"} aria-pressed={!showOverlay && !picking} title="나란히 보기" onClick={() => pickOverlay(false)}>
                <SideBySideIcon />
                나란히
              </button>
              <button
                className={showOverlay || picking ? "on" : ""}
                aria-pressed={showOverlay || !!picking}
                disabled={!canOverlay}
                title={
                  !canOverlay
                    ? "같은 종류 2개(이미지 2장 · 영상 2개)이거나 그림만 3장 이상일 때 겹쳐 볼 수 있습니다"
                    : multiPick
                      ? "겹쳐 볼 그림 2장을 골라 비교 — push(꾹)·A/B 분할선"
                      : videos[0].type === "video"
                        ? "영상 2개를 겹쳐 비교 — push(꾹)·A/B 분할선"
                        : "이미지 2장을 겹쳐 비교 — push(꾹)·A/B 분할선"
                }
                onClick={() => (multiPick ? startPick() : pickOverlay(true))}
              >
                <OverlayCompareIcon />
                겹쳐 비교
              </button>
            </div>
            <button className="vtl-close" onClick={onClose} title="닫기" aria-label="닫기">
              <CloseIcon />
            </button>
          </div>
        </header>
        <div className="cmp-body" style={hide}>
          {showOverlay ? (
            // 두 층을 늘 그리고 위층(A=1번)만 잘라 보인다 — 영상은 층을 바꿔 끼우면 재생 위치가 끊긴다.
            //  A 는 불투명 배경 wrapper 로 겹치고 wrapper 를 clip — 비율이 달라 contain 레터박스가 생겨도 아래 B 가 A 쪽에 비치지 않는다(코덱스 WARN).
            <>
            <div
              className={"cmp-imgwipe tall" + (abOn && !pushHeld ? " ab" : "") + (pair ? " has-strip" : "")}
              onPointerMove={
                abOn && !pushHeld
                  ? (e) => {
                      const rect = e.currentTarget.getBoundingClientRect();
                      if (!rect.width) return;
                      setSplitX(Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)));
                    }
                  : undefined
              }
              onClick={hasVideo ? togglePlay : undefined}
            >
              {wipeMedia(videos[ovB], ovB)}
              <div className="cmp-wipetop" style={{ clipPath: clip }}>
                {wipeMedia(videos[ovA], ovA)}
              </div>
              {abOn && !pushHeld && <div className="cmp-abline" style={{ left: `${(splitX * 100).toFixed(2)}%` }} />}
              {showDiff && diff.state === "ready" && <canvas ref={diffCanvasRef} className="mcmp-diff" />}
              {showDiff ? (
                <span className="mcmp-num right">{nb}번 · 바뀐 곳</span>
              ) : pair ? (
                <>
                  <span className="mcmp-num">A · {na}번</span>
                  <span className="mcmp-num right">{nb}번 · B</span>
                </>
              ) : (
                <>
                  <span className="mcmp-num">1</span>
                  <span className="mcmp-num right">2</span>
                </>
              )}
            </div>
            {pair && (
              // 비교할 그림 — 3장 이상일 때만. 다른 그림에 마우스를 올리면 'A 로 / B 로' 로 바로 바꾼다(고르기로 돌아가지 않는다).
              <div className="mcmp-strip" role="group" aria-label="비교할 그림">
                <span className="mcmp-strip-lb">비교할 그림</span>
                {order.map((i) => {
                  const v = videos[i];
                  const role = i === pair.a ? "A" : i === pair.b ? "B" : null;
                  return (
                    <div key={i} className={"mcmp-strip-it" + (role ? " cur" : "")}>
                      <img key={imageKey(v)} src={v.url} alt={v.name} draggable={false} onError={wipeFallback(v)} />
                      <span className="mcmp-strip-n">
                        {slot(i)} · {v.name}
                      </span>
                      {role ? (
                        <span className="mcmp-strip-role">{role}</span>
                      ) : (
                        <span className="mcmp-strip-put">
                          <button onClick={() => setPair(i, pair.b)}>A 로</button>
                          <button onClick={() => setPair(pair.a, i)}>B 로</button>
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
            </>
          ) : (
            <div
              ref={colsRef}
              className={"cmp-cols mcmp-cols" + (fitContain ? " fit-contain" : "") + (picking ? " picking" : "")}
              style={{ gridTemplateColumns: `repeat(${videos.length}, minmax(220px, 1fr))` }}
            >
              {tileDrag && <div className="mcmp-dropline" style={{ left: tileDrag.x }} />}
              {order.map((i, p) => {
                const v = videos[i];
                const d = durs[i] || 0;
                // 짧은 영상이 먼저 끝났다 — 다른 영상이 끝날 때까지 마지막 장면에서 기다린다
                const ended = v.type === "video" && d > 0 && maxDur > d + END_EPS && t >= d - END_EPS;
                const pick = picking ? picking.indexOf(i) : -1; // 고르기 단계 — 0 = A, 1 = B
                return (
                  // 열쇠 = 원래 순번 — 순서가 바뀌어도 칸(영상 요소)을 옮길 뿐 다시 읽지 않는다
                  <div className={"cmp-col mcmp-tile" + (tileDrag?.from === p ? " dragging" : "") + (pick >= 0 ? " picked" : "")} key={i}>
                    <div className="cmp-thumb">
                      {v.type === "video" ? (
                        videoEl(v, i, togglePlay)
                      ) : (
                        <img
                          key={imageKey(v)}
                          src={v.url}
                          alt={v.name}
                          style={{ cursor: picking ? "pointer" : "zoom-in" }}
                          title={picking ? (pick >= 0 ? "다시 누르면 풀기" : "눌러서 고르기") : "클릭해 크게 보기"}
                          onClick={() => {
                            if (picking) return togglePick(i); // 고르기 단계에서는 크게 보기 대신 고르기
                            if (document.fullscreenElement) void document.exitFullscreen?.()?.catch(() => {}); // 라이트박스는 창 밖 형제라 전체화면 위에 안 보인다
                            setZoom({ url: v.full || v.url, type: "image", name: v.name });
                          }}
                          onLoad={(e) => {
                            const img = e.currentTarget;
                            if (img.dataset.fellback || !img.naturalWidth) return; // 대체 썸네일의 크기는 원본 크기가 아니다
                            const size = `${img.naturalWidth}×${img.naturalHeight}`;
                            setDims((prev) => (prev[i] === size ? prev : { ...prev, [i]: size }));
                          }}
                          onError={wipeFallback(v)}
                        />
                      )}
                      <span className="mcmp-num mcmp-grip" title="끌어서 순서 바꾸기" {...tileGrip(p)}>
                        <GripIcon />
                        {p + 1}
                      </span>
                      {v.type === "video" && (
                        <button
                          className={"mcmp-snd" + (sound === i ? " on" : "")}
                          aria-pressed={sound === i}
                          aria-label={sound === i ? "이 영상 소리 끄기" : "이 영상 소리 듣기"}
                          title={sound === i ? "이 영상 소리 끄기" : "이 영상 소리 듣기(한 번에 하나)"}
                          onClick={() => setSound((s) => (s === i ? null : i))}
                        >
                          <SpeakerIcon muted={sound !== i} />
                        </button>
                      )}
                      {v.final && pick < 0 && <span className="cmp-dr-star">★ 최종</span>}
                      {pick >= 0 && <span className="mcmp-pickmark">{pick === 0 ? "A" : "B"}</span>}
                      {ended && <span className="mcmp-ended">끝 — 마지막 장면에서 멈춤</span>}
                      <div className="mcmp-name">
                        {v.name}
                        {v.type === "video" ? (d > 0 ? ` · ${d.toFixed(1)}s` : "") : dims[i] ? <span className="mcmp-res">{dims[i]}</span> : null}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
        {hasVideo ? (
          <>
            {/* 재생 줄 — View 재생 창과 같은 자리: 왼쪽 창마다 도구 · 가운데 재생 · 오른쪽 ↻·배속 │ 소리 │ 보기 */}
            <div className="vtl-controls mcmp-controls" style={hide}>
              <div className="vtl-tot">
                <button
                  className={"vtl-pb" + (ab ? " on" : "")}
                  aria-pressed={!!ab}
                  title={ab ? `구간 반복 ${tc(ab.a)} – ${tc(ab.b)} — 누르면 끔` : "구간 반복 — 지금 위치부터 4초, 깃발을 끌어 조정 (I·O)"}
                  onClick={toggleAb}
                >
                  A–B
                </button>
              </div>
              <div className="vtl-center">
                <button className="vtl-pb" title="처음으로 (Home)" aria-label="처음으로" onClick={() => seek(range.start)}>
                  <ToStartIcon />
                </button>
                <button className="vtl-pb" title="한 프레임 뒤 (←)" aria-label="한 프레임 뒤" onClick={() => stepFrame(-1)}>
                  <FrameStepIcon back />
                </button>
                <span className="vtl-time cur">{tc(t)}</span>
                <button className="vtl-play" title="모두 재생/정지 (Space)" aria-label={playing ? "정지" : "재생"} onClick={togglePlay}>
                  <PlayPauseIcon playing={playing} />
                </button>
                <span className="vtl-time total">{tc(maxDur)}</span>
                <button className="vtl-pb" title="한 프레임 앞 (→)" aria-label="한 프레임 앞" onClick={() => stepFrame(1)}>
                  <FrameStepIcon />
                </button>
              </div>
              <div className="vtl-vol">
                <button
                  className={"vtl-pb" + (loop ? " on" : "")}
                  aria-pressed={loop}
                  title={loop ? "반복 재생 켜짐 (L)" : "반복 재생 꺼짐 — 끝에서 멈춤 (L)"}
                  onClick={() => setLoop((v) => !v)}
                >
                  <LoopIcon />
                </button>
                <div className="vtl-speed">
                  <button className={"vtl-pb" + (speed !== 1 ? " on" : "")} title="재생 속도" onClick={() => setSpeedMenu((o) => !o)}>
                    {speed}x
                  </button>
                  {speedMenu && (
                    <div className="vtl-speed-menu">
                      {SPEEDS.map((s) => (
                        <button
                          key={s}
                          className={s === speed ? "on" : ""}
                          onClick={() => {
                            setSpeed(s);
                            setSpeedMenu(false);
                          }}
                        >
                          {s}x
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                <span className="vtl-vsep" />
                <div className="mcmp-sound">
                  <button
                    className="mcmp-sndbtn"
                    aria-haspopup="menu"
                    aria-expanded={soundMenu}
                    title="소리 낼 영상 — 한 번에 하나"
                    onClick={() => setSoundMenu((o) => !o)}
                  >
                    <SpeakerIcon muted={sound == null} />
                    {sound == null ? "끔" : `${slot(sound)}번`}
                    <span className="mcmp-car">▾</span>
                  </button>
                  {soundMenu && (
                    <div className="mcmp-sndmenu" role="menu" aria-label="소리 낼 영상">
                      <button
                        role="menuitemradio"
                        aria-checked={sound == null}
                        className={sound == null ? "on" : ""}
                        onClick={() => {
                          setSound(null);
                          setSoundMenu(false);
                        }}
                      >
                        <SpeakerIcon muted />끔
                      </button>
                      {videoIdx.map((i) => (
                        <button
                          key={i}
                          role="menuitemradio"
                          aria-checked={sound === i}
                          className={sound === i ? "on" : ""}
                          onClick={() => {
                            setSound(i);
                            setSoundMenu(false);
                          }}
                        >
                          <SpeakerIcon />
                          {slot(i)}번
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={volume}
                  disabled={sound == null}
                  aria-label="소리 크기"
                  onChange={(e) => setVolume(Number(e.target.value))}
                />
              </div>
            </div>
            {/* 재생바 — View 와 같은 눈금 줄·빨간 재생 머리. 영상마다 한 줄, 짧은 영상은 끝난 뒤 '멈춤' 빗금 */}
            <div
              className="vtl-timeline mcmp-tl"
              style={hide}
              onPointerDown={onTlDown}
              onPointerMove={onTlMove}
              onPointerUp={endTlDrag}
              onPointerCancel={endTlDrag}
              onLostPointerCapture={endTlDrag}
            >
              <div className="vtl-ruler" ref={rulerRef}>
                {ticks.map((tk, k) => {
                  const p = frac(tk.t) * 100;
                  return (
                    <div key={k} className={"vtl-ruler-tick " + tk.kind} style={{ left: `${p}%` }}>
                      {tk.kind === "major" && p <= 91 && <span className="vtl-ruler-label">{tc(tk.t)}</span>}
                    </div>
                  );
                })}
              </div>
              <div ref={lanesRef} className="vtl-track mcmp-lanes" style={{ height: videoIdx.length * LANE_H + 6 }}>
                {laneDrag && <div className="mcmp-lane-drop" style={{ top: 3 + laneDrag.k * LANE_H - 4 }} />}
                {videoIdx.map((i, k) => {
                  const d = durs[i] || 0;
                  const top = 3 + k * LANE_H;
                  return (
                    <Fragment key={i}>
                      <div className={"mcmp-clip" + (laneDrag?.i === i ? " dragging" : "")} style={{ top, width: pct(d) }}>
                        <span className="mcmp-lane-grip" title="끌어서 순서 바꾸기" {...laneGrip(i)}>
                          <GripIcon />
                        </span>
                        <span className="mcmp-clip-n">{slot(i)}</span>
                        <span className="mcmp-clip-nm">{videos[i].name}</span>
                        {d > 0 && <span className="mcmp-clip-du">{d.toFixed(1)}s</span>}
                      </div>
                      {d > 0 && maxDur > d + END_EPS && (
                        <div className="mcmp-hold" style={{ top, left: pct(d), width: `${(1 - frac(d)) * 100}%` }}>
                          ❚❚ 멈춤 {(maxDur - d).toFixed(1)}s
                        </div>
                      )}
                    </Fragment>
                  );
                })}
              </div>
              {ab && (
                <>
                  <div className="mcmp-abband" style={{ left: pct(ab.a), width: `${(frac(ab.b) - frac(ab.a)) * 100}%` }} />
                  <div className="mcmp-abshade" style={{ left: 0, width: pct(ab.a) }} />
                  <div className="mcmp-abshade" style={{ left: pct(ab.b), right: 0 }} />
                  <span className="mcmp-flag a" data-flag="a" style={{ left: pct(ab.a) }} title={`구간 시작 ${tc(ab.a)} — 끌어서 옮김 (I)`}>
                    A
                  </span>
                  <span className="mcmp-flag b" data-flag="b" style={{ left: pct(ab.b) }} title={`구간 끝 ${tc(ab.b)} — 끌어서 옮김 (O)`}>
                    B
                  </span>
                </>
              )}
              <div className="vtl-playhead" style={{ left: pct(t) }}>
                <span className="vtl-now">{tc(t)}</span>
              </div>
            </div>
          </>
        ) : canDiff ? (
          // 그림만 — 재생 줄·재생바 없음. 그림 2장 겹쳐 비교면 바뀐 픽셀 단추·민감도만 이 줄에(Jay 12-11 시안 v12). 보기 단추는 머리 줄
          <div className="vtl-controls mcmp-controls slim" style={hide}>
            <div className="vtl-tot" style={{ "--px": diffColor } as CSSProperties}>
              {/* 나눈 단추(Jay 12-11 C안) — 본체 = 켜고 끄기(켜면 고른 색), 끝 = 고른 색 동그라미 칸 → 위로 색 판(시안 v16 D, 꺼져 있어도 누름) */}
              <span ref={pxSplitRef} className={"mcmp-pxsplit" + (diffOn ? " on" : "")}>
                <button
                  className={"mcmp-pxbtn" + (diffOn ? " on" : "")}
                  aria-pressed={diffOn}
                  title={diffOn ? "흰 선 비교로 돌아가기" : "2번 그림에서 1번과 다른 픽셀만 고른 색으로"}
                  onClick={toggleDiff}
                >
                  <ChangedPixelsIcon />
                  Show Changed Pixels
                </button>
                <button
                  className="mcmp-pxmore"
                  aria-label="칠하는 색"
                  aria-haspopup="true"
                  aria-expanded={colorOpen}
                  title="바뀐 곳 칠하는 색"
                  onClick={() => setColorOpen((o) => !o)}
                >
                  <i className="mcmp-pxdot" aria-hidden="true" />
                </button>
                {colorOpen && (
                  <div className="mcmp-pxpal" role="group" aria-label="바뀐 곳 칠하는 색">
                    <span className="mcmp-pxpal-t">바뀐 곳 칠하는 색</span>
                    <span className="mcmp-pxpal-row">
                      {DIFF_COLORS.map(([name, c]) => (
                        <button
                          key={c}
                          className={"mcmp-sw" + (c === diffColor ? " on" : "")}
                          style={{ background: c }}
                          aria-label={name}
                          aria-pressed={c === diffColor}
                          title={name}
                          onClick={() => {
                            pickColor(c);
                            setColorOpen(false);
                          }}
                        />
                      ))}
                      <label className="mcmp-sw add" title="직접 고르기">
                        +
                        <input type="color" aria-label="직접 고르기" value={diffColor} onChange={(e) => pickColor(e.target.value)} />
                      </label>
                    </span>
                  </div>
                )}
              </span>
              {/* 민감도 5칸(Jay 12-11 시안 v14 2번) — 고른 칸까지 옅게, 고른 칸은 고른 색. ←→ 로도 고른다 */}
              <div
                className={"mcmp-sens" + (diffOn ? "" : " off")}
                role="radiogroup"
                aria-label="민감도"
                aria-disabled={!diffOn}
                onKeyDown={(e) => {
                  if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
                  e.preventDefault();
                  e.stopPropagation();
                  const n = Math.min(SENS_STEPS.length - 1, Math.max(0, sensStep + (e.key === "ArrowLeft" ? -1 : 1)));
                  setSensStep(n);
                  e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')[n]?.focus();
                }}
              >
                <b>민감도</b>
                <span>작은 차이도</span>
                <span className="mcmp-sens-steps">
                  {SENS_STEPS.map((v, i) => (
                    <button
                      key={v}
                      role="radio"
                      aria-checked={i === sensStep}
                      tabIndex={i === sensStep ? 0 : -1}
                      disabled={!diffOn}
                      className={i < sensStep ? "past" : i === sensStep ? "on" : undefined}
                      title={`차이 ${v} 넘게 칠한다`}
                      onClick={() => setSensStep(i)}
                    >
                      {i + 1}
                    </button>
                  ))}
                </span>
                <span>큰 변화만</span>
              </div>
            </div>
          </div>
        ) : null}
        {extras?.drawer(order)}
        <div className="vtl-foot mcmp-foot">
          <span className="vtl-hint">{footHints.join(" · ")}</span>
        </div>
        {extras?.frameExtra}
      </div>
      <CompareSourceLightbox preview={zoom} onClose={() => setZoom(null)} />
    </>
  );
}
