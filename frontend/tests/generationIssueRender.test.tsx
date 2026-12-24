import * as dialogs from "../src/lib/askConfirm";
import { preparedFixture } from "./preparedSubmissionFixture";
// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import { act, type ComponentProps, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GenerationCard } from "../src/components/GenerationCard";
import { InfoPopup } from "../src/components/InfoPopup";
import { HistoryBoardNode } from "../src/components/history/HistoryBoardNode";
import { GenerationCard as CanvasGenerationCard } from "../src/components/scene/cards/GenerationCard";
import { SceneVariantPopup } from "../src/components/scene/SceneVariantPopup";
import { generationIssueFor, generationStatusLabelFor } from "../src/lib/generationDisplay";
import { setLang } from "../src/lib/i18n";
import { useGenerationCardActions } from "../src/lib/useGenerationCardActions";
import { api } from "../src/api";
import type { Generation } from "../src/types";

vi.mock("../src/api", () => ({
  api: {
    estimateCost: vi.fn().mockResolvedValue({ credits: 1 }),
    generationMetrics: vi.fn().mockResolvedValue(null),
    comfySubscription: vi.fn().mockResolvedValue(null), // Comfy 생성물 정보 창은 견적 대신 구독을 묻는다
    thumbOrRaw: (path: string) => path,
    prepareRegenerate: vi.fn(),
    confirmGenerationNotSubmitted: vi.fn(),
  },
}));
vi.mock("../src/lib/modelCatalog", () => ({
  useModelDisplayName: () => (model: string | null) => model || "—",
  // CLI 카탈로그의 종류(type) 대역 — 목록 밖 모델은 undefined
  modelMediaType: (model: string | null) =>
    ({ nano_banana_pro: "image", kling_video_edit: "video", elevenlabs_v4: "audio" } as Record<string, string>)[model ?? ""],
}));
vi.mock("../src/lib/modelPolicy", () => ({ modelBlockMessage: () => null }));
// 캔버스 '생성 결과' 창은 라이브러리 격자를 쓴다 — 가상 스크롤은 전부 그리는 대역으로, 격자의 바깥 IO(마지막으로 본·바깥 끌기)는 끈다.
vi.mock("virtua", async () => {
  const { forwardRef } = await import("react");
  return { Virtualizer: forwardRef((props: { data: unknown[]; children: (row: unknown) => ReactNode }, _ref) => <>{props.data.map(props.children)}</>) };
});
vi.mock("../src/lib/useGenerationViewsSynced", () => ({ useGenerationViewsSynced: () => ({ card: {}, asset: {} }) }));
vi.mock("../src/lib/useOutsideDragSelect", () => ({ useOutsideDragSelect: () => {} }));

const GROUP_LIMIT = "CLI 실패: Error: You've reached your monthly workspace group credit limit. " +
  "Ask your workspace admin to increase the group limit or wait until it resets. " +
  "— cmd: generate create seedance_2_5 --prompt <프롬프트 29071자> --mode omni_reference";
const RECOVERY_ERROR = "HF 확인 필요 — 외부 제출 여부가 불명확하여 자동 재생성을 차단했습니다\n" +
  "제출 진단: " + GROUP_LIMIT;
const noop = () => {};
let root: Root;
let container: HTMLDivElement;

function generation(patch: Partial<Generation> = {}): Generation {
  return {
    id: "issue-fixture", worker_id: "test-worker", worker_name: null, prompt: "Synthetic test prompt",
    display_prompt: null, model: "seedance_2_5", params: {}, color: null,
    status: "running", execution_phase: "recovery_required", error: RECOVERY_ERROR,
    created_at: "2026-09-16 00:00:00", assets: [], references: [], tags: [], auto_tags: [],
    shared: false, parent_gen_id: null, is_source: false, source_name: null, comment: null,
    comment_count: 0, has_unread: false, local_only: false, creator_uid: null, creator_name: null,
    is_mine: true, workspace_scope: "personal", workspace_id: null, workspace_name: null,
    project_id: null, deleted: false, ...patch,
  };
}

function libraryProps(gen: Generation): ComponentProps<typeof GenerationCard> {
  return {
    gen, tab: "my", onSetSource: noop, onSetTags: noop, onOpenComments: noop,
    onRequestEdit: noop, onEditDone: noop, onRegenerate: noop, onPublish: noop, onUnpublish: noop,
    onFinalize: noop, onUnfinalize: noop, onImport: noop, onRestore: noop,
    onInfo: noop, onPreview: noop,
  };
}

