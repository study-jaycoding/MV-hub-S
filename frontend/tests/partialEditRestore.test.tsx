// @vitest-environment jsdom
import { DRAG_TYPES } from "../src/lib/dragTypes";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PartialEditHost } from "../src/components/edit/PartialEditHost";
import { frameNote, REGION_INTRO } from "../src/components/edit/editPromptNotes";
import { APP_EVENTS, dispatchAppEvent } from "../src/lib/appEvents";
import { setHubFeatures } from "../src/lib/hubFeatures";
import { invalidateOperationContext } from "../src/app/operationContext";
import type { SavedEditState } from "../src/shared/contracts/editState";

const api = vi.hoisted(() => ({
  editHistory: vi.fn(), editState: vi.fn(), getGeneration: vi.fn(), prepareCreate: vi.fn(),
  uploadCapture: vi.fn(), discardCapture: vi.fn(async () => {}), thumbOrRaw: (url: string) => url, assetThumbUrl: () => "thumb",
}));
const media = vi.hoisted(() => ({ fetchBlob: vi.fn(), denied: new Set<string>() }));
vi.mock("../src/api", () => ({ api }));
vi.mock("../src/lib/download", () => ({ fetchBlob: media.fetchBlob }));
vi.mock("../src/lib/videoFormat", () => ({ probeVideoFormat: async () => null, KLING_VIDEO_EDIT_MODELS: new Set() }));
vi.mock("../src/lib/modelPolicy", () => ({ useModelPolicy: () => ({ allowed: media.denied, status: "ready" }) }));
vi.mock("../src/lib/useModels", () => ({
  MODEL_DISPLAY_NAMES: {},
  sharedCostEstimate: async () => ({ credits: 3 }),
  useModels: (_error: unknown, { initialModel }: { initialModel: string }) => ({
    model: initialModel, paramsModel: initialModel, params: [
      { name: "aspect_ratio", enum: ["1:1"] }, { name: "background" },
      { name: "resolution", enum: ["720p", "1080p"], default: "720p" },
      { name: "bitrate_mode", enum: ["high", "standard"] }, { name: "generate_audio" },
    ],
  }),
}));

const pen = { kind: "pen", erase: false, color: "#112233", size: 4, points: [{ x: 7, y: 5 }, { x: 15, y: 9 }] } as const;
const image = {
  v: 1, kind: "image", w: 500, h: 500, prompt: "  자유 글  ", model: "nano_banana_2_1", params: { aspect_ratio: "1:1" },
  items: [
    { kind: "region", n: 1, x: 10, y: 20, w: 40, h: 50, ops: [{ id: 9, kind: "edit", text: "꽃" }] },
    { kind: "region", n: 2, x: 70, y: 30, w: 60, h: 60, ops: [{ id: 3, kind: "delete" }] },
    pen, { kind: "shape", shape: "rect", color: "#ffffff", size: 3, from: { x: 3, y: 4 }, to: { x: 8, y: 12 } },
    { kind: "text", text: "표시", color: "#123456", at: { x: 60, y: 20 }, size: 16, rot: 30 },
  ],
} as SavedEditState & { kind: "image" };
const video = {
  v: 1, kind: "video", w: 500, h: 500, prompt: "안개", model: "seedance_2_5", frameTime: 1.5,
  params: { resolution: "1080p", aspect_ratio: "auto", mode: "video_edit", duration: 5, bitrate_mode: "standard", generate_audio: false },
  sheets: [{ timeSec: 0.5, items: [pen] }, { timeSec: 1.5, items: [pen] }],
} as SavedEditState & { kind: "video" };
const ctx = { save: vi.fn(), restore: vi.fn(), strokeRect: vi.fn(), setLineDash: vi.fn(), clearRect: vi.fn(),
  drawImage: vi.fn(), beginPath: vi.fn(), arc: vi.fn(), stroke: vi.fn(), fill: vi.fn(), moveTo: vi.fn(),
  lineTo: vi.fn(), fillText: vi.fn(), strokeText: vi.fn(), translate: vi.fn(), rotate: vi.fn() };
