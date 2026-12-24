// View 노드 재생 — 연결된 생성물(영상/이미지)들을 순서대로 이어 '끊김없이 연속 재생'하는 타임라인 플레이어.
//  · 별도 영상 파일을 하나로 합치지 않고, <video> 를 클립 순서대로 재생하며 '가상 타임라인'(앞 조각 길이 합
//    + 현재 위치)으로 재생헤드·스크러버를 계산한다. 이미지 클립은 정한 길이(기본 3초) 동안 정지화면으로 재생.
//  · 길이 조절(Jay 2026-12-10 시안 v5): Time(총 길이) · 클립 오른쪽 끝 끌기·숫자 · ↻ 반복/멈춤 · 배속(미리보기만).
//    길이 규칙은 lib/viewTiming 한 곳 — [다운로드] 합치기도 같은 길이를 받는다. 정한 값은 View 카드(viewTiming)에 남는다.
import { activationKeyOwned, useModalFocus } from "../../lib/keyGate";
import { useEscapeClose } from "../../lib/useEscapeClose";
import { addWindowMouseDrag, removeWindowMouseDrag } from "../../lib/windowDrag";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../lib/i18n";
import { flashMsg } from "../../lib/flash";
import { CloseIcon, ExpandIcon, FrameStepIcon, LoopIcon, PlayPauseIcon, SpeakerIcon, ToStartIcon } from "../common/ViewIcons";
import { HttpError } from "../../lib/http";
import type { SceneViewTiming } from "../../lib/scenes";
import {
  IMG_DUR, clampLen, cleanTiming, clipLengths, fitLengths, locate, parseTime, playPlan, rulerTicks, timecode as tc, videoLocal,
} from "../../lib/viewTiming";
import { useFrameSeconds } from "../../lib/videoDuration";

export interface TimelineClip {
  url: string;
  type: "image" | "video" | "audio";
  name?: string;
  thumb?: string | null;
  key?: string; // 길이 저장 열쇠(결과 id · Comfy 출력 주소). 없으면 url
}

// 다운로드에 싣는 길이 — 길이를 건드린 View 만 보낸다(안 건드리면 지금과 같은 합치기). null 칸 = 원래 길이
export interface TimelineDownloadPlan {
  durs: (number | null)[];
  total?: number;
  loop: boolean;
}

const SPEEDS = [0.25, 0.5, 1, 1.5, 2];
const clipKey = (c: TimelineClip) => c.key || c.url;
const KIND: Record<TimelineClip["type"], string> = { image: "IMG", video: "VID", audio: "AUD" };

