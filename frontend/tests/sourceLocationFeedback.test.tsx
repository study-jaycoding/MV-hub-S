// @vitest-environment jsdom
import * as dialogs from "../src/lib/askConfirm";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AssetCell } from "../src/components/assets/AssetCell";
import { AssetFolderGrid } from "../src/components/assets/AssetFolderGrid";
import { copyAssetFiles } from "../src/components/assets/assetsViewModel";
import { InfoPopup } from "../src/components/InfoPopup";
import { api } from "../src/api";
import { flashMsg } from "../src/lib/flash";
import { HttpError } from "../src/lib/http";
import { getLang, setLang } from "../src/lib/i18n";
import type { AssetMeta, AssetNode } from "../src/types";

vi.mock("../src/api", () => ({ api: {
  assetFileUrl: (project: string, path: string) => `/files/${project}/${path}`, assetThumbUrl: (project: string, path: string) => `/thumbs/${project}/${path}`,
  revealAsset: vi.fn(),
} }));
vi.mock("../src/lib/flash", () => ({ flashMsg: vi.fn() }));
vi.mock("../src/lib/modelCatalog", () => ({ useModelDisplayName: () => (name: string) => name }));
const noop = () => {};
const node: AssetNode = { name: "fixture.png", path: "folder/fixture.png", type: "image" };
const meta: AssetMeta = { is_source: false, source_name: null, tags: [], comment: null, color: null, comment_count: 0, has_unread: false };
let root: Root, host: HTMLDivElement, previousLang: ReturnType<typeof getLang>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(dialogs, "askNotice").mockResolvedValue(undefined);
  previousLang = getLang();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => {
  act(() => { root.unmount(); setLang(previousLang); });
  host.remove(); vi.clearAllMocks(); vi.unstubAllGlobals();
});
function renderRoute(route: string) {
  if (route === "folder-list" || route === "folder-table") {
    act(() => root.render(<AssetFolderGrid project="fixture" groups={[]} directFiles={[node]} scale={1} fit="contain"
      layout={route === "folder-list" ? "list" : "table"} scrollRef={null} onScroll={noop}
      onEnter={noop} onOpenTab={noop} onPreview={noop} />));
    return host.querySelector<HTMLButtonElement>(".assets-source-path")!;
  }
  if (route === "info") {
    act(() => root.render(<InfoPopup target={{ kind: "file", project: "fixture", node, meta, x: 0, y: 0 }} onClose={noop} onPreview={noop} />));
    return host.querySelector<HTMLButtonElement>(".info-path-btn")!;
  }
  act(() => root.render(<AssetCell project="fixture" node={node} idx={0} layout={route as "grid" | "list"} scale={1} fit="contain" selected={false} focused={false} meta={meta} editingTag={false}
    onS={noop} onT={noop} onC={noop} onTagsReplace={noop} onBulkTagAdd={noop} onBulkTagRemove={noop} onTagCancel={noop} onInfo={noop} onExportDrag={noop} />));
  return route === "list" ? host.querySelector<HTMLButtonElement>(".cd-path")!
    : [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "📂")!;
}
// 12회차(조작 규칙 39 — '뗀 것을 놓치면 남는 상태'): 타일에 마우스를 올리면 재생하고 mouseleave 에 멈춘다. 올린 채 창을 떠나면
//  mouseleave 가 오지 않아, 소리가 있는 오디오가 다른 창에서도 계속 났다. (이 파일의 AssetCell 틀을 빌려 쓴다.)
it("Assets 타일의 호버 재생 — 올린 채 창을 떠나거나 탭이 숨으면 멈추고, 벗어난 뒤에는 창의 blur 를 듣지 않는다", () => {
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  try {
    act(() => root.render(<AssetCell project="fixture" node={{ name: "voice.mp3", path: "folder/voice.mp3", type: "audio" }} idx={0} layout="grid" scale={1} fit="contain" selected={false} focused={false} meta={meta} editingTag={false}
      onS={noop} onT={noop} onC={noop} onTagsReplace={noop} onBulkTagAdd={noop} onBulkTagRemove={noop} onTagCancel={noop} onInfo={noop} onExportDrag={noop} />));
    const tile = host.querySelector<HTMLElement>(".asset-media")!;
    const audio = host.querySelector("audio")!;
    const over = () => act(() => { tile.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
    const out = () => act(() => { tile.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })); });
    over();
    expect(play).toHaveBeenCalledTimes(1);
    audio.currentTime = 3;
    act(() => { window.dispatchEvent(new Event("blur")); }); // 올린 채 다른 창으로
    expect(pause).toHaveBeenCalledTimes(1);
    expect(audio.currentTime).toBe(0);
    act(() => { document.dispatchEvent(new Event("visibilitychange")); }); // 보이는 채의 통지는 아니다
    expect(pause).toHaveBeenCalledTimes(1);
    hidden.mockReturnValue(true);
    act(() => { document.dispatchEvent(new Event("visibilitychange")); }); // 탭이 숨었다
    expect(pause).toHaveBeenCalledTimes(2);
    out(); // 벗어나면 멈추고(전부터) 리스너를 뗀다
    expect(pause).toHaveBeenCalledTimes(3);
    act(() => { window.dispatchEvent(new Event("blur")); document.dispatchEvent(new Event("visibilitychange")); });
    expect(pause).toHaveBeenCalledTimes(3);
    // 다시 올린 채 셀이 사라져도(스크롤) 리스너를 남기지 않는다 — 벗어남 없이 들어온 것으로 두 번 와도 한 번만 건다
    const added = vi.spyOn(window, "addEventListener");
    const removed = vi.spyOn(window, "removeEventListener");
    const blurs = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.filter((call) => call[0] === "blur").length;
    over();
    over();
    act(() => root.unmount());
    expect([blurs(added), blurs(removed)]).toEqual([1, 1]);
    added.mockRestore(); removed.mockRestore();
    root = createRoot(host);
  } finally {
    play.mockRestore(); pause.mockRestore(); hidden.mockRestore();
  }
});

