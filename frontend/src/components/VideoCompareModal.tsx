// 단순 미디어 비교 — 생성정보(프롬프트·파라미터) 없이 이미지·영상 2개+를 나란히(같은 종류 2개면 겹쳐서도) 본다. 보기 전용.
// (생성카드끼리는 CompareModal 로 전체 비교. 여기는 레퍼런스처럼 생성본이 아닌 미디어가 섞였을 때 '보기' 전용.)
// 영상은 창 안 시계 하나로 맞춘다(Jay 12-11 시안 v2): 재생바 하나로 동시 재생·멈춤·탐색, 짧은 영상은 끝나면 마지막 장면에서 멈춤,
//  반복·배속·A–B 구간·프레임 이동·소리 고르기·전체화면. 버전 비교(CompareModal)는 공용 바인더(lib/synchronizedVideos) 그대로다.
import { useWindowEscape } from "../lib/useEscapeClose";
import { useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type SyntheticEvent } from "react";
import { timecode as tc } from "../lib/viewTiming";
import {
  CloseIcon, FitIcon, FrameCornersIcon, FrameStepIcon, LoopIcon, OverlayCompareIcon, PlayPauseIcon, SideBySideIcon, ToStartIcon,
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
  full?: string; // 클릭해 크게 볼 때 쓸 원본(고해상도) URL — 없으면 url 사용
}

// push 단추를 누르는 키 — 단추의 표준 누름 키 둘(CompareModal 과 같다).
const isPushKey = (key: string) => key === " " || key === "Enter";
const SPEEDS = [0.25, 0.5, 1, 1.5, 2];
// 끝 장면 = 길이보다 조금 앞 — 길이 그 자리로 보내면 검은 화면을 그리는 브라우저가 있다.
const END_EPS = 0.05;
// 재생 중 이만큼 어긋날 때만 시계 자리로 다시 맞춘다(작게 잡으면 자꾸 되감겨 끊겨 보인다).
const DRIFT = 0.25;
// shortcut: 한 프레임 = 1/24초 — 브라우저가 영상의 프레임 수를 알려 주지 않는다. 다른 fps 에서 어긋나 보이면 requestVideoFrameCallback 으로.
export const FRAME_SECONDS = 1 / 24;

