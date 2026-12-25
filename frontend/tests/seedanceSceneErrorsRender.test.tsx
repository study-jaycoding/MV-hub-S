// @vitest-environment jsdom
import { act, useCallback, useMemo, useRef, useState, type ComponentProps, type ReactNode, type SetStateAction } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Scene, SceneCard } from "../src/lib/scenes";
import type { Generation } from "../src/types";
import type { SceneBoard } from "../src/components/scene/SceneBoard";
import { button, click, createRenderRoot, deferred, installPromptBoundaryMocks, installPromptStyles, required, settle } from "./seedanceRenderHarness";

// 실물: App → generateCards/submitGenJobs → sceneGenerationInputs/spotlightSubmit/
// executeSceneGenerationBatch, SpotlightPrompt의 setError/onErrorChange, App의 sl-error-float,
// usePromptDock(Ctrl+K), 캔버스 생성 연결/실패 표식 정리 함수.
// 가짜: SceneBoard의 조작 UI(아래 버튼만), 주변 화면, 로그인/정책/조회·제출 API,
// 씬 저장소와 라이브러리 목록 IO. App의 제출·오류 로직은 시험 안에 복사하지 않는다.
let view: ReturnType<typeof createRenderRoot>;
let boundary: ReturnType<typeof installPromptBoundaryMocks>;
let scene: Scene;
let style: HTMLStyleElement;
let sceneRun: Promise<void> | undefined;
// 씬 저장이 실패하는 상황(저장소 꽉 참)을 흉내 낸다 — App 의 생성 준비 가드가 실제로 막는지 본다.
let sceneSaveFails = false;
// 화면 값에는 들어갔는데 저장소 확정이 실패하는 상황(쓰기는 두 박자다 — 화면 먼저, 확정은 뒤따른다).
let sceneConfirmFails = false;
// 캔버스 재생성(12회차) — 가짜 보드의 단추가 App 이 준 onRegenerate 를 이 생성물로 부른다. 씬에 쓴 횟수로 pending 연결을 만들었는지 본다.
let regenRuns: Promise<unknown>[] = [];
let sceneWrites = 0;
const regenTarget = { id: "made-gen", prompt: "만든 것", model: "seedance_2_5", status: "done", assets: [], tags: [] } as unknown as Generation;
// 로그아웃(14회차) — 가짜 머리줄의 단추가 App 이 준 onLogout 을 부른다. 가짜 로그인 훅의 logout 이 logoutResult 를 돌려주고,
//  목록에 쓴 값(setGens)을 모아 '비웠는가'를 본다.
let logoutResult = true;
let logoutRun: Promise<unknown> | undefined;
let gensWrites: unknown[] = [];
let listFilters: { tab: string };
let draftSelected = false;
let selectedCardId: string;
let selectedSceneId: string;
let draftRun: Promise<void> | undefined;
const draftTarget = { ...regenTarget, job_id: "synthetic-draft", is_mine: true, params: { draft: true } } as Generation;
const noop = () => {};
const reload = vi.fn(async () => {});

function fixtureScene(): Scene {
  const card = (id: string, extra: Partial<SceneCard>): SceneCard => ({ id, kind: "generation", x: 0, y: 0, ...extra });
  return {
    id: "seedance-errors", name: "Seedance 오류 시험", created_at: 0,
    cards: [
      card("edit", { prompt: "고칠 영상 누락" }),
      card("extension", { prompt: "이어붙일 영상 누락" }),
      card("valid", { prompt: "정상 텍스트 영상" }),
      card("made", { genId: "made-gen", genIds: ["made-gen"] }), // 이미 결과가 있는 카드 — 재생성 시험용(일괄 생성에는 넣지 않는다)
      ...["video_edit", "video_extension", "t2v"].map((mode, index) => card(`model-${index}`, {
        kind: "model", modelCfg: { model: "seedance_2_5", type: "video", params: { mode, duration: 5, aspect_ratio: "auto" } },
      })),
    ],
    edges: ["edit", "extension", "valid"].map((to, index) => ({ id: `edge-${index}`, from: `model-${index}`, to, role: "model" })),
  };
}

