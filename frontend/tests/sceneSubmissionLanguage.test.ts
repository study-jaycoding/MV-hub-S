// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { setLang } from "../src/lib/i18n";
import { useSceneGenerationSubmission } from "../src/lib/useSceneGenerationSubmission";
import type { Scene } from "../src/lib/scenes";
import type { SubmissionCanvasLink } from "../src/shared/contracts/generation";
import { ASSET_DESTINATIONS_FEATURE, setHubFeatures } from "../src/lib/hubFeatures";

const fixture = vi.hoisted(() => ({ submit: false, current: true }));

vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useRef: (current: unknown) => ({ current }),
}));
vi.mock("../src/app/operationContext", () => ({
  captureSubmissionScope: () => ({ isCurrent: () => fixture.current }),
}));
vi.mock("../src/lib/modelPolicy", () => ({
  currentModelPolicy: () => ({ status: "ready" }),
}));
vi.mock("../src/lib/modelPolicyCore", () => ({ modelAllowed: (_: unknown, model: string) => model !== "blocked" }));
vi.mock("../src/lib/workspaceContext", () => ({ isGenerationWorkspaceReady: () => true }));
vi.mock("../src/lib/sceneGenerationInputs", () => ({
  buildSceneGenerationJobInput: (cardId: string) => cardId === "unresolved" ? null : ({
    cardId, model: cardId === "blocked" ? "blocked" : "nano", modelSource: "fallback", modelName: "Nano",
  }),
}));
vi.mock("../src/lib/sceneGenerationSubmission", async (original) => {
  const real = await original<typeof import("../src/lib/sceneGenerationSubmission")>();
  return { ...real, executeSceneGenerationBatch: async (...args: Parameters<typeof real.executeSceneGenerationBatch>) => fixture.submit
    ? real.executeSceneGenerationBatch(args[0], async input => ({
      body: { prompt: "fixture", model: "nano", asset_destinations: [{ project: "fixture", dir: "" }] },
      canvasLink: (input as { canvasLink: SubmissionCanvasLink }).canvasLink,
    }), args[2])
    : { successes: [{ cardId: "ok", result: { generation: { id: "gen", tags: [] } } }],
      buildFail: 1, submitFail: 1, submitUnknown: 1, applyFail: 1 } };
});

afterEach(() => { setLang("ko"); fixture.submit = false; fixture.current = true; setHubFeatures([]); vi.unstubAllGlobals(); });

it.each(["ko", "en"] as const)("asset_destination_rejection_is_shown_in_canvas_batch: %s", async lang => {
  setLang(lang); setHubFeatures([ASSET_DESTINATIONS_FEATURE]); fixture.submit = true;
  const fetch = vi.fn(async () => new Response(JSON.stringify({ detail: "asset_root_check_busy" }), {
    status: 503, headers: { "Content-Type": "application/json", "X-MVHub-Submission": "not-started" },
  }));
  vi.stubGlobal("fetch", fetch);
  const flash = vi.fn(), settle = vi.fn(), discard = vi.fn();
  const scene = { id: "scene", edges: [], cards: [{ id: "ok", kind: "generation", x: 0, y: 0 }] } as Scene;
  const actions = useSceneGenerationSubmission({
    activeScene: scene, workspaceContext: { scope: "personal", id: null, name: null },
    sceneWorkspaceBlock: null, batchCount: 1, armedFolder: null, armedAutoTags: new Set(), flushScenePending: vi.fn(),
    prepareCanvasGenerationBatch: vi.fn(async () => [{ card_id: "ok", scene_id: "scene", generation_id: "g", attempt_id: "a" }]),
    confirmCanvasGeneration: vi.fn(() => true), settleCanvasGeneration: settle, discardCanvasGeneration: discard,
    onRegenerate: vi.fn(), flash, reportPromptError: vi.fn(), mergeFacetTags: vi.fn(), reload: vi.fn(), bumpBoard: vi.fn(),
  });
  await actions.generateCards(["ok"]);
  expect(fetch).toHaveBeenCalledOnce(); expect(settle).not.toHaveBeenCalled(); expect(discard).toHaveBeenCalledOnce();
  expect(flash.mock.calls[0][0]).toContain(lang === "ko" ? "대상 폴더 확인 작업이 많습니다" : "Too many destination folder checks");
  if (lang === "en") expect(flash.mock.calls[0][0]).not.toMatch(/[가-힣]/);
  flash.mockClear(); discard.mockClear();
  fetch.mockImplementationOnce(async () => {
    fixture.current = false;
    return new Response(JSON.stringify({ detail: "asset_root_check_busy" }), { status: 503, headers: { "X-MVHub-Submission": "not-started" } });
  });
  await actions.generateCards(["ok"]);
  expect(flash).not.toHaveBeenCalled(); expect(discard).not.toHaveBeenCalled(); expect(settle).not.toHaveBeenCalled();
});

it.each(["en", "ko"] as const)("keeps the entire scene partial-failure notice in %s", async (lang) => {
  setLang(lang);
  const flash = vi.fn();
  const scene = {
    id: "scene", edges: [],
    cards: ["ok", "build", "submit", "unknown", "blocked", "unresolved"].map(id => ({ id, kind: "generation", x: 0, y: 0 })),
  } as Scene;
  const actions = useSceneGenerationSubmission({
    activeScene: scene, workspaceContext: { scope: "personal", id: null, name: null },
    sceneWorkspaceBlock: null, batchCount: 1, armedFolder: null, armedAutoTags: new Set(),
    flushScenePending: vi.fn(),
    prepareCanvasGenerationBatch: vi.fn(async (_sceneId, cardIds) => cardIds.map(cardId => ({
      card_id: cardId, scene_id: "scene", generation_id: cardId, attempt_id: cardId,
    }))),
    confirmCanvasGeneration: vi.fn(), settleCanvasGeneration: vi.fn(), discardCanvasGeneration: vi.fn(),
    onRegenerate: vi.fn(), flash, reportPromptError: vi.fn(), mergeFacetTags: vi.fn(), reload: vi.fn(), bumpBoard: vi.fn(),
  });
  await actions.generateCards(scene.cards.map(card => card.id));
  const message = flash.mock.calls[0][0];
  if (lang === "en") {
    expect(message).not.toMatch(/[가-힣]/);
    for (const text of ["1 cards (1 images)", "Nano", "1 cards without a model", "1 cards with unavailable models excluded", "1 requests failed", "1 submissions failed", "Do not submit again", "recovery runs after restart"])
      expect(message).toContain(text);
  } else {
    expect(message).toContain("1개 카드에서 생성 시작(1장)");
    expect(message).toContain("모델 노드 없음 → 하단 모델(Nano) 4개");
    expect(message).toContain("모델 미확정 1개 · 쓸 수 없는 모델 제외 1개 · 요청 실패 1개 · 제출 실패 1장");
    expect(message).toContain("다시 제출하지 말고");
  }
});
