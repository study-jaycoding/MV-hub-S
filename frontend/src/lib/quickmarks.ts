// 퀵마크(후디니식 화면 기억) — Alt+1~5 = 지금 화면 저장, 1~5 = 그 화면으로(Jay 2026-12-02, docs/status/캔버스_퀵마크_2026-12-02.md).
//  캔버스는 탭(맨 위 캔버스)마다, 어셋 그래프는 프로젝트마다 번호 5개. 번호에는 화면 가운데의 월드 좌표·배율과 그 자리(페이지 씬 id·폴더)를 적는다.
//  이 브라우저에만 남는다(localStorage) — 후디니도 장면 파일에 넣지 않고, 씬 기록에 넣으면 카메라처럼 씬 통째 저장을 부른다.
import { useEffect, useRef } from "react";
import { getAccountNamespace } from "./accountScope";
import { backgroundKeysBlocked, isTypingTarget } from "./keyGate";
import { isKeyHandled, markKeyHandled } from "./keyHandled";
import { loadJSON, trySaveJSON } from "./storage";

export interface QuickmarkCenter { cx: number; cy: number; z: number }
/** at = 그 화면이 있는 자리(캔버스 = 씬 id, 그래프 = 폴더 경로) */
export interface Quickmark extends QuickmarkCenter { at: string }
export interface QuickmarkKey { n: number; save: boolean }
/** 가린 곳(프롬프트 도크·조절판)을 뺀 보드 영역 — 왼쪽 위는 보드의 왼쪽 위 */
export interface QuickmarkArea { width: number; height: number }
interface Camera { x: number; y: number; z: number }

/** Digit1~5 — Alt(Ctrl·Meta·Shift 없이) = 저장, 수식키 없음 = 이동. 물리 키로 본다(Shift·한글 입력기에 따라 key 가 '!'·'Process' 로 온다).
 *  Ctrl 이 붙은 Alt(AltGr 배열)는 빠진다. */
export function quickmarkKeyOf(e: Pick<KeyboardEvent, "code" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey">): QuickmarkKey | null {
  const m = /^Digit([1-5])$/.exec(e.code);
  if (!m || e.ctrlKey || e.metaKey || e.shiftKey) return null;
  return { n: Number(m[1]), save: e.altKey };
}

// 번호마다 키 하나 — 두 창이 서로 다른 번호를 저장해도 덮지 않는다(한 맵을 통째로 쓰면 마지막 쓰기가 앞선 것을 지운다)
const slotKey = (scope: string, n: number) => `mvhub.quickmark:${getAccountNamespace()}:${scope}:${n}`;

/** 저장된 값은 손상·옛 형식일 수 있는 외부 입력 — 모양이 맞지 않으면 없는 것으로 본다. */
export function readQuickmark(scope: string, n: number): Quickmark | null {
  const raw = loadJSON<Record<string, unknown>>(slotKey(scope, n));
  // at 은 빈 글자도 된다 — 그래프 프로젝트 맨 위 폴더의 경로가 ""(저장은 되는데 읽기가 버렸다, 묶음 리뷰 4 D1)
  if (!raw || typeof raw !== "object" || typeof raw.at !== "string") return null;
  const { cx, cy, z } = raw;
  if (![cx, cy, z].every((v) => typeof v === "number" && Number.isFinite(v)) || (z as number) <= 0) return null;
  return { at: raw.at, cx: cx as number, cy: cy as number, z: z as number };
}

/** 거짓 = 저장 실패(저장 공간이 꽉 찼거나 막힘) */
export const writeQuickmark = (scope: string, n: number, mark: Quickmark): boolean =>
  trySaveJSON(slotKey(scope, n), { at: mark.at, cx: mark.cx, cy: mark.cy, z: mark.z });

/** 화면(팬 픽셀·배율) → 영역 가운데의 월드 좌표 */
export const centerOf = (camera: Camera, area: QuickmarkArea): QuickmarkCenter =>
  ({ cx: (area.width / 2 - camera.x) / camera.z, cy: (area.height / 2 - camera.y) / camera.z, z: camera.z });

/** 영역 가운데에 그 월드 좌표가 오는 화면. 배율을 먼저 그 판의 범위로 자른다. */
export function cameraAt(center: QuickmarkCenter, area: QuickmarkArea, clampZoom: (z: number) => number): Camera {
  const z = clampZoom(center.z);
  return { z, x: area.width / 2 - center.cx * z, y: area.height / 2 - center.cy * z };
}

export const sameCamera = (a: Camera, b: Camera) => Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) < 0.5 && Math.abs(a.z - b.z) < 1e-4;

export type QuickmarkNoticeKind = "set" | "jump" | "empty" | "warn";
export interface QuickmarkNotice { kind: QuickmarkNoticeKind; n: number; seq: number; sub?: string; text?: string }

/** 알림 문구 — 영어 그대로(Jay 12-02, 앱 언어와 무관) */
export function quickmarkText(notice: Pick<QuickmarkNotice, "kind" | "n" | "text">): string {
  if (notice.text) return notice.text;
  if (notice.kind === "set") return `Set Quickmark ${notice.n}`;
  if (notice.kind === "jump") return `Jump to Quickmark ${notice.n}`;
  return `Quickmark ${notice.n} is empty`;
}

/** 퀵마크 키를 다른 키 처리보다 먼저 받는다 — window 의 잡는 단계. 프롬프트 도크·초점 잃은 키(useLooseKeys, Alt 조합은 거절)·
 *  보드의 일반 단축키(# 태그 등)·사용자 지정 키는 이 키를 보지 못한다. owns = 이 판이 지금 그 키의 주인인가(붙어 있고 보이고 막힌 것 없음).
 *  한 문서에 판이 둘 보여도 먼저 표식한 쪽 하나만 처리한다. 누르고 있는 반복은 먹기만 한다. */
export function useQuickmarkKeys(owns: () => boolean, onKey: (key: QuickmarkKey) => void): void {
  const ref = useRef({ owns, onKey });
  ref.current = { owns, onKey };
  useEffect(() => {
    const handle = (e: KeyboardEvent) => {
      const key = quickmarkKeyOf(e);
      if (!key || e.isComposing || e.defaultPrevented || isKeyHandled(e)) return;
      if (backgroundKeysBlocked() || isTypingTarget(e.target) || !ref.current.owns()) return;
      // 키를 스스로 맡는 비모달 창(휴지통, data-own-keys) 안의 키 — 그 창의 전파 멈춤은 이 잡는 단계보다 늦다(묶음 리뷰 6 B1)
      if (e.target instanceof Element && e.target.closest("[data-own-keys]")) return;
      markKeyHandled(e);
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) ref.current.onKey(key);
    };
    window.addEventListener("keydown", handle, true);
    return () => window.removeEventListener("keydown", handle, true);
  }, []);
}

/** 판이 문서에 붙어 있고 보이는가 — 숨은 탭(다른 화면 뒤에 남은 판)은 키 주인이 아니다. checkVisibility 가 없는 환경(jsdom)은 붙어 있으면 보인다고 친다. */
export const boardShown = (el: HTMLElement | null): boolean =>
  !!el && el.isConnected && (typeof el.checkVisibility !== "function" || el.checkVisibility());
