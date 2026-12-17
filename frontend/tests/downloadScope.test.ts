// @vitest-environment jsdom
import { Blob as NodeBlob } from "node:buffer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ save: vi.fn(), post: vi.fn(), flash: vi.fn() }));
vi.mock("../src/lib/downloadDir", () => ({ saveToDownloadDir: mocks.save }));
vi.mock("../src/lib/assetBroadcast", () => ({ postAssetsUpdated: mocks.post }));
vi.mock("../src/lib/flash", () => ({ flashMsg: mocks.flash }));
import { downloadGeneration, downloadMany, downloadOne, downloadZip, fetchBlob, type DownloadScope } from "../src/lib/download";
import { setLang } from "../src/lib/i18n";
import { assertOperationContextCurrent, captureOperationContext } from "../src/app/operationContext";
import { setAccountScope } from "../src/lib/accountScope";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const scope = (): DownloadScope => {
  const context = captureOperationContext({ scope: "unknown", id: null, name: null });
  return { context, assertCurrent: () => assertOperationContextCurrent(context) };
};
const response = () => ({ ok: true, blob: async () => new Blob(["bytes"]) });
async function flush() { for (let i = 0; i < 8; i++) await Promise.resolve(); }
beforeEach(() => {
  vi.useFakeTimers(); mocks.save.mockReset(); mocks.post.mockReset(); mocks.flash.mockReset();
  mocks.save.mockResolvedValue(true); setAccountScope("download-test-a");
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response()));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it.each(["ko", "en"] as const)("단일 파일의 다운로드 시작·중복·임시 이름 안내를 번역한다 (%s)", async lang => {
  setLang(lang);
  try {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ names: {} }));
    const run = () => downloadGeneration("/media/a.png", "a", "a.png");
    expect(await Promise.all([run(), run()])).toEqual([true, true]);
    expect(mocks.save).toHaveBeenCalledOnce();
    expect(mocks.flash.mock.calls.map(([message]) => message)).toEqual(lang === "ko" ? [
      "1개 다운로드 시작", "이미 받는 중입니다",
      "번호를 받지 못해 임시 이름으로 받았습니다 — 계속되면 프로젝트의 렌더 폴더 연결을 확인하세요",
    ] : [
      "Starting download of 1 file", "Already downloading this file",
      "This file was given a temporary name because no number was available. If this continues, check the project's render folder connection.",
    ]);
  } finally { setLang("ko"); }
});

it("직접 저장 실패 안내를 영어로 표시하고 파일 이름은 그대로 둔다", async () => {
  setLang("en");
  try {
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    vi.mocked(fetch).mockResolvedValue(new Response(null, { status: 404 }));
    expect(await downloadOne("https://example.invalid/a.png", "a$&b.png")).toBe(false);
    expect(mocks.flash).toHaveBeenLastCalledWith("Could not save a$&b.png directly. Opened it in a new tab.");
  } finally { setLang("ko"); }
});

it("선택 막대 ZIP은 저장 직후 계정이 바뀌어도 성공을 유지하고 칸만 문맥 변경을 보고한다", async () => {
  vi.stubGlobal("Blob", NodeBlob);
  mocks.save.mockImplementation(async () => { setAccountScope("download-test-b"); return true; });
  const items = [{ url: "/media/a.png", name: "a.png", genId: "a" }];
  expect(await downloadZip(items, "manual.zip", undefined, scope().context)).toEqual({ ok: 1, failed: 0, parts: 1, oversized: 0 });
  setAccountScope("download-test-a");
  const panel = { ...scope(), onOutcome: vi.fn() };
  expect(await downloadZip(items, "panel.zip", undefined, panel.context, panel)).toMatchObject({ reason: "context_changed" });
  expect(panel.onOutcome).not.toHaveBeenCalled();
  expect(mocks.save).toHaveBeenCalledTimes(2);
});

const zipItems = ["a", "b", "c", "d"].map(genId => ({ url: "/" + genId, name: genId, genId }));

it.each(["save", "progress"])("ZIP 첫 조각을 저장한 뒤 계정이 바뀌면 앞 조각만 성공으로 남긴다 (%s)", async when => {
  vi.stubGlobal("Blob", NodeBlob);
  const panel = { ...scope(), onOutcome: vi.fn() };
  if (when === "save") mocks.save.mockImplementationOnce(async () => { setAccountScope("download-test-b"); return true; });
  const progress = (done: number) => { if (when === "progress" && done === 2) setAccountScope("download-test-b"); };
  const result = await downloadZip(zipItems, "z.zip", progress, panel.context, panel, 110);
  expect(result).toEqual({ ok: 1, failed: 3, parts: 1, oversized: 0, reason: "context_changed" });
  expect(panel.onOutcome.mock.calls).toEqual([["a", "saved"]]);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(mocks.save).toHaveBeenCalledExactlyOnceWith("z_1.zip", expect.any(NodeBlob), expect.any(Function));
});

