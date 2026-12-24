// @vitest-environment jsdom
import { act, Profiler, useState, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import { GenerationCard } from "../src/components/GenerationCard";
import { LibraryToolbar } from "../src/components/LibraryToolbar";
import { LibrarySelectionActionBar } from "../src/components/app/SelectionActionBar";
import { HistoryBoardNode } from "../src/components/history/HistoryBoardNode";
import { GenerationReviewOverlay } from "../src/components/generation/GenerationReviewOverlay";
import { setLang } from "../src/lib/i18n";
import { useLibraryFilters } from "../src/lib/useLibraryFilters";
import { useGenerationCardActions } from "../src/lib/useGenerationCardActions";
import { makeStore } from "../src/lib/storage";
import { api } from "../src/api";
import type { Generation } from "../src/types";

vi.mock("../src/lib/modelCatalog", () => ({ useModelDisplayName: () => () => "Test model" }));
vi.mock("../src/lib/modelPolicy", () => ({ modelBlockMessage: () => null }));
vi.mock("../src/lib/libraryBroadcast", () => ({ postLibraryChanged: vi.fn() }));
vi.mock("../src/api", () => ({ api: { setReviewState: vi.fn(), unfinalize: vi.fn() } }));
// 늦은 요청의 원장 확인은 뒤에서 10분까지 돈다 — 시험에서는 부른 것만 본다(Jay 결정 10A)
vi.mock("../src/lib/shareConfirm", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/shareConfirm")>()),
  watchSlowRequests: vi.fn(),
}));
const noop = () => {};

it("사용 마크의 설명과 대체 글은 화면 언어를 따른다", async () => {
  const usage = await import("../src/lib/resolveUsage");
  const card = props(gen({ project_id: "p", job_id: "job" }));
  setLang("en");
  act(() => root.render(<>
    <GenerationCard {...card} />
    <GenerationCard {...card} gen={{ ...card.gen, is_mine: false }} canFinalize={() => false} />
  </>));
  act(() => usage.setResolveUsage([["p", "job"]]));
  for (const tag of ["button", "span"]) {
    const mark = host.querySelector(tag + ".card-resolve");
    expect(mark?.getAttribute("title")).toBe("In use in DaVinci Resolve");
    expect(mark?.querySelector("img")?.alt).toBe("In use in DaVinci Resolve");
  }
  act(() => usage.setResolveUsage([]));
});

it("사용 마크는 프로젝트와 잡 번호를 함께 보고 S 메뉴와 최종·보류 표시를 보존한다", async () => {
  const usage = await import("../src/lib/resolveUsage");
  const card = (patch = {}) => props(gen({ project_id: "p", job_id: "job", ...patch }));
  const other = card({ project_id: "q" });
  const renderOther = vi.fn();
  act(() => root.render(<>
    <GenerationCard {...card()} menuScope="first" />
    <GenerationCard {...card({ is_mine: false })} canFinalize={() => false} />
    <GenerationCard {...card({ is_final: true })} />
    <GenerationCard {...card({ is_held: true })} />
    <Profiler id="other" onRender={renderOther}><GenerationCard {...other} /></Profiler>
  </>));
  renderOther.mockClear();
  act(() => usage.setResolveUsage([["p", "job"]]));
  const cards = [...host.querySelectorAll(".card")];
  expect(cards[0].querySelector('button.card-sf[title="다빈치에서 사용 중"] img')).toBeTruthy();
  expect(cards[0].querySelector("button.card-sf.card-resolve:not(.on)")).toBeTruthy();
  expect(cards[1].querySelector("button.card-sf")).toBeNull();
  expect(cards[1].querySelector("span.card-sf img")).toBeTruthy();
  expect(cards[2].querySelector(".card-final-star")).toBeTruthy();
  expect(cards[3].querySelector(".card-sf.held")?.textContent).toBe("S");
  expect(cards[4].querySelector(".card-sf")?.textContent).toBe("S");
  expect(renderOther).not.toHaveBeenCalled();
  click("button.card-sf");
  expect(pickerItems()).toEqual(["해제", "S보류", "최종"]);
  act(() => usage.setResolveUsage([]));
  expect(cards[0].querySelector("button.card-sf.on:not(.card-resolve)")?.textContent).toBe("S");
  expect(cards[1].querySelector(".card-sf")).toBeNull();
});

it("open review menu never lets a double event run a bulk grade action behind it", () => {
  const p = { ...props(gen({ shared: false })), selected: true, selectedCount: 2,
    onBulkGradeStep: vi.fn(), onBulkReview: vi.fn() };
  act(() => root.render(<GenerationCard {...p} />));
  click(".card-sf");
  // CSS가 S를 가리는 현재 배치에 기대지 않고 핸들러 자체가 확인 단계를 지키는지 검사.
  act(() => host.querySelector(".card-sf")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 })));
  expect(p.onBulkGradeStep).not.toHaveBeenCalled();
  expect(p.onBulkReview).not.toHaveBeenCalled();
  expect(host.querySelectorAll(".review-option")).toHaveLength(3);
});

