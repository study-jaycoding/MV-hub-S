// @vitest-environment jsdom
// 아직 KT 에만 있는 결과를 끌 때 — 저장이 끝난 뒤 저장된 파일로 끌기를 시작한다(Jay 12-24).
import { beforeEach, expect, it, vi } from "vitest";
import { prepareNativeGenerationDrag } from "../src/components/assets/exportDrag";
import { ktResultPrefix } from "../src/lib/ktResult";

const mocks = vi.hoisted(() => ({ native: vi.fn(), flash: vi.fn(), save: vi.fn() }));
vi.mock("../src/api", () => ({ api: { nativeGenerationDrag: mocks.native } }));
vi.mock("../src/lib/flash", () => ({ flashMsg: mocks.flash }));
vi.mock("../src/lib/ktResult", async original => ({ ...await original<typeof import("../src/lib/ktResult")>(), saveKtResult: mocks.save }));

const KT = ktResultPrefix + "a".repeat(64);
const starts = () => mocks.native.mock.calls.filter(call => call[1] === false && !call[4]?.cacheOnly);
let finishSave: (path: string) => void, failSave: (error: Error) => void;

beforeEach(() => {
  mocks.native.mockReset().mockImplementation(async (_ids, prepare, _time, _signal, options) =>
    prepare || options?.cacheOnly ? { ready: true, files: 1 } : { dropped: true });
  mocks.flash.mockReset();
  mocks.save.mockReset().mockImplementation(() => new Promise((yes, no) => { finishSave = yes; failSave = no; }));
});

it("저장이 끝난 뒤 저장된 파일 주소와 새 번호로 끌기를 시작한다", async () => {
  const pick = { generation_id: "g", file_path: KT }, other = { generation_id: "h", file_path: "/media/h.png" };
  const drag = prepareNativeGenerationDrag([], undefined, { generationAssets: [pick, other],
    orderedItems: [{ kind: "generation", ...pick }, { kind: "asset", project: "p", path: "a.png" }] });
  const first = mocks.native.mock.calls[0][4].dragId;
  const pending = drag.start();
  await vi.waitFor(() => expect(mocks.save).toHaveBeenCalledWith(KT));
  expect(starts()).toHaveLength(0);
  finishSave("/media/kt-g.png");
  await pending;
  expect(starts()).toHaveLength(1);
  const sent = starts()[0][4];
  expect(sent.generationAssets).toEqual([{ generation_id: "g", file_path: "/media/kt-g.png" }, other]);
  expect(sent.orderedItems).toEqual([{ kind: "generation", generation_id: "g", file_path: "/media/kt-g.png" }, { kind: "asset", project: "p", path: "a.png" }]);
  expect(sent.dragId).not.toBe(first);
  // 같은 번호로 저장된 자리를 먼저 확인했다
  expect(mocks.native.mock.calls.some(call => call[4]?.cacheOnly && call[4].dragId === sent.dragId)).toBe(true);
  expect(sent).not.toHaveProperty("ktPaths");
  await drag.start(); // 저장한 뒤에는 다시 저장하지 않는다
  expect(mocks.save).toHaveBeenCalledTimes(1);
  expect(starts()).toHaveLength(2);
  drag.cancel();
});

it.each([["놓으면", new MouseEvent("mouseup")], ["Esc 를 누르면", new KeyboardEvent("keydown", { key: "Escape" })],
  ["창 밖에서 놓고 안 누른 채 돌아오면", new MouseEvent("mousemove", { buttons: 0 })], ["새로 누르면", new MouseEvent("mousedown", { buttons: 1 })],
  ["다른 창으로 가면", new Event("blur")]])(
  "저장하는 동안 %s 저장을 기다리지 않고 끝나 다음 끌기를 막지 않는다", async (_name, event) => {
    const drag = prepareNativeGenerationDrag(["g"], undefined, { cacheOnly: true, grabbedId: "g", ktPaths: [KT, "/media/x.png"] });
    const pending = drag.start();
    window.dispatchEvent(event);
    await pending; // 저장은 아직 안 끝났다
    expect(starts()).toHaveLength(0);
    expect(mocks.flash).toHaveBeenCalledWith("KT 결과를 저장하는 중입니다. 저장되면 다시 끌어 주세요.");
    drag.cancel();
    const next = prepareNativeGenerationDrag(["h"]);
    await next.start();
    expect(starts()).toHaveLength(1);
    finishSave("/media/kt-g.png");
    await Promise.resolve();
    expect(starts()).toHaveLength(1);
    next.cancel();
  });

