// @vitest-environment jsdom
import * as dialogs from "../src/lib/askConfirm";
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AssetFolderGrid } from "../src/components/assets/AssetFolderGrid";
import { AssetsSidebar } from "../src/components/assets/AssetsSidebar";
import { FolderTreeView } from "../src/components/common/FolderTreeView";
import { useAssetDropImport } from "../src/components/assets/useAssetDropImport";
import { DRAG_TYPES } from "../src/lib/dragTypes";
import type { AssetFolderGroup } from "../src/components/assets/assetFolderGroups";

const mocks = vi.hoisted(() => ({ upload: vi.fn(), generations: vi.fn(), outer: vi.fn() }));
vi.mock("../src/api", () => ({ api: {
  uploadAssets: mocks.upload, importAssetGenerations: mocks.generations, assetSyncStatus: async () => ({ destinations: [] }),
  assetThumbUrl: () => "/thumb.png",
} }));
vi.mock("../src/components/MediaThumbnail", () => ({ MediaThumbnail: () => null }));
vi.mock("../src/lib/flash", () => ({ flashMsg: vi.fn() }));
vi.mock("../src/app/operationContext", () => ({ captureSubmissionScope: () => ({ isCurrent: () => true }) }));
let root: Root, host: HTMLDivElement;
const group: AssetFolderGroup = { folder: { name: "Target", path: "parent/target", type: "dir" },
  files: [], category: "CH", folderCount: 0, imageCount: 0, videoCount: 0, audioCount: 0, children: [] };
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); vi.spyOn(dialogs, "askNotice").mockResolvedValue(undefined);
  localStorage.clear(); mocks.upload.mockReset(); mocks.outer.mockReset();
  mocks.upload.mockResolvedValue({ saved: ["parent/target/file.png"], skipped: [] });
  mocks.generations.mockReset().mockResolvedValue({ saved: ["parent/target/file.png"], skipped: [] });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
function Host({ tree = false }: { tree?: boolean }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const importer = useAssetDropImport({ project: "P", dir: "current", onImported: () => {} });
  const onDropFiles = (files: File[], dir: string) => { void importer.importFiles(files, dir); };
  const onDropGenerations = (ids: string[], dir: string) => { void importer.importGenerations(ids, dir); };
  return <main onDrop={event => { mocks.outer(); importer.onZoneDrop(event); }} onDragOver={importer.onZoneDragOver}>
    {tree ? <AssetsSidebar project="P" folderKind="manual" typeFilter={null} dir="current" meta={{}} sourceOnly={false}
      onRoot={() => {}} loading={false} expanded={new Set(["parent"])} onToggleDir={() => {}} onSelectDir={() => {}}
      tree={[{ name: "Parent", path: "parent", type: "dir", children: [group.folder] }]} onDropFiles={onDropFiles} onDropGenerations={onDropGenerations} />
      : <AssetFolderGrid project="P" groups={[group]} directFiles={[]} scale={1} fit="cover" layout="grid"
        scrollRef={scrollRef} onScroll={() => {}} onEnter={() => {}} onOpenTab={() => {}} onPreview={() => {}}
        onDropFiles={onDropFiles} onDropGenerations={onDropGenerations} />}
  </main>;
}
const incoming = () => new File(["pixels"], "file.png", { lastModified: 1 });
async function drag(target: Element, type: string, types = ["Files"]) {
  const transfer = { types, files: [incoming()], items: [], getData: () => "g", dropEffect: "none" };
  const event = new Event(type, { bubbles: true, cancelable: true }); Object.defineProperty(event, "dataTransfer", { value: transfer });
  await act(async () => { target.dispatchEvent(event); });
  return { event, transfer };
}