function historyProps(gen: Generation): ComponentProps<typeof HistoryBoardNode> {
  return {
    generation: gen, x: 0, y: 0, width: 180, height: 180, isRoot: false, isSelected: false,
    onLine: false, offLine: false, fill: true, disabled: false, typeFilter: "all",
    sharedOnly: false, commentOnly: false, finalOnly: false, sConfirm: null,
    onSClick: noop, onSConfirmYes: noop, onSConfirmNo: noop,
    onPreview: noop, onInfo: noop, onRegenerate: noop,
  };
}

function canvasProps(gen: Generation): ComponentProps<typeof CanvasGenerationCard> {
  return {
    card: { id: "canvas-card", kind: "generation", genId: gen.id, x: 0, y: 0 },
    sel: false, g: gen, showNode: false, waiting: false, genMissing: false, width: 180, height: 180,
    fill: true, selectedOnly: false, laneDelta: () => 0, getNodePreview: () => noop,
    hist: {
      disabledIds: new Set(), typeFilter: "all", sharedOnly: false, commentOnly: false,
      finalOnly: false, sConfirm: null, onSClick: noop, onSConfirmYes: noop,
      onSConfirmNo: noop,
    },
    actions: {
      setCardMenu: noop, setCardBatch: noop, orchestrateGenerate: async () => {},
      showGenerateBar: false, onOutPortDown: noop, onResizeDown: noop,
    },
    tagEdit: {
      active: false, hasAutoTags: false, autoTagOptions: [], applyCardTags: noop,
      applyCardAutoTags: noop, close: noop,
    },
  };
}

function variantProps(gen: Generation): ComponentProps<typeof SceneVariantPopup> {
  return {
    card: { id: "result-card", kind: "generation", genId: gen.id, x: 0, y: 0 }, total: 1, sceneId: "scene",
    generations: [gen], dimIds: new Set(), disabledIds: new Set(), projects: [], autoTagOptions: [],
    view: { scale: 1, layout: "grid", groupByDate: false, fill: true },
    ui: {
      selectedIds: new Set(), setSelected: noop, resolveHighlightedIds: new Set(), scrollRequest: null,
      gripDragging: false, setGripDragging: noop,
    },
    gen: { onBulkTags: noop, onPublish: noop, onUnpublish: noop, onFinalize: noop, onUnfinalize: noop },
    actions: { setCardMenu: noop, setCardVariant: noop, pruneVariants: noop, latestCard: () => undefined },
  };
}

async function render(node: ReactNode) {
  await act(async () => {
    root.render(node);
    await Promise.resolve();
  });
}

function required<T extends HTMLElement = HTMLElement>(selector: string): T {
  const element = container.querySelector<T>(selector);
  expect(element, selector).not.toBeNull();
  return element!;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} }); // 결과 창의 격자가 열 수를 잰다
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("Unexpected network in isolated UI test"))));
  setLang("ko");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  setLang("ko");
  vi.unstubAllGlobals();
});

