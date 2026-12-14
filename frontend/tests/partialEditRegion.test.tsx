// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import type { Generation } from "../src/types";
import { PartialEditModal } from "../src/components/edit/PartialEditModal";

const api = vi.hoisted(() => ({
  prepareCreate: vi.fn((_body: unknown) => async () => ({ id: "result" })),
  uploadCapture: vi.fn(async () => ({ project: "captures", path: "a.png", reused: true })),
  thumbOrRaw: (path: string) => path, assetThumbUrl: () => "thumb",
}));
vi.mock("../src/api", () => ({ api }));
vi.mock("../src/lib/download", () => ({ fetchBlob: async () => new Blob(["original"]) }));
vi.mock("../src/lib/modelPolicy", () => ({ useModelPolicy: () => ({ allowed: new Set(), status: "ready" }) }));
let background = true;
vi.mock("../src/lib/useModels", () => ({
  sharedCostEstimate: async () => ({ credits: 1 }),
  useModels: () => ({ model: "nano_banana_3", paramsModel: "nano_banana_3", params: [
    { name: "aspect_ratio", enum: ["1:1"] }, ...(background ? [{ name: "background" }] : []),
  ] }),
}));

const source = { id: "original", project_id: "p", folder_path: "cut", status: "done", prompt: "",
  assets: [{ type: "image", file_path: "/source.png" }] } as Generation;
const queued = vi.fn(), close = vi.fn();
let root: Root, host: HTMLDivElement;
const draw = { clearRect: vi.fn(), drawImage: vi.fn(), setLineDash: vi.fn(), fillText: vi.fn(), strokeRect: vi.fn(),
  save: vi.fn(), restore: vi.fn(), beginPath: vi.fn(), arc: vi.fn(), fill: vi.fn(), stroke: vi.fn(), lineTo: vi.fn(), moveTo: vi.fn() };
beforeEach(() => {
  background = true;
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("createImageBitmap", async () => ({ width: 500, height: 500, close: vi.fn() }));
  URL.createObjectURL = vi.fn(() => "blob:media");
  URL.revokeObjectURL = vi.fn();
  Element.prototype.setPointerCapture = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) {
    return { ...draw, canvas: this } as unknown as CanvasRenderingContext2D;
  });
  vi.spyOn(HTMLCanvasElement.prototype, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, width: 500, height: 500 } as DOMRect);
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb) => cb(new Blob(["png"])));
  localStorage.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const render = () => act(async () => root.render(<PartialEditModal gen={source} workspace={{ scope: "personal", id: null, name: null }}
  onQueued={queued} onClose={close} />));
const button = (selector: string) => host.querySelector<HTMLButtonElement>(selector)!;
const generate = () => button(".partial-edit-gen");
const click = (selector: string) => act(() => button(selector).click());
const tool = (name: string) => click(`.pe-dock [aria-label="${name}"]`);
const action = (name: string) => click(`.pe-region-tools [aria-label="${name}"]`);
const type = (name: string, text: string) => act(() => {
  const el = host.querySelector<HTMLInputElement>(`[aria-label="${name}"]`)!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, text);
  el.dispatchEvent(new Event("input", { bubbles: true }));
});
const prompt = () => act(() => {
  const el = host.querySelector<HTMLElement>('[aria-label="수정 지시"]')!;
  el.textContent = "  전체 지시  ";
  el.dispatchEvent(new Event("input", { bubbles: true }));
});
const drag = (x: number, y = 100, dx = 80, dy = 60) => {
  for (const event of ["pointerdown", "pointermove", "pointerup"]) act(() => {
    host.querySelector("canvas")!.dispatchEvent(Object.assign(new MouseEvent(event, { bubbles: true,
      clientX: x + (event === "pointerdown" ? 0 : dx), clientY: y + (event === "pointerdown" ? 0 : dy) }), { pointerId: 1 }));
  });
};
const region = (x: number) => { tool("영역"); drag(x); };
const intro = "그림의 빨간 점선 상자와 번호는 위치 표시다. 표시한 상자 안만 아래처럼 고치고, 상자·번호는 결과에 그리지 마라.";
const body = () => vi.mocked(api.prepareCreate).mock.calls.at(-1)![0];
const send = () => act(async () => generate().click());

