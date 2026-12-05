// @vitest-environment jsdom
import { act, useRef, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { InfoPopup } from "../src/components/InfoPopup";
import { api } from "../src/api";
import { comfyApi } from "../src/lib/comfyApi";
import { setAccountScope, setConnectionKey } from "../src/lib/accountScope";
import { setHubFeatures } from "../src/lib/hubFeatures";
import { buildComfyRunScene } from "../src/lib/sceneComfyLibrary";
import * as comfyWorkflow from "../src/lib/comfyWorkflow";
import { useModalFocus } from "../src/lib/keyGate";
import type { Generation } from "../src/types";

vi.mock("../src/api", () => ({ api: {
  generationMetrics: vi.fn().mockResolvedValue({ elapsed_seconds: 999 }),
  estimateCost: vi.fn(), comfySubscription: vi.fn(), comfyGenerationWorkflow: vi.fn(),
} }));
vi.mock("../src/lib/modelCatalog", () => ({ useModelDisplayName: () => (name: string) => name,
  modelMediaType: () => "image" }));
// 안쪽 화면 모형도 실제처럼 자기 초점 영역을 올린다(focusRegion 기본 켬) — 실행 기록 창과 두 겹이 되면 Tab 이 안쪽에 갇힌다(묶음 리뷰 3 A2)
function InsideMock(props: { readOnly: boolean; content: string; onExit: () => void; focusRegion?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useModalFocus(ref, props.focusRegion ?? true);
  return <div ref={ref} data-readonly={String(props.readOnly)}><pre>{props.content}</pre><button onClick={props.onExit}>보기 닫기</button></div>;
}
vi.mock("../src/components/scene/ComfyInsideView", () => ({ ComfyInsideView: (props: Parameters<typeof InsideMock>[0]) => <InsideMock {...props} /> }));

let root: Root, container: HTMLDivElement;
const workflow = '{"1":{"class_type":"CLIPTextEncode","_meta":{"title":"Positive"},"inputs":{"text":"Executed prompt","seed":9007199254740993}}}';
const run = { v: 1, run_id: "run-a", target: "local", prompt_id: "prompt-a", key_source: "team",
  timing: { start: 1, end: 3.5, source: "history.status.messages", checked_at: 4, reason: null },
  cache: { state: "confirmed", nodes: [] }, edited_keys: ["1|text"], credit: { state: "unknown" } };
const gen = (patch = {}) => ({ id: "g", model: "comfy", generator: "comfy", status: "done", prompt: "Original prompt", assets: [], references: [],
  tags: [], auto_tags: [], workspace_scope: "team", workspace_id: "team-a", workspace_name: "Recorded team",
  params: { comfy_run: run, comfy_workflow: JSON.parse(workflow) }, ...patch } as unknown as Generation);
function show(g = gen(), callbacks: Partial<ComponentProps<typeof InfoPopup>> = {}) {
  act(() => root.render(<InfoPopup target={{ kind: "generation", gen: g, x: 0, y: 0 }} onClose={() => {}} onPreview={() => {}} {...callbacks} />));
}
async function click(text: string) {
  const button = [...container.querySelectorAll("button")].find(item => item.textContent === text);
  expect(button, text).toBeTruthy();
  await act(async () => button!.click());
}
beforeEach(() => {
  vi.clearAllMocks(); setAccountScope(""); setConnectionKey("");
  vi.mocked(api.estimateCost).mockResolvedValue({ credits: null } as never);
  vi.spyOn(comfyApi, "parse").mockResolvedValue({ params: [], node_metadata: {} } as never);
  vi.spyOn(comfyApi, "usageRefresh").mockResolvedValue({ comfy_run: null, next_refresh_in: null });
  vi.mocked(api.comfyGenerationWorkflow).mockResolvedValue({ workflow });
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); vi.restoreAllMocks(); vi.useRealTimers(); setAccountScope(""); setConnectionKey(""); setHubFeatures([]); });

it("shows recorded workspace, timing, cache, manual keys and unknown credit without current subscription", async () => {
  show();
  expect(container.textContent).toContain("Recorded team");
  expect(container.textContent).toContain("로컬 ComfyUI");
  expect(container.textContent).toContain("확인 못 함");
  expect(container.textContent).toContain("Comfy 실행 기록");
  expect(container.textContent).toContain("prompt-a");
  expect(container.textContent).toContain("확인됨 · 없음");
  expect(container.textContent).toContain("1|text");
  expect(container.textContent).toContain("Positive"); expect(container.textContent).toContain("Executed prompt");
  expect(api.comfySubscription).not.toHaveBeenCalled(); expect(api.estimateCost).not.toHaveBeenCalled();
  expect(api.comfyGenerationWorkflow).not.toHaveBeenCalled();
  expect(container.textContent).not.toContain("999");
});

it("legacy run absence only labels the execution record, and new unknown workspace is not legacy", () => {
  show(gen({ workspace_scope: "unknown", params: { comfy_run: run } }));
  expect(container.textContent).not.toContain("기존 생성물");
  show(gen({ params: {} }));
  expect(container.textContent).toContain("기록 없음(예전 판 실행)"); // 12-01 — 실행 기록이 없는 결과의 뜻을 밝힘(전엔 '정보 없음 (기존 생성물)')
  expect(container.textContent).toContain("Original prompt");
});

it("shows a dynamic prompt field with its executed node name", () => {
  show(gen({ params: { comfy_run: run, comfy_workflow: {
    "7": { class_type: "Video", _meta: { title: "Executed video" }, inputs: { "model.prompt": "Dynamic executed prompt" } },
  } } }));
  expect(container.textContent).toContain("Executed video · model.prompt");
  expect(container.textContent).toContain("Dynamic executed prompt");
});

it("view, parse and close preserve the raw large integer and never open a canvas card", async () => {
  const open = vi.fn(); show(gen(), { onOpenComfyCanvas: open });
  await click("View workflow");
  expect(container.querySelector('[data-readonly="true"]')).toBeTruthy();
  expect(container.textContent).toContain("9007199254740993");
  expect(comfyApi.parse).toHaveBeenCalledWith(workflow);
  await click("보기 닫기");
  expect(open).not.toHaveBeenCalled();
});

it("Jay 12-01 — 글 노드는 이름 위·글 아래, 두 단추는 한 줄(.info-comfy-actions), 기록 없는 예전 결과는 '기록 없음(예전 판 실행)'", () => {
  show(gen(), { onOpenComfyCanvas: vi.fn() });
  const node = container.querySelector(".info-textnode")!;
  expect([node.querySelector(".info-label")?.textContent, node.querySelector(".info-value")?.textContent]).toEqual(["Positive · text", "Executed prompt"]);
  expect([...container.querySelectorAll(".info-comfy-actions > button")].map(button => button.textContent)).toEqual(["View workflow", "Open in canvas"]); // 12-02 Jay — 늘 영어
  show(gen({ params: {} }));
  expect(container.textContent!.split("기록 없음(예전 판 실행)").length - 1).toBe(4); // 크레딧·실행 대상·실행 시간·실행 기록
});

it("Jay 12-01 — 워크플로 보기는 가운데 창(머리줄 ✕·뒤 누르기로 닫힘)", async () => {
  show(gen(), { onOpenComfyCanvas: vi.fn() });
  await click("View workflow");
  expect(container.querySelector(".comfy-run-window .comfy-run-head [aria-label='닫기']")).toBeTruthy();
  await act(async () => container.querySelector<HTMLButtonElement>(".comfy-run-head [aria-label='닫기']")!.click());
  expect(container.querySelector(".comfy-run-window")).toBeFalsy();
  await click("View workflow");
  await act(async () => container.querySelector(".comfy-run-backdrop")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
  expect(container.querySelector(".comfy-run-window")).toBeFalsy();
});

it("크게 보기 위 정보 창에서 연 실행 기록 창은 정보 창보다 뒤에 그려 덮개가 정보 창을 덮는다(같은 z 234 — 묶음 리뷰 3 A1)", async () => {
  const preview = document.createElement("div"); preview.className = "media-preview"; document.body.append(preview);
  try {
    show(gen(), { onOpenComfyCanvas: vi.fn() });
    await click("View workflow");
    const info = container.querySelector(".info-popup.over-preview")!, backdrop = container.querySelector(".comfy-run-backdrop")!;
    expect(info).toBeTruthy();
    expect(info.compareDocumentPosition(backdrop) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  } finally { preview.remove(); }
});

it("실행 기록 창 안쪽 마지막 자리에서 Tab = 머리줄 ✕ — 안쪽 화면은 초점 영역을 따로 올리지 않는다(묶음 리뷰 3 A2)", async () => {
  show(gen(), { onOpenComfyCanvas: vi.fn() });
  await click("View workflow");
  const last = [...container.querySelectorAll<HTMLButtonElement>(".comfy-run-body button")].at(-1)!;
  expect(last.textContent).toBe("보기 닫기");
  act(() => last.focus());
  act(() => { last.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })); });
  expect(document.activeElement).toBe(container.querySelector(".comfy-run-head .comfy-run-close"));
});

