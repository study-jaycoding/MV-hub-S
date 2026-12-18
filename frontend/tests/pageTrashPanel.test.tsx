// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { backgroundKeysBlocked } from "../src/lib/keyGate";
import { useQuickmarkKeys } from "../src/lib/quickmarks";
import { PageTrashPanel } from "../src/components/scene/PageTrashPanel";
import { PageTrashConfirm } from "../src/components/scene/ScenePagePath";
import { CanvasFolderSidebar } from "../src/components/sidebar/CanvasFolderSidebar";
import { ProjectSection } from "../src/components/sidebar/ProjectSection";
import { movePagesToTrash } from "../src/lib/sceneTrash";
import type { Scene } from "../src/lib/scenes";
import { trashGroupsFirst } from "../src/lib/sceneTrash";

// 묶음 계산 횟수를 세려고 원래 함수를 감싼다(동작은 그대로)
vi.mock("../src/lib/sceneTrash", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/sceneTrash")>();
  return { ...actual, trashGroupsFirst: vi.fn(actual.trashGroupsFirst) };
});

let host: HTMLDivElement, root: Root;
const scene = (id: string, parentId?: string): Scene => ({ id, name: id, created_at: 1, cards: [], edges: [], ...(parentId ? { pageOf: { parentId } } : {}) });
const all = [scene("canvas"), scene("page", "canvas"), scene("child", "page")];
const trashed = () => movePagesToTrash(all, "page", "batch", 123)!;
beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const click = async (label: string) => {
  const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === label || button.getAttribute("aria-label") === label);
  expect(button, label).toBeDefined(); await act(async () => button!.click());
};
const confirm = async () => act(async () => document.querySelector<HTMLButtonElement>('[role="alertdialog"] .host-exit-actions button')!.click());
it("shows group counts, location, child list and frozen restore confirmation", async () => {
  const restore = vi.fn(), remove = vi.fn();
  const render = (scenes: Scene[]) => root.render(<PageTrashPanel scenes={scenes} onClose={() => {}} onRestore={restore} onDelete={remove} />);
  await act(async () => render(trashed()));
  expect(host.textContent).toContain("Trash · Pages 2");
  expect(host.textContent).toContain("2 pages · 0 nodes");
  expect(host.textContent).toContain("Restore puts a page back where it was.");
  expect(host.querySelector("li")?.textContent).toBe("child · 0 nodes");
  await click("Restore all 2");
  await act(async () => render(movePagesToTrash(all, "page", "new-batch", 456)!));
  await confirm();
  expect(restore).toHaveBeenCalledWith({ batch: "batch", ids: ["page", "child"] });
  expect(remove).not.toHaveBeenCalled();
});
it("opened from a canvas card chip, that canvas's groups come first (Jay 12-18 G2)", async () => {
  const both = movePagesToTrash([...trashed(), scene("other"), scene("q", "other")], "q", "later", 999)!;
  const names = () => [...host.querySelectorAll(".page-trash-detail > strong")].map(el => el.textContent);
  await act(async () => root.render(<PageTrashPanel scenes={both} onClose={() => {}} onRestore={() => {}} onDelete={() => {}} />));
  expect(names()).toEqual(["q", "page"]); // 최근 지운 것부터
  await act(async () => root.render(<PageTrashPanel scenes={both} first="canvas" onClose={() => {}} onRestore={() => {}} onDelete={() => {}} />));
  expect(names()).toEqual(["page", "q"]);
});
it.each(["delete", "empty"])("requires confirmation with frozen membership for %s", async action => {
  const remove = vi.fn();
  await act(async () => root.render(<PageTrashPanel scenes={trashed()} onClose={() => {}} onRestore={() => {}} onDelete={remove} />));
  await click(action === "delete" ? "Delete forever: page" : "Empty trash");
  expect(remove).not.toHaveBeenCalled(); await confirm();
  expect(remove).toHaveBeenCalledWith([{ batch: "batch", ids: ["page", "child"] }], action === "empty");
});
it("disables incomplete group deletion but allows restore and empty confirmation", async () => {
  const partial = trashed().map(s => s.id === "child" ? scene("child", "page") : s);
  await act(async () => root.render(<PageTrashPanel scenes={partial} onClose={() => {}} onRestore={() => {}} onDelete={() => {}} />));
  expect(host.querySelector<HTMLButtonElement>('[aria-label="Delete forever: page"]')?.disabled).toBe(true);
  expect(host.textContent).toContain("1 pages inside this group are not in Trash yet");
  await click("Restore"); expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
});
it.each(["escape", "close"])("closes using %s", async method => {
  const close = vi.fn();
  await act(async () => root.render(<PageTrashPanel scenes={[]} onClose={close} onRestore={() => {}} onDelete={() => {}} />));
  expect(host.textContent).toContain("Trash is empty.");
  if (method === "close") await click("Close Trash");
  else {
    // 비모달 — 초점이 휴지통 밖이면 Esc 는 판의 것(고른 것 풀기)이라 닫지 않는다. 안을 누르면(뿌리 tabIndex -1) 초점이 들어와 Esc 로 닫힌다.
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(close).not.toHaveBeenCalled();
    const panel = host.querySelector<HTMLElement>(".page-trash-panel")!;
    expect(panel.tabIndex).toBe(-1);
    await act(async () => panel.focus());
    await act(async () => panel.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  }
  expect(close).toHaveBeenCalledOnce();
});
it("열린 채 판을 막지 않고, 안에서 난 키는 판(window)으로 가지 않으며, 확인 창의 Esc 는 확인 창만 닫는다(Jay 12-03 ⑬ ③A)", async () => {
  const close = vi.fn(), seen = vi.fn();
  window.addEventListener("keydown", seen);
  try {
    await act(async () => root.render(<PageTrashPanel scenes={trashed()} onClose={close} onRestore={() => {}} onDelete={() => {}} />));
    expect(backgroundKeysBlocked()).toBe(false); // 판 누름(pressStartedCovered)·판 단축키가 쉬지 않는다 — 전엔 열려 있는 동안 참이었다
    const restore = [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Restore all 2")!;
    await act(async () => restore.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true })));
    expect(seen).not.toHaveBeenCalled(); // 휴지통 단추에 초점을 둔 Delete 가 판의 고른 카드 지우기로 가지 않는다
    await click("Restore all 2");
    const dialog = document.querySelector<HTMLElement>('[role="alertdialog"]')!;
    expect(dialog).not.toBeNull();
    await act(async () => dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(close).not.toHaveBeenCalled();
  } finally { window.removeEventListener("keydown", seen); }
});
it("휴지통 단추에 초점을 둔 1~5·Alt+1~5 는 판 퀵마크(window 잡는 단계)로 가지 않는다 — 창 밖 키는 그대로(묶음 리뷰 6 B1)", async () => {
  const onKey = vi.fn();
  function Board() { useQuickmarkKeys(() => true, onKey); return <PageTrashPanel scenes={trashed()} onClose={() => {}} onRestore={() => {}} onDelete={() => {}} />; }
  await act(async () => root.render(<Board />));
  const restore = [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Restore all 2")!;
  const press = (target: Element, init: KeyboardEventInit) => act(() => { target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })); });
  press(restore, { code: "Digit2", key: "2" }); press(restore, { code: "Digit2", key: "2", altKey: true });
  expect(onKey).not.toHaveBeenCalled();
  press(document.body, { code: "Digit2", key: "2" }); expect(onKey).toHaveBeenCalledExactlyOnceWith({ n: 2, save: false });
});
it("영구 삭제 단추만 마우스를 올리면 빨강 — 떨어진 줄 휴지통(옮기기)은 다른 단추처럼 라임(Jay 12-03 ⑬ ① · '여기서는 라임 휴지통이 맞다')", async () => {
  const css = readFileSync(new NodeURL("../src/styles/canvas-pages.css", import.meta.url), "utf8");
  expect(css).toContain("\n.page-trash-actions .page-trash-delete:not(:disabled):hover { background: rgba(255, 107, 107, 0.16); color: #ff6b6b; }");
  expect(css).not.toContain(".scene-page-detached-action.trash:not(:disabled):hover");
  expect(css).toContain(".scene-page-detached-action:not(:disabled):hover { background: var(--panel2); color: var(--accent); }");
  await act(async () => root.render(<PageTrashPanel scenes={trashed()} onClose={() => {}} onRestore={() => {}} onDelete={() => {}} />));
  expect(host.querySelector('[aria-label="Delete forever: page"]')?.classList.contains("page-trash-delete")).toBe(true);
});
it.each([false, true])("uses exact Move to Trash copy (children: %s)", async children => {
  await act(async () => root.render(<PageTrashConfirm scenes={children ? all : all.slice(0, 2)} scene={all[1]} onConfirm={() => {}} onCancel={() => {}} />));
  expect(document.body.textContent).toContain(children ? "'page' and the 1 pages inside go to Trash. You can restore them from Trash." : "'page' goes to Trash. You can restore it from Trash.");
  expect(document.body.textContent).toContain("Cancel");
});
it("canvas sidebar toggles page Trash; the library still calls its original filter action", async () => {
  const toggle = vi.fn(), change = vi.fn(), library = vi.fn();
  await act(async () => root.render(<CanvasFolderSidebar filters={{ tab: "compose" }} onChange={change} projects={[]} unassignedCount={0} archivedCount={0}
    pageTrash={{ open: true, count: 2, onToggle: toggle }} />));
  expect(host.querySelector(".proj-trash")?.classList.contains("on")).toBe(true);
  expect(host.querySelector(".proj-trash .proj-count")?.textContent).toBe("2");
  await act(async () => host.querySelector<HTMLButtonElement>(".proj-trash")!.click());
  expect(toggle).toHaveBeenCalledOnce(); expect(change).not.toHaveBeenCalled();
  await act(async () => root.render(<ProjectSection projects={[]} unassignedCount={0} archivedCount={0} deletedOnly={false} onFilter={() => {}} onViewDeleted={library} />));
  await act(async () => host.querySelector<HTMLButtonElement>(".proj-trash")!.click());
  expect(library).toHaveBeenCalledOnce(); expect(host.querySelector(".proj-trash .proj-count")).toBeNull();
});

it("re-renders without recomputing groups and scrolls to the top when another canvas chip opens it (release 1218d F-06/F-07)", async () => {
  const scenes = movePagesToTrash([...trashed(), scene("other"), scene("q", "other")], "q", "later", 999)!;
  const render = (first?: string) => root.render(<PageTrashPanel scenes={scenes} first={first} onClose={() => {}} onRestore={() => {}} onDelete={() => {}} />);
  const groupsFirst = vi.mocked(trashGroupsFirst);
  await act(async () => render("canvas"));
  const calls = groupsFirst.mock.calls.length;
  await click("Restore all 2"); // 확인 창 상태만 바뀐다
  await act(async () => render("canvas")); // 같은 목록·같은 칩
  expect(groupsFirst.mock.calls.length).toBe(calls);
  const list = host.querySelector<HTMLDivElement>(".page-trash-list")!;
  list.scrollTop = 40;
  expect(list.scrollTop).toBe(40);
  await act(async () => render("other"));
  expect(groupsFirst.mock.calls.length).toBe(calls + 1);
  expect(list.scrollTop).toBe(0);
});