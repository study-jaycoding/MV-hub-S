// @vitest-environment jsdom
import { readFileSync, readdirSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import { AppOverlays } from "../src/components/app/AppOverlays";
import { act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../src/api";
import { APP_EVENTS } from "../src/lib/appEvents";
import { DRAG_TYPES } from "../src/lib/dragTypes";
import { ASSET_DESTINATIONS_FEATURE, setHubFeatures } from "../src/lib/hubFeatures";
import { SceneBoard } from "../src/components/scene/SceneBoard";
import { SceneVariantPopup } from "../src/components/scene/SceneVariantPopup";
import { InfoPopup } from "../src/components/InfoPopup";
import { MediaPreview } from "../src/components/MediaPreview";
import { GenerationCardMenu } from "../src/components/common/CardMenu";
import { PartialEditHost } from "../src/components/edit/PartialEditHost";
import { resolvePortEdges } from "../src/lib/sceneEdges";
import { collectSceneGenerationAssignment, sceneAssignmentParams } from "../src/lib/sceneGenerationInputs";
import { editDestination } from "../src/lib/spotlightSubmit";
import { settleCanvasGenerationAttempt } from "../src/lib/canvasGenerationRecovery";
import { runSubmission } from "../src/features/generation/api";
import type { EditCanvasOps } from "../src/lib/canvasResultSubmit";
import type { Scene, SceneCard } from "../src/lib/scenes";
import type { Generation, InfoTarget, PreviewTarget } from "../src/types";

vi.mock("virtua", async () => {
  const { forwardRef, useImperativeHandle } = await import("react");
  return { Virtualizer: forwardRef((props: { data: unknown[]; children: (row: unknown) => React.ReactNode }, ref) => {
    useImperativeHandle(ref, () => ({ scrollToIndex: () => {} }));
    return <>{props.data.map(props.children)}</>;
  }) };
});
const fixture = vi.hoisted(() => ({ gpu: false, data: {} }));
vi.mock("../src/lib/useSceneGenData", () => ({ useSceneGenData: () => fixture.data }));
vi.mock("../src/lib/theme", async (original) => ({
  ...await original<typeof import("../src/lib/theme")>(), useUnifiedBoardFlag: () => false,
}));
vi.mock("../src/features/canvas/gpu/gpuMode", async (original) => {
  const real = await original<typeof import("../src/features/canvas/gpu/gpuMode")>();
  return { ...real, useGpuBoardMode: (args: Parameters<typeof real.useGpuBoardMode>[0]) => {
    const gpu = real.useGpuBoardMode(args);
    return fixture.gpu ? { ...gpu, mode: { ...gpu.mode, phase: "gpu" } } : gpu;
  } };
});
vi.mock("../src/features/canvas/gpu/gpuHit", async (original) => ({
  ...await original<typeof import("../src/features/canvas/gpu/gpuHit")>(),
  hitTop: () => ({ id: "opened" }), isOccluded: () => false,
}));
vi.mock("../src/lib/download", async (original) => ({
  ...await original<typeof import("../src/lib/download")>(), fetchBlob: async () => new Blob(["original"]),
}));
vi.mock("../src/lib/modelPolicy", async (original) => ({ ...await original<typeof import("../src/lib/modelPolicy")>(), useModelPolicy: () => ({ allowed: new Set(), status: "ready" }) }));
vi.mock("../src/lib/useModels", async (original) => ({
  ...await original<typeof import("../src/lib/useModels")>(), sharedCostEstimate: async () => ({ credits: 1 }),
  useModels: (_: unknown, { initialModel }: { initialModel: string }) => ({ model: initialModel, paramsModel: initialModel,
    params: [{ name: "aspect_ratio", enum: ["1:1"] }, { name: "resolution", enum: ["720p"] }] }),
}));

const gen = { id: "same", model: "nano_banana_3", status: "done", prompt: "원본", created_at: "2026-12-14",
  params: {}, references: [], tags: [], auto_tags: [], is_mine: true, comment_count: 0,
  assets: [{ id: "image", type: "image", file_path: "/same.png", thumbnail_path: "/same.png" }] } as unknown as Generation;
const target = { sceneId: "scene", cardId: "opened" };
const preview = { type: "image", url: "/same.png", name: "원본", genId: gen.id, ...target } as PreviewTarget;
const workspace = { scope: "personal", id: null, name: null } as const;
const noop = () => {};
const onInfo = vi.fn(), onPreview = vi.fn(), onItemMenu = vi.fn(), queued = vi.fn(), detail = vi.fn();
const listen = (e: Event) => detail((e as CustomEvent).detail);
let host: HTMLDivElement, root: Root, cards: SceneCard[];
const render = (node: ReactNode) => act(async () => root.render(node));
const el = (selector: string) => document.querySelector<HTMLElement>(selector)!;
const click = (selector: string) => act(async () => el(selector).click());
const fire = (selector: string, type: string, button = 0) => act(async () => {
  el(selector).dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button, clientX: 100, clientY: 90 }));
});

beforeEach(() => {
  vi.clearAllMocks();
  fixture.gpu = false;
  const data = { [gen.id]: gen };
  fixture.data = { genData: data, genDataRef: { current: data }, setGenData: noop, missingIds: new Set(), disabledIds: new Set(), refParents: {} };
  cards = ["other", "opened"].map((id, i) => ({ id, kind: "generation", genId: gen.id, x: 100 + i * 300, y: 100 }));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("격리 시험"); }));
  vi.stubGlobal("createImageBitmap", async () => ({ width: 500, height: 500, close: noop }));
  URL.createObjectURL = vi.fn(() => "blob:media");
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(api, "getGeneration").mockResolvedValue(gen);
  vi.spyOn(api, "editHistory").mockResolvedValue({ focus_id: gen.id, versions: [gen], truncated: false, local_source: true });
  vi.spyOn(api, "genComments").mockResolvedValue([]);
  vi.spyOn(api, "prepareCreate").mockImplementation(() => { throw new Error("일반 생성 경로"); });
  vi.spyOn(api, "uploadCapture").mockResolvedValue({ project: "captures", path: "file.png", discard_token: "fresh" } as never);
  vi.spyOn(api, "discardCapture").mockResolvedValue(undefined as never);
  localStorage.clear(); sessionStorage.clear();
  window.addEventListener(APP_EVENTS.partialEdit, listen);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount()); host.remove();
  window.removeEventListener(APP_EVENTS.partialEdit, listen);
  setHubFeatures([]); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

