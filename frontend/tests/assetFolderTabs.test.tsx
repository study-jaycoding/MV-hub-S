// @vitest-environment jsdom
import * as dialogs from "../src/lib/askConfirm";
import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url"; // jsdom 이 전역 URL 을 바꿔 둔다 — 파일 주소는 node 의 URL 로
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AssetNode } from "../src/types";

const mocks = vi.hoisted(() => ({ assetProjects: vi.fn(), assetTree: vi.fn(), assetMeta: vi.fn(), revealAsset: vi.fn(), projects: vi.fn(), assetMounts: vi.fn() }));
vi.mock("../src/api", () => ({ api: new Proxy({
  ...mocks,
  assetFileUrl: (_project: string, path: string) => `/files/${path}`,
  assetThumbUrl: (_project: string, path: string, width?: number) => `/thumbs/${path}?w=${width}`, // 폭까지 — 그래프·격자가 같은 주소를 쓰는지 본다
}, { get: (target, name: string) => target[name as keyof typeof target] ?? (() => new Promise(() => {})) }) }));
vi.mock("virtua", async () => {
  const { forwardRef, useImperativeHandle } = await import("react");
  return { Virtualizer: forwardRef((props: { data: unknown[]; children: (row: unknown) => React.ReactNode }, ref) => {
    useImperativeHandle(ref, () => ({ scrollToIndex: () => {} }));
    return <>{props.data.map(props.children)}</>;
  }) };
});
import { AssetsView } from "../src/components/AssetsView";
import { AssetFolderGrid } from "../src/components/assets/AssetFolderGrid";
import { assetFolderGroups } from "../src/components/assets/assetFolderGroups";
import { assetFolderLabel, flattenFiles } from "../src/components/assets/treeUtils";
import { closeLayer, openLayer } from "../src/lib/keyGate";
import { useAssetFolderTabs, type AssetFolderViewState } from "../src/components/assets/useAssetFolderTabs";
import { workspaceMarkHue } from "../src/components/common/WorkspaceMark";

const file = (path: string): AssetNode => ({ name: path.split("/").pop()!, path, type: "image" });
const folder = (path: string, children: AssetNode[]): AssetNode => ({ name: path.split("/").pop()!, path, type: "dir", children });
const tree = [folder("assets", [
  folder("assets/CH", [folder("assets/CH/매튜", [file("assets/CH/매튜/a.png"), file("assets/CH/매튜/b.png")]),
    folder("assets/CH/미아", [file("assets/CH/미아/c.png")])]),
  folder("assets/BG", [file("assets/BG/beach.png")]),
]), folder("assets2", [file("assets2/other.png")])];
let host: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("BroadcastChannel", undefined);
  localStorage.clear();
  localStorage.setItem("ch.assets.dir", "assets");
  mocks.assetProjects.mockResolvedValue({ projects: ["P"], linked: [], default: "P" });
  mocks.assetTree.mockResolvedValue({ children: tree });
  mocks.assetMeta.mockResolvedValue({});
  mocks.revealAsset.mockReset().mockResolvedValue({ ok: true });
  mocks.projects.mockResolvedValue({ projects: [{ id: "pm-1", name: "P" }], unassigned: 0 });
  mocks.assetMounts.mockResolvedValue({ mounts: [] });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
const settle = async () => { for (let i = 0; i < 8; i++) await act(async () => { await Promise.resolve(); }); };
const click = async (el: Element) => { await act(async () => el.dispatchEvent(new MouseEvent("click", { bubbles: true }))); await settle(); };
const middle = async (el: Element) => { await act(async () => el.dispatchEvent(new MouseEvent("auxclick", { bubbles: true, button: 1 }))); await settle(); };
const tab = (name: string) => Array.from(host.querySelectorAll('[role="tab"]')).find((el) => el.querySelector(".scene-tab-name")?.textContent === name)!;
const card = (path: string) => host.querySelector(`[data-folder-path="${path}"] .ep-cover`)!;
const search = async (value: string) => {
  await act(async () => {
    const input = host.querySelector<HTMLInputElement>('[placeholder="Search · Tag"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }); await settle();
};
const mount = async () => { await act(async () => root.render(<AssetsView onInfo={() => {}} onPreview={() => {}} />)); await settle(); };
const doubleClick = async (el: Element) => {
  await click(el);
  await act(async () => el.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
  await settle();
};
// 어셋 보기 창(Jay 2026-10-30) — 옛 [□][크기][리스트][그리드] 단추가 툴바의 보기 단추 창(Layout · Split by date · Fill · Card size)으로 들어갔다
//  창이 떠 있는 동안은 뒤 화면의 키(Backspace 폴더 이동 등)가 쉰다 — 사람이 그러듯 보고·누른 뒤 닫는다(Esc).
const viewPop = async () => { if (!host.querySelector(".vp-wrap:not(.vp-sort) > .vp-pop")) await click(host.querySelector(".vp-wrap:not(.vp-sort) > .vp-btn")!); };
const closeView = async () => {
  if (!host.querySelector(".vp-wrap:not(.vp-sort) > .vp-pop")) return;
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  await settle();
};
const viewItem = (name: string) => [...host.querySelectorAll<HTMLButtonElement>(".vp-wrap:not(.vp-sort) > .vp-pop .vp-item")].find((el) => el.textContent === name)!;
const readView = async <T,>(read: () => T) => { await viewPop(); const value = read(); await closeView(); return value; };
const pressView = async (name: string) => { await viewPop(); await click(viewItem(name)); await closeView(); };
const pressList = async () => { await viewPop(); await click(viewItem("List").getAttribute("aria-checked") === "true" ? viewItem("Split by date") : viewItem("List")); await closeView(); };
const contained = () => readView(() => viewItem("Fill").getAttribute("aria-checked") === "false"); // 옛 □ 켜짐 = 전체 보기(블랙바)
const listGrouped = () => readView(() => viewItem("List").getAttribute("aria-checked") === "true" && viewItem("Split by date").getAttribute("aria-checked") === "true");
const sizeValue = () => readView(() => host.querySelector<HTMLInputElement>('.vp-size input[type="range"]')!.value);
const sizeInput = async () => { await viewPop(); return host.querySelector<HTMLInputElement>('.vp-size input[type="range"]')!; };

it("폴더와 전체 보기의 레이아웃·맞춤을 따로 기억한다", async () => {
  await mount();
  await pressView("List");
  await pressView("Fill");
  expect(host.querySelector('.assets-folder-grid.list')).not.toBeNull();
  expect(localStorage.getItem("ch.assets.folderFit")).toBe("contain");
  const whole = [...host.querySelectorAll('.lib-cut-seg button')].find((el) => el.textContent === "전체")!;
  await click(whole);
  expect(await readView(() => viewItem("Square").getAttribute("aria-checked"))).toBe("true");
  expect(await contained()).toBe(false);
  await click([...host.querySelectorAll('.lib-cut-seg button')].find((el) => el.textContent === "모음")!);
  expect(host.querySelector('.assets-folder-grid.list')).not.toBeNull();
  expect(await contained()).toBe(true);
});

it("[그래프]는 직전의 모음/전체를 따른다 — 전체에서 가면 파일 카드, 모음에서 가면 폴더 카드(Jay 11-26, Codex 리뷰 지적 1)", async () => {
  // 그래프는 판 크기를 잰 뒤에 카드를 그린다 — jsdom 은 0 이라 이 시험만 크기를 준다(assetGraph 시험과 같은 값)
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 1200 });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 800 });
  try {
    await mount();
    const seg = (name: string) => [...host.querySelectorAll(".lib-cut-seg button")].find((el) => el.textContent === name)!;
    const graphIds = () => [...host.querySelectorAll<HTMLElement>("[data-graph-card]")].map((el) => el.dataset.graphCard).sort();
    await click(seg("전체"));
    await click(seg("그래프"));
    expect(graphIds()).toEqual(["assets/BG/beach.png", "assets/CH/매튜/a.png", "assets/CH/매튜/b.png", "assets/CH/미아/c.png"]);
    expect(seg("그래프").getAttribute("aria-pressed")).toBe("true");
    await click(seg("모음"));
    await click(seg("그래프"));
    expect(graphIds()).toEqual(["assets/BG", "assets/CH"]);
  } finally {
    delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
    delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
  }
});

it("그래프에서 검색·폴더 이동으로 파일 수가 바뀐 뒤 [전체]로 돌아와도 격자는 여러 칸이다(Jay 11-27 — 카드 한 장이 한 줄을 다 차지했다)", async () => {
  // 그래프에 있는 동안 칸 수를 다시 재면 격자가 없어 1칸이 되는데, [전체]로 돌아올 때 다시 재지 않았다
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 1200 });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 800 });
  try {
    await mount();
    const seg = (name: string) => [...host.querySelectorAll(".lib-cut-seg button")].find((el) => el.textContent === name)!;
    const firstRow = () => host.querySelector(".assets-virtual .asset-vrow-grid")?.querySelectorAll(".asset-cell").length ?? 0;
    await click(seg("전체"));
    expect(firstRow()).toBe(4); // 1200px 에 네 장 모두 한 줄
    await click(seg("그래프"));
    await search("c"); // beach.png · c.png — 그래프에 있는 동안 파일 수가 바뀐다
    await click(seg("전체"));
    expect(firstRow()).toBe(2);
  } finally {
    delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
    delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
  }
});

it("그래프 카드 썸네일은 그 자리 격자와 같은 주소(같은 폭)다 — 전체 = 격자 칸, 모음 = 폴더 표지 512, 320 은 쓰지 않는다(Jay 11-27 A안)", async () => {
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 1200 });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 800 });
  const seg = (name: string) => [...host.querySelectorAll(".lib-cut-seg button")].find((el) => el.textContent === name)!;
  const src = (selector: string) => host.querySelector<HTMLImageElement>(selector)?.getAttribute("src") ?? null;
  try {
    await mount();
    await click(seg("전체"));
    const grid = src('.assets-virtual .asset-cell img[alt="beach.png"]');
    expect(grid).toMatch(/assets\/BG\/beach\.png\?w=(256|512)$/);
    await click(seg("그래프"));
    expect(src('[data-graph-card="assets/BG/beach.png"] img')).toBe(grid);
    await click(seg("모음"));
    const cover = src('[data-folder-path="assets/BG"] .ep-cover img');
    expect(cover).toBe("/thumbs/assets/BG/beach.png?w=512");
    await click(seg("그래프"));
    expect(src('[data-graph-card="assets/BG"] img')).toBe(cover);
    expect([...host.querySelectorAll<HTMLImageElement>("[data-graph-card] img")].some((img) => img.getAttribute("src")?.endsWith("w=320"))).toBe(false);
  } finally {
    delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
    delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
  }
});

