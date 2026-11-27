// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { InfoPopup } from "../src/components/InfoPopup";
import { api } from "../src/api";
import { comfyApi } from "../src/lib/comfyApi";
import { setAccountScope, setConnectionKey } from "../src/lib/accountScope";
import { setHubFeatures } from "../src/lib/hubFeatures";
import { buildComfyRunScene } from "../src/lib/sceneComfyLibrary";
import * as comfyWorkflow from "../src/lib/comfyWorkflow";
import type { Generation } from "../src/types";

vi.mock("../src/api", () => ({ api: {
  generationMetrics: vi.fn().mockResolvedValue({ elapsed_seconds: 999 }),
  estimateCost: vi.fn(), comfySubscription: vi.fn(), comfyGenerationWorkflow: vi.fn(),
} }));
vi.mock("../src/lib/modelCatalog", () => ({ useModelDisplayName: () => (name: string) => name,
  modelMediaType: () => "image" }));
vi.mock("../src/components/scene/ComfyInsideView", () => ({ ComfyInsideView: (props: { readOnly: boolean; content: string; onExit: () => void }) =>
  <div data-readonly={String(props.readOnly)}><pre>{props.content}</pre><button onClick={props.onExit}>보기 닫기</button></div> }));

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
  vi.spyOn(comfyApi, "parse").mockResolvedValue({ params: [], node_metadata: {} } as never);
  vi.mocked(api.comfyGenerationWorkflow).mockResolvedValue({ workflow });
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); vi.restoreAllMocks(); setAccountScope(""); setConnectionKey(""); setHubFeatures([]); });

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
  expect(container.textContent).toContain("정보 없음 (기존 생성물)");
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
  await click("워크플로 보기");
  expect(container.querySelector('[data-readonly="true"]')).toBeTruthy();
  expect(container.textContent).toContain("9007199254740993");
  expect(comfyApi.parse).toHaveBeenCalledWith(workflow);
  await click("보기 닫기");
  expect(open).not.toHaveBeenCalled();
});

it("only the explicit Comfy canvas action opens a card, hidden without a canvas callback", async () => {
  show();
  expect(container.textContent).not.toContain("캔버스에 Comfy 카드로 열기");
  const open = vi.fn(); show(gen(), { onOpenComfyCanvas: open });
  await click("캔버스에 Comfy 카드로 열기");
  expect(open).toHaveBeenCalledWith(expect.objectContaining({ id: "g" }), workflow);
  const scene = buildComfyRunScene(gen(), workflow);
  expect(scene.cards).toHaveLength(1); expect(scene.cards[0].kind).toBe("comfy");
  expect(scene.cards[0].comfyCfg?.content).toBe(workflow);
});

it.each(["캔버스가 다른 창에 열려 있습니다", "Comfy 카드를 가져오지 못했습니다"])("shows canvas opening failure and clears loading: %s", async reason => {
  show(gen(), { onOpenComfyCanvas: () => { throw new Error(reason); } });
  await click("캔버스에 Comfy 카드로 열기");
  expect(container.querySelector('[role="status"]')?.textContent).toBe(reason);
  expect(container.textContent).not.toContain("워크플로를 읽는 중…");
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
  await click("워크플로 보기");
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