const node = '[data-id="opened"] .linb-node';
const board = () => render(<SceneBoard scene={{ id: "scene", name: "S", created_at: 0, edges: [], groups: [], cards } as Scene}
  onChange={noop} onInfo={onInfo} onPreview={onPreview} onItemMenu={onItemMenu} />);
const infoEdit = async (info: InfoTarget) => {
  expect(info).toMatchObject(target);
  await render(<InfoPopup target={info} onClose={noop} onPreview={noop} />);
  await click(".info-head-actions .info-board-btn");
  expect(detail).toHaveBeenLastCalledWith({ genId: gen.id, mode: "image", ...target });
};
const previewEdit = async (item: PreviewTarget) => {
  await render(<MediaPreview target={item} onClose={noop} />);
  await click(".preview-edit-btn");
  expect(detail).toHaveBeenLastCalledWith({ genId: gen.id, mode: "image", ...target });
};

it("같은 생성물 두 노드 중 둘째의 정보 단추와 휠 클릭 → 정보 창 → 수정", async () => {
  await board();
  await click(node + " .ov-info");
  await fire(node, "auxclick", 1);
  expect(onInfo).toHaveBeenCalledTimes(2);
  for (const [info] of onInfo.mock.calls) await infoEdit(info);
});
it("GPU 보기에서 판을 휠 클릭한 자리의 노드 → 정보 창 → 수정", async () => {
  fixture.gpu = true;
  await board();
  await fire(".scene-board", "auxclick", 1);
  await infoEdit(onInfo.mock.calls[0][0]);
});
it("결과 목록의 정보 → 수정", async () => {
  await render(<SceneVariantPopup card={cards[1]} total={1} generations={[gen]} sceneId="scene" dimIds={new Set()}
    disabledIds={new Set()} projects={[]} autoTagOptions={[]} view={{ scale: 1, layout: "grid", groupByDate: false, fill: true }}
    ui={{ selectedIds: new Set(), setSelected: noop, resolveHighlightedIds: new Set(), scrollRequest: null, gripDragging: false, setGripDragging: noop }}
    gen={{ onInfo, onReview: noop, onBulkTags: noop, onPublish: noop, onUnpublish: noop, onFinalize: noop, onUnfinalize: noop }}
    actions={{ setCardMenu: noop, setCardVariant: noop, pruneVariants: noop, latestCard: () => cards[1] }} />);
  await click(".ov-info");
  await infoEdit(onInfo.mock.calls[0][0]);
});
it.each(["preview", "info"])("우클릭 메뉴 → %s → 수정", async (key) => {
  await board();
  await fire(node, "contextmenu", 2);
  const [[g, x, y, sceneId, cardId]] = onItemMenu.mock.calls;
  expect([sceneId, cardId]).toEqual(["scene", "opened"]);
  await render(<GenerationCardMenu menu={{ gen: g, group: [g], x, y, sceneId, cardId }} onClose={noop} onPreview={onPreview} onInfo={onInfo} />);
  await click(`[data-menu="${key}"]`);
  if (key === "preview") await previewEdit(onPreview.mock.calls[0][0]);
  else await infoEdit(onInfo.mock.calls[0][0]);
});
it("크게 보기에서 현재 항목의 노드로 수정·업스케일, Ctrl 정보 단추도 같은 위치", async () => {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, width: 500, height: 500 } as DOMRect);
  vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(500);
  vi.spyOn(HTMLImageElement.prototype, "naturalHeight", "get").mockReturnValue(500);
  const upscale = vi.fn();
  window.addEventListener(APP_EVENTS.upscale, upscale, { once: true });
  await render(<MediaPreview target={{ ...preview, cardId: "other", items: [preview], index: 0 }} onClose={noop}
    cardActions={{ onInfo, canFinalize: () => false, autoTagOptions: [], onOpenComments: noop } as never} />);
  await click(".preview-upscale-btn");
  expect(upscale.mock.calls[0][0].detail).toMatchObject(target);
  await click(".preview-edit-btn");
  expect(detail).toHaveBeenCalledWith(expect.objectContaining(target));
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Control", ctrlKey: true, bubbles: true })); });
  await click(".mp-card-layer .ov-info");
  await infoEdit(onInfo.mock.calls[0][0]);
});
it("@ 칸은 노드를 싣지 않는다", async () => {
  await render(<MediaPreview target={{ ...preview, sceneId: "@team" }} onClose={noop} />);
  await click(".preview-edit-btn");
  expect(detail).toHaveBeenCalledWith({ genId: gen.id, mode: "image" });
});