it("그래프에서 크기 막대를 움직여도 모음·전체 격자 크기는 그대로 — 그래프는 제 크기를 쓰고 기억한다(Jay 11-27 — 모음으로 돌아오니 폴더 카드 한 장이 한 줄을 다 차지했다)", async () => {
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 1200 });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 800 });
  const seg = (name: string) => [...host.querySelectorAll(".lib-cut-seg button")].find((el) => el.textContent === name)!;
  const folderColumns = () => host.querySelector<HTMLElement>(".assets-folder-grid")?.style.gridTemplateColumns ?? "";
  const graphCardWidth = () => host.querySelector<HTMLElement>("[data-graph-card]")?.style.width ?? "";
  const setSize = async (value: string) => {
    const input = await sizeInput();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await closeView();
  };
  try {
    await mount();
    const folderBefore = folderColumns(); // 모음(기본) 격자 칸 폭
    expect(folderBefore).toContain("340px");
    await click(seg("그래프"));
    const graphBefore = graphCardWidth();
    await setSize("1.7");
    expect(graphCardWidth()).not.toBe(graphBefore); // 그래프 카드는 커진다
    await click(seg("모음"));
    expect(folderColumns()).toBe(folderBefore); // 모음 격자 칸 폭은 그대로 — 한 장씩 보이지 않는다
    expect(localStorage.getItem("ch.assets.folderScale")).not.toBe("1.7");
    // 전체에서 가도 같다
    await click(seg("전체"));
    const wholeBefore = await sizeValue();
    await click(seg("그래프"));
    expect(await sizeValue()).toBe("1.7"); // 그래프 크기는 기억한다(모음·전체 그래프 공통)
    await setSize("0.8");
    await click(seg("전체"));
    expect(await sizeValue()).toBe(wholeBefore);
    await click(seg("그래프"));
    expect(await sizeValue()).toBe("0.8");
  } finally {
    delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
    delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
  }
});

it("그래프를 보고 같은 폴더의 같은 보기로 돌아오면 그래프를 열기 직전 스크롤 자리다 — 돌아오는 [전체] 단추가 보기 기억 열쇠를 바꿔도(Jay 11-27)", async () => {
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 1200 });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 800 });
  const scrollTo = async (el: HTMLElement, top: number) => {
    el.scrollTop = top;
    await act(async () => { el.dispatchEvent(new Event("scroll", { bubbles: true })); await new Promise((resolve) => setTimeout(resolve, 180)); });
  };
  const seg = (name: string) => [...host.querySelectorAll(".lib-cut-seg button")].find((el) => el.textContent === name)!;
  try {
    await mount();
    await click(seg("전체"));
    await scrollTo(host.querySelector<HTMLElement>(".assets-virtual")!, 120);
    await click(seg("그래프"));
    expect(host.querySelector(".assets-virtual")).toBeNull();
    await click(seg("전체"));
    expect(host.querySelector<HTMLElement>(".assets-virtual")!.scrollTop).toBe(120);
    await click(seg("모음"));
    await scrollTo(host.querySelector<HTMLElement>(".assets-folder-grid")!, 155);
    await click(seg("그래프"));
    await click(seg("모음"));
    expect(host.querySelector<HTMLElement>(".assets-folder-grid")!.scrollTop).toBe(155);
    // 하위 폴더가 없는 폴더(전체가 기본) — 돌아오는 [전체] 단추가 처음으로 보기를 적어 열쇠가 바뀐다
    act(() => root.unmount()); root = createRoot(host);
    localStorage.clear();
    localStorage.setItem("ch.assets.dir", "assets/CH/매튜");
    await mount();
    await scrollTo(host.querySelector<HTMLElement>(".assets-virtual")!, 90);
    await click(seg("그래프"));
    await click(seg("전체"));
    expect(host.querySelector<HTMLElement>(".assets-virtual")!.scrollTop).toBe(90);
  } finally {
    delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
    delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
  }
});

it("전체 파일 보기의 모양·날짜 구분·크기는 다른 폴더를 방문해도 그 자리에서 복원된다", async () => {
  const rootKey = JSON.stringify(["me", "", "P", "assets"]);
  const childKey = JSON.stringify(["me", "", "P", "assets/CH"]);
  localStorage.setItem("ch.assets.placeViews", JSON.stringify({
    [rootKey]: { layout: "list", group: true, scale: 0.8, fill: false, folders: false },
    [childKey]: { layout: "grid", group: false, scale: 1.6, fill: true, folders: false },
  }));
  await mount();
  expect(host.querySelector(".assets-list")).not.toBeNull();
  expect(await listGrouped()).toBe(true);
  expect(await sizeValue()).toBe("0.8");
  expect(await contained()).toBe(true);
  const child = [...host.querySelectorAll(".folder-tree-row")].find((row) => row.getAttribute("title")?.startsWith("assets/CH"))!;
  await click(child);
  expect(host.querySelector(".assets-masonry")).not.toBeNull();
  expect(await sizeValue()).toBe("1.6");
  expect(await contained()).toBe(false);
  await backspace();
  expect(host.querySelector(".assets-list")).not.toBeNull();
  expect(await listGrouped()).toBe(true);
  expect(await sizeValue()).toBe("0.8");
  expect(await contained()).toBe(true);
});

it("폴더 리스트 크기 슬라이더가 공통 배율을 바꾸고 직계 파일도 같은 행 모양을 쓴다", async () => {
  mocks.assetTree.mockResolvedValue({ children: [folder("assets", [...tree[0].children!, file("assets/direct.png")])] });
  localStorage.setItem("ch.assets.folderLayout", "list");
  localStorage.setItem("ch.assets.folderScale", "0.7");
  localStorage.setItem("ch.assets.folderModePath", "P|assets");
  await mount();
  const grid = host.querySelector<HTMLDivElement>(".assets-folder-grid.list")!;
  expect(grid.style.getPropertyValue("--ep-scale")).toBe("0.7");
  const direct = host.querySelector('[data-file-path="assets/direct.png"]')!;
  expect(direct.classList.contains("assets-folder-card")).toBe(true);
  expect(direct.querySelector(".assets-folder-info strong")?.textContent).toBe("direct.png");
  const input = await sizeInput();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "1.7");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await settle();
  expect(grid.style.getPropertyValue("--ep-scale")).toBe("1.7");
  expect(localStorage.getItem("ch.assets.folderScale")).toBe("1.7");
  expect(localStorage.getItem("ch.assets.scale")).not.toBe("1.7");
});

it("폴더 리스트의 경로 클릭과 Enter는 원본 위치만 열고 폴더/새 탭 동작은 실행하지 않는다", async () => {
  mocks.assetTree.mockResolvedValue({ children: [folder("assets", [...tree[0].children!, file("assets/direct.png")])] });
  localStorage.setItem("ch.assets.folderLayout", "list");
  localStorage.setItem("ch.assets.folderModePath", "P|assets");
  await mount();
  const folderPath = host.querySelector<HTMLButtonElement>('[data-folder-path="assets/CH"] .assets-source-path')!;
  expect(folderPath.closest(".ep-cover")).toBeNull();
  expect(folderPath.title).toBe("원본 위치 열기 (탐색기)");
  await click(folderPath);
  expect(mocks.revealAsset).toHaveBeenCalledExactlyOnceWith("P", "assets/CH");
  await act(async () => folderPath.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
  expect(mocks.revealAsset).toHaveBeenCalledTimes(2);
  await act(async () => {
    folderPath.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true }));
    folderPath.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    folderPath.dispatchEvent(new MouseEvent("auxclick", { bubbles: true, button: 1 }));
  });
  expect(mocks.revealAsset).toHaveBeenCalledTimes(2);
  expect(localStorage.getItem("ch.assets.dir")).toBe("assets");
  expect(host.querySelectorAll('[role="tab"]')).toHaveLength(1);
  expect(card("assets/CH").getAttribute("aria-pressed")).toBe("false");
  await click(host.querySelector('[data-file-path="assets/direct.png"] .assets-source-path')!);
  expect(mocks.revealAsset).toHaveBeenLastCalledWith("P", "assets/direct.png");
});

it("Assets 카드의 아래 띠는 직계 폴더마다 하나씩 이름·재귀 파일 수를 보여주고 작은 폴더를 바로 연다", async () => {
  mocks.assetTree.mockResolvedValue({ children: [folder("assets", [folder("assets/BG", [
    file("assets/BG/direct.png"), folder("assets/BG/동굴", [file("assets/BG/동굴/a.png")]),
    folder("assets/BG/바닷가", [file("assets/BG/바닷가/b.png"), folder("assets/BG/바닷가/v01", [file("assets/BG/바닷가/v01/c.png")])]),
    folder("assets/BG/바닷속", []),
  ])])] });
  await mount();
  const tiles = () => [...host.querySelectorAll('[data-folder-path="assets/BG"] .ep-cut:not(.more)')];
  expect(tiles().map((tile) => tile.querySelector('.ep-cut-name')?.textContent)).toEqual(["동굴", "바닷가", "바닷속"]);
  expect(tiles().map((tile) => tile.querySelector('.ep-cut-n')?.textContent)).toEqual(["1", "2", "0"]);
  expect(host.querySelector('[data-folder-path="assets/BG"] .ep-cut.more')).toBeNull();
  await search("b.png");
  expect(tiles().map((tile) => tile.querySelector('.ep-cut-n')?.textContent)).toEqual(["0", "1", "0"]);
  await search("");
  await middle(tiles()[1]);
  expect(localStorage.getItem("ch.assets.dir")).toBe("assets");
  expect(tab("바닷가").getAttribute("aria-selected")).toBe("false");
  await click(tab("바닷가"));
  expect(localStorage.getItem("ch.assets.dir")).toBe("assets/BG/바닷가");
  expect(tab("바닷가").getAttribute("aria-selected")).toBe("true");
  await click(tab("assets"));
  await click(tiles()[1]);
  expect(localStorage.getItem("ch.assets.dir")).toBe("assets/BG/바닷가");
});

it("하위 폴더가 많으면 공유 카드처럼 다섯 폴더와 남은 폴더 수를 표시하고 말단은 파일 미리보기를 유지한다", async () => {
  const children = Array.from({ length: 8 }, (_, i) => folder(`assets/BG/f${i}`, [file(`assets/BG/f${i}/a.png`), file(`assets/BG/f${i}/b.png`)]));
  mocks.assetTree.mockResolvedValue({ children: [folder("assets", [folder("assets/BG", children)])] });
  await mount();
  expect(host.querySelectorAll('[data-folder-path="assets/BG"] .ep-cut-name')).toHaveLength(5);
  expect(host.querySelector('[data-folder-path="assets/BG"] .ep-cut.more')?.textContent).toBe("+3");
  await click(host.querySelector('[data-folder-path="assets/BG"] .ep-cut.more')!);
  expect(localStorage.getItem("ch.assets.dir")).toBe("assets/BG");
  expect(host.querySelectorAll('[data-folder-path="assets/BG/f0"] .ep-cut')).toHaveLength(2);
  expect(host.querySelector('[data-folder-path="assets/BG/f0"] .ep-cut-name')).toBeNull();
});

