// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setShotDisplay } from "../src/lib/sceneKt";
import { SetCard } from "../src/components/scene/cards/SetCard";
import { AssetsSidebar } from "../src/components/assets/AssetsSidebar";
import { assetsApi } from "../src/lib/assetsApi";
import { DRAG_TYPES } from "../src/lib/dragTypes";
import { normalizeFolder, encodeSceneFolderDrag, parseSceneFolderDrag } from "../src/lib/sceneSet";
import { readStoredScene, type SceneCard } from "../src/lib/scenes";
import { assetFolderCount, useSceneAssetFolderCounts } from "../src/lib/useSceneAssetFolderCounts";
import type { AssetTree } from "../src/types";

const progress = vi.hoisted(() => ({ receive: (_message: { type: string; projects?: string[] }) => {}, recover: () => {} }));
vi.mock("../src/lib/progressSocket", () => ({
  connectProgress: (receive: typeof progress.receive, recover: () => void) => {
    Object.assign(progress, { receive, recover });
    return () => {};
  },
}));
let host: HTMLDivElement, root: Root;
const noop = () => {};
const folder = { kind: "asset" as const, project: "영화", projectId: "p1", path: "shots" };
const card = { id: "s", kind: "set", x: 0, y: 0, setCfg: { folder } } as SceneCard;
const tree = { project: "영화", name: "영화", complete: true, children: [
  { type: "dir", name: "shots", path: "shots", children: [
    { type: "image", name: "a.png", path: "shots/a.png" },
    { type: "dir", name: "sub", path: "shots/sub", children: [
      { type: "video", name: "a.mp4", path: "shots/sub/a.mp4" },
      { type: "audio", name: "a.wav", path: "shots/sub/a.wav" },
    ] },
  ] },
] } as AssetTree;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("자동 프로젝트 ID·수동 마운트·루트·imp/cap을 저장하고 재열기·직렬화 복사해도 종류를 보존한다", () => {
  for (const value of [folder, { kind: "asset", project: "manual", path: "" },
    { kind: "asset", project: "imp/cap", path: "imports/sub" }, { kind: "asset", project: "imp/cap", path: "captures" }]) {
    const normalized = normalizeFolder(value)!;
    const restored = readStoredScene({ id: "scene", name: "scene", cards: [{ ...card, setCfg: { folder: normalized } }], edges: [] });
    expect(restored.cards[0].setCfg?.folder).toEqual(normalized);
    expect(parseSceneFolderDrag(JSON.stringify(restored.cards[0].setCfg?.folder))).toEqual(normalized);
  }
  expect(normalizeFolder({ kind: "asset", project: "imp/cap", path: "imports/sub" })).toEqual({ kind: "asset", project: "imports", path: "sub" });
  expect(normalizeFolder({ kind: "asset", project: "imp/cap", path: "" })).toBeNull();
  expect(normalizeFolder({ ...folder, kind: "future" })).toBeNull();
  expect(normalizeFolder({ ...folder, path: "../outside" })).toBeNull();
  expect(normalizeFolder({ projectId: "p", path: "legacy" })).toEqual({ projectId: "p", path: "legacy" });
});