it("ZIP 조각마다 폴더가 없으면 브라우저에 요청하고 주소를 해제한다", async () => {
  vi.stubGlobal("Blob", NodeBlob);
  mocks.save.mockResolvedValue(false);
  const panel = { ...scope(), onOutcome: vi.fn() };
  const createObjectURL = vi.fn().mockReturnValueOnce("blob:first").mockReturnValueOnce("blob:second");
  const revokeObjectURL = vi.fn();
  vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL }));
  const names: string[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { names.push(this.download); });
  expect(await downloadZip(zipItems.slice(0, 2), "z.zip", undefined, panel.context, panel, 110))
    .toEqual({ ok: 2, failed: 0, parts: 2, oversized: 0 });
  expect(names).toEqual(["z_1.zip", "z_2.zip"]);
  expect(mocks.save.mock.calls.map(([name]) => name)).toEqual(names);
  expect(panel.onOutcome.mock.calls).toEqual([["a", "requested"], ["b", "requested"]]);
  await vi.advanceTimersByTimeAsync(1000);
  expect(revokeObjectURL.mock.calls).toEqual([["blob:first"], ["blob:second"]]);
  expect(mocks.post).not.toHaveBeenCalled();
});

it.each([undefined, "generation"])("문맥이 바뀐 fetch 실패는 proxy/직접 폴백을 시작하지 않는다 (gen=%s)", async (genId) => {
  const request = deferred<ReturnType<typeof response>>(); const fetcher = vi.fn().mockReturnValue(request.promise); vi.stubGlobal("fetch", fetcher);
  const guard = scope(); const result = fetchBlob("https://cdn.example/a.png", "a.png", genId, { assertCurrent: guard.assertCurrent });
  const settled = expect(result).rejects.toThrow("계정 또는 서버");
  setAccountScope("download-test-b"); request.reject(new Error("offline"));
  await settled; expect(fetcher).toHaveBeenCalledTimes(1);
});

it("응답 body를 받는 동안 계정이 바뀌면 파일을 저장하지 않는다", async () => {
  const bytes = deferred<Blob>(); vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, blob: () => bytes.promise }));
  const result = downloadOne("/api/assets/file?project=imports&path=a.png", "a.png", undefined, false, scope());
  const settled = expect(result).rejects.toThrow("계정 또는 서버"); await flush();
  setAccountScope("download-test-b"); bytes.resolve(new Blob(["old bytes"])); await settled;
  expect(mocks.save).not.toHaveBeenCalled(); expect(mocks.post).not.toHaveBeenCalled();
});

it("폴더 저장의 기존 guard에 전달하고 대기 중 변경되면 브라우저 링크로 우회하지 않는다", async () => {
  const permission = deferred<void>(); const write = vi.fn(); const anchor = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  mocks.save.mockImplementation(async (_name: string, _blob: Blob, assertCurrent: () => void) => {
    await permission.promise; assertCurrent(); write(); return true;
  });
  const result = downloadOne("/media/a.png", "a.png", undefined, false, scope());
  const settled = expect(result).rejects.toThrow("계정 또는 서버"); await flush();
  expect(mocks.save.mock.calls[0][2]).toBeTypeOf("function");
  setAccountScope("download-test-b"); permission.resolve(); await settled;
  expect(write).not.toHaveBeenCalled(); expect(anchor).not.toHaveBeenCalled();
});

it.each([true, false])("저장 완료 뒤에도 문맥을 확인하여 후속 알림/anchor를 막는다 (saved=%s)", async (saved) => {
  const saving = deferred<boolean>(); mocks.save.mockReturnValue(saving.promise);
  const anchor = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  const result = downloadOne("/media/a.png", "a.png", undefined, false, scope());
  const settled = expect(result).rejects.toThrow("계정 또는 서버"); await flush();
  setAccountScope("download-test-b"); saving.resolve(saved); await settled;
  await vi.advanceTimersByTimeAsync(200);
  expect(anchor).not.toHaveBeenCalled(); expect(mocks.post).not.toHaveBeenCalled();
});

it("저장 뒤 200ms 사이 계정이 바뀌면 새 Assets 화면을 갱신하지 않는다", async () => {
  await expect(downloadOne("/media/a.png", "a.png", undefined, false, scope())).resolves.toBe(true);
  setAccountScope("download-test-b"); await vi.advanceTimersByTimeAsync(200);
  expect(mocks.post).not.toHaveBeenCalled();
});