it("폴더 카드에 기존 큰 분류명과 실제 직계 폴더·미디어 개수를 표시하고 검색에도 집계가 맞는다", async () => {
  mocks.assetTree.mockResolvedValue({ children: [folder("assets", [folder("assets/BG", [folder("assets/BG/바닷속", [
    file("assets/BG/바닷속/a.png"), { ...file("assets/BG/바닷속/b.mp4"), type: "video" },
    { ...file("assets/BG/바닷속/c.wav"), type: "audio" },
    folder("assets/BG/바닷속/v01", [file("assets/BG/바닷속/v01/d.png"),
      folder("assets/BG/바닷속/v01/deep", [{ ...file("assets/BG/바닷속/v01/deep/e.mp4"), type: "video" }]),
    ]), folder("assets/BG/바닷속/empty", []),
  ])])])] });
  localStorage.setItem("ch.assets.dir", "assets/BG");
  await mount();
  const cover = card("assets/BG/바닷속");
  expect(cover.querySelector('.ep-num')?.textContent).toBe("BG");
  expect(cover.querySelector('.ep-cap b')?.textContent).toBe("바닷속");
  expect(cover.querySelector('.ep-cap > span')?.textContent).toBe("폴더 2 · 5건 · 이미지 2 · 영상 2 · 오디오 1");
  expect(cover.getAttribute("aria-label")).toBe("BG 바닷속 폴더 열기. 폴더 2 · 5건 · 이미지 2 · 영상 2 · 오디오 1");
  await search(".mp4");
  expect(card("assets/BG/바닷속").querySelector('.ep-cap > span')?.textContent).toBe("폴더 2 · 2건 · 영상 2");
  expect(card("assets/BG/바닷속").getAttribute("aria-label")).toBe("BG 바닷속 폴더 열기. 폴더 2 · 2건 · 영상 2");
  await click(card("assets/BG/바닷속"));
  expect(localStorage.getItem("ch.assets.dir")).toBe("assets/BG");
  expect(card("assets/BG/바닷속").getAttribute('aria-pressed')).toBe("true");
});

const dated = (path: string, mtime: number): AssetNode => ({ ...file(path), mtime });
const names = (items: { folder: AssetNode }[]) => items.map((item) => item.folder.name);

it("폴더 정렬: 날짜는 안에 든 가장 최근 파일 · 약속된 순서는 이름 오름차순에서만 · 번호는 2 다음 10 · 작은 폴더 줄과 직접 파일도 같이(Jay 2026-10-30)", () => {
  const sub = [folder("assets/CH/s10", [dated("assets/CH/s10/a.png", 5)]), folder("assets/CH/s2", [dated("assets/CH/s2/a.png", 9)])];
  const nodes = [folder("assets", [
    folder("assets/CH", sub), folder("assets/CLIP", [dated("assets/CLIP/a.png", 1)]),
    folder("assets/PR", [dated("assets/PR/a.png", 3)]), folder("assets/Reference", [dated("assets/Reference/a.png", 7)]),
    folder("assets/빈폴더", []), dated("assets/b.png", 2), dated("assets/a.png", 4),
  ])];
  const of = (field: "name" | "date", dir: "asc" | "desc", project = "P") =>
    assetFolderGroups(nodes, "assets", flattenFiles(nodes), project, { field, dir });
  expect(names(of("name", "asc").groups)).toEqual(["CH", "CLIP", "PR", "Reference", "빈폴더"]);
  expect(names(of("name", "desc").groups)).toEqual(["빈폴더", "Reference", "PR", "CLIP", "CH"]);
  expect(names(of("date", "desc").groups)).toEqual(["CH", "Reference", "PR", "CLIP", "빈폴더"]);
  expect(names(of("date", "asc").groups)).toEqual(["빈폴더", "CLIP", "PR", "Reference", "CH"]);
  // 맨 아래 폴더(뻘뻘뻘 CLIP)는 이름 오름차순에서만 끝으로 간다
  expect(names(of("name", "asc", "뻘뻘뻘").groups)).toEqual(["CH", "PR", "Reference", "빈폴더", "CLIP"]);
  expect(names(of("date", "desc", "뻘뻘뻘").groups)).toEqual(["CH", "Reference", "PR", "CLIP", "빈폴더"]);
  expect(of("name", "asc").groups[0].children.map((child) => child.folder.name)).toEqual(["s2", "s10"]);
  expect(of("date", "desc").groups[0].children.map((child) => child.folder.name)).toEqual(["s2", "s10"]);
  expect(of("date", "asc").groups[4].children.map((child) => child.folder.name)).toEqual(["s10", "s2"]);
  expect(of("name", "asc").directFiles.map((node) => node.name)).toEqual(["a.png", "b.png"]);
  expect(of("date", "asc").directFiles.map((node) => node.name)).toEqual(["b.png", "a.png"]);
});

it("폴더 화면의 [정렬] 창은 이름·날짜뿐이고 카드 순서를 바꾸며 파일 정렬과 따로 기억한다(Jay 2026-10-30)", async () => {
  mocks.assetTree.mockResolvedValue({ children: [folder("assets", [
    folder("assets/BG", [dated("assets/BG/old.png", 1)]), folder("assets/CH", [dated("assets/CH/new.png", 9)]),
  ])] });
  await mount();
  const order = () => [...host.querySelectorAll("[data-folder-path]")].map((el) => el.getAttribute("data-folder-path"));
  const sortItems = () => [...host.querySelectorAll<HTMLButtonElement>(".vp-sort .vp-item")];
  const sortItem = (name: string) => sortItems().find((el) => el.textContent === name)!;
  const chosen = () => sortItems().filter((el) => el.classList.contains("sel")).map((el) => el.textContent);
  await click(host.querySelector(".vp-sort .vp-btn")!);
  expect(sortItems().map((el) => el.textContent)).toEqual(["이름", "날짜", "오름차순", "내림차순"]);
  expect(chosen()).toEqual(["이름", "오름차순"]);
  expect(order()).toEqual(["assets/BG", "assets/CH"]);
  await click(sortItem("날짜"));
  expect(order()).toEqual(["assets/BG", "assets/CH"]); // 날짜 오름차순 = 오래된 폴더 먼저
  await click(sortItem("내림차순"));
  expect(order()).toEqual(["assets/CH", "assets/BG"]);
  expect(localStorage.getItem("ch.assets.folderSortField")).toBe("date");
  expect(localStorage.getItem("ch.assets.folderSortDir")).toBe("desc");
  expect(localStorage.getItem("ch.assets.sortField")).toBe("date"); // 파일 정렬은 기본값 그대로
  expect(localStorage.getItem("ch.assets.sortDir")).toBe("desc");
  await click(sortItem("이름"));
  expect(order()).toEqual(["assets/CH", "assets/BG"]); // 이름 내림차순
  // 전체(파일) 화면으로 가면 파일 정렬이 보이고, 돌아오면 폴더 정렬이 그대로다
  await click([...host.querySelectorAll(".lib-cut-seg button")].find((el) => el.textContent === "전체")!);
  expect(sortItems().map((el) => el.textContent)).toEqual(["이름", "날짜", "유형", "오름차순", "내림차순"]);
  expect(chosen()).toEqual(["날짜", "내림차순"]);
  await click(sortItem("오름차순"));
  expect(localStorage.getItem("ch.assets.sortDir")).toBe("asc");
  expect(localStorage.getItem("ch.assets.folderSortDir")).toBe("desc");
  await click([...host.querySelectorAll(".lib-cut-seg button")].find((el) => el.textContent === "모음")!);
  expect(chosen()).toEqual(["이름", "내림차순"]);
  expect(order()).toEqual(["assets/CH", "assets/BG"]);
});

it("분류는 Assets·제작 분류를 하위까지 유지하고 다른 등록 폴더를 Assets로 바꾸지 않는다", () => {
  const roots = [folder("assets", []), folder("assets/BG/바닷속", []), folder("assets/CH/미아/facial", []),
    folder("assets/PR/배", []), folder("assets/CLIP/e003", []), folder("assets/custom/source", []),
    folder("assets2/refs", []), folder("@md_master/ref", []), folder("assets\\ch\\미아", [])];
  expect(assetFolderGroups(roots, "", [], "P").groups.map((group) => group.category)).toEqual([
    "Assets", "BG", "CH", "PR", "CLIP", "Assets", "assets2", "@md_master", "CH",
  ]);
  expect(assetFolderGroups([folder("assets/BG/empty", [])], "", [], "P").groups[0]).toMatchObject({
    folderCount: 0, imageCount: 0, videoCount: 0, audioCount: 0,
  });
});

it("직접 파일과 하위 폴더가 섞이면 추가 클릭 없이 모두 펼치고 하위 파일만 이름표를 붙인다", async () => {
  mocks.assetTree.mockResolvedValue({ children: [folder("assets", [folder("assets/CH", [
    file("assets/CH/direct.png"), folder("assets/CH/미아", [file("assets/CH/미아/a.png"),
      folder("assets/CH/미아/facial", [folder("assets/CH/미아/facial/v01", [file("assets/CH/미아/facial/v01/face.png")])]),
    ]), folder("assets/CH/매튜", [file("assets/CH/매튜/b.png")]),
  ])])] });
  localStorage.setItem("ch.assets.dir", "assets/CH");
  localStorage.setItem("ch.assets.expanded", JSON.stringify(["assets", "assets/CH"]));
  await mount();
  expect(host.querySelectorAll(".asset-cell")).toHaveLength(4);
  expect(host.querySelector(".assets-folder-outside")).toBeNull();
  expect(host.querySelectorAll(".assets-folder-card")).toHaveLength(0);
  expect(host.querySelector('.lib-cut-seg button.on')?.textContent).toBe("전체");
  expect(host.querySelector<HTMLButtonElement>('.lib-cut-seg button')!.disabled).toBe(false);
  expect(host.querySelector('img[alt="direct.png"]')!.closest('.asset-media')!.querySelector('.card-folder')).toBeNull();
  const mia = Array.from(host.querySelectorAll(".folder-tree-row")).find((el) => el.getAttribute("title")?.startsWith("assets/CH/미아"))!;
  await click(mia);
  expect(host.querySelectorAll(".asset-cell")).toHaveLength(2);
  expect(Array.from(host.querySelectorAll(".card-folder.static")).map((el) => el.textContent)).toEqual(["facial / v01"]);
  await search("face.png");
  expect(host.querySelectorAll(".asset-cell")).toHaveLength(1);
  expect(host.querySelectorAll(".assets-folder-card")).toHaveLength(0);
  await backspace(); // 위 폴더로 옮겨도 검색어는 남아 같은 값을 찾는다(Jay 12-04)
  expect(host.querySelector<HTMLInputElement>('[placeholder="Search · Tag"]')!.value).toBe("face.png");
  expect(host.querySelectorAll(".asset-cell")).toHaveLength(1);
  await click(host.querySelector(".assets-search .as-clear")!); // ✕ 로 지워야 비로소 폴더 전부
  expect(host.querySelectorAll(".asset-cell")).toHaveLength(4);
});

