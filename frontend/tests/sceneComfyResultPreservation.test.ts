import { describe, expect, it, vi } from "vitest";
import {
  comfySaveNotice,
  doneOutputsPatch,
  saveCompletedComfyResults,
  type SaveComfyOptions,
  type SaveComfyResult,
} from "../src/lib/useSceneComfyExecution";
import {
  executeSceneComfy,
  type SceneComfyConfigSnapshot,
  type SceneComfyRunInputSnapshot,
} from "../src/lib/sceneComfyExecutor";
import type { SceneCard } from "../src/lib/scenes";
import { preserveRepresentatives } from "../src/lib/scenes";
import { normalizeForUndo, comfyCardRuntime } from "../src/lib/comfyRunState";
import type { Scene } from "../src/lib/scenes";
import { applyComfyResolution } from "../src/features/canvas/comfyCommands";
import { comfySceneFingerprints } from "../src/lib/sceneComfyInputs";

it("gap plan: changing only the plan supersedes the old durable result without attaching it", () => {
  const scene: Scene = { id: "s", name: "s", created_at: 1, edges: [], cards: [{ id: "c", kind: "comfy", x: 0, y: 0,
    comfyCfg: { content: "{}", inputBindingVersion: 4, inputNodes: [{ id: "r", kind: "ref", x: 0, y: 0 }], inputNodeOf: { "7|images": "r" }, inputRoles: { "7|images": "multimodal" },
      inputGroupPlan: { "7|images": { fields: ["images.image_1", "images.image_3"], required: ["images.image_1"], end: 1, definitionKey: "0".repeat(64) } } } }],
    comfyCardRuns: { c: { groupId: "g", groupSeq: 1 } } };
  scene.comfyRuns = [{ version: 1, attemptId: "a", runGroupId: "g", groupSeq: 1, copyIndex: 0, cardId: "c", originHubId: "h", originDeviceId: "d", localState: "submitted",
    ...comfySceneFingerprints(scene, "c")! }];
  scene.cards[0].comfyCfg!.inputGroupPlan!["7|images"].fields.reverse();
  const result = applyComfyResolution(scene, { attempt_id: "a", state: "saved", result_revision: 1, origin: { hub_id: "h", device_id: "d" },
    outputs: [{ output_key: "image:0", kind: "image", generation_id: "old-result", state: "saved" }] });
  expect(result.receipt?.disposition).toBe("superseded"); expect(result.scene.cards).toBe(scene.cards);
  expect(result.scene.cards[0].genId).toBeUndefined();
});

it("실행 중 Undo 스냅샷은 소유/상태를 되돌리지 않고 결과/대표/전이 정보를 보존한다", () => {
  const old: SceneCard = { id: "c", kind: "comfy", x: 0, y: 0, status: "running", genId: "old", genIds: ["old", "new"],
    comfyCfg: { content: "{}", runId: 1, status: "running", error: "old error", outputs: [{ kind: "text", text: "result" }] } };
  const snap = { cards: [old], edges: [], groups: [], addedForward: [{ cardId: "c", genIds: ["new"] }] };
  const normalized = normalizeForUndo(snap);
  expect(normalized.cards[0].comfyCfg).toEqual({ content: "{}", outputs: [{ kind: "text", text: "result" }] });
  expect(normalized.cards[0].status).toBeUndefined();
  expect(normalized.cards[0].genId).toBe("old");
  expect(normalized.addedForward).toBe(snap.addedForward);
  expect(normalizeForUndo(normalized)).toBe(normalized);
  expect(old.comfyCfg?.runId).toBe(1);
  const current: Scene = { id: "s", name: "s", cards: [old], edges: [], created_at: 1,
    comfyCardRuns: { c: { groupId: "new-group", groupSeq: 5 } },
    comfyRuns: [{ version: 1, attemptId: "new", runGroupId: "new-group", groupSeq: 5, copyIndex: 0, cardId: "c",
      originHubId: "h", originDeviceId: "d", localState: "submitted", configFp: "c", inputFp: "i" }] };
  const undone = { ...current, ...normalized };
  expect(comfyCardRuntime(undone, "c")).toMatchObject({ groupId: "new-group", groupSeq: 5, status: "running" });
  const now = [{ ...old, genId: "new" }];
  expect(preserveRepresentatives(normalized.cards, now)[0].genId).toBe("new");
  expect(preserveRepresentatives([{ ...normalized.cards[0], comfyCfg: { content: "different" } }], now)[0].genId).toBe("old");
});

