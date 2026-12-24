// View 재생 창의 길이 규칙(Jay 2026-12-10 시안 v5) — 재생 창(ViewTimeline)과 다운로드 합치기가 같은 길이를 쓴다.
//  · 클립 길이 = View 카드에 저장한 길이(viewTiming.durs[클립 열쇠]), 없으면 원래 길이(이미지 3초 · 영상 자체 길이).
//  · Time(viewTiming.total) = 총 길이. 없으면 클립 합. Time 보다 긴 부분은 잘리고(넘침), 짧으면 끝에 검은 화면(빈 칸).
//  · 원래보다 늘린 영상은 loop 면 처음부터 되풀이, 아니면 마지막 장면에서 멈춘다.
import type { SceneViewTiming } from "./scenes";

export const IMG_DUR = 3; // 이미지 클립 기본 길이(초) — 서버 MERGE_IMG_DUR 와 같다
export const MIN_LEN = 0.1;
export const MAX_LEN = 3600; // 서버 MERGE_MAX_LEN 과 같다
const FPS = 30; // 타임코드 프레임 기준(HH:MM:SS:FF)
// 한 프레임 단추의 기본 — 영상의 실제 fps 를 읽지 못했을 때만(lib/videoDuration useFrameSeconds)
export const FRAME_SECONDS = 1 / 24;

// 끌기·숫자 칸으로 정한 길이 — 0.1초 단위, MIN_LEN~MAX_LEN
export const clampLen = (s: number) => Math.min(MAX_LEN, Math.max(MIN_LEN, Math.round(s * 10) / 10));

// HH:MM:SS:FF 타임코드.
export function timecode(t: number): string {
  if (!isFinite(t) || t < 0) t = 0;
  const p2 = (n: number) => String(n).padStart(2, "0");
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = Math.floor(t % 60);
  const f = Math.floor((t - Math.floor(t)) * FPS);
  return `${p2(h)}:${p2(m)}:${p2(s)}:${p2(f)}`;
}

// 눈금 줄 — 큰 눈금(글자·띠 전체 높이)·중간·작은 눈금. 큰 눈금 간격은 8칸 안쪽, 작은 눈금은 그 1/4.
//  View 재생 창과 미디어 비교 창이 같이 쓴다.
export function rulerTicks(span: number): { t: number; kind: "major" | "mid" | "minor" }[] {
  if (!Number.isFinite(span) || span <= 0) return [];
  const majorStep = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600].find((s) => span / s <= 8) ?? span / 8;
  const minorStep = majorStep / 4;
  const ticks: { t: number; kind: "major" | "mid" | "minor" }[] = [];
  for (let k = 0; k <= 32 && k * minorStep <= span + 0.001; k++) {
    ticks.push({ t: k * minorStep, kind: k % 4 === 0 ? "major" : k % 2 === 0 ? "mid" : "minor" });
  }
  return ticks;
}

// 사람이 친 시간 → 초. "15" · "15.5s" · "1:30"(분:초) · "0:01:30"(시:분:초) · "00:00:15:12"(타임코드). 못 읽으면 null.
export function parseTime(text: string): number | null {
  const s = text.trim().replace(/s$/i, "");
  const num = /^\d+(\.\d+)?$/;
  if (num.test(s)) return Number(s);
  const parts = s.split(":");
  if (parts.length < 2 || parts.length > 4 || !parts.every((p) => num.test(p))) return null;
  const n = parts.map(Number);
  if (n.length === 4) return n[0] * 3600 + n[1] * 60 + n[2] + n[3] / FPS;
  if (n.length === 3) return n[0] * 3600 + n[1] * 60 + n[2];
  return n[0] * 60 + n[1];
}

// 클립마다 길이 — 저장한 길이가 있으면 그것, 없으면 원래 길이(아직 모르면 0)
export function clipLengths(keys: readonly string[], naturals: readonly number[], timing: SceneViewTiming): number[] {
  return keys.map((k, i) => {
    const saved = timing.durs?.[k];
    return typeof saved === "number" && saved >= MIN_LEN && saved <= MAX_LEN ? saved : naturals[i] || 0;
  });
}