it("only the explicit Comfy canvas action opens a card, hidden without a canvas callback", async () => {
  show();
  expect(container.textContent).not.toContain("Open in canvas");
  const open = vi.fn(); show(gen(), { onOpenComfyCanvas: open });
  await click("Open in canvas");
  expect(open).toHaveBeenCalledWith(expect.objectContaining({ id: "g" }), workflow);
  const scene = buildComfyRunScene(gen(), workflow);
  expect(scene.cards).toHaveLength(1); expect(scene.cards[0].kind).toBe("comfy");
  expect(scene.cards[0].comfyCfg?.content).toBe(workflow);
});

it.each(["캔버스가 다른 창에 열려 있습니다", "Comfy 카드를 가져오지 못했습니다"])("shows canvas opening failure and clears loading: %s", async reason => {
  show(gen(), { onOpenComfyCanvas: () => { throw new Error(reason); } });
  await click("Open in canvas");
  expect(container.querySelector('[role="status"]')?.textContent).toBe(reason);
  expect(container.textContent).not.toContain("워크플로를 읽는 중");
  await click("닫기");
  expect(container.querySelector('[aria-label="실행 당시 Comfy 워크플로"]')).toBeFalsy();
});

it("memoizes workflow serialization and prompt parsing across popup rerenders", () => {
  const snapshot = JSON.parse(workflow), serialize = vi.fn(() => snapshot);
  const parse = vi.spyOn(comfyWorkflow, "parseComfyWorkflow");
  const g = gen({ params: { comfy_run: run, comfy_workflow: { toJSON: serialize } } });
  show(g);
  const parsed = parse.mock.calls.length, serialized = serialize.mock.calls.length;
  expect(serialized).toBe(1);
  show(g);
  expect(serialize).toHaveBeenCalledTimes(serialized);
  expect(parse).toHaveBeenCalledTimes(parsed);
  show(gen());
  expect(parse.mock.calls.length).toBeGreaterThan(parsed);
});