it("직접 파일이 있어도 폴더·전체 전환과 직접 파일 미리보기가 가능하고 탭별 선택을 보존한다", async () => {
  mocks.assetTree.mockResolvedValue({ children: [folder("assets", [folder("assets/CH", [
    file("assets/CH/direct.png"), folder("assets/CH/미아", [file("assets/CH/미아/a.png"),
      folder("assets/CH/미아/facial", [file("assets/CH/미아/facial/face.png")]),
    ]), folder("assets/CH/매튜", [file("assets/CH/매튜/b.png")]),
  ])])] });
  localStorage.setItem("ch.assets.dir", "assets/CH");
  const preview = vi.fn();
  await act(async () => root.render(<AssetsView onInfo={() => {}} onPreview={preview} />)); await settle();
  expect(host.querySelectorAll(".asset-cell")).toHaveLength(4);
  await click(host.querySelector('.lib-cut-seg button')!);
  expect(host.querySelectorAll(".assets-folder-card[data-folder-path]")).toHaveLength(2);
  expect(host.querySelector('.lib-cut-seg button.on')?.textContent).toBe("모음");
  await click(host.querySelector('[data-file-path="assets/CH/direct.png"] button')!);
  expect(preview).toHaveBeenCalledOnce();
  expect(host.querySelector('[data-file-path="assets/CH/direct.png"] .last-viewed-badge')?.textContent).toBe("Last viewed");
  expect(new URL(preview.mock.calls[0][0].url, "http://test").searchParams.get("path")).toBe("assets/CH/direct.png");
  await middle(card("assets/CH/미아"));
  expect(tab("미아").getAttribute("aria-selected")).toBe("false");
  await click(tab("미아"));
  expect(tab("미아").getAttribute("aria-selected")).toBe("true");
  expect(host.querySelectorAll(".asset-cell")).toHaveLength(2);
  expect(host.querySelector('.lib-cut-seg button.on')?.textContent).toBe("전체");
  await click(tab("CH"));
  expect(host.querySelectorAll(".assets-folder-card[data-folder-path]")).toHaveLength(2);
  await search("direct.png");
  expect(host.querySelector('[data-file-path="assets/CH/direct.png"]')).not.toBeNull();
  expect(host.querySelector(".assets-empty")).toBeNull();
  await search("face.png");
  expect(host.querySelectorAll(".assets-folder-card[data-folder-path]")).toHaveLength(1);
  expect(host.querySelector('[data-file-path]')).toBeNull();
  await search("");
  await click(host.querySelectorAll('.lib-cut-seg button')[1]);
  expect(host.querySelectorAll(".asset-cell")).toHaveLength(4);
  expect(host.querySelectorAll(".assets-folder-card[data-folder-path]")).toHaveLength(0);
  await click(host.querySelector('.lib-cut-seg button')!);
  await doubleClick(card("assets/CH/미아"));
  expect(host.querySelectorAll(".asset-cell")).toHaveLength(2);
  await backspace();
  expect(host.querySelector('.lib-cut-seg button.on')?.textContent).toBe("모음");
  act(() => root.unmount()); root = createRoot(host);
  await mount();
  expect(host.querySelectorAll(".assets-folder-card[data-folder-path]")).toHaveLength(2);
  expect(host.querySelector('.lib-cut-seg button.on')?.textContent).toBe("모음");
});

it("폴더 카드는 클릭으로 선택하고 더블클릭·Enter로 열며 미들클릭은 배경 탭을 추가한다", async () => {
  mocks.assetTree.mockResolvedValue({ children: [folder("assets", tree[0].children!.filter((node) => node.type === "dir"))] });
  await mount();
  await click(card("assets/CH"));
  expect(localStorage.getItem("ch.assets.dir")).toBe("assets");
  expect(card("assets/CH").getAttribute("aria-pressed")).toBe("true");
  expect(card("assets/CH").closest(".assets-folder-card")!.classList.contains("sel")).toBe(true);
  await middle(card("assets/BG"));
  expect(tab("BG").getAttribute("aria-selected")).toBe("false");
  expect(localStorage.getItem("ch.assets.dir")).toBe("assets");
  expect(card("assets/CH").closest(".assets-folder-card")!.classList.contains("sel")).toBe(true);
  await click(tab("assets"));
  await doubleClick(card("assets/CH"));
  expect(localStorage.getItem("ch.assets.dir")).toBe("assets/CH");
  await act(async () => card("assets/CH/매튜").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
  await settle();
  expect(localStorage.getItem("ch.assets.dir")).toBe("assets/CH/매튜");
});
// Jay 10-22: 공유 탭 컷 카드처럼 폴더 보기도 방향키로 옮겨 고르고 Enter 로 연다 — 초점이 BODY 에 있어도.
it("폴더 보기 — 방향키로 카드를 옮겨 고르고(초점도) Enter 로 들어가며 Esc 로 푼다", async () => {
  mocks.assetTree.mockResolvedValue({ children: [folder("assets", tree[0].children!.filter((node) => node.type === "dir"))] });
  localStorage.setItem("ch.assets.folderSortDir", "desc"); // 이름 내림차순 = CH, BG
  await mount();
  // 브라우저처럼 초점이 놓인 요소에 보낸다(처음엔 BODY — 초점 잃은 키)
  const key = async (init: KeyboardEventInit) => {
    await act(async () => (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })));
    await settle();
  };
  const chosen = () => [...host.querySelectorAll(".assets-folder-card.sel")].map((el) => el.getAttribute("data-folder-path"));
  expect(document.activeElement).toBe(document.body);
  await key({ key: "ArrowRight" });
  expect(chosen()).toEqual(["assets/CH"]);
  expect(document.activeElement).toBe(card("assets/CH"));
  await key({ key: "ArrowRight" });
  expect(chosen()).toEqual(["assets/BG"]);
  await key({ key: "ArrowLeft" });
  expect(chosen()).toEqual(["assets/CH"]);
  await key({ key: "Escape" });
  expect(chosen()).toEqual([]);
  await key({ key: "ArrowRight", altKey: true }); // Alt+방향키는 브라우저의 뒤로/앞으로
  expect(chosen()).toEqual([]);
  await key({ key: "ArrowRight" }); // 고른 것은 풀렸지만 초점은 CH 에 남아 있다 — 초점 카드에서 출발해 BG(Codex 검토 3 K2)
  expect(chosen()).toEqual(["assets/BG"]);
  (document.activeElement as HTMLElement).blur(); // 초점이 BODY 여도 Enter 는 고른 카드를 연다
  await key({ key: "Enter" });
  expect(localStorage.getItem("ch.assets.dir")).toBe("assets/BG");
});

it("폴더 표 보기도 같은 키 — ↓↑ 로 줄을 옮겨 고르고(초점도) Enter 로 폴더는 열고 파일은 크게 본다", async () => {
  const onEnter = vi.fn();
  const onPreview = vi.fn();
  const group = (path: string) => ({ folder: folder(path, []), files: [], category: path, folderCount: 0, imageCount: 0, videoCount: 0, audioCount: 0, children: [] });
  const direct = file("assets/x.png");
  const ref = createRef<HTMLDivElement>();
  await act(async () => root.render(<AssetFolderGrid project="P" groups={[group("assets/CH"), group("assets/BG")]} directFiles={[direct]}
    scale={1} fit="cover" layout="table" scrollRef={ref} onScroll={() => {}} onEnter={onEnter} onOpenTab={() => {}} onPreview={onPreview} />));
  const key = async (name: string) => {
    await act(async () => (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })));
  };
  const row = () => (document.activeElement as HTMLElement).getAttribute("data-folder-path") ?? (document.activeElement as HTMLElement).getAttribute("data-file-path");
  await key("ArrowDown");
  expect([row(), host.querySelector("tr.sel")?.getAttribute("data-folder-path")]).toEqual(["assets/CH", "assets/CH"]);
  await key("ArrowDown");
  await key("ArrowDown");
  expect(row()).toBe("assets/x.png");
  await key("Enter"); // 줄 자신의 Enter — 파일은 크게 보기
  expect(onPreview).toHaveBeenCalledExactlyOnceWith(direct);
  await key("ArrowUp");
  await key("Enter");
  expect(onEnter).toHaveBeenCalledExactlyOnceWith("assets/BG");
  // Codex 검토 3 K2: Tab 으로 초점을 옮긴 줄이 있으면 방향키는 그 줄에서 출발한다(이전 선택이 아니라)
  await key("ArrowUp"); // 선택 = CH
  await act(async () => host.querySelector<HTMLElement>('tr[data-file-path="assets/x.png"]')!.focus()); // Tab 으로 맨 아래 줄에
  await key("ArrowUp");
  expect(row()).toBe("assets/BG"); // 전엔 선택(CH) 기준이라 맨 위에 머물렀다
});

const backspace = async (target: EventTarget = document.body, options: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true, ...options });
  await act(async () => target.dispatchEvent(event)); await settle();
  return event;
};
const pointer = (type: string, target: Element, init: MouseEventInit = {}) => {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...init });
  Object.defineProperties(event, { pointerId: { value: 1 }, isPrimary: { value: true } });
  act(() => { target.dispatchEvent(event); });
};
const tabNames = () => Array.from(host.querySelectorAll('[role="tab"]')).map((el) => el.querySelector(".scene-tab-name")?.textContent);
const measureTabs = () => host.querySelectorAll<HTMLElement>(".scene-tab-wrap").forEach((wrap) => {
  wrap.getBoundingClientRect = () => {
    const left = Array.from(host.querySelectorAll(".scene-tab-wrap")).indexOf(wrap) * 100;
    return { left, right: left + 100, top: 0, bottom: 30, width: 100, height: 30 } as DOMRect;
  };
});

