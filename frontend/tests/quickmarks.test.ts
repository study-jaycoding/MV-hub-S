// @vitest-environment jsdom
// 퀵마크(docs/status/캔버스_퀵마크_2026-12-02.md) — 키 판정·번호마다 저장·깨진 값 거르기·화면 ↔ 가운데 좌표, 그리고 키를 다른 처리보다 먼저 한 번만 받는지.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { markKeyHandled } from "../src/lib/keyHandled";
import { cameraAt, centerOf, quickmarkKeyOf, quickmarkText, readQuickmark, sameCamera, useQuickmarkKeys, writeQuickmark } from "../src/lib/quickmarks";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const keyOf = (code: string, mods: Partial<Record<"altKey" | "ctrlKey" | "metaKey" | "shiftKey", boolean>> = {}) =>
  quickmarkKeyOf({ code, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, ...mods });

describe("키 판정", () => {
  it("Alt+숫자 = 저장, 숫자만 = 이동 — 물리 키(Digit1~5)로 본다", () => {
    expect(keyOf("Digit3", { altKey: true })).toEqual({ n: 3, save: true });
    expect(keyOf("Digit5")).toEqual({ n: 5, save: false });
  });
  it("Shift·Ctrl·Meta 가 붙거나(AltGr = Ctrl+Alt 포함) 6·숫자패드·다른 키는 퀵마크가 아니다", () => {
    expect(keyOf("Digit1", { shiftKey: true })).toBeNull(); // Shift+3 = '#' 태그는 그대로
    expect(keyOf("Digit1", { ctrlKey: true, altKey: true })).toBeNull();
    expect(keyOf("Digit2", { metaKey: true })).toBeNull();
    expect(keyOf("Digit6")).toBeNull();
    expect(keyOf("Numpad1")).toBeNull();
    expect(keyOf("KeyA")).toBeNull();
  });
  it("알림 문구는 영어 그대로", () => {
    expect(quickmarkText({ kind: "set", n: 1 })).toBe("Set Quickmark 1");
    expect(quickmarkText({ kind: "jump", n: 2 })).toBe("Jump to Quickmark 2");
    expect(quickmarkText({ kind: "empty", n: 3 })).toBe("Quickmark 3 is empty");
    expect(quickmarkText({ kind: "warn", n: 4, text: "Quickmark 4: page not found" })).toBe("Quickmark 4: page not found");
  });
});

describe("저장", () => {
  beforeEach(() => { localStorage.clear(); sessionStorage.clear(); });

  it("번호·탭(범위)마다 따로 — 한 번호를 써도 다른 번호·다른 탭은 그대로", () => {
    expect(writeQuickmark("canvas:A", 1, { at: "A", cx: 10, cy: -20, z: 0.5 })).toBe(true);
    expect(writeQuickmark("canvas:A", 2, { at: "pageB", cx: 1, cy: 2, z: 1 })).toBe(true);
    expect(readQuickmark("canvas:A", 1)).toEqual({ at: "A", cx: 10, cy: -20, z: 0.5 });
    expect(readQuickmark("canvas:A", 2)).toEqual({ at: "pageB", cx: 1, cy: 2, z: 1 });
    expect(readQuickmark("canvas:B", 1)).toBeNull();
    expect(readQuickmark("canvas:A", 3)).toBeNull();
  });

  it("그래프 프로젝트 맨 위 폴더(자리 = 빈 글자)도 저장한 대로 읽는다(묶음 리뷰 4 D1)", () => {
    expect(writeQuickmark("graph:P", 1, { at: "", cx: 3, cy: 4, z: 2 })).toBe(true);
    expect(readQuickmark("graph:P", 1)).toEqual({ at: "", cx: 3, cy: 4, z: 2 });
  });

  it("계정마다 따로", () => {
    sessionStorage.setItem("ch.accountScope", "a@team");
    writeQuickmark("canvas:A", 1, { at: "A", cx: 0, cy: 0, z: 1 });
    sessionStorage.setItem("ch.accountScope", "b@team");
    expect(readQuickmark("canvas:A", 1)).toBeNull();
    sessionStorage.setItem("ch.accountScope", "a@team");
    expect(readQuickmark("canvas:A", 1)).not.toBeNull();
  });

  it("깨진 값(숫자 아님·무한·배율 0 이하·자리 없음·JSON 아님)은 없는 것으로", () => {
    writeQuickmark("canvas:A", 1, { at: "A", cx: 0, cy: 0, z: 1 });
    const key = Object.keys(localStorage).find((k) => k.startsWith("mvhub.quickmark:"))!;
    for (const bad of ['{"at":"A","cx":"1","cy":0,"z":1}', '{"at":"A","cx":0,"cy":0,"z":0}', '{"cx":0,"cy":0,"z":1}', '{"at":"A","cx":null,"cy":0,"z":1}', "nope", "[]"]) {
      localStorage.setItem(key, bad);
      expect(readQuickmark("canvas:A", 1), bad).toBeNull();
    }
  });

  it("저장 공간이 막히면 거짓", () => {
    const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("QuotaExceededError"); });
    try {
      expect(writeQuickmark("canvas:A", 1, { at: "A", cx: 0, cy: 0, z: 1 })).toBe(false);
    } finally { spy.mockRestore(); }
  });
});