// S 선택 창(Jay 2026-10-30): S 옆에 뜨고 누르면 바로 바뀐다. 기록 = docs/status/S_선택창_떠있는창_2026-10-30.md
//  창은 body 로 뜬다 — host 가 아니라 document 에서 찾는다.
const picker = () => document.querySelector(".s-pick");
const pickerItems = () => [...document.querySelectorAll(".s-pick-item")].map((button) => button.textContent);
const pick = (selector: string) => act(() => document.querySelector<HTMLButtonElement>(`.s-pick ${selector}`)!.click());
it.each([
  ["일반", { shared: false }, ["S공유", "해제"], ".review-shared", "onPublish"],
  ["쉐어", {}, ["최종", "해제"], ".review-final", "onFinalize"],
  ["쉐어", {}, ["최종", "해제"], ".review-unshared", "onUnpublish"],
  ["보류", { is_held: true }, ["최종", "해제"], ".review-final", "onFinalize"],
] as const)("워크스페이스 %s 카드: 창을 열고 누르면 바로 쓰던 처리가 불린다", (_name, over, options, item, handler) => {
  const p = { ...props(gen(over)), tab: "my" as const, onPublish: vi.fn(), onUnfinalize: vi.fn() };
  act(() => root.render(<GenerationCard {...p} />));
  click(".card-sf");
  expect(pickerItems()).toEqual(options);
  expect(host.querySelector(".card")!.classList.contains("s-picking")).toBe(true); // 고른 카드만 흐려진다
  expect(p[handler]).not.toHaveBeenCalled();
  pick(item);
  expect(p[handler]).toHaveBeenCalledExactlyOnceWith(p.gen);
  expect(picker()).toBeNull();
  expect(host.querySelector(".card")!.classList.contains("s-picking")).toBe(false);
});

it.each([[".review-shared", "shared"], [".review-unshared", "unshared"]] as const)("공유 행 없는 옛 최종 카드의 %s 도 같은 전환이다 — 최종 풀기로 가면 공유되지 않고 해제는 걸러졌다", (item, action) => {
  const p = { ...props(gen({ is_final: true, shared: false })), tab: "my" as const, onReview: vi.fn(), onUnfinalize: vi.fn() };
  act(() => root.render(<GenerationCard {...p} />));
  click(".card-sf");
  expect(pickerItems()).toEqual(["S공유", "해제"]);
  pick(item);
  expect(p.onReview).toHaveBeenCalledExactlyOnceWith(p.gen, action);
  expect(p.onUnfinalize).not.toHaveBeenCalled();
});

it("워크스페이스 최종 카드의 [해제]는 공유 탭과 같은 전환 한 번이다 — 최종 풀기와 공유 해제를 나누어 부르지 않는다", () => {
  const p = { ...props(gen({ is_final: true })), tab: "my" as const, onReview: vi.fn(), onUnfinalize: vi.fn() };
  act(() => root.render(<GenerationCard {...p} />));
  click(".card-sf"); pick(".review-unshared");
  expect(p.onReview).toHaveBeenCalledExactlyOnceWith(p.gen, "unshared");
  expect(p.onUnfinalize).not.toHaveBeenCalled(); expect(p.onUnpublish).not.toHaveBeenCalled();
});

it("워크스페이스 최종 카드의 [공유]는 공유 탭과 같은 전환이다 — 최종 풀기는 보류였던 카드를 보류로 돌린다", () => {
  const p = { ...props(gen({ is_final: true })), tab: "my" as const, onReview: vi.fn(), onUnfinalize: vi.fn() };
  act(() => root.render(<GenerationCard {...p} />));
  click(".card-sf"); pick(".review-shared");
  expect(p.onReview).toHaveBeenCalledExactlyOnceWith(p.gen, "shared");
  expect(p.onUnfinalize).not.toHaveBeenCalled();
});

it("워크스페이스 일반 카드의 [해제]는 바뀔 것이 없어 닫기만 한다", () => {
  const p = { ...props(gen({ shared: false })), tab: "my" as const, onPublish: vi.fn() };
  act(() => root.render(<GenerationCard {...p} />));
  click(".card-sf"); pick(".review-unshared");
  expect(picker()).toBeNull();
  expect(p.onPublish).not.toHaveBeenCalled(); expect(p.onUnpublish).not.toHaveBeenCalled();
});

it("워크스페이스: 최종 권한이 없으면 [최종]이 흐리고 공유 해제는 된다 · 바꿀 수 없는 카드는 눌러도 무반응", () => {
  const p = { ...props(), tab: "my" as const, canFinalize: () => false };
  act(() => root.render(<GenerationCard {...p} />));
  click(".card-sf");
  expect(document.querySelector<HTMLButtonElement>(".s-pick .review-final")!.disabled).toBe(true);
  expect(document.querySelector<HTMLButtonElement>(".s-pick .review-unshared")!.disabled).toBe(false);
  act(() => root.unmount()); root = createRoot(host);
  // 내 최종 카드라도 권한이 없으면 읽기 전용 표식이고, 남의 보류 카드도 마찬가지다
  for (const over of [{ is_final: true }, { is_held: true, is_mine: false }]) {
    act(() => root.render(<GenerationCard {...p} gen={gen(over)} />));
    click(".card-sf");
    expect(picker()).toBeNull();
  }
});