const config: SceneComfyConfigSnapshot = {
  name: "시작 시 워크플로우",
  content: "workflow-at-start",
  paramValues: { prompt: "start" },
  params: [{ key: "prompt", label: "Prompt", type: "text" }],
};

const input = (id: string): SceneComfyRunInputSnapshot => ({
  media: [],
  drivenParamValues: { prompt: id },
  textParamKeys: ["prompt"],
  inputFingerprint: `input:${id}`,
  executedParamValues: { prompt: id },
});

const completed = (
  cardId: string,
  snapshot: SceneComfyRunInputSnapshot,
  isInputCurrent: () => boolean,
): {
  cardId: string;
  outputCount: number;
  options: SaveComfyOptions;
} => ({
  cardId,
  outputCount: 1,
  options: {
    silent: true,
    outputs: [{ kind: "image", url: `/${snapshot.executedParamValues.prompt}.png` }],
    configSnapshot: config,
    inputSnapshot: snapshot,
    isInputCurrent,
  },
});

describe("Comfy 결과 보존 정산", () => {
  it("입력이 실행 뒤 바뀌어도 저장하고, 현재 카드 연결 가드는 false로 남긴다", async () => {
    let liveCards = [
      {
        id: "comfy",
        kind: "comfy",
        x: 0,
        y: 0,
        comfyCfg: { content: "workflow-at-start", paramValues: { prompt: "old" } },
      },
    ] as SceneCard[];
    const execution = await executeSceneComfy(
      {
        cardId: "comfy",
        cards: liveCards,
        edges: [],
        genData: {},
        refParents: {},
        varySeed: false,
        getLiveCards: () => liveCards,
      },
      {
        run: vi.fn().mockImplementation(async () => {
          liveCards = [
            {
              ...liveCards[0],
              comfyCfg: { content: "workflow-after-edit", paramValues: { prompt: "new" } },
            },
          ];
          return { outputs: [{ kind: "image", url: "/old.png" }], prompt_id: "old" };
        }),
      },
    );
    const save = vi.fn(async (_cardId: string, opts?: SaveComfyOptions): Promise<SaveComfyResult> => {
      expect(opts?.inputSnapshot).toBe(execution.inputSnapshot);
      expect(opts?.isInputCurrent?.()).toBe(false);
      return { saved: 1, failed: 0 };
    });

    const result = await saveCompletedComfyResults(
      [completed("comfy", execution.inputSnapshot, () => !execution.superseded)],
      save,
    );

    expect(execution.superseded).toBe(true);
    expect(save).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ saved: 1, failed: 0 });
  });

  it("실행 중 씬을 전환해도 저장은 한 번 수행하고 어느 씬 카드도 연결하지 않는다", async () => {
    const firstScene = [{ id: "comfy", kind: "comfy", x: 0, y: 0, comfyCfg: { outputs: [] } }] as SceneCard[];
    const secondScene = [{ id: "comfy", kind: "comfy", x: 0, y: 0, comfyCfg: { outputs: [] } }] as SceneCard[];
    const save = vi.fn(async (_cardId: string, opts?: SaveComfyOptions): Promise<SaveComfyResult> => {
      // SceneBoard의 POST-save 연결 조건과 같은 의미: 현재성 false면 어떤 카드도 갱신하지 않는다.
      if (opts?.isInputCurrent?.()) firstScene[0].comfyCfg!.outputs = opts.outputs;
      if (opts?.isInputCurrent?.()) secondScene[0].comfyCfg!.outputs = opts.outputs;
      return { saved: 1, failed: 0 };
    });

    await saveCompletedComfyResults([completed("comfy", input("scene-a"), () => false)], save);

    expect(save).toHaveBeenCalledTimes(1);
    expect(firstScene[0].comfyCfg?.outputs).toEqual([]);
    expect(secondScene[0].comfyCfg?.outputs).toEqual([]);
  });

  it("중단된 배치도 이미 원격 완료된 각 결과를 자기 입력 스냅샷으로 저장하며 한 건 실패해도 계속한다", async () => {
    const first = input("copy-1");
    const second = input("copy-2");
    const third = input("copy-3");
    const seen: SceneComfyRunInputSnapshot[] = [];
    const save = vi.fn(async (_cardId: string, opts?: SaveComfyOptions): Promise<SaveComfyResult> => {
      seen.push(opts!.inputSnapshot!);
      if (opts?.inputSnapshot === second) throw new Error("save failed");
      return { saved: 1, failed: 0 };
    });

    const result = await saveCompletedComfyResults(
      [
        completed("comfy", first, () => false),
        completed("comfy", second, () => false),
        completed("comfy", third, () => false),
      ],
      save,
    );

    expect(seen).toEqual([first, second, third]);
    expect(result).toEqual({ saved: 2, failed: 1 });
  });
});

