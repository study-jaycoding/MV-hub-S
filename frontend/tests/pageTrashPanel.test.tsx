// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PageTrashPanel } from "../src/components/scene/PageTrashPanel";
import { PageTrashConfirm } from "../src/components/scene/ScenePagePath";
import { CanvasFolderSidebar } from "../src/components/sidebar/CanvasFolderSidebar";
import { ProjectSection } from "../src/components/sidebar/ProjectSection";
import { movePagesToTrash } from "../src/lib/sceneTrash";
import type { Scene } from "../src/lib/scenes";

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
  else await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(close).toHaveBeenCalledOnce();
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
