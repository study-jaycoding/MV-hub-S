// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import { setHubFeatures } from "../src/lib/hubFeatures";
import { frameNote } from "../src/components/edit/editPromptNotes";
import type { SavedEditState } from "../src/shared/contracts/editState";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { Generation, WorkspaceContext } from "../src/types";
const mocks = vi.hoisted(() => ({ prepareCreate: vi.fn(), uploadCapture: vi.fn(), getGeneration: vi.fn(), fetchBlob: vi.fn(), editHistory: vi.fn(),
  cost: vi.fn(), queued: vi.fn(), setModel: vi.fn(), uploadRefs: vi.fn(), accountHf: vi.fn(), probe: vi.fn(), discard: vi.fn(),
  current: true, blocked: null as string | null, model: null as string | null, denied: new Set<string>() }));
vi.mock("../src/api", () => ({ api: { prepareCreate: mocks.prepareCreate, uploadCapture: mocks.uploadCapture,
  getGeneration: mocks.getGeneration, assetThumbUrl: () => "thumb", thumbOrRaw: (path: string) => `/thumb/${path}`, discardCapture: mocks.discard, uploadReferenceFiles: mocks.uploadRefs,
  accountHf: mocks.accountHf,
  // 기록 칸 — 이 시험이 정해 주지 않으면 전처럼 못 읽은 것으로(다른 시험의 화면을 바꾸지 않게)
  editHistory: (id: string) => mocks.editHistory(id) ?? Promise.reject(new Error("no history")) } }));