it.each(["target", "account", "connection", "close"])("discards a late workflow after %s changes", async change => {
  let finish!: (value: { workflow: string }) => void;
  vi.mocked(api.comfyGenerationWorkflow).mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const open = vi.fn(); show(gen(), { onOpenComfyCanvas: open });
  await click("View workflow");
  if (change === "target") show(gen({ id: "other" }), { onOpenComfyCanvas: open });
  if (change === "account") setAccountScope("other@example.invalid");
  if (change === "connection") setConnectionKey("other");
  if (change === "close") await click("닫기");
  await act(async () => finish({ workflow }));
  expect(container.querySelector('[data-readonly="true"]')).toBeFalsy(); expect(open).not.toHaveBeenCalled();
});

it("3A run retries use the same FormData with captured workspace and manual edited keys", async () => {
  setHubFeatures(["request_retry_v1"]);
  const requests: RequestInit[] = [];
  const fetcher = vi.fn(async (_url, init) => {
    requests.push(init);
    if (requests.length === 1) throw new TypeError("synthetic lost response");
    return new Response(JSON.stringify({ outputs: [], prompt_id: "p" }));
  });
  vi.stubGlobal("fetch", fetcher);
  const workspace = { scope: "personal" as const, id: null, name: null };
  try {
    await comfyApi.run(workflow, {}, [], undefined, undefined, undefined, { workspace, editedKeys: ["1|text"] });
    expect(requests[0].body).toBe(requests[1].body);
    const form = requests[0].body as FormData;
    expect(JSON.parse(form.get("workspace") as string)).toEqual(workspace);
    expect(JSON.parse(form.get("comfy_edited_keys") as string)).toEqual(["1|text"]);
  } finally { vi.unstubAllGlobals(); }
});