let host: HTMLDivElement, root: Root;
const el = (selector: string) => host.querySelector<HTMLButtonElement>(selector)!;
const click = async (selector: string) => act(async () => el(selector).click());
const generate = async () => {
  expect(el(".partial-edit-gen").disabled).toBe(false);
  await click(".partial-edit-gen");
  return api.prepareCreate.mock.calls.at(-1)?.[0];
};
beforeEach(() => {
  vi.clearAllMocks();
  media.denied.clear();
  localStorage.clear();
  setHubFeatures(["edit_state_v1"]);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 500, height: 500, close: vi.fn() })));
  URL.createObjectURL = vi.fn(() => "blob:preview");
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLMediaElement.prototype, "duration", "get").mockReturnValue(5);
  vi.spyOn(HTMLMediaElement.prototype, "src", "set").mockImplementation(function (this: HTMLMediaElement) {
    queueMicrotask(() => this.dispatchEvent(new Event("loadeddata")));
  });
  vi.spyOn(HTMLMediaElement.prototype, "currentTime", "set").mockImplementation(function (this: HTMLMediaElement) {
    queueMicrotask(() => this.dispatchEvent(new Event("seeked")));
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) {
    return { ...ctx, canvas: this } as unknown as CanvasRenderingContext2D;
  });
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(cb => cb(new Blob(["frame"])));
  api.prepareCreate.mockReturnValue(async () => ({ id: "new" }));
  api.uploadCapture.mockResolvedValue({ project: "p", path: "frame.png", reused: true });
  media.fetchBlob.mockResolvedValue(new Blob(["source"]));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  setHubFeatures([]);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function open(state: SavedEditState, { legacy = false, truncated = false, deferred = false, edit = true } = {}) {
  const version = (id: string) => ({
    id, status: "done", created_at: "2026-12-15 10:00:00", job_id: "9abf27e3-e932-4f39-87b0-3c278c6b21c8",
    assets: [{ type: state.kind, file_path: "/" + id }], prompt: "", references: [], model: "nano_banana_3",
  });
  const parent = version("parent");
  const child = { ...version("child"), parent_gen_id: parent.id, has_edit_state: !legacy,
    prompt: REGION_INTRO + "\n1번 상자: 옛 지시\n옛 글",
    references: state.kind === "image" ? [{ type: "image", role: "@Image1", file_path: "/baked" }] : [
      { type: "video", role: "video", file_path: "/parent" },
      ...Array.from({ length: Math.max(state.sheets.length, 1) }, () => ({ type: "image", role: "image_references", file_path: "/frame" })),
      { type: "image", role: "image_references", file_path: "/extra", source: "별" },
      { type: "image", role: "image_references", file_path: "/other", source: "달" },
    ] };
  api.getGeneration.mockImplementation(async id => id === child.id ? child : parent);
  api.editHistory.mockImplementation(async id => ({ focus_id: id, local_source: true, truncated, versions: truncated ? [child] : [parent, child] }));
  if (!deferred) api.editState.mockResolvedValue({ parent_gen_id: parent.id, state });
  await act(async () => root.render(<PartialEditHost workspace={{ scope: "personal", id: null, name: null }} onQueued={vi.fn()} />));
  await act(async () => dispatchAppEvent(APP_EVENTS.partialEdit, { genId: child.id, mode: state.kind }));
  expect(api.editState).not.toHaveBeenCalled();
  if (edit) await click(".pe-edit-ref");
}

it("restores_regions_drawings_and_free_prompt", async () => {
  await open(image);
  expect(api.editState).toHaveBeenCalledWith("child");
  expect(el(".pe-pending")).toBeNull();
  expect(el(".pe-edit-ref").getAttribute("aria-pressed")).toBe("true");
  for (const area of [".pe-region-float", ".pe-prompt"]) {
    const labels = [...host.querySelectorAll(`${area} .pe-region-chip`)].map(c => c.textContent);
    expect(labels).toHaveLength(2);
    expect(labels).toContain("영역 1: 꽃");
    expect(labels).toContain("영역 2 삭제");
  }
  expect(el(".pe-underlay")).toBeNull();
  expect(el(".pe-resend")).toBeNull();
  expect(el('[aria-label="수정 지시"]').textContent).toBe(image.prompt);
  expect(ctx.strokeRect).toHaveBeenCalledWith(10, 20, 40, 50);
  expect(ctx.strokeRect).toHaveBeenCalledWith(3, 4, 5, 8);
  expect(ctx.lineTo).toHaveBeenCalledWith(15, 9);
  expect(ctx.rotate).toHaveBeenCalledWith(Math.PI / 6);
  expect(ctx.fillText).toHaveBeenCalledWith("표시", 0, 0);
});

