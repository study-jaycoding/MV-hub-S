// @vitest-environment jsdom
// 카드 우클릭 — 더 들어갈 곳(폴더)이 있으면 그 폴더 창, 없으면 메뉴(Jay 12-14 시안 deepest_menu_v1).
//  생성 격자(폴더 없는 카드·폴더 창 안 카드) · 캔버스 생성 노드(이름표 없음) · 생성 카드 메뉴의 줄(다빈치로 보내기 = 고른 묶음, 못 보내면 흐림).
//  어셋 파일 카드·폴더 창 안 카드의 메뉴는 tests/assetFolderTabs.test.tsx 의 우클릭 시험이 본다.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ThumbnailGrid } from "../src/components/ThumbnailGrid";
import { GenerationCardMenu, type GenerationMenuState } from "../src/components/common/CardMenu";
import { HistoryBoardNode } from "../src/components/history/HistoryBoardNode";
import { APP_EVENTS } from "../src/lib/appEvents";
import type { Generation } from "../src/types";

const dl = vi.hoisted(() => ({ downloadGeneration: vi.fn(async () => true), flashMsg: vi.fn() }));
vi.mock("virtua", async () => {
  const { forwardRef, useImperativeHandle } = await import("react");
  return { Virtualizer: forwardRef((props: { data: unknown[]; children: (row: unknown) => React.ReactNode }, ref) => {
    useImperativeHandle(ref, () => ({ scrollToIndex: () => {} }));
    return <>{props.data.map(props.children)}</>;
  }) };
});
vi.mock("../src/api", () => ({ api: { thumbOrRaw: (path: string) => path, mediaUrl: (path: string) => path } }));
vi.mock("../src/lib/useGenerationViewsSynced", () => ({ useGenerationViewsSynced: () => ({ card: {}, asset: {} }) }));
vi.mock("../src/lib/modelCatalog", () => ({
  useModelDisplayName: () => (name: string) => name,
  modelMediaType: (code?: string | null) => (code === "video-model" ? "video" : code === "sound-model" ? "audio" : code ? "image" : undefined),
}));
vi.mock("../src/lib/i18n", () => ({ t: (value: string) => value, useT: () => (value: string) => value }));
vi.mock("../src/components/MediaThumbnail", () => ({ MediaThumbnail: () => <span>thumbnail</span> }));
vi.mock("../src/lib/download", async (orig) => ({ ...(await orig<typeof import("../src/lib/download")>()), downloadGeneration: dl.downloadGeneration }));
vi.mock("../src/lib/flash", async (orig) => ({ ...(await orig<typeof import("../src/lib/flash")>()), flashMsg: dl.flashMsg }));

let host: HTMLDivElement;
let root: Root;
const noop = () => {};
const gen = (id: string, over: Partial<Generation> = {}): Generation => ({
  id, model: "test", prompt: `prompt ${id}`, status: "done", created_at: "2026-12-14T12:00:00Z",
  assets: [{ id: `asset-${id}`, type: "image", file_path: `/media/${id}.png` }],
  tags: [], auto_tags: [], references: [], shared: false, is_mine: true, deleted: false, params: {},
  project_id: "p1", folder_path: null, ...over,
}) as unknown as Generation;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(400);
  HTMLElement.prototype.scrollTo = vi.fn();
  localStorage.clear();
  dl.downloadGeneration.mockClear(); dl.flashMsg.mockClear();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const context = (el: Element) => {
  const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 40, clientY: 50 });
  act(() => { el.dispatchEvent(event); });
  return event.defaultPrevented;
};

function grid(list: Generation[], onOpenFolder?: (g: Generation) => void, onItemMenu?: (g: Generation, x: number, y: number) => void) {
  act(() => root.render(
    <ThumbnailGrid generations={list} tab="my" scale={1} fill layout="grid" groupByDate={false}
      onOpenFolder={onOpenFolder} onItemMenu={onItemMenu}
      selectedIds={new Set()} onSelectedChange={noop} onToggleSelect={noop}
      onSetSource={noop} onSetTags={noop} onOpenComments={noop} onRegenerate={noop}
      onPublish={noop} onUnpublish={noop} onFinalize={noop} onUnfinalize={noop}
      onImport={noop} onRestore={noop} dimDeleted={false} onInfo={noop} onPreview={noop} />,
  ));
}
const cell = (id: string) => host.querySelector<HTMLElement>(`.gen-cell[data-id="${id}"] .card`)!;

