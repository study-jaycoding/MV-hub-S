// @vitest-environment jsdom
import * as dialogs from "../src/lib/askConfirm";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LocalImportCards } from "../src/components/assets/LocalImportCards";
import { AssetsSidebar } from "../src/components/assets/AssetsSidebar";
import { AssetsView } from "../src/components/AssetsView";
import type { LocalAssetImport } from "../src/components/assets/useAssetDropImport";
import { useAssetDropImport } from "../src/components/assets/useAssetDropImport";
import { DRAG_TYPES } from "../src/lib/dragTypes";
import { STORAGE_KEYS } from "../src/lib/storageKeys";
import { setLang, t } from "../src/lib/i18n";

const mocks = vi.hoisted(() => ({ status: vi.fn(), control: vi.fn(), copy: vi.fn(), reveal: vi.fn(), download: vi.fn(), flash: vi.fn(), epoch: 0 }));
vi.mock("../src/api", () => ({ api: {
  assetSyncStatus: mocks.status, controlAssetDestinations: mocks.control,
  assetProjects: async () => ({ projects: ["P"], linked: [], default: "P" }),
  assetMeta: async () => ({}), me: async () => ({ creator_uid: "one" }),
  projects: async () => ({ projects: [], unassigned: 0 }), assetMounts: async () => ({ mounts: [] }),
  nativeAssetDragCapabilities: async () => ({}),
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
  vi.useFakeTimers(); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); vi.spyOn(dialogs, "askConfirm").mockResolvedValue(true);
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

it("상태 알약은 그림 위가 아니라 이름 줄 오른쪽에 있고, 골라도 그림 위 체크는 없다(Jay 시안 v3)", async () => {
  await render();
  const pill = card("one").querySelector(".asset-local-pill")!;
  expect(pill.closest(".asset-local-line")).not.toBeNull();
  expect(card("one").querySelector(".asset-local-thumb .asset-local-pill")).toBeNull();
  expect(pill.previousElementSibling?.textContent).toBe("one.png");
  await click("one");
  expect(card("one").classList.contains("selected")).toBe(true);
  expect(card("one").querySelector(".asset-local-check")).toBeNull();
  expect(card("one").textContent).not.toContain("✓");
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
  mocks.control.mockClear(); vi.mocked(dialogs.askConfirm).mockResolvedValueOnce(false);
  await key("Delete"); expect(mocks.control).not.toHaveBeenCalled();
  expect(dialogs.askConfirm).toHaveBeenCalledWith("보관 대기에서 삭제합니다. 이 PC 파일과 이미 복사된 파일은 남습니다.", { confirmLabel: "삭제", danger: true });
  await key("Delete"); expect(mocks.control).toHaveBeenCalledWith("remove", [{ sync_id: "one", revision: "rev-one" }], undefined, "context");
});

it("크게 보기·정보·원본 복사·위치·다운로드는 카드 사본 경로를 쓴다", async () => {
  await render(); await context(); await menuClick("크게 보기"); expect(preview.mock.calls[0][0].url).toBe("/api/assets/file?project=imports&path=one.png");
  await context(); await menuClick("정보"); expect(info).toHaveBeenCalledWith(expect.objectContaining({ project: "imports", node: expect.objectContaining({ path: "one.png" }) }));
  await context(); await menuClick("원본 복사"); expect(mocks.copy).toHaveBeenCalledWith("imports", ["one.png"]);
  await context(); await menuClick("원본 위치 열기"); expect(mocks.reveal).toHaveBeenCalledWith("imports", "one.png");
  await context(); await menuClick("다운로드"); expect(mocks.download).toHaveBeenCalledWith("imports/one.png", "one.png", undefined, false, expect.any(Object));
});

it("폴더 바꾸기는 최근·프로젝트 칸·폴더 트리를 제공하며 줄만 재지정한다(Jay 시안 v3 B)", async () => {
  mocks.control.mockResolvedValue({ results: [{ result: "retargeted" }], worker: { enabled: true } });
  await render(); await context(); await menuClick("폴더 바꾸기");
  expect(document.querySelector("select")).toBeNull(); // 기본 고르기 칸 없음
  expect(document.querySelector(".asset-local-project-name")?.textContent).toBe("P"); // 카드가 지금 들어갈 프로젝트부터
  expect(document.querySelector(".asset-local-tree-row.current")?.textContent).toBe("Folder지금");
  await menuClick("Folder");
  expect(mocks.control).toHaveBeenCalledWith("retarget", [{ sync_id: "one", revision: "rev-one" }], { project: "P", dir: "folder" }, "context");
  await context(); await menuClick("폴더 바꾸기");
  expect(document.querySelector(".asset-local-recent")?.textContent).toBe("P › folder");
  await act(async () => document.querySelector<HTMLButtonElement>(".asset-local-project")!.click());
  await act(async () => [...document.querySelectorAll<HTMLButtonElement>(".asset-local-project-list [role=option]")].find(option => option.textContent?.startsWith("Q"))!.click());
  expect(document.querySelector(".asset-local-project-name")?.textContent).toBe("Q");
  await menuClick("Other");
  expect(mocks.control).toHaveBeenLastCalledWith("retarget", expect.any(Array), { project: "Q", dir: "other" }, "context");
});

it("폴더 바꾸기 — 위쪽 칸과 같은 색, imp/cap·찾을 수 없는 폴더는 빼고, 지금 폴더 갈래만 펼친다", async () => {
  const nested = [{ name: "A", path: "a", type: "dir" as const, children: [{ name: "B", path: "a/b", type: "dir" as const }] }, { name: "C", path: "c", type: "dir" as const }];
  const deep = { ...item("one"), dir: "a/b" };
  await act(async () => root.render(<LocalImportCards items={[deep]} onPreview={preview} onControl={mocks.control} project="P" tree={nested}
    projects={["P", "Q", "R", "imp/cap"]} linkedProjects={new Set(["Q"])} missingProjects={["R"]} />));
  await context(); await menuClick("폴더 바꾸기");
  expect(document.querySelector(".asset-local-project .asset-local-project-name")?.className).toContain("kind-manual");
  const rows = () => [...document.querySelectorAll(".asset-local-tree-row")].map(row => row.textContent);
  expect(rows()).toEqual(["최상위 폴더", "▾A", "B지금", "C"]);
  await act(async () => document.querySelector<HTMLButtonElement>('.asset-local-tree-chev[aria-expanded="true"]')!.click());
  expect(rows()).toEqual(["최상위 폴더", "▸A", "C"]);
  await act(async () => document.querySelector<HTMLButtonElement>(".asset-local-project")!.click());
  const options = [...document.querySelectorAll(".asset-local-project-list [role=option]")];
  expect(options.map(option => option.querySelector(".asset-local-project-name")!.textContent)).toEqual(["P", "Q"]);
  expect(options[1].querySelector(".asset-local-project-name")!.className).toContain("kind-linked");
  expect(options.map(option => option.querySelector(".asset-local-kind-note")!.textContent)).toEqual(["직접 추가", "프로젝트 설정"]);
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
  await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
  expect(mocks.status).toHaveBeenCalledTimes(1);
  mocks.status.mockResolvedValue({ context: "context", destinations: [{ sync_id: "one", state: "ready", project_name: "Other", target_name: "one.png" }] });
  await act(async () => { window.dispatchEvent(new Event("focus")); });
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

it("계정·서버 문맥이 이벤트 없이 바뀌어도 창 복귀 때 낡은 카드를 버리고 현재 목록을 조회한다", async () => {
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
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(zone.localImports.map(item => item.id)).toEqual(["two"]);
});

it("다른 창의 일반 저장은 무시하고 계정 변경·저장소 초기화만 모아서 재조회한다", async () => {
  mocks.status.mockResolvedValue({ context: "context", destinations: [] });
  function Host() { useAssetDropImport({ project: "P", dir: "", onImported: () => {} }); return null; }
  await act(async () => root.render(<Host />));
  const change = (key: string | null) => window.dispatchEvent(new StorageEvent("storage", { key }));
  await act(async () => { change(STORAGE_KEYS.assetsDrag); await vi.advanceTimersByTimeAsync(5000); });
  expect(mocks.status).toHaveBeenCalledTimes(1);
  await act(async () => {
    change(STORAGE_KEYS.activeAccount); change(STORAGE_KEYS.authToken);
    await vi.advanceTimersByTimeAsync(100);
    change(STORAGE_KEYS.hubLogoutAt);
    await vi.advanceTimersByTimeAsync(149);
  });
  expect(mocks.status).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(mocks.status).toHaveBeenCalledTimes(2);
  await act(async () => { change(null); await vi.advanceTimersByTimeAsync(150); });
  expect(mocks.status).toHaveBeenCalledTimes(3);
});

it("내부 폴더로 바꾸기 거절은 별도 안내를 한 번 표시한다", async () => {
  mocks.status.mockResolvedValue({ context: "context", destinations: [] });
  mocks.control.mockResolvedValue({ results: [{ sync_id: "one", result: "rejected", code: "asset_destination_internal" }] });
  let zone!: ReturnType<typeof useAssetDropImport>;
  function Host() { zone = useAssetDropImport({ project: "P", dir: "", onImported: () => {} }); return null; }
  await act(async () => root.render(<Host />));
  await act(async () => { await zone.controlDestinations("retarget", [{ sync_id: "one", revision: "rev" }], { project: "imports", dir: "" }); });
  expect(mocks.flash).toHaveBeenCalledExactlyOnceWith("보관 대상을 내부 폴더로 바꿀 수 없어요");
  expect(mocks.status).toHaveBeenCalledTimes(2);
});

it("영어 화면에서 메뉴와 내부 폴더 안내를 영어로 표시한다", () => {
  setLang("en");
  try {
    for (const label of ["정보", "원본 복사", "붙이기 Ctrl+V", "보관 대상을 내부 폴더로 바꿀 수 없어요"]) expect(t(label)).not.toMatch(/[가-힣]/);
  } finally { setLang("ko"); }
});

it("다른 폴더의 대기 카드와 현재 빈 폴더 안내를 함께 보여준다", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("Unexpected network"))));
  localStorage.setItem("ch.assets.dir", "other");
  mocks.status.mockResolvedValue({ context: "context", destinations: [{ sync_id: "one", state: "held", project_name: "P",
    relative_dir: "elsewhere", original_name: "one.png", file_path: "asset:imports|one.png", media_type: "image", asset_content_id: "sha256:one", revision: "rev" }] });
  await act(async () => root.render(<AssetsView onInfo={info} onPreview={preview} />));
  expect(card("one").textContent).toContain("→ P / elsewhere");
  expect(host.querySelector(".assets-empty")?.textContent).toBe("이 폴더에 미디어가 없습니다.");
});

// 12-15 묶음 리뷰 R5 — 화면 아래에서 폴더 바꾸기를 펼치면 메뉴가 길어져 화면 밖으로 나갔다(높이 350 고정으로 자리를 셈)
it("폴더 바꾸기를 펼쳐 메뉴가 길어지면 실제 높이로 다시 자리를 잡아 화면 안에 둔다", async () => {
  const tall = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("asset-local-menu") ? (this.querySelector(".asset-local-submenu") ? 600 : 300) : 0;
  });
  try {
    await render();
    await act(async () => card("one").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 80, clientY: window.innerHeight - 40, cancelable: true })));
    const menu = () => document.querySelector<HTMLElement>(".asset-local-menu")!;
    expect(parseFloat(menu().style.top)).toBe(window.innerHeight - 300 - 4);
    await menuClick("폴더 바꾸기");
    expect(parseFloat(menu().style.top)).toBe(window.innerHeight - 600 - 4);
  } finally {
    tall.mockRestore();
  }
});
it("선택과 메뉴를 연 뒤 목적지가 바뀌면 새 버전으로 승낙하지 않는다", async () => {
  await render(); await click("one"); await context();
  await render([{ ...item("one"), revision: "new", dir: "new" }]);
  await key("Enter");
  expect(mocks.control).not.toHaveBeenCalled();
  expect(menuButton("폴더에 넣기")).toBeUndefined();
  expect(card("one").getAttribute("aria-selected")).toBe("false");
  await click("one"); await key("Enter");
  expect(mocks.control.mock.calls[0][1][0].revision).toBe("new");
});