describe.each(["ko", "en"] as const)("생성 오류 실제 UI — %s", (lang) => {
  it.each(["grid", "list"] as const)("작업 공간·공유 카드 %s에서 실패·보류 원인을 동일하게 표시한다", async (layout) => {
    setLang(lang);
    for (const tab of ["my", "team"] as const) {
      for (const patch of [
        {},
        { status: "failed" as const, execution_phase: "failed" as const, error: GROUP_LIMIT },
      ]) {
        const g = generation(patch);
        const issue = generationIssueFor(g.status, g.error, g.execution_phase)!;
        expect(issue).not.toBeNull();
        await render(<GenerationCard {...libraryProps(g)} layout={layout} tab={tab} />);
        const tile = required(".thumb-placeholder");
        // 제출 확인 필요({} = recovery_required)는 확인 쪽지 — 둘째 줄이 원인 제목(Jay 2026-11-26)
        const shown = g.execution_phase === "recovery_required" ? required(".recovery-memo-sub").textContent : tile.textContent;
        expect(shown).toBe(issue.title);
        expect(tile.title).toContain(issue.action);
        expect(tile.textContent).not.toContain("HF 확인");
      }
    }
  });

  it("썸네일이 있는 실패 카드의 상태 배지도 원인을 표시한다", async () => {
    setLang(lang);
    const g = generation({ status: "failed", execution_phase: "failed", assets: [{
      id: "asset", generation_id: "issue-fixture", type: "image", file_path: "/fixture.png",
      thumbnail_path: "/fixture.png", source_url: null, cached: false,
    }] });
    await render(<GenerationCard {...libraryProps(g)} />);
    expect(required(".status-pill").textContent).toBe(generationIssueFor(g.status, g.error, g.execution_phase)?.title);
  });

  it("생성 정보는 원인·해결방법·접힌 전체 원문과 기존 복구 확인을 함께 표시한다", async () => {
    setLang(lang);
    const g = generation();
    const issue = generationIssueFor(g.status, g.error, g.execution_phase)!;
    const requeue = vi.fn().mockResolvedValue(false);
    await render(<InfoPopup target={{ kind: "generation", gen: g, x: 0, y: 0 }}
      onClose={noop} onPreview={noop} onRecoveryRequeue={requeue} />);
    const panel = required(".info-recovery");
    expect(panel.textContent).toContain(issue.title);
    expect(panel.textContent).toContain(issue.detail);
    expect(panel.textContent).toContain(issue.action);
    const original = required<HTMLDetailsElement>(".info-error-details");
    expect(original.open).toBe(false);
    expect(original.textContent).toContain(RECOVERY_ERROR);
    const button = required<HTMLButtonElement>(".info-recovery-btn");
    expect(button.textContent).toBe(lang === "ko" ? "미제출 확인 후 다시 실행" : "Confirm not submitted, then run again");
    expect(requeue).not.toHaveBeenCalled();
    expect(api.prepareRegenerate).not.toHaveBeenCalled();
  });

  it("캔버스·결과 묶음·히스토리도 동일 원인과 해결 안내를 표시한다", async () => {
    setLang(lang);
    for (const patch of [{}, { status: "failed" as const, execution_phase: "failed" as const }]) {
      const g = generation(patch);
      const issue = generationIssueFor(g.status, g.error, g.execution_phase)!;
      // 제출 확인 필요({})는 세 화면 모두 확인 쪽지 — 원인 제목은 둘째 줄(.recovery-memo-sub), 실패는 종전 글자
      const recovery = g.execution_phase === "recovery_required";
      const shownIn = (box: HTMLElement) => recovery ? box.querySelector(".recovery-memo-sub")?.textContent : box.textContent;
      await render(<CanvasGenerationCard {...canvasProps(g)} />);
      expect(shownIn(required(".scene-card-genbody"))).toBe(issue.title);
      expect(required(".scene-card-genbody").title).toContain(issue.action);
      expect(container.querySelector(".scene-genloading-logo")).toBeNull();
      await render(<SceneVariantPopup {...variantProps(g)} />);
      const result = required(".scene-varwin .thumb-placeholder");
      expect(shownIn(result)).toBe(issue.title);
      expect(result.title).toContain(issue.action);
      await render(<HistoryBoardNode {...historyProps(g)} />);
      expect(shownIn(required(".linb-ph"))).toBe(issue.title);
      expect(required(".linb-ph").title).toContain(issue.action);
    }
  });
});

