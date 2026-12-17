// 강조색(테마) — CSS 변수 --accent 계열을 런타임에 교체. localStorage 영속.
// 프리셋 hex 하나로 --accent / --accent-ink / --grad / --grad-soft / --glow 를 파생 생성한다.
import { useSyncExternalStore } from "react";
import { APP_EVENTS, dispatchAppEvent } from "./appEvents";
import { STORAGE_KEYS } from "./storageKeys";

export interface AccentPreset {
  key: string;
  name: string;
  hex: string;
}

// 첫 번째(라임)가 기본 — styles.css :root 와 동일 값. (그 외는 커스텀 컬러로)
export const ACCENT_PRESETS: AccentPreset[] = [
  { key: "lime", name: "라임", hex: "#c4e84a" },
  { key: "purple", name: "퍼플", hex: "#b14bf4" },
  { key: "pink", name: "핑크", hex: "#ff5e8a" },
  { key: "blue", name: "블루", hex: "#4a9eff" },
  { key: "orange", name: "오렌지", hex: "#ff8a3d" },
];

const ACCENT_KEY = "ch_accent";
export const DEFAULT_ACCENT = ACCENT_PRESETS[0].hex;

/** 저장소·입력에서 온 값을 `#` + 6자리 소문자 hex 로 정규화. 형식이 아니면 기본 강조색.
 *  localStorage 는 손댈 수 있는 곳이라(확장·콘솔·옛 버전) 망가진 값이 들어올 수 있다.
 *  그대로 두면 parseInt 가 NaN 을 내고 `--accent-rgb: NaN, NaN, NaN` 이 되어
 *  이 변수를 쓰는 CSS 선언이 전부 무효가 된다(채움이 사라짐). 한 곳에서 막는다. */
function normalizeHex(hex: string): string {
  const h = String(hex ?? "").trim().replace(/^#/, "");
  if (!/^([0-9a-f]{3}|[0-9a-f]{6})$/i.test(h)) return DEFAULT_ACCENT;
  const v = h.length === 3 ? h.split("").map((c) => c + c).join("") : h;
  return `#${v.toLowerCase()}`;
}

function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const v = normalizeHex(hex).slice(1);
  return {
    r: parseInt(v.slice(0, 2), 16),
    g: parseInt(v.slice(2, 4), 16),
    b: parseInt(v.slice(4, 6), 16),
  };
}

// 배경 휘도로 그 위 텍스트(잉크) 색 결정 — 밝은 강조색 위엔 검정, 어두운 강조색 위엔 흰색.
// [[lime-bg-dark-ink]] 원칙의 일반화: 라임처럼 밝으면 검정.
function inkFor(hex: string): string {
  const { r, g, b } = hexToRgb(hex);
  const lum = 0.299 * r + 0.587 * g + 0.114 * b;
  return lum > 150 ? "#131806" : "#ffffff";
}

/** CSS 변수를 강조색 hex 기준으로 일괄 갱신. */
export function applyAccent(rawHex: string): void {
  const hex = normalizeHex(rawHex);
  const { r, g, b } = hexToRgb(hex);
  const s = document.documentElement.style;
  s.setProperty("--accent", hex);
  // 반투명 채움용 3원색 — CSS 는 rgba(var(--accent-rgb), 0.12) 꼴로 쓴다.
  // hex 한 개로 테두리(--accent)와 채움이 함께 움직이게 하는 지점.
  s.setProperty("--accent-rgb", `${r}, ${g}, ${b}`);
  s.setProperty("--accent-ink", inkFor(hex));
  // grad: 거의 단색의 미세 그라데이션(라임 기본과 동일한 느낌)
  s.setProperty("--grad", `linear-gradient(120deg, ${hex}, ${hex})`);
  s.setProperty(
    "--grad-soft",
    `linear-gradient(120deg, rgba(${r},${g},${b},0.15), rgba(${r},${g},${b},0.15))`,
  );
  s.setProperty(
    "--glow",
    `0 0 0 1px rgba(${r},${g},${b},0.5), 0 8px 30px rgba(${r},${g},${b},0.22)`,
  );
}