function makeCanvas() {
  const send = vi.fn(async () => ({ ...gen, id: "new" }));
  const confirm = vi.fn(() => true);
  const ops: EditCanvasOps = {
    accepts: (_, id) => cards.some((card) => card.id === id),
    destination: ({ cardId }, source) => {
      const byId = new Map(cards.map((card) => [card.id, card]));
      if (!byId.has(cardId)) throw new Error("노드가 사라졌습니다.");
      const edges = cards.filter((card) => card.kind === "set").map(({ id }) => ({ id: "e-" + id, from: id, to: "opened" }));
      const assignment = collectSceneGenerationAssignment(cardId, byId, resolvePortEdges(byId, edges));
      return editDestination(sceneAssignmentParams(assignment, source.project_id || undefined, source.folder_path || undefined, new Set(["자동"])));
    },
    prepare: vi.fn(async (scene_id, card_id) => ({ scene_id, card_id, attempt_id: "attempt", generation_id: "new" })),
    state: () => "pending",
    isRemoved: () => false,
    submit: vi.fn((link, _body, ws, scope) => runSubmission({
      operationId: link.attempt_id, context: { ...scope, workspace: ws, canvasLink: link }, send,
    }, { confirm, apply: (g) => { cards = settleCanvasGenerationAttempt(cards, link.card_id, g.id); } })),
    discard: vi.fn(),
  };
  return { ops, send, confirm };
}

function mockDrawing() {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) {
    return {
      canvas: this, stroke: noop, strokeRect: noop, setLineDash: noop, fillText: noop,
      save: noop, restore: noop, clearRect: noop, beginPath: noop, arc: noop, fill: noop, drawImage: noop,
      getImageData: () => ({ data: [0, 0, 0, 255] }),
    } as unknown as CanvasRenderingContext2D;
  });
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb) => cb(new Blob(["png"])));
  vi.spyOn(HTMLCanvasElement.prototype, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, width: 500, height: 500 } as DOMRect);
  Element.prototype.setPointerCapture = noop;
}

async function open(ops: EditCanvasOps) {
  mockDrawing();
  await board();
  await fire(node, "dblclick");
  const item = onPreview.mock.calls[0][0];
  await render(<><MediaPreview target={item} onClose={noop} /><PartialEditHost canvas={ops} workspace={workspace} onQueued={queued} /></>);
  await click(".preview-edit-btn");
  const input = el('[aria-label="수정 지시"]');
  act(() => { input.textContent = "색 수정"; input.dispatchEvent(new Event("input", { bubbles: true })); });
  for (const type of ["pointerdown", "pointerup"]) act(() => {
    el(".partial-edit-stagebox canvas").dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, clientX: 50, clientY: 50 }), { pointerId: 1 }));
  });
}

const generate = () => click(".partial-edit-gen");
const librarySet: SceneCard = { id: "set", kind: "set", x: 0, y: 0,
  setCfg: { folder: { projectId: "dest", path: "result" }, tagsText: "night, Night" } };
const assetSet: SceneCard = { id: "asset", kind: "set", x: 0, y: 0,
  setCfg: { folder: { kind: "asset", project: "Art", path: "cuts" } } };

it("크게 보기 → 수정 → 보낼 때 연결된 SET을 캡처와 본문에 적용하고, 연 노드에만 붙인다", async () => {
  const { ops, send } = makeCanvas();
  await open(ops);
  cards.push(librarySet, assetSet);
  setHubFeatures([ASSET_DESTINATIONS_FEATURE]);
  await generate();
  expect(api.uploadCapture).toHaveBeenCalledWith(expect.any(Blob), expect.objectContaining({ target_project_id: "dest" }));
  expect(ops.prepare).toHaveBeenCalledWith("scene", "opened");
  expect(vi.mocked(ops.submit).mock.calls[0][1]).toMatchObject({ project_id: "dest", folder_path: "result", tags: ["night"],
    asset_destinations: [{ project: "Art", dir: "cuts" }], auto_tags: ["자동"], prompt: "색 수정" });
  expect(vi.mocked(ops.submit).mock.calls[0][1].edit_source_gen_id).toBe(gen.id);
  expect(api.editHistory).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenCalledTimes(1);
  expect(cards.slice(0, 2).map((c) => c.genId)).toEqual(["same", "new"]);
  expect(queued).toHaveBeenCalledTimes(1);
  expect(el('[aria-label="수정 지시"]').textContent).toBe("색 수정");
  expect(api.prepareCreate).not.toHaveBeenCalled();
});

it("이미지 영역 수정은 재사용할 안내와 지시를 prompt에만 보낸다", async () => {
  const { ops } = makeCanvas();
  await open(ops);
  await click('.pe-dock [aria-label="영역"]');
  for (const type of ["pointerdown", "pointermove", "pointerup"]) act(() => {
    const pos = type === "pointerdown" ? 100 : 180;
    el(".partial-edit-stagebox canvas").dispatchEvent(Object.assign(
      new MouseEvent(type, { bubbles: true, clientX: pos, clientY: pos }), { pointerId: 1 }));
  });
  const input = el('[aria-label="영역 지시"]');
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "문을 파랗게");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click('[aria-label="작업 추가"]');
  await generate();
  const intro = "그림의 빨간 점선 상자와 번호는 위치 표시다. 표시한 상자 안만 아래처럼 고치고, 상자·번호는 결과에 그리지 마라.";
  const body = vi.mocked(ops.submit).mock.calls[0][1];
  expect(body.prompt).toBe(intro + "\n1번 상자: 문을 파랗게\n색 수정");
  expect(body).not.toHaveProperty("display_prompt");
});

it("라이브러리 SET이 없으면 원본 폴더 유지, 접수 불명 → 확인 실패 → 같은 자리 표·같은 본문으로만 확인", async () => {
  vi.mocked(api.getGeneration).mockResolvedValue({ ...gen, project_id: "source", folder_path: "original" });
  const { ops, send, confirm } = makeCanvas();
  await open(ops);
  send.mockRejectedValueOnce(new TypeError("응답 유실"));
  await generate();
  expect(host.textContent).toContain("접수 확인");
  cards.push(librarySet);
  confirm.mockReturnValueOnce(false);
  await generate();
  expect(host.textContent).toContain("접수 여부를 아직 확인");
  await generate();
  const calls = vi.mocked(ops.submit).mock.calls;
  expect(calls[0][1]).toMatchObject({ project_id: "source", folder_path: "original" });
  expect(calls).toHaveLength(3);
  expect(calls.every(([link, body]) => link === calls[0][0] && body === calls[0][1])).toBe(true);
  expect(ops.prepare).toHaveBeenCalledTimes(1);
  expect(api.uploadCapture).toHaveBeenCalledTimes(1);
  expect(api.discardCapture).not.toHaveBeenCalled();
  expect(ops.discard).not.toHaveBeenCalled();
  expect(queued).toHaveBeenCalledTimes(1);
});

