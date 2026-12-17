// @vitest-environment jsdom
// 여러 장 다운로드 Files / ZIP 고르기(Jay 12-14 시안 v4) — 선택 막대 ⤓ 다운로드의 작은 창.
import { invalidateOperationContext } from "../src/app/operationContext";
import { API_PAUSED_MESSAGE, setApiPause } from "../src/lib/http";
import * as download from "../src/lib/download";
import { useGenerationUtilityActions } from "../src/lib/useGenerationUtilityActions";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BoardSelectionActionBar, LibrarySelectionActionBar } from "../src/components/app/SelectionActionBar";
import { setLang } from "../src/lib/i18n";
import type { Generation } from "../src/types";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); localStorage.clear(); setLang("ko");
  host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); setLang("ko"); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const gen = (id: string, type?: "image" | "video" | "audio") =>
  ({ id, deleted: false, status: type ? "done" : "running", assets: type ? [{ type, file_path: `/media/${id}` }] : [] }) as unknown as Generation;
const noop = () => {};
const renderBoard = (selected: Generation[], onDownload = vi.fn()) => {
  act(() => root.render(<BoardSelectionActionBar selected={selected} projects={[]} onShare={noop} onDownload={onDownload}
    onCompare={noop} onAssign={noop} onDelete={noop} />));
  return onDownload;
};
const downloadButton = () => [...host.querySelectorAll<HTMLButtonElement>(".select-bar > button")].find((b) => b.textContent === "⤓ 다운로드")!;
const pop = () => document.querySelector<HTMLElement>(".dl-pick");
const act$ = (label: string) => [...pop()!.querySelectorAll<HTMLButtonElement>(".dl-pick-act")].find((b) => b.textContent === label)!;

it("받을 것이 2개 이상이면 단추 위에 종류별 개수 + 제외 수 + Files / ZIP — 처음엔 Files 가 지난번(라임·초점)", () => {
  const selected = [gen("a", "image"), gen("b", "image"), gen("c", "video"), gen("d")];
  const onDownload = renderBoard(selected);
  act(() => downloadButton().click());
  expect(onDownload).not.toHaveBeenCalled();
  expect(downloadButton().getAttribute("aria-expanded")).toBe("true");
  expect(pop()!.querySelector(".dl-pick-hd")!.textContent).toBe("이미지 2영상 1받기1개 제외");
  expect([...pop()!.querySelectorAll(".dl-pick-act")].map((b) => [b.textContent, b.classList.contains("last")]))
    .toEqual([["Files", true], ["ZIP", false]]);
  expect(document.activeElement).toBe(act$("Files"));
});

it("ZIP 을 누르면 (선택, 'zip') 으로 넘기고 닫는다 — 다음에 열면 ZIP 이 지난번", () => {
  const selected = [gen("a", "image"), gen("b", "video")];
  const onDownload = renderBoard(selected);
  act(() => downloadButton().click());
  act(() => act$("ZIP").click());
  expect(onDownload).toHaveBeenCalledExactlyOnceWith(selected, "zip");
  expect(pop()).toBeNull();
  act(() => downloadButton().click());
  expect(act$("ZIP").classList.contains("last")).toBe(true);
  act(() => act$("Files").click());
  expect(onDownload).toHaveBeenLastCalledWith(selected, "files");
});

it("받을 것이 0~1개면 묻지 않고 지금처럼 바로 받는다", () => {
  const selected = [gen("a", "image"), gen("b")];
  const onDownload = renderBoard(selected);
  act(() => downloadButton().click());
  expect(onDownload).toHaveBeenCalledExactlyOnceWith(selected);
  expect(pop()).toBeNull();
  expect(downloadButton().hasAttribute("aria-expanded")).toBe(false);
});

it("Esc 는 받지 않고 닫는다 · 라이브러리 막대도 같은 창 · 영어 화면에 한글 없음", () => {
  const selected = [gen("a", "audio"), gen("b", "audio")];
  const onDownload = vi.fn();
  act(() => root.render(<LibrarySelectionActionBar selectedCount={2} selectedGenerations={selected} projects={[]} onShare={noop}
    onDownload={onDownload} onResolveTransfer={noop} onResolveRetry={null} resolveRetryProjectName="" resolveTransferBusy={false}
    resolveTransferPendingCount={0} onCompare={noop} onAssign={noop} onDelete={noop} onRestore={noop} onPurge={noop} />));
  act(() => downloadButton().click());
  expect(pop()!.querySelector(".dl-pick-hd")!.textContent).toBe("오디오 2받기");
  act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(pop()).toBeNull();
  expect(onDownload).not.toHaveBeenCalled();
  act(() => setLang("en"));
  act(() => [...host.querySelectorAll<HTMLButtonElement>(".select-bar > button")].find((b) => b.textContent === "⤓ Download")!.click());
  expect(pop()!.textContent).not.toMatch(/[가-힣]/);
});