it("삭제를 묻는 동안 그 카드의 상태가 바뀌면 지우지 않고 까닭을 알린다", async () => {
  const notice = vi.spyOn(dialogs, "askNotice").mockResolvedValue();
  let answer!: (yes: boolean) => void;
  vi.mocked(dialogs.askConfirm).mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
  await render(); await context(); await menuClick("삭제");
  await render([{ ...item("one"), state: "queued" }]);
  await act(async () => answer(true));
  expect(mocks.control).not.toHaveBeenCalled();
  expect(notice).toHaveBeenCalledWith(expect.stringContaining("실행하지 않았습니다"));
  notice.mockRestore();
});

it("원본 복사는 20개 제한과 실제 제외 수를 알리고 프로젝트 간 덮어쓰기를 막는다", async () => {
  for (const n of [20, 21]) {
    await render(Array.from({ length: n }, (_, i) => item(String(i))));
    await key("a", true); await context("0");
    expect(menuButton("원본 복사").textContent).toContain("20개");
    mocks.copy.mockResolvedValueOnce({ count: n === 20 ? 20 : 19, skipped: 1 });
    await menuClick("원본 복사");
    expect(mocks.flash).toHaveBeenLastCalledWith(expect.stringMatching(n === 20 ? /20개.*0개/ : /19개.*2개/));
  }
  await render([item("one"), { ...item("two"), sourceProject: "captures" }]);
  await key("a", true); await context(); await menuClick("원본 복사");
  expect(mocks.copy).toHaveBeenCalledTimes(2);
  expect(mocks.flash).toHaveBeenLastCalledWith(expect.stringContaining("프로젝트"));
  mocks.copy.mockRejectedValueOnce(new Error("failed"));
  await click("one"); await context(); await menuClick("원본 복사");
  expect(mocks.flash).toHaveBeenLastCalledWith(expect.stringContaining("failed"));
});