// 13회차(조작 규칙 40): 📋 는 원본을 받아 드래그용 data:URL 로 타일의 그림에 심는다. 셀의 key 는 상대경로라 프로젝트를 바꾸면 경로가 같은
//  다른 파일에 셀이 그대로 다시 쓰인다 — 받아 오는 사이(또는 받은 뒤)에 파일이 바뀌면 새 파일의 이름 아래 앞 파일의 그림이 보였다.
it("Assets 타일의 복사용 그림 — 받아 오는 사이나 받은 뒤에 셀의 파일이 바뀌면 앞 파일의 그림을 새 파일에 보이지 않는다", async () => {
  let finishFetch!: (value: unknown) => void;
  vi.stubGlobal("fetch", vi.fn(() => new Promise((resolve) => { finishFetch = resolve; })));
  const cell = (project: string) => <AssetCell project={project} node={node} idx={0} layout="grid" scale={1} fit="contain" selected={false} focused={false} meta={meta} editingTag={false}
    onS={noop} onT={noop} onC={noop} onTagsReplace={noop} onBulkTagAdd={noop} onBulkTagRemove={noop} onTagCancel={noop} onInfo={noop} onExportDrag={noop} />;
  const image = () => host.querySelector<HTMLImageElement>(".asset-media img")!;
  const copy = () => [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => ["📋", "…", "✓", "⚠"].includes(button.textContent?.trim() || ""))!;
  const settle = () => act(async () => { for (let i = 0; i < 12; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)); });
  const blob = { ok: true, blob: async () => new Blob(["A"], { type: "image/png" }) };
  act(() => root.render(cell("A")));
  expect(image().getAttribute("src")).toBe("/thumbs/A/folder/fixture.png");
  await act(async () => { copy().click(); });
  act(() => root.render(cell("B"))); // 받아 오는 사이에 프로젝트를 바꿨다 — 같은 경로의 다른 파일
  await act(async () => { finishFetch(blob); });
  await settle();
  expect(image().getAttribute("src")).toBe("/thumbs/B/folder/fixture.png"); // B 의 썸네일 그대로 — 전엔 A 의 원본(data:)이 B 의 이름 아래 보였다
  // 받은 뒤에 바뀌는 경우: 지금 파일에서 복사해 심은 다음 파일이 바뀌면 걷는다
  await act(async () => { copy().click(); });
  await act(async () => { finishFetch(blob); });
  await settle();
  expect(image().getAttribute("src")!.startsWith("data:")).toBe(true);
  act(() => root.render(cell("A")));
  await settle();
  expect(image().getAttribute("src")!.startsWith("data:")).toBe(false);
});

