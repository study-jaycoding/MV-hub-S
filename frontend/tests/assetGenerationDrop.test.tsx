// @vitest-environment jsdom
import * as dialogs from "../src/lib/askConfirm";
import { act, useCallback, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AssetFolderGrid } from "../src/components/assets/AssetFolderGrid";
import { AssetsSidebar } from "../src/components/assets/AssetsSidebar";
import { AssetGraphView } from "../src/components/assets/graph/AssetGraphView";
import { graphCards } from "../src/components/assets/graph/assetGraphModel";
import { LocalImportCards } from "../src/components/assets/LocalImportCards";
import { useAssetDropImport } from "../src/components/assets/useAssetDropImport";
import { makeStore } from "../src/lib/storage";
import { DRAG_TYPES } from "../src/lib/dragTypes";
import type { AssetFolderGroup } from "../src/components/assets/assetFolderGroups";
import type { AssetUploadResult } from "../src/lib/assetsApi";

const mocks = vi.hoisted(() => ({ upload: vi.fn(), generations: vi.fn(), status: vi.fn(), flash: vi.fn(),
  lastResult: { saved: [] as string[], skipped: [] as string[] } }));
vi.mock("../src/api", () => ({ api: { uploadAssets: mocks.upload, importAssetGenerations: mocks.generations,
  assetSyncStatus: mocks.status, assetThumbUrl: () => "/thumb", assetFileUrl: () => "/file" } }));
vi.mock("../src/lib/flash", () => ({ flashMsg: mocks.flash }));
vi.mock("../src/components/MediaThumbnail", () => ({ MediaThumbnail: () => null }));
vi.mock("../src/app/operationContext", () => ({ captureSubmissionScope: () => ({ isCurrent: () => true }) }));
const group: AssetFolderGroup = { folder: { name: "Target", path: "parent/target", type: "dir" }, files: [], children: [],
  category: "CH", folderCount: 0, imageCount: 0, videoCount: 0, audioCount: 0 };
type Mode = "zone" | "grid" | "tree" | "graph-folder" | "graph-empty";
let host: HTMLDivElement, root: Root, zone: ReturnType<typeof useAssetDropImport>;
const queued = (state = "held"): AssetUploadResult => ({ saved: [], skipped: [], queued: [{ sync_id: "one", sync_state: state,
  file_path: "asset:imports|one.png", name: "one.png", asset_content_id: "sha256:one" }] });
function Host({ mode = "zone" }: { mode?: Mode }) {
  const [files, setFiles] = useState<string[]>([]), scrollRef = useRef<HTMLDivElement>(null);
  const onImported = useCallback(() => { setFiles(mocks.lastResult.saved); }, []);
  zone = useAssetDropImport({ project: "P", dir: "current", onImported });
  const onDropFiles = (incoming: File[], dir: string) => { void zone.importFiles(incoming, dir); };
  const onDropGenerations = (ids: string[], dir: string) => { void zone.importGenerations(ids, dir); };
  return <main onDragOver={zone.onZoneDragOver} onDrop={zone.onZoneDrop}>
    {mode === "grid" && <AssetFolderGrid project="P" groups={[group]} directFiles={[]} scale={1} fit="cover" layout="grid"
      scrollRef={scrollRef} onScroll={() => {}} onEnter={() => {}} onOpenTab={() => {}} onPreview={() => {}} onDropFiles={onDropFiles} onDropGenerations={onDropGenerations} />}
    {mode === "tree" && <AssetsSidebar project="P" folderKind="manual" typeFilter={null} dir="current" meta={{}} sourceOnly={false}
      onRoot={() => {}} loading={false} tree={[{ name: "Parent", path: "parent", type: "dir", children: [group.folder] }]}
      expanded={new Set(["parent"])} onToggleDir={() => {}} onSelectDir={() => {}} onDropFiles={onDropFiles} onDropGenerations={onDropGenerations} />}
    {mode.startsWith("graph") && <AssetGraphView project="P" place="test" store={makeStore("test-generation-drop.")} centerLabel="current" dirSegments={["current"]}
      cards={graphCards(mode === "graph-folder", mode === "graph-folder" ? [group] : [], [], files.map(path => ({ path, name: path, type: "image" })))}
      meta={{}} scale={1} fit="cover" tagResetSignal={0} onEnter={() => {}} onPreview={() => {}} onSetTags={() => {}} onAddTags={() => {}} onRemoveTags={() => {}}
      treeKey={files} onImportFiles={zone.importFiles} onImportGenerations={zone.importGenerations} importDir="current" />}
    <LocalImportCards items={zone.localImports} onPreview={() => {}} />
  </main>;
}
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(100000); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); vi.spyOn(dialogs, "askNotice").mockResolvedValue(undefined);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1200);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(800);
  localStorage.clear(); mocks.upload.mockReset(); mocks.generations.mockReset(); mocks.status.mockReset(); mocks.flash.mockReset();
  mocks.lastResult = { saved: [], skipped: [] }; mocks.generations.mockResolvedValue(queued()); mocks.upload.mockResolvedValue({ saved: [], skipped: [] });
  mocks.status.mockImplementation(async () => ({ destinations: [{ sync_id: "one", state: "held", project_name: "P", relative_dir: "current",
    file_path: "asset:imports|one.png", original_name: "one.png", media_type: "image", asset_content_id: "sha256:one" }] })); host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