it("자동 정리된 부분 수정은 캡처와 번호를 재사용하고 복구 불가 409를 알린 다음에만 새로 만든다", async () => {
  const { HttpError } = await import("../src/lib/http");
  const { ops, send } = makeCanvas();
  await open(ops);
  send.mockRejectedValueOnce(new TypeError("lost")).mockRejectedValueOnce(new HttpError(409, "409: 기존 공간 불일치"));
  await generate();
  ops.state = () => "gone";
  vi.mocked(ops.prepare).mockResolvedValueOnce({ scene_id: "scene", card_id: "opened", attempt_id: "fresh", generation_id: "next" });
  await generate();
  const calls = vi.mocked(ops.submit).mock.calls;
  expect.soft(calls[1][0]).toBe(calls[0][0]);
  expect(calls[1][1]).toBe(calls[0][1]);
  expect.soft(calls[1][4]).toBe(true);
  expect(api.uploadCapture).toHaveBeenCalledOnce();
  expect(api.discardCapture).not.toHaveBeenCalled();
  expect(host.textContent).toContain("다시 누르면 새로 만들어 크레딧이 또 나갑니다. 기존 공간 불일치");
  expect(ops.discard).toHaveBeenCalledWith(calls[0][0]);
  await generate();
  expect(calls[2][0].attempt_id).toBe("fresh");
  expect(api.uploadCapture).toHaveBeenCalledTimes(2);
});

it("잘못된 태그·미지원 어셋 폴더·노드 삭제는 업로드 전 차단", async () => {
  const { ops, send } = makeCanvas();
  await open(ops);
  cards.push({ ...librarySet, setCfg: { tagsText: "bad/tag" } });
  await generate();
  expect(host.textContent).toContain("태그");
  cards.pop(); cards.push(assetSet);
  await generate();
  expect(host.textContent).toContain("어셋 폴더 저장");
  cards = cards.slice(0, 1);
  await generate();
  expect(host.textContent).toContain("노드가 사라");
  expect(api.uploadCapture).not.toHaveBeenCalled();
  expect(api.prepareCreate).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});
it("자리 확인 실패는 전송하지 않고 새 캡처만 정리", async () => {
  const { ops, confirm, send } = makeCanvas();
  await open(ops);
  confirm.mockReturnValue(false);
  await generate();
  expect(send).not.toHaveBeenCalled();
  expect(ops.discard).toHaveBeenCalledOnce();
  expect(api.discardCapture).toHaveBeenCalledWith("fresh");
});
it("접수 후 노드가 사라지면 목록에만 반영", async () => {
  const { ops, send } = makeCanvas();
  await open(ops);
  send.mockImplementationOnce(async () => { cards = cards.slice(0, 1); return { ...gen, id: "new" }; });
  await generate();
  expect(cards.map((c) => c.genId)).toEqual(["same"]);
  expect(queued).toHaveBeenCalledWith(expect.objectContaining({ id: "new" }));
  expect(api.discardCapture).not.toHaveBeenCalled();
});