const failures = [
  [new HttpError(404, "raw", "private/file"), "원본 파일이나 프로젝트를 찾을 수 없습니다.", "The source file or project could not be found."],
  [new HttpError(403, "raw", "private/auth"), "원본 위치를 열 권한이 없습니다.", "You do not have permission to open the source location."],
  [new HttpError(500, "raw", "private/explorer"), "파일 탐색기를 열지 못했습니다.", "Could not open the file browser."],
  [new Error("private/internal"), "원본 위치를 열지 못했습니다. 연결 상태와 파일 위치를 확인해 주세요.", "Could not open the source location. Check the connection and file location."],
] as const;
for (const route of ["grid", "list", "info", "folder-list", "folder-table"]) {
  for (const lang of ["ko", "en"] as const) {
    it.each(failures)(route + " " + lang + " 원본 열기 실패를 비차단 안내로 통일 (%#)", async (error, ko, en) => {
      act(() => setLang(lang));
      vi.mocked(api.revealAsset).mockRejectedValue(error);
      const button = renderRoute(route);
      await act(async () => button.click());
      expect(api.revealAsset).toHaveBeenCalledExactlyOnceWith("fixture", "folder/fixture.png");
      expect(flashMsg).toHaveBeenCalledExactlyOnceWith(lang === "ko" ? ko : en);
      expect(dialogs.askNotice).not.toHaveBeenCalled();
      expect(button.title).toBe(lang === "ko" ? "원본 위치 열기 (탐색기)" : "Open source location (file browser)");
    });
    it(route + " " + lang + " 원본 열기 성공은 동일 API 1회·오류 없음", async () => {
      act(() => setLang(lang));
      vi.mocked(api.revealAsset).mockResolvedValue({ ok: true });
      const button = renderRoute(route);
      await act(async () => button.click());
      expect(api.revealAsset).toHaveBeenCalledExactlyOnceWith("fixture", "folder/fixture.png");
      expect(flashMsg).not.toHaveBeenCalled();
      expect(dialogs.askNotice).not.toHaveBeenCalled();
    });
  }
}

// 15회차(조작 규칙 42): 여러 장을 고르고 📋 를 누르면 서버가 OS 클립보드에 파일들을 올린다 — 한 번에 올리는 수에 상한이 있고(20개)
//  미디어가 아닌 파일은 건너뛴다. 전엔 서버가 돌려준 수를 버려, 21개를 고르면 20개만 올라가는데 타일은 '21개 복사됨'이라고 했다.
it("Assets 타일의 여러 장 복사 — 실제로 올라간 수로 알리고, 고른 수보다 적으면 따로 알린다", async () => {
  const copy = vi.fn<(path: string) => Promise<{ asked: number; copied: number }>>();
  act(() => root.render(<AssetCell project="fixture" node={node} idx={0} layout="grid" scale={1} fit="contain" selected focused={false} meta={meta} editingTag={false}
    selectedCount={21} onCopyFiles={copy}
    onS={noop} onT={noop} onC={noop} onTagsReplace={noop} onBulkTagAdd={noop} onBulkTagRemove={noop} onTagCancel={noop} onInfo={noop} onExportDrag={noop} />));
  const button = () => [...host.querySelectorAll<HTMLButtonElement>("button.ov-icon")].find((item) => item.title.includes("복사"))!;
  expect(button().title).toBe("선택한 21개 복사 → 대화창에서 Ctrl+V");
  copy.mockResolvedValueOnce({ asked: 21, copied: 20 });
  await act(async () => { button().click(); });
  expect(copy).toHaveBeenCalledExactlyOnceWith("folder/fixture.png");
  expect(button().title).toBe("20개 복사됨! 대화창에서 Ctrl+V"); // 전엔 21개
  expect(flashMsg).toHaveBeenCalledExactlyOnceWith("21개 중 20개만 복사했습니다 — 한 번에 올릴 수 있는 수를 넘었거나, 올릴 수 없는 파일이 섞였습니다.");
  copy.mockResolvedValueOnce({ asked: 21, copied: 21 }); // 다 올라갔으면 따로 알리지 않는다
  await act(async () => { button().click(); });
  expect(button().title).toBe("21개 복사됨! 대화창에서 Ctrl+V");
  expect(flashMsg).toHaveBeenCalledTimes(1);
});