it("캔버스처럼 탭을 끌어 앞·뒤로 옮겨도 활성 탭·검색·스크롤을 보존하고 놓기 클릭은 삼킨다", async () => {
  await mount(); await middle(card("assets/CH")); await click(tab("assets"));
  await middle(card("assets/BG")); await click(tab("assets"));
  await search("a.png");
  host.querySelector<HTMLDivElement>(".assets-folder-grid")!.scrollTop = 155;
  measureTabs();
  const bg = tab("BG");
  pointer("pointerdown", bg, { clientX: 250, clientY: 15 });
  pointer("pointermove", bg, { clientX: 20, clientY: 15, buttons: 1 });
  expect(host.querySelector(".scene-drop-line")).not.toBeNull();
  await backspace(); // 끌고 있는 동안 폴더 이동 금지
  expect(localStorage.getItem("ch.assets.dir")).toBe("assets");
  pointer("pointerup", bg, { clientX: 20, clientY: 15 });
  act(() => { bg.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  expect(tabNames()).toEqual(["BG", "assets", "CH"]);
  expect(tab("assets").getAttribute("aria-selected")).toBe("true");
  expect(host.querySelector<HTMLInputElement>('input[placeholder="Search · Tag"]')!.value).toBe("a.png");
  expect(host.querySelector<HTMLDivElement>(".assets-folder-grid")!.scrollTop).toBe(155);
  await click(bg); await click(tab("assets"));
  expect(host.querySelector<HTMLInputElement>('input[placeholder="Search · Tag"]')!.value).toBe("a.png");
  expect(host.querySelector<HTMLDivElement>(".assets-folder-grid")!.scrollTop).toBe(155);
  pointer("pointerdown", bg, { clientX: 50, clientY: 15 });
  pointer("pointermove", bg, { clientX: 330, clientY: 15, buttons: 1 });
  pointer("pointerup", bg, { clientX: 330, clientY: 15 });
  expect(tabNames()).toEqual(["assets", "CH", "BG"]);
  expect(tab("assets").getAttribute("aria-selected")).toBe("true");
});

it("탭 끌기를 Esc·포인터 유실·창 이탈로 취소하면 순서를 지키고 다음 클릭은 정상 동작한다", async () => {
  await mount(); await middle(card("assets/CH")); await click(tab("assets"));
  await middle(card("assets/BG")); await click(tab("assets")); measureTabs();
  for (const reason of ["Escape", "lostpointercapture", "pointercancel", "buttons", "blur"]) {
    const bg = tab("BG");
    pointer("pointerdown", bg, { clientX: 250, clientY: 15 });
    pointer("pointermove", bg, { clientX: 20, clientY: 15, buttons: 1 });
    act(() => {
      if (reason === "Escape") document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      else if (reason === "blur") window.dispatchEvent(new Event("blur"));
      else if (reason === "buttons") pointer("pointermove", bg, { clientX: 20, buttons: 0 });
      else bg.dispatchEvent(new Event(reason, { bubbles: true }));
      // React가 다시 그리기 전의 늦은 move도 취소한 끌기를 되살리지 않는다.
      const move = new MouseEvent("pointermove", { bubbles: true, clientX: 30, buttons: 1 });
      Object.defineProperty(move, "pointerId", { value: 1 }); bg.dispatchEvent(move);
    });
    expect(host.querySelector(".scene-drop-line")).toBeNull();
    pointer("pointerup", bg, { clientX: 20 });
    act(() => { bg.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(tabNames()).toEqual(["assets", "CH", "BG"]);
    expect(tab("assets").getAttribute("aria-selected")).toBe("true");
  }
  const ch = tab("CH");
  pointer("pointerdown", ch, { clientX: 150, clientY: 15 });
  pointer("pointermove", ch, { clientX: 152, clientY: 15, buttons: 1 });
  expect(host.querySelector(".scene-drop-line")).toBeNull();
  pointer("pointerup", ch, { clientX: 152, clientY: 15 });
  await click(ch);
  expect(tab("CH").getAttribute("aria-selected")).toBe("true");
});

it("Backspace는 활성 탭만 상위 폴더로 이동하며 빈 폴더와 최상위에서도 안전하다", async () => {
  await mount();
  await middle(card("assets/BG"));
  await click(tab("assets"));
  await doubleClick(card("assets/CH"));
  await doubleClick(card("assets/CH/매튜"));
  expect((await backspace()).defaultPrevented).toBe(true);
  expect(localStorage.getItem("ch.assets.dir")).toBe("assets/CH");
  expect(tab("BG").getAttribute("aria-selected")).toBe("false");
  await backspace();
  expect(localStorage.getItem("ch.assets.dir")).toBe("assets");
  await backspace();
  expect(localStorage.getItem("ch.assets.dir")).toBe("");
  expect((await backspace()).defaultPrevented).toBe(false);
  await click(tab("BG"));
  expect(localStorage.getItem("ch.assets.dir")).toBe("assets/BG");
  mocks.assetTree.mockResolvedValue({ children: [folder("assets", [folder("assets/empty", [])])] });
  act(() => root.unmount()); root = createRoot(host);
  localStorage.setItem("ch.assets.dir", "assets/empty");
  await mount();
  expect(host.querySelectorAll(".asset-cell")).toHaveLength(0);
  await backspace();
  expect(localStorage.getItem("ch.assets.dir")).toBe("assets");
});

it("입력·조합·보조키·길게 누름·모달·이미 처리한 키는 폴더 이동으로 가져오지 않는다", async () => {
  await mount(); await doubleClick(card("assets/CH"));
  await search("a.png");
  expect((await backspace(host.querySelector('input[placeholder="Search · Tag"]')!)).defaultPrevented).toBe(false);
  for (const tag of ["textarea", "select", "div"]) {
    const input = document.createElement(tag);
    if (tag === "div") Object.defineProperty(input, "isContentEditable", { value: true });
    host.append(input);
    expect((await backspace(input)).defaultPrevented).toBe(false);
    input.remove();
  }
  for (const option of ["ctrlKey", "metaKey", "altKey", "shiftKey", "repeat", "isComposing"]) {
    await backspace(document.body, { [option]: true });
  }
  const layer = {};
  openLayer(layer, 1);
  try { await backspace(); } finally { closeLayer(layer); }
  const handled = (event: Event) => event.preventDefault();
  document.body.addEventListener("keydown", handled, { once: true });
  await backspace();
  expect(localStorage.getItem("ch.assets.dir")).toBe("assets/CH");
  expect(host.querySelector<HTMLInputElement>('input[placeholder="Search · Tag"]')!.value).toBe("a.png");
  await backspace();
  expect(localStorage.getItem("ch.assets.dir")).toBe("assets");
});

it("Backspace 이동도 보내지 않은 코멘트를 버릴지 확인하고 취소하면 그대로 남긴다", async () => {
  await mount(); await doubleClick(card("assets/CH")); await doubleClick(card("assets/CH/매튜"));
  await click(host.querySelector('.asset-cell button[title^="코멘트"]')!);
  const input = host.querySelector<HTMLInputElement>('input[name="c"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "작성 중");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const confirm = vi.spyOn(dialogs, "askConfirm").mockResolvedValue(false);
  try {
    await backspace(input);
    expect(confirm).not.toHaveBeenCalled();
    input.blur();
    await backspace();
    expect(confirm).toHaveBeenCalledOnce();
    expect(localStorage.getItem("ch.assets.dir")).toBe("assets/CH/매튜");
    expect(input.value).toBe("작성 중");
    confirm.mockResolvedValue(true);
    await backspace();
    expect(localStorage.getItem("ch.assets.dir")).toBe("assets/CH");
    expect(host.querySelector('input[name="c"]')).toBeNull();
  } finally { confirm.mockRestore(); }
});

it("연결이 풀린 프로젝트에서 저절로 옮기기 전에 물을 때도 '버리고 이동'이 듣는다 — 목록이 새로 와 탭 번호가 바뀌어도", async () => {
  const progress = await import("../src/lib/progressSocket");
  const received: ((message: never) => void)[] = [];
  const socket = vi.spyOn(progress, "connectProgress").mockImplementation(((receive: never) => { received.push(receive); return () => {}; }) as never);
  let reply!: (leave: boolean) => void;
  const confirm = vi.spyOn(dialogs, "askConfirm").mockImplementation(() => new Promise((done) => { reply = done; }));
  mocks.assetProjects.mockResolvedValue({ projects: ["P"], linked: ["P"], default: "P" });
  try {
    await mount(); await doubleClick(card("assets/CH")); await doubleClick(card("assets/CH/매튜"));
    await click(host.querySelector('.asset-cell button[title^="코멘트"]')!);
    const input = host.querySelector<HTMLInputElement>('input[name="c"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "작성 중");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    mocks.assetProjects.mockResolvedValue({ projects: ["Q"], linked: [], default: "Q" });
    await act(async () => {
      received.forEach((receive) => receive({ type: "assets_changed" } as never));
      await new Promise((done) => setTimeout(done, 250)); // 알림은 160ms 모아 처리한다
    });
    await settle();
    expect(confirm).toHaveBeenCalledOnce();
    await act(async () => reply(true)); await settle();
    expect(localStorage.getItem("ch.assets.project")).toBe("Q");
    expect(host.querySelector('input[name="c"]')).toBeNull();
  } finally { confirm.mockRestore(); socket.mockRestore(); }
});

const chosenFolders = () => [...host.querySelectorAll(".assets-folder-card.sel")].map((el) => el.getAttribute("data-folder-path"));

it("Backspace 로 돌아오면 들어갔던 폴더 카드가 골라져 보이고 키가 거기서 이어진다 — 들어갈 때는 고르지 않는다(Jay 2026-10-30)", async () => {
  const revealed: (string | null)[] = [];
  Element.prototype.scrollIntoView = function (this: Element) { revealed.push(this.getAttribute("data-folder-path")); };
  try {
    await mount();
    await doubleClick(card("assets/CH"));
    expect(chosenFolders()).toEqual([]);
    await doubleClick(card("assets/CH/매튜"));
    await backspace();
    expect(chosenFolders()).toEqual(["assets/CH/매튜"]);
    expect(revealed).toEqual(["assets/CH/매튜"]);
    await backspace();
    expect(chosenFolders()).toEqual(["assets/CH"]);
    await act(async () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))); await settle();
    expect(localStorage.getItem("ch.assets.dir")).toBe("assets/CH");
    expect(chosenFolders()).toEqual([]);
  } finally { delete (Element.prototype as Partial<Element>).scrollIntoView; }
});

it("취소한 Backspace 는 표식을 남기지 않고, 트리로 위 폴더에 온 것은 고르지 않는다", async () => {
  await mount(); await doubleClick(card("assets/CH")); await doubleClick(card("assets/CH/매튜"));
  await click(host.querySelector('.asset-cell button[title^="코멘트"]')!);
  const input = host.querySelector<HTMLInputElement>('input[name="c"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "작성 중");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  input.blur();
  const confirm = vi.spyOn(dialogs, "askConfirm").mockResolvedValue(false);
  try {
    await backspace();
    expect(localStorage.getItem("ch.assets.dir")).toBe("assets/CH/매튜");
    confirm.mockResolvedValue(true);
    await click(Array.from(host.querySelectorAll(".folder-tree-row")).find((el) => el.getAttribute("title")?.startsWith("assets/CH"))!);
    expect(localStorage.getItem("ch.assets.dir")).toBe("assets/CH");
    expect(chosenFolders()).toEqual([]);
  } finally { confirm.mockRestore(); }
});

// ── I(안으로)·U(밖으로)·우클릭 폴더 창(Jay 12-04 시안 ⑱ 추천 기본값) ──
const inOut = async (key: "i" | "u", target: EventTarget = document.body) => {
  const event = new KeyboardEvent("keydown", { key, code: key === "i" ? "KeyI" : "KeyU", bubbles: true, cancelable: true });
  await act(async () => target.dispatchEvent(event)); await settle();
  return event;
};
const cellName = (el: Element) => el.querySelector<HTMLElement>(".asset-media")?.title.split("\n")[0]; // '전체'는 둘째 줄에 폴더 이름표
const fileCell = (name: string) => [...host.querySelectorAll<HTMLElement>(".asset-cell")].find((el) => cellName(el) === name)!;
const pickedFiles = () => [...host.querySelectorAll<HTMLElement>(".asset-cell.selected")].map(cellName);
const pickFile = async (name: string) => {
  await act(async () => {
    fileCell(name).dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, clientX: 5, clientY: 5 }));
    window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0, clientX: 5, clientY: 5 }));
  }); await settle();
};
const showAll = () => click(host.querySelectorAll(".lib-cut-seg button")[1]); // [전체]
const peek = () => document.querySelector<HTMLElement>(".assets-folder-peek");

it("I·U — 폴더 보기에서 고른 폴더 카드 안으로 한 단계씩, U 는 직전 폴더로 나와 나온 카드를 고른다 · 맨 위 assets 에서 U 는 아무 일 없다", async () => {
  Element.prototype.scrollIntoView = () => {};
  try {
    await mount();
    expect((await inOut("i")).defaultPrevented).toBe(false); // 고른 카드가 없다
    await click(card("assets/CH"));
    expect((await inOut("i")).defaultPrevented).toBe(true);
    expect(localStorage.getItem("ch.assets.dir")).toBe("assets/CH");
    await click(card("assets/CH/매튜"));
    await inOut("i");
    expect(localStorage.getItem("ch.assets.dir")).toBe("assets/CH/매튜");
    expect((await inOut("u")).defaultPrevented).toBe(true);
    expect(localStorage.getItem("ch.assets.dir")).toBe("assets/CH");
    expect(chosenFolders()).toEqual(["assets/CH/매튜"]);
    await inOut("u");
    expect(localStorage.getItem("ch.assets.dir")).toBe("assets");
    expect(chosenFolders()).toEqual(["assets/CH"]);
    expect((await inOut("u")).defaultPrevented).toBe(false); // 어셋의 가장 바깥 = assets
    expect(localStorage.getItem("ch.assets.dir")).toBe("assets");
    expect((await inOut("i", host.querySelector('input[placeholder="Search · Tag"]')!)).defaultPrevented).toBe(false); // 글 쓰는 칸은 글자
  } finally { delete (Element.prototype as Partial<Element>).scrollIntoView; }
});