describe("doneOutputsPatch — 저장 실패 시에도 결과가 카드에서 사라지지 않는다", () => {
  const media = [{ kind: "image" as const, url: "/run.png" }];

  it("저장 attach 가 이미 카드 outputs 를 갱신했으면 덮어쓰지 않는다(마킹 보존)", () => {
    const current = [{ kind: "image" as const, url: "/run.png", saved_generation_id: "g1" }];
    expect(doneOutputsPatch(current, media)).toEqual({});
  });

  it("저장 API 실패로 attach 가 안 됐으면 실행 결과를 done 패치에 포함한다", () => {
    const current = [{ kind: "image" as const, url: "/old.png" }];
    expect(doneOutputsPatch(current, media)).toEqual({ outputs: media, output: null });
  });

  it("URL 일부만 겹치면(다중 출력 부분 attach) 전체 결과를 패치해 새 출력 누락을 막는다", () => {
    const multi = [
      { kind: "image" as const, url: "/run.png" },
      { kind: "video" as const, url: "/run.mp4" },
    ];
    const current = [{ kind: "image" as const, url: "/run.png", saved_generation_id: "g1" }];
    expect(doneOutputsPatch(current, multi)).toEqual({ outputs: multi, output: null });
  });

  it("텍스트 전용 출력은 attach 대상이 아니므로 항상 패치한다", () => {
    const textOnly = [{ kind: "text" as const, text: "hello" }];
    expect(doneOutputsPatch([], textOnly)).toEqual({ outputs: textOnly, output: null });
  });
});

// 60회차(Codex): 저장 결과 안내를 둘로 내면 토스트에는 뒤의 것만 남아, 일부 결과를 저장하지 못한 것을 놓쳤다 — 한 문구로 함께 말한다.
it("Comfy 결과 저장 안내는 한 문구로 — 일부 실패와 이전 결과 저장이 겹치면 둘 다 말한다", () => {
  expect(comfySaveNotice(false, false)).toBeNull();
  expect(comfySaveNotice(true, false)).toBe("일부 Comfy 결과를 내 작업에 저장하지 못했습니다");
  expect(comfySaveNotice(false, true)).toBe("입력이 바뀌어 이전 실행 결과는 내 작업에 저장했습니다");
  expect(comfySaveNotice(true, true)).toBe("입력이 바뀌어 이전 실행 결과는 내 작업에 저장했습니다 — 일부는 저장하지 못했습니다");
  // Codex 검토: 다른 실행이 '결과 회수 못 함'으로 끝나면 그 안내가 저장 안내를 또 덮었다 — 앞에 붙여 한 문구로
  expect(comfySaveNotice(true, false, "결과를 확인하지 못한 실행이 있습니다")).toBe("결과를 확인하지 못한 실행이 있습니다 · 일부 Comfy 결과를 내 작업에 저장하지 못했습니다");
  expect(comfySaveNotice(false, false, "결과를 확인하지 못한 실행이 있습니다")).toBe("결과를 확인하지 못한 실행이 있습니다");
});