export function ViewTimeline({
  clips,
  onClose,
  onDownload,
  timing: savedTiming,
  onTimingChange,
}: {
  clips: TimelineClip[];
  onClose: () => void;
  onDownload?: (srcs: string[], name: string, plan?: TimelineDownloadPlan) => Promise<void>;
  timing?: SceneViewTiming; // 처음 값 — 창 안에서 바꾼 값은 onTimingChange 로 카드에 남긴다
  onTimingChange?: (timing: SceneViewTiming | undefined) => void;
}) {
  const t = useT();
  const [retry, setRetry] = useState(0);
  const [measured, setMeasured] = useState<number[]>(() => clips.map((c) => (c.type === "image" ? IMG_DUR : 0)));
  const [timing, setTiming] = useState<SceneViewTiming>(() => cleanTiming(savedTiming) || {});
  const [idx, setIdx] = useState(0);
  const [playing, setPlaying] = useState(true);
  const [clipTime, setClipTime] = useState(0);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [speed, setSpeed] = useState(1);
  const [speedMenu, setSpeedMenu] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [isFs, setIsFs] = useState(false); // 전체화면 여부
  const [cycle, setCycle] = useState(0); // 조각을 처음부터 다시 시작할 때마다 증가 — 같은 클립 재시작(단일/반복) 강제 remount 용
  const [selected, setSelected] = useState<number | null>(null); // 고른 클립(아래 줄에서 숫자로 길이)
  const [dragSpan, setDragSpan] = useState<number | null>(null); // 길이 끌기 중엔 눈금 폭을 줄이지 않는다(손잡이가 커서에서 달아나지 않게)
  const [totalDraft, setTotalDraft] = useState<string | null>(null);
  const [lenDraft, setLenDraft] = useState<string | null>(null);
  const vtlRef = useRef<HTMLDivElement>(null); // 전체화면 대상 컨테이너
  const videoRef = useRef<HTMLVideoElement>(null);
  const seekRef = useRef<{ time: number; base: number; hold: boolean } | null>(null); // 조각 전환 후 적용할 영상 위치
  const loopBaseRef = useRef(0); // 늘린 영상을 되풀이할 때 앞서 돈 길이
  const holdRef = useRef(false); // 늘린 영상이 끝나 마지막 장면에 멈춰 있는 중
  const idxRef = useRef(idx);
  idxRef.current = idx;
  const playingRef = useRef(playing);
  playingRef.current = playing;
  const clipTimeRef = useRef(clipTime);
  clipTimeRef.current = clipTime;
  const speedRef = useRef(speed);
  speedRef.current = speed;
  // 0 = 대기, -1 = 측정 실패. 실패 시 3초는 미리보기에만 쓴다.
  const naturals = useMemo(() => measured.map(d => d < 0 ? IMG_DUR : d), [measured]);
  const naturalsRef = useRef(naturals);
  naturalsRef.current = naturals;
  const timingRef = useRef(timing);
  timingRef.current = timing;

  const keys = useMemo(() => clips.map(clipKey), [clips]);
  const confirmed = useMemo(() => clipLengths(keys, measured, timing), [keys, measured, timing]);
  const lens = useMemo(() => confirmed.map(d => d < 0 ? IMG_DUR : d), [confirmed]);
  const plan = useMemo(() => playPlan(lens, timing.total), [lens, timing.total]);
  const failed = useMemo(() => timing.total != null && confirmed.includes(-1), [confirmed, timing.total]);
  const needsLength = useMemo(() => timing.total != null && confirmed.some(d => d <= 0), [confirmed, timing.total]);
  const loop = !!timing.loop;
  const loopRef = useRef(loop);
  loopRef.current = loop;
  const playRef = useRef(plan.play);
  playRef.current = plan.play;
  const lensRef = useRef(lens); // 0 = 아직 원래 길이를 못 읽은 영상(잘린 것과 다르다 — 건너뛰거나 자르지 않는다)
  lensRef.current = lens;
  const segCount = plan.play.length;

  const cur = idx < clips.length ? clips[idx] : undefined; // idx === clips.length = 끝의 빈 칸(검은 화면)
  const isGap = idx >= clips.length && idx < segCount;
  const isVideo = !!cur && (cur.type === "video" || cur.type === "audio");
  const oneFrame = useFrameSeconds(cur?.type === "video" ? [cur.url] : []);
  const before = plan.playStarts[idx] ?? plan.end;
  const virtual = before + clipTime;
  const span = Math.max(plan.span, dragSpan ?? 0);
  const pctOf = useCallback((t: number) => (span > 0 ? (t / span) * 100 : 0), [span]);

  // 길이 바꾸기 — 화면 값은 바로, 카드 저장은 persist 일 때만(끌기 중엔 놓을 때 한 번)
  const saveTiming = useCallback((next: SceneViewTiming, persist = true) => {
    timingRef.current = next;
    setTiming(next);
    if (persist) onTimingChange?.(cleanTiming(next));
  }, [onTimingChange]);

  useEffect(() => {
    const probes: HTMLVideoElement[] = [];
    clips.forEach((c, i) => {
      if (c.type === "image" || measured[i] > 0) return;
      const v = document.createElement("video");
      probes.push(v);
      v.preload = "metadata";
      const record = (duration: number) => {
        setMeasured(prev => {
          if (prev[i] === duration || (prev[i] > 0 && duration < 0)) return prev;
          const next = [...prev];
          next[i] = duration;
          return next;
        });
      };
      v.onloadedmetadata = v.ondurationchange = () => record(Number.isFinite(v.duration) && v.duration > 0 ? v.duration : -1);
      v.onerror = () => record(-1);
      v.src = c.url;
    });
    return () => {
      for (const v of probes) {
        v.onloadedmetadata = v.ondurationchange = v.onerror = null;
        v.removeAttribute("src");
      }
    };
  }, [clips, retry]);

  // 다음 조각으로. 마지막이면 처음으로 — 기본 반복 재생(끊김없이 순환). Time 밖으로 잘린 클립은 건너뛴다
  //  (길이를 아직 못 읽은 영상은 잘린 것이 아니다 — 재생하면 영상 끝이 다음으로 넘긴다).
  //  cycle 을 올려 video key(idx-cycle) 를 바꿔, 같은 클립으로 되돌아가는 경우(단일 클립/반복)에도 remount·재시작되게 한다.
  const goNext = useCallback(() => {
    const p = playRef.current;
    const lns = lensRef.current;
    let next = -1;
    for (let k = 1; k <= p.length; k++) {
      const j = (idxRef.current + k) % p.length;
      if (j >= lns.length || !(lns[j] > 0 && p[j] <= 0)) {
        next = j;
        break;
      }
    }
    if (next < 0) return;
    seekRef.current = { time: 0, base: 0, hold: false };
    loopBaseRef.current = 0;
    holdRef.current = false;
    setClipTime(0);
    setCycle((c) => c + 1);
    setIdx(next);
  }, []);

  // 가상 시간(vt)으로 이동 — 어느 조각의 어느 오프셋인지 찾아 seek. 늘린 영상 구간이면 되풀이 위치·멈춤으로 맞춘다.
  const seekTo = useCallback(
    (vt: number) => {
      const p = playRef.current;
      const tot = p.reduce((a, b) => a + b, 0);
      if (tot <= 0) return;
      const { index, offset } = locate(p, Math.max(0, Math.min(vt, tot)));
      const vid = !!clips[index] && clips[index].type !== "image";
      const local = vid ? videoLocal(offset, naturalsRef.current[index], loopRef.current) : { time: offset, base: 0, hold: false };
      setClipTime(offset);
      clipTimeRef.current = offset;
      loopBaseRef.current = local.base;
      holdRef.current = local.hold;
      if (index === idxRef.current) {
        seekRef.current = null; // 같은 클립: 즉시 seek(대기 없음)
        const v = videoRef.current;
        if (v && vid) {
          try {
            v.currentTime = local.time;
          } catch {
            /* seek 전 로드 안 됨 — 무시 */
          }
          if (local.hold) v.pause();
          else if (playingRef.current) void v.play().catch(() => {});
        }
      } else {
        seekRef.current = local; // 다른 클립: remount 후 onLoadedMetadata 에서 적용
        setIdx(index);
      }
    },
    [clips],
  );

  // Time 축소로 빈 칸이나 현재 클립이 사라지면 새 끝에 맞춘다. 미측정 영상은 건너뛰지 않는다.
  useLayoutEffect(() => {
    const i = idxRef.current;
    const limit = plan.play[i];
    if (lens[i] === 0) return;
    if (limit == null || limit <= 0 || clipTimeRef.current > limit) {
      if (plan.end > 0) seekTo(Math.min(plan.end, (plan.playStarts[i] ?? plan.end) + clipTimeRef.current));
      else if (clips.length) goNext();
    }
  }, [plan, lens, seekTo, clips.length, goNext]);

  // 새 클립 로드 시 seek 위치 적용 + 볼륨·배속 반영 + 재생 중이면 재생(멈춤 구간이면 그대로 둔다).
  const onLoaded = () => {
    const v = videoRef.current;
    if (!v) return;
    if (seekRef.current) {
      try {
        v.currentTime = seekRef.current.time;
      } catch {
        /* noop */
      }
      seekRef.current = null;
    }
    v.muted = muted;
    v.volume = volume;
    v.playbackRate = speedRef.current;
    if (playingRef.current && !holdRef.current) void v.play().catch(() => {});
  };
  const onTime = () => {
    const v = videoRef.current;
    if (v && !holdRef.current) setClipTime(loopBaseRef.current + v.currentTime);
  };
  // 영상이 제 길이를 다 돌았다 — 정한 길이가 남았으면 되풀이(↻) 또는 마지막 장면 멈춤, 다 됐으면 다음 조각.
  const onEnded = () => {
    const v = videoRef.current;
    const nat = v && isFinite(v.duration) && v.duration > 0 ? v.duration : naturalsRef.current[idxRef.current] || 0;
    const lim = playRef.current[idxRef.current] ?? 0;
    const reached = loopBaseRef.current + nat;
    if (!nat || reached >= lim - 0.05) {
      goNext();
      return;
    }
    if (loopRef.current) {
      loopBaseRef.current = reached;
      if (v) {
        v.currentTime = 0;
        void v.play().catch(() => {});
      }
    } else {
      holdRef.current = true; // 마지막 장면(끝난 영상)이 그대로 보인다 — 남은 시간은 아래 시계가 센다
      clipTimeRef.current = reached;
      setClipTime(reached);
    }
  };

  // play/pause 를 현재 비디오에 반영. ★대기 중인 seek(seekRef)가 있으면 play 를 미룬다 —
  //   remount 직후 onLoaded 가 currentTime 을 맞춘 뒤 재생해야 0초부터 잠깐 재생되는 문제를 막는다.
  //   멈춤 구간(holdRef)엔 play 하지 않는다 — 끝난 영상의 play 는 처음부터 다시 돈다.
  useEffect(() => {
    const v = videoRef.current;
    if (!v || !isVideo) return;
    if (playing) {
      if (seekRef.current == null && !holdRef.current) void v.play().catch(() => {});
    } else v.pause();
  }, [playing, isVideo, idx]);

  // 볼륨/뮤트·배속 반영.
  useEffect(() => {
    const v = videoRef.current;
    if (v) {
      v.muted = muted;
      v.volume = volume;
      v.playbackRate = speed;
    }
  }, [muted, volume, speed, idx, cycle]);

  // 조각 타이밍 — 재생 중엔 매 프레임 갱신한다(onTimeUpdate 는 ~4Hz 라 타임코드 프레임 자리가 툭툭 건너뛰어 보인다).
  //  · 영상: video.currentTime(+되풀이로 앞서 돈 길이)을 읽는다. 정한 길이가 영상보다 짧으면 거기서 다음으로,
  //    길거나 같으면 영상 끝(onEnded)이 되풀이·멈춤·다음을 정한다(둘이 함께 넘기면 한 조각을 건너뛴다).
  //  · 이미지·빈 칸·멈춤 구간: 시계로 늘린다. 한 틱에 0.25초까지만 — 숨긴 탭에서는 rAF 가 멈춰, 돌아온 첫 틱이 숨어 있던 시간을 통째로 더했다(55회차).
  //  ★전환(goNext)은 setClipTime updater '밖'에서 처리한다(updater 안 부수효과는 StrictMode 중복·중복전환 위험).
  useEffect(() => {
    if (!playing || idx >= segCount) return;
    let raf = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const dt = (Math.min(now - last, 250) / 1000) * speedRef.current;
      last = now;
      const lim = playRef.current[idxRef.current] ?? 0;
      const v = videoRef.current;
      if (isVideo && !holdRef.current) {
        if (v) {
          const t = loopBaseRef.current + v.currentTime;
          const nat = isFinite(v.duration) && v.duration > 0 ? v.duration : naturalsRef.current[idxRef.current] || 0;
          if (lensRef.current[idxRef.current] > 0 && t >= lim && loopBaseRef.current + nat > lim + 0.05) {
            setClipTime(lim);
            goNext(); // 줄인 영상 — 영상 끝을 기다리지 않는다
            return;
          }
          setClipTime(t);
        }
      } else {
        const t = clipTimeRef.current + dt;
        if (t >= lim) {
          setClipTime(lim); // 끝으로 고정(오버슈트 방지)
          goNext(); // updater 밖에서 1회 전환 → 이 effect 는 정리되고 다음 조각용으로 재시작
          return;
        }
        clipTimeRef.current = t;
        setClipTime(t);
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, idx, cycle, isVideo, segCount, goNext]); // cycle: 단일/반복 클립 재시작 시 rAF 재개

  // Esc 닫기(전체화면 중엔 브라우저가 먼저 해제 — 그땐 닫지 않음) · Space 재생/정지.
  const togglePlayRef = useRef<() => void>(() => {});
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Tab 으로 찾아간 단추(닫기·반복…)의 Space 는 그 단추를 누르는 키(lib/keyGate). 음량 막대에 초점이 남아 있을 때는 여전히 재생/정지
      if (e.key !== " " || activationKeyOwned(e)) return;
      e.preventDefault();
      if (e.repeat) return; // 길게 눌린 Space 는 막기만 — 재생/정지가 반복마다 뒤집힌다(조작 규칙 38)
      togglePlayRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  // 맨 위 겹으로 닫는다 — 떠 있는 동안 뒤 보드의 Delete·Ctrl+Z 도 쉰다(2026-10-10 실측: 가려진 카드가 지워지고 Esc 가 두 번 필요했다).
  useEscapeClose(() => {
    if (!document.fullscreenElement) onClose(); // 전체화면 중엔 브라우저가 해제만 한다
  });
  useModalFocus(vtlRef); // 초점도 창 안에 둔다 — Tab 이 뒤 보드·프롬프트로 나가지 않는다(lib/keyGate '모달의 초점')

  // 전체화면 토글 — .vtl 컨테이너를 전체화면으로.
  useEffect(() => {
    const onFs = () => setIsFs(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", onFs);
    return () => document.removeEventListener("fullscreenchange", onFs);
  }, []);
  const toggleFs = () => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    else void vtlRef.current?.requestFullscreen().catch(() => {});
  };

  // 배속 메뉴 — 바깥을 누르면 닫는다.
  useEffect(() => {
    if (!speedMenu) return;
    const close = (e: MouseEvent) => {
      if (!(e.target as HTMLElement | null)?.closest?.(".vtl-speed")) setSpeedMenu(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [speedMenu]);

  // 타임라인 트랙·눈금 줄 클릭/드래그로 스크럽.
  const trackRef = useRef<HTMLDivElement>(null);
  const spanRef = useRef(span);
  spanRef.current = span;
  const seekAtClientX = useCallback(
    (clientX: number) => {
      const el = trackRef.current;
      if (!el || spanRef.current <= 0) return;
      const r = el.getBoundingClientRect();
      const f = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
      seekTo(f * spanRef.current);
    },
    [seekTo],
  );
  const dragCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => dragCleanupRef.current?.(), []); // 드래그 중 언마운트되면 리스너 정리
  const onTrackDown = (e: React.MouseEvent) => {
    e.preventDefault();
    seekAtClientX(e.clientX);
    const move = (ev: MouseEvent) => seekAtClientX(ev.clientX);
    const up = () => {
      removeWindowMouseDrag(move, up);
      dragCleanupRef.current = null;
    };
    dragCleanupRef.current = up;
    addWindowMouseDrag(move, up); // 창을 떠남(Alt-Tab)·단추를 뗀 채 온 움직임에도 끝난다(lib/windowDrag) — 리스너가 남지 않게
  };
  // 클립 오른쪽 끝 끌기 = 그 클립 길이. 놓을 때 한 번 카드에 남긴다.
  const startResize = useCallback((e: React.MouseEvent, i: number) => {
    e.preventDefault();
    e.stopPropagation(); // 트랙의 스크럽으로 가지 않게
    const el = trackRef.current;
    if (!el || span <= 0) return;
    const pxPerSec = el.getBoundingClientRect().width / span;
    const startX = e.clientX;
    const startLen = lens[i];
    const key = keys[i];
    let changed = false;
    setSelected(i);
    setLenDraft(null);
    setDragSpan(span);
    const move = (ev: MouseEvent) => {
      const len = clampLen(startLen + (ev.clientX - startX) / (pxPerSec || 1));
      const t = timingRef.current;
      if (t.durs?.[key] === len) return;
      changed = true;
      saveTiming({ ...t, durs: { ...t.durs, [key]: len } }, false);
    };
    const up = () => {
      removeWindowMouseDrag(move, up);
      dragCleanupRef.current = null;
      setDragSpan(null);
      if (changed) saveTiming(timingRef.current);
    };
    dragCleanupRef.current = up;
    addWindowMouseDrag(move, up);
  }, [span, lens, keys, saveTiming]);

  const togglePlay = () => setPlaying((p) => !p);
  togglePlayRef.current = togglePlay;
  const stepFrame = (dir: 1 | -1) => {
    setPlaying(false);
    seekTo(virtual + dir * oneFrame);
  };

  // Time 칸 — 비우면 클립 합을 따른다. 못 읽은 글은 안내하고 원래 값으로.
  const commitTotal = () => {
    const text = totalDraft;
    setTotalDraft(null);
    if (text == null) return;
    if (!text.trim()) {
      if (timing.total != null) saveTiming({ ...timing, total: undefined });
      return;
    }
    const s = parseTime(text);
    if (s == null || !(s > 0)) {
      flashMsg("시간을 읽지 못했습니다 — 예: 15 · 1:30 · 00:00:15:00");
      return;
    }
    const total = clampLen(s);
    if (total !== timing.total) saveTiming({ ...timing, total });
  };
  // 고른 클립의 길이 칸.
  const commitLen = () => {
    const text = lenDraft;
    setLenDraft(null);
    if (text == null || selected == null || !keys[selected]) return;
    const s = parseTime(text);
    if (s == null || !(s > 0)) {
      flashMsg("길이를 읽지 못했습니다 — 예: 4.5");
      return;
    }
    const len = clampLen(s);
    if (len !== lens[selected]) saveTiming({ ...timing, durs: { ...timing.durs, [keys[selected]]: len } });
  };
  // [맞추기] — 모든 클립을 같은 비율로 늘이거나 줄여 Time 에 딱 맞춘다.
  const canFit = timing.total != null && clips.length > 0 && !needsLength && (plan.gap > 0 || plan.over > 0);
  const fit = () => {
    if (!canFit || timing.total == null) return;
    const fitted = fitLengths(lens, timing.total);
    if (!fitted.length) {
      flashMsg(t("클립마다 최소 0.1초가 필요합니다. Time을 늘려 주세요"));
      return;
    }
    saveTiming({ ...timing, durs: { ...timing.durs, ...Object.fromEntries(keys.map((k, i) => [k, fitted[i]])) } });
  };
  const toggleLoop = () => {
    const next = !loop;
    loopRef.current = next;
    saveTiming({ ...timing, loop: next || undefined });
    if (isVideo && naturals[idx] > 0 && clipTime >= naturals[idx]) seekTo(virtual); // 늘린 구간에 있으면 바로 되풀이/멈춤으로 바꿔 보인다
  };

  // 합쳐진 영상 다운로드 — 연결된 영상들을 서버에서 하나로 병합해 내려받는다(길이를 건드렸으면 그 길이대로).
  const download = async () => {
    if (!onDownload || downloading || needsLength) return;
    setDownloading(true);
    try {
      const srcs = clips.map((c) => c.url);
      const custom = timing.total != null || Object.keys(timing.durs || {}).length > 0;
      if (custom) {
        await onDownload(srcs, "timeline", {
          durs: confirmed.map((l) => (l > 0 ? Math.round(l * 1000) / 1000 : null)),
          ...(timing.total != null ? { total: timing.total } : {}),
          loop,
        });
      } else await onDownload(srcs, "timeline");
    } catch (e) {
      if (e instanceof Error && (e.name === "MergeTimingUnsupportedError" || e.constructor.name === "MergeTimingUnsupportedError")) {
        flashMsg(t("편집한 길이로 저장하려면 MV Hub를 업데이트해 주세요"));
      } else flashMsg(e instanceof HttpError ? e.detail : t("영상 병합에 실패했습니다"));
    } finally {
      setDownloading(false);
    }
  };

  const playheadPct = pctOf(virtual);

  const ticks = useMemo(() => rulerTicks(span), [span]); // 미디어 비교 창과 같은 눈금(lib/viewTiming)
  const { starts } = plan;
  const sel = selected != null && selected < clips.length ? selected : null;
  const selDetail = (() => {
    if (sel == null) return "";
    const c = clips[sel];
    const nat = naturals[sel];
    if (c.type === "image") return `원래 ${IMG_DUR.toFixed(1)}s`;
    if (!(nat > 0)) return "";
    if (lens[sel] > nat + 0.05) return `원본 ${nat.toFixed(1)}s · 늘린 ${(lens[sel] - nat).toFixed(1)}s = ${loop ? "반복" : "멈춤"}`;
    if (lens[sel] < nat - 0.05) return `원본 ${nat.toFixed(1)}s · 앞에서부터 ${lens[sel].toFixed(1)}s 만`;
    return `원본 ${nat.toFixed(1)}s`;
  })();

  // 재생 틱에는 시계·재생헤드만 바뀐다. 상자는 클립 전환·선택·길이 변경 때 갱신한다.
  const clipNodes = useMemo(() => clips.map((c, i) => {
    const nat = naturals[i];
    const ext = c.type !== "image" && nat > 0 && lens[i] > nat + 0.05 ? lens[i] - nat : 0;
    const basePct = ext ? (nat / lens[i]) * 100 : 100;
    return (
      <div
        key={i}
        className={"vtl-clip" + (i === idx ? " cur" : "") + (i === sel ? " sel" : "")}
        style={{ left: `${pctOf(starts[i])}%`, width: `${pctOf(lens[i])}%` }}
        title={c.name || `클립 ${i + 1}`}
        onMouseDown={() => {
          setSelected(i);
          setLenDraft(null);
        }}
      >
        <div className="vtl-clip-body" style={{ width: `${basePct}%` }}>
          {c.thumb ? <img src={c.thumb} alt="" draggable={false} /> : <div className="vtl-clip-ph" />}
        </div>
        {ext > 0 && (
          <div
            className={"vtl-clip-ext " + (loop ? "loop" : "hold")}
            style={{
              left: `${basePct}%`,
              // 반복 = 원래 길이마다 썸네일 한 칸씩(마지막 칸은 중간에서 끊긴다)
              ...(loop && c.thumb
                ? { backgroundImage: `url("${c.thumb.replace(/"/g, "%22")}")`, backgroundSize: `${(nat / ext) * 100}% 44px` }
                : {}),
            }}
          >
            <span>
              {loop ? "↻ 반복" : "❚❚ 멈춤"} {ext.toFixed(1)}s
            </span>
          </div>
        )}
        <span className="vtl-clip-n">{i + 1}</span>
        <div className="vtl-clip-lb">
          <span className="vtl-clip-ty">{KIND[c.type]}</span>
          <span className="vtl-clip-nm">{c.name || `클립 ${i + 1}`}</span>
          <span className="vtl-clip-du">{lens[i].toFixed(1)}s</span>
        </div>
        <span className="vtl-clip-hdl" title="끌어서 길이 조절" onMouseDown={(e) => startResize(e, i)} />
      </div>
    );
  }), [clips, naturals, lens, idx, sel, pctOf, starts, loop, startResize]);

  return (
    <div className="vtl-backdrop" onMouseDown={onClose}>
      <div className="vtl" ref={vtlRef} onMouseDown={(e) => e.stopPropagation()}>
        <div className="vtl-hd">
          <span className="vtl-title">TIMELINE</span>
          <div className="vtl-hd-actions">
            {onDownload && failed && (
              <button className="vtl-retry" onClick={() => {
                setMeasured(prev => prev.map(d => d < 0 ? 0 : d));
                setRetry(n => n + 1);
              }}>{t("길이 확인 실패 · 다시 시도")}</button>
            )}
            {onDownload && (
              <button
                className="vtl-dl"
                title={t("합쳐진 영상 다운로드(mp4)")}
                disabled={downloading || needsLength}
                onClick={download}
              >
                {t(downloading ? "병합 중" : needsLength && !failed ? "길이 확인 중" : "⬇ 다운로드")}
              </button>
            )}
            <button className="vtl-close" title="닫기 (Esc)" onClick={onClose}>
              <CloseIcon size={18} />
            </button>
          </div>
        </div>
        <div className="vtl-stage">
          {cur ? (
            isVideo ? (
              <video
                key={`${idx}-${cycle}`}
                ref={videoRef}
                src={cur.url}
                onLoadedMetadata={onLoaded}
                onTimeUpdate={onTime}
                onEnded={onEnded}
                playsInline
              />
            ) : (
              <img key={`${idx}-${cycle}`} src={cur.url} alt={cur.name || ""} draggable={false} />
            )
          ) : isGap ? null : (
            <div className="vtl-empty">재생할 생성물이 없습니다</div>
          )}
        </div>
        <div className="vtl-controls">
          <div className="vtl-tot">
            <span className="vtl-tot-lab">Time</span>
            <input
              className={"vtl-tot-in" + (timing.total == null ? " auto" : "")}
              value={totalDraft ?? tc(plan.end)}
              title="총 길이 — 비우면 클립 합 · 예: 15 · 1:30 · 00:00:15:00"
              spellCheck={false}
              onFocus={(e) => e.currentTarget.select()}
              onChange={(e) => setTotalDraft(e.target.value)}
              onBlur={commitTotal}
              onKeyDown={(e) => {
                if (e.key === "Enter") e.currentTarget.blur();
              }}
            />
            {plan.gap > 0 && <span className="vtl-chip">빈 칸 {plan.gap.toFixed(1)}s</span>}
            {plan.over > 0 && <span className="vtl-chip over">넘침 {plan.over.toFixed(1)}s</span>}
            {canFit && (
              <button className="vtl-fit" title="모든 클립을 같은 비율로 늘이거나 줄여 Time 에 맞춥니다" onClick={fit}>
                맞추기
              </button>
            )}
          </div>
          {/* 가운데·오른쪽 단추 자리는 미디어 비교 창과 같다(Jay 12-11 시안 v6) */}
          <div className="vtl-center">
            <button className="vtl-pb" title="처음으로" aria-label="처음으로" onClick={() => seekTo(0)}>
              <ToStartIcon />
            </button>
            <button className="vtl-pb" title="한 프레임 뒤" aria-label="한 프레임 뒤" onClick={() => stepFrame(-1)}>
              <FrameStepIcon back />
            </button>
            <span className="vtl-time cur">{tc(virtual)}</span>
            <button className="vtl-play" title="재생/정지 (Space)" aria-label={playing ? "정지" : "재생"} onClick={togglePlay}>
              <PlayPauseIcon playing={playing} />
            </button>
            <span className="vtl-time total">{tc(plan.end)}</span>
            <button className="vtl-pb" title="한 프레임 앞" aria-label="한 프레임 앞" onClick={() => stepFrame(1)}>
              <FrameStepIcon />
            </button>
          </div>
          <div className="vtl-vol">
            <button
              className={"vtl-pb" + (loop ? " on" : "")}
              title={loop ? "늘린 영상: 처음부터 반복 (끄면 마지막 장면 멈춤)" : "늘린 영상: 마지막 장면 멈춤 (켜면 처음부터 반복)"}
              aria-pressed={loop}
              onClick={toggleLoop}
            >
              <LoopIcon />
            </button>
            <div className="vtl-speed">
              <button className={"vtl-pb" + (speed !== 1 ? " on" : "")} title="재생 속도 (미리보기만)" onClick={() => setSpeedMenu((o) => !o)}>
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
              className="vtl-mute"
              title={muted ? "음소거 해제" : "음소거"}
              aria-label={muted ? "음소거 해제" : "음소거"}
              onClick={() => setMuted((m) => !m)}
            >
              <SpeakerIcon muted={muted || volume === 0} />
            </button>
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={muted ? 0 : volume}
              onChange={(e) => {
                const v = Number(e.target.value);
                setVolume(v);
                setMuted(v === 0);
              }}
            />
            <span className="vtl-vsep" />
            <button className="vtl-pb" title={isFs ? "창 모드" : "전체화면"} aria-label={isFs ? "창 모드" : "전체화면"} onClick={toggleFs}>
              <ExpandIcon inward={isFs} />
            </button>
          </div>
        </div>
        <div className="vtl-timeline">
          <div className="vtl-ruler" onMouseDown={onTrackDown}>
            {ticks.map((tk, i) => {
              const pct = pctOf(tk.t);
              return (
                <div key={i} className={"vtl-ruler-tick " + tk.kind} style={{ left: `${pct}%` }}>
                  {tk.kind === "major" && pct <= 91 && <span className="vtl-ruler-label">{tc(tk.t)}</span>}
                </div>
              );
            })}
          </div>
          <div className="vtl-track" ref={trackRef} onMouseDown={onTrackDown}>
            {clipNodes}
            {plan.gap > 0 && (
              <div className="vtl-gap" style={{ left: `${pctOf(plan.sum)}%`, width: `${pctOf(plan.gap)}%` }}>
                빈 칸 {plan.gap.toFixed(1)}s
              </div>
            )}
            {plan.over > 0 && <div className="vtl-over" style={{ left: `${pctOf(plan.end)}%`, width: `${pctOf(plan.over)}%` }} />}
            {timing.total != null && <div className="vtl-endline" style={{ left: `${pctOf(plan.end)}%` }} />}
          </div>
          {/* 재생헤드 — 줄자~트랙 전체 높이를 관통(위에 지금 시각). */}
          <div className="vtl-playhead" style={{ left: `${playheadPct}%` }}>
            <span className="vtl-now">{tc(virtual)}</span>
          </div>
        </div>
        <div className="vtl-foot">
          <span className="vtl-hint">눈금 줄을 누르거나 끌면 그 시각으로 · 상자 오른쪽 끝을 끌면 길이</span>
          {sel != null && (
            <div className="vtl-insp">
              고른 클립
              <b className="vtl-insp-nm">
                {sel + 1} · {clips[sel].name || `클립 ${sel + 1}`}
              </b>
              길이
              <input
                className="vtl-num"
                value={lenDraft ?? lens[sel].toFixed(1)}
                spellCheck={false}
                onFocus={(e) => e.currentTarget.select()}
                onChange={(e) => setLenDraft(e.target.value)}
                onBlur={commitLen}
                onKeyDown={(e) => {
                  if (e.key === "Enter") e.currentTarget.blur();
                }}
              />
              s<span className="vtl-dim">{selDetail}</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