it("I·U·Backspace — 키 이벤트 안에서 화면이 곧바로 그려져도(실제 브라우저) 온 길과 나온 카드를 잃지 않는다", async () => {
  Element.prototype.scrollIntoView = () => {};
  // 브라우저는 처리기가 끝나자마자 window.event 를 쥔 채 마이크로태스크를 돌린다 — React 가 이동을 급한 갱신으로 보고 그 안에서 그린다. act 는 그리기를 뒤로 미뤄 이 순서를 못 본다.
  const key = async (name: "i" | "u" | "Backspace") => {
    const event = new KeyboardEvent("keydown", { key: name, code: name === "Backspace" ? name : `Key${name.toUpperCase()}`, bubbles: true, cancelable: true });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
    Object.defineProperty(window, "event", { configurable: true, value: event });
    document.body.dispatchEvent(event);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    Reflect.deleteProperty(window, "event");
    await new Promise((resolve) => setTimeout(resolve, 30));
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    await settle();
  };
  const dir = () => localStorage.getItem("ch.assets.dir");
  try {
    await mount();
    await showAll(); // assets 의 '전체' — 두 층 아래 파일로 건너뛴다
    await pickFile("b.png");
    await key("i");
    expect(dir()).toBe("assets/CH/매튜");
    expect(pickedFiles()).toEqual(["b.png"]);
    await key("u");
    expect(dir()).toBe("assets"); // 위 폴더(CH)가 아니라 떠난 자리
    expect(pickedFiles()).toEqual(["b.png"]);
    await click(host.querySelectorAll(".lib-cut-seg button")[0]); // [모음]
    await doubleClick(card("assets/CH"));
    await key("Backspace");
    expect(dir()).toBe("assets");
    expect(chosenFolders()).toEqual(["assets/CH"]);
  } finally { Reflect.deleteProperty(window, "event"); delete (Element.prototype as Partial<Element>).scrollIntoView; }
});

it("I·U — '전체'에서 고른 파일이 하위 폴더 것이면 I 로 그 폴더로 가서 그 파일을 고르고(그 안의 I 는 아무 일 없음), U 로 돌아오면 다시 고른다", async () => {
  Element.prototype.scrollIntoView = () => {};
  try {
    await mount();
    await doubleClick(card("assets/CH"));
    await showAll();
    expect(host.querySelectorAll(".asset-cell")).toHaveLength(3);
    await pickFile("b.png");
    expect((await inOut("i")).defaultPrevented).toBe(true);
    expect(localStorage.getItem("ch.assets.dir")).toBe("assets/CH/매튜");
    expect(pickedFiles()).toEqual(["b.png"]);
    expect((await inOut("i")).defaultPrevented).toBe(false); // 맨 안쪽
    expect((await inOut("u")).defaultPrevented).toBe(true);
    expect(localStorage.getItem("ch.assets.dir")).toBe("assets/CH");
    expect(pickedFiles()).toEqual(["b.png"]);
  } finally { delete (Element.prototype as Partial<Element>).scrollIntoView; }
});

it("I·U — I 로 온 폴더를 다른 길(Backspace·카드 두 번 클릭)로 떠났다 다시 와도 U 는 옛 출발지가 아니라 위 폴더다(Codex 묶음 리뷰 10 [2])", async () => {
  Element.prototype.scrollIntoView = () => {};
  try {
    await mount();
    await showAll(); // assets 의 '전체'
    await pickFile("b.png");
    await inOut("i");
    expect(localStorage.getItem("ch.assets.dir")).toBe("assets/CH/매튜");
    await backspace(); // 다른 길로 떠남
    await click(host.querySelectorAll(".lib-cut-seg button")[0]); // [모음] — 폴더 카드로
    await doubleClick(card("assets/CH/매튜")); // 다른 길로 다시 옴
    expect(localStorage.getItem("ch.assets.dir")).toBe("assets/CH/매튜");
    await inOut("u");
    expect(localStorage.getItem("ch.assets.dir")).toBe("assets/CH"); // 옛 출발지(assets)로 건너뛰지 않는다
  } finally { delete (Element.prototype as Partial<Element>).scrollIntoView; }
});

it("우클릭 — 폴더 카드 = 그 폴더 아래 파일 전부의 폴더 창(뒤 화면은 막히고 Esc 로 닫는다), 파일(더 들어갈 곳 없음) = 메뉴(Jay 12-14)", async () => {
  Element.prototype.scrollIntoView = () => {};
  try {
    await mount();
    await act(async () => card("assets/CH").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }))); await settle();
    expect(peek()?.querySelector(".folder-peek-title")?.textContent).toBe("CH");
    expect([...peek()!.querySelectorAll("[data-file-path]")].map((el) => el.getAttribute("data-file-path")).sort())
      .toEqual(["assets/CH/매튜/a.png", "assets/CH/매튜/b.png", "assets/CH/미아/c.png"]);
    expect(peek()!.querySelector(".asset-here")).toBeNull();
    expect(host.querySelector(".assets-view")!.hasAttribute("inert")).toBe(true);
    expect((await backspace()).defaultPrevented).toBe(false); // 창이 떠 있는 동안 뒤 화면은 폴더를 옮기지 않는다
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))); await settle();
    expect(peek()).toBeNull();
    expect(localStorage.getItem("ch.assets.dir")).toBe("assets");

    // 폴더 창 안 카드도 맨 안쪽 → 메뉴. 메뉴의 Esc 는 메뉴만 닫고 창은 남는다
    await act(async () => card("assets/CH").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }))); await settle();
    await act(async () => peek()!.querySelector('[data-file-path="assets/CH/미아/c.png"]')!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }))); await settle();
    expect(document.querySelector(".card-menu")).not.toBeNull();
    expect(document.querySelector(".card-menu .folder-ctx-name")).toBeNull(); // 제목 줄(파일 이름) 없이 폭 고정(Jay 12-15 시안 cardmenu_v1)
    await act(async () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))); await settle();
    expect(document.querySelector(".card-menu")).toBeNull();
    expect(peek()).not.toBeNull();
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))); await settle();
    expect(peek()).toBeNull();

    await doubleClick(card("assets/CH"));
    await showAll();
    await act(async () => fileCell("c.png").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 30 }))); await settle();
    expect(peek()).toBeNull(); // 파일은 더 들어갈 곳이 없다 — 폴더 창 대신 메뉴
    expect(host.querySelector(".assets-view")!.hasAttribute("inert")).toBe(false);
    expect([...document.querySelectorAll(".card-menu [data-menu]")].map((el) => el.getAttribute("data-menu")))
      .toEqual(["preview", "info", "copy", "reveal", "download"]); // 보내기 함수를 안 받은 화면 = 다빈치 줄 없음
    await act(async () => document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))); await settle(); // 바깥 누름
    expect(document.querySelector(".card-menu")).toBeNull();

    const typing = document.createElement("input"); // 셀 안 글 쓰는 칸(태그·코멘트)의 우클릭 = 기본 메뉴(붙여넣기) 그대로(Codex 묶음 리뷰 10 [5])
    fileCell("c.png").append(typing);
    const menu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    await act(async () => typing.dispatchEvent(menu)); await settle();
    expect(menu.defaultPrevented).toBe(false);
    expect(document.querySelector(".card-menu")).toBeNull();
    typing.remove();
  } finally { delete (Element.prototype as Partial<Element>).scrollIntoView; }
});

it("파일 메뉴의 ◆ 다빈치로 보내기 — 받은 보내기 함수를 (프로젝트, 파일 경로들)로 부른다(Jay 12-14)", async () => {
  Element.prototype.scrollIntoView = () => {};
  try {
    const send = vi.fn();
    await act(async () => root.render(<AssetsView onInfo={() => {}} onPreview={() => {}} onResolveAssets={send} />)); await settle();
    await act(async () => card("assets/CH").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }))); await settle();
    await act(async () => peek()!.querySelector('[data-file-path="assets/CH/미아/c.png"]')!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }))); await settle();
    const rows = [...document.querySelectorAll<HTMLElement>(".card-menu [data-menu]")];
    expect(rows.map((el) => el.getAttribute("data-menu"))).toEqual(["preview", "info", "copy", "reveal", "download", "resolve"]);
    expect(rows.at(-1)!.classList.contains("card-menu-resolve")).toBe(true);
    await act(async () => rows.at(-1)!.click()); await settle();
    expect(send).toHaveBeenCalledExactlyOnceWith("P", ["assets/CH/미아/c.png"]);
    expect(document.querySelector(".card-menu")).toBeNull();
  } finally { delete (Element.prototype as Partial<Element>).scrollIntoView; }
});

it("직계 폴더에 하위 파일을 모으되 경로 경계·직접 파일·필터 결과를 보존한다", () => {
  const mixedTree = [folder("assets", [...tree[0].children!, file("assets/direct.png")]), tree[1]];
  const grouped = assetFolderGroups(mixedTree, "assets", flattenFiles(mixedTree), "P");
  expect(grouped.groups.map((g) => [g.folder.name, g.files.length])).toEqual([["CH", 3], ["BG", 1]]);
  expect(grouped.hasDirectFiles).toBe(true);
  expect(grouped.directFiles.map((f) => f.path)).toEqual(["assets/direct.png"]);
  const filtered = assetFolderGroups(tree, "assets/CH", [file("assets/CH/매튜/b.png")], "P");
  expect(filtered.groups.map((g) => g.files.map((f) => f.name))).toEqual([["b.png"], []]);
});

it("assets → CH는 폴더 카드, 말단은 파일, 전체 버튼은 하위 파일까지 표시한다", async () => {
  await mount();
  expect(host.querySelectorAll(".assets-folder-card")).toHaveLength(2);
  expect(host.querySelector(".assets-folder-outside")).toBeNull();
  await doubleClick(card("assets/CH"));
  expect(host.querySelectorAll(".assets-folder-card")).toHaveLength(2);
  await doubleClick(card("assets/CH/매튜"));
  expect(host.querySelectorAll(".asset-cell")).toHaveLength(2);
  const ch = Array.from(host.querySelectorAll(".folder-tree-row")).find((el) => el.getAttribute("title")?.startsWith("assets/CH"))!;
  await click(ch);
  const all = host.querySelectorAll('.lib-cut-seg button')[1];
  await click(all);
  expect(host.querySelectorAll(".asset-cell")).toHaveLength(3);
  expect(host.querySelectorAll(".assets-folder-card")).toHaveLength(0);
});