let zoneUnderTest: ReturnType<typeof useAssetDropImport>;
function BatchHost({ id = "team" }) {
  zoneUnderTest = useAssetDropImport({ project: "P", dir: "", workspaceId: id, onImported: () => {} });
  return null;
}
const selections = (n: number) => Array.from({ length: n }, (_, i) => ({ sync_id: String(i), revision: "r" + i }));
it.each([["approve", 2000], ["remove", 2001], ["retarget", 4001]] as const)(
  "%s %i건은 2000개씩 보내고 버전과 합쳐진 ID를 보존한다", async (action, n) => {
    const items = selections(n);
    mocks.status.mockResolvedValue({ context: "ctx", destinations: [] });
    await act(async () => root.render(<BatchHost />));
    mocks.control.mockImplementation(async (_, __, batch) => ({
      results: batch.map(({ sync_id }: { sync_id: string }) => ({ sync_id, result: action + (action === "retarget" ? "ed" : "d"), canonical_sync_id: "kept" })),
      worker: { enabled: true },
    }));
    await act(async () => {
      const result = await zoneUnderTest.controlDestinations(action, items, action === "retarget" ? { project: "P", dir: "next" } : undefined);
      expect(result?.results).toHaveLength(n);
      expect(result?.results.at(-1)?.canonical_sync_id).toBe("kept");
    });
    expect(mocks.control.mock.calls.map(call => call[2].length)).toEqual(n === 2000 ? [2000] : n === 2001 ? [2000, 1] : [2000, 2000, 1]);
    expect(mocks.control.mock.calls.flatMap(call => call[2])).toEqual(items);
    if (action === "retarget") expect(mocks.control.mock.calls[0][4]).toBe("team");
  });