it("generates_again_from_original_parent", async () => {
  await open(image, { truncated: true });
  expect(api.getGeneration).toHaveBeenCalledWith("parent");
  const { model, params, ...state } = image;
  const body = await generate();
  expect(body.edit_state).toEqual(state);
  expect(body).toMatchObject({ model, params, edit_source_gen_id: "parent", references: [{ role: "@Image1", source_gen_id: "parent" }] });
  expect(body.prompt).toBe(REGION_INTRO + "\n2번 상자 안의 대상을 지우고 주변과 자연스럽게 채워\n1번 상자: 꽃\n자유 글");
});

it("되살린 이름표의 종류를 바꿔도 작업 id·순서와 원래 부모를 유지한다", async () => {
  await open(image);
  await click(".pe-region-float .pe-region-edit");
  expect(el('[aria-label="영역 지시"]').value).toBe("꽃");
  await click('.pe-region-tools [aria-label="삭제"]');
  const body = await generate();
  expect(body.edit_source_gen_id).toBe("parent");
  expect(body.edit_state.items[0].ops).toEqual([{ id: 9, kind: "delete" }]);
  expect(body.edit_state.items[1].ops).toEqual([{ id: 3, kind: "delete" }]);
  expect(body.prompt.indexOf("2번 상자")).toBeLessThan(body.prompt.indexOf("1번 상자"));
});

it("restores_video_frames_options_and_extra_refs", async () => {
  await open(video);
  expect(el(".partial-edit-count").textContent).toBe("2");
  expect(el('[role="slider"][aria-valuenow="1.5"]')).toBeTruthy();
  expect(media.fetchBlob).toHaveBeenCalledWith("/extra", "별");
  const { model, params, ...state } = video;
  const body = await generate();
  expect(body.edit_state).toEqual(state);
  expect(body.params).toEqual(params);
  expect(body.model).toBe(model);
  expect(body.prompt).toBe("안개\n" + frameNote([0.5, 1.5], true));
  expect(body.references.map((r: { file_path: string }) => r.file_path)).toEqual(
    ["/parent", "asset:p|frame.png", "asset:p|frame.png", "/extra", "/other"]);
  expect(api.uploadCapture).toHaveBeenCalledTimes(2);
});

it("restored_extract_unknown_can_recheck", async () => {
  const { HttpError } = await import("../src/lib/http");
  await open({ ...image, model: "nano_banana_3", prompt: "", extractRegionN: 2 });
  api.uploadCapture.mockResolvedValueOnce({ project: "p", path: "new.png", reused: false, discard_token: "capture" });
  api.prepareCreate.mockReturnValueOnce(async () => { throw new Error("offline"); })
    .mockReturnValueOnce(async () => { throw new HttpError(422, "invalid"); });
  const body = await generate();
  expect(el(".partial-edit-gen").textContent).toContain("접수 확인");
  expect(await generate()).toBe(body);
  expect(el(".partial-edit-gen").textContent).toContain("접수 확인");
  expect(await generate()).toBe(body);
  expect(api.prepareCreate).toHaveBeenCalledTimes(3);
  expect(api.uploadCapture).toHaveBeenCalledOnce();
  expect(api.discardCapture).not.toHaveBeenCalled();
  expect(el(".partial-edit-gen").textContent).toContain("Generate");
});

it("restores_extract_without_other_marks", async () => {
  await open({ ...image, model: "nano_banana_3", prompt: "", extractRegionN: 2 });
  vi.clearAllMocks();
  const body = await generate();
  expect(body.edit_state.extractRegionN).toBe(2);
  expect(ctx.strokeRect.mock.calls).toEqual([[70, 30, 60, 60]]);
  expect(ctx.lineTo).not.toHaveBeenCalled();
  expect(body.params).toMatchObject({ background: "transparent", output_format: "png" });
  expect(body.prompt).toBe(REGION_INTRO + "\n2번 상자 안의 대상만 원래 모습 그대로 남기고 나머지는 모두 투명하게");
});