export function loadAccent(): string {
  try {
    return normalizeHex(localStorage.getItem(ACCENT_KEY) || DEFAULT_ACCENT);
  } catch {
    return DEFAULT_ACCENT;
  }
}

export function saveAccent(rawHex: string): void {
  // 저장·적용·설정 표시가 같은 값을 보도록 들어오는 길목에서 한 번만 정규화한다.
  const hex = normalizeHex(rawHex);
  try {
    localStorage.setItem(ACCENT_KEY, hex);
  } catch {
    /* 저장 실패해도 적용은 진행 */
  }
  applyAccent(hex);
}

// ── 언어(i18n 토대) ────────────────────────────────────────────────────
// 전체 UI 영어화는 단계적 — 우선 선택값을 영속하고 <html lang>을 갱신한다.
export type Lang = "ko" | "en";
export const LANG_KEY = "ch_lang";

export function loadLang(): Lang {
  try {
    return (localStorage.getItem(LANG_KEY) as Lang) || "ko";
  } catch {
    return "ko";
  }
}

export function saveLang(lang: Lang): void {
  try {
    localStorage.setItem(LANG_KEY, lang);
  } catch {
    /* noop */
  }
  document.documentElement.setAttribute("lang", lang);
}

// ── 모션 끄기(애니메이션 감소) ──────────────────────────────────────────
// 앱 자체 설정. 켜면 <html class="reduce-motion"> → 골드 셔이머 등 장식 애니메이션 정지.
const MOTION_KEY = "ch_reduce_motion";

export function loadReduceMotion(): boolean {
  try {
    return localStorage.getItem(MOTION_KEY) === "1";
  } catch {
    return false;
  }
}

export function applyReduceMotion(on: boolean): void {
  document.documentElement.classList.toggle("reduce-motion", on);
}

export function saveReduceMotion(on: boolean): void {
  try {
    localStorage.setItem(MOTION_KEY, on ? "1" : "0");
  } catch {
    /* noop */
  }
  applyReduceMotion(on);
}

// ── 필터 테마(폴더 트리 모양) ────────────────────────────────────────────
// 기본 = 폴더 아이콘(누르면 펴고 접기 — 옛 ▸/▾ 를 대신, Jay 2026-11-06), v1 = 막대·선(2026-10-31 트리). 처음 값 기본(Jay 2026-11-04).
// 이 PC 의 화면 설정이라 강조색·모션처럼 밑줄 키 — 계정 전환 정리(personalSettings)는 `ch.` 로 시작하는 키를 지운다.
export type FolderTreeTheme = "base" | "v1";
export const FOLDER_TREE_THEMES: { key: FolderTreeTheme; label: string; hint: string }[] = [
  { key: "base", label: "기본", hint: "폴더 아이콘" },
  { key: "v1", label: "v1", hint: "막대·선" },
];
const TREE_THEME_KEY = "ch_folder_tree_theme";
let unsavedTreeTheme: FolderTreeTheme | undefined;

export function loadFolderTreeTheme(): FolderTreeTheme {
  if (unsavedTreeTheme) return unsavedTreeTheme;
  try {
    return localStorage.getItem(TREE_THEME_KEY) === "v1" ? "v1" : "base";
  } catch {
    return "base";
  }
}

export function saveFolderTreeTheme(theme: FolderTreeTheme): void {
  try {
    localStorage.setItem(TREE_THEME_KEY, theme);
    unsavedTreeTheme = undefined;
  } catch {
    unsavedTreeTheme = theme; // 저장이 막혀도 이 창에서는 바로 적용한다
  }
  dispatchAppEvent(APP_EVENTS.folderTreeThemeChanged);
}