function installAppBoundaries() {
  // 주변 화면은 렌더 비용/관계없는 API만 제거. 아래 SceneBoard 버튼은 App이 전달한 실제 콜백을 호출한다.
  for (const [path, names] of [
    ["../src/components/FilterSidebar", ["FilterSidebar"]],
    ["../src/components/sidebar/CanvasFolderSidebar", ["CanvasFolderSidebar"]],
    ["../src/components/LibraryToolbar", ["LibraryToolbar"]],
    ["../src/components/ThumbnailGrid", ["ThumbnailGrid"]],
    ["../src/components/scene/SceneBar", ["SceneBar"]],
    ["../src/components/app/SelectionActionBar", ["BoardSelectionActionBar", "LibrarySelectionActionBar"]],
    ["../src/components/edit/PartialEditHost", ["PartialEditHost"]],
  ] as const) {
    vi.doMock(path, () => Object.fromEntries(names.map((name) => [name, () => null])));
  }
  vi.doMock("../src/components/app/SelectionActionBar", () => ({
    LibrarySelectionActionBar: () => null,
    BoardSelectionActionBar: ({ onFinishDraft, upscaleTarget }: {
      onFinishDraft?: (generation: Generation, resolution: "1080p" | "4k") => Promise<void>;
      upscaleTarget?: (g: Generation) => { cardId: string } | undefined;
    }) => draftSelected ? (
      <button data-upscale={upscaleTarget?.(draftTarget)?.cardId}
        onClick={() => { draftRun = Promise.resolve(onFinishDraft?.(draftTarget, "1080p")); }}>시험 Draft 완료</button>
    ) : null,
  }));
  vi.doMock("../src/components/app/AppOverlays", () => ({
    AppOverlays: ({ toast }: { toast: ReactNode }) => <div role="status">{toast}</div>,
  }));
  vi.doMock("../src/components/scene/SceneBoard", () => ({
    SceneBoard: ({ onRenderCards, onRegenerate }: Pick<ComponentProps<typeof SceneBoard>, "onRenderCards" | "onRegenerate">) => (
      <>
        <button onClick={() => {
          if (!onRenderCards) throw new Error("App이 일괄 생성 콜백을 연결하지 않았습니다.");
          sceneRun = Promise.resolve(onRenderCards(["edit", "extension", "valid"], 2));
        }}>
          시험 씬 일괄 생성
        </button>
        <button onClick={() => {
          if (!onRegenerate) throw new Error("App이 재생성 콜백을 연결하지 않았습니다.");
          regenRuns.push(Promise.resolve(onRegenerate(regenTarget, { sceneId: selectedSceneId, cardId: selectedCardId })));
        }}>
          시험 씬 재생성
        </button>
      </>
    ),
  }));
  vi.doMock("../src/components/TopBar", () => ({
    TopBar: ({ onLogout }: { onLogout?: () => void }) => (
      <button onClick={() => { logoutRun = Promise.resolve(onLogout?.()); }}>시험 로그아웃</button>
    ),
  }));
  vi.doMock("../src/lib/useHubAuth", () => ({
    useHubAuth: () => ({
      authPending: false, authReady: true, authConfig: { auth_enabled: true },
      account: { email: "fixture@example.invalid" }, hubAccount: null,
      finalizeProjects: new Set<string>(), sharedSrv: null, logout: async () => logoutResult, setAccount: noop,
    }),
  }));
  // WebSocket/백그라운드 폴링은 이 시험 대상이 아니다.
  for (const name of ["useGenerationProgress", "useGenerationAutoRefresh", "useCommentBadgePoll", "useSceneCompletionWatcher"]) {
    vi.doMock(`../src/lib/${name}`, () => ({ [name]: noop }));
  }
  vi.doMock("../src/lib/useWorkspaceFilterOptions", () => ({
    useWorkspaceFilterOptions: () => ({ options: [], loading: false, failed: false, reload: noop }),
  }));
  vi.doMock("../src/lib/scenes", async () => ({
    ...await vi.importActual<typeof import("../src/lib/scenes")>("../src/lib/scenes"),
    listScenes: () => [scene],
    // 이 시험의 씬 저장소는 가짜다 — 확정본은 화면 값과 같고, 확정 실패는 sceneConfirmFails 로 만든다.
    listPersistedScenes: () => (sceneConfirmFails ? [fixtureScene()] : [scene]),
    confirmSceneWrite: <T,>(run: () => T) => ({ value: run(), confirmed: Promise.resolve(!sceneConfirmFails) }),
  }));
  vi.doMock("../src/lib/useSceneCoordination", async () => {
    const { createCanvasDocumentPort } = await import("../src/features/canvas/api");
    return {
    useRelinkOnWorkspaceChange: noop,
    useSceneCoordination: () => {
      const [, bump] = useState(0);
      const sceneActionRef = useRef(null);
      // 반환 = 저장됐나. 실제 구현과 같은 계약이어야 한다 — 호출부(생성 준비)가 이 값을 보고 제출을
      // 멈추므로, undefined 를 돌려주면 "저장 실패" 로 읽혀 요청이 아예 안 나간다.
      const patchSceneById = useCallback((_id: string, patch: Partial<Scene>) => {
        if (sceneSaveFails) return false; // 저장소가 거부 — 편집이 남지 않았다
        sceneWrites += 1;
        scene = { ...scene, ...patch };
        bump((value) => value + 1);
        return true;
      }, []);
      return {
        scenes: [scene], activeSceneId: scene.id, activeScene: scene,
        sceneBinding: null, setSceneBinding: noop, sceneSelGens: draftSelected ? [draftTarget] : [], setSceneSelGens: noop,
        sceneSelTarget: draftSelected ? { sceneId: selectedSceneId, cardId: selectedCardId } : undefined,
        sceneActionRef, flushScenePending: noop, flushBeforeSceneLeave: noop, canvasDocument: useMemo(() => createCanvasDocumentPort({ flushPending: noop, write: patchSceneById }), [patchSceneById]),
        selectScene: () => true, addScene: noop, importSceneSnapshot: noop, renameScene: noop,
        removeSceneById: noop, reorderScenes: noop, setSceneWorkspace: noop,
        backupOnly: 0, importBackupScenes: noop,
      };
    },
    };
  });
  vi.doMock("../src/lib/useGenerationLibraryData", () => ({
    useGenerationLibraryData: () => {
      const [gens, writeGens] = useState<Generation[]>([]);
      const setGens = useCallback((next: SetStateAction<Generation[]>) => { gensWrites.push(next); writeGens(next); }, []);
      const [facets, setFacets] = useState({ tags: [], auto_tags: [], models: [] });
      const gensRef = useRef(gens);
      gensRef.current = gens;
      const filtersRef = useRef({ tab: "compose" });
      listFilters = filtersRef.current;
      const projectsLoadedRef = useRef(true);
      return {
        gens, setGens, gensRef, facets, setFacets, filtersRef, projectsLoadedRef,
        projects: [], stats: { has_unread: false, failed_count: 0, unread_count: 0 },
        loading: false, loadingMore: false, hasMore: false, loadError: null,
        archivedCount: 0, unassignedCount: 0, loadMore: noop, beginComposeList: noop,
        reload, reloadIfStale: reload,
      };
    },
  }));
}

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  localStorage.setItem("ch.lib.filtersV2", JSON.stringify({ tab: "compose", __v: "2" }));
  localStorage.setItem("ch.workspaceContext", JSON.stringify({ scope: "personal", id: null, name: null }));
  boundary = installPromptBoundaryMocks();
  scene = fixtureScene();
  sceneSaveFails = false;
  sceneConfirmFails = false;
  sceneRun = undefined;
  regenRuns = [];
  sceneWrites = 0;
  logoutResult = true;
  logoutRun = undefined;
  gensWrites = [];
  draftSelected = false;
  selectedCardId = "made";
  selectedSceneId = scene.id;
  draftRun = undefined;
  reload.mockClear();
  installAppBoundaries();
  style = installPromptStyles();
  view = createRenderRoot();
});

afterEach(() => {
  view?.dispose();
  style?.remove();
  sessionStorage.clear();
  vi.doUnmock("../src/lib/useDraftRequests");
  vi.unstubAllGlobals();
  expect(boundary.fetch).not.toHaveBeenCalled();
});