it("같은 카드의 연결만 바꾸고 샷을 끝까지 골라야 한 번 저장한다", () => {
  const url = "http://10.44.12.1:8080/projects/3/sequences/3/shots/3";
  const saved: SceneCard = { ...card, setCfg: { ktShot: { url, names: ["P", "S", "old"] } } };
  const next = { url: url.replace("projects/3", "projects/4"), names: ["Q", "B", "new"] };
  const catalog = { shots: [saved.setCfg!.ktShot!, next], models: [] };
  const setShot = vi.fn();
  const draw = (linked: boolean) => act(() => root.render(<SetCard card={saved} display={linked ? setShotDisplay(saved, catalog) : undefined}
    catalog={catalog} setShot={setShot} setFolder={noop} setTagsText={noop} flushPending={noop} requestFit={noop} onOutPortDown={noop} onResizeDown={noop} />));
  draw(false);
  expect(host.querySelector("select")).toBeNull();
  draw(true);
  const choose = (i: number) => act(() => {
    const el = host.querySelectorAll("select")[i];
    el.value = el.options[el.options.length - 1].value;
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(host.querySelector(".scene-setnode-current")).toBeNull();
  choose(0);
  expect(host.querySelectorAll("select")[1].selectedOptions[0].text).toBe("시퀀스");
  choose(1);
  expect(setShot).not.toHaveBeenCalled();
  expect(host.querySelector(".scene-setnode-current")?.textContent).toContain("old");
  choose(2);
  expect(host.querySelector(".scene-setnode-current")).toBeNull();
  expect(setShot.mock.calls).toEqual([["s", next]]);
  act(() => host.querySelector<HTMLButtonElement>(".scene-setnode-shot button")!.click());
  expect(setShot.mock.calls[1]).toEqual(["s"]);
  const other = { ...catalog, shots: [next] };
  act(() => root.render(<SetCard card={saved} catalog={other} display={setShotDisplay(saved, other)}
    setShot={setShot} setFolder={noop} setTagsText={noop} flushPending={noop} requestFit={noop} onOutPortDown={noop} onResizeDown={noop} />));
  expect(host.querySelector<HTMLSelectElement>("select.missing")?.selectedOptions[0].text).toBe("old");
  act(() => root.render(<SetCard mode="read" card={saved} display={setShotDisplay(saved, { ...catalog, shots: [] })} />));
  expect(host.textContent).toContain("KT에 없는 샷");
  expect(host.textContent).toContain("old");
  act(() => root.render(<SetCard mode="read" card={saved} display={setShotDisplay(saved, null)} />));
  expect(host.textContent).not.toContain("KT에 없는 샷");
  expect(host.textContent).toContain("old");
});

it.each(["read", "edit"] as const)("%s에서도 초록 어셋 아이콘·머리띠 SET 옆 ASSET 알약(파일 수는 숫자만, 못 읽으면 ASSET 만)을 표시한다", (mode) => {
  const props = { card, setFolder: noop, setTagsText: noop, flushPending: noop, requestFit: noop, onOutPortDown: noop, onResizeDown: noop };
  const pill = () => host.querySelector(".scene-card-hd.setbar .scene-setnode-asset");
  act(() => root.render(<SetCard {...props} mode={mode} assetCount={3} />));
  expect(pill()?.textContent).toBe("ASSET3");
  expect(pill()?.querySelector("b")?.textContent).toBe("3");
  expect(host.querySelector(".scene-setnode-body")?.textContent).not.toContain("ASSET"); // 몸통의 옛 'ASSET · 파일 N개' 줄은 없다
  expect(host.querySelector(".scene-setnode-icon svg path")?.getAttribute("fill")).toBe("#4c9260");
  act(() => root.render(<SetCard {...props} mode={mode} assetCount={null} />));
  expect(pill()?.textContent).toBe("ASSET");
  expect(pill()?.getAttribute("title")).toContain("파일 수 확인 불가");
  act(() => root.render(<SetCard {...props} card={{ ...card, setCfg: { folder: { projectId: "p1", path: "e001/c0010" } } }} mode={mode} assetCount={3} />));
  expect(pill()).toBeNull(); // 라이브러리 SET 은 알약 없음
});

it("파일 수는 하위 이미지·영상·오디오 전체이고 실패·불완전·없는 폴더는 0이 아니다", () => {
  expect(assetFolderCount(tree, "shots")).toBe(3);
  expect(assetFolderCount(tree, "")).toBe(3);
  expect(assetFolderCount(tree, "missing")).toBeNull();
  expect(assetFolderCount({ ...tree, complete: false }, "shots")).toBeNull();
  expect(assetFolderCount({ ...tree, complete: undefined }, "shots")).toBeNull();
});

it("조회 대상이 없을 때 같은 빈 집계를 반환해 hover마다 GPU 문맥을 바꾸지 않는다", async () => {
  const seen: unknown[] = [];
  function Counts() { seen.push(useSceneAssetFolderCounts([])); return null; }
  await act(async () => root.render(<Counts />));
  await act(async () => root.render(<Counts />));
  expect(seen.length).toBeGreaterThanOrEqual(2);
  expect(seen.at(-1)).toBe(seen[0]);
});

it("같은 프로젝트 SET 여럿은 트리를 한 번 조회하고 실패하면 확인 불가다", async () => {
  const fetch = vi.spyOn(assetsApi, "assetTree").mockResolvedValue(tree);
  function Counts({ cards }: { cards: SceneCard[] }) { return <output>{JSON.stringify(useSceneAssetFolderCounts(cards))}</output>; }
  await act(async () => root.render(<Counts cards={[card, { ...card, id: "s2" }]} />));
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(JSON.parse(host.textContent!)).toEqual({ s: 3, s2: 3 });
  fetch.mockRejectedValueOnce(new Error("offline"));
  await act(async () => root.render(<Counts cards={[{ ...card, id: "s3" }]} />));
  expect(JSON.parse(host.textContent!)).toEqual({ s3: null });
  expect(card.setCfg).toEqual({ folder });
});

it("refreshes_only_named_projects_and_treats_empty_as_all", async () => {
  const fetch = vi.spyOn(assetsApi, "assetTree").mockResolvedValue(tree);
  const other = { ...card, id: "other", setCfg: { folder: { ...folder, project: "other" } } };
  function Counts() { return <output>{JSON.stringify(useSceneAssetFolderCounts([card, other]))}</output>; }
  await act(async () => root.render(<Counts />));
  expect(fetch).toHaveBeenCalledTimes(2); fetch.mockClear();
  await act(async () => { for (let n = 0; n < 10; n++) progress.receive({ type: "assets_changed", projects: ["unrelated"] }); });
  expect(fetch).not.toHaveBeenCalled();
  await act(async () => progress.receive({ type: "assets_changed", projects: [folder.project] }));
  expect(fetch).toHaveBeenCalledExactlyOnceWith(folder.project);
  for (const projects of [undefined, []]) {
    fetch.mockClear();
    await act(async () => progress.receive({ type: "assets_changed", projects }));
    expect(fetch.mock.calls.map(([project]) => project)).toEqual([folder.project, "other"]);
  }
});

it("keeps_count_identity_and_focus_refresh", async () => {
  const fetch = vi.spyOn(assetsApi, "assetTree").mockResolvedValue(tree);
  let values: Record<string, number | null> = {};
  function Counts() { values = useSceneAssetFolderCounts([card]); return null; }
  await act(async () => root.render(<Counts />));
  const before = values;
  await act(async () => progress.receive({ type: "assets_changed", projects: [folder.project] }));
  expect(values).toBe(before);
  fetch.mockClear();
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(fetch).toHaveBeenCalledOnce(); expect(values).toBe(before);
  fetch.mockResolvedValueOnce({ ...tree, complete: false });
  await act(async () => progress.receive({ type: "assets_changed" }));
  expect(values).toEqual({ s: null });
});

it("어셋 트리는 새 끌기 종류만 내보내 라이브러리 첨부로 읽히지 않고 SET이 받는다", () => {
  act(() => root.render(<AssetsSidebar project="영화" projectId="p1" folderKind="manual" typeFilter={null}
    dir="" meta={{}} sourceOnly={false} onRoot={noop} loading={false} tree={tree.children}
    expanded={new Set()} onToggleDir={noop} onSelectDir={noop} />));
  const data = new Map<string, string>();
  const transfer = { setData: (key: string, value: string) => data.set(key, value), getData: (key: string) => data.get(key) || "", types: [DRAG_TYPES.assetFolder] };
  act(() => host.querySelector(".assets-root-row")!.dispatchEvent(Object.assign(new Event("dragstart", { bubbles: true }), { dataTransfer: transfer })));
  expect([...data.keys()]).toEqual([DRAG_TYPES.assetFolder]);
  expect(parseSceneFolderDrag(data.get(DRAG_TYPES.assetFolder)!)).toEqual({ ...folder, path: "" });
  data.set(DRAG_TYPES.assetFolder, encodeSceneFolderDrag(folder));
  const setFolder = vi.fn();
  act(() => root.render(<SetCard card={card} setFolder={setFolder} setTagsText={noop} flushPending={noop} requestFit={noop} onOutPortDown={noop} onResizeDown={noop} />));
  act(() => host.querySelector(".scene-setnode-folder")!.dispatchEvent(Object.assign(new Event("drop", { bubbles: true }), { dataTransfer: transfer })));
  expect(setFolder).toHaveBeenCalledWith("s", folder);
});

it.each(["same", "changed", "unmounted"])("coalesces recovery behind a pending tree read: %s", async mode => {
  let finish!: (value: AssetTree) => void;
  const fetch = vi.spyOn(assetsApi, "assetTree").mockResolvedValue(tree)
    .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  function Counts({ project }: { project: string }) {
    const counts = useSceneAssetFolderCounts([{ ...card, setCfg: { folder: { ...folder, project } } }]);
    return <output>{counts.s}</output>;
  }
  await act(async () => root.render(<Counts project="first" />));
  const recover = progress.recover;
  recover(); recover();
  expect(fetch).toHaveBeenCalledOnce();
  if (mode === "changed") await act(async () => root.render(<Counts project="second" />));
  if (mode === "unmounted") await act(async () => root.render(null));
  await act(async () => { finish({ ...tree, children: [] }); });
  const projects = () => fetch.mock.calls.map(([project]) => project);
  expect(projects()).toEqual(mode === "same" ? ["first", "first"] : mode === "changed" ? ["first", "second"] : ["first"]);
  if (mode !== "unmounted") expect(host.textContent).toBe("3");
  fetch.mockClear();
  await act(async () => recover());
  expect(projects()).toEqual(mode === "same" ? ["first"] : []);
});