/** 시계 t 에서 길이 dur 인 영상이 보일 자리 — 끝난 영상은 마지막 장면에 멈춰 있다. */
export function mediaTimeAt(t: number, dur: number): number {
  return Math.max(0, Math.min(t, dur - END_EPS));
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
}: {
  videos: CompareVideo[];
  onClose: () => void;
}) {
  const winRef = useRef<HTMLDivElement>(null);
  const videoRefs = useRef<(HTMLVideoElement | null)[]>([]);
  const rulerRef = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState<CompareSourcePreview | null>(null); // 클릭해 크게 보기(라이트박스)
  // 겹쳐 비교 — 같은 종류 2개일 때만. A/B 분할선(토글) + push(꾹). 이미지 2장은 예전 '이미지 비교' 그대로, 영상 2개도 같은 조작.
  const [overlay, setOverlay] = useState(false);
  const [abOn, setAbOn] = useState(false); // 기본 꺼짐 — 아무것도 안 누른 상태로 시작
  const [pushHeld, setPushHeld] = useState(false);
  const pushRef = useRef<HTMLButtonElement>(null);
  const [splitX, setSplitX] = useState(0.5);
  const canOverlay = videos.length === 2 && videos[0].type === videos[1].type;
  const showOverlay = overlay && canOverlay;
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

  // 재생 — 창 안 시계(t) 하나. 모든 영상은 이 시계를 따라간다(이미지는 그대로 보인다).
  const videoIdx = videos.flatMap((v, i) => (v.type === "video" ? [i] : []));
  const hasVideo = videoIdx.length > 0;
  const [durs, setDurs] = useState<number[]>([]);
  const maxDur = Math.max(0, ...videoIdx.map((i) => durs[i] || 0));
  const [t, setT] = useState(0);
  const tRef = useRef(0);
  const [playing, setPlaying] = useState(false);
  const [loop, setLoop] = useState(true);
  const [speed, setSpeed] = useState(1);
  const [speedMenu, setSpeedMenu] = useState(false);
  const [ab, setAb] = useState<{ a: number; b: number } | null>(null); // A–B 구간 반복
  const [abArm, setAbArm] = useState(false); // 재생바 위를 끌어 구간을 정하려는 중
  const [abDraft, setAbDraft] = useState<{ a: number; b: number } | null>(null);
  const dragRef = useRef<{ arm: boolean; t0: number } | null>(null);
  const [sound, setSound] = useState<number | null>(null); // 소리 낼 영상 — 한 번에 하나, 기본 끔
  const [volume, setVolume] = useState(0.8);
  const [isFs, setIsFs] = useState(false);
  const range = { start: ab ? ab.a : 0, end: ab ? ab.b : maxDur };

  /** 모든 영상을 시계 time 에 맞춘다. run = 재생 중(아직 안 끝난 영상은 재생), hard = 어긋남이 작아도 자리를 맞춘다. */
  const syncVideos = (time: number, run: boolean, hard: boolean) => {
    videoRefs.current.forEach((v, i) => {
      // 길이를 아직 모르면 건너뛴다 — 읽히면 onLoadedMetadata 가 시계 자리로 보낸다
      if (!v || videos[i]?.type !== "video" || !(v.duration > 0)) return;
      const target = mediaTimeAt(time, v.duration);
      const live = run && time < v.duration - END_EPS;
      if (Math.abs(v.currentTime - target) > (live && !hard ? DRIFT : 0.02)) v.currentTime = target;
      if (live) {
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
    if (range.end > 0 && (tRef.current >= range.end - 0.01 || tRef.current < range.start)) seek(range.start, false);
    setPlaying(true);
  };
  const stepFrame = (dir: 1 | -1) => {
    setPlaying(false);
    seek(tRef.current + dir * FRAME_SECONDS, false);
  };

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
  }, [playing, speed, loop, ab, maxDur]); // eslint-disable-line react-hooks/exhaustive-deps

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
    const d = v.duration;
    setDurs((prev) => {
      if (prev[i] === d) return prev;
      const next = [...prev];
      next[i] = d;
      return next;
    });
    v.playbackRate = speed;
    v.muted = sound !== i;
    v.volume = volume;
    if (d > 0) v.currentTime = mediaTimeAt(tRef.current, d); // 재생 중이면 다음 프레임에 시계가 재생까지 건다
  };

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

  // 단축키 — Space 재생/정지 · Home 처음으로 · ←→ 한 프레임 · L 반복 · F 전체화면. 아래 키 가로채기가 최신 상태로 부른다.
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
  useWindowEscape(() => (zoom ? setZoom(null) : onClose()), true, true);

  // 와이프용 이미지 로드 실패 → 검증된 대체(썸네일)로 1회만 교체(컬럼 표시와 동일 규칙).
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
    setAbOn(false);
    setSplitX(0.5);
    setPushHeld(false);
  };

  // 재생바 — 누르거나 끌면 모든 영상이 그 시각으로. A–B 를 켠 뒤 끌면 그 사이가 반복 구간.
  const timeAt = (clientX: number) => {
    const r = rulerRef.current?.getBoundingClientRect();
    if (!r || !r.width || !(maxDur > 0)) return 0;
    return Math.min(1, Math.max(0, (clientX - r.left) / r.width)) * maxDur;
  };
  const onBarDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !(maxDur > 0)) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    const t0 = timeAt(e.clientX);
    dragRef.current = { arm: abArm, t0 };
    if (abArm) setAbDraft({ a: t0, b: t0 });
    else seek(t0);
  };
  const onBarMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d) return;
    const now = timeAt(e.clientX);
    if (d.arm) setAbDraft({ a: Math.min(d.t0, now), b: Math.max(d.t0, now) });
    else seek(now);
  };
  const endBarDrag = (e: ReactPointerEvent<HTMLDivElement>, keep: boolean) => {
    const d = dragRef.current;
    dragRef.current = null;
    if (!d?.arm) return;
    setAbDraft(null);
    if (!keep) return;
    const now = timeAt(e.clientX);
    const a = Math.min(d.t0, now);
    const b = Math.max(d.t0, now);
    if (b - a < 0.1) return; // 너무 짧으면 구간으로 치지 않는다(그냥 누름) — 계속 정하는 중
    setAb({ a, b });
    setAbArm(false);
    seek(a);
  };

  const frac = (x: number) => (maxDur > 0 ? Math.min(1, Math.max(0, x / maxDur)) : 0);
  const at = (x: number) => ({ "--f": frac(x) }) as CSSProperties;
  const tickStep = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300].find((s) => maxDur / s <= 8) ?? 600;
  const ticks = maxDur > 0 ? Array.from({ length: Math.floor(maxDur / tickStep + 1e-6) + 1 }, (_, k) => k * tickStep) : [];
  const band = abDraft ?? ab;

  const videoEl = (v: CompareVideo, i: number, onClick?: () => void) => (
    <video
      ref={(el) => {
        videoRefs.current[i] = el;
      }}
      src={v.url}
      muted
      playsInline
      preload="metadata"
      onLoadedMetadata={onMeta(i)}
      onClick={onClick}
    />
  );
  const wipeMedia = (v: CompareVideo, i: number) =>
    v.type === "video" ? videoEl(v, i) : <img src={v.url} alt="" draggable={false} onError={wipeFallback(v)} />;
  const clip = pushHeld ? "inset(0 100% 0 0)" : abOn ? `inset(0 ${(100 - splitX * 100).toFixed(2)}% 0 0)` : "none";

  return (
    <>
      <div className="cmp-backdrop" onMouseDown={onClose} />
      <div ref={winRef} className="cmp-modal mcmp" role="dialog" aria-label="미디어 비교">
        <header className="admin-head">
          <span className="admin-title mcmp-title">
            COMPARE<span className="mcmp-count">{videos.length}</span>
          </span>
          <div className="cmp-toggles">
            <div className="mcmp-seg" role="group" aria-label="보기">
              <button className={showOverlay ? "" : "on"} aria-pressed={!showOverlay} title="나란히 보기" onClick={() => pickOverlay(false)}>
                <SideBySideIcon />
                나란히
              </button>
              <button
                className={showOverlay ? "on" : ""}
                aria-pressed={showOverlay}
                disabled={!canOverlay}
                title={
                  !canOverlay
                    ? "같은 종류 2개(이미지 2장 · 영상 2개)일 때만 겹쳐 볼 수 있습니다"
                    : videos[0].type === "video"
                      ? "영상 2개를 겹쳐 비교 — push(꾹)·A/B 분할선"
                      : "이미지 2장을 겹쳐 비교 — push(꾹)·A/B 분할선"
                }
                onClick={() => pickOverlay(true)}
              >
                <OverlayCompareIcon />
                겹쳐 비교
              </button>
            </div>
            <button
              className={"fit-toggle" + (fitContain ? " on" : "")}
              disabled={showOverlay}
              onClick={() => setFitContain((v) => !v)}
              title={
                fitContain
                  ? "전체 보기(블랙바) — 클릭 시 꽉 채우기"
                  : "꽉 채우기(크롭) — 클릭 시 전체 보기"
              }
            >
              <FitIcon filled={!fitContain} />
            </button>
            <button className="fit-toggle mcmp-fs" onClick={toggleFs} title={isFs ? "창 모드 (F)" : "전체화면 (F)"} aria-label={isFs ? "창 모드" : "전체화면"}>
              <FrameCornersIcon inward={isFs} />
            </button>
            <button className="assets-x" onClick={onClose} title="닫기">
              <CloseIcon />
            </button>
          </div>
        </header>
        <div className="cmp-body">
          {showOverlay ? (
            // 두 층을 늘 그리고 위층(A=1번)만 잘라 보인다 — 영상은 층을 바꿔 끼우면 재생 위치가 끊긴다.
            //  A 는 불투명 배경 wrapper 로 겹치고 wrapper 를 clip — 비율이 달라 contain 레터박스가 생겨도 아래 B 가 A 쪽에 비치지 않는다(코덱스 WARN).
            <div
              className={"cmp-imgwipe tall" + (abOn && !pushHeld ? " ab" : "")}
              onPointerMove={
                abOn && !pushHeld
                  ? (e) => {
                      const rect = e.currentTarget.getBoundingClientRect();
                      if (!rect.width) return;
                      setSplitX(Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)));
                    }
                  : undefined
              }
              onClick={hasVideo ? (e) => { if (!(e.target as HTMLElement).closest(".cmp-abbtns")) togglePlay(); } : undefined}
            >
              {wipeMedia(videos[1], 1)}
              <div className="cmp-wipetop" style={{ clipPath: clip }}>
                {wipeMedia(videos[0], 0)}
              </div>
              {abOn && !pushHeld && <div className="cmp-abline" style={{ left: `${(splitX * 100).toFixed(2)}%` }} />}
              <div className="cmp-ablabel">{pushHeld ? "B 2번" : abOn ? "A 1번 · 2번 B" : "A 1번"}</div>
              {/* push 는 키보드로도 누르고 있을 수 있다 — Space·Enter 를 누르는 동안만, 떼거나 초점이 떠나면 끝난다(뗌을 놓쳐 2번에 붙지 않게). */}
              <div className="cmp-abbtns">
                <button
                  ref={pushRef}
                  className={pushHeld ? "on" : ""}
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
                  비교 push
                </button>
                <button
                  className={abOn ? "on" : ""}
                  title="마우스를 좌우로 움직여 분할선 비교 — 왼쪽 1번 / 오른쪽 2번"
                  onClick={() => {
                    setAbOn((v) => !v);
                    setSplitX(0.5);
                  }}
                >
                  비교 A/B
                </button>
              </div>
            </div>
          ) : (
            <div
              className={"cmp-cols mcmp-cols" + (fitContain ? " fit-contain" : "")}
              style={{ gridTemplateColumns: `repeat(${videos.length}, minmax(220px, 1fr))` }}
            >
              {videos.map((v, i) => {
                const d = durs[i] || 0;
                // 짧은 영상이 먼저 끝났다 — 다른 영상이 끝날 때까지 마지막 장면에서 기다린다
                const ended = v.type === "video" && d > 0 && maxDur > d + END_EPS && t >= d - END_EPS;
                return (
                  <div className="cmp-col mcmp-tile" key={i}>
                    <div className="cmp-thumb">
                      {v.type === "video" ? (
                        videoEl(v, i, togglePlay)
                      ) : (
                        <img
                          src={v.url}
                          alt={v.name}
                          style={{ cursor: "zoom-in" }}
                          title="클릭해 크게 보기"
                          onClick={() => {
                            if (document.fullscreenElement) void document.exitFullscreen?.()?.catch(() => {}); // 라이트박스는 창 밖 형제라 전체화면 위에 안 보인다
                            setZoom({ url: v.full || v.url, type: "image", name: v.name });
                          }}
                          onError={(e) => {
                            // 고해상도 URL 로드 실패 → 검증된 대체(썸네일)로 '한 번만' 교체. img.src 는 절대 URL 로
                            //  정규화되고 v.fallback 은 상대 /api 라 문자열 비교가 항상 달라, fallback 도 404 면
                            //  무한 재요청이 났다 → dataset 플래그로 1회 적용 보장.
                            const img = e.currentTarget;
                            if (v.fallback && !img.dataset.fellback) {
                              img.dataset.fellback = "1";
                              img.src = v.fallback;
                            }
                          }}
                        />
                      )}
                      <span className="mcmp-num">{i + 1}</span>
                      {v.type === "video" && (
                        <button
                          className={"mcmp-snd" + (sound === i ? " on" : "")}
                          aria-pressed={sound === i}
                          title={sound === i ? "이 영상 소리 끄기" : "이 영상 소리 듣기(한 번에 하나)"}
                          onClick={() => setSound((s) => (s === i ? null : i))}
                        >
                          {sound === i ? "🔊" : "🔇"}
                        </button>
                      )}
                      {ended && <span className="mcmp-ended">끝 — 마지막 장면에서 멈춤</span>}
                      <div className="mcmp-name">
                        {v.name}
                        {d > 0 ? ` · ${d.toFixed(1)}s` : ""}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
        {hasVideo && (
          <>
            {/* 재생 줄 — View 재생 창(.vtl-*)과 같은 단추 모양 */}
            <div className="vtl-controls mcmp-controls">
              <div className="vtl-tot">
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
                <button
                  className={"vtl-pb" + (ab || abArm ? " on" : "")}
                  aria-pressed={!!ab}
                  title={
                    ab
                      ? `구간 반복 ${tc(ab.a)} – ${tc(ab.b)} — 누르면 끔`
                      : abArm
                        ? "재생바 위를 끌어 구간을 정하세요 — 누르면 취소"
                        : "구간 반복 — 재생바 위를 끌어 정합니다"
                  }
                  onClick={() => {
                    if (ab) {
                      setAb(null);
                      setAbArm(false);
                    } else setAbArm((v) => !v);
                  }}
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
                <select
                  className="mcmp-sound"
                  value={sound ?? ""}
                  title="소리 낼 영상 — 한 번에 하나"
                  aria-label="소리 낼 영상"
                  onChange={(e) => setSound(e.target.value === "" ? null : Number(e.target.value))}
                >
                  <option value="">🔇 끔</option>
                  {videoIdx.map((i) => (
                    <option key={i} value={i}>
                      🔊 {i + 1}번
                    </option>
                  ))}
                </select>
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
            {/* 재생바 하나 + 영상마다 줄 — 짧은 영상은 끝난 뒤 빗금(마지막 장면에서 멈춤) */}
            <div
              className={"mcmp-bar" + (abArm ? " arming" : "")}
              onPointerDown={onBarDown}
              onPointerMove={onBarMove}
              onPointerUp={(e) => endBarDrag(e, true)}
              onPointerCancel={(e) => endBarDrag(e, false)}
              onLostPointerCapture={(e) => endBarDrag(e, false)}
            >
              <div className="mcmp-ruler" ref={rulerRef}>
                {ticks.map((s) => (
                  <span key={s} className="mcmp-tick" style={at(s)}>
                    {s < 60 ? `${+s.toFixed(1)}s` : tc(s)}
                  </span>
                ))}
              </div>
              {band && <div className="mcmp-band" style={{ "--f": frac(band.a), "--w": frac(band.b) - frac(band.a) } as CSSProperties} />}
              {videoIdx.map((i) => {
                const d = durs[i] || 0;
                return (
                  <div className="mcmp-lane" key={i}>
                    <b>{i + 1}</b>
                    <div className="mcmp-track">
                      <div className="mcmp-len" style={{ width: `${frac(d) * 100}%` }}>
                        <div className="mcmp-done" style={{ width: `${d > 0 ? Math.min(1, t / d) * 100 : 0}%` }} />
                        <span className="mcmp-lbl">
                          {videos[i].name}
                          {d > 0 ? ` · ${d.toFixed(1)}s` : ""}
                        </span>
                      </div>
                    </div>
                  </div>
                );
              })}
              <div className="mcmp-head" style={at(t)} />
            </div>
          </>
        )}
      </div>
      <CompareSourceLightbox preview={zoom} onClose={() => setZoom(null)} />
    </>
  );
}