describe("App: 프롬프트 숨김 상태에서 씬의 부분 성공과 카드별 오류", () => {
  // ↻ 는 확인 창으로 묻는다(Jay 2026-12-25). 앞 요청이 나가 있으면 창이 뜨지 않는다.
  const pressRegenerate = (asks = true) => {
    click(button(view.container, "시험 씬 재생성"));
    const accept = document.querySelector<HTMLButtonElement>(".host-exit-confirm .accent");
    expect(!!accept).toBe(asks);
    if (accept) click(accept);
  };
  const regenerate = async () => {
    pressRegenerate();
    await act(async () => { await Promise.all(regenRuns); });
    await settle();
  };
  it("copy_B_regenerate_draft_upscale", async () => {
    draftSelected = true;
    selectedCardId = "copy";
    scene.cards.push({ ...scene.cards.find(c => c.id === "made")!, id: "copy" });
    const prepare = vi.fn((_id, _body, _ws, link) => async () => ({ ...regenTarget, id: link.generation_id }));
    Object.assign(boundary.api, { prepareRegenerate: prepare });
    const { default: App } = await import("../src/App");
    act(() => view.root.render(<App />)); await settle();
    const finish = button(view.container, "시험 Draft 완료");
    expect.soft(finish.getAttribute("data-upscale")).toBe("copy");
    click(finish);
    await act(async () => { await draftRun; });
    await regenerate();
    expect(prepare.mock.calls.map(call => call[3].card_id)).toEqual(["copy", "copy"]);
    expect(scene.cards.find(c => c.id === "made")!.genIds).toEqual(["made-gen"]);
    expect(scene.cards.find(c => c.id === "copy")!.genIds).toHaveLength(3);
  }, 20_000);

  it.each(["removed", "other-page", "wrong-source"])("removed_target_never_falls_back (%s)", async reason => {
    draftSelected = true;
    if (reason === "other-page") selectedSceneId = "other";
    else selectedCardId = reason === "removed" ? "removed" : "valid";
    const prepare = vi.fn(() => async () => regenTarget);
    Object.assign(boundary.api, { prepareRegenerate: prepare });
    const { default: App } = await import("../src/App");
    act(() => view.root.render(<App />)); await settle();
    click(button(view.container, "시험 Draft 완료"));
    await act(async () => { await draftRun; });
    await regenerate();
    expect(prepare).not.toHaveBeenCalled();
    expect(sceneWrites).toBe(0);
  }, 20_000);

  it("team_excludes_local_queue — 부분 수정·업스케일 응답 시점의 탭을 따른다", async () => {
    const Queue = ({ onQueued }: { onQueued: (g: Generation) => void }) =>
      <button data-queue onClick={() => onQueued(regenTarget)} />;
    vi.doMock("../src/components/edit/PartialEditHost", () => ({ PartialEditHost: Queue }));
    vi.doMock("../src/components/upscale/UpscaleHost", () => ({ UpscaleHost: Queue }));
    try {
      const { default: App } = await import("../src/App");
      act(() => view.root.render(<App />)); await settle();
      const buttons = view.container.querySelectorAll<HTMLButtonElement>("[data-queue]");
      expect(buttons).toHaveLength(2);
      listFilters.tab = "team";
      buttons.forEach(click);
      expect(gensWrites).toHaveLength(0);
      listFilters.tab = "compose";
      buttons.forEach(click);
      expect(gensWrites).toHaveLength(2);
    } finally {
      vi.doUnmock("../src/components/edit/PartialEditHost");
      vi.doUnmock("../src/components/upscale/UpscaleHost");
    }
  }, 20_000);

  it("같은 원본을 복사한 A·B에서 미확인 재생성 자리를 따로 유지한다", async () => {
    scene.cards.push({ ...scene.cards.find(c => c.id === "made")!, id: "copy" });
    const prepare = vi.fn((_id, _body, _ws, _link) => async () => { throw new TypeError("lost"); });
    Object.assign(boundary.api, { prepareRegenerate: prepare });
    const { default: App } = await import("../src/App");
    act(() => view.root.render(<App />)); await settle();
    for (const id of ["made", "copy", "made", "copy"]) {
      selectedCardId = id;
      await regenerate();
    }
    const links = prepare.mock.calls.map(call => call[3]);
    expect(links.map(link => link.card_id)).toEqual(["made", "copy", "made", "copy"]);
    expect(links[0].attempt_id).not.toBe(links[1].attempt_id);
    expect(links.slice(2)).toEqual(links.slice(0, 2));
  }, 20_000);

  it("재확인 도중 최초 예약의 2분 경계를 넘어 응답을 또 잃어도 같은 자리로 확인한다", async () => {
    const retry = deferred<void>();
    const send = vi.fn().mockRejectedValueOnce(new TypeError("lost"))
      .mockImplementationOnce(async () => { await retry.promise; throw new TypeError("lost again"); });
    const prepare = vi.fn((_id, _body, _ws, link) => send.mockResolvedValue({ ...regenTarget, id: link.generation_id }));
    Object.assign(boundary.api, { prepareRegenerate: prepare });
    const { default: App } = await import("../src/App");
    act(() => view.root.render(<App />)); await settle();
    await regenerate();
    const made = () => scene.cards.find(c => c.id === "made")!;
    const first = prepare.mock.calls[0][3];
    const start = made().pendingGenerationAttempts![0].createdAt;
    const clock = vi.spyOn(Date, "now").mockReturnValue(start + 119_000);
    try {
      pressRegenerate();
      await settle();
      expect(send).toHaveBeenCalledTimes(2);
      clock.mockReturnValue(start + 120_001);
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
      await settle();
      expect.soft(made().pendingGenerationAttempts?.[0]?.createdAt).toBe(start + 119_000);
    } finally {
      await act(async () => { retry.resolve(); await Promise.all(regenRuns); });
      clock.mockRestore();
    }
    await regenerate();
    expect(prepare.mock.calls.map(call => call[3])).toEqual([first, first, first]);
  }, 20_000);

  it.each(["accepted", "attached", "gone"])("unknown_regen_reuses_link_until_reconciled (%s)", async outcome => {
    const { HttpError } = await import("../src/lib/http");
    const send = vi.fn().mockRejectedValueOnce(new TypeError("lost"))
      .mockRejectedValueOnce(new HttpError(outcome === "accepted" ? 400 : 409, "서버에서 이어 갈 수 없음"));
    const prepare = vi.fn((_id, _body, _ws, link) => {
      send.mockResolvedValue({ ...regenTarget, id: link.generation_id });
      return send;
    });
    Object.assign(boundary.api, { prepareRegenerate: prepare });
    const { default: App } = await import("../src/App");
    act(() => view.root.render(<App />)); await settle();
    const made = () => scene.cards.find(c => c.id === "made")!;
    await regenerate();
    const first = prepare.mock.calls[0][3];
    expect.soft(view.container.textContent).toContain("잠시 뒤 자동으로 확인합니다.");
    sceneConfirmFails = true;
    await regenerate();
    expect(send).toHaveBeenCalledTimes(1);
    sceneConfirmFails = false;
    await regenerate();
    expect.soft(view.container.textContent).toContain("결과 창에서 원본을 다시 누르세요. 서버에서 이어 갈 수 없음");
    expect(prepare.mock.calls.at(-1)![3]).toEqual(first);
    expect(made().pendingGenerationAttempts?.map(a => a.attemptId)).toEqual([first.attempt_id]);
    if (outcome !== "accepted") {
      // 표식 없는 409 자체로는 예약을 지우지 않는다. 창 복귀 때 실제 복구 훅이 서버 연결을 대조한다.
      if (outcome === "attached") boundary.api.resolveCanvasGenerationLinks.mockResolvedValue({ links: [first] });
      else made().pendingGenerationAttempts![0].createdAt -= 120_001;
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
      await settle();
      expect(made().pendingGenerationAttempts).toBeUndefined();
      expect(made().genIds?.includes(first.generation_id)).toBe(outcome === "attached");
    }
    await regenerate();
    expect(send).toHaveBeenCalledTimes(outcome === "attached" ? 2 : 3);
    if (outcome === "attached") expect(view.container.textContent).toContain("앞서 보낸 재생성 요청이 이미 이 카드에 연결됐습니다. 한 장 더 만들려면 다시 누르세요.");
    if (outcome !== "attached") expect(prepare.mock.calls.at(-1)![3]).toEqual(first);
    await regenerate();
    expect(prepare.mock.calls.at(-1)![3].attempt_id).not.toBe(first.attempt_id);
  }, 20_000);

  const expireRegen = async () => {
    scene.cards.find(c => c.id === "made")!.pendingGenerationAttempts![0].createdAt -= 120_001;
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await settle();
    expect(scene.cards.find(c => c.id === "made")!.pendingGenerationAttempts).toBeUndefined();
  };
  it("부분 수정·업스케일 공용 경로는 자동 정리 후 같은 번호의 재예약이 저장된 뒤에만 보낸다", async () => {
    let ops: import("../src/lib/canvasResultSubmit").CanvasResultOps;
    vi.doMock("../src/components/upscale/UpscaleHost", () => ({
      UpscaleHost: ({ canvas }: { canvas: typeof ops }) => { ops = canvas; return null; },
    }));
    try {
      const { submitCanvasResult } = await import("../src/lib/canvasResultSubmit");
      const sent: string[] = [];
      boundary.api.prepareCreate.mockImplementation((_body, _ws, link) => async () => {
        sent.push(link!.attempt_id);
        if (sent.length === 1) throw new TypeError("lost");
        return { ...regenTarget, id: link!.generation_id };
      });
      const { default: App } = await import("../src/App");
      act(() => view.root.render(<App />)); await settle();
      const press = (prompt = "원본") => act(async () => {
        await submitCanvasResult({ sceneId: scene.id, cardId: "made" }, ops, { model: "image", prompt },
          { scope: "personal", id: null, name: null }, "업스케일", () => true);
      });
      await press();
      await expireRegen();
      await press("다른 본문");
      expect(sent[1]).not.toBe(sent[0]);
      sceneSaveFails = true;
      await press();
      expect(sent).toHaveLength(2);
      sceneSaveFails = false;
      await press();
      expect(sent[2]).toBe(sent[0]);
      const links = boundary.api.prepareCreate.mock.calls.map(call => call[2]!);
      expect(links.at(-1)).toEqual(links[0]);
      expect(scene.cards.find(c => c.id === "made")!.genIds).toEqual(["made-gen", links[1].generation_id, links[0].generation_id]);
    } finally { vi.doUnmock("../src/components/upscale/UpscaleHost"); }
  }, 20_000);

  it("재생성 재예약도 원본 관계가 없어 이어갈 수 없는 409를 알린 다음에만 새 번호를 쓴다", async () => {
    const { HttpError } = await import("../src/lib/http");
    const send = vi.fn().mockRejectedValueOnce(new TypeError("lost")).mockRejectedValueOnce(new HttpError(409, "409: 원본 관계 없음"));
    const prepare = vi.fn((_id, _body, _ws, link) => send.mockResolvedValue({ ...regenTarget, id: link.generation_id }));
    Object.assign(boundary.api, { prepareRegenerate: prepare });
    const { default: App } = await import("../src/App");
    act(() => view.root.render(<App />)); await settle();
    await regenerate();
    await expireRegen();
    await regenerate();
    expect(prepare.mock.calls[1][3]).toEqual(prepare.mock.calls[0][3]);
    expect(view.container.textContent).toContain("다시 누르면 새로 만들어 크레딧이 또 나갑니다. 원본 관계 없음");
    expect(scene.cards.find(c => c.id === "made")!.genIds).toEqual(["made-gen"]);
    await regenerate();
    expect(prepare.mock.calls[2][3].attempt_id).not.toBe(prepare.mock.calls[0][3].attempt_id);
  }, 20_000);

  it("자동 정리 후 재예약과 늦게 도착한 최초 요청은 같은 본문·번호로 한 건만 접수된다", async () => {
    const { HttpError } = await import("../src/lib/http");
    const made = () => scene.cards.find(c => c.id === "made")!;
    const received = new Map<string, string>();
    const accept = (link: { attempt_id: string; generation_id: string }) => {
      if (!received.has(link.attempt_id)) received.set(link.attempt_id, link.generation_id);
      return { ...regenTarget, id: received.get(link.attempt_id)! };
    };
    const send = vi.fn(accept).mockImplementationOnce(() => { throw new TypeError("lost"); })
      .mockImplementationOnce(() => { throw new HttpError(400, "이번 전송만 거절"); });
    const prepare = vi.fn((_id, _body, _ws, link) => async () => send(link));
    Object.assign(boundary.api, { prepareRegenerate: prepare });
    const { default: App } = await import("../src/App");
    act(() => view.root.render(<App />)); await settle();
    await regenerate();
    const first = prepare.mock.calls[0][3];
    await expireRegen();
    expect(made().genIds).toEqual(["made-gen"]);
    sceneSaveFails = true;
    await regenerate();
    expect(send).toHaveBeenCalledTimes(1);
    sceneSaveFails = false;
    await regenerate();
    expect.soft(made().pendingGenerationAttempts?.[0]?.attemptId).toBe(first.attempt_id);
    await regenerate();
    accept(first); // 재시도가 먼저 접수되고 첫 전송이 뒤늦게 도착
    expect.soft(received.size).toBe(1);
    expect.soft(made().genIds).toEqual(["made-gen", first.generation_id]);
    expect(made().pendingGenerationAttempts).toBeUndefined();
    for (const call of prepare.mock.calls) expect(call).toEqual(prepare.mock.calls[0]);
  }, 20_000);

  it.each(["card", "result", "pending", "pending-expired"])("직접 지운 카드나 결과 자리는 복원하지 않는다 (%s)", async removed => {
    const send = vi.fn().mockRejectedValueOnce(new TypeError("lost"));
    const prepare = vi.fn((_id, _body, _ws, link) => send.mockResolvedValue({ ...regenTarget, id: link.generation_id }));
    Object.assign(boundary.api, { prepareRegenerate: prepare });
    const { default: App } = await import("../src/App");
    act(() => view.root.render(<App />)); await settle();
    await regenerate();
    const first = prepare.mock.calls[0][3];
    if (removed === "card") scene.cards = scene.cards.filter(c => c.id !== "made");
    else {
      if (removed === "result") {
        boundary.api.resolveCanvasGenerationLinks.mockResolvedValue({ links: [first] });
        await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
        await settle();
        expect(scene.cards.find(c => c.id === "made")!.pendingGenerationAttempts).toBeUndefined();
      }
      const { withoutVariants } = await import("../src/lib/scenes");
      scene.cards = scene.cards.map(c => c.id === "made" ? withoutVariants(c, new Set([first.generation_id])) : c);
      if (removed === "pending-expired") await expireRegen();
    }
    await regenerate();
    expect(send).toHaveBeenCalledTimes(1);
    expect(scene.cards.some(c => c.genIds?.includes(first.generation_id))).toBe(false);
  }, 20_000);

  it("재예약한 요청의 응답을 기다리는 동안 지운 결과도 다시 붙이지 않는다", async () => {
    const { withoutVariants } = await import("../src/lib/scenes");
    const send = vi.fn().mockRejectedValueOnce(new TypeError("lost")).mockImplementationOnce(async link => {
      scene.cards = scene.cards.map(c => c.id === "made" ? withoutVariants(c, new Set([link.generation_id])) : c);
      return { ...regenTarget, id: link.generation_id };
    });
    Object.assign(boundary.api, { prepareRegenerate: (_id: string, _body: unknown, _ws: unknown, link: unknown) => () => send(link) });
    const { default: App } = await import("../src/App");
    act(() => view.root.render(<App />)); await settle();
    await regenerate();
    await expireRegen();
    await regenerate();
    expect(send).toHaveBeenCalledTimes(2);
    expect(scene.cards.find(c => c.id === "made")!.genIds).toEqual(["made-gen"]);
  }, 20_000);

  it("자동 정리 후 본문을 바꾸면 새 요청이고 원래 본문으로 돌아오면 이전 번호를 쓴다", async () => {
    const send = vi.fn().mockRejectedValueOnce(new TypeError("lost"));
    const prepare = vi.fn((_id, _body, _ws, link) => send.mockResolvedValue({ ...regenTarget, id: link.generation_id }));
    Object.assign(boundary.api, { prepareRegenerate: prepare });
    const { default: App } = await import("../src/App");
    act(() => view.root.render(<App />)); await settle();
    await regenerate();
    await expireRegen();
    const prompt = regenTarget.prompt;
    try { regenTarget.prompt = "다른 본문"; await regenerate(); }
    finally { regenTarget.prompt = prompt; }
    await regenerate();
    const [first, changed, original] = prepare.mock.calls;
    expect(changed[3].attempt_id).not.toBe(first[3].attempt_id);
    expect(original).toEqual(first);
  }, 20_000);

  it.each([false, true])("Draft 확정 거절 뒤 현재 문맥에서만 표식을 정리한다(계정 ABA=%s)", async (aba) => {
    draftSelected = true;
    const { setAccountScope } = await import("../src/lib/accountScope");
    const { captureOperationContext } = await import("../src/app/operationContext");
    setAccountScope("draft-a");
    const reply = deferred<void>();
    const send = vi.fn(async () => { await reply.promise; throw Object.assign(new Error("명시적 거절"), { status: 400 }); });
    (boundary.api as unknown as Record<string, unknown>).prepareRegenerate = vi.fn(() => send);
    const released = vi.fn();
    vi.doMock("../src/lib/useDraftRequests", async () => {
      const actual = await vi.importActual<typeof import("../src/lib/useDraftRequests")>("../src/lib/useDraftRequests");
      return { useDraftRequests: (rows: Generation[]) => {
        const requests = actual.useDraftRequests(rows);
        return { ...requests, release: (attempt: Parameters<typeof requests.release>[0]) => { released(); requests.release(attempt); } };
      } };
    });
    const { default: App } = await import("../src/App");
    act(() => view.root.render(<App />));
    await settle();
    click(button(view.container, "시험 Draft 완료"));
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
    expect(scene.cards.find(card => card.id === "made")?.pendingGenerationAttempts).toHaveLength(1);
    const writes = sceneWrites;
    if (aba) {
      setAccountScope("draft-b"); captureOperationContext({ scope: "personal", id: null, name: null });
      setAccountScope("draft-a"); captureOperationContext({ scope: "personal", id: null, name: null });
    }
    await act(async () => { reply.resolve(); await draftRun; });
    expect(sceneWrites).toBe(writes + (aba ? 0 : 1));
    expect(scene.cards.find(card => card.id === "made")?.pendingGenerationAttempts || []).toHaveLength(aba ? 1 : 0);
    expect(released).toHaveBeenCalledTimes(1);
  });
  it.each([409, 408, 429, 500, 503, undefined])("Draft 접수 불명(%s) 뒤 같은 의도·키·예약으로 이미 완료된 결과만 회수한다", { timeout: 20_000 }, async status => {
    draftSelected = true;
    const unknown = status === undefined ? new TypeError("synthetic lost response")
      : Object.assign(new Error("synthetic uncertain response"), { status });
    let childId = "";
    const send = vi.fn().mockRejectedValueOnce(unknown).mockImplementation(async () => ({ ...draftTarget, id: childId, status: "done", params: { draft: false, draft_job_id: "synthetic-draft", resolution: "1080p" } }));
    const prepare = vi.fn((_id, _body, _workspace, link) => { childId = link.generation_id; return send; });
    (boundary.api as unknown as Record<string, unknown>).prepareRegenerate = prepare;
    const { default: App } = await import("../src/App");
    act(() => view.root.render(<App />)); await settle();
    click(button(view.container, "시험 Draft 완료"));
    await act(async () => { await draftRun; }); await settle();
    const first = scene.cards.find(card => card.id === "made")!.pendingGenerationAttempts!;
    expect(first).toHaveLength(1); expect(send).toHaveBeenCalledTimes(1);
    expect(view.container.textContent).toContain("기존 요청을 확인하세요");
    click(button(view.container, "시험 Draft 완료"));
    await act(async () => { await draftRun; }); await settle();
    expect(send).toHaveBeenCalledTimes(2); expect(prepare).toHaveBeenCalledTimes(1);
    expect(prepare.mock.calls[0]).toEqual(expect.arrayContaining([expect.objectContaining({ finish_draft: true, finish_resolution: "1080p" })]));
    expect(scene.cards.find(card => card.id === "made")!.pendingGenerationAttempts || []).toHaveLength(0);
    // 완료된 기존 의도를 회수한 다음 클릭부터만 새 의도를 준비한다.
    click(button(view.container, "시험 Draft 완료"));
    await act(async () => { await draftRun; }); await settle();
    expect(prepare).toHaveBeenCalledTimes(2);
  });
  it.each([
    [409, "업데이트 중", "업데이트 중"], [409, "배포 일시중지", "배포 일시중지"], [409, "계정 불일치", "계정 불일치"],
    [404, "원본 generation 없음", "원본 카드를 찾지 못했습니다"], [400, "워크스페이스 검증", "워크스페이스 검증"],
    [409, "처음 고른 공간과 다릅니다", "처음 고른 공간과 다릅니다"],
    [400, "source_gen_id 가 필요합니다", "원본 카드를 찾지 못했습니다"],
    [400, "workspace_id is missing", "선택한 작업 공간을 확인하지 못했습니다"],
    [409, "idempotency_key mismatch", "요청 정보를 확인하지 못했습니다"],
  ] as const)("Draft 접수 재확인의 사전 거절(%s %s)도 불명으로 유지하고 같은 예약·전송으로 회수한다", async (status, reason, displayReason) => {
    draftSelected = true;
    const { HttpError } = await import("../src/lib/http");
    let childId = "";
    const send = vi.fn().mockRejectedValueOnce(new TypeError("lost"))
      .mockRejectedValueOnce(new TypeError("still lost"))
      .mockRejectedValueOnce(new HttpError(status, `${status}: ${reason}`, reason, undefined, true))
      .mockImplementation(async () => ({ ...draftTarget, id: childId, status: "done", params: { draft: false, draft_job_id: "synthetic-draft", resolution: "1080p" } }));
    const prepare = vi.fn((_id, _body, _workspace, link) => { childId = link.generation_id; return send; });
    (boundary.api as unknown as Record<string, unknown>).prepareRegenerate = prepare;
    const { default: App } = await import("../src/App"); act(() => view.root.render(<App />)); await settle();
    click(button(view.container, "시험 Draft 완료")); await act(async () => { await draftRun; }); await settle();
    const first = scene.cards.find(card => card.id === "made")!.pendingGenerationAttempts!;
    sceneConfirmFails = true;
    click(button(view.container, "시험 Draft 완료")); await act(async () => { await draftRun; }); await settle();
    expect(send).toHaveBeenCalledTimes(1);
    expect(scene.cards.find(card => card.id === "made")!.pendingGenerationAttempts).toEqual(first);
    sceneConfirmFails = false;
    click(button(view.container, "시험 Draft 완료")); await act(async () => { await draftRun; }); await settle();
    expect(scene.cards.find(card => card.id === "made")!.pendingGenerationAttempts).toEqual(first);
    click(button(view.container, "시험 Draft 완료")); await act(async () => { await draftRun; }); await settle();
    expect(prepare).toHaveBeenCalledTimes(1); expect(send).toHaveBeenCalledTimes(3);
    expect(scene.cards.find(card => card.id === "made")!.pendingGenerationAttempts).toEqual(first);
    const notice = view.container.querySelector("[role=status]")!.textContent!;
    expect(notice).toBe(`앞선 요청은 계속 확인합니다. 새로 고치기 전에 생성 목록에 같은 화질 결과가 있는지 먼저 보세요.\n${displayReason}`);
    expect(view.container.querySelector<HTMLElement>("[role=status] span")!.style.whiteSpace).toBe("pre-line");
    expect(notice).not.toMatch(/\d{3}:|generation|source_gen_id|workspace_id|idempotency_key|\.\.\./);
    click(button(view.container, "시험 Draft 완료")); await act(async () => { await draftRun; }); await settle();
    expect(prepare).toHaveBeenCalledTimes(1); expect(send).toHaveBeenCalledTimes(4);
    expect(scene.cards.find(card => card.id === "made")!.pendingGenerationAttempts || []).toHaveLength(0);
  });
  // 시간 제한 20초 — App 전체를 StrictMode 로 렌더하는 첫 마운트라 단독 1.4~1.8초인데, 전체 실행(파일 병렬·jsdom 기동 경합)에서는 기본 5초를 넘는다.
  // 2026-09-20 실측: 시험 파일이 하나 늘 때마다 넘었고 단독으로는 3/3 통과. 이 시험에만 올린다(전역 제한은 그대로 — 다른 시험의 무한 대기를 가리지 않게).
  it("실제 Ctrl+K로 숨긴 뒤 오류 두 줄을 띄우고 유효 카드의 배치 두 건만 제출한다", { timeout: 20_000 }, async () => {
    // 유효 카드의 응답은 붙잡아 둔다. 느린 성공 응답을 기다리지 않고 오류가 표시되는지도 확인한다.
    const submitted = deferred<void>();
    const submit = vi.fn(async (id: string) => {
      await submitted.promise;
      return { id, prompt: "정상 텍스트 영상", model: "seedance_2_5", status: "pending", assets: [], tags: [] } as unknown as Generation;
    });
    boundary.api.prepareCreate.mockImplementation((_body, _workspace, link) => () => submit(link!.generation_id));
    const { default: App } = await import("../src/App");
    act(() => view.root.render(<App />));
    await settle();
    expect(view.container.querySelector(".sl-hidden")).toBeNull();
    act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", code: "KeyK", ctrlKey: true, bubbles: true, cancelable: true })); });
    await settle();
    const panel = required(view.container, ".sl-dockbar.sl-hidden .sl-panel");
    expect(getComputedStyle(panel).display).toBe("none");
    expect(view.container.querySelector(".sl-error-float")).toBeNull();

    click(button(view.container, "시험 씬 일괄 생성"));
    await settle();
    expect(boundary.api.prepareCreate).toHaveBeenCalledTimes(2);
    expect(submit).toHaveBeenCalledTimes(2);
    for (const [body, , link] of boundary.api.prepareCreate.mock.calls) {
      expect(link?.card_id).toBe("valid");
      expect(body.params).toMatchObject({ mode: "t2v", duration: 5, aspect_ratio: "1:1" });
      expect(body.prompt).toBe("정상 텍스트 영상");
    }
    const errors = [
      "생성 카드 1: 고칠 영상을 1개 넣어 주세요 — 영상 고치기 모드는 영상 레퍼런스가 정확히 1개 필요합니다.",
      "생성 카드 2: 이어붙일 영상을 넣어 주세요.",
    ];
    const floating = required(view.container, ".sl-error-float");
    expect(floating.textContent?.split("\n").sort()).toEqual([...errors].sort());
    expect(getComputedStyle(floating).whiteSpace).toBe("pre"); // 한 줄 고정 + 카드별 줄바꿈 유지
    expect(floating.closest(".sl-hidden")).toBeNull();
    expect(required(view.container, ".sl-error").textContent).toBe(floating.textContent);

    // 마지막에 성공 응답을 돌려줘도 오류 이유가 지워지지 않고 정상 카드에만 결과가 붙는다.
    expect(sceneRun).toBeDefined();
    await act(async () => { submitted.resolve(); await sceneRun; });
    await settle();
    expect(required(view.container, ".sl-error-float").textContent?.split("\n").sort()).toEqual([...errors].sort());
    expect(scene.cards.find((card) => card.id === "valid")?.genIds).toHaveLength(2);
    for (const id of ["edit", "extension"]) {
      const card = scene.cards.find((item) => item.id === id)!;
      expect(card.genIds || []).toHaveLength(0);
      expect(card.pendingGenerationAttempts || []).toHaveLength(0);
    }
  });

  it("서버 성공 뒤 카드 저장이 거부돼도 결과를 목록에 보존하고 반영 실패로만 안내한다", { timeout: 20_000 }, async () => {
    const submitted = deferred<void>();
    boundary.api.prepareCreate.mockImplementation((_body, _workspace, link) => async () => {
      await submitted.promise;
      return { ...regenTarget, id: link!.generation_id };
    });
    const { default: App } = await import("../src/App");
    act(() => view.root.render(<App />));
    await settle();
    click(button(view.container, "시험 씬 일괄 생성"));
    await settle();
    const ids = boundary.api.prepareCreate.mock.calls.map(([, , link]) => link!.generation_id);
    expect(ids).toHaveLength(2);
    sceneSaveFails = true;
    await act(async () => { submitted.resolve(); await sceneRun; });
    await settle();
    const kept = gensWrites.reduce<Generation[]>((previous, next) =>
      typeof next === "function" ? next(previous) : next as Generation[], []);
    expect(new Set(kept.map((item) => item.id))).toEqual(new Set(ids));
    expect(scene.cards.find((card) => card.id === "valid")?.pendingGenerationAttempts).toHaveLength(2);
    expect(view.container.textContent).toContain("화면 반영 실패");
    expect(view.container.textContent).not.toContain("제출 실패 2장");
    expect(boundary.api.prepareCreate).toHaveBeenCalledTimes(2);
  });

  // 저장소가 꽉 차서 '어느 카드 것인지' 표식을 못 남기면, 생성 요청을 아예 보내지 않아야 한다.
  // 보내 버리면 응답 전에 창이 닫혔을 때 결과를 카드에 이어 붙일 근거가 없다(적대 리뷰 r2 P1).
  // ★여기서 실제로 도는 것은 App 의 prepareCanvasGenerationBatch 가드다 — 그 한 줄을 지우면 이 시험이 깨진다.
  it("씬 저장이 실패하면 생성 요청을 아예 보내지 않는다", { timeout: 20_000 }, async () => {
    sceneSaveFails = true;
    const { default: App } = await import("../src/App");
    act(() => view.root.render(<App />));
    await settle();

    click(button(view.container, "시험 씬 일괄 생성"));
    await settle();

    expect(boundary.api.prepareCreate).not.toHaveBeenCalled();
    // 반쯤 쓰다 만 표식도 남지 않아야 한다 — 남으면 '생성 중'으로 보이는 유령 카드가 된다.
    for (const card of scene.cards) expect(card.pendingGenerationAttempts || []).toHaveLength(0);
  });

  // 표식이 화면 값에만 들어가고 저장소 확정에 실패한 경우도 같다 — 보내지 않는다. 그리고 **내 표식은 걷어낸다**:
  // 남겨 두면 저장소가 나중에 다시 시도해 확정하고, 보내지도 않은 생성의 표식이 유령으로 살아난다.
  it("표식이 저장소에 확정되지 못하면 생성 요청을 보내지 않고 내 표식만 걷어낸다", { timeout: 20_000 }, async () => {
    sceneConfirmFails = true;
    const { default: App } = await import("../src/App");
    act(() => view.root.render(<App />));
    await settle();

    click(button(view.container, "시험 씬 일괄 생성"));
    await settle();
    await act(async () => { await sceneRun; });

    expect(boundary.api.prepareCreate).not.toHaveBeenCalled();
    for (const card of scene.cards) expect(card.pendingGenerationAttempts || []).toHaveLength(0);
  });

  // 12회차(조작 규칙 39): 캔버스의 ↻ 를 응답 전에 한 번 더 누르면 누름마다 pending 연결과 유료 요청이 하나씩 나갔다.
  //  App 의 가드는 연결을 만들기 **전에** 막는다 — 훅의 가드(lib/useGenerationCardActions)만으로는 연결을 만들었다 버리는 쓰기가 남고,
  //  연결 준비가 느리면 앞 요청의 응답 뒤에 닿아 그대로 통과한다.
  it("캔버스 재생성 — 응답 전의 다시 누름은 pending 연결도 요청도 더 만들지 않는다. 끝난 뒤에는 다시 받는다", { timeout: 20_000 }, async () => {
    const submitted = deferred<void>();
    const prepareRegenerate = vi.fn((_id: string, _body: unknown, _workspace: unknown, link?: { generation_id: string }) => async () => {
      await submitted.promise;
      return { ...regenTarget, id: link!.generation_id, status: "pending" } as Generation;
    });
    (boundary.api as unknown as Record<string, unknown>).prepareRegenerate = prepareRegenerate;
    const { default: App } = await import("../src/App");
    act(() => view.root.render(<App />));
    await settle();
    const made = () => scene.cards.find((card) => card.id === "made")!;

    pressRegenerate();
    await settle();
    expect(prepareRegenerate).toHaveBeenCalledTimes(1);
    expect(made().pendingGenerationAttempts || []).toHaveLength(1);
    const writes = sceneWrites;
    pressRegenerate(false); // 응답 전의 둘째 누름 — 묻지도 않는다
    await settle();
    expect(prepareRegenerate).toHaveBeenCalledTimes(1);
    expect(sceneWrites).toBe(writes); // 연결을 만들었다 버리지도 않는다 — 씬에 아무것도 쓰지 않았다
    expect(made().pendingGenerationAttempts || []).toHaveLength(1);

    await act(async () => { submitted.resolve(); await Promise.all(regenRuns); });
    await settle();
    expect(made().pendingGenerationAttempts || []).toHaveLength(0);
    expect(made().genIds).toHaveLength(2); // 새 결과가 그 카드에 변형으로 쌓였다
    pressRegenerate(); // 끝난 뒤의 다시 누름 = 새 요청
    await settle();
    expect(prepareRegenerate).toHaveBeenCalledTimes(2);
    await act(async () => { await Promise.all(regenRuns); });
  });

  it.each([{ generator: "comfy" }, { model: "comfy" }])("Comfy 결과의 재생성은 묻지도 보내지도 않고 카드에서 다시 실행하라고 알린다 (%o)", { timeout: 20_000 }, async (mark) => {
    const prepareRegenerate = vi.fn();
    (boundary.api as unknown as Record<string, unknown>).prepareRegenerate = prepareRegenerate;
    const { default: App } = await import("../src/App");
    act(() => view.root.render(<App />));
    await settle();
    const original = { ...regenTarget };
    try {
      Object.assign(regenTarget, mark);
      pressRegenerate(false);
      await settle();
    } finally {
      delete regenTarget.generator;
      Object.assign(regenTarget, original);
    }
    expect(prepareRegenerate).not.toHaveBeenCalled();
    expect(sceneWrites).toBe(0);
    expect(view.container.textContent).toContain("Comfy 결과는 캔버스의 Comfy 카드에서 다시 실행해 주세요.");
  });

  it("재생성 성공 뒤 카드 저장 거부는 성공 결과와 표식을 보존하고 반영 실패로 안내한다", { timeout: 20_000 }, async () => {
    const response = deferred<Generation>();
    const prepareRegenerate = vi.fn(() => () => response.promise);
    (boundary.api as unknown as Record<string, unknown>).prepareRegenerate = prepareRegenerate;
    const { default: App } = await import("../src/App");
    act(() => view.root.render(<App />));
    await settle();
    pressRegenerate();
    await settle();
    expect(prepareRegenerate).toHaveBeenCalledTimes(1);
    const made = scene.cards.find((card) => card.id === "made")!;
    const id = made.pendingGenerationAttempts![0].generationId;
    sceneSaveFails = true;
    await act(async () => { response.resolve({ ...regenTarget, id }); await Promise.all(regenRuns); });
    const kept = gensWrites.reduce<Generation[]>((previous, next) =>
      typeof next === "function" ? next(previous) : next as Generation[], []);
    expect(kept.some((item) => item.id === id)).toBe(true);
    expect(scene.cards.find((card) => card.id === "made")?.pendingGenerationAttempts).toHaveLength(1);
    expect(view.container.textContent).toContain("생성 요청은 접수됐습니다. 화면 반영 실패");
    expect(prepareRegenerate).toHaveBeenCalledTimes(1);
  });

  // 14회차(조작 규칙 41): 전엔 목록을 먼저 비우고 로그아웃을 불렀다 — 로그아웃하지 못했으면(허브가 실패를 답했다) 그 계정인 채로 빈 목록만 남았다.
  it("로그아웃 — 로그아웃하지 못했으면 목록을 비우지 않는다. 된 뒤에 비운다", { timeout: 20_000 }, async () => {
    const { default: App } = await import("../src/App");
    act(() => view.root.render(<App />));
    await settle();
    const cleared = () => gensWrites.filter((next) => Array.isArray(next) && next.length === 0).length;
    const before = cleared();
    logoutResult = false;
    click(button(view.container, "시험 로그아웃"));
    await act(async () => { await logoutRun; });
    expect(cleared()).toBe(before);
    logoutResult = true;
    click(button(view.container, "시험 로그아웃"));
    await act(async () => { await logoutRun; });
    expect(cleared()).toBe(before + 1);
  });
});