// 재생 조각 — 클립 길이를 Time 에서 자르고(넘친 클립은 0), Time 이 남으면 끝에 빈 칸 조각 하나를 붙인다.
//  span = 타임라인 눈금 폭(Time 과 클립 합 중 긴 쪽)
export function playPlan(lens: readonly number[], total?: number) {
  const starts: number[] = [], playStarts: number[] = [];
  let sum = 0, acc = 0;
  const play = lens.map((d) => {
    starts.push(sum);
    playStarts.push(acc);
    sum += d;
    const take = total == null ? d : Math.max(0, Math.min(d, total - acc));
    acc += take;
    return take;
  });
  const end = total ?? sum;
  const gap = end - sum > 0.001 ? end - sum : 0;
  const over = sum - end > 0.001 ? sum - end : 0;
  if (gap) { playStarts.push(acc); play.push(gap); }
  return { play, starts, playStarts, sum, end, gap, over, span: Math.max(end, sum) };
}

// 가상 시각 → 몇 번째 조각의 몇 초. 길이 0 인 조각(Time 밖으로 잘린 클립)은 건너뛴다.
export function locate(play: readonly number[], t: number): { index: number; offset: number } {
  let acc = 0;
  let last = -1;
  for (let i = 0; i < play.length; i++) {
    if (play[i] <= 0) continue;
    last = i;
    // 1/30초를 30번 더하면 0.9999999999999999 — 그 오차 안이면 경계로 보고 다음 조각으로
    if (t < acc + play[i] - 1e-6) return { index: i, offset: Math.max(0, t - acc) };
    acc += play[i];
  }
  return last < 0 ? { index: 0, offset: 0 } : { index: last, offset: play[last] };
}

// 영상 클립 안의 시각 → 영상 자체의 시각. 원래 길이를 넘으면 loop = 되풀이(base = 앞서 돈 만큼), 아니면 마지막 장면 멈춤(hold).
export function videoLocal(offset: number, natural: number, loop: boolean): { time: number; base: number; hold: boolean } {
  if (!(natural > 0) || offset < natural) return { time: offset, base: 0, hold: false };
  if (loop) {
    const base = Math.floor(offset / natural) * natural;
    return { time: offset - base, base, hold: false };
  }
  return { time: natural, base: 0, hold: true };
}

// [맞추기] — 모든 클립을 같은 비율로 늘이거나 줄여 합을 total 에 맞춘다.
export function fitLengths(lens: readonly number[], total: number): number[] {
  if (!lens.length || total < Number((lens.length * MIN_LEN).toFixed(1)) || !Number.isFinite(total) || lens.some(d => !Number.isFinite(d) || d <= 0)) return [];
  // 짧은 것부터 최소 길이에 고정하고 남은 클립에만 같은 배율을 적용한다.
  const sorted = [...lens].sort((a, b) => a - b);
  let sum = sorted.reduce((a, b) => a + b, 0);
  for (let i = 0; i < sorted.length; i++) {
    const scale = (total - i * MIN_LEN) / sum;
    if (sorted[i] * scale >= MIN_LEN) return lens.map(d => Math.max(MIN_LEN, d * scale));
    sum -= sorted[i];
  }
  return lens.map(() => MIN_LEN);
}

// 저장할 모양으로 — 범위 밖 값·빈 칸은 뺀다. 남는 게 없으면 undefined(카드에서 칸을 지운다). 불러오기 검사에도 쓴다.
export function cleanTiming(raw: unknown): SceneViewTiming | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const ok = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= MIN_LEN && v <= MAX_LEN;
  const out: SceneViewTiming = {};
  if (ok(r.total)) out.total = r.total;
  if (r.loop === true) out.loop = true;
  if (r.durs && typeof r.durs === "object" && !Array.isArray(r.durs)) {
    const entries = Object.entries(r.durs as Record<string, unknown>).filter(([k, v]) => k && k.length <= 2048 && ok(v));
    if (entries.length) out.durs = Object.fromEntries(entries.slice(0, 500)) as Record<string, number>;
  }
  return Object.keys(out).length ? out : undefined;
}