// 원본 머리 읽기만 가짜로 — 판별 규칙(klingVideoVerdict)·대상 모델은 실제 것(videoFormat.test.ts 가 머리 읽기를 본다)
vi.mock("../src/lib/videoFormat", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/videoFormat")>()), probeVideoFormat: mocks.probe }));
vi.mock("../src/lib/download", () => ({ fetchBlob: mocks.fetchBlob }));
vi.mock("../src/lib/useModels", () => ({ sharedCostEstimate: mocks.cost,
  useModels: (_error: unknown, policy: { initialModel: string }) => ({ model: mocks.model ?? policy.initialModel, setModel: mocks.setModel,
    paramsModel: mocks.model ?? policy.initialModel, paramsLoading: false, params: [
      { name: "aspect_ratio", enum: ["16:9", "1:1"] }, { name: "resolution", enum: ["720p", "1080p"], default: "720p" },
      { name: "mode", enum: ["std", "pro", "4k"], default: "pro" },
      { name: "bitrate_mode", enum: ["standard", "high"], default: "standard" }, { name: "generate_audio", type: "boolean", default: true },
    ] }) }));
vi.mock("../src/lib/modelPolicy", () => ({ useModelPolicy: () => ({ allowed: new Set(), status: "ready" }) }));
vi.mock("../src/lib/modelPolicyCore", () => ({ submitBlockMessage: () => mocks.blocked,
  modelAllowed: (_state: unknown, id: string) => !mocks.denied.has(id) }));
vi.mock("../src/app/operationContext", () => ({ captureOperationContext: (workspace: WorkspaceContext) => ({ workspaceId: workspace.id }),
  isOperationContextCurrent: () => mocks.current }));
vi.mock("../src/lib/unloadGuard", () => ({ holdUnload: vi.fn() }));
import { PartialEditModal } from "../src/components/edit/PartialEditModal";
import { DRAG_TYPES } from "../src/lib/dragTypes";

let root: Root;
let container: HTMLDivElement;
let nextUrl = 0;
const workspace: WorkspaceContext = { scope: "team", id: "space-a", name: "A" };
const JOB = "9abf27e3-e932-4f39-87b0-3c278c6b21c8"; // 힉스필드 작업 id — 영상 수정 견적은 이 영상으로 낸다(2026-10-28)
function generation(type: "image" | "video" = "video", jobId: string | null = JOB): Generation {
  return { id: "source", status: "done", project_id: "project", folder_path: "cut", prompt: "source", job_id: jobId,
    assets: [{ type, file_path: `source.${type === "video" ? "mp4" : "png"}` }] } as Generation;
}
async function render(gen = generation(), selectedWorkspace = workspace) {
  await act(async () => root.render(<PartialEditModal gen={gen} mode={gen.assets[0].type as "image" | "video"}
    workspace={selectedWorkspace} onQueued={mocks.queued} onClose={vi.fn()} />));
}
async function prompt() {
  const box = container.querySelector<HTMLElement>('[aria-label="수정 지시"]')!; // 알약 편집칸(contentEditable, 2026-10-28)
  await act(async () => {
    box.textContent = "옷 색을 바꿔 주세요";
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const scrub = () => container.querySelector<HTMLElement>('[role="slider"][aria-label="수정할 영상 시점"]')!;
const pointer = (target: Element, type: string, x: number) => target.dispatchEvent(Object.assign(
  new MouseEvent(type, { bubbles: true, clientX: x, clientY: 10 }), { pointerId: 1 }));
/** 타임바를 x(0~100)에서 눌렀다 놓고, 멈춘 뒤 그 장면을 뜨는 것까지 기다린다. */
async function scrubTo(x: number) {
  await act(async () => { pointer(scrub(), "pointerdown", x); pointer(scrub(), "pointerup", x); });
  await act(async () => { vi.advanceTimersByTime(200); });
  for (let i = 0; i < 4; i += 1) await act(async () => {});
}
const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
/** Generate 를 누르고, 프레임 굽기·올리기(몇 번의 await)가 끝날 때까지 기다린다. */
async function generate() {
  await act(async () => (container.querySelector(".partial-edit-gen") as HTMLButtonElement).click());
  for (let i = 0; i < 12; i += 1) await act(async () => {});
}
beforeEach(() => {
  vi.useFakeTimers();
  mocks.current = true; mocks.blocked = null; mocks.model = null; mocks.denied = new Set(); nextUrl = 0;
  for (const fn of [mocks.prepareCreate, mocks.uploadCapture, mocks.getGeneration, mocks.fetchBlob, mocks.cost, mocks.queued, mocks.setModel,
    mocks.uploadRefs, mocks.accountHf, mocks.probe, mocks.discard]) fn.mockReset();
  mocks.probe.mockResolvedValue(null);
  mocks.discard.mockResolvedValue(undefined);
  mocks.accountHf.mockResolvedValue({ reported: true, credits: 1, workspaces: [] });
  mocks.fetchBlob.mockResolvedValue(new Blob(["media"]));
  mocks.cost.mockResolvedValue({ credits: 26, saved_at: Date.now() / 1000 });
  mocks.uploadCapture.mockResolvedValue({ project: "project", path: "frame.png", reused: true });
  mocks.prepareCreate.mockReturnValue(async () => ({ id: "result", status: "pending" }));
  mocks.getGeneration.mockResolvedValue({ id: "result", status: "running", assets: [] });
  vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 1280, height: 720, close: vi.fn() })));
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: vi.fn(() => `blob:media-${++nextUrl}`), revokeObjectURL: vi.fn() }));
  vi.spyOn(HTMLMediaElement.prototype, "duration", "get").mockReturnValue(5);
  vi.spyOn(HTMLMediaElement.prototype, "src", "set").mockImplementation(function (this: HTMLMediaElement) {
    queueMicrotask(() => this.dispatchEvent(new Event("loadeddata")));
  });
  vi.spyOn(HTMLMediaElement.prototype, "currentTime", "set").mockImplementation(function (this: HTMLMediaElement) {
    queueMicrotask(() => this.dispatchEvent(new Event("seeked")));
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ save: vi.fn(), restore: vi.fn(),
    clearRect: vi.fn(), drawImage: vi.fn(), ellipse: vi.fn(), beginPath: vi.fn(), arc: vi.fn(), fill: vi.fn(),
    moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(), fillText: vi.fn(), strokeText: vi.fn(),
    getImageData: () => ({ data: [] }) } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, width: 1280, height: 720 } as DOMRect);
  // 타임바 줄 — 폭 100 이라 clientX 30 = 길이 5초의 1.5초
  vi.spyOn(HTMLDivElement.prototype, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, width: 100, height: 4 } as DOMRect);
  Element.prototype.setPointerCapture = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((callback) => callback(new Blob(["frame"], { type: "image/png" })));
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(async () => { await act(async () => root.unmount()); setHubFeatures([]); container.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("video edit reuses annotation UI", () => {
  it("sends the original video and exactly one flattened frame with time in the prompt (Kling 3.0 Omni Edit)", async () => {
    mocks.model = "kling_video_edit"; // 12-10 까지 기본 — 지금 기본은 Seedance 2.5
    await render(); await prompt();
    await scrubTo(30);
    expect(scrub().getAttribute("aria-valuenow")).toBe("1.5");
    await act(async () => (container.querySelector(".partial-edit-gen") as HTMLButtonElement).click());
    const [body, selected] = mocks.prepareCreate.mock.calls[0];
    expect(body).toMatchObject({ model: "kling_video_edit", project_id: "project", folder_path: "cut", params: { mode: "pro" } });
    expect(body.params).not.toHaveProperty("aspect_ratio"); // 영상 편집은 원본 화면 그대로
    expect(body.prompt).toContain("1.500초");
    expect(body.params).not.toHaveProperty("timestamp");
    expect(body.references).toHaveLength(2);
    expect(body.references[0]).toMatchObject({ file_path: "source.mp4", type: "video", role: "video", source_gen_id: "source" });
    expect(body.references[1]).toMatchObject({ file_path: "asset:project|frame.png", type: "image", role: "image_references", source_gen_id: "source" });
    expect(mocks.uploadCapture).toHaveBeenCalledTimes(1);
    expect(selected).toEqual(workspace);
  });
  it("steps one frame with the arrow key and the frame buttons", async () => {
    await render();
    await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
    expect(Number(scrub().getAttribute("aria-valuenow"))).toBeCloseTo(1 / 24, 3);
    await act(async () => button("한 프레임 뒤로").click());
    expect(scrub().getAttribute("aria-valuenow")).toBe("0");
  });
  it("keeps the default image model (Nano Banana 3) and original-image path when there are no marks", async () => {
    await render(generation("image")); await prompt();
    await act(async () => (container.querySelector(".partial-edit-gen") as HTMLButtonElement).click());
    expect(mocks.prepareCreate.mock.calls[0][0]).toMatchObject({ model: "nano_banana_3", params: { aspect_ratio: "16:9" },
      references: [{ type: "image", file_path: "source.png" }] });
    expect(mocks.uploadCapture).not.toHaveBeenCalled();
  });
  it("groups the edit models by company like the prompt bar — Nano Banana 3 and Seedance 2.5 are the defaults (Jay 12-10)", async () => {
    const tabs = () => [...container.querySelectorAll('[role="tab"]')].map((tab) => tab.getAttribute("aria-label"));
    const names = () => [...container.querySelectorAll('[role="option"]')].map((option) => option.textContent);
    await render(generation("image"));
    expect(button("수정 모델").textContent).toBe("Nano Banana 3›");
    await act(async () => button("수정 모델").click());
    expect(tabs()).toEqual(["Nano Banana", "GPT Image", "Seedream"]); // 생성 탭과 같은 순서
    expect(names()).toEqual(["Nano Banana 3기본", "Nano Banana 2.1", "Nano Banana 2", "Nano Banana Pro"]);
    await act(async () => button("GPT Image").click());
    expect(names()).toEqual(["GPT Image 2.5", "GPT Image 2"]);
    await act(async () => (container.querySelectorAll<HTMLButtonElement>('[role="option"]')[1]).click());
    expect(mocks.setModel).toHaveBeenCalledWith("gpt_image_2");
    await act(async () => root.render(<></>));
    await render();
    expect(button("수정 모델").textContent).toBe("Seedance 2.5 · Edit video›");
    await act(async () => button("수정 모델").click());
    expect(tabs()).toEqual(["Seedance", "Happy Wan", "Kling"]);
    expect(names()).toEqual(["Seedance 2.5 · Edit video기본"]);
    await act(async () => button("Happy Wan").click());
    expect(names()).toEqual(["Happy Wan · Edit video"]);
    await act(async () => button("Kling").click());
    expect(names()).toEqual(["Kling 4.0 · Edit video", "Kling 3.0 Omni Edit"]);
  });
  it("opens on the first usable model when the group cannot use the default", async () => {
    mocks.denied = new Set(["nano_banana_3", "nano_banana_2_1"]);
    await render(generation("image"));
    expect(button("수정 모델").textContent).toBe("Nano Banana 2›");
  });
  it("blocks a changed workspace and policy restriction without submitting", async () => {
    await render(); await prompt();
    await render(generation(), { ...workspace, id: "space-b" });
    expect((container.querySelector(".partial-edit-gen") as HTMLButtonElement).disabled).toBe(true);
    mocks.blocked = "이 모델은 허용되지 않습니다.";
    await render();
    expect((container.querySelector(".partial-edit-gen") as HTMLButtonElement).disabled).toBe(true);
    expect(mocks.prepareCreate).not.toHaveBeenCalled();
  });
  it("opens on the blurred thumbnail with a progress ring while the original downloads directly; the prompt can be written meanwhile (Jay 11-09 A2)", async () => {
    let finish!: (blob: Blob) => void;
    mocks.fetchBlob.mockImplementation((_url: string, _name: string, _genId: string | undefined, init?: { onProgress?: (loaded: number, total: number | null) => void }) => {
      init?.onProgress?.(3_100_000, 7_300_000);
      return new Promise<Blob>((resolve) => { finish = resolve; });
    });
    const gen = generation();
    gen.assets[0].thumbnail_path = "thumbs/source.jpg";
    await render(gen);
    expect(mocks.fetchBlob.mock.calls[0][2]).toBeUndefined(); // 각인 다운로드(허브 경유)를 거치지 않는다 — 브라우저가 직접(캐시·진행률)
    expect(container.querySelector(".pe-loading img.pe-loading-thumb")).not.toBeNull(); // 카드가 띄운 썸네일을 흐리게
    const ring = container.querySelector('.load-ring[role="progressbar"]')!;
    expect(ring.getAttribute("aria-valuenow")).toBe("42");
    expect(ring.textContent).toContain("3.1 / 7.3MB");
    await prompt(); // 받는 동안에도 지시문을 쓴다
    const generate = () => container.querySelector<HTMLButtonElement>(".partial-edit-gen")!;
    expect(generate().disabled).toBe(true);
    expect(generate().textContent).toContain("원본 받는 중");
    expect(container.textContent).not.toContain("견적 확인 안 됨"); // 길이·견적은 받은 뒤
    await act(async () => { finish(new Blob(["media"])); });
    for (let i = 0; i < 6; i += 1) await act(async () => {});
    expect(container.querySelector(".load-ring")).toBeNull();
    expect(container.querySelector('[aria-label="수정 지시"]')?.textContent).toBe("옷 색을 바꿔 주세요"); // 쓴 지시가 그대로
    expect(generate().disabled).toBe(false);
  });
  it("a failed original shows only the error — no spinning ring, no prompt", async () => {
    mocks.fetchBlob.mockResolvedValue(null);
    await render();
    expect(container.querySelector(".partial-edit-error")?.textContent).toContain("원본 영상을 불러오지 못했습니다");
    expect(container.querySelector(".load-ring")).toBeNull();
    expect(container.querySelector(".partial-edit-gen")).toBeNull();
  });
  it("does not allow editing when the original video file is absent", async () => {
    const missing = generation(); missing.assets[0].file_path = "";
    await render(missing);
    expect(container.querySelector(".partial-edit-gen")).toBeNull();
    expect(mocks.prepareCreate).not.toHaveBeenCalled();
    expect(mocks.fetchBlob).not.toHaveBeenCalled();
  });
  it("draws on several frames — each keeps its own marks with a bookmark; undo/redo/clear act on the current frame only", async () => {
    await render();
    // 무대 아래 한 판(코멘트 그림 창과 같은 모양 — Jay 11-09): 타임라인 → 재생 줄(시각·프레임·단축키) → 도구 줄, 위 시각 줄 없음
    expect(container.querySelector(".pe-vtop")).toBeNull();
    expect(container.querySelector(".pe-board .pe-trans-row .pe-frame")).not.toBeNull();
    expect(container.querySelector(".pe-board .pe-dock")).not.toBeNull();
    const canvas = container.querySelector("canvas")!;
    const stroke = () => act(async () => { for (const type of ["pointerdown", "pointerup"]) pointer(canvas, type, 10); });
    const marks = () => [...container.querySelectorAll<HTMLButtonElement>(".pe-scrub .cm-mark")].map((mark) => mark.getAttribute("aria-label"));
    await stroke();
    // 그린 뒤에도 타임라인이 잠기지 않는다(11-09 Jay "만들어") — 고정 안내 없음
    expect(scrub().getAttribute("aria-disabled")).toBe("false");
    expect(container.querySelector(".pe-lock")).toBeNull();
    expect(container.querySelector(".pe-board .pe-trans-row .pe-keys")).not.toBeNull();
    expect(marks()).toEqual(["그린 프레임 0.00초"]);
    await scrubTo(30);
    expect(button("전체 지우기").disabled).toBe(true); // 1.5초는 빈 판 — 앞 프레임 그림이 겹치지 않는다
    await stroke();
    expect(marks()).toEqual(["그린 프레임 0.00초", "그린 프레임 1.50초"]);
    expect(container.querySelector(".cm-mark.cur")?.getAttribute("aria-label")).toBe("그린 프레임 1.50초");
    await act(async () => container.querySelector<HTMLButtonElement>('.cm-mark[aria-label="그린 프레임 0.00초"]')!.click());
    expect(scrub().getAttribute("aria-valuenow")).toBe("0"); // 책갈피를 누르면 그 프레임으로
    expect(button("전체 지우기").disabled).toBe(false); // 돌아오면 그린 것이 그대로
    await act(async () => button("되돌리기").click());
    expect(marks()).toEqual(["그린 프레임 1.50초"]); // 다 지운 프레임은 책갈피가 사라진다 — 1.5초 것은 그대로
    await act(async () => button("다시").click());
    expect(marks()).toEqual(["그린 프레임 0.00초", "그린 프레임 1.50초"]);
    await act(async () => button("전체 지우기").click());
    expect(marks()).toEqual(["그린 프레임 1.50초"]);
    expect(button("다시").disabled).toBe(true); // 전체 지우기는 다시로 되살리지 않는다
  });
  it("sends every drawn frame in time order as its own image reference with each time in the prompt; limits count them", async () => {
    mocks.model = "kling_video_edit";
    await render(); await prompt(); // Kling 3.0 Omni Edit — 그린 프레임 포함 4장
    const canvas = container.querySelector("canvas")!;
    const stroke = () => act(async () => { for (const type of ["pointerdown", "pointerup"]) pointer(canvas, type, 10); });
    await scrubTo(30); await stroke(); // 1.5초 먼저 그리고
    await scrubTo(10); await stroke(); // 0.5초 — 보낼 땐 시각 순
    const names = () => [...container.querySelectorAll(".sl-reftray-item .sl-reftray-name")].map((node) => node.textContent);
    expect(names()).toEqual(["0.50초", "1.50초"]);
    const items = ["a", "b", "c"].map((name) => ({ project: "project", path: `${name}.png`, name: `${name}.png`, type: "image" }));
    await act(async () => {
      container.querySelector(".sl-reftray")!.dispatchEvent(Object.assign(new Event("drop", { bubbles: true, cancelable: true }), {
        dataTransfer: { types: [DRAG_TYPES.asset], getData: (type: string) => type === DRAG_TYPES.asset ? JSON.stringify(items) : "", files: [], items: [] },
      }));
    });
    expect(names()).toEqual(["0.50초", "1.50초", "a.png", "b.png"]); // 4장 중 그린 프레임 2장 — 칸은 2장만
    expect(container.querySelector(".pe-refhint")?.textContent).toContain("이미지 4 / 최대 4장");
    mocks.uploadCapture.mockResolvedValueOnce({ project: "project", path: "f05.png", reused: false, discard_token: "t05" })
      .mockResolvedValueOnce({ project: "project", path: "f15.png", reused: false, discard_token: "t15" });
    expect((container.querySelector(".partial-edit-gen") as HTMLButtonElement).disabled).toBe(false);
    await generate();
    const body = mocks.prepareCreate.mock.calls[0][0];
    expect(body.references.map((ref: { file_path: string; role: string }) => [ref.file_path, ref.role])).toEqual([
      ["source.mp4", "video"], ["asset:project|f05.png", "image_references"], ["asset:project|f15.png", "image_references"],
      ["asset:project|a.png", "image_references"], ["asset:project|b.png", "image_references"],
    ]);
    expect(body.references[1]).toMatchObject({ source_gen_id: "source" });
    expect(body.prompt).toContain("첫 번째 참고 이미지는 원본 영상 0.500초, 두 번째는 1.500초 장면에 고칠 곳을 표시한 그림입니다. 표시(선·도형)는 결과 영상에 넣지 마세요.");
    expect(mocks.uploadCapture).toHaveBeenCalledTimes(2);
  });
  it("a definite refusal cleans up every newly uploaded frame; a failed upload cleans up the ones already sent", async () => {
    const { HttpError } = await import("../src/lib/http");
    await render(); await prompt();
    const canvas = container.querySelector("canvas")!;
    const stroke = () => act(async () => { for (const type of ["pointerdown", "pointerup"]) pointer(canvas, type, 10); });
    await stroke(); await scrubTo(30); await stroke();
    mocks.uploadCapture.mockResolvedValueOnce({ project: "project", path: "a.png", reused: false, discard_token: "ta" })
      .mockResolvedValueOnce({ project: "project", path: "b.png", reused: false, discard_token: "tb" });
    mocks.prepareCreate.mockReturnValue(async () => { throw new HttpError(422, "bad"); });
    await generate();
    expect(mocks.discard.mock.calls.map((call) => call[0])).toEqual(["ta", "tb"]);
    mocks.discard.mockClear();
    mocks.uploadCapture.mockResolvedValueOnce({ project: "project", path: "a.png", reused: false, discard_token: "ta2" })
      .mockRejectedValueOnce(new Error("disk full"));
    await generate();
    expect(mocks.discard.mock.calls.map((call) => call[0])).toEqual(["ta2"]);
    expect(container.textContent).toContain("주석 이미지 업로드 실패");
  });
  it("writes text where the image is clicked — Enter keeps it, Esc drops only the typing, undo removes it", async () => {
    await render(generation("image"));
    const canvas = container.querySelector("canvas")!;
    await act(async () => button("글자").click());
    await act(async () => { pointer(canvas, "pointerdown", 40); });
    const typing = () => container.querySelector<HTMLInputElement>('input[aria-label="글자 입력"]');
    expect(typing()).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(typing()!, "수염 갈색");
      typing()!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { typing()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(typing()).toBeNull();
    expect(button("전체 지우기").disabled).toBe(false); // 글자가 한 획처럼 들어갔다
    await act(async () => { pointer(canvas, "pointerdown", 60); });
    expect(typing()).not.toBeNull();
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(typing()).toBeNull(); // 쓰던 글자만 버렸다 — 창은 그대로
    expect(container.querySelector(".partial-edit-modal")).not.toBeNull();
    await act(async () => button("되돌리기").click());
    expect(button("전체 지우기").disabled).toBe(true);
  });
  it("V picks the select tool, Delete removes what is selected, undo brings it back, Ctrl+C/V copies, Ctrl+X cuts, arrows nudge, Esc deselects, Ctrl+A selects all (Jay 12-10)", async () => {
    localStorage.removeItem("ch.partialEdit.tool"); // 앞 시험이 남긴 도구(글자) 대신 기본 펜으로
    await render(generation("image"));
    const canvas = container.querySelector("canvas")!;
    const key = (k: string) => act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })); });
    for (let i = 0; i < 4; i += 1) await act(async () => {}); // 그림을 다 읽어 그릴 판이 생길 때까지
    try {
      await act(async () => { pointer(canvas, "pointerdown", 10); pointer(canvas, "pointerup", 10); }); // 펜 점 하나
      expect(button("전체 지우기").disabled).toBe(false);
      await key("v");
      expect(button("선택").getAttribute("aria-pressed")).toBe("true");
      await key("Delete"); // 고른 것이 없으면 아무 일도 없다
      expect(button("전체 지우기").disabled).toBe(false);
      await act(async () => { pointer(canvas, "pointerdown", 10); pointer(canvas, "pointerup", 10); });
      expect(container.querySelector(".pe-sel-tag")?.textContent).toBe("1개 고름");
      await key("Delete");
      expect(button("전체 지우기").disabled).toBe(true); // 지워졌다
      expect(container.querySelector(".pe-selbox")).toBeNull();
      expect(button("되돌리기").disabled).toBe(false); // 다 지운 뒤에도 되돌릴 수 있다
      await act(async () => button("되돌리기").click());
      expect(button("전체 지우기").disabled).toBe(false);
      // Ctrl+C·V — 고른 것을 복사해 옆에 붙이고, 붙인 것만 지우면 원래 것은 남는다
      const ctrl = (k: string) => act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: k, ctrlKey: true, bubbles: true, cancelable: true })); });
      await act(async () => { pointer(canvas, "pointerdown", 10); pointer(canvas, "pointerup", 10); });
      await ctrl("c");
      await ctrl("v");
      expect(container.querySelector(".pe-sel-tag")?.textContent).toBe("1개 고름");
      await key("Delete");
      expect(button("전체 지우기").disabled).toBe(false); // 원래 점은 남았다
      // Ctrl+X — 남은 점을 잘라내면 그림이 비고, Ctrl+V 로 다시 붙는다
      await act(async () => { pointer(canvas, "pointerdown", 10); pointer(canvas, "pointerup", 10); });
      await ctrl("x");
      expect(button("전체 지우기").disabled).toBe(true);
      await ctrl("v");
      expect(button("전체 지우기").disabled).toBe(false);
      expect(container.querySelector(".pe-sel-tag")?.textContent).toBe("1개 고름");
      // 화살표 = 고른 것 옮기기(상자가 따라간다) · Esc = 선택만 풀기(창은 그대로) · Ctrl+A = 모두 고르기(8차)
      const left = () => (container.querySelector(".pe-selbox") as HTMLElement).style.left;
      const before = left();
      await key("ArrowRight");
      expect(left()).not.toBe(before);
      await key("Escape");
      expect(container.querySelector(".pe-selbox")).toBeNull();
      expect(container.querySelector(".partial-edit-modal")).not.toBeNull();
      await ctrl("a");
      expect(container.querySelector(".pe-sel-tag")?.textContent).toBe("1개 고름");
    } finally {
      localStorage.removeItem("ch.partialEdit.tool"); // 다음 시험은 기본 펜으로
    }
  });
  it("shows the thickness slider in the tool capsule and lets the number be typed or dragged (default 5, clamped to 4–120)", async () => {
    await render(generation("image"));
    const slider = container.querySelector<HTMLInputElement>('.pe-dock input[aria-label="굵기"]')!;
    const number = () => container.querySelector<HTMLInputElement>('.pe-dock input[aria-label="굵기 숫자"]')!;
    expect(slider).not.toBeNull();
    expect(number().value).toBe("5"); // 기본 5(Jay 12-10)
    const drag = (type: string, x: number, y: number) => number().dispatchEvent(Object.assign(
      new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 }), { pointerId: 1 }));
    await act(async () => { drag("pointerdown", 100, 100); drag("pointermove", 140, 100); }); // 오른쪽 40px = +20
    expect(number().value).toBe("25");
    await act(async () => { drag("pointermove", 140, 60); }); // 위로도 40px 더 = +40
    expect(slider.value).toBe("45");
    await act(async () => { drag("pointerup", 140, 60); });
    expect(document.activeElement).not.toBe(number()); // 끌었으면 치기 칸으로 바뀌지 않는다
    await act(async () => { drag("pointerdown", 0, 0); drag("pointermove", -1000, 0); drag("pointerup", -1000, 0); });
    expect(number().value).toBe("4"); // 아래 끝 고정
    expect(number().dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }))).toBe(false); // 누를 때 바로 초점·선택 안 함
    await act(async () => { drag("pointerdown", 10, 10); drag("pointerup", 11, 10); }); // 안 끌고 누르면
    expect(document.activeElement).toBe(number()); // 지금처럼 직접 친다
    await act(async () => { number().blur(); });
    const type = async (input: HTMLInputElement, value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await type(slider, "40");
    expect(number().value).toBe("40");
    await type(number(), "75");
    await act(async () => { number().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(slider.value).toBe("75");
    await type(number(), "999"); // 칸은 세 자리 — 넘는 값은 120 으로
    await act(async () => { number().dispatchEvent(new FocusEvent("focusout", { bubbles: true })); }); // React onBlur = focusout
    expect(slider.value).toBe("120");
    expect(number().value).toBe("120");
  });
  it("does not close on Esc — only the open menu closes; X still closes", async () => {
    const onClose = vi.fn();
    await act(async () => root.render(<PartialEditModal gen={generation("image")} mode="image" workspace={workspace}
      onQueued={mocks.queued} onClose={onClose} />));
    const esc = () => act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    await esc();
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => button("수정 모델").click());
    expect(container.querySelector('[role="listbox"]')).not.toBeNull();
    await esc();
    expect(container.querySelector('[role="listbox"]')).toBeNull(); // 목록만 닫혔다
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => (container.querySelector(".assets-x") as HTMLButtonElement).click());
    expect(onClose).toHaveBeenCalledTimes(1);
  });
  it("requires a successful price for the currently selected video option", async () => {
    let resolve!: (value: object) => void;
    mocks.cost.mockImplementation((_model, params) => params.mode === "4k"
      ? new Promise((yes) => { resolve = yes; }) : Promise.resolve({ credits: 8 }));
    mocks.model = "kling_video_edit"; // 품질(mode) 칩은 Kling 3.0 Omni Edit 만
    await render(); await prompt();
    const generate = container.querySelector<HTMLButtonElement>(".partial-edit-gen")!;
    expect(generate.disabled).toBe(false);
    expect(container.querySelector(".partial-edit-cost")?.textContent).toBe("8");
    expect(button("영상 수정 품질").textContent).toBe("1080p›"); // 보내는 값 pro 를 힉스필드 웹처럼 해상도로(Jay 2026-10-28)
    await act(async () => button("영상 수정 품질").click());
    const options = [...container.querySelectorAll<HTMLButtonElement>('[role="option"]')];
    expect(options.map((option) => option.textContent)).toEqual(["720p", "1080p", "4K"]);
    const fourK = options.find((option) => option.textContent === "4K")!; // 견적(위 mock)은 mode "4k" 로 불려야 풀린다
    await act(async () => fourK.click());
    expect(generate.disabled).toBe(true);
    expect(container.querySelector(".partial-edit-cost")?.textContent).toBe("…");
    await act(async () => resolve({ credits: 24 }));
    expect(generate.disabled).toBe(false);
    expect(container.querySelector(".partial-edit-cost")?.textContent).toBe("24");
  });
  it("blocks an unpriced video but keeps the existing image submission policy", async () => {
    mocks.cost.mockRejectedValue(new Error("offline"));
    await render(); await prompt();
    expect(container.querySelector<HTMLButtonElement>(".partial-edit-gen")!.disabled).toBe(true);
    expect(container.querySelector(".partial-edit-cost")).toBeNull();
    expect(container.textContent).toContain("견적 확인 안 됨 — 영상은 견적이 나와야 생성할 수 있습니다.");
    await act(async () => root.render(<></>));
    await render(generation("image")); await prompt();
    expect(container.querySelector<HTMLButtonElement>(".partial-edit-gen")!.disabled).toBe(false);
  });
  it("prices the video by its Higgsfield job id; a video without one stays locked with a reason", async () => {
    await render(); await prompt();
    expect(mocks.cost.mock.calls[0][4]).toBe(JOB); // 견적에 고칠 영상(작업 id)을 함께 보낸다
    expect(container.querySelector(".partial-edit-cost")?.textContent).toBe("26");
    await act(async () => root.render(<></>));
    mocks.cost.mockClear();
    await render(generation("video", null)); await prompt();
    expect(mocks.cost).not.toHaveBeenCalled();
    expect(container.querySelector<HTMLButtonElement>(".partial-edit-gen")!.disabled).toBe(true);
    expect(container.textContent).toContain("힉스필드 작업 정보가 없어 견적을 낼 수 없습니다");
  });
  it("keeps a successful stale price when its background refresh fails", async () => {
    mocks.cost.mockResolvedValueOnce({ credits: 26, stale: true }).mockRejectedValueOnce(new Error("offline"));
    await render(); await prompt();
    expect(container.querySelector<HTMLButtonElement>(".partial-edit-gen")!.disabled).toBe(false);
    expect(container.querySelector(".partial-edit-cost")?.textContent).toBe("26");
  });
  it("sends Seedance 2.5 bitrate, sound, auto aspect and the source length", async () => {
    mocks.model = "seedance_2_5";
    await render(); await prompt();
    expect(button("비트레이트").textContent).toBe("High›"); // '비트레이트' 글자 없이 값만(이름은 마우스를 올리면, Jay 2026-10-28)
    expect(container.querySelector('button[aria-label="영상 길이"]')).toBeNull(); // 길이는 Kling 4.0 만 고른다
    expect(container.querySelector(".sl-ignored-note")?.textContent).toContain("길이·비율은 원본 영상을 따릅니다(5초)");
    await act(async () => button("소리 켜짐 · 눌러서 끄기").click()); // 소리는 아이콘 단추 하나 — 누를 때마다 바뀐다(Jay 2026-12-08)
    expect(button("소리 꺼짐 · 눌러서 켜기").getAttribute("aria-pressed")).toBe("false");
    await act(async () => button("비트레이트").click());
    await act(async () => [...container.querySelectorAll<HTMLButtonElement>('[role="option"]')].find((o) => o.textContent === "Standard")!.click());
    await act(async () => (container.querySelector(".partial-edit-gen") as HTMLButtonElement).click());
    expect(mocks.prepareCreate.mock.calls[0][0].params).toEqual({ mode: "video_edit", aspect_ratio: "auto", resolution: "720p",
      duration: 5, bitrate_mode: "standard", generate_audio: false });
  });
  it("lets Kling 4.0 run longer than the source (extends the video) with an auto aspect", async () => {
    mocks.model = "kling4_0";
    await render(); await prompt();
    expect(button("영상 길이").textContent).toBe("5s"); // 칩엔 값만 — 누르면 위에 슬라이더 창
    expect(container.querySelector(".sl-dur-pop")).toBeNull();
    await act(async () => button("영상 길이").click());
    const slider = container.querySelector<HTMLInputElement>('.sl-dur-pop input[aria-label="영상 길이"]')!;
    expect([slider.min, slider.max, slider.value]).toEqual(["0", "400", "0"]); // 처음 = 원본 길이(눈금 5·10·15·20·30)
    expect(slider.getAttribute("aria-valuetext")).toBe("5s");
    expect(container.querySelector(".sl-ignored-note")?.textContent).toContain("더 길게 = 뒤로 이어 늘리기");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(slider, "60"); // 5 와 10 사이 60% = 8초
      slider.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(button("영상 길이").textContent).toBe("8s");
    expect(container.querySelector(".sl-dur-head")?.textContent).toBe("8s");
    await act(async () => (container.querySelector(".partial-edit-gen") as HTMLButtonElement).click());
    expect(mocks.prepareCreate.mock.calls[0][0].params).toEqual({ mode: "video-edit", aspect_ratio: "auto", resolution: "720p", duration: 8 });
  });
  it("adds dropped images after the drawn frame up to the model's limit and sends them in order", async () => {
    mocks.model = "kling_video_edit";
    await render(); await prompt(); // Kling 3.0 Omni Edit — 그린 프레임 포함 4장
    const items = ["a", "b", "c", "d"].map((name) => ({ project: "project", path: `${name}.png`, name: `${name}.png`, type: "image" }));
    const payload = JSON.stringify([...items, { project: "project", path: "v.mp4", name: "v.mp4", type: "video" }]);
    await act(async () => {
      container.querySelector(".sl-reftray")!.dispatchEvent(Object.assign(new Event("drop", { bubbles: true, cancelable: true }), {
        dataTransfer: { types: [DRAG_TYPES.asset], getData: (type: string) => type === DRAG_TYPES.asset ? payload : "", files: [], items: [] },
      }));
    });
    const names = () => [...container.querySelectorAll(".sl-reftray-item .sl-reftray-name")].map((node) => node.textContent);
    expect(names()).toEqual(["그린 프레임", "a.png", "b.png", "c.png"]); // 넘친 d·영상은 넣지 않는다
    expect(container.querySelector(".pe-refhint")?.textContent).toContain("이미지 4 / 최대 4장");
    await act(async () => button("2번 레퍼런스 빼기").click());
    expect(names()).toEqual(["그린 프레임", "b.png", "c.png"]);
    await act(async () => (container.querySelector(".partial-edit-gen") as HTMLButtonElement).click());
    const body = mocks.prepareCreate.mock.calls[0][0];
    expect(body.references.map((ref: { file_path: string; role: string }) => [ref.file_path, ref.role])).toEqual([
      ["source.mp4", "video"], ["asset:project|frame.png", "image_references"],
      ["asset:project|b.png", "image_references"], ["asset:project|c.png", "image_references"],
    ]);
    expect(body.prompt).toContain("첫 번째 참고 이미지는 원본 영상");
  });
  it.each([false,true])("a late upload counts room by the model and accepts mixed generation+Files (%s)", async mixed => {
    mocks.model = "kling_video_edit";
    await render(); await prompt(); // Kling 3.0 Omni Edit — 4장
    let finishUpload!: (value: unknown) => void;
    mocks.uploadRefs.mockReturnValue(new Promise((resolve) => { finishUpload = resolve; }));
    const drop = (dataTransfer: object) => container.querySelector(".sl-reftray")!.dispatchEvent(
      Object.assign(new Event("drop", { bubbles: true, cancelable: true }), { dataTransfer }));
    await act(async () => { drop({ types: ["Files", ...(mixed ? [DRAG_TYPES.generationList,DRAG_TYPES.generation] : [])], getData: () => mixed ? "g1,g2" : "", files: [new File(["x"], "up.png", { type: "image/png" })], items: [] }); });
    expect(mocks.uploadRefs).toHaveBeenCalledTimes(1);
    mocks.model = "seedance_2_5"; // 올리는 동안 Seedance 2.5(30장)로 바꾼다
    await render();
    const items = ["a", "b", "c", "d", "e"].map((name) => ({ project: "project", path: `${name}.png`, name: `${name}.png`, type: "image" }));
    await act(async () => { drop({ types: [DRAG_TYPES.asset], getData: (type: string) => type === DRAG_TYPES.asset ? JSON.stringify(items) : "", files: [], items: [] }); });
    await act(async () => { finishUpload({ saved: [{ project: "project", path: "up.png", name: "up.png", type: "image" }] }); });
    const names = [...container.querySelectorAll(".sl-reftray-item .sl-reftray-name")].map((node) => node.textContent);
    expect(names).toEqual(["그린 프레임", "a.png", "b.png", "c.png", "d.png", "e.png", "up.png"]); // 옛 한도(3)로 잘리지 않는다
  });
  it("a new drag right after letting go cancels the pending frame grab — the video is not rewound and submit waits (Codex D-②)", async () => {
    let now = 0; // 영상이 실제로 있는 시점 — 가짜 setter 가 값을 버리면 되감기를 못 본다
    vi.spyOn(HTMLMediaElement.prototype, "currentTime", "get").mockImplementation(() => now);
    vi.spyOn(HTMLMediaElement.prototype, "currentTime", "set").mockImplementation(function (this: HTMLMediaElement, value: number) {
      now = value;
      queueMicrotask(() => this.dispatchEvent(new Event("seeked")));
    });
    await render(); await prompt();
    await scrubTo(30);
    const gen = () => container.querySelector<HTMLButtonElement>(".partial-edit-gen")!;
    expect(gen().disabled).toBe(false);
    await act(async () => { pointer(scrub(), "pointerdown", 20); pointer(scrub(), "pointerup", 20); }); // 1.0초에 놓고
    await act(async () => { vi.advanceTimersByTime(50); });
    await act(async () => { pointer(scrub(), "pointerdown", 80); pointer(scrub(), "pointermove", 80); }); // 120ms 안에 다시 끈다
    await act(async () => { vi.advanceTimersByTime(200); });
    for (let i = 0; i < 4; i += 1) await act(async () => {});
    expect(now).toBe(4); // 앞선 예약(1.0초 장면 뜨기)이 영상을 되감지 않는다
    expect(gen().disabled).toBe(true); // 끄는 동안은 그 장면이 아직 없다 — 제출 잠금
    await act(async () => { pointer(scrub(), "pointerup", 80); });
    await act(async () => { vi.advanceTimersByTime(200); });
    for (let i = 0; i < 4; i += 1) await act(async () => {});
    expect(scrub().getAttribute("aria-valuenow")).toBe("4");
    expect(gen().disabled).toBe(false);
  });
  it("tells ahead that Kling may not take this video and it will be converted — never says it will stop, never locks Generate", async () => {
    mocks.probe.mockResolvedValue({ codec: "hvc1", width: 854, height: 480, profile: 2, bitDepth: 10 }); // 앱의 Seedance 2.5 결과
    const notice = () => container.querySelector(".pe-kling-convert")?.textContent ?? "";
    mocks.model = "kling_video_edit";
    for (const [report, extra] of [[false, "마지막 보고에는 H.264 변환용 ffmpeg 가 없습니다"], [undefined, "확인할 수 없습니다"], [true, ""]] as const) {
      mocks.accountHf.mockResolvedValue({ reported: true, credits: 1, workspaces: [], ...(report === undefined ? {} : { ffmpeg_h264: report }) });
      await render(); await prompt();
      await scrubTo(30);
      expect(notice()).toContain("854×480 · hvc1");
      expect(notice()).toContain("H.264 로 바꿔 올립니다");
      if (extra) expect(notice()).toContain(extra);
      else expect(notice()).not.toMatch(/ffmpeg 가 없습니다|확인할 수 없습니다/);
      expect(notice()).not.toContain("멈춥니다"); // 계정 보고로 생성 전 중지를 단정하지 않는다
      expect((container.querySelector(".partial-edit-gen") as HTMLButtonElement).disabled).toBe(false); // 단추를 막지 않는다
      await act(async () => root.render(<></>));
    }
  });
  it("shows no Kling notice for an acceptable H.264 720p source or for Seedance 2.5", async () => {
    mocks.probe.mockResolvedValue({ codec: "avc1", width: 1280, height: 720, profile: 100, bitDepth: null });
    mocks.model = "kling_video_edit";
    await render();
    await act(async () => {});
    expect(container.querySelector(".pe-kling-convert")).toBeNull();
    expect(mocks.accountHf).not.toHaveBeenCalled(); // 바꿀 것이 없으면 묻지도 않는다
    await act(async () => root.render(<></>));
    mocks.probe.mockResolvedValue({ codec: "hvc1", width: 854, height: 480, profile: 2, bitDepth: 10 });
    mocks.model = "seedance_2_5";
    await render();
    await act(async () => {});
    expect(container.querySelector(".pe-kling-convert")).toBeNull();
  });
  it("Space on a focused button presses the button instead of playing the video (Codex D-③)", async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    await render();
    const space = (target: Element) => {
      const event = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });
      target.dispatchEvent(event);
      return event;
    };
    let event!: KeyboardEvent;
    await act(async () => { event = space(button("한 프레임 뒤로")); });
    expect(play).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false); // 단추의 기본 동작(누름)을 막지 않는다
    await act(async () => { space(document.body); });
    expect(play).toHaveBeenCalledTimes(1); // 단추 밖이면 전처럼 재생
  });
  it("stays open once the request is queued (Jay 12-10) and hands the new card to the list; a failed request shows the error", async () => {
    const onClose = vi.fn();
    const show = (gen: Generation) => act(async () => root.render(<PartialEditModal gen={gen} mode="image" workspace={workspace}
      onQueued={mocks.queued} onClose={onClose} />));
    await show(generation("image")); await prompt();
    const gen = () => container.querySelector(".partial-edit-gen") as HTMLButtonElement;
    await act(async () => gen().click());
    expect(mocks.queued).toHaveBeenCalledWith(expect.objectContaining({ id: "result" }));
    expect(onClose).not.toHaveBeenCalled(); // 창은 그대로 — 이어서 고쳐 다시 보낸다
    expect(mocks.getGeneration).not.toHaveBeenCalled(); // 창 안에서 결과를 기다리지 않는다
    expect(container.querySelector('[aria-label="수정 지시"]')?.textContent).toBe("옷 색을 바꿔 주세요"); // 지시문 유지
    expect(gen().disabled).toBe(false);
    await act(async () => gen().click()); // 다시 보내면 새 요청 하나 더
    expect(mocks.prepareCreate).toHaveBeenCalledTimes(2);
    expect(mocks.queued).toHaveBeenCalledTimes(2);
    await act(async () => root.render(<></>));
    onClose.mockReset(); mocks.queued.mockReset();
    mocks.prepareCreate.mockReturnValue(async () => { throw new Error("offline"); });
    await show(generation("image")); await prompt();
    await act(async () => (container.querySelector(".partial-edit-gen") as HTMLButtonElement).click());
    expect(onClose).not.toHaveBeenCalled();
    expect(mocks.queued).not.toHaveBeenCalled();
    expect(container.textContent).toContain("접수됐는지 확인하지 못했습니다");
    expect(gen().textContent).toContain("접수 확인");
  });
  it("partial_edit_unknown_reuses_body_and_key", async () => {
    const { HttpError } = await import("../src/lib/http");
    await render(); await prompt();
    mocks.uploadCapture.mockResolvedValue({ project: "project", path: "unique.png", reused: false, discard_token: "capture" });
    mocks.prepareCreate.mockReturnValueOnce(async () => ({ id: "" }))
      .mockReturnValueOnce(async () => { throw new HttpError(400, "invalid"); });
    const gen = () => container.querySelector(".partial-edit-gen") as HTMLButtonElement;
    for (let i = 0; i < 3; i++) {
      await act(async () => gen().click());
      if (i < 2) expect(gen().textContent).toContain("접수 확인");
    }
    const calls = mocks.prepareCreate.mock.calls;
    expect(calls[0][3]).toEqual(expect.any(String));
    expect(calls[1][0]).toBe(calls[0][0]);
    expect(calls[2]).toEqual(calls[0]);
    expect(mocks.uploadCapture).toHaveBeenCalledOnce();
    expect(mocks.discard).not.toHaveBeenCalled();
    expect(mocks.queued).toHaveBeenCalledOnce();
    await act(async () => gen().click());
    expect(calls[3][3]).not.toBe(calls[0][3]);
  });
  it("라이브러리 수정에서 재사용 키의 표식 없는 409만 접수 확인을 풀고 새 요청 비용을 알린다", async () => {
    const { HttpError } = await import("../src/lib/http");
    mocks.uploadCapture.mockResolvedValue({ project: "project", path: "conflict.png", reused: false, discard_token: "capture" });
    mocks.prepareCreate.mockReturnValueOnce(async () => { throw new HttpError(409, "conflict"); })
      .mockReturnValueOnce(async () => { throw new HttpError(409, "paused", "paused", undefined, true); })
      .mockReturnValueOnce(async () => { throw new HttpError(409, "409: KT 결과를 먼저 저장하세요."); });
    await render(); await prompt(); await generate();
    const button = () => container.querySelector(".partial-edit-gen")!.textContent;
    expect(button()).toContain("접수 확인");
    await generate();
    expect(button()).toContain("접수 확인");
    await generate();
    expect(container.textContent).toContain("크레딧이 또 나갑니다");
    expect(container.textContent).toContain("나갑니다. KT 결과를 먼저 저장하세요.");
    expect(button()).toContain("Generate");
    expect(mocks.queued).not.toHaveBeenCalled();
    expect(mocks.discard).not.toHaveBeenCalled();
    await generate();
    const keys = mocks.prepareCreate.mock.calls.map(call => call[3]);
    expect(keys.slice(1, 3)).toEqual([keys[0], keys[0]]);
    expect(keys[3]).not.toBe(keys[0]);
  });
  it.each(["closed", "changed"])("수정 재확인 409 안내가 불가능하면 키를 유지한다 (%s)", async mode => {
    const { HttpError } = await import("../src/lib/http");
    let refuse!: () => void;
    mocks.uploadCapture.mockResolvedValue({ project: "project", path: mode + ".png", reused: true });
    mocks.prepareCreate.mockReturnValueOnce(async () => { throw new Error("offline"); })
      .mockReturnValueOnce(() => new Promise((_, reject) => { refuse = () => reject(new HttpError(409, "conflict")); }));
    await render(); await prompt(); await generate(); await generate();
    if (mode === "closed") await act(async () => root.render(null));
    else mocks.current = false;
    await act(async () => refuse());
    expect(container.textContent).not.toContain("크레딧이 또 나갑니다");
    await act(async () => root.render(null));
    mocks.current = true;
    await render(); await prompt(); await generate();
    const keys = mocks.prepareCreate.mock.calls.map(call => call[3]);
    expect(keys).toEqual([keys[0], keys[0], keys[0]]);
    expect(mocks.queued).toHaveBeenCalledOnce();
  });

  it("수정 창을 닫고 같은 본문을 복원하면 422에도 앞선 키와 캡처를 유지한다", async () => {
    const { HttpError } = await import("../src/lib/http");
    mocks.uploadCapture.mockResolvedValue({ project: "project", path: "reopened.png", reused: false, discard_token: "capture" });
    mocks.prepareCreate.mockReturnValueOnce(async () => { throw new Error("offline"); })
      .mockReturnValueOnce(async () => { throw new HttpError(422, "invalid", "invalid_edit_state"); });
    await render(); await prompt(); await generate();
    await act(async () => root.render(null));
    await render(); await prompt(); await generate();
    expect(container.textContent).toContain("기존 요청");
    expect.soft(container.textContent).toContain("수정 상태를 저장할 수 없습니다");
    expect(mocks.discard).not.toHaveBeenCalled();
    const flash = vi.fn();
    window.addEventListener("ch:flash", flash);
    try { await generate(); } finally { window.removeEventListener("ch:flash", flash); }
    expect(flash).toHaveBeenLastCalledWith(expect.objectContaining({ detail: "앞서 보낸 요청으로 확인했습니다. 한 장 더 만들려면 다시 누르세요." }));
    expect(mocks.queued).toHaveBeenCalledOnce();
    const calls = mocks.prepareCreate.mock.calls;
    expect(calls.slice(1)).toEqual([calls[0], calls[0]]);
  });
});