it.each([true, false])("handles_legacy_and_unsupported_hub", async supported => {
  if (!supported) setHubFeatures([]);
  await open(image, { legacy: supported });
  expect(api.editState).not.toHaveBeenCalled();
  expect(el(".pe-underlay")).toBeTruthy();
  expect(el(".pe-pending").textContent).toContain("상자 없음");
  expect(el(".pe-resend")).toBeNull();
  if (!supported) expect(host.textContent).toContain("이 허브는 상자 위치를 저장하지 않아요");
  await click(".pe-pending button");
  const body = await generate();
  expect(body.prompt).toBe("옛 글");
  expect("edit_state" in body).toBe(supported);
});

it.each(["account", "close"])("ignores_stale_restore_after_account_change", async reason => {
  let resolve!: (value: unknown) => void;
  api.editState.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  await open(image, { deferred: true });
  if (reason === "account") invalidateOperationContext();
  else await click(".partial-edit-head .assets-x");
  await act(async () => resolve({ parent_gen_id: "parent", state: image }));
  expect(media.fetchBlob).toHaveBeenCalledTimes(1);
  expect(host.textContent).not.toContain("자유 글");
});

it("누락된 추가 참조를 직접 빼고 그림 장이 없으면 지금 프레임을 보낸다", async () => {
  media.fetchBlob.mockImplementation(async url => url === "/other" ? null : new Blob(["media"]));
  await open({ ...video, sheets: [] });
  expect(el(".partial-edit-gen").disabled).toBe(true);
  await click('[aria-label="3번 레퍼런스 빼기"]');
  const body = await generate();
  expect(body.references).toHaveLength(3);
  expect(body.references[2].file_path).toBe("/extra");
  expect(body.prompt).toBe("안개\n" + frameNote([1.5], true));
});

it.each(["removed", "nano_banana_2_1"])("사라지거나 막힌 모델을 대신 고르지 않는다", async model => {
  media.denied.add("nano_banana_3");
  await open({ ...image, model });
  expect(host.textContent).toContain("저장한 모델을 쓸 수 없습니다");
  expect(el('[aria-label="수정 모델"]').textContent).toContain("모델 선택");
  expect(el(".partial-edit-gen").disabled).toBe(true);
});

it("원본 영상이 사라지면 다른 영상으로 대체하지 않는다", async () => {
  media.fetchBlob.mockImplementation(async url => url === "/parent" ? null : new Blob(["media"]));
  await open(video);
  expect(host.textContent).toContain("수정 원본 파일을 열 수 없습니다");
  expect(el(".partial-edit-gen")).toBeNull();
});

it.each(["bytes", "points", "items"])("크기·수량 상한을 넘으면 업로드 전에 막는다", async kind => {
  await open({ ...image, ...(kind === "bytes" ? { prompt: "한".repeat(88000) }
    : kind === "points" ? { items: [{ ...pen, points: Array(5001).fill({ x: 3, y: 7 }) }] }
    : { items: Array(501).fill(pen) }) });
  await click(".partial-edit-gen");
  expect(host.textContent).toContain("수정 상태가 너무 큽니다");
  expect(api.uploadCapture).not.toHaveBeenCalled();
  expect(api.prepareCreate).not.toHaveBeenCalled();
});

it.each([1, 2])("추출 중 앞 상자 또는 추출 상자 삭제 후 다른 상자로 추출이 옮겨가지 않는다 (%i)", async deleted => {
  const third = { ...image.items[0], n: 3, x: 180, ops: [] };
  await open({ ...image, items: [...image.items, third], model: "nano_banana_3", extractRegionN: 2,
    params: { background: "transparent", output_format: "png" } });
  const buttons = host.querySelectorAll<HTMLButtonElement>(".pe-region-float .pe-region-edit");
  await act(async () => buttons[deleted - 1].click());
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete" })); });
  vi.clearAllMocks();
  const body = await generate();
  if (deleted === 1) {
    expect(host.textContent).toContain("이 영역만 투명 PNG로 추출합니다 · 1");
    expect(body.edit_state.extractRegionN).toBe(1);
    expect(ctx.strokeRect.mock.calls).toEqual([[70, 30, 60, 60]]);
  } else {
    expect(host.textContent).not.toContain("이 영역만 투명 PNG로 추출합니다");
    expect(body.edit_state.extractRegionN).toBeUndefined();
    expect(body.params.background).toBeUndefined();
    expect(body.prompt).toContain("1번 상자: 꽃");
  }
});

