// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LocalImportCards } from "../src/components/assets/LocalImportCards";
import { AssetsSidebar } from "../src/components/assets/AssetsSidebar";
import type { LocalAssetImport } from "../src/components/assets/useAssetDropImport";
import { useAssetDropImport } from "../src/components/assets/useAssetDropImport";
import { DRAG_TYPES } from "../src/lib/dragTypes";

const mocks = vi.hoisted(() => ({ status: vi.fn(), control: vi.fn(), copy: vi.fn(), reveal: vi.fn(), download: vi.fn(), flash: vi.fn(), epoch: 0 }));
vi.mock("../src/api", () => ({ api: {
  assetSyncStatus: mocks.status, controlAssetDestinations: mocks.control,
  clipboardCopyFiles: mocks.copy, revealAsset: mocks.reveal,
  assetFileUrl: (project: string, path: string) => `${project}/${path}`,
  assetThumbUrl: () => "/thumb", assetTree: async () => ({ children: [{ name: "Other", path: "other", type: "dir" }] }),
} }));
vi.mock("../src/components/MediaThumbnail", () => ({ MediaThumbnail: () => null }));
vi.mock("../src/lib/flash", () => ({ flashMsg: mocks.flash }));
vi.mock("../src/lib/download", () => ({ downloadOne: mocks.download }));
vi.mock("../src/app/operationContext", () => ({ captureSubmissionScope: () => {
  const epoch = mocks.epoch;
  return { isCurrent: () => epoch === mocks.epoch, operation: {} };
}, OperationContextChangedError: class extends Error {} }));

let host: HTMLDivElement, root: Root;
const preview = vi.fn(), info = vi.fn();
const item = (id: string, state = "held", destinationValid = true): LocalAssetImport => ({ id, syncId: id, revision: `rev-${id}`, context: "context",
  sourceProject: "imports", project: "P", dir: "folder", localPath: `${id}.png`, name: `${id}.png`, type: "image", assetContentId: `sha256:${id}`,
  state, destinationValid, current: () => true });
