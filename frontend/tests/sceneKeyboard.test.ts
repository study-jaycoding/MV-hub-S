import { describe, expect, it } from "vitest";
import {
  isSceneTextEntryTarget,
  sceneCopyShortcut,
  scenePasteShortcut,
  sceneEscapeTarget,
  sceneKeyIntent,
  sceneNodeKindForKey,
  type SceneKeyLike,
} from "../src/lib/sceneKeyboard";

const key = (value: string, patch: Partial<SceneKeyLike> = {}): SceneKeyLike => ({
  key: value,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  ...patch,
});

describe("isSceneTextEntryTarget", () => {
  it("텍스트 입력 요소와 프롬프트 dock에서는 캔버스 단축키를 막는다", () => {
    expect(isSceneTextEntryTarget({ tagName: "input", type: "text" })).toBe(true);
    expect(isSceneTextEntryTarget({ tagName: "textarea" })).toBe(true);
    expect(isSceneTextEntryTarget({ tagName: "select" })).toBe(true);
    expect(isSceneTextEntryTarget({ tagName: "div", isContentEditable: true })).toBe(true);
    expect(
      isSceneTextEntryTarget({ tagName: "button", closest: (selector) => selector === ".sl-dockbar" }),
    ).toBe(true);
    // 캔버스 '폴더 보기' 창(라이브러리 격자) 안의 키는 라이브러리 단축키 몫 — 씬 단축키·붙여넣기가 받지 않는다.
    expect(
      isSceneTextEntryTarget({ tagName: "div", closest: (selector) => selector === ".folder-peek" }),
    ).toBe(true);
  });

  it("체크박스·버튼 같은 비텍스트 컨트롤에서는 캔버스 단축키를 허용한다", () => {
    expect(isSceneTextEntryTarget({ tagName: "input", type: "checkbox" })).toBe(false);
    expect(isSceneTextEntryTarget({ tagName: "button" })).toBe(false);
  });
});