it.each(["ko", "en"] as const)("선택 막대 ZIP — 분할·큰 파일·일반 실패·문맥 변경을 구분한다 (%s)", async lang => {
  setLang(lang);
  const flash = vi.fn();
  let actions!: ReturnType<typeof useGenerationUtilityActions>;
  function Host() { actions = useGenerationUtilityActions({ flash, openRecipe: noop }); return null; }
  act(() => root.render(<Host />));
  vi.spyOn(download, "nameGenerationItems").mockImplementation(async items => ({ items, notice: null }));
  vi.spyOn(download, "downloadZip")
    .mockResolvedValueOnce({ ok: 2, failed: 2, parts: 2, oversized: 1 })
    .mockResolvedValueOnce({ ok: 1, failed: 3, parts: 1, oversized: 0, reason: "context_changed" })
    .mockResolvedValueOnce({ ok: 0, failed: 4, parts: 0, oversized: 4 });
  const run = () => actions.bulkDownload(["a", "b", "c", "d"].map(id => gen(id, "video")), "zip");
  await run();
  expect(flash).toHaveBeenLastCalledWith(expect.stringMatching(lang === "ko"
    ? /ZIP 2개.*받지 못한 파일 1개.*용량 초과로 1개.*Files/ : /2 ZIPs.*not downloaded: 1.*size: 1.*Files/));
  await run();
  expect(flash).toHaveBeenLastCalledWith(expect.stringMatching(lang === "ko"
    ? /계정.*서버.*멈췄.*1개.*3개/ : /account or server changed.*ZIP: 1.*not downloaded: 3/));
  await run();
  expect(flash).toHaveBeenLastCalledWith(expect.stringMatching(lang === "ko" ? /용량 초과로 4개.*Files/ : /size: 4.*Files/));
  if (lang === "en") expect(flash.mock.calls.flat().join(" ")).not.toMatch(/[가-힣]/);
});

it.each(["ko", "en"] as const)("선택 막대 ZIP — 번호가 없는 파일은 Files와 같은 렌더 폴더 안내를 붙인다 (%s)", async lang => {
  setLang(lang);
  const flash = vi.fn();
  let actions!: ReturnType<typeof useGenerationUtilityActions>;
  function Host() { actions = useGenerationUtilityActions({ flash, openRecipe: noop }); return null; }
  act(() => root.render(<Host />));
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ names: { a: { name: "a.png", numbered: true } } })));
  vi.spyOn(download, "downloadMany").mockResolvedValue({ ok: 2, failed: 0 });
  vi.spyOn(download, "downloadZip").mockResolvedValue({ ok: 2, failed: 0, parts: 2, oversized: 0 });
  const list = [gen("a", "image"), gen("b", "image")];
  await actions.bulkDownload(list, "files");
  const notice = flash.mock.lastCall![0];
  expect(notice).toMatch(lang === "ko" ? /1개는 번호.*렌더 폴더 연결을 확인하세요/ : /1.*render folder/i);
  await actions.bulkDownload(list, "zip");
  expect(flash.mock.lastCall![0]).toContain(notice);
  expect(flash.mock.lastCall![0]).toMatch(lang === "ko" ? /ZIP 2개/ : /2 ZIPs/);
});

it.each(["files", "zip"] as const)("로그아웃으로 중단한 %s도 API 멈춤 안내를 쓴다", async mode => {
  const flash = vi.fn();
  let actions!: ReturnType<typeof useGenerationUtilityActions>;
  function Host() { actions = useGenerationUtilityActions({ flash, openRecipe: noop }); return null; }
  act(() => root.render(<Host />));
  vi.stubGlobal("fetch", vi.fn());
  setApiPause("hub");
  try {
    await actions.bulkDownload([gen("a", "image"), gen("b", "image")], mode);
    expect(flash).toHaveBeenLastCalledWith(API_PAUSED_MESSAGE);
    expect(fetch).not.toHaveBeenCalled();
  } finally { setApiPause(null); }
});

it("Files 이름 조회 중 전환하면 다음 이름 묶음과 파일 요청 없이 중단을 알린다", async () => {
  const flash = vi.fn();
  let actions!: ReturnType<typeof useGenerationUtilityActions>;
  function Host() { actions = useGenerationUtilityActions({ flash, openRecipe: noop }); return null; }
  act(() => root.render(<Host />));
  const fetcher = vi.fn(async () => {
    invalidateOperationContext();
    return new Response('{"names":{}}', { headers: { "Content-Type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetcher);
  const pending = actions.bulkDownload(Array.from({ length: 201 }, (_, i) => gen(String(i), "image")), "files");
  await pending;
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(flash).toHaveBeenLastCalledWith(expect.stringMatching(/계정.*서버.*멈췄/));
});
