// @vitest-environment jsdom
// 캔버스의 Ctrl+A — 캔버스가 안 받으면 브라우저가 화면 글자를 통째로 선택한다(씬 탭·검색칸·상태줄이 파랗게 반전, 2026-09-20 실측).
// 계약: 전체 선택을 부르고 기본 동작을 막는다 · 결과 팝업·노드 선택기가 떠 있으면 선택은 그대로 두되 기본 동작은 막는다 · 입력칸에서는 손대지 않는다.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useSceneKeyboardShortcuts } from "../src/lib/useSceneKeyboardShortcuts";

type Actions = Parameters<typeof useSceneKeyboardShortcuts>[0];
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

function mount(state: { popup?: boolean; picker?: boolean; selection?: number; tableKey?: Actions["onTableKey"] }) {
  const onSelectAll = vi.fn();
  // 이 시험이 보는 것은 세 상태 판정과 onSelectAll 뿐 — 나머지 액션은 불리면 안 되므로 부르면 실패하는 가짜로 채운다.
  const actions = new Proxy(
    { isFrozen: () => false, isTextEditing: () => false, isPopupOpen: () => !!state.popup, isPickerOpen: () => !!state.picker, selectionCount: () => state.selection ?? 0, onSelectAll, ...(state.tableKey ? { onTableKey: state.tableKey } : {}) },
    { get: (target, name) => (name in target ? target[name as keyof typeof target] : () => { throw new Error(`unexpected action: ${String(name)}`); }) },
  ) as unknown as Actions;
  function Harness() { useSceneKeyboardShortcuts(actions); return <input className="probe-input" />; }
  act(() => root.render(<Harness />));
  return onSelectAll;
}
function pressCtrlA(target: EventTarget = document.body) {
  const event = new KeyboardEvent("keydown", { key: "a", code: "KeyA", ctrlKey: true, bubbles: true, cancelable: true });
  act(() => { target.dispatchEvent(event); });
  return event.defaultPrevented;
}

it("캔버스에서 Ctrl+A 는 전체 선택을 부르고 브라우저의 글자 전체 선택을 막는다", () => {
  const onSelectAll = mount({});
  expect(pressCtrlA()).toBe(true);
  expect(onSelectAll).toHaveBeenCalledTimes(1);
});

it("결과 팝업이나 노드 선택기가 떠 있으면 선택은 그대로 두고 글자 전체 선택만 막는다", () => {
  for (const state of [{ popup: true }, { picker: true }]) {
    const onSelectAll = mount(state);
    expect(pressCtrlA()).toBe(true);
    expect(onSelectAll).not.toHaveBeenCalled();
  }
});

it("입력칸에서는 손대지 않는다 — 입력한 글자의 전체 선택은 브라우저 몫", () => {
  const onSelectAll = mount({});
  expect(pressCtrlA(host.querySelector(".probe-input")!)).toBe(false);
  expect(onSelectAll).not.toHaveBeenCalled();
});


it("표가 쓴 Delete는 판 삭제로 넘기지 않고 입력칸·열린 창·선택기는 표 처리보다 먼저다", () => {
  const tableKey = vi.fn((event: KeyboardEvent) => event.key === "Delete");
  const all = mount({ tableKey });
  const press = (key: string, target: EventTarget = document.body) => {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    act(() => { target.dispatchEvent(event); }); return event.defaultPrevented;
  };
  expect(press("Delete")).toBe(true); expect(tableKey).toHaveBeenCalledTimes(1);
  expect(pressCtrlA()).toBe(true); expect(all).toHaveBeenCalledTimes(1);
  tableKey.mockClear(); expect(press("Delete", host.querySelector("input")!)).toBe(false); expect(tableKey).not.toHaveBeenCalled();
  mount({ popup: true, tableKey }); expect(press("Delete")).toBe(false); expect(tableKey).not.toHaveBeenCalled();
  mount({ picker: true, tableKey }); expect(press("ArrowDown")).toBe(false); expect(tableKey).not.toHaveBeenCalled();
});

// 2026-12-26 전체 점검: 노드 고르기 창을 연 채 Delete 를 누르면 뒤에 골라 둔 카드가 지워졌다(실제 앱에서 재현).
//  mount 의 가짜는 다른 동작이 불리면 예외를 던진다 — 던지면 window 의 error 로 온다.
it("노드 고르기 창이 떠 있으면 지우기·되돌리기·묶기·복사는 뒤 판에 닿지 않는다", () => {
  const failed = vi.fn((event: ErrorEvent) => event.preventDefault());
  window.addEventListener("error", failed);
  const picker = document.createElement("div"); picker.className = "scene-nodepick"; document.body.append(picker);
  try {
    const keys = [{ key: "Delete" }, { key: "z", ctrlKey: true }, { key: "g", ctrlKey: true }, { key: "c", ctrlKey: true }];
    const reached = () => keys.filter((init) => {
      failed.mockClear();
      act(() => { document.body.dispatchEvent(new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true })); });
      return failed.mock.calls.length > 0;
    }).length;
    mount({ picker: true, selection: 2 });
    expect(reached()).toBe(0);
    picker.remove();
    mount({ selection: 2 });
    expect(reached()).toBe(4); // 창이 없으면 넷 다 판이 받는다 — 이 시험이 실제로 가르는지 확인
  } finally { picker.remove(); window.removeEventListener("error", failed); }
});