it("Assets 여러 장 복사 — 올리려던 수와 서버가 실제로 올린 수를 같이 돌려준다(화면의 수는 서버의 count 다)", async () => {
  const files = ["a.png", "b.png", "c.png"].map((name) => ({ name, path: name, type: "image" }) as AssetNode);
  const copy = vi.fn(async () => ({ ok: true, count: 2, skipped: 1 }));
  await expect(copyAssetFiles({ project: "P", files, selected: new Set([0, 1, 2]), path: "b.png" }, copy)).resolves.toEqual({ asked: 3, copied: 2 });
  expect(copy).toHaveBeenCalledExactlyOnceWith("P", ["a.png", "b.png", "c.png"]);
  // 고른 묶음 밖의 파일에서 누르면 그 파일 하나다
  await expect(copyAssetFiles({ project: "P", files, selected: new Set([0, 1]), path: "c.png" }, copy)).resolves.toEqual({ asked: 1, copied: 2 });
  expect(copy).toHaveBeenLastCalledWith("P", ["c.png"]);
});

// Codex 코드 리뷰(P3): 한 장 복사(브라우저 클립보드)의 끝난 표시가 남아 있는 동안 선택이 늘면, 여러 장 문구가 '0개 복사됨'이 됐다.
it("Assets 한 장 복사 뒤 선택이 늘어도 끝난 표시는 복사한 수(1개)를 말한다", async () => {
  vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
  const cell = (selectedCount?: number) => <AssetCell project="fixture" node={node} idx={0} layout="grid" scale={1} fit="contain" selected focused={false} meta={meta} editingTag={false}
    selectedCount={selectedCount}
    onS={noop} onT={noop} onC={noop} onTagsReplace={noop} onBulkTagAdd={noop} onBulkTagRemove={noop} onTagCancel={noop} onInfo={noop} onExportDrag={noop} />;
  // 클립보드 쓰기가 되는 곳 — jsdom 에는 클립보드가 없어 흉내 낸다(없는 곳은 아래 시험)
  vi.stubGlobal("ClipboardItem", class { constructor(readonly items: unknown) {} });
  vi.stubGlobal("navigator", { ...navigator, clipboard: { write: vi.fn().mockResolvedValue(undefined) } });
  act(() => root.render(cell()));
  const button = () => [...host.querySelectorAll<HTMLButtonElement>("button.ov-icon")].find((item) => ["📋", "…", "✓", "⚠"].includes(item.textContent?.trim() || ""))!;
  await act(async () => { button().click(); });
  expect(button().textContent?.trim()).toBe("✓");
  act(() => root.render(cell(2))); // 끝난 표시가 남은 채 다른 파일을 Ctrl+클릭
  expect(button().title).toBe("1개 복사됨! 대화창에서 Ctrl+V");
});

// 59회차(Codex): 클립보드를 쓸 수 없는 곳(없음·ClipboardItem 없음)에서도 ✓ 와 'Ctrl+V' 안내를 띄워, 붙이면 예전 클립보드가 붙었다.
it("Assets 한 장 복사 — 클립보드를 쓸 수 없는 곳이면 ✓ 가 아니라 실패로 알린다(끌어 놓기 준비는 그대로)", async () => {
  vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
  act(() => root.render(<AssetCell project="fixture" node={node} idx={0} layout="grid" scale={1} fit="contain" selected focused={false} meta={meta} editingTag={false}
    onS={noop} onT={noop} onC={noop} onTagsReplace={noop} onBulkTagAdd={noop} onBulkTagRemove={noop} onTagCancel={noop} onInfo={noop} onExportDrag={noop} />));
  const button = () => [...host.querySelectorAll<HTMLButtonElement>("button.ov-icon")].find((item) => ["📋", "…", "✓", "⚠"].includes(item.textContent?.trim() || ""))!;
  await act(async () => { button().click(); }); // jsdom 에는 클립보드가 없다
  expect(button().textContent?.trim()).toBe("⚠");
});