describe("scene keyboard intent", () => {
  it("Escape는 열린 UI를 우선 닫고, 없을 때만 카드·행 선택을 해제한다", () => {
    const base = {
      colorOpen: false,
      pickerOpen: false,
      popupOpen: false,
      selectionCount: 0,
      rowSelectionCount: 0,
    };
    expect(sceneEscapeTarget({ ...base, colorOpen: true, selectionCount: 2 })).toBe("color");
    expect(sceneEscapeTarget({ ...base, pickerOpen: true, selectionCount: 2 })).toBe("picker");
    expect(sceneEscapeTarget({ ...base, popupOpen: true, selectionCount: 2 })).toBe("popup");
    expect(sceneEscapeTarget({ ...base, selectionCount: 1 })).toBe("selection");
    expect(sceneEscapeTarget({ ...base, rowSelectionCount: 1 })).toBe("selection");
    expect(sceneEscapeTarget(base)).toBeNull();
  });

  it("Tab 피커가 열려 있을 때 노드 키를 카드 종류로 변환한다", () => {
    expect(sceneNodeKindForKey("N")).toBe("generation");
    expect(sceneNodeKindForKey("c")).toBe("comfy");
    expect(sceneNodeKindForKey("s")).toBe("set");
    expect(sceneKeyIntent(key("t"), { pickerOpen: true, selectionCount: 0 })).toEqual({
      type: "create-node",
      kind: "text",
    });
  });

  it("undo·redo를 구분한다", () => {
    expect(sceneKeyIntent(key("z", { ctrlKey: true }), { pickerOpen: false, selectionCount: 0 })).toEqual({ type: "undo" });
    expect(
      sceneKeyIntent(key("Z", { metaKey: true, shiftKey: true }), {
        pickerOpen: false,
        selectionCount: 0,
      }),
    ).toEqual({ type: "redo" });
  });

  it("복사는 선택이 있을 때만 캔버스 명령이 된다", () => {
    const event = key("c", { ctrlKey: true });
    expect(sceneCopyShortcut(event, 2)).toBe(true);
    expect(sceneCopyShortcut(event, 0)).toBe(false);
    expect(sceneKeyIntent(event, { pickerOpen: false, selectionCount: 0 })).toBeNull();
    expect(sceneKeyIntent(event, { pickerOpen: false, selectionCount: 2 })).toEqual({ type: "copy" });
  });

  it("붙여넣기 안전 폴백은 내부 복사 노드가 있을 때만 켜진다", () => {
    const event = key("v", { ctrlKey: true });
    expect(scenePasteShortcut(event, 1)).toBe(true);
    expect(scenePasteShortcut(event, 0)).toBe(false);
    expect(scenePasteShortcut(key("v", { ctrlKey: true, altKey: true }), 1)).toBe(false);
  });

  it("가위는 수식키 없는 Y 만 — Ctrl+Y·Alt+Y 는 가위가 아니다", () => {
    expect(sceneKeyIntent(key("y"), { pickerOpen: false, selectionCount: 0 })).toEqual({ type: "cut-start" });
    expect(sceneKeyIntent(key("Y", { shiftKey: true }), { pickerOpen: false, selectionCount: 0 })).toEqual({ type: "cut-start" });
    expect(sceneKeyIntent(key("y", { ctrlKey: true }), { pickerOpen: false, selectionCount: 0 })).toBeNull();
    expect(sceneKeyIntent(key("y", { altKey: true }), { pickerOpen: false, selectionCount: 0 })).toBeNull();
  });

  it("한 층 위로는 수식키 없는 U — 고른 것과 상관없다(Jay 12-02, I 의 짝)", () => {
    expect(sceneKeyIntent(key("u"), { pickerOpen: false, selectionCount: 0 })).toEqual({ type: "up" });
    expect(sceneKeyIntent(key("U", { shiftKey: true }), { pickerOpen: false, selectionCount: 3 })).toEqual({ type: "up" });
    expect(sceneKeyIntent(key("u", { ctrlKey: true }), { pickerOpen: false, selectionCount: 0 })).toBeNull();
    expect(sceneKeyIntent(key("u", { altKey: true }), { pickerOpen: false, selectionCount: 0 })).toBeNull();
    expect(sceneKeyIntent(key("u", { metaKey: true }), { pickerOpen: false, selectionCount: 0 })).toBeNull();
  });

  it("줄 맞추기는 수식키 없는 A(누르고 있기) — 자동 정렬은 H(boardArrange)로 옮겼다(Jay 11-26)", () => {
    const ctx = { pickerOpen: false, selectionCount: 2 };
    expect(sceneKeyIntent(key("a"), ctx)).toEqual({ type: "align-start" });
    expect(sceneKeyIntent(key("A", { shiftKey: true }), ctx)).toEqual({ type: "align-start" });
    expect(sceneKeyIntent(key("a", { altKey: true }), ctx)).toBeNull();
    const arrangeIsH = (event: SceneKeyLike, shortcut: string) => shortcut === "boardArrange" && event.key === "h";
    expect(sceneKeyIntent(key("h"), ctx, arrangeIsH)).toEqual({ type: "arrange" });
    expect(sceneKeyIntent(key("a"), ctx, arrangeIsH)).toEqual({ type: "align-start" });
  });

  it("I 는 한 장만 골랐을 때 들어가기 — 노드 고르기 메뉴의 I(Input)·수식키·지정 단축키가 먼저다(Jay 11-26)", () => {
    const one = { pickerOpen: false, selectionCount: 1 };
    expect(sceneKeyIntent(key("i"), one)).toEqual({ type: "enter" });
    expect(sceneKeyIntent(key("I", { shiftKey: true }), one)).toEqual({ type: "enter" });
    expect(sceneKeyIntent(key("i"), { pickerOpen: false, selectionCount: 0 })).toBeNull();
    expect(sceneKeyIntent(key("i"), { pickerOpen: false, selectionCount: 2 })).toBeNull();
    expect(sceneKeyIntent(key("i", { ctrlKey: true }), one)).toBeNull();
    expect(sceneKeyIntent(key("i"), { pickerOpen: true, selectionCount: 1 })).toEqual({ type: "create-node", kind: "input" });
    const redIsI = (event: SceneKeyLike, shortcut: string) => shortcut === "colorRed" && event.key === "i";
    expect(sceneKeyIntent(key("i"), one, redIsI)).toEqual({ type: "color", color: "red" });
  });

  it("연결 키(기본 c)는 두 카드 이상에서 연결이고 Delete는 선택 삭제다", () => {
    const connectIsC = (event: SceneKeyLike, shortcut: string) => shortcut === "boardConnect" && event.key === "c";
    expect(sceneKeyIntent(key("c"), { pickerOpen: false, selectionCount: 2 }, connectIsC)).toEqual({ type: "connect" });
    expect(sceneKeyIntent(key("c"), { pickerOpen: false, selectionCount: 1 }, connectIsC)).toBeNull();
    expect(sceneKeyIntent(key("Delete"), { pickerOpen: false, selectionCount: 1 })).toEqual({ type: "delete" });
    expect(sceneKeyIntent(key("Delete"), { pickerOpen: false, selectionCount: 0 })).toBeNull();
  });

  it("전체 선택 단축키는 캔버스의 전체 선택이 된다 — 안 받으면 브라우저가 화면 글자를 통째로 선택한다", () => {
    const selectAll = (_event: SceneKeyLike, shortcut: string) => shortcut === "selectAll";
    expect(sceneKeyIntent(key("a", { ctrlKey: true }), { pickerOpen: false, selectionCount: 0 }, selectAll)).toEqual({
      type: "select-all",
    });
    // 같은 글자를 쓰는 다른 보드 단축키(예전 자동 정렬 a)보다 먼저 판정한다
    const both = (_event: SceneKeyLike, shortcut: string) => shortcut === "selectAll" || shortcut === "boardArrange";
    expect(sceneKeyIntent(key("a", { ctrlKey: true }), { pickerOpen: false, selectionCount: 2 }, both)).toEqual({
      type: "select-all",
    });
    expect(sceneKeyIntent(key("a", { ctrlKey: true }), { pickerOpen: false, selectionCount: 0 })).toBeNull(); // 단축키를 다른 키로 바꿨으면 Ctrl+A 는 캔버스 것이 아니다
  });

  // 7회차 R42-c — 전엔 글자 c 가 재지정 검사보다 먼저 '자동 연결'로 고정돼 있었다: 연결 키를 다른 키로 옮기고 c 를 다른 동작에 줘도
  //  c 는 자동 연결이었고, 옮긴 키는 자동 연결 없이 왼→오른쪽 연결만 했다. 자동 연결을 먼저 해 보는 것은 연결 키의 처리 안이다
  //  (useSceneKeyboardShortcuts — sceneRound7.test.tsx 가 실제 훅과 등록부로 본다).
  it("연결은 글자 c 고정이 아니라 연결 키를 따른다 — 연결 키를 바꾸면 c 는 새로 지정한 동작이 된다", () => {
    // 연결 = x, 비활성 = c 로 바꾼 사용자
    const rebound = (event: SceneKeyLike, shortcut: string) =>
      (shortcut === "boardConnect" && event.key === "x") || (shortcut === "boardDisable" && event.key === "c");
    expect(sceneKeyIntent(key("x"), { pickerOpen: false, selectionCount: 2 }, rebound)).toEqual({ type: "connect" });
    expect(sceneKeyIntent(key("c"), { pickerOpen: false, selectionCount: 2 }, rebound)).toEqual({ type: "disable" });
    // 어느 단축키에도 걸리지 않은 c 는 캔버스의 키가 아니다
    expect(sceneKeyIntent(key("c"), { pickerOpen: false, selectionCount: 2 })).toBeNull();
  });
});

it("Ctrl+G 는 묶기, Ctrl+Alt+G 는 아니다 — 다른 뜻으로 누른 조합이 카드를 묶지 않는다", () => {
  const press = (init: Partial<{ ctrlKey: boolean; altKey: boolean }>) =>
    sceneKeyIntent({ key: "g", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...init }, { pickerOpen: false, selectionCount: 2 });
  expect(press({ ctrlKey: true })).toEqual({ type: "group" });
  expect(press({ ctrlKey: true, altKey: true })).toBeNull();
});