it.each(["failure", "account", "workspace"])("분할 중 %s 발생 시 재시도와 후속 요청을 멈춘다", async mode => {
  const items = selections(4001);
  mocks.status.mockResolvedValue({ context: "ctx", destinations: [] });
  await act(async () => root.render(<BatchHost />));
  let resolve!: (result: unknown) => void;
  mocks.control.mockImplementationOnce(() => new Promise(done => { resolve = done; })).mockRejectedValueOnce(new Error("fail"));
  const pending = zoneUnderTest.controlDestinations("retarget", items, { project: "P", dir: "" });
  if (mode === "account") mocks.epoch++;
  if (mode === "workspace") await act(async () => root.render(<BatchHost id="other" />));
  await act(async () => {
    resolve({ results: items.slice(0, 2000).map(({ sync_id }, i) => ({ sync_id, result: i ? "retargeted" : "rejected" })), worker: { enabled: true } });
    await pending;
  });
  expect(mocks.control).toHaveBeenCalledTimes(mode === "failure" ? 2 : 1);
  expect(mocks.control.mock.calls[0][2]).toHaveLength(2000);
  if (mode === "failure") expect(mocks.flash).toHaveBeenCalledWith(expect.stringMatching(/1999.*1.*2001/));
});

it("AssetsView 메뉴와 사이드바는 팀 ID를 보내고 끌기 뒤 버전·작업공간 변경을 거절한다", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("Unexpected network"))));
  const workspace = (id: string) => localStorage.setItem(STORAGE_KEYS.workspaceContext, JSON.stringify({ scope: "team", id }));
  workspace("team");
  const status = (revision: string) => ({ context: "ctx", destinations: [{ sync_id: "one", state: "held", project_name: "P",
    relative_dir: "elsewhere", original_name: "one.png", file_path: "asset:imports|one.png", media_type: "image", asset_content_id: "sha256:one", revision }] });
  mocks.status.mockResolvedValue(status("r1"));
  mocks.control.mockResolvedValue({ results: [{ sync_id: "one", result: "retargeted" }], worker: { enabled: true } });
  await act(async () => root.render(<AssetsView onInfo={info} onPreview={preview} />));
  await context(); await menuClick("폴더 바꾸기"); await menuClick("최상위 폴더");
  const data = new Map<string, string>();
  const dataTransfer = { setData: (k: string, v: string) => data.set(k, v), getData: (k: string) => data.get(k), get types() { return [...data.keys()]; } };
  const drag = () => act(() => { card("one").dispatchEvent(Object.assign(new Event("dragstart", { bubbles: true }), { dataTransfer })); });
  const drop = () => act(async () => { host.querySelector(".assets-root-row")!.dispatchEvent(Object.assign(new Event("drop", { bubbles: true }), { dataTransfer })); });
  drag(); await drop();
  expect(mocks.control.mock.calls.map(call => [call[0], call[1], call[2][0].revision, call[4]])).toEqual([
    ["retarget", "ctx", "r1", "team"], ["retarget", "ctx", "r1", "team"],
  ]);
  drag();
  mocks.status.mockResolvedValue(status("r2"));
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  await drop();
  drag(); workspace("new");
  await act(async () => { window.dispatchEvent(new StorageEvent("storage", { key: STORAGE_KEYS.workspaceContext })); });
  await drop();
  expect(mocks.control).toHaveBeenCalledTimes(2);
});
