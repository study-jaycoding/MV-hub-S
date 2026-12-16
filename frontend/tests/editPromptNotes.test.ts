import { expect, it } from "vitest";
import { frameNote, parseEditPrompt, REGION_INTRO } from "../src/components/edit/editPromptNotes";
import { regionPrompt } from "../src/components/edit/RegionEditor";

it("보낸 글을 영역 지시와 아래 글로 다시 나눈다 — regionPrompt 의 네 꼴을 그대로 되돌린다", () => {
  const ops = [
    { id: 1, n: 1, kind: "edit" as const, text: "포커 카드로 교체" },
    { id: 2, n: 2, kind: "color" as const, color: "#FF0000" },
    { id: 3, n: 2, kind: "delete" as const },
    { id: 4, n: 3, kind: "bg_remove" as const },
  ];
  const sent = regionPrompt(ops, "교체되는곳 이외에는\n그대로");
  expect(parseEditPrompt(sent)).toEqual({
    ops: [
      { n: 1, action: { kind: "edit", text: "포커 카드로 교체" } },
      { n: 2, action: { kind: "color", color: "#FF0000" } },
      { n: 2, action: { kind: "delete" } },
      { n: 3, action: { kind: "bg_remove" } },
    ],
    text: "교체되는곳 이외에는\n그대로",
  });
});

it("안내문이 없으면 전부 아래 글 · 영상은 끝 프레임 안내를 뺀다 · 추출 글은 지시로 읽지 않는다", () => {
  expect(parseEditPrompt("1번 상자: 그냥 글")).toEqual({ ops: [], text: "1번 상자: 그냥 글" });
  expect(parseEditPrompt("문을 파랗게\n" + frameNote([0.5], false))).toEqual({ ops: [], text: "문을 파랗게" });
  const extract = `${REGION_INTRO}\n2번 상자 안의 대상만 원래 모습 그대로 남기고 나머지는 모두 투명하게`;
  expect(parseEditPrompt(extract).ops).toEqual([]);
});