// 어셋 Masonry(Jay 2026-10-30) — 파일 격자의 보기 창 Layout 에 Masonry · 칸 = 줄 높이 × 그림 비율 · 썸네일이 뜨면 잰 비율로 다시 짬.
//  폴더 카드 보기 창에는 Masonry 가 없다. 줄 계산은 tests/assetMasonry.test.tsx
it("파일 격자 보기 창의 Masonry — 칸이 비율대로 · 썸네일이 뜨면 다시 짬 · 폴더 카드 보기에는 없다", async () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(400);
  // 브라우저처럼 나중에 부른다 — 바로 부르면 화면 코드의 frame 이 1 로 남아 두 번째 썸네일부터 다시 짜지 않는다
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { queueMicrotask(() => cb(0)); return 1; });
  await mount();
  expect(await readView(() => [...host.querySelectorAll(".vp-pop .vp-item")].map((el) => el.textContent).slice(0, 2))).toEqual(["Square", "List"]); // 폴더 카드 보기
  await doubleClick(card("assets/CH"));
  await doubleClick(card("assets/CH/매튜")); // 파일 둘(a.png · b.png)
  await pressView("Masonry");
  const cells = () => [...host.querySelectorAll<HTMLElement>(".asset-vrow-masonry .asset-cell")].map((cell) => [cell.style.width, cell.style.height]);
  expect(cells()).toEqual([["170px", "170px"], ["170px", "170px"]]); // 재기 전 = 정사각(1) · 둘이 340+4 < 400 — 끝난 줄은 목표 높이
  expect(host.querySelector(".asset-cell")!.classList.contains("masonry")).toBe(true);
  // a.png 썸네일이 2:1 로 떴다 — 2×170 + 170 + 4 ≥ 400 → 꽉 찬 줄로 다시 짠다
  const img = host.querySelector<HTMLImageElement>('.asset-cell[data-idx="0"] img')!;
  Object.defineProperties(img, { naturalWidth: { value: 400, configurable: true }, naturalHeight: { value: 200 } });
  await act(async () => { img.dispatchEvent(new Event("load")); });
  await settle();
  const h = 396 / 3;
  expect(cells()).toEqual([[`${h * 2}px`, `${h}px`], [`${h}px`, `${h}px`]]);
  // b.png 가 1:4 로 떴다(Jay 12-10 안 B) — 칸은 9:16 까지만, 그 칸만 전체 보기 · Square 로 바꾸면 보기 설정(Fill)대로
  const imgB = host.querySelector<HTMLImageElement>('.asset-cell[data-idx="1"] img')!;
  Object.defineProperties(imgB, { naturalWidth: { value: 100 }, naturalHeight: { value: 400 } });
  await act(async () => { imgB.dispatchEvent(new Event("load")); });
  await settle();
  const h4 = 396 / (2 + 9 / 16);
  expect(cells()).toEqual([[`${2 * h4}px`, `${h4}px`], [`${(9 / 16) * h4}px`, `${h4}px`]]);
  const fits = () => [...host.querySelectorAll(".asset-cell")].map((cell) => cell.querySelector<HTMLImageElement>("img")?.style.objectFit);
  expect(fits()).toEqual(["cover", "contain"]);
  // a.png 가 다시 8:1(1600×200)로 떴다(Codex 12-10) — 칸 비율은 4 로 묶여 혼자 줄 폭(400)을 넘고, 400 ÷ 4 = 100px 로 낮아질 줄을 105px 로,
  //  칸은 줄 폭까지 · 그 칸도 전체 보기(4 보다 넓은 그림도 이 줄에선 잘리지 않는다)
  Object.defineProperties(img, { naturalWidth: { value: 1600 } });
  await act(async () => { img.dispatchEvent(new Event("load")); });
  await settle();
  expect(cells()).toEqual([["400px", "105px"], [`${(9 / 16) * 170}px`, "170px"]]);
  expect(fits()).toEqual(["contain", "contain"]);
  await pressView("Square");
  expect(fits()).toEqual(["cover", "cover"]);
  vi.restoreAllMocks();
});

it("미들클릭은 새 탭만 추가하며 현재 검색·보기·스크롤과 기존 배경 탭을 보존한다", async () => {
  await mount();
  await doubleClick(card("assets/CH"));
  await search("a.png");
  const grid = host.querySelector<HTMLDivElement>(".assets-folder-grid")!;
  grid.scrollTop = 155;
  const row = Array.from(host.querySelectorAll(".folder-tree-row")).find((el) => el.getAttribute("title")?.startsWith("assets/BG"))!;
  await middle(row);
  expect(tab("CH").getAttribute("aria-selected")).toBe("true");
  expect(tab("BG").getAttribute("aria-selected")).toBe("false");
  await middle(row);
  expect(host.querySelectorAll('[role="tab"]')).toHaveLength(2);
  expect(host.querySelector<HTMLInputElement>('[placeholder="Search · Tag"]')!.value).toBe("a.png");
  expect(host.querySelector(".assets-folder-grid")).toBe(grid);
  expect(grid.scrollTop).toBe(155);
  await click(tab("BG"));
  expect(host.querySelector<HTMLInputElement>('[placeholder="Search · Tag"]')!.value).toBe("a.png"); // 검색어는 탭마다가 아니라 한 값(Jay 12-04)
  expect(host.querySelectorAll(".asset-cell")).toHaveLength(0);
  await click(host.querySelectorAll('.lib-cut-seg button')[1]);
  await click(tab("CH"));
  expect(host.querySelector<HTMLInputElement>('[placeholder="Search · Tag"]')!.value).toBe("a.png");
  expect(host.querySelector<HTMLDivElement>(".assets-folder-grid")!.scrollTop).toBe(155);
  expect(host.querySelector('.lib-cut-seg button.on')?.textContent).toBe("모음");
  const existing = Array.from(host.querySelectorAll(".folder-tree-row")).find((el) => el.getAttribute("title")?.startsWith("assets/BG"))!;
  await middle(existing);
  expect(host.querySelectorAll('[role="tab"]')).toHaveLength(2);
  expect(tab("CH").getAttribute("aria-selected")).toBe("true");
  expect(tab("BG").getAttribute("aria-selected")).toBe("false");
  expect(host.querySelector('.lib-cut-seg button.on')?.textContent).toBe("모음");
  await click(tab("BG"));
  expect(host.querySelector('.lib-cut-seg button.on')?.textContent).toBe("전체");
  await click(host.querySelector('[aria-label="BG 탭 닫기"]')!);
  expect(host.querySelectorAll('[role="tab"]')).toHaveLength(1);
  await click(tab("CH"));
  expect(host.querySelector<HTMLInputElement>('[placeholder="Search · Tag"]')!.value).toBe("a.png");
  expect(host.querySelector<HTMLDivElement>(".assets-folder-grid")!.scrollTop).toBe(155);
  const lastClose = host.querySelector<HTMLButtonElement>(".scene-del")!;
  expect(lastClose.disabled).toBe(true);
  await click(lastClose);
  expect(host.querySelectorAll('[role="tab"]')).toHaveLength(1);
  expect(tab("CH").getAttribute("aria-selected")).toBe("true");
});

it("저장하지 않은 코멘트로 이동을 취소하면 활성 탭도 닫기 상태도 유지하며 범위 변경 시 탭을 비운다", async () => {
  let state: AssetFolderViewState = { dir: "assets", query: "", typeFilter: null, activeColors: new Set(), activeTags: new Set(),
    sourceOnly: false, commentOnly: false, grayOn: false, sortField: "name", sortDir: "asc", scale: 1,
    fit: "cover", layout: "grid", groupByDate: false, folderMode: true, scrollTop: 0 };
  let tabs!: ReturnType<typeof useAssetFolderTabs>;
  const leave = vi.fn(() => true), apply = vi.fn((view: AssetFolderViewState) => { state = view; });
  function Harness({ scope }: { scope: string }) {
    tabs = useAssetFolderTabs({ scope, read: () => state, apply, canLeave: leave }); return null;
  }
  act(() => root.render(<Harness scope="P" />));
  const original = tabs.active;
  act(() => tabs.open("assets/BG"));
  const second = tabs.tabs.find((tab) => tab.view.dir === "assets/BG")!.id;
  expect(second).not.toBe(original);
  await act(async () => { await tabs.select(original); });
  apply.mockClear(); leave.mockReturnValue(false);
  act(() => tabs.open("assets/CH"));
  act(() => tabs.open("assets/BG"));
  await act(async () => { await tabs.select(second); });
  await act(async () => { await tabs.close(original); });
  expect(tabs.active).toBe(original); expect(tabs.tabs).toHaveLength(3); expect(apply).not.toHaveBeenCalled();
  leave.mockReturnValue(true);
  await act(async () => { await tabs.close(original); });
  expect(tabs.active).toBe(second); expect(apply).toHaveBeenCalledOnce();
  state = { ...state, dir: "other" };
  act(() => root.render(<Harness scope="Q" />));
  expect(tabs.tabs.map((t) => t.view.dir)).toEqual(["other"]);
});

it("새 탭에서 보던 폴더·모드·스크롤은 창을 다시 열어도 복원된다", async () => {
  await mount();
  await middle(card("assets/CH"));
  expect(tab("CH").getAttribute("aria-selected")).toBe("false");
  await click(tab("CH"));
  expect(tab("CH").getAttribute("aria-selected")).toBe("true");
  await click(host.querySelectorAll('.lib-cut-seg button')[1]);
  const grid = host.querySelector<HTMLDivElement>(".assets-virtual")!;
  grid.scrollTop = 120;
  await act(async () => {
    grid.dispatchEvent(new Event("scroll", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 180));
  });
  act(() => root.unmount()); root = createRoot(host);
  await mount();
  expect(host.querySelectorAll('[role="tab"]')).toHaveLength(1);
  expect(tab("CH").getAttribute("aria-selected")).toBe("true");
  expect(host.querySelector('.lib-cut-seg button.on')?.textContent).toBe("전체");
  expect(host.querySelector<HTMLDivElement>(".assets-virtual")!.scrollTop).toBe(120);
});


it("폴더 이름표는 선택 폴더 아래 경로만 표시하고 Windows 구분자·비슷한 경로를 구분한다", () => {
  expect(assetFolderLabel("assets/CH/미아/facial/v01/a.png", "assets/CH/미아")).toBe("facial / v01");
  expect(assetFolderLabel("assets/CH/미아/a.png", "assets/CH/미아")).toBe("");
  expect(assetFolderLabel("assets2/a.png", "assets")).toBe("");
  expect(assetFolderLabel("a.png", "")).toBe("");
  expect(assetFolderLabel("assets/CH/미아/a.png", "")).toBe("assets / CH / 미아");
  expect(assetFolderLabel("assets\\CH\\미아\\facial\\v01\\a.png", "assets\\CH\\미아\\")).toBe("facial / v01");
});

it("전체 보기에서 하위 폴더 이름표가 상시 보이고 폴더 이동·목록 보기에도 범위가 맞는다", async () => {
  mocks.assetTree.mockResolvedValue({ children: [folder("assets", [folder("assets/CH", [folder("assets/CH/미아", [
    file("assets/CH/미아/direct.png"), folder("assets/CH/미아/facial", [folder("assets/CH/미아/facial/v01", [file("assets/CH/미아/facial/v01/face.png")])]),
  ])])])] });
  localStorage.setItem("ch.assets.dir", "assets/CH/미아");
  await mount();
  await click(host.querySelectorAll('.lib-cut-seg button')[1]);
  const labels = () => Array.from(host.querySelectorAll(".asset-media > .card-bottom .card-folder.static")).map((el) => el.textContent);
  expect(labels()).toEqual(["facial / v01"]);
  const image = host.querySelector('img[alt="face.png"]')!;
  expect(image.closest(".asset-media")!.getAttribute("title")).toContain("facial / v01");
  act(() => { image.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, clientX: 5, clientY: 5 })); window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 })); });
  await click(image); // 이름표를 겹쳐도 기존 파일 선택 동작을 유지한다
  expect(image.closest(".asset-cell")!.classList.contains("selected")).toBe(true);
  await backspace();
  expect(labels()).toEqual(["미아", "미아 / facial / v01"]);
  await pressList();
  expect(host.querySelectorAll(".asset-cell.list")).toHaveLength(2);
  expect(labels()).toEqual(["미아", "미아 / facial / v01"]);
});

