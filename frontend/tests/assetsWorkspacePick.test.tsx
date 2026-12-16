// @vitest-environment jsdom
// 어셋 창만 떠 있을 때(트레이 MV Assets) 사이드바 맨 윗줄을 누르면 워크스페이스 목록(Jay 2026-12-16 — docs/status/어셋창_트레이입구_2026-12-16.md).
//  본창이 떠 있으면 지금처럼 맨 위 폴더로 간다(공간은 본창에서 바꾸고 이 창이 따라간다).
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const main = vi.hoisted(() => ({ present: false }));
vi.mock("../src/lib/popupWindows", async (original) => ({
  ...(await original<typeof import("../src/lib/popupWindows")>()),
  mainWindowPresent: () => Promise.resolve(main.present),
}));
vi.mock("../src/lib/workspaceOptionsCache", () => ({
  cachedWorkspaceOptions: () => null,
  fetchWorkspaceOptions: () => Promise.resolve([{ id: "ws-a", name: "RnD 팀" }, { id: "ws-b", name: "MV 팀" }]),
}));

import { AssetsSidebar } from "../src/components/assets/AssetsSidebar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const flush = () => act(async () => { await new Promise((yes) => setTimeout(yes, 0)); });
const rootRow = () => host.querySelector<HTMLButtonElement>(".assets-root-row")!;
const items = () => [...document.querySelectorAll<HTMLButtonElement>(".scene-ws-menu .scene-ws-item")];

function sidebar(onRoot: () => void, onPickWorkspace: (ws: { id: string; name: string }) => void) {
  act(() => root.render(
    <AssetsSidebar project="RnD" folderKind="linked" typeFilter={null} dir="" meta={{}} sourceOnly={false}
      onRoot={onRoot} loading={false} tree={[]} expanded={new Set()} onToggleDir={() => {}} onSelectDir={() => {}}
      workspaceId="ws-a" onPickWorkspace={onPickWorkspace} />,
  ));
}

it("본창이 없으면 ▾ 가 붙고, 누르면 워크스페이스 목록(지금 고른 곳은 켜짐) — 다른 곳을 고르면 알리고 닫는다", async () => {
  main.present = false;
  const onRoot = vi.fn(), onPick = vi.fn();
  sidebar(onRoot, onPick);
  await flush();
  expect(rootRow().querySelector(".assets-ws-caret")?.textContent).toBe("▾");
  act(() => rootRow().click());
  await flush();
  expect(onRoot).not.toHaveBeenCalled();
  expect(items().map((b) => [b.querySelector(".scene-ws-item-name")?.textContent, b.classList.contains("on")])).toEqual([["RnD 팀", true], ["MV 팀", false]]);
  act(() => items()[1].click());
  expect(onPick).toHaveBeenCalledWith({ id: "ws-b", name: "MV 팀" });
  expect(document.querySelector(".scene-ws-menu")).toBeNull();
  act(() => rootRow().click()); // 다시 열고 줄을 또 누르면 닫힌다
  await flush();
  expect(items()).toHaveLength(2);
  act(() => rootRow().click());
  expect(document.querySelector(".scene-ws-menu")).toBeNull();
});

it("본창이 떠 있으면 ▾ 없이 지금처럼 맨 위 폴더로 간다", async () => {
  main.present = true;
  const onRoot = vi.fn(), onPick = vi.fn();
  sidebar(onRoot, onPick);
  await flush();
  expect(rootRow().querySelector(".assets-ws-caret")).toBeNull();
  act(() => rootRow().click());
  expect(onRoot).toHaveBeenCalledTimes(1);
  expect(document.querySelector(".scene-ws-menu")).toBeNull();
});