it("생성 격자 — 폴더에 든 카드 = 폴더 창, 폴더 없는 카드 = 메뉴(누른 자리), 메뉴를 안 주는 격자는 종전 그대로", () => {
  const folders: string[] = [];
  const menus: [string, number, number][] = [];
  const list = [gen("g1", { folder_path: "e035/c0010" }), gen("g2")];
  grid(list, (g) => folders.push(g.id), (g, x, y) => menus.push([g.id, x, y]));
  expect(context(cell("g1"))).toBe(true);
  expect(context(cell("g2"))).toBe(true);
  expect([folders, menus]).toEqual([["g1"], [["g2", 40, 50]]]);

  // 폴더 창 안 격자(폴더 창을 열 수 없다) — 폴더에 든 카드도 맨 안쪽이라 메뉴
  grid(list, undefined, (g, x, y) => menus.push([g.id, x, y]));
  expect(context(cell("g1"))).toBe(true);
  expect(menus.map(([id]) => id)).toEqual(["g2", "g1"]);

  // 휴지통·편집 탭 창(메뉴를 안 준다) — 폴더 없는 카드는 브라우저 메뉴 그대로
  grid(list, (g) => folders.push(g.id));
  expect(context(cell("g2"))).toBe(false);
  expect(menus).toHaveLength(2);
});

it("캔버스 생성 노드 — 이름표가 붙으면 폴더 창, 없으면 메뉴, 읽기 형태(GPU 덧판)는 어느 쪽도 아니다", () => {
  const onOpenFolder = vi.fn();
  const onItemMenu = vi.fn();
  const base = { x: 0, y: 0, width: 180, height: 180, isRoot: false, isSelected: false, onLine: false, offLine: false, fill: true, disabled: false,
    typeFilter: "all" as const, sharedOnly: false, commentOnly: false, finalOnly: false, sConfirm: null, onSClick: noop,
    onSConfirmYes: noop, onSConfirmNo: noop, onPreview: noop, onInfo: noop, onRegenerate: noop, onOpenFolder, onItemMenu };
  const g = gen("g1", { folder_path: "e035/c0010" });
  act(() => root.render(<HistoryBoardNode {...base} generation={g} folderChip="e035 c0010" />));
  expect(context(host.querySelector(".linb-node")!)).toBe(true);
  act(() => root.render(<HistoryBoardNode {...base} generation={g} />));
  expect(context(host.querySelector(".linb-node")!)).toBe(true);
  expect(onOpenFolder).toHaveBeenCalledTimes(1);
  expect(onItemMenu).toHaveBeenCalledExactlyOnceWith(g, 40, 50, 2);
  act(() => root.render(<HistoryBoardNode {...base} generation={g} mode="read" />));
  expect(context(host.querySelector(".linb-node")!)).toBe(false);
  expect(onItemMenu).toHaveBeenCalledTimes(1);
});

function menu(state: GenerationMenuState, onResolve = vi.fn(), onPreview = vi.fn(), onInfo = vi.fn()) {
  const onClose = vi.fn();
  act(() => root.render(<GenerationCardMenu menu={state} onClose={onClose} onPreview={onPreview} onInfo={onInfo} onResolve={onResolve} />));
  const rows = () => [...document.querySelectorAll<HTMLButtonElement>(".card-menu [data-menu]")];
  const row = (key: string) => document.querySelector<HTMLButtonElement>(`.card-menu [data-menu="${key}"]`)!;
  return { onClose, onResolve, onPreview, onInfo, rows, row };
}

it("생성 카드 메뉴 — 크게 보기·이미지 수정·정보·다운로드·다빈치(구분선 뒤), 고른 묶음이면 묶음을 보낸다", () => {
  const a = gen("a", { folder_path: "e035/c0010" }), b = gen("b", { folder_path: "e035/c0020" });
  const m = menu({ gen: a, group: [a, b], x: 10, y: 20 });
  expect(m.rows().map((el) => el.dataset.menu)).toEqual(["preview", "edit", "info", "download", "resolve"]);
  expect(m.row("resolve").textContent).toBe("다빈치로 보내기 · 2장");
  expect(m.row("resolve").classList.contains("card-menu-resolve")).toBe(true);
  // 제목 줄(프롬프트) 없이 폭 고정 — 장수는 다빈치 줄에만(Jay 12-15 시안 cardmenu_v1)
  expect(document.querySelector(".card-menu .folder-ctx-name")).toBeNull();
  expect(document.querySelector(".card-menu")!.classList.contains("card-menu-fixed")).toBe(true);
  expect(document.querySelector(".card-menu")!.textContent).not.toContain("prompt a");
  act(() => m.row("resolve").click());
  expect(m.onResolve).toHaveBeenCalledExactlyOnceWith([a, b]);
  expect(m.onClose).toHaveBeenCalledTimes(1);

  const n = menu({ gen: a, group: [a], x: 10, y: 20 });
  act(() => n.row("preview").click());
  expect(n.onPreview).toHaveBeenCalledWith(expect.objectContaining({ url: "/media/a.png", type: "image", genId: "a" }));
  act(() => n.row("info").click());
  expect(n.onInfo).toHaveBeenCalledWith({ kind: "generation", gen: a, x: 10, y: 20 });
  act(() => n.row("download").click());
  expect(dl.downloadGeneration).toHaveBeenCalledWith("/media/a.png", "a", "img-a.png"); // 허브가 이름을 못 줄 때의 옛 이름(downloadName)
});