it("같은 문맥의 같은 파일은 합류하지만 scoped/unscoped 및 다른 계정은 합류하지 않는다", async () => {
  const requests: ReturnType<typeof deferred<ReturnType<typeof response>>>[] = [];
  const fetcher = vi.fn(() => { const item = deferred<ReturnType<typeof response>>(); requests.push(item); return item.promise; });
  vi.stubGlobal("fetch", fetcher);
  const first = downloadOne("/media/a.png", "a.png", undefined, false, scope());
  const same = downloadOne("/media/a.png", "a.png", undefined, false, scope());
  const unscoped = downloadOne("/media/a.png", "a.png");
  expect(fetcher).toHaveBeenCalledTimes(2);
  setAccountScope("download-test-b");
  const otherAccount = downloadOne("/media/a.png", "a.png");
  const results = Promise.allSettled([first, same, unscoped, otherAccount]);
  expect(fetcher).toHaveBeenCalledTimes(3);
  requests.forEach(item => item.resolve(response()));
  expect(await results).toMatchObject([{ status: "rejected" }, { status: "rejected" }, { value: false }, { value: true }]);
  expect(mocks.save).toHaveBeenCalledTimes(1);
});

it.each([true, false])("칸과 막대·다른 칸의 실행 수명은 독립적이다 (칸 선착=%s)", async panelFirst => {
  const request = deferred<ReturnType<typeof response>>();
  vi.mocked(fetch).mockReturnValue(request.promise as Promise<Response>);
  let cancelled = false;
  const panel = { ...scope(), executionId: "one", assertCurrent: () => { if (cancelled) throw new Error("stop"); } };
  const runs = [panel, scope(), { ...scope(), executionId: "two" }];
  if (!panelFirst) runs.reverse();
  const results = Promise.allSettled([...runs, panel].map(run => downloadOne("/a", "a", "a", false, run)));
  cancelled = true;
  request.resolve(response());
  const states = (await results).map(x => x.status);
  expect(states.filter(x => x === "fulfilled")).toHaveLength(2);
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(mocks.save).toHaveBeenCalledTimes(2);
});

it("같은 scoped 문맥의 중복은 저장과 지연 알림이 각각 한 번이다", async () => {
  const request = deferred<ReturnType<typeof response>>(); const fetcher = vi.fn().mockReturnValue(request.promise); vi.stubGlobal("fetch", fetcher);
  const results = Promise.all([downloadOne("/media/a.png", "a.png", undefined, false, scope()), downloadOne("/media/a.png", "a.png", undefined, false, scope())]);
  request.resolve(response()); expect(await results).toEqual([true, true]);
  await vi.advanceTimersByTimeAsync(200);
  expect(fetcher).toHaveBeenCalledTimes(1); expect(mocks.save).toHaveBeenCalledTimes(1); expect(mocks.post).toHaveBeenCalledTimes(1);
});

it.each(["between", "saving", "fallback"])("Files %s 전환 후 다음 파일·저장·새 탭을 중단한다", async mode => {
  const anchor = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  const change = () => setAccountScope("download-test-b");
  if (mode === "fallback") vi.mocked(fetch).mockImplementation(async () => { change(); throw new Error(); });
  if (mode === "saving") mocks.save.mockImplementation(async (_name, _blob, guard) => { change(); guard?.(); return true; });
  const pending = downloadMany([{ url: "https://example.invalid/a", name: "a" }, { url: "/b", name: "b" }], scope());
  const check = pending.catch(error => error);
  await flush();
  if (mode === "between") change();
  await vi.advanceTimersByTimeAsync(600);
  expect((await check).message).toContain("계정 또는 서버");
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(mocks.save).toHaveBeenCalledTimes(mode === "fallback" ? 0 : 1);
  expect(anchor).not.toHaveBeenCalled();
  expect(mocks.post).not.toHaveBeenCalled();
});

it("Files는 지정 폴더 저장과 브라우저 전달을 ID별로 구분한다", async () => {
  const onOutcome = vi.fn();
  mocks.save.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  vi.stubGlobal("URL", class extends URL { static createObjectURL = () => "blob:a"; static revokeObjectURL = () => {}; });
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  const result = downloadMany(["a", "b"].map(genId => ({ genId, name: genId, url: "/media/" + genId })), { ...scope(), onOutcome });
  await vi.advanceTimersByTimeAsync(600);
  await result;
  expect(onOutcome.mock.calls).toEqual([["a", "saved"], ["b", "requested"]]);
});