const rows = [item("one"), item("two"), item("three", "held", false)];
const tree = [{ name: "Folder", path: "folder", type: "dir" as const }];
async function render(items = rows) {
  await act(async () => root.render(<LocalImportCards items={items} onPreview={preview} onInfo={info} onControl={mocks.control}
    project="P" tree={tree} projects={["P", "Q"]} />));
}
function card(id: string) { return host.querySelector<HTMLElement>(`article[aria-label="${id}.png"]`)!; }
async function click(id: string, options: MouseEventInit = {}) { await act(async () => card(id).dispatchEvent(new MouseEvent("click", { bubbles: true, ...options }))); }
async function key(key: string, ctrlKey = false) { await act(async () => host.querySelector("section")!.dispatchEvent(new KeyboardEvent("keydown", { key, ctrlKey, bubbles: true, cancelable: true }))); }
async function context(id = "one") { await act(async () => card(id).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 80, clientY: 80, cancelable: true }))); }
function menuButton(text: string) { return [...document.querySelectorAll<HTMLButtonElement>("[role=menuitem]")].find(button => button.textContent?.startsWith(text))!; }
async function menuClick(text: string) { await act(async () => menuButton(text).click()); }
beforeEach(() => {
  vi.useFakeTimers(); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); vi.stubGlobal("confirm", vi.fn(() => true));
  mocks.epoch = 0; preview.mockReset(); info.mockReset(); localStorage.clear();
  mocks.control.mockReset(); mocks.copy.mockReset(); mocks.reveal.mockReset(); mocks.download.mockReset(); mocks.flash.mockReset(); mocks.status.mockReset();
  mocks.control.mockResolvedValue({ results: [], worker: { enabled: true, reason: null } });
  mocks.copy.mockResolvedValue({ count: 1 }); mocks.reveal.mockResolvedValue({}); mocks.download.mockResolvedValue(true);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it("held는 바로 보이며 목적지·선택·알약을 표시하고 단추는 메뉴에만 둔다", async () => {
  await render();
  expect(card("one").textContent).toContain("올리기 대기");
  expect(card("one").textContent).toContain("→ P / folder");
  expect(card("three").textContent).toContain("폴더를 정하세요");
  expect(card("three").classList.contains("missing")).toBe(true);
  expect(host.textContent).not.toContain("다운로드"); expect(host.textContent).not.toContain("참조로 끌기");
  await click("one"); await click("two", { ctrlKey: true });
  expect(host.querySelectorAll("article.selected")).toHaveLength(2);
  await click("three", { shiftKey: true });
  expect(host.querySelectorAll("article.selected")).toHaveLength(2);
  await key("a", true); expect(host.querySelectorAll("article.selected")).toHaveLength(3);
  await key("Escape"); expect(host.querySelectorAll("article.selected")).toHaveLength(0);
});

it("우클릭은 고른 묶음을 유지하고 목적지 있는 held·retrying만 승낙한다", async () => {
  await render([item("one"), item("two", "retrying"), rows[2], item("four", "copying")]);
  await key("a", true); await context();
  expect(document.querySelector(".preview-menu")).not.toBeNull();
  expect(menuButton("폴더에 넣기").textContent).toContain("2장");
  expect(menuButton("원본 위치 열기")).toBeUndefined();
  await menuClick("폴더에 넣기");
  expect(mocks.control).toHaveBeenCalledWith("approve", [{ sync_id: "one", revision: "rev-one" }, { sync_id: "two", revision: "rev-two" }], undefined, "context");
  expect(mocks.flash).toHaveBeenCalledWith("1장은 폴더를 정하세요");
});

it("Enter·Del은 카드 영역에서만 동작하고 삭제 취소는 요청하지 않는다", async () => {
  await render(); await click("one");
  await act(async () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect(mocks.control).not.toHaveBeenCalled();
  await key("Enter"); expect(mocks.control).toHaveBeenCalledTimes(1);
  mocks.control.mockClear(); vi.mocked(confirm).mockReturnValueOnce(false);
  await key("Delete"); expect(mocks.control).not.toHaveBeenCalled();
  expect(confirm).toHaveBeenCalledWith("보관 대기에서 삭제합니다. 이 PC 파일과 이미 복사된 파일은 남습니다.");
  await key("Delete"); expect(mocks.control).toHaveBeenCalledWith("remove", [{ sync_id: "one", revision: "rev-one" }], undefined, "context");
});

it("크게 보기·정보·원본 복사·위치·다운로드는 카드 사본 경로를 쓴다", async () => {
  await render(); await context(); await menuClick("크게 보기"); expect(preview.mock.calls[0][0].url).toBe("/api/assets/file?project=imports&path=one.png");
  await context(); await menuClick("정보"); expect(info).toHaveBeenCalledWith(expect.objectContaining({ project: "imports", node: expect.objectContaining({ path: "one.png" }) }));
  await context(); await menuClick("원본 복사"); expect(mocks.copy).toHaveBeenCalledWith("imports", ["one.png"]);
  await context(); await menuClick("원본 위치 열기"); expect(mocks.reveal).toHaveBeenCalledWith("imports", "one.png");
  await context(); await menuClick("다운로드"); expect(mocks.download).toHaveBeenCalledWith("imports/one.png", "one.png", undefined, false, expect.any(Object));
});

it("폴더 바꾸기는 최근·현재 프로젝트·다른 폴더를 제공하며 줄만 재지정한다", async () => {
  mocks.control.mockResolvedValue({ results: [{ result: "retargeted" }], worker: { enabled: true } });
  await render(); await context(); await menuClick("폴더 바꾸기");
  expect(document.body.textContent).toContain("최근"); expect(document.body.textContent).toContain("지금 프로젝트 폴더들");
  await menuClick("P / folder");
  expect(mocks.control).toHaveBeenCalledWith("retarget", [{ sync_id: "one", revision: "rev-one" }], { project: "P", dir: "folder" }, "context");
  await context(); await menuClick("폴더 바꾸기");
  const select = document.querySelector<HTMLSelectElement>('select[aria-label="다른 폴더 고르기"]')!;
  await act(async () => { select.value = "Q"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  await menuClick("Q / other");
  expect(mocks.control).toHaveBeenLastCalledWith("retarget", expect.any(Array), { project: "Q", dir: "other" }, "context");
});

it("카드 전체 끌기는 기존 참조와 대기열 ID·버전을 함께 싣고 사이드바가 대기열 표식을 먼저 받는다", async () => {
  await render();
  const data = new Map<string, string>();
  const transfer = { setData: (key: string, value: string) => data.set(key, value), getData: (key: string) => data.get(key) ?? "", types: [] as string[], files: [new File(["one"], "one.png")], items: [], effectAllowed: "" };
  const drag = new Event("dragstart", { bubbles: true }); Object.defineProperty(drag, "dataTransfer", { value: transfer });
  act(() => card("one").dispatchEvent(drag));
  expect(JSON.parse(data.get(DRAG_TYPES.asset)!)[0].file_path).toBe("asset:imports|one.png");
  expect(JSON.parse(data.get(DRAG_TYPES.assetDestination)!)).toEqual({ context: "context", items: [{ sync_id: "one", revision: "rev-one" }] });
  transfer.types = ["Files", ...data.keys()];
  const files = vi.fn(), generations = vi.fn(), retarget = vi.fn();
  act(() => root.render(<AssetsSidebar project="P" folderKind="manual" typeFilter={null} dir="" meta={{}} sourceOnly={false}
    onRoot={() => {}} loading={false} tree={tree} expanded={new Set()} onToggleDir={() => {}} onSelectDir={() => {}}
    onDropFiles={files} onDropGenerations={generations} onDropDestinations={retarget} />));
  const drop = new Event("drop", { bubbles: true, cancelable: true }); Object.defineProperty(drop, "dataTransfer", { value: transfer });
  act(() => host.querySelector(".assets-root-row")!.dispatchEvent(drop));
  expect(retarget).toHaveBeenCalledWith("context", [{ sync_id: "one", revision: "rev-one" }], "");
  expect(files).not.toHaveBeenCalled(); expect(generations).not.toHaveBeenCalled();
});

it("진행·완료·삭제·실패·연결 문제를 구분하며 빈 줄은 렌더하지 않는다", async () => {
  await render([item("one", "copying"), item("two", "ready"), item("three", "removed"), item("four", "retrying"), { ...item("five", "retrying"), errorCode: "asset_root_unreachable" }]);
  expect(host.querySelectorAll(".asset-local-progress")).toHaveLength(1);
  expect(host.textContent).toContain("보냄 ✓"); expect(host.textContent).toContain("삭제");
  expect(host.textContent).toContain("올리기 실패 · 다시 올리기"); expect(host.textContent).toContain("폴더 연결을 확인하세요");
  expect(card("five").textContent).toContain("→ P / folder");
  await render([]); expect(host.querySelector("section")).toBeNull();
});

it("새 화면은 모든 프로젝트의 held를 복원하고 지난 ready는 되살리지 않는다", async () => {
  mocks.status.mockResolvedValue({ context: "context", destinations: [
    { sync_id: "one", state: "held", project_name: "Other", original_name: "one.png", file_path: "asset:imports|one.png", media_type: "image", asset_content_id: "sha256:one", revision: "rev", destination_valid: true },
    { sync_id: "old", state: "ready", project_name: "P" },
  ] });
  let zone!: ReturnType<typeof useAssetDropImport>;
  const imported = vi.fn();
  function Host() { zone = useAssetDropImport({ project: "P", dir: "", onImported: imported }); return <LocalImportCards items={zone.localImports} onPreview={preview} />; }
  await act(async () => root.render(<Host />));
  expect(zone.localImports.map(item => item.id)).toEqual(["one"]);
  expect(host.textContent).toContain("→ Other"); expect(imported).not.toHaveBeenCalled();
  mocks.status.mockResolvedValue({ context: "context", destinations: [{ sync_id: "one", state: "ready", project_name: "Other", target_name: "one.png" }] });
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(host.textContent).toContain("보냄 ✓"); expect(mocks.flash).toHaveBeenCalledWith("보관했어요");
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(zone.localImports).toHaveLength(0);
});

it("일꾼이 꺼져 있으면 승낙 예약과 복사 미시작을 알리고 삭제 성공만 1초 표시한다", async () => {
  const held = { sync_id: "one", state: "held", project_name: "P", original_name: "one.png", file_path: "asset:imports|one.png",
    media_type: "image", asset_content_id: "sha256:one", revision: "rev", destination_valid: true };
  mocks.status.mockResolvedValue({ context: "context", destinations: [held] });
  let zone!: ReturnType<typeof useAssetDropImport>;
  const imported = vi.fn();
  function Host() { zone = useAssetDropImport({ project: "P", dir: "", onImported: imported }); return <LocalImportCards items={zone.localImports} onPreview={preview} />; }
  await act(async () => root.render(<Host />));
  mocks.control.mockResolvedValue({ results: [{ sync_id: "one", result: "approved" }], worker: { enabled: false, reason: "no_proxy" } });
  await act(async () => { await zone.controlDestinations("approve", [{ sync_id: "one", revision: "rev" }]); });
  expect(mocks.flash).toHaveBeenCalledWith("1장 보관을 예약했어요");
  expect(mocks.flash).toHaveBeenCalledWith("복사 일꾼이 꺼져 있어 예약만 했어요. 일꾼이 켜져야 복사가 시작됩니다");
  mocks.control.mockResolvedValue({ results: [{ sync_id: "one", result: "removed" }], worker: { enabled: false } });
  mocks.status.mockResolvedValue({ context: "context", destinations: [] });
  await act(async () => { await zone.controlDestinations("remove", [{ sync_id: "one", revision: "rev" }]); });
  expect(host.textContent).toContain("삭제");
  await act(async () => { await vi.advanceTimersByTimeAsync(999); }); expect(host.querySelector("section")).not.toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(1); }); expect(host.querySelector("section")).toBeNull();
});

it("계정·서버 문맥이 이벤트 없이 바뀌어도 낡은 카드를 버리고 현재 목록 조회를 이어간다", async () => {
  const row = (id: string) => ({ sync_id: id, state: "held", project_name: "P", original_name: `${id}.png`,
    file_path: `asset:imports|${id}.png`, media_type: "image", asset_content_id: `sha256:${id}`, revision: "rev", destination_valid: true });
  mocks.status.mockResolvedValue({ context: "old-context", destinations: [row("one")] });
  let zone!: ReturnType<typeof useAssetDropImport>;
  const imported = vi.fn();
  function Host() { zone = useAssetDropImport({ project: "P", dir: "", onImported: imported }); return null; }
  await act(async () => root.render(<Host />));
  expect(zone.localImports[0].id).toBe("one");
  mocks.epoch++;
  mocks.status.mockResolvedValue({ context: "new-context", destinations: [row("two")] });
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(zone.localImports.map(item => item.id)).toEqual(["two"]);
});