it("영상 수정은 영역 도구 없이 SET 프로젝트에 참조와 프레임을 함께 올린다", async () => {
  const { ops } = makeCanvas();
  cards.push(librarySet);
  mockDrawing();
  vi.spyOn(HTMLMediaElement.prototype, "duration", "get").mockReturnValue(5);
  vi.spyOn(HTMLMediaElement.prototype, "src", "set").mockImplementation(function (this: HTMLMediaElement) {
    queueMicrotask(() => this.dispatchEvent(new Event("loadeddata")));
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(noop);
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(noop);
  vi.mocked(api.getGeneration).mockResolvedValue({ ...gen, job_id: "9abf27e3-e932-4f39-87b0-3c278c6b21c8",
    assets: [{ ...gen.assets[0], type: "video", file_path: "/v.mp4" }] });
  vi.spyOn(api, "uploadReferenceFiles").mockResolvedValue({ saved: [
    { project: "imports", path: "up.png", type: "image", name: "up.png" },
  ] } as never);
  await render(<PartialEditHost canvas={ops} workspace={workspace} onQueued={queued} />);
  await act(async () => {
    window.dispatchEvent(new CustomEvent(APP_EVENTS.partialEdit, { detail: { ...target, genId: gen.id, mode: "video" } }));
  });
  expect(el(".pe-dock")).toBeTruthy();
  expect(el('.pe-dock [aria-label="영역"]')).toBeNull();
  await act(async () => {
    el(".sl-reftray").dispatchEvent(Object.assign(new Event("drop", { bubbles: true, cancelable: true }), {
      dataTransfer: { types: ["Files"], getData: () => "", files: [new File(["x"], "up.png", { type: "image/png" })], items: [] },
    }));
    const input = el('[aria-label="수정 지시"]');
    input.textContent = "영상 수정";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await generate();
  expect(api.uploadReferenceFiles).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({ target_project_id: "dest" }));
  expect(api.uploadCapture).toHaveBeenCalledWith(expect.any(Blob), expect.objectContaining({ target_project_id: "dest" }));
  const body = vi.mocked(ops.submit).mock.calls[0][1];
  expect(body).not.toHaveProperty("display_prompt");
  expect(body).toMatchObject({ project_id: "dest", folder_path: "result", edit_source_gen_id: gen.id,
    prompt: "영상 수정\n첫 번째 참고 이미지는 원본 영상 0.000초 장면에 고칠 곳을 표시한 그림입니다. 표시(선·도형)는 결과 영상에 넣지 마세요.",
    references: [{ role: "video" }, { role: "image_references" }, { target_project_id: "dest" }] });
});

it("관련 진행 알림과 재연결만 기록을 다시 읽고 창을 닫으면 그만둔다", async () => {
  await open(makeCanvas().ops);
  const notify = (detail?: string) => act(async () => {
    window.dispatchEvent(new CustomEvent(APP_EVENTS.editHistoryChanged, { detail }));
  });
  await notify("other");
  expect(api.editHistory).toHaveBeenCalledTimes(1);
  await notify(gen.id);
  await notify();
  expect(api.editHistory).toHaveBeenCalledTimes(3);
  await click(".partial-edit-head .assets-x");
  await notify();
  expect(api.editHistory).toHaveBeenCalledTimes(3);
});

it("수정 창 위 비교와 참고 그림이 차례로 쌓이고 Esc로 한 창씩 닫혀 그린 획과 지시가 남는다", async () => {
  mockDrawing();
  const css = readFileSync(new NodeURL("../src/styles/partial-edit.css", import.meta.url), "utf8");
  const child: Generation = { ...gen, id: "child", parent_gen_id: gen.id, references: [
    { id: "ref", type: "image", file_path: "/ref.png", thumbnail_path: null, source: null,
      role: "@Image1", source_url: null, cached: true },
  ] };
  vi.mocked(api.editHistory).mockResolvedValue({ focus_id: gen.id, versions: [gen, child], truncated: false, local_source: true });
  function Windows() {
    const [compareGens, compare] = useState<Generation[] | null>(null);
    return <>
      <style>{css}</style>
      <AppOverlays {...{ compareGens, compareFromEdit: true, onCompareClose: () => compare(null) } as Parameters<typeof AppOverlays>[0]} />
      <PartialEditHost workspace={workspace} onQueued={queued} onCompare={compare} />
    </>;
  }
  await render(<Windows />);
  await act(async () => { window.dispatchEvent(new CustomEvent(APP_EVENTS.partialEdit, { detail: { genId: gen.id } })); });
  const input = el('[aria-label="수정 지시"]');
  act(() => { input.textContent = "그대로"; input.dispatchEvent(new Event("input", { bubbles: true })); });
  for (const type of ["pointerdown", "pointerup"]) act(() => {
    el(".partial-edit-stagebox canvas").dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, clientX: 50, clientY: 50 }), { pointerId: 1 }));
  });
  const undo = () => (el('.pe-dock [aria-label="되돌리기"]') as HTMLButtonElement).disabled;
  expect(undo()).toBe(false);
  await click('[aria-label="Original 선택"]');
  await click('[aria-label="v1 선택"]');
  await click(".pe-history .cmp-open-btn");
  await act(async () => { await vi.dynamicImportSettled(); });
  expect(el(".pe-comparison .cmp-modal")).toBeTruthy();
  const key = (key: string, ctrlKey = false) => act(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key, ctrlKey, bubbles: true, cancelable: true }));
  });
  key("z", true);
  key("m");
  expect(el('.pe-dock [aria-label="영역"]').getAttribute("aria-pressed")).toBe("false");
  await click(".pe-comparison .cmp-ref-btn");
  const lightbox = el(".pe-comparison .cmp-srcbox");
  expect(lightbox).toBeTruthy();
  const modalZ = Number(getComputedStyle(el(".pe-comparison .cmp-modal")).zIndex);
  expect(modalZ).toBe(1211);
  expect(Number(getComputedStyle(lightbox).zIndex)).toBeGreaterThan(modalZ);
  key("Escape");
  expect(el(".cmp-srcbox")).toBeNull();
  expect(el(".cmp-modal")).toBeTruthy();
  key("Escape");
  expect(el(".cmp-modal")).toBeNull();
  expect(el('[aria-label="수정 지시"]').textContent).toBe("그대로");
  expect(undo()).toBe(false);
  key("z", true);
  expect(undo()).toBe(true);
});

const REGION_SENT = "그림의 빨간 점선 상자와 번호는 위치 표시다. 표시한 상자 안만 아래처럼 고치고, 상자·번호는 결과에 그리지 마라.\n"
  + "1번 상자: 포커 카드로 교체\n2번 상자: 손목 시계로 교체\n교체되는곳 이외에는";
const edited = { ...gen, id: "child", parent_gen_id: gen.id, prompt: REGION_SENT, params: { aspect_ratio: "1:1" },
  assets: [{ id: "child-image", type: "image", file_path: "/child.png", thumbnail_path: "/child.png" }],
  references: [{ id: "ref", type: "image", file_path: "asset:captures|sent.png", thumbnail_path: "/sent-thumb.png", source: null,
    role: "@Image1", source_url: null, cached: true }] } as unknown as Generation;
const stroke = () => { for (const type of ["pointerdown", "pointerup"]) act(() => {
  el(".partial-edit-stagebox canvas").dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, clientX: 50, clientY: 50 }), { pointerId: 1 }));
}); };
async function openWithHistory() {
  mockDrawing();
  vi.mocked(api.editHistory).mockImplementation(async (id) => ({ focus_id: id, versions: [gen, edited], truncated: false, local_source: true }));
  await render(<PartialEditHost workspace={workspace} onQueued={queued} />);
  await act(async () => { window.dispatchEvent(new CustomEvent(APP_EVENTS.partialEdit, { detail: { genId: gen.id } })); });
}