function subscribeFolderTreeTheme(onChange: () => void): () => void {
  // 다른 창(떠 있는 캔버스·어셋 창)에서 고른 값은 storage 알림으로 온다
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === TREE_THEME_KEY) {
      unsavedTreeTheme = undefined;
      onChange();
    }
  };
  window.addEventListener(APP_EVENTS.folderTreeThemeChanged, onChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(APP_EVENTS.folderTreeThemeChanged, onChange);
    window.removeEventListener("storage", onStorage);
  };
}

export function useFolderTreeTheme(): FolderTreeTheme {
  return useSyncExternalStore(subscribeFolderTreeTheme, loadFolderTreeTheme, (): FolderTreeTheme => "base");
}

// ── 캔버스 GPU 모드(GPU 판) ─────────────────────────────────────────────
// 옛 개발 표식 키 그대로. 표식이 없는 PC 는 기본 ON(Jay 12-14 "5173 확인 뒤 기본 ON"), OFF 는 "0" 으로 기억한다
// (docs/status/캔버스_GPU모드_기본ON_2026-12-14.md).
// 시험은 대부분 옛 기본(OFF)을 전제로 쓰였다 — vi.resetModules 로 다시 불러와도 OFF 로 시작하게 MODE 로 정한다.
let gpuModeDefault = import.meta.env.MODE !== "test";

/** 시험 전용 — 기본 ON 을 볼 시험이 켠다. tests/setupSceneStore.ts 가 시험마다 OFF 로 돌린다. */
export function setGpuModeDefaultForTest(on: boolean): void {
  gpuModeDefault = on;
}

function loadFlag(key: string): boolean {
  try {
    const value = localStorage.getItem(key);
    return value === null ? gpuModeDefault : value === "1";
  } catch {
    return false;
  }
}

function loadGpuBoard(): boolean {
  return loadFlag(STORAGE_KEYS.canvasGpuBoard);
}

export function saveGpuBoard(on: boolean): void {
  try {
    localStorage.setItem(STORAGE_KEYS.canvasGpuBoard, on ? "1" : "0");
  } catch {
    /* noop */
  }
  dispatchAppEvent(APP_EVENTS.gpuBoardChanged);
}

function subscribeGpuBoard(onChange: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === STORAGE_KEYS.canvasGpuBoard) onChange();
  };
  window.addEventListener(APP_EVENTS.gpuBoardChanged, onChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(APP_EVENTS.gpuBoardChanged, onChange);
    window.removeEventListener("storage", onStorage);
  };
}

// 설정 ▸ 화면 'GPU 모드'(Jay 12-14) — ON = 하나의 판(두 표식), OFF = gpuBoard 만 끈다. 하나의 판 표식을 남겨야
//  열린 캔버스가 이미 시험된 '하나의 판 끄기' 길로 한 번에 DOM 으로 돌아간다(docs/status/캔버스_GPU모드_설정_하나의판_2026-12-14.md).
function loadUnifiedBoard(): boolean {
  return loadFlag(STORAGE_KEYS.canvasUnifiedBoard);
}

function loadGpuMode(): boolean {
  return loadGpuBoard() && loadUnifiedBoard();
}

/** 하나의 판 표식 — 설정을 바꿀 때마다 다시 읽는다(saveGpuMode 가 두 표식을 쓴 뒤 같은 알림을 보낸다). */
export function useUnifiedBoardFlag(): boolean {
  return useSyncExternalStore(subscribeGpuBoard, loadUnifiedBoard, () => false);
}

export function saveGpuMode(on: boolean): void {
  if (on) {
    try {
      localStorage.setItem(STORAGE_KEYS.canvasUnifiedBoard, "1");
    } catch {
      /* noop */
    }
  }
  saveGpuBoard(on);
}

export function useGpuMode(): boolean {
  return useSyncExternalStore(subscribeGpuBoard, loadGpuMode, () => false);
}

export function useGpuBoard(): boolean {
  return useSyncExternalStore(subscribeGpuBoard, loadGpuBoard, () => false);
}