it.each([
  ["edit_state_too_large", "수정 상태가 너무 큽니다"],
  ["invalid_edit_state", "수정 상태를 저장할 수 없습니다"],
  ["edit_state_local_only", "이 PC에 있는 원본"],
  ["edit_source_not_found", "수정 원본을 찾을 수 없습니다"],
])("422 %s는 안내 글로 바꾸고 임시 판을 지운다", async (code, message) => {
  const { HttpError } = await import("../src/lib/http");
  await open(image);
  api.prepareCreate.mockReturnValueOnce(async () => { throw new HttpError(422, "422: " + code, code); });
  await generate();
  expect(el(".partial-edit-error").textContent).toContain(message);
  expect(host.textContent).not.toContain(code);
  expect(host.querySelectorAll(".pe-version")).toHaveLength(2);
});

it.each([image, video])("Generate 직후 업로드가 끝나기 전부터 로고와 새 번호를 표시한다 ($kind)", async state => {
  await open(state);
  let finish!: () => void;
  api.uploadCapture.mockReturnValueOnce(new Promise(resolve => {
    finish = () => resolve({ project: "p", path: "frame.png", reused: true });
  }));
  await click(".partial-edit-gen");
  expect(api.prepareCreate).not.toHaveBeenCalled();
  expect(el(".pe-version:last-child .pe-version-num").textContent).toBe("v2");
  expect(el(".pe-version:last-child .gen-comfy-logo")).toBeTruthy();
  expect(el(".pe-version:last-child .gen-generating-label").textContent).toBe("생성 중");
  await act(async () => finish());
  expect(api.prepareCreate).toHaveBeenCalledTimes(1);
  expect(el(".pe-version:last-child .pe-version-num").textContent).toBe("v2");
});

it.each([image, video])("기록 카드로 큰 칸의 원본과 라임 테두리를 함께 바꾼다 ($kind)", async state => {
  await open(state, { edit: false });
  expect(el('[aria-label="v1 고치기"] .pe-version-thumb.open')).toBeTruthy();
  await click('[aria-label="Original 고치기"]');
  expect(media.fetchBlob.mock.calls.at(-1)?.[0]).toBe("/parent");
  expect(el('[aria-label="Original 고치기"] .pe-version-thumb.open')).toBeTruthy();
  expect(el('[aria-label="v1 고치기"] .pe-version-thumb.open')).toBeNull();
  expect(api.editState).not.toHaveBeenCalled();
});

it.each(["parent", "server-id"])("공유 전용 확인 전에는 제출을 막고 확인 뒤 상태만 생략한다 %s", async focus_id => {
  let finish!: () => void;
  await open(image, { edit: false });
  api.editHistory.mockImplementationOnce(() => new Promise(done => {
    finish = () => done({ focus_id, local_source: false, versions: [] });
  }));
  await click(".pe-edit-ref");
  expect(el(".partial-edit-gen").disabled).toBe(true);
  await act(async () => finish());
  expect(host.textContent).toContain("수정 상태를 저장하지");
  const body = await generate();
  expect(body.edit_state).toBeUndefined();
  expect(body.edit_source_gen_id).toBe("parent");
  expect(api.prepareCreate).toHaveBeenCalledTimes(1);
});

it("공유 전용 원본을 다시 읽는 중이나 실패한 뒤에도 확인한 판정을 유지한다", async () => {
  await open(image, { edit: false });
  api.editHistory.mockResolvedValueOnce({ focus_id: "server-id", local_source: false, versions: [] });
  await click(".pe-edit-ref");
  let fail!: () => void;
  api.editHistory.mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new Error("offline")); }));
  await act(async () => dispatchAppEvent(APP_EVENTS.editHistoryChanged, ""));
  expect.soft(el(".partial-edit-gen").disabled).toBe(false);
  expect.soft(host.textContent).toContain("수정 상태를 저장하지");
  await act(async () => fail());
  expect.soft(host.textContent).toContain("수정 상태를 저장하지");
  expect((await generate()).edit_state).toBeUndefined();
});

it.each([403, 404])("기록 조회 %i 때 상태를 빼거나 재제출하지 않는다", async status => {
  await open(image, { edit: false });
  api.editHistory.mockRejectedValueOnce(new Error(String(status)));
  await click(".pe-edit-ref");
  const { HttpError } = await import("../src/lib/http");
  api.prepareCreate.mockReturnValueOnce(async () => { throw new HttpError(status, "denied"); });
  expect((await generate()).edit_state).toBeDefined();
  expect(api.prepareCreate).toHaveBeenCalledTimes(1);
});