it.each(["grid", "list"] as const)("어셋 %s 카드의 표지·제목·정보·빈 영역 미들클릭은 같은 폴더 탭을 한 번만 연다", async (layout) => {
  const onOpenTab = vi.fn(), onEnter = vi.fn(), onPreview = vi.fn();
  const grouped = assetFolderGroups(tree, "assets", flattenFiles(tree), "P");
  await act(async () => root.render(<AssetFolderGrid project="P" {...grouped} scale={1} fit="cover" layout={layout}
    scrollRef={null} onScroll={() => {}} onEnter={onEnter} onOpenTab={onOpenTab} onPreview={onPreview} />));
  const article = host.querySelector('[data-folder-path="assets/CH"]')!;
  const targets = [article, article.querySelector(".ep-cover")!, article.querySelector(".ep-num")!, article.querySelector(".ep-strip")!];
  if (layout === "list") targets.push(article.querySelector(".assets-folder-info strong")!, article.querySelector(".assets-folder-info > span")!);
  for (const target of targets) {
    onOpenTab.mockClear();
    const down = new MouseEvent("mousedown", { button: 1, bubbles: true, cancelable: true });
    const auxiliary = new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true });
    await act(async () => { target.dispatchEvent(down); target.dispatchEvent(auxiliary); });
    expect(down.defaultPrevented).toBe(true);
    expect(auxiliary.defaultPrevented).toBe(true);
    expect(onOpenTab).toHaveBeenCalledExactlyOnceWith("assets/CH");
    expect(article.querySelector(".ep-cover")?.getAttribute("aria-pressed")).toBe("false");
  }
  onOpenTab.mockClear();
  await act(async () => article.dispatchEvent(new MouseEvent("auxclick", { button: 2, bubbles: true })));
  expect(onOpenTab).not.toHaveBeenCalled();
  expect(onEnter).not.toHaveBeenCalled();
  expect(onPreview).not.toHaveBeenCalled();
});

it("카드 전체 미들클릭을 지원해도 작은 폴더·파일·더보기·원본 경로 버튼의 동작은 섞이지 않는다", async () => {
  const nested = [folder("assets", [folder("assets/CH", Array.from({ length: 6 }, (_, i) =>
    folder(`assets/CH/c${i}`, [file(`assets/CH/c${i}/a.png`)]))), folder("assets/BG", [file("assets/BG/a.png")]), file("assets/direct.png")])];
  const grouped = assetFolderGroups(nested, "assets", flattenFiles(nested), "P");
  const onOpenTab = vi.fn(), onEnter = vi.fn(), onPreview = vi.fn();
  await act(async () => root.render(<AssetFolderGrid project="P" {...grouped} scale={1} fit="cover" layout="list"
    scrollRef={null} onScroll={() => {}} onEnter={onEnter} onOpenTab={onOpenTab} onPreview={onPreview} />));
  const child = host.querySelector('[data-folder-path="assets/CH"] .ep-cut:not(.more)')!;
  await middle(child.querySelector("img")!);
  expect(onOpenTab).toHaveBeenCalledExactlyOnceWith("assets/CH/c0");
  onOpenTab.mockClear();
  const preview = host.querySelector('[data-folder-path="assets/BG"] .ep-cut')!;
  const more = host.querySelector('[data-folder-path="assets/CH"] .ep-cut.more')!;
  const path = host.querySelector('[data-folder-path="assets/BG"] .assets-source-path')!;
  const direct = host.querySelector('[data-file-path="assets/direct.png"] .ep-cover')!;
  await middle(preview); await middle(more); await middle(path); await middle(direct);
  expect(onOpenTab).not.toHaveBeenCalled();
  expect(onEnter).not.toHaveBeenCalled();
  expect(onPreview).not.toHaveBeenCalled();
  expect(mocks.revealAsset).not.toHaveBeenCalled();
  await click(child); await click(more); await click(preview); await click(path); await click(direct);
  expect(onEnter.mock.calls.map(([value]) => value)).toEqual(["assets/CH/c0", "assets/CH"]);
  expect(onPreview.mock.calls.map(([value]) => value.path)).toEqual(["assets/BG/a.png", "assets/direct.png"]);
  expect(mocks.revealAsset).toHaveBeenCalledExactlyOnceWith("P", "assets/BG");
  expect(onOpenTab).not.toHaveBeenCalled();
});

// Jay 2026-10-26 — S 를 누르면 프로젝트 맨 위('뻘뻘뻘')로 갔다. 보던 폴더에 머물고, 기본 자리는 assets 폴더, 맨 위는 일부러 갔을 때만.
const sourceButton = () => host.querySelector('button[title="소스로 등록된 것만 보기"]')!;
const dirNow = () => localStorage.getItem("ch.assets.dir");

it("S(소스만 보기)를 켜고 꺼도 보던 폴더에 머문다", async () => {
  localStorage.setItem("ch.assets.dir", "assets/CH");
  await mount();
  await click(sourceButton());
  expect(sourceButton().classList.contains("on")).toBe(true);
  expect(dirNow()).toBe("assets/CH");
  await click(sourceButton());
  expect(dirNow()).toBe("assets/CH");
});

it("기억한 폴더 없이 열면 맨 위의 assets 폴더를 연다 — 프로젝트 맨 위는 트리 머리를 눌렀을 때만, 누르면 그대로 머문다", async () => {
  localStorage.removeItem("ch.assets.dir");
  await mount();
  expect(dirNow()).toBe("assets");
  expect(card("assets/CH")).toBeTruthy();
  await click(host.querySelector(".assets-root-row")!);
  expect(dirNow()).toBe("");
  expect(card("assets")).toBeTruthy(); // 맨 위 = assets·assets2 카드
  await click(sourceButton());
  expect(dirNow()).toBe(""); // 일부러 간 맨 위도 S 에 흔들리지 않는다
});

it("맨 윗줄은 메인 프로젝트 줄과 같다 — 마크·이름·개수, 마크 색은 프로젝트 id 로, 맨 위를 볼 때만 보기 파랑(Jay 2026-11-02)", async () => {
  localStorage.removeItem("ch.assets.dir");
  mocks.assetProjects.mockResolvedValue({ projects: ["P"], linked: ["P"], default: "P" });
  await mount();
  const head = host.querySelector<HTMLElement>(".assets-root-row")!;
  const mark = head.querySelector<HTMLElement>(".ws-mark-box")!;
  expect(mark.style.getPropertyValue("--ws-h")).toBe(String(workspaceMarkHue("pm-1")));
  expect(head.querySelector(".proj-name")?.textContent).toBe("P");
  expect(head.querySelector(".proj-count")?.textContent).toBe("5"); // 트리의 파일 전부
  expect(head.classList.contains("state")).toBe(false);
  expect(head.querySelector(".side-mark")).toBeNull();
  await click(head);
  expect(head.className).toContain("state st-see");
  expect(head.querySelector(".side-mark.see")).not.toBeNull();
});

it("프로젝트 목록을 못 받으면 이름으로 마크 색을 정한다 — 등록 목록을 못 받아도 맨 윗줄은 그대로다", async () => {
  mocks.assetProjects.mockResolvedValue({ projects: ["P"], linked: ["P"], default: "P" });
  mocks.projects.mockRejectedValue(new Error("offline"));
  mocks.assetMounts.mockRejectedValue(new Error("offline"));
  await mount();
  const mark = host.querySelector<HTMLElement>(".assets-root-row .ws-mark-box")!;
  expect(mark.style.getPropertyValue("--ws-h")).toBe(String(workspaceMarkHue("P")));
  expect(mark.textContent).toBe("P");
});

it("모든 폴더 트리의 맨 밑 단계가 13px·줄 26 이고 고르면 14px 다 — 11px 규칙도 어셋 전용 크기도 없다(Jay 2026-11-03)", () => {
  const css = readFileSync(new NodeURL("../src/styles/project-sidebar.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  expect(css).toContain(".folder-tree-row.fs13 { height: 26px; font-size: 13px; --bar: 15px; }");
  expect(css).toContain(".folder-tree-row.state.fs13 .folder-tree-name { font-size: 14px; }");
  expect(css).not.toContain("fs11");
  expect(css).not.toMatch(/\.assets-tree \.folder-tree-row/);
});

it("폴더 색 규칙 — 프로젝트 라임, 직접 등록 파랑, 찾을 수 없으면 빨강이 먼저, 합본 회색이 머리줄·드롭다운·맨 윗줄에 같이 적용된다(Jay 2026-11-02)", async () => {
  mocks.assetProjects.mockResolvedValue({ projects: ["P", "mine", "gone", "imp/cap"], linked: ["P"], default: "mine" });
  mocks.assetMounts.mockResolvedValue({ mounts: [
    { name: "P", path: "Z:/p", exists: true, auto: true },
    { name: "mine", path: "D:/mine", exists: true },
    { name: "gone", path: "E:/gone", exists: false },
  ] });
  await mount();
  const select = host.querySelector<HTMLSelectElement>("select.assets-project")!;
  const head = host.querySelector<HTMLElement>(".assets-root-row")!;
  const crumb = host.querySelector<HTMLElement>(".assets-head-crumb")!;
  const titleFill = () => host.querySelector(".assets-title svg path")?.getAttribute("fill");
  const pick = async (name: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, name);
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await settle();
  };
  expect([...select.options].map((option) => option.className)).toEqual(["linked", "manual", "missing", "internal"]);
  // 직접 등록 — 파랑, 글자 마크 대신 파란 폴더
  expect(select.classList.contains("manual")).toBe(true);
  expect(crumb.classList.contains("manual")).toBe(true);
  expect(titleFill()).toBe("#3f73b5");
  expect(head.querySelector(".ws-mark-box")).toBeNull();
  expect(head.querySelector("svg path")?.getAttribute("fill")).toBe("#3f73b5");
  // 찾을 수 없음 — 빨강, 개수·보기 파랑 없음
  await pick("gone");
  expect(select.classList.contains("missing")).toBe(true);
  expect(crumb.classList.contains("missing")).toBe(true);
  expect(titleFill()).toBe("#a8424a");
  expect(head.classList.contains("missing")).toBe(true);
  expect(head.classList.contains("state")).toBe(false);
  expect(head.querySelector("svg path")?.getAttribute("fill")).toBe("#a8424a");
  expect(head.querySelector(".proj-count")).toBeNull();
  // 프로젝트 — 지금 그대로 초록 아이콘·글자 마크
  await pick("P");
  expect(select.classList.contains("linked")).toBe(true);
  expect(titleFill()).toBe("#4c9260");
  expect(head.querySelector(".ws-mark-box")).not.toBeNull();
});

it("프로젝트를 바꾸면 그 프로젝트의 assets 폴더를 연다(맨 위가 아니라)", async () => {
  mocks.assetProjects.mockResolvedValue({ projects: ["P", "Q"], linked: [], default: "P" });
  localStorage.setItem("ch.assets.dir", "assets/CH");
  await mount();
  const select = host.querySelector<HTMLSelectElement>("select.assets-project")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, "Q");
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await settle();
  expect(select.value).toBe("Q");
  expect(dirNow()).toBe("assets");
});

it("맨 위에 assets 폴더가 없는 프로젝트(assets 깊이로 등록)는 맨 위를 연다", async () => {
  localStorage.removeItem("ch.assets.dir");
  mocks.assetTree.mockResolvedValue({ children: [folder("CH", [file("CH/a.png")]), folder("BG", [file("BG/b.png")])] });
  await mount();
  expect(dirNow()).toBe("");
  expect(card("CH")).toBeTruthy();
});