const partial = { ...run, v: 2, target: "cloud", credit: { state: "partial", reason: "partial", amount: 211,
  by_model: [{ model: "Flux.1", credits: 211, node_id: "1" }], complete: false, checked_at: 1, revision: 1 } };

it("usage display shows observed amount, reference dollars, model and unconfirmed cloud GPU", async () => {
  vi.mocked(comfyApi.usageRefresh).mockResolvedValue({ comfy_run: partial, next_refresh_in: null } as never);
  await act(async () => show());
  expect(container.textContent).toContain("현재 확인된 금액 211 크레딧");
  expect(container.textContent).toContain("≈ $1"); expect(container.textContent).toContain("전체 미확정");
  expect(container.textContent).toContain("Flux.1"); expect(container.textContent).toContain("API 노드 크레딧만 · GPU 확인 못 함");
});

it("usage lifecycle follows next_refresh_in only while the popup is mounted", async () => {
  vi.useFakeTimers();
  vi.mocked(comfyApi.usageRefresh).mockResolvedValue({ comfy_run: partial, next_refresh_in: 10 } as never);
  await act(async () => show());
  expect(comfyApi.usageRefresh).toHaveBeenCalledTimes(1);
  await act(async () => vi.advanceTimersByTimeAsync(9999));
  expect(comfyApi.usageRefresh).toHaveBeenCalledTimes(1);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(comfyApi.usageRefresh).toHaveBeenCalledTimes(2);
  act(() => root.render(null));
  await act(async () => vi.advanceTimersByTimeAsync(20000));
  expect(comfyApi.usageRefresh).toHaveBeenCalledTimes(2);
});

it.each(["account", "connection", "target", "close"])("usage lifecycle discards late response and stops old timers after %s", async change => {
  vi.useFakeTimers();
  let finish!: (value: never) => void;
  vi.mocked(comfyApi.usageRefresh).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await act(async () => show());
  if (change === "account") setAccountScope("other@example.invalid");
  if (change === "connection") setConnectionKey("other");
  if (change === "target") show(gen({ id: "other", params: {} }));
  if (change === "close") act(() => root.render(null));
  await act(async () => finish({ comfy_run: partial, next_refresh_in: 2 } as never));
  expect(container.textContent).not.toContain("현재 확인된 금액 211");
  await act(async () => vi.advanceTimersByTimeAsync(10000));
  expect(comfyApi.usageRefresh).toHaveBeenCalledTimes(1);
});

it.each(["account", "connection"])("usage lifecycle checks %s again before a scheduled call", async change => {
  vi.useFakeTimers();
  vi.mocked(comfyApi.usageRefresh).mockResolvedValue({ comfy_run: partial, next_refresh_in: 2 } as never);
  await act(async () => show());
  if (change === "account") setAccountScope("other@example.invalid");
  else setConnectionKey("other");
  await act(async () => vi.advanceTimersByTimeAsync(10000));
  expect(comfyApi.usageRefresh).toHaveBeenCalledTimes(1);
});

it.each([
  ["other_device", "확인 못 함 — 다른 PC 결과"],
  // A15 changed는 현재 사실만 설명하며 다음 조회를 약속하지 않는다(next_refresh_in=null 포함).
  ["changed", "확인 못 함 — 조회 중 사용 내역이 바뀌어 이번 금액을 확정하지 못함"],
])("usage display explains %s and never refreshes legacy or non-Comfy results", async (reason, message) => {
  const unknown = { ...run, credit: { ...partial.credit, state: "unknown", amount: null, by_model: [], reason } };
  vi.mocked(comfyApi.usageRefresh).mockResolvedValue({ comfy_run: unknown, next_refresh_in: null } as never);
  await act(async () => show());
  expect(container.textContent).toContain(message);
  expect(container.textContent).not.toContain("...");
  show(gen({ params: {} })); show(gen({ model: "other", params: {} }));
  expect(comfyApi.usageRefresh).toHaveBeenCalledTimes(1);
});
