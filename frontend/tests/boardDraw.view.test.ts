import { expect, it, vi } from "vitest";
import { boardHasReadBody, boardItemSources, buildBoardItem, drawBoardItem } from "../src/lib/boardCanvasDraw";
import type { BoardViewClip } from "../src/lib/boardDraw/types";
import type { SceneCard } from "../src/lib/scenes";
import { box, context, recorder, scene } from "./boardDrawFixture";

const card: SceneCard = { id: "view", kind: "view", x: 40, y: 50 };
const media = (clips: BoardViewClip[]) => context({ view: () => ({ clips, texts: ["미디어 밑에는 숨김"], inputTexts: [] }) });

it("입력 수는 종류별 숫자를 오른쪽 위에 놓고 미선택·한 개 입력에서는 숨긴다", () => {
  const ctx = context({ view: () => ({ clips: [{ type: "video", url: "/a" }, { type: "image", url: "/b" }], texts: ["표시 글"], inputTexts: ["입력 글"] }) });
  const model = scene(card, ctx), q = model.quads.find(q => q.id === "inputs:view")!;
  expect(q.x + q.w).toBe(card.x + box.w); expect(q.y).toBe(card.y - 34); expect(q.hideLow).toBe(true);
  const r = recorder(); model.requests.find(r => r.id === q.id)!.draw(r.g as CanvasRenderingContext2D, () => null);
  expect(r.texts()).toEqual(["1", "/", "1", "/", "1"]);
  for (const color of ["#7fa9ff", "#c4e84a", "#f3f4f6", "#6c717b"]) expect(r.calls).toContainEqual(["fillStyle", color]);
  expect(scene(card, ctx, box, false).requests.some(r => r.id === q.id)).toBe(false);
  expect(scene(card, media([{ type: "image", url: "/a" }])).requests.some(r => r.id === q.id)).toBe(false);
});

it.each(["image", "video", "audio"] as const)("%s도 첫 썸네일만 contain으로 그리고 재생 주소는 굽지 않는다", type => {
  const ctx = media([{ type, url: "/first.mp4", thumb: "/first.jpg" }, { type: "image", url: "/next.png", thumb: "/next.jpg" }]);
  const item = buildBoardItem(card, box, ctx)!;
  expect(boardItemSources(item)).toEqual(["/first.jpg"]);
  const r = recorder(), image = { naturalWidth: 400, naturalHeight: 200 } as HTMLImageElement;
  drawBoardItem(r.g, item, src => src === "/first.jpg" ? image : null);
  expect(r.calls.find(c => c[0] === "drawImage")).toEqual(["drawImage", image, 10, 14, 240, 120]);
  expect(r.texts()).toEqual(["2개 이어보기", "▶ 재생"]);
  expect(r.calls).toContainEqual(["roundRect", 10, 10, 240, 128, 8]);
});

it("썸네일 없는 클립은 DOM 정지 상태의 빗금, 한 클립은 이어보기 표시가 없다", () => {
  const item = buildBoardItem(card, box, media([{ type: "image", url: "/original.png" }]))!;
  const r = recorder(); drawBoardItem(r.g, item, () => { throw new Error("원본 주소를 디코드하면 안 됨"); });
  expect(boardItemSources(item)).toEqual([]);
  expect(r.calls.some(c => c[0] === "stroke")).toBe(true);
  expect(r.texts()).toEqual(["▶ 재생"]);
});

it("텍스트 전용은 빈 줄·여러 입력을 보존하고 본문에서 잘라 단추 위로 넘치지 않는다", () => {
  const ctx = context({ view: () => ({ clips: [], texts: ["첫 줄\n둘째 줄", "셋째 줄"], inputTexts: [] }) });
  const r = recorder(); drawBoardItem(r.g, buildBoardItem(card, box, ctx)!, () => null);
  expect(r.texts()).toEqual(["첫 줄", "둘째 줄", "", "셋째 줄", "📄 텍스트 보기"]);
  expect(r.calls).toContainEqual(["rect", 10, 10, 240, 128]);
  const small = recorder(); drawBoardItem(small.g, buildBoardItem(card, { ...box, h: 70 }, ctx)!, () => null);
  expect(small.texts()).toEqual(["첫 줄", "둘째 줄", "📄 텍스트 보기"]);
});

it("빈 연결은 안내만, 입력 글이 있어도 표시 글이 없으면 단추를 만들지 않는다", () => {
  const r = recorder(), ctx = context({ view: () => ({ clips: [], texts: [], inputTexts: ["개수 전용"] }) });
  drawBoardItem(r.g, buildBoardItem(card, box, ctx)!, () => null);
  expect(r.texts()).toEqual(["생성물/텍스트 연결"]);
});

it("긴 영문 단어·한글은 폭에 맞춰 나누고 명시한 줄바꿈은 보존한다", () => {
  const ctx = context({ view: () => ({ clips: [], texts: ["one two\r\nabcdefghij\n가나다라마바사"], inputTexts: [] }) });
  const r = recorder(); drawBoardItem(r.g, buildBoardItem(card, { ...box, w: 56, h: 220 }, ctx)!, () => null);
  expect(r.texts()).toEqual(["one ", "two", "abcdef", "ghij", "가나다라마바", "사", "📄 텍스트 보기"]);
});

it("종류 파일부터 불러와도 초기화 순환 없이 등록부를 열 수 있다", async () => {
  vi.resetModules();
  const { view } = await import("../src/lib/boardDraw/view");
  const { boardKind } = await import("../src/lib/boardDraw/registry");
  expect(boardKind("view")).toBe(view);
});

it("모습 열쇠는 보이는 썸네일·개수·글·상자 크기에 반응하며 카드 위치·식별자는 뺀다", () => {
  const ctx = media([{ type: "video", url: "/v.mp4", thumb: "/a.jpg" }]);
  const key = scene(card, ctx).requests[0].key;
  expect(scene({ ...card, id: "copy", x: 900, y: -50 }, ctx).requests[0].key).toBe(key);
  expect(scene(card, media([{ type: "video", url: "/v.mp4", thumb: "/b.jpg" }])).requests[0].key).not.toBe(key);
  expect(scene(card, media([{ type: "video", url: "/v.mp4", thumb: "/a.jpg" }, { type: "image", url: "/x" }])).requests[0].key).not.toBe(key);
  expect(scene(card, context({ view: () => ({ clips: [], texts: ["새 글"], inputTexts: [] }) })).requests[0].key).not.toBe(key);
  expect(scene(card, ctx, { ...box, h: 220 }).requests[0].key).not.toBe(key);
});

it("미지원에서 빠지고 입력 포트 하나·View 이름표·불투명 몸통·사각 판정을 등록한다", () => {
  const model = scene(card);
  expect(model.undrawable).toEqual([]);
  expect(model.cards[0]).toMatchObject({ radius: 12, transparentBody: false, hitShape: { kind: "rect" } });
  expect(model.rects).toHaveLength(1);
  expect(model.rects[0]).toMatchObject({ x: 8, y: 132, w: 16, h: 16 });
  expect(model.requests.map(r => r.id)).toContain("label:view");
  expect(scene(card, context(), box, false).rects).toEqual([]);
  expect(boardHasReadBody("view")).toBe(false);
  expect(buildBoardItem(card, box, { ...context(), kinds: undefined })).toBeNull();
});