// Jay 12-14 시안 B — 제목은 미디어 비교 COMPARE 와 같은 글자의 EDIT + 종류 표(이미지 IMAGE · 영상 VIDEO). 그린 프레임이 없으면 숫자 없음.
it("수정 창 제목 = EDIT + 종류 표(IMAGE·VIDEO), 아이콘·한글 제목 없음", async () => {
  await render();
  const brand = () => container.querySelector(".partial-edit-head .partial-edit-brand")!;
  expect(brand().textContent).toBe("EDITVIDEO");
  expect(brand().querySelector(".partial-edit-kind.video")).not.toBeNull();
  expect(container.querySelector(".partial-edit-count")).toBeNull();
  expect(container.querySelector(".partial-edit-head .partial-edit-title")).toBeNull(); // 옛 아이콘 + 한글 제목 칸은 없다(닫기 ✕ 아이콘은 그대로)
  expect(brand().querySelector("svg")).toBeNull();
  expect(container.querySelector('[role="dialog"]')!.getAttribute("aria-label")).toBe("영상 수정");
  await render(generation("image"));
  expect(brand().textContent).toBe("EDITIMAGE");
  expect(brand().querySelector(".partial-edit-kind.image")).not.toBeNull();
});
it.each([true, false])("영상 Edit는 글·모델 설정을 열고 저장된 프레임만 되살려 이어 그린다 (저장 %s)", async saved => {
  setHubFeatures(["edit_state_v1"]);
  localStorage.clear();
  const params = { resolution: "1080p", aspect_ratio: "auto", mode: "video_edit", duration: 5,
    bitrate_mode: "standard", generate_audio: false };
  const shape = { kind: "shape", shape: "ellipse", color: "#0000ff", size: 3,
    from: { x: 10, y: 20 }, to: { x: 100, y: 150 } } as const;
  const state: SavedEditState = { kind: "video", v: 1, model: "seedance_2_5", params, w: 1280, h: 720,
    frameTime: 1.5, prompt: "달을 지워", sheets: [
      { timeSec: 0.5, items: [shape, { ...shape, shape: "arrow" }] },
      { timeSec: 1.5, items: [{ kind: "text", at: { x: 10, y: 20 }, text: "달", color: "#ff0000", size: 16 }] },
    ] };
  const from = { ...generation(), id: "child", model: state.model, params,
    prompt: state.prompt + "\n" + frameNote([0.5, 1.5], true),
    references: ["source.mp4", "first.png", "second.png", "moon.png"].map((file_path, i) => ({
      file_path, type: i ? "image" : "video", role: i ? "image_references" : "video", source: file_path,
    })) } as Generation;
  await act(async () => root.render(<PartialEditModal gen={generation()} mode="video" workspace={workspace}
    restore={{ from, state: saved ? state : undefined }} onQueued={mocks.queued} onClose={vi.fn()} />));
  expect(container.querySelector('[aria-label="수정 지시"]')?.textContent).toBe(state.prompt);
  expect(button("수정 모델").textContent).toContain("Seedance 2.5");
  expect(button("영상 수정 해상도").textContent).toContain("1080p");
  expect(button("비트레이트").textContent).toContain("Standard");
  expect(button("소리 꺼짐 · 눌러서 켜기").getAttribute("aria-pressed")).toBe("false");
  const names = () => [...container.querySelectorAll(".pe-prompt .sl-reftray-name")].map(node => node.textContent);
  const marks = () => [...container.querySelectorAll(".cm-mark")].map(node => node.getAttribute("aria-label"));
  if (!saved) {
    expect(names()).toEqual(["그린 프레임"]);
    expect(marks()).toEqual([]);
    expect(scrub().getAttribute("aria-valuenow")).toBe("0");
    expect(mocks.fetchBlob).toHaveBeenCalledTimes(1);
    return;
  }
  expect(marks()).toEqual(["그린 프레임 0.50초", "그린 프레임 1.50초"]);
  expect(names()).toEqual(["0.50초", "1.50초", "moon.png"]);
  const canvas = container.querySelector("canvas")!;
  const ctx = canvas.getContext("2d")!;
  expect(ctx.fillText).toHaveBeenCalledWith("달", 10, 20);
  const styles = readFileSync(new NodeURL("../src/styles/partial-edit.css", import.meta.url), "utf8");
  expect(styles).toMatch(/\.pe-prompt button\.sl-reftray-item:enabled:hover img[^{]*\{[^}]*border-color: var\(--accent\)/);
  expect(container.querySelectorAll(".pe-prompt button.sl-reftray-item")).toHaveLength(2);
  const seek = async (time: string) => {
    await act(async () => button(time + "초 프레임으로 이동").click());
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(scrub().getAttribute("aria-valuenow")).toBe(String(Number(time)));
    expect(container.querySelector(".cm-mark.cur")?.getAttribute("aria-label")).toBe("그린 프레임 " + time + "초");
  };
  await seek("0.50");
  expect(ctx.ellipse).toHaveBeenCalled();
  expect(ctx.lineTo).toHaveBeenCalledWith(100, 150);
  await act(async () => { for (const event of ["pointerdown", "pointerup"]) pointer(canvas, event, 30); });
  await seek("1.50");
  await act(async () => button("전체 지우기").click());
  expect(marks()).toEqual(["그린 프레임 0.50초"]);
  expect(names()).toEqual(["0.50초", "moon.png"]);
  await generate();
  expect(mocks.queued).toHaveBeenCalledWith(expect.objectContaining({ id: "result" }));
  const body = mocks.prepareCreate.mock.calls[0][0];
  expect(body).toMatchObject({ edit_source_gen_id: "source", params, model: state.model });
  expect(body.edit_state.sheets).toHaveLength(1);
  expect(body.edit_state.sheets[0].items).toEqual([...state.sheets[0].items, expect.objectContaining({ kind: "pen" })]);
  expect(body.references[2].file_path).toBe("moon.png");
});

// 12-15 묶음 리뷰 R9 — 영상 수정에 참고 그림만 넣고 다른 기록 카드를 누르면 묻지 않고 바뀌어 넣은 그림이 사라졌다
describe("기록 카드로 판 바꾸기", () => {
  it("참고 그림만 넣은 뒤 다른 판을 누르면 먼저 묻는다", async () => {
    mocks.model = "kling_video_edit";
    const source = generation();
    const child = { ...source, id: "child", parent_gen_id: "source", prompt: "영상 수정" } as Generation;
    mocks.editHistory.mockResolvedValue({ focus_id: "source", versions: [source, child], truncated: false, local_source: true });
    const onOpenVersion = vi.fn();
    await act(async () => root.render(<PartialEditModal gen={source} mode="video" workspace={workspace} onQueued={mocks.queued}
      onClose={vi.fn()} onOpenVersion={onOpenVersion} />));
    for (let i = 0; i < 4; i += 1) await act(async () => {});
    const payload = JSON.stringify([{ project: "project", path: "a.png", name: "a.png", type: "image" }]);
    await act(async () => {
      container.querySelector(".sl-reftray")!.dispatchEvent(Object.assign(new Event("drop", { bubbles: true, cancelable: true }), {
        dataTransfer: { types: [DRAG_TYPES.asset], getData: (type: string) => type === DRAG_TYPES.asset ? payload : "", files: [], items: [] },
      }));
    });
    expect([...container.querySelectorAll(".sl-reftray-item .sl-reftray-name")].map((n) => n.textContent)).toContain("a.png");
    await act(async () => button("v1 고치기").click());
    expect(onOpenVersion).not.toHaveBeenCalled();
    expect(document.querySelector(".host-exit-confirm")?.textContent).toContain("그린 표시를 바꿀까요?");
  });
});
