import { describe, expect, it } from "vitest";
import type { Generation } from "../types";
import type { SceneCard } from "./scenes";
import { canvasActionSelection } from "./sceneMedia";
import { isKtDraft, resultMark } from "./resultOrigin";
import { canFinishDraft, isDraftGeneration } from "./seedanceDraft";

const kt = {
  id: "k", model: "kt:video", status: "done", params: { extras: { stage: "draft" } },
  assets: [{ type: "video", file_path: "saved.mp4" }],
} as unknown as Generation;

describe("결과 마크", () => {
  it("공유·저장 전후 출처와 KT 생성 단계를 구분한다", () => {
    expect(resultMark(kt)).toBe("kt");
    expect(resultMark({ ...kt, generator: "kt", model: null })).toBe("kt");
    expect(resultMark({ ...kt, model: "comfy" })).toBe("comfy");
    expect(resultMark({ ...kt, model: null, generator: "comfy" })).toBe("comfy");
    expect(resultMark({ ...kt, model: "new" })).toBeUndefined();
    expect(isKtDraft(kt)).toBe(true);
    expect(isKtDraft({ ...kt, params: { draft: true, extras: { stage: "normal" } } })).toBe(false);
    expect(isDraftGeneration(kt)).toBe(false);
    expect(canFinishDraft({ ...kt, is_mine: true, job_id: "job" })).toBe(false);
  });

  it("실패·빈 카드·삭제에는 붙이지 않는다", () => {
    for (const g of [{ ...kt, status: "failed" as const }, { ...kt, deleted: true }, { ...kt, assets: [] }]) {
      expect(resultMark(g)).toBeUndefined();
      expect(isKtDraft(g)).toBe(false);
    }
  });
});

it("KT는 선택 막대에만 올리고 단독 New에만 작업 대상을 준다", () => {
  const cards = [
    { id: "kt", kind: "kt", genIds: ["k"] },
    { id: "new", kind: "generation", genId: "n" },
    { id: "comfy", kind: "comfy", genId: "c" },
  ] as SceneCard[];
  const n = { ...kt, id: "n", model: "new" };
  const choose = (...ids: string[]) => canvasActionSelection(cards, new Set(ids), { k: kt, n, c: kt }, "scene", true);
  expect(choose("kt")).toEqual({ gens: [kt], target: undefined });
  expect(choose("new", "kt", "comfy")).toEqual({ gens: [n, kt], target: undefined });
  expect(choose("new").target).toEqual({ sceneId: "scene", cardId: "new" });
  expect(choose("comfy").gens).toEqual([]);
  expect(canvasActionSelection(cards, new Set(["kt"]), { k: kt }, "scene", false).gens).toEqual([]);
  expect(canvasActionSelection(cards, new Set(["kt"]), { k: { ...kt, deleted: true } }, "scene", true).gens).toEqual([]);
});