it("생성 카드 메뉴 — 수정 줄(Jay 12-15 시안 editmenu_v1): 이미지·영상은 수정 창을 열고(캔버스 노드면 그 노드), 생성 중은 흐림·이유, 소리는 줄 없음", () => {
  const seen: unknown[] = [];
  const on = (e: Event) => { seen.push((e as CustomEvent).detail); };
  window.addEventListener(APP_EVENTS.partialEdit, on);
  try {
    const img = gen("i");
    const m = menu({ gen: img, group: [img], x: 0, y: 0, sceneId: "s1", cardId: "c1" });
    expect(m.row("edit").textContent).toBe("이미지 수정");
    act(() => m.row("edit").click());
    expect(seen).toEqual([{ genId: "i", mode: "image", sceneId: "s1", cardId: "c1" }]);
    expect(m.onClose).toHaveBeenCalledTimes(1);

    const vid = gen("v", { assets: [{ id: "av", type: "video", file_path: "/media/v.mp4" }] as Generation["assets"] });
    const n = menu({ gen: vid, group: [vid], x: 0, y: 0, sceneId: "@src", cardId: "c2" });
    expect(n.row("edit").textContent).toBe("영상 수정");
    act(() => n.row("edit").click());
    expect(seen[1]).toEqual({ genId: "v", mode: "video" }); // @ 칸은 노드에 붙이지 않는다(정보 창과 같은 규칙)

    const running = gen("r", { status: "running", assets: [], model: "video-model" }); // 파일이 없으면 모델 종류로 가린다
    const r = menu({ gen: running, group: [running], x: 0, y: 0 });
    expect(r.row("edit").textContent).toBe("영상 수정");
    expect(r.row("edit").getAttribute("aria-disabled")).toBe("true");
    act(() => r.row("edit").click());
    expect(dl.flashMsg).toHaveBeenCalledWith("생성이 끝난 뒤 수정할 수 있습니다");
    expect(seen).toHaveLength(2);

    const sound = gen("s", { model: "sound-model", assets: [{ id: "as", type: "audio", file_path: "/media/s.mp3" }] as Generation["assets"] });
    expect(menu({ gen: sound, group: [sound], x: 0, y: 0 }).rows().map((el) => el.dataset.menu)).toEqual(["preview", "info", "download", "resolve"]);
  } finally {
    window.removeEventListener(APP_EVENTS.partialEdit, on);
  }
});

it("생성 카드 메뉴 — 보낼 수 없는 묶음(렌더 중·폴더 없음)은 다빈치 줄이 흐리고, 누르면 이유만 알린다", () => {
  const running = gen("r", { status: "running", folder_path: "e035/c0010", assets: [] });
  const m = menu({ gen: running, group: [running], x: 0, y: 0 });
  expect(m.row("resolve").getAttribute("aria-disabled")).toBe("true");
  expect(m.row("preview").getAttribute("aria-disabled")).toBe("true"); // 원본 파일이 아직 없다
  act(() => m.row("resolve").click());
  expect(m.onResolve).not.toHaveBeenCalled();
  expect(dl.flashMsg).toHaveBeenCalledWith("렌더가 완료된 결과물만 Resolve로 보낼 수 있습니다.");

  const loose = gen("l"); // 폴더가 없는 완료본
  const n = menu({ gen: loose, group: [loose], x: 0, y: 0 });
  expect(n.row("resolve").getAttribute("aria-disabled")).toBe("true");
  expect(n.row("resolve").title).toBe("렌더 폴더 위치가 지정된 결과물만 전송할 수 있습니다.");
});