it("폴더 격자는 결과 형식 둘+Files를 그 폴더로 한 번만 가져온다", async () => {
  act(() => root.render(<Host />)); const target = host.querySelector("[data-folder-path]")!;
  const types = ["Files", DRAG_TYPES.generationList, DRAG_TYPES.generation];
  const over = await drag(target, "dragover", types); expect(over.transfer.dropEffect).toBe("copy");
  expect(target.getAttribute("data-file-drop-hint")).toContain("Target");
  await drag(target, "drop", types);
  expect(mocks.generations).toHaveBeenCalledExactlyOnceWith("P", "parent/target", ["g"]);
  expect(mocks.upload).not.toHaveBeenCalled();
  expect(mocks.outer).not.toHaveBeenCalled(); expect(target.hasAttribute("data-file-drop-hint")).toBe(false);
});

it.each(["Parent", "Target", "P"])("어셋 트리의 %s 줄은 부모·말단·루트 모두 파일을 받는다", async name => {
  act(() => root.render(<Host tree />));
  const target = [...host.querySelectorAll("button")].find(button => button.textContent?.includes(name))!;
  await drag(target, "dragover"); await drag(target, "drop");
  expect(mocks.upload).toHaveBeenCalledExactlyOnceWith("P", name === "Parent" ? "parent" : name === "Target" ? "parent/target" : "", expect.any(Array));
  expect(mocks.outer).not.toHaveBeenCalled();
});

it.each([false, true])("x-ch-asset가 섞인 파일은 폴더에서 재반입하지 않는다 (tree=%s)", async tree => {
  act(() => root.render(<Host tree={tree} />));
  const target = tree ? host.querySelector(".folder-tree-row")! : host.querySelector("[data-folder-path]")!;
  const { transfer } = await drag(target, "dragover", ["Files", DRAG_TYPES.asset, DRAG_TYPES.generationList]);
  expect(transfer.dropEffect).toBe("none"); expect(target.hasAttribute("data-file-drop-hint")).toBe(false);
  await drag(target, "drop", ["Files", DRAG_TYPES.asset]); expect(mocks.upload).not.toHaveBeenCalled();
});

it("폴더를 떠나면 안내가 사라진다", async () => {
  act(() => root.render(<Host />)); const target = host.querySelector("[data-folder-path]")!;
  await drag(target, "dragover"); await drag(target, "dragleave"); expect(target.hasAttribute("data-file-drop-hint")).toBe(false);
});

it("찾을 수 없는 프로젝트의 루트 줄은 파일 놓기와 안내를 받지 않는다", async () => {
  const dropped = vi.fn();
  act(() => root.render(<AssetsSidebar project="Missing" folderKind="missing" typeFilter={null} dir="" meta={{}} sourceOnly={false}
    onRoot={() => {}} loading={false} expanded={new Set()} onToggleDir={() => {}} onSelectDir={() => {}}
    tree={[]} onDropFiles={dropped} />));
  const target = host.querySelector(".assets-root-row")!;
  const over = await drag(target, "dragover");
  expect(over.event.defaultPrevented).toBe(false); expect(over.transfer.dropEffect).toBe("none");
  expect(target.hasAttribute("data-file-drop-hint")).toBe(false);
  await drag(target, "drop"); expect(dropped).not.toHaveBeenCalled(); expect(mocks.upload).not.toHaveBeenCalled();
});

it("라이브러리 트리는 지금처럼 말단 폴더만 생성물을 받는다", async () => {
  const dropped = vi.fn();
  act(() => root.render(<FolderTreeView nodes={[{ name: "Parent", path: "parent", children: [{ name: "Leaf", path: "parent/leaf" }] }]}
    onSelect={() => {}} onDropFolder={dropped} />));
  const rows = host.querySelectorAll(".folder-tree-row");
  expect((await drag(rows[0], "dragover", [DRAG_TYPES.generation])).event.defaultPrevented).toBe(false);
  expect((await drag(rows[1], "dragover", [DRAG_TYPES.generation])).event.defaultPrevented).toBe(true);
  await drag(rows[1], "drop", [DRAG_TYPES.generation]); expect(dropped).toHaveBeenCalledTimes(1);
});
