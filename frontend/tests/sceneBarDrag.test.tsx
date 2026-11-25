// @vitest-environment jsdom
// 씬 탭 HTML 끌기 — drop 없이 끝난 끌기는 취소하고 뒤따른 사건이 다시 켜지 못한다.
// 옛 포인터 끌기의 재활성 버그(2026-10-11 격리 실측 2/2)를 dragend·합성 클릭·Esc 경계로 다시 확인한다.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { SceneBar } from "../src/components/scene/SceneBar";
import type { Scene } from "../src/lib/scenes";
import type { WorkspaceContext } from "../src/types";

const scene = (id: string): Scene => ({ id, name: id, cards: [], edges: [], created_at: 0 });
const personal: WorkspaceContext = { scope: "personal", id: null, name: null };
const onReorder = vi.fn();
const onSelect = vi.fn();
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  onReorder.mockClear();
  onSelect.mockClear();
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
  act(() => root.render(
    <SceneBar scenes={[scene("s1"), scene("s2"), scene("s3")]} activeId="s1" workspaceContext={personal} onSelect={onSelect} onAdd={vi.fn()}
      onRename={vi.fn()} onDelete={vi.fn()} onReorder={onReorder} onAssignWorkspace={vi.fn()} />,
  ));
  // jsdom 은 자리를 재 주지 않는다 — 탭 셋을 가로 한 줄(폭 100)로 둔다
  [...host.querySelectorAll<HTMLElement>(".scene-tab-wrap")].forEach((wrap, index) => {
    const left = index * 100;
    vi.spyOn(wrap, "getBoundingClientRect").mockReturnValue(
      { left, right: left + 100, top: 0, bottom: 30, width: 100, height: 30, x: left, y: 0, toJSON: () => ({}) } as DOMRect);
  });
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const tab = (index: number) => host.querySelectorAll<HTMLElement>(".scene-tab")[index];
// jsdom에는 DataTransfer가 없어 브라우저의 자료 칸과 끌기 사건을 채운다.
let transfer: DataTransfer;
const sendDrag = (type: string, target: EventTarget, init: MouseEventInit = {}) => {
  if (type === "dragstart") {
    const values = new Map<string, string>();
    transfer = { types: [], effectAllowed: "uninitialized", dropEffect: "none", setDragImage: vi.fn(),
      setData: (key, value) => { values.set(key, value); (transfer.types as string[]).push(key); }, getData: key => values.get(key) ?? "" } as unknown as DataTransfer;
  }
  act(() => target.dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true, ...init }), { dataTransfer: transfer })));
};
const line = () => host.querySelector(".scene-drop-line");

it("끌어 놓으면 순서가 바뀐다", () => {
  sendDrag("dragstart", tab(2), { clientX: 250, clientY: 15 });
  sendDrag("dragover", tab(2), { clientX: 20, clientY: 15 });
  expect(line()).not.toBeNull();
  sendDrag("drop", tab(2), { clientX: 20, clientY: 15 });
  sendDrag("dragend", tab(2));
  expect(onReorder).toHaveBeenCalledExactlyOnceWith({ id: "s3", beforeId: "s1" });
  expect(line()).toBeNull();
});

it("drop 없이 끝나면 취소한다 — 뒤의 dragover·drop이 순서를 바꾸지 않는다", () => {
  sendDrag("dragstart", tab(2));
  sendDrag("dragover", tab(2), { clientX: 120, clientY: 15 });
  expect(line()).not.toBeNull();
  sendDrag("dragend", tab(2), { screenX: 20, screenY: 15 });
  expect(line()).toBeNull();
  sendDrag("dragover", tab(2), { clientX: 20, clientY: 15 });
  sendDrag("drop", tab(2), { clientX: 20, clientY: 15 });
  expect(onReorder).not.toHaveBeenCalled();
});

it("끝난 끌기는 다시 그리기 전에 온 dragover에도 다시 켜지지 않는다", () => {
  sendDrag("dragstart", tab(2));
  sendDrag("dragover", tab(2), { clientX: 120, clientY: 15 });
  act(() => {
    tab(2).dispatchEvent(Object.assign(new MouseEvent("dragend", { bubbles: true }), { dataTransfer: transfer }));
    tab(2).dispatchEvent(Object.assign(new MouseEvent("dragover", { bubbles: true, clientX: 20, clientY: 15 }), { dataTransfer: transfer }));
  });
  expect(line()).toBeNull();
  sendDrag("drop", tab(2), { clientX: 20, clientY: 15 });
  expect(onReorder).not.toHaveBeenCalled();
});

it("끈 뒤 합성 click만 삼키고 새 누름·키보드 클릭은 바로 연다", () => {
  sendDrag("dragstart", tab(2)); sendDrag("dragover", tab(2), { clientX: 20, clientY: 15 });
  sendDrag("drop", tab(2), { clientX: 20, clientY: 15 }); sendDrag("dragend", tab(2));
  act(() => tab(2).click());
  expect(onSelect).not.toHaveBeenCalled();
  act(() => tab(0).click());
  expect(onSelect).toHaveBeenCalledExactlyOnceWith("s1");
  onSelect.mockClear();
  sendDrag("dragstart", tab(2)); sendDrag("dragover", tab(2), { clientX: 20, clientY: 15 });
  sendDrag("drop", tab(2), { clientX: 20, clientY: 15 }); sendDrag("dragend", tab(2));
  act(() => { tab(1).dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); tab(1).click(); });
  expect(onSelect).toHaveBeenCalledExactlyOnceWith("s2");
});

it("앞 끌기의 해제 예약은 다음 끌기·Esc의 클릭 억제를 풀지 않는다", async () => {
  sendDrag("dragstart", tab(2)); sendDrag("dragover", tab(2), { clientX: 20, clientY: 15 });
  sendDrag("drop", tab(2), { clientX: 20, clientY: 15 }); sendDrag("dragend", tab(2));
  sendDrag("dragstart", tab(1)); sendDrag("dragover", tab(1), { clientX: 20, clientY: 15 });
  expect(line()).not.toBeNull();
  act(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
  expect(line()).toBeNull();
  await act(async () => { await new Promise(done => setTimeout(done, 0)); });
  sendDrag("dragend", tab(1));
  act(() => tab(1).click());
  expect(onSelect).not.toHaveBeenCalled();
  expect(onReorder).toHaveBeenCalledTimes(1);
});