it("카드를 누르면 그 판을 고친다 — 그린 것이 있으면 먼저 묻고, 창 위에 'v1 고치는 중'(Jay 12-15 시안 v3)", async () => {
  await openWithHistory();
  expect(el(".partial-edit-target").textContent).toBe("Original 고치는 중");
  stroke();
  await click('[aria-label="v1 고치기"]');
  expect(el(".host-exit-confirm").textContent).toContain("그린 표시를 바꿀까요?");
  await click(".host-exit-confirm .settings-action.ghost"); // 취소 — 그대로
  expect(el(".partial-edit-target").textContent).toBe("Original 고치는 중");
  expect((el('.pe-dock [aria-label="되돌리기"]') as HTMLButtonElement).disabled).toBe(false);
  await click('[aria-label="v1 고치기"]');
  await click(".host-exit-confirm .settings-action.danger");
  expect(api.editHistory).toHaveBeenLastCalledWith("child");
  expect(el(".partial-edit-target").textContent).toBe("v1 고치는 중");
  expect(el('[aria-label="v1 고치기"]').getAttribute("aria-current")).toBe("true");
  expect(el(".pe-viewing")).toBeNull();
});

it("Edit 를 누르면 그 수정의 영역 지시·글이 고친 판 위에 돌아오고, 상자를 그리면 번호대로 붙는다", async () => {
  await openWithHistory();
  await click('[aria-label="v1 수정 되살리기"]'); // 그린 것이 없으면 묻지 않는다
  expect(el(".host-exit-confirm")).toBeNull();
  expect(el('[aria-label="v1 수정 되살리기"]').getAttribute("aria-pressed")).toBe("true");
  expect(el(".pe-resend")).toBeNull();
  expect(el(".partial-edit-target").textContent).toBe("Original 고치는 중");
  expect([...document.querySelectorAll(".pe-pending .pe-region-chip")].map((c) => c.textContent))
    .toEqual(["영역 1: 포커 카드로 교체 · 상자 없음", "영역 2: 손목 시계로 교체 · 상자 없음"]);
  expect(el('[aria-label="수정 지시"]').textContent).toBe("교체되는곳 이외에는");
  expect(el(".pe-underlay").getAttribute("src")).toContain("sent.png");
  expect((el(".partial-edit-gen") as HTMLButtonElement).disabled).toBe(true); // 상자 없는 지시가 남아 있으면 못 보낸다
  await click('.pe-dock [aria-label="영역"]');
  const drag = (type: string, x: number, y: number) => act(() => {
    el(".partial-edit-stagebox canvas").dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, clientX: x, clientY: y }), { pointerId: 1 }));
  });
  drag("pointerdown", 40, 40); drag("pointermove", 120, 120); drag("pointerup", 120, 120);
  expect([...document.querySelectorAll(".pe-pending .pe-region-chip")].map((c) => c.textContent)).toEqual(["영역 2: 손목 시계로 교체 · 상자 없음"]);
  expect([...document.querySelectorAll(".pe-region-chips:not(.pe-pending) .pe-region-chip")].map((c) => c.textContent))
    .toContain("영역 1: 포커 카드로 교체"); // 그린 상자 1에 붙었다
  expect(el(".partial-edit-gen").hasAttribute("disabled")).toBe(true); // 2번이 아직 상자 없음
});

it("영역 지시를 한 번 누르면 처음 그릴 때의 판이 그 글로 다시 열리고, 바꾸면 그 지시가 바뀐다", async () => {
  await openWithHistory();
  await click('[aria-label="v1 수정 되살리기"]');
  await click('.pe-dock [aria-label="영역"]');
  const drag = (type: string, x: number, y: number) => act(() => {
    el(".partial-edit-stagebox canvas").dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, clientX: x, clientY: y }), { pointerId: 1 }));
  });
  drag("pointerdown", 40, 40); drag("pointermove", 120, 120); drag("pointerup", 120, 120);
  const chip = [...document.querySelectorAll<HTMLElement>(".pe-region-chip")].find((c) => c.textContent === "영역 1: 포커 카드로 교체")!;
  act(() => chip.click());
  const input = el('.pe-region-float.panel [aria-label="영역 지시"]') as HTMLInputElement;
  expect(input.value).toBe("포커 카드로 교체");
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "다이아 카드로 교체");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click('.pe-region-float.panel [aria-label="바꾸기"]');
  const texts = [...document.querySelectorAll(".pe-region-chip")].map((c) => c.textContent);
  expect(texts).toContain("영역 1: 다이아 카드로 교체");
  expect(texts).not.toContain("영역 1: 포커 카드로 교체");
});

// 12-15 묶음 리뷰 — R0(Jay 5173: 확인 창이 수정 창 뒤에 깔림)·R2(되살린 지시가 Ctrl+Z 한 번에 사라짐)·R3(순서 바뀜)·R9(참고 그림만 넣고 판 바꾸면 묻지 않음)
it("앱 확인 창은 어떤 창 위에서도 맨 위에 뜬다 — 뒤에 깔리면 Esc 만 잡힌 채 멈춘 것처럼 보였다(수정 창·설정 옆 창)", () => {
  const dir = new NodeURL("../src/styles/", import.meta.url);
  const css = readdirSync(dir).filter((name) => name.endsWith(".css")).map((name) => readFileSync(new NodeURL(name, dir), "utf8")).join("\n");
  const z = (re: RegExp) => Number(css.match(re)?.[1]);
  const veil = z(/\n\.scene-del-catcher \{[^}]*z-index: (\d+)/);
  expect(z(/\n\.host-exit-confirm \{[^}]*z-index: (\d+)/)).toBeGreaterThan(veil);
  // 끌기 그림자(정수 끝값)만 빼고 모든 겹보다 위
  const others = [...css.matchAll(/z-index:\s*(\d+)/g)].map((found) => Number(found[1])).filter((value) => value < veil || (value > veil + 1 && value < 2147483647));
  expect(Math.max(...others)).toBeLessThan(veil);
});