describe("화면 ↔ 가운데 좌표", () => {
  const area = { width: 800, height: 500 };
  it("저장한 가운데로 돌아오면 같은 화면이고, 영역이 달라져도 같은 곳이 가운데에 온다", () => {
    const camera = { x: -120, y: 75, z: 0.8 };
    const center = centerOf(camera, area);
    expect(sameCamera(cameraAt(center, area, (z) => z), camera)).toBe(true);
    const wide = { width: 1200, height: 500 };
    const moved = cameraAt(center, wide, (z) => z);
    expect((wide.width / 2 - moved.x) / moved.z).toBeCloseTo(center.cx);
    expect((wide.height / 2 - moved.y) / moved.z).toBeCloseTo(center.cy);
  });
  it("배율은 먼저 판의 범위로 자르고 팬을 계산한다", () => {
    const next = cameraAt({ cx: 100, cy: 50, z: 9 }, area, (z) => Math.min(2, z));
    expect(next).toEqual({ z: 2, x: 400 - 200, y: 250 - 100 });
  });
});

describe("키 받기(window 잡는 단계)", () => {
  let host: HTMLDivElement;
  let root: Root;
  let owns = true;
  const onKey = vi.fn();
  function Probe() { useQuickmarkKeys(() => owns, onKey); return null; }
  const press = (target: EventTarget, init: KeyboardEventInit) => {
    const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(event);
    return event;
  };

  beforeEach(() => {
    owns = true;
    onKey.mockReset();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root.render(createElement(Probe)));
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); });

  it("한 번만 처리하고 뒤의 키 처리(도크·보드의 # 등)에는 넘기지 않는다", () => {
    const later = vi.fn();
    window.addEventListener("keydown", later);
    try {
      const event = press(document.body, { code: "Digit2", key: "2", altKey: true });
      expect(onKey).toHaveBeenCalledTimes(1);
      expect(onKey).toHaveBeenCalledWith({ n: 2, save: true });
      expect(event.defaultPrevented).toBe(true);
      expect(later).not.toHaveBeenCalled();
    } finally { window.removeEventListener("keydown", later); }
  });

  it("키를 스스로 맡는 비모달 창(휴지통, data-own-keys) 안의 1~5·Alt+1~5 는 건드리지 않는다 — 창 밖에서는 그대로(묶음 리뷰 6 B1)", () => {
    const panel = document.createElement("div"), button = document.createElement("button");
    panel.setAttribute("data-own-keys", ""); panel.appendChild(button); document.body.appendChild(panel);
    try {
      expect(press(button, { code: "Digit1", key: "1" }).defaultPrevented).toBe(false);
      expect(press(button, { code: "Digit3", key: "3", altKey: true }).defaultPrevented).toBe(false);
      expect(onKey).not.toHaveBeenCalled();
      press(document.body, { code: "Digit1", key: "1" });
      expect(onKey).toHaveBeenCalledExactlyOnceWith({ n: 1, save: false });
    } finally { panel.remove(); }
  });

  it("누르고 있는 반복은 먹기만 한다", () => {
    const event = press(document.body, { code: "Digit1", key: "1", repeat: true });
    expect(onKey).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(true);
  });

  it("입력칸 글자·이미 처리된 키·주인이 아닐 때·Shift+숫자는 손대지 않는다", () => {
    const input = document.createElement("input");
    document.body.appendChild(input);
    try {
      expect(press(input, { code: "Digit1", key: "1" }).defaultPrevented).toBe(false);
      const first = (e: KeyboardEvent) => markKeyHandled(e);
      window.addEventListener("keydown", first, true); // Probe 보다 먼저 걸린 잡는 단계 처리
      try {
        act(() => root.unmount());
        root = createRoot(host);
        act(() => root.render(createElement(Probe)));
        expect(press(document.body, { code: "Digit1", key: "1" }).defaultPrevented).toBe(false);
      } finally { window.removeEventListener("keydown", first, true); }
      owns = false;
      expect(press(document.body, { code: "Digit1", key: "1" }).defaultPrevented).toBe(false);
      owns = true;
      expect(press(document.body, { code: "Digit3", key: "#", shiftKey: true }).defaultPrevented).toBe(false);
      expect(onKey).not.toHaveBeenCalled();
    } finally { input.remove(); }
  });
});