it("저장된 자리를 확인하는 동안 놓고 바로 다시 끌면 새 번호로 확인이 끝난 뒤 시작한다", async () => {
  const drag = prepareNativeGenerationDrag(["g"], undefined, { grabbedId: "g", ktPaths: [KT] });
  await Promise.resolve();
  const checks: (() => void)[] = [];
  mocks.native.mockImplementation((_ids, prepare, _time, _signal, options) => options?.discardPrepared || !(prepare || options?.cacheOnly)
    ? Promise.resolve({ dropped: true }) : new Promise(yes => { checks.push(() => yes({ ready: true, files: 1 })); }));
  const first = drag.start();
  finishSave("/media/kt-g.png");
  await vi.waitFor(() => expect(checks).toHaveLength(1));
  window.dispatchEvent(new MouseEvent("mouseup"));
  await first;
  expect(starts()).toHaveLength(0);
  const abandoned = mocks.native.mock.lastCall![4].dragId;
  const again = drag.start();
  finishSave("/media/kt-g.png");
  await vi.waitFor(() => expect(checks).toHaveLength(2));
  expect(starts()).toHaveLength(0);
  checks[1]();
  await again;
  expect(starts()).toHaveLength(1);
  expect(starts()[0][4].dragId).not.toBe(abandoned);
  drag.cancel();
});

it.each([["요청이 실패하면", () => Promise.reject(new Error("offline"))], ["자리가 없으면", () => Promise.resolve({ ready: false, files: 0 })]])(
  "저장된 자리 확인 %s 시작하지 않고, 다시 끌면 된다", async (_name, answer) => {
    const drag = prepareNativeGenerationDrag(["g"], undefined, { grabbedId: "g", ktPaths: [KT] });
    await Promise.resolve();
    mocks.native.mockImplementationOnce(answer);
    const pending = drag.start();
    finishSave("/media/kt-g.png");
    await pending;
    expect(starts()).toHaveLength(0);
    expect(mocks.flash).toHaveBeenCalledWith("KT 결과를 저장했습니다. 다시 끌어 주세요.");
    const next = prepareNativeGenerationDrag(["g"], undefined, { grabbedId: "g", ktPaths: [KT] });
    const again = next.start();
    finishSave("/media/kt-g.png");
    await again;
    expect(starts()).toHaveLength(1);
    next.cancel();
  });

it("누른 채 움직이는 동안은 계속 기다린다", async () => {
  const drag = prepareNativeGenerationDrag(["g"], undefined, { cacheOnly: true, grabbedId: "g", ktPaths: [KT] });
  const pending = drag.start();
  window.dispatchEvent(new MouseEvent("mousemove", { buttons: 1 }));
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift" }));
  finishSave("/media/kt-g.png");
  await pending;
  expect(starts()).toHaveLength(1);
  drag.cancel();
});

it("저장하지 못하면 이유만 알리고, 다음 끌기를 막지 않는다", async () => {
  const drag = prepareNativeGenerationDrag(["g"], undefined, { cacheOnly: true, grabbedId: "g", ktPaths: [KT] });
  const pending = drag.start();
  failSave(new Error("KT에 결과 없음"));
  await pending;
  expect(starts()).toHaveLength(0);
  expect(mocks.flash).toHaveBeenCalledWith("KT에 결과 없음");
  drag.cancel();
  const next = prepareNativeGenerationDrag(["h"]);
  await next.start();
  expect(starts()).toHaveLength(1);
  next.cancel();
});

it("저장하는 동안 취소되면 아무것도 시작하지 않는다", async () => {
  const drag = prepareNativeGenerationDrag(["g"], undefined, { cacheOnly: true, grabbedId: "g", ktPaths: [KT] });
  const pending = drag.start();
  drag.cancel();
  await pending; // 저장 응답을 기다리지 않는다
  finishSave("/media/kt-g.png");
  await Promise.resolve();
  expect(starts()).toHaveLength(0);
  expect(mocks.flash).not.toHaveBeenCalled();
});

it("KT 결과가 없으면 기다리지 않고 바로 시작한다", () => {
  const drag = prepareNativeGenerationDrag(["g"], undefined, { cacheOnly: true, grabbedId: "g", ktPaths: ["/media/x.png"] });
  void drag.start();
  expect(starts()).toHaveLength(1);
  expect(mocks.save).not.toHaveBeenCalled();
  drag.cancel();
});