const boxDrag = (x0: number, y0: number, x1: number, y1: number) => {
  const at = (type: string, x: number, y: number) => act(() => {
    el(".partial-edit-stagebox canvas").dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, clientX: x, clientY: y }), { pointerId: 1 }));
  });
  at("pointerdown", x0, y0); at("pointermove", x1, y1); at("pointerup", x1, y1);
};
const pendingTexts = () => [...document.querySelectorAll(".pe-pending .pe-region-chip")].map((c) => c.textContent);
const ctrl = (k: string, shiftKey = false) => act(() => {
  window.dispatchEvent(new KeyboardEvent("keydown", { key: k, ctrlKey: true, shiftKey, bubbles: true, cancelable: true }));
});

it("되살린 지시가 붙은 상자를 Ctrl+Z 로 빼면 지시는 '상자 없음'으로 돌아오고, 다시(Ctrl+Shift+Z)면 상자와 함께 돌아온다", async () => {
  await openWithHistory();
  await click('[aria-label="v1 수정 되살리기"]');
  await click('.pe-dock [aria-label="영역"]');
  boxDrag(40, 40, 120, 120);
  expect(pendingTexts()).toEqual(["영역 2: 손목 시계로 교체 · 상자 없음"]);
  ctrl("z");
  expect(pendingTexts()).toEqual(["영역 1: 포커 카드로 교체 · 상자 없음", "영역 2: 손목 시계로 교체 · 상자 없음"]);
  ctrl("z", true);
  expect(pendingTexts()).toEqual(["영역 2: 손목 시계로 교체 · 상자 없음"]);
  // 지시 칩의 ✕ 로 지운 것은 돌아오지 않는다
  const chip = [...document.querySelectorAll<HTMLElement>(".pe-region-chip")].find((c) => c.textContent?.startsWith("영역 1: 포커 카드로 교체"))!;
  await act(async () => chip.querySelector<HTMLButtonElement>("button:last-child")!.click());
  expect(pendingTexts()).toEqual(["영역 2: 손목 시계로 교체 · 상자 없음"]);
});

it("되살린 지시는 원래 순서(1→2→1)대로 남는다 — 상자를 그린 순서로 묶이지 않는다", async () => {
  mockDrawing();
  const mixed = { ...edited, prompt: "그림의 빨간 점선 상자와 번호는 위치 표시다. 표시한 상자 안만 아래처럼 고치고, 상자·번호는 결과에 그리지 마라.\n"
    + "1번 상자: 포커 카드로 교체\n2번 상자: 손목 시계로 교체\n1번 상자: 색을 #ff0000 로 바꿔" } as Generation;
  vi.mocked(api.editHistory).mockImplementation(async (id) => ({ focus_id: id, versions: [gen, mixed], truncated: false, local_source: true }));
  await render(<PartialEditHost workspace={workspace} onQueued={queued} />);
  await act(async () => { window.dispatchEvent(new CustomEvent(APP_EVENTS.partialEdit, { detail: { genId: gen.id } })); });
  await click('[aria-label="v1 수정 되살리기"]');
  await click('.pe-dock [aria-label="영역"]');
  boxDrag(10, 10, 50, 50);
  await click('.pe-dock [aria-label="영역"]'); // 상자를 그리면 고르기 도구로 돌아간다
  boxDrag(60, 60, 120, 120);
  expect(pendingTexts()).toEqual([]);
  const all = [...document.querySelectorAll(".pe-region-chips")].at(-1)!;
  expect([...all.querySelectorAll(".pe-region-chip")].map((c) => c.textContent)).toEqual(["영역 1: 포커 카드로 교체", "영역 2: 손목 시계로 교체", "영역 1: 색 #ff0000"]);
});

// 12-15 묶음 리뷰 재확인 — Delete 로 번호가 당겨진 상자에 붙음(지적 1)·지운 지시가 다시(Ctrl+Shift+Z)로 되살아남(지적 3)·고친 글이 옛 글로 돌아감(지적 4)
const tapAt = (x: number, y: number) => { for (const type of ["pointerdown", "pointerup"]) act(() => {
  el(".partial-edit-stagebox canvas").dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, clientX: x, clientY: y }), { pointerId: 1 }));
}); };
const chipTexts = () => [...document.querySelectorAll(".pe-region-chip")].map((c) => c.textContent ?? "");

it("되살린 지시가 붙은 상자를 Delete 로 지우면 지시도 함께 지워지고 번호가 당겨진 빈 상자에 붙지 않는다 · Ctrl+Z 는 고친 글 그대로 돌려놓는다", async () => {
  mockDrawing();
  const one = { ...edited, prompt: "그림의 빨간 점선 상자와 번호는 위치 표시다. 표시한 상자 안만 아래처럼 고치고, 상자·번호는 결과에 그리지 마라.\n1번 상자: 포커 카드로 교체" } as Generation;
  vi.mocked(api.editHistory).mockImplementation(async (id) => ({ focus_id: id, versions: [gen, one], truncated: false, local_source: true }));
  await render(<PartialEditHost workspace={workspace} onQueued={queued} />);
  await act(async () => { window.dispatchEvent(new CustomEvent(APP_EVENTS.partialEdit, { detail: { genId: gen.id } })); });
  await click('[aria-label="v1 수정 되살리기"]');
  await click('.pe-dock [aria-label="영역"]');
  boxDrag(10, 10, 50, 50); // 1번 — 되살린 지시가 붙는다
  await click('.pe-dock [aria-label="영역"]');
  boxDrag(60, 60, 120, 120); // 빈 2번
  // 1번 지시 글을 고친다
  const chip = [...document.querySelectorAll<HTMLElement>(".pe-region-chip")].find((c) => c.textContent === "영역 1: 포커 카드로 교체")!;
  act(() => chip.click());
  const input = el('.pe-region-float.panel [aria-label="영역 지시"]') as HTMLInputElement;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "다이아 카드로 교체");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click('.pe-region-float.panel [aria-label="바꾸기"]');
  expect(chipTexts()).toContain("영역 1: 다이아 카드로 교체");
  tapAt(30, 30); // 1번 고르기
  act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true, cancelable: true })); });
  expect(chipTexts().filter((c) => /카드로 교체/.test(c))).toEqual([]); // 2번이 1번으로 당겨져도 거기 붙지 않고, '상자 없음'으로도 남지 않는다
  ctrl("z");
  expect(chipTexts()).toContain("영역 1: 다이아 카드로 교체");
  expect(pendingTexts()).toEqual([]);
});