async function show(mode: Mode = "zone") { await act(async () => { root.render(<Host mode={mode} />); }); }
function target(mode: Mode) { return host.querySelector(mode === "grid" ? "[data-folder-path]" : mode === "tree" ? ".folder-tree-row" : mode === "graph-folder" ? "[data-graph-card]" : mode === "graph-empty" ? ".agv" : "main")!; }
async function drag(el: Element, type: string, files = false, asset = false, single = false, generation = true) {
  const transfer = { types: [...(generation ? [...(single ? [] : [DRAG_TYPES.generationList]), DRAG_TYPES.generation] : []), ...(files ? ["Files"] : []), ...(asset ? [DRAG_TYPES.asset] : [])],
    getData: (kind: string) => kind === DRAG_TYPES.generationList && !single ? "g1,g2" : kind === DRAG_TYPES.generation ? "g2" : "",
    files: files ? [new File(["image"], "file.png")] : [], items: [], dropEffect: "none" };
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 340, clientY: 260 }); Object.defineProperty(event, "dataTransfer", { value: transfer });
  await act(async () => { el.dispatchEvent(event); }); return transfer;
}
it.each<Mode>(["zone","grid","tree","graph-folder","graph-empty"])("%s는 생성물을 대상 폴더로 한 번만 넣는다", async mode => {
  await show(mode); const el = target(mode); expect((await drag(el,"dragover")).dropEffect).toBe("copy");
  if (mode === "grid" || mode === "tree") expect(el.getAttribute("data-file-drop-hint")).not.toContain("개");
  if (mode.startsWith("graph")) expect(host.querySelector(".agv-file-drop-ghost, .agv-file-drop-hint")?.textContent).not.toContain("개");
  await drag(el,"drop"); expect(mocks.generations).toHaveBeenCalledExactlyOnceWith("P", mode === "tree" ? "parent" : mode === "grid" || mode === "graph-folder" ? "parent/target" : "current", ["g1","g2"]);
  expect(mocks.upload).not.toHaveBeenCalled();
});
it.each<Mode>(["zone","grid","tree","graph-folder","graph-empty"])("%s는 Files가 함께 있어도 생성물 먼저, 파일만이면 업로드하고 어셋은 거절한다", async mode => {
  await show(mode); const el = target(mode);
  await drag(el,"dragover",true);
  if (mode.startsWith("graph")) expect(host.querySelector(".agv-file-drop-ghost, .agv-file-drop-hint")?.textContent).not.toContain("개");
  await drag(el,"drop",true); expect(mocks.upload).not.toHaveBeenCalled(); expect(mocks.generations).toHaveBeenCalledTimes(1);
  await drag(el,"drop",true,false,false,false); expect(mocks.upload).toHaveBeenCalledTimes(1);
  await drag(el,"drop",false,true); expect(mocks.generations).toHaveBeenCalledTimes(1);
});
it("단건 형식과 제외 수를 처리하고 보관 대기 알림은 띄우지 않는다", async () => {
  mocks.generations.mockResolvedValue({ ...queued(), excluded_generations: 2 }); await show();
  await drag(target("zone"),"drop",false,false,true);
  expect(mocks.generations).toHaveBeenCalledWith("P","current",["g2"]);
  expect(mocks.flash).toHaveBeenCalledWith("2장은 이 PC에 원본이 없어 뺐습니다");
  expect(mocks.flash).not.toHaveBeenCalledWith(expect.stringContaining("보관 대기"));
});
it("같은 생성물 묶음을 처리하는 동안 다시 놓기를 막는다", async () => {
  let finish!: (value: AssetUploadResult) => void; mocks.generations.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  await show(); await drag(target("zone"),"drop"); await drag(target("zone"),"drop");
  expect(mocks.generations).toHaveBeenCalledTimes(1); expect(dialogs.askNotice).toHaveBeenCalled();
  await act(async () => { finish(queued()); });
});
it("복사 중에만 처음 10초는 500ms, 이후 2초마다 확인한다", async () => {
  mocks.status.mockResolvedValue({ destinations: [{ sync_id: "one", state: "copying", project_name: "P", relative_dir: "current",
    file_path: "asset:imports|one.png", original_name: "one.png", media_type: "image", asset_content_id: "sha256:one" }] });
  await show(); await drag(target("zone"),"drop"); expect(mocks.status).toHaveBeenCalledTimes(2);
  await act(async () => { await vi.advanceTimersByTimeAsync(4999); }); expect(host.querySelector(".asset-local-imports")).not.toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(1); }); expect(host.querySelector(".asset-local-imports")).not.toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); }); expect(mocks.status).toHaveBeenCalledTimes(22);
  await act(async () => { await vi.advanceTimersByTimeAsync(1999); }); expect(mocks.status).toHaveBeenCalledTimes(22);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); }); expect(mocks.status).toHaveBeenCalledTimes(23);
});
it("관측한 완료는 1초 보여주고 재시도 상태는 바로 보여준다", async () => {
  await show(); await drag(target("zone"),"drop");
  mocks.status.mockResolvedValue({ destinations: [{ sync_id: "one", state: "ready", project_name: "P", relative_dir: "current", target_name: "one.png" }] });
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(host.textContent).toContain("보냄 ✓"); expect(mocks.flash).toHaveBeenCalledWith("보관했어요");
  mocks.status.mockResolvedValue({ destinations: [{ sync_id: "one", state: "retrying", project_name: "P", relative_dir: "current",
    file_path: "asset:imports|one.png", original_name: "one.png", media_type: "image", asset_content_id: "sha256:one" }] });
  mocks.generations.mockResolvedValue(queued("retrying")); await drag(target("zone"),"drop"); expect(host.querySelector(".asset-local-imports")).not.toBeNull();
});
it("등록에 실패한 줄은 바로 보여준다", async () => {
  mocks.generations.mockResolvedValue(queued("registration_failed")); await show(); await drag(target("zone"),"drop");
  expect(host.querySelector(".asset-local-imports")).not.toBeNull();
});