it("M · 역방향 영역 · 이름표와 칩 · 네 작업과 일반 지시를 한 장에 한 번 전송", async () => {
  await render();
  expect(button(".pe-dock button").getAttribute("aria-label")).toBe("영역");
  act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "m" })));
  drag(100, 160, -80, -60);
  type("영역 지시", "열쇠를 금으로");
  act(() => host.querySelector('[aria-label="영역 지시"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect(generate().disabled).toBe(false);
  expect(host.querySelectorAll(".pe-region-chip")).toHaveLength(2);
  region(130); action("삭제");
  region(240); action("색"); type("색상 코드", "#345c4f"); click(".pe-region-row button:last-child");
  region(350); action("배경 삭제·추출"); click(".pe-region-form button");
  expect(host.textContent).toContain("작업 4개 · 한 번 생성");
  tool("펜"); drag(12, 40);
  prompt();
  vi.clearAllMocks();
  await send();
  expect(draw.strokeRect).toHaveBeenCalledWith(20, 100, 80, 60);
  expect(draw.fillText.mock.calls.map((call) => call[0])).toEqual(["1", "2", "3", "4"]);
  expect(draw.setLineDash.mock.calls.some(([dash]) => dash.length === 2)).toBe(true);
  expect(draw.lineTo).toHaveBeenCalled();
  expect(draw.drawImage).toHaveBeenLastCalledWith(host.querySelector("canvas"), 0, 0);
  expect(api.uploadCapture).toHaveBeenCalledTimes(1);
  expect(api.prepareCreate).toHaveBeenCalledTimes(1);
  expect(body()).toMatchObject({ prompt: [intro, "1번 상자: 열쇠를 금으로", "2번 상자 안의 대상을 지우고 주변과 자연스럽게 채워",
    "3번 상자: 색을 #345C4F 로 바꿔", "4번 상자 안의 대상만 남기고 배경을 투명하게", "전체 지시"].join("\n"),
    params: { background: "transparent", output_format: "png" }, references: [{ role: "@Image1", source_gen_id: "original" }] });
  expect(queued).toHaveBeenCalledTimes(1);
  expect(close).not.toHaveBeenCalled();
  expect(host.textContent).toContain("작업 4개");
});

it("추출은 선택 영역 하나만 즉시 한 번 굽고 다른 표시·글·작업을 그대로 둔다", async () => {
  await render();
  region(30); action("삭제"); prompt();
  region(200); action("배경 삭제·추출");
  vi.clearAllMocks();
  await act(async () => button(".pe-region-form button:nth-child(2)").click());
  expect(api.prepareCreate).toHaveBeenCalledTimes(1);
  expect(draw.strokeRect.mock.calls).toEqual([[200, 100, 80, 60]]);
  expect(body()).not.toHaveProperty("display_prompt");
  expect(body()).toMatchObject({ prompt: `${intro}\n2번 상자 안의 대상만 원래 모습 그대로 남기고 나머지는 모두 투명하게`,
    params: { background: "transparent", output_format: "png" } });
  expect(host.textContent).toContain("작업 1개");
  expect(host.textContent).toContain("전체 지시");
});

it("비지원 모델은 배경 단추가 꺼지고 기존 배경 작업도 잘못 보내지 않는다", async () => {
  await render();
  region(30); action("배경 삭제·추출"); click(".pe-region-form button");
  background = false;
  await render();
  region(200);
  expect(button('[aria-label="배경 삭제·추출"]').disabled).toBe(true);
  expect(host.textContent).toContain("Nano Banana 3 에서만");
  expect(generate().disabled).toBe(true);
});

it("선택·이동·크기·삭제로 번호를 다시 매기고 undo·redo와 두 곳의 ✕를 함께 반영", async () => {
  await render();
  region(30); action("삭제"); region(200); action("삭제");
  drag(60, 130, 20, 10);
  drag(130, 170, 20, 20);
  expect(draw.strokeRect).toHaveBeenCalledWith(50, 110, 100, 80);
  act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete" })));
  expect(host.textContent).toContain("영역 1 삭제");
  expect(host.textContent).not.toContain("영역 2 삭제");
  tool("되돌리기"); expect(host.textContent).toContain("작업 2개");
  tool("다시"); expect(host.textContent).toContain("작업 1개");
  click(".pe-region-float .pe-region-chip button");
  expect(generate().disabled).toBe(true);
  tool("되돌리기");
  click(".pe-prompt .pe-region-chip button");
  expect(host.querySelector(".pe-region-chip")).toBeNull();
});

// 영역이 없으면 영역 기능 도입 전과 같고, 묶음 B에서 수정 원본 칸만 더해졌다.
it("영역 없이 보내면 종전 JSON과 바이트까지 같다", async () => {
  await render();
  prompt();
  await send();
  expect(api.uploadCapture).not.toHaveBeenCalled();
  expect(JSON.stringify(body())).toBe(JSON.stringify({ edit_source_gen_id: "original", prompt: "전체 지시", model: "nano_banana_3", params: { aspect_ratio: "1:1" },
    project_id: "p", folder_path: "cut", references: [{ file_path: "/source.png", type: "image", role: "@Image1", source_gen_id: "original" }] }));
});