it("'상자 없음' 지시를 ✕ 로 지운 뒤 다시(Ctrl+Shift+Z)를 눌러도 그 지시는 상자와 함께 돌아오지 않는다", async () => {
  await openWithHistory();
  await click('[aria-label="v1 수정 되살리기"]');
  await click('.pe-dock [aria-label="영역"]');
  boxDrag(40, 40, 120, 120);
  ctrl("z");
  expect(pendingTexts()).toEqual(["영역 1: 포커 카드로 교체 · 상자 없음", "영역 2: 손목 시계로 교체 · 상자 없음"]);
  await click('.pe-pending button[aria-label^="영역 1"]');
  ctrl("z", true);
  expect(pendingTexts()).toEqual(["영역 2: 손목 시계로 교체 · 상자 없음"]);
  expect(chipTexts().some((c) => c.includes("포커 카드로 교체"))).toBe(false);
});
it("되살린 지시가 붙은 상자 둘을 복사 → 되돌리기 → 붙여넣기 하면 두 상자 모두에 다시 붙는다", async () => {
  await openWithHistory();
  await click('[aria-label="v1 수정 되살리기"]');
  await click('.pe-dock [aria-label="영역"]');
  boxDrag(10, 10, 50, 50);
  await click('.pe-dock [aria-label="영역"]');
  boxDrag(60, 60, 120, 120);
  expect(pendingTexts()).toEqual([]);
  ctrl("a");
  ctrl("c");
  ctrl("z");
  ctrl("z");
  expect(pendingTexts()).toEqual(["영역 1: 포커 카드로 교체 · 상자 없음", "영역 2: 손목 시계로 교체 · 상자 없음"]);
  ctrl("v");
  expect(pendingTexts()).toEqual([]);
  expect(chipTexts()).toEqual(expect.arrayContaining(["영역 1: 포커 카드로 교체", "영역 2: 손목 시계로 교체"]));
});
it("고친 지시를 Delete → Ctrl+Z → Ctrl+Shift+Z 한 뒤 새 상자를 그려도 지운 옛 글이 붙지 않는다 · '상자 없음' ✕ 는 Ctrl+Z 로 되돌린다", async () => {
  mockDrawing();
  const one = { ...edited, prompt: "그림의 빨간 점선 상자와 번호는 위치 표시다. 표시한 상자 안만 아래처럼 고치고, 상자·번호는 결과에 그리지 마라.\n1번 상자: 포커 카드로 교체\n2번 상자: 손목 시계로 교체" } as Generation;
  vi.mocked(api.editHistory).mockImplementation(async (id) => ({ focus_id: id, versions: [gen, one], truncated: false, local_source: true }));
  await render(<PartialEditHost workspace={workspace} onQueued={queued} />);
  await act(async () => { window.dispatchEvent(new CustomEvent(APP_EVENTS.partialEdit, { detail: { genId: gen.id } })); });
  await click('[aria-label="v1 수정 되살리기"]');
  await click('.pe-dock [aria-label="영역"]');
  boxDrag(10, 10, 50, 50);
  const chip = [...document.querySelectorAll<HTMLElement>(".pe-region-chip")].find((c) => c.textContent === "영역 1: 포커 카드로 교체")!;
  act(() => chip.click());
  const input = el('.pe-region-float.panel [aria-label="영역 지시"]') as HTMLInputElement;
  act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "다이아 카드로 교체"); input.dispatchEvent(new Event("input", { bubbles: true })); });
  await click('.pe-region-float.panel [aria-label="바꾸기"]');
  tapAt(30, 30);
  act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true, cancelable: true })); });
  ctrl("z");
  expect(chipTexts()).toContain("영역 1: 다이아 카드로 교체");
  ctrl("z", true); // Delete 를 다시
  expect(pendingTexts()).toEqual(["영역 2: 손목 시계로 교체 · 상자 없음"]);
  await click('.pe-dock [aria-label="영역"]');
  boxDrag(60, 60, 120, 120);
  expect(chipTexts().filter((c) => /포커|다이아/.test(c))).toEqual([]);
  // '상자 없음' ✕ 는 한 되돌리기 단계
  await click('.pe-pending button[aria-label^="영역 2"]');
  expect(pendingTexts()).toEqual([]);
  ctrl("z");
  expect(pendingTexts()).toEqual(["영역 2: 손목 시계로 교체 · 상자 없음"]);
});
it("화살표 이동 사이에 '상자 없음' ✕ 를 하면 되돌리기는 이동과 ✕ 를 따로 되돌린다", async () => {
  await openWithHistory();
  await click('[aria-label="v1 수정 되살리기"]');
  await click('.pe-dock [aria-label="영역"]');
  boxDrag(10, 10, 50, 50);
  expect(pendingTexts()).toEqual(["영역 2: 손목 시계로 교체 · 상자 없음"]);
  tapAt(30, 30);
  const arrow = () => act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true })); });
  arrow();
  await click('.pe-pending button[aria-label^="영역 2"]');
  arrow();
  ctrl("z"); // 두 번째 이동만
  expect(pendingTexts()).toEqual([]);
  ctrl("z"); // ✕
  expect(pendingTexts()).toEqual(["영역 2: 손목 시계로 교체 · 상자 없음"]);
});