it("S 를 다시 누르면 닫히고, 더블클릭의 둘째 클릭은 열린 채로 둔다 · S 를 누르는 것은 바깥 누름이 아니다", () => {
  const p = { ...props(gen({ shared: false })), tab: "my" as const };
  act(() => root.render(<GenerationCard {...p} />));
  const s = host.querySelector(".card-sf")!;
  const clickS = (detail: number) => act(() => { s.dispatchEvent(new MouseEvent("click", { bubbles: true, detail })); });
  clickS(1);
  expect(picker()).not.toBeNull();
  clickS(2);
  expect(picker()).not.toBeNull();
  act(() => { s.dispatchEvent(new Event("pointerdown", { bubbles: true })); });
  expect(picker()).not.toBeNull();
  clickS(1);
  expect(picker()).toBeNull();
});

it.each(["scroll", "wheel", "resize"])("뒤가 움직이면(%s) 창을 닫는다 — S 에서 떨어져 보이지 않게", (type) => {
  const p = { ...props(gen({ shared: false })), tab: "my" as const, onPublish: vi.fn() };
  act(() => root.render(<GenerationCard {...p} />));
  click(".card-sf");
  act(() => { window.dispatchEvent(new Event(type)); });
  expect(picker()).toBeNull();
  expect(p.onPublish).not.toHaveBeenCalled();
});

it.each(["single", "double"] as const)("워크스페이스 여러 장 S 는 등급 단계 그대로다 — 창을 열지 않는다(%s)", (kind) => {
  vi.useFakeTimers();
  const p = { ...props(), tab: "my" as const, selected: true, selectedCount: 3, onBulkGradeStep: vi.fn() };
  act(() => root.render(<GenerationCard {...p} />));
  const button = host.querySelector(".card-sf")!;
  act(() => button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })));
  if (kind === "double") {
    act(() => {
      vi.advanceTimersByTime(60);
      button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 }));
      button.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }));
    });
  }
  act(() => vi.advanceTimersByTime(220));
  expect(host.querySelector(".review-confirm")).toBeNull();
  expect(p.onBulkGradeStep).toHaveBeenCalledExactlyOnceWith(kind);
});

// 공유 탭 여러 장은 카드를 덮는 창 + Yes/No 그대로다(한꺼번에 바뀌므로).
const bulkProps = () => ({ ...props(), selected: true, selectedCount: 3, onBulkGradeStep: vi.fn(), onBulkReview: vi.fn(),
  bulkReviewAllowed: { unshared: true, shared: true, held: true, final: true } });

it.each(["grid", "list"] as const)("%s: rapid second pointer click stays in review menu until an intentional choice", (layout) => {
  let now = 1000;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  const pointerClick = (selector: string, detail = 1) => act(() => {
    host.querySelector(selector)!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail }));
  });
  try {
    const p = bulkProps();
    act(() => root.render(<GenerationCard {...p} layout={layout} />));
    pointerClick(".card-sf");
    expect(host.querySelectorAll(".review-option")).toHaveLength(3);
    for (const detail of [1, 2]) {
      now = 1060;
      pointerClick(".review-unshared", detail);
      expect(host.querySelectorAll(".review-option")).toHaveLength(3);
      expect(host.querySelector(".cs-final-q")).toBeNull();
    }
    expect(p.onBulkReview).not.toHaveBeenCalled();
    expect(p.onUnpublish).not.toHaveBeenCalled();
    expect(p.onFinalize).not.toHaveBeenCalled();
    now = 1220;
    pointerClick(".review-held");
    expect(host.querySelector(".cs-final-q")?.textContent).toBe("보류할까요?");
    expect(p.onBulkReview).not.toHaveBeenCalled();
    pointerClick(".cs-final-yes");
    expect(p.onBulkReview).toHaveBeenCalledExactlyOnceWith("held");
  } finally { clock.mockRestore(); }
});

it("review keyboard activation is immediate and Escape/reopen restarts only the pointer guard", () => {
  let now = 1000;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  try {
    const p = bulkProps();
    act(() => root.render(<GenerationCard {...p} />));
    click(".card-sf");
    // Keyboard/programmatic activation has detail=0, so it must not inherit pointer suppression.
    click(".review-final");
    expect(host.querySelector(".cs-final-q")?.textContent).toBe("최종(골드)으로 지정할까요?");
    act(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(host.querySelector(".review-confirm")).toBeNull();
    now = 5000;
    click(".card-sf");
    act(() => host.querySelector(".review-held")!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })));
    expect(host.querySelector(".cs-final-q")).toBeNull();
    click(".review-held"); click(".cs-final-yes");
    expect(p.onBulkReview).toHaveBeenCalledExactlyOnceWith("held");
    expect(p.onFinalize).not.toHaveBeenCalled();
  } finally { clock.mockRestore(); }
});

