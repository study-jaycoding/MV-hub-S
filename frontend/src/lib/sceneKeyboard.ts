import type { SceneCardKind } from "./scenes";
import { SCENE_NODE_KEYS } from "./sceneNodeCatalog";

export interface SceneKeyLike {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

export interface SceneKeyboardTarget {
  tagName?: string;
  type?: string;
  isContentEditable?: boolean;
  closest?: (selector: string) => unknown;
}

export type SceneKeyIntent =
  | { type: "escape" }
  | { type: "create-node"; kind: SceneCardKind }
  | { type: "toggle-picker" }
  | { type: "undo" }
  | { type: "redo" }
  | { type: "copy" }
  | { type: "select-all" }
  | { type: "group" }
  | { type: "frame" }
  | { type: "arrange" }
  | { type: "connect" }
  | { type: "disable" }
  | { type: "color"; color: "red" | "green" | "blue" }
  | { type: "tag" }
  | { type: "cut-start" }
  | { type: "align-start" }
  | { type: "enter" }
  | { type: "up" }
  | { type: "delete" };

export type SceneEscapeTarget = "color" | "picker" | "popup" | "selection" | null;

// Escape 우선순위 — 열린 UI를 먼저 한 단계 닫고, 닫을 UI가 없을 때만 캔버스 선택을 해제한다.
// 팝업을 닫으면서 선택까지 동시에 잃으면 연속 편집이 불편하고, 반대로 아무 UI도 없는데 선택이
// 남으면 라이브러리의 Escape 동작과 어긋난다. 순수 함수로 고정해 SceneBoard 회귀를 막는다.
export function sceneEscapeTarget(context: {
  colorOpen: boolean;
  pickerOpen: boolean;
  popupOpen: boolean;
  selectionCount: number;
  rowSelectionCount: number;
}): SceneEscapeTarget {
  if (context.colorOpen) return "color";
  if (context.pickerOpen) return "picker";
  if (context.popupOpen) return "popup";
  if (context.selectionCount > 0 || context.rowSelectionCount > 0) return "selection";
  return null;
}

export type SceneShortcutMatcher = (
  event: SceneKeyLike,
  shortcut:
    | "boardArrange"
    | "boardConnect"
    | "selectAll"
    | "boardDisable"
    | "colorRed"
    | "colorGreen"
    | "colorBlue"
    | "tag",
) => boolean;

const NON_TEXT_INPUT = new Set([
  "checkbox",
  "radio",
  "button",
  "range",
  "color",
  "file",
  "submit",
  "reset",
  "image",
]);

// 생성 가능 노드의 단축키 매핑 — 카탈로그(sceneNodeCatalog)에서 파생(3중 선언 어긋남 방지).
const NODE_KEYS: Record<string, SceneCardKind> = SCENE_NODE_KEYS;

export function isSceneTextEntryTarget(target: SceneKeyboardTarget | null | undefined): boolean {
  if (!target) return false;
  const tagName = target.tagName?.toUpperCase();
  return (
    (tagName === "INPUT" && !NON_TEXT_INPUT.has((target.type || "").toLowerCase())) ||
    tagName === "TEXTAREA" ||
    tagName === "SELECT" ||
    !!target.isContentEditable ||
    !!target.closest?.(".sl-dockbar") ||
    // 캔버스 '폴더 보기' 창(라이브러리 격자) 안의 키는 라이브러리 단축키 몫 — 씬 단축키·붙여넣기가 받지 않는다(2026-09-09).
    !!target.closest?.(".folder-peek")
  );
}

export function sceneNodeKindForKey(key: string): SceneCardKind | null {
  return NODE_KEYS[key.toLowerCase()] ?? null;
}

export function sceneCopyShortcut(event: SceneKeyLike, selectionCount: number): boolean {
  return (
    selectionCount > 0 &&
    (event.ctrlKey || event.metaKey) &&
    !event.altKey &&
    event.key.toLowerCase() === "c"
  );
}

export function scenePasteShortcut(event: SceneKeyLike, clipboardNodeCount: number): boolean {
  return (
    clipboardNodeCount > 0 &&
    (event.ctrlKey || event.metaKey) &&
    !event.altKey &&
    event.key.toLowerCase() === "v"
  );
}

export function sceneKeyIntent(
  event: SceneKeyLike,
  context: { pickerOpen: boolean; selectionCount: number },
  matchesShortcut: SceneShortcutMatcher = () => false,
): SceneKeyIntent | null {
  const { key } = event;
  const lower = key.toLowerCase();
  const mod = event.ctrlKey || event.metaKey;
  const plain = !event.ctrlKey && !event.metaKey && !event.altKey;

  if (key === "Escape") return { type: "escape" };

  if (context.pickerOpen && plain) {
    const kind = sceneNodeKindForKey(key);
    if (kind) return { type: "create-node", kind };
  }
  if (key === "Tab" && plain && !event.shiftKey) return { type: "toggle-picker" };
  if (mod && !event.altKey && lower === "z") {
    return { type: event.shiftKey ? "redo" : "undo" };
  }
  if (sceneCopyShortcut(event, context.selectionCount)) {
    return { type: "copy" };
  }
  // 전체 선택 — 캔버스가 안 받으면 브라우저가 화면 글자를 통째로 선택한다(씬 탭·검색칸·상태줄이 파랗게 반전, 2026-09-20 실측).
  if (matchesShortcut(event, "selectAll")) return { type: "select-all" };
  if (mod && !event.altKey && lower === "g") return { type: "group" };
  if (plain && lower === "f") return { type: "frame" };
  if (matchesShortcut(event, "boardArrange") && context.selectionCount >= 2) {
    return { type: "arrange" };
  }
  // 연결 키(기본 c) — 자동 연결을 먼저 해 보고, 걸리는 규칙이 없으면 왼→오른쪽 연결이다(useSceneKeyboardShortcuts). 전엔 자동 연결이
  //  글자 c 에 고정돼 재지정 검사보다 먼저 가로챘다: 연결 키를 옮기고 c 를 다른 동작에 줘도 c 는 자동 연결이었고, 옮긴 키는 자동
  //  연결을 하지 못했다.
  if (matchesShortcut(event, "boardConnect") && context.selectionCount >= 2) {
    return { type: "connect" };
  }
  if (matchesShortcut(event, "boardDisable")) return { type: "disable" };
  if (matchesShortcut(event, "colorRed")) return { type: "color", color: "red" };
  if (matchesShortcut(event, "colorGreen")) return { type: "color", color: "green" };
  if (matchesShortcut(event, "colorBlue")) return { type: "color", color: "blue" };
  if (matchesShortcut(event, "tag")) return { type: "tag" };
  if (plain && lower === "y") return { type: "cut-start" };
  // 줄 맞추기 — A 를 누르고 있는 동안 왼쪽 끌기(후디니식, Jay 11-26). 자동 정렬은 H(boardArrange)로 옮겼고 A 는 고정 키다(lib/shortcuts RESERVED).
  if (plain && lower === "a") return { type: "align-start" };
  // I = 고른 Comfy 카드 안으로(어셋 그래프의 I 와 같다, Jay 11-26 — 나오기 U 는 안쪽 화면이 받는다). 노드 고르기 메뉴의 I(Input)·지정 단축키가 먼저다.
  if (plain && lower === "i" && context.selectionCount === 1) return { type: "enter" };
  // U = 하위 페이지에서 한 층 위로(I 의 짝, Jay 12-02). Comfy 안쪽 화면이 열려 있으면 그 화면이 뒤쪽 키를 막고 자기 U 로 나온다.
  if (plain && lower === "u") return { type: "up" };
  if (key === "Delete" && context.selectionCount > 0) return { type: "delete" };
  return null;
}