it.each(["remove", "replace"])("누락 A의 빈칸을 보존하고 B 토큰과 전송 순서를 맞춘다 %s", async action => {
  media.fetchBlob.mockImplementation(async url => url === "/extra" ? null : new Blob(["media"]));
  await open({ ...video, sheets: [], prompt: "@image2 @image3 @image3" });
  expect(el(".partial-edit-gen").disabled).toBe(true);
  expect(el('[aria-label="3번 레퍼런스 빼기"]')).toBeTruthy();
  if (action === "remove") await click('[aria-label="2번 레퍼런스 빼기"]');
  else await act(async () => {
    el(".sl-reftray").dispatchEvent(Object.assign(new Event("drop", { bubbles: true, cancelable: true }), {
      dataTransfer: { types: [DRAG_TYPES.asset], getData: () => JSON.stringify([{ project: "p", path: "a.png", name: "a.png", type: "image" }]) },
    }));
  });
  const body = await generate();
  expect(body.edit_state.prompt).toBe(action === "remove" ? " @image2 @image2" : "@image2 @image3 @image3");
  expect(body.references.slice(2).map((r: { file_path: string }) => r.file_path)).toEqual(action === "remove" ? ["/other"] : ["asset:p|a.png", "/other"]);
});

it("빈 프레임 로딩 중 붙여넣기를 막고 완료 후 그린 장과 추가 참조 번호를 맞춘다", async () => {
  await open({ ...video, prompt: "@image1 @image2 @image3 @image4" });
  const key = (key: string) => act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key, ctrlKey: true })); });
  key("a"); key("c");
  vi.useFakeTimers();
  try {
    await click('[aria-label="처음으로"]');
    key("v");
    expect(el(".partial-edit-count").textContent).toBe("2");
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });
    key("v");
    expect(el(".partial-edit-count").textContent).toBe("3");
  } finally { vi.useRealTimers(); }
  await click('[aria-label="5번 레퍼런스 빼기"]');
  const body = await generate();
  expect(body.edit_state.prompt).toBe("@image2 @image3 @image4 ");
  expect(body.edit_state.sheets.map((s: { timeSec: number }) => s.timeSec)).toEqual([0, 0.5, 1.5]);
});

it.each([2, 1])("Ctrl+Z로 사라진 그림 장 토큰은 제출을 막고 Ctrl+Y로 같은 장에 다시 연결한다 (%i장)", async count => {
  const prompt = `@image${count} 나무 지우기 @image${count + 1} 스타일`;
  await open({ ...video, sheets: video.sheets.slice(-count), prompt });
  const key = (key: string) => act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key, ctrlKey: true })); });
  key("z");
  expect.soft(el(".partial-edit-gen").disabled).toBe(true);
  expect.soft(host.textContent).toContain("참조 번호");
  key("y");
  const body = await generate();
  expect(body.edit_state.prompt).toBe(prompt);
  expect(body.edit_state.sheets).toHaveLength(count);
  expect(body.references[count + 1].file_path).toBe("/extra");
});

it("구버전 응답에 local_source가 없으면 상태를 유지한다", async () => {
  await open(image, { edit: false });
  api.editHistory.mockResolvedValueOnce({ focus_id: "parent", versions: [] });
  await click(".pe-edit-ref");
  expect((await generate()).edit_state).toBeDefined();
});

it("첫 참조와 두 자리 번호를 구분해 제거한 자리만 당긴다", async () => {
  const sheets = Array.from({ length: 8 }, (_, i) => ({ ...video.sheets[0], timeSec: (i + 1) / 2 }));
  await open({ ...video, sheets, prompt: "@image1 @image9 @image10 <<<image_10>>> @image10x" });
  await click('[aria-label="9번 레퍼런스 빼기"]');
  const body = await generate();
  expect(body.edit_state.prompt).toBe("@image1  @image9 @image9 @image10x");
  expect(body.references[9].file_path).toBe("/other");
});

it("복원한 프롬프트에 대응하는 이미지가 없으면 제출하지 않는다", async () => {
  await open({ ...video, prompt: "missing @image10" });
  expect(el(".partial-edit-gen").disabled).toBe(true);
  expect(host.textContent).toContain("참조 번호");
});