const gen = (patch: Partial<Generation> = {}) => ({
  id: "g", prompt: "test", display_prompt: null, status: "done", created_at: "2026-09-17",
  shared: true, is_held: false, is_final: false, is_mine: true, deleted: false,
  tags: [], auto_tags: [], assets: [], references: [], comment_count: 0, ...patch,
} as Generation);
function props(generation = gen()): ComponentProps<typeof GenerationCard> {
  return { gen: generation, tab: "team", onSetSource: noop, onSetTags: noop, onOpenComments: noop,
    onRequestEdit: noop, onEditDone: noop, onRegenerate: noop, onPublish: vi.fn(), onUnpublish: vi.fn(),
    onFinalize: vi.fn(), onUnfinalize: vi.fn(), onReview: vi.fn(),
    onImport: noop, onRestore: noop, onInfo: noop, onPreview: noop,
  };
}
function toolbarProps(): ComponentProps<typeof LibraryToolbar> {
  return { typeFilter: "all", onTypeFilter: noop, scale: 1, onScale: noop, fill: true, onToggleFill: noop,
    layout: "grid", onLayout: noop, groupByDate: false, onToggleGroupByDate: noop,
    filtersOpen: false, onToggleFilters: noop, count: 0, loading: false, failedCount: 0, onClearFailed: noop,
    colorDots: [], colorFilter: new Set(), onToggleColor: noop, sharedOnly: true, onToggleShared: vi.fn(),
    reviewFilter: "shared", onReviewFilter: vi.fn(), commentOnly: false, onToggleComment: noop,
    hasUnread: false, tags: [], tagFilter: new Set(), onSelectTag: noop, onDeleteTag: noop,
    onClearTags: noop, tagPanelOpen: false, onToggleTagPanel: noop };
}
let root: Root;
let host: HTMLDivElement;
function click(selector: string) { act(() => host.querySelector<HTMLButtonElement>(selector)!.click()); }
beforeEach(() => {
  vi.clearAllMocks(); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear(); setLang("ko");
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); setLang("ko"); vi.useRealTimers(); vi.unstubAllGlobals(); });