// 2026-10-12(조작 점검 10회차, Codex 검토): 늦게 끝난 '다시 실행'이 그사이 열린 다른 카드의 정보 창을 닫았다 — 창은 App 에 하나뿐이라
//  옛 요청의 onClose 도 지금 떠 있는 창을 닫는다.
it("늦게 끝난 다시 실행은 그사이 다른 카드를 보이는 정보 창을 닫지 않는다 — 같은 카드를 보이고 있을 때만 닫는다", async () => {
  const finish: Array<(ok: boolean) => void> = [];
  const requeue = vi.fn(() => new Promise<boolean>((done) => { finish.push(done); }));
  const onClose = vi.fn();
  const popup = (g: Generation) => (
    <InfoPopup target={{ kind: "generation", gen: g, x: 0, y: 0 }} onClose={onClose} onPreview={noop} onRecoveryRequeue={requeue} />
  );
  await render(popup(generation()));
  await act(async () => { required<HTMLButtonElement>(".info-recovery-btn").click(); });
  await render(popup(generation({ id: "other-card" }))); // 대상만 갈아 끼웠다(창은 떠 있다)
  await act(async () => { finish[0](true); });
  expect(onClose).not.toHaveBeenCalled();

  await act(async () => { required<HTMLButtonElement>(".info-recovery-btn").click(); }); // 이번에는 그 카드를 그대로 보고 있다
  await act(async () => { finish[1](true); });
  expect(onClose).toHaveBeenCalledTimes(1);

  // 창을 닫았다가 다른 카드로 새로 연 경우(옛 창은 내려갔다)도 같다
  await act(async () => { required<HTMLButtonElement>(".info-recovery-btn").click(); });
  await render(null);
  await render(popup(generation({ id: "third-card" })));
  await act(async () => { finish[2](true); });
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("실패와 recovery_required가 겹쳐도 같은 원인을 두 번 표시하지 않는다", async () => {
  const g = generation({ status: "failed" });
  await render(<InfoPopup target={{ kind: "generation", gen: g, x: 0, y: 0 }} onClose={noop} onPreview={noop} />);
  expect(container.querySelectorAll(".info-recovery")).toHaveLength(1);
  expect(container.querySelector(".info-error")).toBeNull();
});

it("잔액 부족은 그룹 한도와 다른 카드·정보 제목을 표시한다", async () => {
  const g = generation({ status: "failed", execution_phase: "failed", error: "CLI 실패: Error: Insufficient credits" });
  await render(<GenerationCard {...libraryProps(g)} />);
  expect(required(".thumb-placeholder").textContent).toBe("크레딧 부족");
  await render(<InfoPopup target={{ kind: "generation", gen: g, x: 0, y: 0 }} onClose={noop} onPreview={noop} />);
  expect(required(".info-error-label").textContent).toContain("크레딧 부족");
  expect(required<HTMLDetailsElement>(".info-error-details").open).toBe(false);
  expect(required(".info-error-details").textContent).toContain(g.error);
});

it("이유가 불명확한 기존 보류도 중립 제출 확인 안내와 원문을 보존한다", async () => {
  const g = generation({ error: "HF 확인 필요 — 외부 제출 여부 불명확" });
  await render(<GenerationCard {...libraryProps(g)} />);
  expect(required(".recovery-memo-title").textContent).toBe("제출 여부 미확인");
  expect(required(".recovery-memo-sub").textContent).toBe("자동 재실행 안 함");
  await render(<InfoPopup target={{ kind: "generation", gen: g, x: 0, y: 0 }} onClose={noop} onPreview={noop} />);
  expect(required(".info-recovery-label").textContent).toContain("제출 확인 필요");
  expect(required(".info-error-details").textContent).toContain(g.error);
});

it.each(["ko", "en"] as const)("%s 미분류 실패도 원인을 지어내지 않고 접힌 원문을 제공한다", async (lang) => {
  setLang(lang);
  const g = generation({ status: "failed", execution_phase: "failed", error: "Unexpected external condition" });
  await render(<InfoPopup target={{ kind: "generation", gen: g, x: 0, y: 0 }} onClose={noop} onPreview={noop} />);
  expect(required(".info-error-label").textContent).toContain(lang === "ko" ? "실패 사유" : "Failure reason");
  expect(required<HTMLDetailsElement>(".info-error-details").open).toBe(false);
  expect(required(".info-error-details").textContent).toContain(g.error);
});

// 2026-10-28 Jay: CLI 는 접수 뒤 실패의 사유를 주지 않는다(힉스필드 웹에만 있음) — 빈 사유면 웹에서 그 종류의 히스토리로 안내한다.
it.each(["ko", "en"] as const)("%s 사유를 받지 못한 힉스필드 실패는 종류별 웹 히스토리 링크로 안내한다", async (lang) => {
  setLang(lang);
  const popup = (patch: Partial<Generation>) => (
    <InfoPopup target={{ kind: "generation", gen: generation({ status: "failed", execution_phase: "failed", error: null, ...patch }), x: 0, y: 0 }}
      onClose={noop} onPreview={noop} />
  );
  for (const [model, url, label] of [
    ["nano_banana_pro", "https://higgsfield.ai/ai/image", lang === "ko" ? "이미지 히스토리" : "Image history"],
    ["kling_video_edit", "https://higgsfield.ai/ai/video", lang === "ko" ? "비디오 히스토리" : "Video history"],
    ["elevenlabs_v4", "https://higgsfield.ai/audio", lang === "ko" ? "오디오 히스토리" : "Audio history"],
    ["seedance_2_5", "https://higgsfield.ai/asset", lang === "ko" ? "힉스필드 웹 [에셋]" : "Higgsfield web [Assets]"], // 카탈로그 밖
  ]) {
    await render(popup({ model }));
    const link = required<HTMLAnchorElement>(".info-error .info-error-link");
    expect(link.href, model).toBe(url);
    expect(link.target).toBe("_blank");
    expect(link.rel).toContain("noopener");
    expect(link.textContent, model).toContain(label);
  }
  for (const patch of [{ model: "comfy" }, { error: "Unexpected external condition" }, { status: "nsfw" as const }]) {
    await render(popup(patch));
    expect(container.querySelector(".info-error-link"), JSON.stringify(patch)).toBeNull();
  }
});

it("정상 완료·취소·재시도 중 카드는 예전 크레딧 오류로 덮어쓰지 않는다", async () => {
  for (const patch of [
    { status: "done" as const, execution_phase: "done" as const },
    { status: "failed" as const, execution_phase: "canceled" as const },
    { status: "pending" as const, execution_phase: "pending" as const },
    { status: "running" as const, execution_phase: "tracking" as const },
    { status: "nsfw" as const, execution_phase: "failed" as const },
  ]) {
    const g = generation(patch);
    expect(generationIssueFor(g.status, g.error, g.execution_phase)).toBeNull();
    await render(<GenerationCard {...libraryProps(g)} />);
    expect(required(".thumb-placeholder").textContent).toBe(generationStatusLabelFor(g.status, g.error, g.execution_phase));
    expect(required(".thumb-placeholder").textContent).not.toContain("크레딧");
  }
});

it("메모된 히스토리 카드와 정보창도 언어 변경 즉시 원인 안내를 갱신한다", async () => {
  const g = generation();
  await render(<><HistoryBoardNode {...historyProps(g)} />
    <InfoPopup target={{ kind: "generation", gen: g, x: 0, y: 0 }} onClose={noop} onPreview={noop} /></>);
  expect(required(".linb-ph").textContent).toContain("크레딧");
  act(() => setLang("en"));
  const issue = generationIssueFor(g.status, g.error, g.execution_phase)!;
  expect(required(".linb-ph .recovery-memo-sub").textContent).toBe(issue.title);
  expect(required(".linb-ph .recovery-memo-title").textContent).toBe("Submission unconfirmed");
  expect(required(".info-recovery-label").textContent).toContain(issue.title);
  expect(required(".info-error-details > summary").textContent).toBe("Original error");
});

it("원인을 표시해도 recovery_required 재생성은 차단하고 추가 제출하지 않는다", async () => {
  const flash = vi.fn();
  let actions: ReturnType<typeof useGenerationCardActions>;
  function Host() {
    actions = useGenerationCardActions({
      armedAutoTags: new Set(), bumpBoard: noop, flash,
      canFinalize: () => true,
      navTab: noop, reload: async () => {}, workspace: { scope: "personal", id: null, name: null },
    });
    return null;
  }
  await render(<Host />);
  const g = generation();
  expect(await actions!.onRegenerate(g)).toBeNull();
  expect(flash).toHaveBeenCalledWith(expect.stringContaining(generationIssueFor(g.status, g.error, g.execution_phase)!.title));
  expect(api.prepareRegenerate).not.toHaveBeenCalled();
  expect(api.confirmGenerationNotSubmitted).not.toHaveBeenCalled();
});

it.each(["ko", "en"] as const)("%s 재실행 동의에는 원인과 과금 주의를 보존하고 취소하면 요청하지 않는다", async (lang) => {
  setLang(lang);
  let actions: ReturnType<typeof useGenerationCardActions>;
  function Host() {
    actions = useGenerationCardActions({
      armedAutoTags: new Set(), bumpBoard: noop, flash: noop,
      canFinalize: () => true,
      navTab: noop, reload: async () => {}, workspace: { scope: "personal", id: null, name: null },
    });
    return null;
  }
  const confirm = vi.spyOn(dialogs, "askConfirm").mockResolvedValue(false);
  try {
    await render(<Host />);
    const g = generation();
    const issue = generationIssueFor(g.status, g.error, g.execution_phase)!;
    expect(await actions!.onRecoveryRequeue(g)).toBe(false);
    const message = confirm.mock.calls[0][0];
    expect(message).toContain(issue.title);
    expect(message).toContain(issue.action);
    expect(message).toContain(lang === "ko" ? "크레딧이 사용될 수 있습니다" : "may use credits");
    expect(api.confirmGenerationNotSubmitted).not.toHaveBeenCalled();
    expect(api.prepareRegenerate).not.toHaveBeenCalled();
  } finally {
    confirm.mockRestore();
  }
});

it("자동 조사 no_match 뒤에도 원인 해결과 수동 제출 확인 안내는 유지한다", async () => {
  const g = generation({ recovery_probe_status: "no_match" });
  const requeue = vi.fn();
  await render(<InfoPopup target={{ kind: "generation", gen: g, x: 0, y: 0 }}
    onClose={noop} onPreview={noop} onRecoveryRequeue={requeue} />);
  const panel = required(".info-recovery");
  expect(panel.textContent).toContain(generationIssueFor(g.status, g.error, g.execution_phase)!.action);
  expect(panel.textContent).toContain("자동 재실행 안 함 · 제출 확인 필요");
  expect(required(".info-recovery-btn").textContent).toBe("다시 실행");
  expect(requeue).not.toHaveBeenCalled();
});

it("자동 확인 불가(unreachable)는 관측 사실과 정리 방법만 보이고 다시 실행 단추가 없다", async () => {
  const g = generation({ recovery_probe_status: "unreachable" });
  const requeue = vi.fn();
  await render(<InfoPopup target={{ kind: "generation", gen: g, x: 0, y: 0 }}
    onClose={noop} onPreview={noop} onRecoveryRequeue={requeue} />);
  const panel = required(".info-recovery");
  expect(panel.textContent).toContain("현재 최신 100건 조회 범위가 제출 확인 구간을 포함하지 않아 자동으로 확인할 수 없습니다");
  expect(panel.textContent).toContain("필요 없으면 이 카드를 지우세요");
  expect(panel.textContent).toContain("자동 재실행 안 함 · 제출 확인 필요");
  expect(container.querySelector(".info-recovery-btn")).toBeNull();
  expect(requeue).not.toHaveBeenCalled();
});

// Jay 2026-11-26 "실제 생성이랑 헷갈린다" → 시안 A(확인 쪽지). 판별은 정보창과 같은 execution_phase 기준.
describe("제출 확인 필요 카드 = 확인 쪽지", () => {
  const unclassified = "HF 확인 필요 — 외부 제출 여부 불명확";

  it("생성 중 로고·맥동 없이 쪽지를 그리고, 진짜 생성 중 카드는 로고 그대로다", async () => {
    await render(<GenerationCard {...libraryProps(generation({ error: unclassified }))} />);
    expect(required(".thumb-placeholder").classList).toContain("recovery");
    expect(container.querySelector(".gen-comfy-logo")).toBeNull();
    expect(required(".recovery-memo-q").textContent).toBe("?");
    expect(container.querySelector(".recovery-memo-note")).toBeNull(); // 결론 없음 = 줄 없음('자동 확인 중'은 보장 못 함)
    await render(<GenerationCard {...libraryProps(generation({ execution_phase: "tracking", error: null }))} />);
    expect(container.querySelector(".gen-comfy-logo")).not.toBeNull();
    expect(container.querySelector(".recovery-memo")).toBeNull();
  });

  it.each([
    ["no_match", "외부 작업 못 찾음 · 직접 확인", ""],
    ["multiple", "후보 여러 개 · Higgsfield 에서 확인", "tone-info"],
    ["unreachable", "자동 확인 불가 · 필요 없으면 지우기", "tone-warn"],
    ["unique", "작업 후보 발견 · 연결 확인 필요", "tone-info"],
  ] as const)("조사 결론 %s 는 '%s' 한 줄", async (probe, note, tone) => {
    await render(<GenerationCard {...libraryProps(generation({ error: unclassified, recovery_probe_status: probe }))} />);
    const line = required(".recovery-memo-note");
    expect(line.textContent).toBe(note);
    if (tone) expect(line.classList).toContain(tone);
    expect(container.textContent).not.toContain("고르기"); // 정보창에 후보 고르기 기능이 없다(Codex)
  });

  it("그림이 있는 복구 카드는 그림을 가리지 않고 배지가 쪽지 제목·결론을 말한다(Codex 묶음 검토 B-1)", async () => {
    const image = [{ id: "a", generation_id: "issue-fixture", type: "image" as const, file_path: "/fixture.png", thumbnail_path: "/fixture.png", source_url: null, cached: false }];
    for (const status of ["running", "failed"] as const) {
      await render(<GenerationCard {...libraryProps(generation({ status, error: unclassified, recovery_probe_status: "unreachable", assets: image }))} />);
      const pill = required(".status-pill");
      expect(pill.classList).toContain("recovery");
      expect(pill.textContent).toBe("제출 여부 미확인자동 확인 불가 · 필요 없으면 지우기");
      expect(required(".status-pill-note").textContent).toBe("자동 확인 불가 · 필요 없으면 지우기");
      expect(container.querySelector(".recovery-memo")).toBeNull(); // 그림 자리는 그대로
      expect(container.querySelector(".card.st-failed")).toBeNull();
    }
  });

  it("CSS — 쪽지·복구 배지 규칙은 같은 명시도의 실패 빨강 규칙보다 뒤에 있다(앞이면 실패로 끝난 복구가 빨갛게 — Codex 재확인)", () => {
    const css = readFileSync(new NodeURL("../src/styles/generations.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const at = (rule: string) => { const i = css.indexOf(rule); expect(i, rule).toBeGreaterThanOrEqual(0); return i; };
    expect(at(".status-pill.recovery {")).toBeGreaterThan(at(".status-pill.status-failed,"));
    expect(at(".thumb-placeholder.recovery {")).toBeGreaterThan(at(".thumb-placeholder.status-nsfw::before"));
  });

  it("실패로 끝난 복구 카드도 빨간 ⚠·빨간 틀이 아니라 쪽지다 — 그냥 실패는 종전대로", async () => {
    await render(<GenerationCard {...libraryProps(generation({ status: "failed", error: unclassified }))} />);
    expect(required(".thumb-placeholder").classList).toContain("recovery");
    expect(container.querySelector(".card.st-failed")).toBeNull();
    await render(<GenerationCard {...libraryProps(generation({ status: "failed", execution_phase: "failed", error: unclassified }))} />);
    expect(required(".thumb-placeholder").classList).not.toContain("recovery");
    expect(container.querySelector(".card.st-failed")).not.toBeNull();
  });

  // Jay 2026-11-26 "휴지통 카드도 '생성 중' 안 보이게" — 휴지통 값은 지울 때의 사진(execution_phase 없음, 상태 갱신 안 함)
  it("휴지통 카드(지운 running·pending)는 생성 중 로고·글자 없이 '완료 전에 지움' — 지우지 않은 생성 중은 그대로", async () => {
    for (const status of ["running", "pending"] as const) {
      await render(<GenerationCard {...libraryProps(generation({ status, execution_phase: null, error: unclassified, deleted: true }))} />);
      const tile = required(".thumb-placeholder");
      expect(tile.classList).toContain("stopped");
      expect(container.querySelector(".gen-comfy-logo")).toBeNull();
      expect(tile.textContent).toBe("완료 전에 지움");
      expect(tile.title).toBe("생성이 끝나기 전에 지운 카드입니다. 휴지통에서는 진행 상태를 확인하지 않습니다.");
    }
    const image = [{ id: "a", generation_id: "issue-fixture", type: "image" as const, file_path: "/fixture.png", thumbnail_path: "/fixture.png", source_url: null, cached: false }];
    await render(<GenerationCard {...libraryProps(generation({ execution_phase: null, deleted: true, assets: image }))} />);
    expect(required(".status-pill").textContent).toBe("완료 전에 지움");
    // 단계가 오는 지운 카드(메인 soft delete)는 확인 쪽지가 먼저 · 지우지 않은 생성 중은 로고
    await render(<GenerationCard {...libraryProps(generation({ error: unclassified, deleted: true }))} />);
    expect(container.querySelector(".recovery-memo")).not.toBeNull();
    await render(<GenerationCard {...libraryProps(generation({ execution_phase: "tracking", error: null, deleted: false }))} />);
    expect(container.querySelector(".gen-comfy-logo")).not.toBeNull();
    expect(container.querySelector(".thumb-stopped")).toBeNull();
  });

  it("캔버스 노드 — Hide failed 는 실패로 끝난 복구 카드만 흐린다(뜻 그대로)", async () => {
    const canvas = (g: Generation) => {
      const props = canvasProps(g);
      return <CanvasGenerationCard {...props} hist={{ ...props.hist, hideFailed: true }} />;
    };
    await render(canvas(generation({ error: unclassified })));
    expect(required(".scene-genrecovery").classList).not.toContain("dimmed");
    await render(canvas(generation({ status: "failed", error: unclassified })));
    expect(required(".scene-genrecovery").classList).toContain("dimmed");
    expect(container.querySelector(".scene-genfail")).toBeNull();
  });
});

// 19회차(조작 규칙 46): 정보 창은 다른 카드를 열어도 그대로 떠서 대상만 바뀐다. 앞 카드의 크레딧·생성 시간을 걷는 일이 '그린 뒤'로 밀려,
//  새 카드의 정보 아래 앞 카드의 값이 한 박자 그려졌다.
it("정보 창 — 다른 생성물로 바뀐 그 박자에 앞 생성물의 크레딧·생성 시간이 남아 있지 않다", async () => {
  vi.mocked(api.generationMetrics).mockResolvedValueOnce({ est_credits: null, real_credits: 12, credit_source: null, elapsed_seconds: 95 } as never)
    .mockReturnValueOnce(new Promise(() => {}) as never); // 둘째 생성물의 값은 아직 오지 않았다
  const popup = (id: string) => <InfoPopup target={{ kind: "generation", gen: generation({ id, status: "done", execution_phase: "done", error: null }), x: 0, y: 0 }} onClose={noop} onPreview={noop} />;
  const rows = () => [...container.querySelectorAll(".info-row")].map((row) => row.textContent).filter((text) => /크레딧\(실제\)|생성 시간/.test(text ?? ""));
  await render(popup("first"));
  await act(async () => {});
  expect(rows()).toHaveLength(2);
  let painted: (string | null)[] = ["?"];
  act(() => {
    flushSync(() => root.render(popup("second")));
    painted = rows(); // 이 박자에 화면에 있는 것
  });
  expect(painted).toEqual([]);
});

it("취소된 생성물은 예전 오류를 실패 사유로 다시 보여주지 않는다", async () => {
  const g = generation({ status: "failed", execution_phase: "canceled" });
  await render(<InfoPopup target={{ kind: "generation", gen: g, x: 0, y: 0 }} onClose={noop} onPreview={noop} />);
  expect(container.querySelector(".info-error")).toBeNull();
  expect(container.querySelector(".info-recovery")).toBeNull();
});

it("완료 응답에 옛 복구 단계가 남아도 재실행 확인 패널을 표시하지 않는다", async () => {
  const g = generation({ status: "done" });
  await render(<InfoPopup target={{ kind: "generation", gen: g, x: 0, y: 0 }} onClose={noop} onPreview={noop} />);
  expect(container.querySelector(".info-error")).toBeNull();
  expect(container.querySelector(".info-recovery")).toBeNull();
});

it("보류 배지는 히스토리·캔버스·변형 팝업에서 빨강 S로 표시한다", async () => {
  const g = generation({ shared: true, is_held: true, status: "done", execution_phase: "done", error: null });
  await render(<HistoryBoardNode {...historyProps(g)} />);
  expect(required(".linb-sf.held").textContent).toBe("S");
  await render(<CanvasGenerationCard {...canvasProps(g)} showNode />);
  expect(required(".linb-sf.held").textContent).toBe("S");
  await render(<SceneVariantPopup {...variantProps(g)} />);
  expect(required(".scene-varwin .card-sf.held").textContent).toBe("S");
});

it.each(["nsfw", "failed"] as const)("%s 종료의 phase가 done이어도 원래 사유를 숨기지 않는다", async (status) => {
  const g = generation({ status, execution_phase: "done", error: "Provider rejected the content" });
  await render(<InfoPopup target={{ kind: "generation", gen: g, x: 0, y: 0 }} onClose={noop} onPreview={noop} />);
  expect(required(".info-error").textContent).toContain(g.error);
  expect(container.querySelector(".info-recovery")).toBeNull();
});

vi.mock("../src/features/generation/api", async (original) => ({
  ...await original<typeof import("../src/features/generation/api")>(),
  prepareCreateSubmission: (...args: Parameters<typeof import("../src/features/generation/api").prepareCreateSubmission>) => preparedFixture(api.prepareCreate(args[0], args[1], args[2]), args[1], args[2], args[3]),
  prepareRegenerateSubmission: (...args: Parameters<typeof import("../src/features/generation/api").prepareRegenerateSubmission>) => preparedFixture(api.prepareRegenerate(args[0], args[1], args[2], args[3]), args[2], args[3], args[4]),
}));
