// @vitest-environment jsdom
// Jay 2026-10-22 B안 — 탭 × 의 확인은 브라우저 기본 확인창 대신 앱 확인창('MV Hub 종료'와 같은 모양).
// Jay 2026-12-02 — × = 캔버스 닫기(초록, 지우지 않고 탭 줄에서만 뺀다), Ctrl 을 누른 채 × = 삭제(빨강):
//  🗑 캔버스 삭제 · 이름 · 카드·연결이 사라진다는 안내 · [삭제](초점 — Enter = 삭제) [취소] · Esc = 취소.
import * as dialogs from "../src/lib/askConfirm";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { SceneBar } from "../src/components/scene/SceneBar";
import { backgroundKeysBlocked } from "../src/lib/keyGate";
import type { Scene } from "../src/lib/scenes";

const scene = (id: string, name: string): Scene => ({ id, name, cards: [], edges: [], created_at: 0 });

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear(); // 닫은 탭·'다음부터 묻지 않기'가 시험끼리 섞이지 않게
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mount(scenes: Scene[], onDelete = vi.fn(), extra: Partial<Parameters<typeof SceneBar>[0]> = {}) {
  act(() => {
    root.render(
      <SceneBar
        scenes={scenes}
        activeId={scenes[0]?.id ?? null}
        workspaceContext={{ scope: "personal", id: null, name: null }}
        onSelect={vi.fn()}
        onAdd={vi.fn()}
        onRename={vi.fn()}
        onDelete={onDelete}
        onReorder={vi.fn()}
        onAssignWorkspace={vi.fn()}
        {...extra}
      />,
    );
  });
  return onDelete;
}

const dialog = () => document.body.querySelector<HTMLElement>('[role="alertdialog"][aria-label="캔버스 삭제"]');
const closeDialog = () => document.body.querySelector<HTMLElement>('[role="alertdialog"][aria-label="캔버스 닫기"]');
// 삭제는 Ctrl 을 누른 채 × (Jay 12-02)
const pressX = (index: number) => act(() => {
  host.querySelectorAll<HTMLButtonElement>(".scene-del")[index].dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
});
const clickX = (id: string) => act(() => host.querySelector<HTMLButtonElement>(`[data-scene-tab="${id}"] .scene-del`)!.click());
const buttons = () => [...dialog()!.querySelectorAll<HTMLButtonElement>("button")];
const tabIds = () => [...host.querySelectorAll<HTMLElement>(".scene-tab-wrap[data-scene-tab]")].map((el) => el.dataset.sceneTab);
const closedStored = () => JSON.parse(localStorage.getItem("mvhub.closedTabs") ?? "[]") as string[];

it("Ctrl+× 는 브라우저 확인창 없이 앱 확인창 — 삭제 단추에 초점(Enter = 삭제), 누르면 그 캔버스만 한 번 지운다", () => {
  const confirm = vi.spyOn(dialogs, "askConfirm");
  const onDelete = mount([scene("a", "오프닝"), scene("b", "씬 7")]);
  pressX(1);
  expect(confirm).not.toHaveBeenCalled();
  expect(closeDialog()).toBeNull();
  expect(dialog()?.querySelector(".admin-title")?.textContent).toBe("🗑 캔버스 삭제");
  expect(dialog()?.querySelector(".host-exit-text")?.textContent).toBe("'씬 7' 캔버스를 삭제할까요?이 캔버스의 카드·연결이 모두 사라집니다.");
  const [yes, no] = buttons();
  expect([yes.textContent, no.textContent]).toEqual(["삭제", "취소"]);
  expect(yes.classList.contains("danger")).toBe(true);
  expect(document.activeElement).toBe(yes);
  expect(backgroundKeysBlocked()).toBe(true); // 떠 있는 동안 캔버스의 Delete·Enter 등은 쉰다
  act(() => yes.click());
  expect(onDelete).toHaveBeenCalledExactlyOnceWith("b");
  expect(dialog()).toBeNull();
  expect(backgroundKeysBlocked()).toBe(false);
});