it.each(["grid", "list"] as const)("%s: shared S opens the picker beside it; picking applies at once; Escape exits without mutation", (layout) => {
  const p = props();
  act(() => root.render(<GenerationCard {...p} layout={layout} />));
  click(".card-sf");
  expect(pickerItems()).toEqual(["해제", "S보류", "최종"]);
  expect(host.querySelector(".sconfirm")).toBeNull(); // 카드를 덮지 않는다
  expect(document.querySelector(".cs-final-yes")).toBeNull(); // 묻지 않는다
  act(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(picker()).toBeNull();
  expect(p.onUnpublish).not.toHaveBeenCalled(); expect(p.onReview).not.toHaveBeenCalled();
  click(".card-sf"); pick(".review-held");
  expect(p.onReview).toHaveBeenCalledWith(p.gen, "held"); expect(p.onUnpublish).not.toHaveBeenCalled();
});

// 2026-09-21 Jay: 테두리가 상태색을 따른다(공유 라임·보류 빨강·최종 골드 — styles/generations.css "테두리의 상태색"). 종전의 '보류는 테두리를 안 바꾼다'를 뒤집었다.
it("card carries its review state as a border class, glows only when told, and never for trashed cards", () => {
  const cls = (generation: Generation, extra: Partial<ComponentProps<typeof GenerationCard>> = {}) => {
    act(() => root.render(<GenerationCard {...props(generation)} {...extra} />));
    return [...host.querySelector(".card")!.classList].filter((name) => name.startsWith("st-") || name === "state-new");
  };
  expect(cls(gen({ shared: false }))).toEqual([]);
  expect(cls(gen())).toEqual(["st-shared"]);
  expect(cls(gen({ is_held: true }))).toEqual(["st-held"]);
  expect(cls(gen({ is_final: true }))).toEqual(["st-final"]);
  expect(cls(gen({ is_final: true }), { stateGlow: true })).toEqual(["st-final", "state-new"]);
  expect(cls(gen({ shared: false }), { stateGlow: true })).toEqual([]); // 일반 카드는 빛나지 않는다
  expect(cls(gen({ deleted: true }), { stateGlow: true })).toEqual([]);
  expect(cls(gen({ shared: false, status: "failed" }))).toEqual(["st-failed"]); // 실패·차단 카드 = 빨강 테두리
  expect(cls(gen({ shared: false, status: "nsfw" }), { stateGlow: true })).toEqual(["st-failed"]);
  expect(cls(gen({ is_held: true }), { layout: "list" })).toEqual(["st-held"]);
});

it("held shows a red S, return/finalize use exact actions", () => {
  const p = props(gen({ is_held: true }));
  act(() => root.render(<GenerationCard {...p} />));
  expect(host.querySelector(".card-sf.held")?.textContent).toBe("S");
  expect(host.querySelector(".card")?.classList.contains("held")).toBe(false);
  click(".card-sf");
  expect(pickerItems()).toEqual(["해제", "S공유", "최종"]);
  pick(".review-shared"); expect(p.onReview).toHaveBeenCalledWith(p.gen, "shared");
  click(".card-sf"); pick(".review-final"); expect(p.onReview).toHaveBeenCalledWith(p.gen, "final");
});

it("multi-selection S never runs unpublish and uses actual allowed operations", () => {
  const p = { ...props(), selected: true, selectedCount: 4, onBulkGradeStep: vi.fn(), onBulkReview: vi.fn(),
    bulkReviewAllowed: { unshared: true, shared: true, held: false, final: true } };
  act(() => root.render(<GenerationCard {...p} />)); click(".card-sf");
  expect(host.textContent).toContain("선택 4개에 적용");
  expect(host.querySelector<HTMLButtonElement>(".review-held")!.disabled).toBe(true);
  click(".review-final"); expect(p.onBulkReview).not.toHaveBeenCalled();
  click(".cs-final-yes"); expect(p.onBulkReview).toHaveBeenCalledWith("final");
  expect(p.onBulkGradeStep).not.toHaveBeenCalled(); expect(p.onUnpublish).not.toHaveBeenCalled();
});

it("permission denied disables review actions; gold opens all three alternatives with single click", () => {
  vi.useFakeTimers();
  const p = props(gen({ is_held: true, is_mine: false }));
  act(() => root.render(<GenerationCard {...p} canFinalize={() => false} />)); click(".card-sf");
  expect(document.querySelector<HTMLButtonElement>(".s-pick .review-shared")!.disabled).toBe(true);
  expect(document.querySelector<HTMLButtonElement>(".s-pick .review-final")!.disabled).toBe(true);
  act(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  const finalProps = props(gen({ is_final: true }));
  act(() => root.render(<GenerationCard {...finalProps} />)); click(".card-sf");
  expect(pickerItems()).toEqual(["해제", "S공유", "S보류"]);
  expect(finalProps.onReview).not.toHaveBeenCalled();
  pick(".review-held"); expect(finalProps.onReview).toHaveBeenCalledWith(finalProps.gen, "held");
  expect(finalProps.onUnfinalize).not.toHaveBeenCalled();
});

it("English review labels use the i18n dictionary", () => {
  setLang("en"); act(() => root.render(<GenerationCard {...props(gen({ is_held: true }))} />)); click(".card-sf");
  expect(picker()?.getAttribute("aria-label")).toBe("What would you like to do with this result?");
  expect(pickerItems()).toEqual(["Unshare", "SShared", "Final"]);
});

// 50회차(Codex 검토): 팀 탭에 새 카드가 들어와 행이 바뀌면 격자가 카드를 다시 만들어 열어 둔 등급 메뉴가 사라졌다.
it("an open review menu survives the card being rebuilt in another row, but not the card going away", async () => {
  const p = props();
  await act(async () => root.render(<div key="row0"><GenerationCard {...p} /></div>));
  click(".card-sf");
  expect(pickerItems()).toHaveLength(3);
  await act(async () => root.render(<div key="row1"><GenerationCard {...p} /></div>)); // 다른 행 — 카드가 새로 만들어진다
  expect(pickerItems()).toHaveLength(3);
  await act(async () => root.render(<div />)); // 스크롤로 사라졌다
  await act(async () => root.render(<div key="row1"><GenerationCard {...p} /></div>)); // 돌아왔다 — 저절로 열려 있지 않다
  expect(picker()).toBeNull();
});

it("outside click and Escape close the picker and the bulk confirmation without changing data", () => {
  const p = props(); act(() => root.render(<GenerationCard {...p} />));
  click(".card-sf"); act(() => document.body.dispatchEvent(new Event("pointerdown", { bubbles: true })));
  expect(picker()).toBeNull();
  const bulk = bulkProps(); act(() => root.render(<GenerationCard {...bulk} />));
  click(".card-sf"); act(() => document.body.dispatchEvent(new Event("pointerdown", { bubbles: true })));
  expect(host.querySelector(".review-confirm")).toBeNull();
  click(".card-sf"); click(".review-held");
  act(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(host.querySelector(".review-confirm")).toBeNull();
  expect(p.onReview).not.toHaveBeenCalled(); expect(bulk.onBulkReview).not.toHaveBeenCalled();
});

it("Yes repeated before rerender emits one transition and compact menu stays within its panel", () => {
  const onAction = vi.fn();
  const css = readFileSync(new NodeURL("../src/styles/generations.css", import.meta.url), "utf8");
  act(() => root.render(<><style>{css}</style><div style={{ width: 140, height: 110, position: "relative" }}>
    <GenerationReviewOverlay state="shared" allowed={{ unshared: true, shared: false, held: true, final: true }}
      onAction={onAction} onCancel={noop} /></div></>));
  const panelStyle = getComputedStyle(host.querySelector(".review-panel")!);
  expect(panelStyle.maxHeight).toBe("100%"); expect(panelStyle.overflowY).toBe("auto");
  expect(getComputedStyle(host.querySelector(".review-options")!).display).toBe("grid");
  expect(host.querySelector(".review-option-detail")).toBeNull();
  expect(getComputedStyle(host.querySelector(".review-option")!).minHeight).toBe("30px");
  expect(getComputedStyle(host.querySelector(".review-option-label")!).whiteSpace).toBe("nowrap");
  expect(getComputedStyle(host.querySelector(".review-option-label")!).textOverflow).toBe("ellipsis");
  click(".review-unshared");
  const yes = host.querySelector<HTMLButtonElement>(".cs-final-yes")!;
  act(() => { yes.click(); yes.click(); });
  expect(onAction).toHaveBeenCalledTimes(1); expect(onAction).toHaveBeenCalledWith("unshared");
});

it.each(["shared", "held"] as const)("toolbar %s right click stacks the remaining choices without turning S on", (filter) => {
  const p = { ...toolbarProps(), reviewFilter: filter };
  const assetStyles = readFileSync(new NodeURL("../src/styles/assets.css", import.meta.url), "utf8");
  act(() => root.render(<><style>{assetStyles}</style><LibraryToolbar {...p} /></>));
  const main = host.querySelector<HTMLButtonElement>(".lib-review-filter > button")!;
  act(() => main.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
  const menu = host.querySelector<HTMLElement>(".lib-review-alternatives")!;
  const [alternate, resolve] = [...menu.querySelectorAll("button")];
  expect(host.querySelectorAll(".lib-review-filter button")).toHaveLength(3);
  expect(alternate.textContent).toBe("S");
  expect(alternate.classList.contains("held")).toBe(filter === "shared");
  expect(resolve.querySelector("img")).not.toBeNull();
  expect(getComputedStyle(menu).gap).toBe("6px");
  expect(getComputedStyle(menu).flexDirection).toBe("column");
  expect(getComputedStyle(menu).top).toBe("calc(100% + 6px)");
  act(() => alternate.click());
  expect(p.onReviewFilter).toHaveBeenCalledWith(filter === "shared" ? "held" : "shared");
  expect(p.onToggleShared).not.toHaveBeenCalled();
  click(".lib-review-filter > button"); expect(p.onToggleShared).toHaveBeenCalledTimes(1);
});

it.each([false, true])("choosing Resolve enables it only if needed (already on: %s)", (initial) => {
  const p = toolbarProps();
  const calls: string[] = [];
  const styles = ["base", "assets"].map(name => readFileSync(new NodeURL(`../src/styles/${name}.css`, import.meta.url), "utf8")).join("\n");
  function Toolbar() {
    const [filter, setFilter] = useState<"shared" | "held" | "resolve">("shared");
    const [on, setOn] = useState(initial);
    return <><style>{styles}</style><LibraryToolbar {...p} sharedOnly={on} reviewFilter={filter}
      onReviewFilter={next => { calls.push(next); setFilter(next); }}
      onToggleShared={() => { calls.push("toggle"); setOn(value => !value); }} /></>;
  }
  act(() => root.render(<Toolbar />));
  const main = () => host.querySelector<HTMLButtonElement>(".lib-review-filter > button")!;
  const open = () => act(() => main().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
  open();
  click(".lib-review-alternatives .lib-review-resolve");
  expect(calls).toEqual(initial ? ["resolve"] : ["resolve", "toggle"]);
  expect(main().getAttribute("aria-pressed")).toBe("true");
  expect(main().title).toContain("켜짐");
  expect(main().classList.contains("on")).toBe(false);
  expect(getComputedStyle(main())).toMatchObject({ width: "26px", padding: "0px", overflow: "hidden" });
  const img = main().querySelector("img")!;
  expect(getComputedStyle(img)).toMatchObject({ width: "29.5px", height: "29.5px", left: "-1.75px", top: "-2.75px", maxWidth: "none" });
  expect(getComputedStyle(img).filter).toBe("");
  click(".lib-review-filter > button");
  expect(main().getAttribute("aria-pressed")).toBe("false");
  expect(main().title).toContain("꺼짐");
  expect(getComputedStyle(img).filter).toBe("grayscale(1) brightness(.62)");
  open();
  expect([...host.querySelectorAll(".lib-review-alternatives button")].map(button => button.getAttribute("aria-label")))
    .toEqual(["공유만 보기", "보류만 보기"]);
  const before = calls.length;
  click(".lib-review-alternatives .held");
  expect(calls.slice(before)).toEqual(["held"]);
  expect(main().getAttribute("aria-pressed")).toBe("false");
});

it("a separate canvas window reads Resolve from the storage update", () => {
  const name = window.name;
  window.name = "contenthub-canvas";
  const store = makeStore("review-window.");
  let state!: ReturnType<typeof useLibraryFilters>;
  function Harness() { state = useLibraryFilters(store, null); return null; }
  try {
    act(() => root.render(<Harness />));
    expect(state.reviewFilter).toBe("shared");
    act(() => {
      store.set("reviewFilter", "resolve");
      store.set("sharedOnly", "1");
      window.dispatchEvent(new StorageEvent("storage", { key: "review-window.reviewFilter" }));
    });
    expect(state.reviewFilter).toBe("resolve");
    expect(state.sharedOnly).toBe(true);
  } finally {
    window.name = name;
  }
});

it.each(["held", "resolve"] as const)("%s persists and following Resolve disables only the active toggle", (filter) => {
  const store = makeStore("review-account-a.");
  let state!: ReturnType<typeof useLibraryFilters>;
  function Harness() { state = useLibraryFilters(store, { scope: "team", id: "ws-a", name: "A" }); return null; }
  act(() => root.render(<Harness />));
  act(() => { state.patch({ tab: "team" }); state.setReviewFilter(filter); state.setSharedOnly(true); });
  expect(state.genQuery.review_filter).toBe(filter); expect(state.genQuery.workspace_ids).toEqual(["ws-a"]);
  expect(state.genQuery.shared_only).toBeUndefined(); expect(store.get("reviewFilter")).toBe(filter);
  act(() => root.unmount()); root = createRoot(host);
  act(() => root.render(<Harness />));
  expect(state.genQuery.review_filter).toBe(filter);
  act(() => state.followLocation({ project_id: "p", folder_path: "shots" }));
  expect(state.sharedOnly).toBe(false); expect(state.reviewFilter).toBe(filter);
  expect(state.genQuery.review_filter).toBeUndefined();
  expect(makeStore("review-account-b.").get("reviewFilter", "shared")).toBe("shared");
});

it("canvas DOM dims exactly the cards outside Resolve usage", () => {
  const used = gen({ shared: false, project_id: "p", job_id: "job" });
  const keys = new Set(['["p","job"]']);
  const render = (generation: Generation) => act(() => root.render(<HistoryBoardNode
    generation={generation} x={0} y={0} width={180} height={180} isRoot={false} isSelected={false} onLine={false}
    offLine={false} fill disabled={false} typeFilter="all" sharedOnly reviewFilter="resolve" resolveKeys={keys}
    commentOnly={false} finalOnly={false} sConfirm={null} onSClick={noop} onSConfirmYes={noop} onSConfirmNo={noop}
    onPreview={noop} onInfo={noop} onRegenerate={noop} />));
  render(used);
  expect(host.querySelector(".linb-node.dimmed")).toBeNull();
  for (const patch of [{ project_id: "q" }, { is_held: true }, { is_final: true }]) {
    render({ ...used, ...patch });
    expect(host.querySelector(".linb-node.dimmed")).not.toBeNull();
  }
});

it("history/canvas shared node uses held badge and selected review mode", () => {
  act(() => root.render(<HistoryBoardNode generation={gen({ is_held: true })} x={0} y={0} width={180} height={180}
    isRoot={false} isSelected={false} onLine={false} offLine={false} fill disabled={false} typeFilter="all"
    sharedOnly reviewFilter="shared" commentOnly={false} finalOnly={false} sConfirm={null}
    onSClick={noop} onSConfirmYes={noop} onSConfirmNo={noop} onPreview={noop} onInfo={noop} onRegenerate={noop} />));
  expect(host.querySelector(".linb-sf.held")?.textContent).toBe("S");
  expect(host.querySelector(".linb-node.dimmed")).not.toBeNull();
});

it("bulk review rechecks eligible targets and reports partial failure without touching denied/final rows", async () => {
  let actions!: ReturnType<typeof useGenerationCardActions>;
  const flash = vi.fn(), reload = vi.fn().mockResolvedValue(undefined), bumpBoard = vi.fn();
  function Harness() { actions = useGenerationCardActions({ armedAutoTags: new Set(),
    bumpBoard, canFinalize: () => true, flash, navTab: noop, reload, workspace: { scope: "personal", id: null, name: null } }); return null; }
  act(() => root.render(<Harness />));
  vi.mocked(api.setReviewState).mockResolvedValueOnce(gen({ is_held: true, mirror_pending: true })).mockRejectedValueOnce(new Error("denied"));
  await act(async () => actions.onReviewSelection([
    gen({ id: "ok" }), gen({ id: "failed" }), gen({ id: "denied" }), gen({ id: "held", is_held: true }), gen({ id: "gold", is_final: true }),
  ], "held", (g) => !["denied", "gold"].includes(g.id)));
  expect(vi.mocked(api.setReviewState).mock.calls.map(([g, state]) => [g.id, state])).toEqual([["ok", "held"], ["failed", "held"]]);
  expect(flash).toHaveBeenCalledWith(expect.stringContaining("1개 적용 · 1개 실패 · 3개 유지"));
  expect(flash).toHaveBeenCalledWith(expect.stringContaining("자동 동기화"));
  // 실패의 까닭은 날것("Error: denied")이 아니라 까닭만("denied") — lib/http 의 errorDetail 한 곳(28회차).
  const bulk = vi.mocked(flash).mock.calls.map(([message]) => String(message)).find((message) => message.includes("1개 실패"))!;
  expect(bulk).toContain("\ndenied");
  expect(bulk).not.toContain("Error:");
  expect(reload).toHaveBeenCalledTimes(1); expect(bumpBoard).toHaveBeenCalledTimes(1);
});

it("bulk review counts a slow-server answer as 'being confirmed', not failed, and checks it in the background (Jay 10A)", async () => {
  const { HttpError } = await import("../src/lib/http");
  const { watchSlowRequests } = await import("../src/lib/shareConfirm");
  let actions!: ReturnType<typeof useGenerationCardActions>;
  const flash = vi.fn(), reload = vi.fn().mockResolvedValue(undefined);
  function Harness() { actions = useGenerationCardActions({ armedAutoTags: new Set(),
    bumpBoard: noop, canFinalize: () => true, flash, navTab: noop, reload, workspace: { scope: "personal", id: null, name: null } }); return null; }
  act(() => root.render(<Harness />));
  const refs = [{ gen_id: "slow", intent_id: "i1", seq: 2 }];
  vi.mocked(api.setReviewState).mockResolvedValueOnce(gen({ is_held: true }))
    .mockRejectedValueOnce(new HttpError(502, "502: 서버가 늦습니다", "서버가 늦습니다", { code: "upstream_timeout", refs }));
  await act(async () => actions.onReviewSelection([gen({ id: "ok" }), gen({ id: "slow" })], "held", () => true));
  const bulk = vi.mocked(flash).mock.calls.map(([message]) => String(message)).find((message) => message.includes("개 적용"))!;
  expect(bulk).toContain("1개 적용 · 0개 실패 · 0개 유지 · 1개 확인 중");
  expect(bulk).not.toContain("\n"); // 늦은 것은 실패의 까닭으로 붙이지 않는다
  expect(vi.mocked(watchSlowRequests).mock.calls[0][0]).toEqual(refs);
});

// Jay 2026-10-14 — 편집 탭의 '최종 선택' 해제: 최종인 것은 '공유로'(고른 전환)가 아니라 **해제**로 간다 — 최종 전에 보류였던 것은
//  보류로 돌아온다(서버가 정한다). 몇 개가 보류로 돌아갔는지 알린다.
it("release sends finals through unfinalize and says how many went back on hold", async () => {
  let actions!: ReturnType<typeof useGenerationCardActions>;
  const flash = vi.fn(), reload = vi.fn().mockResolvedValue(undefined);
  function Harness() { actions = useGenerationCardActions({ armedAutoTags: new Set(),
    bumpBoard: noop, canFinalize: () => true, flash, navTab: noop, reload, workspace: { scope: "personal", id: null, name: null } }); return null; }
  act(() => root.render(<Harness />));
  vi.mocked(api.unfinalize).mockResolvedValueOnce(gen({ id: "was-held", is_held: true })).mockResolvedValueOnce(gen({ id: "was-shared" }));
  await act(async () => actions.onReviewSelection(
    [gen({ id: "was-held", is_final: true }), gen({ id: "was-shared", is_final: true }), gen({ id: "plain" })], "shared", () => true, true));
  expect(vi.mocked(api.unfinalize).mock.calls.map(([id]) => id)).toEqual(["was-held", "was-shared"]);
  expect(api.setReviewState).not.toHaveBeenCalled(); // 이미 공유인 것(plain)은 대상이 아니다 — 고른 전환의 길로 새지 않는다
  expect(flash).toHaveBeenCalledWith(expect.stringContaining("2개 적용 · 0개 실패 · 1개 유지 · 원래의 보류로 1개"));
  expect(reload).toHaveBeenCalledTimes(1);
});

it("reopening a pending result cannot submit it twice", async () => {
  let actions!: ReturnType<typeof useGenerationCardActions>;
  const flash = vi.fn(), reload = vi.fn().mockResolvedValue(undefined);
  function Harness() { actions = useGenerationCardActions({ armedAutoTags: new Set(),
    bumpBoard: noop, canFinalize: () => true, flash, navTab: noop, reload, workspace: { scope: "personal", id: null, name: null } }); return null; }
  act(() => root.render(<Harness />));
  let finish!: (g: Generation) => void;
  vi.mocked(api.setReviewState).mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  let pending!: Promise<void>;
  act(() => { pending = actions.onReview(gen(), "held"); });
  await act(async () => { await actions.onReview(gen(), "final"); });
  expect(api.setReviewState).toHaveBeenCalledTimes(1);
  await act(async () => { finish(gen({ is_held: true })); await pending; });
  expect(reload).toHaveBeenCalledTimes(1);
});

it("single-card review rechecks actual permission before making a request", async () => {
  let actions!: ReturnType<typeof useGenerationCardActions>;
  const flash = vi.fn(), reload = vi.fn().mockResolvedValue(undefined);
  function Harness() { actions = useGenerationCardActions({ armedAutoTags: new Set(),
    bumpBoard: noop, canFinalize: () => false, flash, navTab: noop, reload,
    workspace: { scope: "personal", id: null, name: null } }); return null; }
  act(() => root.render(<Harness />));
  await act(async () => {
    await actions.onReview(gen(), "held");
    await actions.onReview(gen(), "final");
    await actions.onReview(gen({ is_held: true }), "shared");
    await actions.onReview(gen({ is_final: true }), "unshared");
  });
  expect(api.setReviewState).not.toHaveBeenCalled(); expect(reload).not.toHaveBeenCalled();
  expect(flash).toHaveBeenCalledTimes(4);
});

it("selection arrow tooltips use short titles and include held transitions", () => {
  const onGradeStep = vi.fn();
  act(() => root.render(<LibrarySelectionActionBar selectedCount={1} selectedGenerations={[gen()]} projects={[]}
    onShare={noop} onGradeStep={onGradeStep} onDownload={noop} onResolveTransfer={noop} onResolveRetry={null}
    resolveRetryProjectName="" resolveTransferBusy={false} resolveTransferPendingCount={0}
    onCompare={noop} onAssign={noop} onDelete={noop} onRestore={noop} onPurge={noop} />));
  const buttons = host.querySelectorAll<HTMLButtonElement>(".sb-grade button");
  expect([...buttons].map((button) => button.title)).toEqual([
    "단계 내리기 (최종→공유, 공유·보류→일반)",
    "단계 올리기 (일반·보류→공유, 공유→최종)",
  ]);
  act(() => { buttons[0].click(); buttons[1].click(); });
  expect(onGradeStep.mock.calls).toEqual([["down"], ["up"]]);
});