it("생성물의 saved 응답도 놓은 자리와 NEW를 같은 길로 연결한다", async () => {
  const saved = ["current/first.png", "current/second.png"];
  mocks.generations.mockImplementation(async () => { mocks.lastResult = { saved, skipped: [] }; return mocks.lastResult; });
  await show("graph-empty");
  const transform = host.querySelector<HTMLElement>(".agv-world")!.style.transform.match(/-?[\d.]+/g)!.map(Number);
  const point = { x: (340-transform[0])/transform[2], y: (260-transform[1])/transform[2] };
  await drag(target("graph-empty"),"drop");
  for (const [index,path] of saved.entries()) {
    const card = host.querySelector<HTMLElement>(`[data-graph-card="${path}"]`)!;
    expect(parseFloat(card.style.left)+85).toBeCloseTo(point.x+index*186);
    expect(parseFloat(card.style.top)+49).toBeCloseTo(point.y);
    expect(card.classList.contains("fresh")).toBe(true);
  }
});

it("보관 응답은 sync_id의 최종 이름으로 그래프 자리와 완료 알림을 연결한다", async () => {
  await show("graph-empty"); await drag(target("graph-empty"),"drop");
  mocks.lastResult = { saved: ["current/actual_7.png"], skipped: [] };
  mocks.status.mockResolvedValue({ destinations: [{ sync_id: "one", state: "ready", project_name: "P", relative_dir: "current", target_name: "actual_7.png" }] });
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  const card = host.querySelector<HTMLElement>('[data-graph-card="current/actual_7.png"]')!;
  expect(card.classList.contains("fresh")).toBe(true);
  expect(mocks.flash).toHaveBeenCalledWith("보관했어요");
  expect(host.textContent).toContain("보냄 ✓");
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(host.querySelector(".asset-local-imports")).toBeNull();
});