it("Esc·취소는 지우지 않고 닫는다", () => {
  const onDelete = mount([scene("a", "오프닝")]);
  pressX(0);
  act(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  expect(dialog()).toBeNull();
  pressX(0);
  act(() => buttons()[1].click());
  expect(dialog()).toBeNull();
  expect(onDelete).not.toHaveBeenCalled();
});

// Codex R2: 막이 없어 창 밖의 + ·탭 단추가 눌리고 초점이 그리로 옮겨, Enter 가 확인창이 아니라 뒤 단추를 눌렀다.
it("창 밖 누름은 투명한 막이 받아 취소로 닫는다 — 뒤 단추로 초점이 가지 않는다", () => {
  const onDelete = mount([scene("a", "오프닝")]);
  pressX(0);
  const catcher = document.body.querySelector<HTMLElement>(".scene-del-catcher");
  expect(catcher).not.toBeNull();
  expect(dialog()?.getAttribute("aria-modal")).toBe("true");
  const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
  act(() => {
    catcher!.dispatchEvent(press);
  });
  expect(press.defaultPrevented).toBe(true); // 누름이 초점을 옮기지 않는다
  expect(dialog()).toBeNull();
  expect(document.body.querySelector(".scene-del-catcher")).toBeNull();
  expect(onDelete).not.toHaveBeenCalled();
});

it("떠 있는 동안 그 씬이 다른 창에서 지워지면 확인창도 닫힌다 — 남은 씬을 대신 지우지 않는다", () => {
  const onDelete = mount([scene("a", "오프닝"), scene("b", "씬 7")]);
  pressX(1);
  mount([scene("a", "오프닝")], onDelete);
  expect(dialog()).toBeNull();
  expect(onDelete).not.toHaveBeenCalled();
});

it("× 는 캔버스 닫기 — 라임 [닫기]·지워지지 않는다는 안내, 닫으면 탭 줄에서만 빠지고 지우지 않는다", () => {
  const onDelete = mount([scene("a", "오프닝"), scene("b", "씬 7")]);
  clickX("b");
  expect(dialog()).toBeNull();
  expect(closeDialog()?.querySelector(".admin-title")?.textContent).toBe("캔버스 닫기");
  expect(closeDialog()?.querySelector(".host-exit-text")?.textContent)
    .toBe("'씬 7' 캔버스를 탭에서 닫을까요?지우지 않습니다. 목록에서 다시 엽니다.다음부터 묻지 않기");
  const [yes, no] = [...closeDialog()!.querySelectorAll<HTMLButtonElement>(".host-exit-actions button")];
  expect([yes.textContent, no.textContent]).toEqual(["닫기", "취소"]);
  expect([yes.classList.contains("accent"), yes.classList.contains("danger")]).toEqual([true, false]);
  expect(document.activeElement).toBe(yes);
  act(() => no.click());
  expect([closeDialog(), tabIds()]).toEqual([null, ["a", "b"]]);
  clickX("b");
  act(() => closeDialog()!.querySelector<HTMLButtonElement>(".host-exit-actions button")!.click());
  expect(closeDialog()).toBeNull();
  expect(tabIds()).toEqual(["a"]);
  expect(closedStored()).toEqual(["b"]);
  expect(onDelete).not.toHaveBeenCalled();
});

it("× 는 누름으로 초점을 받지 않는다 — 확인 창을 Esc 로 닫아도 × 에 키보드 초점 테두리가 남지 않게(Jay 12-02)", () => {
  mount([scene("a", "A"), scene("b", "B")]);
  const x = host.querySelector<HTMLButtonElement>('[data-scene-tab="b"] .scene-del')!;
  const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
  act(() => { x.dispatchEvent(down); });
  expect(down.defaultPrevented).toBe(true);
  clickX("b");
  act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  expect(closeDialog()).toBeNull();
  expect(document.activeElement).not.toBe(x);
});

it("보던 캔버스를 닫으면 오른쪽 탭으로 · 끝이면 왼쪽 · 남은 탭이 없으면 목록 화면 — 닫는 순간 되살아나지 않는다", () => {
  localStorage.setItem("mvhub.tabCloseNoAsk", "1"); // 묻지 않기 — 바로 닫힌다
  const onSelect = vi.fn();
  const onList = vi.fn();
  const scenes = [scene("a", "A"), scene("b", "B"), scene("c", "C")];
  const extra = (activeId: string) => ({ activeId, onSelect, listView: { on: false, onChange: onList } });
  mount(scenes, vi.fn(), extra("b"));
  clickX("b");
  expect(closeDialog()).toBeNull();
  expect(onSelect).toHaveBeenLastCalledWith("c");
  expect(tabIds()).toEqual(["a", "c"]); // 아직 b 를 보는 중이어도 닫힌 채
  mount(scenes, vi.fn(), extra("c"));
  clickX("c");
  expect(onSelect).toHaveBeenLastCalledWith("a");
  mount(scenes, vi.fn(), extra("a"));
  clickX("a");
  expect(onSelect).toHaveBeenCalledTimes(2);
  expect(onList).toHaveBeenCalledExactlyOnceWith(true);
  expect(tabIds()).toEqual([]);
});

it("옆 탭·목록으로 못 가면(Comfy 연결 실행 중 등 거절) 보던 탭을 닫지 않는다(묶음 리뷰 4 D2)", () => {
  localStorage.setItem("mvhub.tabCloseNoAsk", "1");
  const onSelect = vi.fn(() => false), onList = vi.fn(() => false);
  const extra = { activeId: "b", onSelect, listView: { on: false, onChange: onList } };
  mount([scene("a", "A"), scene("b", "B")], vi.fn(), extra);
  clickX("b");
  expect(onSelect).toHaveBeenCalledExactlyOnceWith("a");
  expect([tabIds(), closedStored()]).toEqual([["a", "b"], []]);
  mount([scene("b", "B")], vi.fn(), extra); // 남은 탭이 없으면 목록으로 — 그것도 거절
  clickX("b");
  expect(onList).toHaveBeenCalledExactlyOnceWith(true);
  expect([tabIds(), closedStored()]).toEqual([["b"], []]);
});

it("'다음부터 묻지 않기'를 고르고 닫으면 다음 × 는 묻지 않고 닫는다", () => {
  mount([scene("a", "A"), scene("b", "B"), scene("c", "C")]);
  clickX("c");
  act(() => closeDialog()!.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
  act(() => closeDialog()!.querySelector<HTMLButtonElement>(".host-exit-actions button")!.click());
  expect(localStorage.getItem("mvhub.tabCloseNoAsk")).toBe("1");
  clickX("b");
  expect(closeDialog()).toBeNull();
  expect(tabIds()).toEqual(["a"]);
});

it("Ctrl 을 누르는 동안만 × 가 삭제 표시(빨강) — 떼거나 창을 벗어나면 닫기로 돌아온다", () => {
  mount([scene("a", "A"), scene("b", "B")]);
  const bar = host.querySelector(".scene-bar")!;
  const x = host.querySelector<HTMLButtonElement>('[data-scene-tab="b"] .scene-del')!;
  const key = (type: string) => act(() => { window.dispatchEvent(new KeyboardEvent(type, { key: "Control" })); });
  expect([bar.classList.contains("ctrl-del"), x.title]).toEqual([false, "캔버스 닫기 · Ctrl+클릭 = 삭제"]);
  key("keydown");
  expect([bar.classList.contains("ctrl-del"), x.title]).toEqual([true, "캔버스 삭제"]);
  key("keyup");
  expect(bar.classList.contains("ctrl-del")).toBe(false);
  key("keydown");
  act(() => { window.dispatchEvent(new Event("blur")); });
  expect(bar.classList.contains("ctrl-del")).toBe(false);
});

it("닫은 캔버스를 다시 보게 되면 탭으로 — 목록 화면에 있는 동안은 닫힌 채, 닫힌 캔버스의 페이지(하위)도 탭에 없다", () => {
  localStorage.setItem("mvhub.closedTabs", JSON.stringify(["b"]));
  const b: Scene = { ...scene("b", "B"), cards: [{ id: "entry", kind: "page", pageId: "p", x: 0, y: 0, w: 260, h: 180 }] };
  const page: Scene = { ...scene("p", "P"), pageOf: { parentId: "b" } };
  const scenes = [scene("a", "A"), b, page];
  mount(scenes, vi.fn(), { activeId: "a" });
  expect(tabIds()).toEqual(["a"]);
  mount(scenes, vi.fn(), { activeId: "p", listView: { on: true, onChange: vi.fn() } }); // 목록 화면에서 b 의 페이지를 골랐다
  expect(closedStored()).toEqual(["b"]);
  mount(scenes, vi.fn(), { activeId: "p", listView: { on: false, onChange: vi.fn() } }); // 캔버스로 돌아왔다
  expect(tabIds()).toEqual(["a", "b"]);
  expect(closedStored()).toEqual([]);
});

it("orphan page tabs use the shared Move to Trash confirmation, including children", () => {
  const page = { ...scene("page", "Page 1"), pageOf: { parentId: "missing" } };
  const child = { ...scene("child", "Child"), pageOf: { parentId: "page" } };
  const remove = mount([page, child]); pressX(0);
  const trash = document.querySelector<HTMLElement>('[role="alertdialog"][aria-label="Move to Trash"]')!;
  expect(trash.textContent).toContain("'Page 1' and the 1 pages inside go to Trash. You can restore them from Trash.");
  expect(remove).not.toHaveBeenCalled();
  act(() => trash.querySelector<HTMLButtonElement>(".host-exit-actions button")!.click());
  expect(remove).toHaveBeenCalledExactlyOnceWith("page");
});
